import crypto from 'node:crypto';
import { getPool } from '../../infra/db.js';
import { logger } from '../../infra/logger.js';

export const DEFAULT_CONFIG_LEASE_MS = 120_000;
export const DEFAULT_CONFIG_LEASE_HEARTBEAT_MS = 30_000;

export class ConfigMutationBusyError extends Error {
  constructor(message = 'CONFIG_MUTATION_BUSY') {
    super(message);
    this.name = 'ConfigMutationBusyError';
  }
}

export class ConfigLeaseLostError extends Error {
  constructor(
    readonly panelId: string,
    readonly configUsername: string,
    message = 'CONFIG_LEASE_LOST'
  ) {
    super(message);
    this.name = 'ConfigLeaseLostError';
  }
}

export interface ConfigLockLease {
  /** Aborts immediately when the lease heartbeat loses ownership or the lease deadline expires. */
  readonly signal: AbortSignal;
  /** Returns false once the lease is known lost or locally past its expiry deadline. */
  readonly isHeld: () => boolean;
  /** Fence check: throws ConfigLeaseLostError if this holder no longer owns the lease. */
  readonly assertLeaseHeld: () => void;
}

export function configLockKey(panelId: string, configUsername: string): bigint {
  const digest = crypto
    .createHash('sha256')
    .update(`RebeccaSellBot:config_mutation:${panelId}:${configUsername.toLowerCase()}`)
    .digest();
  const unsigned = digest.readBigUInt64BE(0);
  return BigInt.asIntN(64, unsigned);
}

export interface ConfigLockOptions {
  leaseMs?: number;
  heartbeatMs?: number;
}

/**
 * Acquire a per-config row lease in `config_mutation_leases` without pinning a
 * main PostgreSQL pool socket across long-running Rebecca HTTP requests.
 *
 * Each acquire/heartbeat/release executes a single short statement on `getPool()`,
 * so concurrent `fn()` database transactions can never self-deadlock the pool.
 *
 * Lease-loss fencing: heartbeat renewals inspect `RETURNING "owner_id"`; if 0 rows
 * are updated (or the local lease window elapses without renewal), the provided
 * `lease.signal` aborts and `lease.assertLeaseHeld()` throws `ConfigLeaseLostError`
 * so callers can abort before destructive remote panel mutations.
 */
export async function withConfigLock<T>(
  panelId: string,
  configUsername: string,
  fn: (lease: ConfigLockLease) => Promise<T>,
  options: ConfigLockOptions = {}
): Promise<T> {
  const lockKey = configLockKey(panelId, configUsername).toString();
  const ownerId = crypto.randomUUID();
  const leaseMs = Math.max(5_000, Math.trunc(options.leaseMs ?? DEFAULT_CONFIG_LEASE_MS));
  const heartbeatMs = Math.max(
    1_000,
    Math.min(
      Math.trunc(options.heartbeatMs ?? DEFAULT_CONFIG_LEASE_HEARTBEAT_MS),
      Math.floor(leaseMs / 2)
    )
  );

  let pool: ReturnType<typeof getPool>;
  try {
    pool = getPool();
  } catch (err: unknown) {
    throw new Error('CONFIG_MUTATION_LOCK_UNAVAILABLE', { cause: err });
  }

  const acquire = await pool
    .query<{ owner_id: string }>(
      `INSERT INTO "config_mutation_leases" ("lock_key", "owner_id", "acquired_at", "lease_expires_at")
       VALUES ($1, $2, now(), now() + ($3::bigint * interval '1 millisecond'))
       ON CONFLICT ("lock_key") DO UPDATE
       SET "owner_id" = EXCLUDED."owner_id",
           "acquired_at" = now(),
           "lease_expires_at" = EXCLUDED."lease_expires_at"
       WHERE "config_mutation_leases"."lease_expires_at" <= now()
       RETURNING "owner_id"`,
      [lockKey, ownerId, leaseMs]
    )
    .catch((err: unknown) => {
      throw new Error('CONFIG_MUTATION_LOCK_UNAVAILABLE', { cause: err });
    });

  if (acquire.rows[0]?.owner_id !== ownerId) {
    throw new ConfigMutationBusyError('CONFIG_MUTATION_BUSY');
  }

  let released = false;
  let renewing = false;
  let leaseLost = false;
  let lastRenewedAt = Date.now();
  const leaseAbort = new AbortController();

  const markLeaseLost = (reason: string): void => {
    if (leaseLost) return;
    leaseLost = true;
    clearInterval(heartbeat);
    const error = new ConfigLeaseLostError(panelId, configUsername);
    logger.warn(
      { panelId, configUsername, reason },
      'Config mutation lease lost; aborting lease holder'
    );
    if (!leaseAbort.signal.aborted) {
      leaseAbort.abort(error);
    }
  };

  const isHeld = (): boolean => {
    if (leaseLost || leaseAbort.signal.aborted) return false;
    if (Date.now() - lastRenewedAt >= leaseMs) {
      markLeaseLost('local_lease_deadline_exceeded');
      return false;
    }
    return true;
  };

  const assertLeaseHeld = (): void => {
    if (!isHeld()) {
      throw new ConfigLeaseLostError(panelId, configUsername);
    }
  };

  const lease: ConfigLockLease = {
    signal: leaseAbort.signal,
    isHeld,
    assertLeaseHeld,
  };

  const heartbeat = setInterval(() => {
    if (released || renewing || leaseLost) return;
    renewing = true;
    void pool
      .query<{ owner_id: string }>(
        `UPDATE "config_mutation_leases"
         SET "lease_expires_at" = now() + ($3::bigint * interval '1 millisecond')
         WHERE "lock_key" = $1 AND "owner_id" = $2 AND "lease_expires_at" > now()
         RETURNING "owner_id"`,
        [lockKey, ownerId, leaseMs]
      )
      .then((result) => {
        if (released) return;
        const updatedRows = Array.isArray(result.rows)
          ? result.rows.length
          : typeof result.rowCount === 'number'
            ? result.rowCount
            : 0;
        if (updatedRows === 0) {
          markLeaseLost('heartbeat_zero_rows_updated');
          return;
        }
        lastRenewedAt = Date.now();
      })
      .catch((err: unknown) => {
        logger.warn({ err, panelId, configUsername }, 'Failed to renew config mutation lease');
        if (Date.now() - lastRenewedAt >= leaseMs) {
          markLeaseLost('heartbeat_renewal_expired');
        }
      })
      .finally(() => {
        renewing = false;
      });
  }, heartbeatMs);
  heartbeat.unref?.();

  try {
    return await fn(lease);
  } finally {
    released = true;
    clearInterval(heartbeat);
    try {
      const result = await pool.query(
        `DELETE FROM "config_mutation_leases" WHERE "lock_key" = $1 AND "owner_id" = $2`,
        [lockKey, ownerId]
      );
      if (!leaseLost && typeof result.rowCount === 'number' && result.rowCount === 0) {
        logger.warn(
          { panelId, configUsername },
          'Config mutation lease was no longer owned during release'
        );
      }
    } catch (err: unknown) {
      logger.error(
        { err, panelId, configUsername },
        'Failed to release config mutation lease; it will expire automatically'
      );
    }
  }
}
