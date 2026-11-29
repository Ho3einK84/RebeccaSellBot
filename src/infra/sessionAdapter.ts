import { AsyncLocalStorage } from 'node:async_hooks';
import type { StorageAdapter } from 'grammy';
import { eq } from 'drizzle-orm';
import { getDb } from './db.js';
import { grammySessions } from './schema.js';
import { logger } from './logger.js';

interface L1CacheEntry {
  readonly rawJson: string;
  readonly expiresAt: number;
}

const sessionSnapshotStorage = new AsyncLocalStorage<Map<string, string | undefined>>();

/**
 * Execute an async Telegram update inside an isolated read-snapshot scope so
 * concurrent updates never overwrite or clobber each other's write-elision state.
 */
export function runWithSessionContext<R>(fn: () => R): R {
  return sessionSnapshotStorage.run(new Map<string, string | undefined>(), fn);
}

export class PostgresSessionAdapter<T> implements StorageAdapter<T> {
  /**
   * In-memory L1 cache to avoid redundant database round-trips for active users.
   * Updated ONLY after a successful DB read or DB write so transient write
   * failures never poison the cache with unpersisted state.
   */
  private readonly l1Cache = new Map<string, L1CacheEntry>();

  /**
   * Fallback snapshot map used only when `read`/`write` are invoked outside
   * `runWithSessionContext` (e.g., direct unit tests). In production bot
   * runtime, every update executes inside its own `AsyncLocalStorage` map.
   */
  private readonly fallbackReadSnapshots = new Map<string, string | undefined>();

  private readonly ttlMs: number;
  private readonly maxCapacity: number;

  constructor(options: { ttlMs?: number; maxCapacity?: number } = {}) {
    this.ttlMs = options.ttlMs ?? 5 * 60 * 1000; // 5 minutes default
    this.maxCapacity = options.maxCapacity ?? 5_000;
  }

  private getSnapshotMap(): Map<string, string | undefined> {
    return sessionSnapshotStorage.getStore() ?? this.fallbackReadSnapshots;
  }

  async read(key: string): Promise<T | undefined> {
    try {
      const now = Date.now();
      const cached = this.l1Cache.get(key);
      if (cached && now < cached.expiresAt) {
        // Move to most recently used
        this.l1Cache.delete(key);
        this.l1Cache.set(key, cached);
        this.rememberReadSnapshot(key, cached.rawJson);
        return JSON.parse(cached.rawJson) as T;
      }

      const db = getDb();
      const rows = await db
        .select()
        .from(grammySessions)
        .where(eq(grammySessions.key, key))
        .limit(1);
      if (rows.length === 0) {
        this.l1Cache.delete(key);
        this.rememberReadSnapshot(key, undefined);
        return undefined;
      }
      const value = rows[0].value;
      const parsed = JSON.parse(value) as T;
      this.setL1Cache(key, value);
      this.rememberReadSnapshot(key, value);
      return parsed;
    } catch (err) {
      logger.error({ err, key }, 'Failed to read session from DB');
      throw new Error('SESSION_READ_FAILED', { cause: err });
    }
  }

  async write(key: string, value: T): Promise<void> {
    try {
      const strVal = JSON.stringify(value);
      const snapshots = this.getSnapshotMap();
      const hadReadSnapshot = snapshots.has(key);
      const readSnapshot = snapshots.get(key);
      snapshots.delete(key);

      if (hadReadSnapshot && readSnapshot === strVal) {
        // Unchanged session: refresh L1 TTL without issuing a redundant DB UPSERT.
        this.setL1Cache(key, strVal);
        return;
      }

      const now = new Date();
      const db = getDb();
      await db
        .insert(grammySessions)
        .values({ key, value: strVal, updatedAt: now })
        .onConflictDoUpdate({
          target: grammySessions.key,
          set: { value: strVal, updatedAt: now },
        });

      // Populate L1 strictly AFTER PostgreSQL commits the write.
      this.setL1Cache(key, strVal);
    } catch (err) {
      logger.error({ err, key }, 'Failed to write session to DB');
      throw new Error('SESSION_WRITE_FAILED', { cause: err });
    }
  }

  async delete(key: string): Promise<void> {
    try {
      const snapshots = this.getSnapshotMap();
      snapshots.delete(key);
      const db = getDb();
      await db.delete(grammySessions).where(eq(grammySessions.key, key));
      this.l1Cache.delete(key);
    } catch (err) {
      logger.error({ err, key }, 'Failed to delete session from DB');
      throw new Error('SESSION_DELETE_FAILED', { cause: err });
    }
  }

  private setL1Cache(key: string, rawJson: string): void {
    if (this.ttlMs <= 0 || this.maxCapacity <= 0) return;
    // Delete first so overwriting an existing key moves it to MRU position.
    this.l1Cache.delete(key);
    this.l1Cache.set(key, {
      rawJson,
      expiresAt: Date.now() + this.ttlMs,
    });
    if (this.l1Cache.size > this.maxCapacity) {
      const oldest = this.l1Cache.keys().next().value as string | undefined;
      if (oldest !== undefined) this.l1Cache.delete(oldest);
    }
  }

  private rememberReadSnapshot(key: string, value: string | undefined): void {
    const snapshots = this.getSnapshotMap();
    snapshots.set(key, value);
    // Defensive bound for interrupted updates when running outside AsyncLocalStorage.
    if (snapshots === this.fallbackReadSnapshots && snapshots.size > 10_000) {
      const oldest = snapshots.keys().next().value as string | undefined;
      if (oldest !== undefined) snapshots.delete(oldest);
    }
  }
}
