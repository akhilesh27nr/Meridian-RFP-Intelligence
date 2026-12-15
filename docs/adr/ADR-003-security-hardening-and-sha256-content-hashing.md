# ADR-003: Security Hardening, Pre-Storage PHI Guard & SHA-256 Integrity

- **Status**: Accepted (Reconciled with Production Hardening)
- **Date**: 2026-12-14
- **Owner**: Meridian Engineering

## Context
Security audits identified critical risks to close before enterprise deployments:
1. Any hard-coded personal email admin bypass in `firestore.rules` or server code breaks least-privilege RBAC.
2. Any unauthenticated parsing endpoint allows anonymous DoS against PDF/DOCX/XLSX parsers.
3. Non-cryptographic chunk hashing (FNV-1a) is unsuitable for tamper-evident integrity and audit chains.
4. Writing raw unredacted files to object storage before running PHI policy checks violates `block` and `route_to_compliance` guarantees.
5. Accepting client-supplied approval statuses during export or client-supplied KB chunks during search allows browser tampering.

## Decision
1. **Role-Only Authorization & Strict Single Bearer Auth**: Zero hard-coded personal email admin bypasses exist in `firestore.rules` or backend RBAC. `authMiddleware.ts` accepts strictly one `Authorization: Bearer <token>` header; server-side invitations use cryptographically hashed one-time tokens compared via `crypto.timingSafeEqual`.
2. **Pre-Storage & Pre-Model PHI Enforcement**: `scanDocumentForSecurityRisks` (`src/server/securityScanner.ts`) runs linear-time all-match scanning before BOTH object storage writes and AI calls:
   - `block`: returns HTTP `422 PHI_POLICY_BLOCKED` with zero storage writes and zero AI calls.
   - `route_to_compliance`: withholds raw content from storage and AI, records a compliance-review audit event, and returns redacted summary metadata only.
   - `redact`: strips every matched PHI span (`[REDACTED_<TYPE>]`) before storage, AI extraction, and HTTP responses.
3. **Server-Authoritative Search, Drafting & Export**: `POST /api/orgs/:orgId/kb/search` rejects client-supplied chunks. `POST /api/orgs/:orgId/exports/package` loads authoritative requirements, drafts, approvals, and claim checks from the repository, enforces the export gate, escapes spreadsheet formula injection (`=`, `+`, `-`, `@`, tab/CR), and records a SHA-256 export artifact manifest.
4. **FIPS 180-4 SHA-256 Everywhere**: `sha256Hex` / `computeContentHash` (verified byte-for-byte against Node `crypto.createHash('sha256')`) powers KB chunk diffing, document digests, export artifact manifests, and per-org hash-chained `audit_logs`.

## Consequences
- Eliminates unauthorized parser DoS, client-side export forgery, raw PHI leakage into storage/LLM calls, and personal-email privilege backdoors.
- Software controls documented here support enterprise security reviews; they do not independently constitute HIPAA, HITRUST, or SOC 2 certification.
