import crypto from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import type { JobRecord, RfpStatus } from '../../types/domain.ts';
import {
  assertDatabaseConfiguredOrTest,
  isPostgresConfigured,
  withSystemTransaction,
  withTenantTransaction,
} from '../db/pool.ts';
import { jobs } from '../db/schema.ts';

export interface ClaimedDurableJob extends JobRecord {
  payloadJson?: Record<string, unknown> | null;
  resultJson?: Record<string, unknown> | null;
}

/**
 * Generates a deterministic, stable idempotency key from organization + content/resource hash
 * + operation + version (NEVER using Date.now()).
 */
export function buildStableIdempotencyKey(params: {
  orgId: string;
  resourceHash: string;
  operation: JobRecord['type'];
  version?: string | number;
}): string {
  const raw = `${params.orgId}::${params.operation}::${params.resourceHash}::v${params.version ?? 1}`;
  return `idem_${crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 32)}`;
}

export function sanitizeJobError(err: unknown): { code: string; message: string } {
  const code =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : 'JOB_EXECUTION_ERROR';
  const rawMessage = err instanceof Error ? err.message : 'Job execution failed.';
  const scrubbed = rawMessage
    .replace(/\b(?!000|666|9\d\d)\d{3}[-\s](?!00)\d{2}[-\s](?!0000)\d{4}\b/g, '[REDACTED_SSN]')
    .replace(/\b(?:MRN|Medical\s+Record\s*(?:No|Number|#))[:\s#-]{1,4}[A-Z0-9-]{5,16}\b/gi, '[REDACTED_MRN]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .slice(0, 280);
  return { code, message: scrubbed };
}

function toIso(d: Date | string | null | undefined): string {
  if (!d) return new Date().toISOString();
  return d instanceof Date ? d.toISOString() : String(d);
}

function mapJobRow(row: typeof jobs.$inferSelect): ClaimedDurableJob {
  return {
    id: row.id,
    orgId: row.organizationId,
    resourceId: row.resourceId ?? undefined,
    type: row.jobType as JobRecord['type'],
    status: row.status as RfpStatus,
    idempotencyKey: row.idempotencyKey,
    progressPct: row.progressPct,
    stageMessage: row.stageMessage,
    attemptCount: row.attemptCount,
    maxAttempts: row.maxAttempts,
    errorCode: row.errorCode ?? undefined,
    errorMessage: row.errorMessage ?? undefined,
    nextRetryAt: row.nextRetryAt ? toIso(row.nextRetryAt) : undefined,
    deadLettered: row.deadLettered,
    payloadJson: (row.payloadJson as Record<string, unknown> | null) ?? null,
    resultJson: (row.resultJson as Record<string, unknown> | null) ?? null,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

/**
 * Durable job queue backed by PostgreSQL (`jobs` table with `FOR UPDATE SKIP LOCKED`
 * via `meridian_claim_next_job` and automatic lease-expiry recovery via
 * `meridian_recover_expired_jobs`). Falls back cleanly to in-memory Maps only when
 * DATABASE_URL is unset (unit tests / zero-DB sandbox).
 */
export class DurableJobQueue {
  private readonly jobsById = new Map<
    string,
    ClaimedDurableJob & { lockedBy?: string; lockedAtMs?: number }
  >();
  private readonly idempotencyIndex = new Map<string, string>();

  enqueue(params: {
    orgId: string;
    type: JobRecord['type'];
    idempotencyKey: string;
    resourceId?: string;
    stageMessage?: string;
    maxAttempts?: number;
    payloadJson?: Record<string, unknown>;
  }): { job: JobRecord; deduplicated: boolean } {
    const compositeKey = `${params.orgId}::${params.idempotencyKey}`;
    const existingId = this.idempotencyIndex.get(compositeKey);
    if (existingId) {
      const existing = this.jobsById.get(existingId);
      if (existing) {
        return { job: this.stripInternal(existing), deduplicated: true };
      }
    }

    const now = new Date().toISOString();
    const job: ClaimedDurableJob = {
      id: `job_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      orgId: params.orgId,
      resourceId: params.resourceId,
      type: params.type,
      status: 'queued',
      idempotencyKey: params.idempotencyKey,
      progressPct: 5,
      stageMessage: params.stageMessage ?? 'Queued for processing',
      attemptCount: 0,
      maxAttempts: params.maxAttempts ?? 3,
      deadLettered: false,
      payloadJson: params.payloadJson ?? null,
      resultJson: null,
      createdAt: now,
      updatedAt: now,
    };

    this.jobsById.set(job.id, job);
    this.idempotencyIndex.set(compositeKey, job.id);

    return { job: this.stripInternal(job), deduplicated: false };
  }

  async enqueueDurable(params: {
    orgId: string;
    type: JobRecord['type'];
    idempotencyKey: string;
    resourceId?: string;
    stageMessage?: string;
    maxAttempts?: number;
    payloadJson?: Record<string, unknown>;
  }): Promise<{ job: JobRecord; deduplicated: boolean }> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('jobs.enqueue');
      return this.enqueue(params);
    }

    return withTenantTransaction(params.orgId, async ({ db }) => {
      const existing = await db
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.organizationId, params.orgId),
            eq(jobs.idempotencyKey, params.idempotencyKey),
          ),
        )
        .limit(1);

      if (existing[0]) {
        return { job: this.stripPublic(mapJobRow(existing[0])), deduplicated: true };
      }

      const id = `job_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
      const now = new Date();
      await db
        .insert(jobs)
        .values({
          id,
          organizationId: params.orgId,
          resourceId: params.resourceId ?? null,
          jobType: params.type,
          status: 'queued',
          idempotencyKey: params.idempotencyKey,
          progressPct: 5,
          stageMessage: params.stageMessage ?? 'Queued for background worker',
          attemptCount: 0,
          maxAttempts: params.maxAttempts ?? 3,
          deadLettered: false,
          payloadJson: params.payloadJson ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing();

      const rows = await db
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.organizationId, params.orgId),
            eq(jobs.idempotencyKey, params.idempotencyKey),
          ),
        )
        .limit(1);

      const persisted = rows[0];
      return {
        job: this.stripPublic(mapJobRow(persisted)),
        deduplicated: persisted.id !== id,
      };
    });
  }

  claimNextQueuedJob(workerId: string, orgId?: string): ClaimedDurableJob | null {
    const nowMs = Date.now();
    for (const [id, job] of this.jobsById.entries()) {
      if (orgId && job.orgId !== orgId) continue;
      if (job.status !== 'queued' || job.deadLettered) continue;
      if (job.lockedBy) continue;
      if (job.nextRetryAt && Date.parse(job.nextRetryAt) > nowMs) continue;

      const claimed = {
        ...job,
        status: 'parsing' as RfpStatus,
        attemptCount: (job.attemptCount ?? 0) + 1,
        progressPct: Math.max(10, job.progressPct),
        stageMessage: `Claimed by worker ${workerId}`,
        lockedBy: workerId,
        lockedAtMs: nowMs,
        updatedAt: new Date(nowMs).toISOString(),
      };
      this.jobsById.set(id, claimed);
      return this.stripInternalWithPayload(claimed);
    }
    return null;
  }

  /**
   * Concurrency-safe atomic claim using PostgreSQL `FOR UPDATE SKIP LOCKED`
   * via `meridian_claim_next_job`. Guarantees no two workers can claim the same job.
   */
  async claimNextQueuedJobDurable(
    workerId: string,
    leaseSeconds = 300,
  ): Promise<ClaimedDurableJob | null> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('jobs.claim');
      return this.claimNextQueuedJob(workerId);
    }

    return withSystemTransaction(async ({ client }) => {
      const res = await client.query<{
        id: string;
        organization_id: string;
        resource_id: string | null;
        job_type: JobRecord['type'];
        status: RfpStatus;
        idempotency_key: string;
        progress_pct: number;
        stage_message: string;
        attempt_count: number;
        max_attempts: number;
        payload_json: Record<string, unknown> | null;
        created_at: Date;
        updated_at: Date;
      }>(`SELECT * FROM meridian_claim_next_job($1, $2)`, [workerId, leaseSeconds]);

      const row = res.rows[0];
      if (!row) return null;
      return {
        id: row.id,
        orgId: row.organization_id,
        resourceId: row.resource_id ?? undefined,
        type: row.job_type,
        status: row.status,
        idempotencyKey: row.idempotency_key,
        progressPct: row.progress_pct,
        stageMessage: row.stage_message,
        attemptCount: row.attempt_count,
        maxAttempts: row.max_attempts,
        deadLettered: false,
        payloadJson: row.payload_json ?? null,
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at),
      };
    });
  }

  async heartbeatLeaseDurable(
    orgId: string,
    jobId: string,
    workerId: string,
    leaseSeconds = 300,
  ): Promise<void> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('jobs.heartbeat');
      const job = this.jobsById.get(jobId);
      if (job && job.orgId === orgId && job.lockedBy === workerId) {
        job.lockedAtMs = Date.now();
      }
      return;
    }

    await withTenantTransaction(orgId, async ({ db }) => {
      await db
        .update(jobs)
        .set({
          leaseExpiresAt: new Date(Date.now() + leaseSeconds * 1000),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(jobs.organizationId, orgId),
            eq(jobs.id, jobId),
            eq(jobs.lockedBy, workerId),
          ),
        );
    });
  }

  recoverInterruptedJobs(leaseTimeoutMs = 0): JobRecord[] {
    const nowMs = Date.now();
    const recovered: JobRecord[] = [];
    for (const [id, job] of this.jobsById.entries()) {
      if ((job.status === 'parsing' || job.status === 'extracting') && job.lockedAtMs !== undefined) {
        if (nowMs - job.lockedAtMs >= leaseTimeoutMs) {
          const attempts = job.attemptCount ?? 1;
          const maxAttempts = job.maxAttempts ?? 3;
          if (attempts >= maxAttempts) {
            const dead = {
              ...job,
              status: 'failed' as RfpStatus,
              deadLettered: true,
              errorCode: 'WORKER_INTERRUPTED_MAX_ATTEMPTS',
              errorMessage: 'Job interrupted across worker restarts and moved to dead-letter state.',
              lockedBy: undefined,
              lockedAtMs: undefined,
              updatedAt: new Date(nowMs).toISOString(),
            };
            this.jobsById.set(id, dead);
            recovered.push(this.stripInternal(dead));
          } else {
            const requeued = {
              ...job,
              status: 'queued' as RfpStatus,
              stageMessage: 'Recovered after worker restart; queued for retry.',
              lockedBy: undefined,
              lockedAtMs: undefined,
              updatedAt: new Date(nowMs).toISOString(),
            };
            this.jobsById.set(id, requeued);
            recovered.push(this.stripInternal(requeued));
          }
        }
      }
    }
    return recovered;
  }

  async recoverInterruptedJobsDurable(): Promise<number> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('jobs.recover');
      return this.recoverInterruptedJobs(0).length;
    }
    return withSystemTransaction(async ({ client }) => {
      const res = await client.query<{ recovered: number }>(
        `SELECT meridian_recover_expired_jobs() AS recovered`,
      );
      return Number(res.rows[0]?.recovered ?? 0);
    });
  }

  retryJob(orgId: string, jobId: string): JobRecord | null {
    const job = this.jobsById.get(jobId);
    if (!job || job.orgId !== orgId) return null;
    if (job.status !== 'failed') return this.stripInternal(job);

    const retried = {
      ...job,
      status: 'queued' as RfpStatus,
      deadLettered: false,
      progressPct: 5,
      stageMessage: 'Manually re-queued by operator.',
      errorCode: undefined,
      errorMessage: undefined,
      nextRetryAt: undefined,
      lockedBy: undefined,
      lockedAtMs: undefined,
      updatedAt: new Date().toISOString(),
    };
    this.jobsById.set(jobId, retried);
    return this.stripInternal(retried);
  }

  async retryJobDurable(orgId: string, jobId: string): Promise<JobRecord | null> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('jobs.retry');
      return this.retryJob(orgId, jobId);
    }
    return withTenantTransaction(orgId, async ({ db }) => {
      const rows = await db
        .select()
        .from(jobs)
        .where(and(eq(jobs.organizationId, orgId), eq(jobs.id, jobId)))
        .limit(1);
      if (!rows[0]) return null;
      if (rows[0].status !== 'failed') return this.stripPublic(mapJobRow(rows[0]));

      const now = new Date();
      await db
        .update(jobs)
        .set({
          status: 'queued',
          deadLettered: false,
          progressPct: 5,
          stageMessage: 'Manually re-queued by operator.',
          errorCode: null,
          errorMessage: null,
          nextRetryAt: null,
          lockedBy: null,
          leaseExpiresAt: null,
          updatedAt: now,
        })
        .where(and(eq(jobs.organizationId, orgId), eq(jobs.id, jobId)));

      const updated = await db
        .select()
        .from(jobs)
        .where(and(eq(jobs.organizationId, orgId), eq(jobs.id, jobId)))
        .limit(1);
      return updated[0] ? this.stripPublic(mapJobRow(updated[0])) : null;
    });
  }

  transition(
    jobId: string,
    status: RfpStatus,
    progressPct: number,
    stageMessage: string,
    errorMessage?: string,
    errorCode?: string,
    resourceId?: string,
    resultJson?: Record<string, unknown>,
  ): JobRecord | null {
    const current = this.jobsById.get(jobId);
    if (!current) return null;
    const isTerminal = status === 'ready' || status === 'failed';
    const updated = {
      ...current,
      resourceId: resourceId ?? current.resourceId,
      status,
      progressPct: Math.max(0, Math.min(100, progressPct)),
      stageMessage,
      errorCode: errorCode ?? (status === 'ready' ? undefined : current.errorCode),
      errorMessage: errorMessage ? sanitizeJobError(new Error(errorMessage)).message : undefined,
      resultJson: resultJson ?? current.resultJson,
      lockedBy: isTerminal ? undefined : current.lockedBy,
      lockedAtMs: isTerminal ? undefined : current.lockedAtMs,
      updatedAt: new Date().toISOString(),
    };
    this.jobsById.set(jobId, updated);
    return this.stripInternal(updated);
  }

  async transitionDurable(params: {
    orgId: string;
    jobId: string;
    status: RfpStatus;
    progressPct: number;
    stageMessage: string;
    errorMessage?: string;
    errorCode?: string;
    resourceId?: string;
    resultJson?: Record<string, unknown>;
  }): Promise<JobRecord | null> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('jobs.transition');
      return this.transition(
        params.jobId,
        params.status,
        params.progressPct,
        params.stageMessage,
        params.errorMessage,
        params.errorCode,
        params.resourceId,
        params.resultJson,
      );
    }

    const isTerminal = params.status === 'ready' || params.status === 'failed';
    const now = new Date();
    const safeErrMsg = params.errorMessage
      ? sanitizeJobError(new Error(params.errorMessage)).message
      : null;

    return withTenantTransaction(params.orgId, async ({ db }) => {
      await db
        .update(jobs)
        .set({
          ...(params.resourceId ? { resourceId: params.resourceId } : {}),
          status: params.status,
          progressPct: Math.max(0, Math.min(100, params.progressPct)),
          stageMessage: params.stageMessage,
          errorCode: params.status === 'ready' ? null : (params.errorCode ?? null),
          errorMessage: params.status === 'ready' ? null : safeErrMsg,
          ...(params.resultJson ? { resultJson: params.resultJson } : {}),
          ...(isTerminal
            ? { lockedBy: null, leaseExpiresAt: null, completedAt: now }
            : {}),
          updatedAt: now,
        })
        .where(and(eq(jobs.organizationId, params.orgId), eq(jobs.id, params.jobId)));

      const rows = await db
        .select()
        .from(jobs)
        .where(and(eq(jobs.organizationId, params.orgId), eq(jobs.id, params.jobId)))
        .limit(1);
      return rows[0] ? this.stripPublic(mapJobRow(rows[0])) : null;
    });
  }

  /**
   * Records a worker execution failure, scheduling exponential backoff retry when attempts remain
   * or dead-lettering when non-retryable or maxAttempts reached.
   */
  async failOrRetryJobDurable(params: {
    orgId: string;
    jobId: string;
    err: unknown;
    retryable?: boolean;
    attemptCount: number;
    maxAttempts: number;
  }): Promise<JobRecord | null> {
    const safeErr = sanitizeJobError(params.err);
    const shouldRetry = Boolean(params.retryable) && params.attemptCount < params.maxAttempts;
    const backoffMs = Math.min(60_000, 2000 * Math.pow(2, Math.max(0, params.attemptCount - 1)));
    const nextRetryAt = new Date(Date.now() + backoffMs);

    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('jobs.failOrRetry');
      const current = this.jobsById.get(params.jobId);
      if (!current || current.orgId !== params.orgId) return null;
      const updated = shouldRetry
        ? {
            ...current,
            status: 'queued' as RfpStatus,
            progressPct: 10,
            stageMessage: `Transient failure (${safeErr.code}); scheduled retry ${params.attemptCount}/${params.maxAttempts}.`,
            errorCode: safeErr.code,
            errorMessage: safeErr.message,
            nextRetryAt: nextRetryAt.toISOString(),
            lockedBy: undefined,
            lockedAtMs: undefined,
            updatedAt: new Date().toISOString(),
          }
        : {
            ...current,
            status: 'failed' as RfpStatus,
            progressPct: 100,
            stageMessage: 'Job failed permanently (dead-lettered).',
            errorCode: safeErr.code,
            errorMessage: safeErr.message,
            deadLettered: true,
            lockedBy: undefined,
            lockedAtMs: undefined,
            updatedAt: new Date().toISOString(),
          };
      this.jobsById.set(params.jobId, updated);
      return this.stripInternal(updated);
    }

    return withTenantTransaction(params.orgId, async ({ db }) => {
      const now = new Date();
      await db
        .update(jobs)
        .set(
          shouldRetry
            ? {
                status: 'queued',
                progressPct: 10,
                stageMessage: `Transient failure (${safeErr.code}); scheduled retry ${params.attemptCount}/${params.maxAttempts}.`,
                errorCode: safeErr.code,
                errorMessage: safeErr.message,
                nextRetryAt,
                lockedBy: null,
                leaseExpiresAt: null,
                updatedAt: now,
              }
            : {
                status: 'failed',
                progressPct: 100,
                stageMessage: 'Job failed permanently (dead-lettered).',
                errorCode: safeErr.code,
                errorMessage: safeErr.message,
                deadLettered: true,
                lockedBy: null,
                leaseExpiresAt: null,
                completedAt: now,
                updatedAt: now,
              },
        )
        .where(and(eq(jobs.organizationId, params.orgId), eq(jobs.id, params.jobId)));

      const rows = await db
        .select()
        .from(jobs)
        .where(and(eq(jobs.organizationId, params.orgId), eq(jobs.id, params.jobId)))
        .limit(1);
      return rows[0] ? this.stripPublic(mapJobRow(rows[0])) : null;
    });
  }

  get(orgId: string, jobId: string): JobRecord | null {
    const job = this.jobsById.get(jobId);
    if (!job || job.orgId !== orgId) return null;
    return this.stripInternal(job);
  }

  async getDurable(orgId: string, jobId: string): Promise<JobRecord | null> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('jobs.get');
      return this.get(orgId, jobId);
    }
    return withTenantTransaction(orgId, async ({ db }) => {
      const rows = await db
        .select()
        .from(jobs)
        .where(and(eq(jobs.organizationId, orgId), eq(jobs.id, jobId)))
        .limit(1);
      return rows[0] ? this.stripPublic(mapJobRow(rows[0])) : null;
    });
  }

  listByOrg(orgId: string): JobRecord[] {
    return Array.from(this.jobsById.values())
      .filter((j) => j.orgId === orgId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((j) => this.stripInternal(j));
  }

  async listByOrgDurable(orgId: string, limit = 100): Promise<JobRecord[]> {
    if (!isPostgresConfigured()) {
      assertDatabaseConfiguredOrTest('jobs.list');
      return this.listByOrg(orgId).slice(0, limit);
    }
    return withTenantTransaction(orgId, async ({ db }) => {
      const rows = await db
        .select()
        .from(jobs)
        .where(eq(jobs.organizationId, orgId))
        .orderBy(desc(jobs.createdAt))
        .limit(Math.max(1, Math.min(200, limit)));
      return rows.map((r) => this.stripPublic(mapJobRow(r)));
    });
  }

  async runWithRetries<T>(
    jobId: string,
    fn: () => Promise<T>,
    maxAttempts = 3,
    baseDelayMs = 200,
  ): Promise<T> {
    let lastError: unknown;
    const job = this.jobsById.get(jobId);
    const effectiveMax = Math.max(1, maxAttempts || job?.maxAttempts || 3);

    for (let attempt = 1; attempt <= effectiveMax; attempt++) {
      const current = this.jobsById.get(jobId);
      if (current) {
        this.jobsById.set(jobId, {
          ...current,
          attemptCount: attempt,
          maxAttempts: effectiveMax,
          lockedBy: current.lockedBy || 'in_process_worker',
          lockedAtMs: Date.now(),
          updatedAt: new Date().toISOString(),
        });
      }

      try {
        return await fn();
      } catch (err) {
        lastError = err;
        const safeErr = sanitizeJobError(err);
        if (attempt < effectiveMax) {
          const backoffMs = baseDelayMs * attempt;
          const nextRetryAt = new Date(Date.now() + backoffMs).toISOString();
          const cur = this.jobsById.get(jobId);
          if (cur) {
            this.jobsById.set(jobId, {
              ...cur,
              status: 'parsing',
              progressPct: 20,
              stageMessage: `Transient failure (${safeErr.code}) on attempt ${attempt}/${effectiveMax}; retrying...`,
              errorCode: safeErr.code,
              nextRetryAt,
              updatedAt: new Date().toISOString(),
            });
          }
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
        }
      }
    }

    const safeErr = sanitizeJobError(lastError);
    const failedCurrent = this.jobsById.get(jobId);
    if (failedCurrent) {
      this.jobsById.set(jobId, {
        ...failedCurrent,
        status: 'failed',
        progressPct: 100,
        stageMessage: 'Job failed after maximum retry attempts (dead-lettered)',
        errorCode: safeErr.code,
        errorMessage: safeErr.message,
        deadLettered: true,
        lockedBy: undefined,
        lockedAtMs: undefined,
        updatedAt: new Date().toISOString(),
      });
    }
    throw lastError;
  }

  private stripInternal(
    job: ClaimedDurableJob & { lockedBy?: string; lockedAtMs?: number },
  ): JobRecord {
    const { lockedBy: _lb, lockedAtMs: _la, payloadJson: _p, resultJson: _r, ...publicJob } = job;
    return { ...publicJob };
  }

  private stripInternalWithPayload(
    job: ClaimedDurableJob & { lockedBy?: string; lockedAtMs?: number },
  ): ClaimedDurableJob {
    const { lockedBy: _lb, lockedAtMs: _la, ...publicJob } = job;
    return { ...publicJob };
  }

  private stripPublic(job: ClaimedDurableJob): JobRecord {
    const { payloadJson: _p, resultJson: _r, ...publicJob } = job;
    return publicJob;
  }

  resetForTesting(): void {
    this.jobsById.clear();
    this.idempotencyIndex.clear();
  }
}

export const durableJobQueue = new DurableJobQueue();
