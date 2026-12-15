-- ============================================================================
-- Meridian RFP Intelligence — Migration 002: Fail-Closed RLS, Tenant Isolation,
-- Role Separation, Embedding Metadata, Optimistic Concurrency & Export Audit
-- Forward-only migration (safe to re-run idempotently).
-- ============================================================================

-- 1. Extend tenant & domain tables for enterprise hardening
ALTER TABLE org_members
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'
  CHECK (status IN ('active', 'revoked'));

ALTER TABLE org_members DROP CONSTRAINT IF EXISTS org_members_role_check;
ALTER TABLE org_members
  ADD CONSTRAINT org_members_role_check
  CHECK (role IN ('admin', 'org_admin', 'proposal_manager', 'sme_reviewer', 'sme_contributor', 'reviewer', 'auditor', 'viewer'));

ALTER TABLE org_invites
  ADD COLUMN IF NOT EXISTS token_hash TEXT,
  ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;

ALTER TABLE org_invites DROP CONSTRAINT IF EXISTS org_invites_role_check;
ALTER TABLE org_invites
  ADD CONSTRAINT org_invites_role_check
  CHECK (role IN ('admin', 'org_admin', 'proposal_manager', 'sme_reviewer', 'sme_contributor', 'reviewer', 'auditor', 'viewer'));

ALTER TABLE org_invites DROP CONSTRAINT IF EXISTS org_invites_status_check;
ALTER TABLE org_invites
  ADD CONSTRAINT org_invites_status_check
  CHECK (status IN ('pending', 'accepted', 'revoked', 'expired'));

ALTER TABLE rfp_sections
  ADD COLUMN IF NOT EXISTS coordinate_confidence TEXT NOT NULL DEFAULT 'exact'
  CHECK (coordinate_confidence IN ('exact', 'estimated', 'unavailable'));

ALTER TABLE rfp_requirements
  ADD COLUMN IF NOT EXISTS coordinate_confidence TEXT NOT NULL DEFAULT 'exact'
    CHECK (coordinate_confidence IN ('exact', 'estimated', 'unavailable')),
  ADD COLUMN IF NOT EXISTS related_requirement_ids TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'ai_extracted'
    CHECK (origin IN ('ai_extracted', 'human_edited')),
  ADD COLUMN IF NOT EXISTS last_edited_by_uid TEXT;

ALTER TABLE kb_documents
  ADD COLUMN IF NOT EXISTS indexing_status TEXT NOT NULL DEFAULT 'indexed'
    CHECK (indexing_status IN ('queued', 'parsing', 'chunking', 'embedding', 'indexed', 'failed', 'review_needed')),
  ADD COLUMN IF NOT EXISTS indexing_error TEXT,
  ADD COLUMN IF NOT EXISTS storage_object_key TEXT,
  ADD COLUMN IF NOT EXISTS sha256_hash TEXT;

ALTER TABLE kb_documents DROP CONSTRAINT IF EXISTS kb_documents_status_check;
ALTER TABLE kb_documents
  ADD CONSTRAINT kb_documents_status_check
  CHECK (status IN ('active', 'outdated', 'archived', 'superseded', 'retired'));

ALTER TABLE kb_chunks
  ADD COLUMN IF NOT EXISTS coordinate_confidence TEXT NOT NULL DEFAULT 'exact'
    CHECK (coordinate_confidence IN ('exact', 'estimated', 'unavailable')),
  ADD COLUMN IF NOT EXISTS embedding_model TEXT,
  ADD COLUMN IF NOT EXISTS embedding_version TEXT,
  ADD COLUMN IF NOT EXISTS embedding_dimensions INTEGER;

ALTER TABLE kb_chunks DROP CONSTRAINT IF EXISTS kb_chunks_doc_status_check;
ALTER TABLE kb_chunks
  ADD CONSTRAINT kb_chunks_doc_status_check
  CHECK (doc_status IN ('active', 'outdated', 'archived', 'superseded', 'retired'));

ALTER TABLE response_drafts
  ADD COLUMN IF NOT EXISTS author_uid TEXT,
  ADD COLUMN IF NOT EXISTS author_name TEXT,
  ADD COLUMN IF NOT EXISTS lock_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS evidence_snapshot_hash TEXT;

ALTER TABLE draft_versions
  ADD COLUMN IF NOT EXISTS evidence_snapshot_hash TEXT;

ALTER TABLE draft_approvals
  ADD COLUMN IF NOT EXISTS draft_version_number INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS invalidated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS invalidation_reason TEXT;

ALTER TABLE buyer_clarifications
  ADD COLUMN IF NOT EXISTS created_by_uid TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS resource_id TEXT,
  ADD COLUMN IF NOT EXISTS error_code TEXT,
  ADD COLUMN IF NOT EXISTS max_attempts INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS dead_lettered BOOLEAN NOT NULL DEFAULT FALSE;

-- 2. Export artifacts & SharePoint checkpoints (tenant-scoped)
CREATE TABLE IF NOT EXISTS export_artifacts (
  id                TEXT PRIMARY KEY,
  organization_id   TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  rfp_id            TEXT NOT NULL REFERENCES rfp_documents(id) ON DELETE CASCADE,
  format            TEXT NOT NULL CHECK (format IN ('xlsx', 'markdown')),
  actor_uid         TEXT NOT NULL,
  sha256_hash       TEXT NOT NULL,
  approved_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  exported_row_count INTEGER NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sharepoint_checkpoints (
  id              TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  site_id         TEXT NOT NULL,
  drive_id        TEXT NOT NULL,
  delta_token     TEXT NOT NULL,
  last_synced_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, site_id, drive_id)
);

-- 3. Composite unique constraints to support cross-tenant-safe foreign keys
ALTER TABLE rfp_documents DROP CONSTRAINT IF EXISTS uq_rfp_documents_org_id;
ALTER TABLE rfp_documents ADD CONSTRAINT uq_rfp_documents_org_id UNIQUE (organization_id, id);

ALTER TABLE rfp_requirements DROP CONSTRAINT IF EXISTS uq_rfp_requirements_org_id;
ALTER TABLE rfp_requirements ADD CONSTRAINT uq_rfp_requirements_org_id UNIQUE (organization_id, id);

ALTER TABLE kb_documents DROP CONSTRAINT IF EXISTS uq_kb_documents_org_id;
ALTER TABLE kb_documents ADD CONSTRAINT uq_kb_documents_org_id UNIQUE (organization_id, id);

ALTER TABLE response_drafts DROP CONSTRAINT IF EXISTS uq_response_drafts_org_id;
ALTER TABLE response_drafts ADD CONSTRAINT uq_response_drafts_org_id UNIQUE (organization_id, id);

-- Prevent cross-organization parent/child references even if a bug omits an org filter
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_rfp_sections_same_org') THEN
    ALTER TABLE rfp_sections
      ADD CONSTRAINT fk_rfp_sections_same_org
      FOREIGN KEY (organization_id, rfp_id) REFERENCES rfp_documents(organization_id, id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_rfp_requirements_same_org') THEN
    ALTER TABLE rfp_requirements
      ADD CONSTRAINT fk_rfp_requirements_same_org
      FOREIGN KEY (organization_id, rfp_id) REFERENCES rfp_documents(organization_id, id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_kb_versions_same_org') THEN
    ALTER TABLE kb_versions
      ADD CONSTRAINT fk_kb_versions_same_org
      FOREIGN KEY (organization_id, kb_doc_id) REFERENCES kb_documents(organization_id, id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_kb_chunks_same_org') THEN
    ALTER TABLE kb_chunks
      ADD CONSTRAINT fk_kb_chunks_same_org
      FOREIGN KEY (organization_id, kb_doc_id) REFERENCES kb_documents(organization_id, id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_response_drafts_same_org_req') THEN
    ALTER TABLE response_drafts
      ADD CONSTRAINT fk_response_drafts_same_org_req
      FOREIGN KEY (organization_id, requirement_id) REFERENCES rfp_requirements(organization_id, id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_draft_versions_same_org') THEN
    ALTER TABLE draft_versions
      ADD CONSTRAINT fk_draft_versions_same_org
      FOREIGN KEY (organization_id, draft_id) REFERENCES response_drafts(organization_id, id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_draft_comments_same_org') THEN
    ALTER TABLE draft_comments
      ADD CONSTRAINT fk_draft_comments_same_org
      FOREIGN KEY (organization_id, draft_id) REFERENCES response_drafts(organization_id, id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_draft_approvals_same_org') THEN
    ALTER TABLE draft_approvals
      ADD CONSTRAINT fk_draft_approvals_same_org
      FOREIGN KEY (organization_id, draft_id) REFERENCES response_drafts(organization_id, id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_clarifications_same_org') THEN
    ALTER TABLE buyer_clarifications
      ADD CONSTRAINT fk_clarifications_same_org
      FOREIGN KEY (organization_id, rfp_id) REFERENCES rfp_documents(organization_id, id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_export_artifacts_same_org') THEN
    ALTER TABLE export_artifacts
      ADD CONSTRAINT fk_export_artifacts_same_org
      FOREIGN KEY (organization_id, rfp_id) REFERENCES rfp_documents(organization_id, id) ON DELETE CASCADE;
  END IF;
END $$;

-- 4. Per-organization advisory lock helper for serialized SHA-256 audit chain appends
CREATE OR REPLACE FUNCTION meridian_lock_org_audit_chain(p_org_id TEXT) RETURNS VOID AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('meridian_audit_' || p_org_id));
END;
$$ LANGUAGE plpgsql;

-- 5. Fail-closed Row-Level Security across ALL tenant-scoped tables
-- Fails closed whenever app.current_org_id is NULL or empty string ('').
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'org_members', 'org_invites', 'rfp_documents', 'rfp_sections', 'rfp_requirements',
    'kb_documents', 'kb_versions', 'kb_chunks', 'response_drafts', 'draft_versions',
    'draft_comments', 'draft_approvals', 'buyer_clarifications', 'export_artifacts',
    'jobs', 'audit_logs', 'sharepoint_checkpoints'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I;', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I ' ||
      'USING (NULLIF(current_setting(''app.current_org_id'', true), '''') IS NOT NULL ' ||
      '  AND organization_id = current_setting(''app.current_org_id'', true)) ' ||
      'WITH CHECK (NULLIF(current_setting(''app.current_org_id'', true), '''') IS NOT NULL ' ||
      '  AND organization_id = current_setting(''app.current_org_id'', true));',
      tbl
    );
  END LOOP;
END $$;

-- 6. Performance indexes for tenant queries, status filters, and job polling
CREATE INDEX IF NOT EXISTS idx_rfp_documents_org_status ON rfp_documents (organization_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_rfp_requirements_org_rfp ON rfp_requirements (organization_id, rfp_id, is_mandatory);
CREATE INDEX IF NOT EXISTS idx_kb_documents_org_status ON kb_documents (organization_id, status, expiry_date);
CREATE INDEX IF NOT EXISTS idx_response_drafts_org_rfp ON response_drafts (organization_id, rfp_id, status);
CREATE INDEX IF NOT EXISTS idx_draft_approvals_org_draft ON draft_approvals (organization_id, draft_id, decided_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_org_status_created ON jobs (organization_id, status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_org_invites_org_status ON org_invites (organization_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_export_artifacts_org_rfp ON export_artifacts (organization_id, rfp_id, created_at DESC);

-- 7. Separate least-privilege runtime application role (non-superuser, NOBYPASSRLS)
-- Migrations are executed by the database owner; runtime queries run as meridian_app.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'meridian_app') THEN
    CREATE ROLE meridian_app NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSE
    ALTER ROLE meridian_app NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO meridian_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  organizations, org_members, org_invites, rfp_documents, rfp_sections, rfp_requirements,
  kb_documents, kb_versions, kb_chunks, response_drafts, draft_versions, draft_comments,
  draft_approvals, buyer_clarifications, export_artifacts, jobs, sharepoint_checkpoints
TO meridian_app;

-- audit_logs is strictly append-only (SELECT + INSERT only, plus trigger protection)
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM PUBLIC;
GRANT SELECT, INSERT ON audit_logs TO meridian_app;
GRANT EXECUTE ON FUNCTION meridian_lock_org_audit_chain(TEXT) TO meridian_app;
GRANT EXECUTE ON FUNCTION hybrid_search_kb_chunks(TEXT, TEXT, vector, TEXT, TEXT, BOOLEAN, INTEGER) TO meridian_app;

-- Rollback / Forward-Recovery Notes:
-- To roll back RLS tightening without dropping data, restore previous tenant_isolation policies
-- via a forward migration (003_...). Never run destructive DROP TABLE statements automatically.
