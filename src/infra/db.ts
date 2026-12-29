import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from './schema.js';
import { logger } from './logger.js';

const { Pool, Client } = pg;

let pool: pg.Pool | null = null;
let db: ReturnType<typeof drizzle<typeof schema>> | null = null;
let activeConnectionString: string | null = null;

export const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
export const DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS = 60_000;

export function initDatabase(connectionString: string, maxPoolSize = 20) {
  if (db && pool) return { db, pool };
  activeConnectionString = connectionString;

  pool = new Pool({
    connectionString,
    max: maxPoolSize,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: DEFAULT_STATEMENT_TIMEOUT_MS,
    idle_in_transaction_session_timeout: DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    options: '-c TimeZone=UTC',
  });

  pool.on('error', (err) => {
    logger.error({ err }, 'Unexpected database pool error');
  });

  db = drizzle(pool, { schema });
  return { db, pool };
}

export function isDatabaseInitialized(): boolean {
  return db !== null && pool !== null;
}

export function getDb() {
  if (!db) throw new Error('Database not initialized. Call initDatabase first.');
  return db;
}

export type DbClient = ReturnType<typeof getDb>;
export type DbTransaction = Parameters<Parameters<DbClient['transaction']>[0]>[0];

export function getPool() {
  if (!pool) throw new Error('Database pool not initialized. Call initDatabase first.');
  return pool;
}

export async function closeDatabase() {
  if (pool) {
    await pool.end();
    pool = null;
    db = null;
    activeConnectionString = null;
  }
}

export interface PostgresNotificationListenerHandle {
  close: () => Promise<void>;
}

/**
 * Open a dedicated lightweight pg.Client for PostgreSQL LISTEN/NOTIFY so
 * long-lived pub/sub subscriptions never pin sockets from the primary pg.Pool.
 */
export async function createPostgresNotificationListener(
  channel: string,
  onNotification: (payload: string) => void
): Promise<PostgresNotificationListenerHandle | null> {
  if (!activeConnectionString || !/^[a-z_][a-z0-9_]{0,62}$/u.test(channel)) {
    return null;
  }
  const client = new Client({
    connectionString: activeConnectionString,
    connectionTimeoutMillis: 5_000,
    options: '-c TimeZone=UTC',
  });
  let closed = false;
  client.on('error', (err) => {
    if (!closed) {
      logger.warn({ err, channel }, 'PostgreSQL LISTEN client encountered an error');
    }
  });
  client.on('notification', (msg) => {
    if (!closed && msg.channel === channel) {
      onNotification(msg.payload ?? '');
    }
  });
  try {
    await client.connect();
    await client.query(`LISTEN "${channel}"`);
  } catch (err) {
    closed = true;
    await client.end().catch(() => undefined);
    logger.warn({ err, channel }, 'Failed to start PostgreSQL LISTEN client');
    return null;
  }
  return {
    close: async () => {
      if (closed) return;
      closed = true;
      await client.end().catch(() => undefined);
    },
  };
}
