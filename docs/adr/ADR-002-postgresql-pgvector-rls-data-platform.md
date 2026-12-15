# ADR-002: PostgreSQL 16 + pgvector + FORCE ROW LEVEL SECURITY Data Platform

- **Status**: Accepted — Superseded in part by Migration 003 (see [docs/DATABASE.md](../DATABASE.md) for current `vector(768)` embeddings, local auth, and `trg_audit_logs_append_only`)
- **Date**: 2026-12-14
- **Owner**: Meridian Engineering

> **Note**: This ADR documents the Migration 002 milestone (`vector(256)`). Migration `003_self_hosted_auth_jobs_and_768_embeddings.sql` subsequently upgraded `kb_chunks.embedding` and `hybrid_search_kb_chunks` to `vector(768)` for local Ollama `nomic-embed-text`, and added local `users`/`auth_sessions` and durable `jobs` leasing. The actual PostgreSQL append-only trigger is named `trg_audit_logs_append_only`. Refer to [docs/DATABASE.md](../DATABASE.md) and [docs/ARCHITECTURE.md](../ARCHITECTURE.md) as the current source of truth.

## Context
Meridian requires ACID transactions for multi-step ingestion, server-authoritative drafting, optimistic concurrency control, dual sign-off approvals, version snapshots, export artifact manifests, and tamper-evident audit trails, alongside scalable server-side hybrid retrieval (BM25/`tsvector` full-text search combined with `pgvector` cosine similarity via Reciprocal Rank Fusion) across thousands of Knowledge Base chunks without client-side caps.

## Decision
1. **Relational Core & ORM**: Production persistence targets **PostgreSQL 16+ with `pgvector` and `pgcrypto`**, managed via versioned SQL migrations (`db/migrations/001_initial_schema.sql` and `db/migrations/002_rls_and_enterprise_hardening.sql`) and typed Drizzle ORM schemas (`src/server/db/schema.ts`, `src/server/db/pool.ts`, `drizzle.config.ts`).
2. **Fail-Closed Tenant Isolation (`FORCE ROW LEVEL SECURITY`)**: Every tenant-scoped table enforces `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`, keyed to transaction-local `set_config('app.current_org_id', $1, true)` via `withTenantTransaction(...)`. If `app.current_org_id` is unset or empty, RLS policies fail closed (zero rows visible/writable). Same-org composite foreign keys prevent cross-tenant parent/child linking.
3. **Least-Privilege Runtime Role**: Migrations run under `meridian_admin`, whereas the runtime application connects as non-superuser `NOBYPASSRLS` role `meridian_app` (verified in CI by `db/tests/verify_rls_and_immutability.sql`).
4. **Canonical Embedding Dimension (`256`) & Hybrid Search**: `kb_chunks` maintains a `tsvector` GIN index and an HNSW `vector(256)` cosine index matching `MERIDIAN_EMBEDDING_DIMENSIONS=256`. Server-side `hybridSearchKb` executes strict Reciprocal Rank Fusion (`k = 60`) with metadata filters (`department`, `docType`, `includeOutdated`), pagination, and zero client-supplied chunk trust.
5. **Tamper-Evident Append-Only Audit Log**: `audit_logs` blocks `UPDATE`/`DELETE` via both database trigger (`prevent_audit_log_mutation`) and revoked privileges for `meridian_app`, while `meridian_lock_org_audit_chain(org_id)` serializes per-organization SHA-256 hash-chain appends (`prev_hash`, `entry_hash`).
6. **Development Sandbox Adapter**: When `DATABASE_URL` is unset (zero-cost AI Studio sandbox), Meridian uses its local dev store / Firestore dev-adapter rules (`firestore.rules`) while enforcing identical Express auth, RBAC, Zod validation, and server-authoritative search/export gates.

## Consequences
- Cross-tenant isolation is enforced independently at both the Express RBAC layer and PostgreSQL RLS layer.
- Retrieval scales beyond client memory caps without trusting browser-supplied chunk or approval payloads.
