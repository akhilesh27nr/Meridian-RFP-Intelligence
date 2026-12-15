# Security Policy — Meridian RFP Intelligence

This document summarizes Meridian's security architecture, boundaries, and vulnerability reporting process. For the full RBAC matrix, PHI/prompt-injection rule inventory, and implementation details, see [docs/SECURITY.md](docs/SECURITY.md).

## Supported Deployment Architecture

Meridian RFP Intelligence is designed for **self-hosted deployments** running behind an organization-controlled TLS reverse proxy (such as Caddy or Nginx) with:

- **PostgreSQL 16 + `pgvector(768)`** enforcing `FORCE ROW LEVEL SECURITY` across all 17 tenant-scoped tables under the non-superuser `NOBYPASSRLS` role `meridian_app`.
- **Self-hosted local authentication (`MERIDIAN_AUTH_PROVIDER=local`)**:
  - Passwords hashed with Node.js `crypto.scrypt` (`N=16384, r=8, p=1`, 64-byte key, 16-byte random salt) and verified in constant time (`crypto.timingSafeEqual`).
  - Password policy enforces 12–128 characters with uppercase, lowercase, numeric, and symbol characters.
  - Opaque `HttpOnly` session cookies (`meridian_session`) stored strictly as SHA-256 hashes in PostgreSQL `auth_sessions.token_hash`.
  - CSRF protection on cookie-authenticated mutations validating both `Origin` and constant-time `X-CSRF-Token` against `auth_sessions.csrf_token`.
  - Per-email brute-force lockout (5 failed attempts -> 15-minute `HTTP 429` cooldown). **Note**: lockout counters are tracked in Node.js process memory (`LocalAuthService.failedLogins`), not in PostgreSQL, so API restarts reset active lockouts.
- **Fail-closed PHI & prompt-injection screening (`src/server/securityScanner.ts`)**:
  - Scans 100% of extracted text in overlapping 100,000-character windows (512-char overlap) up to `MERIDIAN_MAX_SCAN_CHARS` (default 5,000,000 chars); aborts with `HTTP 422 PHI_SCAN_INCOMPLETE` if exceeded.
  - Evaluates 7 PHI regex rules and 4 prompt-injection regex rules **before** writing to private storage or invoking any AI provider.
  - Enforces per-organization `phiPolicy` (`block`, `redact`, or `route_to_compliance`).
  - *Disclaimer*: Regex screening is a risk-reduction safeguard, not a HIPAA, SOC 2, or ISO 27001 certification.
- **Local-only AI enforcement (`MERIDIAN_AI_PROVIDER=ollama`)**:
  - Rejects `ollama.com` / `ollama.ai` base URLs and `:cloud` / `-cloud` model tags at startup and per-request model resolution.
  - *Boundary note*: Enforce host/container egress firewalling if air-gapped network guarantees are required.
- **Private local filesystem storage (`MERIDIAN_STORAGE_PROVIDER=local_fs`)**:
  - Rejects `MERIDIAN_STORAGE_DIR` paths inside `public/`.
  - Writes tenant documents under `${MERIDIAN_STORAGE_DIR}/tenants/<orgId>/objects/<uuid>.bin` (+ `.meta.json`) via atomic temp-file rename (`0o600`), verifies SHA-256 checksums on write and read, and rejects path traversal (`..`) and symlinks (`lstat`/`realpath`).
  - Multipart upload scratch files (`.tmp/`) and async worker staged files (`.staging/`) are removed after processing.
- **Tamper-evident append-only audit logging (`audit_logs`)**:
  - PostgreSQL trigger `trg_audit_logs_append_only` (`enforce_append_only_audit_logs()`) blocks `UPDATE` and `DELETE` on `audit_logs`; `meridian_lock_org_audit_chain(p_org_id)` serializes per-organization appends via advisory locks.
  - Node.js (`ServerAuditLedger`) computes and verifies canonical SHA-256 `prev_hash`/`entry_hash` links. For high-assurance environments, also ship audit events to an external WORM/SIEM sink.
- **Export governance**:
  - Mechanical export gate loads authoritative server state and blocks (`HTTP 409 EXPORT_GATE_BLOCKED`) if any non-excluded mandatory requirement lacks an approved, verified, non-stale draft (with 2 distinct approvers for dual-sign-off categories).
  - Spreadsheet exports escape leading `=`, `+`, `-`, `@`, tab, and carriage-return characters to defend against CSV/Excel formula injection.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

1. Use GitHub Private Vulnerability Reporting (Security Advisories) for this repository, or contact the repository maintainers privately.
2. Include:
   - Affected component, file path, or API endpoint
   - Steps to reproduce (or proof-of-concept request)
   - Expected vs. observed behavior and potential impact
3. Do **not** include real patient data, production credentials, or proprietary RFP documents in vulnerability reports.

Maintainers will acknowledge reports promptly and coordinate remediation and disclosure once a fix is verified.

## Security Hardening Checklist for Self-Hosted Operators

- [ ] Deploy behind HTTPS/TLS (Caddy or Nginx) with `NODE_ENV=production`, `MERIDIAN_RUNTIME_PROFILE=production`, `MERIDIAN_COOKIE_SECURE=true`, `TRUST_PROXY=1`, and explicit `ALLOWED_ORIGINS`.
- [ ] Keep `MERIDIAN_ALLOW_WEB_BOOTSTRAP=false` in production and provision the initial administrator via `npm run bootstrap:admin`.
- [ ] Use distinct strong passwords for `POSTGRES_ADMIN_PASSWORD` and `POSTGRES_APP_PASSWORD`; ensure `DATABASE_URL` uses only `meridian_app` (`NOBYPASSRLS`).
- [ ] Do not expose PostgreSQL port `5432` or Ollama port `11434` to untrusted networks.
- [ ] Run `db/tests/verify_rls_and_immutability.sql` after applying schema updates or role changes.
- [ ] Keep Node.js 22, PostgreSQL 16, Ollama, and npm dependencies updated (`npm audit --omit=dev --audit-level=high`).
- [ ] Back up both PostgreSQL (`meridian_pgdata`) and `MERIDIAN_STORAGE_DIR` (`meridian_storage`) regularly, and test restores.
