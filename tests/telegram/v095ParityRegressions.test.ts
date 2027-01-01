import { describe, expect, it, vi } from 'vitest';
import type { Api } from 'grammy';
import { sendAdminNewReceiptNotification } from '../../src/telegram/features/admin/adminNotifications.js';
import { ReportGroupService } from '../../src/domain/services/ReportGroupService.js';
import { TutorialService } from '../../src/domain/services/TutorialService.js';
import {
  buildAdminSalesHubKeyboard,
  buildAdminSettingsHubKeyboard,
} from '../../src/telegram/admin/adminHome.js';
import { registerAdminSettingsRoutes } from '../../src/telegram/admin/adminSettingsRoutes.js';
import { registerAdminSalesRoutes } from '../../src/telegram/admin/adminSalesRoutes.js';
import { dispatchAdminRoute } from '../../src/telegram/admin/adminRouter.js';
import {
  parseBankCardsJson,
  serializeBankCardsJson,
} from '../../src/domain/services/PaymentService.js';
import type { MenuContext } from '../../src/telegram/types.js';
import type { TranslationService } from '../../src/domain/services/TranslationService.js';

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
    getRawStore: () => store,
  } as unknown as TranslationService & { getRawStore: () => Record<string, string> };
}

function collectCallbackData(replyMarkup: unknown): string[] {
  const kb = (replyMarkup as { inline_keyboard?: Array<Array<{ callback_data?: string }>> })
    ?.inline_keyboard;
  if (!Array.isArray(kb)) return [];
  const out: string[] = [];
  for (const row of kb) {
    for (const btn of row) {
      if (typeof btn.callback_data === 'string') out.push(btn.callback_data);
    }
  }
  return out;
}

describe('v0.9.5 Telegram ↔ WebApp parity & regressions', () => {
  it('mirrors new receipts to Report Group even when direct admin DM receipt notifications are disabled', async () => {
    const ts = makeTranslationMock({
      receipt_notify_enabled: 'false',
      report_group_enabled: 'true',
      report_group_chat_id: '-100555666777',
      report_topic_receipts: '42',
    });
    const reportGroupService = new ReportGroupService(ts);
    const sendPhoto = vi.fn(async () => ({ message_id: 10 }));
    const sendMessage = vi.fn(async () => ({ message_id: 11 }));
    reportGroupService.attachTransport({ sendMessage, sendPhoto }, { botUsername: 'demo_bot' });

    const dmSendPhoto = vi.fn(async () => ({ message_id: 1 }));
    const dmSendMessage = vi.fn(async () => ({ message_id: 2 }));
    const fakeApi = {
      sendPhoto: dmSendPhoto,
      sendMessage: dmSendMessage,
      sendDocument: vi.fn(async () => ({ message_id: 3 })),
    } as unknown as Api;

    await sendAdminNewReceiptNotification(
      fakeApi,
      {
        translationService: ts,
        userService: { getLocale: vi.fn(async () => 'fa') } as never,
        adminIds: [111, 222],
        reportGroupService,
      },
      {
        receiptId: 'rec_test_1',
        telegramId: 999001,
        amount: 150_000,
        photoFileId: 'AgAC_test_photo',
        mediaType: 'photo',
      }
    );

    // Direct admin DM notifications stay disabled
    expect(dmSendPhoto).not.toHaveBeenCalled();
    expect(dmSendMessage).not.toHaveBeenCalled();
    // Report Group receipt topic still receives the photo with approve/reject buttons
    expect(sendPhoto).toHaveBeenCalledWith(
      '-100555666777',
      'AgAC_test_photo',
      expect.objectContaining({ message_thread_id: 42 })
    );
  });

  it('exposes Report Group, Tutorials, Audit Logs, and Purchase Gifts in Telegram Admin Hubs and renders all routes within 64-byte callback cap', async () => {
    registerAdminSettingsRoutes();
    registerAdminSalesRoutes();

    const ts = makeTranslationMock({
      report_group_enabled: 'true',
      report_group_chat_id: '-1001234567890',
    });
    const reportGroupService = new ReportGroupService(ts);
    let topicSeq = 50;
    reportGroupService.attachTransport({
      sendMessage: vi.fn(async () => ({ message_id: 1 })),
      createForumTopic: vi.fn(async (_c, name) => ({ message_thread_id: topicSeq++, name })),
      getChat: vi.fn(async () => ({ is_forum: true, type: 'supergroup' })),
    });
    const tutorialService = new TutorialService(ts);

    const renderedMarkups: unknown[] = [];
    const renderedTexts: string[] = [];
    const ctx = {
      from: { id: 12345, username: 'owner' },
      chat: { id: 12345, type: 'private' },
      session: { locale: 'fa' },
      answerCallbackQuery: vi.fn(async () => true),
      reply: vi.fn(async (text: string, opts?: { reply_markup?: unknown }) => {
        renderedTexts.push(text);
        renderedMarkups.push(opts?.reply_markup);
        return { message_id: 100 };
      }),
      api: {
        editMessageText: vi.fn(async (_c: number, _m: number, text: string) => {
          renderedTexts.push(text);
          return { message_id: 100 };
        }),
        sendMessage: vi.fn(async (_c: number, text: string, opts?: { reply_markup?: unknown }) => {
          renderedTexts.push(text);
          renderedMarkups.push(opts?.reply_markup);
          return { message_id: 100 };
        }),
      },
      services: {
        translationService: ts,
        reportGroupService,
        tutorialService,
        adminIds: [12345],
        isAdmin: () => true,
        userService: {
          recordAdminAction: vi.fn(async () => undefined),
          listGlobalAuditLogs: vi.fn(async () => ({
            logs: [
              {
                id: 'aud_1',
                actorTelegramId: 12345,
                action: 'admin_auto_create_report_topics',
                entityType: 'report_group',
                entityId: '-1001234567890',
                targetTelegramId: 555001,
                metadata: null,
                createdAt: new Date(),
              },
              {
                id: 'aud_2',
                actorTelegramId: 12345,
                action: 'admin_delete_panel_service',
                entityType: 'panel_service',
                entityId: 'svc_7',
                targetTelegramId: null,
                metadata: JSON.stringify({ serviceName: 'DE-Main', source: 'webapp' }),
                createdAt: new Date(),
                actorProfile: {
                  telegramId: 12345,
                  username: 'owner',
                  firstName: 'Owner',
                  lastName: null,
                },
              },
            ],
            total: 2,
            page: 1,
            totalPages: 1,
            availableActions: ['admin_auto_create_report_topics'],
            availableActors: [12345],
          })),
        },
        purchaseGiftService: {
          listGifts: vi.fn(async () => []),
        },
        referralFraudService: {
          countOpenFlags: vi.fn(async () => 0),
          listFlags: vi.fn(async () => ({
            items: [],
            total: 0,
            openCount: 0,
            page: 1,
            totalPages: 1,
          })),
        },
      },
    } as unknown as MenuContext;

    const settingsKb = buildAdminSettingsHubKeyboard(ctx);
    const settingsCallbacks = collectCallbackData(settingsKb);
    expect(settingsCallbacks).toContain('adm:rg:m');
    expect(settingsCallbacks).not.toContain('adm:cfg:bak');
    expect(settingsCallbacks).toContain('adm:tut:m');
    expect(settingsCallbacks).toContain('adm:aud:p:1');
    const rgButton = settingsKb.inline_keyboard
      .flat()
      .find((b) => 'callback_data' in b && b.callback_data === 'adm:rg:m');
    expect(rgButton?.text).toBe('📣 گروه گزارش و بکاپ');

    const salesCallbacks = collectCallbackData(buildAdminSalesHubKeyboard(ctx));
    expect(salesCallbacks).toContain('adm:pgft:m');

    for (const route of [
      'adm:rg:m',
      'adm:cfg:bak',
      'adm:rg:ping',
      'adm:rg:btg',
      'adm:rg:benv',
      'adm:rg:auto',
      'adm:rg:tp',
      'adm:tut:m',
      'adm:tut:ls:android',
      'adm:aud:p:1',
      'adm:aud:f:c_svc:1',
      'adm:pgft:m',
      'adm:rff:q:1',
    ]) {
      const handled = await dispatchAdminRoute(ctx, route);
      expect(handled).toBe(true);
    }

    // No "Aurora" string leaks or OS emojis into Telegram tutorials buttons/screens
    const allButtonLabels = renderedMarkups.flatMap((m) => {
      const kb = m as { inline_keyboard?: Array<Array<{ text?: string }>> } | undefined;
      return (kb?.inline_keyboard ?? []).flat().map((b) => b.text ?? '');
    });
    expect(allButtonLabels.some((lbl) => /aurora/i.test(lbl))).toBe(false);
    expect(renderedTexts.some((txt) => /aurora/i.test(txt))).toBe(false);
    const tutorialAdminRender = renderedTexts.find((txt) =>
      txt.includes('مدیریت آموزش اتصال دستگاه‌ها')
    );
    expect(tutorialAdminRender).toBeTruthy();
    expect(tutorialAdminRender).not.toMatch(/[🤖🍎🪟💻]/u);
    expect(tutorialAdminRender).toContain('— ۴/۴');
    expect(tutorialAdminRender).not.toContain('· ۴/۴');
    expect(allButtonLabels.some((lbl) => /[🤖🍎🪟💻]/u.test(lbl))).toBe(false);
    expect(allButtonLabels).toContain('اندروید: 🟢');
    expect(allButtonLabels).toContain('ویندوز: 🟢');

    // Telegram Global Audit Log renders admin_delete_panel_service cleanly without raw escaped underscores
    const auditRender = renderedTexts.find((txt) => txt.includes('لاگ ممیزی سراسری'));
    expect(auditRender).toBeTruthy();
    expect(auditRender).toContain('حذف سرویس از پنل');
    expect(auditRender).not.toContain('admin\\_delete\\_panel\\_service');

    // Auto-create in Telegram created all 6 Forum topics
    expect(Object.values(reportGroupService.getConfig().topics).every((id) => id !== null)).toBe(
      true
    );

    // Every emitted callback button strictly obeys Telegram's 64-byte callback_data limit
    for (const markup of renderedMarkups) {
      for (const cb of collectCallbackData(markup)) {
        expect(Buffer.byteLength(cb, 'utf8')).toBeLessThanOrEqual(64);
      }
    }
  });

  it('preserves VIP allowedGroupIds when toggling a bank card in Telegram Admin', async () => {
    registerAdminSettingsRoutes();
    const initialCardsJson = serializeBankCardsJson([
      {
        id: 'vip_card_1',
        cardNumber: '6037991122334455',
        cardHolder: 'VIP Holder',
        enabled: true,
        dailyCapToman: 50_000_000,
        bankName: 'ملی',
        allowedGroupIds: ['grp_vip_1', 'grp_reseller_2'],
      },
    ]);
    const ts = makeTranslationMock({ bank_cards_json: initialCardsJson });
    const ctx = {
      from: { id: 12345 },
      chat: { id: 12345, type: 'private' },
      session: { locale: 'fa' },
      answerCallbackQuery: vi.fn(async () => true),
      reply: vi.fn(async () => ({ message_id: 101 })),
      api: {
        editMessageText: vi.fn(async () => ({ message_id: 101 })),
        sendMessage: vi.fn(async () => ({ message_id: 101 })),
      },
      services: {
        translationService: ts,
        adminIds: [12345],
        isAdmin: () => true,
        userGroupService: { listGroups: vi.fn(async () => []) },
      },
    } as unknown as MenuContext;

    const handled = await dispatchAdminRoute(ctx, 'adm:bc:tg:vip_card_1');
    expect(handled).toBe(true);

    const saved = parseBankCardsJson(ts.getSetting('bank_cards_json', '[]'));
    expect(saved).toHaveLength(1);
    expect(saved[0]!.enabled).toBe(false);
    expect(saved[0]!.allowedGroupIds).toEqual(['grp_vip_1', 'grp_reseller_2']);
  });
});
