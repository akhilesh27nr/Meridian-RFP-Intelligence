# Production Deployment & Operations Guide

Meridian RFP Intelligence is designed primarily for **self-hosted deployment** on an internal Linux server or private VM running Docker Compose behind a TLS-terminating reverse proxy.

## Recommended Production Topology

```text
Internet / Corporate LAN
  └─ Reverse Proxy (Caddy or Nginx) — TLS 1.2/1.3, HTTPS redirect, HSTS
       └─ Meridian API Container (127.0.0.1:3000 -> container :3000)
            ├─ PostgreSQL 16 + pgvector container (internal Docker network only)
            ├─ Meridian Worker Container (shared meridian_storage volume)
            └─ Local Ollama Daemon (bound to localhost or private host bridge)
```

## 1. Pre-Deployment Checklist

1. **Copy the production environment template**:
   ```bash
   cp deploy/production.env.example .env
   chmod 600 .env
   ```
2. **Configure required production values in `.env`**:
   - `NODE_ENV=production`
   - `MERIDIAN_RUNTIME_PROFILE=production`
   - `APP_URL=https://rfp.your-domain.com`
   - `ALLOWED_ORIGINS=https://rfp.your-domain.com`
   - `TRUST_PROXY=1` (matches one reverse-proxy hop)
   - `MERIDIAN_COOKIE_SECURE=true`
   - `MERIDIAN_ALLOW_WEB_BOOTSTRAP=false`
   - Strong 32-byte random passwords for `POSTGRES_ADMIN_PASSWORD` and `POSTGRES_APP_PASSWORD` (`openssl rand -hex 32`)
   - Ensure `DATABASE_URL` connects as the non-superuser `meridian_app` role (never `meridian_admin`).
3. **Restrict exposed ports**:
   - In production, avoid exposing PostgreSQL port `5432` publicly. Bind `POSTGRES_HOST_PORT` to loopback or remove the host port mapping from an override file (`docker-compose.override.yml`).
   - Bind the API container to `127.0.0.1:3000` and terminate TLS at Caddy or Nginx.
4. **Harden `audit_logs` grants (defense in depth)**:
   - After initial PostgreSQL startup, optionally revoke `UPDATE`/`DELETE`/`TRUNCATE` explicitly from `meridian_app` in addition to the existing `trg_audit_logs_append_only` trigger:
     ```bash
     docker compose exec postgres psql -U meridian_admin -d meridian_rfp \
       -c "REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM meridian_app;"
     ```

## 2. Example Reverse Proxy Configuration

### Caddy (`/etc/caddy/Caddyfile`)

```caddyfile
rfp.your-domain.com {
    encode gzip
    reverse_proxy 127.0.0.1:3000 {
        header_up X-Forwarded-Proto {scheme}
        header_up X-Forwarded-For {remote_host}
    }
}
```

### Nginx (Key Proxy Directives)

```nginx
server {
    listen 443 ssl http2;
    server_name rfp.your-domain.com;

    client_max_body_size 30m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 180s;
    }
}
```

> Set `client_max_body_size 30m` (slightly above Meridian's 25 MB upload limit) and `proxy_read_timeout 180s` (aligned with `MERIDIAN_PROVIDER_TIMEOUT_MS`) so large synchronous extractions do not time out at the proxy layer.

## 3. Starting Services & Initial Admin Setup

```bash
# Pull local Ollama models on the host
ollama pull qwen2.5:7b-instruct
ollama pull nomic-embed-text

# Build and start containers
docker compose up -d --build

# Verify health
curl -sf https://rfp.your-domain.com/api/health/ready
curl -sf https://rfp.your-domain.com/api/ai/status

# Bootstrap the initial org_admin via CLI (never enable web bootstrap in prod)
docker compose exec \
  -e MERIDIAN_ADMIN_EMAIL=admin@your-domain.com \
  -e MERIDIAN_ADMIN_PASSWORD='<strong-password>' \
  -e MERIDIAN_ADMIN_NAME='Primary Admin' \
  -e MERIDIAN_ORG_NAME='Your Organization' \
  api npm run bootstrap:admin
```

## 4. Database Migrations on Upgrade

Docker's `/docker-entrypoint-initdb.d` scripts run **only when initializing an empty PostgreSQL data volume**. When upgrading an existing deployment with new migrations:

```bash
docker compose exec \
  -e DATABASE_ADMIN_URL="postgresql://meridian_admin:${POSTGRES_ADMIN_PASSWORD}@postgres:5432/${POSTGRES_DB}" \
  api npm run db:migrate:sql
```

Always back up PostgreSQL and document storage before applying upgrades.

## 5. Backup & Restore Procedures

Both the PostgreSQL database (`meridian_pgdata` volume) and the private document storage (`meridian_storage` volume) must be backed up consistently.

### Backup PostgreSQL

```bash
mkdir -p backups
docker compose exec -T postgres pg_dump -U meridian_admin -Fc meridian_rfp \
  > "backups/meridian_pg_$(date +%Y%m%d_%H%M%S).dump"
```

### Backup Document Storage Volume

```bash
docker run --rm \
  -v meridian-rfp-intelligence_meridian_storage:/data:ro \
  -v "$(pwd)/backups:/backup" \
  alpine tar czf "/backup/meridian_storage_$(date +%Y%m%d_%H%M%S).tar.gz" -C /data .
```

*(Confirm your exact Docker volume name with `docker volume ls | grep meridian_storage`.)*

### Restore PostgreSQL

```bash
docker compose stop api worker
cat backups/meridian_pg_<timestamp>.dump | docker compose exec -T postgres \
  pg_restore -U meridian_admin -d meridian_rfp --clean --if-exists
docker compose start api worker
```

### Verify Audit Hash Chain Post-Restore

Sign in as an `org_admin` or `auditor` and open **Audit Log** (or call `GET /api/orgs/:orgId/audit-logs`) to confirm `chainVerification.valid === true`.

## 6. Monitoring & Operational Checks

- **Liveness**: `GET /api/health/live` (HTTP `200` if Node process is running).
- **Readiness**: `GET /api/health/ready` (verifies PostgreSQL connectivity and provider readiness).
- **AI Status**: `GET /api/ai/status` (reports Ollama reachability, pulled models, and active/queued concurrency).
- **Metrics**: `GET /api/orgs/:orgId/metrics` (authenticated `org_admin` / `auditor` only; exposes in-process request, parser, AI, PHI redaction, and job counters).
- **Logs**: Structured JSON logs emitted to stdout (`docker compose logs -f api worker`), with sensitive patterns scrubbed by `src/server/observability.ts`.

## 7. Optional Cloud Infrastructure References

Meridian includes optional Azure infrastructure templates (`infra/azure/main.bicep` and `infra/azure/parameters.free-dev.json`) and an extended operational runbook (`docs/runbooks/DEPLOYMENT_AND_BACKUP_RESTORE.md`) for teams evaluating optional Azure OpenAI, Entra ID, or Azure Blob Storage adapters. These cloud templates are **optional** and are **not required** for self-hosted deployments.
