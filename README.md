# Meridian RFP Intelligence

**Meridian RFP Intelligence** is a 100% free, open-source, self-hosted Enterprise RFP Intelligence & Response Automation Platform built for enterprise procurement, proposal, compliance, and bid-management teams.

It runs entirely on your own hardware using open-source software — **zero paid APIs, zero mandatory cloud subscriptions, zero third-party SaaS accounts, and zero credit cards required.**

---

## Key Features

- **RFP Workbench & Multi-Window Extraction**: Upload PDF, DOCX, TXT, or Markdown RFPs, extract structured mandatory requirements, categorize by department, flag ambiguities/conflicts, and inspect full document coverage without silent truncation.
- **Grounded Drafting & Dual Sign-Off Review**: Draft requirement responses strictly grounded in active Knowledge Base citations with deterministic second-pass claim verification, gap notices when evidence is missing, stale-source invalidation, optimistic concurrency locking (`lockVersion`), and dual sign-off enforcement for high-risk categories (Security, Compliance, Legal, Clinical).
- **Mechanical Export Gate & Compliance Packages**: Generate formula-safe Excel (`.xlsx`) Compliance Matrices + Buyer Q&A Clarification sheets and Proposal Narrative packages with SHA-256 export hashes. Exports are mechanically blocked (`HTTP 409`) whenever mandatory requirements lack verified, approved drafts.
- **Hybrid Knowledge Base Search (`pgvector` + BM25/RRF)**: Combine 768-dimensional local `nomic-embed-text` dense vector search with lexical scoring, active-document filtering, and expiry alerts.
- **Local Multi-User Auth & Tenant Isolation**: Email/password authentication using `crypto.scrypt`, database-backed sessions in `HttpOnly` cookies, CSRF protection, account lockout, one-time invite onboarding, final-admin protection, and PostgreSQL `FORCE ROW LEVEL SECURITY` across tenant tables.
- **Fail-Closed PHI & Prompt-Injection Scanner**: Scans full documents in overlapping windows (no silent 250k cutoff) before any storage write or local LLM call. Enforces `block`, `redact`, or `route_to_compliance` policies and fails closed (`HTTP 422`) if scan safety ceilings are exceeded.
- **Durable PostgreSQL Background Worker**: Independent `worker.ts` process using `SELECT ... FOR UPDATE SKIP LOCKED`, lease heartbeats, expired-lease recovery, exponential retry backoff, and dead-letter handling.
- **Hash-Chained Audit Ledger**: Append-only, tamper-evident audit chain verified server-side and enforced at the database layer via triggers.

---

## Architecture

```
                      +-----------------------------------+
                      |   Browser (React 19 + Tailwind)   |
                      |  HttpOnly Cookie + X-CSRF-Token   |
                      +-----------------+-----------------+
                                        | HTTPS / HTTP (:3000)
                                        v
                      +-----------------------------------+
                      |   Meridian API Server (server.ts) |
                      |  Express + Local Auth + RBAC +    |
                      |  Fail-Closed PHI Guard + Disk     |
                      |  Upload Staging + Hybrid Search   |
                      +---+-------------+-------------+---+
                          |             |             |
          SQL + RLS       |             | Shared Vol  | Local HTTP
    (meridian_app role)   |             |             | (127.0.0.1 / host)
                          v             v             v
     +--------------------+--+  +-------+-------+  +--+----------------------+
     | PostgreSQL 16 +       |  | Private Local |  | Local Ollama Runtime    |
     | pgvector (768-dim)    |  | File Storage  |  | - qwen2.5:7b-instruct   |
     | - FORCE RLS           |  | ./data/docs   |  | - nomic-embed-text      |
     | - Append-Only Audits  |  | (UUID + SHA)  |  | (NO :cloud models)      |
     | - Durable Job Queue   |  +-------+-------+  +--+----------------------+
     +--------------------+--+          ^             ^
                          ^             |             |
                          | SKIP LOCKED |             |
                      +---+-------------+-------------+---+
                      | Background Worker (worker.ts)     |
                      | Async RFP/KB Parse, PHI Scan,     |
                      | Chunking, Embed, Lease Heartbeat  |
                      +-----------------------------------+
```

---

## Tech Stack (100% Free & Open-Source Default)

| Layer | Default Implementation | Cost |
| :--- | :--- | :--- |
| Frontend | React 19, TypeScript, Tailwind CSS v4, Vite | Free (OSS) |
| Backend API | Node.js 22, Express, Zod, Multer (disk staging), ExcelJS | Free (OSS) |
| Background Worker | Standalone Node.js 22 worker + PostgreSQL `FOR UPDATE SKIP LOCKED` | Free (OSS) |
| Database | PostgreSQL 16 + `pgvector` (`vector(768)`) + `FORCE ROW LEVEL SECURITY` | Free (OSS) |
| Authentication | Local email/password (`crypto.scrypt`) + DB-backed `HttpOnly` sessions + CSRF | Free (OSS) |
| AI / Embeddings | Local Ollama (`qwen2.5:7b-instruct` + `nomic-embed-text`) | Free (Local) |
| Document Storage | Private local filesystem (`MERIDIAN_STORAGE_DIR`, org-scoped UUIDs + SHA-256) | Free (Local) |
| Document Parsing | Local PDF (`unpdf`), DOCX (`mammoth`), TXT/MD parsers | Free (OSS) |

> **Optional enterprise adapters**: Isolated adapters for Microsoft Entra ID, Azure OpenAI, Azure Blob Storage, Azure Document Intelligence, and SharePoint remain completely disabled by default and are never required.

---

## Recommended Hardware for 10–20 Concurrent Users

| Tier | CPU | RAM | GPU (Optional but Recommended) | Disk | Expected AI Latency |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Minimum (CPU-only) | 8 vCPU / 8 cores | 16 GB | None | 40 GB SSD | 15–45s per LLM extraction window |
| Recommended (10–20 users) | 8–16 cores | 32 GB | 1x 8–12 GB VRAM GPU (e.g., RTX 3060/4060 Ti/4070 or Apple Silicon 24 GB+) | 100 GB NVMe | 2–8s per LLM extraction window |

Non-AI API endpoints (authentication, browsing RFPs, drafting edits, approvals, KB hybrid search, audit queries, Excel exports) handle 20+ concurrent users effortlessly on 4 CPU / 4 GB RAM.

---

## Prerequisites

- **Docker & Docker Compose v2** (recommended for production self-hosting) — OR **Node.js 22+**, **PostgreSQL 16 with `pgvector`**, and **Bun / npm** for manual development.
- **Ollama** installed locally on the host machine (recommended for direct GPU/Metal/CUDA acceleration) or via the optional Docker `ollama-docker` profile.

---

## Step 1: Install Ollama & Pull Local Models

Install Ollama from [https://ollama.com/download](https://ollama.com/download) (free, open-source local runner — no account or API key required).

```bash
# Pull the recommended local structured extraction & drafting model (~4.7 GB)
ollama pull qwen2.5:7b-instruct

# Pull the 768-dimensional local embedding model (~274 MB)
ollama pull nomic-embed-text

# Verify both local models are installed
ollama list
```

> **Security Policy**: Meridian explicitly blocks `:cloud` Ollama model tags and hosted `ollama.com` cloud endpoints so document text never leaves your network.

### Allowing Docker Containers to Reach Host Ollama

- **macOS & Windows (Docker Desktop)**: `http://host.docker.internal:11434` works out of the box.
- **Linux**: Bind Ollama to the Docker bridge or `0.0.0.0:11434` (firewalled to localhost/docker0 only) by setting `OLLAMA_HOST=0.0.0.0:11434` in the Ollama systemd unit, or use the containerized Ollama profile (`docker compose --profile ollama-docker up -d`).

---

## Environment Configuration Matrix (Zero AI Studio Secrets Required)

Meridian separates environment configuration cleanly by deployment target so you never need to enter fake database credentials or unnecessary Secrets in Google AI Studio:

| Environment | Template File | Runtime Profile (`MERIDIAN_RUNTIME_PROFILE`) | Mandatory Variables | Persistence & Services |
| :--- | :--- | :--- | :--- | :--- |
| **Google AI Studio Preview** | `.env.example` *(0 uncommented keys)* | `aistudio_preview` (auto-detected when `DATABASE_URL` is unset) | **None (0 variables, 0 secrets)** — `NODE_ENV`, `PORT`, `APP_URL` are supplied automatically by the preview host | Web UI & status APIs only (`/api/health/live`, `/api/runtime/status`). Skips PostgreSQL and Ollama network probes. Persistence/auth routes return `HTTP 503`. **Zero silent in-memory persistence or bypassed auth.** |
| **Local Docker Compose** | `deploy/docker.env.example` | `self_hosted_docker` | `POSTGRES_ADMIN_PASSWORD`, `POSTGRES_APP_PASSWORD` (Docker Compose wires `DATABASE_URL`, `OLLAMA_BASE_URL`, `/app/data/documents`) | Full persistent stack: PostgreSQL 16 + `pgvector(768)` + RLS, Local `scrypt` Auth, Local Ollama, Docker volume storage, and `worker.ts` container. 100% independent of Google AI Studio. |
| **Production Self-Hosted** | `deploy/production.env.example` | `self_hosted_production` | `POSTGRES_ADMIN_PASSWORD`, `POSTGRES_APP_PASSWORD`, `DATABASE_URL` (`meridian_app`), `APP_URL` (HTTPS), `ALLOWED_ORIGINS`, `COOKIE_SECURE=true`, `MERIDIAN_REQUIRE_DATABASE=true` | Strictly fail-closed at startup: refuses to boot if PostgreSQL is unreachable or if `MERIDIAN_STORAGE_PROVIDER=memory` is selected. |

> **Why root `.env.example` has zero uncommented `KEY=VALUE` lines**: Google AI Studio's workspace scanner prompts for every uncommented variable declared in root `.env.example`. Keeping all Docker/production templates under `deploy/` ensures AI Studio preview never asks for PostgreSQL, Ollama, storage, or worker variables.

---

## Step 2: Quick Start with Docker Compose (Recommended)

```bash
# 1. Clone the repository
git clone <your-repo-url> meridian-rfp-intelligence
cd meridian-rfp-intelligence

# 2. Create your local Docker environment file from the Docker template
cp deploy/docker.env.example .env

# 3. Generate strong random database passwords and update .env
#    Replace CHANGE_ME_STRONG_ADMIN_PASSWORD and CHANGE_ME_STRONG_APP_PASSWORD:
openssl rand -hex 24
openssl rand -hex 24

# 4. Build and start PostgreSQL 16 + pgvector, Meridian API, and Background Worker
docker compose up -d --build

# 5. Verify all containers and self-hosted services are healthy
docker compose ps
curl -s http://localhost:3000/api/health/ready
curl -s http://localhost:3000/api/runtime/status
curl -s http://localhost:3000/api/ai/status
```

> **Verification Note**: Automated unit and API contract tests verify configuration validation, fail-closed guards, scrypt hashing, local filesystem storage confinement, and PHI scanning in CI/preview. End-to-end persistence, PostgreSQL RLS enforcement, Ollama inference, and background worker durability must be verified on your local Docker host using the commands above and `db/tests/verify_rls_and_immutability.sql`.

### Optional: Run Ollama Inside Docker Instead of on the Host

```bash
# In .env, set: OLLAMA_BASE_URL=http://ollama:11434
docker compose --profile ollama-docker up -d --build

# Pull local models into the Ollama container volume
docker compose exec ollama ollama pull qwen2.5:7b-instruct
docker compose exec ollama ollama pull nomic-embed-text
```

---

## Step 3: Bootstrap the First Organization & Admin Account

Self-signup is disabled by default for multi-tenant security. Create your first organization and `org_admin` account via the CLI bootstrap script:

### With Docker Compose
```bash
docker compose exec api node scripts/bootstrapAdmin.ts \
  --org "Example Corp" \
  --email "admin@example.local" \
  --name "Platform Administrator" \
  --password "ChangeThisStrongPass123!"
```

### With Manual Local Setup
```bash
npm run bootstrap:admin -- \
  --org "Example Corp" \
  --email "admin@example.local" \
  --name "Platform Administrator" \
  --password "ChangeThisStrongPass123!"
```

Open **http://localhost:3000** in your browser and sign in with the bootstrapped email and password.

---

## Step 4: Onboarding Additional Team Members (Invite-Only)

1. Sign in as an `org_admin`.
2. Navigate to **Team & Access** in the left sidebar.
3. Enter the teammate's work email, assign a role (`org_admin`, `proposal_manager`, `sme_contributor`, `reviewer`, `auditor`, or `viewer`), enter their department, and click **Create Invite**.
4. Copy the generated **one-time invite token** (shown once; stored only as a SHA-256 hash in PostgreSQL) and deliver it privately to your teammate.
5. Your teammate opens **http://localhost:3000**, selects the **Accept Invite** tab, enters their display name, a strong password (min 12 chars, upper/lower/number/symbol), and the invite token.

---

## Manual Local Development Setup (Without Docker)

```bash
# 1. Install dependencies
npm install

# 2. Ensure PostgreSQL 16 with pgvector is running locally, then configure .env
cp deploy/docker.env.example .env

# 3. Run SQL migrations (001, 002, 003) and configure meridian_app role
npm run db:migrate:sql

# 4. Bootstrap your first admin account
npm run bootstrap:admin -- \
  --org "Example Corp" \
  --email "admin@example.local" \
  --name "Admin User" \
  --password "ChangeThisStrongPass123!"

# 5. Terminal 1 — Start API + Vite Dev Server on http://localhost:3000
npm run dev

# 6. Terminal 2 — Start Durable Background Worker
npm run worker:dev
```

---

## Windows Setup (PowerShell & WSL2)

- **Recommended**: Install **Docker Desktop for Windows** with the **WSL 2 backend**, plus **Ollama for Windows**.
- Open PowerShell in the project folder:
  ```powershell
  Copy-Item deploy\docker.env.example .env
  notepad .env   # Set POSTGRES_ADMIN_PASSWORD and POSTGRES_APP_PASSWORD
  ollama pull qwen2.5:7b-instruct
  ollama pull nomic-embed-text
  docker compose up -d --build
  docker compose exec api node scripts/bootstrapAdmin.ts --org "Example Corp" --email "admin@example.local" --name "Admin" --password "ChangeThisStrongPass123!"
  ```
- Access the application at `http://localhost:3000`.
- **Note for Windows PowerShell 5.1**: Run commands on separate lines (PowerShell 5.1 does not support `&&`). If port `5432` is already in use locally, set `POSTGRES_HOST_PORT=5433` in `.env` before running `docker compose up -d`.

---

## Environment Variables Reference

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3000` | HTTP port for the Express + frontend server |
| `APP_URL` | `http://localhost:3000` | Canonical public URL |
| `ALLOWED_ORIGINS` | `http://localhost:3000` | Comma-separated CORS / CSRF Origin allow-list |
| `DATABASE_URL` | *(empty in dev)* | PostgreSQL connection string (`meridian_app` NOBYPASSRLS role in production) |
| `MERIDIAN_REQUIRE_DATABASE` | `false` (`true` in Docker) | Fail fast on startup if PostgreSQL is unreachable |
| `MERIDIAN_AUTH_PROVIDER` | `local` | Local email/password auth (`local` default; optional `entra_id`) |
| `SESSION_TTL_HOURS` | `24` | Session lifetime in hours |
| `COOKIE_SAMESITE` | `lax` | Session cookie SameSite attribute (`lax`, `strict`, `none`) |
| `COOKIE_SECURE` | `auto` | Cookie Secure flag (`auto`, `true`, `false`) |
| `MERIDIAN_ALLOW_WEB_BOOTSTRAP` | `false` | Keep `false` in production; use CLI `bootstrap:admin` |
| `MERIDIAN_AI_PROVIDER` | `ollama` | Local Ollama provider (`ollama` default; optional `azure_openai`) |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Local/private Ollama URL (cloud URLs rejected) |
| `OLLAMA_CHAT_MODEL` | `qwen2.5:7b-instruct` | Local chat/extraction model (`:cloud` tags rejected) |
| `OLLAMA_EMBED_MODEL` | `nomic-embed-text` | Local embedding model (768 dimensions) |
| `MERIDIAN_AI_MAX_CONCURRENCY` | `2` | Bounded concurrent requests sent to Ollama |
| `MERIDIAN_EMBEDDING_DIMENSIONS` | `768` | Vector column dimension matching `nomic-embed-text` |
| `MERIDIAN_STORAGE_PROVIDER` | `local_fs` | Local private filesystem (`local_fs` default; optional `azure_blob`) |
| `MERIDIAN_STORAGE_DIR` | `./data/documents` | Private storage root (must never be inside `public/` or `dist/`) |
| `MERIDIAN_MAX_SCAN_CHARS` | `5000000` | Fail-closed PHI scanner ceiling (HTTP 422 if exceeded) |
| `MERIDIAN_WORKER_CONCURRENCY` | `2` | Max concurrent background jobs claimed by `worker.ts` |

---

## Database Migrations & PostgreSQL RLS Verification

Three ordered SQL migrations live in `db/migrations/`:
1. `001_initial_schema.sql` — Core multi-tenant tables, `pgvector` extension, and HNSW indexes.
2. `002_rls_and_enterprise_hardening.sql` — `meridian_app` `NOBYPASSRLS` role, `FORCE ROW LEVEL SECURITY` policies on all tenant tables, append-only `audit_logs` triggers, and `lock_version` concurrency columns.
3. `003_self_hosted_auth_jobs_and_768_embeddings.sql` — Local `users` & `auth_sessions` tables, `kb_chunks.embedding` resized to `vector(768)` for `nomic-embed-text`, durable `background_jobs` leasing/retry/dead-letter columns, and RLS policies on `background_jobs`.

Verify tenant isolation and audit immutability directly against PostgreSQL:
```bash
psql "$POSTGRES_ADMIN_URL" -v ON_ERROR_STOP=1 -f db/tests/verify_rls_and_immutability.sql
```

---

## Automated Testing

```bash
# TypeScript typecheck
npm run lint

# Full unit, security, RBAC, PHI scanner, local auth, local storage, Ollama mock & worker tests
npm test

# Production frontend bundle
npm run build
```

---

## Load Testing (10 & 20 Concurrent Users)

### Built-in Local Node.js Concurrency Benchmark (Zero Extra Tools Required)
```bash
# Start server first (`npm run dev` or `docker compose up -d`)
npm run loadtest:local
```

### k6 Load Test Script (Optional, if `k6` is installed)
```bash
# 10 concurrent virtual users
k6 run -e BASE_URL=http://localhost:3000 -e VUS=10 -e DURATION=30s tests/load/k6_meridian.js

# 20 concurrent virtual users
k6 run -e BASE_URL=http://localhost:3000 -e VUS=20 -e DURATION=30s tests/load/k6_meridian.js
```

---

## Backup & Restore

```bash
# Backup PostgreSQL database
docker compose exec -T postgres pg_dump -U meridian_admin -Fc meridian_rfp > meridian_backup_$(date +%F).dump

# Backup private document storage volume
docker run --rm -v meridian-rfp-intelligence_meridian_documents:/data -v "$PWD":/backup alpine \
  tar czf /backup/meridian_documents_$(date +%F).tar.gz -C /data .

# Restore PostgreSQL database
docker compose exec -T postgres pg_restore -U meridian_admin -d meridian_rfp --clean --if-exists < meridian_backup_YYYY-MM-DD.dump
```

---

## Security Architecture & Honest Limitations

See [SECURITY.md](./SECURITY.md) for full details. Key points:
- **Not Certified Compliant**: Self-hosting Meridian does **not** automatically make your deployment HIPAA, HITRUST, or SOC 2 compliant. Organizational controls (signed BAAs where applicable, TLS termination via reverse proxy like Caddy/Nginx, encrypted disk volumes, access reviews, SIEM logging, and backup testing) remain the operator's responsibility.
- **Regex/Heuristic PHI Detection**: The fail-closed PHI scanner catches common structured patterns (SSN, MRN, DOB, phone, email, ICD/patient labels) and fails closed on oversized documents, but deterministic regex scanning cannot guarantee 100% recall on arbitrary unstructured clinical prose. Do not upload real patient PHI into unhardened environments.
- **Reverse Proxy for HTTPS**: For multi-machine LAN or internet access, place Meridian behind a TLS-terminating reverse proxy (e.g., Caddy or Nginx with Let's Encrypt or internal PKI) and set `APP_URL=https://...`, `ALLOWED_ORIGINS=https://...`, and `COOKIE_SECURE=true`.

---

## Troubleshooting

- **Port `5432` already allocated on startup**: Another local PostgreSQL instance is using host port `5432`. Set `POSTGRES_HOST_PORT=5433` in `.env` and re-run `docker compose up -d` (containers communicate internally over Docker's network on `postgres:5432`).
- **Ollama shows "Offline" in Settings**: Verify Ollama is running (`ollama list`). In Docker on Linux, ensure `OLLAMA_BASE_URL` reaches the host bridge or start with `--profile ollama-docker`.
- **`HTTP 403 CSRF_TOKEN_INVALID`**: Ensure `ALLOWED_ORIGINS` includes the exact scheme + host + port you are browsing from (e.g., `http://localhost:3000`).
- **Database fails on startup**: Confirm `POSTGRES_ADMIN_PASSWORD` and `POSTGRES_APP_PASSWORD` are set in `.env` and match the initialized Postgres volume. If changing passwords on an existing volume, update the `meridian_app` role password via `ALTER ROLE meridian_app WITH PASSWORD '...'`.

---

## License

[MIT License](./LICENSE).
