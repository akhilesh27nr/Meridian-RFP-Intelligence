# Meridian RFP Intelligence — Data Flow, RBAC Matrix & Technical Controls

> **Historical Pre-Self-Hosted Snapshot**: This matrix predates Migration 003 (local `scrypt` authentication, local Ollama `vector(768)` embeddings, and exact trigger name `trg_audit_logs_append_only`). Refer to [docs/SECURITY.md](../SECURITY.md) and [docs/DATABASE.md](../DATABASE.md) as the current authoritative reference.
>
> **Attestation Boundary**: This document describes the technical security and privacy controls implemented in Meridian RFP Intelligence so that an organization's security, legal, and compliance teams can evaluate and attest to them within their deployment environment. Software controls alone do not constitute HIPAA, HITRUST, or SOC 2 certification.

## 1. System Data Flow (Pre-Storage & Pre-Model PHI Screening)

```mermaid
flowchart LR
  User["Proposal Manager / SME / Reviewer<br/>(Browser over TLS 1.2+)"]
  IdP["Identity Provider<br/>(Microsoft Entra ID OIDC / JWKS<br/>or Firebase Dev Adapter)"]
  App["Meridian Express API<br/>(Strict Single Bearer + RBAC + Rate Limit)"]
  Parser["Document Parser<br/>(Azure Document Intelligence<br/>or Local PDF/DOCX/XLSX Parser)"]
  Scanner["Pre-Storage PHI & Injection Scanner<br/>(Linear-Time All-Match Scan:<br/>block / redact / route_to_compliance)"]
  Blob[("Private Object Storage<br/>(Azure Blob — Managed Identity,<br/>Org-Scoped Keys, Clean/Redacted Only)")]
  Model["AI Model Provider<br/>(Azure AI Foundry / OpenAI ZDR<br/>or Gemini Dev Adapter — Synthetic Only)"]
  DB[("PostgreSQL 16 + pgvector(256)<br/>(FORCE ROW LEVEL SECURITY + meridian_app<br/>+ Hash-Chained audit_logs)")]
  SP["SharePoint / Microsoft Graph<br/>(Optional Read-Only Allow-Listed KB Sync)"]

  User -->|Single Bearer JWT| App
  App -->|Verify Signature & Claims| IdP
  App -->|Parse In-Memory Buffer| Parser
  Parser --> Scanner
  Scanner -->|Clean or Redacted Only| Blob
  Scanner -->|Clean or Redacted Windows Only| Model
  SP -->|Incremental Delta| App
  App -->|set_config app.current_org_id| DB
  App -->|Server-Authoritative Gated Export| User
```

### Data-Handling Guarantees Implemented in Code
1. **No Unauthenticated Server Parsing**: Preview Mode (`?autostart=1`) parses plain text locally in-browser (`src/lib/previewTextParser.ts`). All server document parsing, AI extraction, search, drafting, approval, and export routes require a single verified `Authorization: Bearer <token>` header and verified org membership.
2. **Pre-Storage & Pre-Model PHI & Prompt-Injection Screening**: Every uploaded document is parsed in memory and scanned for all PHI pattern matches (SSN, MRN, DOB, Medicare/Medicaid IDs, email, phone) and prompt-injection patterns **before** object storage write or any AI call:
   - `block`: Returns HTTP `422` (`PHI_POLICY_BLOCKED`), writes zero bytes to storage, and makes zero AI calls.
   - `route_to_compliance`: Withholds raw content from storage and AI, emits a compliance audit event, and returns redacted summary metadata only.
   - `redact`: Replaces every matched span with `[REDACTED_<TYPE>]` before storage, AI extraction, and HTTP responses.
3. **Zero Silent Truncation & Honest Extraction Metadata**: Large RFPs are split into bounded overlapping extraction windows. Every run outputs an `ExtractionCoverageReport` documenting total pages/sections, processed/skipped/failed sections, unreadable scanned pages, and DOCX `coordinateConfidence: 'estimated'`.
4. **Server-Authoritative Retrieval, Drafting & Mechanical Export Gate**:
   - `POST /api/orgs/:orgId/kb/search` rejects client-supplied `chunks` and runs server-side RRF (`k = 60`) over repository chunks (`vector(256)` + lexical BM25).
   - `POST /api/orgs/:orgId/drafts/generate` and `PATCH /api/orgs/:orgId/drafts/:draftId` track `lockVersion`, `evidenceSnapshotHash`, per-citation deterministic verification, and automatic invalidation of prior approvals on edit.
   - `POST /api/orgs/:orgId/exports/package` loads authoritative records from the repository, rejects unapproved mandatory requirements or high-severity claim warnings (`HTTP 409 EXPORT_GATE_BLOCKED`), escapes spreadsheet formula injection (`=`, `+`, `-`, `@`, tab/CR), and records a SHA-256 export artifact manifest.

## 2. Role-Based Access Control (RBAC) Matrix

Roles are enforced on the server via `requireOrgRole(...)` (`src/server/rbacService.ts`) and scoped to the caller's verified `orgId` (cross-tenant requests return `HTTP 403 CROSS_TENANT_FORBIDDEN`). In PostgreSQL, every tenant table also enforces `FORCE ROW LEVEL SECURITY` under non-superuser role `meridian_app`.

| Capability / Server API Route | `org_admin` | `proposal_manager` | `sme_contributor` | `reviewer` | `auditor` |
|---|:---:|:---:|:---:|:---:|:---:|
| Read RFPs, requirements, drafts, KB, clarifications, analytics (`GET /api/orgs/:orgId/*`) | Yes | Yes | Yes | Yes | Yes |
| Upload, parse & extract RFPs (`POST /api/orgs/:orgId/rfps/parse-and-extract`) | Yes | Yes | No | No | No |
| Edit or add RFP requirements (`PATCH /api/orgs/:orgId/rfps/:rfpId/requirements/:reqId`) | Yes | Yes | Yes | No | No |
| Upload / version / sync KB documents (`POST /api/orgs/:orgId/kb/upload`, `.../kb/sync/sharepoint`) | Yes | Yes | Yes | No | No |
| Run server-authoritative hybrid KB search (`POST /api/orgs/:orgId/kb/search`) | Yes | Yes | Yes | Yes | Yes |
| Generate, edit, comment on drafts (`POST /api/orgs/:orgId/drafts/generate`, `PATCH .../drafts/:draftId`) | Yes | Yes | Yes | No | No |
| Re-run deterministic claim verification (`POST /api/orgs/:orgId/drafts/:draftId/verify`) | Yes | Yes | Yes | Yes | No |
| Submit review / sign-off decision (`POST /api/orgs/:orgId/drafts/:draftId/decision`) | Yes | Yes | No | Yes | No |
| Dual sign-off second approval (distinct `reviewerId` required) | Yes | Yes | No | Yes | No |
| Promote approved draft to reusable KB (`POST /api/orgs/:orgId/drafts/:draftId/promote`) | Yes | Yes | No | Yes | No |
| Export gated XLSX / Proposal package (`POST /api/orgs/:orgId/exports/package`) | Yes | Yes | No | No | No |
| Update org PHI policy (`PUT /api/orgs/:orgId/policy`) | Yes | No | No | No | No |
| Manage invites & member roles (`POST .../invites`, `POST .../invites/:id/revoke`, `PATCH/DELETE .../members/:id`) | Yes | No | No | No | No |
| Inspect & verify SHA-256 hash-chained audit ledger (`GET /api/orgs/:orgId/audit`) | Yes | Yes | No | Yes | Yes |
| Mutate or delete `audit_logs` records | **No (Blocked)** | **No (Blocked)** | **No (Blocked)** | **No (Blocked)** | **No (Blocked)** |

## 3. Technical Control Mapping (For Security & Compliance Review)

| Control Area | Implementation Artifact | Verification Method |
|---|---|---|
| Tenant Isolation | `db/migrations/001_initial_schema.sql` + `002_rls_and_enterprise_hardening.sql` (`FORCE ROW LEVEL SECURITY`, `meridian_app`), `src/server/rbacService.ts`, `src/server/providers/storageProvider.ts` | Automated cross-tenant `403` tests (`npm test`) + PostgreSQL RLS SQL suite (`db/tests/verify_rls_and_immutability.sql`) |
| Pre-Storage PHI Guard | `src/server/securityScanner.ts`, `src/server/appFactory.ts` | Adversarial tests proving zero storage writes and zero AI calls under `block` & `route_to_compliance`, and redacted-only payloads under `redact` |
| Cryptographic Integrity | FIPS 180-4 SHA-256 (`src/lib/chunkingAndSearch.ts`), SHA-256 hash-chained `audit_logs` (`src/server/providers/auditChain.ts`), export artifact SHA-256 | Byte-for-byte Node `crypto` comparison + `verifyAuditChain()` tamper detection test |
| Append-Only Audit Trail | PostgreSQL `prevent_audit_log_mutation` trigger + revoked `UPDATE`/`DELETE` on `meridian_app` + `meridian_lock_org_audit_chain` | `db/tests/verify_rls_and_immutability.sql` + `GET /api/orgs/:orgId/audit` |
| Dual Sign-Off & Stale Approval Invalidation | `src/lib/workflowEngine.ts` (`applyDraftEditWithInvalidation`, `applyApprovalDecision`, `getActiveApprovalsForCurrentVersion`) | Automated unit & API tests verifying same-reviewer rejection, edit invalidation, and `lockVersion` 409 conflicts |
| Mechanical Export Gate & Formula Safety | `src/server/exportGenerator.ts` (`evaluateExportGate`, `escapeSpreadsheetCell`) | Automated API tests rejecting forged client approval flags and verifying Excel formula neutralization |
| Supply-Chain & CI Quality | `.github/workflows/ci.yml` (`bun install --frozen-lockfile`, `npm run lint`, `npm test`, `npm run check:rules`, `npm run build`, startup smoke check, `postgres-rls` job, `bun audit --audit-level=high`) | Automated GitHub Actions checks on every push and pull request |
