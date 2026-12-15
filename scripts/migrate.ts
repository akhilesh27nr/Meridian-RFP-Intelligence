/**
 * Meridian RFP Intelligence — Idempotent SQL Migration Runner
 *
 * Applies db/migrations/*.sql in lexicographical order using a Postgres admin
 * connection (POSTGRES_ADMIN_URL or DATABASE_URL) and tracks applied versions
 * in `meridian_schema_migrations`.
 *
 * Usage:
 *   DATABASE_URL=postgresql://meridian_admin:...@localhost:5432/meridian_rfp npm run db:migrate:sql
 */

import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Pool } from 'pg';

async function main(): Promise<void> {
  const connectionString =
    process.env.POSTGRES_ADMIN_URL?.trim() || process.env.DATABASE_URL?.trim();

  if (!connectionString) {
    console.error(
      'ERROR: Set POSTGRES_ADMIN_URL or DATABASE_URL before running db:migrate:sql.',
    );
    process.exit(1);
  }

  const migrationsDir = path.resolve(process.cwd(), 'db', 'migrations');
  const entries = (await fs.readdir(migrationsDir))
    .filter((name) => /^\d+_.*\.sql$/i.test(name))
    .sort((a, b) => a.localeCompare(b));

  if (entries.length === 0) {
    console.log('No SQL migration files found in db/migrations.');
    return;
  }

  const rejectUnauthorized =
    (process.env.DATABASE_SSL_REJECT_UNAUTHORIZED || '').toLowerCase() === 'true';
  const useSsl =
    connectionString.includes('sslmode=require') ||
    (process.env.DATABASE_SSL || '').toLowerCase() === 'true';

  const pool = new Pool({
    connectionString,
    max: 2,
    ssl: useSsl ? { rejectUnauthorized } : undefined,
  });

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meridian_schema_migrations (
        filename TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const appliedRes = await pool.query<{ filename: string; sha256: string }>(
      `SELECT filename, sha256 FROM meridian_schema_migrations`,
    );
    const appliedMap = new Map(appliedRes.rows.map((r) => [r.filename, r.sha256]));

    for (const file of entries) {
      const fullPath = path.join(migrationsDir, file);
      const sql = await fs.readFile(fullPath, 'utf8');
      const sha256 = crypto.createHash('sha256').update(sql, 'utf8').digest('hex');

      const existingHash = appliedMap.get(file);
      if (existingHash) {
        if (existingHash !== sha256) {
          console.warn(
            `[migrate] WARNING: ${file} already applied with different checksum (recorded=${existingHash.slice(0, 12)}, current=${sha256.slice(0, 12)}). Skipping.`,
          );
        } else {
          console.log(`[migrate] SKIP (already applied): ${file}`);
        }
        continue;
      }

      console.log(`[migrate] APPLYING: ${file}`);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query(
          `INSERT INTO meridian_schema_migrations (filename, sha256) VALUES ($1, $2)`,
          [file, sha256],
        );
        await client.query('COMMIT');
        console.log(`[migrate] APPLIED:  ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    // Optional: configure non-superuser meridian_app login password if POSTGRES_APP_PASSWORD is set
    const appPassword = process.env.POSTGRES_APP_PASSWORD?.trim();
    if (appPassword) {
      const escapedPwd = appPassword.replace(/'/g, "''");
      await pool.query(
        `ALTER ROLE meridian_app WITH LOGIN NOBYPASSRLS PASSWORD '${escapedPwd}';`,
      );
      console.log('[migrate] Configured meridian_app NOBYPASSRLS runtime role password.');
    }

    console.log('[migrate] All SQL migrations completed cleanly.');
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[migrate] Migration failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
