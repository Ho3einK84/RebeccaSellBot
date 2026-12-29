import crypto from 'node:crypto';
import { getPool } from '../infra/db.js';
import { logger } from '../infra/logger.js';

export type JobRunResult = 'completed' | 'skipped_local_overlap' | 'skipped_distributed_lock';

export interface JobLockAcquireOptions {
  /** Invoked if the underlying lock session drops before release. */
  onLost?: (reason: Error) => void;
}

export interface JobLockProvider {
  tryAcquire(name: string, options?: JobLockAcquireOptions): Promise<(() => Promise<void>) | null>;
}

export interface JobLifecycleObserver {
  onComplete?(name: string, durationMs: number): void;
  onError?(name: string, durationMs: number, consecutiveFailures: number, error: unknown): void;
}

/**
 * PostgreSQL advisory locks are session-scoped. Keeping the client checked out
 * while a sweep runs guarantees only one replica owns a named job at a time.
 */
export class PostgresAdvisoryJobLockProvider implements JobLockProvider {
  async tryAcquire(
    name: string,
    options?: JobLockAcquireOptions
  ): Promise<(() => Promise<void>) | null> {
    const client = await getPool().connect();
    const lockKey = advisoryLockKey(name);
    let released = false;
    let clientLostError: Error | undefined;

    const handleLost = (err: Error) => {
      if (released || clientLostError) return;
      clientLostError = err;
      logger.error(
        { err, job: name },
        'PostgreSQL advisory lock client lost; aborting in-flight job to prevent split-brain'
      );
      try {
        options?.onLost?.(err);
      } catch {
        // never throw inside EventEmitter listener
      }
    };

    const onError = (err: Error) => handleLost(err);
    const onEnd = () => handleLost(new Error(`Advisory lock client ended for job "${name}"`));
    if (typeof client.on === 'function') {
      client.on('error', onError);
      client.on('end', onEnd);
    }

    const detachListeners = () => {
      if (typeof client.off === 'function') {
        client.off('error', onError);
        client.off('end', onEnd);
      } else if (typeof client.removeListener === 'function') {
        client.removeListener('error', onError);
        client.removeListener('end', onEnd);
      }
    };

    try {
      const result = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock($1::bigint) AS locked',
        [lockKey.toString()]
      );
      if (!result.rows[0]?.locked) {
        released = true;
        detachListeners();
        client.release();
        return null;
      }
    } catch (err) {
      released = true;
      detachListeners();
      client.release(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }

    return async () => {
      if (released) return;
      released = true;
      detachListeners();
      let releaseError: Error | undefined = clientLostError;
      if (!clientLostError) {
        try {
          await client.query('SELECT pg_advisory_unlock($1::bigint)', [lockKey.toString()]);
        } catch (err) {
          releaseError = err instanceof Error ? err : new Error(String(err));
          logger.error({ err, job: name }, 'Failed to release PostgreSQL advisory lock');
        }
      }
      client.release(releaseError);
    };
  }
}

export const DEFAULT_JOB_LEASE_MS = 60_000;
export const DEFAULT_JOB_LEASE_HEARTBEAT_MS = 20_000;

export interface PostgresLeaseJobLockOptions {
  leaseMs?: number;
  heartbeatMs?: number;
}

/**
 * Row-based PostgreSQL job lease provider backed by `job_leases`.
 *
 * Unlike session-scoped `pg_try_advisory_lock`, each acquire/heartbeat/release
 * executes a single short query on `getPool()` and releases the socket
 * immediately, so 14+ concurrent background workers can never pin or exhaust
 * the primary database connection pool (keeping `/api/health` and live user
 * queries responsive under load).
 */
export class PostgresLeaseJobLockProvider implements JobLockProvider {
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;

  constructor(options: PostgresLeaseJobLockOptions = {}) {
    this.leaseMs = Math.max(5_000, Math.trunc(options.leaseMs ?? DEFAULT_JOB_LEASE_MS));
    this.heartbeatMs = Math.max(
      1_000,
      Math.min(
        Math.trunc(options.heartbeatMs ?? DEFAULT_JOB_LEASE_HEARTBEAT_MS),
        Math.floor(this.leaseMs / 2)
      )
    );
  }

  async tryAcquire(
    name: string,
    options?: JobLockAcquireOptions
  ): Promise<(() => Promise<void>) | null> {
    const pool = getPool();
    const ownerId = crypto.randomUUID();

    const acquired = await pool.query<{ owner_id: string }>(
      `INSERT INTO "job_leases" ("job_name", "owner_id", "acquired_at", "lease_expires_at")
       VALUES ($1, $2, now(), now() + ($3::bigint * interval '1 millisecond'))
       ON CONFLICT ("job_name") DO UPDATE
       SET "owner_id" = EXCLUDED."owner_id",
           "acquired_at" = now(),
           "lease_expires_at" = EXCLUDED."lease_expires_at"
       WHERE "job_leases"."lease_expires_at" <= now()
       RETURNING "owner_id"`,
      [name, ownerId, this.leaseMs]
    );

    if (acquired.rows[0]?.owner_id !== ownerId) {
      return null;
    }

    let released = false;
    let renewing = false;
    let leaseLost = false;
    let lastRenewedAt = Date.now();

    const markLost = (reason: string) => {
      if (released || leaseLost) return;
      leaseLost = true;
      clearInterval(heartbeat);
      const err = new Error(`Job lease lost for "${name}" (${reason})`);
      logger.error(
        { err, job: name, reason },
        'PostgreSQL job lease lost; aborting in-flight job to prevent split-brain'
      );
      try {
        options?.onLost?.(err);
      } catch {
        // never throw inside heartbeat handler
      }
    };

    const heartbeat = setInterval(() => {
      if (released || renewing || leaseLost) return;
      renewing = true;
      void pool
        .query<{ owner_id: string }>(
          `UPDATE "job_leases"
           SET "lease_expires_at" = now() + ($3::bigint * interval '1 millisecond')
           WHERE "job_name" = $1 AND "owner_id" = $2 AND "lease_expires_at" > now()
           RETURNING "owner_id"`,
          [name, ownerId, this.leaseMs]
        )
        .then((res) => {
          if (released) return;
          const updated = Array.isArray(res.rows)
            ? res.rows.length
            : typeof res.rowCount === 'number'
              ? res.rowCount
              : 0;
          if (updated === 0) {
            markLost('heartbeat_zero_rows_updated');
            return;
          }
          lastRenewedAt = Date.now();
        })
        .catch((err: unknown) => {
          logger.warn({ err, job: name }, 'Failed to renew PostgreSQL job lease');
          if (Date.now() - lastRenewedAt >= this.leaseMs) {
            markLost('heartbeat_renewal_expired');
          }
        })
        .finally(() => {
          renewing = false;
        });
    }, this.heartbeatMs);
    heartbeat.unref?.();

    return async () => {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      try {
        await pool.query(`DELETE FROM "job_leases" WHERE "job_name" = $1 AND "owner_id" = $2`, [
          name,
          ownerId,
        ]);
      } catch (err) {
        logger.error({ err, job: name }, 'Failed to release PostgreSQL job lease');
      }
    };
  }
}

/** Local single-flight plus cross-replica distributed-lock execution with AbortSignal support. */
export class JobRunner {
  private readonly running = new Set<string>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly consecutiveFailures = new Map<string, number>();
  private readonly idleWaiters = new Set<() => void>();
  private readonly observers = new Set<JobLifecycleObserver>();
  private shutdownAborted = false;

  constructor(
    private readonly lockProvider: JobLockProvider = new PostgresLeaseJobLockProvider()
  ) {}

  registerObserver(observer: JobLifecycleObserver): () => void {
    this.observers.add(observer);
    return () => {
      this.observers.delete(observer);
    };
  }

  /** Signal all active jobs to abort gracefully (called during shutdown). */
  abortAll(): void {
    this.shutdownAborted = true;
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
  }

  /** Reset shutdown state (primarily for tests reusing a runner instance). */
  resetShutdownState(): void {
    this.shutdownAborted = false;
  }

  async run(name: string, task: (signal: AbortSignal) => Promise<void>): Promise<JobRunResult> {
    if (this.shutdownAborted) {
      return 'skipped_local_overlap';
    }
    if (this.running.has(name)) {
      logger.debug({ job: name }, 'Job skipped because a local run is still active');
      return 'skipped_local_overlap';
    }

    this.running.add(name);
    const controller = new AbortController();
    this.activeControllers.set(name, controller);
    let release: (() => Promise<void>) | null = null;
    const startedAt = Date.now();
    try {
      release = await this.lockProvider.tryAcquire(name, {
        onLost: (reason) => {
          if (!controller.signal.aborted) {
            controller.abort(reason);
          }
        },
      });
      if (!release) {
        logger.debug({ job: name }, 'Job skipped because another replica owns the advisory lock');
        return 'skipped_distributed_lock';
      }

      if (controller.signal.aborted) {
        return 'completed';
      }

      await task(controller.signal);
      this.consecutiveFailures.set(name, 0);
      const durationMs = Date.now() - startedAt;
      for (const observer of this.observers) {
        try {
          observer.onComplete?.(name, durationMs);
        } catch {
          // observer errors must not affect job outcome
        }
      }
      return 'completed';
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const failures = (this.consecutiveFailures.get(name) ?? 0) + 1;
      this.consecutiveFailures.set(name, failures);
      for (const observer of this.observers) {
        try {
          observer.onError?.(name, durationMs, failures, err);
        } catch {
          // observer errors must not mask job error
        }
      }
      throw err;
    } finally {
      this.activeControllers.delete(name);
      try {
        await release?.();
      } catch (err) {
        logger.error({ err, job: name }, 'Error while releasing job lock');
      } finally {
        this.running.delete(name);
        if (this.running.size === 0) {
          const waiters = [...this.idleWaiters];
          this.idleWaiters.clear();
          for (const resolve of waiters) resolve();
        }
      }
    }
  }

  /** Wait for active workers to release their advisory locks before shutdown. */
  async waitForIdle(timeoutMs = 30_000): Promise<boolean> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new Error('INVALID_JOB_DRAIN_TIMEOUT');
    }
    if (this.running.size === 0) return true;

    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (idle: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.idleWaiters.delete(onIdle);
        resolve(idle);
      };
      const onIdle = (): void => finish(true);
      this.idleWaiters.add(onIdle);
      const timer = setTimeout(() => finish(false), timeoutMs);
    });
  }

  activeJobNames(): string[] {
    return [...this.running].sort();
  }
}

export const jobRunner = new JobRunner();

export interface ForEachConcurrentOptions {
  signal?: AbortSignal;
  /**
   * When true, per-item errors are logged and do not reject the outer promise;
   * remaining items continue processing to completion.
   */
  continueOnError?: boolean;
}

/**
 * Process a finite batch with bounded parallelism using `Promise.allSettled` so
 * a single worker failure never aborts or orphans in-flight sibling tasks.
 */
export async function forEachConcurrent<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  options?: ForEachConcurrentOptions
): Promise<void> {
  if (items.length === 0) return;
  const normalizedConcurrency = Number.isFinite(concurrency) ? Math.floor(concurrency) : 1;
  const width = Math.max(1, Math.min(normalizedConcurrency, items.length));
  const signal = options?.signal;
  const continueOnError = options?.continueOnError ?? false;
  let cursor = 0;
  const errors: unknown[] = [];

  const consume = async (): Promise<void> => {
    for (;;) {
      if (signal?.aborted) return;
      const index = cursor++;
      if (index >= items.length) return;
      try {
        await worker(items[index]!, index);
      } catch (err) {
        errors.push(err);
        if (continueOnError) {
          logger.warn({ err, index }, 'Concurrent batch item failed; continuing siblings');
        }
      }
    }
  };

  await Promise.allSettled(Array.from({ length: width }, () => consume()));

  if (!continueOnError && errors.length > 0) {
    throw errors[0];
  }
}

/**
 * Schedule a staggered initial worker run with jitter so cold starts never
 * cause a thundering herd against PostgreSQL and Rebecca panels.
 */
export function scheduleColdStartRun(
  fn: () => void,
  minDelayMs: number,
  maxDelayMs: number
): NodeJS.Timeout {
  const low = Math.max(0, Math.floor(minDelayMs));
  const high = Math.max(low, Math.floor(maxDelayMs));
  const delayMs = low === high ? low : low + Math.floor(Math.random() * (high - low + 1));
  const timer = setTimeout(fn, delayMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  return timer;
}

function advisoryLockKey(name: string): bigint {
  const digest = crypto.createHash('sha256').update(`RebeccaSellBot:job:${name}`).digest();
  const unsigned = digest.readBigUInt64BE(0);
  return BigInt.asIntN(64, unsigned);
}
