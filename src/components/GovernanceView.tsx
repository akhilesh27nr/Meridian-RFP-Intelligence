import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Cpu,
  Lock,
  RefreshCw,
  Server,
  ShieldCheck,
  UserPlus,
  Users,
} from 'lucide-react';
import type { AiHealthStatus, PublicClientConfig } from '../lib/authClient';
import type {
  AuditLog,
  JobRecord,
  Organization,
  OrgInvite,
  OrgMember,
  PhiPolicyMode,
  UserRole,
} from '../types/domain';

const ROLE_LABELS: Record<UserRole, string> = {
  admin: 'Org Admin',
  org_admin: 'Org Admin',
  proposal_manager: 'Proposal Manager',
  sme_reviewer: 'SME Reviewer',
  sme_contributor: 'SME Contributor',
  reviewer: 'Reviewer',
  auditor: 'Auditor',
  viewer: 'Auditor / Viewer',
};

const LOCAL_OLLAMA_MODEL_OPTIONS = [
  'qwen2.5:7b-instruct',
  'llama3.1:8b',
  'mistral:7b-instruct',
  'phi4-mini',
];

export interface AuditChainVerification {
  valid: boolean;
  totalEntries: number;
  brokenAtId?: string;
  reason?: string;
}

interface GovernanceViewProps {
  organization: Organization;
  publicConfig: PublicClientConfig;
  aiStatus?: AiHealthStatus | null;
  members: OrgMember[];
  invites: OrgInvite[];
  jobs?: JobRecord[];
  auditLogs: AuditLog[];
  auditChain?: AuditChainVerification | null;
  onSaveOrgSettings: (
    updates: Pick<
      Organization,
      'name' | 'industry' | 'hipaaStrictMode' | 'retentionDays' | 'preferredModel' | 'phiPolicy'
    >,
  ) => Promise<void>;
  onCreateInvite: (payload: {
    email: string;
    role: UserRole;
    department: string;
  }) => Promise<(OrgInvite & { oneTimeToken?: string }) | void>;
  onRevokeInvite?: (inviteId: string) => Promise<void>;
  onRetryJob?: (jobId: string) => Promise<void>;
  onRefreshAiStatus?: () => Promise<void>;
  savingOrg: boolean;
}

export const GovernanceView: React.FC<GovernanceViewProps> = ({
  organization,
  publicConfig,
  aiStatus,
  members,
  invites,
  jobs = [],
  auditLogs,
  auditChain,
  onSaveOrgSettings,
  onCreateInvite,
  onRevokeInvite,
  onRetryJob,
  onRefreshAiStatus,
  savingOrg,
}) => {
  const [name, setName] = useState(organization.name);
  const [industry, setIndustry] = useState(organization.industry);
  const [hipaaStrictMode, setHipaaStrictMode] = useState(organization.hipaaStrictMode);
  const [phiPolicy, setPhiPolicy] = useState<PhiPolicyMode>(organization.phiPolicy ?? 'redact');
  const [retentionDays, setRetentionDays] = useState(organization.retentionDays);
  const [preferredModel, setPreferredModel] = useState(organization.preferredModel);
  const [savedNotice, setSavedNotice] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [logFilter, setLogFilter] = useState('');

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<UserRole>('sme_reviewer');
  const [inviteDept, setInviteDept] = useState('Security & Compliance');
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [latestInviteToken, setLatestInviteToken] = useState<{
    email: string;
    token: string;
  } | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [revokingInviteId, setRevokingInviteId] = useState<string | null>(null);
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);

  useEffect(() => {
    setName(organization.name);
    setIndustry(organization.industry);
    setHipaaStrictMode(organization.hipaaStrictMode);
    setPhiPolicy(organization.phiPolicy ?? 'redact');
    setRetentionDays(organization.retentionDays);
    setPreferredModel(organization.preferredModel);
  }, [
    organization.id,
    organization.name,
    organization.industry,
    organization.hipaaStrictMode,
    organization.phiPolicy,
    organization.retentionDays,
    organization.preferredModel,
  ]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaveError(null);
    try {
      await onSaveOrgSettings({
        name: name.trim(),
        industry: industry.trim(),
        hipaaStrictMode,
        phiPolicy,
        retentionDays: Number(retentionDays) || 365,
        preferredModel,
      });
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 3000);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Unable to save organization settings.');
    }
  };

  const handleInviteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setInviteError(null);
    setLatestInviteToken(null);
    if (!inviteEmail.trim() || !inviteEmail.includes('@')) {
      setInviteError('Enter a valid work email address.');
      return;
    }
    try {
      const created = await onCreateInvite({
        email: inviteEmail.trim(),
        role: inviteRole,
        department: inviteDept.trim() || 'Proposal Management',
      });
      if (created?.oneTimeToken) {
        setLatestInviteToken({ email: created.email, token: created.oneTimeToken });
      }
      setInviteEmail('');
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : 'Unable to create invite.');
    }
  };

  const handleCopyToken = async () => {
    if (!latestInviteToken) return;
    try {
      await navigator.clipboard.writeText(latestInviteToken.token);
      setCopiedToken(true);
      setTimeout(() => setCopiedToken(false), 2500);
    } catch {
      // Fallback: user can select text directly
    }
  };

  const handleRevoke = async (inviteId: string) => {
    if (!onRevokeInvite) return;
    setRevokingInviteId(inviteId);
    setInviteError(null);
    try {
      await onRevokeInvite(inviteId);
    } catch (err) {
      setInviteError(err instanceof Error ? err.message : 'Unable to revoke invite.');
    } finally {
      setRevokingInviteId(null);
    }
  };

  const handleRetryJobClick = async (jobId: string) => {
    if (!onRetryJob) return;
    setRetryingJobId(jobId);
    try {
      await onRetryJob(jobId);
    } finally {
      setRetryingJobId(null);
    }
  };

  const filteredLogs = auditLogs.filter((log) => {
    const q = logFilter.trim().toLowerCase();
    if (!q) return true;
    return (
      log.action.toLowerCase().includes(q) ||
      log.summary.toLowerCase().includes(q) ||
      log.actorEmail.toLowerCase().includes(q)
    );
  });

  const modelChoices = LOCAL_OLLAMA_MODEL_OPTIONS.includes(preferredModel)
    ? LOCAL_OLLAMA_MODEL_OPTIONS
    : [preferredModel, ...LOCAL_OLLAMA_MODEL_OPTIONS];

  const dbAvailable = publicConfig.persistenceProvider === 'postgres';

  const runtimeAdapters = [
    {
      label: 'Identity Provider',
      value:
        publicConfig.authProvider === 'entra_id'
          ? 'Microsoft Entra ID (Optional)'
          : dbAvailable
            ? 'Local Auth (scrypt + DB Sessions)'
            : 'Local Auth Unavailable (Requires PostgreSQL)',
      durable: dbAvailable,
    },
    {
      label: 'AI Model Runtime',
      value:
        publicConfig.aiProvider === 'azure_openai'
          ? 'Azure OpenAI (Optional)'
          : `Local Ollama (${publicConfig.ollamaChatModel})`,
      durable: aiStatus ? aiStatus.status === 'online' : false,
    },
    {
      label: 'Document Parser',
      value:
        publicConfig.parserProvider === 'azure_doc_intelligence'
          ? 'Azure Doc Intelligence (Optional)'
          : 'Local Node Parser (PDF/DOCX/XLSX)',
      durable: true,
    },
    {
      label: 'Document Storage',
      value:
        publicConfig.storageProvider === 'azure_blob'
          ? 'Azure Blob (Optional)'
          : !dbAvailable && publicConfig.runtimeProfile === 'aistudio_preview'
            ? 'Ephemeral Preview Sandbox'
            : publicConfig.storageProvider === 'memory'
              ? 'Ephemeral Memory Store'
              : 'Local Filesystem (Confined Dir)',
      durable:
        publicConfig.storageProvider !== 'memory' &&
        !(publicConfig.runtimeProfile === 'aistudio_preview' && !dbAvailable),
    },
    {
      label: 'Primary Database',
      value: dbAvailable
        ? `PostgreSQL 16+ (RLS, vector(${publicConfig.embeddingDimensions}))`
        : `PostgreSQL Unavailable (No Fallback)`,
      durable: dbAvailable,
    },
  ];

  const allSelfHostedDurable = runtimeAdapters.every((a) => a.durable);

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">
          Governance, Security & Audit Trail
        </h1>
        <p className="text-sm text-slate-600">
          Multi-tenant workspace configuration, fail-closed pre-storage PHI screening policies,
          role-based access directory, self-hosted runtime status, and tamper-evident audit logs.
        </p>
      </div>

      {/* Self-Hosted Runtime Architecture & Local Ollama Health */}
      <section className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
          <div className="flex items-center gap-2">
            <Server className="w-4 h-4 text-blue-700" aria-hidden="true" />
            <h2 className="text-base font-semibold text-slate-900">
              Self-Hosted Runtime Architecture & Local AI Status
            </h2>
          </div>
          <div className="flex items-center gap-3">
            {onRefreshAiStatus && (
              <button
                type="button"
                onClick={() => void onRefreshAiStatus()}
                className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900"
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                Check Ollama
              </button>
            )}
            <span
              className={`text-xs font-mono font-medium ${
                allSelfHostedDurable ? 'text-emerald-700' : 'text-amber-700'
              }`}
            >
              {dbAvailable
                ? 'SELF-HOSTED POSTGRESQL ACTIVE'
                : 'SERVICES UNAVAILABLE — NO IN-MEMORY FALLBACK'}
            </span>
          </div>
        </div>

        <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          {runtimeAdapters.map((adapter) => (
            <div
              key={adapter.label}
              className="p-3 bg-slate-50 border border-slate-200 rounded-md space-y-1"
            >
              <dt className="text-[11px] font-medium text-slate-500">{adapter.label}</dt>
              <dd className="text-xs font-semibold text-slate-900 leading-snug">{adapter.value}</dd>
              <dd
                className={`text-[11px] font-mono ${
                  adapter.durable ? 'text-emerald-700' : 'text-red-700'
                }`}
              >
                {adapter.durable ? 'Available' : 'Unavailable in Preview'}
              </dd>
            </div>
          ))}
        </dl>

        {aiStatus && (
          <div
            className={`p-3 border rounded-md text-xs leading-relaxed flex items-start gap-2.5 ${
              aiStatus.status === 'online'
                ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
                : 'bg-amber-50 border-amber-200 text-amber-900'
            }`}
          >
            <Cpu className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <p className="font-medium">{aiStatus.detail}</p>
              {aiStatus.installHint && (
                <pre className="p-2 bg-slate-900 text-slate-100 rounded text-[11px] font-mono overflow-x-auto">
                  {aiStatus.installHint}
                </pre>
              )}
            </div>
          </div>
        )}

        <div className="p-3 bg-slate-50 border border-slate-200 rounded-md text-xs text-slate-600 leading-relaxed flex items-start gap-2">
          <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0 mt-0.5" aria-hidden="true" />
          <span>
            Technical safeguards implemented in code include fail-closed pre-storage PHI screening,
            PostgreSQL Row-Level Security, scrypt password hashing, HttpOnly cookie + CSRF sessions,
            confined local filesystem storage, and hash-chained audit logging. This open-source
            self-hosted deployment does not claim formal HIPAA, HITRUST, or SOC 2 certification.
          </span>
        </div>
      </section>

      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Organization Settings */}
        <section className="xl:col-span-7 bg-white border border-slate-200 rounded-lg p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-slate-200 pb-3">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-blue-700" aria-hidden="true" />
              <h2 className="text-base font-semibold text-slate-900">
                Organization & Policy Enforcement
              </h2>
            </div>
            <span className="text-xs font-mono text-slate-500">Tenant: {organization.id}</span>
          </div>

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label htmlFor="org-name" className="block text-xs font-medium text-slate-700 mb-1">
                  White-Label Organization Name
                </label>
                <input
                  id="org-name"
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full h-9 px-3 text-sm border border-slate-300 rounded-md"
                />
              </div>
              <div>
                <label htmlFor="org-industry" className="block text-xs font-medium text-slate-700 mb-1">
                  Industry Domain
                </label>
                <input
                  id="org-industry"
                  type="text"
                  value={industry}
                  onChange={(e) => setIndustry(e.target.value)}
                  className="w-full h-9 px-3 text-sm border border-slate-300 rounded-md"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label htmlFor="org-model" className="block text-xs font-medium text-slate-700 mb-1">
                  Local Ollama Chat Model
                </label>
                <select
                  id="org-model"
                  value={preferredModel}
                  onChange={(e) => setPreferredModel(e.target.value)}
                  className="w-full h-9 px-2.5 text-xs font-mono border border-slate-300 rounded-md bg-white"
                >
                  {modelChoices.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="org-phi-policy" className="block text-xs font-medium text-slate-700 mb-1">
                  PHI Detection Policy
                </label>
                <select
                  id="org-phi-policy"
                  value={phiPolicy}
                  onChange={(e) => setPhiPolicy(e.target.value as PhiPolicyMode)}
                  className="w-full h-9 pl-2.5 pr-7 text-xs border border-slate-300 rounded-md bg-white"
                >
                  <option value="redact">Redact Pre-Storage</option>
                  <option value="block">Block Upload (422)</option>
                  <option value="route_to_compliance">Route to Compliance</option>
                </select>
              </div>
              <div>
                <label htmlFor="org-retention" className="block text-xs font-medium text-slate-700 mb-1">
                  Retention (Days)
                </label>
                <input
                  id="org-retention"
                  type="number"
                  min={30}
                  max={3650}
                  value={retentionDays}
                  onChange={(e) => setRetentionDays(Number(e.target.value))}
                  className="w-full h-9 px-3 text-sm font-mono tabular-nums border border-slate-300 rounded-md"
                />
              </div>
            </div>

            <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md flex items-start gap-3">
              <input
                id="org-hipaa"
                type="checkbox"
                checked={hipaaStrictMode}
                onChange={(e) => setHipaaStrictMode(e.target.checked)}
                className="mt-1 rounded border-slate-300"
              />
              <label htmlFor="org-hipaa" className="text-xs text-slate-700 space-y-0.5">
                <span className="block font-semibold text-slate-900">
                  Fail-Closed Pre-Storage PHI Screening & Prompt-Injection Boundary Enforcement
                </span>
                <span className="block text-slate-600">
                  Scans entire uploaded documents across overlapping windows for SSN, MRN, MBI, DOB,
                  and prompt-injection payloads before local storage or local AI invocation. Rejects
                  oversized/incomplete scans fail-closed (HTTP 422).
                </span>
              </label>
            </div>

            {saveError && (
              <p role="alert" className="text-xs text-red-700 bg-red-50 border border-red-200 p-2.5 rounded">
                {saveError}
              </p>
            )}

            <div className="flex items-center justify-between pt-2">
              {savedNotice ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700">
                  <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                  Organization policy settings saved & persisted
                </span>
              ) : (
                <span className="text-xs text-slate-500">
                  Dual sign-off enforced on Pricing, Legal, Security, and Compliance categories.
                </span>
              )}
              <button
                type="submit"
                disabled={savingOrg}
                className="px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 disabled:opacity-50"
              >
                {savingOrg ? 'Saving...' : 'Save Settings'}
              </button>
            </div>
          </form>
        </section>

        {/* RBAC Member Directory & Invites */}
        <section className="xl:col-span-5 bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center gap-2">
            <Users className="w-4 h-4 text-slate-600" aria-hidden="true" />
            <h2 className="text-base font-semibold text-slate-900">
              Role-Based Access & Invites ({members.length})
            </h2>
          </div>
          <div className="divide-y divide-slate-200">
            {members.map((m) => (
              <div key={m.uid} className="px-5 py-3 flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-900 truncate">{m.displayName}</p>
                  <p className="text-xs text-slate-500 truncate">
                    {m.department}
                    {m.email ? ` · ${m.email}` : ''}
                  </p>
                </div>
                <span className="text-xs font-mono text-slate-700 shrink-0">
                  {ROLE_LABELS[m.role] ?? m.role}
                </span>
              </div>
            ))}
          </div>

          <form
            onSubmit={(e) => void handleInviteSubmit(e)}
            className="p-4 bg-slate-50 border-t border-slate-200 space-y-2.5"
          >
            <p className="text-xs font-semibold text-slate-800 flex items-center gap-1.5">
              <UserPlus className="w-3.5 h-3.5" aria-hidden="true" />
              Invite Team Member (Hashed One-Time Token)
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                type="email"
                value={inviteEmail}
                onChange={(e) => setInviteEmail(e.target.value)}
                placeholder="colleague@organization.local"
                aria-label="Invite email address"
                className="h-8 px-2.5 text-xs bg-white border border-slate-300 rounded-md"
              />
              <select
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value as UserRole)}
                aria-label="Invite role"
                className="h-8 px-2 text-xs bg-white border border-slate-300 rounded-md"
              >
                <option value="proposal_manager">Proposal Manager</option>
                <option value="sme_reviewer">SME Reviewer</option>
                <option value="org_admin">Org Admin</option>
                <option value="auditor">Auditor</option>
              </select>
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={inviteDept}
                onChange={(e) => setInviteDept(e.target.value)}
                placeholder="Department"
                aria-label="Invite department"
                className="flex-1 h-8 px-2.5 text-xs bg-white border border-slate-300 rounded-md"
              />
              <button
                type="submit"
                className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-100"
              >
                Create Invite
              </button>
            </div>
            {inviteError && <p className="text-xs text-red-700">{inviteError}</p>}

            {latestInviteToken && (
              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-md space-y-1.5">
                <p className="text-xs font-semibold text-emerald-900">
                  One-time invite token generated for {latestInviteToken.email}
                </p>
                <p className="text-[11px] text-emerald-800">
                  Copy and share securely now — only the SHA-256 hash is stored in PostgreSQL:
                </p>
                <div className="flex items-center gap-2">
                  <code className="flex-1 p-1.5 bg-white border border-emerald-200 rounded text-[11px] font-mono text-slate-900 break-all">
                    {latestInviteToken.token}
                  </code>
                  <button
                    type="button"
                    onClick={() => void handleCopyToken()}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-emerald-900 bg-white border border-emerald-300 rounded hover:bg-emerald-100 shrink-0"
                  >
                    <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                    {copiedToken ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>
            )}

            {invites.length > 0 && (
              <div className="pt-2 space-y-1.5 border-t border-slate-200">
                {invites.slice(0, 5).map((inv) => (
                  <div
                    key={inv.id}
                    className="flex items-center justify-between gap-2 text-[11px] font-mono text-slate-600"
                  >
                    <span className="truncate">
                      <strong className="uppercase text-slate-800">{inv.status}</strong>: {inv.email}{' '}
                      ({ROLE_LABELS[inv.role] ?? inv.role} · exp {inv.expiresAt.slice(0, 10)})
                    </span>
                    {inv.status === 'pending' && onRevokeInvite && (
                      <button
                        type="button"
                        disabled={revokingInviteId === inv.id}
                        onClick={() => void handleRevoke(inv.id)}
                        className="text-red-700 hover:underline shrink-0 disabled:opacity-50"
                      >
                        {revokingInviteId === inv.id ? 'Revoking...' : 'Revoke'}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </form>
        </section>
      </div>

      {/* Durable Background Worker Queue */}
      {jobs.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
            <h2 className="text-base font-semibold text-slate-900">
              Background Processing Jobs ({jobs.length})
            </h2>
            <span className="text-xs font-mono text-slate-500">PostgreSQL Durable Queue</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                  <th className="py-2.5 px-5">Job ID</th>
                  <th className="py-2.5 px-3">Type</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3">Stage</th>
                  <th className="py-2.5 px-5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 text-xs">
                {jobs.slice(0, 10).map((job) => (
                  <tr key={job.id} className="hover:bg-slate-50">
                    <td className="py-2.5 px-5 font-mono text-slate-700 whitespace-nowrap">{job.id}</td>
                    <td className="py-2.5 px-3 font-mono text-slate-700 whitespace-nowrap">{job.type}</td>
                    <td className="py-2.5 px-3 font-mono whitespace-nowrap">
                      <span
                        className={
                          job.status === 'ready'
                            ? 'text-emerald-700 font-medium'
                            : job.status === 'failed'
                              ? 'text-red-700 font-medium'
                              : 'text-blue-700 font-medium'
                        }
                      >
                        {job.status} ({job.progressPct}%)
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-slate-600">
                      {job.stageMessage}
                      {job.errorMessage && (
                        <span className="block text-red-700 font-mono text-[11px] mt-0.5">
                          {job.errorCode}: {job.errorMessage}
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-5 text-right whitespace-nowrap">
                      {job.status === 'failed' && onRetryJob && (
                        <button
                          type="button"
                          disabled={retryingJobId === job.id}
                          onClick={() => void handleRetryJobClick(job.id)}
                          className="px-2.5 py-1 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded hover:bg-slate-100 disabled:opacity-50"
                        >
                          {retryingJobId === job.id ? 'Re-queuing...' : 'Retry'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Immutable Audit Trail */}
      <section className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-base font-semibold text-slate-900">
                Append-Only Hash-Chained Audit Log
              </h2>
              {auditChain && (
                <span
                  className={`inline-flex items-center gap-1 text-xs font-mono font-medium ${
                    auditChain.valid ? 'text-emerald-700' : 'text-red-700'
                  }`}
                >
                  {auditChain.valid ? (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                      Chain Verified ({auditChain.totalEntries} entries)
                    </>
                  ) : (
                    <>
                      <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
                      Chain Alert ({auditChain.brokenAtId || 'mismatch'})
                    </>
                  )}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500">
              Records authentication, ingestion, PHI policy enforcement, requirement verification,
              drafting, approvals, and server-authoritative export gate decisions.
            </p>
          </div>
          <input
            type="search"
            value={logFilter}
            onChange={(e) => setLogFilter(e.target.value)}
            placeholder="Filter audit trail..."
            aria-label="Filter audit logs"
            className="h-8 px-3 text-xs border border-slate-300 rounded-md w-56"
          />
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium text-slate-500">
                <th className="py-2.5 px-5">Timestamp</th>
                <th className="py-2.5 px-3">Action</th>
                <th className="py-2.5 px-3">Actor</th>
                <th className="py-2.5 px-5">Event Summary</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 text-xs">
              {filteredLogs.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-8 text-center text-slate-500">
                    No matching audit entries.
                  </td>
                </tr>
              ) : (
                filteredLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-50">
                    <td className="py-3 px-5 font-mono tabular-nums text-slate-500 whitespace-nowrap">
                      {new Date(log.createdAt).toLocaleString()}
                    </td>
                    <td className="py-3 px-3 font-mono font-medium text-slate-900 whitespace-nowrap">
                      {log.action}
                    </td>
                    <td className="py-3 px-3 text-slate-700 whitespace-nowrap">{log.actorEmail}</td>
                    <td className="py-3 px-5 text-slate-700">
                      <span>{log.summary}</span>
                      {log.entryHash && (
                        <span className="block font-mono text-[10px] text-slate-400 mt-0.5">
                          SHA-256: {log.entryHash.slice(0, 16)}…
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
