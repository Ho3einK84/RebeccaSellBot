import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDb, type MockDbHarness } from './_helpers/mockDb.js';

let mockHarness: MockDbHarness;
vi.mock('../../src/infra/db.js', () => ({
  getDb: () => mockHarness.db,
}));

import {
  ReportGroupService,
  computePercentDelta,
  getLocalDateAndTime,
  type ReportGroupTransport,
} from '../../src/domain/services/ReportGroupService.js';
import {
  DEFAULT_DEVICE_TUTORIALS,
  TutorialService,
  normalizeDeviceTutorialItem,
} from '../../src/domain/services/TutorialService.js';
import { runDailyReportSweep } from '../../src/jobs/dailyReport.js';
import type { TranslationService } from '../../src/domain/services/TranslationService.js';
import {
  TEST_BOT_TOKEN,
  createMockUserServices,
  createResettableRateLimitStore,
  createSignedInitData,
  createTestConfig,
  withWebAppClientHeaders,
} from '../webapp/helpers/webappTestHarness.js';
import { createWebAppServer } from '../../src/webapp/server/server.js';

function makeTranslationMock(settings: Record<string, string> = {}): TranslationService {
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

describe('v0.9.5 Phase 3C — Telegram Report Group, Daily Report & Device Tutorials', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockHarness = createMockDb();
  });

  describe('ReportGroupService', () => {
    it('validates config updates and persists topic thread IDs & schedule', async () => {
      const ts = makeTranslationMock();
      const svc = new ReportGroupService(ts);

      expect(svc.isConfigured()).toBe(false);
      expect(svc.getBackupTarget()).toBeNull();

      await expect(svc.updateConfig({ chatId: 'not-a-chat-id' })).rejects.toThrow(
        'INVALID_REPORT_GROUP_CHAT_ID'
      );
      await expect(svc.updateConfig({ topics: { purchases: -5 } })).rejects.toThrow(
        'INVALID_REPORT_TOPIC_ID:purchases'
      );
      await expect(svc.updateConfig({ dailyReportTime: '25:99' })).rejects.toThrow(
        'INVALID_DAILY_REPORT_TIME'
      );

      const updated = await svc.updateConfig({
        chatId: '-1001234567890',
        topics: {
          purchases: 11,
          renewals: 12,
          receipts: 13,
          errors: 14,
          backups: 15,
          daily_report: 16,
        },
        dailyReportEnabled: true,
        dailyReportTime: '00:15',
      });

      expect(svc.isConfigured()).toBe(true);
      expect(updated.chatId).toBe('-1001234567890');
      expect(updated.topics.receipts).toBe(13);
      expect(updated.dailyReportEnabled).toBe(true);
      expect(updated.dailyReportTime).toBe('00:15');
      expect(svc.getBackupTarget()).toEqual({ chatId: '-1001234567890', messageThreadId: 15 });
    });

    it('routes purchase, renewal, receipt (with synced approve/reject buttons), and error events to their topics', async () => {
      const ts = makeTranslationMock({
        report_group_chat_id: '-100999888777',
        report_topic_purchases: '101',
        report_topic_renewals: '102',
        report_topic_receipts: '103',
        report_topic_errors: '104',
      });
      const svc = new ReportGroupService(ts);
      const sendMessage = vi.fn(async () => ({ message_id: 1 }));
      const sendPhoto = vi.fn(async () => ({ message_id: 2 }));
      const transport: ReportGroupTransport = { sendMessage, sendPhoto };
      svc.attachTransport(transport, { botUsername: 'demo_vpn_bot' });

      const okPurchase = await svc.notifyPurchase({
        telegramId: 555001,
        configUsername: 'u_demo_1',
        packageName: 'Pro 50GB',
        amount: 250_000,
        gbAmount: 50,
        durationDays: 30,
        source: 'webapp',
      });
      expect(okPurchase).toBe(true);
      expect(sendMessage).toHaveBeenCalledWith(
        '-100999888777',
        expect.stringContaining('`u_demo_1`'),
        expect.objectContaining({ message_thread_id: 101 })
      );
      const purchaseText = String((sendMessage.mock.calls[0] as unknown[])[1]);
      expect(purchaseText).not.toContain('u\\_demo\\_1');

      const okAddon = await svc.notifyRenewalOrAddon({
        telegramId: 555001,
        configUsername: 'u_demo_1',
        kind: 'extra_gb',
        packageName: '+10 GB',
        amount: 50_000,
        source: 'telegram',
      });
      expect(okAddon).toBe(true);
      expect(sendMessage).toHaveBeenCalledWith(
        '-100999888777',
        expect.stringContaining('خرید حجم اضافه'),
        expect.objectContaining({ message_thread_id: 102 })
      );

      const okReceipt = await svc.notifyReceipt({
        receiptId: 'rec_abc123',
        shortId: 'abc123',
        telegramId: 555001,
        amount: 300_000,
        photoFileId: 'AgAC_photo_1',
        mediaType: 'photo',
        cardSummary: '6037-****-1234',
      });
      expect(okReceipt).toBe(true);
      expect(sendPhoto).toHaveBeenCalledWith(
        '-100999888777',
        'AgAC_photo_1',
        expect.objectContaining({
          message_thread_id: 103,
          reply_markup: {
            inline_keyboard: expect.arrayContaining([
              [
                expect.objectContaining({ callback_data: 'receipt:quick_approve:rec_abc123' }),
                expect.objectContaining({ callback_data: 'receipt:reject_prompt:rec_abc123' }),
              ],
            ]),
          },
        })
      );

      const okErr = await svc.notifyErrorOrManualReview({
        title: 'Manual Review Required',
        body: 'Intent stuck',
        telegramId: 555001,
      });
      expect(okErr).toBe(true);
      expect(sendMessage).toHaveBeenCalledWith(
        '-100999888777',
        expect.stringContaining('Manual Review Required'),
        expect.objectContaining({
          message_thread_id: 104,
          reply_markup: {
            inline_keyboard: [[expect.objectContaining({ url: 'https://t.me/demo_vpn_bot' })]],
          },
        })
      );
    });

    it('aggregates daily report metrics, formats FA/EN digests with % delta, and enforces timezone idempotency', async () => {
      expect(computePercentDelta(150_000, 100_000)).toBe(50);
      expect(computePercentDelta(0, 0)).toBe(0);
      expect(computePercentDelta(50_000, 0)).toBe(100);

      const ts = makeTranslationMock({
        report_group_chat_id: '-100777666555',
        report_topic_daily_report: '99',
        daily_report_enabled: 'true',
        daily_report_time: '00:00',
      });
      const svc = new ReportGroupService(ts);
      const sendMessage = vi.fn(async () => ({ message_id: 99 }));
      svc.attachTransport({ sendMessage });

      // Queue all 17 parallel queries executed by buildDailyReportMetrics
      mockHarness = createMockDb({
        selectResults: [
          [{ total: 400_000 }], // manualReceipts
          [{ total: 200_000 }], // prevManualReceipts
          [{ total: 250_000 }], // forapp orders
          [{ total: 300_000 }], // prevForapp orders
          [{ total: 50_000 }], // forapp standalone manual_matched deposits
          [{ total: 0 }], // prevForapp standalone manual_matched deposits
          [{ total: 100_000 }], // nowpayments
          [{ total: 0 }], // prevNowpayments
          [
            { type: 'new_config', cnt: 4, rev: 600_000 },
            { type: 'renew_config', cnt: 2, rev: 250_000 },
            { type: 'extra_gb', cnt: 1, rev: 50_000 },
          ], // intentRows
          [{ packageName: 'Pro 50GB', cnt: 4, rev: 600_000 }], // topPkgRows
          [{ value: 12 }], // newUsers
          [{ value: 5 }], // trials
          [{ value: 84 }], // activeServices
          [{ value: 2 }], // pendingReceipts
          [{ value: 1 }], // manualReview
          [{ value: 3 }], // unmatchedForapp
          [{ value: 1 }], // openFraudFlags
        ],
      });

      const now = new Date('2026-06-10T21:00:00Z'); // 00:30 Asia/Tehran on 2026-06-11
      const { dateStr } = getLocalDateAndTime(now, 'Asia/Tehran');
      expect(dateStr).toBe('2026-06-11');

      const sweep1 = await runDailyReportSweep(
        { reportGroupService: svc, timezone: 'Asia/Tehran' },
        now
      );
      expect(sweep1).toEqual({ triggered: true, sent: true });
      expect(sendMessage).toHaveBeenCalledTimes(1);
      const sentText = String((sendMessage.mock.calls[0] as unknown[])[1]);
      expect(sentText).toContain('+60%'); // 800k vs 500k => +60%
      expect(sentText).toContain('Pro 50GB');
      expect(svc.getConfig().dailyReportLastSentDate).toBe('2026-06-11');

      // Second sweep on the same local date must be skipped (idempotent)
      const sweep2 = await runDailyReportSweep(
        { reportGroupService: svc, timezone: 'Asia/Tehran' },
        new Date('2026-06-10T21:15:00Z')
      );
      expect(sweep2).toEqual({ triggered: false, sent: false });
      expect(sendMessage).toHaveBeenCalledTimes(1);

      // Verify English formatting helper as well
      const enMsg = svc.formatDailyReportMessage(
        {
          dateLabel: '2026-06-10',
          timezone: 'Asia/Tehran',
          inflows: {
            manualReceipts: 400_000,
            forapp: 300_000,
            nowpayments: 100_000,
            total: 800_000,
            prevManualReceipts: 200_000,
            prevForapp: 300_000,
            prevNowpayments: 0,
            prevTotal: 500_000,
            deltaPercent: 60,
          },
          orders: {
            newCount: 4,
            newRevenue: 600_000,
            renewCount: 2,
            renewRevenue: 250_000,
            addonCount: 1,
            addonRevenue: 50_000,
          },
          topPackages: [{ packageName: 'Pro 50GB', count: 4, revenue: 600_000 }],
          growth: { newUsers: 12, trialsClaimed: 5, activeServices: 84 },
          pendingQueues: {
            pendingReceipts: 2,
            manualReviewIntents: 1,
            unmatchedForappDeposits: 3,
            openReferralFraudFlags: 1,
          },
        },
        'en'
      );
      expect(enMsg).toContain('Daily Business Report');
      expect(enMsg).toContain('800,000 Toman');
      expect(enMsg).toContain('(+60%)');
    });
  });

  describe('TutorialService', () => {
    it('serves defaults across Android/iOS/Windows/macOS, sanitizes URLs, saves custom items, and resets cleanly', async () => {
      const ts = makeTranslationMock();
      const svc = new TutorialService(ts);

      const defaults = svc.listTutorials({ includeDisabled: true });
      expect(defaults.length).toBe(DEFAULT_DEVICE_TUTORIALS.length);
      expect(defaults.some((t) => t.os === 'android' && t.appName === 'Happ')).toBe(true);
      expect(defaults.some((t) => t.os === 'android' && t.appName === 'v2rayNG')).toBe(true);
      expect(defaults.some((t) => t.os === 'ios' && t.appName === 'Streisand')).toBe(true);
      expect(defaults.some((t) => t.os === 'windows' && t.appName === 'v2rayN')).toBe(true);
      expect(defaults.some((t) => t.os === 'macos' && t.appName === 'Hiddify')).toBe(true);

      // Unsafe javascript: URL is stripped cleanly
      const sanitized = normalizeDeviceTutorialItem({
        id: 'custom_1',
        os: 'android',
        appName: 'CustomVPN',
        smartConnectAppId: 'happ',
        installUrl: 'javascript:alert(1)',
        stepsFa: ['گام اول'],
        stepsEn: ['Step 1'],
      });
      expect(sanitized?.installUrl).toBe('');

      const saved = await svc.saveTutorials([
        {
          id: 'ios_custom',
          os: 'ios',
          appName: 'ShadowApp',
          smartConnectAppId: 'streisand',
          installUrl: 'https://apps.apple.com/app/example',
          stepsFa: ['نصب کنید', 'متصل شوید'],
          stepsEn: ['Install', 'Connect'],
          recommended: true,
          enabled: true,
        },
        {
          id: 'ios_hidden',
          os: 'ios',
          appName: 'DisabledApp',
          smartConnectAppId: null,
          installUrl: '',
          stepsFa: ['مخفی'],
          stepsEn: ['Hidden'],
          recommended: false,
          enabled: false,
        },
      ]);
      expect(saved).toHaveLength(2);
      expect(svc.listTutorials({ os: 'ios', includeDisabled: false })).toHaveLength(1);
      expect(svc.listTutorials({ includeDisabled: true })).toHaveLength(2);

      // Reset restores built-in defaults
      const afterReset = await svc.resetToDefaults();
      expect(afterReset.length).toBe(DEFAULT_DEVICE_TUTORIALS.length);
    });
  });

  describe('WebApp Admin & User API Routes (Report Group + Tutorials)', () => {
    it('supports admin report-group/tutorials CRUD, user tutorials listing, and modules summary badges', async () => {
      const ts = makeTranslationMock();
      const reportGroupService = new ReportGroupService(ts);
      const sendMessage = vi.fn(async () => ({ message_id: 1 }));
      reportGroupService.attachTransport({ sendMessage });
      const tutorialService = new TutorialService(ts);

      const base = createMockUserServices();
      Object.assign(base.mockServices, {
        translationService: ts,
        reportGroupService,
        tutorialService,
      });
      Object.assign(base.mockUserService, {
        recordAdminAction: vi.fn(async () => undefined),
      });
      const { Store } = createResettableRateLimitStore();
      const app = withWebAppClientHeaders(
        await createWebAppServer(createTestConfig({ ADMIN_IDS: [12345] }), base.mockServices, {
          serveStatic: false,
          rateLimitStore: Store,
          probeDatabase: async () => undefined,
        })
      );

      const authRes = await app.inject({
        method: 'POST',
        url: '/api/auth/telegram-validate',
        payload: {
          initData: createSignedInitData({ userId: 12345, botToken: TEST_BOT_TOKEN }),
        },
      });
      expect(authRes.statusCode).toBe(200);
      const token = (authRes.json() as { token: string }).token;
      const authHeaders = { authorization: `Bearer ${token}` };

      // PUT /api/admin/report-group
      const putRg = await app.inject({
        method: 'PUT',
        url: '/api/admin/report-group',
        headers: authHeaders,
        payload: {
          chatId: '-100555444333',
          topics: { purchases: 7, daily_report: 9 },
          dailyReportEnabled: true,
          dailyReportTime: '00:00',
        },
      });
      expect(putRg.statusCode).toBe(200);
      expect((putRg.json() as { config: { chatId: string } }).config.chatId).toBe('-100555444333');

      // POST /api/admin/report-group/test
      const testRg = await app.inject({
        method: 'POST',
        url: '/api/admin/report-group/test',
        headers: authHeaders,
        payload: { topic: 'purchases' },
      });
      expect(testRg.statusCode).toBe(200);
      expect(testRg.json()).toEqual({ ok: true });
      expect(sendMessage).toHaveBeenCalledWith(
        '-100555444333',
        expect.stringContaining('تست اتصال گروه گزارش'),
        expect.objectContaining({ message_thread_id: 7 })
      );

      // PUT /api/admin/tutorials & GET /api/user/tutorials (disabled hidden for users)
      const putTut = await app.inject({
        method: 'PUT',
        url: '/api/admin/tutorials',
        headers: authHeaders,
        payload: {
          tutorials: [
            {
              id: 'android_happ',
              os: 'android',
              appName: 'Happ',
              smartConnectAppId: 'happ',
              installUrl:
                'https://github.com/Happ-proxy/happ-android/releases/latest/download/Happ.apk',
              stepsFa: ['نصب', 'اتصال'],
              stepsEn: ['Install', 'Connect'],
              recommended: true,
              enabled: true,
            },
            {
              id: 'windows_off',
              os: 'windows',
              appName: 'OffApp',
              smartConnectAppId: null,
              installUrl: '',
              stepsFa: ['غیرفعال'],
              stepsEn: ['Disabled'],
              recommended: false,
              enabled: false,
            },
          ],
        },
      });
      expect(putTut.statusCode).toBe(200);

      const userTut = await app.inject({
        method: 'GET',
        url: '/api/user/tutorials',
        headers: authHeaders,
      });
      expect(userTut.statusCode).toBe(200);
      const userItems = (userTut.json() as { tutorials: Array<{ id: string }> }).tutorials;
      expect(userItems.map((t) => t.id)).toEqual(['android_happ']);

      // GET /api/admin/modules/summary includes reportGroup & tutorials badges
      const summaryRes = await app.inject({
        method: 'GET',
        url: '/api/admin/modules/summary',
        headers: authHeaders,
      });
      expect(summaryRes.statusCode).toBe(200);
      const summary = summaryRes.json() as {
        reportGroup: { enabled: boolean; configured: boolean; dailyReportEnabled: boolean };
        tutorials: { enabled: boolean; totalCount: number; enabledCount: number };
      };
      expect(summary.reportGroup).toEqual({
        enabled: true,
        configured: true,
        dailyReportEnabled: true,
        backupEnabled: false,
        backupIntervalHours: 24,
        mode: 'reports_only',
      });
      expect(summary.tutorials).toEqual({ enabled: true, totalCount: 2, enabledCount: 1 });

      // POST /api/admin/tutorials/reset
      const resetRes = await app.inject({
        method: 'POST',
        url: '/api/admin/tutorials/reset',
        headers: authHeaders,
      });
      expect(resetRes.statusCode).toBe(200);
      expect((resetRes.json() as { tutorials: unknown[] }).tutorials.length).toBe(
        DEFAULT_DEVICE_TUTORIALS.length
      );

      await app.close();
    });

    it('auto-creates all 6 Forum topics, skips existing ones, and handles non-forum/permission errors', async () => {
      const ts = makeTranslationMock({ report_group_chat_id: '-1001122334455' });
      const svc = new ReportGroupService(ts);
      let nextThread = 10;
      const createForumTopic = vi.fn(async (_chatId: string | number, name: string) => ({
        message_thread_id: nextThread++,
        name,
      }));
      const getChat = vi.fn(async () => ({ is_forum: true, type: 'supergroup' }));
      svc.attachTransport({
        sendMessage: vi.fn(async () => ({ message_id: 1 })),
        createForumTopic,
        getChat,
      });

      const first = await svc.autoCreateTopics({ locale: 'fa' });
      expect(first.ok).toBe(true);
      expect(Object.keys(first.created)).toHaveLength(6);
      expect(first.skipped).toEqual([]);
      expect(first.failed).toEqual([]);
      expect(first.config.topics.purchases).toBe(10);
      expect(first.config.topics.daily_report).toBe(15);

      // Re-running skips all 6 already-configured topics
      const second = await svc.autoCreateTopics({ locale: 'fa' });
      expect(second.ok).toBe(true);
      expect(Object.keys(second.created)).toHaveLength(0);
      expect(second.skipped).toHaveLength(6);
      expect(createForumTopic).toHaveBeenCalledTimes(6);

      // Non-forum supergroup returns typed REPORT_GROUP_NOT_FORUM error
      const nonForumTs = makeTranslationMock({ report_group_chat_id: '-100999000111' });
      const nonForumSvc = new ReportGroupService(nonForumTs);
      nonForumSvc.attachTransport({
        sendMessage: vi.fn(async () => ({})),
        createForumTopic: vi.fn(async () => ({ message_thread_id: 1 })),
        getChat: vi.fn(async () => ({ is_forum: false, type: 'supergroup' })),
      });
      const nonForumRes = await nonForumSvc.autoCreateTopics();
      expect(nonForumRes.ok).toBe(false);
      expect(nonForumRes.error).toBe('REPORT_GROUP_NOT_FORUM');

      // Missing Manage Topics permission stops cleanly with MISSING_MANAGE_TOPICS_PERMISSION
      const noPermTs = makeTranslationMock({ report_group_chat_id: '-100888777666' });
      const noPermSvc = new ReportGroupService(noPermTs);
      noPermSvc.attachTransport({
        sendMessage: vi.fn(async () => ({})),
        createForumTopic: vi.fn(async () => {
          throw new Error('Bad Request: not enough rights to create a topic');
        }),
        getChat: vi.fn(async () => ({ is_forum: true, type: 'supergroup' })),
      });
      const noPermRes = await noPermSvc.autoCreateTopics();
      expect(noPermRes.ok).toBe(false);
      expect(noPermRes.error).toBe('MISSING_MANAGE_TOPICS_PERMISSION');
    });

    it('supports WebApp POST /api/admin/report-group/auto-create-topics and admin config transfer via recipient', async () => {
      const ts = makeTranslationMock();
      const reportGroupService = new ReportGroupService(ts);
      let tid = 200;
      reportGroupService.attachTransport({
        sendMessage: vi.fn(async () => ({ message_id: 1 })),
        createForumTopic: vi.fn(async (_c, name) => ({ message_thread_id: tid++, name })),
        getChat: vi.fn(async () => ({ is_forum: true, type: 'supergroup' })),
      });

      const base = createMockUserServices();
      const transferSpy = vi.fn(async (input: { toTelegramId: number }) => ({
        configUsername: 'u_demo_1',
        fromTelegramId: 777001,
        toTelegramId: input.toTelegramId,
      }));
      Object.assign(base.mockServices, {
        translationService: ts,
        reportGroupService,
        configTransferService: { transfer: transferSpy },
      });
      Object.assign(base.mockConfigService, {
        getOwnedConfigByUsername: vi.fn(async () => ({
          id: 'cfg_1',
          telegramId: 777001,
          configUsername: 'u_demo_1',
          panelId: 'main',
        })),
      });
      Object.assign(base.mockUserService, {
        recordAdminAction: vi.fn(async () => undefined),
        findTransferRecipient: vi.fn(async (raw: string) =>
          raw === '@new_owner' ? { telegramId: 888002 } : null
        ),
      });

      const { Store } = createResettableRateLimitStore();
      const app = withWebAppClientHeaders(
        await createWebAppServer(createTestConfig({ ADMIN_IDS: [12345] }), base.mockServices, {
          serveStatic: false,
          rateLimitStore: Store,
          probeDatabase: async () => undefined,
        })
      );

      const authRes = await app.inject({
        method: 'POST',
        url: '/api/auth/telegram-validate',
        payload: { initData: createSignedInitData({ userId: 12345, botToken: TEST_BOT_TOKEN }) },
      });
      const token = (authRes.json() as { token: string }).token;
      const authHeaders = { authorization: `Bearer ${token}` };

      // Saving a brand-new Chat ID with blank topics auto-creates all 6 topics automatically
      const putAuto = await app.inject({
        method: 'PUT',
        url: '/api/admin/report-group',
        headers: authHeaders,
        payload: { chatId: '-100333444555', enabled: true },
      });
      expect(putAuto.statusCode).toBe(200);
      const putBody = putAuto.json() as {
        config: { topics: Record<string, number | null> };
        autoCreate?: { ok: boolean; created: Record<string, number> };
      };
      expect(putBody.autoCreate?.ok).toBe(true);
      expect(Object.keys(putBody.autoCreate?.created ?? {})).toHaveLength(6);
      expect(putBody.config.topics.purchases).toBe(200);

      // Explicit POST /api/admin/report-group/auto-create-topics succeeds idempotently
      const postAuto = await app.inject({
        method: 'POST',
        url: '/api/admin/report-group/auto-create-topics',
        headers: authHeaders,
        payload: { locale: 'en' },
      });
      expect(postAuto.statusCode).toBe(200);
      expect((postAuto.json() as { skipped: string[] }).skipped).toHaveLength(6);

      // Admin transfer with `recipient: '@new_owner'` resolves recipient cleanly (regression fix)
      const transferRes = await app.inject({
        method: 'POST',
        url: '/api/admin/users/777001/configs/u_demo_1/transfer',
        headers: authHeaders,
        payload: { recipient: '@new_owner', panelId: 'main' },
      });
      expect(transferRes.statusCode).toBe(200);
      expect(transferSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          fromTelegramId: 777001,
          toTelegramId: 888002,
          allowAdminOverride: true,
        })
      );

      await app.close();
    });

    it('aligns default device tutorials with Aurora (no dead Google Play Happ URL) and heals legacy saved URLs', () => {
      for (const item of DEFAULT_DEVICE_TUTORIALS) {
        expect(item.installUrl).not.toContain('com.happproxy');
        expect(item.installUrl).not.toContain('happ.su/main/download');
      }
      expect(
        DEFAULT_DEVICE_TUTORIALS.some((t) => t.os === 'android' && t.smartConnectAppId === 'karing')
      ).toBe(true);
      expect(
        DEFAULT_DEVICE_TUTORIALS.some((t) => t.os === 'ios' && t.smartConnectAppId === 'v2box')
      ).toBe(true);

      // Legacy saved broken Play Store Happ URL is auto-healed to the official GitHub APK
      const healed = normalizeDeviceTutorialItem({
        id: 'android_happ',
        os: 'android',
        appName: 'Happ',
        smartConnectAppId: 'happ',
        installUrl: 'https://play.google.com/store/apps/details?id=com.happproxy',
        stepsFa: ['نصب'],
        stepsEn: ['Install'],
      });
      expect(healed?.installUrl).toBe(
        'https://github.com/Happ-proxy/happ-android/releases/latest/download/Happ.apk'
      );
    });

    it('unifies Report Group & Auto Backup across legacy backup-only upgrades, Full mode topics, and WebApp send-backup-now', async () => {
      // 1. Legacy backup-only install upgrades cleanly without enabling live event spam
      const legacyTs = makeTranslationMock({
        backup_enabled: 'true',
        backup_interval_hours: '12',
        backup_target_chat_id: '-1004407534639',
        backup_include_env: 'true',
      });
      const legacySvc = new ReportGroupService(legacyTs);
      const sendMessage = vi.fn(async () => ({ message_id: 1 }));
      const createForumTopic = vi.fn(async (_c, name) => ({ message_thread_id: 99, name }));
      legacySvc.attachTransport({
        sendMessage,
        createForumTopic,
        getChat: vi.fn(async () => ({ is_forum: false, type: 'supergroup' })),
      });

      const initialCfg = legacySvc.getConfig();
      expect(initialCfg.chatId).toBe('-1004407534639');
      expect(initialCfg.enabled).toBe(false);
      expect(initialCfg.mode).toBe('backup_only');
      expect(initialCfg.backup.enabled).toBe(true);
      expect(initialCfg.backup.intervalHours).toBe(12);
      expect(legacySvc.isConfigured()).toBe(false);
      expect(legacySvc.getBackupTarget()).toEqual({ chatId: '-1004407534639' });

      // Live purchase notifications stay silenced in Backup-Only mode
      expect(
        await legacySvc.notifyPurchase({
          telegramId: 1001,
          configUsername: 'u_test',
          packageName: 'Pro',
          amount: 100_000,
          gbAmount: 20,
          durationDays: 30,
          source: 'webapp',
        })
      ).toBe(false);
      expect(sendMessage).not.toHaveBeenCalled();

      // Updating backup interval syncs both keys without turning on live event reporting
      const afterBackupEdit = await legacySvc.updateConfig({ backup: { intervalHours: 6 } });
      expect(afterBackupEdit.enabled).toBe(false);
      expect(afterBackupEdit.mode).toBe('backup_only');
      expect(afterBackupEdit.backup.intervalHours).toBe(6);
      expect(legacyTs.getSetting('report_group_chat_id')).toBe('-1004407534639');

      // Channel @username destination works in Backup-Only mode
      const channelCfg = await legacySvc.updateConfig({
        chatId: '@ops_backup_channel',
        enabled: false,
        backup: { enabled: true },
      });
      expect(channelCfg.chatId).toBe('@ops_backup_channel');
      expect(legacySvc.getBackupTarget()).toEqual({ chatId: '@ops_backup_channel' });
      expect(legacyTs.getSetting('backup_target_chat_id')).toBe('@ops_backup_channel');

      // Invalid interval rejected cleanly
      await expect(legacySvc.updateConfig({ backup: { intervalHours: 999 } })).rejects.toThrow(
        'INVALID_BACKUP_INTERVAL'
      );

      // 2. WebApp unified API: Backup-Only save skips auto-creating forum topics; send-backup-now delivers into backups topic
      const sendBackupToChat = vi.fn(async () => ({
        success: true,
        messageId: 777,
        fileName: 'manual_backup_main.tar.gz',
        sizeBytes: 2_048_000,
      }));
      const base = createMockUserServices();
      const recordAdminAction = vi.fn(async () => undefined);
      Object.assign(base.mockServices, {
        translationService: legacyTs,
        reportGroupService: legacySvc,
        backupService: { sendBackupToChat },
        botApi: { sendDocument: vi.fn() },
      });
      Object.assign(base.mockUserService, { recordAdminAction });

      const { Store } = createResettableRateLimitStore();
      const app = withWebAppClientHeaders(
        await createWebAppServer(createTestConfig({ ADMIN_IDS: [12345] }), base.mockServices, {
          serveStatic: false,
          rateLimitStore: Store,
          probeDatabase: async () => undefined,
        })
      );
      const authRes = await app.inject({
        method: 'POST',
        url: '/api/auth/telegram-validate',
        payload: { initData: createSignedInitData({ userId: 12345, botToken: TEST_BOT_TOKEN }) },
      });
      const token = (authRes.json() as { token: string }).token;
      const authHeaders = { authorization: `Bearer ${token}` };

      // Saving a new group in Backup-Only mode (enabled: false) must NOT auto-create forum topics
      const putBackupOnly = await app.inject({
        method: 'PUT',
        url: '/api/admin/report-group',
        headers: authHeaders,
        payload: {
          chatId: '-100888999000',
          enabled: false,
          topics: { backups: 55 },
          backup: { enabled: true, intervalHours: 12, includeEnv: true },
        },
      });
      expect(putBackupOnly.statusCode).toBe(200);
      const putBody = putBackupOnly.json() as {
        config: { mode: string; backup: { enabled: boolean; intervalHours: number } };
        autoCreate?: unknown;
      };
      expect(putBody.autoCreate).toBeUndefined();
      expect(putBody.config.mode).toBe('backup_only');
      expect(putBody.config.backup.enabled).toBe(true);
      expect(putBody.config.backup.intervalHours).toBe(12);
      expect(createForumTopic).not.toHaveBeenCalled();

      // Connection test endpoint works in Backup-Only mode
      const pingRes = await app.inject({
        method: 'POST',
        url: '/api/admin/report-group/test',
        headers: authHeaders,
        payload: { topic: 'connection', locale: 'fa' },
      });
      expect(pingRes.statusCode).toBe(200);
      expect(pingRes.json()).toEqual({ ok: true });
      expect(sendMessage).toHaveBeenCalledWith(
        '-100888999000',
        expect.stringContaining('تست اتصال گروه گزارش و بکاپ'),
        expect.objectContaining({ message_thread_id: 55 })
      );

      // POST /api/admin/report-group/send-backup-now delivers to unified target + backups topic & records audit
      const backupNowRes = await app.inject({
        method: 'POST',
        url: '/api/admin/report-group/send-backup-now',
        headers: authHeaders,
        payload: { locale: 'fa' },
      });
      expect(backupNowRes.statusCode).toBe(200);
      expect(backupNowRes.json()).toMatchObject({
        success: true,
        fileName: 'manual_backup_main.tar.gz',
        sizeBytes: 2_048_000,
      });
      expect(sendBackupToChat).toHaveBeenCalledWith(
        expect.anything(),
        '-100888999000',
        expect.objectContaining({ label: 'manual_backup', locale: 'fa', messageThreadId: 55 })
      );
      expect(recordAdminAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'admin_send_backup_now', entityId: '-100888999000' })
      );

      // GET /api/admin/modules/summary exposes backup_only mode and interval
      const summaryRes = await app.inject({
        method: 'GET',
        url: '/api/admin/modules/summary',
        headers: authHeaders,
      });
      expect(summaryRes.statusCode).toBe(200);
      expect((summaryRes.json() as { reportGroup: unknown }).reportGroup).toEqual({
        enabled: false,
        configured: true,
        dailyReportEnabled: false,
        backupEnabled: true,
        backupIntervalHours: 12,
        mode: 'backup_only',
      });

      await app.close();
    });
  });
});
