# Troubleshooting Guide

Common setup, runtime, networking, and authentication issues when running Meridian RFP Intelligence locally or in Docker.

---

## 1. Windows PowerShell 5.1: `The token '&&' is not a valid statement separator`

**Cause**: Windows PowerShell 5.1 (the built-in Windows PowerShell) does not support Bash's `&&` operator.

**Fix**: Run commands on separate lines using `Copy-Item`:

```powershell
Copy-Item deploy\docker.env.example .env
docker compose up -d --build
```

---

## 2. Port `5432` Already Allocated When Starting PostgreSQL

**Symptom**: `Bind for 0.0.0.0:5432 failed: port is already allocated`.

**Cause**: Another PostgreSQL instance is already listening on port `5432` on your host machine.

**Fix**: Set `POSTGRES_HOST_PORT=5433` in `.env` and re-run `docker compose up -d`. Containers inside the Compose network still connect to `postgres:5432`, so no changes to `DATABASE_URL` are required.

---

## 3. Ollama Shows Offline or `model_missing` in `/api/ai/status`

**Symptom**: `GET /api/ai/status` returns `status: "unavailable"` or `status: "model_missing"`, or extraction/drafting fails with HTTP `503`.

**Checks & Fixes**:
1. Verify Ollama is running on your host (`ollama list`).
2. Pull both required models:
   ```bash
   ollama pull qwen2.5:7b-instruct
   ollama pull nomic-embed-text
   ```
3. **Linux Docker hosts**: By default Ollama binds only to `127.0.0.1:11434`, which Docker containers cannot reach via `host.docker.internal`. Configure Ollama to bind to the host or Docker bridge interface (e.g., `OLLAMA_HOST=0.0.0.0:11434` in the Ollama systemd unit or shell environment) and ensure your firewall permits traffic from the Docker subnet only (do not expose port `11434` to the public internet).
4. **Alternative**: Run Ollama inside Docker with the optional profile:
   - Set `OLLAMA_BASE_URL=http://ollama:11434` in `.env`
   - Run `docker compose --profile ollama-docker up -d --build`
   - Pull models inside the container: `docker compose exec ollama ollama pull qwen2.5:7b-instruct` and `docker compose exec ollama ollama pull nomic-embed-text`

---

## 4. `HTTP 403 CSRF_INVALID` or `CSRF_ORIGIN_MISMATCH`

**Cause**: Cookie-authenticated mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`) require:
- A valid `X-CSRF-Token` header matching the current session's `csrf_token`
- An `Origin` header matching `ALLOWED_ORIGINS` or the request `Host`

**Fix**:
- When accessing Meridian through a custom domain or reverse proxy, ensure `APP_URL` and `ALLOWED_ORIGINS` in `.env` include the exact scheme and host (e.g., `https://rfp.your-domain.com` with no trailing slash).
- If behind a reverse proxy, ensure `TRUST_PROXY=1` and that the proxy forwards `X-Forwarded-Proto: https` and `Host`.
- In the browser, refresh the page or sign out and sign in again to refresh the session CSRF token.

---

## 5. Session Cookie Not Persisting Over HTTP / Behind Reverse Proxy

**Cause**: `MERIDIAN_COOKIE_SECURE=true` prevents browsers from sending the `meridian_session` cookie over plain `http://` (non-HTTPS) connections.

**Fix**:
- For local `http://localhost:3000` development, use `MERIDIAN_COOKIE_SECURE=auto` (or `false`).
- For production HTTPS behind Caddy/Nginx, keep `MERIDIAN_COOKIE_SECURE=true` and confirm your reverse proxy sets `X-Forwarded-Proto: https`.

---

## 6. Database Authentication Failed After Changing `.env` Passwords

**Cause**: PostgreSQL initializes users (`meridian_admin` and `meridian_app`) only when the `meridian_pgdata` volume is created for the first time. Changing `POSTGRES_ADMIN_PASSWORD` or `POSTGRES_APP_PASSWORD` in `.env` later does not automatically update passwords inside an existing volume.

**Fix**:
- **Local dev (destructive reset)**: `docker compose down -v && docker compose up -d --build`.
- **Preserve data**: Update the role passwords inside PostgreSQL with `ALTER ROLE meridian_app WITH PASSWORD '...';` and restart `api` and `worker`.

---

## 7. `HTTP 503 SERVICE_UNAVAILABLE` (`aistudio_preview` Mode)

**Cause**: `DATABASE_URL` is unset outside `NODE_ENV=test`, so Meridian intentionally started in `aistudio_preview` mode rather than silently falling back to volatile in-memory storage.

**Fix**: Configure `.env` from `deploy/docker.env.example` and start Meridian with Docker Compose (`docker compose up -d --build`) or supply a valid `DATABASE_URL` pointing to PostgreSQL 16 + `pgvector`.

---

## 8. `HTTP 422 PHI_SCAN_INCOMPLETE` or `PHI_BLOCKED` on Document Upload

- **`PHI_BLOCKED`**: The uploaded document matched one or more PHI regex patterns (SSN, MRN, MBI, Medicaid/Member ID, patient name/DOB, patient email/phone) while the organization's `phiPolicy` is set to `block`. Either remove the sensitive identifiers before uploading or switch the organization policy to `redact` / `route_to_compliance` in **Team & Governance**.
- **`PHI_SCAN_INCOMPLETE`**: The extracted text exceeded `MERIDIAN_MAX_SCAN_CHARS` (default `5,000,000` characters). Split the document into smaller files or raise `MERIDIAN_MAX_SCAN_CHARS` if your hardware can safely scan larger inputs.

---

## 9. `HTTP 422 SCANNED_PDF_NO_TEXT`

**Cause**: The uploaded PDF is an image-only scan without a selectable text layer. The default local `unpdf` parser does not perform OCR.

**Fix**: Run OCR on the PDF before uploading (e.g., `ocrmypdf`), or enable the optional `MERIDIAN_PARSER_PROVIDER=azure_doc_intelligence` adapter.

---

## 10. `HTTP 504 PROVIDER_TIMEOUT` on CPU-Only Machines

**Cause**: Large RFP extractions or long drafts on CPU-only Ollama hosts can exceed the default timeout.

**Fix**:
- Increase `MERIDIAN_PROVIDER_TIMEOUT_MS` (e.g., `180000` or `240000`) and `MERIDIAN_REQUEST_TIMEOUT_MS` in `.env`.
- Keep `MERIDIAN_AI_MAX_CONCURRENCY=1` or `2` on CPU-only machines.
- Use the asynchronous ingestion endpoints (`POST /api/orgs/:orgId/rfps/ingest-async` and `POST /api/orgs/:orgId/kb/ingest-async`) so `worker.ts` processes large documents in the background without blocking HTTP requests.

---

## 11. `HTTP 409 EXPORT_GATE_BLOCKED` When Exporting a Proposal

**Cause**: The mechanical export gate (`evaluateExportGate`) blocks export whenever any non-excluded mandatory requirement is missing a verified, non-stale, non-gap `approved` draft, or lacks 2 distinct approvals on the current version for dual-sign-off categories (`pricing`, `legal`, `security`, `compliance` by default).

**Fix**: Review the blocking reasons returned in the `409` payload (or in the **Export & Analytics** view), complete the required verification/approvals, and re-run the export.

---

## 12. Background Jobs Stay `queued`

**Checks**:
1. Confirm the `worker` container is running: `docker compose ps worker` and `docker compose logs --tail=100 worker`.
2. Verify both `api` and `worker` mount the same `meridian_storage` volume at `/app/data/documents` so staged files in `.staging/` are visible to the worker.
3. Wait for the worker lease recovery cycle (`meridian_recover_expired_jobs()` runs at startup and every 10th poll cycle) or retry a dead-lettered job via `POST /api/orgs/:orgId/jobs/:jobId/retry`.
