import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { createMeridianApp } from './src/server/appFactory.ts';
import { validateStartupConfig } from './src/server/config.ts';
import { checkDatabaseReadiness, closeDatabasePool, isPostgresConfigured } from './src/server/db/pool.ts';
import { logStructured } from './src/server/observability.ts';
import { durableJobQueue } from './src/server/providers/jobQueue.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer(): Promise<void> {
  const cfg = validateStartupConfig();
  const isProd = cfg.nodeEnv === 'production';

  if (cfg.runtimeProfile === 'self_hosted_production' || cfg.requireDatabase) {
    const dbCheck = await checkDatabaseReadiness();
    if (!dbCheck.ok) {
      logStructured('error', {
        operation: 'server.startup',
        errorCode: 'DATABASE_UNAVAILABLE',
        detail:
          dbCheck.reason ||
          'Required PostgreSQL database readiness check failed at startup. Configure DATABASE_URL and verify PostgreSQL is reachable.',
      });
      process.exit(1);
    }
  } else if (!isPostgresConfigured()) {
    logStructured('warn', {
      operation: 'server.preview_notice',
      detail: `Starting in ${cfg.runtimeProfile} profile with zero required secrets. Unavailable self-hosted services: PostgreSQL + pgvector, Local Auth sessions, Local Ollama AI, persistent storage volume, and background worker. Database-backed APIs will fail closed with HTTP 503 (no silent in-memory fallback).`,
    });
  }

  // Recover any expired background job leases from prior worker restarts when PostgreSQL is connected
  if (isPostgresConfigured()) {
    try {
      const recoveredCount = await durableJobQueue.recoverInterruptedJobsDurable();
      if (recoveredCount > 0) {
        logStructured('warn', {
          operation: 'server.job_recovery',
          count: recoveredCount,
          detail: 'Recovered expired background job leases on startup.',
        });
      }
    } catch (err) {
      logStructured('warn', {
        operation: 'server.job_recovery_skipped',
        detail: err instanceof Error ? err.message : 'Unable to run job recovery at startup.',
      });
    }
  }

  const app = createMeridianApp();

  if (!isProd) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(
      express.static(distDir, {
        dotfiles: 'deny',
        index: false,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.map')) {
            res.status(404).end();
          }
        },
      }),
    );
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server: http.Server = app.listen(cfg.port, '0.0.0.0', () => {
    logStructured('info', {
      operation: 'server.listening',
      detail: `Meridian RFP Intelligence listening on http://0.0.0.0:${cfg.port} (env=${cfg.nodeEnv}, auth=${cfg.authProvider}, ai=${cfg.aiProvider}, db=${cfg.persistenceProvider})`,
    });
  });

  // Bounded HTTP timeouts for Azure Container Apps ingress safety
  server.requestTimeout = cfg.http.requestTimeoutMs;
  server.headersTimeout = Math.min(cfg.http.requestTimeoutMs + 5_000, 65_000);
  server.keepAliveTimeout = 60_000;

  let shuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logStructured('info', {
      operation: 'server.shutdown',
      detail: `Received ${signal}; draining in-flight HTTP requests and closing database pool.`,
    });

    const forceTimer = setTimeout(() => {
      logStructured('error', {
        operation: 'server.shutdown_timeout',
        errorCode: 'SHUTDOWN_TIMEOUT',
        detail: 'Forced process exit after bounded shutdown grace window.',
      });
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    server.close(async () => {
      try {
        await closeDatabasePool();
      } catch (err) {
        logStructured('error', {
          operation: 'server.db_close_error',
          errorCode: 'DB_CLOSE_ERROR',
          detail: err instanceof Error ? err.message : 'Failed closing DB pool',
        });
      } finally {
        clearTimeout(forceTimer);
        process.exit(0);
      }
    });
  };

  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
}

startServer().catch((err) => {
  logStructured('error', {
    operation: 'server.fatal',
    errorCode: 'FATAL_STARTUP_ERROR',
    detail: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
