-- ============================================================================
-- Meridian RFP Intelligence — Migration 003:
-- Self-Hosted Local Auth (users + auth_sessions), Durable Worker Leases on jobs,
-- 768-Dimension pgvector Alignment (Ollama nomic-embed-text), and Least-Privilege
-- SECURITY DEFINER Helpers for RLS-Safe Login & Worker Claiming.
-- Forward-only, idempotent migration for PostgreSQL 16 + pgvector.
-- ============================================================================

-- 1. Local User Accounts & Database-Backed Sessions (Zero SaaS Auth Dependency)

CREATE TABLE IF NOT EXISTS users (
  id             TEXT PRIMARY KEY,
  email          TEXT NOT NULL UNIQUE,
  password_hash  TEXT NOT NULL,
  display_name   TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 120),
  is_active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (lower(email));

CREATE TABLE IF NOT EXISTS auth_sessions (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id         TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  token_hash     TEXT NOT NULL UNIQUE,
  csrf_token     TEXT NOT NULL,
  ip_address     TEXT NOT NULL DEFAULT '',
  user_agent     TEXT NOT NULL DEFAULT '',
  expires_at     TIMESTAMPTZ NOT NULL,
  revoked_at     TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_active ON auth_sessions (user_id, expires_at DESC) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions (expires_at);

ALTER TABLE organizations
  ALTER COLUMN preferred_model SET DEFAULT 'qwen2.5:7b-instruct';

ALTER TABLE org_members
  ALTER COLUMN idp_provider SET DEFAULT 'local';

CREATE INDEX IF NOT EXISTS idx_org_members_user_status ON org_members (user_id, status);

-- 2. Durable PostgreSQL Background Job Queue Columns (FOR UPDATE SKIP LOCKED)

ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS result_json JSONB,
  ADD COLUMN IF NOT EXISTS locked_by TEXT,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_jobs_claimable
  ON jobs (status, next_retry_at, created_at ASC)
  WHERE status = 'queued' AND dead_lettered = FALSE;

CREATE INDEX IF NOT EXISTS idx_jobs_lease_expiry
  ON jobs (lease_expires_at)
  WHERE status IN ('parsing', 'extracting') AND locked_by IS NOT NULL;

-- 3. Align pgvector Embedding Dimension to vector(768) for Local Ollama nomic-embed-text
-- Safely migrates existing databases without data loss: incompatible old vectors (e.g. 256-dim)
-- are nulled so lexical full-text search remains operational and documents are marked for re-indexing.

DO $$
DECLARE
  v_col_type TEXT;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod)
    INTO v_col_type
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname = 'kb_chunks'
    AND a.attname = 'embedding'
    AND NOT a.attisdropped;

  IF v_col_type IS DISTINCT FROM 'vector(768)' THEN
    DROP INDEX IF EXISTS idx_kb_chunks_embedding_hnsw;

    -- Mark parent KB documents needing re-embedding if they held non-768 vectors
    UPDATE kb_documents d
    SET indexing_status = 'review_needed',
        indexing_error = 'Embedding dimension migrated to 768 (nomic-embed-text); re-index to enable semantic search.',
        updated_at = NOW()
    WHERE EXISTS (
      SELECT 1 FROM kb_chunks c
      WHERE c.kb_doc_id = d.id
        AND c.embedding IS NOT NULL
        AND vector_dims(c.embedding) <> 768
    );

    -- Null incompatible vectors prior to changing column type
    UPDATE kb_chunks
    SET embedding = NULL,
        embedding_dimensions = NULL
    WHERE embedding IS NOT NULL
      AND vector_dims(embedding) <> 768;

    ALTER TABLE kb_chunks
      ALTER COLUMN embedding TYPE vector(768)
      USING NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_kb_chunks_embedding_hnsw
  ON kb_chunks USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- Replace hybrid_search_kb_chunks signature to accept vector(768)
DROP FUNCTION IF EXISTS hybrid_search_kb_chunks(TEXT, TEXT, vector(256), TEXT, TEXT, BOOLEAN, INTEGER);
DROP FUNCTION IF EXISTS hybrid_search_kb_chunks(TEXT, TEXT, vector(768), TEXT, TEXT, BOOLEAN, INTEGER);

CREATE OR REPLACE FUNCTION hybrid_search_kb_chunks(
  p_org_id          TEXT,
  p_query_text      TEXT,
  p_query_embedding vector(768),
  p_department      TEXT DEFAULT NULL,
  p_doc_type        TEXT DEFAULT NULL,
  p_include_outdated BOOLEAN DEFAULT FALSE,
  p_limit           INTEGER DEFAULT 10
)
RETURNS TABLE (
  chunk_id         TEXT,
  kb_doc_id        TEXT,
  kb_doc_title     TEXT,
  doc_type         TEXT,
  department       TEXT,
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
  e.doc_type,
  e.department,
  e.version_number,
  e.page_number,
  e.section_heading,
  e.content,
  e.doc_status,
  e.expiry_date,
  COALESCE(l.l_score, 0) AS lexical_score,
  COALESCE(s.s_score, 0) AS semantic_score,
  CASE
    WHEN p_query_embedding IS NOT NULL AND e.embedding IS NOT NULL
      THEN (1.0 / (60.0 + l.l_rank)) + (1.0 / (60.0 + s.s_rank))
    ELSE (1.0 / (60.0 + l.l_rank))
  END AS rrf_score
FROM eligible e
JOIN lexical l ON l.id = e.id
JOIN semantic s ON s.id = e.id
WHERE COALESCE(l.l_score, 0) > 0 OR COALESCE(s.s_score, 0) > 0.15
ORDER BY rrf_score DESC
LIMIT p_limit;
$$ LANGUAGE sql STABLE;

-- 4. Least-Privilege SECURITY DEFINER Helpers (Keep FORCE RLS on Tenant Tables!)
-- Owned by the migration admin; callable by non-superuser meridian_app strictly for
-- authentication bootstrap, invite token lookup, and atomic worker job claiming.

CREATE OR REPLACE FUNCTION meridian_lookup_user_memberships(p_user_id TEXT)
RETURNS TABLE (
  organization_id TEXT,
  organization_name TEXT,
  user_id TEXT,
  email TEXT,
  display_name TEXT,
  role TEXT,
  department TEXT,
  status TEXT,
  joined_at TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    m.organization_id,
    o.name AS organization_name,
    m.user_id,
    m.email,
    m.display_name,
    m.role,
    m.department,
    m.status,
    m.joined_at
  FROM org_members m
  JOIN organizations o ON o.id = m.organization_id
  WHERE m.user_id = p_user_id
    AND m.status = 'active'
  ORDER BY m.joined_at ASC;
$$;

CREATE OR REPLACE FUNCTION meridian_lookup_invite_by_token_hash(p_token_hash TEXT)
RETURNS TABLE (
  id TEXT,
  organization_id TEXT,
  organization_name TEXT,
  email TEXT,
  role TEXT,
  department TEXT,
  status TEXT,
  expires_at TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    i.id,
    i.organization_id,
    o.name AS organization_name,
    i.email,
    i.role,
    i.department,
    i.status,
    i.expires_at
  FROM org_invites i
  JOIN organizations o ON o.id = i.organization_id
  WHERE i.token_hash = p_token_hash
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION meridian_claim_next_job(p_worker_id TEXT, p_lease_seconds INTEGER DEFAULT 120)
RETURNS SETOF jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_job jobs%ROWTYPE;
BEGIN
  SELECT *
    INTO v_job
  FROM jobs
  WHERE status = 'queued'
    AND dead_lettered = FALSE
    AND (next_retry_at IS NULL OR next_retry_at <= NOW())
  ORDER BY created_at ASC
  FOR UPDATE SKIP LOCKED
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  UPDATE jobs
  SET status = 'parsing',
      attempts = attempts + 1,
      progress_pct = GREATEST(10, progress_pct),
      stage_message = 'Claimed by worker ' || p_worker_id,
      locked_by = p_worker_id,
      lease_expires_at = NOW() + make_interval(secs => GREATEST(30, p_lease_seconds)),
      started_at = COALESCE(started_at, NOW()),
      updated_at = NOW()
  WHERE id = v_job.id
  RETURNING * INTO v_job;

  RETURN NEXT v_job;
END;
$$;

CREATE OR REPLACE FUNCTION meridian_recover_expired_jobs()
RETURNS TABLE (
  recovered_id TEXT,
  organization_id TEXT,
  new_status TEXT,
  dead_lettered BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN QUERY
  WITH expired AS (
    SELECT id, jobs.organization_id, attempts, max_attempts
    FROM jobs
    WHERE status IN ('parsing', 'extracting')
      AND locked_by IS NOT NULL
      AND lease_expires_at IS NOT NULL
      AND lease_expires_at <= NOW()
    FOR UPDATE SKIP LOCKED
  ),
  updated AS (
    UPDATE jobs j
    SET
      status = CASE WHEN e.attempts >= e.max_attempts THEN 'failed' ELSE 'queued' END,
      dead_lettered = CASE WHEN e.attempts >= e.max_attempts THEN TRUE ELSE FALSE END,
      error_code = CASE WHEN e.attempts >= e.max_attempts THEN 'WORKER_INTERRUPTED_MAX_ATTEMPTS' ELSE j.error_code END,
      error_message = CASE
        WHEN e.attempts >= e.max_attempts THEN 'Job interrupted across worker restarts and moved to dead-letter state.'
        ELSE j.error_message
      END,
      stage_message = CASE
        WHEN e.attempts >= e.max_attempts THEN 'Moved to dead-letter queue after max retry attempts.'
        ELSE 'Recovered after expired worker lease; re-queued.'
      END,
      locked_by = NULL,
      lease_expires_at = NULL,
      next_retry_at = CASE WHEN e.attempts >= e.max_attempts THEN NULL ELSE NOW() + interval '5 seconds' END,
      updated_at = NOW()
    FROM expired e
    WHERE j.id = e.id
    RETURNING j.id, j.organization_id, j.status, j.dead_lettered
  )
  SELECT updated.id, updated.organization_id, updated.status, updated.dead_lettered FROM updated;
END;
$$;

-- 5. Least-Privilege Grants for meridian_app
GRANT SELECT, INSERT, UPDATE, DELETE ON users, auth_sessions TO meridian_app;
GRANT EXECUTE ON FUNCTION hybrid_search_kb_chunks(TEXT, TEXT, vector(768), TEXT, TEXT, BOOLEAN, INTEGER) TO meridian_app;
GRANT EXECUTE ON FUNCTION meridian_lookup_user_memberships(TEXT) TO meridian_app;
GRANT EXECUTE ON FUNCTION meridian_lookup_invite_by_token_hash(TEXT) TO meridian_app;
GRANT EXECUTE ON FUNCTION meridian_claim_next_job(TEXT, INTEGER) TO meridian_app;
GRANT EXECUTE ON FUNCTION meridian_recover_expired_jobs() TO meridian_app;
