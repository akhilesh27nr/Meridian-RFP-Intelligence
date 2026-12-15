# Meridian RFP Intelligence — Zero-Personal-Spending Cloud & Azure Execution Plan

> **Optional Cloud Reference**: Meridian's default deployment is self-hosted Docker Compose + PostgreSQL 16 + local Ollama (see [docs/INSTALLATION.md](../INSTALLATION.md) and [docs/DEPLOYMENT.md](../DEPLOYMENT.md)). This document is preserved as an optional cloud architecture reference and is not required for standard self-hosted operation.
>
> **Architecture Preservation Guarantee**: This plan preserves the **exact existing technology stack and cloud-neutral Azure target architecture** (React 19 + TypeScript + Tailwind CSS, Node.js 22 + Express, PostgreSQL 16 + `pgvector` + `FORCE ROW LEVEL SECURITY` via Drizzle ORM, Azure Container Apps, Azure Blob Storage with Managed Identity, Microsoft Entra ID, Azure AI Foundry / Azure OpenAI, Azure Document Intelligence, Azure Key Vault, optional read-only SharePoint Graph sync, and Firebase Auth / Firestore / Gemini dev-sandbox adapters).
>
> **Honest Governance Boundary**: Technical security safeguards implemented in code do not independently constitute HIPAA, HITRUST, or SOC 2 compliance certification. Confidential RFPs and real regulated data must NEVER be uploaded to free-tier/sandbox providers.

---

## 1. Current Live Internet-Accessible Sandbox Deployment (₹0 Mandatory Cost Today)

The application runs over public HTTPS for synthetic demos and stakeholder evaluation without spending any money:

| Layer (Existing Stack) | Active Sandbox Adapter Today | Public Access & Persistence | Verified Free Allowance | Credit Card Required? |
| :--- | :--- | :--- | :--- | :--- |
| **Web Hosting (Frontend + Express API)** | Google AI Studio Cloud Run Hosting | Public HTTPS URL (`Shared App URL`) | Included in AI Studio Build | No |
| **Persistence (Dev Adapter)** | Firebase Cloud Firestore (Spark Plan) + Express Server Store | Multi-user persistent workspace with org-scoped rules | 50,000 reads/day, 20,000 writes/day, 1 GiB storage | No |
| **Authentication (Dev Adapter)** | Firebase Auth — Google Sign-In (`MERIDIAN_AUTH_PROVIDER=firebase`) | Verified multi-user OAuth login | Standard Spark Auth allowance | No |
| **AI Extraction & Embeddings (Dev Adapter)** | Gemini API Free Tier (`MERIDIAN_AI_PROVIDER=gemini`) | Server-side `/api/*` gateway (256-dim embeddings) | Free RPM/TPM/RPD quotas | No |
| **Document Parsing** | Built-in Node Parser (`MERIDIAN_PARSER_PROVIDER=local`) | Digital PDF, DOCX, XLSX, CSV, TXT with ZIP-bomb & cell caps | Unlimited (in-app) | No |

### Critical Free-Tier Privacy & Operational Caveats
1. **Free-Tier Cloud AI Data Privacy**: Under public free-tier API terms, prompts and outputs may be used to improve models. **Never upload confidential RFPs, client pricing, or real sensitive data to free-tier cloud APIs.** Use local self-hosted Ollama or an approved Zero Data Retention (ZDR) enterprise deployment.
2. **Quota Exhaustion Resilience**: When free-tier AI quotas return HTTP `429 RESOURCE_EXHAUSTED`, Meridian returns a structured `AI_QUOTA_EXHAUSTED` response (never fabricating requirements or answers), while KB ingestion degrades cleanly to lexical BM25 indexing (`indexingStatus: "degraded_keyword_only"`) and all review, dual sign-off, and export workflows continue uninterrupted.

---

## 2. Service-by-Service Cost & Free-Allowance Audit (Azure Target Architecture)

| Existing Service | Free Tier / Credit Status | Verified Allowance | Card / Billing Requirement | Recommendation for ₹0 Personal Spend |
| :--- | :--- | :--- | :--- | :--- |
| **Azure Container Apps** (Consumption Plan) | **Always Free Grant** | `180,000 vCPU-sec`, `360,000 GiB-sec`, `2M HTTP requests/month` | Requires Azure subscription | Deploy `deploymentProfile=free_dev` (`minReplicas: 0`, `0.5 vCPU`, `1 GiB` RAM) so idle usage burns `0` vCPU-sec. |
| **Azure Database for PostgreSQL Flexible Server** | **12 Months Free** (new Azure Free Account) | `750 hrs/month` Burstable `Standard_B1ms`, `32 GB` storage (`pgvector` supported) | Requires Azure Free Account; auto-bills if upgraded | Deploy `deploymentProfile=free_dev` (`Standard_B1ms`, `32 GB`, `autoGrow: Disabled`, `HA: Disabled`). |
| **Azure Blob Storage** (`Standard_LRS`) | **12 Months Free** (new Azure Free Account) | `5 GB` LRS Hot block blob storage, `20k` reads, `10k` writes/mo | Requires Azure Free Account | Use `Standard_LRS` in `free_dev`, `allowBlobPublicAccess: false`, `AZURE_STORAGE_AUTH_MODE=managed_identity`. |
| **Microsoft Entra ID** (Free Tier) | **Always Free** | Standard OIDC/JWT SSO, App Registrations, RBAC app roles | Included with any Azure tenant | Configure `MERIDIAN_AUTH_PROVIDER=entra_id` once your IT team creates the App Registration. |
| **Azure Key Vault** (Standard) | **12 Months Free** | `10,000` secret operations/month | Requires Azure Free Account | Included in `free_dev` with RBAC `Key Vault Secrets User` assigned to the Container App Managed Identity. |
| **Azure Monitor / Log Analytics** | **Always Free Allowance** | `5 GB/month` data ingestion, 30-day retention | Included with Azure subscription | Set `retentionInDays: 30` in `free_dev`. |
| **Azure OpenAI / Azure AI Foundry** | **NO permanent free tier** | Covered only by 30-day $200 Free Account or Student credit | **Paid pay-as-you-go after credit** | **Optional enterprise add-on.** Use local Ollama (`MERIDIAN_AI_PROVIDER=ollama`) by default for zero-cost self-hosting. |
| **Azure Document Intelligence** (`F0` Tier) | **Always Free** (severe 2-page PDF cap) | `500 pages/month`, 4 MB max — **first 2 pages only on PDFs** | Paid `S0` required for 3+ page PDFs | **Optional enterprise add-on.** Keep `MERIDIAN_PARSER_PROVIDER=local` so multi-page PDFs are not truncated. |
| **Private Endpoints / VNet / Zone-Redundant HA** | **Paid Only** | No free tier | Paid Azure subscription | **Optional `enterprise_prod` profile** inside your organization's Azure Landing Zone. |
| **SharePoint / Microsoft Graph Sync** | **Requires M365 Tenant** | Included in M365 license | Admin consent (`Sites.Selected`) | Keep `SHAREPOINT_ENABLED=false` until an administrator confirms library allow-list (`SHAREPOINT_ALLOWED_LIBRARIES`). |

---

## 3. Step-by-Step Zero-Personal-Spending Rollout Plan

### Stage A — Local Self-Hosted Docker Compose (100% Free, Zero Credit Card)
1. Copy `deploy/docker.env.example` to `.env` and start the stack with `docker compose up -d --build`.
2. Pull local Ollama models (`qwen2.5:7b-instruct` and `nomic-embed-text`) and bootstrap your first admin account via CLI.
3. Access the full workspace locally at `http://localhost:3000`.

### Stage B — Optional Azure Free-Account Staging (`deploymentProfile=free_dev`)
*Only execute with an eligible Azure Free Account, Azure for Students, or an approved sandbox subscription. Never upgrade a personal account to Pay-As-You-Go.*

1. Build and push the container image to GitHub Container Registry (`ghcr.io`):
   ```bash
   docker build -t ghcr.io/<your-github-user>/meridian-rfp:dev .
   docker push ghcr.io/<your-github-user>/meridian-rfp:dev
   ```
2. Deploy `infra/azure/main.bicep` with `infra/azure/parameters.free-dev.json`:
   ```bash
   az group create --name rg-meridian-rfp-dev --location eastus2
   az deployment group create \
     --resource-group rg-meridian-rfp-dev \
     --template-file infra/azure/main.bicep \
     --parameters @infra/azure/parameters.free-dev.json \
     --parameters containerImage="ghcr.io/<your-github-user>/meridian-rfp:dev" \
                  pgAdminPassword="<strong-generated-password>" \
                  geminiApiKey="<free-tier-gemini-key>"
   ```
3. Apply BOTH PostgreSQL migrations (`db/migrations/001_initial_schema.sql` and `db/migrations/002_rls_and_enterprise_hardening.sql`), set the `meridian_app` non-superuser login password, run `db/tests/verify_rls_and_immutability.sql`, and rotate the Container App `database-url` secret to `meridian_app`.
4. Confirm `GET /api/health/live` and `GET /api/health/ready` return HTTP `200 OK`.

### Stage C — Optional Enterprise Azure Tenant (`deploymentProfile=enterprise_prod`)
Configure canonical environment variables (zero code changes) with `MERIDIAN_STRICT_ENTERPRISE=true`:
- `MERIDIAN_AI_PROVIDER=azure_openai` + `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY` (Key Vault), `AZURE_OPENAI_DEPLOYMENT`, `AZURE_OPENAI_EMBEDDING_DEPLOYMENT`, `MERIDIAN_EMBEDDING_DIMENSIONS=256`
- `MERIDIAN_AUTH_PROVIDER=entra_id` + `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_ALLOWED_AUDIENCE`
- `MERIDIAN_STORAGE_PROVIDER=azure_blob` + `AZURE_STORAGE_ACCOUNT`, `AZURE_STORAGE_CONTAINER`, `AZURE_STORAGE_AUTH_MODE=managed_identity`
- `MERIDIAN_PARSER_PROVIDER=azure_doc_intelligence` (S0 tier) + `AZURE_DOC_INTEL_ENDPOINT`, `AZURE_DOC_INTEL_API_KEY`
- Optional SharePoint: `SHAREPOINT_ENABLED=true`, `SHAREPOINT_TENANT_ID`, `SHAREPOINT_CLIENT_ID`, `SHAREPOINT_CLIENT_SECRET`, `SHAREPOINT_ALLOWED_LIBRARIES`

---

## 4. Enterprise IT Resource & Permission Request Checklist (Optional Azure Deployment)

| # | Azure Resource / Capability | Minimum Permissions / Config Needed from IT |
| :- | :--- | :--- |
| 1 | **Dedicated Resource Group** (`rg-meridian-rfp-dev` / `prod`) | `Contributor` scoped to the Resource Group + monthly Azure Cost Budget cap. |
| 2 | **Azure Database for PostgreSQL Flexible Server (v16)** | `VECTOR` and `PGCRYPTO` extensions allow-listed; `meridian_admin` for migrations and non-superuser `NOBYPASSRLS` role `meridian_app` for runtime. |
| 3 | **Azure AI Foundry / Azure OpenAI (Zero Data Retention approved)** | Endpoint + chat deployment + embedding deployment (`text-embedding-3-large` supporting `dimensions=256`) + Key Vault secret or Managed Identity `Cognitive Services OpenAI User`. |
| 4 | **Microsoft Entra ID App Registration** | Single-tenant OIDC SPA + API registration exposing `api://<client-id>` with 5 App Roles (`org_admin`, `proposal_manager`, `sme_contributor`, `reviewer`, `auditor`). |
| 5 | **Azure Blob Storage Account** (private, no public access) | Container `meridian-rfp-documents` + Managed Identity `Storage Blob Data Contributor` (already wired in `infra/azure/main.bicep`). |
| 6 | **Azure Container Apps + Azure Container Registry (ACR)** | ACR push from CI/CD (`AcrPush`) + Managed Identity `AcrPull` + private VNet ingress in `enterprise_prod`. |
| 7 | **Azure Key Vault** | RBAC `Key Vault Secrets User` for Container App Managed Identity (already wired in `infra/azure/main.bicep`). |
| 8 | **Azure Document Intelligence (`S0`)** *(for scanned PDFs)* | `Cognitive Services User` / Key Vault secret on `S0` tier. |
| 9 | **SharePoint / Microsoft Graph** *(Optional)* | Read-only `Sites.Selected` scoped strictly to approved KB libraries listed in `SHAREPOINT_ALLOWED_LIBRARIES`. |
