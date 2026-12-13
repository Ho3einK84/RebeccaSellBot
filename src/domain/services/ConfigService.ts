/**
 * ConfigService — manages config naming, counter sync, and sub-link claiming.
 *
 * Layering: all Rebecca API calls go through RebeccaService.
 * No direct RebeccaApiClient imports.
 */
import { getDb } from '../../infra/db.js';
import {
  auditLogs,
  configCounters,
  configReconciliationIssues,
  notificationDeliveries,
  purchaseIntents,
  rebeccaPanelServices,
  refundIntents,
  trialClaims,
  userConfigs,
  userGroups,
  users,
  type ConfigDisabledReason,
} from '../../infra/schema.js';
import { withConfigLock, type ConfigLockLease } from './ConfigLock.js';
import { resolveEffectivePolicyFromRows } from './UserGroupService.js';
import {
  hasValidRemoteUserId,
  RebeccaApiError,
  rebeccaDeleteUser,
  rebeccaDisableUser,
  rebeccaEnableUser,
  rebeccaGetUser,
  rebeccaGetUserOnlineIps,
  rebeccaGetUserUsage,
  rebeccaPatchUser,
  rebeccaResetUserTraffic,
  rebeccaResolveAmbiguousUsername,
  rebeccaRevokeSubscription,
  rebeccaUpdateUser,
  type RebeccaDataLimitResetStrategy,
  type RebeccaPatchUserPayload,
  type RebeccaService,
  type RebeccaUpdateUserPayload,
  type RebeccaUserDetail,
  type RebeccaUserListItem,
  type RebeccaUserIpsResponse,
  type RebeccaUserUsageQueryOptions,
  type RebeccaUserUsageResponse,
} from './RebeccaService.js';
import type { RebeccaPanelRegistry } from './RebeccaPanelRegistry.js';
import {
  normalizeRebeccaPanelAccess,
  isRebeccaPanelRegistryAccess,
  type NormalizedRebeccaPanelAccess,
} from './RebeccaPanelAccess.js';
import type { TranslationService } from './TranslationService.js';
import { remoteFingerprint } from './RebeccaOwnership.js';
import {
  backfillRemoteUserIdBestEffort,
  ConfigIncarnationMismatchError,
  ConfigIncarnationUnverifiedError,
  matchRemoteCandidateForConfig,
  migrateNotificationDeliveriesOnRename,
  verifyOrEstablishConfigIncarnation,
} from './ConfigIncarnation.js';
import { logger } from '../../infra/logger.js';
import crypto from 'crypto';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import {
  activeConfigCountSql,
  deletedConfigLifecycle,
  observedConfigLifecycle,
} from './ConfigLifecycle.js';

const CREDENTIAL_KEY_RE = /^[a-f0-9-]{16,128}$/i;
const OPAQUE_SUBSCRIPTION_TOKEN_RE = /^(?=.*[a-z])(?=.*[A-Z])[A-Za-z0-9_-]{15,}$/;
const URL_CANDIDATE_RE = /https:\/\/[^\s<>"'`\\]+/giu;
const CLAIM_COOLDOWN_MS = 30_000;
const CLAIM_SEARCH_LIMIT = 10;
const MAX_REBECCA_USERNAME_LENGTH = 32;
const MIN_REBECCA_USERNAME_LENGTH = 3;
const MAX_COUNTER = 2_147_483_647;
const CUSTOM_NAME_SUFFIX_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const CUSTOM_NAME_COLLISION_ATTEMPTS = 10;

export const CUSTOM_SERVICE_NAME_RE = /^[a-z][a-z0-9_]{2,20}$/u;
export const MAX_CONFIG_USER_LABEL_LENGTH = 40;
const ADMIN_RENAME_USERNAME_RE = /^[A-Za-z0-9._@-]{3,32}$/u;
const MAX_SPEED_LIMIT_KBPS = 10_000_000;
const VALID_DATA_LIMIT_RESET_STRATEGIES = new Set<RebeccaDataLimitResetStrategy>([
  'no_reset',
  'day',
  'week',
  'month',
  'year',
]);

export type SanitizeConfigUserLabelResult =
  { valid: true; value: string | null } | { valid: false; reason: 'too_long' | 'invalid' };

export class ConfigLabelValidationError extends Error {
  constructor(public readonly reason: 'too_long' | 'invalid') {
    super(reason === 'too_long' ? 'USER_LABEL_TOO_LONG' : 'INVALID_USER_LABEL');
    this.name = 'ConfigLabelValidationError';
  }
}

export type ConfigStatusActor = ConfigDisabledReason;

export interface ConfigStatusChangeOptions {
  actor?: ConfigStatusActor;
}

export type ConfigSuspensionReason = 'admin' | 'void_receipt' | 'negative_balance';

export class ConfigSuspendedByAdminError extends Error {
  constructor(
    readonly reason: ConfigSuspensionReason = 'admin',
    message = 'CONFIG_SUSPENDED_BY_ADMIN'
  ) {
    super(message);
    this.name = 'ConfigSuspendedByAdminError';
  }
}

function resolveConfigStatusActor(
  input?: ConfigStatusChangeOptions | ConfigStatusActor
): ConfigStatusActor {
  if (input === 'user' || input === 'admin' || input === 'void_receipt') {
    return input;
  }
  if (input?.actor === 'user' || input?.actor === 'admin' || input?.actor === 'void_receipt') {
    return input.actor;
  }
  return 'admin';
}

function notificationDeliveryUsernameMatch(configUsername: string) {
  const escaped = configUsername.replace(/[\\%_]/gu, '\\$&');
  return or(
    eq(notificationDeliveries.configUsername, configUsername),
    sql`${notificationDeliveries.configUsername} LIKE ${`${escaped}#%`} ESCAPE '\\'`
  );
}

function isStrippedLabelChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code <= 0x1f) {
    return code !== 0x09 && code !== 0x0a && code !== 0x0d;
  }
  return (
    code === 0x7f ||
    code === 0x200b ||
    (code >= 0x200d && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}

/**
 * Sanitize and validate an optional user-supplied service label (`max 40` chars).
 * Preserves Persian ZWNJ (`\u200c`) while stripping control and directional
 * override characters and collapsing repeated whitespace/newlines.
 */
export function sanitizeConfigUserLabel(
  raw: string | null | undefined
): SanitizeConfigUserLabelResult {
  if (raw === null || raw === undefined) {
    return { valid: true, value: null };
  }
  if (typeof raw !== 'string') {
    return { valid: false, reason: 'invalid' };
  }
  const cleaned = [...raw]
    .filter((ch) => !isStrippedLabelChar(ch))
    .join('')
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/\s{2,}/gu, ' ')
    .trim();

  if (!cleaned) {
    return { valid: true, value: null };
  }
  if ([...cleaned].length > MAX_CONFIG_USER_LABEL_LENGTH) {
    return { valid: false, reason: 'too_long' };
  }
  return { valid: true, value: cleaned };
}

/** Normalize and validate a customer-supplied custom service name. */
export function normalizeCustomServiceName(raw: string): string | null {
  const normalized = raw
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff`]/gu, '')
    .replace(/[۰-۹]/gu, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/gu, (d) => String(d.charCodeAt(0) - 0x0660))
    .trim()
    .toLowerCase();
  if (!CUSTOM_SERVICE_NAME_RE.test(normalized)) return null;
  // Disallow large numeric suffixes (>= 7 digits) that could spoof Telegram IDs or poison counters.
  if (/_\d{7,}$/u.test(normalized)) return null;
  return normalized;
}

/** Check whether a custom naming template includes a random uniqueness token. */
export function templateHasRandomToken(template: string): boolean {
  return (
    template.includes('{random4}') ||
    template.includes('{random6}') ||
    template.includes('{random8}')
  );
}

/**
 * Determine whether a custom naming template requires sequential counter
 * generation. Templates that already include `{random4}`, `{random6}`, or
 * `{random8}` without `{counter}` are collision-resistant on their own and
 * must not have an extra `_{counter}` appended.
 */
export function templateUsesCounter(template: string): boolean {
  return template.includes('{counter}') || !templateHasRandomToken(template);
}

function randomAlphanumericSuffix(length: number): string {
  const bytes = crypto.randomBytes(length);
  let suffix = '';
  for (let i = 0; i < length; i += 1) {
    suffix += CUSTOM_NAME_SUFFIX_ALPHABET[bytes[i]! % CUSTOM_NAME_SUFFIX_ALPHABET.length];
  }
  return suffix;
}

export type SubscriptionClaimResult = {
  success: boolean;
  messageKey: string;
  username?: string;
  panelId?: string;
};

export type AutoRenewPreference = {
  autoRenewEnabled: boolean;
  autoRenewPackageId: string | null;
  autoRenewPrice: number | null;
};

type ConfigRecord = typeof userConfigs.$inferSelect;
export type ConfigRemoteReference = Pick<ConfigRecord, 'panelId' | 'configUsername'> &
  Partial<Pick<ConfigRecord, 'id' | 'telegramId' | 'remoteUserId' | 'subUrl' | 'remoteCreatedAt'>>;

export class ConfigService {
  private readonly claimCooldowns = new Map<number, number>();
  private readonly counterSyncedPanels = new Set<string>();
  private readonly legacySinglePanel: boolean;

  constructor(
    panels: RebeccaPanelRegistry | RebeccaService,
    private translationService: TranslationService
  ) {
    this.legacySinglePanel = !isRebeccaPanelRegistryAccess(panels);
    this.panels = normalizeRebeccaPanelAccess(panels);
  }

  private readonly panels: NormalizedRebeccaPanelAccess;
  private readonly invalidationHooks: Array<(telegramId: number) => void> = [];

  registerInvalidationHook(hook: (telegramId: number) => void): void {
    this.invalidationHooks.push(hook);
  }

  private notifyInvalidation(telegramId: number): void {
    for (const hook of this.invalidationHooks) {
      try {
        hook(telegramId);
      } catch {
        // hook errors must not break config mutations
      }
    }
  }

  /**
   * Change auto-renew only for a config owned by this Telegram user. Disabling
   * intentionally retains the package ID so a later re-enable is one tap.
   */
  async setAutoRenew(
    telegramId: number,
    configId: string,
    enabled: boolean,
    packageId?: string,
    approvedPrice?: number
  ): Promise<AutoRenewPreference | null> {
    if (
      enabled &&
      (!packageId ||
        (!this.legacySinglePanel && approvedPrice === undefined) ||
        (approvedPrice !== undefined && !Number.isSafeInteger(approvedPrice)) ||
        (approvedPrice ?? 0) < 0)
    ) {
      throw new Error('AUTO_RENEW_PACKAGE_REQUIRED');
    }

    const config = await this.getOwnedConfigById(telegramId, configId);
    if (!config) return null;

    return withConfigLock(config.panelId, config.configUsername, async () => {
      const values = enabled
        ? {
            autoRenewEnabled: true,
            autoRenewPackageId: packageId!,
            ...(approvedPrice === undefined ? {} : { autoRenewPrice: approvedPrice }),
          }
        : { autoRenewEnabled: false };
      const [updated] = await getDb()
        .update(userConfigs)
        .set(values)
        .where(and(eq(userConfigs.id, configId), eq(userConfigs.telegramId, telegramId)))
        .returning({
          autoRenewEnabled: userConfigs.autoRenewEnabled,
          autoRenewPackageId: userConfigs.autoRenewPackageId,
          autoRenewPrice: userConfigs.autoRenewPrice,
        });
      return updated ?? null;
    });
  }

  /**
   * Update or clear the user-facing local label (`user_label`) on a service.
   * Deliberately touches only local DB state — never mutates `config_username`
   * or Rebecca panel's `note` (which tracks ownership metadata).
   */
  async setUserLabel(
    telegramId: number,
    configId: string,
    rawLabel: string | null,
    options?: { allowAdminOverride?: boolean }
  ): Promise<{ id: string; configUsername: string; userLabel: string | null } | null> {
    const sanitized = sanitizeConfigUserLabel(rawLabel);
    if (!sanitized.valid) {
      throw new ConfigLabelValidationError(sanitized.reason);
    }

    const config = options?.allowAdminOverride
      ? await this.getConfigById(configId)
      : await this.getOwnedConfigById(telegramId, configId);
    if (!config) return null;

    const [updated] = await getDb()
      .update(userConfigs)
      .set({
        userLabel: sanitized.value,
        updatedAt: new Date(),
      })
      .where(
        options?.allowAdminOverride
          ? eq(userConfigs.id, config.id)
          : and(eq(userConfigs.id, config.id), eq(userConfigs.telegramId, telegramId))
      )
      .returning({
        id: userConfigs.id,
        configUsername: userConfigs.configUsername,
        userLabel: userConfigs.userLabel,
      });

    return updated ?? null;
  }

  /**
   * Sync internal counter against the highest existing user index from Rebecca API.
   * Each mode pattern is paginated fully — no 1000-user cap.
   */
  async syncCounters(requiredPanelId?: string): Promise<number> {
    const db = getDb();
    const namingMode = this.translationService.getSetting('naming_mode', 'custom');
    const prefix = this.translationService.getSetting('naming_prefix', 'rebecca');
    const template = this.translationService.getSetting(
      'custom_naming_template',
      '{prefix}_{counter}'
    );
    const customPattern =
      namingMode === 'prefix_date_counter'
        ? prefixDateCounterPattern(prefix)
        : namingMode === 'prefix_telegramid_number'
          ? prefixTelegramIdCounterPattern(prefix)
          : templateCounterPattern(template, prefix);
    const patterns: Record<string, RegExp> = {
      prefix_number: prefixCounterPattern(prefix),
      telegramid_number: /^(?:\d+)_(?<counter>\d+)$/i,
      custom: customPattern,
    };
    const panelIds = requiredPanelId ? [requiredPanelId] : this.panels.getEnabledPanelIds();
    const aggregateCounters = Object.fromEntries(
      Object.keys(patterns).map((mode) => [mode, 0])
    ) as Record<string, number>;
    const syncedPanelIds: string[] = [];
    const failedPanelIds: string[] = [];

    const activeCounterMode =
      namingMode === 'prefix_number' || namingMode === 'telegramid_number'
        ? namingMode
        : namingMode === 'prefix_telegramid_number' ||
            namingMode === 'prefix_date_counter' ||
            (namingMode === 'custom' && templateUsesCounter(template))
          ? 'custom'
          : null;

    for (const panelId of panelIds) {
      // A failed refresh invalidates the runtime proof for this panel. Its
      // first later purchase must retry the remote scan before generating a
      // username, while other healthy panels remain usable.
      this.counterSyncedPanels.delete(panelId);
      try {
        const modeCounters = await this.panels.getService(panelId).getHighestCounters(patterns);
        for (const mode of Object.keys(patterns)) {
          const panelMax = modeCounters[mode] ?? 0;
          if (!Number.isSafeInteger(panelMax) || panelMax < 0 || panelMax > MAX_COUNTER) {
            if (mode === activeCounterMode) {
              throw new Error(`CONFIG_COUNTER_OUT_OF_RANGE:${mode}`);
            }
            logger.warn(
              { panelId, mode, panelMax },
              'Ignoring out-of-range counter for inactive naming mode during sync'
            );
            continue;
          }
          aggregateCounters[mode] = Math.max(aggregateCounters[mode] ?? 0, panelMax);
        }
        syncedPanelIds.push(panelId);
      } catch (err) {
        failedPanelIds.push(panelId);
        logger.warn({ err, panelId }, 'Config counter sync deferred for Rebecca panel');
      }
    }

    if (requiredPanelId && failedPanelIds.length > 0) {
      // This path runs immediately before a purchase on the requested panel.
      // Reusing an unsynchronised username is not safe, so fail only that
      // purchase and let the user retry after the panel recovers.
      throw new Error(`CONFIG_COUNTER_SYNC_FAILED:${requiredPanelId}`);
    }

    if (syncedPanelIds.length === 0) {
      logger.warn(
        { configuredPanelCount: panelIds.length, failedPanelIds },
        'No Rebecca panel was available for config counter sync'
      );
      // The bot must still start so an administrator can configure or repair
      // panels from Telegram. No purchase can pass the target-specific guard.
      return 0;
    }

    let maxNum = 0;
    try {
      for (const mode of Object.keys(patterns)) {
        const modeMax = aggregateCounters[mode] ?? 0;
        maxNum = Math.max(maxNum, modeMax);
        await db
          .insert(configCounters)
          .values({ mode, currentCount: modeMax, updatedAt: new Date() })
          .onConflictDoUpdate({
            target: configCounters.mode,
            set: {
              currentCount: sql`GREATEST(${configCounters.currentCount}, ${modeMax})`,
              updatedAt: new Date(),
            },
          });
      }
    } catch (err) {
      logger.error({ err }, 'Failed to persist synchronized config counters');
      throw err;
    }

    for (const panelId of syncedPanelIds) this.counterSyncedPanels.add(panelId);
    logger.info(
      { maxNum, prefix, syncedPanelIds, failedPanelIds },
      'Config counters synced with Rebecca API'
    );
    return maxNum;
  }

  /**
   * Generate a unique config name based on admin-defined naming mode.
   *
   * Modes:
   *   prefix_number      → {prefix}_{counter}
   *   telegramid_number  → {telegramId}_{counter}
   *   custom (default)   → uses custom_naming_template with placeholders
   *                        {prefix}, {telegram_id}, {counter}, {random4}
   */
  async generateConfigName(telegramId: number, panelId?: string): Promise<string> {
    const mode = this.translationService.getSetting('naming_mode', 'custom');
    const prefix = this.translationService.getSetting('naming_prefix', 'rebecca');
    const template =
      mode === 'custom'
        ? this.translationService.getSetting('custom_naming_template', '{prefix}_{counter}')
        : '';

    const needsCounter =
      mode === 'prefix_number' ||
      mode === 'telegramid_number' ||
      mode === 'prefix_telegramid_number' ||
      mode === 'prefix_date_counter' ||
      (mode === 'custom' && templateUsesCounter(template));

    if (needsCounter && panelId && !this.counterSyncedPanels.has(panelId)) {
      await this.syncCounters(panelId);
    }

    if (mode === 'prefix_number') {
      const counter = await this.incrementCounter(mode);
      return toRebeccaUsername(`${prefix}_${counter}`, counter);
    }

    if (mode === 'telegramid_number') {
      const counter = await this.incrementCounter(mode);
      return toRebeccaUsername(`${telegramId}_${counter}`, counter);
    }

    if (mode === 'prefix_telegramid_number') {
      const counter = await this.incrementCounter('custom');
      return toRebeccaUsername(`${prefix}_${telegramId}_${counter}`, counter);
    }

    if (mode === 'prefix_random') {
      return this.generateUniqueRandomName(panelId, () => {
        const random6 = crypto.randomBytes(3).toString('hex');
        return toRebeccaRandomUsername(`${prefix}_${random6}`, random6);
      });
    }

    if (mode === 'random_alphanumeric') {
      const shortPrefix = sanitize(prefix).slice(0, 4) || 'cfg';
      return this.generateUniqueRandomName(panelId, () => {
        const random8 = crypto.randomBytes(4).toString('hex');
        return toRebeccaRandomUsername(`${shortPrefix}_${random8}`, random8);
      });
    }

    if (mode === 'prefix_date_counter') {
      const counter = await this.incrementCounter('custom');
      const now = new Date();
      const yy = String(now.getFullYear()).slice(-2);
      const mm = String(now.getMonth() + 1).padStart(2, '0');
      const dateStr = `${yy}${mm}`;
      return toRebeccaUsername(`${prefix}_${dateStr}_${counter}`, counter);
    }

    // Default 'custom' template mode
    const usesCounter = templateUsesCounter(template);
    const now = new Date();
    const dateTokens = getDateTokens(now);

    if (!usesCounter) {
      return this.generateUniqueRandomName(panelId, (extraEntropy) => {
        const random4 = crypto.randomBytes(2).toString('hex');
        const random6 = crypto.randomBytes(3).toString('hex');
        const random8 = crypto.randomBytes(4).toString('hex');
        const rendered = renderNamingTemplate(template, {
          prefix,
          telegramId,
          counter: undefined,
          random4,
          random6,
          random8,
          dateTokens,
        });
        const fallbackTail = extraEntropy
          ? extraEntropy
          : template.includes('{random8}')
            ? random8
            : template.includes('{random6}')
              ? random6
              : random4;
        return toRebeccaRandomUsername(
          extraEntropy ? `${rendered}_${extraEntropy}` : rendered,
          fallbackTail
        );
      });
    }

    const counter = await this.incrementCounter('custom');
    const random4 = crypto.randomBytes(2).toString('hex');
    const random6 = crypto.randomBytes(3).toString('hex');
    const random8 = crypto.randomBytes(4).toString('hex');
    const rendered = renderNamingTemplate(template, {
      prefix,
      telegramId,
      counter,
      random4,
      random6,
      random8,
      dateTokens,
    });

    // Templates without a counter or random token get a trailing counter so
    // generated usernames remain collision-resistant.
    const name = template.includes('{counter}') ? rendered : `${rendered}_${counter}`;
    return toRebeccaUsername(name, counter);
  }

  /**
   * Generate a random username with collision verification against local
   * bindings, pending purchase intents, and (when `panelId` is specified) the
   * live Rebecca panel. Widens entropy on repeated collisions so `{random4}`
   * never causes silent 409 conflicts under load.
   */
  private async generateUniqueRandomName(
    panelId: string | undefined,
    buildCandidate: (extraEntropy?: string) => string
  ): Promise<string> {
    const MAX_ATTEMPTS = 8;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const candidate = buildCandidate();
      if (await this.isGeneratedNameAvailable(candidate, panelId)) {
        return candidate;
      }
    }

    // Persistent collision (e.g. dense `{random4}` namespace): widen entropy.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const extraEntropy = crypto.randomBytes(3).toString('hex');
      const candidate = buildCandidate(extraEntropy);
      if (await this.isGeneratedNameAvailable(candidate, panelId)) {
        return candidate;
      }
    }

    throw new Error('GENERATED_CONFIG_NAME_UNAVAILABLE');
  }

  private async isGeneratedNameAvailable(candidate: string, panelId?: string): Promise<boolean> {
    try {
      const db = getDb();
      const [localConfig] = await db
        .select({ id: userConfigs.id })
        .from(userConfigs)
        .where(
          panelId
            ? and(eq(userConfigs.panelId, panelId), eq(userConfigs.configUsername, candidate))
            : eq(userConfigs.configUsername, candidate)
        )
        .limit(1);
      if (localConfig) return false;

      const [activeIntent] = await db
        .select({ id: purchaseIntents.id })
        .from(purchaseIntents)
        .where(
          panelId
            ? and(
                eq(purchaseIntents.panelId, panelId),
                eq(purchaseIntents.configUsername, candidate),
                inArray(purchaseIntents.status, [
                  'pending',
                  'reconciliation_required',
                  'needs_manual_review',
                ])
              )
            : and(
                eq(purchaseIntents.configUsername, candidate),
                inArray(purchaseIntents.status, [
                  'pending',
                  'reconciliation_required',
                  'needs_manual_review',
                ])
              )
        )
        .limit(1);
      if (activeIntent) return false;

      const [activeTrial] = await db
        .select({ telegramId: trialClaims.telegramId })
        .from(trialClaims)
        .where(
          panelId
            ? and(
                eq(trialClaims.panelId, panelId),
                eq(trialClaims.configUsername, candidate),
                inArray(trialClaims.status, ['pending', 'compensating'])
              )
            : and(
                eq(trialClaims.configUsername, candidate),
                inArray(trialClaims.status, ['pending', 'compensating'])
              )
        )
        .limit(1);
      if (activeTrial) return false;
    } catch {
      // Allow tests without an initialized DB to still generate random names safely.
    }

    if (panelId) {
      const rebeccaService = this.panels.getService(panelId);
      if (typeof rebeccaService?.getUser === 'function') {
        try {
          const remote = await rebeccaService.getUser(candidate);
          if (remote && typeof remote === 'object' && 'username' in remote) {
            return false;
          }
        } catch (err) {
          if (err instanceof RebeccaApiError && err.status === 404) {
            return true;
          }
          if (err instanceof RebeccaApiError && err.status === 409) {
            return false;
          }
          throw err;
        }
      }
    }

    return true;
  }

  /**
   * Combine `naming_prefix` with a customer-chosen service name and verify
   * availability against both local bindings and the Rebecca panel. If the
   * base username is already taken, appends a random 3-character suffix so
   * purchases never fail due to name collisions.
   */
  async resolveCustomConfigName(requestedName: string, panelId?: string): Promise<string> {
    const normalized = normalizeCustomServiceName(requestedName);
    if (!normalized) throw new Error('INVALID_CUSTOM_SERVICE_NAME');

    const rawPrefix = this.translationService.getSetting('naming_prefix', 'rebecca');
    const cleanPrefix = sanitize(rawPrefix).replace(/^_+|_+$/gu, '') || 'rebecca';
    const resolvedPanelId =
      panelId ??
      (typeof this.panels.resolveTarget === 'function'
        ? (await this.panels.resolveTarget()).panelId
        : (this.panels.getEnabledPanelIds()[0] ?? 'legacy'));
    const rebeccaService = this.panels.getService(resolvedPanelId);

    const buildCandidate = (suffix?: string): string => {
      const tail = suffix ? `_${suffix}` : '';
      const maxBodyLength = MAX_REBECCA_USERNAME_LENGTH - tail.length;
      let body = `${cleanPrefix}_${normalized}`;
      if (body.length > maxBodyLength) {
        const allowedPrefixLen = maxBodyLength - normalized.length - 1;
        if (allowedPrefixLen >= 2) {
          body = `${cleanPrefix.slice(0, allowedPrefixLen)}_${normalized}`;
        } else {
          body = body.slice(0, maxBodyLength);
        }
      }
      const candidate = sanitize(`${body}${tail}`);
      return candidate.length >= MIN_REBECCA_USERNAME_LENGTH ? candidate : `cfg_${normalized}`;
    };

    const isAvailable = async (candidate: string): Promise<boolean> => {
      const db = getDb();
      const [localRow] = await db
        .select({ id: userConfigs.id })
        .from(userConfigs)
        .where(
          and(eq(userConfigs.panelId, resolvedPanelId), eq(userConfigs.configUsername, candidate))
        )
        .limit(1);
      if (localRow) return false;

      const [activeIntent] = await db
        .select({ id: purchaseIntents.id })
        .from(purchaseIntents)
        .where(
          and(
            eq(purchaseIntents.panelId, resolvedPanelId),
            eq(purchaseIntents.configUsername, candidate),
            inArray(purchaseIntents.status, [
              'pending',
              'reconciliation_required',
              'needs_manual_review',
            ])
          )
        )
        .limit(1);
      if (activeIntent) return false;

      const [activeTrial] = await db
        .select({ telegramId: trialClaims.telegramId })
        .from(trialClaims)
        .where(
          and(
            eq(trialClaims.panelId, resolvedPanelId),
            eq(trialClaims.configUsername, candidate),
            inArray(trialClaims.status, ['pending', 'compensating'])
          )
        )
        .limit(1);
      if (activeTrial) return false;

      try {
        await rebeccaService.getUser(candidate);
        return false;
      } catch (err) {
        if (err instanceof RebeccaApiError && err.status === 404) {
          return true;
        }
        if (err instanceof RebeccaApiError && err.status === 409) {
          return false;
        }
        throw err;
      }
    };

    const baseCandidate = buildCandidate();
    if (await isAvailable(baseCandidate)) return baseCandidate;

    for (let attempt = 0; attempt < CUSTOM_NAME_COLLISION_ATTEMPTS; attempt += 1) {
      const candidate = buildCandidate(randomAlphanumericSuffix(3));
      if (await isAvailable(candidate)) return candidate;
    }

    const fallbackCandidate = buildCandidate(randomAlphanumericSuffix(6));
    if (await isAvailable(fallbackCandidate)) return fallbackCandidate;

    throw new Error('CUSTOM_SERVICE_NAME_UNAVAILABLE');
  }

  private async incrementCounter(mode: string): Promise<number> {
    const db = getDb();
    const [updated] = await db
      .insert(configCounters)
      .values({ mode, currentCount: 1, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: configCounters.mode,
        set: {
          currentCount: sql`${configCounters.currentCount} + 1`,
          updatedAt: new Date(),
        },
        setWhere: sql`${configCounters.currentCount} < ${MAX_COUNTER}`,
      })
      .returning();
    if (!updated) throw new Error('CONFIG_COUNTER_EXHAUSTED');
    return updated.currentCount;
  }

  async listConfigsForOwner(telegramId: number) {
    const db = getDb();
    return db
      .select()
      .from(userConfigs)
      .where(eq(userConfigs.telegramId, telegramId))
      .orderBy(desc(userConfigs.createdAt), desc(userConfigs.id));
  }

  async isOwnedBy(telegramId: number, configUsername: string, panelId?: string): Promise<boolean> {
    const db = getDb();
    const [config] = await db
      .select({ id: userConfigs.id })
      .from(userConfigs)
      .where(
        panelId
          ? and(
              eq(userConfigs.telegramId, telegramId),
              eq(userConfigs.panelId, panelId),
              eq(userConfigs.configUsername, configUsername)
            )
          : and(
              eq(userConfigs.telegramId, telegramId),
              eq(userConfigs.configUsername, configUsername)
            )
      )
      .limit(1);
    return config !== undefined;
  }

  async getOwnedConfigById(telegramId: number, configId: string) {
    if (!/^uc_[a-zA-Z0-9_]+$/u.test(configId) || configId.length > 40) return undefined;
    const [config] = await getDb()
      .select()
      .from(userConfigs)
      .where(and(eq(userConfigs.telegramId, telegramId), eq(userConfigs.id, configId)))
      .limit(1);
    return config;
  }

  async getConfigById(configId: string) {
    if (!/^uc_[a-zA-Z0-9_]+$/u.test(configId) || configId.length > 40) return undefined;
    const [config] = await getDb()
      .select()
      .from(userConfigs)
      .where(eq(userConfigs.id, configId))
      .limit(1);
    return config;
  }

  async getOwnedConfigByUsername(telegramId: number, configUsername: string, panelId?: string) {
    const configs = await getDb()
      .select()
      .from(userConfigs)
      .where(
        and(
          eq(userConfigs.telegramId, telegramId),
          eq(userConfigs.configUsername, configUsername),
          ...(panelId ? [eq(userConfigs.panelId, panelId)] : [])
        )
      )
      .limit(panelId ? 1 : 2);
    return configs.length === 1 ? configs[0] : undefined;
  }

  /** Resolve a legacy username-only admin action only when it is unambiguous. */
  async getConfigByUsername(configUsername: string, panelId?: string) {
    const rows = await getDb()
      .select()
      .from(userConfigs)
      .where(
        panelId
          ? and(eq(userConfigs.panelId, panelId), eq(userConfigs.configUsername, configUsername))
          : eq(userConfigs.configUsername, configUsername)
      )
      .limit(2);
    return rows.length === 1 ? rows[0] : undefined;
  }

  private async fetchRemoteUserForConfig(
    config: ConfigRemoteReference
  ): Promise<RebeccaUserDetail> {
    const service = this.panels.getService(config.panelId);
    const ref = { username: config.configUsername, remoteUserId: config.remoteUserId };
    try {
      return await rebeccaGetUser(service, ref);
    } catch (err) {
      const isAmbiguous409 =
        err instanceof RebeccaApiError &&
        err.status === 409 &&
        !hasValidRemoteUserId(config.remoteUserId) &&
        (typeof err.isAmbiguousUsernameConflict === 'function'
          ? err.isAmbiguousUsernameConflict()
          : true);

      if (isAmbiguous409 && config.id && config.telegramId !== undefined) {
        const candidates = await rebeccaResolveAmbiguousUsername(service, config.configUsername);
        const matched = await matchRemoteCandidateForConfig(
          {
            id: config.id,
            telegramId: config.telegramId,
            panelId: config.panelId,
            configUsername: config.configUsername,
            subUrl: config.subUrl ?? null,
            remoteCreatedAt: config.remoteCreatedAt ?? null,
            remoteUserId: config.remoteUserId ?? null,
          },
          candidates,
          service
        );
        if (!matched || !hasValidRemoteUserId(matched.id)) {
          throw new ConfigIncarnationUnverifiedError();
        }
        await backfillRemoteUserIdBestEffort(config, matched.id);
        return rebeccaGetUser(service, {
          username: matched.username,
          remoteUserId: matched.id,
        });
      }
      throw err;
    }
  }

  /**
   * Read the panel-authoritative subscription record for a known local binding.
   * Telegram code uses this boundary instead of reaching through the panel
   * registry to a RebeccaService instance itself.
   */
  async getRemoteConfigDetail(config: ConfigRemoteReference): Promise<RebeccaUserDetail> {
    return this.fetchRemoteUserForConfig(config);
  }

  /**
   * Read per-node traffic usage breakdown for a known local config binding.
   */
  async getRemoteConfigUsage(
    config: ConfigRemoteReference,
    options?: RebeccaUserUsageQueryOptions
  ): Promise<RebeccaUserUsageResponse> {
    const service = this.panels.getService(config.panelId);
    try {
      return await rebeccaGetUserUsage(
        service,
        { username: config.configUsername, remoteUserId: config.remoteUserId },
        options
      );
    } catch (err) {
      if (
        err instanceof RebeccaApiError &&
        err.status === 409 &&
        !hasValidRemoteUserId(config.remoteUserId) &&
        config.id &&
        config.telegramId !== undefined
      ) {
        const remote = await this.fetchRemoteUserForConfig(config);
        await verifyOrEstablishConfigIncarnation(
          {
            id: config.id,
            telegramId: config.telegramId,
            panelId: config.panelId,
            configUsername: config.configUsername,
            subUrl: config.subUrl ?? null,
            remoteCreatedAt: config.remoteCreatedAt ?? null,
            remoteUserId: config.remoteUserId ?? null,
          },
          remote
        );
        if (hasValidRemoteUserId(remote.id)) {
          return rebeccaGetUserUsage(
            service,
            { username: remote.username, remoteUserId: remote.id },
            options
          );
        }
      }
      throw err;
    }
  }

  /**
   * Read currently connected live client IPs from Rebecca (`GET /api/users/by-id/:id/ips`
   * when `remoteUserId` is known, with graceful fallback and verified backfill for legacy rows).
   */
  async getRemoteConfigOnlineIps(config: ConfigRemoteReference): Promise<RebeccaUserIpsResponse> {
    const service = this.panels.getService(config.panelId);
    if (hasValidRemoteUserId(config.remoteUserId)) {
      return rebeccaGetUserOnlineIps(service, {
        username: config.configUsername,
        remoteUserId: config.remoteUserId,
      });
    }
    try {
      return await rebeccaGetUserOnlineIps(service, { username: config.configUsername });
    } catch (err) {
      if (err instanceof RebeccaApiError && (err.status === 404 || err.status === 409)) {
        const remote = await this.fetchRemoteUserForConfig(config);
        if (config.id && config.telegramId !== undefined) {
          await verifyOrEstablishConfigIncarnation(
            {
              id: config.id,
              telegramId: config.telegramId,
              panelId: config.panelId,
              configUsername: config.configUsername,
              subUrl: config.subUrl ?? null,
              remoteCreatedAt: config.remoteCreatedAt ?? null,
              remoteUserId: config.remoteUserId ?? null,
            },
            remote
          );
        }
        if (hasValidRemoteUserId(remote.id)) {
          return rebeccaGetUserOnlineIps(service, {
            username: remote.username,
            remoteUserId: remote.id,
          });
        }
      }
      throw err;
    }
  }

  /**
   * Directly provision a new Rebecca panel user and bind it to an existing bot
   * user (used by admins from the User Dossier dashboard or bot).
   */
  async adminCreateConfig(params: {
    telegramId: number;
    panelId?: string;
    serviceId?: number;
    configUsername?: string | null;
    gbAmount: number | null;
    durationDays: number | null;
    ipLimit?: number | null;
    speedLimitKbps?: number | null;
    dataLimitResetStrategy?: RebeccaDataLimitResetStrategy | null;
    status?: 'active' | 'on_hold';
    note?: string | null;
    actorTelegramId: number;
  }): Promise<{
    config: typeof userConfigs.$inferSelect;
    remote: RebeccaUserDetail;
  }> {
    const db = getDb();
    const [targetUser] = await db
      .select({ telegramId: users.telegramId })
      .from(users)
      .where(eq(users.telegramId, params.telegramId))
      .limit(1);
    if (!targetUser) {
      throw new Error('USER_NOT_FOUND');
    }

    const target = await this.panels.resolveTarget(params.panelId, params.serviceId);
    const panelId = target.panelId;
    const serviceId = target.serviceId;
    const username = params.configUsername?.trim()
      ? await this.resolveCustomConfigName(params.configUsername.trim(), panelId)
      : await this.generateConfigName(params.telegramId, panelId);

    const status = params.status === 'on_hold' ? 'on_hold' : 'active';
    if (
      params.gbAmount !== null &&
      (!Number.isFinite(params.gbAmount) || params.gbAmount < 0 || params.gbAmount > 1_000_000)
    ) {
      throw new Error('INVALID_GB_AMOUNT');
    }
    if (
      params.durationDays !== null &&
      (!Number.isFinite(params.durationDays) ||
        params.durationDays < 0 ||
        params.durationDays > 3_650)
    ) {
      throw new Error('INVALID_DURATION_DAYS');
    }
    if (
      params.ipLimit !== undefined &&
      params.ipLimit !== null &&
      (!Number.isSafeInteger(params.ipLimit) || params.ipLimit < 0 || params.ipLimit > 1_000)
    ) {
      throw new Error('INVALID_IP_LIMIT');
    }
    if (
      params.speedLimitKbps !== undefined &&
      params.speedLimitKbps !== null &&
      (!Number.isSafeInteger(params.speedLimitKbps) ||
        params.speedLimitKbps < 0 ||
        params.speedLimitKbps > MAX_SPEED_LIMIT_KBPS)
    ) {
      throw new Error('INVALID_SPEED_LIMIT');
    }
    if (
      params.dataLimitResetStrategy !== undefined &&
      params.dataLimitResetStrategy !== null &&
      !VALID_DATA_LIMIT_RESET_STRATEGIES.has(params.dataLimitResetStrategy)
    ) {
      throw new Error('INVALID_RESET_STRATEGY');
    }

    const dataLimitBytes =
      params.gbAmount !== null && params.gbAmount > 0
        ? Math.round(params.gbAmount * 1024 * 1024 * 1024)
        : 0;
    const durationSec =
      params.durationDays !== null && params.durationDays > 0
        ? Math.round(params.durationDays * 86_400)
        : 0;
    if (status === 'on_hold' && durationSec <= 0) {
      throw new Error('INVALID_ON_HOLD_DURATION');
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const expire = status === 'on_hold' ? null : durationSec > 0 ? nowSec + durationSec : null;
    const onHoldDuration = status === 'on_hold' && durationSec > 0 ? durationSec : null;
    // Omit ip_limit and speed_limit_kbps when 0/unset so resellers without those
    // permissions still succeed on creation.
    const ipLimit =
      typeof params.ipLimit === 'number' && params.ipLimit > 0 ? params.ipLimit : undefined;
    const speedLimitKbps =
      typeof params.speedLimitKbps === 'number' && params.speedLimitKbps > 0
        ? params.speedLimitKbps
        : undefined;
    const resetStrategy =
      params.dataLimitResetStrategy && params.dataLimitResetStrategy !== 'no_reset'
        ? params.dataLimitResetStrategy
        : undefined;
    const note = params.note?.trim() ? params.note.trim().slice(0, 300) : undefined;

    return withConfigLock(panelId, username, async (lease: ConfigLockLease) => {
      lease.assertLeaseHeld();
      const service = this.panels.getService(panelId);
      const remote = await service.createUser({
        username,
        service_id: serviceId,
        status,
        data_limit: dataLimitBytes,
        expire,
        ...(onHoldDuration !== null ? { on_hold_expire_duration: onHoldDuration } : {}),
        ...(ipLimit !== undefined ? { ip_limit: ipLimit } : {}),
        ...(speedLimitKbps !== undefined ? { speed_limit_kbps: speedLimitKbps } : {}),
        ...(resetStrategy !== undefined ? { data_limit_reset_strategy: resetStrategy } : {}),
        ...(note ? { note } : {}),
      });

      const observedAt = new Date();
      const subUrl = remote.subscription_url || Object.values(remote.subscription_urls ?? {})[0];
      const remoteUserId = hasValidRemoteUserId(remote.id) ? remote.id : null;
      let config: typeof userConfigs.$inferSelect;
      try {
        let persistedServiceId = serviceId;
        if (remote.service_id && remote.service_id !== serviceId) {
          const [knownSvc] = await db
            .select({ serviceId: rebeccaPanelServices.serviceId })
            .from(rebeccaPanelServices)
            .where(
              and(
                eq(rebeccaPanelServices.panelId, panelId),
                eq(rebeccaPanelServices.serviceId, remote.service_id)
              )
            )
            .limit(1);
          if (knownSvc) persistedServiceId = knownSvc.serviceId;
        }

        config = await db.transaction(async (tx) => {
          const [inserted] = await tx
            .insert(userConfigs)
            .values({
              id: `uc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
              telegramId: params.telegramId,
              panelId,
              serviceId: persistedServiceId,
              configUsername: remote.username,
              remoteUserId,
              subUrl,
              isClaimed: true,
              claimedAt: observedAt,
              remoteCreatedAt: remoteFingerprint(remote),
              ...observedConfigLifecycle(remote, observedAt),
            })
            .returning();
          if (!inserted) throw new Error('ADMIN_CONFIG_INSERT_FAILED');

          await tx
            .update(users)
            .set({
              activeSubscriptionCount: activeConfigCountSql(params.telegramId),
              updatedAt: observedAt,
            })
            .where(eq(users.telegramId, params.telegramId));

          await tx.insert(auditLogs).values({
            id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            actorTelegramId: params.actorTelegramId,
            action: 'admin_create_user_config',
            entityType: 'user_config',
            entityId: remote.username,
            targetTelegramId: params.telegramId,
            metadata: JSON.stringify({
              panelId,
              serviceId: persistedServiceId,
              remoteUserId,
              gbAmount: params.gbAmount,
              durationDays: params.durationDays,
              ipLimit: ipLimit ?? 0,
              speedLimitKbps: speedLimitKbps ?? 0,
              dataLimitResetStrategy: resetStrategy ?? 'no_reset',
              status,
            }),
          });

          return inserted;
        });
      } catch (dbErr) {
        try {
          await rebeccaDeleteUser(service, { username: remote.username, remoteUserId });
        } catch (cleanupErr) {
          logger.error(
            { err: cleanupErr, panelId, username: remote.username, remoteUserId },
            'ConfigService: failed compensating remote delete after adminCreateConfig DB error'
          );
        }
        throw dbErr;
      }

      this.notifyInvalidation(params.telegramId);
      return { config, remote };
    });
  }

  /**
   * Directly edit an existing Rebecca panel config (`service_id`, `data_limit`,
   * `data_limit_reset_strategy`, `expire`, `ip_limit`, `speed_limit_kbps`,
   * `status`, `note`, and safe ID-based `username` rename) under
   * `withConfigLock` and sync local cache.
   */
  async adminUpdateConfig(params: {
    telegramId: number;
    configUsername: string;
    panelId?: string;
    serviceId?: number | null;
    newUsername?: string | null;
    dataLimitGb?: number | null;
    dataLimitResetStrategy?: RebeccaDataLimitResetStrategy | null;
    expireTimestamp?: number | null;
    extendDays?: number | null;
    ipLimit?: number | null;
    speedLimitKbps?: number | null;
    status?: 'active' | 'disabled' | 'on_hold';
    note?: string | null;
    actorTelegramId: number;
  }): Promise<RebeccaUserDetail> {
    if (
      params.dataLimitGb !== undefined &&
      params.dataLimitGb !== null &&
      (!Number.isFinite(params.dataLimitGb) ||
        params.dataLimitGb < 0 ||
        params.dataLimitGb > 1_000_000)
    ) {
      throw new Error('INVALID_GB_AMOUNT');
    }
    if (
      params.extendDays !== undefined &&
      params.extendDays !== null &&
      (!Number.isFinite(params.extendDays) ||
        Math.abs(params.extendDays) > 3_650 ||
        !Number.isInteger(params.extendDays))
    ) {
      throw new Error('INVALID_EXTEND_DAYS');
    }
    if (
      params.expireTimestamp !== undefined &&
      params.expireTimestamp !== null &&
      (!Number.isFinite(params.expireTimestamp) ||
        params.expireTimestamp < 0 ||
        params.expireTimestamp > Number.MAX_SAFE_INTEGER)
    ) {
      throw new Error('INVALID_EXPIRE_TIMESTAMP');
    }
    if (
      params.ipLimit !== undefined &&
      params.ipLimit !== null &&
      (!Number.isSafeInteger(params.ipLimit) || params.ipLimit < 0 || params.ipLimit > 1_000)
    ) {
      throw new Error('INVALID_IP_LIMIT');
    }
    if (
      params.speedLimitKbps !== undefined &&
      params.speedLimitKbps !== null &&
      (!Number.isSafeInteger(params.speedLimitKbps) ||
        params.speedLimitKbps < 0 ||
        params.speedLimitKbps > MAX_SPEED_LIMIT_KBPS)
    ) {
      throw new Error('INVALID_SPEED_LIMIT');
    }
    if (
      params.dataLimitResetStrategy !== undefined &&
      params.dataLimitResetStrategy !== null &&
      !VALID_DATA_LIMIT_RESET_STRATEGIES.has(params.dataLimitResetStrategy)
    ) {
      throw new Error('INVALID_RESET_STRATEGY');
    }
    if (
      params.serviceId !== undefined &&
      params.serviceId !== null &&
      (!Number.isSafeInteger(params.serviceId) ||
        params.serviceId <= 0 ||
        params.serviceId > MAX_COUNTER)
    ) {
      throw new Error('INVALID_SERVICE_ID');
    }
    const requestedNewUsername =
      params.newUsername !== undefined && params.newUsername !== null
        ? params.newUsername.trim()
        : undefined;
    if (
      requestedNewUsername !== undefined &&
      !ADMIN_RENAME_USERNAME_RE.test(requestedNewUsername)
    ) {
      throw new Error('INVALID_USERNAME');
    }
    if (
      params.status !== undefined &&
      params.status !== 'active' &&
      params.status !== 'disabled' &&
      params.status !== 'on_hold'
    ) {
      throw new Error('INVALID_STATUS');
    }

    const db = getDb();
    const existingRows = await db
      .select()
      .from(userConfigs)
      .where(
        and(
          eq(userConfigs.telegramId, params.telegramId),
          eq(userConfigs.configUsername, params.configUsername),
          ...(params.panelId ? [eq(userConfigs.panelId, params.panelId)] : [])
        )
      )
      .limit(2);
    if (existingRows.length > 1) {
      throw new Error('AMBIGUOUS_CONFIG_USERNAME');
    }
    const localConfig = existingRows[0];
    if (!localConfig) {
      throw new Error('CONFIG_NOT_FOUND');
    }

    const panelId = localConfig.panelId;
    return withConfigLock(panelId, localConfig.configUsername, async (lease: ConfigLockLease) => {
      const [currentLocal] = await db
        .select()
        .from(userConfigs)
        .where(
          and(eq(userConfigs.id, localConfig.id), eq(userConfigs.telegramId, params.telegramId))
        )
        .limit(1);
      if (!currentLocal) {
        throw new Error('CONFIG_NOT_FOUND');
      }

      if (params.serviceId !== undefined && params.serviceId !== null) {
        const [knownTargetSvc] = await db
          .select({ serviceId: rebeccaPanelServices.serviceId })
          .from(rebeccaPanelServices)
          .where(
            and(
              eq(rebeccaPanelServices.panelId, panelId),
              eq(rebeccaPanelServices.serviceId, params.serviceId)
            )
          )
          .limit(1);
        if (!knownTargetSvc) {
          throw new Error('SERVICE_NOT_FOUND');
        }
      }

      const isRename =
        requestedNewUsername !== undefined && requestedNewUsername !== currentLocal.configUsername;
      if (isRename) {
        const [conflictRow] = await db
          .select({ id: userConfigs.id })
          .from(userConfigs)
          .where(
            and(
              eq(userConfigs.panelId, panelId),
              eq(userConfigs.configUsername, requestedNewUsername)
            )
          )
          .limit(1);
        if (conflictRow && conflictRow.id !== currentLocal.id) {
          throw new Error('CONFIG_USERNAME_TAKEN');
        }
        if (await this.hasActiveIntentsForConfig(panelId, currentLocal.configUsername)) {
          throw new Error('CONFIG_HAS_ACTIVE_INTENTS');
        }
      }

      const service = this.panels.getService(panelId);
      const current = await this.fetchRemoteUserForConfig(currentLocal);
      await verifyOrEstablishConfigIncarnation(currentLocal, current);
      const resolvedRemoteUserId = hasValidRemoteUserId(currentLocal.remoteUserId)
        ? currentLocal.remoteUserId
        : hasValidRemoteUserId(current.id)
          ? current.id
          : null;

      if (isRename && !hasValidRemoteUserId(resolvedRemoteUserId)) {
        throw new Error('REMOTE_USER_ID_REQUIRED_FOR_RENAME');
      }

      const payload: RebeccaUpdateUserPayload = {};
      if (params.serviceId !== undefined && params.serviceId !== null) {
        payload.service_id = params.serviceId;
      }
      if (params.dataLimitGb !== undefined) {
        payload.data_limit =
          params.dataLimitGb === null || params.dataLimitGb === 0
            ? 0
            : Math.round(params.dataLimitGb * 1024 * 1024 * 1024);
      }
      if (params.dataLimitResetStrategy !== undefined && params.dataLimitResetStrategy !== null) {
        payload.data_limit_reset_strategy = params.dataLimitResetStrategy;
      }

      const targetIsOnHold =
        params.status === 'on_hold' ||
        (params.status === undefined && current.status === 'on_hold');

      if (
        params.extendDays !== undefined &&
        params.extendDays !== null &&
        params.extendDays !== 0
      ) {
        const nowSec = Math.floor(Date.now() / 1000);
        if (targetIsOnHold) {
          const baseDuration =
            current.on_hold_expire_duration && current.on_hold_expire_duration > 0
              ? current.on_hold_expire_duration
              : 0;
          const nextDuration = baseDuration + Math.round(params.extendDays * 86_400);
          if (nextDuration <= 0) {
            throw new Error('INVALID_EXTEND_DAYS');
          }
          payload.on_hold_expire_duration = nextDuration;
          payload.expire = null;
        } else {
          if (params.extendDays < 0 && (!current.expire || current.expire <= nowSec)) {
            throw new Error('CONFIG_ALREADY_EXPIRED');
          }
          const baseExpire = current.expire && current.expire > nowSec ? current.expire : nowSec;
          payload.expire = Math.max(
            nowSec + 60,
            baseExpire + Math.round(params.extendDays * 86_400)
          );
        }
      } else if (params.expireTimestamp !== undefined) {
        payload.expire =
          params.expireTimestamp === null || params.expireTimestamp === 0
            ? 0
            : Math.trunc(params.expireTimestamp);
      }
      if (params.ipLimit !== undefined && params.ipLimit !== null) {
        payload.ip_limit = params.ipLimit;
      }
      if (params.speedLimitKbps !== undefined) {
        payload.speed_limit_kbps =
          params.speedLimitKbps === null ? 0 : Math.trunc(params.speedLimitKbps);
      }
      if (params.status !== undefined) {
        payload.status = params.status;
        if (params.status === 'on_hold' && payload.on_hold_expire_duration === undefined) {
          payload.expire = null;
        }
      }
      if (params.note !== undefined) {
        payload.note = params.note === null ? '' : String(params.note).slice(0, 300);
      }

      lease.assertLeaseHeld();
      const targetRef = {
        username: currentLocal.configUsername,
        remoteUserId: resolvedRemoteUserId,
      };
      const updated = isRename
        ? await rebeccaPatchUser(service, targetRef, {
            ...payload,
            username: requestedNewUsername,
          } satisfies RebeccaPatchUserPayload)
        : await rebeccaUpdateUser(service, targetRef, payload);

      const observedAt = new Date();
      const subUrl = updated.subscription_url || Object.values(updated.subscription_urls ?? {})[0];
      const nextRemoteUserId = hasValidRemoteUserId(updated.id) ? updated.id : resolvedRemoteUserId;
      let validUpdatedServiceId: number | undefined;
      const candidateServiceId = updated.service_id ?? params.serviceId ?? undefined;
      if (candidateServiceId && candidateServiceId !== currentLocal.serviceId) {
        const [knownSvc] = await db
          .select({ serviceId: rebeccaPanelServices.serviceId })
          .from(rebeccaPanelServices)
          .where(
            and(
              eq(rebeccaPanelServices.panelId, panelId),
              eq(rebeccaPanelServices.serviceId, candidateServiceId)
            )
          )
          .limit(1);
        if (knownSvc) validUpdatedServiceId = knownSvc.serviceId;
      }

      const renamedTo =
        updated.username && updated.username !== currentLocal.configUsername
          ? updated.username
          : undefined;

      await db.transaction(async (tx) => {
        await tx
          .update(userConfigs)
          .set({
            ...(renamedTo ? { configUsername: renamedTo } : {}),
            ...(nextRemoteUserId !== null && currentLocal.remoteUserId === null
              ? { remoteUserId: nextRemoteUserId }
              : {}),
            ...(subUrl ? { subUrl } : {}),
            ...(validUpdatedServiceId !== undefined ? { serviceId: validUpdatedServiceId } : {}),
            ...observedConfigLifecycle(updated, observedAt, currentLocal),
            updatedAt: observedAt,
            ...(params.status === 'disabled'
              ? { disabledReason: 'admin' as ConfigDisabledReason }
              : params.status === 'active'
                ? { disabledReason: null }
                : {}),
          })
          .where(eq(userConfigs.id, currentLocal.id));

        if (renamedTo) {
          await migrateNotificationDeliveriesOnRename(tx, {
            telegramId: currentLocal.telegramId,
            panelId,
            fromUsername: currentLocal.configUsername,
            toUsername: renamedTo,
            observedAt,
          });
        }

        await tx
          .update(users)
          .set({
            activeSubscriptionCount: activeConfigCountSql(currentLocal.telegramId),
            updatedAt: observedAt,
          })
          .where(eq(users.telegramId, currentLocal.telegramId));

        await tx.insert(auditLogs).values({
          id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId: params.actorTelegramId,
          action: 'admin_edit_user_config',
          entityType: 'user_config',
          entityId: renamedTo ?? currentLocal.configUsername,
          targetTelegramId: currentLocal.telegramId,
          metadata: JSON.stringify({
            panelId,
            fields: [...Object.keys(payload), ...(isRename ? ['username'] : [])],
            ...(renamedTo
              ? { oldUsername: currentLocal.configUsername, newUsername: renamedTo }
              : {}),
            serviceId: validUpdatedServiceId ?? params.serviceId,
            dataLimitGb: params.dataLimitGb,
            dataLimitResetStrategy: params.dataLimitResetStrategy,
            extendDays: params.extendDays,
            ipLimit: params.ipLimit,
            speedLimitKbps: params.speedLimitKbps,
            status: params.status,
          }),
        });
      });

      this.notifyInvalidation(currentLocal.telegramId);
      return updated;
    });
  }

  /**
   * Extract a likely Rebecca subscription URL from a text message.
   *
   * This intentionally does not accept every ordinary HTTPS URL.  Rebecca
   * subscription links always finish with an opaque credential/token segment;
   * matching that shape before calling the API avoids treating normal pasted
   * links as claim attempts. The panel remains the authority: this is only a
   * cheap pre-filter and never establishes ownership by itself.
   */
  extractSubUrl(text: string): string | null {
    for (const match of text.matchAll(URL_CANDIDATE_RE)) {
      const normalized = normalizeSubscriptionUrl(trimMessagePunctuation(match[0]));
      if (!normalized) continue;

      if (isLikelySubscriptionUrl(normalized)) {
        return normalized.toString();
      }
    }
    return null;
  }

  /**
   * Claim a subscription link.
   *
   * Rules (enforced atomically):
   *  1. Verify the URL exists on the Rebecca panel.
   *  2. If the username is already claimed by a DIFFERENT user → hard reject (no reassignment).
   *  3. If the username is already claimed by THIS user → idempotent success.
   *  4. Otherwise → insert claim record.
   *
   * The Rebecca Go API's `search` parameter understands subscription URLs,
   * credential keys, and signed subscription tokens. We use that targeted
   * lookup and then verify candidates via GET /api/user/:username, rather than
   * paginating every panel user (which is both slow and unsafe at scale).
   */
  async claimSubLink(telegramId: number, subUrl: string): Promise<SubscriptionClaimResult> {
    const db = getDb();

    const normalizedSubUrl = normalizeSubscriptionUrl(subUrl);
    if (!normalizedSubUrl || !isLikelySubscriptionUrl(normalizedSubUrl)) {
      return { success: false, messageKey: 'claim_failed' };
    }

    if (!this.acquireClaimCooldown(telegramId)) {
      return { success: false, messageKey: 'claim_rate_limited' };
    }

    try {
      const match = await this.findPanelUserForSubscription(normalizedSubUrl);
      if (!match) {
        return { success: false, messageKey: 'claim_failed' };
      }
      const { remote: matchedUser, panelId } = match;
      const matchedUsername = matchedUser.username;
      const matchedRemoteUserId = hasValidRemoteUserId(matchedUser.id) ? matchedUser.id : null;
      const claimOwnerCondition =
        matchedRemoteUserId !== null
          ? and(
              eq(userConfigs.panelId, panelId),
              or(
                eq(userConfigs.configUsername, matchedUsername),
                eq(userConfigs.remoteUserId, matchedRemoteUserId)
              )
            )
          : and(eq(userConfigs.panelId, panelId), eq(userConfigs.configUsername, matchedUsername));

      // Do an explicit owner check so a purchased config (not only a previous
      // manual claim) cannot be rebound. Both `(panel_id, config_username)` and
      // `(panel_id, remote_user_id)` are UNIQUE in the DB, and the insert below
      // is conflict-safe for concurrent requests across both constraints.
      const [existingClaim] = await db
        .select({
          telegramId: userConfigs.telegramId,
          configUsername: userConfigs.configUsername,
        })
        .from(userConfigs)
        .where(claimOwnerCondition)
        .limit(1);

      if (existingClaim) {
        if (existingClaim.telegramId === telegramId) {
          return {
            success: true,
            messageKey: 'claimed_success',
            username: existingClaim.configUsername,
            panelId,
          };
        }
        logger.warn(
          { telegramId, matchedUsername, owner: existingClaim.telegramId },
          'ConfigService: conflicting subscription claim attempt rejected'
        );
        return { success: false, messageKey: 'claim_already_claimed' };
      }

      // New claim — INSERT only. onConflictDoNothing guards both unique constraints
      // `(panel_id, config_username)` and `(panel_id, remote_user_id)`.
      const id = `uc_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
      let serviceId = (await this.panels.resolveTarget(panelId)).serviceId;
      if (matchedUser.service_id && matchedUser.service_id !== serviceId) {
        const [knownSvc] = await db
          .select({ serviceId: rebeccaPanelServices.serviceId })
          .from(rebeccaPanelServices)
          .where(
            and(
              eq(rebeccaPanelServices.panelId, panelId),
              eq(rebeccaPanelServices.serviceId, matchedUser.service_id)
            )
          )
          .limit(1);
        if (knownSvc) serviceId = knownSvc.serviceId;
      }
      const observedAt = new Date();
      const inserted = await db.transaction(async (tx) => {
        const created = await tx
          .insert(userConfigs)
          .values({
            id,
            telegramId,
            panelId,
            serviceId,
            configUsername: matchedUsername,
            remoteUserId: matchedRemoteUserId,
            subUrl: normalizedSubUrl.toString(),
            isClaimed: true,
            claimedAt: new Date(),
            remoteCreatedAt: remoteFingerprint(matchedUser),
            ...observedConfigLifecycle(matchedUser, observedAt),
          })
          .onConflictDoNothing()
          .returning({ telegramId: userConfigs.telegramId });
        if (created.length > 0) {
          await tx
            .update(users)
            .set({
              activeSubscriptionCount: activeConfigCountSql(telegramId),
              updatedAt: observedAt,
            })
            .where(eq(users.telegramId, telegramId));
        }
        return created;
      });

      if (inserted.length > 0) {
        this.notifyInvalidation(telegramId);
      }

      if (inserted.length === 0) {
        const [ownerAfterConflict] = await db
          .select({
            telegramId: userConfigs.telegramId,
            configUsername: userConfigs.configUsername,
          })
          .from(userConfigs)
          .where(claimOwnerCondition)
          .limit(1);
        if (ownerAfterConflict?.telegramId === telegramId) {
          return {
            success: true,
            messageKey: 'claimed_success',
            username: ownerAfterConflict.configUsername,
            panelId,
          };
        }
        logger.warn(
          { telegramId, matchedUsername, owner: ownerAfterConflict?.telegramId },
          'ConfigService: concurrent conflicting subscription claim rejected'
        );
        return { success: false, messageKey: 'claim_already_claimed' };
      }

      logger.info({ telegramId, matchedUsername }, 'ConfigService: sub-link claimed');
      return {
        success: true,
        messageKey: 'claimed_success',
        username: matchedUsername,
        panelId,
      };
    } catch (err) {
      // Subscription URLs carry credentials. Never put the raw value in logs.
      logger.error(
        { telegramId, errorName: err instanceof Error ? err.name : typeof err },
        'ConfigService: error claiming subscription link'
      );
      return { success: false, messageKey: 'claim_failed' };
    }
  }

  private acquireClaimCooldown(telegramId: number): boolean {
    const now = Date.now();
    const previous = this.claimCooldowns.get(telegramId) ?? 0;
    if (now - previous < CLAIM_COOLDOWN_MS) return false;

    this.claimCooldowns.set(telegramId, now);
    if (this.claimCooldowns.size > 10_000) {
      for (const [id, timestamp] of this.claimCooldowns) {
        if (now - timestamp >= CLAIM_COOLDOWN_MS) this.claimCooldowns.delete(id);
      }
    }
    return true;
  }

  private async findPanelUserForSubscription(
    submittedUrl: URL
  ): Promise<{ panelId: string; remote: RebeccaUserDetail } | null> {
    const locallyBound = await this.findLocallyBoundUser(submittedUrl);
    if (locallyBound) return locallyBound;

    const explicitUsername = explicitUsernameFromSubscriptionUrl(submittedUrl);
    for (const panelId of this.panels.getEnabledPanelIds()) {
      const rebeccaService = this.panels.getService(panelId);
      if (explicitUsername) {
        try {
          const remote = await rebeccaService.getUser(explicitUsername);
          if (subscriptionUrlBelongsToUser(submittedUrl, remote)) return { panelId, remote };
        } catch (err) {
          if (!(err instanceof RebeccaApiError && err.status === 404)) {
            logger.warn(
              { panelId, errorName: err instanceof Error ? err.name : typeof err },
              'Subscription claim panel lookup deferred'
            );
          }
        }
      }

      try {
        const candidates = await rebeccaService.getUsers(
          0,
          CLAIM_SEARCH_LIMIT,
          submittedUrl.toString(),
          undefined,
          true
        );
        for (const candidate of candidates.users) {
          const remote = await rebeccaGetUser(rebeccaService, {
            username: candidate.username,
            remoteUserId: candidate.id,
          });
          if (subscriptionUrlBelongsToUser(submittedUrl, remote)) return { panelId, remote };
        }
      } catch (err) {
        logger.warn(
          { panelId, errorName: err instanceof Error ? err.name : typeof err },
          'Subscription claim search failed on one Rebecca panel'
        );
      }
    }
    return null;
  }

  private async findLocallyBoundUser(
    submittedUrl: URL
  ): Promise<{ panelId: string; remote: RebeccaUserDetail } | null> {
    const [localConfig] = await getDb()
      .select({
        panelId: userConfigs.panelId,
        configUsername: userConfigs.configUsername,
        remoteUserId: userConfigs.remoteUserId,
      })
      .from(userConfigs)
      .where(eq(userConfigs.subUrl, submittedUrl.toString()))
      .limit(1);
    if (!localConfig) return null;

    try {
      const remote = await rebeccaGetUser(this.panels.getService(localConfig.panelId), {
        username: localConfig.configUsername,
        remoteUserId: localConfig.remoteUserId,
      });
      return subscriptionUrlBelongsToUser(submittedUrl, remote)
        ? { panelId: localConfig.panelId, remote }
        : null;
    } catch (err) {
      // A stale or 409-ambiguous local binding must not turn into a permanent
      // false negative. Panel/network errors still propagate; definite remote
      // 404 or 409 falls through to Rebecca's targeted credential/token lookup.
      if (err instanceof RebeccaApiError && (err.status === 404 || err.status === 409)) return null;
      throw err;
    }
  }

  /** Revoke subscription (rotate UUID) and update cached subUrl in DB */
  async revokeSubscription(configUsername: string, panelId?: string): Promise<string | undefined> {
    const config = await this.resolveLocalConfig(configUsername, panelId);
    return withConfigLock(config.panelId, config.configUsername, async (lease) => {
      const currentConfig = await this.resolveLocalConfig(config.configUsername, config.panelId);
      const service = this.panels.getService(currentConfig.panelId);
      const remote = await this.fetchRemoteUserForConfig(currentConfig);
      await this.assertConfigIncarnation(currentConfig, remote);

      lease.assertLeaseHeld();
      const updated = await rebeccaRevokeSubscription(service, {
        username: currentConfig.configUsername,
        remoteUserId: currentConfig.remoteUserId ?? remote.id,
      });
      const newSubUrl = canonicalSubscriptionUrls(updated)[0];
      const observedAt = new Date();
      await getDb().transaction(async (tx) => {
        await tx
          .update(userConfigs)
          .set({
            ...(newSubUrl ? { subUrl: newSubUrl } : {}),
            ...observedConfigLifecycle(updated, observedAt, currentConfig),
            updatedAt: observedAt,
          })
          .where(eq(userConfigs.id, currentConfig.id));
        await tx
          .update(users)
          .set({
            activeSubscriptionCount: activeConfigCountSql(currentConfig.telegramId),
            updatedAt: observedAt,
          })
          .where(eq(users.telegramId, currentConfig.telegramId));
      });
      this.notifyInvalidation(currentConfig.telegramId);
      return newSubUrl;
    });
  }

  /** Fetch live remote state, assert incarnation, update local cache and counters. */
  async refreshConfig(telegramId: number, configId: string) {
    const config = await this.getOwnedConfigById(telegramId, configId);
    if (!config) return null;
    return withConfigLock(config.panelId, config.configUsername, async () => {
      const currentConfig = await this.getOwnedConfigById(telegramId, configId);
      if (!currentConfig) return null;
      const remote = await this.getRemoteConfigDetail(currentConfig);
      await this.assertConfigIncarnation(currentConfig, remote);
      const observedAt = new Date();
      const lifecycle = observedConfigLifecycle(remote, observedAt, currentConfig);
      const remoteRenamed =
        hasValidRemoteUserId(remote.id) &&
        remote.username &&
        remote.username !== currentConfig.configUsername
          ? remote.username
          : undefined;
      await getDb().transaction(async (tx) => {
        let safeRenamedTo: string | undefined;
        if (remoteRenamed) {
          const [collision] = await tx
            .select({ id: userConfigs.id })
            .from(userConfigs)
            .where(
              and(
                eq(userConfigs.panelId, currentConfig.panelId),
                eq(userConfigs.configUsername, remoteRenamed)
              )
            )
            .limit(1);
          if (!collision) {
            safeRenamedTo = remoteRenamed;
          }
        }
        await tx
          .update(userConfigs)
          .set({
            ...lifecycle,
            ...(safeRenamedTo ? { configUsername: safeRenamedTo } : {}),
          })
          .where(eq(userConfigs.id, currentConfig.id));
        if (safeRenamedTo) {
          await migrateNotificationDeliveriesOnRename(tx, {
            telegramId: currentConfig.telegramId,
            panelId: currentConfig.panelId,
            fromUsername: currentConfig.configUsername,
            toUsername: safeRenamedTo,
            observedAt,
          });
        }
        await tx
          .update(users)
          .set({
            activeSubscriptionCount: activeConfigCountSql(currentConfig.telegramId),
            updatedAt: observedAt,
          })
          .where(eq(users.telegramId, currentConfig.telegramId));
      });
      this.notifyInvalidation(currentConfig.telegramId);
      return {
        panelStatus: lifecycle.panelStatus,
        panelDataLimit: lifecycle.panelDataLimit,
        panelUsedTraffic: lifecycle.panelUsedTraffic,
        panelExpire: lifecycle.panelExpire,
        panelOnHoldExpireDuration: lifecycle.panelOnHoldExpireDuration,
        lastSyncedAt: lifecycle.lastSyncedAt,
      };
    });
  }

  /**
   * Batch-refresh all configs owned by a user in minimal Rebecca HTTP calls:
   * configs that already have a numeric `remoteUserId` are fetched per-panel in
   * one `GET /api/users?user_id=...&links=false` call; legacy rows without
   * `remoteUserId` (or mocks lacking `getUsersByIds`) fall back to `refreshConfig`.
   */
  async batchRefreshOwnerConfigs(
    telegramId: number,
    configs: ConfigRecord[]
  ): Promise<{ syncedCount: number; failedCount: number }> {
    let syncedCount = 0;
    let failedCount = 0;

    const batchableByPanel = new Map<string, ConfigRecord[]>();
    const fallbackConfigs: ConfigRecord[] = [];

    for (const cfg of configs) {
      if (!hasValidRemoteUserId(cfg.remoteUserId)) {
        fallbackConfigs.push(cfg);
        continue;
      }
      let service: RebeccaService;
      try {
        service = this.panels.getService(cfg.panelId);
      } catch {
        failedCount += 1;
        continue;
      }
      if (typeof service.getUsersByIds !== 'function') {
        fallbackConfigs.push(cfg);
        continue;
      }
      const bucket = batchableByPanel.get(cfg.panelId) ?? [];
      bucket.push(cfg);
      batchableByPanel.set(cfg.panelId, bucket);
    }

    const db = getDb();
    for (const [panelId, panelConfigs] of batchableByPanel) {
      const service = this.panels.getService(panelId);
      const ids = panelConfigs.map((cfg) => cfg.remoteUserId!);
      let remoteById: Map<number, RebeccaUserDetail | RebeccaUserListItem>;
      try {
        const response = await service.getUsersByIds(ids, false);
        remoteById = new Map();
        for (const item of response.users) {
          if (hasValidRemoteUserId(item.id)) {
            remoteById.set(item.id, item);
          }
        }
      } catch {
        fallbackConfigs.push(...panelConfigs);
        continue;
      }

      for (const cfg of panelConfigs) {
        const remote = remoteById.get(cfg.remoteUserId!);
        if (!remote) {
          // Confirm missing/stale configs individually so 404 handling stays exact.
          fallbackConfigs.push(cfg);
          continue;
        }
        try {
          await withConfigLock(cfg.panelId, cfg.configUsername, async () => {
            const currentConfig = await this.getOwnedConfigById(telegramId, cfg.id);
            if (!currentConfig) return;
            await verifyOrEstablishConfigIncarnation(currentConfig, remote);
            const observedAt = new Date();
            const lifecycle = observedConfigLifecycle(remote, observedAt, currentConfig);
            const remoteRenamed =
              remote.username && remote.username !== currentConfig.configUsername
                ? remote.username
                : undefined;
            await db.transaction(async (tx) => {
              let safeRenamedTo: string | undefined;
              if (remoteRenamed) {
                const [collision] = await tx
                  .select({ id: userConfigs.id })
                  .from(userConfigs)
                  .where(
                    and(
                      eq(userConfigs.panelId, currentConfig.panelId),
                      eq(userConfigs.configUsername, remoteRenamed)
                    )
                  )
                  .limit(1);
                if (!collision) safeRenamedTo = remoteRenamed;
              }
              await tx
                .update(userConfigs)
                .set({
                  ...lifecycle,
                  ...(safeRenamedTo ? { configUsername: safeRenamedTo } : {}),
                })
                .where(eq(userConfigs.id, currentConfig.id));
              if (safeRenamedTo) {
                await migrateNotificationDeliveriesOnRename(tx, {
                  telegramId: currentConfig.telegramId,
                  panelId: currentConfig.panelId,
                  fromUsername: currentConfig.configUsername,
                  toUsername: safeRenamedTo,
                  observedAt,
                });
              }
              await tx
                .update(users)
                .set({
                  activeSubscriptionCount: activeConfigCountSql(currentConfig.telegramId),
                  updatedAt: observedAt,
                })
                .where(eq(users.telegramId, currentConfig.telegramId));
            });
            this.notifyInvalidation(currentConfig.telegramId);
          });
          syncedCount += 1;
        } catch (err) {
          if (err instanceof ConfigIncarnationMismatchError) {
            await this.markLocalConfigStale(cfg);
          }
          failedCount += 1;
        }
      }
    }

    for (const cfg of fallbackConfigs) {
      try {
        await this.refreshConfig(telegramId, cfg.id);
        syncedCount += 1;
      } catch {
        failedCount += 1;
      }
    }

    return { syncedCount, failedCount };
  }

  async resetUsage(configUsername: string, panelId?: string): Promise<void> {
    const config = await this.resolveLocalConfig(configUsername, panelId);
    return withConfigLock(config.panelId, config.configUsername, async (lease) => {
      const currentConfig = await this.resolveLocalConfig(config.configUsername, config.panelId);
      const service = this.panels.getService(currentConfig.panelId);
      const remote = await this.fetchRemoteUserForConfig(currentConfig);
      await this.assertConfigIncarnation(currentConfig, remote);
      lease.assertLeaseHeld();
      await rebeccaResetUserTraffic(service, {
        username: currentConfig.configUsername,
        remoteUserId: currentConfig.remoteUserId ?? remote.id,
      });

      const observedAt = new Date();
      const nextStatus = remote.status === 'limited' ? 'active' : remote.status;
      await getDb().transaction(async (tx) => {
        await tx
          .update(userConfigs)
          .set({
            ...observedConfigLifecycle(
              { ...remote, status: nextStatus, used_traffic: 0 },
              observedAt,
              currentConfig
            ),
            updatedAt: observedAt,
          })
          .where(eq(userConfigs.id, currentConfig.id));
        await tx
          .update(users)
          .set({
            activeSubscriptionCount: activeConfigCountSql(currentConfig.telegramId),
            updatedAt: observedAt,
          })
          .where(eq(users.telegramId, currentConfig.telegramId));
      });
      this.notifyInvalidation(currentConfig.telegramId);
    });
  }

  /** Toggle a locally bound config according to its current remote state. */
  async toggleConfig(
    configUsername: string,
    panelId?: string,
    options?: ConfigStatusChangeOptions | ConfigStatusActor
  ): Promise<'enabled' | 'disabled'> {
    const actor = resolveConfigStatusActor(options);
    const config = await this.resolveLocalConfig(configUsername, panelId);
    return withConfigLock(config.panelId, config.configUsername, async (lease) => {
      const currentConfig = await this.resolveLocalConfig(config.configUsername, config.panelId);
      const remote = await this.getRemoteConfigDetail(currentConfig);
      const enabled = remote.status === 'disabled';
      // Reuse the remote snapshot we already fetched to decide the toggle. The
      // old path fetched the same Rebecca user twice before every toggle.
      await this.setConfigEnabled(currentConfig, enabled, actor, remote, lease);
      return enabled ? 'enabled' : 'disabled';
    });
  }

  async disableConfig(
    configUsername: string,
    panelId?: string,
    options?: ConfigStatusChangeOptions | ConfigStatusActor
  ): Promise<void> {
    const actor = resolveConfigStatusActor(options);
    const config = await this.resolveLocalConfig(configUsername, panelId);
    return withConfigLock(config.panelId, config.configUsername, async (lease) => {
      const currentConfig = await this.resolveLocalConfig(config.configUsername, config.panelId);
      await this.setConfigEnabled(currentConfig, false, actor, undefined, lease);
    });
  }

  async enableConfig(
    configUsername: string,
    panelId?: string,
    options?: ConfigStatusChangeOptions | ConfigStatusActor
  ): Promise<void> {
    const actor = resolveConfigStatusActor(options);
    const config = await this.resolveLocalConfig(configUsername, panelId);
    return withConfigLock(config.panelId, config.configUsername, async (lease) => {
      const currentConfig = await this.resolveLocalConfig(config.configUsername, config.panelId);
      await this.setConfigEnabled(currentConfig, true, actor, undefined, lease);
    });
  }

  private async assertUserMayEnableConfig(config: ConfigRecord): Promise<void> {
    // Only configs explicitly paused by the user (`disabledReason === 'user'`) may be self-reenabled.
    // Configs disabled by admin, voided receipts, or directly on the Rebecca panel (`disabledReason IS NULL`)
    // remain locked against user self-reenable.
    if (config.disabledReason !== 'user') {
      const reason: ConfigSuspensionReason =
        config.disabledReason === 'void_receipt' ? 'void_receipt' : 'admin';
      throw new ConfigSuspendedByAdminError(reason);
    }

    const db = getDb();
    const [owner] = await db
      .select({
        balance: users.balance,
        groupId: users.groupId,
        groupExpiresAt: users.groupExpiresAt,
      })
      .from(users)
      .where(eq(users.telegramId, config.telegramId))
      .limit(1);

    if (!owner || owner.balance >= 0) {
      return;
    }

    const groupRows = await db
      .select()
      .from(userGroups)
      .where(
        owner.groupId
          ? or(eq(userGroups.id, owner.groupId), eq(userGroups.isDefault, true))
          : eq(userGroups.isDefault, true)
      );
    const assignedGroup = owner.groupId
      ? (groupRows.find((group) => group.id === owner.groupId) ?? null)
      : null;
    const defaultGroup = groupRows.find((group) => group.isDefault) ?? null;
    const effectivePolicy = resolveEffectivePolicyFromRows(owner, assignedGroup, defaultGroup);

    if (owner.balance + effectivePolicy.creditLimit < 0) {
      throw new ConfigSuspendedByAdminError('negative_balance');
    }
  }

  private async setConfigEnabled(
    config: ConfigRecord,
    enabled: boolean,
    actor: ConfigStatusActor,
    remoteSnapshot?: RebeccaUserDetail,
    lease?: ConfigLockLease
  ): Promise<void> {
    if (enabled && actor === 'user') {
      await this.assertUserMayEnableConfig(config);
    }

    const service = this.panels.getService(config.panelId);
    const remoteUser = remoteSnapshot ?? (await this.fetchRemoteUserForConfig(config));
    await this.assertConfigIncarnation(config, remoteUser);

    if (
      !enabled &&
      actor === 'user' &&
      remoteUser.status === 'disabled' &&
      config.disabledReason !== 'user'
    ) {
      const reason: ConfigSuspensionReason =
        config.disabledReason === 'void_receipt' ? 'void_receipt' : 'admin';
      throw new ConfigSuspendedByAdminError(reason);
    }

    lease?.assertLeaseHeld();
    const targetRef = {
      username: config.configUsername,
      remoteUserId: config.remoteUserId ?? remoteUser.id,
    };
    const remote = enabled
      ? await rebeccaEnableUser(service, targetRef)
      : await rebeccaDisableUser(service, targetRef);
    const observedAt = new Date();
    const disabledReason: ConfigDisabledReason | null = enabled ? null : actor;
    await getDb().transaction(async (tx) => {
      const [updated] = await tx
        .update(userConfigs)
        .set({
          ...observedConfigLifecycle(remote, observedAt, config),
          updatedAt: observedAt,
          disabledReason,
        })
        .where(eq(userConfigs.id, config.id))
        .returning({ id: userConfigs.id });
      if (!updated) throw new Error('CONFIG_NOT_FOUND');
      await tx
        .update(users)
        .set({
          activeSubscriptionCount: activeConfigCountSql(config.telegramId),
          updatedAt: observedAt,
        })
        .where(eq(users.telegramId, config.telegramId));
    });
    this.notifyInvalidation(config.telegramId);
  }

  private async markLocalConfigStale(config: ConfigRecord): Promise<void> {
    const observedAt = new Date();
    await getDb().transaction(async (tx) => {
      await tx
        .update(userConfigs)
        .set(deletedConfigLifecycle(observedAt))
        .where(eq(userConfigs.id, config.id));
      await tx
        .update(notificationDeliveries)
        .set({ conditionActive: false, updatedAt: observedAt })
        .where(
          and(
            eq(notificationDeliveries.panelId, config.panelId),
            notificationDeliveryUsernameMatch(config.configUsername)
          )
        );
      await tx
        .update(users)
        .set({
          activeSubscriptionCount: activeConfigCountSql(config.telegramId),
          updatedAt: observedAt,
        })
        .where(eq(users.telegramId, config.telegramId));
    });
    this.notifyInvalidation(config.telegramId);
  }

  private async assertConfigIncarnation(
    config: ConfigRecord,
    remote: RebeccaUserDetail
  ): Promise<void> {
    try {
      await verifyOrEstablishConfigIncarnation(config, remote);
    } catch (err) {
      if (err instanceof ConfigIncarnationMismatchError) {
        await this.markLocalConfigStale(config);
      }
      throw err;
    }
  }

  private async hasActiveIntentsForConfig(
    panelId: string,
    configUsername: string
  ): Promise<boolean> {
    const db = getDb();
    const [activePurchase] = await db
      .select({ id: purchaseIntents.id })
      .from(purchaseIntents)
      .where(
        and(
          eq(purchaseIntents.panelId, panelId),
          eq(purchaseIntents.configUsername, configUsername),
          inArray(purchaseIntents.status, [
            'pending',
            'reconciliation_required',
            'needs_manual_review',
          ])
        )
      )
      .limit(1);
    if (activePurchase) return true;

    const [activeRefund] = await db
      .select({ id: refundIntents.id })
      .from(refundIntents)
      .where(
        and(
          eq(refundIntents.panelId, panelId),
          eq(refundIntents.configUsername, configUsername),
          inArray(refundIntents.status, ['pending', 'reconciliation_required'])
        )
      )
      .limit(1);
    if (activeRefund) return true;

    const [activeTrial] = await db
      .select({ telegramId: trialClaims.telegramId })
      .from(trialClaims)
      .where(
        and(
          eq(trialClaims.panelId, panelId),
          eq(trialClaims.configUsername, configUsername),
          inArray(trialClaims.status, ['pending', 'compensating'])
        )
      )
      .limit(1);
    return Boolean(activeTrial);
  }

  /**
   * Permanently remove a config from BOTH the Rebecca panel (via its REST API)
   * and the bot's own database. This is intentionally destructive and unlike
   * disableConfig/enableConfig which only toggle the remote status.
   *
   * A Rebecca 404 (already deleted on the panel) is treated as success so a
   * caller can converge on the desired end state. Returns true when a matching
   * local row was actually removed.
   */
  async deleteConfigCompletely(
    configUsername: string,
    panelId?: string,
    options?: {
      /** Optional owner guard verified inside `withConfigLock` and on the final local DELETE. */
      expectedTelegramId?: number;
      /** When true, abort deletion if active purchase/refund intents or trial claims exist. */
      checkActiveIntents?: boolean;
      /** Optional local-row safety predicate evaluated on fresh DB state inside `withConfigLock`. */
      abortIfLocal?: (local: ConfigRecord) => boolean | Promise<boolean>;
      /**
       * Optional live-panel safety predicate evaluated atomically inside `withConfigLock`
       * AFTER verifying remote incarnation. When it returns `true`, the local cache is
       * refreshed from `remote` and deletion aborts cleanly (returning `false`).
       */
      abortIfRemote?: (remote: RebeccaUserDetail) => boolean;
    }
  ): Promise<boolean> {
    const db = getDb();
    if (this.legacySinglePanel && !panelId) {
      return withConfigLock('legacy', configUsername, async (lease) => {
        const [local] = await db
          .select()
          .from(userConfigs)
          .where(eq(userConfigs.configUsername, configUsername))
          .limit(1);
        if (local) {
          if (
            options?.expectedTelegramId !== undefined &&
            local.telegramId !== options.expectedTelegramId
          ) {
            return false;
          }
          if (options?.abortIfLocal && (await options.abortIfLocal(local))) {
            return false;
          }
          if (
            options?.checkActiveIntents &&
            (await this.hasActiveIntentsForConfig(local.panelId, local.configUsername))
          ) {
            return false;
          }
        }

        let deleteRemote = true;
        let resolvedRemoteUserId: number | null = local?.remoteUserId ?? null;
        try {
          const legacyService = this.panels.getService('legacy');
          const remote = local
            ? await this.fetchRemoteUserForConfig(local)
            : await legacyService.getUser(configUsername);
          if (hasValidRemoteUserId(remote.id)) {
            resolvedRemoteUserId = remote.id;
          }
          if (!local) {
            // Never let the legacy compatibility path become a generic Rebecca
            // deletion primitive for manually-created services.
            deleteRemote = false;
          } else {
            let incarnationVerified = false;
            try {
              await verifyOrEstablishConfigIncarnation(local, remote);
              incarnationVerified = true;
            } catch (err) {
              if (
                err instanceof ConfigIncarnationMismatchError ||
                err instanceof ConfigIncarnationUnverifiedError
              ) {
                logger.warn(
                  { configUsername, reason: err.message },
                  'Remote config identity could not be verified during legacy deletion; ' +
                    'preserving remote user'
                );
                deleteRemote = false;
              } else {
                throw err;
              }
            }
            if (incarnationVerified && options?.abortIfRemote?.(remote)) {
              await db
                .update(userConfigs)
                .set(observedConfigLifecycle(remote, new Date(), local))
                .where(eq(userConfigs.id, local.id));
              return false;
            }
          }
        } catch (err) {
          if (err instanceof RebeccaApiError && err.status === 404) {
            deleteRemote = false;
          } else {
            // A network/contract/identity-verification failure is not evidence
            // that this Rebecca username is safe to delete. Fail closed rather
            // than falling through to the destructive call.
            throw err;
          }
        }
        if (deleteRemote) {
          lease.assertLeaseHeld();
          try {
            await rebeccaDeleteUser(this.panels.getService('legacy'), {
              username: configUsername,
              remoteUserId: resolvedRemoteUserId,
            });
          } catch (err) {
            if (!(err instanceof RebeccaApiError && err.status === 404)) throw err;
          }
        }
        const deletedOwnerId = await db.transaction(async (tx) => {
          const deleteWhere =
            options?.expectedTelegramId !== undefined
              ? and(
                  eq(userConfigs.configUsername, configUsername),
                  eq(userConfigs.telegramId, options.expectedTelegramId)
                )
              : eq(userConfigs.configUsername, configUsername);
          const [deleted] = await tx.delete(userConfigs).where(deleteWhere).returning({
            configUsername: userConfigs.configUsername,
            telegramId: userConfigs.telegramId,
          });
          if (!deleted) return null;
          const now = new Date();
          await tx
            .update(notificationDeliveries)
            .set({ conditionActive: false, updatedAt: now })
            .where(notificationDeliveryUsernameMatch(configUsername));
          await tx
            .delete(notificationDeliveries)
            .where(eq(notificationDeliveries.configUsername, configUsername));
          await tx
            .update(configReconciliationIssues)
            .set({ status: 'resolved', resolvedAt: now, lastSeenAt: now })
            .where(
              and(
                eq(configReconciliationIssues.kind, 'local_missing_remote'),
                eq(configReconciliationIssues.configUsername, configUsername),
                sql`${configReconciliationIssues.status} IN ('open', 'ignored')`
              )
            );
          await tx
            .update(users)
            .set({
              activeSubscriptionCount: activeConfigCountSql(deleted.telegramId),
              updatedAt: now,
            })
            .where(eq(users.telegramId, deleted.telegramId));
          return deleted.telegramId;
        });
        if (deletedOwnerId === null) return false;
        this.notifyInvalidation(deletedOwnerId);
        return true;
      });
    }
    const config = await this.resolveLocalConfig(configUsername, panelId);
    if (
      options?.expectedTelegramId !== undefined &&
      config.telegramId !== options.expectedTelegramId
    ) {
      return false;
    }
    return withConfigLock(config.panelId, config.configUsername, async (lease) => {
      const [currentConfig] = await db
        .select()
        .from(userConfigs)
        .where(eq(userConfigs.id, config.id))
        .limit(1);
      if (!currentConfig) return false;
      if (
        options?.expectedTelegramId !== undefined &&
        currentConfig.telegramId !== options.expectedTelegramId
      ) {
        return false;
      }
      if (options?.abortIfLocal && (await options.abortIfLocal(currentConfig))) {
        return false;
      }
      if (
        options?.checkActiveIntents &&
        (await this.hasActiveIntentsForConfig(currentConfig.panelId, currentConfig.configUsername))
      ) {
        return false;
      }

      let deleteRemote = true;
      let resolvedRemoteUserId: number | null = currentConfig.remoteUserId ?? null;
      try {
        const remote = await this.fetchRemoteUserForConfig(currentConfig);
        if (hasValidRemoteUserId(remote.id)) {
          resolvedRemoteUserId = remote.id;
        }
        let incarnationVerified = false;
        try {
          await verifyOrEstablishConfigIncarnation(currentConfig, remote);
          incarnationVerified = true;
        } catch (err) {
          if (
            err instanceof ConfigIncarnationMismatchError ||
            err instanceof ConfigIncarnationUnverifiedError
          ) {
            logger.warn(
              {
                configUsername: currentConfig.configUsername,
                panelId: currentConfig.panelId,
                reason: err.message,
              },
              'Remote config identity could not be verified during deletion; preserving remote user'
            );
            deleteRemote = false;
          } else {
            throw err;
          }
        }
        if (incarnationVerified && options?.abortIfRemote?.(remote)) {
          await db
            .update(userConfigs)
            .set(observedConfigLifecycle(remote, new Date(), currentConfig))
            .where(eq(userConfigs.id, currentConfig.id));
          return false;
        }
      } catch (err) {
        if (err instanceof RebeccaApiError && err.status === 404) {
          deleteRemote = false;
        } else {
          throw err;
        }
      }

      if (deleteRemote) {
        lease.assertLeaseHeld();
        try {
          await rebeccaDeleteUser(this.panels.getService(currentConfig.panelId), {
            username: currentConfig.configUsername,
            remoteUserId: resolvedRemoteUserId,
          });
        } catch (err) {
          if (!(err instanceof RebeccaApiError && err.status === 404)) throw err;
        }
      }

      const deletedOwnerId = await db.transaction(async (tx) => {
        const deleteWhere =
          options?.expectedTelegramId !== undefined
            ? and(
                eq(userConfigs.id, currentConfig.id),
                eq(userConfigs.telegramId, options.expectedTelegramId)
              )
            : eq(userConfigs.id, currentConfig.id);
        const [deleted] = await tx.delete(userConfigs).where(deleteWhere).returning({
          configUsername: userConfigs.configUsername,
          telegramId: userConfigs.telegramId,
        });
        if (!deleted) return null;
        const now = new Date();
        await tx
          .update(notificationDeliveries)
          .set({ conditionActive: false, updatedAt: now })
          .where(
            and(
              eq(notificationDeliveries.panelId, currentConfig.panelId),
              notificationDeliveryUsernameMatch(currentConfig.configUsername)
            )
          );
        await tx
          .delete(notificationDeliveries)
          .where(
            and(
              eq(notificationDeliveries.panelId, currentConfig.panelId),
              eq(notificationDeliveries.configUsername, currentConfig.configUsername)
            )
          );
        await tx
          .update(configReconciliationIssues)
          .set({ status: 'resolved', resolvedAt: now, lastSeenAt: now })
          .where(
            and(
              eq(configReconciliationIssues.kind, 'local_missing_remote'),
              eq(configReconciliationIssues.panelId, currentConfig.panelId),
              eq(configReconciliationIssues.configUsername, currentConfig.configUsername),
              sql`${configReconciliationIssues.status} IN ('open', 'ignored')`
            )
          );
        await tx
          .update(users)
          .set({
            activeSubscriptionCount: activeConfigCountSql(deleted.telegramId),
            updatedAt: now,
          })
          .where(eq(users.telegramId, deleted.telegramId));
        return deleted.telegramId;
      });
      if (deletedOwnerId === null) return false;
      this.notifyInvalidation(deletedOwnerId);
      return true;
    });
  }

  private async resolveLocalConfig(configUsername: string, panelId?: string) {
    const rows = await getDb()
      .select()
      .from(userConfigs)
      .where(
        panelId
          ? and(eq(userConfigs.panelId, panelId), eq(userConfigs.configUsername, configUsername))
          : eq(userConfigs.configUsername, configUsername)
      )
      .limit(2);
    if (rows.length === 0) throw new Error('CONFIG_NOT_FOUND');
    if (!panelId && rows.length > 1) throw new Error('AMBIGUOUS_CONFIG_USERNAME');
    return rows[0]!;
  }
}

/** Normalize names to Rebecca's verified 3–32 character username contract. */
function sanitize(name: string): string {
  return name.replace(/[^a-zA-Z0-9._@-]/g, '_').toLowerCase();
}

function toRebeccaUsername(name: string, counter: number): string {
  const suffix = `_${counter}`;
  let normalized = sanitize(name);
  if (!normalized) normalized = `cfg${suffix}`;

  if (normalized.length > MAX_REBECCA_USERNAME_LENGTH) {
    const prefixLength = MAX_REBECCA_USERNAME_LENGTH - suffix.length;
    const prefix = normalized.slice(0, Math.max(0, prefixLength)) || 'cfg';
    normalized = `${prefix}${suffix}`;
  }

  if (normalized.length < MIN_REBECCA_USERNAME_LENGTH) {
    normalized = `cfg${suffix}`;
  }
  if (normalized.length > MAX_REBECCA_USERNAME_LENGTH) {
    // This can only happen if the counter itself has exceeded the supported
    // integer range, but keep the API boundary explicit and fail closed.
    throw new Error('CONFIG_USERNAME_TOO_LONG');
  }
  return normalized;
}

function toRebeccaRandomUsername(name: string, randomTail: string): string {
  const cleanTail = sanitize(randomTail) || '8f2d';
  const suffix = `_${cleanTail}`;
  let normalized = sanitize(name);
  if (!normalized) normalized = `cfg${suffix}`;

  if (normalized.length > MAX_REBECCA_USERNAME_LENGTH) {
    const prefixLength = MAX_REBECCA_USERNAME_LENGTH - suffix.length;
    const head = normalized.slice(0, Math.max(0, prefixLength)).replace(/_+$/u, '') || 'cfg';
    normalized = `${head}${suffix}`.slice(0, MAX_REBECCA_USERNAME_LENGTH);
  }

  if (normalized.length < MIN_REBECCA_USERNAME_LENGTH) {
    normalized = `cfg${suffix}`.slice(0, MAX_REBECCA_USERNAME_LENGTH);
  }
  return normalized;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getDateTokens(now = new Date()): {
  date: string;
  year: string;
  yy: string;
  month: string;
  day: string;
  jalali_year: string;
  jyear: string;
  jalali_month: string;
  jmonth: string;
  jalali_day: string;
  jday: string;
} {
  const yy = String(now.getFullYear()).slice(-2);
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const dateStr = `${yy}${month}`;

  let jyear = '1405';
  let jmonth = '01';
  let jday = '01';
  try {
    const parts = new Intl.DateTimeFormat('en-US-u-ca-persian', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const pYear = parts.find((p) => p.type === 'year')?.value;
    const pMonth = parts.find((p) => p.type === 'month')?.value;
    const pDay = parts.find((p) => p.type === 'day')?.value;
    if (pYear) jyear = pYear;
    if (pMonth) jmonth = pMonth.padStart(2, '0');
    if (pDay) jday = pDay.padStart(2, '0');
  } catch {
    // Fallback if Persian calendar locale not supported in environment
  }

  return {
    date: dateStr,
    year,
    yy,
    month,
    day,
    jalali_year: jyear,
    jyear,
    jalali_month: jmonth,
    jmonth,
    jalali_day: jday,
    jday,
  };
}

export function renderNamingTemplate(
  template: string,
  values: {
    prefix: string;
    telegramId: number | string;
    counter?: number | string;
    random4: string;
    random6: string;
    random8: string;
    dateTokens?: ReturnType<typeof getDateTokens>;
  }
): string {
  const dt = values.dateTokens ?? getDateTokens();
  return template
    .replaceAll('{prefix}', values.prefix)
    .replaceAll('{telegram_id}', String(values.telegramId))
    .replaceAll('{counter}', values.counter !== undefined ? String(values.counter) : '')
    .replaceAll('{random4}', values.random4)
    .replaceAll('{random6}', values.random6)
    .replaceAll('{random8}', values.random8)
    .replaceAll('{date}', dt.date)
    .replaceAll('{year}', dt.year)
    .replaceAll('{yy}', dt.yy)
    .replaceAll('{month}', dt.month)
    .replaceAll('{day}', dt.day)
    .replaceAll('{jalali_year}', dt.jalali_year)
    .replaceAll('{jyear}', dt.jyear)
    .replaceAll('{jalali_month}', dt.jalali_month)
    .replaceAll('{jmonth}', dt.jmonth)
    .replaceAll('{jalali_day}', dt.jalali_day)
    .replaceAll('{jday}', dt.jday);
}

function templateCounterPattern(template: string, prefix: string): RegExp {
  const primaryMarker = '__counter_primary__';
  const additionalMarker = '__counter_additional__';
  let foundCounter = false;
  let source = template.replace(/\{counter\}/g, () => {
    if (!foundCounter) {
      foundCounter = true;
      return primaryMarker;
    }
    return additionalMarker;
  });
  if (!foundCounter) source += `_${primaryMarker}`;
  source = source
    .replaceAll('{prefix}', prefix)
    .replaceAll('{telegram_id}', '__telegram__')
    .replaceAll('{random4}', '__random__')
    .replaceAll('{random6}', '__random6__')
    .replaceAll('{random8}', '__random8__')
    .replaceAll('{date}', '__date__')
    .replaceAll('{year}', '__year__')
    .replaceAll('{yy}', '__yy__')
    .replaceAll('{month}', '__month__')
    .replaceAll('{day}', '__day__')
    .replaceAll('{jalali_year}', '__jyear__')
    .replaceAll('{jyear}', '__jyear__')
    .replaceAll('{jalali_month}', '__jmonth__')
    .replaceAll('{jmonth}', '__jmonth__')
    .replaceAll('{jalali_day}', '__jday__')
    .replaceAll('{jday}', '__jday__');
  // Long templates are truncated by toRebeccaUsername and retain a trailing
  // counter. In that form the literal template prefix is no longer reliable;
  // a conservative suffix scan may skip numbers from another naming mode but
  // can never reuse a panel name.
  const projected = sanitize(source)
    .replace(primaryMarker, '0')
    .replaceAll(additionalMarker, '0')
    .replaceAll('__telegram__', '999999999999999')
    .replaceAll('__random__', '0000')
    .replaceAll('__random6__', '000000')
    .replaceAll('__random8__', '00000000')
    .replaceAll('__date__', '0000')
    .replaceAll('__year__', '0000')
    .replaceAll('__yy__', '00')
    .replaceAll('__month__', '00')
    .replaceAll('__day__', '00')
    .replaceAll('__jyear__', '0000')
    .replaceAll('__jmonth__', '00')
    .replaceAll('__jday__', '00');
  if (projected.length > MAX_REBECCA_USERNAME_LENGTH) {
    return /_(?<counter>\d+)$/i;
  }
  source = escapeRegExp(sanitize(source))
    .replace(primaryMarker, '(?<counter>\\d+)')
    .replaceAll(additionalMarker, '\\d+')
    .replaceAll('__telegram__', '\\d+')
    .replaceAll('__random__', '[a-f0-9]{4}')
    .replaceAll('__random6__', '[a-f0-9]{6}')
    .replaceAll('__random8__', '[a-f0-9]{8}')
    .replaceAll('__date__', '\\d{4}')
    .replaceAll('__year__', '\\d{4}')
    .replaceAll('__yy__', '\\d{2}')
    .replaceAll('__month__', '\\d{2}')
    .replaceAll('__day__', '\\d{2}')
    .replaceAll('__jyear__', '\\d{4}')
    .replaceAll('__jmonth__', '\\d{2}')
    .replaceAll('__jday__', '\\d{2}');
  return new RegExp(`^${source}$`, 'i');
}

export interface CustomNamingTemplatePreview {
  /** Final Rebecca-compliant username (3–32 chars, lowercase, sanitized). */
  preview: string;
  /** True when the template lacked `{counter}` and `{random*}`, so `_{counter}` was auto-appended. */
  autoCounterAppended: boolean;
  /** True when the rendered candidate exceeded Rebecca's 32-character limit and was trimmed. */
  truncated: boolean;
}

export function previewCustomNamingTemplate(
  template: string,
  prefix: string,
  sampleTelegramId = 6698253699,
  sampleCounter = 1,
  now = new Date()
): CustomNamingTemplatePreview {
  const isDefaultSeed = sampleTelegramId === 6698253699 && sampleCounter === 1;
  const seedDigest = isDefaultSeed
    ? ''
    : crypto.createHash('sha256').update(`${sampleTelegramId}:${sampleCounter}`).digest('hex');
  const random4 = isDefaultSeed ? '8f2d' : seedDigest.slice(0, 4);
  const random6 = isDefaultSeed ? 'a7f9b2' : seedDigest.slice(4, 10);
  const random8 = isDefaultSeed ? 'd3f1a24c' : seedDigest.slice(10, 18);

  const dateTokens = getDateTokens(now);
  const usesCounter = templateUsesCounter(template);
  const autoCounterAppended = usesCounter && !template.includes('{counter}');
  const rendered = renderNamingTemplate(template, {
    prefix,
    telegramId: sampleTelegramId,
    counter: usesCounter ? sampleCounter : undefined,
    random4,
    random6,
    random8,
    dateTokens,
  });

  if (!usesCounter) {
    const fallbackTail = template.includes('{random8}')
      ? random8
      : template.includes('{random6}')
        ? random6
        : random4;
    const rawNormalized = sanitize(rendered);
    return {
      preview: toRebeccaRandomUsername(rendered, fallbackTail),
      autoCounterAppended: false,
      truncated: rawNormalized.length > MAX_REBECCA_USERNAME_LENGTH,
    };
  }

  const name = template.includes('{counter}') ? rendered : `${rendered}_${sampleCounter}`;
  const rawNormalized = sanitize(name);
  return {
    preview: toRebeccaUsername(name, sampleCounter),
    autoCounterAppended,
    truncated: rawNormalized.length > MAX_REBECCA_USERNAME_LENGTH,
  };
}

export function previewConfigName(
  translationService: { getSetting: (key: string, fallback?: string) => string },
  sampleTelegramId = 6698253699,
  sampleCounter = 1
): string {
  const mode = translationService.getSetting('naming_mode', 'custom');
  const prefix = translationService.getSetting('naming_prefix', 'rebecca');
  const now = new Date();
  const yy = String(now.getFullYear()).slice(-2);
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dateStr = `${yy}${mm}`;

  const isDefaultSeed = sampleTelegramId === 6698253699 && sampleCounter === 1;
  const seedDigest = isDefaultSeed
    ? ''
    : crypto.createHash('sha256').update(`${sampleTelegramId}:${sampleCounter}`).digest('hex');
  const random6 = isDefaultSeed ? 'a7f9b2' : seedDigest.slice(4, 10);
  const random8 = isDefaultSeed ? 'd3f1a24c' : seedDigest.slice(10, 18);

  if (mode === 'prefix_number') {
    return toRebeccaUsername(`${prefix}_${sampleCounter}`, sampleCounter);
  }
  if (mode === 'telegramid_number') {
    return toRebeccaUsername(`${sampleTelegramId}_${sampleCounter}`, sampleCounter);
  }
  if (mode === 'prefix_telegramid_number') {
    return toRebeccaUsername(`${prefix}_${sampleTelegramId}_${sampleCounter}`, sampleCounter);
  }
  if (mode === 'prefix_random') {
    return toRebeccaRandomUsername(`${prefix}_${random6}`, random6);
  }
  if (mode === 'random_alphanumeric') {
    const shortPrefix = sanitize(prefix).slice(0, 4) || 'cfg';
    return toRebeccaRandomUsername(`${shortPrefix}_${random8}`, random8);
  }
  if (mode === 'prefix_date_counter') {
    return toRebeccaUsername(`${prefix}_${dateStr}_${sampleCounter}`, sampleCounter);
  }
  const template = translationService.getSetting(
    'custom_naming_template',
    '{prefix}_{telegram_id}_{counter}'
  );
  return previewCustomNamingTemplate(template, prefix, sampleTelegramId, sampleCounter, now)
    .preview;
}

function prefixCounterPattern(prefix: string): RegExp {
  const normalized = sanitize(prefix);
  if (`${normalized}_${MAX_COUNTER}`.length > MAX_REBECCA_USERNAME_LENGTH) {
    return /_(?<counter>\d+)$/i;
  }
  return new RegExp(`^${escapeRegExp(normalized)}_(?<counter>\\d+)$`, 'i');
}

function prefixDateCounterPattern(prefix: string): RegExp {
  const normalized = sanitize(prefix);
  if (`${normalized}_9999_${MAX_COUNTER}`.length > MAX_REBECCA_USERNAME_LENGTH) {
    return /_(?<counter>\d+)$/i;
  }
  return new RegExp(`^${escapeRegExp(normalized)}_\\d{4}_(?<counter>\\d+)$`, 'i');
}

function prefixTelegramIdCounterPattern(prefix: string): RegExp {
  const normalized = sanitize(prefix);
  if (`${normalized}_999999999999999_${MAX_COUNTER}`.length > MAX_REBECCA_USERNAME_LENGTH) {
    return /_(?<counter>\d+)$/i;
  }
  return new RegExp(`^${escapeRegExp(normalized)}_\\d+_(?<counter>\\d+)$`, 'i');
}

function trimMessagePunctuation(value: string): string {
  return value.replace(/[.,!?;:]+$/u, '').replace(/[)\]}]+$/u, '');
}

function normalizeSubscriptionUrl(value: string): URL | null {
  try {
    const parsed = new URL(value.trim());
    // Rebecca is deployed behind a real TLS domain.  Subscription URLs carry
    // bearer-like credentials, so accepting a plaintext HTTP link here would
    // train users to disclose those credentials over an insecure transport.
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      return null;
    }
    // Telegram clients commonly add a fragment when sharing a link. Fragments
    // are not sent to Rebecca and must not prevent exact canonical comparison.
    parsed.hash = '';
    return parsed;
  } catch {
    return null;
  }
}

function isLikelySubscriptionUrl(url: URL): boolean {
  const terminalSegment = url.pathname.split('/').filter(Boolean).at(-1);
  return (
    terminalSegment !== undefined &&
    (CREDENTIAL_KEY_RE.test(terminalSegment) || OPAQUE_SUBSCRIPTION_TOKEN_RE.test(terminalSegment))
  );
}

function subscriptionUrlBelongsToUser(submittedUrl: URL, user: RebeccaUserDetail): boolean {
  return canonicalSubscriptionUrls(user).some((candidate) => {
    const normalized = normalizeSubscriptionUrl(candidate);
    return normalized?.toString() === submittedUrl.toString();
  });
}

function canonicalSubscriptionUrls(user: RebeccaUserDetail): string[] {
  const variants = user.subscription_urls;
  const aliases =
    variants && typeof variants === 'object'
      ? Object.values(variants).filter((value): value is string => typeof value === 'string')
      : [];
  return [user.subscription_url, user.key_subscription_url, ...aliases].filter(
    (value): value is string => typeof value === 'string' && value.length > 0
  );
}

function explicitUsernameFromSubscriptionUrl(url: URL): string | null {
  const parts = url.pathname.split('/').filter(Boolean);
  // A Rebecca subscription path is always present (default: /sub). Therefore
  // username/key links have at least three path segments, while opaque key and
  // signed-token links do not expose a trustworthy username.
  if (parts.length < 3) return null;
  const encodedUsername = parts.at(-2);
  if (!encodedUsername) return null;
  try {
    const username = decodeURIComponent(encodedUsername);
    return /^[a-z0-9_-]{1,128}$/i.test(username) ? username : null;
  } catch {
    return null;
  }
}
