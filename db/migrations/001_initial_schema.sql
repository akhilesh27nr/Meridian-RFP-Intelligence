-- ============================================================================
-- Meridian RFP Intelligence — Production PostgreSQL 16+ Schema Migration
-- Target: Azure Database for PostgreSQL Flexible Server (pgvector + RLS)
-- Cloud-neutral SQL; zero proprietary database lock-in.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;

-- ==================== CORE TENANT & IDENTITY TABLES ====================

CREATE TABLE IF NOT EXISTS organizations (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  owner_id          TEXT NOT NULL,
  industry          TEXT NOT NULL DEFAULT 'Healthcare & Life Sciences',
  hipaa_strict_mode BOOLEAN NOT NULL DEFAULT TRUE,
  phi_policy        TEXT NOT NULL DEFAULT 'redact' CHECK (phi_policy IN ('block', 'redact', 'route_to_compliance')),
  retention_days    INTEGER NOT NULL DEFAULT 365 CHECK (retention_days BETWEEN 30 AND 3650),
  preferred_model   TEXT NOT NULL DEFAULT 'gpt-4.1',
  dual_signoff_categories TEXT[] NOT NULL DEFAULT ARRAY['pricing', 'legal', 'security', 'compliance'],
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS org_members (
  organization_id   TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id           TEXT NOT NULL,
  email             TEXT NOT NULL,
  display_name      TEXT NOT NULL,
  role              TEXT NOT NULL CHECK (role IN ('admin', 'proposal_manager', 'sme_reviewer', 'viewer')),
  department        TEXT NOT NULL DEFAULT 'Proposal Management',
  idp_provider      TEXT NOT NULL DEFAULT 'entra_id',
  joined_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (organization_id, user_id)
);

CREATE TABLE IF NOT EXISTS org_invites (
  id                TEXT PRIMARY KEY,
  organization_id   TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email             TEXT NOT NULL,
  role              TEXT NOT NULL CHECK (role IN ('admin', 'proposal_manager', 'sme_reviewer', 'viewer')),
  department        TEXT NOT NULL,
  invited_by_uid    TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked')),
  expires_at        TIMESTAMPTZ NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ==================== RFP INGESTION & EXTRACTION ====================

CREATE TABLE IF NOT EXISTS rfp_documents (
  id                   TEXT PRIMARY KEY,
  organization_id      TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  owner_id             TEXT NOT NULL,
  title                TEXT NOT NULL,
  issuer_name          TEXT NOT NULL DEFAULT '',
  file_name            TEXT NOT NULL,
  file_type            TEXT NOT NULL CHECK (file_type IN ('pdf', 'docx', 'xlsx', 'txt')),
  file_size_bytes      BIGINT NOT NULL CHECK (file_size_bytes >= 0),
  storage_object_key   TEXT NOT NULL,
  sha256_hash          TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('queued', 'parsing', 'extracting', 'ready', 'failed')),
  submission_deadline  TEXT NOT NULL DEFAULT '',
  response_format_rules TEXT NOT NULL DEFAULT '',
  mandatory_conditions JSONB NOT NULL DEFAULT '[]'::jsonb,
  page_count           INTEGER NOT NULL DEFAULT 0,
  table_count          INTEGER NOT NULL DEFAULT 0,
  requirement_count    INTEGER NOT NULL DEFAULT 0,
  flagged_count        INTEGER NOT NULL DEFAULT 0,
  verified_count       INTEGER NOT NULL DEFAULT 0,
  phi_flag_count       INTEGER NOT NULL DEFAULT 0,
  injection_flag_count INTEGER NOT NULL DEFAULT 0,
  security_summary     TEXT NOT NULL DEFAULT '',
  coverage_report      JSONB,
  error_message        TEXT NOT NULL DEFAULT '',
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rfp_sections (
  id                TEXT PRIMARY KEY,
  organization_id   TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  rfp_id            TEXT NOT NULL REFERENCES rfp_documents(id) ON DELETE CASCADE,
  page_number       INTEGER NOT NULL CHECK (page_number >= 1),
  section_label     TEXT NOT NULL,
  content_type      TEXT NOT NULL CHECK (content_type IN ('text', 'table', 'metadata')),
  raw_content       TEXT NOT NULL,
  order_index       INTEGER NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rfp_requirements (
  id                  TEXT PRIMARY KEY,
  organization_id     TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  rfp_id              TEXT NOT NULL REFERENCES rfp_documents(id) ON DELETE CASCADE,
  requirement_code    TEXT NOT NULL,
  title               TEXT NOT NULL,
  requirement_text    TEXT NOT NULL,
  category            TEXT NOT NULL CHECK (category IN ('business', 'technical', 'operational', 'security', 'compliance', 'pricing', 'legal')),
  is_mandatory        BOOLEAN NOT NULL DEFAULT FALSE,
  response_format     TEXT NOT NULL DEFAULT '',
  deadline_note       TEXT NOT NULL DEFAULT '',
  source_citation     TEXT NOT NULL DEFAULT '',
  source_excerpt      TEXT NOT NULL DEFAULT '',
  quality_flags       TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  conflict_notes      TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'extracted' CHECK (verification_status IN ('extracted', 'verified', 'needs_clarification', 'excluded')),
  assigned_department TEXT NOT NULL DEFAULT 'Proposal Management',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ==================== KNOWLEDGE BASE & HYBRID SEARCH (pgvector + FTS) ====================

CREATE TABLE IF NOT EXISTS kb_documents (
  id                  TEXT PRIMARY KEY,
  organization_id     TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  owner_id            TEXT NOT NULL,
  title               TEXT NOT NULL,
  doc_type            TEXT NOT NULL CHECK (doc_type IN ('policy', 'sop', 'certification', 'past_proposal', 'approved_answer', 'service_spec', 'technical_doc')),
  department          TEXT NOT NULL,
  tags                TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  current_version     INTEGER NOT NULL DEFAULT 1,
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'outdated', 'archived')),
  effective_date      DATE,
  expiry_date         DATE,
  source_system       TEXT NOT NULL DEFAULT 'manual' CHECK (source_system IN ('manual', 'sharepoint', 'promoted_answer')),
  external_source_url TEXT,
  chunk_count         INTEGER NOT NULL DEFAULT 0,
  reused_chunk_count  INTEGER NOT NULL DEFAULT 0,
  new_chunk_count     INTEGER NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS kb_versions (
  id                  TEXT PRIMARY KEY,
  organization_id     TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kb_doc_id           TEXT NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
  version_number      INTEGER NOT NULL,
  file_name           TEXT NOT NULL,
  storage_object_key  TEXT NOT NULL,
  sha256_hash         TEXT NOT NULL,
  change_summary      TEXT NOT NULL DEFAULT '',
  chunk_count         INTEGER NOT NULL DEFAULT 0,
  reused_chunk_count  INTEGER NOT NULL DEFAULT 0,
  new_chunk_count     INTEGER NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (kb_doc_id, version_number)
);

CREATE TABLE IF NOT EXISTS kb_chunks (
  id                  TEXT PRIMARY KEY,
  organization_id     TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kb_doc_id           TEXT NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
  kb_doc_title        TEXT NOT NULL,
  doc_type            TEXT NOT NULL,
  department          TEXT NOT NULL,
  version_number      INTEGER NOT NULL,
  chunk_index         INTEGER NOT NULL,
  section_heading     TEXT NOT NULL DEFAULT '',
  page_number         INTEGER NOT NULL DEFAULT 1,
  content             TEXT NOT NULL,
  content_hash        TEXT NOT NULL,
  doc_status          TEXT NOT NULL DEFAULT 'active' CHECK (doc_status IN ('active', 'outdated', 'archived')),
  expiry_date         DATE,
  is_active           BOOLEAN NOT NULL DEFAULT TRUE,
  embedding           vector(256),
  content_tsv         tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(kb_doc_title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(section_heading, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(content, '')), 'C')
  ) STORED,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kb_chunks_org_active ON kb_chunks (organization_id, is_active, department, doc_type);
CREATE INDEX IF NOT EXISTS idx_kb_chunks_tsv ON kb_chunks USING GIN (content_tsv);
CREATE INDEX IF NOT EXISTS idx_kb_chunks_embedding_hnsw ON kb_chunks USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);

-- ==================== GROUNDED DRAFTING, CLAIM CHECK & APPROVALS ====================

CREATE TABLE IF NOT EXISTS response_drafts (
  id                      TEXT PRIMARY KEY,
  organization_id         TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  rfp_id                  TEXT NOT NULL REFERENCES rfp_documents(id) ON DELETE CASCADE,
  requirement_id          TEXT NOT NULL REFERENCES rfp_requirements(id) ON DELETE CASCADE,
  requirement_code        TEXT NOT NULL,
  status                  TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'in_review', 'changes_requested', 'approved', 'rejected')),
  tone                    TEXT NOT NULL DEFAULT 'formal_clinical',
  length                  TEXT NOT NULL DEFAULT 'standard',
  evidence_strength       TEXT NOT NULL CHECK (evidence_strength IN ('strong', 'partial', 'outdated', 'missing')),
  is_gap_notice           BOOLEAN NOT NULL DEFAULT FALSE,
  gap_notice_reason       TEXT NOT NULL DEFAULT '',
  assigned_department     TEXT NOT NULL DEFAULT 'Proposal Management',
  content                 TEXT NOT NULL,
  citations               JSONB NOT NULL DEFAULT '[]'::jsonb,
  claims                  JSONB NOT NULL DEFAULT '[]'::jsonb,
  unsupported_claim_count INTEGER NOT NULL DEFAULT 0,
  claim_check_passed      BOOLEAN NOT NULL DEFAULT FALSE,
  requires_dual_signoff   BOOLEAN NOT NULL DEFAULT FALSE,
  stale_source_doc_ids    TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  current_version         INTEGER NOT NULL DEFAULT 1,
  promoted_to_kb_doc_id   TEXT REFERENCES kb_documents(id) ON DELETE SET NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, requirement_id)
);

CREATE TABLE IF NOT EXISTS draft_versions (
  id                      TEXT PRIMARY KEY,
  organization_id         TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  draft_id                TEXT NOT NULL REFERENCES response_drafts(id) ON DELETE CASCADE,
  version_number          INTEGER NOT NULL,
  content                 TEXT NOT NULL,
  citations               JSONB NOT NULL DEFAULT '[]'::jsonb,
  claim_check_passed      BOOLEAN NOT NULL DEFAULT FALSE,
  unsupported_claim_count INTEGER NOT NULL DEFAULT 0,
  created_by              TEXT NOT NULL,
  change_note             TEXT NOT NULL DEFAULT '',
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (draft_id, version_number)
);

CREATE TABLE IF NOT EXISTS draft_comments (
  id                TEXT PRIMARY KEY,
  organization_id   TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  draft_id          TEXT NOT NULL REFERENCES response_drafts(id) ON DELETE CASCADE,
  author_uid        TEXT NOT NULL,
  author_name       TEXT NOT NULL,
  author_role       TEXT NOT NULL,
  body              TEXT NOT NULL,
  resolved          BOOLEAN NOT NULL DEFAULT FALSE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS draft_approvals (
  id                TEXT PRIMARY KEY,
  organization_id   TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  draft_id          TEXT NOT NULL REFERENCES response_drafts(id) ON DELETE CASCADE,
  approver_uid      TEXT NOT NULL,
  approver_name     TEXT NOT NULL,
  approver_role     TEXT NOT NULL,
  decision          TEXT NOT NULL CHECK (decision IN ('approved', 'rejected', 'changes_requested')),
  comment           TEXT NOT NULL DEFAULT '',
  decided_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS buyer_clarifications (
  id                TEXT PRIMARY KEY,
  organization_id   TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  rfp_id            TEXT NOT NULL REFERENCES rfp_documents(id) ON DELETE CASCADE,
  requirement_id    TEXT NOT NULL REFERENCES rfp_requirements(id) ON DELETE CASCADE,
  requirement_code  TEXT NOT NULL,
  question          TEXT NOT NULL,
  rationale         TEXT NOT NULL DEFAULT '',
  source_citation   TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'submitted', 'answered')),
  buyer_answer      TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ==================== DURABLE JOBS & TAMPER-EVIDENT AUDIT LOG ====================

CREATE TABLE IF NOT EXISTS jobs (
  id                TEXT PRIMARY KEY,
  organization_id   TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  type              TEXT NOT NULL CHECK (type IN ('rfp_ingest', 'kb_index', 'sharepoint_sync', 'proposal_export')),
  status            TEXT NOT NULL CHECK (status IN ('queued', 'parsing', 'extracting', 'ready', 'failed')),
  idempotency_key   TEXT NOT NULL,
  progress_pct      INTEGER NOT NULL DEFAULT 0 CHECK (progress_pct BETWEEN 0 AND 100),
  stage_message     TEXT NOT NULL DEFAULT '',
  error_message     TEXT,
  attempts          INTEGER NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id                TEXT PRIMARY KEY,
  organization_id   TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  actor_uid         TEXT NOT NULL,
  actor_email       TEXT NOT NULL,
  action            TEXT NOT NULL,
  resource_type     TEXT NOT NULL,
  resource_id       TEXT NOT NULL,
  summary           TEXT NOT NULL,
  prev_hash         TEXT NOT NULL,
  entry_hash        TEXT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_org_created ON audit_logs (organization_id, created_at DESC);

-- Prevent UPDATE or DELETE on audit_logs (append-only enforcement at DB layer)
CREATE OR REPLACE FUNCTION enforce_append_only_audit_logs() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is strictly append-only; UPDATE and DELETE are prohibited';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_logs_append_only ON audit_logs;
CREATE TRIGGER trg_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION enforce_append_only_audit_logs();

-- ==================== ROW-LEVEL SECURITY (TENANT ISOLATION) ====================

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'org_members', 'org_invites', 'rfp_documents', 'rfp_sections', 'rfp_requirements',
    'kb_documents', 'kb_versions', 'kb_chunks', 'response_drafts', 'draft_versions',
    'draft_comments', 'draft_approvals', 'buyer_clarifications', 'jobs', 'audit_logs'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I;', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (organization_id = current_setting(''app.current_org_id'', true)) WITH CHECK (organization_id = current_setting(''app.current_org_id'', true));',
      tbl
    );
  END LOOP;
END $$;

-- ==================== SERVER-SIDE HYBRID SEARCH (RRF: FTS + pgvector) ====================

CREATE OR REPLACE FUNCTION hybrid_search_kb_chunks(
  p_org_id          TEXT,
  p_query_text      TEXT,
  p_query_embedding vector(256),
  p_department      TEXT DEFAULT NULL,
  p_doc_type        TEXT DEFAULT NULL,
  p_include_outdated BOOLEAN DEFAULT FALSE,
  p_limit           INTEGER DEFAULT 10
)
RETURNS TABLE (
  chunk_id         TEXT,
  kb_doc_id        TEXT,
  kb_doc_title     TEXT,
  version_number   INTEGER,
  page_number      INTEGER,
  section_heading  TEXT,
  content          TEXT,
  doc_status       TEXT,
  expiry_date      DATE,
  lexical_score    DOUBLE PRECISION,
  semantic_score   DOUBLE PRECISION,
  rrf_score        DOUBLE PRECISION
) AS $$
WITH eligible AS (
  SELECT *
  FROM kb_chunks
  WHERE organization_id = p_org_id
    AND is_active = TRUE
    AND (p_department IS NULL OR department = p_department)
    AND (p_doc_type IS NULL OR doc_type = p_doc_type)
    AND (
      p_include_outdated = TRUE
      OR (doc_status = 'active' AND (expiry_date IS NULL OR expiry_date >= CURRENT_DATE))
    )
),
lexical AS (
  SELECT
    id,
    ts_rank_cd(content_tsv, websearch_to_tsquery('english', p_query_text)) AS l_score,
    ROW_NUMBER() OVER (ORDER BY ts_rank_cd(content_tsv, websearch_to_tsquery('english', p_query_text)) DESC) AS l_rank
  FROM eligible
),
semantic AS (
  SELECT
    id,
    CASE WHEN embedding IS NOT NULL AND p_query_embedding IS NOT NULL
      THEN GREATEST(0, 1 - (embedding <=> p_query_embedding))
      ELSE 0
    END AS s_score,
    ROW_NUMBER() OVER (
      ORDER BY CASE WHEN embedding IS NOT NULL AND p_query_embedding IS NOT NULL
        THEN embedding <=> p_query_embedding
        ELSE 2.0
      END ASC
    ) AS s_rank
  FROM eligible
)
SELECT
  e.id AS chunk_id,
  e.kb_doc_id,
  e.kb_doc_title,
  e.version_number,
  e.page_number,
  e.section_heading,
  e.content,
  e.doc_status,
  e.expiry_date,
  COALESCE(l.l_score, 0) AS lexical_score,
  COALESCE(s.s_score, 0) AS semantic_score,
  (1.0 / (60.0 + l.l_rank)) + (1.0 / (60.0 + s.s_rank)) AS rrf_score
FROM eligible e
JOIN lexical l ON l.id = e.id
JOIN semantic s ON s.id = e.id
ORDER BY rrf_score DESC
LIMIT p_limit;
$$ LANGUAGE sql STABLE;
