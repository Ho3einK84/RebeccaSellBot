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
 */
export async function withConfigLock<T>(
  panelId: string,
  configUsername: string,
  fn: () => Promise<T>,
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
  const heartbeat = setInterval(() => {
    if (released || renewing) return;
    renewing = true;
    void pool
      .query(
        `UPDATE "config_mutation_leases"
         SET "lease_expires_at" = now() + ($3::bigint * interval '1 millisecond')
         WHERE "lock_key" = $1 AND "owner_id" = $2`,
        [lockKey, ownerId, leaseMs]
      )
      .catch((err: unknown) => {
        logger.warn({ err, panelId, configUsername }, 'Failed to renew config mutation lease');
      })
      .finally(() => {
        renewing = false;
      });
  }, heartbeatMs);
  heartbeat.unref?.();

  try {
    return await fn();
  } finally {
    released = true;
    clearInterval(heartbeat);
    try {
      const result = await pool.query(
        `DELETE FROM "config_mutation_leases" WHERE "lock_key" = $1 AND "owner_id" = $2`,
        [lockKey, ownerId]
      );
      if (typeof result.rowCount === 'number' && result.rowCount === 0) {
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
