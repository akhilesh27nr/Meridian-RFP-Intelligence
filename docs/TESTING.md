# Testing & Verification Guide

Meridian uses Node.js's built-in test runner (`node --test`, executed cross-platform via `scripts/runTests.mjs`), TypeScript static checks (`tsc --noEmit`), Vite production builds, PostgreSQL SQL RLS verification scripts, and optional load-testing harnesses.

## Verification Status Matrix

It is important to distinguish between checks verified directly in automated Node tests and live infrastructure checks that require a running PostgreSQL 16 (`pgvector`), Docker Compose, and Ollama environment.

| Verification Area | Status | How Executed |
|---|---|---|
| Core engine unit tests (`src/lib/coreEngine.test.ts` — 7 tests) | **Automated-test verified** | `npm test` (`NODE_ENV=test`) |
| Platform phases API & workflow tests (`src/server/platformPhases.test.ts` — 7 tests) | **Automated-test verified** | `npm test` (in-memory test doubles + mock providers) |
| Enterprise hardening & security tests (`src/server/enterpriseHardening.test.ts` — 6 tests) | **Automated-test verified** | `npm test` (in-memory test doubles + mock providers) |
| Self-hosted auth, local FS storage, PHI boundary & Ollama adapter tests (`src/server/selfHosted.test.ts` — 5 tests) | **Automated-test verified** | `npm test` (real temp filesystem + local mock Ollama HTTP server) |
| TypeScript typecheck & Vite production build | **Build verified** | `npm run lint` and `npm run build` |
| PostgreSQL 16 RLS & audit immutability SQL tests (`db/tests/verify_rls_and_immutability.sql`) | **CI-wired / Not yet executed locally in sandbox** | Requires live PostgreSQL 16 + `pgvector`; runs in `.github/workflows/ci.yml` |
| Docker Compose multi-container stack (`postgres` + `api` + `worker`) | **Implemented / Requires live Docker host verification** | `docker compose up -d --build` + `/api/health/ready` |
| Live Ollama inference (`qwen2.5:7b-instruct` + `nomic-embed-text`) | **Implemented / Requires live Ollama host verification** | `ollama pull ...` + `/api/ai/status` + end-to-end upload/draft |
| Multi-user load & concurrency benchmarks (`scripts/loadTestLocal.ts`, `tests/load/k6_meridian.js`) | **Harness implemented / Not yet executed & benchmarked** | Run against a live self-hosted stack on target hardware |

---

## Running Automated Checks Locally

### 1. Automated Unit, API & Security Test Suite (25 Tests)

```bash
npm test
```

Runs `scripts/runTests.mjs` with `NODE_ENV=test` across all 4 test files:

- **`src/lib/coreEngine.test.ts` (7 tests)**:
  - SHA-256 content hashing parity with Node `crypto`.
  - PHI (SSN, MRN) and prompt-injection pattern detection.
  - Multi-page TXT/Markdown parsing with headings and tables.
  - Real XLSX and CSV parsing preserving sheet names and row citations.
  - Spoofed PDF magic-byte rejection.
  - Incremental KB chunk diffing & embedding reuse.
  - Hybrid search grading (`strong`, `outdated`, `missing`).
- **`src/server/platformPhases.test.ts` (7 tests)**:
  - Cross-tenant `403 Forbidden` isolation and viewer mutation blocking.
  - SHA-256 audit hash-chain tamper detection, cross-tenant storage rejection, and job deduplication.
  - Multi-match PHI enforcement across `block`, `redact`, and `route_to_compliance`.
  - Multi-window chunked extraction with explicit Coverage Report.
  - KB expiry alerts, Gap Notices, claim checker, and dual sign-off workflow.
  - Mechanical Export Gate blocking (`409`) and verified `.xlsx` generation.
  - Graceful degradation to keyword-only KB indexing on AI quota/provider errors.
- **`src/server/enterpriseHardening.test.ts` (6 tests)**:
  - Fail-closed startup config validation for enterprise providers and strict enterprise mode.
  - Pre-storage PHI guard confirming zero storage writes and zero AI calls under `block` and `route_to_compliance`.
  - Strict single `Authorization: Bearer` header parsing, hashed one-time invite lifecycle, replay rejection, and health/config endpoints.
  - Server-authoritative hybrid search rejecting client-supplied chunks and enforcing tenant isolation across >250 chunks.
  - Draft edit approval invalidation, optimistic `lockVersion` `409` conflicts, Excel formula injection escaping, and restart persistence hooks.
  - Corrupt DOCX rejection, stalled job recovery & dead-lettering, and SharePoint drive allow-list enforcement.
- **`src/server/selfHosted.test.ts` (5 tests)**:
  - `scrypt` password hashing, `HttpOnly` cookie sign-in, CSRF token & `Origin` enforcement, 5-attempt lockout, invite onboarding, session revocation, and final-admin protection.
  - `LocalFilesystemStorageAdapter` `public/` rejection, UUID path confinement, SHA-256 integrity checks, path traversal rejection, and symlink rejection (tested against real temporary directories on disk).
  - Fail-closed windowed PHI scanning past 250,000 characters and HTTP `422 PHI_SCAN_INCOMPLETE` enforcement when `maxScanChars` is exceeded.
  - `OllamaModelProvider` cloud URL & `:cloud` tag blocking, JSON extraction, 768-dim L2-normalized embedding validation, live `/api/tags` health check, and bounded concurrency semaphore (tested against a local Node HTTP mock Ollama server).
  - Runtime profile separation (`aistudio_preview` vs `production` vs `test`) and no silent fallback to in-memory Maps outside `NODE_ENV=test`.

### 2. TypeScript Typecheck & Production Build

```bash
npm run lint
npm run build
```

---

## Live Integration Verification (Docker + PostgreSQL + Ollama)

Run these checks on your target Docker/Linux/macOS/Windows host after completing [docs/INSTALLATION.md](INSTALLATION.md).

### 1. PostgreSQL Migrations, RLS & Audit Log Immutability

```bash
# Apply SQL migrations using the admin connection
DATABASE_ADMIN_URL="postgresql://meridian_admin:<admin_pwd>@localhost:5432/meridian_rfp" npm run db:migrate:sql

# Verify FORCE ROW LEVEL SECURITY and append-only audit_logs as meridian_app
psql "postgresql://meridian_admin:<admin_pwd>@localhost:5432/meridian_rfp" \
  -v ON_ERROR_STOP=1 \
  -f db/tests/verify_rls_and_immutability.sql
```

### 2. API Readiness & Local Ollama Connectivity

```bash
curl -s http://localhost:3000/api/health/live
curl -s http://localhost:3000/api/health/ready
curl -s http://localhost:3000/api/ai/status
```

Confirm:
- `/api/health/ready` reports `database: "connected"` and HTTP `200`.
- `/api/ai/status` reports `status: "available"` with both `qwen2.5:7b-instruct` and `nomic-embed-text` present.

### 3. Background Worker Recovery Check

1. Upload an RFP via the async endpoint (`POST /api/orgs/:orgId/rfps/ingest-async`) or UI.
2. Inspect worker logs: `docker compose logs -f worker`.
3. Optionally restart the worker mid-job (`docker compose restart worker`) to observe lease expiration recovery via `meridian_recover_expired_jobs()`.

---

## Load Testing Harnesses (Unbenchmarked)

Meridian includes two load-testing scripts for measuring performance on your own hardware. No baseline numbers are published in this repository because throughput depends heavily on CPU/GPU hardware and Ollama model quantization.

### Node.js Built-In Load Script (`scripts/loadTestLocal.ts`)

```bash
BASE_URL=http://localhost:3000 \
MERIDIAN_LOAD_EMAIL=admin@example.com \
MERIDIAN_LOAD_PASSWORD='ChangeMe!StrongPass2026' \
CONCURRENCY=10 \
DURATION_SECONDS=30 \
npm run loadtest:local
```

### k6 Load Script (`tests/load/k6_meridian.js`)

```bash
k6 run \
  -e BASE_URL=http://localhost:3000 \
  -e VUS=10 \
  -e DURATION=30s \
  -e EMAIL=admin@example.com \
  -e PASSWORD='ChangeMe!StrongPass2026' \
  tests/load/k6_meridian.js
```

---

## Continuous Integration (`.github/workflows/ci.yml`)

GitHub Actions automatically runs:
1. `npm install`, `npm run lint`, `npm test`, `npm run build`
2. PostgreSQL 16 + `pgvector` service container: `npm run db:migrate:sql`, `db/tests/verify_rls_and_immutability.sql`, and a live API readiness smoke check against `server.ts`
3. Docker image build check using `deploy/app.dockerfile`
4. `npm audit --omit=dev --audit-level=high` (advisory)
