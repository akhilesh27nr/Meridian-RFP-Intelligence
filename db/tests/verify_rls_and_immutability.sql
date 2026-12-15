-- ============================================================================
-- PostgreSQL Row-Level Security, 768-Dim pgvector, Composite FK Isolation,
-- Durable Worker Claiming & Append-Only Audit Verification Suite
-- Run in CI against pgvector/pgvector:pg16 after applying 001 + 002 + 003.
-- Fails the transaction with an explicit exception if any invariant breaks.
-- ============================================================================

-- Seed two isolated organizations, users, KB chunks (vector(768)), and jobs before dropping to meridian_app
INSERT INTO organizations (id, name, owner_id) VALUES ('org_alpha', 'Alpha Health', 'user_a') ON CONFLICT DO NOTHING;
INSERT INTO organizations (id, name, owner_id) VALUES ('org_beta', 'Beta Health', 'user_b') ON CONFLICT DO NOTHING;

INSERT INTO users (id, email, password_hash, display_name)
VALUES
  ('user_a', 'a@alpha.test', 'scrypt$test$test', 'Alpha Admin'),
  ('user_b', 'b@beta.test', 'scrypt$test$test', 'Beta Admin')
ON CONFLICT DO NOTHING;

INSERT INTO org_members (organization_id, user_id, email, display_name, role, department, idp_provider)
VALUES
  ('org_alpha', 'user_a', 'a@alpha.test', 'Alpha Admin', 'org_admin', 'Governance', 'local'),
  ('org_beta', 'user_b', 'b@beta.test', 'Beta Admin', 'org_admin', 'Governance', 'local')
ON CONFLICT DO NOTHING;

INSERT INTO rfp_documents (
  id, organization_id, owner_id, title, file_name, file_type, file_size_bytes,
  storage_object_key, sha256_hash, status
)
VALUES
  ('rfp_alpha_1', 'org_alpha', 'user_a', 'Alpha RFP', 'alpha.pdf', 'pdf', 1024, 'tenants/org_alpha/alpha.pdf', repeat('a', 64), 'ready'),
  ('rfp_beta_1', 'org_beta', 'user_b', 'Beta RFP', 'beta.pdf', 'pdf', 2048, 'tenants/org_beta/beta.pdf', repeat('b', 64), 'ready')
ON CONFLICT DO NOTHING;

INSERT INTO kb_documents (
  id, organization_id, owner_id, title, doc_type, department, status
)
VALUES
  ('kb_alpha_1', 'org_alpha', 'user_a', 'Alpha HIPAA Security Policy', 'policy', 'Security', 'active'),
  ('kb_beta_1', 'org_beta', 'user_b', 'Beta Confidential Policy', 'policy', 'Security', 'active')
ON CONFLICT DO NOTHING;

INSERT INTO kb_chunks (
  id, organization_id, kb_doc_id, kb_doc_title, doc_type, department, version_number,
  chunk_index, section_heading, page_number, content, content_hash, doc_status, is_active,
  embedding, embedding_model, embedding_dimensions
)
VALUES (
  'chk_alpha_768', 'org_alpha', 'kb_alpha_1', 'Alpha HIPAA Security Policy', 'policy', 'Security', 1,
  0, 'Encryption Controls', 1, 'Alpha enforces AES-256 encryption at rest and TLS 1.3 in transit.',
  'sha256_' || repeat('1', 64), 'active', TRUE,
  ('[' || array_to_string(array_fill(0.036::real, ARRAY[768]), ',') || ']')::vector(768),
  'nomic-embed-text', 768
)
ON CONFLICT DO NOTHING;

INSERT INTO jobs (
  id, organization_id, type, status, idempotency_key, progress_pct, stage_message, payload_json
)
VALUES (
  'job_alpha_1', 'org_alpha', 'rfp_ingest', 'queued', 'idem_alpha_1', 5, 'Queued', '{"test":true}'::jsonb
)
ON CONFLICT DO NOTHING;

INSERT INTO audit_logs (
  id, organization_id, actor_uid, actor_email, action, resource_type,
  resource_id, summary, prev_hash, entry_hash
)
VALUES (
  'aud_alpha_1', 'org_alpha', 'user_a', 'a@alpha.test', 'RFP_UPLOADED', 'rfp_document',
  'rfp_alpha_1', 'Uploaded RFP', repeat('0', 64), repeat('c', 64)
)
ON CONFLICT DO NOTHING;

-- Execute all assertions as least-privilege non-superuser role meridian_app (NOBYPASSRLS)
BEGIN;
SET LOCAL ROLE meridian_app;

DO $$
DECLARE
  v_count INTEGER;
  v_err TEXT;
  v_claimed_id TEXT;
  v_claimed_2 TEXT;
  v_vec vector(768);
BEGIN
  -- Test 1: Unset / empty app.current_org_id MUST return 0 rows (fail closed)
  PERFORM set_config('app.current_org_id', '', true);
  SELECT COUNT(*) INTO v_count FROM rfp_documents;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'RLS_FAIL_OPEN: Expected 0 rows when app.current_org_id is empty, got %', v_count;
  END IF;

  -- Test 2: Scoped to org_alpha MUST see only org_alpha rows
  PERFORM set_config('app.current_org_id', 'org_alpha', true);
  SELECT COUNT(*) INTO v_count FROM rfp_documents;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'RLS_SCOPE_ERROR: Expected 1 row for org_alpha, got %', v_count;
  END IF;

  -- Test 3: 768-dim hybrid_search_kb_chunks works for org_alpha and never leaks org_beta
  v_vec := ('[' || array_to_string(array_fill(0.036::real, ARRAY[768]), ',') || ']')::vector(768);
  SELECT COUNT(*) INTO v_count
  FROM hybrid_search_kb_chunks('org_alpha', 'AES-256 encryption', v_vec, NULL, NULL, FALSE, 5);
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'HYBRID_SEARCH_768_ERROR: Expected 1 chunk for org_alpha, got %', v_count;
  END IF;

  -- Test 4: Cross-tenant INSERT into org_beta while scoped to org_alpha MUST fail
  BEGIN
    INSERT INTO rfp_documents (
      id, organization_id, owner_id, title, file_name, file_type, file_size_bytes,
      storage_object_key, sha256_hash, status
    )
    VALUES (
      'rfp_spoof_1', 'org_beta', 'user_a', 'Spoof', 'spoof.pdf', 'pdf', 128,
      'tenants/org_beta/spoof.pdf', repeat('d', 64), 'ready'
    );
    RAISE EXCEPTION 'RLS_INSERT_BYPASS: Cross-tenant insert succeeded unexpectedly';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  -- Test 5: Cross-tenant composite FK MUST fail
  BEGIN
    INSERT INTO rfp_sections (
      id, organization_id, rfp_id, page_number, section_label, content_type, raw_content, order_index
    )
    VALUES (
      'sec_cross_org', 'org_alpha', 'rfp_beta_1', 1, 'Cross-Org Attempt', 'text', 'Forbidden', 0
    );
    RAISE EXCEPTION 'CROSS_ORG_FK_BYPASS: Cross-organization foreign key succeeded unexpectedly';
  EXCEPTION WHEN foreign_key_violation THEN
    NULL;
  END;

  -- Test 6: SECURITY DEFINER login membership lookup works for meridian_app
  SELECT COUNT(*) INTO v_count FROM meridian_lookup_user_memberships('user_a');
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'LOGIN_LOOKUP_ERROR: Expected 1 membership for user_a, got %', v_count;
  END IF;

  -- Test 7: Atomic SKIP LOCKED worker claim works once and blocks duplicate claim
  SELECT id INTO v_claimed_id FROM meridian_claim_next_job('worker_test_1', 60);
  IF v_claimed_id IS DISTINCT FROM 'job_alpha_1' THEN
    RAISE EXCEPTION 'WORKER_CLAIM_ERROR: Expected job_alpha_1, got %', v_claimed_id;
  END IF;
  SELECT id INTO v_claimed_2 FROM meridian_claim_next_job('worker_test_2', 60);
  IF v_claimed_2 IS NOT NULL THEN
    RAISE EXCEPTION 'WORKER_DOUBLE_CLAIM: Expected NULL on second claim, got %', v_claimed_2;
  END IF;

  -- Test 8: audit_logs UPDATE & DELETE MUST fail
  BEGIN
    UPDATE audit_logs SET summary = 'TAMPERED' WHERE id = 'aud_alpha_1';
    RAISE EXCEPTION 'AUDIT_IMMUTABILITY_BYPASS: UPDATE on audit_logs succeeded unexpectedly';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
      IF position('append-only' IN lower(v_err)) = 0 THEN
        RAISE EXCEPTION 'Unexpected error on audit_logs UPDATE: %', v_err;
      END IF;
  END;

  BEGIN
    DELETE FROM audit_logs WHERE id = 'aud_alpha_1';
    RAISE EXCEPTION 'AUDIT_IMMUTABILITY_BYPASS: DELETE on audit_logs succeeded unexpectedly';
  EXCEPTION
    WHEN insufficient_privilege THEN NULL;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_err = MESSAGE_TEXT;
      IF position('append-only' IN lower(v_err)) = 0 THEN
        RAISE EXCEPTION 'Unexpected error on audit_logs DELETE: %', v_err;
      END IF;
  END;

  RAISE NOTICE 'ALL POSTGRESQL RLS, 768-DIM VECTOR, WORKER CLAIM & AUDIT IMMUTABILITY ASSERTIONS PASSED.';
END $$;

ROLLBACK;
