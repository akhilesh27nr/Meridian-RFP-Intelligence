# Security Architecture & Controls

This document details the security controls implemented in Meridian RFP Intelligence, their exact enforcement boundaries, and important operational limitations. For vulnerability reporting, see the root [SECURITY.md](../SECURITY.md).

## 1. Authentication, Sessions & CSRF Protection

Implemented in `src/server/localAuthService.ts` and `src/server/authMiddleware.ts`:

- **Password Hashing**: Node.js `crypto.scrypt` (`N=16384, r=8, p=1`, 64-byte derived key, unique 16-byte random salt per user), verified with `crypto.timingSafeEqual`. Non-existent users still undergo a dummy `scrypt` verification to mitigate timing-based account enumeration.
- **Password Policy**: Minimum 12 characters, maximum 128 characters, requiring uppercase, lowercase, numeric, and symbol characters.
- **Session Storage**: Opaque 32-byte base64url session tokens are issued in `HttpOnly` cookies (`meridian_session`). Only the **SHA-256 hash** of the session token is stored in PostgreSQL `auth_sessions.token_hash`.
- **Cookie Flags**: `httpOnly: true`, `sameSite: lax` (configurable via `MERIDIAN_COOKIE_SAMESITE`), `secure` auto-detected or forced via `MERIDIAN_COOKIE_SECURE=true` in production.
- **CSRF Protection**: On cookie-authenticated mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`), `requireAuth` validates:
  1. `Origin` header (when present) against `ALLOWED_ORIGINS` / request `Host`.
  2. `X-CSRF-Token` header against the session's database-stored `csrf_token` using constant-time comparison (`crypto.timingSafeEqual`).
- **Brute-Force Lockout (Important Limitation)**: After 5 consecutive failed sign-in attempts for an email address, logins are locked for 15 minutes (HTTP `429`). **This lockout tracker (`LocalAuthService.failedLogins`) is stored in Node.js process memory, not in PostgreSQL.** Restarting the API container clears active lockouts, and multiple API replicas do not share lockout counters.
- **Session Management**: Users can list active sessions (`GET /api/auth/sessions`) and revoke individual sessions (`DELETE /api/auth/sessions/:sessionId`) or sign out (`POST /api/auth/logout`).

## 2. Multi-Tenant Authorization & RBAC Matrix

Implemented in `src/server/rbacService.ts` and enforced on every organization route in `src/server/appFactory.ts`.

### Canonical Roles & Legacy Aliases
Meridian defines **5 canonical roles** (legacy names are normalized automatically in `normalizeRole`):

| Canonical Role | Legacy Alias | Scope Summary |
|---|---|---|
| `org_admin` | `admin` | Full organization governance: members, invites, policies, metrics, KB, RFPs, drafts, approvals, exports. Cannot self-revoke or demote/revoke the final active `org_admin`. |
| `proposal_manager` | — | End-to-end RFP/KB ingestion, drafting, approvals, KB status updates, answer promotion to KB, job retries, SharePoint sync, and proposal exports. |
| `sme_contributor` | — | RFP/KB ingestion, requirement edits, drafting, comments, and buyer clarifications. Cannot approve/reject drafts, promote answers to KB, or export final packages. |
| `reviewer` | `sme_reviewer` | All `sme_contributor` actions plus draft approval/rejection decisions and proposal package exports. Cannot modify org policies, members, invites, or promote answers to KB. |
| `auditor` | `viewer` | Read-only access to RFPs, KB, hybrid search, drafts, clarifications, analytics, audit logs, jobs, and (`org_admin`/`auditor` only) `/api/orgs/:orgId/metrics`. |

### Endpoint Permission Summary (`src/server/appFactory.ts`)

| Capability / Endpoint Group | `org_admin` | `proposal_manager` | `sme_contributor` | `reviewer` | `auditor` |
|---|:---:|:---:|:---:|:---:|:---:|
| Read RFPs, requirements, KB, drafts, clarifications, jobs, audit logs, analytics | Yes | Yes | Yes | Yes | Yes |
| Read `/api/orgs/:orgId/metrics` | Yes | No | No | No | Yes |
| Read `/api/orgs/:orgId/invites` | Yes | Yes | No | No | Yes |
| Manage org policy, members, create/revoke invites | Yes | No | No | No | No |
| Upload/ingest RFPs & KB, edit requirements/drafts, post comments/clarifications | Yes | Yes | Yes | Yes | No |
| Update KB doc status, promote approved draft to KB, retry jobs, SharePoint sync | Yes | Yes | No | No | No |
| Record draft approval/rejection decision (`POST .../decision`) | Yes | Yes | No | Yes | No |
| Export compliance package (`POST .../exports/package`) | Yes | Yes | No | Yes | No |

All cross-tenant requests return HTTP `403 CROSS_TENANT_FORBIDDEN`. At the database layer, PostgreSQL `FORCE ROW LEVEL SECURITY` independently enforces `organization_id = current_setting('app.current_org_id', true)` for role `meridian_app`.

## 3. Fail-Closed PHI & Prompt-Injection Screening

Implemented in `src/server/securityScanner.ts` and executed in `src/server/ingestionProcessor.ts` **before** persistent storage writes or AI model calls.

### Scanning Mechanics
- Scans text in overlapping 100,000-character windows (512-character overlap) up to `MERIDIAN_MAX_SCAN_CHARS` (default `5,000,000` characters).
- If a document exceeds `MERIDIAN_MAX_SCAN_CHARS`, scanning aborts and fails closed with HTTP `422 PHI_SCAN_INCOMPLETE` (`PhiScanIncompleteError`).

### Implemented Pattern Rules
- **PHI Regex Rules (`PHI_RULES`, 7 rules)**: SSN (`ssn`), Medical Record Number (`mrn`), Medicare Beneficiary Identifier (`mbi`), Medicaid/Member/Subscriber ID (`medicaid_id`), Patient Name/DOB (`patient_name_dob`), Patient/Member Email (`patient_email`), Patient/Member Phone (`patient_phone`).
- **Prompt-Injection Regex Rules (`INJECTION_RULES`, 4 rules)**: Instruction override phrases (`ignore previous instructions...`), system prompt exfiltration attempts, role hijacking (`you are now...`), and embedded XML/delimiter tags (`<system>`, `[INST]`, etc.).

### Policy Enforcement Behavior (`enforceSecurityPolicyOnSections`)
- **Prompt-injection matches** are neutralized inline (`[NEUTRALIZED_INJECTION]`, `[NEUTRALIZED_EXFILTRATION]`, `[NEUTRALIZED_ROLE_OVERRIDE]`, `[REDACTED_TAG]`) across all policy modes.
- **PHI matches (`phiCount > 0`)** trigger the organization's configured `phiPolicy`:
  - `block`: Throws `PhiPolicyBlockedError` (HTTP `422 PHI_BLOCKED`). Zero bytes are written to persistent storage and zero AI calls are made.
  - `route_to_compliance`: Withholds raw file storage and AI extraction; persists only metadata and redacted placeholder section text so compliance staff can review out-of-band.
  - `redact` (default): Replaces all matched PHI spans with typed placeholders (e.g., `[REDACTED_SSN]`, `[REDACTED_MRN]`), persists only the redacted text artifact (never the unredacted original file), and sends only the sanitized `SanitizedSections` object to the AI provider.

> **Important Disclaimer**: Regex-based PHI and prompt-injection screening is a **risk-reduction safeguard**, not a comprehensive DLP solution or a HIPAA/SOC 2/ISO 27001 certification. Free-text clinical notes, scanned images without OCR, or obfuscated identifiers may evade regex rules. Organizations handling regulated data must implement administrative, physical, and technical safeguards appropriate to their compliance obligations.

## 4. Local-Only AI Enforcement

Implemented in `src/server/config.ts` and `src/server/providers/modelProvider.ts`:
- When `MERIDIAN_AI_PROVIDER=ollama` (default), Meridian rejects `ollama.com`, `*.ollama.com`, `ollama.ai`, and `*.ollama.ai` base URLs and rejects model tags containing `:cloud`, `:cloud-`, or `-cloud` (both at startup and on per-request model overrides).
- **Boundary note**: Meridian does not enforce OS-level egress firewalling or IP-range SSRF filtering if an administrator intentionally configures a different external hostname in `OLLAMA_BASE_URL`. Use network/firewall egress rules on the host or Docker network for air-gapped guarantees.

## 5. Private Local Storage Confinement

Implemented in `src/server/providers/storageProvider.ts`:
- Rejects `MERIDIAN_STORAGE_DIR` paths located inside the `public/` web root.
- Stores uploaded objects under `${MERIDIAN_STORAGE_DIR}/tenants/<orgId>/objects/<random-uuid>.bin` (+ `.meta.json`) so user-supplied filenames never enter filesystem paths.
- Writes atomically via temporary sibling file + `fs.rename` with `0o600` file / `0o700` directory permissions.
- Enforces `path.resolve` prefix containment plus `fs.lstat` / `fs.realpath` checks rejecting symlinks and path traversal (`..`).
- Verifies SHA-256 digests on both write and read.
- Temporary multipart uploads in `.tmp/` and async worker staging files in `.staging/` are deleted in `finally` blocks after processing.

## 6. Append-Only Tamper-Evident Audit Logging

Implemented in `db/migrations/001_initial_schema.sql`, `002_rls_and_enterprise_hardening.sql`, and `src/server/providers/auditChain.ts`:
- **Database Layer**: PostgreSQL trigger `trg_audit_logs_append_only` (`enforce_append_only_audit_logs()`) unconditionally aborts any `UPDATE` or `DELETE` on `audit_logs`. `meridian_lock_org_audit_chain(p_org_id)` serializes concurrent appends per organization via transaction-scoped advisory locks (`pg_advisory_xact_lock`).
- **Application Layer**: `ServerAuditLedger` computes canonical SHA-256 `prev_hash` -> `entry_hash` links in Node.js (`computeAuditEntryHash`) and verifies chain integrity on read (`verifyAuditChain`) when serving `GET /api/orgs/:orgId/audit-logs`.
- **Trust Boundary**: The hash chain detects post-hoc tampering of persisted rows, but because hashes are computed in the API/worker application layer without an external HSM/KMS signature or off-host WORM sink, a compromised database superuser with server access could theoretically rebuild an entire org chain from genesis. Ship audit logs to an external immutable SIEM/WORM store for high-assurance environments.

## 7. Workflow Governance & Export Safety

- **Optimistic Concurrency**: `response_drafts` enforces `lock_version`; stale concurrent writes fail with HTTP `409 VERSION_CONFLICT`.
- **Approval Invalidation**: Editing a draft clears prior approvals and requires re-approval on the new version.
- **Dual Sign-Off**: Default high-risk categories (`pricing`, `legal`, `security`, `compliance` — configurable per organization) require approvals from **two distinct users** on the current draft version.
- **Mechanical Export Gate**: `POST /api/orgs/:orgId/exports/package` loads requirements, drafts, KB staleness, and approvals directly from the server store (ignoring any client-supplied approval flags) and blocks export with HTTP `409 EXPORT_GATE_BLOCKED` if any non-excluded mandatory requirement is unapproved, missing, stale, or a gap notice.
- **Spreadsheet Formula Injection Defense**: `escapeSpreadsheetCell` (`src/server/exportGenerator.ts`) prefixes a single quote (`'`) to string cells beginning with `=`, `+`, `-`, `@`, tab, or carriage return before writing `.xlsx` workbooks.
