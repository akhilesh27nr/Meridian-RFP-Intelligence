import { Pool, type PoolClient } from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { getServerConfig, isInMemoryTestStoreAllowed, type RuntimeProfile } from '../config.ts';
import { logStructured, metrics } from '../observability.ts';
import * as schema from './schema.ts';

let pool: Pool | null = null;
let initializedUrl: string | undefined;

export class DatabaseUnavailableError extends Error {
  public readonly code = 'SERVICE_UNAVAILABLE';
  public readonly statusCode = 503;
  public readonly runtimeProfile: RuntimeProfile;
  public readonly unavailableServices: string[];
  public readonly localSetupCommand = 'cp deploy/docker.env.example .env && docker compose up -d --build';

  constructor(operation?: string) {
    const cfg = getServerConfig();
    const prefix = operation ? `Cannot execute "${operation}": ` : '';
    super(
      `${prefix}PostgreSQL 16 + pgvector is not configured in this environment (${cfg.runtimeProfile}). Meridian does not silently fall back to in-memory persistence or bypass authentication. Run locally with Docker Compose to enable persistent database, authentication, storage, and background worker services.`,
    );
    this.name = 'DatabaseUnavailableError';
    this.runtimeProfile = cfg.runtimeProfile;
    this.unavailableServices = ['postgresql', 'local_auth', 'background_worker', 'persistent_storage'];
  }
}

export function isPostgresConfigured(): boolean {
  const url = process.env.DATABASE_URL?.trim();
  return Boolean(url && /^postgres(?:ql)?:\/\//i.test(url));
}

/**
 * Enforces fail-closed persistence discipline:
 * Never permits silent in-memory Map fallbacks in live preview or self-hosted runtimes.
 * In-memory test doubles are strictly isolated to `NODE_ENV=test` / `MERIDIAN_RUNTIME_PROFILE=test`.
 */
export function assertDatabaseConfiguredOrTest(operation?: string): void {
  if (isPostgresConfigured()) return;
  if (isInMemoryTestStoreAllowed()) return;
  throw new DatabaseUnavailableError(operation);
}

function shouldUseSsl(url: string, explicitSslMode: 'auto' | 'require' | 'disable'): boolean {
  if (explicitSslMode === 'disable' || url.includes('sslmode=disable')) {
    return false;
  }
  if (
    explicitSslMode === 'require' ||
    url.includes('sslmode=require') ||
    url.includes('sslmode=verify-full') ||
    url.includes('sslmode=verify-ca')
  ) {
    return true;
  }
  return false;
}

export function getDatabasePool(): Pool {
  const cfg = getServerConfig();
  if (!cfg.database.url) {
    throw new Error('DATABASE_URL is not configured for PostgreSQL persistence.');
  }
  if (pool && initializedUrl === cfg.database.url) {
    return pool;
  }

  const useSsl = shouldUseSsl(cfg.database.url, cfg.database.sslMode);

  pool = new Pool({
    connectionString: cfg.database.url,
    max: cfg.database.maxConnections,
    idleTimeoutMillis: cfg.database.idleTimeoutMs,
    connectionTimeoutMillis: cfg.database.connectionTimeoutMs,
    ssl: useSsl ? { rejectUnauthorized: cfg.database.sslRejectUnauthorized } : undefined,
  });
  initializedUrl = cfg.database.url;

  pool.on('error', (err) => {
    metrics.inc('dbErrorsTotal');
    logStructured('error', {
      operation: 'db.pool_error',
      errorCode: 'DB_POOL_ERROR',
      detail: err.message,
    });
  });

  return pool;
}

/**
 * Executes a callback inside a PostgreSQL transaction with transaction-local
 * `SET LOCAL app.current_org_id` so Row-Level Security (FORCE ROW LEVEL SECURITY)
 * is guaranteed never to leak across pooled connections.
 */
export async function withTenantTransaction<T>(
  orgId: string,
  fn: (ctx: { client: PoolClient; db: NodePgDatabase<typeof schema> }) => Promise<T>,
): Promise<T> {
  if (!orgId || !/^[a-zA-Z0-9_-]{2,128}$/.test(orgId)) {
    throw new Error('Invalid organization ID for tenant transaction.');
  }

  const p = getDatabasePool();
  const client = await p.connect();
  const start = Date.now();
  metrics.inc('dbQueriesTotal');

  try {
    await client.query('BEGIN');
    // set_config(..., true) applies strictly to the current transaction (SET LOCAL)
    await client.query("SELECT set_config('app.current_org_id', $1, true)", [orgId]);
    const db = drizzle(client, { schema });
    const result = await fn({ client, db });
    await client.query('COMMIT');
    metrics.observeDuration('db.tenant_tx', Date.now() - start);
    return result;
  } catch (err) {
    metrics.inc('dbErrorsTotal');
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors on broken connections
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Executes a transaction strictly for non-tenant system tables (`users`, `auth_sessions`)
 * or controlled SECURITY DEFINER helpers (`meridian_lookup_user_memberships`,
 * `meridian_lookup_invite_by_token_hash`, `meridian_claim_next_job`, `meridian_recover_expired_jobs`).
 * Clears `app.current_org_id` to '' so RLS-protected tenant tables remain fail-closed.
 */
export async function withSystemTransaction<T>(
  fn: (ctx: { client: PoolClient; db: NodePgDatabase<typeof schema> }) => Promise<T>,
): Promise<T> {
  const p = getDatabasePool();
  const client = await p.connect();
  const start = Date.now();
  metrics.inc('dbQueriesTotal');

  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.current_org_id', '', true)");
    const db = drizzle(client, { schema });
    const result = await fn({ client, db });
    await client.query('COMMIT');
    metrics.observeDuration('db.system_tx', Date.now() - start);
    return result;
  } catch (err) {
    metrics.inc('dbErrorsTotal');
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback errors
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function checkDatabaseReadiness(): Promise<{
  ok: boolean;
  mode: 'postgres' | 'unavailable' | 'test_memory';
  latencyMs?: number;
  reason?: string;
}> {
  if (!isPostgresConfigured()) {
    if (isInMemoryTestStoreAllowed()) {
      return { ok: true, mode: 'test_memory' };
    }
    return {
      ok: false,
      mode: 'unavailable',
      reason:
        'DATABASE_URL is not configured. PostgreSQL 16 + pgvector is unavailable in this runtime; Meridian does not fall back to in-memory storage.',
    };
  }

  const start = Date.now();
  try {
    const p = getDatabasePool();
    await p.query('SELECT 1');
    return { ok: true, mode: 'postgres', latencyMs: Date.now() - start };
  } catch (err) {
    metrics.inc('dbErrorsTotal');
    return {
      ok: false,
      mode: 'postgres',
      latencyMs: Date.now() - start,
      reason: err instanceof Error ? err.message : 'Unable to connect to PostgreSQL.',
    };
  }
}

export function getPoolStats(): {
  configured: boolean;
  totalCount: number;
  idleCount: number;
  waitingCount: number;
} {
  if (!pool) {
    return { configured: isPostgresConfigured(), totalCount: 0, idleCount: 0, waitingCount: 0 };
  }
  return {
    configured: true,
    totalCount: pool.totalCount,
    idleCount: pool.idleCount,
    waitingCount: pool.waitingCount,
  };
}

export async function closeDatabasePool(): Promise<void> {
  if (pool) {
    const closing = pool;
    pool = null;
    initializedUrl = undefined;
    await closing.end();
  }
}
