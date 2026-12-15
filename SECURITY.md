# Security Architecture & Disclosure Policy

Meridian RFP Intelligence is designed as a **defense-in-depth, self-hosted** multi-tenant workspace. This document describes the implemented security controls, their boundaries, and honest operational limitations.

---

## 1. Authentication & Session Security

- **Password Hashing**: Local user passwords are hashed with Node.js native `crypto.scrypt` (`N=16384, r=8, p=1`, 64-byte derived key, 16-byte random salt per user) and verified with `crypto.timingSafeEqual`.
- **Password Policy**: Minimum 12 characters with uppercase, lowercase, numeric, and special character requirements.
- **Brute-Force Lockout**: 5 consecutive failed sign-in attempts lock the account for 15 minutes (persisted in PostgreSQL `users.failed_login_attempts` / `users.locked_until`).
- **Session Storage**: Opaque 256-bit session tokens are generated with `crypto.randomBytes(32)` and stored **only as SHA-256 hashes** in `auth_sessions`. Raw tokens are never persisted in the database or browser `localStorage`/`sessionStorage`.
- **Cookies & CSRF**: Sessions are delivered via `HttpOnly`, `SameSite=Lax` (configurable) cookies (`meridian_session`). Every state-changing request (`POST`, `PATCH`, `PUT`, `DELETE`) authenticated by a session cookie requires a matching `X-CSRF-Token` header verified with timing-safe comparison plus `Origin`/`Referer` allow-list enforcement.
- **Invite-Only Onboarding**: Public self-registration is disabled. New accounts require a one-time invite token created by an `org_admin` (stored as a SHA-256 hash with expiry and single-use consumption).
- **Final-Admin Protection**: The server prevents demoting or deleting the last active `org_admin` of an organization (`HTTP 409 CANNOT_REMOVE_LAST_ADMIN`).

---

## 2. Multi-Tenant Isolation & PostgreSQL RLS

- **Non-Superuser Runtime Role**: In Docker and production deployments, the API and background worker connect as `meridian_app` (`NOSUPERUSER NOBYPASSRLS`), never as a database superuser.
- **Row-Level Security**: Tenant tables enforce `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` keyed to transaction-scoped `SET LOCAL app.current_org_id = ...` set inside `withTenantTransaction()`.
- **Append-Only Audit Logs**: `audit_logs` rows are chained via SHA-256 (`prev_hash` -> `entry_hash`) and protected by PostgreSQL triggers (`trg_audit_logs_no_update`, `trg_audit_logs_no_delete`) that reject modification or deletion.
- **Server-Authoritative Workflows**: Hybrid KB search, export gate checks, approval transitions, and draft optimistic concurrency (`lock_version`) are enforced server-side against authoritative database state; forged client payloads are rejected with strict Zod schemas.

---

## 3. Private Document Storage & Upload Safety

- **Disk-Backed Upload Staging**: Multipart uploads stream to a private staging directory (`${MERIDIAN_STORAGE_DIR}/.tmp`) rather than unbounded RAM buffers, and temporary files are removed in `finally` blocks.
- **Path & Symlink Confinement**: `LocalFilesystemStorageAdapter` refuses any storage root inside `public/` or `dist/`, stores files under org-scoped UUID paths, rejects path traversal (`../`) and symlink escapes via `realpath`, and verifies SHA-256 integrity on read.
- **Spreadsheet Formula Neutralization**: Excel `.xlsx` exports neutralize cells beginning with `=`, `+`, `-`, `@`, `\t`, or `\r` to prevent spreadsheet formula injection.

---

## 4. Fail-Closed PHI & Prompt-Injection Guard

- Every uploaded RFP or Knowledge Base document is scanned **before** storage writes and **before** any AI model call.
- Scanning covers the full document using overlapping windows (no silent 250,000-character cutoff). If a document exceeds `MERIDIAN_MAX_SCAN_CHARS` (default 5,000,000 chars) or cannot be scanned completely, ingestion **fails closed with `HTTP 422 PHI_SCAN_INCOMPLETE`** — writing nothing to storage and invoking zero AI calls.
- Organization policies enforce `block`, `redact`, or `route_to_compliance`.

---

## 5. Local AI Privacy Boundary

- Default AI inference uses local **Ollama** (`qwen2.5:7b-instruct` + `nomic-embed-text`).
- The server explicitly rejects `:cloud` Ollama model tags and hosted `ollama.com` URLs so RFP and Knowledge Base content cannot be accidentally routed to third-party cloud APIs.

---

## 6. Honest Operational & Compliance Limitations

1. **Not Certified Compliant**: Deploying this open-source software does **not** confer HIPAA, HITRUST CSF, or SOC 2 Type II compliance. Operators must supply infrastructure and governance controls (TLS reverse proxy, full-disk encryption, backup/DR testing, endpoint hardening, incident response, and legal agreements).
2. **Heuristic PHI Scanner Boundaries**: Regex/pattern-based scanning provides strong guardrails against structured identifiers (SSN, MRN, DOB, phone, email), but cannot guarantee 100% detection of unstructured patient narratives. Do not ingest live PHI without appropriate institutional approval and hardening.
3. **Transport Encryption**: The container listens on plain HTTP (`:3000`) by design so operators can terminate TLS with their preferred reverse proxy (Caddy, Nginx, Traefik) and enforce `COOKIE_SECURE=true`.
4. **Dependency Hygiene**: Run `bun audit` or `npm audit` regularly and apply security patches before exposing the service on a corporate network.

---

## 7. Reporting a Vulnerability

Please report suspected security issues privately to the repository maintainers with reproduction steps, affected endpoint/file, and impact assessment rather than opening a public issue.
