# Contributing to Meridian RFP Intelligence

Thank you for your interest in contributing to Meridian RFP Intelligence. This guide outlines how to set up a local development environment, run verification checks, and submit pull requests.

## Scope & Engineering Principles

Meridian is a self-hosted enterprise RFP analysis, knowledge retrieval, grounded drafting, and bid governance application. Contributions should adhere to these core principles:

1. **Tenant Isolation First**: All tenant-scoped database reads and writes must execute inside `withTenantTransaction(orgId, ...)` so PostgreSQL `FORCE ROW LEVEL SECURITY` (`app.current_org_id`) is enforced at the database layer as well as in Express RBAC middleware.
2. **Fail-Closed Security Boundaries**: Document parsing and PHI/prompt-injection screening must complete *before* persistent storage writes or AI model calls. Never bypass `enforceSecurityPolicyOnSections` or weaken fail-closed defaults.
3. **No Silent Fallbacks in Runtime**: Non-test runtimes must never silently fall back from PostgreSQL to in-memory Maps or from local Ollama to external cloud endpoints.
4. **Evidence-Based Claims**: Keep documentation strictly aligned with implemented behavior and verified test results. Do not claim compliance certifications or unmeasured throughput numbers.

## Prerequisites

- **Node.js 22+** and **npm 10+**
- **Docker** and **Docker Compose v2** (for local PostgreSQL 16 + `pgvector` and full-stack verification)
- **Ollama** (optional for unit tests; required for end-to-end local AI workflows)

## Local Development Setup

1. Clone the repository and install dependencies:

   ```bash
   git clone <repository-url>
   cd meridian-rfp-intelligence
   npm install
   ```

2. Run the automated test suite and typechecker (no external database or Ollama instance required):

   ```bash
   npm test
   npm run lint
   npm run build
   ```

3. For full local end-to-end testing with PostgreSQL 16 (`pgvector`), Docker Compose, and Ollama, follow [docs/INSTALLATION.md](docs/INSTALLATION.md).

## Project Layout

```text
├── server.ts                       # Express API + static frontend entrypoint
├── worker.ts                       # Durable PostgreSQL background job worker
├── db/
│   ├── migrations/                 # Numbered SQL migrations (001, 002, 003)
│   ├── init/                       # Docker Postgres init script for meridian_app role
│   └── tests/                      # PostgreSQL RLS & audit immutability SQL verification
├── deploy/                         # Dockerfiles and environment templates
├── docs/                           # Architecture, installation, security, testing & ops docs
├── scripts/                        # CLI scripts (migrate, bootstrapAdmin, runTests, loadTestLocal)
└── src/
    ├── App.tsx                     # React workspace shell & view routing
    ├── components/                 # Workspace UI modules
    ├── lib/                        # Pure client/shared engines (chunking, RRF, workflow gate)
    ├── services/                   # Frontend API client
    ├── types/                      # Shared domain TypeScript interfaces
    └── server/                     # Express routes, auth, RBAC, parsers, scanners, providers, repo
```

## Coding & Database Conventions

- **TypeScript**: Strict typing across frontend and backend (`npm run lint` runs `tsc --noEmit`). Avoid `z.any()` on API request schemas; validate all inputs with Zod.
- **SQL Migrations**: Never modify previously merged migration files (`001`–`003`) in place for production deployments; add a new numbered migration (`004_*.sql`) and keep `src/server/db/schema.ts` in sync.
- **RLS & Audit Safety**: Any new tenant-scoped table must include `organization_id`, enable `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`, define a fail-closed `tenant_isolation` policy, and grant appropriate privileges to `meridian_app`.
- **Line Endings**: Repository line endings are normalized to LF via `.gitattributes` (important for shell scripts mounted into Docker containers on Windows).

## Pull Request Checklist

Before opening a pull request, verify:

- [ ] `npm test` passes (all suites in `src/lib/` and `src/server/`).
- [ ] `npm run lint` completes with zero TypeScript errors.
- [ ] `npm run build` produces a clean Vite production bundle.
- [ ] If SQL migrations or RLS policies were modified, run `db/tests/verify_rls_and_immutability.sql` against PostgreSQL 16 + `pgvector`.
- [ ] No `.env` files, real passwords, API keys, or tenant data are staged in the diff.
- [ ] Relevant files in `README.md`, `SECURITY.md`, or `docs/` are updated if behavior, routes, or environment variables changed.

## Reporting Security Issues

Do **not** open a public GitHub issue for security vulnerabilities. Follow the private reporting process described in [SECURITY.md](SECURITY.md).
