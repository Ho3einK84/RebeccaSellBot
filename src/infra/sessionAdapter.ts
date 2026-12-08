import { AsyncLocalStorage } from 'node:async_hooks';
import type { StorageAdapter } from 'grammy';
import { eq } from 'drizzle-orm';
import { getDb } from './db.js';
import { grammySessions } from './schema.js';
import { logger } from './logger.js';

interface L1CacheEntry {
  readonly rawJson: string;
  readonly expiresAt: number;
  readonly lastDbTouchAt: number;
}

interface ReadSnapshot {
  readonly rawJson: string | undefined;
  readonly lastDbTouchAt?: number;
}

export const DEFAULT_SESSION_TOUCH_INTERVAL_MS = 12 * 60 * 60 * 1000;

export interface PostgresSessionAdapterOptions {
  ttlMs?: number;
  maxCapacity?: number;
  /**
   * Minimum interval between lightweight `updated_at` touches during write-elision
   * so active read-only users are never pruned by `dataPruning`. Default: 12 hours.
   */
  touchIntervalMs?: number;
  now?: () => number;
}

const sessionSnapshotStorage = new AsyncLocalStorage<Map<string, ReadSnapshot>>();

/**
 * Execute an async Telegram update inside an isolated read-snapshot scope so
 * concurrent updates never overwrite or clobber each other's write-elision state.
 */
export function runWithSessionContext<R>(fn: () => R): R {
  return sessionSnapshotStorage.run(new Map<string, ReadSnapshot>(), fn);
}

/**
 * Break `AsyncLocalStorage` inheritance for detached background tasks so they
 * never hold references to or mutate an already-completed update's snapshot map.
 */
export function runOutsideSessionContext<R>(fn: () => R): R {
  return sessionSnapshotStorage.exit(fn);
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : fallbackMs;
  }
  if (typeof raw === 'string' || typeof raw === 'number') {
    const ms = new Date(raw).getTime();
    return Number.isFinite(ms) ? ms : fallbackMs;
  }
  return fallbackMs;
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
  private readonly fallbackReadSnapshots = new Map<string, ReadSnapshot>();

  private readonly ttlMs: number;
  private readonly maxCapacity: number;
  private readonly touchIntervalMs: number;
  private readonly now: () => number;

  constructor(options: PostgresSessionAdapterOptions = {}) {
    this.ttlMs = options.ttlMs ?? 5 * 60 * 1000; // 5 minutes default
    this.maxCapacity = options.maxCapacity ?? 5_000;
    this.touchIntervalMs = options.touchIntervalMs ?? DEFAULT_SESSION_TOUCH_INTERVAL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private getSnapshotMap(): Map<string, ReadSnapshot> {
    return sessionSnapshotStorage.getStore() ?? this.fallbackReadSnapshots;
  }

  async read(key: string): Promise<T | undefined> {
    try {
      const now = this.now();
      const cached = this.l1Cache.get(key);
      if (cached && now < cached.expiresAt) {
        // Move to most recently used
        this.l1Cache.delete(key);
        this.l1Cache.set(key, cached);
        this.rememberReadSnapshot(key, cached.rawJson, cached.lastDbTouchAt);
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
        this.rememberReadSnapshot(key, undefined, undefined);
        return undefined;
      }
      const row = rows[0]!;
      const value = row.value;
      const dbUpdatedAtMs = parseTimestampMs(
        (row as { updatedAt?: Date | string | number | null }).updatedAt,
        now
      );
      let parsed: T;
      try {
        parsed = JSON.parse(value) as T;
      } catch (parseErr) {
        logger.warn(
          { err: parseErr, key },
          'Corrupt JSON in grammy_sessions row; resetting session to empty'
        );
        this.l1Cache.delete(key);
        this.rememberReadSnapshot(key, undefined, undefined);
        return undefined;
      }
      this.setL1Cache(key, value, dbUpdatedAtMs);
      this.rememberReadSnapshot(key, value, dbUpdatedAtMs);
      return parsed;
    } catch (err) {
      logger.error({ err, key }, 'Failed to read session from DB');
      throw new Error('SESSION_READ_FAILED', { cause: err });
    }
  }

  async write(key: string, value: T): Promise<void> {
    try {
      const strVal = JSON.stringify(value);
      const MAX_SESSION_BYTES = 262_144; // 256 KiB safety cap
      if (Buffer.byteLength(strVal, 'utf8') > MAX_SESSION_BYTES) {
        throw new Error(`SESSION_PAYLOAD_TOO_LARGE:${Buffer.byteLength(strVal, 'utf8')}`);
      }
      const snapshots = this.getSnapshotMap();
      const snapshot = snapshots.get(key);
      const hadReadSnapshot = snapshot !== undefined;
      snapshots.delete(key);
      const now = this.now();

      const refreshL1IfUnchanged = (touchAt: number): void => {
        const existing = this.l1Cache.get(key);
        if (!existing || existing.rawJson === snapshot?.rawJson) {
          this.setL1Cache(key, strVal, touchAt);
        }
      };

      if (hadReadSnapshot && snapshot.rawJson === strVal) {
        const lastTouch = snapshot.lastDbTouchAt ?? this.l1Cache.get(key)?.lastDbTouchAt;
        const needsTouch =
          this.touchIntervalMs > 0 &&
          lastTouch !== undefined &&
          now - lastTouch >= this.touchIntervalMs;

        if (needsTouch) {
          try {
            const db = getDb();
            const touchDate = new Date(now);
            let rowExists = true;
            if (typeof db.update === 'function') {
              const query = db
                .update(grammySessions)
                .set({ updatedAt: touchDate })
                .where(eq(grammySessions.key, key));
              if (typeof (query as { returning?: unknown }).returning === 'function') {
                const updatedRows = await (
                  query as {
                    returning: (cols: { key: typeof grammySessions.key }) => Promise<unknown[]>;
                  }
                ).returning({ key: grammySessions.key });
                rowExists = updatedRows.length > 0;
              } else {
                await query;
              }
            } else {
              rowExists = false;
            }
            if (!rowExists) {
              await db
                .insert(grammySessions)
                .values({ key, value: strVal, updatedAt: touchDate })
                .onConflictDoUpdate({
                  target: grammySessions.key,
                  set: { value: strVal, updatedAt: touchDate },
                });
            }
            refreshL1IfUnchanged(now);
          } catch (touchErr) {
            logger.warn(
              { err: touchErr, key },
              'Failed to refresh session updated_at during write-elision'
            );
            refreshL1IfUnchanged(lastTouch);
          }
          return;
        }

        // Unchanged session within touch interval: refresh L1 TTL without a DB round-trip.
        refreshL1IfUnchanged(lastTouch ?? now);
        return;
      }

      const nowDate = new Date(now);
      const db = getDb();
      await db
        .insert(grammySessions)
        .values({ key, value: strVal, updatedAt: nowDate })
        .onConflictDoUpdate({
          target: grammySessions.key,
          set: { value: strVal, updatedAt: nowDate },
        });

      // Populate L1 strictly AFTER PostgreSQL commits the write.
      this.setL1Cache(key, strVal, now);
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

  private setL1Cache(key: string, rawJson: string, lastDbTouchAt: number): void {
    if (this.ttlMs <= 0 || this.maxCapacity <= 0) return;
    // Delete first so overwriting an existing key moves it to MRU position.
    this.l1Cache.delete(key);
    this.l1Cache.set(key, {
      rawJson,
      expiresAt: this.now() + this.ttlMs,
      lastDbTouchAt,
    });
    if (this.l1Cache.size > this.maxCapacity) {
      const oldest = this.l1Cache.keys().next().value as string | undefined;
      if (oldest !== undefined) this.l1Cache.delete(oldest);
    }
  }

  private rememberReadSnapshot(
    key: string,
    value: string | undefined,
    lastDbTouchAt: number | undefined
  ): void {
    const snapshots = this.getSnapshotMap();
    snapshots.set(key, { rawJson: value, lastDbTouchAt });
    // Defensive bound for interrupted updates when running outside AsyncLocalStorage.
    if (snapshots === this.fallbackReadSnapshots && snapshots.size > 10_000) {
      const oldest = snapshots.keys().next().value as string | undefined;
      if (oldest !== undefined) snapshots.delete(oldest);
    }
  }
}
