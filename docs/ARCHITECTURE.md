# Architecture

Meridian RFP Intelligence is a self-hosted web application composed of a React SPA frontend, an Express + TypeScript API server, a dedicated PostgreSQL-backed background worker, a PostgreSQL 16 + `pgvector` database enforcing `FORCE ROW LEVEL SECURITY`, local filesystem document storage, and a local Ollama inference engine.

## System Topology

```mermaid
flowchart TB
  Browser["Browser SPA<br/>React 19 + TypeScript + Vite"]

  subgraph SelfHosted["Self-Hosted Deployment (Docker Compose / Linux Host)"]
    Proxy["Reverse Proxy (Optional Production)<br/>Caddy / Nginx (HTTPS/TLS)"]
    API["Meridian API Server (server.ts)<br/>Node.js 22 + Express + Zod + Drizzle ORM"]
    Worker["Background Worker (worker.ts)<br/>Lease Heartbeats · Retries · Dead-Letter"]
    Storage[("Local Private Storage<br/>MERIDIAN_STORAGE_DIR<br/>tenants/&lt;orgId&gt;/objects/*.bin<br/>.tmp/ · .staging/")]
    PG[("PostgreSQL 16 + pgvector(768)<br/>FORCE ROW LEVEL SECURITY<br/>meridian_app (NOBYPASSRLS)<br/>FTS GIN + HNSW Cosine + jobs + audit_logs")]
    Ollama["Local Ollama Server<br/>qwen2.5:7b-instruct (JSON chat)<br/>nomic-embed-text (768-dim vectors)"]
  end

  Browser -->|HTTPS / HTTP + HttpOnly Cookie + X-CSRF-Token| Proxy
  Proxy --> API
  Browser -.->|Local dev direct| API
  API -->|withTenantTransaction / withSystemTransaction| PG
  Worker -->|FOR UPDATE SKIP LOCKED + Lease Heartbeat| PG
  API -->|Atomic UUID write + SHA-256 verify| Storage
  Worker -->|Read/clean .staging + write private objects| Storage
  API -->|POST /api/chat & /api/embed (Bounded Semaphore)| Ollama
  Worker -->|POST /api/chat & /api/embed| Ollama
```

## Core Components

### 1. Frontend Application (`src/`)
- **Stack**: React 19, TypeScript, Vite 6, Tailwind CSS v4, Lucide icons.
- **Workspaces (`src/App.tsx`, `src/components/`)**:
  - `SignInGate`: Local credential sign-in, invite token onboarding, runtime readiness inspection, and optional first-admin web bootstrap.
  - `OverviewView`: Workspace KPI summary, pipeline status, and quick navigation.
  - `RfpWorkbenchView`: RFP upload, parsed section inspection, extracted requirement matrix, verification statuses, manual requirement creation, and quality/conflict flags.
  - `KnowledgeBaseView`: Versioned internal document library (policies, SOPs, certifications, past proposals, approved answers), chunk reuse tracking, and expiry management.
  - `HybridSearchView`: Server-authoritative hybrid retrieval (`tsvector` FTS + `pgvector(768)` cosine similarity merged with Reciprocal Rank Fusion `k = 60`).
  - `DraftingReviewView`: Citation-backed response generation, second-pass claim verification, optimistic locking (`lockVersion`), review comments, single/dual sign-off approvals, approval invalidation on edit, buyer clarification tracking, and answer promotion to KB.
  - `ExportAnalyticsView`: Mechanical export gate evaluation and XLSX/Markdown proposal package generation.
  - `AuditLogView`: Append-only organization audit log viewer with SHA-256 hash-chain verification status.
  - `GovernanceView`: Team membership management, one-time hashed invites, organization PHI/retention/dual-sign-off policy configuration, and background job queue monitoring.

### 2. API Server (`server.ts`, `src/server/`)
- **Entrypoint (`server.ts`)**: Loads validated configuration (`src/server/config.ts`), runs PostgreSQL startup verification in `production` / `self_hosted_local` modes, serves the API and Vite/static frontend on `PORT` (default `3000`), and implements graceful `SIGTERM`/`SIGINT` shutdown.
- **Security & Middleware (`src/server/appFactory.ts`, `src/server/authMiddleware.ts`, `src/server/rbacService.ts`)**:
  - Strict Content-Security-Policy, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`, HSTS (in production), and CORS origin allowlisting.
  - `requireAuth`: Verifies `meridian_session` HttpOnly cookie (or `Authorization: Bearer`) against SHA-256 hashed rows in `auth_sessions`, and enforces `X-CSRF-Token` + `Origin` validation on cookie-authenticated mutations.
  - `requireOrgRole`: Enforces organization membership and canonical least-privilege roles (`org_admin`, `proposal_manager`, `sme_contributor`, `reviewer`, `auditor`).
  - Rate limiters: Separate in-memory IP/route buckets for general API calls, authentication endpoints, and AI endpoints.

### 3. Document Ingestion & Security Pipeline (`src/server/ingestionProcessor.ts`)

```mermaid
sequenceDiagram
  autonumber
  participant Client as Browser / API Client
  participant API as Express API / Worker
  participant Parser as DocumentParser<br/>(unpdf / mammoth / exceljs)
  participant Scanner as SecurityScanner<br/>(PHI + Injection)
  participant Store as LocalFilesystemStorage
  participant Ollama as Local Ollama
  participant DB as PostgreSQL (RLS)

  Client->>API: Upload RFP / KB file (<= 25 MB)
  API->>Parser: Validate magic bytes, ZIP/cell limits, parse to sections
  Parser-->>API: Parsed sections + metadata
  API->>Scanner: Windowed scan across 100% of text (<= 5M chars)
  alt Scan exceeds MERIDIAN_MAX_SCAN_CHARS
    Scanner-->>Client: HTTP 422 PHI_SCAN_INCOMPLETE (Fail Closed)
  else PHI detected + policy = block
    Scanner-->>Client: HTTP 422 PHI_BLOCKED (0 bytes stored, 0 AI calls)
  else PHI detected + policy = route_to_compliance
    API->>DB: Save RFP metadata + withheld sections (0 raw upload stored, 0 AI calls)
    API-->>Client: Routed to compliance queue
  else Clean OR policy = redact
    API->>Store: Persist raw (clean) or redacted text with UUID + SHA-256
    API->>Ollama: Extract requirements / generate 768-dim embeddings (sanitized text only)
    API->>DB: Save bundle + append-only SHA-256 audit log inside RLS txn
    API-->>Client: Persisted result + Coverage Report
  end
```

- **Supported Formats (`src/server/documentParser.ts`)**: `.pdf` (`unpdf`), `.docx` (`mammoth`), `.xlsx` & `.csv` (`exceljs` / built-in CSV parser), `.txt` & `.md`. Legacy `.xls` and `.doc` are explicitly rejected with actionable errors.
- **Safety Limits**: 25 MB file size limit, magic-byte validation, OOXML ZIP entry count (2,000 max) and uncompressed size (150 MB max) bomb guards, spreadsheet row/column/cell limits (5,000 rows/sheet, 100 cols, 150,000 total cells).
- **Synchronous vs. Asynchronous Execution**:
  - Synchronous routes (`POST /api/rfps/ingest`, `POST /api/kb/process`) execute `executeRfpIngestion` / `executeKbIngestion` inline during the HTTP request while recording job progress in the `jobs` table.
  - Asynchronous routes (`POST /api/orgs/:orgId/rfps/ingest-async`, `POST /api/orgs/:orgId/kb/ingest-async`) stage uploaded files in `${MERIDIAN_STORAGE_DIR}/.staging/`, enqueue a row in `jobs` with a SHA-256 deterministic idempotency key, and return HTTP `202 Accepted` for `worker.ts` to execute.

### 4. Durable Background Worker (`worker.ts`, `src/server/providers/jobQueue.ts`)
- Runs as a separate Node.js container (`worker` service in `docker-compose.yml`).
- Uses `meridian_claim_next_job(worker_id, lease_seconds)` (`FOR UPDATE SKIP LOCKED`) so multiple workers cannot claim the same job.
- Renews leases periodically via `heartbeatLeaseDurable` (`MERIDIAN_WORKER_LEASE_SECONDS`, default `300s`).
- Runs `meridian_recover_expired_jobs()` on startup and every 10th poll cycle to re-queue interrupted jobs or dead-letter jobs that have reached `max_attempts` (default `3`).
- Cleans up staged files in `.staging/` on terminal completion or dead-lettering.

### 5. Knowledge Base, Hybrid Retrieval & Drafting
- **Chunking & Incremental Versioning (`src/lib/chunkingAndSearch.ts`)**: Splits sections into content-hashed chunks (`SHA-256`). Uploading a new version of a KB document diffs chunk hashes so unchanged chunks reuse existing vectors and only new/modified chunks are re-embedded.
- **Hybrid Retrieval (`src/server/repositories/enterpriseRepo.ts`)**: Executes PostgreSQL `hybrid_search_kb_chunks(...)` inside `withTenantTransaction`, combining English `tsvector` full-text search (`websearch_to_tsquery` + `ts_rank_cd`) with `pgvector(768)` HNSW cosine distance via Reciprocal Rank Fusion (`1 / (60 + rank)`).
- **Degraded Mode**: If Ollama is unavailable during KB ingestion, chunks are still stored and searchable via keyword FTS (`indexingStatus: 'review_needed'`), without fabricating fake embedding vectors.
- **Grounded Drafting & Claim Verification (`src/lib/workflowEngine.ts`, `src/server/geminiService.ts`)**: Generates citation-bound drafts from server-retrieved chunks only, issues explicit Gap Notices when evidence is missing/outdated, runs a second-pass claim verification check, enforces optimistic concurrency (`lockVersion`), invalidates prior approvals on edit, and enforces the mechanical export gate (`evaluateExportGate`) before producing `.xlsx` or `.md` packages.

### 6. Provider Abstraction & Runtime Profiles

Meridian isolates external infrastructure behind provider interfaces (`src/server/providers/`):

| Subsystem | Default Self-Hosted Provider | Optional Enterprise Adapter (Disabled by Default) |
|---|---|---|
| Identity & Auth | `local` (`LocalAuthService` + PostgreSQL `users` / `auth_sessions`) | `entra_id` (Microsoft Entra ID OIDC/JWKS), `firebase` (dev/legacy) |
| AI Models & Embeddings | `ollama` (Local `qwen2.5:7b-instruct` + `nomic-embed-text`) | `azure_openai` (Azure OpenAI / AI Foundry) |
| Document Storage | `local_fs` (`MERIDIAN_STORAGE_DIR`, UUID files, SHA-256) | `azure_blob` (Azure Blob Storage via Managed Identity / bearer token) |
| Document Parser | `local` (`unpdf`, `mammoth`, `exceljs`) | `azure_doc_intelligence` (Azure Document Intelligence OCR/layout) |

Runtime profiles (`MERIDIAN_RUNTIME_PROFILE` in `src/server/config.ts`):
- `self_hosted_local`: Self-hosted development/evaluation with PostgreSQL + Ollama.
- `production`: Self-hosted production; fails closed on startup if `DATABASE_URL` is missing, enforces HTTPS/secure cookie policies, and requires explicit `ALLOWED_ORIGINS`.
- `aistudio_preview`: Activated automatically when no `DATABASE_URL` is configured outside `NODE_ENV=test` / `production`. Serves the UI and status endpoints while returning HTTP `503 SERVICE_UNAVAILABLE` for persistence/auth routes (never silently falling back to in-memory storage).
- `test`: Activated under `NODE_ENV=test` for automated unit/API tests using explicit in-memory test doubles and mock HTTP providers.

## Architecture Decision Records

Historical and detailed ADRs are preserved in [`docs/adr/`](adr/):
- [ADR-001: Cloud-Neutral Architecture & Azure Target](adr/ADR-001-cloud-neutral-architecture-and-azure-target.md)
- [ADR-002: PostgreSQL 16 + pgvector + RLS Data Platform](adr/ADR-002-postgresql-pgvector-rls-data-platform.md)
- [ADR-003: Security Hardening & SHA-256 Content Hashing](adr/ADR-003-security-hardening-and-sha256-content-hashing.md)
