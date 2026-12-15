import { computeContentHash, isChunkOutdated, tokenize } from './chunkingAndSearch.ts';
import type {
  BuyerClarificationItem,
  ClaimVerificationItem,
  DraftApprovalRecord,
  DraftCitation,
  DraftLength,
  DraftTone,
  ExportGateBlockingItem,
  ExportGateReport,
  HybridSearchResponse,
  KbDocument,
  KbExpiryAlert,
  RequirementCategory,
  ResponseDraft,
  RfpDocument,
  RfpRequirement,
  UserRole,
} from '../types/domain.ts';

export const DEFAULT_DUAL_SIGNOFF_CATEGORIES: RequirementCategory[] = [
  'pricing',
  'legal',
  'security',
  'compliance',
];

export function computeEvidenceSnapshotHash(citations: DraftCitation[]): string {
  const canonical = citations
    .map((c) => `${c.kbDocId}:v${c.versionNumber}:p${c.pageNumber}:${c.chunkId}:${c.contentHash || computeContentHash(c.excerpt)}`)
    .sort()
    .join('|');
  return computeContentHash(canonical || 'no_citations');
}

/**
 * Computes 90 / 60 / 30-day and already-expired alerts for Knowledge Base documents,
 * along with counts of active drafts that depend on each expiring/expired document.
 */
export function computeKbExpiryAlerts(
  kbDocuments: KbDocument[],
  drafts: ResponseDraft[],
  nowIso = new Date().toISOString(),
): KbExpiryAlert[] {
  const nowMs = Date.parse(nowIso.slice(0, 10) + 'T00:00:00Z');
  const alerts: KbExpiryAlert[] = [];

  for (const doc of kbDocuments) {
    if (doc.status === 'archived' || doc.status === 'retired') continue;
    if (!doc.expiryDate || !/^\d{4}-\d{2}-\d{2}/.test(doc.expiryDate)) {
      if (doc.status === 'outdated' || doc.status === 'superseded') {
        const impacted = drafts.filter((d) =>
          d.citations.some((c) => c.kbDocId === doc.id),
        ).length;
        alerts.push({
          kbDocId: doc.id,
          title: doc.title,
          department: doc.department,
          expiryDate: doc.expiryDate || 'Superseded',
          daysRemaining: -1,
          severity: 'expired',
          impactedDraftCount: impacted,
        });
      }
      continue;
    }

    const expMs = Date.parse(doc.expiryDate.slice(0, 10) + 'T00:00:00Z');
    const daysRemaining = Math.floor((expMs - nowMs) / (24 * 60 * 60 * 1000));

    let severity: KbExpiryAlert['severity'] | null = null;
    if (doc.status === 'outdated' || doc.status === 'superseded' || daysRemaining < 0) {
      severity = 'expired';
    } else if (daysRemaining <= 30) {
      severity = '30d';
    } else if (daysRemaining <= 60) {
      severity = '60d';
    } else if (daysRemaining <= 90) {
      severity = '90d';
    }

    if (severity) {
      const impacted = drafts.filter((d) =>
        d.citations.some((c) => c.kbDocId === doc.id),
      ).length;
      alerts.push({
        kbDocId: doc.id,
        title: doc.title,
        department: doc.department,
        expiryDate: doc.expiryDate,
        daysRemaining,
        severity,
        impactedDraftCount: impacted,
      });
    }
  }

  return alerts.sort((a, b) => a.daysRemaining - b.daysRemaining);
}

/**
 * Detects drafts that cite any expired, outdated, superseded, retired, or archived KB document.
 */
export function detectStaleDraftSources(
  draft: ResponseDraft,
  kbDocuments: KbDocument[],
  nowIso = new Date().toISOString(),
): string[] {
  const docMap = new Map(kbDocuments.map((d) => [d.id, d]));
  const staleIds = new Set<string>();

  for (const citation of draft.citations) {
    const doc = docMap.get(citation.kbDocId);
    if (!doc) continue;
    const expired = isChunkOutdated(
      { docStatus: doc.status, expiryDate: doc.expiryDate },
      nowIso,
    );
    if (expired || doc.currentVersion > citation.versionNumber) {
      staleIds.add(doc.id);
    }
  }

  return Array.from(staleIds);
}

export function requiresDualSignOff(
  category: RequirementCategory,
  configuredCategories: RequirementCategory[] = DEFAULT_DUAL_SIGNOFF_CATEGORIES,
): boolean {
  return configuredCategories.includes(category);
}

function matchCitationLabelToSources(label: string, citations: DraftCitation[]): DraftCitation[] {
  const lowerLabel = label.toLowerCase().trim();
  const titlePart = lowerLabel.split(/\s+v\d+/)[0].split(',')[0].trim();
  const pageMatch = lowerLabel.match(/p\.?\s*(\d+)/);
  const citedPage = pageMatch ? Number(pageMatch[1]) : null;

  return citations.filter((c) => {
    const docLower = c.kbDocTitle.toLowerCase();
    const titleMatches =
      lowerLabel.includes(docLower.slice(0, Math.min(18, docLower.length))) ||
      (titlePart.length >= 4 && docLower.includes(titlePart));
    if (!titleMatches) return false;
    if (citedPage !== null && c.pageNumber !== citedPage) {
      // Allow match if no exact page match exists for this document, checked below
      return false;
    }
    return true;
  });
}

/**
 * Second-pass deterministic Claim Checker verifying EVERY sentence strictly against
 * the specific KB source(s) cited in THAT sentence's inline brackets (not combined corpus):
 * 1. Must include an explicit source citation bracket `[Doc Title vN, p.X]` matching a real attached KB citation.
 * 2. Any numeric metrics/percentages/standards present in the sentence must appear in the
 *    specific cited source(s) referenced by that sentence.
 * 3. Non-stopword lexical overlap with that sentence's cited source(s) must meet minimum grounding ratio.
 */
export function verifyDraftClaimsDeterministically(
  content: string,
  citations: DraftCitation[],
): {
  claims: ClaimVerificationItem[];
  unsupportedClaimCount: number;
  claimCheckPassed: boolean;
} {
  const trimmed = content.trim();
  if (!trimmed) {
    return {
      claims: [],
      unsupportedClaimCount: 1,
      claimCheckPassed: false,
    };
  }

  const sentences = trimmed
    .replace(/\n+/g, ' ')
    .split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 12);

  const extractSpecificClaims = (txt: string): string[] => {
    const matches =
      txt.match(
        /\b(?:\d+(?:\.\d+)?%|\d+\s*(?:hours?|days?|minutes?|years?|months?)|hitrust\s*(?:r2|i1)?|soc\s*2(?:\s*type\s*ii)?|iso\s*27001|fedramp(?:\s*high)?|pci[\s-]*dss|aes-?256|tls\s*1\.\d|hipaa)\b/gi,
      ) ?? [];
    return matches.map((m) => m.toLowerCase().replace(/\s+/g, ' ').trim());
  };

  const citationRegex = /\[([^\]]+)\]/g;

  const claims: ClaimVerificationItem[] = sentences.map((sentence, idx) => {
    const citedBrackets: string[] = [];
    let match: RegExpExecArray | null;
    citationRegex.lastIndex = 0;
    while ((match = citationRegex.exec(sentence)) !== null) {
      citedBrackets.push(match[1].trim());
    }

    if (citations.length === 0) {
      return {
        sentenceIndex: idx,
        claimText: sentence,
        supported: false,
        citedSources: citedBrackets,
        matchedSourceLabels: [],
        unmatchedSourceLabels: citedBrackets,
        issueNote: 'No active Knowledge Base citations attached to substantiate this claim.',
      };
    }

    if (citedBrackets.length === 0) {
      return {
        sentenceIndex: idx,
        claimText: sentence,
        supported: false,
        citedSources: [],
        matchedSourceLabels: [],
        unmatchedSourceLabels: [],
        issueNote: 'Missing inline source citation bracket [Document Title vN, p.X].',
      };
    }

    // Resolve ONLY the specific sources cited in this sentence
    const sentenceMatchedCitations: DraftCitation[] = [];
    const matchedLabels: string[] = [];
    const unmatchedLabels: string[] = [];

    for (const label of citedBrackets) {
      let matched = matchCitationLabelToSources(label, citations);
      if (matched.length === 0) {
        // Fallback match by title only if page number wasn't explicitly specified in bracket
        const lowerLabel = label.toLowerCase();
        const hasPageNum = /p\.?\s*\d+/.test(lowerLabel);
        if (!hasPageNum) {
          matched = citations.filter((c) =>
            lowerLabel.includes(c.kbDocTitle.toLowerCase().slice(0, 18)) ||
            c.kbDocTitle.toLowerCase().includes(lowerLabel.split(' v')[0].trim()),
          );
        }
      }
      if (matched.length > 0) {
        matchedLabels.push(label);
        for (const m of matched) {
          if (!sentenceMatchedCitations.some((existing) => existing.chunkId === m.chunkId)) {
            sentenceMatchedCitations.push(m);
          }
        }
      } else {
        unmatchedLabels.push(label);
      }
    }

    if (sentenceMatchedCitations.length === 0) {
      return {
        sentenceIndex: idx,
        claimText: sentence,
        supported: false,
        citedSources: citedBrackets,
        matchedSourceLabels: [],
        unmatchedSourceLabels: unmatchedLabels,
        issueNote: `Citation "${citedBrackets[0]}" does not match any active retrieved KB source (title/page mismatch).`,
      };
    }

    const specificSourceText = sentenceMatchedCitations
      .map((c) => `${c.kbDocTitle} ${c.sectionHeading} ${c.excerpt}`)
      .join(' ')
      .toLowerCase();
    const specificSourceTokens = new Set(tokenize(specificSourceText));
    const specificSourceClaims = new Set(extractSpecificClaims(specificSourceText));

    const cleanSentenceNoBrackets = sentence.replace(/\[[^\]]+\]/g, '');
    const sentenceSpecifics = extractSpecificClaims(cleanSentenceNoBrackets);
    const unbackedSpecifics = sentenceSpecifics.filter((spec) => !specificSourceClaims.has(spec));

    if (unbackedSpecifics.length > 0) {
      return {
        sentenceIndex: idx,
        claimText: sentence,
        supported: false,
        citedSources: citedBrackets,
        matchedSourceLabels: matchedLabels,
        unmatchedSourceLabels: unmatchedLabels,
        issueNote: `Unsupported claim/metric not found in specifically cited source(s) [${matchedLabels.join('; ')}]: ${unbackedSpecifics.join(', ')}.`,
      };
    }

    const claimTokens = tokenize(cleanSentenceNoBrackets);
    const overlapped = claimTokens.filter((t) => specificSourceTokens.has(t)).length;
    const overlapRatio = claimTokens.length > 0 ? overlapped / claimTokens.length : 0;

    if (overlapRatio < 0.25) {
      return {
        sentenceIndex: idx,
        claimText: sentence,
        supported: false,
        citedSources: citedBrackets,
        matchedSourceLabels: matchedLabels,
        unmatchedSourceLabels: unmatchedLabels,
        issueNote: 'Low lexical grounding against the specifically cited excerpt; verify wording directly against source policy.',
      };
    }

    return {
      sentenceIndex: idx,
      claimText: sentence,
      supported: true,
      citedSources: citedBrackets,
      matchedSourceLabels: matchedLabels,
      unmatchedSourceLabels: unmatchedLabels,
      issueNote: '',
    };
  });

  const unsupportedClaimCount = claims.filter((c) => !c.supported).length;
  return {
    claims,
    unsupportedClaimCount,
    claimCheckPassed: claims.length > 0 && unsupportedClaimCount === 0,
  };
}

/**
 * Edits a draft's content or citations and AUTOMATICALLY invalidates prior approvals
 * whenever substantive content or evidence changes, preventing post-approval tampering.
 */
export function applyDraftEditWithInvalidation(
  draft: ResponseDraft,
  params: {
    content: string;
    citations?: DraftCitation[];
    actorUid: string;
    actorName: string;
    changeNote?: string;
    nowIso?: string;
  },
): ResponseDraft {
  const now = params.nowIso ?? new Date().toISOString();
  const nextCitations = params.citations ?? draft.citations;
  const nextContent = params.content;
  const nextEvidenceHash = computeEvidenceSnapshotHash(nextCitations);
  const contentChanged = nextContent.trim() !== draft.content.trim();
  const evidenceChanged = nextEvidenceHash !== (draft.evidenceSnapshotHash ?? computeEvidenceSnapshotHash(draft.citations));

  const verification = verifyDraftClaimsDeterministically(nextContent, nextCitations);
  const nextVersion = draft.currentVersion + 1;

  const hadActiveApprovals = draft.approvals.some((a) => a.decision === 'approved' && !a.invalidatedAt);
  const mustInvalidate = (contentChanged || evidenceChanged) && (hadActiveApprovals || draft.status === 'approved' || draft.status === 'in_review');

  const updatedApprovals: DraftApprovalRecord[] = mustInvalidate
    ? draft.approvals.map((a) =>
        a.decision === 'approved' && !a.invalidatedAt
          ? {
              ...a,
              invalidatedAt: now,
              invalidationReason: `Superseded by edit v${nextVersion} by ${params.actorName}.`,
            }
          : a,
      )
    : draft.approvals;

  const snapshot = {
    versionNumber: nextVersion,
    content: nextContent,
    citations: nextCitations,
    claimCheckPassed: verification.claimCheckPassed,
    unsupportedClaimCount: verification.unsupportedClaimCount,
    createdBy: params.actorName,
    createdAt: now,
    changeNote: params.changeNote?.trim() || 'Manual SME edit',
    evidenceSnapshotHash: nextEvidenceHash,
  };

  return {
    ...draft,
    status: mustInvalidate ? 'draft' : draft.status,
    content: nextContent,
    citations: nextCitations,
    claims: verification.claims,
    unsupportedClaimCount: verification.unsupportedClaimCount,
    claimCheckPassed: verification.claimCheckPassed,
    approvals: updatedApprovals,
    versions: [snapshot, ...draft.versions],
    currentVersion: nextVersion,
    evidenceSnapshotHash: nextEvidenceHash,
    approvalInvalidatedReason: mustInvalidate
      ? `Prior approvals invalidated after draft edit (v${nextVersion}). Re-submission and re-approval required.`
      : draft.approvalInvalidatedReason,
    updatedAt: now,
  };
}

/**
 * Generates a strictly grounded deterministic draft or blocks drafting with a Gap Notice
 * when evidence is missing or outdated.
 */
export function buildGroundedDraftFromSearch(params: {
  orgId: string;
  rfpId: string;
  requirement: RfpRequirement;
  searchResult: HybridSearchResponse;
  tone: DraftTone;
  length: DraftLength;
  actorName: string;
  actorUid?: string;
  dualSignOffCategories?: RequirementCategory[];
  modelGeneratedContent?: string;
  nowIso?: string;
}): ResponseDraft {
  const now = params.nowIso ?? new Date().toISOString();
  const activeHits = params.searchResult.hits.filter((h) => !h.isOutdated);
  const dualRequired = requiresDualSignOff(
    params.requirement.category,
    params.dualSignOffCategories ?? DEFAULT_DUAL_SIGNOFF_CATEGORIES,
  );

  if (
    params.searchResult.evidenceStrength === 'missing' ||
    params.searchResult.evidenceStrength === 'outdated' ||
    activeHits.length === 0
  ) {
    const gapReason =
      params.searchResult.evidenceStrength === 'outdated'
        ? `Draft blocked: only expired or superseded KB sources matched ("${params.searchResult.hits[0]?.chunk.kbDocTitle ?? 'Archived Policy'}"). ${params.requirement.assignedDepartment} must upload current documentation before a response can be drafted.`
        : `Draft blocked: no active approved Knowledge Base evidence substantiates ${params.requirement.requirementCode}. Assigned to ${params.requirement.assignedDepartment} to supply verified evidence.`;

    const draftId = `drf_${params.requirement.id}`;
    return {
      id: draftId,
      orgId: params.orgId,
      rfpId: params.rfpId,
      requirementId: params.requirement.id,
      requirementCode: params.requirement.requirementCode,
      status: 'draft',
      tone: params.tone,
      length: params.length,
      evidenceStrength: params.searchResult.evidenceStrength,
      isGapNotice: true,
      gapNoticeReason: gapReason,
      assignedDepartment: params.requirement.assignedDepartment || 'Proposal Management',
      authorUid: params.actorUid,
      authorName: params.actorName,
      content: '',
      citations: [],
      claims: [],
      unsupportedClaimCount: 0,
      claimCheckPassed: false,
      requiresDualSignOff: dualRequired,
      approvals: [],
      comments: [],
      versions: [],
      currentVersion: 0,
      lockVersion: 1,
      evidenceSnapshotHash: computeEvidenceSnapshotHash([]),
      staleSourceDocIds: [],
      createdAt: now,
      updatedAt: now,
    };
  }

  const maxSources = params.length === 'short' ? 1 : params.length === 'comprehensive' ? 3 : 2;
  const selectedHits = activeHits.slice(0, maxSources);
  const citations: DraftCitation[] = selectedHits.map((h) => ({
    kbDocId: h.chunk.kbDocId,
    kbDocTitle: h.chunk.kbDocTitle,
    versionNumber: h.chunk.versionNumber,
    pageNumber: h.chunk.pageNumber,
    sectionHeading: h.chunk.sectionHeading,
    chunkId: h.chunk.id,
    excerpt: h.chunk.content,
    contentHash: h.chunk.contentHash,
  }));

  let content = params.modelGeneratedContent?.trim() ?? '';
  if (!content) {
    const parts: string[] = [];
    for (const cit of citations) {
      const citationTag = `[${cit.kbDocTitle} v${cit.versionNumber}, p.${cit.pageNumber}]`;
      const excerptSentences = cit.excerpt
        .replace(/\n+/g, ' ')
        .split(/(?<=[.!?])\s+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 20);
      const takeCount = params.length === 'short' ? 1 : params.length === 'comprehensive' ? 3 : 2;
      const chosen = excerptSentences.slice(0, takeCount);
      for (const sentence of chosen) {
        const clean = sentence.replace(/[.!?]+$/, '');
        parts.push(`${clean} ${citationTag}.`);
      }
    }
    content = params.tone === 'executive_concise' ? parts.slice(0, 2).join(' ') : parts.join(' ');
  }

  const verification = verifyDraftClaimsDeterministically(content, citations);
  const evidenceSnapshotHash = computeEvidenceSnapshotHash(citations);
  const snapshot = {
    versionNumber: 1,
    content,
    citations,
    claimCheckPassed: verification.claimCheckPassed,
    unsupportedClaimCount: verification.unsupportedClaimCount,
    createdBy: params.actorName,
    createdAt: now,
    changeNote: `Generated grounded draft (${params.tone}, ${params.length})`,
    evidenceSnapshotHash,
  };

  return {
    id: `drf_${params.requirement.id}`,
    orgId: params.orgId,
    rfpId: params.rfpId,
    requirementId: params.requirement.id,
    requirementCode: params.requirement.requirementCode,
    status: 'draft',
    tone: params.tone,
    length: params.length,
    evidenceStrength: params.searchResult.evidenceStrength,
    isGapNotice: false,
    gapNoticeReason: '',
    assignedDepartment: params.requirement.assignedDepartment || 'Proposal Management',
    authorUid: params.actorUid,
    authorName: params.actorName,
    content,
    citations,
    claims: verification.claims,
    unsupportedClaimCount: verification.unsupportedClaimCount,
    claimCheckPassed: verification.claimCheckPassed,
    requiresDualSignOff: dualRequired,
    approvals: [],
    comments: [],
    versions: [snapshot],
    currentVersion: 1,
    lockVersion: 1,
    evidenceSnapshotHash,
    staleSourceDocIds: [],
    createdAt: now,
    updatedAt: now,
  };
}

export interface ApprovalTransitionResult {
  draft: ResponseDraft;
  error?: string;
}

/**
 * Counts only valid, non-invalidated approvals matching the current draft version.
 */
export function getActiveApprovalsForCurrentVersion(draft: ResponseDraft): DraftApprovalRecord[] {
  return draft.approvals.filter(
    (a) =>
      a.decision === 'approved' &&
      !a.invalidatedAt &&
      (a.draftVersionNumber === undefined || a.draftVersionNumber === draft.currentVersion),
  );
}

/**
 * Enforces the Review & Approval state machine:
 * - Blocks viewer/auditor roles from mutating or approving.
 * - Blocks Gap Notices, unresolved unsupported claims, and stale KB sources.
 * - Counts only non-invalidated approvals for the current draft version.
 * - Dual-sign-off categories require 2 DISTINCT approvers before reaching `approved`.
 */
export function applyApprovalDecision(
  draft: ResponseDraft,
  actor: { uid: string; name: string; role: UserRole },
  decision: 'submit_for_review' | 'approved' | 'changes_requested' | 'rejected',
  comment: string,
  nowIso = new Date().toISOString(),
): ApprovalTransitionResult {
  if (actor.role === 'viewer' || actor.role === 'auditor') {
    return { draft, error: 'Read-only / Auditor role cannot submit or approve proposal responses.' };
  }

  if (decision === 'submit_for_review') {
    if (draft.isGapNotice || !draft.content.trim()) {
      return { draft, error: 'Cannot submit a Gap Notice for review. Upload verified evidence and generate a grounded draft first.' };
    }
    if (draft.unsupportedClaimCount > 0 || !draft.claimCheckPassed) {
      return { draft, error: `Resolve ${draft.unsupportedClaimCount} unsupported claim(s) flagged by the Claim Checker before submitting for review.` };
    }
    if (draft.staleSourceDocIds.length > 0) {
      return { draft, error: 'Draft cites expired or superseded KB evidence. Refresh draft from current KB sources first.' };
    }
    return {
      draft: {
        ...draft,
        status: 'in_review',
        approvalInvalidatedReason: undefined,
        updatedAt: nowIso,
      },
    };
  }

  if (decision === 'changes_requested' || decision === 'rejected') {
    const record: DraftApprovalRecord = {
      approverUid: actor.uid,
      approverName: actor.name,
      approverRole: actor.role,
      decision,
      comment: comment.trim() || (decision === 'rejected' ? 'Rejected by reviewer.' : 'Changes requested.'),
      decidedAt: nowIso,
      draftVersionNumber: draft.currentVersion,
    };
    return {
      draft: {
        ...draft,
        status: decision,
        approvals: [...draft.approvals, record],
        updatedAt: nowIso,
      },
    };
  }

  // decision === 'approved'
  if (draft.isGapNotice || !draft.content.trim()) {
    return { draft, error: 'Cannot approve an empty draft or Gap Notice.' };
  }
  if (draft.unsupportedClaimCount > 0 || !draft.claimCheckPassed) {
    return { draft, error: 'Cannot approve a draft with unresolved unsupported claims.' };
  }
  if (draft.staleSourceDocIds.length > 0) {
    return { draft, error: 'Cannot approve a draft citing stale or expired Knowledge Base documents.' };
  }

  const priorValidApprovals = getActiveApprovalsForCurrentVersion(draft);
  if (priorValidApprovals.some((a) => a.approverUid === actor.uid)) {
    return {
      draft,
      error: draft.requiresDualSignOff
        ? 'Dual sign-off requires a second distinct approver; you have already signed off on this draft.'
        : 'You have already approved this draft version.',
    };
  }

  const record: DraftApprovalRecord = {
    approverUid: actor.uid,
    approverName: actor.name,
    approverRole: actor.role,
    decision: 'approved',
    comment: comment.trim() || 'Approved.',
    decidedAt: nowIso,
    draftVersionNumber: draft.currentVersion,
  };
  const nextApprovals = [...draft.approvals, record];
  const distinctApprovers = new Set(
    [...priorValidApprovals, record].map((a) => a.approverUid),
  ).size;

  const reachedFinalApproval = draft.requiresDualSignOff ? distinctApprovers >= 2 : distinctApprovers >= 1;

  return {
    draft: {
      ...draft,
      status: reachedFinalApproval ? 'approved' : 'in_review',
      approvals: nextApprovals,
      approvalInvalidatedReason: undefined,
      updatedAt: nowIso,
    },
  };
}

/**
 * Mechanical Export Gate:
 * Hard-blocks proposal export if ANY non-excluded mandatory requirement lacks an
 * approved, verified response with valid current-version sign-off(s).
 */
export function evaluateExportGate(
  requirements: RfpRequirement[],
  drafts: ResponseDraft[],
  nowIso = new Date().toISOString(),
): ExportGateReport {
  const activeReqs = requirements.filter((r) => r.verificationStatus !== 'excluded');
  const mandatoryReqs = activeReqs.filter((r) => r.isMandatory);
  const draftByReqId = new Map(drafts.map((d) => [d.requirementId, d]));

  const blockingItems: ExportGateBlockingItem[] = [];
  let mandatoryApproved = 0;
  let unresolvedClaimsCount = 0;
  let staleEvidenceCount = 0;

  for (const req of activeReqs) {
    const draft = draftByReqId.get(req.id);
    if (draft) {
      unresolvedClaimsCount += draft.unsupportedClaimCount;
      if (draft.staleSourceDocIds.length > 0) staleEvidenceCount += 1;
    }

    if (!req.isMandatory) continue;

    if (!draft) {
      blockingItems.push({
        requirementId: req.id,
        requirementCode: req.requirementCode,
        title: req.title,
        assignedDepartment: req.assignedDepartment,
        reason: 'No draft response exists yet.',
      });
      continue;
    }

    if (draft.isGapNotice) {
      blockingItems.push({
        requirementId: req.id,
        requirementCode: req.requirementCode,
        title: req.title,
        assignedDepartment: req.assignedDepartment,
        reason: 'Blocked by open Evidence Gap Notice (missing or outdated KB evidence).',
      });
      continue;
    }

    if (draft.unsupportedClaimCount > 0 || !draft.claimCheckPassed) {
      blockingItems.push({
        requirementId: req.id,
        requirementCode: req.requirementCode,
        title: req.title,
        assignedDepartment: req.assignedDepartment,
        reason: `${draft.unsupportedClaimCount} unsupported claim(s) must be resolved.`,
      });
      continue;
    }

    if (draft.staleSourceDocIds.length > 0) {
      blockingItems.push({
        requirementId: req.id,
        requirementCode: req.requirementCode,
        title: req.title,
        assignedDepartment: req.assignedDepartment,
        reason: 'Cites expired or superseded KB document(s); refresh and re-approve.',
      });
      continue;
    }

    const activeApprovals = getActiveApprovalsForCurrentVersion(draft);
    const distinctApprovers = new Set(activeApprovals.map((a) => a.approverUid)).size;
    const requiredApprovers = draft.requiresDualSignOff ? 2 : 1;

    if (draft.status !== 'approved' || distinctApprovers < requiredApprovers) {
      const reason =
        draft.requiresDualSignOff && distinctApprovers === 1
          ? 'Awaiting second distinct sign-off (dual sign-off required).'
          : `Current status is "${draft.status.replace('_', ' ')}" (${distinctApprovers}/${requiredApprovers} valid sign-off(s)) — must be Approved.`;
      blockingItems.push({
        requirementId: req.id,
        requirementCode: req.requirementCode,
        title: req.title,
        assignedDepartment: req.assignedDepartment,
        reason,
      });
      continue;
    }

    mandatoryApproved += 1;
  }

  return {
    canExport: mandatoryReqs.length > 0 && blockingItems.length === 0,
    totalRequirements: activeReqs.length,
    mandatoryTotal: mandatoryReqs.length,
    mandatoryApproved,
    unresolvedClaimsCount,
    staleEvidenceCount,
    blockingItems,
    checkedAt: nowIso,
  };
}

export function buildBuyerClarificationsFromRequirements(
  rfpId: string,
  requirements: RfpRequirement[],
  nowIso = new Date().toISOString(),
): BuyerClarificationItem[] {
  const flagged = requirements.filter(
    (r) =>
      r.verificationStatus === 'needs_clarification' ||
      r.qualityFlags.includes('conflicting') ||
      r.qualityFlags.includes('ambiguous') ||
      r.qualityFlags.includes('duplicate'),
  );

  return flagged.map((req) => {
    const flagStr = req.qualityFlags.length > 0 ? req.qualityFlags.join(', ') : 'clarification required';
    const question = req.qualityFlags.includes('conflicting')
      ? `Regarding ${req.requirementCode} (${req.sourceCitation}): please confirm which target requirement governs given the conflict noted: "${req.conflictNotes || req.title}".`
      : req.qualityFlags.includes('ambiguous')
        ? `Regarding ${req.requirementCode} (${req.sourceCitation}): please define the measurable acceptance threshold for "${req.title}".`
        : `Regarding ${req.requirementCode} (${req.sourceCitation}): please clarify whether this clause is consolidated with overlapping requirements in the RFP.`;

    return {
      id: `qa_${req.id}`,
      rfpId,
      requirementId: req.id,
      requirementCode: req.requirementCode,
      question,
      rationale: req.conflictNotes || `Flagged as ${flagStr}.`,
      sourceCitation: req.sourceCitation,
      status: 'open',
      buyerAnswer: '',
      createdAt: nowIso,
    };
  });
}

export interface DepartmentAnalyticsRow {
  department: string;
  totalAssigned: number;
  approved: number;
  inReview: number;
  gapNotices: number;
  pendingDraft: number;
}

export interface BidAnalyticsSummary {
  totalBids: number;
  totalRequirements: number;
  totalApprovedDrafts: number;
  totalGapNotices: number;
  overallCompletionPct: number;
  departments: DepartmentAnalyticsRow[];
  bidBreakdown: Array<{
    rfpId: string;
    title: string;
    deadline: string;
    mandatoryTotal: number;
    mandatoryApproved: number;
    completionPct: number;
    exportReady: boolean;
  }>;
}

export function computeBidAnalytics(
  rfps: RfpDocument[],
  requirementsByRfp: Record<string, RfpRequirement[]>,
  draftsByRfp: Record<string, ResponseDraft[]>,
): BidAnalyticsSummary {
  const deptMap = new Map<string, DepartmentAnalyticsRow>();
  let totalRequirements = 0;
  let totalApprovedDrafts = 0;
  let totalGapNotices = 0;

  const bidBreakdown = rfps.map((rfp) => {
    const reqs = (requirementsByRfp[rfp.id] ?? []).filter((r) => r.verificationStatus !== 'excluded');
    const drafts = draftsByRfp[rfp.id] ?? [];
    const draftMap = new Map(drafts.map((d) => [d.requirementId, d]));
    const gate = evaluateExportGate(reqs, drafts);

    totalRequirements += reqs.length;

    for (const req of reqs) {
      const dept = req.assignedDepartment || 'Proposal Management';
      const row = deptMap.get(dept) ?? {
        department: dept,
        totalAssigned: 0,
        approved: 0,
        inReview: 0,
        gapNotices: 0,
        pendingDraft: 0,
      };
      row.totalAssigned += 1;

      const d = draftMap.get(req.id);
      if (!d) {
        row.pendingDraft += 1;
      } else if (d.isGapNotice) {
        row.gapNotices += 1;
        totalGapNotices += 1;
      } else if (d.status === 'approved') {
        row.approved += 1;
        totalApprovedDrafts += 1;
      } else if (d.status === 'in_review') {
        row.inReview += 1;
      } else {
        row.pendingDraft += 1;
      }
      deptMap.set(dept, row);
    }

    const completionPct =
      gate.mandatoryTotal > 0 ? Math.round((gate.mandatoryApproved / gate.mandatoryTotal) * 100) : 0;

    return {
      rfpId: rfp.id,
      title: rfp.title,
      deadline: rfp.submissionDeadline,
      mandatoryTotal: gate.mandatoryTotal,
      mandatoryApproved: gate.mandatoryApproved,
      completionPct,
      exportReady: gate.canExport,
    };
  });

  const departments = Array.from(deptMap.values()).sort(
    (a, b) => b.gapNotices + b.pendingDraft + b.inReview - (a.gapNotices + a.pendingDraft + a.inReview),
  );

  return {
    totalBids: rfps.length,
    totalRequirements,
    totalApprovedDrafts,
    totalGapNotices,
    overallCompletionPct:
      totalRequirements > 0 ? Math.round((totalApprovedDrafts / totalRequirements) * 100) : 0,
    departments,
    bidBreakdown,
  };
}

export interface DiffLine {
  type: 'same' | 'added' | 'removed';
  text: string;
}

export function computeTextDiff(previousText: string, currentText: string): DiffLine[] {
  const prevLines = previousText
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const currLines = currentText
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const prevSet = new Set(prevLines);
  const currSet = new Set(currLines);
  const diff: DiffLine[] = [];

  for (const line of prevLines) {
    if (!currSet.has(line)) {
      diff.push({ type: 'removed', text: line });
    }
  }
  for (const line of currLines) {
    diff.push({ type: prevSet.has(line) ? 'same' : 'added', text: line });
  }
  return diff;
}
