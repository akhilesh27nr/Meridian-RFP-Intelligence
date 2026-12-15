import crypto from 'node:crypto';
import { asc, desc, eq } from 'drizzle-orm';
import type { AuditLog } from '../../types/domain.ts';
import {
  assertDatabaseConfiguredOrTest,
  isPostgresConfigured,
  withTenantTransaction,
} from '../db/pool.ts';
import { auditLogs } from '../db/schema.ts';

const GENESIS_HASH = '0'.repeat(64);

/**
 * Scrubs accidental PHI patterns or bearer tokens before persisting audit summaries.
 */
function sanitizeAuditSummary(summary: string): string {
  return summary
    .replace(/\b(?!000|666|9\d\d)\d{3}[-\s](?!00)\d{2}[-\s](?!0000)\d{4}\b/g, '[REDACTED_SSN]')
    .replace(/\b(?:MRN|Medical\s+Record\s*(?:No|Number|#))[:\s#-]{1,4}[A-Z0-9-]{5,16}\b/gi, '[REDACTED_MRN]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .slice(0, 500);
}

/**
 * Computes the deterministic SHA-256 chain hash for an audit event.
 * Any modification, reordering, or deletion breaks verification of subsequent hashes.
 */
export function computeAuditEntryHash(entry: Omit<AuditLog, 'entryHash'>): string {
  const canonical = JSON.stringify({
    id: entry.id,
    orgId: entry.orgId,
    actorUid: entry.actorUid,
    actorEmail: entry.actorEmail,
    action: entry.action,
    resourceType: entry.resourceType,
    resourceId: entry.resourceId,
    summary: entry.summary,
    prevHash: entry.prevHash || GENESIS_HASH,
    createdAt: entry.createdAt,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export interface AuditChainVerificationResult {
  valid: boolean;
  checkedCount: number;
  brokenAtId?: string;
  reason?: string;
  verifiedAt: string;
}

/**
 * Verifies an ordered (oldest-to-newest) list of organization audit logs for cryptographic integrity,
 * detecting tampered payloads, missing hashes, and reordered or deleted rows.
 */
export function verifyAuditChain(orderedOldestFirst: AuditLog[]): AuditChainVerificationResult {
  const verifiedAt = new Date().toISOString();
  let expectedPrev = GENESIS_HASH;
  let lastTimestampMs = 0;

  for (const log of orderedOldestFirst) {
    if (!log.entryHash || !log.prevHash) {
      return {
        valid: false,
        checkedCount: orderedOldestFirst.length,
        brokenAtId: log.id,
        reason: 'Audit entry missing hash-chain fields.',
        verifiedAt,
      };
    }
    if (log.prevHash !== expectedPrev) {
      return {
        valid: false,
        checkedCount: orderedOldestFirst.length,
        brokenAtId: log.id,
        reason: `Broken prevHash link at entry ${log.id} (possible deletion or reordering).`,
        verifiedAt,
      };
    }
    const tsMs = Date.parse(log.createdAt);
    if (Number.isFinite(tsMs) && lastTimestampMs > 0 && tsMs + 1000 < lastTimestampMs) {
      return {
        valid: false,
        checkedCount: orderedOldestFirst.length,
        brokenAtId: log.id,
        reason: `Non-monotonic timestamp ordering detected at entry ${log.id}.`,
        verifiedAt,
      };
    }
    if (Number.isFinite(tsMs)) lastTimestampMs = tsMs;

    const recomputed = computeAuditEntryHash({
      id: log.id,
      orgId: log.orgId,
      actorUid: log.actorUid,
      actorEmail: log.actorEmail,
      action: log.action,
      resourceType: log.resourceType,
      resourceId: log.resourceId,
      summary: log.summary,
      prevHash: log.prevHash,
      createdAt: log.createdAt,
    });
    if (recomputed !== log.entryHash) {
      return {
        valid: false,
        checkedCount: orderedOldestFirst.length,
        brokenAtId: log.id,
        reason: `Tampered payload detected at entry ${log.id}.`,
        verifiedAt,
      };
    }
    expectedPrev = log.entryHash;
  }

  return { valid: true, checkedCount: orderedOldestFirst.length, verifiedAt };
}

function mapAuditRow(row: typeof auditLogs.$inferSelect): AuditLog {
  return {
    id: row.id,
    orgId: row.organizationId,
    actorUid: row.actorUid,
    actorEmail: row.actorEmail,
    action: row.action,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    summary: row.summary,
    prevHash: row.prevHash,
    entryHash: row.entryHash,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
  };
}

/**
 * Append-only per-organization server audit log ledger with SHA-256 hash chaining.
 * Persists and reads directly from PostgreSQL `audit_logs` inside a serialized per-org
 * advisory-locked transaction whenever PostgreSQL is configured.
 */
export class ServerAuditLedger {
  private readonly logsByOrg = new Map<string, AuditLog[]>();

  append(params: {
    orgId: string;
    actorUid: string;
    actorEmail: string;
    action: string;
    resourceType: string;
    resourceId: string;
    summary: string;
  }): AuditLog {
    const existing = this.logsByOrg.get(params.orgId) ?? [];
    const prevHash =
      existing.length > 0 ? existing[existing.length - 1].entryHash || GENESIS_HASH : GENESIS_HASH;
    const createdAt = new Date().toISOString();
    const id = `audit_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

    const base: Omit<AuditLog, 'entryHash'> = {
      id,
      orgId: params.orgId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: params.action.slice(0, 80),
      resourceType: params.resourceType.slice(0, 60),
      resourceId: params.resourceId.slice(0, 128),
      summary: sanitizeAuditSummary(params.summary),
      prevHash,
      createdAt,
    };

    const entry: AuditLog = {
      ...base,
      entryHash: computeAuditEntryHash(base),
    };

    existing.push(entry);
    this.logsByOrg.set(params.orgId, existing);

    if (isPostgresConfigured()) {
      void this.appendDurable(params).catch((err) => {
        console.error('[audit] Failed to persist audit entry to PostgreSQL:', err instanceof Error ? err.message : err);
      });
    }
    return entry;
  }

  async appendDurable(params: {
    orgId: string;
    actorUid: string;
    actorEmail: string;
    action: string;
    resourceType: string;
    resourceId: string;
    summary: string;
  }): Promise<AuditLog> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('audit.append');
      return this.append(params);
    }

    return withTenantTransaction(params.orgId, async ({ client, db }) => {
      await client.query('SELECT meridian_lock_org_audit_chain($1)', [params.orgId]);
      const latest = await db
        .select({ entryHash: auditLogs.entryHash })
        .from(auditLogs)
        .where(eq(auditLogs.organizationId, params.orgId))
        .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
        .limit(1);

      const prevHash = latest[0]?.entryHash || GENESIS_HASH;
      const createdAt = new Date().toISOString();
      const id = `audit_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
      const base: Omit<AuditLog, 'entryHash'> = {
        id,
        orgId: params.orgId,
        actorUid: params.actorUid,
        actorEmail: params.actorEmail,
        action: params.action.slice(0, 80),
        resourceType: params.resourceType.slice(0, 60),
        resourceId: params.resourceId.slice(0, 128),
        summary: sanitizeAuditSummary(params.summary),
        prevHash,
        createdAt,
      };
      const entry: AuditLog = { ...base, entryHash: computeAuditEntryHash(base) };

      await db.insert(auditLogs).values({
        id: entry.id,
        organizationId: entry.orgId,
        actorUid: entry.actorUid,
        actorEmail: entry.actorEmail,
        action: entry.action,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId,
        summary: entry.summary,
        prevHash: entry.prevHash || GENESIS_HASH,
        entryHash: entry.entryHash || '',
        createdAt: new Date(entry.createdAt),
      });

      return entry;
    });
  }

  listNewestFirst(orgId: string, limit = 100): AuditLog[] {
    const list = this.logsByOrg.get(orgId) ?? [];
    return [...list].reverse().slice(0, Math.max(1, Math.min(500, limit)));
  }

  async listNewestFirstDurable(orgId: string, limit = 100): Promise<AuditLog[]> {
    const safeLimit = Math.max(1, Math.min(500, limit));
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('audit.list');
      return this.listNewestFirst(orgId, safeLimit);
    }

    return withTenantTransaction(orgId, async ({ db }) => {
      const rows = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.organizationId, orgId))
        .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
        .limit(safeLimit);
      return rows.map(mapAuditRow);
    });
  }

  verify(orgId: string): AuditChainVerificationResult {
    const list = this.logsByOrg.get(orgId) ?? [];
    return verifyAuditChain(list);
  }

  async verifyDurable(orgId: string): Promise<AuditChainVerificationResult> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('audit.verify');
      return this.verify(orgId);
    }

    const ordered = await withTenantTransaction(orgId, async ({ db }) => {
      const rows = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.organizationId, orgId))
        .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id));
      return rows.map(mapAuditRow);
    });
    return verifyAuditChain(ordered);
  }

  exportSnapshotForTesting(): string {
    return JSON.stringify(Array.from(this.logsByOrg.entries()));
  }

  importSnapshotForTesting(raw: string): void {
    this.logsByOrg.clear();
    const entries = JSON.parse(raw) as Array<[string, AuditLog[]]>;
    for (const [orgId, logs] of entries) {
      this.logsByOrg.set(orgId, logs);
    }
  }

  resetForTesting(): void {
    this.logsByOrg.clear();
  }
}

export const serverAuditLedger = new ServerAuditLedger();
