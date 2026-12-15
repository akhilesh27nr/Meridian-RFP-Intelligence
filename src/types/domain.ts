export type UserRole =
  | 'admin'
  | 'org_admin'
  | 'proposal_manager'
  | 'sme_reviewer'
  | 'sme_contributor'
  | 'reviewer'
  | 'auditor'
  | 'viewer';

export type CanonicalRole =
  | 'org_admin'
  | 'proposal_manager'
  | 'sme_contributor'
  | 'reviewer'
  | 'auditor';

export type CoordinateConfidence = 'exact' | 'estimated' | 'unavailable';

export type RfpFileType = 'pdf' | 'docx' | 'xlsx' | 'txt';
export type RfpStatus = 'queued' | 'parsing' | 'extracting' | 'ready' | 'failed';
export type RequirementCategory =
  | 'business'
  | 'technical'
  | 'operational'
  | 'security'
  | 'compliance'
  | 'pricing'
  | 'legal';

export type QualityFlag = 'duplicate' | 'overlapping' | 'conflicting' | 'ambiguous';
export type VerificationStatus = 'extracted' | 'verified' | 'needs_clarification' | 'excluded';

export type KbDocType =
  | 'policy'
  | 'sop'
  | 'certification'
  | 'past_proposal'
  | 'approved_answer'
  | 'service_spec'
  | 'technical_doc';

export type KbDocStatus = 'active' | 'outdated' | 'archived' | 'superseded' | 'retired';
export type KbIndexingStatus =
  | 'queued'
  | 'parsing'
  | 'chunking'
  | 'embedding'
  | 'indexed'
  | 'failed'
  | 'review_needed';

export type EvidenceStrength = 'strong' | 'partial' | 'outdated' | 'missing';

export type PhiPolicyMode = 'block' | 'redact' | 'route_to_compliance';

export type DraftStatus = 'draft' | 'in_review' | 'changes_requested' | 'approved' | 'rejected';
export type DraftTone = 'formal_clinical' | 'executive_concise' | 'technical_detailed';
export type DraftLength = 'short' | 'standard' | 'comprehensive';

export interface UserProfile {
  uid: string;
  email: string;
  displayName: string;
  orgId: string;
  role: UserRole;
  department: string;
  createdAt: string;
  updatedAt: string;
}

export interface Organization {
  id: string;
  name: string;
  ownerId: string;
  industry: string;
  hipaaStrictMode: boolean;
  retentionDays: number;
  preferredModel: string;
  phiPolicy?: PhiPolicyMode;
  dualSignOffCategories?: RequirementCategory[];
  createdAt: string;
  updatedAt: string;
}

export interface OrgMember {
  uid: string;
  email?: string;
  displayName: string;
  role: UserRole;
  department: string;
  status?: 'active' | 'revoked';
  joinedAt: string;
}

export interface OrgInvite {
  id: string;
  orgId: string;
  email: string;
  role: UserRole;
  department: string;
  invitedByUid: string;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
  expiresAt: string;
  createdAt: string;
  acceptedAt?: string;
  revokedAt?: string;
}

export interface ExtractionCoverageReport {
  totalPages: number;
  processedPages: number;
  unreadablePages?: number[];
  totalSections: number;
  processedSections: number;
  skippedSections: Array<{ label: string; reason: string }>;
  failedSections?: Array<{ label: string; reason: string }>;
  windowCount: number;
  truncated: boolean;
  totalCharacters?: number;
  truncatedCharacters?: number;
  warnings: string[];
  modelUsed: string;
  phiPolicyApplied: PhiPolicyMode;
  redactedCount: number;
}

export interface RfpDocument {
  id: string;
  orgId: string;
  ownerId: string;
  title: string;
  issuerName: string;
  fileName: string;
  fileType: RfpFileType;
  fileSizeBytes: number;
  sha256Hash: string;
  storageObjectKey?: string;
  status: RfpStatus;
  submissionDeadline: string;
  responseFormatRules: string;
  mandatoryConditions: string[];
  pageCount: number;
  tableCount: number;
  requirementCount: number;
  flaggedCount: number;
  verifiedCount: number;
  phiFlagCount: number;
  injectionFlagCount: number;
  securitySummary: string;
  errorMessage: string;
  coverageReport?: ExtractionCoverageReport;
  createdAt: string;
  updatedAt: string;
}

export interface RfpSection {
  id: string;
  orgId: string;
  rfpId: string;
  ownerId: string;
  pageNumber: number;
  sectionLabel: string;
  contentType: 'text' | 'table' | 'metadata';
  rawContent: string;
  orderIndex: number;
  coordinateConfidence?: CoordinateConfidence;
  sheetName?: string;
  rowRange?: string;
  tableIndex?: number;
  wasSplit?: boolean;
  createdAt: string;
}

export interface RfpRequirement {
  id: string;
  orgId: string;
  rfpId: string;
  ownerId: string;
  requirementCode: string;
  title: string;
  requirementText: string;
  category: RequirementCategory;
  isMandatory: boolean;
  responseFormat: string;
  deadlineNote: string;
  sourceCitation: string;
  sourceExcerpt: string;
  coordinateConfidence?: CoordinateConfidence;
  qualityFlags: QualityFlag[];
  conflictNotes: string;
  relatedRequirementIds?: string[];
  verificationStatus: VerificationStatus;
  origin?: 'ai_extracted' | 'human_edited';
  assignedDepartment: string;
  lastEditedByUid?: string;
  lastEditedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface KbDocument {
  id: string;
  orgId: string;
  ownerId: string;
  title: string;
  docType: KbDocType;
  department: string;
  tags: string[];
  currentVersion: number;
  status: KbDocStatus;
  indexingStatus?: KbIndexingStatus;
  indexingError?: string;
  effectiveDate: string;
  expiryDate: string;
  chunkCount: number;
  reusedChunkCount: number;
  newChunkCount: number;
  sourceFileName?: string;
  sha256Hash?: string;
  storageObjectKey?: string;
  embeddingModel?: string;
  embeddingVersion?: string;
  embeddingDimensions?: number;
  sourceSystem?: 'manual' | 'sharepoint' | 'promoted_answer';
  externalSourceUrl?: string;
  createdAt: string;
  updatedAt: string;
}

export interface KbVersion {
  id: string;
  orgId: string;
  kbDocId: string;
  ownerId: string;
  versionNumber: number;
  fileName: string;
  sha256Hash: string;
  changeSummary: string;
  chunkCount: number;
  reusedChunkCount: number;
  newChunkCount: number;
  createdAt: string;
}

export interface KbChunk {
  id: string;
  orgId: string;
  kbDocId: string;
  kbDocTitle: string;
  docType: KbDocType;
  department: string;
  versionNumber: number;
  ownerId: string;
  chunkIndex: number;
  sectionHeading: string;
  pageNumber: number;
  coordinateConfidence?: CoordinateConfidence;
  content: string;
  contentHash: string;
  docStatus: KbDocStatus;
  effectiveDate?: string;
  expiryDate: string;
  isActive: boolean;
  embedding: number[];
  embeddingModel?: string;
  embeddingVersion?: string;
  embeddingDimensions?: number;
  createdAt: string;
}

export interface AuditLog {
  id: string;
  orgId: string;
  actorUid: string;
  actorEmail: string;
  action: string;
  resourceType: string;
  resourceId: string;
  summary: string;
  prevHash?: string;
  entryHash?: string;
  createdAt: string;
}

export interface SecurityFinding {
  kind: 'phi' | 'prompt_injection';
  severity: 'high' | 'medium';
  location: string;
  rule: string;
  snippet: string;
  startOffset?: number;
  endOffset?: number;
  sectionIndex?: number;
}

export interface SecurityScanResult {
  phiFindings: SecurityFinding[];
  injectionFindings: SecurityFinding[];
  summary: string;
  totalPhiMatches?: number;
  totalInjectionMatches?: number;
  truncatedScan?: boolean;
  scanIncomplete?: boolean;
  scannedChars?: number;
}

export interface ParsedSectionInput {
  pageNumber: number;
  sectionLabel: string;
  contentType: 'text' | 'table' | 'metadata';
  rawContent: string;
  orderIndex: number;
  coordinateConfidence?: CoordinateConfidence;
  sheetName?: string;
  rowRange?: string;
  tableIndex?: number;
  wasSplit?: boolean;
}

export interface ParsedDocumentResult {
  fileName: string;
  fileType: RfpFileType;
  fileSizeBytes: number;
  sha256Hash: string;
  pageCount: number;
  tableCount: number;
  sections: ParsedSectionInput[];
  fullText: string;
  securityScan: SecurityScanResult;
  parserProvider?: string;
  unreadablePages?: number[];
  coordinateConfidence?: CoordinateConfidence;
  parseWarnings?: string[];
  totalCharacters?: number;
  truncatedCharacters?: number;
}

export interface HybridSearchHit {
  chunk: KbChunk;
  lexicalScore: number;
  semanticScore: number;
  rrfScore: number;
  citationLabel: string;
  isOutdated: boolean;
  excludedReason?: string;
}

export interface HybridSearchResponse {
  query: string;
  evidenceStrength: EvidenceStrength;
  evidenceRationale: string;
  hits: HybridSearchHit[];
  usedSemanticVectors: boolean;
  totalCount?: number;
  page?: number;
  pageSize?: number;
  hasMore?: boolean;
  filteredOutdatedCount?: number;
  warnings?: string[];
}

export interface DraftCitation {
  kbDocId: string;
  kbDocTitle: string;
  versionNumber: number;
  pageNumber: number;
  sectionHeading: string;
  chunkId: string;
  excerpt: string;
  contentHash?: string;
}

export interface ClaimVerificationItem {
  sentenceIndex: number;
  claimText: string;
  supported: boolean;
  citedSources: string[];
  issueNote: string;
  matchedSourceLabels?: string[];
  unmatchedSourceLabels?: string[];
}

export interface DraftComment {
  id: string;
  authorUid: string;
  authorName: string;
  authorRole: UserRole;
  body: string;
  createdAt: string;
  resolved: boolean;
}

export interface DraftApprovalRecord {
  approverUid: string;
  approverName: string;
  approverRole: UserRole;
  decision: 'approved' | 'rejected' | 'changes_requested';
  comment: string;
  decidedAt: string;
  draftVersionNumber?: number;
  invalidatedAt?: string;
  invalidationReason?: string;
}

export interface DraftVersionSnapshot {
  versionNumber: number;
  content: string;
  citations: DraftCitation[];
  claimCheckPassed: boolean;
  unsupportedClaimCount: number;
  createdBy: string;
  createdAt: string;
  changeNote: string;
  evidenceSnapshotHash?: string;
}

export interface ResponseDraft {
  id: string;
  orgId: string;
  rfpId: string;
  requirementId: string;
  requirementCode: string;
  status: DraftStatus;
  tone: DraftTone;
  length: DraftLength;
  evidenceStrength: EvidenceStrength;
  isGapNotice: boolean;
  gapNoticeReason: string;
  assignedDepartment: string;
  authorUid?: string;
  authorName?: string;
  assignedReviewerUid?: string;
  content: string;
  citations: DraftCitation[];
  claims: ClaimVerificationItem[];
  unsupportedClaimCount: number;
  claimCheckPassed: boolean;
  requiresDualSignOff: boolean;
  approvals: DraftApprovalRecord[];
  comments: DraftComment[];
  versions: DraftVersionSnapshot[];
  currentVersion: number;
  lockVersion?: number;
  evidenceSnapshotHash?: string;
  approvalInvalidatedReason?: string;
  staleSourceDocIds: string[];
  promotedToKbDocId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BuyerClarificationItem {
  id: string;
  orgId?: string;
  rfpId: string;
  requirementId: string;
  requirementCode: string;
  question: string;
  rationale: string;
  sourceCitation: string;
  status: 'open' | 'submitted' | 'answered';
  buyerAnswer: string;
  createdByUid?: string;
  updatedAt?: string;
  createdAt: string;
}

export interface ExportGateBlockingItem {
  requirementId: string;
  requirementCode: string;
  title: string;
  assignedDepartment: string;
  reason: string;
}

export interface ExportGateReport {
  canExport: boolean;
  totalRequirements: number;
  mandatoryTotal: number;
  mandatoryApproved: number;
  unresolvedClaimsCount: number;
  staleEvidenceCount: number;
  blockingItems: ExportGateBlockingItem[];
  checkedAt: string;
}

export interface JobRecord {
  id: string;
  orgId: string;
  resourceId?: string;
  type: 'rfp_ingest' | 'kb_index' | 'sharepoint_sync' | 'proposal_export';
  status: RfpStatus;
  idempotencyKey: string;
  progressPct: number;
  stageMessage: string;
  attemptCount?: number;
  maxAttempts?: number;
  errorCode?: string;
  errorMessage?: string;
  nextRetryAt?: string;
  deadLettered?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface KbExpiryAlert {
  kbDocId: string;
  title: string;
  department: string;
  expiryDate: string;
  daysRemaining: number;
  severity: 'expired' | '30d' | '60d' | '90d';
  impactedDraftCount: number;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface OrgAnalyticsSummary {
  orgId: string;
  refreshedAt: string;
  activeRfps: number;
  totalRequirements: number;
  mandatoryRequirements: number;
  mandatoryApproved: number;
  mandatoryBlockers: number;
  verifiedRequirements: number;
  flaggedRequirements: number;
  evidenceCoveragePct: number;
  approvalProgressPct: number;
  overdueRfps: number;
  activeKbDocs: number;
  expiringKbDocs: number;
  expiredKbDocs: number;
  totalIndexedChunks: number;
  openClarifications: number;
}
