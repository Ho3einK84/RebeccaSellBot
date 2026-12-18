import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import dotenv from 'dotenv';
import { closeDatabase, getDb, getPool, initDatabase, isDatabaseInitialized } from './db.js';
import { upgradeLegacyPreBaselineDatabase } from './legacySchemaUpgrade.js';
import { logger } from './logger.js';
import * as schema from './schema.js';

dotenv.config();

// Deterministic 64-bit advisory lock key for serializing startup migrations across replicas.
const MIGRATION_ADVISORY_LOCK_KEY = '7391502482910461823';

/**
 * Journal timestamp (`when`) of the squashed `0000_initial_schema` baseline,
 * aligned with the final pre-squash migration (`0025_v070_rebecca_api_upgrade`).
 * Existing `v0.7.0–v0.7.3` databases already have `created_at = 1797160000000`,
 * so Drizzle treats the squashed baseline as already applied (zero-touch no-op).
 */
export const BASELINE_MIGRATION_WHEN = 1797160000000;

const MIGRATIONS_FOLDER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../drizzle'
);

type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>;

interface RawQueryResult {
  rows?: Array<Record<string, unknown>>;
}

export function computeBaselineMigrationHash(migrationsFolder = MIGRATIONS_FOLDER): string {
  const baselinePath = path.join(migrationsFolder, '0000_initial_schema.sql');
  const content = fs.readFileSync(baselinePath, 'utf8');
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * Inspect whether the connected database is a pre-`v0.7.0` legacy schema that
 * predates the squashed baseline. Returns `false` for both fresh empty databases
 * and `v0.7.0+` databases.
 */
async function needsLegacyPreBaselineUpgrade(targetDb: DrizzleDb): Promise<boolean> {
  if (typeof (targetDb as { execute?: unknown } | null | undefined)?.execute !== 'function') {
    return false;
  }

  const usersCheck = (await targetDb.execute(
    sql`SELECT to_regclass('users') AS users_table`
  )) as unknown as RawQueryResult;
  const usersTable = usersCheck?.rows?.[0]?.users_table;
  if (!usersTable) {
    // Fresh empty database — let Drizzle apply 0000_initial_schema.sql directly.
    return false;
  }

  const migTableCheck = (await targetDb.execute(
    sql`SELECT to_regclass('drizzle.__drizzle_migrations') AS mig_table`
  )) as unknown as RawQueryResult;
  const migTable = migTableCheck?.rows?.[0]?.mig_table;
  if (!migTable) {
    // Existing schema without Drizzle tracking table — run legacy upgrade & baseline marker.
    return true;
  }

  const latestMig = (await targetDb.execute(
    sql`SELECT MAX("created_at") AS max_created_at FROM "drizzle"."__drizzle_migrations"`
  )) as unknown as RawQueryResult;
  const rawMax = latestMig?.rows?.[0]?.max_created_at;
  if (rawMax === null || rawMax === undefined) {
    return true;
  }

  const maxCreatedAt = Number(rawMax);
  return !Number.isFinite(maxCreatedAt) || maxCreatedAt < BASELINE_MIGRATION_WHEN;
}

export async function autoMigrate(dbInstance: DrizzleDb): Promise<void> {
  logger.info('Auto-checking & running database migrations...');
  let lockClient:
    | {
        query: (text: string, values?: unknown[]) => Promise<unknown>;
        release: (err?: Error | boolean) => void;
      }
    | undefined;
  let lockAcquired = false;
  let releaseErr: Error | undefined;
  try {
    if (isDatabaseInitialized()) {
      const pool = getPool();
      if (typeof pool.connect === 'function') {
        const connected = await pool.connect();
        if (connected && typeof connected.query === 'function') {
          lockClient = connected;
        }
      }
    }

    let targetDb = dbInstance;
    if (lockClient) {
      await lockClient.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_ADVISORY_LOCK_KEY]);
      lockAcquired = true;
      await lockClient.query('SET statement_timeout = 0');
      targetDb = drizzle(lockClient as never, { schema });
    }

    if (await needsLegacyPreBaselineUpgrade(targetDb)) {
      const baselineHash = computeBaselineMigrationHash(MIGRATIONS_FOLDER);
      await upgradeLegacyPreBaselineDatabase(targetDb, baselineHash, BASELINE_MIGRATION_WHEN);
    }

    await migrate(targetDb, { migrationsFolder: MIGRATIONS_FOLDER });
    logger.info('Database migrations applied successfully');
  } catch (err: unknown) {
    releaseErr = err instanceof Error ? err : new Error(String(err));
    logger.error({ err }, 'Failed to run database migrations');
    throw err;
  } finally {
    if (lockClient) {
      try {
        await lockClient.query('RESET statement_timeout').catch(() => undefined);
        if (lockAcquired) {
          await lockClient
            .query('SELECT pg_advisory_unlock($1::bigint)', [MIGRATION_ADVISORY_LOCK_KEY])
            .catch(() => undefined);
        }
      } finally {
        lockClient.release(releaseErr);
      }
    }
  }
}

export async function runMigrationsStandalone(): Promise<void> {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    throw new Error('DATABASE_URL is required to run database migrations');
  }
  logger.info('Running standalone database migrations script...');

  initDatabase(dbUrl);
  const db = getDb();

  try {
    await autoMigrate(db);
  } finally {
    await closeDatabase();
  }
}

// Run directly if invoked via CLI
if (process.argv[1]?.endsWith('migrate.ts') || process.argv[1]?.endsWith('migrate.js')) {
  runMigrationsStandalone().catch((err: unknown) => {
    logger.error({ err }, 'Standalone database migration failed');
    process.exit(1);
  });
}
