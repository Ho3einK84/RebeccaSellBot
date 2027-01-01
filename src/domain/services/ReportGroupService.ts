import { and, count, desc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import { getDb } from '../../infra/db.js';
import {
  forappDeposits,
  paymentOrders,
  purchaseIntents,
  referralFraudFlags,
  topupReceipts,
  trialClaims,
  userConfigs,
  users,
} from '../../infra/schema.js';
import { logger } from '../../infra/logger.js';
import { dbIntegerToSafeNumber } from './DbNumber.js';
import {
  backupEnabled,
  backupIncludeEnv,
  backupIntervalHours,
  backupLastRunAt,
  backupLastStatus,
  reportGroupEnabled,
  unifiedOpsChatId,
} from './FeatureSettings.js';
import type { TranslationService } from './TranslationService.js';
import {
  bidiAuto,
  bidiLtr,
  escapeTelegramMarkdown,
  formatPersianLines,
  joinRtlSegments,
  resolveBilingualLabel,
  sanitizeTelegramInlineCode,
} from './TelegramFormatting.js';

export type ReportTopicKey =
  'purchases' | 'renewals' | 'receipts' | 'errors' | 'backups' | 'daily_report';

export const REPORT_TOPIC_KEYS: readonly ReportTopicKey[] = [
  'purchases',
  'renewals',
  'receipts',
  'errors',
  'backups',
  'daily_report',
];

export type ReportForumIconColor = 0x6fb9f0 | 0xffd67e | 0xcb86db | 0x8eee98 | 0xff93b2 | 0xfb6f5f;

export interface AutoCreateTopicsResult {
  ok: boolean;
  error?: string;
  config: ReportGroupConfigDto;
  created: Partial<Record<ReportTopicKey, number>>;
  skipped: ReportTopicKey[];
  failed: Array<{ topic: ReportTopicKey; error: string }>;
}

export type OpsGroupMode =
  'unconfigured' | 'full' | 'backup_only' | 'reports_only' | 'daily_only' | 'paused';

export interface ReportGroupBackupConfigDto {
  enabled: boolean;
  intervalHours: number;
  includeEnv: boolean;
  lastRunAt: string | null;
  lastStatus: string | null;
  isDue: boolean;
  encrypted: boolean;
}

export interface ReportGroupConfigDto {
  enabled: boolean;
  chatId: string;
  mode: OpsGroupMode;
  topics: Record<ReportTopicKey, number | null>;
  dailyReportEnabled: boolean;
  dailyReportTime: string;
  dailyReportLastSentDate: string | null;
  backup: ReportGroupBackupConfigDto;
}

export function resolveOpsGroupMode(state: {
  chatId: string;
  enabled: boolean;
  backupEnabled: boolean;
  dailyReportEnabled: boolean;
}): OpsGroupMode {
  if (!state.chatId) return 'unconfigured';
  if (state.enabled && state.backupEnabled) return 'full';
  if (!state.enabled && state.backupEnabled) return 'backup_only';
  if (state.enabled && !state.backupEnabled) return 'reports_only';
  if (state.dailyReportEnabled) return 'daily_only';
  return 'paused';
}

export type ReportInlineButton =
  | {
      text: string;
      callback_data: string;
    }
  | {
      text: string;
      url: string;
    };

export interface ReportGroupTransport {
  sendMessage(
    chatId: string | number,
    text: string,
    options?: {
      parse_mode?: 'Markdown' | 'HTML';
      message_thread_id?: number;
      reply_markup?: { inline_keyboard: ReportInlineButton[][] };
    }
  ): Promise<unknown>;
  sendPhoto?(
    chatId: string | number,
    fileId: string,
    options?: {
      caption?: string;
      parse_mode?: 'Markdown' | 'HTML';
      message_thread_id?: number;
      reply_markup?: { inline_keyboard: ReportInlineButton[][] };
    }
  ): Promise<unknown>;
  sendDocument?(
    chatId: string | number,
    fileId: string,
    options?: {
      caption?: string;
      parse_mode?: 'Markdown' | 'HTML';
      message_thread_id?: number;
      reply_markup?: { inline_keyboard: ReportInlineButton[][] };
    }
  ): Promise<unknown>;
  createForumTopic?(
    chatId: string | number,
    name: string,
    options?: {
      icon_color?: ReportForumIconColor;
    }
  ): Promise<{ message_thread_id: number; name?: string }>;
  getChat?(chatId: string | number): Promise<{ is_forum?: boolean; title?: string; type?: string }>;
}

export interface DailyReportMetrics {
  dateLabel: string;
  timezone: string;
  inflows: {
    manualReceipts: number;
    forapp: number;
    nowpayments: number;
    total: number;
    prevManualReceipts: number;
    prevForapp: number;
    prevNowpayments: number;
    prevTotal: number;
    deltaPercent: number | null;
  };
  orders: {
    newCount: number;
    newRevenue: number;
    renewCount: number;
    renewRevenue: number;
    addonCount: number;
    addonRevenue: number;
  };
  topPackages: Array<{
    packageName: string;
    count: number;
    revenue: number;
  }>;
  growth: {
    newUsers: number;
    trialsClaimed: number;
    activeServices: number;
  };
  pendingQueues: {
    pendingReceipts: number;
    manualReviewIntents: number;
    unmatchedForappDeposits: number;
    openReferralFraudFlags: number;
  };
}

const TOPIC_SETTING_KEYS: Record<ReportTopicKey, string> = {
  purchases: 'report_topic_purchases',
  renewals: 'report_topic_renewals',
  receipts: 'report_topic_receipts',
  errors: 'report_topic_errors',
  backups: 'report_topic_backups',
  daily_report: 'report_topic_daily_report',
};

const FORUM_TOPIC_PRESETS: Record<
  ReportTopicKey,
  { nameFa: string; nameEn: string; iconColor: ReportForumIconColor }
> = {
  purchases: { nameFa: '🛍️ خریدها', nameEn: '🛍️ Purchases', iconColor: 0x8eee98 },
  renewals: {
    nameFa: '🔄 تمدید و افزونه‌ها',
    nameEn: '🔄 Renewals & Add-ons',
    iconColor: 0x6fb9f0,
  },
  receipts: { nameFa: '🧾 فیش‌های واریزی', nameEn: '🧾 Payment Receipts', iconColor: 0xffd67e },
  errors: { nameFa: '🚨 خطاها و بررسی دستی', nameEn: '🚨 Errors & Alerts', iconColor: 0xfb6f5f },
  backups: { nameFa: '💾 بکاپ دیتابیس', nameEn: '💾 Backups', iconColor: 0xcb86db },
  daily_report: { nameFa: '📊 گزارش روزانه', nameEn: '📊 Daily Report', iconColor: 0xff93b2 },
};

function classifyForumTopicError(err: unknown): { code: string; fatal: boolean } {
  const msg = err instanceof Error ? err.message : String(err);
  if (/not enough rights|can_manage_topics|chat_admin_required|administrator rights/iu.test(msg)) {
    return { code: 'MISSING_MANAGE_TOPICS_PERMISSION', fatal: true };
  }
  if (/not a forum|forum_not_enabled|topics are not enabled|chat_not_modified/iu.test(msg)) {
    return { code: 'REPORT_GROUP_NOT_FORUM', fatal: true };
  }
  if (/chat not found|bot was kicked|forbidden|chat_write_forbidden/iu.test(msg)) {
    return { code: 'REPORT_GROUP_UNREACHABLE', fatal: true };
  }
  return { code: msg || 'TOPIC_CREATE_FAILED', fatal: false };
}

const TIME_HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/u;
const NUMERIC_CHAT_ID_RE = /^-?\d{4,20}$/u;
const CHANNEL_USERNAME_RE = /^@[a-zA-Z0-9_]{4,32}$/u;

export function normalizeUnifiedGroupChatId(raw: string): string | null {
  const trimmed = normalizeReportDigits(raw).trim();
  if (trimmed === '') return '';
  if (NUMERIC_CHAT_ID_RE.test(trimmed)) return trimmed;
  if (CHANNEL_USERNAME_RE.test(trimmed)) return trimmed;
  return null;
}

function normalizeReportDigits(raw: string): string {
  return raw
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu, '')
    .replace(/[−–]/gu, '-')
    .replace(/[۰-۹]/gu, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/gu, (d) => String(d.charCodeAt(0) - 0x0660));
}

function parseOptionalThreadId(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = normalizeReportDigits(raw).trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function isTelegramThreadError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /message thread not found|topic_deleted|topic_closed|thread_not_found|topic not found|not a forum|forum_not_enabled|topics are not enabled/iu.test(
    msg
  );
}

function classifySendErrorCode(err: unknown): string {
  const classified = classifyForumTopicError(err);
  if (
    classified.code === 'REPORT_GROUP_NOT_FORUM' ||
    classified.code === 'MISSING_MANAGE_TOPICS_PERMISSION' ||
    classified.code === 'REPORT_GROUP_UNREACHABLE'
  ) {
    return classified.code;
  }
  return 'SEND_FAILED';
}

export function computePercentDelta(current: number, previous: number): number | null {
  if (previous <= 0) {
    return current > 0 ? 100 : 0;
  }
  return Number((((current - previous) / previous) * 100).toFixed(1));
}

/**
 * Extract local `YYYY-MM-DD` and `HH:MM` in the given IANA timezone without
 * external date libraries.
 */
export function getLocalDateAndTime(
  date: Date,
  timezone: string
): { dateStr: string; timeStr: string } {
  const safeTz = timezone?.trim() || 'Asia/Tehran';
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: safeTz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
  } catch {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(date);
  }
  const byType = new Map(parts.map((p) => [p.type, p.value]));
  const year = byType.get('year') ?? '1970';
  const month = byType.get('month') ?? '01';
  const day = byType.get('day') ?? '01';
  const rawHour = byType.get('hour') ?? '00';
  const hour = rawHour === '24' ? '00' : rawHour;
  const minute = byType.get('minute') ?? '00';
  return {
    dateStr: `${year}-${month}-${day}`,
    timeStr: `${hour}:${minute}`,
  };
}

/**
 * Compute UTC boundaries `[start, end)` for a 24-hour reporting window ending
 * cleanly near the current local boundary in `timezone`.
 */
export function resolveDailyReportWindow(
  now: Date,
  timezone: string,
  mode: 'previous_day' | 'rolling_24h' = 'previous_day'
): {
  dateLabel: string;
  windowStart: Date;
  windowEnd: Date;
  prevStart: Date;
  prevEnd: Date;
} {
  if (mode === 'rolling_24h') {
    const windowEnd = now;
    const windowStart = new Date(now.getTime() - 86_400_000);
    const prevEnd = windowStart;
    const prevStart = new Date(prevEnd.getTime() - 86_400_000);
    const { dateStr } = getLocalDateAndTime(now, timezone);
    return { dateLabel: dateStr, windowStart, windowEnd, prevStart, prevEnd };
  }

  // Approximate local midnight by subtracting local HH:MM offset from `now`.
  const { timeStr } = getLocalDateAndTime(now, timezone);
  const [hh, mm] = timeStr.split(':').map(Number);
  const elapsedMs =
    ((hh ?? 0) * 60 + (mm ?? 0)) * 60_000 + (now.getSeconds() * 1000 + now.getMilliseconds());
  const localMidnightEnd = new Date(now.getTime() - elapsedMs);
  const windowEnd = localMidnightEnd;
  const windowStart = new Date(windowEnd.getTime() - 86_400_000);
  const prevEnd = windowStart;
  const prevStart = new Date(prevEnd.getTime() - 86_400_000);
  const { dateStr } = getLocalDateAndTime(new Date(windowEnd.getTime() - 3_600_000), timezone);
  return { dateLabel: dateStr, windowStart, windowEnd, prevStart, prevEnd };
}

function formatPersianReportPackageName(raw: string): string {
  const resolved = resolveBilingualLabel(raw, 'fa');
  const nf = new Intl.NumberFormat('fa-IR');
  const addonGb = /^\+\s*(\d+(?:\.\d+)?)\s*GB$/iu.exec(resolved);
  if (addonGb) {
    return escapeTelegramMarkdown(`+${nf.format(Number(addonGb[1]))} گیگابایت`);
  }
  const addonDays = /^\+\s*(\d+)\s*Days?$/iu.exec(resolved);
  if (addonDays) {
    return escapeTelegramMarkdown(`+${nf.format(Number(addonDays[1]))} روز`);
  }
  const customPlan = /^(\d+(?:\.\d+)?)\s*GB\s*\((\d+)\s*days?\)$/iu.exec(resolved);
  if (customPlan) {
    return escapeTelegramMarkdown(
      joinRtlSegments([
        `${nf.format(Number(customPlan[1]))} گیگابایت`,
        `${nf.format(Number(customPlan[2]))} روز`,
      ])
    );
  }
  return escapeTelegramMarkdown(resolved);
}

function isolateMaskedCards(raw: string): string {
  return raw.replace(/(••••\s*\d{4})/gu, '\u2066$1\u2069');
}

export class ReportGroupService {
  private transport: ReportGroupTransport | null = null;
  private botUsername: string | null = null;
  private autoCreateInFlight: Promise<AutoCreateTopicsResult> | null = null;

  constructor(private readonly translationService: TranslationService) {}

  attachTransport(
    transport: ReportGroupTransport,
    options?: { botUsername?: string | null }
  ): void {
    this.transport = transport;
    if (options?.botUsername !== undefined) {
      this.setBotUsername(options.botUsername);
    }
  }

  setBotUsername(username: string | null | undefined): void {
    const cleaned = (username ?? '').trim().replace(/^@/u, '');
    this.botUsername = /^[a-zA-Z0-9_]{3,64}$/u.test(cleaned) ? cleaned : null;
  }

  private privateAdminLinkButton(label: string): ReportInlineButton | null {
    if (!this.botUsername) return null;
    return { text: label, url: `https://t.me/${this.botUsername}` };
  }

  getConfig(): ReportGroupConfigDto {
    const ts = this.translationService;
    const rawTime = normalizeReportDigits(ts.getSetting('daily_report_time', '00:00')).trim();
    const chatId = unifiedOpsChatId(ts);
    const enabled = reportGroupEnabled(ts);
    const dailyReportEnabled = ts.getSettingBool('daily_report_enabled', false);
    const autoBackupEnabled = backupEnabled(ts);
    const intervalHours = backupIntervalHours(ts, 24);
    const includeEnv = backupIncludeEnv(ts);
    const lastRunAt = backupLastRunAt(ts) || null;
    const lastStatus = backupLastStatus(ts) || null;
    const encrypted = Boolean(
      (process.env.BACKUP_ENCRYPTION_PASSPHRASE ?? '').trim() ||
      ts.getSetting('backup_encryption_passphrase', '').trim()
    );

    let isDue = false;
    if (autoBackupEnabled && chatId) {
      if (!lastRunAt) {
        isDue = true;
      } else {
        const parsed = new Date(lastRunAt);
        isDue =
          Number.isNaN(parsed.getTime()) ||
          Date.now() - parsed.getTime() >= intervalHours * 60 * 60 * 1000;
      }
    }

    return {
      enabled,
      chatId,
      mode: resolveOpsGroupMode({
        chatId,
        enabled,
        backupEnabled: autoBackupEnabled,
        dailyReportEnabled,
      }),
      topics: {
        purchases: parseOptionalThreadId(ts.getSetting(TOPIC_SETTING_KEYS.purchases, '')),
        renewals: parseOptionalThreadId(ts.getSetting(TOPIC_SETTING_KEYS.renewals, '')),
        receipts: parseOptionalThreadId(ts.getSetting(TOPIC_SETTING_KEYS.receipts, '')),
        errors: parseOptionalThreadId(ts.getSetting(TOPIC_SETTING_KEYS.errors, '')),
        backups: parseOptionalThreadId(ts.getSetting(TOPIC_SETTING_KEYS.backups, '')),
        daily_report: parseOptionalThreadId(ts.getSetting(TOPIC_SETTING_KEYS.daily_report, '')),
      },
      dailyReportEnabled,
      dailyReportTime: TIME_HHMM_RE.test(rawTime) ? rawTime : '00:00',
      dailyReportLastSentDate: ts.getSetting('daily_report_last_sent_date', '').trim() || null,
      backup: {
        enabled: autoBackupEnabled,
        intervalHours,
        includeEnv,
        lastRunAt,
        lastStatus,
        isDue,
        encrypted,
      },
    };
  }

  isConfigured(): boolean {
    const cfg = this.getConfig();
    return cfg.enabled && cfg.chatId.length > 0;
  }

  hasDestination(): boolean {
    return this.getConfig().chatId.length > 0;
  }

  canAutoCreateTopics(): boolean {
    return Boolean(this.transport?.createForumTopic);
  }

  async autoCreateTopics(
    options: { forceRecreate?: boolean; locale?: 'fa' | 'en' } = {}
  ): Promise<AutoCreateTopicsResult> {
    if (this.autoCreateInFlight) {
      return this.autoCreateInFlight;
    }
    const task = this.runAutoCreateTopics(options).finally(() => {
      if (this.autoCreateInFlight === task) {
        this.autoCreateInFlight = null;
      }
    });
    this.autoCreateInFlight = task;
    return task;
  }

  private async runAutoCreateTopics(
    options: { forceRecreate?: boolean; locale?: 'fa' | 'en' } = {}
  ): Promise<AutoCreateTopicsResult> {
    const cfg = this.getConfig();
    if (!cfg.chatId) {
      return {
        ok: false,
        error: 'REPORT_GROUP_NOT_CONFIGURED',
        config: cfg,
        created: {},
        skipped: [],
        failed: [],
      };
    }
    if (!this.transport?.createForumTopic) {
      return {
        ok: false,
        error: 'TRANSPORT_UNAVAILABLE',
        config: cfg,
        created: {},
        skipped: [],
        failed: [],
      };
    }

    if (this.transport.getChat) {
      try {
        const chat = await this.transport.getChat(cfg.chatId);
        if (chat && chat.is_forum !== true) {
          return {
            ok: false,
            error: 'REPORT_GROUP_NOT_FORUM',
            config: cfg,
            created: {},
            skipped: [],
            failed: [],
          };
        }
      } catch (err) {
        const classified = classifyForumTopicError(err);
        return {
          ok: false,
          error: classified.code,
          config: cfg,
          created: {},
          skipped: [],
          failed: [],
        };
      }
    }

    const locale: 'fa' | 'en' =
      options.locale ??
      (typeof this.translationService.getDefaultLocale === 'function' &&
      this.translationService.getDefaultLocale() === 'en'
        ? 'en'
        : 'fa');

    const created: Partial<Record<ReportTopicKey, number>> = {};
    const skipped: ReportTopicKey[] = [];
    const failed: Array<{ topic: ReportTopicKey; error: string }> = [];
    let fatalError: string | undefined;

    for (const topic of REPORT_TOPIC_KEYS) {
      if (!options.forceRecreate && cfg.topics[topic] !== null) {
        skipped.push(topic);
        continue;
      }
      const preset = FORUM_TOPIC_PRESETS[topic];
      const topicName = locale === 'en' ? preset.nameEn : preset.nameFa;
      try {
        const result = await this.transport.createForumTopic(cfg.chatId, topicName, {
          icon_color: preset.iconColor,
        });
        const threadId = result?.message_thread_id;
        if (typeof threadId === 'number' && Number.isSafeInteger(threadId) && threadId > 0) {
          created[topic] = threadId;
        } else {
          failed.push({ topic, error: 'INVALID_THREAD_ID_RETURNED' });
        }
      } catch (err) {
        const classified = classifyForumTopicError(err);
        logger.warn({ err, topic, chatId: cfg.chatId }, 'Failed to auto-create Report Group topic');
        failed.push({ topic, error: classified.code });
        if (classified.fatal) {
          fatalError = classified.code;
          break;
        }
      }
    }

    let finalConfig = cfg;
    if (Object.keys(created).length > 0) {
      finalConfig = await this.updateConfig({ topics: created });
    }

    return {
      ok: failed.length === 0,
      ...(fatalError
        ? { error: fatalError }
        : failed.length > 0
          ? { error: failed[0]!.error }
          : {}),
      config: finalConfig,
      created,
      skipped,
      failed,
    };
  }

  /**
   * Resolve the unified Telegram destination for scheduled & manual backups.
   * Works in both Backup-Only mode (`enabled === false`) and Full Reports + Backup
   * mode (`enabled === true`), routing into the `backups` Forum Topic when configured.
   */
  getBackupTarget(): { chatId: string; messageThreadId?: number } | null {
    const cfg = this.getConfig();
    if (!cfg.chatId) return null;
    return {
      chatId: cfg.chatId,
      ...(cfg.topics.backups ? { messageThreadId: cfg.topics.backups } : {}),
    };
  }

  async inspectDestinationChat(): Promise<{
    ok: boolean;
    isForum?: boolean;
    title?: string;
    type?: string;
    error?: string;
  }> {
    const cfg = this.getConfig();
    if (!cfg.chatId) return { ok: false, error: 'REPORT_GROUP_NOT_CONFIGURED' };
    if (!this.transport?.getChat) return { ok: false, error: 'TRANSPORT_UNAVAILABLE' };
    try {
      const chat = await this.transport.getChat(cfg.chatId);
      return {
        ok: true,
        isForum: chat?.is_forum === true,
        ...(chat?.title ? { title: chat.title } : {}),
        ...(chat?.type ? { type: chat.type } : {}),
      };
    } catch (err) {
      return { ok: false, error: classifyForumTopicError(err).code };
    }
  }

  async updateConfig(patch: {
    enabled?: boolean;
    chatId?: string | null;
    topics?: Partial<Record<ReportTopicKey, number | null>>;
    dailyReportEnabled?: boolean;
    dailyReportTime?: string;
    backup?: {
      enabled?: boolean;
      intervalHours?: number;
      includeEnv?: boolean;
    };
  }): Promise<ReportGroupConfigDto> {
    const ts = this.translationService;
    const before = this.getConfig();
    const rawReportChat = ts.getSetting('report_group_chat_id', '').trim();
    const rawLegacyBackupChat = ts.getSetting('backup_target_chat_id', '').trim();
    const rawReportEnabled = ts.getSetting('report_group_enabled', '').trim();
    const hadLegacyBackupOnly =
      rawReportChat === '' && rawLegacyBackupChat !== '' && rawReportEnabled === '';

    const updates: Record<string, string> = {};
    let clearedDestination = false;
    let switchedDestination = false;
    let effectiveChatId = before.chatId;

    if (typeof patch.enabled === 'boolean') {
      updates.report_group_enabled = patch.enabled ? 'true' : 'false';
    }

    if (patch.chatId !== undefined) {
      const cleaned = normalizeUnifiedGroupChatId(patch.chatId ?? '');
      if (cleaned === null) {
        throw new Error('INVALID_REPORT_GROUP_CHAT_ID');
      }
      effectiveChatId = cleaned;
      updates.report_group_chat_id = cleaned;
      updates.backup_target_chat_id = cleaned;

      if (cleaned === '') {
        clearedDestination = true;
        updates.report_group_enabled = 'false';
        updates.backup_enabled = 'false';
        for (const key of REPORT_TOPIC_KEYS) {
          updates[TOPIC_SETTING_KEYS[key]] = '';
        }
      } else {
        if (patch.enabled === undefined && hadLegacyBackupOnly) {
          // Preserve legacy backup-only behavior instead of silently activating live event spam.
          updates.report_group_enabled = 'false';
        }

        // When switching to a different destination group, drop stale topic IDs from the old
        // group unless the caller supplied genuinely new topic thread IDs (different from the
        // previous group's topics) in the same update.
        if (before.chatId && before.chatId !== cleaned) {
          switchedDestination = true;
          const topicsMatchPreviousVerbatim =
            patch.topics !== undefined &&
            REPORT_TOPIC_KEYS.every((key) => {
              const incoming = patch.topics![key];
              const normalizedIncoming =
                incoming === undefined || incoming === null || incoming === 0 ? null : incoming;
              return normalizedIncoming === before.topics[key];
            });
          if (patch.topics === undefined || topicsMatchPreviousVerbatim) {
            for (const key of REPORT_TOPIC_KEYS) {
              updates[TOPIC_SETTING_KEYS[key]] = '';
            }
          }
        }
      }
    } else if (hadLegacyBackupOnly && (patch.backup !== undefined || patch.enabled !== undefined)) {
      // Unify legacy backup_target_chat_id into report_group_chat_id without flipping live reports on unexpectedly.
      updates.report_group_chat_id = before.chatId;
      if (patch.enabled === undefined) {
        updates.report_group_enabled = 'false';
      }
    }

    if (patch.topics && !clearedDestination) {
      const skipStaleEcho =
        switchedDestination &&
        REPORT_TOPIC_KEYS.every((key) => {
          const incoming = patch.topics![key];
          const normalizedIncoming =
            incoming === undefined || incoming === null || incoming === 0 ? null : incoming;
          return normalizedIncoming === before.topics[key];
        });
      if (!skipStaleEcho) {
        for (const key of Object.keys(TOPIC_SETTING_KEYS) as ReportTopicKey[]) {
          if (!(key in patch.topics)) continue;
          const val = patch.topics[key];
          if (val === null || val === undefined || val === 0) {
            updates[TOPIC_SETTING_KEYS[key]] = '';
          } else if (!Number.isSafeInteger(val) || val < 1 || val > 2_147_483_647) {
            throw new Error(`INVALID_REPORT_TOPIC_ID:${key}`);
          } else {
            updates[TOPIC_SETTING_KEYS[key]] = String(val);
          }
        }
      }
    }

    if (typeof patch.dailyReportEnabled === 'boolean') {
      updates.daily_report_enabled = patch.dailyReportEnabled ? 'true' : 'false';
    }

    if (patch.dailyReportTime !== undefined) {
      const cleanedTime = normalizeReportDigits(patch.dailyReportTime).trim();
      if (!TIME_HHMM_RE.test(cleanedTime)) {
        throw new Error('INVALID_DAILY_REPORT_TIME');
      }
      updates.daily_report_time = cleanedTime;
    }

    if (patch.backup) {
      if (typeof patch.backup.enabled === 'boolean') {
        updates.backup_enabled =
          patch.backup.enabled && effectiveChatId.length > 0 ? 'true' : 'false';
      }
      if (patch.backup.intervalHours !== undefined) {
        const hours = Number(patch.backup.intervalHours);
        if (!Number.isSafeInteger(hours) || hours < 1 || hours > 720) {
          throw new Error('INVALID_BACKUP_INTERVAL');
        }
        updates.backup_interval_hours = String(hours);
      }
      if (typeof patch.backup.includeEnv === 'boolean') {
        updates.backup_include_env = patch.backup.includeEnv ? 'true' : 'false';
      }
    }

    // Never leave live reporting or scheduled backups turned ON without a destination chat.
    if (!effectiveChatId) {
      if (updates.report_group_enabled === 'true') {
        updates.report_group_enabled = 'false';
      }
      if (updates.backup_enabled === 'true') {
        updates.backup_enabled = 'false';
      }
    }

    if (Object.keys(updates).length > 0) {
      await ts.updateSettings(updates);
    }
    return this.getConfig();
  }

  private async sendToTopic(
    topic: ReportTopicKey,
    text: string,
    buttons?: ReportInlineButton[][],
    options?: { allowWhenEventsPaused?: boolean }
  ): Promise<boolean> {
    if (!this.transport) return false;
    const cfg = this.getConfig();
    if (!cfg.chatId) return false;
    if (!options?.allowWhenEventsPaused && !cfg.enabled) return false;
    const threadId = cfg.topics[topic] ?? undefined;
    const replyMarkup =
      buttons && buttons.length > 0 ? { reply_markup: { inline_keyboard: buttons } } : {};
    try {
      await this.transport.sendMessage(cfg.chatId, text, {
        parse_mode: 'Markdown',
        ...(threadId ? { message_thread_id: threadId } : {}),
        ...replyMarkup,
      });
      return true;
    } catch (err) {
      if (threadId && isTelegramThreadError(err)) {
        logger.warn(
          { err, topic, chatId: cfg.chatId, threadId },
          'Report Group topic thread unavailable; retrying in General topic'
        );
        try {
          await this.transport.sendMessage(cfg.chatId, text, {
            parse_mode: 'Markdown',
            ...replyMarkup,
          });
          return true;
        } catch (fallbackErr) {
          logger.warn(
            { err: fallbackErr, topic, chatId: cfg.chatId },
            'Report Group General topic fallback also failed'
          );
          return false;
        }
      }
      logger.warn(
        { err, topic, chatId: cfg.chatId, threadId },
        'Failed to post to Report Group topic'
      );
      return false;
    }
  }

  async testConnection(locale?: 'fa' | 'en'): Promise<{ ok: boolean; error?: string }> {
    const cfg = this.getConfig();
    if (!cfg.chatId) {
      return { ok: false, error: 'REPORT_GROUP_NOT_CONFIGURED' };
    }
    if (!this.transport) {
      return { ok: false, error: 'TRANSPORT_UNAVAILABLE' };
    }
    const resolvedLocale: 'fa' | 'en' =
      locale ??
      (typeof this.translationService.getDefaultLocale === 'function' &&
      this.translationService.getDefaultLocale() === 'en'
        ? 'en'
        : 'fa');
    const threadId = cfg.mode === 'backup_only' ? (cfg.topics.backups ?? undefined) : undefined;
    const modeLabel =
      resolvedLocale === 'en'
        ? {
            full: 'Full (Reports + Backup)',
            backup_only: 'Backup Only',
            reports_only: 'Reports Only',
            daily_only: 'Daily Digest Only',
            paused: 'Paused',
            unconfigured: 'Not Configured',
          }[cfg.mode]
        : {
            full: 'کامل (گزارش + بکاپ)',
            backup_only: 'فقط بکاپ',
            reports_only: 'فقط گزارش',
            daily_only: 'فقط گزارش روزانه',
            paused: 'متوقف',
            unconfigured: 'تنظیم‌نشده',
          }[cfg.mode];
    const safeChatId = sanitizeTelegramInlineCode(cfg.chatId);
    const safeModeLabel = escapeTelegramMarkdown(modeLabel);
    const message =
      resolvedLocale === 'en'
        ? `✅ *Report Group & Backup Connection OK*\n\n• Destination: \`${safeChatId}\`\n• Mode: *${safeModeLabel}*`
        : formatPersianLines(
            `✅ *تست اتصال گروه گزارش و بکاپ موفق بود*\n\n• مقصد: \`${safeChatId}\`\n• حالت فعلی: *${safeModeLabel}*`
          );
    try {
      await this.transport.sendMessage(cfg.chatId, message, {
        parse_mode: 'Markdown',
        ...(threadId ? { message_thread_id: threadId } : {}),
      });
      return { ok: true };
    } catch (err) {
      if (threadId && isTelegramThreadError(err)) {
        try {
          await this.transport.sendMessage(cfg.chatId, message, { parse_mode: 'Markdown' });
          return { ok: true };
        } catch (fallbackErr) {
          return {
            ok: false,
            error: classifySendErrorCode(fallbackErr),
          };
        }
      }
      return { ok: false, error: classifySendErrorCode(err) };
    }
  }

  async testTopic(
    topic: ReportTopicKey,
    locale?: 'fa' | 'en'
  ): Promise<{ ok: boolean; error?: string }> {
    const cfg = this.getConfig();
    if (!cfg.chatId) {
      return { ok: false, error: 'REPORT_GROUP_NOT_CONFIGURED' };
    }
    if (!this.transport) {
      return { ok: false, error: 'TRANSPORT_UNAVAILABLE' };
    }
    const resolvedLocale: 'fa' | 'en' =
      locale ??
      (typeof this.translationService.getDefaultLocale === 'function' &&
      this.translationService.getDefaultLocale() === 'en'
        ? 'en'
        : 'fa');
    const threadId = cfg.topics[topic] ?? undefined;
    const safeTopic = sanitizeTelegramInlineCode(topic);
    const safeThread = sanitizeTelegramInlineCode(threadId ?? 'General');
    const text =
      resolvedLocale === 'en'
        ? `✅ *Report Group Connection Test*\n\n• Topic: \`${safeTopic}\`\n• Thread ID: \`${safeThread}\``
        : formatPersianLines(
            `✅ *تست اتصال گروه گزارش*\n\n• تاپیک: \`${safeTopic}\`\n• شناسهٔ تاپیک: \`${safeThread}\``
          );
    try {
      await this.transport.sendMessage(cfg.chatId, text, {
        parse_mode: 'Markdown',
        ...(threadId ? { message_thread_id: threadId } : {}),
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: classifySendErrorCode(err) };
    }
  }

  async notifyPurchase(event: {
    telegramId: number;
    configUsername: string;
    packageName: string;
    amount: number;
    gbAmount: number;
    durationDays: number;
    durationHours?: number;
    source: 'telegram' | 'webapp';
  }): Promise<boolean> {
    if (!this.isConfigured()) return false;
    const nf = new Intl.NumberFormat('fa-IR');
    const durationText =
      event.durationHours && event.durationHours > 0
        ? `${nf.format(event.durationHours)} ساعت`
        : `${nf.format(event.durationDays)} روز`;
    const volumeText = `${nf.format(event.gbAmount)} گیگابایت`;
    const specSummary = joinRtlSegments([volumeText, durationText]);
    const text = formatPersianLines(
      `🛍️ *خرید سرویس جدید*\n\n` +
        `• کاربر: \`${event.telegramId}\`\n` +
        `• سرویس: \`${sanitizeTelegramInlineCode(event.configUsername)}\`\n` +
        `• بسته: *${formatPersianReportPackageName(event.packageName)}* (${specSummary})\n` +
        `• مبلغ: *${nf.format(event.amount)} تومان*\n` +
        `• کانال: \`${sanitizeTelegramInlineCode(event.source)}\``
    );
    const adminDmBtn = this.privateAdminLinkButton('🤖 مدیریت در پی‌وی ربات');
    return this.sendToTopic('purchases', text, adminDmBtn ? [[adminDmBtn]] : undefined);
  }

  async notifyRenewalOrAddon(event: {
    telegramId: number;
    configUsername: string;
    kind: 'renew_config' | 'extra_gb' | 'extra_days';
    packageName: string;
    amount: number;
    gbAmount?: number;
    durationDays?: number;
    durationHours?: number;
    queuedAsNextPlan?: boolean;
    source: 'telegram' | 'webapp' | 'auto_renewal';
  }): Promise<boolean> {
    if (!this.isConfigured()) return false;
    const heading =
      event.kind === 'extra_gb'
        ? '➕ *خرید حجم اضافه*'
        : event.kind === 'extra_days'
          ? '📅 *خرید زمان اضافه*'
          : event.queuedAsNextPlan
            ? '⏭️ *رزرو دورهٔ بعدی (Next Plan)*'
            : '🔄 *تمدید سرویس*';
    const durationLine =
      event.kind === 'renew_config' && event.durationHours
        ? `\n• مدت: *${event.durationHours.toLocaleString('fa-IR')} ساعت*`
        : '';
    const text = formatPersianLines(
      `${heading}\n\n` +
        `• کاربر: \`${event.telegramId}\`\n` +
        `• سرویس: \`${sanitizeTelegramInlineCode(event.configUsername)}\`\n` +
        `• بسته/افزونه: *${formatPersianReportPackageName(event.packageName)}*${durationLine}\n` +
        `• مبلغ: *${event.amount.toLocaleString('fa-IR')} تومان*\n` +
        `• کانال: \`${sanitizeTelegramInlineCode(event.source)}\``
    );
    const adminDmBtn = this.privateAdminLinkButton('🤖 مدیریت در پی‌وی ربات');
    return this.sendToTopic('renewals', text, adminDmBtn ? [[adminDmBtn]] : undefined);
  }

  async notifyReceipt(event: {
    receiptId: string;
    shortId: string;
    telegramId: number;
    amount: number;
    photoFileId?: string;
    mediaType?: 'photo' | 'document';
    cardSummary?: string | null;
    duplicateOfReceiptId?: string | null;
  }): Promise<boolean> {
    if (!this.transport || !this.isConfigured()) return false;
    const cfg = this.getConfig();
    const threadId = cfg.topics.receipts ?? undefined;
    const dupLine = event.duplicateOfReceiptId
      ? `\n⚠️ *احتمال رسید تکراری* (مشابه \`${sanitizeTelegramInlineCode(event.duplicateOfReceiptId)}\`)`
      : '';
    const cardLine = event.cardSummary
      ? `\n• کارت مقصد: ${escapeTelegramMarkdown(isolateMaskedCards(event.cardSummary))}`
      : '';
    const caption = formatPersianLines(
      `🧾 *رسید واریز جدید* (\`#${sanitizeTelegramInlineCode(event.shortId)}\`)\n\n` +
        `• مبلغ: *${event.amount.toLocaleString('fa-IR')} تومان*\n` +
        `• کاربر: \`${event.telegramId}\`${cardLine}${dupLine}`
    );

    const buttons: ReportInlineButton[][] = [
      [
        { text: '✅ تأیید رسید', callback_data: `receipt:quick_approve:${event.receiptId}` },
        { text: '❌ رد رسید', callback_data: `receipt:reject_prompt:${event.receiptId}` },
      ],
    ];
    const adminDmBtn = this.privateAdminLinkButton('🤖 مدیریت در پی‌وی ربات');
    if (adminDmBtn) {
      buttons.push([adminDmBtn]);
    }

    const sendMedia = async (useThreadId?: number): Promise<boolean> => {
      if (event.photoFileId && event.mediaType === 'document' && this.transport!.sendDocument) {
        await this.transport!.sendDocument(cfg.chatId, event.photoFileId, {
          caption,
          parse_mode: 'Markdown',
          ...(useThreadId ? { message_thread_id: useThreadId } : {}),
          reply_markup: { inline_keyboard: buttons },
        });
        return true;
      }
      if (event.photoFileId && this.transport!.sendPhoto) {
        await this.transport!.sendPhoto(cfg.chatId, event.photoFileId, {
          caption,
          parse_mode: 'Markdown',
          ...(useThreadId ? { message_thread_id: useThreadId } : {}),
          reply_markup: { inline_keyboard: buttons },
        });
        return true;
      }
      return false;
    };

    try {
      if (await sendMedia(threadId)) return true;
    } catch (err) {
      if (threadId && isTelegramThreadError(err)) {
        try {
          if (await sendMedia(undefined)) return true;
        } catch (fallbackErr) {
          logger.warn(
            { err: fallbackErr, receiptId: event.receiptId },
            'Report Group General topic media fallback failed; falling back to text'
          );
        }
      } else {
        logger.warn(
          { err, receiptId: event.receiptId },
          'Report Group media receipt failed; falling back to text'
        );
      }
    }

    return this.sendToTopic('receipts', caption, buttons);
  }

  async notifyErrorOrManualReview(event: {
    title: string;
    body: string;
    telegramId?: number;
    actionButtons?: ReportInlineButton[][];
  }): Promise<boolean> {
    if (!this.isConfigured()) return false;
    const text = formatPersianLines(`🚨 *${escapeTelegramMarkdown(event.title)}*\n\n${event.body}`);
    const adminDmBtn = this.privateAdminLinkButton('🛠️ بررسی دستی در پی‌وی');
    const buttons: ReportInlineButton[][] | undefined =
      event.actionButtons ?? (adminDmBtn ? [[adminDmBtn]] : undefined);
    return this.sendToTopic('errors', text, buttons);
  }

  async notifyBackupSummary(event: {
    success: boolean;
    fileName?: string;
    sizeBytes?: number;
    error?: string;
  }): Promise<boolean> {
    if (!this.isConfigured()) return false;
    const sizeMb = event.sizeBytes
      ? bidiLtr(`${(event.sizeBytes / (1024 * 1024)).toFixed(2)} MB`)
      : '—';
    const text = formatPersianLines(
      event.success
        ? `💾 *بکاپ دیتابیس تکمیل شد*\n\n• فایل: \`${sanitizeTelegramInlineCode(event.fileName ?? 'backup')}\`\n• حجم: *${sizeMb}*`
        : `🚨 *خطا در بکاپ خودکار*\n\n• جزئیات: \`${sanitizeTelegramInlineCode((event.error ?? 'Unknown').slice(0, 180))}\``
    );
    return this.sendToTopic('backups', text);
  }

  async buildDailyReportMetrics(
    now: Date = new Date(),
    timezone = 'Asia/Tehran',
    windowMode: 'previous_day' | 'rolling_24h' = 'previous_day'
  ): Promise<DailyReportMetrics> {
    const db = getDb();
    const { dateLabel, windowStart, windowEnd, prevStart, prevEnd } = resolveDailyReportWindow(
      now,
      timezone,
      windowMode
    );

    const sumReceipts = async (from: Date, to: Date): Promise<number> => {
      const [row] = await db
        .select({ total: sql<number>`coalesce(sum(${topupReceipts.amount}), 0)` })
        .from(topupReceipts)
        .where(
          and(
            eq(topupReceipts.status, 'approved'),
            gte(topupReceipts.updatedAt, from),
            lt(topupReceipts.updatedAt, to)
          )
        );
      return dbIntegerToSafeNumber(row?.total ?? 0, 'daily_manual_receipts');
    };

    const sumOrdersByProvider = async (provider: string, from: Date, to: Date): Promise<number> => {
      const [row] = await db
        .select({
          total: sql<number>`coalesce(sum(coalesce(${paymentOrders.creditedAmount}, ${paymentOrders.payableAmount})), 0)`,
        })
        .from(paymentOrders)
        .where(
          and(
            eq(paymentOrders.provider, provider),
            eq(paymentOrders.status, 'completed'),
            gte(paymentOrders.completedAt, from),
            lt(paymentOrders.completedAt, to)
          )
        );
      return dbIntegerToSafeNumber(row?.total ?? 0, `daily_${provider}`);
    };

    const sumStandaloneForAppDeposits = async (from: Date, to: Date): Promise<number> => {
      const [row] = await db
        .select({
          total: sql<number>`coalesce(sum(coalesce(${forappDeposits.amountToman}, floor(${forappDeposits.amountRial} / 10))), 0)`,
        })
        .from(forappDeposits)
        .where(
          and(
            eq(forappDeposits.status, 'manual_matched'),
            isNull(forappDeposits.matchedOrderId),
            gte(forappDeposits.updatedAt, from),
            lt(forappDeposits.updatedAt, to)
          )
        );
      return dbIntegerToSafeNumber(row?.total ?? 0, 'daily_forapp_standalone');
    };

    const [
      manualReceipts,
      prevManualReceipts,
      forappOrders,
      prevForappOrders,
      forappStandalone,
      prevForappStandalone,
      nowpayments,
      prevNowpayments,
      intentRows,
      topPkgRows,
      newUsersRow,
      trialsRow,
      activeServicesRow,
      pendingReceiptsRow,
      manualReviewRow,
      unmatchedForappRow,
      openFraudFlagsRow,
    ] = await Promise.all([
      sumReceipts(windowStart, windowEnd),
      sumReceipts(prevStart, prevEnd),
      sumOrdersByProvider('forapp_card', windowStart, windowEnd),
      sumOrdersByProvider('forapp_card', prevStart, prevEnd),
      sumStandaloneForAppDeposits(windowStart, windowEnd),
      sumStandaloneForAppDeposits(prevStart, prevEnd),
      sumOrdersByProvider('nowpayments', windowStart, windowEnd),
      sumOrdersByProvider('nowpayments', prevStart, prevEnd),
      db
        .select({
          type: purchaseIntents.type,
          cnt: count(),
          rev: sql<number>`coalesce(sum(${purchaseIntents.amount}), 0)`,
        })
        .from(purchaseIntents)
        .where(
          and(
            eq(purchaseIntents.status, 'completed'),
            isNull(purchaseIntents.refundedAt),
            gte(purchaseIntents.createdAt, windowStart),
            lt(purchaseIntents.createdAt, windowEnd)
          )
        )
        .groupBy(purchaseIntents.type),
      db
        .select({
          packageName: purchaseIntents.packageName,
          cnt: count(),
          rev: sql<number>`coalesce(sum(${purchaseIntents.amount}), 0)`,
        })
        .from(purchaseIntents)
        .where(
          and(
            eq(purchaseIntents.status, 'completed'),
            isNull(purchaseIntents.refundedAt),
            gte(purchaseIntents.createdAt, windowStart),
            lt(purchaseIntents.createdAt, windowEnd)
          )
        )
        .groupBy(purchaseIntents.packageName)
        .orderBy(desc(count()))
        .limit(5),
      db
        .select({ value: count() })
        .from(users)
        .where(and(gte(users.createdAt, windowStart), lt(users.createdAt, windowEnd))),
      db
        .select({ value: count() })
        .from(trialClaims)
        .where(
          and(
            inArray(trialClaims.status, ['completed', 'converted']),
            gte(trialClaims.createdAt, windowStart),
            lt(trialClaims.createdAt, windowEnd)
          )
        ),
      db.select({ value: count() }).from(userConfigs).where(eq(userConfigs.panelStatus, 'active')),
      db.select({ value: count() }).from(topupReceipts).where(eq(topupReceipts.status, 'pending')),
      db
        .select({ value: count() })
        .from(purchaseIntents)
        .where(eq(purchaseIntents.status, 'needs_manual_review')),
      db
        .select({ value: count() })
        .from(forappDeposits)
        .where(eq(forappDeposits.status, 'unmatched')),
      db
        .select({ value: count() })
        .from(referralFraudFlags)
        .where(eq(referralFraudFlags.status, 'open')),
    ]);

    const forapp = forappOrders + forappStandalone;
    const prevForapp = prevForappOrders + prevForappStandalone;
    const total = manualReceipts + forapp + nowpayments;
    const prevTotal = prevManualReceipts + prevForapp + prevNowpayments;

    let newCount = 0;
    let newRevenue = 0;
    let renewCount = 0;
    let renewRevenue = 0;
    let addonCount = 0;
    let addonRevenue = 0;

    for (const r of intentRows) {
      const c = dbIntegerToSafeNumber(r.cnt ?? 0, 'daily_intent_cnt');
      const rev = dbIntegerToSafeNumber(r.rev ?? 0, 'daily_intent_rev');
      if (r.type === 'new_config') {
        newCount += c;
        newRevenue += rev;
      } else if (r.type === 'renew_config') {
        renewCount += c;
        renewRevenue += rev;
      } else if (r.type === 'extra_gb' || r.type === 'extra_days') {
        addonCount += c;
        addonRevenue += rev;
      }
    }

    return {
      dateLabel,
      timezone,
      inflows: {
        manualReceipts,
        forapp,
        nowpayments,
        total,
        prevManualReceipts,
        prevForapp,
        prevNowpayments,
        prevTotal,
        deltaPercent: computePercentDelta(total, prevTotal),
      },
      orders: {
        newCount,
        newRevenue,
        renewCount,
        renewRevenue,
        addonCount,
        addonRevenue,
      },
      topPackages: topPkgRows
        .filter((p) => Boolean(p.packageName))
        .map((p) => ({
          packageName: p.packageName!,
          count: dbIntegerToSafeNumber(p.cnt ?? 0, 'top_pkg_cnt'),
          revenue: dbIntegerToSafeNumber(p.rev ?? 0, 'top_pkg_rev'),
        })),
      growth: {
        newUsers: dbIntegerToSafeNumber(newUsersRow[0]?.value ?? 0, 'daily_new_users'),
        trialsClaimed: dbIntegerToSafeNumber(trialsRow[0]?.value ?? 0, 'daily_trials'),
        activeServices: dbIntegerToSafeNumber(activeServicesRow[0]?.value ?? 0, 'active_services'),
      },
      pendingQueues: {
        pendingReceipts: dbIntegerToSafeNumber(pendingReceiptsRow[0]?.value ?? 0, 'pending_rcpts'),
        manualReviewIntents: dbIntegerToSafeNumber(manualReviewRow[0]?.value ?? 0, 'manual_rev'),
        unmatchedForappDeposits: dbIntegerToSafeNumber(
          unmatchedForappRow[0]?.value ?? 0,
          'unmatched_forapp'
        ),
        openReferralFraudFlags: dbIntegerToSafeNumber(openFraudFlagsRow[0]?.value ?? 0, 'open_rff'),
      },
    };
  }

  formatDailyReportMessage(metrics: DailyReportMetrics, locale: 'fa' | 'en' = 'fa'): string {
    const nf = new Intl.NumberFormat(locale === 'fa' ? 'fa-IR' : 'en-US');
    const fmt = (n: number) => nf.format(n);
    const fmtDelta = (curr: number, prev: number): string => {
      const pct = computePercentDelta(curr, prev);
      if (pct === null) return '';
      const sign = pct > 0 ? '+' : '';
      const token = `${sign}${pct}%`;
      return locale === 'fa' ? ` (${bidiLtr(token)})` : ` (${token})`;
    };

    if (locale === 'en') {
      const topLines =
        metrics.topPackages.length > 0
          ? metrics.topPackages
              .map(
                (p, i) =>
                  `${i + 1}. ${escapeTelegramMarkdown(resolveBilingualLabel(p.packageName, 'en'))} — *${fmt(p.count)}* (${fmt(p.revenue)} Toman)`
              )
              .join('\n')
          : '—';
      return (
        `📊 *Daily Business Report — ${metrics.dateLabel}*\n\n` +
        `💰 *Cash Inflows:* *${fmt(metrics.inflows.total)} Toman*${fmtDelta(metrics.inflows.total, metrics.inflows.prevTotal)}\n` +
        `• Card Receipts: ${fmt(metrics.inflows.manualReceipts)} Toman${fmtDelta(metrics.inflows.manualReceipts, metrics.inflows.prevManualReceipts)}\n` +
        `• ForApp Auto: ${fmt(metrics.inflows.forapp)} Toman${fmtDelta(metrics.inflows.forapp, metrics.inflows.prevForapp)}\n` +
        `• NOWPayments: ${fmt(metrics.inflows.nowpayments)} Toman${fmtDelta(metrics.inflows.nowpayments, metrics.inflows.prevNowpayments)}\n\n` +
        `🛒 *Orders:*\n` +
        `• New: *${fmt(metrics.orders.newCount)}* (${fmt(metrics.orders.newRevenue)} Toman)\n` +
        `• Renewals: *${fmt(metrics.orders.renewCount)}* (${fmt(metrics.orders.renewRevenue)} Toman)\n` +
        `• Add-ons (GB/Days): *${fmt(metrics.orders.addonCount)}* (${fmt(metrics.orders.addonRevenue)} Toman)\n\n` +
        `🏆 *Top Packages:*\n${topLines}\n\n` +
        `👥 *Users & Services:* New: *${fmt(metrics.growth.newUsers)}* · Trials: *${fmt(metrics.growth.trialsClaimed)}* · Active: *${fmt(metrics.growth.activeServices)}*\n` +
        `⏳ *Pending Queues:* Receipts: *${fmt(metrics.pendingQueues.pendingReceipts)}* · Manual Review: *${fmt(metrics.pendingQueues.manualReviewIntents)}* · ForApp Unmatched: *${fmt(metrics.pendingQueues.unmatchedForappDeposits)}* · Fraud Flags: *${fmt(metrics.pendingQueues.openReferralFraudFlags)}*`
      );
    }

    const topLines =
      metrics.topPackages.length > 0
        ? metrics.topPackages
            .map(
              (p, i) =>
                `${fmt(i + 1)}. ${bidiAuto(formatPersianReportPackageName(p.packageName))} — *${fmt(p.count)}* (${fmt(p.revenue)} تومان)`
            )
            .join('\n')
        : '—';
    const growthSummary = joinRtlSegments([
      `کاربران جدید: *${fmt(metrics.growth.newUsers)}*`,
      `تست رایگان: *${fmt(metrics.growth.trialsClaimed)}*`,
      `سرویس فعال: *${fmt(metrics.growth.activeServices)}*`,
    ]);
    const queueSummary = joinRtlSegments([
      `رسید: *${fmt(metrics.pendingQueues.pendingReceipts)}*`,
      `بررسی دستی: *${fmt(metrics.pendingQueues.manualReviewIntents)}*`,
      `${bidiAuto('ForApp')} تطبیق‌نخورده: *${fmt(metrics.pendingQueues.unmatchedForappDeposits)}*`,
      `ضدتقلب رفرال: *${fmt(metrics.pendingQueues.openReferralFraudFlags)}*`,
    ]);
    return formatPersianLines(
      `📊 *گزارش روزانهٔ فروش و عملیات — ${bidiLtr(metrics.dateLabel)}*\n\n` +
        `💰 *ورودی نقدی کل:* *${fmt(metrics.inflows.total)} تومان*${fmtDelta(metrics.inflows.total, metrics.inflows.prevTotal)}\n` +
        `• رسید کارت‌به‌کارت: ${fmt(metrics.inflows.manualReceipts)} تومان${fmtDelta(metrics.inflows.manualReceipts, metrics.inflows.prevManualReceipts)}\n` +
        `• واریز خودکار ${bidiAuto('ForApp')}:\u200f ${fmt(metrics.inflows.forapp)} تومان${fmtDelta(metrics.inflows.forapp, metrics.inflows.prevForapp)}\n` +
        `• درگاه کریپتو ${bidiAuto('NOWPayments')}:\u200f ${fmt(metrics.inflows.nowpayments)} تومان${fmtDelta(metrics.inflows.nowpayments, metrics.inflows.prevNowpayments)}\n\n` +
        `🛒 *سفارش‌ها:*\n` +
        `• خرید جدید: *${fmt(metrics.orders.newCount)}* (${fmt(metrics.orders.newRevenue)} تومان)\n` +
        `• تمدید: *${fmt(metrics.orders.renewCount)}* (${fmt(metrics.orders.renewRevenue)} تومان)\n` +
        `• حجم/زمان اضافه: *${fmt(metrics.orders.addonCount)}* (${fmt(metrics.orders.addonRevenue)} تومان)\n\n` +
        `🏆 *پرفروش‌ترین بسته‌ها:*\n${topLines}\n\n` +
        `👥 *کاربران و سرویس‌ها:* ${growthSummary}\n` +
        `⏳ *صف‌های منتظر اقدام:* ${queueSummary}`
    );
  }

  async sendDailyReport(
    options: {
      now?: Date;
      timezone?: string;
      force?: boolean;
      windowMode?: 'previous_day' | 'rolling_24h';
      fallbackAdminIds?: readonly number[];
    } = {}
  ): Promise<{ sent: boolean; metrics: DailyReportMetrics | null }> {
    const now = options.now ?? new Date();
    const timezone = options.timezone ?? 'Asia/Tehran';
    const cfg = this.getConfig();
    const { dateStr } = getLocalDateAndTime(now, timezone);

    if (!options.force && cfg.dailyReportLastSentDate === dateStr) {
      return { sent: false, metrics: null };
    }

    const metrics = await this.buildDailyReportMetrics(
      now,
      timezone,
      options.windowMode ?? (options.force ? 'rolling_24h' : 'previous_day')
    );

    const locale =
      typeof this.translationService.getDefaultLocale === 'function' &&
      this.translationService.getDefaultLocale() === 'en'
        ? 'en'
        : 'fa';
    const text = this.formatDailyReportMessage(metrics, locale);

    let delivered = false;
    if (cfg.chatId) {
      delivered = await this.sendToTopic('daily_report', text, undefined, {
        allowWhenEventsPaused: true,
      });
    } else if (this.transport && options.fallbackAdminIds && options.fallbackAdminIds.length > 0) {
      for (const adminId of options.fallbackAdminIds) {
        try {
          await this.transport.sendMessage(adminId, text, { parse_mode: 'Markdown' });
          delivered = true;
        } catch (err) {
          logger.warn({ err, adminId }, 'Failed to deliver daily report to fallback admin DM');
        }
      }
    }

    if (delivered && !options.force) {
      await this.translationService.updateSettings({ daily_report_last_sent_date: dateStr });
    }

    return { sent: delivered, metrics };
  }
}
