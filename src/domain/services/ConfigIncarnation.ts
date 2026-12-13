import { and, eq, isNull } from 'drizzle-orm';
import { getDb } from '../../infra/db.js';
import { logger } from '../../infra/logger.js';
import { notificationDeliveries, purchaseIntents, userConfigs } from '../../infra/schema.js';
import {
  hasValidRemoteUserId,
  rebeccaGetUser,
  type RebeccaService,
  type RebeccaUserDetail,
  type RebeccaUserListItem,
} from './RebeccaService.js';
import {
  purchaseOwnershipMarker,
  remoteFingerprint,
  trialOwnershipMarker,
} from './RebeccaOwnership.js';

export type IncarnationConfigRecord = Pick<
  typeof userConfigs.$inferSelect,
  'id' | 'telegramId' | 'panelId' | 'configUsername' | 'subUrl' | 'remoteCreatedAt'
> & {
  remoteUserId?: number | null;
};

/**
 * The users-list endpoint already contains every immutable/credential field
 * needed for the common verification path. `note` exists only on full user
 * detail responses, so it stays optional and is used as an additional legacy
 * continuity proof when available.
 */
export type IncarnationRemoteRecord = Pick<
  RebeccaUserDetail,
  'created_at' | 'subscription_url' | 'subscription_urls'
> &
  Partial<Pick<RebeccaUserDetail, 'note' | 'id' | 'username' | 'key_subscription_url'>>;

export class ConfigIncarnationMismatchError extends Error {
  constructor() {
    super('CONFIG_INCARNATION_MISMATCH');
    this.name = 'ConfigIncarnationMismatchError';
  }
}

export class ConfigIncarnationUnverifiedError extends Error {
  constructor() {
    super('CONFIG_INCARNATION_UNVERIFIED');
    this.name = 'ConfigIncarnationUnverifiedError';
  }
}

/**
 * Opportunistically backfill `user_configs.remote_user_id` once a remote user's
 * incarnation has been verified. Never throws on unique conflicts or partial
 * test DB mocks because the caller has already established identity via
 * `remote_created_at`.
 */
export async function backfillRemoteUserIdBestEffort(
  config: { id?: string; remoteUserId?: number | null },
  remoteUserId: number | null | undefined
): Promise<boolean> {
  if (!config.id || !hasValidRemoteUserId(remoteUserId)) return false;
  if (hasValidRemoteUserId(config.remoteUserId)) return false;
  try {
    const db = getDb();
    const [updated] = await db
      .update(userConfigs)
      .set({ remoteUserId, updatedAt: new Date() })
      .where(and(eq(userConfigs.id, config.id), isNull(userConfigs.remoteUserId)))
      .returning({ remoteUserId: userConfigs.remoteUserId });
    if (updated?.remoteUserId === remoteUserId) {
      config.remoteUserId = remoteUserId;
      return true;
    }
  } catch (err) {
    logger.debug(
      {
        configId: config.id,
        remoteUserId,
        errorName: err instanceof Error ? err.name : typeof err,
      },
      'Skipped opportunistic remote_user_id backfill'
    );
  }
  return false;
}

/**
 * Verify that a local binding still refers to the same immutable Rebecca user.
 *
 * Bindings created before the incarnation migration have no stored fingerprint.
 * They are upgraded only when we can prove continuity using data the old bot
 * already knew: the exact subscription credential, the purchase ownership note,
 * or the deterministic trial ownership note.  A username match alone is never
 * enough because Rebecca usernames may be reused after deletion.
 */
export async function verifyOrEstablishConfigIncarnation(
  config: IncarnationConfigRecord,
  remote: IncarnationRemoteRecord
): Promise<string> {
  const localRemoteId = hasValidRemoteUserId(config.remoteUserId) ? config.remoteUserId : null;
  const remoteId = hasValidRemoteUserId(remote.id) ? remote.id : null;
  if (localRemoteId !== null && remoteId !== null && localRemoteId !== remoteId) {
    throw new ConfigIncarnationMismatchError();
  }

  const fingerprint = remoteFingerprint(remote);
  const stored = config.remoteCreatedAt?.trim() || null;

  if (stored?.startsWith('created:')) {
    if (stored !== fingerprint) throw new ConfigIncarnationMismatchError();
    if (localRemoteId === null && remoteId !== null) {
      await backfillRemoteUserIdBestEffort(config, remoteId);
    }
    return fingerprint;
  }

  // `sub:` was used briefly as a fallback by the first hardening pass.  It is
  // mutable when revoke_sub rotates credentials, so treat it like an unverified
  // legacy binding and upgrade it only after independent continuity proof.
  if (!(await legacyBindingProvesContinuity(config, remote))) {
    throw new ConfigIncarnationUnverifiedError();
  }

  const db = getDb();
  const [updated] = await db
    .update(userConfigs)
    .set({ remoteCreatedAt: fingerprint, updatedAt: new Date() })
    .where(and(eq(userConfigs.id, config.id), isNull(userConfigs.remoteCreatedAt)))
    .returning({ remoteCreatedAt: userConfigs.remoteCreatedAt });

  if (updated?.remoteCreatedAt === fingerprint) {
    config.remoteCreatedAt = fingerprint;
    if (localRemoteId === null && remoteId !== null) {
      await backfillRemoteUserIdBestEffort(config, remoteId);
    }
    return fingerprint;
  }

  // A concurrent verifier may have won the conditional update, or an old
  // `sub:` fingerprint may need replacement.  Re-read before deciding.
  const [current] = await db
    .select({ remoteCreatedAt: userConfigs.remoteCreatedAt })
    .from(userConfigs)
    .where(eq(userConfigs.id, config.id))
    .limit(1);
  const currentFingerprint = current?.remoteCreatedAt?.trim() || null;

  if (currentFingerprint === fingerprint) {
    config.remoteCreatedAt = fingerprint;
    if (localRemoteId === null && remoteId !== null) {
      await backfillRemoteUserIdBestEffort(config, remoteId);
    }
    return fingerprint;
  }

  if (stored?.startsWith('sub:') && currentFingerprint === stored) {
    const [replaced] = await db
      .update(userConfigs)
      .set({ remoteCreatedAt: fingerprint, updatedAt: new Date() })
      .where(and(eq(userConfigs.id, config.id), eq(userConfigs.remoteCreatedAt, stored)))
      .returning({ remoteCreatedAt: userConfigs.remoteCreatedAt });
    if (replaced?.remoteCreatedAt === fingerprint) {
      config.remoteCreatedAt = fingerprint;
      if (localRemoteId === null && remoteId !== null) {
        await backfillRemoteUserIdBestEffort(config, remoteId);
      }
      return fingerprint;
    }
  }

  // If the row disappeared, ownership changed, or another fingerprint was
  // established concurrently, never mutate the remote account on stale proof.
  if (currentFingerprint && currentFingerprint !== fingerprint) {
    throw new ConfigIncarnationMismatchError();
  }
  throw new ConfigIncarnationUnverifiedError();
}

/**
 * Deterministic fail-closed matcher used during HTTP 409 ambiguous-username
 * recovery. Returns a single verified candidate or `null` if zero or multiple
 * candidates match.
 */
export async function matchRemoteCandidateForConfig(
  config: IncarnationConfigRecord,
  candidates: RebeccaUserListItem[],
  service?: Pick<RebeccaService, 'getUser'> &
    Partial<Pick<RebeccaService, 'getUserRef' | 'getUserById'>>
): Promise<RebeccaUserListItem | RebeccaUserDetail | null> {
  if (candidates.length === 0) return null;

  if (hasValidRemoteUserId(config.remoteUserId)) {
    const byId = candidates.filter((candidate) => candidate.id === config.remoteUserId);
    return byId.length === 1 ? byId[0]! : null;
  }

  let pool: RebeccaUserListItem[] = candidates;
  const stored = config.remoteCreatedAt?.trim() || null;
  if (stored?.startsWith('created:')) {
    pool = pool.filter((candidate) => {
      try {
        return remoteFingerprint(candidate) === stored;
      } catch {
        return false;
      }
    });
    if (pool.length === 0) return null;
    if (pool.length === 1) return pool[0]!;
  }

  const bySubUrl = pool.filter((candidate) =>
    subscriptionCredentialMatches(config.subUrl, candidate)
  );
  if (bySubUrl.length === 1) return bySubUrl[0]!;
  if (bySubUrl.length > 1) {
    pool = bySubUrl;
  }

  // Final deterministic proof: inspect full detail `note` markers by numeric ID
  // when the candidate list is bounded.
  if (service && pool.length > 0 && pool.length <= 10) {
    const verifiedDetails: RebeccaUserDetail[] = [];
    for (const candidate of pool) {
      if (!hasValidRemoteUserId(candidate.id)) continue;
      try {
        const detail = await rebeccaGetUser(service, {
          username: candidate.username,
          remoteUserId: candidate.id,
        });
        if (await legacyBindingProvesContinuity(config, detail)) {
          verifiedDetails.push(detail);
        }
      } catch {
        // Ignore individual lookup errors; fail closed if ambiguous.
      }
    }
    if (verifiedDetails.length === 1) return verifiedDetails[0]!;
  }

  return null;
}

/**
 * Pure, DB-free incarnation check used by bulk sync / notifier loops before
 * backfilling `remote_user_id` or choosing between duplicate-username remote
 * candidates. Returns `true` only when `remote` provably matches `config` via
 * `remoteUserId`, `remoteCreatedAt`, or subscription credential URL.
 */
export function remoteMatchesLocalIncarnationWithoutDb(
  config: Pick<IncarnationConfigRecord, 'remoteCreatedAt' | 'subUrl' | 'remoteUserId'>,
  remote: IncarnationRemoteRecord
): boolean {
  if (hasValidRemoteUserId(config.remoteUserId) && hasValidRemoteUserId(remote.id)) {
    return config.remoteUserId === remote.id;
  }
  const stored = config.remoteCreatedAt?.trim() || null;
  if (stored?.startsWith('created:')) {
    try {
      return remoteFingerprint(remote) === stored;
    } catch {
      return false;
    }
  }
  return subscriptionCredentialMatches(config.subUrl, remote);
}

/**
 * Select a remote user from a bulk panel snapshot (`byId` + `byUsername` list)
 * without letting duplicate usernames silently overwrite each other.
 * When multiple remote accounts share `configUsername` and `remoteUserId` is
 * absent, returns a candidate ONLY if exactly one matches the local incarnation
 * fingerprint / subscription URL; otherwise returns `undefined` (fail-closed).
 */
export function selectBulkRemoteCandidate<T extends IncarnationRemoteRecord>(
  config: Pick<
    IncarnationConfigRecord,
    'configUsername' | 'remoteCreatedAt' | 'subUrl' | 'remoteUserId'
  >,
  snapshot: { byId: ReadonlyMap<number, T>; byUsername: ReadonlyMap<string, T[]> }
): T | undefined {
  if (hasValidRemoteUserId(config.remoteUserId)) {
    const byId = snapshot.byId.get(config.remoteUserId);
    if (byId) return byId;
  }
  const candidates = snapshot.byUsername.get(config.configUsername);
  if (!candidates || candidates.length === 0) return undefined;
  if (candidates.length === 1) {
    const only = candidates[0]!;
    if (
      hasValidRemoteUserId(config.remoteUserId) &&
      hasValidRemoteUserId(only.id) &&
      config.remoteUserId !== only.id
    ) {
      return undefined;
    }
    return only;
  }
  const verified = candidates.filter((candidate) =>
    remoteMatchesLocalIncarnationWithoutDb(config, candidate)
  );
  return verified.length === 1 ? verified[0] : undefined;
}

/**
 * Safely migrate `notification_deliveries` rows for one config owner during a
 * verified rename without risking a composite-PK (`telegram_id`, `panel_id`,
 * `config_username`, `notification_type`) 23505 violation or touching another
 * user's historical delivery rows.
 */
export async function migrateNotificationDeliveriesOnRename(
  executor: Pick<ReturnType<typeof getDb>, 'delete' | 'update'>,
  params: {
    telegramId: number;
    panelId: string;
    fromUsername: string;
    toUsername: string;
    observedAt: Date;
  }
): Promise<void> {
  if (!params.fromUsername || !params.toUsername || params.fromUsername === params.toUsername) {
    return;
  }
  await executor
    .delete(notificationDeliveries)
    .where(
      and(
        eq(notificationDeliveries.telegramId, params.telegramId),
        eq(notificationDeliveries.panelId, params.panelId),
        eq(notificationDeliveries.configUsername, params.toUsername)
      )
    );
  await executor
    .update(notificationDeliveries)
    .set({ configUsername: params.toUsername, updatedAt: params.observedAt })
    .where(
      and(
        eq(notificationDeliveries.telegramId, params.telegramId),
        eq(notificationDeliveries.panelId, params.panelId),
        eq(notificationDeliveries.configUsername, params.fromUsername)
      )
    );
}

async function legacyBindingProvesContinuity(
  config: IncarnationConfigRecord,
  remote: IncarnationRemoteRecord
): Promise<boolean> {
  if (subscriptionCredentialMatches(config.subUrl, remote)) return true;

  if (remote.note === trialOwnershipMarker(config.telegramId, config.configUsername)) {
    return true;
  }

  const recentPurchases = await getDb()
    .select({ id: purchaseIntents.id })
    .from(purchaseIntents)
    .where(
      and(
        eq(purchaseIntents.telegramId, config.telegramId),
        eq(purchaseIntents.panelId, config.panelId),
        eq(purchaseIntents.configUsername, config.configUsername),
        eq(purchaseIntents.type, 'new_config'),
        eq(purchaseIntents.status, 'completed')
      )
    )
    .limit(3);

  return recentPurchases.some((purchase) => remote.note === purchaseOwnershipMarker(purchase.id));
}

function subscriptionCredentialMatches(
  localSubUrl: string | null,
  remote: Pick<RebeccaUserDetail, 'subscription_url' | 'subscription_urls'> &
    Partial<Pick<RebeccaUserDetail, 'key_subscription_url'>>
): boolean {
  const local = normalizeSubscriptionUrlForIdentity(localSubUrl);
  if (!local) return false;
  const candidates = [
    remote.subscription_url,
    remote.key_subscription_url,
    ...Object.values(remote.subscription_urls ?? {}),
  ];
  return candidates.some((candidate) => normalizeSubscriptionUrlForIdentity(candidate) === local);
}

function normalizeSubscriptionUrlForIdentity(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}
