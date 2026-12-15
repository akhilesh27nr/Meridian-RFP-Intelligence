# Meridian RFP Intelligence

Meridian RFP Intelligence is a self-hosted enterprise application for structured Request for Proposal (RFP) analysis, Knowledge Base retrieval, citation-backed response drafting, and bid governance. It is designed for procurement, proposal management, compliance, and security teams that want full control over documents, database isolation, and local AI inference without external LLM API lock-in.

## Product Screenshots

Screenshots are not bundled in this repository yet. Recommended views to capture from a running local instance (place under `docs/screenshots/`):

| View | Module | What to Capture |
|---|---|---|
| Workspace Overview | `OverviewView` | Active RFP pipeline, verification progress, and governance KPIs |
| RFP Workbench | `RfpWorkbenchView` | Parsed document sections, extracted requirements, and quality flags |
| Knowledge Base | `KnowledgeBaseView` | Versioned policies/SOPs, chunk reuse counts, and expiry statuses |
| Hybrid Search | `HybridSearchView` | Server-side FTS + `pgvector(768)` RRF results with citations |
| Grounded Drafting & Claim Check | `DraftingReviewView` | Citation-backed response editor, Gap Notices, and claim verification |
| Approvals & Clarifications | `DraftingReviewView` | Single/dual sign-off state, `lockVersion` revisions, and buyer Q&A |
| Export Gate & Packaging | `ExportAnalyticsView` | Mechanical export gate status and `.xlsx` / `.md` package download |
| Governance & Audit Log | `GovernanceView` / `AuditLogView` | RBAC members, hashed one-time invites, policies, and hash-chain verification |

## Key Features

- **RFP Ingestion and Extraction**: Parses `.pdf`, `.docx`, `.xlsx`, `.csv`, `.txt`, and `.md` uploads (up to 25 MB) with magic-byte validation, OOXML ZIP-bomb guards, spreadsheet cell limits, multi-window requirement extraction, and explicit Coverage Reports.
- **Knowledge Base and Hybrid Retrieval**: Versioned internal document library with SHA-256 chunk diffing (reusing embeddings for unchanged chunks), expiry tracking, and PostgreSQL hybrid retrieval combining English `tsvector` FTS and `pgvector(768)` cosine similarity via Reciprocal Rank Fusion (`k = 60`).
- **Grounded Drafting and Verification**: Server-authoritative response drafting grounded strictly in retrieved KB chunks, explicit Gap Notices when evidence is missing or outdated, second-pass claim verification, and promotion of approved answers back into the Knowledge Base.
- **Review, Approval, and Governance**: Draft versioning with optimistic concurrency (`lockVersion`), automatic approval invalidation on edit, comments, buyer clarification tracking, and dual sign-off enforcement for configurable high-risk categories (default: `pricing`, `legal`, `security`, `compliance`).
- **Export Gate and Proposal Packaging**: Mechanical export gate (`HTTP 409 EXPORT_GATE_BLOCKED`) that loads authoritative database state and blocks export until every non-excluded mandatory requirement has an approved, verified, non-stale draft; exports formula-escaped `.xlsx` compliance matrices and Markdown proposal packages with SHA-256 manifests.
- **Authentication and Multi-Tenant Security**: Self-hosted `scrypt` authentication with `HttpOnly` session cookies (SHA-256 hashed in `auth_sessions`), CSRF double-verification (`X-CSRF-Token` + `Origin`), hashed one-time invitations, 5 canonical RBAC roles, and PostgreSQL `FORCE ROW LEVEL SECURITY` via non-superuser `NOBYPASSRLS` role `meridian_app`.
- **Privacy and PHI Protection**: Pre-storage, pre-AI windowed scanning (up to 5M chars; fails closed with `HTTP 422 PHI_SCAN_INCOMPLETE` if exceeded) for 7 PHI regex rules and 4 prompt-injection rules, enforcing per-org `block`, `redact`, or `route_to_compliance` policies; blocks Ollama cloud URLs and `:cloud` model tags by default.
- **Background Processing and Auditability**: Separate Node.js worker (`worker.ts`) backed by PostgreSQL `jobs` (`FOR UPDATE SKIP LOCKED`, lease heartbeats, exponential backoff retries, expired-lease recovery, dead-lettering) and append-only `audit_logs` protected by DB trigger `trg_audit_logs_append_only` plus serialized SHA-256 hash chaining.

## Architecture

```mermaid
flowchart LR
  UI["React 19 SPA<br/>(Vite + Tailwind)"] -->|HttpOnly Cookie + X-CSRF-Token| API["Express API (server.ts)<br/>Auth · RBAC · PHI Scan · Export Gate"]
  API -->|withTenantTransaction / RLS| PG[("PostgreSQL 16<br/>pgvector(768) + FTS<br/>FORCE RLS + jobs + audit_logs")]
  Worker["Background Worker (worker.ts)<br/>SKIP LOCKED · Leases · Retries"] -->|Claim & Heartbeat| PG
  API -->|UUID Files + SHA-256| FS[("Local Storage<br/>MERIDIAN_STORAGE_DIR<br/>.tmp/ · .staging/")]
  Worker -->|Process Staged Uploads| FS
  API -->|Bounded Concurrency| Ollama["Local Ollama<br/>qwen2.5:7b-instruct<br/>nomic-embed-text"]
  Worker --> Ollama
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for sequence diagrams, runtime profiles, and optional enterprise adapters.

## Technology Stack

- **Frontend**: React 19, TypeScript, Vite 6, Tailwind CSS v4, Lucide icons
- **Backend & Worker**: Node.js 22, Express 4, TypeScript (`tsx`), Zod, Multer, Drizzle ORM
- **Document Parsing & Export**: `unpdf` (PDF), `mammoth` (DOCX), `exceljs` (XLSX/export)
- **Database**: PostgreSQL 16 with `pgvector` (HNSW `vector(768)`), `pgcrypto`, and `FORCE ROW LEVEL SECURITY`
- **Local AI**: Ollama (`qwen2.5:7b-instruct` for JSON extraction/drafting, `nomic-embed-text` for 768-dim embeddings)
- **Packaging & CI**: Docker Compose (`deploy/app.dockerfile`), GitHub Actions (`.github/workflows/ci.yml`)

## Prerequisites

- **Docker Engine** and **Docker Compose v2**
- **Ollama** installed locally ([ollama.com](https://ollama.com)) — or use the optional `ollama-docker` Compose profile
- **Required local Ollama models**: `qwen2.5:7b-instruct` (~4.7 GB) and `nomic-embed-text` (~275 MB)
- **Estimated hardware** *(not formally benchmarked under multi-user load)*:
  - Minimum (single-user evaluation): 4 CPU cores, 16 GB RAM, 20 GB free disk
  - Recommended (team usage): 8 CPU cores, 16–32 GB RAM, or an NVIDIA/Apple Silicon GPU (>= 8 GB VRAM)

## Quick Start

### 1. Copy the Docker Environment Template

**Linux / macOS:**
```bash
cp deploy/docker.env.example .env
```

**Windows PowerShell 5.1:**
```powershell
Copy-Item deploy\docker.env.example .env
```

Edit `.env` and replace `POSTGRES_ADMIN_PASSWORD` and `POSTGRES_APP_PASSWORD` with strong random values (e.g., `openssl rand -hex 24`). If port `5432` is already in use on your host, set `POSTGRES_HOST_PORT=5433`.

### 2. Pull Local Ollama Models

```bash
ollama pull qwen2.5:7b-instruct
ollama pull nomic-embed-text
```

### 3. Build and Start the Stack

```bash
docker compose up -d --build
```

Verify readiness:
```bash
curl http://localhost:3000/api/health/ready
curl http://localhost:3000/api/ai/status
```

### 4. Bootstrap the Initial Administrator & Open Meridian

**Linux / macOS:**
```bash
docker compose exec \
  -e MERIDIAN_ADMIN_EMAIL=admin@example.com \
  -e MERIDIAN_ADMIN_PASSWORD='ChangeMe!StrongPass2026' \
  -e MERIDIAN_ADMIN_NAME='Workspace Admin' \
  -e MERIDIAN_ORG_NAME='Acme Proposals' \
  api npm run bootstrap:admin
```

Open `http://localhost:3000` and sign in. See [docs/INSTALLATION.md](docs/INSTALLATION.md) for Windows PowerShell syntax, the `ollama-docker` profile, and manual Node.js setup.

## First-Time Setup

1. **Create Organization & Admin**: Run `npm run bootstrap:admin` (recommended) to create the organization and first `org_admin` account (passwords require >= 12 chars with uppercase, lowercase, digit, and symbol). For local-only evaluation when zero users exist and `MERIDIAN_ALLOW_WEB_BOOTSTRAP=true`, the browser setup form is also available.
2. **Configure Policies**: In **Team & Governance**, review the organization's `phiPolicy` (`redact`, `block`, or `route_to_compliance`), retention period, and `dualSignOffCategories`.
3. **Invite Teammates**: An `org_admin` generates a one-time invitation token for a colleague with one of 5 canonical roles: `org_admin`, `proposal_manager`, `sme_contributor`, `reviewer`, or `auditor`. Only the SHA-256 hash is stored in PostgreSQL; share the plaintext token securely out-of-band.
4. **Accept Invitation**: The invited user selects **Accept Invitation** on the sign-in screen, enters the one-time token and password (`POST /api/auth/register-invite`), and joins the workspace immediately.

## Security and Privacy

Meridian implements defense-in-depth controls across authentication (`scrypt`, hashed `HttpOnly` sessions, CSRF validation), multi-tenant isolation (Express RBAC + PostgreSQL `FORCE ROW LEVEL SECURITY` via `meridian_app`), private UUID local storage with symlink/traversal rejection and SHA-256 verification, pre-storage fail-closed PHI/injection screening, formula-safe spreadsheet exports, and append-only hash-chained `audit_logs`.

- **Compliance Disclaimer**: Meridian provides technical risk-reduction controls; it is **not** a HIPAA, SOC 2, or ISO 27001 certification. Compliance depends on your hosting environment, access policies, encryption, backups, and operational governance.
- **PHI Detection Disclaimer**: Built-in PHI and prompt-injection screening relies on regular-expression rules. Unstructured clinical notes, scanned images without OCR, or non-standard identifier formats can evade regex detection.

See [SECURITY.md](SECURITY.md) for vulnerability reporting and [docs/SECURITY.md](docs/SECURITY.md) for full threat-boundary details.

## Testing and Verification

| Check | Command | Current Verification Status |
|---|---|---|
| Automated unit, API & security suite (25 tests) | `npm test` | **Automated-test verified** (uses `NODE_ENV=test` doubles, real temp FS, and mock Ollama HTTP server) |
| TypeScript typecheck & Vite build | `npm run lint` / `npm run build` | **Build verified** |
| PostgreSQL 16 RLS & audit immutability SQL test | `psql "$DATABASE_ADMIN_URL" -v ON_ERROR_STOP=1 -f db/tests/verify_rls_and_immutability.sql` | **CI-wired** (`.github/workflows/ci.yml`); requires live PostgreSQL 16 + `pgvector` |
| Live Docker Compose + Ollama end-to-end & worker recovery | `docker compose up -d --build` + `/api/health/ready` + `/api/ai/status` | **Requires verification on target Docker + Ollama host** |
| Multi-user load harnesses | `npm run loadtest:local` or `k6 run tests/load/k6_meridian.js` | **Implemented / Not yet benchmarked** |

See [docs/TESTING.md](docs/TESTING.md) for exact test coverage and live verification procedures.

## Documentation

- [Architecture](docs/ARCHITECTURE.md) — system topology, ingestion sequence, runtime profiles, and ADRs
- [Installation](docs/INSTALLATION.md) — Docker Compose, Ollama, manual Node.js setup, and onboarding
- [Configuration](docs/CONFIGURATION.md) — validated environment variables, exact defaults, and optional adapters
- [Database](docs/DATABASE.md) — PostgreSQL 16 migrations (`001`–`003`), `meridian_app` role, `FORCE RLS`, and SQL tests
- [Security](docs/SECURITY.md) — RBAC matrix, auth/CSRF, PHI scanner rules, audit boundary, and limitations
- [Testing](docs/TESTING.md) — test suites, live integration steps, CI pipeline, and load-test harnesses
- [Deployment](docs/DEPLOYMENT.md) — HTTPS reverse proxy (Caddy/Nginx), backups, restore, and upgrades
- [Troubleshooting](docs/TROUBLESHOOTING.md) — PowerShell 5.1, port conflicts, Ollama networking, CSRF, and timeouts
- [Security Policy](SECURITY.md) & [Contributing Guide](CONTRIBUTING.md)

## Limitations

- **In-memory brute-force lockout**: The 5-attempt / 15-minute login lockout counter (`LocalAuthService.failedLogins`) is stored in Node.js process memory; restarting the API resets counters and multi-replica deployments do not share lockouts.
- **No built-in OCR**: The default local PDF parser (`unpdf`) requires a selectable text layer and rejects image-only scans (`SCANNED_PDF_NO_TEXT`); pre-process scans with OCR or configure optional Azure Document Intelligence.
- **Regex-based PHI & injection screening**: Pattern matching reduces risk but cannot guarantee 100% recall on unstructured text.
- **Application-layer audit hashing**: PostgreSQL enforces append-only immutability via trigger `trg_audit_logs_append_only`, while SHA-256 hash chaining is computed/verified in Node.js without external HSM/KMS signing or WORM replication.
- **No published multi-user benchmarks**: Concurrency and inference latency depend on local CPU/GPU hardware and have not yet been formally benchmarked in a live multi-user environment.
- **Optional enterprise adapters**: Entra ID, Azure OpenAI, Azure Blob Storage, Azure Document Intelligence, and SharePoint Graph sync are disabled by default and require independent validation if enabled.

## Contributing and License

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, coding conventions, and PR checks.

Licensed under the [MIT License](LICENSE).
