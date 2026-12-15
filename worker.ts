import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { KbDocType, PhiPolicyMode } from './src/types/domain.ts';
import { validateStartupConfig } from './src/server/config.ts';
import { checkDatabaseReadiness, closeDatabasePool } from './src/server/db/pool.ts';
import { DocumentParseError } from './src/server/documentParser.ts';
import { executeKbIngestion, executeRfpIngestion } from './src/server/ingestionProcessor.ts';
import { logStructured } from './src/server/observability.ts';
import { durableJobQueue, type ClaimedDurableJob } from './src/server/providers/jobQueue.ts';
import { ProviderError } from './src/server/providers/types.ts';
import { PhiPolicyBlockedError, PhiScanIncompleteError } from './src/server/securityScanner.ts';

const WORKER_ID = `worker_${os.hostname().replace(/[^a-zA-Z0-9_-]/g, '')}_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;

function isSafeStagingPath(stagedPath: string, storageBaseDir: string): boolean {
  const stagingRoot = path.resolve(storageBaseDir, '.staging');
  const resolved = path.resolve(stagedPath);
  return resolved.startsWith(`${stagingRoot}${path.sep}`);
}

async function safeUnlink(filePath: string | undefined, storageBaseDir: string): Promise<void> {
  if (!filePath || !isSafeStagingPath(filePath, storageBaseDir)) return;
  await fs.unlink(filePath).catch(() => undefined);
}

function isRetryableError(err: unknown): boolean {
  if (
    err instanceof PhiPolicyBlockedError ||
    err instanceof PhiScanIncompleteError ||
    err instanceof DocumentParseError
  ) {
    return false;
  }
  if (err instanceof ProviderError) {
    return err.retryable;
  }
  return true;
}

async function processJob(
  job: ClaimedDurableJob,
  storageBaseDir: string,
  leaseSeconds: number,
): Promise<void> {
  const payload = (job.payloadJson ?? {}) as Record<string, unknown>;
  const stagedFilePath = typeof payload.stagedFilePath === 'string' ? payload.stagedFilePath : undefined;

  // Periodic lease heartbeat so long local Ollama extraction jobs do not expire while actively running
  const heartbeatIntervalMs = Math.max(15_000, Math.floor((leaseSeconds * 1000) / 3));
  const heartbeat = setInterval(() => {
    void durableJobQueue
      .heartbeatLeaseDurable(job.orgId, job.id, WORKER_ID, leaseSeconds)
      .catch(() => undefined);
  }, heartbeatIntervalMs);
  heartbeat.unref();

  try {
    if (!stagedFilePath || !isSafeStagingPath(stagedFilePath, storageBaseDir)) {
      throw new DocumentParseError(
        'Staged upload file is missing or outside the confined staging directory.',
        'STAGED_FILE_MISSING',
        422,
      );
    }

    const buffer = await fs.readFile(stagedFilePath);
    const fileName = typeof payload.fileName === 'string' ? payload.fileName : 'document.txt';
    const contentType =
      typeof payload.contentType === 'string' ? payload.contentType : 'application/octet-stream';
    const actorUid = typeof payload.actorUid === 'string' ? payload.actorUid : 'system_worker';
    const actorEmail =
      typeof payload.actorEmail === 'string' ? payload.actorEmail : 'worker@meridian.local';

    if (job.type === 'rfp_ingest') {
      await executeRfpIngestion({
        orgId: job.orgId,
        actorUid,
        actorEmail,
        fileName,
        contentType,
        buffer,
        overrideTitle: typeof payload.title === 'string' ? payload.title : undefined,
        requestedPhiPolicy:
          typeof payload.phiPolicy === 'string' ? (payload.phiPolicy as PhiPolicyMode) : undefined,
        requestedModel:
          typeof payload.preferredModel === 'string' ? payload.preferredModel : undefined,
        existingJobId: job.id,
      });
      await safeUnlink(stagedFilePath, storageBaseDir);
      return;
    }

    if (job.type === 'kb_index') {
      await executeKbIngestion({
        orgId: job.orgId,
        actorUid,
        actorEmail,
        fileName,
        contentType,
        buffer,
        existingDocId: typeof payload.existingDocId === 'string' ? payload.existingDocId : undefined,
        existingHashes: Array.isArray(payload.existingHashes)
          ? payload.existingHashes.map((h) => String(h))
          : undefined,
        title: typeof payload.title === 'string' ? payload.title : undefined,
        docType: typeof payload.docType === 'string' ? (payload.docType as KbDocType) : undefined,
        department: typeof payload.department === 'string' ? payload.department : undefined,
        effectiveDate: typeof payload.effectiveDate === 'string' ? payload.effectiveDate : undefined,
        expiryDate: typeof payload.expiryDate === 'string' ? payload.expiryDate : undefined,
        tags: Array.isArray(payload.tags) ? payload.tags.map((t) => String(t)) : undefined,
        changeSummary: typeof payload.changeSummary === 'string' ? payload.changeSummary : undefined,
        existingJobId: job.id,
      });
      await safeUnlink(stagedFilePath, storageBaseDir);
      return;
    }

    throw new Error(`Unsupported job type: ${job.type}`);
  } catch (err) {
    const retryable = isRetryableError(err);
    const updated = await durableJobQueue.failOrRetryJobDurable({
      orgId: job.orgId,
      jobId: job.id,
      err,
      retryable,
      attemptCount: job.attemptCount ?? 1,
      maxAttempts: job.maxAttempts ?? 3,
    });
    logStructured('warn', {
      orgId: job.orgId,
      operation: 'worker.job_failed',
      errorCode: updated?.errorCode ?? 'JOB_FAILED',
      detail: `Job ${job.id} (${job.type}) attempt ${job.attemptCount}/${job.maxAttempts} -> status=${updated?.status ?? 'failed'} deadLettered=${Boolean(updated?.deadLettered)}`,
    });
    // Clean up staged upload file once permanently failed/dead-lettered
    if (!updated || updated.deadLettered || updated.status === 'failed') {
      await safeUnlink(stagedFilePath, storageBaseDir);
    }
  } finally {
    clearInterval(heartbeat);
  }
}

async function startWorker(): Promise<void> {
  const cfg = validateStartupConfig();
  const dbCheck = await checkDatabaseReadiness();
  if (!dbCheck.ok) {
    logStructured('error', {
      operation: 'worker.startup',
      errorCode: 'DATABASE_UNAVAILABLE',
      detail: 'Background worker requires a reachable PostgreSQL database.',
    });
    process.exit(1);
  }

  const recoveredInitial = await durableJobQueue.recoverInterruptedJobsDurable();
  if (recoveredInitial > 0) {
    logStructured('warn', {
      operation: 'worker.lease_recovery',
      count: recoveredInitial,
      detail: `Recovered ${recoveredInitial} expired job lease(s) on worker startup.`,
    });
  }

  logStructured('info', {
    operation: 'worker.started',
    detail: `Meridian durable worker ${WORKER_ID} online (concurrency=${cfg.worker.concurrency}, pollMs=${cfg.worker.pollMs}, leaseSec=${cfg.worker.leaseSeconds}, ai=${cfg.aiProvider}, db=${cfg.persistenceProvider})`,
  });

  let shuttingDown = false;
  const activePromises = new Set<Promise<void>>();

  const recoveryTimer = setInterval(() => {
    if (shuttingDown) return;
    void durableJobQueue
      .recoverInterruptedJobsDurable()
      .then((count) => {
        if (count > 0) {
          logStructured('warn', {
            operation: 'worker.lease_recovery',
            count,
            detail: `Recovered ${count} expired job lease(s).`,
          });
        }
      })
      .catch((err) => {
        logStructured('error', {
          operation: 'worker.lease_recovery_error',
          errorCode: 'LEASE_RECOVERY_FAILED',
          detail: err instanceof Error ? err.message : String(err),
        });
      });
  }, 60_000);
  recoveryTimer.unref();

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(recoveryTimer);
    logStructured('info', {
      operation: 'worker.shutdown',
      detail: `Received ${signal}; waiting for ${activePromises.size} active job(s) to finish.`,
    });
    await Promise.allSettled(Array.from(activePromises));
    await closeDatabasePool().catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  while (!shuttingDown) {
    while (!shuttingDown && activePromises.size < cfg.worker.concurrency) {
      let claimed: ClaimedDurableJob | null = null;
      try {
        claimed = await durableJobQueue.claimNextQueuedJobDurable(
          WORKER_ID,
          cfg.worker.leaseSeconds,
        );
      } catch (err) {
        logStructured('error', {
          operation: 'worker.claim_error',
          errorCode: 'JOB_CLAIM_FAILED',
          detail: err instanceof Error ? err.message : String(err),
        });
        break;
      }

      if (!claimed) {
        break;
      }

      logStructured('info', {
        orgId: claimed.orgId,
        operation: 'worker.job_claimed',
        detail: `Claimed job ${claimed.id} (${claimed.type}, attempt ${claimed.attemptCount}/${claimed.maxAttempts})`,
      });

      const task = processJob(claimed, cfg.localStorage.baseDir, cfg.worker.leaseSeconds).finally(
        () => {
          activePromises.delete(task);
        },
      );
      activePromises.add(task);
    }

    await new Promise((resolve) => setTimeout(resolve, cfg.worker.pollMs));
  }
}

startWorker().catch((err) => {
  logStructured('error', {
    operation: 'worker.fatal',
    errorCode: 'WORKER_FATAL_ERROR',
    detail: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
