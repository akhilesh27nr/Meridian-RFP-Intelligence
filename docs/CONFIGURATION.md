# Configuration Reference

All server environment variables are validated at startup using Zod in `src/server/config.ts`. Invalid values, malformed URLs, or missing credentials for an explicitly enabled enterprise adapter fail closed immediately.

## Configuration Templates

| File | Intended Use | Notes |
|---|---|---|
| `.env.example` | Preview / documentation pointer | Intentionally contains **no uncommented `KEY=VALUE` lines** so hosted preview sandboxes do not prompt for local database secrets. |
| `deploy/docker.env.example` | Local self-hosted Docker Compose | Copy to `.env`, set `POSTGRES_ADMIN_PASSWORD` and `POSTGRES_APP_PASSWORD`, and run `docker compose up -d --build`. |
| `deploy/production.env.example` | Production self-hosted Linux server | Sets `NODE_ENV=production`, `MERIDIAN_RUNTIME_PROFILE=production`, `MERIDIAN_COOKIE_SECURE=true`, `MERIDIAN_ALLOW_WEB_BOOTSTRAP=false`, and HTTPS origins. |

Never commit `.env` files or real credentials to version control.

---

## Runtime Profiles (`MERIDIAN_RUNTIME_PROFILE`)

| Value | Behavior |
|---|---|
| `self_hosted_local` | Self-hosted development/local mode. Uses PostgreSQL (`DATABASE_URL`), local Ollama, and `local_fs` storage. |
| `production` | Production mode. Fails closed on startup if `DATABASE_URL` is missing; enforces secure cookies and explicit `ALLOWED_ORIGINS`. |
| `aistudio_preview` | Auto-selected when `DATABASE_URL` is unset outside `NODE_ENV=test` and `production`. Serves the UI and `/api/health/live`, `/api/runtime/status`, `/api/config/public`; returns HTTP `503 SERVICE_UNAVAILABLE` on auth/persistence routes without silently falling back to in-memory Maps. |
| `test` | Auto-selected when `NODE_ENV=test`. Permits in-memory test doubles for `npm test`. |

---

## Core Server & Security Variables

| Variable | Default (`src/server/config.ts`) | Description |
|---|---|---|
| `NODE_ENV` | `development` | Node environment (`development`, `test`, `production`). |
| `MERIDIAN_RUNTIME_PROFILE` | Auto-detected | Explicit override: `self_hosted_local`, `production`, `aistudio_preview`, or `test`. |
| `PORT` | `3000` | HTTP port the Express server listens on inside the process/container. |
| `MERIDIAN_PORT` | `3000` (Compose) | Host port mapped to container port `3000` in `docker-compose.yml`. |
| `APP_URL` | `http://localhost:3000` | Public base URL of the application (must be `https://` in production). |
| `ALLOWED_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | Comma-separated CORS and CSRF `Origin` allowlist. |
| `TRUST_PROXY` | `1` | Express `trust proxy` hop count (`1` when behind a single reverse proxy such as Caddy or Nginx). |
| `MERIDIAN_STRICT_ENTERPRISE` | `false` | When `true`, refuses development adapters (`memory` storage, `firebase` auth) and requires production-grade configuration. |
| `MERIDIAN_LOG_LEVEL` | `info` | Structured JSON log level (`debug`, `info`, `warn`, `error`). |
| `MERIDIAN_REQUEST_TIMEOUT_MS` | `120000` | Express request timeout in milliseconds (`5000`–`300000`). |
| `MERIDIAN_PROVIDER_TIMEOUT_MS` | `90000` (`180000` in Docker template) | Upstream AI/storage provider HTTP timeout in milliseconds (`5000`–`300000`). Increase on CPU-only Ollama hosts. |
| `MERIDIAN_MAX_SCAN_CHARS` | `5000000` | Maximum characters scanned by the fail-closed PHI/injection scanner before returning HTTP `422 PHI_SCAN_INCOMPLETE`. |

---

## Database & Connection Pool Variables

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | *(unset)* | PostgreSQL runtime connection string using the non-superuser `NOBYPASSRLS` role (`meridian_app`). Required for `self_hosted_local` and `production`. |
| `DATABASE_ADMIN_URL` | *(unset)* | PostgreSQL privileged connection string (`meridian_admin`) used **only** by `npm run db:migrate:sql`. Never use as `DATABASE_URL`. |
| `DATABASE_SSL` | `false` | Enable TLS on PostgreSQL pool connections (`true`/`false`; set `true` for managed/remote PostgreSQL). |
| `DATABASE_POOL_MAX` | `20` (`25` in prod template) | Maximum PostgreSQL pool connections per Node.js process (`2`–`100`). |
| `POSTGRES_DB` | `meridian_rfp` (Compose) | PostgreSQL database name for Docker Compose. |
| `POSTGRES_USER` | `meridian_admin` (Compose) | PostgreSQL superuser/migration user for Docker Compose. |
| `POSTGRES_ADMIN_PASSWORD` | *(required in Compose)* | Password for `POSTGRES_USER`. |
| `POSTGRES_APP_PASSWORD` | *(required in Compose)* | Password assigned to `meridian_app` by `db/init/04_configure_app_role.sh`. |
| `POSTGRES_HOST_PORT` | `5432` (Compose) | Host port bound to PostgreSQL in `docker-compose.yml` (change to `5433` if `5432` is already in use). |

---

## Authentication & Session Variables

| Variable | Default | Description |
|---|---|---|
| `MERIDIAN_AUTH_PROVIDER` | `local` | Identity provider: `local` (default), `entra_id`, or `firebase`. |
| `MERIDIAN_SESSION_TTL_HOURS` | `12` | Local session expiration in hours (`1`–`168`). |
| `MERIDIAN_COOKIE_SECURE` | `auto` | `Secure` cookie flag: `auto` (follows HTTPS/`X-Forwarded-Proto`), `true` (required in production), or `false`. |
| `MERIDIAN_COOKIE_SAMESITE` | `lax` | Session cookie `SameSite` policy: `lax`, `strict`, or `none` (`none` automatically downgrades to `lax` if `secure=false`). |
| `MERIDIAN_ALLOW_WEB_BOOTSTRAP` | `false` (`true` in Docker local template) | Allows one-time browser creation of the first `org_admin` when zero users exist. Keep `false` in production and use `npm run bootstrap:admin`. |

### CLI Bootstrap Script Variables (`scripts/bootstrapAdmin.ts`)
- `MERIDIAN_ADMIN_EMAIL` (required)
- `MERIDIAN_ADMIN_PASSWORD` (required; min 12 chars, mixed case + digit + symbol)
- `MERIDIAN_ADMIN_NAME` (optional; defaults to `Workspace Admin`)
- `MERIDIAN_ORG_NAME` (optional; defaults to `Meridian Organization`)
- `MERIDIAN_ORG_ID` (optional; auto-generated slug if omitted)

---

## Local AI (Ollama) & Embeddings Variables

| Variable | Default | Description |
|---|---|---|
| `MERIDIAN_AI_PROVIDER` | `ollama` | AI provider: `ollama` (default) or `azure_openai`. |
| `OLLAMA_BASE_URL` | `http://localhost:11434` (`http://host.docker.internal:11434` in Compose) | Local/private Ollama HTTP endpoint. `ollama.com` and `ollama.ai` hosts are rejected at startup. |
| `OLLAMA_CHAT_MODEL` | `qwen2.5:7b-instruct` | Local chat/JSON extraction model. Cloud tags (`:cloud`, `-cloud`) are rejected. |
| `OLLAMA_EMBED_MODEL` | `nomic-embed-text` | Local embedding model producing 768-dimensional vectors. Cloud tags are rejected. |
| `MERIDIAN_EMBEDDING_DIMENSIONS` | `768` | Vector dimension validated on every embedding batch and aligned with `kb_chunks.embedding vector(768)`. Valid range: `64`–`3072`. |
| `MERIDIAN_AI_MAX_CONCURRENCY` | `2` | Bounded in-process semaphore limiting concurrent Ollama requests per process (`1`–`16`). |

---

## Storage & Background Worker Variables

| Variable | Default | Description |
|---|---|---|
| `MERIDIAN_STORAGE_PROVIDER` | `local_fs` | Storage adapter: `local_fs` (default), `azure_blob`, or `memory` (tests only). |
| `MERIDIAN_STORAGE_DIR` | `./data/documents` (`/app/data/documents` in Docker) | Private directory outside `public/` for tenant files, `.tmp/`, and `.staging/`. |
| `MERIDIAN_PARSER_PROVIDER` | `local` | Parser adapter: `local` (default) or `azure_doc_intelligence`. |
| `MERIDIAN_WORKER_POLL_MS` | `1500` | Worker polling interval in milliseconds (`250`–`30000`). |
| `MERIDIAN_WORKER_LEASE_SECONDS` | `300` | Job lease duration in seconds (`30`–`3600`); renewed periodically by worker heartbeats. |

---

## Optional Enterprise Adapters (Disabled by Default)

These adapters are not required for self-hosted deployments. If enabled, missing credentials cause startup/provider initialization to fail closed.

- **Microsoft Entra ID (`MERIDIAN_AUTH_PROVIDER=entra_id`)**: `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_AUDIENCE`, `ENTRA_JWKS_URI`.
- **Azure OpenAI (`MERIDIAN_AI_PROVIDER=azure_openai`)**: `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_DEPLOYMENT`, `AZURE_OPENAI_EMBEDDING_DEPLOYMENT`, `AZURE_OPENAI_API_VERSION`.
- **Azure Blob Storage (`MERIDIAN_STORAGE_PROVIDER=azure_blob`)**: `AZURE_STORAGE_ACCOUNT`, `AZURE_STORAGE_CONTAINER`, `AZURE_STORAGE_AUTH_MODE` (`managed_identity` or `bearer_token`), `AZURE_STORAGE_MANAGED_IDENTITY_CLIENT_ID`, `AZURE_STORAGE_BEARER_TOKEN`.
- **Azure Document Intelligence (`MERIDIAN_PARSER_PROVIDER=azure_doc_intelligence`)**: `AZURE_DOC_INTEL_ENDPOINT`, `AZURE_DOC_INTEL_KEY`, `AZURE_DOC_INTEL_MODEL`.
- **Optional Read-Only SharePoint Sync**: `SHAREPOINT_TENANT_ID`, `SHAREPOINT_CLIENT_ID`, `SHAREPOINT_CLIENT_SECRET`, `SHAREPOINT_SITE_ID`, `SHAREPOINT_ALLOWED_DRIVE_IDS` (allow-list enforced).
