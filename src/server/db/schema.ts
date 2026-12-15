import {
  bigint,
  boolean,
  customType,
  date,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core';

const pgVector768 = customType<{ data: number[] | null; driverData: string | null }>({
  dataType() {
    return 'vector(768)';
  },
  toDriver(value: number[] | null): string | null {
    if (!value || value.length === 0) return null;
    return `[${value.join(',')}]`;
  },
  fromDriver(value: string | null): number[] | null {
    if (!value) return null;
    const trimmed = value.replace(/^\[|\]$/g, '').trim();
    if (!trimmed) return [];
    return trimmed.split(',').map((n) => Number(n));
  },
});

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  displayName: text('display_name').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const organizations = pgTable('organizations', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  ownerId: text('owner_id').notNull(),
  industry: text('industry').notNull().default('Healthcare & Life Sciences'),
  hipaaStrictMode: boolean('hipaa_strict_mode').notNull().default(true),
  phiPolicy: text('phi_policy').notNull().default('redact'),
  retentionDays: integer('retention_days').notNull().default(365),
  preferredModel: text('preferred_model').notNull().default('qwen2.5:7b-instruct'),
  dualSignoffCategories: text('dual_signoff_categories').array().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const authSessions = pgTable('auth_sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  orgId: text('org_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  csrfToken: text('csrf_token').notNull(),
  ipAddress: text('ip_address').notNull().default(''),
  userAgent: text('user_agent').notNull().default(''),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const orgMembers = pgTable(
  'org_members',
  {
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    email: text('email').notNull(),
    displayName: text('display_name').notNull(),
    role: text('role').notNull(),
    department: text('department').notNull().default('Proposal Management'),
    idpProvider: text('idp_provider').notNull().default('local'),
    status: text('status').notNull().default('active'),
    joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.userId] })],
);

export const orgInvites = pgTable('org_invites', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  role: text('role').notNull(),
  department: text('department').notNull(),
  invitedByUid: text('invited_by_uid').notNull(),
  tokenHash: text('token_hash'),
  status: text('status').notNull().default('pending'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const rfpDocuments = pgTable('rfp_documents', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  ownerId: text('owner_id').notNull(),
  title: text('title').notNull(),
  issuerName: text('issuer_name').notNull().default(''),
  fileName: text('file_name').notNull(),
  fileType: text('file_type').notNull(),
  fileSizeBytes: bigint('file_size_bytes', { mode: 'number' }).notNull(),
  storageObjectKey: text('storage_object_key').notNull(),
  sha256Hash: text('sha256_hash').notNull(),
  status: text('status').notNull(),
  submissionDeadline: text('submission_deadline').notNull().default(''),
  responseFormatRules: text('response_format_rules').notNull().default(''),
  mandatoryConditions: jsonb('mandatory_conditions').notNull().default([]),
  pageCount: integer('page_count').notNull().default(0),
  tableCount: integer('table_count').notNull().default(0),
  requirementCount: integer('requirement_count').notNull().default(0),
  flaggedCount: integer('flagged_count').notNull().default(0),
  verifiedCount: integer('verified_count').notNull().default(0),
  phiFlagCount: integer('phi_flag_count').notNull().default(0),
  injectionFlagCount: integer('injection_flag_count').notNull().default(0),
  securitySummary: text('security_summary').notNull().default(''),
  coverageReport: jsonb('coverage_report'),
  errorMessage: text('error_message').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const rfpSections = pgTable('rfp_sections', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  rfpId: text('rfp_id')
    .notNull()
    .references(() => rfpDocuments.id, { onDelete: 'cascade' }),
  pageNumber: integer('page_number').notNull(),
  sectionLabel: text('section_label').notNull(),
  contentType: text('content_type').notNull(),
  rawContent: text('raw_content').notNull(),
  orderIndex: integer('order_index').notNull(),
  coordinateConfidence: text('coordinate_confidence').notNull().default('exact'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const rfpRequirements = pgTable('rfp_requirements', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  rfpId: text('rfp_id')
    .notNull()
    .references(() => rfpDocuments.id, { onDelete: 'cascade' }),
  requirementCode: text('requirement_code').notNull(),
  title: text('title').notNull(),
  requirementText: text('requirement_text').notNull(),
  category: text('category').notNull(),
  isMandatory: boolean('is_mandatory').notNull().default(false),
  responseFormat: text('response_format').notNull().default(''),
  deadlineNote: text('deadline_note').notNull().default(''),
  sourceCitation: text('source_citation').notNull().default(''),
  sourceExcerpt: text('source_excerpt').notNull().default(''),
  coordinateConfidence: text('coordinate_confidence').notNull().default('exact'),
  qualityFlags: text('quality_flags').array().notNull(),
  conflictNotes: text('conflict_notes').notNull().default(''),
  relatedRequirementIds: text('related_requirement_ids').array().notNull(),
  verificationStatus: text('verification_status').notNull().default('extracted'),
  origin: text('origin').notNull().default('ai_extracted'),
  assignedDepartment: text('assigned_department').notNull().default('Proposal Management'),
  lastEditedByUid: text('last_edited_by_uid'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const kbDocuments = pgTable('kb_documents', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  ownerId: text('owner_id').notNull(),
  title: text('title').notNull(),
  docType: text('doc_type').notNull(),
  department: text('department').notNull(),
  tags: text('tags').array().notNull(),
  currentVersion: integer('current_version').notNull().default(1),
  status: text('status').notNull().default('active'),
  indexingStatus: text('indexing_status').notNull().default('indexed'),
  indexingError: text('indexing_error'),
  effectiveDate: date('effective_date'),
  expiryDate: date('expiry_date'),
  sourceSystem: text('source_system').notNull().default('manual'),
  externalSourceUrl: text('external_source_url'),
  storageObjectKey: text('storage_object_key'),
  sha256Hash: text('sha256_hash'),
  chunkCount: integer('chunk_count').notNull().default(0),
  reusedChunkCount: integer('reused_chunk_count').notNull().default(0),
  newChunkCount: integer('new_chunk_count').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const kbVersions = pgTable(
  'kb_versions',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    kbDocId: text('kb_doc_id')
      .notNull()
      .references(() => kbDocuments.id, { onDelete: 'cascade' }),
    versionNumber: integer('version_number').notNull(),
    fileName: text('file_name').notNull(),
    storageObjectKey: text('storage_object_key').notNull(),
    sha256Hash: text('sha256_hash').notNull(),
    changeSummary: text('change_summary').notNull().default(''),
    chunkCount: integer('chunk_count').notNull().default(0),
    reusedChunkCount: integer('reused_chunk_count').notNull().default(0),
    newChunkCount: integer('new_chunk_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.kbDocId, t.versionNumber)],
);

export const kbChunks = pgTable('kb_chunks', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  kbDocId: text('kb_doc_id')
    .notNull()
    .references(() => kbDocuments.id, { onDelete: 'cascade' }),
  kbDocTitle: text('kb_doc_title').notNull(),
  docType: text('doc_type').notNull(),
  department: text('department').notNull(),
  versionNumber: integer('version_number').notNull(),
  chunkIndex: integer('chunk_index').notNull(),
  sectionHeading: text('section_heading').notNull().default(''),
  pageNumber: integer('page_number').notNull().default(1),
  coordinateConfidence: text('coordinate_confidence').notNull().default('exact'),
  content: text('content').notNull(),
  contentHash: text('content_hash').notNull(),
  docStatus: text('doc_status').notNull().default('active'),
  expiryDate: date('expiry_date'),
  isActive: boolean('is_active').notNull().default(true),
  embedding: pgVector768('embedding'),
  embeddingModel: text('embedding_model'),
  embeddingVersion: text('embedding_version'),
  embeddingDimensions: integer('embedding_dimensions'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const responseDrafts = pgTable(
  'response_drafts',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    rfpId: text('rfp_id')
      .notNull()
      .references(() => rfpDocuments.id, { onDelete: 'cascade' }),
    requirementId: text('requirement_id')
      .notNull()
      .references(() => rfpRequirements.id, { onDelete: 'cascade' }),
    requirementCode: text('requirement_code').notNull(),
    status: text('status').notNull().default('draft'),
    tone: text('tone').notNull().default('formal_clinical'),
    length: text('length').notNull().default('standard'),
    evidenceStrength: text('evidence_strength').notNull(),
    isGapNotice: boolean('is_gap_notice').notNull().default(false),
    gapNoticeReason: text('gap_notice_reason').notNull().default(''),
    assignedDepartment: text('assigned_department').notNull().default('Proposal Management'),
    authorUid: text('author_uid'),
    authorName: text('author_name'),
    content: text('content').notNull(),
    citations: jsonb('citations').notNull().default([]),
    claims: jsonb('claims').notNull().default([]),
    unsupportedClaimCount: integer('unsupported_claim_count').notNull().default(0),
    claimCheckPassed: boolean('claim_check_passed').notNull().default(false),
    requiresDualSignoff: boolean('requires_dual_signoff').notNull().default(false),
    staleSourceDocIds: text('stale_source_doc_ids').array().notNull(),
    currentVersion: integer('current_version').notNull().default(1),
    lockVersion: integer('lock_version').notNull().default(1),
    evidenceSnapshotHash: text('evidence_snapshot_hash'),
    promotedToKbDocId: text('promoted_to_kb_doc_id').references(() => kbDocuments.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.organizationId, t.requirementId)],
);

export const draftVersions = pgTable(
  'draft_versions',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    draftId: text('draft_id')
      .notNull()
      .references(() => responseDrafts.id, { onDelete: 'cascade' }),
    versionNumber: integer('version_number').notNull(),
    content: text('content').notNull(),
    citations: jsonb('citations').notNull().default([]),
    claimCheckPassed: boolean('claim_check_passed').notNull().default(false),
    unsupportedClaimCount: integer('unsupported_claim_count').notNull().default(0),
    createdBy: text('created_by').notNull(),
    changeNote: text('change_note').notNull().default(''),
    evidenceSnapshotHash: text('evidence_snapshot_hash'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.draftId, t.versionNumber)],
);

export const draftComments = pgTable('draft_comments', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  draftId: text('draft_id')
    .notNull()
    .references(() => responseDrafts.id, { onDelete: 'cascade' }),
  authorUid: text('author_uid').notNull(),
  authorName: text('author_name').notNull(),
  authorRole: text('author_role').notNull(),
  body: text('body').notNull(),
  resolved: boolean('resolved').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const draftApprovals = pgTable('draft_approvals', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  draftId: text('draft_id')
    .notNull()
    .references(() => responseDrafts.id, { onDelete: 'cascade' }),
  approverUid: text('approver_uid').notNull(),
  approverName: text('approver_name').notNull(),
  approverRole: text('approver_role').notNull(),
  decision: text('decision').notNull(),
  comment: text('comment').notNull().default(''),
  draftVersionNumber: integer('draft_version_number').notNull().default(1),
  invalidatedAt: timestamp('invalidated_at', { withTimezone: true }),
  invalidationReason: text('invalidation_reason'),
  decidedAt: timestamp('decided_at', { withTimezone: true }).notNull().defaultNow(),
});

export const buyerClarifications = pgTable('buyer_clarifications', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  rfpId: text('rfp_id')
    .notNull()
    .references(() => rfpDocuments.id, { onDelete: 'cascade' }),
  requirementId: text('requirement_id')
    .notNull()
    .references(() => rfpRequirements.id, { onDelete: 'cascade' }),
  requirementCode: text('requirement_code').notNull(),
  question: text('question').notNull(),
  rationale: text('rationale').notNull().default(''),
  sourceCitation: text('source_citation').notNull().default(''),
  status: text('status').notNull().default('open'),
  buyerAnswer: text('buyer_answer').notNull().default(''),
  createdByUid: text('created_by_uid'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const exportArtifacts = pgTable('export_artifacts', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  rfpId: text('rfp_id')
    .notNull()
    .references(() => rfpDocuments.id, { onDelete: 'cascade' }),
  format: text('format').notNull(),
  actorUid: text('actor_uid').notNull(),
  sha256Hash: text('sha256_hash').notNull(),
  approvedSnapshot: jsonb('approved_snapshot').notNull().default({}),
  exportedRowCount: integer('exported_row_count').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const jobs = pgTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    resourceId: text('resource_id'),
    jobType: text('type').notNull(),
    status: text('status').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    progressPct: integer('progress_pct').notNull().default(0),
    stageMessage: text('stage_message').notNull().default(''),
    payloadJson: jsonb('payload_json').notNull().default({}),
    resultJson: jsonb('result_json'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    attemptCount: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    deadLettered: boolean('dead_lettered').notNull().default(false),
    lockedBy: text('locked_by'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.organizationId, t.idempotencyKey)],
);

export const auditLogs = pgTable('audit_logs', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id')
    .notNull()
    .references(() => organizations.id, { onDelete: 'cascade' }),
  actorUid: text('actor_uid').notNull(),
  actorEmail: text('actor_email').notNull(),
  action: text('action').notNull(),
  resourceType: text('resource_type').notNull(),
  resourceId: text('resource_id').notNull(),
  summary: text('summary').notNull(),
  prevHash: text('prev_hash').notNull(),
  entryHash: text('entry_hash').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const sharepointCheckpoints = pgTable(
  'sharepoint_checkpoints',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    siteId: text('site_id').notNull(),
    driveId: text('drive_id').notNull(),
    deltaToken: text('delta_token').notNull(),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.organizationId, t.siteId, t.driveId)],
);
