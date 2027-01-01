import { describe, expect, it, vi } from 'vitest';
import type { Api } from 'grammy';
import { ReportGroupService } from '../../src/domain/services/ReportGroupService.js';
import { AdminAlertService } from '../../src/domain/services/AdminAlertService.js';
import { TranslationService } from '../../src/domain/services/TranslationService.js';
import {
  bidiLtr,
  formatPersianLines,
  sanitizeTelegramInlineCode,
} from '../../src/domain/services/TelegramFormatting.js';
import {
  upgradeMarkdownScreenToRichHtml,
  validateTelegramHtml,
} from '../../src/telegram/richHtml.js';
import { sendAdminConfigRenewNotification } from '../../src/telegram/features/admin/adminNotifications.js';
import { localizePackageName } from '../../src/webapp/server/routes/user/shared.js';

function createReportTs(settings: Record<string, string> = {}): TranslationService {
  const store = { ...settings };
  return {
    getSetting: (k: string, def = '') => (k in store ? store[k]! : def),
    getSettingNum: (k: string, def = 0) => {
      const raw = store[k];
      if (raw === undefined) return def;
      const n = Number(raw);
      return Number.isFinite(n) ? n : def;
    },
    getSettingBool: (k: string, def = false) => {
      const raw = store[k];
      if (raw === undefined) return def;
      return raw === 'true' || raw === '1';
    },
    getDefaultLocale: () => 'fa',
    updateSettings: vi.fn(async (entries: Record<string, string>) => {
      Object.assign(store, entries);
    }),
    updateSetting: vi.fn(async (k: string, v: string) => {
      store[k] = v;
    }),
    get: (k: string) => k,
  } as unknown as TranslationService;
}

describe('v1.0.2 Formatting, Escaping, BiDi & Stabilization Regressions', () => {
  it('renders ReportGroup purchase/renewal/receipt/backup messages without literal backslashes inside code spans and with clean Persian BiDi', async () => {
    const ts = createReportTs({
      report_group_chat_id: '-1001234567890',
      report_topic_purchases: '11',
      report_topic_renewals: '12',
      report_topic_receipts: '13',
      report_topic_backups: '15',
    });
    const svc = new ReportGroupService(ts);
    const sent: string[] = [];
    svc.attachTransport({
      sendMessage: vi.fn(async (_chatId, text) => {
        sent.push(text);
        return { message_id: sent.length };
      }),
    });

    await svc.notifyPurchase({
      telegramId: 1158042172,
      configUsername: 'h_1158042172_225d',
      packageName: '۵۰ گیگ | 50 GB',
      amount: 150_000,
      gbAmount: 50,
      durationDays: 30,
      source: 'telegram',
    });

    const purchaseMd = sent[0]!;
    expect(purchaseMd).toContain('`h_1158042172_225d`');
    expect(purchaseMd).not.toContain('h\\_1158042172\\_225d');
    expect(purchaseMd).toContain('۵۰ گیگ');
    expect(purchaseMd).not.toContain('| 50 GB');
    expect(purchaseMd).toContain('۵۰ گیگابایت\u200f · \u200f۳۰ روز');
    expect(purchaseMd.startsWith('\u200f')).toBe(true);

    const purchaseHtml = upgradeMarkdownScreenToRichHtml(purchaseMd);
    expect(validateTelegramHtml(purchaseHtml).valid).toBe(true);
    expect(purchaseHtml).toContain('<code>h_1158042172_225d</code>');
    expect(purchaseHtml).not.toContain('\\_');

    await svc.notifyRenewalOrAddon({
      telegramId: 1158042172,
      configUsername: 'h_1158042172_225d',
      kind: 'extra_gb',
      packageName: '+10 GB',
      amount: 50_000,
      source: 'webapp',
    });
    const renewalHtml = upgradeMarkdownScreenToRichHtml(sent[1]!);
    expect(validateTelegramHtml(renewalHtml).valid).toBe(true);
    expect(renewalHtml).toContain('<code>h_1158042172_225d</code>');
    expect(renewalHtml).toContain('+۱۰ گیگابایت');

    await svc.notifyReceipt({
      receiptId: 'rec_01',
      shortId: 'rcpt_99a',
      telegramId: 1158042172,
      amount: 200_000,
      cardSummary: 'بانک ملت · •••• 6846 · علی',
      duplicateOfReceiptId: 'dup_01',
    });
    const receiptHtml = upgradeMarkdownScreenToRichHtml(sent[2]!);
    expect(validateTelegramHtml(receiptHtml).valid).toBe(true);
    expect(receiptHtml).toContain('<code>#rcpt_99a</code>');
    expect(receiptHtml).toContain('<code>dup_01</code>');
    expect(receiptHtml).toContain('\u2066•••• 6846\u2069');

    await svc.notifyBackupSummary({
      success: true,
      fileName: 'auto_backup_main_20270101.tar.gz',
      sizeBytes: 2 * 1024 * 1024,
    });
    const backupOkHtml = upgradeMarkdownScreenToRichHtml(sent[3]!);
    expect(validateTelegramHtml(backupOkHtml).valid).toBe(true);
    expect(backupOkHtml).toContain('<code>auto_backup_main_20270101.tar.gz</code>');
    expect(backupOkHtml).toContain(bidiLtr('2.00 MB'));

    await svc.notifyBackupSummary({
      success: false,
      error: 'DATABASE_DUMP_FAILED\nline_two`bad\\',
    });
    const backupFailHtml = upgradeMarkdownScreenToRichHtml(sent[4]!);
    expect(validateTelegramHtml(backupFailHtml).valid).toBe(true);
    expect(backupFailHtml).toContain('<code>DATABASE_DUMP_FAILED line_twobad</code>');
  });

  it('sanitizes multiline inline code and preserves underscores in AdminAlertService', async () => {
    expect(sanitizeTelegramInlineCode('err_code\nsecond_line`\\')).toBe('err_code second_line');
    expect(formatPersianLines('خط اول\n\nخط دوم')).toBe('\u200fخط اول\n\n\u200fخط دوم');

    const alerts: string[] = [];
    const svc = new AdminAlertService({ cooldownMs: 0 });
    svc.attachDelivery({
      getAdminIds: () => [1],
      getAdminLocale: async () => 'fa',
      sendMessage: async (_id, text) => {
        alerts.push(text);
      },
    });

    await svc.notifyBackupFailure('DATABASE_DUMP_FAILED\npg_dump exit 1\\');
    const html = upgradeMarkdownScreenToRichHtml(alerts[0]!);
    expect(validateTelegramHtml(html).valid).toBe(true);
    expect(html).toContain('<code>DATABASE_DUMP_FAILED pg_dump exit 1</code>');
  });

  it('prevents cross-placeholder injection in TranslationService.interpolate', () => {
    const ts = new TranslationService();
    const out = ts.get('admin_renew_user_notice_body', 'fa', {
      service: 'my_{package}_svc',
      package: 'SECRET_PLAN',
    });
    expect(out).toContain('my_{package}_svc');
    expect(out).not.toContain('my_SECRET_PLAN_svc');
  });

  it('does not double-escape serviceRef or packageName in sendAdminConfigRenewNotification', async () => {
    const ts = new TranslationService();
    const sent: string[] = [];
    const api = {
      sendMessage: vi.fn(async (_chatId: number, text: string) => {
        sent.push(text);
        return { message_id: 1 };
      }),
    } as unknown as Pick<Api, 'sendMessage'>;

    await sendAdminConfigRenewNotification(
      api,
      {
        translationService: ts,
        userService: { getLocale: async () => 'fa' } as never,
      },
      {
        telegramId: 1158042172,
        configId: 'cfg-1',
        configUsername: 'h_1158042172_225d',
        userLabel: 'My_Phone',
        packageName: 'بسته_ویژه | Special_Plan',
        amount: 150_000,
      }
    );

    expect(sent).toHaveLength(1);
    const html = upgradeMarkdownScreenToRichHtml(sent[0]!);
    expect(validateTelegramHtml(html).valid).toBe(true);
    expect(html).toContain('<code>h_1158042172_225d</code> (My_Phone)');
    expect(html).toContain('بسته_ویژه');
    expect(html).not.toContain('\\_');
    expect(html).not.toContain('`h_1158042172_225d`');
  });

  it('localizes synthetic custom plans and add-ons cleanly in WebApp shared helper', () => {
    expect(localizePackageName('custom_50gb_30d', '50 GB (30 days)', 'fa')).toBe(
      '۵۰ گیگابایت · ۳۰ روز'
    );
    expect(localizePackageName('addon_gb_10', '+10 GB', 'fa')).toBe('+۱۰ گیگابایت');
    expect(localizePackageName('addon_days_15', '+15 Days', 'fa')).toBe('+۱۵ روز');
    expect(localizePackageName('addon_gb_10', '+10 GB', 'en')).toBe('+10 GB');
  });
});
