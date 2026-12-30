/**
 * Notifier job — low-traffic and near-expiry config warnings.
 *
 * Each warning reason is persisted independently. This means a user receives
 * a fresh alert when a second reason becomes true, but not the same alert on
 * every hourly sweep. Recovery clears that reason so a later recurrence is
 * announced again.
 */
import cron from 'node-cron';
import { InlineKeyboard, type Api } from 'grammy';
import { and, asc, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import type { RebeccaUserDetail, RebeccaUserListItem } from '../domain/services/RebeccaService.js';
import {
  hasValidRemoteUserId,
  RebeccaOriginDownError,
  rebeccaGetUser,
} from '../domain/services/RebeccaService.js';
import {
  remoteMatchesLocalIncarnationWithoutDb,
  selectBulkRemoteCandidate,
} from '../domain/services/ConfigIncarnation.js';
import { normalizeDataLimit } from '../domain/services/TrafficLimit.js';
import {
  RebeccaPanelNotConfiguredError,
  type RebeccaPanelRegistry,
} from '../domain/services/RebeccaPanelRegistry.js';
import type { RebeccaService } from '../domain/services/RebeccaService.js';
import { getRebeccaService } from '../domain/services/RebeccaPanelAccess.js';
import type { SupportedLocale, TranslationService } from '../domain/services/TranslationService.js';
import { getDb } from '../infra/db.js';
import { notificationDeliveries, userConfigs, users } from '../infra/schema.js';
import {
  formatPurchaseGiftRewardLabel,
  type PurchaseGiftService,
} from '../domain/services/PurchaseGiftService.js';
import { logger } from '../infra/logger.js';
import { buildUserScreen } from '../telegram/designSystem.js';
import { tForLocale } from '../telegram/locale.js';
import { escapeTelegramMarkdown } from '../telegram/rendering.js';
import { registerDurablePushMessage, withUiMessageRole } from '../telegram/ui.js';
import { formatTelegramConfigRef } from '../domain/services/TelegramFormatting.js';
import { jobRunner } from './workerRuntime.js';
import { isPermanentTelegramDeliveryError } from './telegramErrors.js';

export const NOTIFIER_CONDITION_TYPES = ['low_traffic', 'near_expiry'] as const;
export const NOTIFICATION_TYPES = [
  ...NOTIFIER_CONDITION_TYPES,
  'auto_renew_low_balance',
  'auto_renew_package_missing',
] as const;
const RENEWABLE_STATUSES = new Set(['active', 'on_hold', 'limited', 'expired']);
const NOTIFICATION_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const BYTES_PER_GB = 1024 ** 3;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export type ConfigNotificationRecipient = {
  configId: string;
  panelId: string;
  serviceId: number;
  configUsername: string;
  remoteUserId?: number | null;
  remoteCreatedAt?: string | null;
  subUrl?: string | null;
  userLabel?: string | null;
  telegramId: number;
  /** Persisted from the latest Telegram update; legacy rows default to FA. */
  locale?: SupportedLocale;
  autoRenewEnabled?: boolean;
};

export type NotificationAssessment = {
  renewable: boolean;
  lowTraffic: boolean;
  nearExpiry: boolean;
  remainingBytes: number | null;
  secondsToExpiry: number | null;
};

export interface NotificationDeliveryStore {
  /**
   * Only returns user configs that are NOT managed by auto-renew (autoRenewEnabled = false).
   */
  listConfigs(): Promise<ConfigNotificationRecipient[]>;
  reserve(
    recipient: ConfigNotificationRecipient,
    notificationType: NotificationType,
    now: Date
  ): Promise<boolean>;
  deactivate(
    recipient: ConfigNotificationRecipient,
    notificationType: NotificationType,
    now: Date
  ): Promise<void>;
  release(
    recipient: ConfigNotificationRecipient,
    notificationTypes: NotificationType[],
    now: Date
  ): Promise<void>;
  suppressPermanently?(
    recipient: ConfigNotificationRecipient,
    notificationTypes: NotificationType[],
    now: Date
  ): Promise<void>;
}

const PERMANENT_SUPPRESSION_UNTIL = new Date('2099-01-01T00:00:00.000Z');

/** PostgreSQL-backed dedupe state, shared across process restarts. */
export class PostgresNotificationDeliveryStore implements NotificationDeliveryStore {
  /** Only returns user configs that are NOT managed by auto-renew (autoRenewEnabled = false). */
  async listConfigs(): Promise<ConfigNotificationRecipient[]> {
    const PAGE_SIZE = 500;
    const all: ConfigNotificationRecipient[] = [];
    let cursor = '';
    for (;;) {
      const rows = await getDb()
        .select({
          configId: userConfigs.id,
          panelId: userConfigs.panelId,
          serviceId: userConfigs.serviceId,
          configUsername: userConfigs.configUsername,
          remoteUserId: userConfigs.remoteUserId,
          remoteCreatedAt: userConfigs.remoteCreatedAt,
          subUrl: userConfigs.subUrl,
          userLabel: userConfigs.userLabel,
          telegramId: userConfigs.telegramId,
          locale: users.locale,
          autoRenewEnabled: userConfigs.autoRenewEnabled,
        })
        .from(userConfigs)
        .innerJoin(users, eq(userConfigs.telegramId, users.telegramId))
        .where(
          and(
            eq(userConfigs.autoRenewEnabled, false),
            eq(users.isBanned, false),
            or(isNull(userConfigs.panelStatus), ne(userConfigs.panelStatus, 'deleted')),
            ...(cursor ? [gt(userConfigs.id, cursor)] : [])
          )
        )
        .orderBy(asc(userConfigs.id))
        .limit(PAGE_SIZE);
      if (rows.length === 0) break;
      for (const { locale, ...recipient } of rows) {
        all.push({
          ...recipient,
          locale: locale === 'en' || locale === 'fa' ? locale : undefined,
        });
      }
      if (rows.length < PAGE_SIZE) break;
      cursor = rows[rows.length - 1]!.configId;
    }
    return all;
  }

  async reserve(
    recipient: ConfigNotificationRecipient,
    notificationType: NotificationType,
    now: Date
  ): Promise<boolean> {
    const cooldownCutoff = new Date(now.getTime() - NOTIFICATION_COOLDOWN_MS);
    const [reserved] = await getDb()
      .insert(notificationDeliveries)
      .values({
        telegramId: recipient.telegramId,
        panelId: recipient.panelId,
        configUsername: recipient.configUsername,
        notificationType,
        conditionActive: true,
        lastSentAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          notificationDeliveries.telegramId,
          notificationDeliveries.panelId,
          notificationDeliveries.configUsername,
          notificationDeliveries.notificationType,
        ],
        set: {
          conditionActive: true,
          lastSentAt: now,
          updatedAt: now,
        },
        // The database decides eligibility atomically. A condition that
        // recovered since its last alert is immediately eligible; a continuous
        // condition is eligible once per cooldown window at most.
        setWhere: sql`
          ${notificationDeliveries.conditionActive} = false
          OR ${notificationDeliveries.lastSentAt} IS NULL
          OR ${notificationDeliveries.lastSentAt} <= ${cooldownCutoff}
        `,
      })
      .returning({ notificationType: notificationDeliveries.notificationType });
    return reserved !== undefined;
  }

  async deactivate(
    recipient: ConfigNotificationRecipient,
    notificationType: NotificationType,
    now: Date
  ): Promise<void> {
    await getDb()
      .update(notificationDeliveries)
      .set({ conditionActive: false, updatedAt: now })
      .where(
        and(
          eq(notificationDeliveries.telegramId, recipient.telegramId),
          eq(notificationDeliveries.panelId, recipient.panelId),
          eq(notificationDeliveries.configUsername, recipient.configUsername),
          eq(notificationDeliveries.notificationType, notificationType)
        )
      );
  }

  async release(
    recipient: ConfigNotificationRecipient,
    notificationTypes: NotificationType[],
    now: Date
  ): Promise<void> {
    if (notificationTypes.length === 0) return;
    await getDb()
      .update(notificationDeliveries)
      .set({ conditionActive: false, updatedAt: now })
      .where(
        and(
          eq(notificationDeliveries.telegramId, recipient.telegramId),
          eq(notificationDeliveries.panelId, recipient.panelId),
          eq(notificationDeliveries.configUsername, recipient.configUsername),
          inArray(notificationDeliveries.notificationType, notificationTypes)
        )
      );
  }

  async suppressPermanently(
    recipient: ConfigNotificationRecipient,
    notificationTypes: NotificationType[],
    now: Date
  ): Promise<void> {
    if (notificationTypes.length === 0) return;
    await getDb()
      .update(notificationDeliveries)
      .set({ conditionActive: true, lastSentAt: PERMANENT_SUPPRESSION_UNTIL, updatedAt: now })
      .where(
        and(
          eq(notificationDeliveries.telegramId, recipient.telegramId),
          eq(notificationDeliveries.panelId, recipient.panelId),
          eq(notificationDeliveries.configUsername, recipient.configUsername),
          inArray(notificationDeliveries.notificationType, notificationTypes)
        )
      );
  }
}

let task: ReturnType<typeof cron.schedule> | null = null;
export function startNotifierCron(
  panels: RebeccaPanelRegistry,
  translationService: TranslationService,
  telegramApi: Api,
  purchaseGiftService?: Pick<PurchaseGiftService, 'findEligibleEarlyRenewalGifts'>
) {
  stopNotifierCron();
  const deliveryStore = new PostgresNotificationDeliveryStore();
  const run = async (): Promise<void> => {
    try {
      await jobRunner.run('notifier', async (signal) => {
        await runNotifierSweep(
          panels,
          translationService,
          telegramApi,
          deliveryStore,
          new Date(),
          signal,
          purchaseGiftService
        );
      });
    } catch (err) {
      logger.error({ err }, 'Notifier cron worker failed');
    }
  };
  // Run sweep every hour (UTC). The durable delivery store, rather than the cron
  // schedule alone, prevents repeated messages after restarts or overlap.
  task = cron.schedule(
    '0 * * * *',
    () => {
      void run();
    },
    { timezone: 'UTC' }
  );

  logger.info('Notifier cron worker started (hourly UTC, persistent dedupe enabled)');
}

export async function runNotifierSweep(
  panels: Pick<RebeccaPanelRegistry, 'getService'> | RebeccaService,
  translationService: TranslationService,
  telegramApi: Api,
  deliveryStore: NotificationDeliveryStore = new PostgresNotificationDeliveryStore(),
  now = new Date(),
  signal?: AbortSignal,
  purchaseGiftService?: Pick<PurchaseGiftService, 'findEligibleEarlyRenewalGifts'>
): Promise<void> {
  logger.info('Running low-traffic and expiry notification sweep...');
  let configs: ConfigNotificationRecipient[];
  try {
    configs = await deliveryStore.listConfigs();
  } catch (err) {
    logger.error({ err }, 'Notifier: failed to read user configs from DB');
    throw err;
  }

  const thresholdGb = positiveFinite(
    translationService.getSettingNum('low_traffic_threshold_gb', 2)
  );
  const expiryWarningDays = positiveFinite(
    translationService.getSettingNum('expiry_warning_days', 3)
  );

  type NotifierPanelSnapshot = {
    byId: Map<number, RebeccaUserListItem>;
    byUsername: Map<string, RebeccaUserListItem[]>;
  };

  const downPanels = new Set<string>();
  const panelSnapshots = new Map<string, NotifierPanelSnapshot | null>();

  const loadPanelBulkSnapshot = async (panelId: string): Promise<NotifierPanelSnapshot | null> => {
    if (panelSnapshots.has(panelId)) {
      return panelSnapshots.get(panelId)!;
    }
    let service: RebeccaService;
    try {
      service = getRebeccaService(panels, panelId);
    } catch (err) {
      if (err instanceof RebeccaPanelNotConfiguredError || err instanceof RebeccaOriginDownError) {
        downPanels.add(panelId);
        logger.warn(
          { panelId },
          'Notifier: Rebecca panel disabled or not configured, skipping configs for panel'
        );
      } else {
        logger.warn({ panelId, err }, 'Notifier: failed to resolve Rebecca panel service');
      }
      panelSnapshots.set(panelId, null);
      return null;
    }
    if (typeof service.getUsers !== 'function') {
      panelSnapshots.set(panelId, null);
      return null;
    }
    const byId = new Map<number, RebeccaUserListItem>();
    const byUsername = new Map<string, RebeccaUserListItem[]>();
    let offset = 0;
    const bulkLimit = 200;
    try {
      for (;;) {
        if (signal?.aborted) return null;
        const page = await service.getUsers(offset, bulkLimit, undefined, undefined, false);
        if (!page || !Array.isArray(page.users)) {
          panelSnapshots.set(panelId, null);
          return null;
        }
        for (const u of page.users) {
          if (hasValidRemoteUserId(u.id)) byId.set(u.id, u);
          const bucket = byUsername.get(u.username) ?? [];
          bucket.push(u);
          byUsername.set(u.username, bucket);
        }
        offset += page.users.length;
        if (page.users.length === 0 || offset >= page.total) break;
      }
      const snapshot = { byId, byUsername };
      panelSnapshots.set(panelId, snapshot);
      return snapshot;
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        downPanels.add(panelId);
        logger.warn(
          { panelId },
          'Notifier: Rebecca panel origin down during bulk fetch, skipping configs for panel'
        );
      } else {
        logger.debug(
          { panelId, err },
          'Notifier: bulk user fetch unavailable, falling back to per-config lookup'
        );
      }
      panelSnapshots.set(panelId, null);
      return null;
    }
  };

  // Pre-fetch one paginated snapshot per distinct panel (`links=false`) to avoid
  // N+1 `GET /api/user/{username}` requests on hourly sweeps.
  for (const panelId of new Set(configs.map((cfg) => cfg.panelId))) {
    if (signal?.aborted) break;
    if (downPanels.has(panelId)) continue;
    await loadPanelBulkSnapshot(panelId);
  }

  for (const cfg of configs) {
    if (signal?.aborted) break;
    if (downPanels.has(cfg.panelId)) continue;
    try {
      const bulkSnapshot = panelSnapshots.get(cfg.panelId);
      let apiUser: Pick<RebeccaUserDetail, 'status' | 'data_limit' | 'used_traffic' | 'expire'>;
      if (bulkSnapshot !== undefined && bulkSnapshot !== null) {
        const identity = {
          configUsername: cfg.configUsername,
          remoteUserId: cfg.remoteUserId ?? null,
          remoteCreatedAt: cfg.remoteCreatedAt ?? null,
          subUrl: cfg.subUrl ?? null,
        };
        const matched = selectBulkRemoteCandidate(identity, bulkSnapshot);
        if (
          !matched ||
          (identity.remoteCreatedAt?.startsWith('created:') &&
            !remoteMatchesLocalIncarnationWithoutDb(identity, matched))
        ) {
          // Confirm absence or ignore missing/mismatched/ambiguous config cleanly.
          logger.debug(
            { configUsername: cfg.configUsername, panelId: cfg.panelId },
            'Notifier: config absent, ambiguous, or mismatched in panel bulk snapshot'
          );
          continue;
        }
        apiUser = matched;
      } else {
        apiUser = await rebeccaGetUser(getRebeccaService(panels, cfg.panelId), {
          username: cfg.configUsername,
          remoteUserId: cfg.remoteUserId,
        });
      }
      const assessment = assessNotificationConditions(apiUser, {
        thresholdGb,
        expiryWarningDays,
        now,
      });

      if (!assessment.renewable) {
        await deactivateAllConditions(deliveryStore, cfg, now);
        logger.debug(
          { configUsername: cfg.configUsername, status: apiUser.status },
          'Notifier: config is not in a renewable state'
        );
        continue;
      }

      const notificationTypes = await reserveActiveConditions(deliveryStore, cfg, assessment, now);
      if (notificationTypes.length === 0) continue;

      try {
        const locale = cfg.locale ?? translationService.resolveLocale();
        const reasons = notificationTypes
          .map((type) => notificationReason(type, assessment, translationService, locale))
          .join('\n');
        let earlyGiftNote = '';
        if (
          notificationTypes.includes('near_expiry') &&
          purchaseGiftService &&
          typeof purchaseGiftService.findEligibleEarlyRenewalGifts === 'function'
        ) {
          const earlyGifts = await purchaseGiftService
            .findEligibleEarlyRenewalGifts(
              { panelExpire: apiUser.expire ?? null, panelStatus: apiUser.status },
              cfg.telegramId,
              now
            )
            .catch(() => []);
          if (earlyGifts.length > 0) {
            const firstGift = earlyGifts[0]!;
            const rewardText = formatPurchaseGiftRewardLabel(firstGift, locale);
            earlyGiftNote =
              locale === 'fa'
                ? `\n🎁 هدیهٔ تمدید زودهنگام: *${escapeTelegramMarkdown(firstGift.title)}* (${escapeTelegramMarkdown(rewardText)})`
                : `\n🎁 Early-renewal bonus: *${escapeTelegramMarkdown(firstGift.title)}* (${escapeTelegramMarkdown(rewardText)})`;
          }
        }
        const keyboard = new InlineKeyboard()
          .text(
            tForLocale(translationService, locale, 'renewal_button'),
            `renew:open:${cfg.configId}`
          )
          .row()
          .text(
            tForLocale(translationService, locale, 'subscription_view_detail'),
            `config:view:${cfg.configId}`
          );
        const sent = await withUiMessageRole('notification', () =>
          telegramApi.sendMessage(
            cfg.telegramId,
            buildUserScreen({
              emoji: '⚠️',
              title: tForLocale(translationService, locale, 'renewal_notification_title'),
              subtitle: tForLocale(translationService, locale, 'renewal_notification_subtitle'),
              primary: {
                label: tForLocale(translationService, locale, 'renewal_service_label'),
                value: formatTelegramConfigRef(cfg.configUsername, cfg.userLabel),
                inline: true,
              },
              sections: [
                {
                  title: tForLocale(translationService, locale, 'renewal_attention_section'),
                  fields: [
                    {
                      label: tForLocale(translationService, locale, 'ui_status_attention'),
                      value: `${reasons}${earlyGiftNote}`,
                    },
                  ],
                },
              ],
            }),
            { parse_mode: 'Markdown', reply_markup: keyboard }
          )
        );
        registerDurablePushMessage(cfg.telegramId, sent?.message_id);
        logger.info(
          {
            telegramId: cfg.telegramId,
            configUsername: cfg.configUsername,
            notificationTypes,
          },
          'Subscription renewal notification delivered'
        );
      } catch (err) {
        // Release the reservation ONLY for transient Telegram errors; keeping
        // permanent 403/blocked/deactivated reservations prevents infinite hourly loops.
        const permanent = isPermanentTelegramDeliveryError(err);
        if (!permanent) {
          await deliveryStore.release(cfg, notificationTypes, now);
        } else if (deliveryStore.suppressPermanently) {
          await deliveryStore
            .suppressPermanently(cfg, notificationTypes, now)
            .catch(() => undefined);
        }
        logger.warn(
          {
            errorName: err instanceof Error ? err.name : typeof err,
            telegramId: cfg.telegramId,
            configUsername: cfg.configUsername,
            notificationTypes,
            permanent,
          },
          permanent
            ? 'Notifier: permanent Telegram delivery error; keeping notification reservation'
            : 'Notifier: Telegram delivery failed; notification reservation released'
        );
      }
    } catch (err) {
      if (err instanceof RebeccaOriginDownError) {
        downPanels.add(cfg.panelId);
        logger.warn(
          { panelId: cfg.panelId, configUsername: cfg.configUsername },
          'Notifier: Rebecca panel origin down, skipping remaining configs for panel'
        );
        continue;
      }
      // A deleted/malformed config must not block warnings for other users.
      logger.debug({ configUsername: cfg.configUsername, err }, 'Notifier: skipping config');
    }
  }

  logger.info({ checked: configs.length }, 'Notifier sweep complete');
}

export function assessNotificationConditions(
  apiUser: Pick<RebeccaUserDetail, 'status' | 'data_limit' | 'used_traffic' | 'expire'>,
  {
    thresholdGb,
    expiryWarningDays,
    now,
  }: { thresholdGb: number; expiryWarningDays: number; now: Date }
): NotificationAssessment {
  const renewable = RENEWABLE_STATUSES.has(apiUser.status);
  const isActive = apiUser.status === 'active';
  const dataLimit = normalizeDataLimit(apiUser.data_limit) ?? null;
  const usedTraffic = apiUser.used_traffic;
  const limitedData = typeof dataLimit === 'number' && Number.isFinite(dataLimit) && dataLimit > 0;
  const validUsage = typeof usedTraffic === 'number' && Number.isFinite(usedTraffic);
  const remainingBytes = limitedData && validUsage ? dataLimit - usedTraffic : null;
  const thresholdBytes = thresholdGb * BYTES_PER_GB;
  const lowTraffic =
    isActive && thresholdBytes > 0 && remainingBytes !== null && remainingBytes < thresholdBytes;

  const expiry = apiUser.expire;
  const secondsToExpiry =
    typeof expiry === 'number' && Number.isFinite(expiry) && expiry > 0
      ? expiry - Math.floor(now.getTime() / 1000)
      : null;
  const nearExpiry =
    isActive &&
    expiryWarningDays > 0 &&
    secondsToExpiry !== null &&
    secondsToExpiry > 0 &&
    secondsToExpiry <= expiryWarningDays * 86_400;

  return { renewable, lowTraffic, nearExpiry, remainingBytes, secondsToExpiry };
}

export function stopNotifierCron() {
  if (task) {
    task.stop();
    task = null;
  }
}

async function reserveActiveConditions(
  deliveryStore: NotificationDeliveryStore,
  recipient: ConfigNotificationRecipient,
  assessment: NotificationAssessment,
  now: Date
): Promise<NotificationType[]> {
  const active: NotificationType[] = [];
  const conditionState: Record<(typeof NOTIFIER_CONDITION_TYPES)[number], boolean> = {
    low_traffic: assessment.lowTraffic,
    near_expiry: assessment.nearExpiry,
  };

  for (const notificationType of NOTIFIER_CONDITION_TYPES) {
    if (!conditionState[notificationType]) {
      await deliveryStore.deactivate(recipient, notificationType, now);
      continue;
    }
    if (await deliveryStore.reserve(recipient, notificationType, now)) {
      active.push(notificationType);
    }
  }
  return active;
}

async function deactivateAllConditions(
  deliveryStore: NotificationDeliveryStore,
  recipient: ConfigNotificationRecipient,
  now: Date
): Promise<void> {
  await Promise.all(
    NOTIFIER_CONDITION_TYPES.map((notificationType) =>
      deliveryStore.deactivate(recipient, notificationType, now)
    )
  );
}

function notificationReason(
  type: NotificationType,
  assessment: NotificationAssessment,
  translationService: TranslationService,
  locale: SupportedLocale
): string {
  if (type === 'low_traffic') {
    const remainingGb = Math.max(0, assessment.remainingBytes ?? 0) / BYTES_PER_GB;
    const unit = tForLocale(translationService, locale, 'traffic_unit_gb');
    return escapeTelegramMarkdown(
      tForLocale(translationService, locale, 'renewal_reason_low_traffic', {
        remaining: `${formatNotificationNumber(Number(remainingGb.toFixed(2)), locale)} ${unit}`,
      })
    );
  }
  const daysRemaining = Math.max(1, Math.ceil((assessment.secondsToExpiry ?? 0) / 86_400));
  return escapeTelegramMarkdown(
    tForLocale(translationService, locale, 'renewal_reason_near_expiry', {
      remaining: formatNotificationNumber(daysRemaining, locale),
    })
  );
}

export function positiveFinite(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function formatNotificationNumber(value: number, locale: SupportedLocale): string {
  return value.toLocaleString(locale === 'fa' ? 'fa-IR' : 'en-US');
}
