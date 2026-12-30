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
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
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

const LISTEN_RECONNECT_BASE_MS = 1_000;
const LISTEN_RECONNECT_MAX_MS = 30_000;

/**
 * Open a dedicated lightweight pg.Client for PostgreSQL LISTEN/NOTIFY so
 * long-lived pub/sub subscriptions never pin sockets from the primary pg.Pool.
 * Automatically reconnects with bounded exponential backoff on transient DB drops.
 */
export async function createPostgresNotificationListener(
  channel: string,
  onNotification: (payload: string) => void
): Promise<PostgresNotificationListenerHandle | null> {
  if (!activeConnectionString || !/^[a-z_][a-z0-9_]{0,62}$/u.test(channel)) {
    return null;
  }

  let closed = false;
  let currentClient: pg.Client | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let reconnectAttempt = 0;

  const scheduleReconnect = (): void => {
    if (closed || reconnectTimer || !activeConnectionString) return;
    const baseDelay = Math.min(
      LISTEN_RECONNECT_MAX_MS,
      LISTEN_RECONNECT_BASE_MS * 2 ** Math.min(reconnectAttempt, 5)
    );
    const jitter = Math.floor(Math.random() * 500);
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (closed || !activeConnectionString) return;
      void connectAndListen().catch((err) => {
        logger.warn({ err, channel, reconnectAttempt }, 'PostgreSQL LISTEN reconnect failed');
        scheduleReconnect();
      });
    }, baseDelay + jitter);
    reconnectTimer.unref?.();
  };

  const connectAndListen = async (): Promise<void> => {
    const connStr = activeConnectionString;
    if (closed || !connStr) return;

    const client = new Client({
      connectionString: connStr,
      connectionTimeoutMillis: 5_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      options: '-c TimeZone=UTC',
    });

    const handleDisconnect = (err?: unknown): void => {
      if (currentClient === client) {
        currentClient = null;
      }
      if (!closed) {
        if (err) {
          logger.warn({ err, channel }, 'PostgreSQL LISTEN client encountered an error');
        } else {
          logger.warn({ channel }, 'PostgreSQL LISTEN connection closed; scheduling reconnect');
        }
        void client.end().catch(() => undefined);
        scheduleReconnect();
      }
    };

    client.on('error', (err) => handleDisconnect(err));
    client.on('end', () => handleDisconnect());
    client.on('notification', (msg) => {
      if (!closed && msg.channel === channel) {
        onNotification(msg.payload ?? '');
      }
    });

    try {
      await client.connect();
      if (closed) {
        await client.end().catch(() => undefined);
        return;
      }
      await client.query(`LISTEN "${channel}"`);
      if (closed) {
        await client.end().catch(() => undefined);
        return;
      }
      currentClient = client;
      reconnectAttempt = 0;
    } catch (err) {
      client.removeAllListeners();
      await client.end().catch(() => undefined);
      throw err;
    }
  };

  try {
    await connectAndListen();
  } catch (err) {
    logger.warn(
      { err, channel },
      'Failed to start PostgreSQL LISTEN client on initial attempt; scheduling reconnect'
    );
    scheduleReconnect();
  }

  return {
    close: async () => {
      if (closed) return;
      closed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const client = currentClient;
      currentClient = null;
      if (client) {
        client.removeAllListeners();
        await client.end().catch(() => undefined);
      }
    },
  };
}
