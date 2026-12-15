# ADR-001: Cloud-Neutral Provider Architecture with Azure Enterprise Default

- **Status**: Accepted (Reconciled with Production Hardening)
- **Date**: 2026-12-14
- **Owner**: Meridian Engineering

## Context
Enterprise organizations frequently operate within Microsoft Azure with Microsoft Entra ID (Azure AD) for SSO and SharePoint Online as an optional enterprise document repository. Self-hosted and local deployments run in cloud-agnostic Node.js 22 environments with zero mandatory cloud dependencies.

## Decision
All cloud-specific dependencies are isolated behind strict TypeScript interfaces under `src/server/providers/` and validated at startup by `src/server/config.ts` (`validateStartupConfig`):

1. `ModelProvider` (`MERIDIAN_AI_PROVIDER`) — Enterprise adapter: `azure_openai` (Azure AI Foundry / Azure OpenAI with explicit chat deployment `AZURE_OPENAI_DEPLOYMENT` and embedding deployment `AZURE_OPENAI_EMBEDDING_DEPLOYMENT`, strict embedding dimension validation against `MERIDIAN_EMBEDDING_DIMENSIONS=256`). Dev/sandbox adapter: `gemini` (`@google/genai`, synthetic data only).
2. `IdentityProvider` (`MERIDIAN_AUTH_PROVIDER`) — Enterprise adapter: `entra_id` (Microsoft Entra ID OIDC / JWKS cryptographic JWT verification via `jose` with tenant/issuer/audience enforcement, browser sign-in via `@azure/msal-browser`). Dev/sandbox adapter: `firebase` (Firebase Auth Google ID token verification).
3. `DocumentParserProvider` (`MERIDIAN_PARSER_PROVIDER`) — Enterprise adapter: `azure_doc_intelligence` (Azure AI Document Intelligence for OCR and complex layout tables). Local adapter: `local` (`unpdf` + `mammoth` + `exceljs` with ZIP-bomb guards, row/cell caps, honest DOCX `coordinateConfidence: 'estimated'`, and scanned-PDF warning reporting).
4. `StorageProvider` (`MERIDIAN_STORAGE_PROVIDER`) — Enterprise adapter: `azure_blob` (private container, `AZURE_STORAGE_AUTH_MODE=managed_identity` via Azure IMDS or `bearer_token`, SHA-256 verification, strict tenant key prefix isolation). Dev/sandbox adapter: `memory` (private in-process object store with SHA-256 verification).
5. `KnowledgeSyncProvider` (`SHAREPOINT_ENABLED=true`) — Optional read-only Microsoft Graph / SharePoint Online incremental delta sync using OAuth client credentials (`SHAREPOINT_TENANT_ID`, `SHAREPOINT_CLIENT_ID`, `SHAREPOINT_CLIENT_SECRET`), explicit library allow-listing (`SHAREPOINT_ALLOWED_LIBRARIES`), pagination, 429/410 handling, and dry-run support.
6. `JobQueue` — Durable job orchestration with stable idempotency keys, atomic claim locking, restart recovery, retry/backoff, and dead-lettering, backed by PostgreSQL `jobs` in production.

## Fail-Closed Policy
When an enterprise provider (`azure_openai`, `entra_id`, `azure_doc_intelligence`, `azure_blob`) is explicitly selected and required credentials are missing or invalid, Meridian **fails closed** with structured `PROVIDER_NOT_CONFIGURED` errors and never silently falls back to a dev/sandbox vendor. Setting `MERIDIAN_STRICT_ENTERPRISE=true` rejects dev/sandbox providers at startup.

## Consequences
- Zero vendor lock-in in core business logic (extraction, hybrid retrieval, grounded drafting, claim verification, dual sign-off, server-authoritative export gate).
- Enterprise deployment artifacts (`Dockerfile`, `docker-compose.yml`, `infra/azure/main.bicep`) target Azure Container Apps + Azure Database for PostgreSQL Flexible Server (`pgvector`) + Azure Blob Storage + Azure Key Vault.
