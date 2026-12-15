import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AnalyticsView } from './components/AnalyticsView';
import { ApprovalsView } from './components/ApprovalsView';
import { AppShell } from './components/AppShell';
import { AuditLogView, type AuditChainVerification } from './components/AuditLogView';
import { ClarificationsView } from './components/ClarificationsView';
import { DraftingReviewView } from './components/DraftingReviewView';
import { HybridSearchView } from './components/HybridSearchView';
import { KnowledgeBaseView } from './components/KnowledgeBaseView';
import { OverviewView } from './components/OverviewView';
import { RfpWorkbenchView } from './components/RfpWorkbenchView';
import { SettingsView } from './components/SettingsView';
import { SignInGate } from './components/SignInGate';
import { TeamAccessView } from './components/TeamAccessView';
import { CommandPalette, type WorkspaceTab } from './components/ui/CommandPalette';
import { ToastProvider } from './components/ui/Overlays';
import { apiPostBlob, apiRequest } from './lib/apiClient';
import {
  bootstrapInitialAdminWeb,
  fetchAiStatus,
  fetchBootstrapStatus,
  fetchCurrentSession,
  fetchPublicClientConfig,
  fetchRuntimeStatus,
  loginLocal,
  logoutLocal,
  registerWithInvite,
  type AiHealthStatus,
  type AppAuthUser,
  type BootstrapStatus,
  type PublicClientConfig,
  type RuntimeStatusSnapshot,
  type SessionSnapshot,
  type UserOrgMembership,
} from './lib/authClient';
import {
  buildChunksFromSections,
  computeContentHash,
  computeDeterministicFallbackVector,
  diffChunksForVersion,
  runHybridSearch,
} from './lib/chunkingAndSearch';
import { parsePreviewDocumentInBrowser } from './lib/previewTextParser';
import {
  applyApprovalDecision,
  applyDraftEditWithInvalidation,
  buildBuyerClarificationsFromRequirements,
  buildGroundedDraftFromSearch,
  computeKbExpiryAlerts,
  detectStaleDraftSources,
  evaluateExportGate,
} from './lib/workflowEngine';
import { generateSafeId } from './lib/validation';
import type {
  AuditLog,
  BuyerClarificationItem,
  DraftLength,
  DraftTone,
  ExtractionCoverageReport,
  HybridSearchResponse,
  JobRecord,
  KbChunk,
  KbDocStatus,
  KbDocument,
  KbDocType,
  KbVersion,
  OrgAnalyticsSummary,
  Organization,
  OrgInvite,
  OrgMember,
  ParsedDocumentResult,
  PhiPolicyMode,
  RequirementCategory,
  ResponseDraft,
  RfpDocument,
  RfpRequirement,
  RfpSection,
  UserRole,
} from './types/domain';

const DEFAULT_CLIENT_CONFIG: PublicClientConfig = {
  runtimeProfile: 'aistudio_preview',
  authProvider: 'local',
  aiProvider: 'ollama',
  ollamaChatModel: 'qwen2.5:7b-instruct',
  ollamaEmbedModel: 'nomic-embed-text',
  parserProvider: 'local',
  storageProvider: 'local_fs',
  persistenceProvider: 'unavailable',
  databaseConfigured: false,
  secretsRequiredInPreview: false,
  embeddingDimensions: 768,
  allowWebBootstrap: false,
  strictEnterprise: false,
  sharepointEnabled: false,
};

/**
 * Deterministic preview-mode fallback parser when a user uploads a real file
 * without signing in (runs strictly on browser-parsed sections).
 */
function deriveRequirementsFromParsedSections(
  parsed: ParsedDocumentResult,
  orgId: string,
  rfpId: string,
  ownerId: string,
): RfpRequirement[] {
  const now = new Date().toISOString();
  const reqs: RfpRequirement[] = [];
  let counter = 1;

  for (const sec of parsed.sections) {
    const lines = sec.rawContent
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 28 && !/^\|[-:\s|]+\|$/.test(l));

    const candidates = lines.filter((line) =>
      /\b(must|shall|required|mandatory|describe|provide|confirm|maintain|notify|detail|support|guarantee)\b/i.test(
        line,
      ),
    );
    const chosen = candidates.length > 0 ? candidates.slice(0, 6) : lines.slice(0, 2);

    for (const line of chosen) {
      const lower = line.toLowerCase();
      let category: RequirementCategory = 'business';
      let dept = 'Proposal Management';
      if (/(encrypt|aes|tls|mfa|vdi|breach|ciso|zero-trust|security|rbac)/.test(lower)) {
        category = 'security';
        dept = 'Security & Compliance';
      } else if (/(hipaa|hitrust|soc 2|baa|cms|radv|audit|compliance|regulatory)/.test(lower)) {
        category = 'compliance';
        dept = 'Security & Compliance';
      } else if (/(sla|turnaround|tat|accuracy|onboarding|operations|delivery|support|staffing|quality)/.test(lower)) {
        category = 'operational';
        dept = 'Operations & Delivery';
      } else if (/(api|sso|oauth|webhook|sdk|cloud|uptime|failover|architecture|integration)/.test(lower)) {
        category = 'technical';
        dept = 'IT & Engineering';
      } else if (/(pricing|fee|rate|cost|schedule|contingency)/.test(lower)) {
        category = 'pricing';
        dept = 'Finance & Pricing';
      } else if (/(legal|onshore|residency|contract|indemn|liability)/.test(lower)) {
        category = 'legal';
        dept = 'Legal & Contracts';
      }

      const isMandatory = /\b(must|shall|mandatory|required|guarantee|disqualified)\b/i.test(line);
      const flags: RfpRequirement['qualityFlags'] = [];
      let conflictNotes = '';
      if (/(duplicate)/i.test(line)) {
        flags.push('duplicate');
        conflictNotes = 'Potential duplicate clause detected during structure scan.';
      }
      if (/(contradict|conflict)/i.test(line)) {
        flags.push('conflicting');
        conflictNotes = 'Potential SLA conflict flagged for Proposal Manager review.';
      }
      if (/(reasonable|industry-leading|appropriate|ambiguous)/i.test(line)) {
        flags.push('ambiguous');
        conflictNotes = 'Qualitative acceptance wording lacks measurable numeric threshold.';
      }

      const cleanTitle = line.replace(/^\d+(?:\.\d+)*\s*/, '').slice(0, 96);
      reqs.push({
        id: generateSafeId('req'),
        orgId,
        rfpId,
        ownerId,
        requirementCode: `REQ-${String(counter++).padStart(2, '0')}`,
        title: cleanTitle,
        requirementText: line.slice(0, 3500),
        category,
        isMandatory,
        responseFormat: sec.contentType === 'table' ? 'Compliance Matrix Row' : 'Narrative Response',
        deadlineNote: '',
        sourceCitation: `Page ${sec.pageNumber} · ${sec.sectionLabel}`,
        sourceExcerpt: line.slice(0, 500),
        coordinateConfidence: sec.coordinateConfidence,
        qualityFlags: flags,
        conflictNotes,
        verificationStatus: flags.length > 0 ? 'needs_clarification' : 'extracted',
        origin: 'ai_extracted',
        assignedDepartment: dept,
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  return reqs.slice(0, 40);
}

export default function App() {
  const [publicConfig, setPublicConfig] = useState<PublicClientConfig>(DEFAULT_CLIENT_CONFIG);
  const [bootstrapStatus, setBootstrapStatus] = useState<BootstrapStatus | null>(null);
  const [runtimeStatus, setRuntimeStatus] = useState<RuntimeStatusSnapshot | null>(null);
  const [aiStatus, setAiStatus] = useState<AiHealthStatus | null>(null);
  const [configLoaded, setConfigLoaded] = useState(false);

  const [authReady, setAuthReady] = useState(false);
  const [authUser, setAuthUser] = useState<AppAuthUser | null>(null);
  const [userMemberships, setUserMemberships] = useState<UserOrgMembership[]>([]);
  const [activeOrgId, setActiveOrgId] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [previewMode, setPreviewMode] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      return params.get('autostart') === '1';
    }
    return false;
  });

  const [activeTab, setActiveTab] = useState<WorkspaceTab>('overview');
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);

  // Core tenant workspace state
  const [loadingWorkspace, setLoadingWorkspace] = useState(false);
  const [organization, setOrganization] = useState<Organization | null>(null);
  const [members, setMembers] = useState<OrgMember[]>([]);
  const [rfps, setRfps] = useState<RfpDocument[]>([]);
  const [selectedRfpId, setSelectedRfpId] = useState<string | null>(null);
  const [sectionsByRfp, setSectionsByRfp] = useState<Record<string, RfpSection[]>>({});
  const [requirementsByRfp, setRequirementsByRfp] = useState<Record<string, RfpRequirement[]>>({});
  const [loadingRfpDetails, setLoadingRfpDetails] = useState(false);

  const [kbDocuments, setKbDocuments] = useState<KbDocument[]>([]);
  const [kbVersionsByDoc, setKbVersionsByDoc] = useState<Record<string, KbVersion[]>>({});
  const [kbChunks, setKbChunks] = useState<KbChunk[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [auditChain, setAuditChain] = useState<AuditChainVerification | null>(null);
  const [jobs, setJobs] = useState<JobRecord[]>([]);
  const [draftsByRfp, setDraftsByRfp] = useState<Record<string, ResponseDraft[]>>({});
  const [clarificationsByRfp, setClarificationsByRfp] = useState<
    Record<string, BuyerClarificationItem[]>
  >({});
  const [invites, setInvites] = useState<OrgInvite[]>([]);
  const [orgAnalytics, setOrgAnalytics] = useState<OrgAnalyticsSummary | null>(null);
  const [lastExportSha256, setLastExportSha256] = useState<string | null>(null);

  // Operational states
  const [uploadRfpOpen, setUploadRfpOpen] = useState(false);
  const [ingestingRfp, setIngestingRfp] = useState(false);
  const [ingestStage, setIngestStage] = useState('');
  const [ingestError, setIngestError] = useState<string | null>(null);
  const [uploadingKb, setUploadingKb] = useState(false);
  const [kbError, setKbError] = useState<string | null>(null);
  const [searchingKb, setSearchingKb] = useState(false);
  const [searchSeedQuery, setSearchSeedQuery] = useState('');
  const [seedingPack, setSeedingPack] = useState(false);
  const [savingOrg, setSavingOrg] = useState(false);
  const [generatingReqId, setGeneratingReqId] = useState<string | null>(null);
  const [exportingPackage, setExportingPackage] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const isCloudMode = Boolean(authUser);

  const clearAllTenantState = useCallback(() => {
    setOrganization(null);
    setMembers([]);
    setRfps([]);
    setSelectedRfpId(null);
    setSectionsByRfp({});
    setRequirementsByRfp({});
    setKbDocuments([]);
    setKbVersionsByDoc({});
    setKbChunks([]);
    setAuditLogs([]);
    setAuditChain(null);
    setJobs([]);
    setDraftsByRfp({});
    setClarificationsByRfp({});
    setInvites([]);
    setOrgAnalytics(null);
    setLastExportSha256(null);
    setExportError(null);
    setIngestError(null);
    setKbError(null);
  }, []);

  const refreshAiStatus = useCallback(async () => {
    const status = await fetchAiStatus();
    if (status) {
      setAiStatus(status);
    }
  }, []);

  const refreshServerGovernanceAndAnalytics = useCallback(
    async (orgId: string, cfg: PublicClientConfig) => {
      try {
        const [analyticsRes, auditRes, invitesRes, membersRes, jobsRes] = await Promise.allSettled([
          apiRequest<{ analytics: OrgAnalyticsSummary }>(
            cfg,
            `/api/orgs/${encodeURIComponent(orgId)}/analytics`,
          ),
          apiRequest<{ logs: AuditLog[]; chainVerification: AuditChainVerification }>(
            cfg,
            `/api/orgs/${encodeURIComponent(orgId)}/audit-logs`,
          ),
          apiRequest<{ invites: OrgInvite[] }>(
            cfg,
            `/api/orgs/${encodeURIComponent(orgId)}/invites`,
          ),
          apiRequest<{ members: OrgMember[] }>(
            cfg,
            `/api/orgs/${encodeURIComponent(orgId)}/members`,
          ),
          apiRequest<{ jobs: JobRecord[] }>(
            cfg,
            `/api/orgs/${encodeURIComponent(orgId)}/jobs`,
          ),
        ]);

        if (analyticsRes.status === 'fulfilled' && analyticsRes.value.analytics) {
          setOrgAnalytics(analyticsRes.value.analytics);
        }
        if (auditRes.status === 'fulfilled') {
          if (Array.isArray(auditRes.value.logs)) {
            setAuditLogs(auditRes.value.logs);
          }
          if (auditRes.value.chainVerification) {
            setAuditChain(auditRes.value.chainVerification);
          }
        }
        if (invitesRes.status === 'fulfilled' && Array.isArray(invitesRes.value.invites)) {
          setInvites(invitesRes.value.invites);
        }
        if (membersRes.status === 'fulfilled' && Array.isArray(membersRes.value.members)) {
          setMembers(membersRes.value.members);
        }
        if (jobsRes.status === 'fulfilled' && Array.isArray(jobsRes.value.jobs)) {
          setJobs(jobsRes.value.jobs);
        }
      } catch {
        // Non-fatal governance poll failure
      }
    },
    [],
  );

  const hydrateRfpServerCollections = useCallback(
    async (orgId: string, rfpId: string, cfg: PublicClientConfig) => {
      const [draftsRes, clarRes] = await Promise.allSettled([
        apiRequest<{ drafts: ResponseDraft[] }>(
          cfg,
          `/api/orgs/${encodeURIComponent(orgId)}/rfps/${encodeURIComponent(rfpId)}/drafts`,
        ),
        apiRequest<{ clarifications: BuyerClarificationItem[] }>(
          cfg,
          `/api/orgs/${encodeURIComponent(orgId)}/rfps/${encodeURIComponent(rfpId)}/clarifications`,
        ),
      ]);

      if (draftsRes.status === 'fulfilled' && Array.isArray(draftsRes.value.drafts)) {
        setDraftsByRfp((prev) => ({ ...prev, [rfpId]: draftsRes.value.drafts }));
      }
      if (clarRes.status === 'fulfilled' && Array.isArray(clarRes.value.clarifications)) {
        setClarificationsByRfp((prev) => ({ ...prev, [rfpId]: clarRes.value.clarifications }));
      }
    },
    [],
  );

  const hydratePreviewWorkspace = useCallback(() => {
    clearAllTenantState();
    const now = new Date().toISOString();
    setOrganization({
      id: 'preview_readonly_shell',
      name: 'UI Preview (No Database Connected)',
      industry: 'Self-Hosted Deployment Required',
      ownerId: 'preview_readonly',
      preferredModel: publicConfig.ollamaChatModel || 'qwen2.5:7b-instruct',
      hipaaStrictMode: true,
      phiPolicy: 'redact',
      retentionDays: 365,
      createdAt: now,
      updatedAt: now,
    });
    setMembers([]);
    setRfps([]);
    setSelectedRfpId(null);
    setSectionsByRfp({});
    setRequirementsByRfp({});
    setKbDocuments([]);
    setKbVersionsByDoc({});
    setKbChunks([]);
    setAuditLogs([]);
    setAuditChain(null);
    setDraftsByRfp({});
    setClarificationsByRfp({});
  }, [clearAllTenantState, publicConfig.ollamaChatModel]);

  const hydrateAuthenticatedWorkspace = useCallback(
    async (
      user: AppAuthUser,
      orgId: string,
      orgDisplayName: string,
      cfg: PublicClientConfig,
    ) => {
      setLoadingWorkspace(true);
      clearAllTenantState();
      try {
        const [policyRes, rfpsRes, kbRes] = await Promise.all([
          apiRequest<{
            policy: {
              preferredModel: string;
              hipaaStrictMode: boolean;
              phiPolicy: PhiPolicyMode;
              retentionDays: number;
              dualSignOffCategories: RequirementCategory[];
            };
          }>(cfg, `/api/orgs/${encodeURIComponent(orgId)}/policy`),
          apiRequest<{ items: RfpDocument[] }>(
            cfg,
            `/api/orgs/${encodeURIComponent(orgId)}/rfps?page=1&pageSize=100`,
          ),
          apiRequest<{ items: KbDocument[] }>(
            cfg,
            `/api/orgs/${encodeURIComponent(orgId)}/kb/documents?page=1&pageSize=100`,
          ),
        ]);

        const now = new Date().toISOString();
        const org: Organization = {
          id: orgId,
          name: orgDisplayName || 'Self-Hosted RFP Workspace',
          ownerId: user.uid,
          industry: 'Enterprise Proposals & Bid Operations',
          hipaaStrictMode: policyRes.policy.hipaaStrictMode,
          retentionDays: policyRes.policy.retentionDays,
          preferredModel: policyRes.policy.preferredModel,
          phiPolicy: policyRes.policy.phiPolicy,
          dualSignOffCategories: policyRes.policy.dualSignOffCategories,
          createdAt: now,
          updatedAt: now,
        };
        setOrganization(org);
        setRfps(rfpsRes.items ?? []);
        setKbDocuments(kbRes.items ?? []);

        if (rfpsRes.items && rfpsRes.items.length > 0) {
          const firstId = rfpsRes.items[0].id;
          setSelectedRfpId(firstId);
          const [detailRes, reqsRes] = await Promise.all([
            apiRequest<{ rfp: RfpDocument; sections: RfpSection[] }>(
              cfg,
              `/api/orgs/${encodeURIComponent(orgId)}/rfps/${encodeURIComponent(firstId)}`,
            ),
            apiRequest<{ items: RfpRequirement[] }>(
              cfg,
              `/api/orgs/${encodeURIComponent(orgId)}/rfps/${encodeURIComponent(firstId)}/requirements?page=1&pageSize=200`,
            ),
          ]);
          setSectionsByRfp({ [firstId]: detailRes.sections ?? [] });
          setRequirementsByRfp({ [firstId]: reqsRes.items ?? [] });
          await hydrateRfpServerCollections(orgId, firstId, cfg);
        }

        await refreshServerGovernanceAndAnalytics(orgId, cfg);
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : 'Unable to load organization workspace.');
      } finally {
        setLoadingWorkspace(false);
      }
    },
    [clearAllTenantState, hydrateRfpServerCollections, refreshServerGovernanceAndAnalytics],
  );

  const applyAuthenticatedSession = useCallback(
    async (session: SessionSnapshot, cfg: PublicClientConfig) => {
      setAuthUser(session.user);
      setUserMemberships(session.memberships);
      setPreviewMode(false);
      const targetOrgId = session.activeOrgId ?? session.memberships[0]?.orgId ?? null;
      setActiveOrgId(targetOrgId);
      if (targetOrgId) {
        const membership = session.memberships.find((m) => m.orgId === targetOrgId);
        await hydrateAuthenticatedWorkspace(
          session.user,
          targetOrgId,
          membership?.orgName || 'Self-Hosted RFP Workspace',
          cfg,
        );
      } else {
        setAuthError(
          'Your account does not belong to an active organization yet. Ask an Org Admin for an invitation.',
        );
      }
    },
    [hydrateAuthenticatedWorkspace],
  );

  // Initial startup: load server config and runtime service availability first;
  // only check active DB session when PostgreSQL is configured so preview avoids spurious 401 console errors.
  useEffect(() => {
    let mounted = true;
    void (async () => {
      const [cfg, runtime, ai] = await Promise.all([
        fetchPublicClientConfig(),
        fetchRuntimeStatus(),
        fetchAiStatus(),
      ]);
      if (!mounted) return;
      setPublicConfig(cfg);
      if (runtime) setRuntimeStatus(runtime);
      if (ai) setAiStatus(ai);

      let boot: BootstrapStatus;
      let session: SessionSnapshot | null = null;
      if (cfg.databaseConfigured) {
        const [bootRes, sessionRes] = await Promise.all([
          fetchBootstrapStatus(),
          fetchCurrentSession(),
        ]);
        if (!mounted) return;
        boot = bootRes;
        session = sessionRes;
      } else {
        boot = {
          initialized: false,
          databaseAvailable: false,
          allowWebBootstrap: false,
          authProvider: cfg.authProvider,
          runtimeProfile: cfg.runtimeProfile,
        };
      }

      setBootstrapStatus(boot);
      setConfigLoaded(true);

      if (session) {
        setAuthReady(true);
        await applyAuthenticatedSession(session, cfg);
      } else {
        setAuthReady(true);
        if (previewMode) {
          hydratePreviewWorkspace();
        }
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  const handleLogin = async (params: { email: string; password: string }) => {
    setSigningIn(true);
    setAuthError(null);
    try {
      const session = await loginLocal(params);
      await applyAuthenticatedSession(session, publicConfig);
      await refreshAiStatus();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Invalid email or password.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleRegisterInvite = async (params: {
    oneTimeToken: string;
    displayName: string;
    password: string;
  }) => {
    setSigningIn(true);
    setAuthError(null);
    try {
      const session = await registerWithInvite(params);
      await applyAuthenticatedSession(session, publicConfig);
      await refreshAiStatus();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Unable to register using invite token.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleBootstrapAdmin = async (params: {
    orgName: string;
    email: string;
    displayName: string;
    password: string;
  }) => {
    setSigningIn(true);
    setAuthError(null);
    try {
      const session = await bootstrapInitialAdminWeb(params);
      setBootstrapStatus({
        initialized: true,
        databaseAvailable: true,
        allowWebBootstrap: false,
        authProvider: 'local',
      });
      await applyAuthenticatedSession(session, publicConfig);
      await refreshAiStatus();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Unable to initialize admin account.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleSwitchOrg = async (nextOrgId: string) => {
    if (!authUser || nextOrgId === activeOrgId) return;
    setActiveOrgId(nextOrgId);
    const membership = userMemberships.find((m) => m.orgId === nextOrgId);
    await hydrateAuthenticatedWorkspace(
      authUser,
      nextOrgId,
      membership?.orgName || 'Self-Hosted RFP Workspace',
      publicConfig,
    );
  };

  const handleSignOut = async () => {
    try {
      await logoutLocal();
    } finally {
      setAuthUser(null);
      setUserMemberships([]);
      setActiveOrgId(null);
      setPreviewMode(false);
      clearAllTenantState();
    }
  };

  const handleEnterPreview = () => {
    setPreviewMode(true);
    hydratePreviewWorkspace();
  };

  const handleExitPreviewToSignIn = () => {
    setPreviewMode(false);
    clearAllTenantState();
  };

  const handleSelectRfp = async (rfpId: string) => {
    setSelectedRfpId(rfpId);
    if (isCloudMode && organization) {
      if (!requirementsByRfp[rfpId]) {
        setLoadingRfpDetails(true);
        try {
          const [detailRes, reqsRes] = await Promise.all([
            apiRequest<{ rfp: RfpDocument; sections: RfpSection[] }>(
              publicConfig,
              `/api/orgs/${encodeURIComponent(organization.id)}/rfps/${encodeURIComponent(rfpId)}`,
            ),
            apiRequest<{ items: RfpRequirement[] }>(
              publicConfig,
              `/api/orgs/${encodeURIComponent(organization.id)}/rfps/${encodeURIComponent(rfpId)}/requirements?page=1&pageSize=200`,
            ),
          ]);
          setSectionsByRfp((prev) => ({ ...prev, [rfpId]: detailRes.sections ?? [] }));
          setRequirementsByRfp((prev) => ({ ...prev, [rfpId]: reqsRes.items ?? [] }));
        } finally {
          setLoadingRfpDetails(false);
        }
      }
      await hydrateRfpServerCollections(organization.id, rfpId, publicConfig);
    }
  };

  const handleSeedSynthetic = async () => {
    setIngestError(
      'Synthetic demo datasets are disabled. Upload real RFP and Knowledge Base files in your self-hosted Docker Compose PostgreSQL environment.',
    );
  };

  const handleIngestRfp = async (payload: {
    file?: File;
    fileName?: string;
    textContent?: string;
    title?: string;
  }) => {
    if (!organization) return;
    setIngestingRfp(true);
    setIngestError(null);

    try {
      const ownerId = authUser?.uid ?? 'preview_user';
      const ownerEmail = authUser?.email ?? 'bid.director@enterprise-health.example';
      const fallbackRfpId = generateSafeId('rfp');
      const now = new Date().toISOString();

      let responseData: {
        rfpId?: string;
        rfp?: RfpDocument;
        parsed: ParsedDocumentResult;
        extraction?: {
          title: string;
          issuerName: string;
          submissionDeadline: string;
          responseFormatRules: string;
          mandatoryConditions: string[];
          coverageReport?: ExtractionCoverageReport;
          requirements: Array<{
            requirementCode: string;
            title: string;
            requirementText: string;
            category: RequirementCategory;
            isMandatory: boolean;
            responseFormat: string;
            deadlineNote: string;
            sourceCitation: string;
            sourceExcerpt: string;
            qualityFlags: RfpRequirement['qualityFlags'];
            conflictNotes: string;
            relatedRequirementIds?: string[];
            assignedDepartment: string;
          }>;
        };
      };

      if (isCloudMode && authUser) {
        setIngestStage('Validating file, enforcing pre-storage PHI policy & running extraction...');
        if (payload.file) {
          const fd = new FormData();
          fd.append('file', payload.file);
          fd.append('orgId', organization.id);
          fd.append('preferredModel', organization.preferredModel);
          fd.append('phiPolicy', organization.phiPolicy ?? 'redact');
          if (payload.title) fd.append('title', payload.title);
          responseData = await apiRequest<typeof responseData>(publicConfig, '/api/rfps/ingest', {
            method: 'POST',
            formData: fd,
          });
        } else {
          responseData = await apiRequest<typeof responseData>(publicConfig, '/api/rfps/ingest', {
            method: 'POST',
            body: {
              orgId: organization.id,
              preferredModel: organization.preferredModel,
              phiPolicy: organization.phiPolicy ?? 'redact',
              fileName: payload.fileName,
              textContent: payload.textContent,
              title: payload.title,
            },
          });
        }
      } else {
        setIngestStage('Parsing text sections locally in Preview Mode...');
        const parsed = await parsePreviewDocumentInBrowser({
          file: payload.file,
          fileName: payload.fileName,
          textContent: payload.textContent,
        });
        responseData = { parsed };
      }

      const { parsed, extraction } = responseData;
      const rfpId = responseData.rfp?.id || responseData.rfpId || fallbackRfpId;
      const sections: RfpSection[] = parsed.sections.map((s) => ({
        id: generateSafeId('sec'),
        orgId: organization.id,
        rfpId,
        ownerId,
        pageNumber: s.pageNumber,
        sectionLabel: s.sectionLabel,
        contentType: s.contentType,
        rawContent: s.rawContent,
        orderIndex: s.orderIndex,
        coordinateConfidence: s.coordinateConfidence,
        createdAt: now,
      }));

      const requirements: RfpRequirement[] = extraction
        ? extraction.requirements.map((r) => ({
            id: generateSafeId('req'),
            orgId: organization.id,
            rfpId,
            ownerId,
            requirementCode: r.requirementCode,
            title: r.title,
            requirementText: r.requirementText,
            category: r.category,
            isMandatory: r.isMandatory,
            responseFormat: r.responseFormat,
            deadlineNote: r.deadlineNote,
            sourceCitation: r.sourceCitation,
            sourceExcerpt: r.sourceExcerpt,
            qualityFlags: r.qualityFlags,
            conflictNotes: r.conflictNotes,
            relatedRequirementIds: r.relatedRequirementIds,
            verificationStatus: r.qualityFlags.length > 0 ? 'needs_clarification' : 'extracted',
            origin: 'ai_extracted',
            assignedDepartment: r.assignedDepartment,
            createdAt: now,
            updatedAt: now,
          }))
        : deriveRequirementsFromParsedSections(parsed, organization.id, rfpId, ownerId);

      const newRfp: RfpDocument = responseData.rfp ?? {
        id: rfpId,
        orgId: organization.id,
        ownerId,
        title: extraction?.title || payload.title || parsed.fileName.replace(/\.[^.]+$/, ''),
        issuerName: extraction?.issuerName || 'Uploaded Solicitation Issuer',
        fileName: parsed.fileName,
        fileType: parsed.fileType,
        fileSizeBytes: parsed.fileSizeBytes,
        sha256Hash: parsed.sha256Hash,
        status: 'ready',
        submissionDeadline: extraction?.submissionDeadline || 'Verify in Section 1',
        responseFormatRules:
          extraction?.responseFormatRules || 'Preserve original RFP numbering and format rules.',
        mandatoryConditions: extraction?.mandatoryConditions ?? [],
        pageCount: parsed.pageCount,
        tableCount: parsed.tableCount,
        requirementCount: requirements.length,
        flaggedCount: requirements.filter((r) => r.qualityFlags.length > 0).length,
        verifiedCount: 0,
        phiFlagCount: parsed.securityScan.phiFindings.length,
        injectionFlagCount: parsed.securityScan.injectionFindings.length,
        securitySummary: parsed.securityScan.summary,
        errorMessage: '',
        coverageReport: extraction?.coverageReport ?? {
          totalPages: parsed.pageCount,
          processedPages: parsed.pageCount,
          totalSections: parsed.sections.length,
          processedSections: parsed.sections.length,
          skippedSections: [],
          windowCount: 1,
          truncated: false,
          warnings: parsed.parseWarnings ?? [],
          modelUsed: isCloudMode ? organization.preferredModel : 'preview-local',
          phiPolicyApplied: organization.phiPolicy ?? 'redact',
          redactedCount: 0,
        },
        createdAt: now,
        updatedAt: now,
      };

      if (isCloudMode && authUser) {
        await refreshServerGovernanceAndAnalytics(organization.id, publicConfig);
      } else {
        setAuditLogs((prev) => [
          {
            id: generateSafeId('audit'),
            orgId: organization.id,
            actorUid: ownerId,
            actorEmail: ownerEmail,
            action: 'RFP_INGESTED',
            resourceType: 'rfp',
            resourceId: rfpId,
            summary: `Parsed ${parsed.fileName} (${parsed.pageCount}p, ${parsed.tableCount} tables, ${requirements.length} requirements).`,
            createdAt: now,
          },
          ...prev,
        ]);
      }

      setRfps((prev) => [newRfp, ...prev]);
      setSectionsByRfp((prev) => ({ ...prev, [rfpId]: sections }));
      setRequirementsByRfp((prev) => ({ ...prev, [rfpId]: requirements }));
      setSelectedRfpId(rfpId);
      setUploadRfpOpen(false);
      setActiveTab('rfps');
    } catch (err) {
      setIngestError(err instanceof Error ? err.message : 'Failed to process RFP document.');
    } finally {
      setIngestingRfp(false);
      setIngestStage('');
    }
  };

  const handleSaveRequirement = async (updated: RfpRequirement) => {
    if (!organization) return;
    const list = requirementsByRfp[updated.rfpId] ?? [];
    const nextItem: RfpRequirement = {
      ...updated,
      origin: 'human_edited',
      updatedAt: new Date().toISOString(),
    };
    const nextList = list.map((r) => (r.id === updated.id ? nextItem : r));
    const nextVerifiedCount = nextList.filter((r) => r.verificationStatus === 'verified').length;
    const nextFlaggedCount = nextList.filter((r) => r.qualityFlags.length > 0).length;

    if (isCloudMode && authUser) {
      await apiRequest<{ requirement: RfpRequirement }>(
        publicConfig,
        `/api/orgs/${encodeURIComponent(organization.id)}/rfps/${encodeURIComponent(updated.rfpId)}/requirements/${encodeURIComponent(updated.id)}`,
        {
          method: 'PATCH',
          body: {
            title: updated.title,
            requirementText: updated.requirementText,
            category: updated.category,
            isMandatory: updated.isMandatory,
            responseFormat: updated.responseFormat,
            deadlineNote: updated.deadlineNote,
            assignedDepartment: updated.assignedDepartment,
            verificationStatus: updated.verificationStatus,
            qualityFlags: updated.qualityFlags,
            conflictNotes: updated.conflictNotes,
          },
        },
      );
      await refreshServerGovernanceAndAnalytics(organization.id, publicConfig);
    } else {
      setAuditLogs((prev) => [
        {
          id: generateSafeId('audit'),
          orgId: organization.id,
          actorUid: 'preview_user',
          actorEmail: 'bid.director@enterprise-health.example',
          action: 'REQUIREMENT_UPDATED',
          resourceType: 'requirement',
          resourceId: updated.id,
          summary: `Updated ${updated.requirementCode} (${updated.verificationStatus}) — "${updated.title}".`,
          createdAt: new Date().toISOString(),
        },
        ...prev,
      ]);
    }

    setRequirementsByRfp((prev) => ({ ...prev, [updated.rfpId]: nextList }));
    setRfps((prev) =>
      prev.map((rfp) =>
        rfp.id === updated.rfpId
          ? { ...rfp, verifiedCount: nextVerifiedCount, flaggedCount: nextFlaggedCount }
          : rfp,
      ),
    );
  };

  const handleAddManualRequirement = async (
    rfpId: string,
    draft: Pick<
      RfpRequirement,
      | 'requirementCode'
      | 'title'
      | 'requirementText'
      | 'category'
      | 'isMandatory'
      | 'responseFormat'
      | 'deadlineNote'
      | 'sourceCitation'
      | 'assignedDepartment'
    >,
  ) => {
    if (!organization) return;
    const now = new Date().toISOString();
    const ownerId = authUser?.uid ?? 'preview_user';
    let newReq: RfpRequirement = {
      id: generateSafeId('req'),
      orgId: organization.id,
      rfpId,
      ownerId,
      ...draft,
      sourceExcerpt: draft.requirementText.slice(0, 300),
      qualityFlags: [],
      conflictNotes: '',
      verificationStatus: 'verified',
      origin: 'human_edited',
      createdAt: now,
      updatedAt: now,
    };

    if (isCloudMode && authUser) {
      const created = await apiRequest<{ requirement: RfpRequirement }>(
        publicConfig,
        `/api/orgs/${encodeURIComponent(organization.id)}/rfps/${encodeURIComponent(rfpId)}/requirements`,
        {
          method: 'POST',
          body: draft,
        },
      );
      newReq = created.requirement;
      await refreshServerGovernanceAndAnalytics(organization.id, publicConfig);
    }

    const currentList = requirementsByRfp[rfpId] ?? [];
    const nextList = [newReq, ...currentList];
    setRequirementsByRfp((prev) => ({ ...prev, [rfpId]: nextList }));
    setRfps((prev) =>
      prev.map((r) =>
        r.id === rfpId
          ? {
              ...r,
              requirementCount: nextList.length,
              verifiedCount: nextList.filter((x) => x.verificationStatus === 'verified').length,
            }
          : r,
      ),
    );
  };

  const handleLoadKbVersions = async (docId: string) => {
    if (!organization) return;
    if (isCloudMode && !kbVersionsByDoc[docId]) {
      const res = await apiRequest<{ versions: KbVersion[] }>(
        publicConfig,
        `/api/orgs/${encodeURIComponent(organization.id)}/kb/documents/${encodeURIComponent(docId)}/versions`,
      );
      setKbVersionsByDoc((prev) => ({ ...prev, [docId]: res.versions ?? [] }));
    }
  };

  const handleUploadKbDocument = async (payload: {
    existingDoc?: KbDocument;
    title: string;
    docType: KbDocType;
    department: string;
    tags: string[];
    effectiveDate: string;
    expiryDate: string;
    changeSummary: string;
    file?: File;
    fileName?: string;
    textContent?: string;
  }): Promise<{ reusedCount: number; newCount: number; totalChunks: number; indexingStatus?: string }> => {
    if (!organization) {
      throw new Error('Workspace not initialized.');
    }
    setUploadingKb(true);
    setKbError(null);

    try {
      const ownerId = authUser?.uid ?? 'preview_user';
      const ownerEmail = authUser?.email ?? 'bid.director@enterprise-health.example';
      const kbDocId = payload.existingDoc ? payload.existingDoc.id : generateSafeId('kb');
      const nextVersionNum = payload.existingDoc ? payload.existingDoc.currentVersion + 1 : 1;
      const now = new Date().toISOString();
      const existingDocChunks = payload.existingDoc
        ? kbChunks.filter((c) => c.kbDocId === payload.existingDoc!.id && c.isActive)
        : [];
      const existingHashes = existingDocChunks.map((c) => c.contentHash);

      let parsedFileName = payload.file?.name || payload.fileName || 'document.txt';
      let sha256Hash = `hash_${Date.now()}`;
      let finalNewChunks: KbChunk[] = [];
      let retiredChunkIds: string[] = [];
      let reusedCount = 0;
      let newCount = 0;
      let indexingStatus: KbDocument['indexingStatus'] = 'indexed';

      if (isCloudMode && authUser) {
        let json: {
          parsed: ParsedDocumentResult;
          reusedCount: number;
          newCount: number;
          indexingStatus?: KbDocument['indexingStatus'];
          chunks: Array<{
            chunkIndex: number;
            sectionHeading: string;
            pageNumber: number;
            content: string;
            contentHash: string;
            reused: boolean;
            embedding: number[] | null;
          }>;
        };

        if (payload.file) {
          const fd = new FormData();
          fd.append('file', payload.file);
          fd.append('orgId', organization.id);
          fd.append('kbDocId', kbDocId);
          fd.append('title', payload.title);
          fd.append('docType', payload.docType);
          fd.append('department', payload.department);
          fd.append('effectiveDate', payload.effectiveDate);
          fd.append('expiryDate', payload.expiryDate);
          fd.append('changeSummary', payload.changeSummary);
          fd.append('phiPolicy', organization.phiPolicy ?? 'redact');
          fd.append('existingHashes', JSON.stringify(existingHashes));
          json = await apiRequest<typeof json>(publicConfig, '/api/kb/process', {
            method: 'POST',
            formData: fd,
          });
        } else {
          json = await apiRequest<typeof json>(publicConfig, '/api/kb/process', {
            method: 'POST',
            body: {
              orgId: organization.id,
              kbDocId,
              title: payload.title,
              docType: payload.docType,
              department: payload.department,
              effectiveDate: payload.effectiveDate,
              expiryDate: payload.expiryDate,
              changeSummary: payload.changeSummary,
              phiPolicy: organization.phiPolicy ?? 'redact',
              fileName: parsedFileName,
              textContent: payload.textContent,
              existingHashes,
            },
          });
        }

        parsedFileName = json.parsed.fileName;
        sha256Hash = json.parsed.sha256Hash;
        reusedCount = Number(json.reusedCount ?? 0);
        newCount = Number(json.newCount ?? 0);
        indexingStatus = json.indexingStatus ?? 'indexed';

        const incomingHashSet = new Set((json.chunks ?? []).map((c) => c.contentHash));
        retiredChunkIds = existingDocChunks
          .filter((c) => !incomingHashSet.has(c.contentHash))
          .map((c) => c.id);

        finalNewChunks = (json.chunks ?? [])
          .filter((c) => !c.reused)
          .map((c) => ({
            id: generateSafeId('chk'),
            orgId: organization.id,
            kbDocId,
            kbDocTitle: payload.title,
            docType: payload.docType,
            department: payload.department,
            versionNumber: nextVersionNum,
            ownerId,
            chunkIndex: c.chunkIndex,
            sectionHeading: c.sectionHeading,
            pageNumber: c.pageNumber,
            content: c.content,
            contentHash: c.contentHash,
            docStatus: 'active',
            expiryDate: payload.expiryDate,
            isActive: true,
            embedding: c.embedding ?? [],
            createdAt: now,
          }));
      } else {
        const parsed = await parsePreviewDocumentInBrowser({
          file: payload.file,
          fileName: parsedFileName,
          textContent: payload.textContent,
        });
        parsedFileName = parsed.fileName;
        sha256Hash = parsed.sha256Hash;
        const candidates = buildChunksFromSections(parsed.sections);
        const diff = diffChunksForVersion(existingDocChunks, candidates);
        reusedCount = diff.reused.length;
        newCount = diff.added.length;
        retiredChunkIds = diff.retiredChunkIds;

        finalNewChunks = diff.added.map((c) => ({
          id: generateSafeId('chk'),
          orgId: organization.id,
          kbDocId,
          kbDocTitle: payload.title,
          docType: payload.docType,
          department: payload.department,
          versionNumber: nextVersionNum,
          ownerId,
          chunkIndex: c.chunkIndex,
          sectionHeading: c.sectionHeading,
          pageNumber: c.pageNumber,
          content: c.content,
          contentHash: c.contentHash,
          docStatus: 'active',
          expiryDate: payload.expiryDate,
          isActive: true,
          embedding: computeDeterministicFallbackVector(
            `${payload.title} ${c.sectionHeading} ${c.content}`,
          ),
          createdAt: now,
        }));
      }

      const totalChunks = reusedCount + finalNewChunks.length;
      const updatedDoc: KbDocument = {
        id: kbDocId,
        orgId: organization.id,
        ownerId,
        title: payload.title,
        docType: payload.docType,
        department: payload.department,
        tags: payload.tags,
        currentVersion: nextVersionNum,
        status: 'active',
        indexingStatus,
        effectiveDate: payload.effectiveDate,
        expiryDate: payload.expiryDate,
        sha256Hash,
        chunkCount: totalChunks,
        reusedChunkCount: reusedCount,
        newChunkCount: newCount,
        createdAt: payload.existingDoc?.createdAt ?? now,
        updatedAt: now,
      };

      const versionRecord: KbVersion = {
        id: generateSafeId('ver'),
        orgId: organization.id,
        kbDocId,
        ownerId,
        versionNumber: nextVersionNum,
        fileName: parsedFileName,
        sha256Hash,
        changeSummary: payload.changeSummary,
        chunkCount: totalChunks,
        reusedChunkCount: reusedCount,
        newChunkCount: newCount,
        createdAt: now,
      };

      if (isCloudMode && authUser) {
        await refreshServerGovernanceAndAnalytics(organization.id, publicConfig);
      } else {
        setAuditLogs((prev) => [
          {
            id: generateSafeId('audit'),
            orgId: organization.id,
            actorUid: ownerId,
            actorEmail: ownerEmail,
            action: payload.existingDoc ? 'KB_VERSION_UPDATED' : 'KB_DOCUMENT_ADDED',
            resourceType: 'kb_document',
            resourceId: kbDocId,
            summary: `Indexed "${updatedDoc.title}" v${nextVersionNum} (${reusedCount} unchanged chunks reused, ${newCount} new chunks indexed).`,
            createdAt: now,
          },
          ...prev,
        ]);
      }

      setKbDocuments((prev) =>
        payload.existingDoc
          ? prev.map((d) => (d.id === kbDocId ? updatedDoc : d))
          : [updatedDoc, ...prev],
      );
      setKbVersionsByDoc((prev) => ({
        ...prev,
        [kbDocId]: [versionRecord, ...(prev[kbDocId] ?? [])],
      }));
      const retiredSet = new Set(retiredChunkIds);
      setKbChunks((prev) => [
        ...prev.filter((c) => !retiredSet.has(c.id)),
        ...finalNewChunks,
      ]);

      return { reusedCount, newCount, totalChunks, indexingStatus };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to index Knowledge Base document.';
      setKbError(msg);
      throw err;
    } finally {
      setUploadingKb(false);
    }
  };

  const handleUpdateKbStatus = async (docId: string, status: KbDocStatus) => {
    if (!organization) return;
    if (isCloudMode && authUser) {
      await apiRequest<{ document: KbDocument }>(
        publicConfig,
        `/api/orgs/${encodeURIComponent(organization.id)}/kb/documents/${encodeURIComponent(docId)}/status`,
        {
          method: 'PATCH',
          body: { status },
        },
      );
      await refreshServerGovernanceAndAnalytics(organization.id, publicConfig);
    }
    setKbDocuments((prev) =>
      prev.map((d) => (d.id === docId ? { ...d, status, updatedAt: new Date().toISOString() } : d)),
    );
    setKbChunks((prev) =>
      prev.map((c) => (c.kbDocId === docId ? { ...c, docStatus: status } : c)),
    );
  };

  const handleRunHybridSearch = async (
    queryText: string,
    filters: {
      department: string;
      docType: KbDocType | 'all';
      includeOutdated: boolean;
      page?: number;
    },
  ): Promise<HybridSearchResponse> => {
    setSearchingKb(true);
    try {
      if (isCloudMode && authUser && organization) {
        // Server-authoritative hybrid search: NEVER posts client chunk corpus
        return await apiRequest<HybridSearchResponse>(
          publicConfig,
          `/api/orgs/${encodeURIComponent(organization.id)}/kb/search`,
          {
            method: 'POST',
            body: {
              query: queryText,
              department: filters.department,
              docType: filters.docType,
              includeOutdated: filters.includeOutdated,
              topK: 8,
              page: filters.page ?? 1,
              pageSize: 8,
            },
          },
        );
      }

      return runHybridSearch(queryText, kbChunks, null, {
        department: filters.department,
        docType: filters.docType,
        includeOutdated: filters.includeOutdated,
        topK: 8,
        page: filters.page ?? 1,
        pageSize: 8,
      });
    } finally {
      setSearchingKb(false);
    }
  };

  const handleSaveOrgSettings = async (
    updates: Pick<
      Organization,
      'name' | 'industry' | 'hipaaStrictMode' | 'retentionDays' | 'preferredModel' | 'phiPolicy'
    >,
  ) => {
    if (!organization) return;
    setSavingOrg(true);
    try {
      if (isCloudMode && authUser) {
        await apiRequest(
          publicConfig,
          `/api/orgs/${encodeURIComponent(organization.id)}/policy`,
          {
            method: 'PATCH',
            body: {
              preferredModel: updates.preferredModel,
              hipaaStrictMode: updates.hipaaStrictMode,
              phiPolicy: updates.phiPolicy ?? 'redact',
              retentionDays: updates.retentionDays,
            },
          },
        );
        await refreshServerGovernanceAndAnalytics(organization.id, publicConfig);
      } else {
        setAuditLogs((prev) => [
          {
            id: generateSafeId('audit'),
            orgId: organization.id,
            actorUid: 'preview_user',
            actorEmail: 'bid.director@enterprise-health.example',
            action: 'ORG_SETTINGS_UPDATED',
            resourceType: 'organization',
            resourceId: organization.id,
            summary: `Updated tenant profile "${updates.name}" (PHI Policy: ${updates.phiPolicy ?? 'redact'}, Model: ${updates.preferredModel}).`,
            createdAt: new Date().toISOString(),
          },
          ...prev,
        ]);
      }
      setOrganization({ ...organization, ...updates, updatedAt: new Date().toISOString() });
    } finally {
      setSavingOrg(false);
    }
  };

  const handleCreateInvite = async (payload: {
    email: string;
    role: UserRole;
    department: string;
  }): Promise<OrgInvite | void> => {
    if (!organization) return;
    if (isCloudMode && authUser) {
      const json = await apiRequest<{ invite: OrgInvite }>(
        publicConfig,
        `/api/orgs/${encodeURIComponent(organization.id)}/invites`,
        {
          method: 'POST',
          body: payload,
        },
      );
      setInvites((prev) => [json.invite, ...prev]);
      await refreshServerGovernanceAndAnalytics(organization.id, publicConfig);
      return json.invite;
    }
    const localInvite: OrgInvite = {
      id: generateSafeId('inv'),
      orgId: organization.id,
      email: payload.email.toLowerCase(),
      role: payload.role,
      department: payload.department,
      invitedByUid: 'preview_user',
      status: 'pending',
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      createdAt: new Date().toISOString(),
    };
    setInvites((prev) => [localInvite, ...prev]);
    setAuditLogs((prev) => [
      {
        id: generateSafeId('audit'),
        orgId: organization.id,
        actorUid: 'preview_user',
        actorEmail: 'bid.director@enterprise-health.example',
        action: 'ORG_INVITE_CREATED',
        resourceType: 'org_invite',
        resourceId: localInvite.id,
        summary: `Invited ${localInvite.email} as ${localInvite.role} (${localInvite.department}).`,
        createdAt: new Date().toISOString(),
      },
      ...prev,
    ]);
    return localInvite;
  };

  const handleRevokeInvite = async (inviteId: string) => {
    if (!organization) return;
    if (isCloudMode && authUser) {
      const res = await apiRequest<{ invite: OrgInvite }>(
        publicConfig,
        `/api/orgs/${encodeURIComponent(organization.id)}/invites/${encodeURIComponent(inviteId)}`,
        { method: 'DELETE' },
      );
      setInvites((prev) => prev.map((inv) => (inv.id === inviteId ? res.invite : inv)));
      await refreshServerGovernanceAndAnalytics(organization.id, publicConfig);
      return;
    }
    setInvites((prev) =>
      prev.map((inv) =>
        inv.id === inviteId
          ? { ...inv, status: 'revoked', revokedAt: new Date().toISOString() }
          : inv,
      ),
    );
  };

  const handleRetryJob = async (jobId: string) => {
    if (!organization || !isCloudMode) return;
    const res = await apiRequest<{ job: JobRecord }>(
      publicConfig,
      `/api/orgs/${encodeURIComponent(organization.id)}/jobs/${encodeURIComponent(jobId)}/retry`,
      { method: 'POST', body: {} },
    );
    setJobs((prev) => prev.map((j) => (j.id === jobId ? res.job : j)));
    await refreshServerGovernanceAndAnalytics(organization.id, publicConfig);
  };

  const handleGenerateDraft = async (
    req: RfpRequirement,
    options: { tone: DraftTone; length: DraftLength },
  ) => {
    if (!organization) return;
    setGeneratingReqId(req.id);
    try {
      let generatedDraft: ResponseDraft;
      if (isCloudMode && authUser) {
        const res = await apiRequest<{ draft: ResponseDraft }>(
          publicConfig,
          `/api/orgs/${encodeURIComponent(organization.id)}/rfps/${encodeURIComponent(req.rfpId)}/drafts/generate`,
          {
            method: 'POST',
            body: {
              requirementId: req.id,
              tone: options.tone,
              length: options.length,
            },
          },
        );
        generatedDraft = res.draft;
        await refreshServerGovernanceAndAnalytics(organization.id, publicConfig);
      } else {
        const searchRes = runHybridSearch(`${req.title} ${req.requirementText}`, kbChunks, null, {
          includeOutdated: true,
          topK: 6,
        });
        generatedDraft = buildGroundedDraftFromSearch({
          orgId: organization.id,
          rfpId: req.rfpId,
          requirement: req,
          searchResult: searchRes,
          tone: options.tone,
          length: options.length,
          actorName: 'Alex Rivera (Preview)',
          actorUid: 'preview_user',
        });
      }

      setDraftsByRfp((prev) => {
        const existingList = prev[req.rfpId] ?? [];
        const existing = existingList.find((d) => d.requirementId === req.id);
        const nextList = existing
          ? existingList.map((d) => (d.requirementId === req.id ? generatedDraft : d))
          : [generatedDraft, ...existingList];
        return { ...prev, [req.rfpId]: nextList };
      });
    } finally {
      setGeneratingReqId(null);
    }
  };

  const handleSaveDraftEdit = async (
    draft: ResponseDraft,
    nextContent: string,
    changeNote: string,
  ) => {
    if (!organization) return;

    if (isCloudMode && authUser) {
      const res = await apiRequest<{ draft: ResponseDraft }>(
        publicConfig,
        `/api/orgs/${encodeURIComponent(organization.id)}/drafts/${encodeURIComponent(draft.id)}`,
        {
          method: 'PATCH',
          body: {
            content: nextContent,
            changeNote,
            expectedLockVersion: draft.lockVersion,
          },
        },
      );
      setDraftsByRfp((prev) => ({
        ...prev,
        [draft.rfpId]: (prev[draft.rfpId] ?? []).map((d) => (d.id === draft.id ? res.draft : d)),
      }));
      await refreshServerGovernanceAndAnalytics(organization.id, publicConfig);
      return;
    }

    const updated = applyDraftEditWithInvalidation(draft, {
      content: nextContent,
      changeNote,
      actorUid: 'preview_user',
      actorName: 'Alex Rivera (Preview)',
    });
    setDraftsByRfp((prev) => ({
      ...prev,
      [draft.rfpId]: (prev[draft.rfpId] ?? []).map((d) => (d.id === draft.id ? updated : d)),
    }));
  };

  const handleTransitionDraft = async (
    draft: ResponseDraft,
    decision: 'submit_for_review' | 'approved' | 'changes_requested' | 'rejected',
    comment: string,
    overrideActor?: { uid: string; name: string; role: UserRole },
  ): Promise<string | null> => {
    if (!organization) return 'Workspace not initialized.';

    if (isCloudMode && authUser) {
      try {
        const res = await apiRequest<{ draft: ResponseDraft }>(
          publicConfig,
          `/api/orgs/${encodeURIComponent(organization.id)}/drafts/${encodeURIComponent(draft.id)}/decision`,
          {
            method: 'POST',
            body: {
              decision,
              comment,
              expectedLockVersion: draft.lockVersion,
            },
          },
        );
        setDraftsByRfp((prev) => ({
          ...prev,
          [draft.rfpId]: (prev[draft.rfpId] ?? []).map((d) => (d.id === draft.id ? res.draft : d)),
        }));
        await refreshServerGovernanceAndAnalytics(organization.id, publicConfig);
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : 'Workflow transition failed.';
      }
    }

    const actor = overrideActor ?? {
      uid: 'preview_user',
      name: 'Alex Rivera (Preview)',
      role: 'admin' as UserRole,
    };
    const result = applyApprovalDecision(draft, actor, decision, comment);
    if (result.error) return result.error;

    setDraftsByRfp((prev) => ({
      ...prev,
      [draft.rfpId]: (prev[draft.rfpId] ?? []).map((d) => (d.id === draft.id ? result.draft : d)),
    }));

    setAuditLogs((prev) => [
      {
        id: generateSafeId('audit'),
        orgId: organization.id,
        actorUid: actor.uid,
        actorEmail: 'bid.director@enterprise-health.example',
        action: `DRAFT_${decision.toUpperCase()}`,
        resourceType: 'response_draft',
        resourceId: draft.id,
        summary: `${draft.requirementCode}: ${decision.replace('_', ' ')} by ${actor.name} (status=${result.draft.status}).`,
        createdAt: new Date().toISOString(),
      },
      ...prev,
    ]);
    return null;
  };

  const handleAddDraftComment = async (draft: ResponseDraft, body: string) => {
    if (!organization) return;

    if (isCloudMode && authUser) {
      const res = await apiRequest<{ draft: ResponseDraft }>(
        publicConfig,
        `/api/orgs/${encodeURIComponent(organization.id)}/drafts/${encodeURIComponent(draft.id)}/comments`,
        {
          method: 'POST',
          body: { body },
        },
      );
      setDraftsByRfp((prev) => ({
        ...prev,
        [draft.rfpId]: (prev[draft.rfpId] ?? []).map((d) => (d.id === draft.id ? res.draft : d)),
      }));
      return;
    }

    const commentItem = {
      id: generateSafeId('cmt'),
      authorUid: 'preview_user',
      authorName: 'Alex Rivera (Preview)',
      authorRole: 'proposal_manager' as UserRole,
      body,
      createdAt: new Date().toISOString(),
      resolved: false,
    };
    setDraftsByRfp((prev) => ({
      ...prev,
      [draft.rfpId]: (prev[draft.rfpId] ?? []).map((d) =>
        d.id === draft.id ? { ...d, comments: [...d.comments, commentItem] } : d,
      ),
    }));
  };

  const handlePromoteDraftToKb = async (draft: ResponseDraft, req: RfpRequirement) => {
    if (!organization) return;

    if (isCloudMode && authUser) {
      const res = await apiRequest<{ document: KbDocument; draft: ResponseDraft }>(
        publicConfig,
        `/api/orgs/${encodeURIComponent(organization.id)}/drafts/${encodeURIComponent(draft.id)}/promote`,
        { method: 'POST', body: {} },
      );
      setKbDocuments((prev) => [res.document, ...prev]);
      setDraftsByRfp((prev) => ({
        ...prev,
        [draft.rfpId]: (prev[draft.rfpId] ?? []).map((d) => (d.id === draft.id ? res.draft : d)),
      }));
      await refreshServerGovernanceAndAnalytics(organization.id, publicConfig);
      return;
    }

    const now = new Date().toISOString();
    const kbDocId = generateSafeId('kb');
    const title = `Approved Answer — ${req.requirementCode}: ${req.title}`.slice(0, 180);
    const newDoc: KbDocument = {
      id: kbDocId,
      orgId: organization.id,
      ownerId: 'preview_user',
      title,
      docType: 'approved_answer',
      department: req.assignedDepartment || 'Proposal Management',
      tags: ['Approved Answer', req.category],
      currentVersion: 1,
      status: 'active',
      indexingStatus: 'indexed',
      effectiveDate: now.slice(0, 10),
      expiryDate: '2028-12-31',
      chunkCount: 1,
      reusedChunkCount: 0,
      newChunkCount: 1,
      sourceSystem: 'promoted_answer',
      createdAt: now,
      updatedAt: now,
    };
    const newChunk: KbChunk = {
      id: generateSafeId('chk'),
      orgId: organization.id,
      kbDocId,
      kbDocTitle: title,
      docType: 'approved_answer',
      department: newDoc.department,
      versionNumber: 1,
      ownerId: newDoc.ownerId,
      chunkIndex: 0,
      sectionHeading: req.title,
      pageNumber: 1,
      content: draft.content,
      contentHash: computeContentHash(`${req.title}\n${draft.content}`),
      docStatus: 'active',
      expiryDate: newDoc.expiryDate,
      isActive: true,
      embedding: computeDeterministicFallbackVector(`${title} ${draft.content}`),
      createdAt: now,
    };

    setKbDocuments((prev) => [newDoc, ...prev]);
    setKbChunks((prev) => [newChunk, ...prev]);
    setDraftsByRfp((prev) => ({
      ...prev,
      [draft.rfpId]: (prev[draft.rfpId] ?? []).map((d) =>
        d.id === draft.id ? { ...d, promotedToKbDocId: kbDocId } : d,
      ),
    }));
  };

  const handleUpdateClarification = (rfpId: string, updatedItem: BuyerClarificationItem) => {
    setClarificationsByRfp((prev) => {
      const base =
        prev[rfpId] ??
        buildBuyerClarificationsFromRequirements(rfpId, requirementsByRfp[rfpId] ?? []);
      return {
        ...prev,
        [rfpId]: base.map((item) => (item.id === updatedItem.id ? updatedItem : item)),
      };
    });

    if (isCloudMode && authUser && organization) {
      void apiRequest(
        publicConfig,
        `/api/orgs/${encodeURIComponent(organization.id)}/rfps/${encodeURIComponent(rfpId)}/clarifications/${encodeURIComponent(updatedItem.id)}`,
        {
          method: 'PATCH',
          body: {
            status: updatedItem.status,
            buyerAnswer: updatedItem.buyerAnswer,
          },
        },
      ).catch(() => {
        // Fallback: persist derived clarification if not yet stored server-side
        void apiRequest(
          publicConfig,
          `/api/orgs/${encodeURIComponent(organization.id)}/rfps/${encodeURIComponent(rfpId)}/clarifications`,
          {
            method: 'POST',
            body: {
              requirementId: updatedItem.requirementId,
              requirementCode: updatedItem.requirementCode,
              question: updatedItem.question,
              rationale: updatedItem.rationale,
              sourceCitation: updatedItem.sourceCitation,
            },
          },
        ).catch(() => undefined);
      });
    }
  };

  const handleExportPackage = async (rfp: RfpDocument, format: 'xlsx' | 'markdown') => {
    if (!organization) return;
    setExportingPackage(true);
    setExportError(null);
    setLastExportSha256(null);
    try {
      const reqs = requirementsByRfp[rfp.id] ?? [];
      const drafts = draftsByRfp[rfp.id] ?? [];

      const gate = evaluateExportGate(reqs, drafts);
      if (!gate.canExport) {
        throw new Error(
          `Export blocked: ${gate.blockingItems.length} mandatory requirement(s) are not approved.`,
        );
      }

      if (isCloudMode && authUser) {
        // Authoritative export: sends ONLY { orgName, rfpId, format } — never forged client drafts/approvals!
        const exportPayload = {
          orgName: organization.name,
          rfpId: rfp.id,
          format,
        };

        if (format === 'xlsx') {
          const { blob, sha256 } = await apiPostBlob(
            publicConfig,
            `/api/orgs/${encodeURIComponent(organization.id)}/exports/package`,
            exportPayload,
          );
          if (sha256) setLastExportSha256(sha256);
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${rfp.title.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)}_Compliance_Matrix.xlsx`;
          a.click();
          URL.revokeObjectURL(url);
        } else {
          const json = await apiRequest<{ markdown: string; sha256Hash?: string }>(
            publicConfig,
            `/api/orgs/${encodeURIComponent(organization.id)}/exports/package`,
            {
              method: 'POST',
              body: exportPayload,
            },
          );
          if (json.sha256Hash) setLastExportSha256(json.sha256Hash);
          const blob = new Blob([json.markdown], { type: 'text/markdown;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${rfp.title.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40)}_Proposal_Package.md`;
          a.click();
          URL.revokeObjectURL(url);
        }
        await refreshServerGovernanceAndAnalytics(organization.id, publicConfig);
      } else {
        // Preview-mode gated download with formula-injection neutralization
        const activeReqs = reqs.filter((r) => r.verificationStatus !== 'excluded');
        const draftMap = new Map(drafts.map((d) => [d.requirementId, d]));
        const safeCell = (s: string) => {
          const neutralized = /^[\t\r\n ]*[=+\-@]/.test(s) ? `'${s}` : s;
          return `"${neutralized.replace(/"/g, '""')}"`;
        };
        const body =
          format === 'xlsx'
            ? [
                'Req Code,Mandatory,Approval Status,Category,Department,Requirement,Response,Citations',
                ...activeReqs.map((r) => {
                  const d = draftMap.get(r.id);
                  const isApproved = d?.status === 'approved' && d.claimCheckPassed && !d.isGapNotice;
                  return [
                    safeCell(r.requirementCode),
                    r.isMandatory ? 'Yes' : 'No',
                    safeCell(isApproved ? 'Approved' : 'Unapproved / Not Included'),
                    safeCell(r.category),
                    safeCell(r.assignedDepartment),
                    safeCell(r.requirementText),
                    safeCell(isApproved ? d.content : ''),
                    safeCell(
                      isApproved
                        ? d.citations.map((c) => `${c.kbDocTitle} v${c.versionNumber}`).join('; ')
                        : '',
                    ),
                  ].join(',');
                }),
              ].join('\n')
            : [
                `# Proposal Response: ${rfp.title}`,
                `Organization: ${organization.name}`,
                '',
                ...activeReqs.map((r) => {
                  const d = draftMap.get(r.id);
                  const isApproved = d?.status === 'approved' && d.claimCheckPassed && !d.isGapNotice;
                  return `## ${r.requirementCode}: ${r.title}\n\n${isApproved ? d.content : '_Unapproved optional requirement — omitted from approved snapshot._'}\n`;
                }),
              ].join('\n');
        const blob = new Blob([body], {
          type: format === 'xlsx' ? 'text/csv;charset=utf-8' : 'text/markdown;charset=utf-8',
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download =
          format === 'xlsx' ? 'Meridian_Compliance_Matrix.csv' : 'Meridian_Proposal_Package.md';
        a.click();
        URL.revokeObjectURL(url);
      }
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Export failed.');
    } finally {
      setExportingPackage(false);
    }
  };

  const allDrafts = useMemo(() => Object.values(draftsByRfp).flat(), [draftsByRfp]);
  const kbExpiryAlerts = useMemo(
    () => computeKbExpiryAlerts(kbDocuments, allDrafts),
    [kbDocuments, allDrafts],
  );

  const activeRfpDrafts = useMemo(() => {
    const raw = selectedRfpId ? draftsByRfp[selectedRfpId] ?? [] : [];
    return raw.map((d) => ({
      ...d,
      staleSourceDocIds: detectStaleDraftSources(d, kbDocuments),
    }));
  }, [selectedRfpId, draftsByRfp, kbDocuments]);

  const allLoadedRequirements = useMemo(
    () => Object.values(requirementsByRfp).flat(),
    [requirementsByRfp],
  );

  const activeRfpSections = selectedRfpId ? sectionsByRfp[selectedRfpId] ?? [] : [];
  const activeRfpRequirements = selectedRfpId ? requirementsByRfp[selectedRfpId] ?? [] : [];

  const activeActorRole: UserRole = useMemo(() => {
    if (!authUser) return 'admin';
    const match = members.find((m) => m.uid === authUser.uid);
    return match?.role ?? 'admin';
  }, [authUser, members]);

  const allClarifications = useMemo(
    () => Object.values(clarificationsByRfp).flat(),
    [clarificationsByRfp],
  );
  const activeRfpClarifications = selectedRfpId ? clarificationsByRfp[selectedRfpId] ?? [] : [];
  const activeRfp = useMemo(
    () => rfps.find((r) => r.id === selectedRfpId) ?? rfps[0] ?? null,
    [rfps, selectedRfpId],
  );

  const navCounts = useMemo(
    () => ({
      rfps: rfps.length,
      kbDocs: kbDocuments.filter((d) => d.status === 'active').length,
      openClarifications: allClarifications.filter((c) => c.status !== 'answered').length,
      pendingApprovals: allDrafts.filter((d) => d.status === 'in_review').length,
    }),
    [rfps, kbDocuments, allClarifications, allDrafts],
  );

  if (!configLoaded || !authReady) {
    return (
      <div className="min-h-screen bg-[#f7f8f9] flex items-center justify-center text-xs font-medium text-slate-500">
        Initializing Meridian workspace...
      </div>
    );
  }

  if (!authUser && !previewMode) {
    return (
      <ToastProvider>
        <SignInGate
          publicConfig={publicConfig}
          bootstrapStatus={bootstrapStatus}
          runtimeStatus={runtimeStatus}
          aiStatus={aiStatus}
          onLogin={handleLogin}
          onRegisterInvite={handleRegisterInvite}
          onBootstrapAdmin={handleBootstrapAdmin}
          onEnterPreview={handleEnterPreview}
          signingIn={signingIn}
          authError={authError}
          onClearAuthError={() => setAuthError(null)}
        />
      </ToastProvider>
    );
  }

  if (loadingWorkspace || !organization) {
    return (
      <div className="min-h-screen bg-[#f7f8f9] flex items-center justify-center text-xs font-medium text-slate-500">
        Loading organization workspace...
      </div>
    );
  }

  const openUploadRfp = () => {
    setActiveTab('rfps');
    setIngestError(null);
    setUploadRfpOpen(true);
  };

  return (
    <ToastProvider>
      <AppShell
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        organization={organization}
        activeRfpTitle={activeRfp?.title ?? null}
        memberships={userMemberships}
        activeOrgId={activeOrgId ?? organization.id}
        onSwitchOrg={(orgId) => void handleSwitchOrg(orgId)}
        userDisplayName={authUser?.displayName || authUser?.email || 'Workspace Preview'}
        userEmail={authUser?.email || 'preview@meridian.local'}
        userRole={activeActorRole}
        isCloudMode={isCloudMode}
        publicConfig={publicConfig}
        navCounts={navCounts}
        onOpenCommandPalette={() => setCommandPaletteOpen(true)}
        onOpenUploadRfp={openUploadRfp}
        onSignOut={() => void handleSignOut()}
        onExitPreview={handleExitPreviewToSignIn}
      >
        {activeTab === 'overview' && (
          <OverviewView
            organization={organization}
            rfps={rfps}
            allRequirements={allLoadedRequirements}
            allDrafts={allDrafts}
            allClarifications={allClarifications}
            kbDocuments={kbDocuments}
            kbChunks={kbChunks}
            auditLogs={auditLogs}
            orgAnalytics={orgAnalytics}
            onOpenRfp={(id) => {
              void handleSelectRfp(id);
              setActiveTab('rfps');
            }}
            onNavigate={(tab) => setActiveTab(tab)}
            onOpenUploadRfp={openUploadRfp}
            onSeedSynthetic={handleSeedSynthetic}
            seeding={seedingPack}
          />
        )}

        {activeTab === 'rfps' && (
          <RfpWorkbenchView
            rfps={rfps}
            selectedRfpId={selectedRfpId}
            onSelectRfp={(id) => void handleSelectRfp(id)}
            sections={activeRfpSections}
            requirements={activeRfpRequirements}
            drafts={activeRfpDrafts}
            clarifications={activeRfpClarifications}
            loadingDetails={loadingRfpDetails}
            isUploadOpen={uploadRfpOpen}
            onSetUploadOpen={setUploadRfpOpen}
            onIngestRfp={handleIngestRfp}
            ingesting={ingestingRfp}
            ingestStage={ingestStage}
            ingestError={ingestError}
            onClearIngestError={() => setIngestError(null)}
            onSaveRequirement={handleSaveRequirement}
            onAddManualRequirement={handleAddManualRequirement}
            onTestKbEvidence={(q) => {
              setSearchSeedQuery(q);
              setActiveTab('search');
            }}
            onOpenDrafting={() => setActiveTab('drafting')}
            onOpenClarifications={() => setActiveTab('clarifications')}
            isCloudMode={isCloudMode}
          />
        )}

        {activeTab === 'kb' && (
          <KnowledgeBaseView
            documents={kbDocuments}
            chunks={kbChunks}
            versionsByDoc={kbVersionsByDoc}
            expiryAlerts={kbExpiryAlerts}
            onLoadVersions={handleLoadKbVersions}
            onUploadKbDocument={handleUploadKbDocument}
            onUpdateKbStatus={handleUpdateKbStatus}
            uploadingKb={uploadingKb}
            kbError={kbError}
            onClearKbError={() => setKbError(null)}
          />
        )}

        {activeTab === 'search' && (
          <HybridSearchView
            initialQuery={searchSeedQuery}
            onRunSearch={handleRunHybridSearch}
            searching={searchingKb}
            totalActiveChunks={orgAnalytics?.totalIndexedChunks ?? kbChunks.length}
            isCloudMode={isCloudMode}
          />
        )}

        {activeTab === 'drafting' && (
          <DraftingReviewView
            rfps={rfps}
            selectedRfpId={selectedRfpId}
            onSelectRfp={(id) => void handleSelectRfp(id)}
            requirements={activeRfpRequirements}
            drafts={activeRfpDrafts}
            activeActor={{
              uid: authUser?.uid ?? 'preview_user',
              name: authUser?.displayName || authUser?.email || 'Alex Rivera (Preview)',
              role: activeActorRole,
            }}
            isPreviewMode={!isCloudMode}
            onGenerateDraft={handleGenerateDraft}
            onSaveDraftEdit={handleSaveDraftEdit}
            onTransitionDraft={handleTransitionDraft}
            onAddComment={handleAddDraftComment}
            onPromoteDraftToKb={handlePromoteDraftToKb}
            onGoToKb={() => setActiveTab('kb')}
            generatingReqId={generatingReqId}
          />
        )}

        {activeTab === 'clarifications' && (
          <ClarificationsView
            rfps={rfps}
            selectedRfpId={selectedRfpId}
            onSelectRfp={(id) => void handleSelectRfp(id)}
            clarificationsByRfp={clarificationsByRfp}
            onUpdateClarification={handleUpdateClarification}
          />
        )}

        {activeTab === 'approvals' && (
          <ApprovalsView
            rfps={rfps}
            selectedRfpId={selectedRfpId}
            onSelectRfp={(id) => void handleSelectRfp(id)}
            requirementsByRfp={requirementsByRfp}
            draftsByRfp={draftsByRfp}
            activeActor={{
              uid: authUser?.uid ?? 'preview_user',
              name: authUser?.displayName || authUser?.email || 'Alex Rivera (Preview)',
              role: activeActorRole,
            }}
            isPreviewMode={!isCloudMode}
            lastExportSha256={lastExportSha256}
            onTransitionDraft={handleTransitionDraft}
            onExportPackage={handleExportPackage}
            onGoToDrafting={() => setActiveTab('drafting')}
            exporting={exportingPackage}
            exportError={exportError}
          />
        )}

        {activeTab === 'analytics' && (
          <AnalyticsView
            rfps={rfps}
            requirementsByRfp={requirementsByRfp}
            draftsByRfp={draftsByRfp}
            clarificationsByRfp={clarificationsByRfp}
            kbDocuments={kbDocuments}
            orgAnalytics={orgAnalytics}
          />
        )}

        {activeTab === 'team' && (
          <TeamAccessView
            members={members}
            invites={invites}
            onCreateInvite={handleCreateInvite}
            onRevokeInvite={handleRevokeInvite}
          />
        )}

        {activeTab === 'audit' && (
          <AuditLogView auditLogs={auditLogs} auditChain={auditChain} />
        )}

        {activeTab === 'settings' && (
          <SettingsView
            organization={organization}
            publicConfig={publicConfig}
            aiStatus={aiStatus}
            jobs={jobs}
            onSaveOrgSettings={handleSaveOrgSettings}
            onRetryJob={handleRetryJob}
            onRefreshAiStatus={refreshAiStatus}
            savingOrg={savingOrg}
          />
        )}
      </AppShell>

      <CommandPalette
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        onNavigate={setActiveTab}
        onOpenUploadRfp={openUploadRfp}
        onSelectRfp={(id) => void handleSelectRfp(id)}
        onRunSearchQuery={(q) => {
          setSearchSeedQuery(q);
          setActiveTab('search');
        }}
        rfps={rfps}
        requirements={allLoadedRequirements}
        kbDocuments={kbDocuments}
      />
    </ToastProvider>
  );
}

