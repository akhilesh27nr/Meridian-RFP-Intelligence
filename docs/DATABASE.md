# Database Architecture & Operations

Meridian uses **PostgreSQL 16** with the `pgcrypto` and `pgvector` extensions as its authoritative persistent store. Schema definitions live in versioned SQL migrations (`db/migrations/`) and are mirrored in Drizzle ORM (`src/server/db/schema.ts`).

## Migrations Overview

SQL migrations are applied in order during Docker container initialization (`/docker-entrypoint-initdb.d`) or manually via `npm run db:migrate:sql` (`scripts/migrate.ts`, which tracks applied checksums in `schema_migrations`):

1. **`db/migrations/001_initial_schema.sql`**
   - Enables `pgcrypto` and `vector` extensions.
   - Creates core tenant, RFP, Knowledge Base, drafting, approval, clarification, job, and audit tables.
   - Adds `content_tsv` generated English `tsvector` column + GIN index and HNSW cosine index on `kb_chunks`.
   - Creates the `enforce_append_only_audit_logs()` trigger function and `trg_audit_logs_append_only` (`BEFORE UPDATE OR DELETE ON audit_logs`).
   - Enables initial RLS policies and defines `hybrid_search_kb_chunks(...)`.

2. **`db/migrations/002_rls_and_enterprise_hardening.sql`**
   - Hardens `organizations` and tenant tables with `FORCE ROW LEVEL SECURITY` using strict fail-closed policies (`NULLIF(current_setting('app.current_org_id', true), '') IS NOT NULL AND organization_id = current_setting('app.current_org_id', true)`).
   - Creates `export_artifacts` table with `FORCE ROW LEVEL SECURITY`.
   - Adds `lock_version` optimistic concurrency columns, `org_invites.token_hash`, `kb_documents.indexing_status`, `kb_chunks` embedding metadata columns, `draft_approvals.draft_version_number`, and `jobs` retry/dead-letter columns (`attempt_count`, `max_attempts`, `error_code`, `next_retry_at`, `dead_lettered`).
   - Adds same-organization composite foreign keys to prevent cross-tenant parent/child references.
   - Widens `org_members.role` / `org_invites.role` check constraints to support canonical enterprise roles (`org_admin`, `proposal_manager`, `sme_contributor`, `reviewer`, `auditor`) and legacy aliases (`admin`, `sme_reviewer`, `viewer`).
   - Creates `meridian_lock_org_audit_chain(p_org_id)` using `pg_advisory_xact_lock` for serialized per-org hash-chain appends, and executes `REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM PUBLIC`.
   - Creates non-superuser `NOBYPASSRLS` runtime role `meridian_app` (if not already present).

3. **`db/migrations/003_self_hosted_auth_jobs_and_768_embeddings.sql`**
   - Creates global authentication tables `users` (with `scrypt` `password_hash`) and `auth_sessions` (storing SHA-256 `token_hash` and `csrf_token`).
   - Migrates `kb_chunks.embedding` from `vector(256)` to `vector(768)` and recreates `idx_kb_chunks_embedding_hnsw` and `hybrid_search_kb_chunks(...)` for 768-dimensional `nomic-embed-text` vectors (RRF `k = 60`).
   - Adds background worker columns to **`jobs`** (`resource_id`, `payload_json`, `result_json`, `locked_by`, `lease_expires_at`, `completed_at`) plus `idx_jobs_claimable` and `idx_jobs_expired_lease`.
   - Creates `SECURITY DEFINER` operational helper functions granted to `meridian_app`:
     - `meridian_lookup_user_memberships(p_user_id)` — resolves a user's active organizations at sign-in before a tenant context is set.
     - `meridian_lookup_invite_by_token_hash(p_token_hash)` — resolves an invitation prior to onboarding.
     - `meridian_claim_next_job(p_worker_id, p_lease_seconds)` — atomically claims one queued job using `FOR UPDATE SKIP LOCKED`.
     - `meridian_recover_expired_jobs()` — re-queues jobs whose worker lease expired or dead-letters jobs at `max_attempts`.

4. **`db/init/04_configure_app_role.sh`** (Docker Compose init script)
   - Runs after `001`–`003` on fresh PostgreSQL volume initialization.
   - Sets the password of `meridian_app` from `POSTGRES_APP_PASSWORD` and grants table/sequence privileges.
   - **Important note on `audit_logs` privileges**: Because `04_configure_app_role.sh` runs `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES ... TO meridian_app`, `UPDATE` and `DELETE` are still unconditionally blocked by the `trg_audit_logs_append_only` database trigger (while `TRUNCATE` remains revoked). For defense-in-depth in hardened production deployments, operators may additionally run `REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM meridian_app;` after initialization.

---

## Table Inventory & RLS Scope

### Tenant-Scoped Tables (17 Tables with `ENABLE` + `FORCE ROW LEVEL SECURITY`)
Every table below requires `set_config('app.current_org_id', $orgId, true)` inside `withTenantTransaction(...)` (`src/server/db/pool.ts`):

- `organizations` (policy matches `id = current_setting('app.current_org_id', true)`)
- `org_members`, `org_invites`
- `rfp_documents`, `rfp_sections`, `rfp_requirements`
- `kb_documents`, `kb_versions`, `kb_chunks`
- `response_drafts`, `draft_versions`, `draft_comments`, `draft_approvals`
- `buyer_clarifications`
- `jobs`
- `audit_logs`
- `export_artifacts`

### Global / Cross-Tenant Tables (Not RLS-Scoped)
- `users`: Local user identities (accessed via `withSystemTransaction` during authentication/bootstrap).
- `auth_sessions`: Hashed session tokens and CSRF tokens (accessed via `withSystemTransaction` during session verification/revocation).
- `schema_migrations`: Migration tracking table created by `scripts/migrate.ts`.

---

## Role Separation & Transaction Scopes

Meridian separates database access into two roles and two transaction helpers (`src/server/db/pool.ts`):

- **`meridian_admin`** (`DATABASE_ADMIN_URL`): Used exclusively for schema migrations (`npm run db:migrate:sql`). Never assigned to the running API or worker containers.
- **`meridian_app`** (`DATABASE_URL`): Non-superuser `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS` role used by both `server.ts` and `worker.ts`.
  - **`withTenantTransaction(orgId, fn)`**: Opens a PostgreSQL transaction, executes `SELECT set_config('app.current_org_id', $1, true)`, and runs all tenant queries in `enterpriseRepo.ts`, `rbacService.ts`, `auditChain.ts`, and `jobQueue.ts`.
  - **`withSystemTransaction(fn)`**: Used strictly for global authentication (`users`, `auth_sessions`), organization bootstrap (`organizations` insert), and the four audited `SECURITY DEFINER` helper functions (`meridian_lookup_user_memberships`, `meridian_lookup_invite_by_token_hash`, `meridian_claim_next_job`, `meridian_recover_expired_jobs`).

> **Note on `organizations` creation**: `ensureOrganization` in `src/server/rbacService.ts` runs inside `withSystemTransaction`. If `organizations` has `FORCE ROW LEVEL SECURITY` enabled for `meridian_app`, inserting a brand-new organization requires either executing bootstrap with a role permitted to insert into `organizations` or setting `app.current_org_id` to the new `orgId` prior to insert. Verify this in your target PostgreSQL environment when running `npm run bootstrap:admin` (see [docs/TESTING.md](TESTING.md) for live DB verification status).

---

## Hybrid Search Implementation (`hybrid_search_kb_chunks`)

Server-side Knowledge Base search (`POST /api/orgs/:orgId/kb/search`) invokes `hybrid_search_kb_chunks` inside `withTenantTransaction`:
- Filters strictly by `organization_id = p_org_id` (and RLS), `is_active = TRUE`, optional `department`, optional `doc_type`, and expiry/status rules (`doc_status = 'active'` and non-expired unless `p_include_outdated = TRUE`).
- Computes lexical rank using PostgreSQL English `tsvector` (`websearch_to_tsquery` + `ts_rank_cd`).
- Computes semantic rank using `pgvector` cosine distance (`embedding <=> p_query_embedding` on 768-dim vectors).
- Merges both rankings via Reciprocal Rank Fusion (`1.0 / (60.0 + l_rank) + 1.0 / (60.0 + s_rank)`).

---

## Verifying RLS & Audit Log Immutability

The repository includes an executable SQL verification script at `db/tests/verify_rls_and_immutability.sql`. It tests (as role `meridian_app`):
1. Empty `app.current_org_id` fails closed (returns 0 rows).
2. Tenant A sees only Tenant A rows across `rfp_documents` and `kb_chunks`.
3. Cross-tenant `INSERT` under Tenant A's session is rejected by RLS `WITH CHECK`.
4. `UPDATE` and `DELETE` against `audit_logs` are rejected by the append-only enforcement layer.

Run against a live PostgreSQL 16 instance:

```bash
psql "$DATABASE_ADMIN_URL" -v ON_ERROR_STOP=1 -f db/tests/verify_rls_and_immutability.sql
```

This script is also wired into `.github/workflows/ci.yml` against a `pgvector/pgvector:pg16` service container.
