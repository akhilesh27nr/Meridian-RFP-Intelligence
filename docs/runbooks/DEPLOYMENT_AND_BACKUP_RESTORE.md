# Meridian RFP Intelligence — Deployment, Backup & Restore Runbook

> **Governance Note**: This runbook covers operational deployment, migration, backup/restore verification, and incident response procedures. Software safeguards alone do not constitute HIPAA, HITRUST, or SOC 2 certification; your organization's security and compliance teams must review and attest to the target deployment environment before loading confidential RFPs.

## 1. Local / Staging Deployment (Docker Compose + PostgreSQL 16 `pgvector`)

1. Copy `.env.example` to `.env` and populate required provider credentials (`GEMINI_API_KEY` for synthetic dev, or `AZURE_OPENAI_*` for enterprise).
2. Start PostgreSQL 16 (`pgvector/pgvector:pg16`, auto-initializing BOTH `db/migrations/001_initial_schema.sql` and `db/migrations/002_rls_and_enterprise_hardening.sql`) and the Meridian container:
   ```bash
   docker compose up -d --build
   ```
3. Verify liveness, readiness, and public client config:
   ```bash
   curl -fsS http://localhost:3000/api/health/live
   curl -fsS http://localhost:3000/api/health/ready
   curl -fsS http://localhost:3000/api/config/public
   ```
   Expected responses: HTTP `200` on `/api/health/live` (`{"status":"alive"}`) and `/api/health/ready` (`{"status":"ready"}`, confirming PostgreSQL connectivity when `DATABASE_URL` is configured).

## 2. Optional Enterprise Azure Deployment (`infra/azure/main.bicep`)

1. Confirm Azure landing-zone prerequisites:
   - Private VNet + subnets for Azure Container Apps and PostgreSQL Flexible Server.
   - Microsoft Entra ID App Registration (SPA redirect URI + exposed API scope `api://<client-id>`, with 5 App Roles: `org_admin`, `proposal_manager`, `sme_contributor`, `reviewer`, `auditor`).
   - Azure AI Foundry / Azure OpenAI deployment with Zero Data Retention (ZDR) approved by your IT security team (both chat and embedding deployments, `MERIDIAN_EMBEDDING_DIMENSIONS=256`).
   - Azure Document Intelligence `S0` resource (for scanned/OCR PDFs and complex multi-column tables).
2. Build and push the container image to your Azure Container Registry (ACR):
   ```bash
   docker build -t <acr>.azurecr.io/meridian-rfp:<git-sha> .
   docker push <acr>.azurecr.io/meridian-rfp:<git-sha>
   ```
3. Deploy infrastructure via Bicep (`infra/azure/main.bicep`):
   ```bash
   az deployment group create \
     --resource-group rg-meridian-rfp-prod \
     --template-file infra/azure/main.bicep \
     --parameters deploymentProfile=enterprise_prod \
       containerImage="<acr>.azurecr.io/meridian-rfp:<git-sha>" \
       allowedOrigins="https://<your-meridian-fqdn>" \
       entraTenantId="<tenant-id>" \
       entraClientId="<client-id>" \
       entraAllowedAudience="api://<client-id>" \
       azureOpenAiEndpoint="https://<resource>.openai.azure.com" \
       azureOpenAiApiKey="<key-vault-secret>" \
       azureOpenAiDeployment="gpt-4o" \
       azureOpenAiEmbeddingDeployment="text-embedding-3-large" \
       parserProvider="azure_doc_intelligence" \
       azureDocIntelEndpoint="https://<doc-intel>.cognitiveservices.azure.com" \
       azureDocIntelApiKey="<key-vault-secret>" \
       pgAdminPassword="<migration-admin-secret>" \
       pgRuntimeLogin="meridian_app" \
       pgRuntimePassword="<runtime-app-secret>"
   ```
4. Apply both database migrations in order using `meridian_admin`, configure the `meridian_app` password, and run the RLS verification suite before enabling production traffic:
   ```bash
   psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/001_initial_schema.sql
   psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/002_rls_and_enterprise_hardening.sql
   psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -c "ALTER ROLE meridian_app WITH LOGIN PASSWORD '<runtime-app-secret>';"
   psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/tests/verify_rls_and_immutability.sql
   ```
   Confirm the runtime Container App connects strictly as `meridian_app` (`NOSUPERUSER NOBYPASSRLS`) so `FORCE ROW LEVEL SECURITY` cannot be bypassed.

## 3. PostgreSQL Backup & Restore Drill Procedure

Run this drill in staging at least quarterly and record observed RTO/RPO.

### Creating an Encrypted Logical Backup
```bash
export BACKUP_FILE="meridian_rfp_$(date -u +%Y%m%dT%H%M%SZ).dump"
pg_dump "$MIGRATION_DATABASE_URL" --format=custom --no-owner --no-privileges --file="$BACKUP_FILE"
sha256sum "$BACKUP_FILE" > "${BACKUP_FILE}.sha256"
```
Upload both `.dump` and `.sha256` to a geo-redundant private Azure Blob Storage backup container with immutability retention enabled.

### Restore Verification Drill (Isolated Staging Database)
1. Verify backup checksum before restoring:
   ```bash
   sha256sum -c "${BACKUP_FILE}.sha256"
   ```
2. Provision an isolated restore target database (`meridian_rfp_restore_drill`) and restore:
   ```bash
   createdb meridian_rfp_restore_drill
   pg_restore --dbname="postgresql://meridian_admin@<host>:5432/meridian_rfp_restore_drill?sslmode=require" \
     --clean --if-exists --no-owner "$BACKUP_FILE"
   ```
3. Post-restore verification checklist:
   - Confirm `pgvector` extension and HNSW `vector(256)` index exist (`\dx`, `\di kb_chunks_*`).
   - Run `psql ... -f db/tests/verify_rls_and_immutability.sql` against the restored database to verify `FORCE ROW LEVEL SECURITY`, fail-closed unset `app.current_org_id`, cross-org isolation, and append-only `audit_logs`.
   - Confirm row counts match pre-backup metrics for `rfps`, `requirements`, `response_drafts`, `kb_documents`, `export_artifacts`, and `audit_logs`.
   - Verify SHA-256 audit hash-chain continuity (`GET /api/orgs/:orgId/audit` -> `"chainVerification": { "valid": true }`).
   - Smoke-test `GET /api/health/live`, `GET /api/health/ready`, and an authenticated tenant-isolated read, then tear down the drill database.

## 4. Incident Response & Verification Gates

- **Suspected PHI Upload**: Inspect `GET /api/orgs/:orgId/audit` for `phi.blocked`, `phi.redacted`, or `phi.routed_to_compliance` events. Under `block` and `route_to_compliance`, Meridian's pre-storage PHI guard aborts BEFORE writing raw content to Blob Storage or calling any AI model; confirm zero model-call or blob-write entries exist for that request ID.
- **Audit Chain Integrity Check**: Call `GET /api/orgs/:orgId/audit` (as `org_admin`, `proposal_manager`, `reviewer`, or `auditor`) and confirm `"chainVerification": { "valid": true }`. Any `valid: false` result must be escalated to Security Operations immediately.
- **Pre-Release Verification**: Run `npm run lint && npm test && npm run build` (plus CI `postgres-rls` job) before every release promotion.
