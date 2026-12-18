import { sql } from 'drizzle-orm';
import { userConfigs } from '../../infra/schema.js';
import type { RebeccaUserDetail } from './RebeccaService.js';
import { normalizeDataLimit } from './TrafficLimit.js';

export { normalizeDataLimit };

export type ConfigLifecycleObservation = Pick<
  RebeccaUserDetail,
  'status' | 'data_limit' | 'expire' | 'used_traffic' | 'on_hold_expire_duration'
>;

export type PreviousConfigLifecycle = {
  panelStatus?: string | null;
  panelDataLimit?: number | null;
  panelExpire?: number | null;
  panelOnHoldExpireDuration?: number | null;
  limitedSince?: Date | null;
};

export const SUBSCRIPTION_SYNC_HEARTBEAT_MS = 60 * 60 * 1000; // 1 hour

export type ConfigLifecycleSnapshotComparable = {
  panelStatus?: string | null;
  panelDataLimit?: number | bigint | null;
  panelUsedTraffic?: number | bigint | null;
  panelExpire?: number | bigint | null;
  panelOnHoldExpireDuration?: number | bigint | null;
  limitedSince?: Date | string | null;
  subUrl?: string | null;
  remoteUserId?: number | bigint | null;
  configUsername?: string | null;
  remoteCreatedAt?: string | null;
};

function toNullableNumber(value: number | bigint | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return Number(value);
}

function toNullableTimestampMs(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Returns true if any persisted operational field differs between the current
 * `user_configs` row and a candidate lifecycle update payload. Used to suppress
 * redundant UPDATEs (dead tuple write amplification) during periodic syncs.
 */
export function hasConfigLifecycleChanged(
  current: ConfigLifecycleSnapshotComparable,
  next: ConfigLifecycleSnapshotComparable
): boolean {
  if (
    next.panelStatus !== undefined &&
    (current.panelStatus ?? null) !== (next.panelStatus ?? null)
  ) {
    return true;
  }
  if (
    next.panelDataLimit !== undefined &&
    toNullableNumber(current.panelDataLimit) !== toNullableNumber(next.panelDataLimit)
  ) {
    return true;
  }
  if (
    next.panelUsedTraffic !== undefined &&
    toNullableNumber(current.panelUsedTraffic) !== toNullableNumber(next.panelUsedTraffic)
  ) {
    return true;
  }
  if (
    next.panelExpire !== undefined &&
    toNullableNumber(current.panelExpire) !== toNullableNumber(next.panelExpire)
  ) {
    return true;
  }
  if (
    next.panelOnHoldExpireDuration !== undefined &&
    toNullableNumber(current.panelOnHoldExpireDuration) !==
      toNullableNumber(next.panelOnHoldExpireDuration)
  ) {
    return true;
  }
  if (
    next.limitedSince !== undefined &&
    toNullableTimestampMs(current.limitedSince) !== toNullableTimestampMs(next.limitedSince)
  ) {
    return true;
  }
  if (next.subUrl !== undefined && (current.subUrl ?? null) !== (next.subUrl ?? null)) {
    return true;
  }
  if (
    next.remoteUserId !== undefined &&
    toNullableNumber(current.remoteUserId) !== toNullableNumber(next.remoteUserId)
  ) {
    return true;
  }
  if (next.configUsername !== undefined && current.configUsername !== next.configUsername) {
    return true;
  }
  if (
    next.remoteCreatedAt !== undefined &&
    (current.remoteCreatedAt ?? null) !== (next.remoteCreatedAt ?? null)
  ) {
    return true;
  }
  return false;
}

/**
 * Returns true when `lastSyncedAt` is missing or older than the periodic
 * heartbeat window (`SUBSCRIPTION_SYNC_HEARTBEAT_MS`, default 1 hour).
 */
export function isConfigSyncHeartbeatDue(
  lastSyncedAt: Date | string | null | undefined,
  observedAt: Date,
  heartbeatMs = SUBSCRIPTION_SYNC_HEARTBEAT_MS
): boolean {
  const lastMs = toNullableTimestampMs(lastSyncedAt);
  if (lastMs === null) return true;
  return observedAt.getTime() - lastMs >= heartbeatMs;
}

/** Values observed from Rebecca that are safe to cache alongside a local binding. */
export function observedConfigLifecycle(
  remote: ConfigLifecycleObservation,
  observedAt = new Date(),
  previous?: PreviousConfigLifecycle | null
) {
  const onHoldDuration =
    remote.status === 'on_hold' &&
    typeof remote.on_hold_expire_duration === 'number' &&
    Number.isSafeInteger(remote.on_hold_expire_duration) &&
    remote.on_hold_expire_duration > 0
      ? remote.on_hold_expire_duration
      : null;

  const panelDataLimit = normalizeDataLimit(remote.data_limit) ?? null;
  const limitedSince =
    remote.status === 'limited'
      ? previous?.panelStatus === 'limited'
        ? (previous.limitedSince ?? observedAt)
        : observedAt
      : null;

  const lifecycleChanged =
    !previous ||
    previous.panelStatus !== remote.status ||
    (previous.panelDataLimit !== undefined && previous.panelDataLimit !== panelDataLimit) ||
    (previous.panelExpire !== undefined && previous.panelExpire !== remote.expire) ||
    (previous.panelOnHoldExpireDuration !== undefined &&
      previous.panelOnHoldExpireDuration !== onHoldDuration);

  return {
    panelStatus: remote.status,
    panelDataLimit,
    panelUsedTraffic: remote.used_traffic,
    panelExpire: remote.expire,
    panelOnHoldExpireDuration: onHoldDuration,
    limitedSince,
    lastSyncedAt: observedAt,
    ...(lifecycleChanged ? { updatedAt: observedAt } : {}),
  };
}

/** Preserve the last known limits while recording a terminal missing observation. */
export function deletedConfigLifecycle(observedAt = new Date()) {
  return {
    panelStatus: 'deleted' as const,
    limitedSince: null,
    lastSyncedAt: observedAt,
    updatedAt: observedAt,
  };
}

/** SQL expression used transactionally after a lifecycle-affecting config write. */
export function activeConfigCountSql(telegramId: number) {
  return sql`(
    SELECT COUNT(*)::integer FROM ${userConfigs}
    WHERE ${userConfigs.telegramId} = ${telegramId}
      AND ${userConfigs.panelStatus} = 'active'
  )`;
}

export type ConfigTrafficAndStatusSource = {
  panelStatus?: string | null;
  panelDataLimit?: number | bigint | null;
  panelUsedTraffic?: number | bigint | null;
  panelExpire?: number | bigint | null;
};

export type RemoteUserDetailSource = {
  status?: string | null;
  data_limit?: number | null;
  used_traffic?: number | null;
  expire?: number | null;
};

export type CalculatedTraffic = {
  dataLimit: number | null;
  usedTraffic: number | null;
  remainingBytes: number | null;
  isUnlimited: boolean;
  isCached: boolean;
  isUnavailable: boolean;
};

export function calculateTraffic(
  remote?: RemoteUserDetailSource | null,
  local?: ConfigTrafficAndStatusSource | null
): CalculatedTraffic {
  let rawLimit: number | bigint | null | undefined = null;
  let usedTraffic: number | null = null;
  let isCached = false;

  if (remote) {
    rawLimit = remote.data_limit;
    usedTraffic = remote.used_traffic ?? null;
    isCached = false;
  } else if (local) {
    rawLimit = local.panelDataLimit;
    usedTraffic = local.panelUsedTraffic != null ? Number(local.panelUsedTraffic) : null;
    isCached = true;
  }

  const normalized = normalizeDataLimit(rawLimit);
  const dataLimit = normalized ?? null;
  const isUnlimited = dataLimit == null;
  const isUnavailable = !remote && local?.panelUsedTraffic == null && local?.panelDataLimit == null;
  const remainingBytes =
    dataLimit == null || usedTraffic == null ? null : Math.max(0, dataLimit - usedTraffic);

  return {
    dataLimit,
    usedTraffic,
    remainingBytes,
    isUnlimited,
    isCached,
    isUnavailable,
  };
}

export function isConfigActive(
  remote?: RemoteUserDetailSource | null,
  local?: ConfigTrafficAndStatusSource | null,
  nowSeconds = Math.floor(Date.now() / 1000)
): boolean {
  const status = remote?.status ?? local?.panelStatus;
  if (!status || status !== 'active') return false;

  const expire = remote?.expire ?? (local?.panelExpire != null ? Number(local.panelExpire) : null);
  if (expire != null && expire <= nowSeconds) return false;

  const traffic = calculateTraffic(remote, local);
  if (
    traffic.dataLimit != null &&
    traffic.usedTraffic != null &&
    traffic.usedTraffic >= traffic.dataLimit
  ) {
    return false;
  }

  return true;
}
