/**
 * AdminAlertService — centralized, deduplicated operational alert dispatcher
 * for critical system events:
 *  - Panel 401 authentication failures
 *  - Automated/manual backup failures & near-50MB size warnings
 *  - Repeated background worker / cron failures
 *  - Purchase / bonus intents escalated to `needs_manual_review`
 *
 * Uses a delivery callback adapter so the domain layer stays decoupled from grammY.
 */
import { logger } from '../../infra/logger.js';
import { metrics } from '../../infra/metrics.js';
import {
  bidiAuto,
  bidiLtr,
  formatPersianLines,
  sanitizeTelegramInlineCode,
} from './TelegramFormatting.js';

export type AdminAlertKind =
  | 'panel_auth_failed'
  | 'backup_failed'
  | 'backup_size_warning'
  | 'worker_repeated_failure'
  | 'manual_review_required';

export interface AdminAlertPayload {
  kind: AdminAlertKind;
  /** Deduplication key (defaults to `kind`). Alerts with the same key respect cooldown. */
  dedupeKey?: string;
  /** Markdown-formatted Persian message body */
  messageFa: string;
  /** Markdown-formatted English message body */
  messageEn: string;
}

export interface AdminAlertDeliveryAdapter {
  getAdminIds: () => readonly number[];
  getAdminLocale: (adminId: number) => Promise<'fa' | 'en'>;
  sendMessage: (adminId: number, text: string) => Promise<void>;
}

/**
 * Optional transport-layer interceptor (e.g. wrapping sends in Telegram's
 * `withUiMessageRole('notification', ...)` so Clean-Chat never deletes alerts)
 * registered by the runtime composition layer without coupling domain to grammY.
 */
export type AdminAlertDeliveryWrapper = <T>(adminId: number, fn: () => Promise<T>) => Promise<T>;

let adminAlertDeliveryWrapper: AdminAlertDeliveryWrapper | null = null;

export function registerAdminAlertDeliveryWrapper(wrapper: AdminAlertDeliveryWrapper | null): void {
  adminAlertDeliveryWrapper = wrapper;
}

function sanitizeInlineCode(value: string, maxLength = 160): string {
  return sanitizeTelegramInlineCode(value).trim().slice(0, maxLength) || '—';
}

export interface AdminAlertServiceOptions {
  /** Minimum interval between identical dedupeKey alerts (default: 15 minutes). */
  cooldownMs?: number;
  /** Consecutive worker errors required before firing a cron alert (default: 3). */
  workerFailureThreshold?: number;
  now?: () => number;
}

const MAX_COOLDOWN_ENTRIES = 5_000;

export class AdminAlertService {
  private readonly cooldownMs: number;
  private readonly workerFailureThreshold: number;
  private readonly now: () => number;
  private readonly lastSentAt = new Map<string, number>();
  private readonly consecutiveWorkerErrors = new Map<string, number>();
  private delivery: AdminAlertDeliveryAdapter | null = null;

  constructor(options: AdminAlertServiceOptions = {}) {
    this.cooldownMs = options.cooldownMs ?? 15 * 60 * 1000;
    this.workerFailureThreshold = Math.max(1, options.workerFailureThreshold ?? 3);
    this.now = options.now ?? (() => Date.now());
  }

  attachDelivery(adapter: AdminAlertDeliveryAdapter): void {
    this.delivery = adapter;
  }

  /** Clear cooldown for a key once the underlying subsystem recovers. */
  clearCooldown(dedupeKey: string): void {
    this.lastSentAt.delete(dedupeKey);
  }

  private recordSentTimestamp(key: string, nowMs: number): void {
    // Refresh Map insertion order so eviction always drops oldest entries first.
    this.lastSentAt.delete(key);
    this.lastSentAt.set(key, nowMs);
    if (this.lastSentAt.size <= MAX_COOLDOWN_ENTRIES) return;

    for (const [entryKey, timestamp] of this.lastSentAt) {
      if (nowMs - timestamp >= this.cooldownMs) {
        this.lastSentAt.delete(entryKey);
      }
    }
    while (this.lastSentAt.size > MAX_COOLDOWN_ENTRIES) {
      const oldestKey = this.lastSentAt.keys().next().value;
      if (oldestKey === undefined) break;
      this.lastSentAt.delete(oldestKey);
    }
  }

  async notify(payload: AdminAlertPayload): Promise<boolean> {
    if (!this.delivery) return false;
    const key = payload.dedupeKey ?? payload.kind;
    const nowMs = this.now();
    const prev = this.lastSentAt.get(key);
    if (prev !== undefined && nowMs - prev < this.cooldownMs) {
      metrics.incAdminAlert(payload.kind, 'suppressed');
      return false;
    }

    const adminIds = this.delivery.getAdminIds();
    if (adminIds.length === 0) return false;

    this.recordSentTimestamp(key, nowMs);
    let deliveredAny = false;
    for (const adminId of adminIds) {
      try {
        const locale = await this.delivery.getAdminLocale(adminId);
        const text = locale === 'fa' ? payload.messageFa : payload.messageEn;
        const deliver = () => this.delivery!.sendMessage(adminId, text);
        await (adminAlertDeliveryWrapper ? adminAlertDeliveryWrapper(adminId, deliver) : deliver());
        deliveredAny = true;
      } catch (err) {
        metrics.incAdminAlert(payload.kind, 'failed');
        logger.warn(
          { err, adminId, kind: payload.kind },
          'Failed to deliver operational admin alert'
        );
      }
    }

    if (deliveredAny) {
      metrics.incAdminAlert(payload.kind, 'sent');
    }
    return deliveredAny;
  }

  /** Track background job lifecycle events and alert after consecutive failures. */
  async observeWorkerEvent(event: {
    name: string;
    status: 'ok' | 'error' | 'skipped';
    durationMs: number;
    error?: unknown;
  }): Promise<void> {
    metrics.recordWorkerRun(event.name, event.status, event.durationMs);

    if (event.status === 'ok') {
      this.consecutiveWorkerErrors.delete(event.name);
      this.clearCooldown(`worker:${event.name}`);
      return;
    }
    if (event.status !== 'error') return;

    const failures = (this.consecutiveWorkerErrors.get(event.name) ?? 0) + 1;
    this.consecutiveWorkerErrors.set(event.name, failures);

    if (failures >= this.workerFailureThreshold) {
      const errSummary = sanitizeInlineCode(
        event.error instanceof Error ? event.error.name : String(event.error ?? 'UnknownError'),
        120
      );
      const safeName = sanitizeInlineCode(event.name, 80);
      await this.notify({
        kind: 'worker_repeated_failure',
        dedupeKey: `worker:${event.name}`,
        messageFa: formatPersianLines(
          `⚠️ *خطای تکراری در تسک پس‌زمینه*\n\n` +
            `• تسک: \`${safeName}\`\n` +
            `• خطاهای متوالی: *${failures}*\n` +
            `• نوع خطا: \`${errSummary}\`\n\n` +
            `لطفاً لاگ سرور را بررسی کنید.`
        ),
        messageEn:
          `⚠️ *Repeated Background Worker Failure*\n\n` +
          `• Job: \`${safeName}\`\n` +
          `• Consecutive failures: *${failures}*\n` +
          `• Error type: \`${errSummary}\`\n\n` +
          `Please inspect server logs.`,
      });
    }
  }

  async notifyBackupFailure(errorMessage: string): Promise<boolean> {
    const safeMsg = sanitizeInlineCode(errorMessage, 180);
    return this.notify({
      kind: 'backup_failed',
      dedupeKey: 'backup_failed',
      messageFa: formatPersianLines(
        `🚨 *خطا در تهیه یا ارسال بکاپ خودکار*\n\n` +
          `جزئیات: \`${safeMsg}\`\n\n` +
          `بکاپ خودکار با تاخیر نمایی مجدداً تلاش خواهد شد.`
      ),
      messageEn:
        `🚨 *Automated Backup Failed*\n\n` +
        `Details: \`${safeMsg}\`\n\n` +
        `Scheduled retries will back off exponentially until resolved.`,
    });
  }

  async notifyBackupSizeWarning(sizeBytes: number, limitBytes: number): Promise<boolean> {
    const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);
    const limitMb = Math.round(limitBytes / (1024 * 1024));
    return this.notify({
      kind: 'backup_size_warning',
      dedupeKey: 'backup_size_warning',
      messageFa: formatPersianLines(
        `📦 *هشدار حجم بکاپ تلگرام*\n\n` +
          `حجم فایل بکاپ فعلی *${bidiLtr(`${sizeMb} MB`)}* شده و به سقف *${bidiLtr(`${limitMb} MB`)}* تلگرام نزدیک است.\n` +
          `توصیه می‌شود وضعیت پاک‌سازی دوره‌ای دیتابیس یا بکاپ CLI را بررسی کنید.`
      ),
      messageEn:
        `📦 *Telegram Backup Size Warning*\n\n` +
        `The latest backup archive is *${sizeMb} MB*, approaching Telegram's *${limitMb} MB* document limit.\n` +
        `Review database pruning retention or switch to off-band CLI backups.`,
    });
  }

  async notifyManualReviewRequired(alert: {
    kind: 'purchase_intent' | 'deferred_bonus';
    intentId: string;
    telegramId: number;
    configUsername: string;
    attempts: number;
    reason: string;
  }): Promise<boolean> {
    const safeReason = sanitizeInlineCode(alert.reason, 160);
    const safeIntentId = sanitizeInlineCode(alert.intentId, 80);
    const safeConfigUsername = sanitizeInlineCode(alert.configUsername, 80);
    const isBonus = alert.kind === 'deferred_bonus';
    return this.notify({
      kind: 'manual_review_required',
      dedupeKey: `manual_review:${alert.kind}:${alert.intentId}`,
      messageFa: formatPersianLines(
        `🛑 *نیاز به بررسی دستی (${isBonus ? 'پاداش/کش‌بک' : 'خرید/تمدید'})*\n\n` +
          `• شناسه ${bidiAuto('Intent')}:\u200f \`${safeIntentId}\`\n` +
          `• کاربر: \`${alert.telegramId}\`\n` +
          `• سرویس: \`${safeConfigUsername}\`\n` +
          `• تعداد تلاش: *${alert.attempts}*\n` +
          `• دلیل: \`${safeReason}\``
      ),
      messageEn:
        `🛑 *Manual Review Required (${isBonus ? 'Deferred Bonus' : 'Purchase Intent'})*\n\n` +
        `• Intent ID: \`${safeIntentId}\`\n` +
        `• User: \`${alert.telegramId}\`\n` +
        `• Config: \`${safeConfigUsername}\`\n` +
        `• Attempts: *${alert.attempts}*\n` +
        `• Reason: \`${safeReason}\``,
    });
  }
}
