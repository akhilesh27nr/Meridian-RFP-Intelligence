# Installation Guide

This guide covers setting up Meridian RFP Intelligence locally using Docker Compose (recommended) or running directly on a Node.js 22 host with PostgreSQL 16 and Ollama.

## Prerequisites

- **Docker Engine** and **Docker Compose v2** (`docker compose version`)
- **Ollama** installed locally ([ollama.com](https://ollama.com)) — or use the optional `ollama-docker` Compose profile
- **Node.js 22+** (only required for manual non-Docker development or running CLI tests outside Docker)
- **Estimated Hardware Requirements** *(not yet formally benchmarked under multi-user load)*:
  - Minimum (local single-user evaluation): 4 CPU cores, 16 GB RAM, 20 GB free disk space (for `qwen2.5:7b-instruct` Q4 ~4.7 GB + `nomic-embed-text` ~275 MB + PostgreSQL data)
  - Recommended (small team / smoother local inference): 8 CPU cores, 16–32 GB RAM, or an NVIDIA/Apple Silicon GPU with >= 8 GB VRAM

---

## Option 1: Docker Compose Setup (Recommended)

Docker Compose starts three core services:
1. `postgres` (`pgvector/pgvector:pg16`): Automatically executes migrations `001`, `002`, `003` and `db/init/04_configure_app_role.sh` on initial volume creation.
2. `api` (built from `deploy/app.dockerfile`): Serves the React UI and Express API on port `3000` (configurable via `MERIDIAN_PORT`).
3. `worker` (built from `deploy/app.dockerfile`): Executes asynchronous RFP/KB ingestion jobs from the PostgreSQL `jobs` table.

### Step 1: Create `.env` from the Docker template

**Linux / macOS (Bash/Zsh):**
```bash
cp deploy/docker.env.example .env
```

**Windows PowerShell 5.1:**
```powershell
Copy-Item deploy\docker.env.example .env
```

### Step 2: Set Strong Database Passwords

Open `.env` and replace the placeholder values for `POSTGRES_ADMIN_PASSWORD` and `POSTGRES_APP_PASSWORD` with strong random values (at least 16–24 characters).

Generate random passwords:

**Linux / macOS:**
```bash
openssl rand -hex 24
```

**Windows PowerShell:**
```powershell
-join ((1..24) | ForEach-Object { '{0:x2}' -f (Get-Random -Minimum 0 -Maximum 256) })
```

> **Port 5432 conflict?** If PostgreSQL is already running on your host machine, set `POSTGRES_HOST_PORT=5433` in `.env` (containers communicate internally on port `5432`, so `DATABASE_URL` inside Compose stays unchanged).

### Step 3: Pull Required Local Ollama Models

With Ollama running on your host machine:

```bash
ollama pull qwen2.5:7b-instruct
ollama pull nomic-embed-text
```

Confirm Ollama is listening and the models are installed:

```bash
ollama list
```

> **Optional: Run Ollama inside Docker instead of on the host**
> Set `OLLAMA_BASE_URL=http://ollama:11434` in `.env`, start with `docker compose --profile ollama-docker up -d --build`, and pull models inside the container:
> ```bash
> docker compose exec ollama ollama pull qwen2.5:7b-instruct
> docker compose exec ollama ollama pull nomic-embed-text
> ```

> **Linux host Ollama networking note**: `docker-compose.yml` configures `host.docker.internal:host-gateway`. Ensure Ollama listens on the Docker bridge interface (`OLLAMA_HOST=0.0.0.0:11434`) if containers cannot reach `http://host.docker.internal:11434`. See [docs/TROUBLESHOOTING.md](TROUBLESHOOTING.md).

### Step 4: Build and Start the Stack

```bash
docker compose up -d --build
```

Check container health:

```bash
docker compose ps
```

Verify readiness endpoints:

```bash
curl http://localhost:3000/api/health/ready
curl http://localhost:3000/api/ai/status
```

### Step 5: Bootstrap the Initial Administrator Account

Create the first organization and `org_admin` account via the CLI script inside the `api` container (recommended):

**Linux / macOS:**
```bash
docker compose exec \
  -e MERIDIAN_ADMIN_EMAIL=admin@example.com \
  -e MERIDIAN_ADMIN_PASSWORD='ChangeMe!StrongPass2026' \
  -e MERIDIAN_ADMIN_NAME='Workspace Admin' \
  -e MERIDIAN_ORG_NAME='Acme Proposals' \
  api npm run bootstrap:admin
```

**Windows PowerShell:**
```powershell
docker compose exec `
  -e MERIDIAN_ADMIN_EMAIL=admin@example.com `
  -e MERIDIAN_ADMIN_PASSWORD="ChangeMe!StrongPass2026" `
  -e MERIDIAN_ADMIN_NAME="Workspace Admin" `
  -e MERIDIAN_ORG_NAME="Acme Proposals" `
  api npm run bootstrap:admin
```

Password policy enforced by `src/server/localAuthService.ts`:
- Minimum 12 characters (maximum 128)
- At least one uppercase letter, one lowercase letter, one digit, and one symbol

> **Alternative (local-only convenience)**: If `MERIDIAN_ALLOW_WEB_BOOTSTRAP=true` is set in `.env` and zero users exist in the database, you can complete the one-time setup form in the browser at `http://localhost:3000`. Disable it (`MERIDIAN_ALLOW_WEB_BOOTSTRAP=false`) after initial setup.

### Step 6: Open Meridian

Navigate to `http://localhost:3000` and sign in with the bootstrapped administrator credentials.

---

## Option 2: Manual Local Development (Without Docker for API/Worker)

Use this path when developing features directly on your host with Node.js 22.

1. **Install dependencies**:
   ```bash
   npm install
   ```

2. **Start PostgreSQL 16 with `pgvector`** (either via Docker `postgres` service only or a local PostgreSQL 16 installation with the `pgvector` extension):
   ```bash
   docker compose up -d postgres
   ```

3. **Apply SQL migrations** (if using a standalone PostgreSQL instance instead of Docker's auto-init):
   ```bash
   DATABASE_ADMIN_URL="postgresql://meridian_admin:<admin_pwd>@localhost:5432/meridian_rfp" npm run db:migrate:sql
   ```
   Then configure the non-superuser `meridian_app` role (see [docs/DATABASE.md](DATABASE.md)).

4. **Export required environment variables** (pointing `DATABASE_URL` to `meridian_app` on `localhost:5432` and `OLLAMA_BASE_URL=http://localhost:11434`).

5. **Bootstrap admin** (first time only):
   ```bash
   MERIDIAN_ADMIN_EMAIL=admin@example.com \
   MERIDIAN_ADMIN_PASSWORD='ChangeMe!StrongPass2026' \
   MERIDIAN_ORG_NAME='Acme Proposals' \
   npm run bootstrap:admin
   ```

6. **Run the API server and worker in separate terminals**:
   ```bash
   # Terminal 1: API + Vite dev middleware
   npm run dev

   # Terminal 2: Durable background job worker
   npm run worker
   ```

---

## Inviting Team Members

1. Sign in as an `org_admin` and open the **Team & Governance** tab.
2. Create an invite specifying the colleague's email address, department, and role (`org_admin`, `proposal_manager`, `sme_contributor`, `reviewer`, or `auditor`).
3. Copy the one-time invite token returned upon creation (only the SHA-256 hash is stored in `org_invites`; the plaintext token cannot be viewed again).
4. Share the token securely out-of-band. The invitee selects **Accept Invitation** on the sign-in screen, enters the token, display name, and a password meeting the password policy (`POST /api/auth/register-invite`), and joins the organization immediately.

---

## Stopping and Resetting Local Docker State

Stop containers while preserving PostgreSQL data and uploaded files:
```bash
docker compose down
```

Stop containers **and delete all local database and document volumes** (destructive):
```bash
docker compose down -v
```
