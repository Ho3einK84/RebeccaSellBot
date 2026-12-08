import { describe, expect, it, vi } from 'vitest';
import { InlineKeyboard } from 'grammy';
import {
  createDetachedTaskSnapshot,
  deliverDetachedScreen,
  launchDetachedTelegramTask,
  runOutsideTelegramContexts,
} from '../../src/telegram/detachedTasks.js';
import {
  bumpChatScreenRevision,
  cleanChatUiMiddleware,
  forwardConversationNavigation,
  getChatScreenRevision,
  isRegisteredDurablePushMessage,
  renderScreen,
  uiMessageTrackingTransformer,
  withUiMessageRole,
} from '../../src/telegram/ui.js';
import { runWithSessionContext } from '../../src/infra/sessionAdapter.js';
import {
  AdminAlertService,
  registerAdminAlertDeliveryWrapper,
} from '../../src/domain/services/AdminAlertService.js';
import { ConfigSuspendedByAdminError } from '../../src/domain/services/ConfigService.js';
import { AutomatedPaymentError } from '../../src/domain/services/AutomatedPaymentService.js';
import { PaymentOrderAlreadyCompletedError } from '../../src/domain/services/WalletService.js';
import { TranslationService } from '../../src/domain/services/TranslationService.js';
import { FA_TEXTS } from '../../src/domain/services/TranslationCatalog.fa.js';
import { EN_TEXTS } from '../../src/domain/services/TranslationCatalog.en.js';
import {
  buildSubscriptionActionKeyboard,
  registerSubscriptionRoutes,
} from '../../src/telegram/features/subscriptions/routes.js';
import { registerReceiptAdminRoutes } from '../../src/telegram/features/admin/receiptRoutes.js';
import { registerAdminUserRoutes } from '../../src/telegram/features/admin/userRoutes.js';
import { registerPromoAdminRoutes } from '../../src/telegram/features/admin/promoRoutes.js';
import { registerPackageSalesRoutes } from '../../src/telegram/admin/sales/packageRoutes.js';
import { registerDiscountSalesRoutes } from '../../src/telegram/admin/sales/discountRoutes.js';
import {
  localizeAutomatedPaymentError,
  registerAdminPaymentGatewayRoutes,
} from '../../src/telegram/admin/adminPaymentGatewayRoutes.js';
import { registerAdminHomeRoutes } from '../../src/telegram/admin/adminHome.js';
import { registerAdminQuickCommands } from '../../src/telegram/admin/adminCommands.js';
import {
  attachAdminRouter,
  clearRegisteredAdminRoutes,
  dispatchAdminRoute,
} from '../../src/telegram/admin/adminRouter.js';
import { registerAdminInputMiddleware } from '../../src/telegram/admin/adminInput.js';
import { pushAdminNav } from '../../src/telegram/admin/adminNav.js';
import { appendNamingToken } from '../../src/telegram/admin/settings/namingTemplateBuilder.js';
import { sendAdminForAppUnmatchedDepositAlert } from '../../src/telegram/features/admin/adminNotifications.js';
import { registerPaymentOrderRoutes } from '../../src/telegram/features/paymentOrderRoutes.js';
import { topupConversation } from '../../src/telegram/conversations/user/topupConversation.js';
import { buildUnifiedInsufficientBalanceScreen } from '../../src/telegram/checkoutRenderer.js';
import { validateTelegramMarkdown } from '../../src/telegram/rendering.js';
import type { ConversationContext, MenuContext, MyConversation } from '../../src/telegram/types.js';
import {
  createBotHarness,
  createMockServices,
  extractCallbackDataList,
} from './helpers/botHarness.js';

describe('v0.5.1 detachedTasks ALS isolation & screenRevision guard', () => {
  it('breaks uiTracking ALS inheritance inside launchDetachedTelegramTask and runOutsideTelegramContexts', async () => {
    const middleware = cleanChatUiMiddleware() as (
      ctx: MenuContext,
      next: () => Promise<unknown>
    ) => Promise<unknown>;
    const transformer = uiMessageTrackingTransformer();

    const session: { uiMessageIds?: number[]; artifactMessageIds?: number[] } = {
      uiMessageIds: [10],
    };
    const ctx = {
      chat: { id: 9001, type: 'private' },
      session,
      api: { deleteMessage: vi.fn().mockResolvedValue(true) },
    } as unknown as MenuContext;

    let detachedDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      detachedDone = resolve;
    });

    await runWithSessionContext(async () => {
      await middleware(ctx, async () => {
        const started = launchDetachedTelegramTask('test:als_isolation', async () => {
          // A plain sendMessage inside a detached task MUST NOT inherit the dead update's uiTracking store
          await transformer(
            (async () => ({ ok: true, result: { message_id: 777 } })) as never,
            'sendMessage',
            { chat_id: 9001, text: 'detached output' } as never
          );
          detachedDone();
        });
        expect(started).toBe(true);
      });
    });

    await donePromise;
    expect(session.uiMessageIds ?? []).not.toContain(777);

    // Direct runOutsideTelegramContexts also exits uiTracking
    const directResult = await withUiMessageRole('screen', async () =>
      runOutsideTelegramContexts(async () => {
        const res = await transformer(
          (async () => ({ ok: true, result: { message_id: 778 } })) as never,
          'sendMessage',
          { chat_id: 9001, text: 'outside' } as never
        );
        return res;
      })
    );
    expect(directResult).toBeDefined();
    expect(session.uiMessageIds ?? []).not.toContain(778);
  });

  it('guards screen delivery with screenRevision: edits when unchanged, sends durable notification card when user navigated away', async () => {
    const chatId = 9002;
    const rev1 = bumpChatScreenRevision(chatId);
    expect(getChatScreenRevision(chatId)).toBe(rev1);

    const api = {
      editMessageText: vi.fn().mockResolvedValue({ message_id: 50 }),
      sendMessage: vi.fn().mockResolvedValue({ message_id: 51 }),
    };

    // Case 1: user stayed on same screen -> edits in place
    const outcomeStay = await deliverDetachedScreen(
      api,
      chatId,
      50,
      'Completed in place',
      new InlineKeyboard().text('Back', 'nav:main'),
      { expectedRevision: rev1 }
    );
    expect(outcomeStay).toBe('edited');
    expect(api.editMessageText).toHaveBeenCalledOnce();
    expect(api.sendMessage).not.toHaveBeenCalled();

    // Case 2: user navigated away to another screen -> revision advances -> NEVER overwrite active screen
    bumpChatScreenRevision(chatId);
    api.editMessageText.mockClear();
    api.sendMessage.mockClear();

    const outcomeNavigated = await deliverDetachedScreen(
      api,
      chatId,
      50,
      'Completed as notification',
      new InlineKeyboard().text('Back', 'nav:main'),
      { expectedRevision: rev1 }
    );
    expect(outcomeNavigated).toBe('notified');
    expect(api.editMessageText).not.toHaveBeenCalled();
    expect(api.sendMessage).toHaveBeenCalledWith(
      chatId,
      'Completed as notification',
      expect.objectContaining({ parse_mode: 'Markdown' })
    );
    expect(isRegisteredDurablePushMessage(chatId, 51)).toBe(true);
  });

  it('captures frozen immutable snapshots without retaining live ctx or session', () => {
    const liveCtx = {
      chat: { id: 9003, type: 'private' },
      callbackQuery: { message: { message_id: 400 } },
      userLocale: 'en',
      session: { uiMessageIds: [400] },
      services: createMockServices(),
    } as unknown as MenuContext;

    const snapshot = createDetachedTaskSnapshot(liveCtx);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.renderCtx)).toBe(true);
    expect(snapshot.chatId).toBe(9003);
    expect(snapshot.messageId).toBe(400);
    expect(snapshot.locale).toBe('en');
    expect((snapshot.renderCtx as unknown as { session?: unknown }).session).toBeUndefined();
  });
});

describe('v0.5.1 Stateless Clean-Chat push preservation, AdminAlertService & Markdown safety', () => {
  it('never edits or deletes untracked post-restart push messages when clicking a button on them', async () => {
    const services = createMockServices({
      translationService: new TranslationService(),
    });
    const harness = createBotHarness({ services });
    harness.bot.callbackQuery('nav:shop', async (ctx) => {
      await ctx.answerCallbackQuery();
      await renderScreen(ctx, '🛍 *Shop Screen*', {
        reply_markup: new InlineKeyboard().text('Home', 'nav:main'),
      });
    });

    // Simulate a user who previously had screen 10, then bot restarted and an untracked
    // push receipt (message 555) is clicked (NOT in uiMessageIds, NOT in durablePushMessageKeys)
    harness.setSession(700, { uiMessageIds: [10] });
    await harness.sendCallback('nav:shop', {
      userId: 700,
      messageId: 555,
      untrackedMessage: true,
    });

    expect(harness.callsFor('editMessageText')).toHaveLength(0);
    expect(harness.callsFor('sendMessage')).toHaveLength(1);
    const deletedIds = harness.callsFor('deleteMessage').map((c) => c.payload.message_id);
    expect(deletedIds).toContain(10);
    expect(deletedIds).not.toContain(555);
  });

  it('routes AdminAlertService deliveries through registered notification wrapper and escapes inline code', async () => {
    const transformer = uiMessageTrackingTransformer();
    const sentTexts: string[] = [];
    const alertService = new AdminAlertService({ cooldownMs: 0, workerFailureThreshold: 1 });
    alertService.attachDelivery({
      getAdminIds: () => [901],
      getAdminLocale: async () => 'en',
      sendMessage: async (adminId, text) => {
        sentTexts.push(text);
        await transformer(
          (async () => ({ ok: true, result: { message_id: 888 } })) as never,
          'sendMessage',
          { chat_id: adminId, text } as never
        );
      },
    });

    registerAdminAlertDeliveryWrapper((_adminId, fn) => withUiMessageRole('notification', fn));
    try {
      await alertService.observeWorkerEvent({
        name: 'bad`job_name',
        status: 'error',
        durationMs: 12,
        error: new Error('boom'),
      });
      expect(sentTexts).toHaveLength(1);
      expect(validateTelegramMarkdown(sentTexts[0]!).valid).toBe(true);
      expect(isRegisteredDurablePushMessage(901, 888)).toBe(true);
    } finally {
      registerAdminAlertDeliveryWrapper(null);
    }
  });

  it('escapes backticks in dynamic fields inside adminNotifications.ts (ForApp unmatched SMS alert)', async () => {
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 912 });
    const ts = new TranslationService();
    await sendAdminForAppUnmatchedDepositAlert(
      { sendMessage } as never,
      {
        adminIds: [1],
        translationService: ts,
        userService: { getLocale: vi.fn().mockResolvedValue('fa') } as never,
      },
      {
        depositId: 'dep_`evil`_123',
        amountRial: 500_000,
        amountToman: 50_000,
        bank: 'ملت_تست',
        sender: 'BANK`SMS_SENDER`99',
        relatedOrderId: 'po_`bad`_77',
      }
    );

    expect(sendMessage).toHaveBeenCalledOnce();
    const sentText = String(sendMessage.mock.calls[0]?.[1]);
    expect(validateTelegramMarkdown(sentText).valid).toBe(true);
    expect(isRegisteredDurablePushMessage(1, 912)).toBe(true);
  });

  it('forwards push CTA buttons (subs:page, config:view, sub:detail, renew:open, porder:*, topup:direct) out of active conversations', async () => {
    for (const cb of [
      'subs:page:1',
      'config:view:cfg_1',
      'sub:detail:cfg_1',
      'renew:open:cfg_1',
      'porder:check:po_1',
      'porder:manual:po_1',
      'topup:direct',
    ]) {
      const halt = vi.fn().mockResolvedValue(undefined);
      await forwardConversationNavigation(
        { halt } as unknown as MyConversation,
        { callbackQuery: { data: cb } } as unknown as ConversationContext
      );
      expect(halt, `expected ${cb} to halt active conversation`).toHaveBeenCalledWith({
        next: true,
      });
    }
  });
});

describe('v0.5.1 Subscriptions: sub:detail alias, expired disable guard, custom auto-renew label, suspension actor', () => {
  it('hides bogus [⏸ Disable] button on expired/depleted configs while keeping it on active/disabled/on_hold', () => {
    const ctx = {
      services: { translationService: new TranslationService() },
      userLocale: 'en',
    } as unknown as MenuContext;

    const expiredCbs = extractCallbackDataList(
      buildSubscriptionActionKeyboard(ctx, 'cfg_1', 'expired', false, true)
    );
    expect(expiredCbs.some((cb) => cb.startsWith('config:set:'))).toBe(false);
    expect(expiredCbs).toContain('config:revoke_prompt:cfg_1');

    const depletedCbs = extractCallbackDataList(
      buildSubscriptionActionKeyboard(ctx, 'cfg_1', 'depleted', false, true)
    );
    expect(depletedCbs.some((cb) => cb.startsWith('config:set:'))).toBe(false);

    const activeCbs = extractCallbackDataList(
      buildSubscriptionActionKeyboard(ctx, 'cfg_1', 'active', false, true)
    );
    expect(activeCbs).toContain('config:set:off:cfg_1');

    const disabledCbs = extractCallbackDataList(
      buildSubscriptionActionKeyboard(ctx, 'cfg_1', 'disabled', false, true)
    );
    expect(disabledCbs).toContain('config:set:on:cfg_1');
  });

  it('supports legacy sub:detail:<id> callback alias and displays custom_50gb_30d auto-renew label cleanly', async () => {
    const ts = new TranslationService();
    const cfg = {
      id: 'cfg_legacy_1',
      telegramId: 42,
      panelId: 'p1',
      configUsername: 'usr_42_1',
      autoRenewEnabled: true,
      autoRenewPackageId: 'custom_50gb_30d',
      panelStatus: 'active',
      panelExpire: Math.floor(Date.now() / 1000) + 10 * 86400,
      createdAt: new Date(),
    };
    const services = createMockServices({
      pricingService: {
        // Even if getPackageById returns undefined for a custom ID, custom_50gb_30d must render cleanly
        getPackageById: vi.fn(() => undefined),
        getPackages: vi.fn(() => []),
      },
      configService: {
        getOwnedConfigById: vi.fn().mockResolvedValue(cfg),
        getRemoteConfigDetail: vi.fn().mockResolvedValue({
          username: 'usr_42_1',
          status: 'active',
          used_traffic: 0,
          data_limit: 50 * 1024 ** 3,
          expire: cfg.panelExpire,
          subscription_url: 'https://sub.example.test/usr_42_1',
        }),
      },
    });
    services.translationService = ts;
    const harness = createBotHarness({ services, defaultLocale: 'fa' });
    registerSubscriptionRoutes(harness.bot);

    await harness.sendCallback('sub:detail:cfg_legacy_1', { userId: 42 });
    const detailText = String(harness.callsFor('editMessageText').at(-1)?.payload.text ?? '');
    expect(detailText).toContain('usr_42_1');
    expect(detailText).not.toContain(FA_TEXTS.auto_renew_package_unavailable);
    expect(detailText).toContain('۵۰');
    expect(detailText).toContain('۳۰');
    expect(validateTelegramMarkdown(detailText).valid).toBe(true);
  });

  it('passes actor: user on config:set:on:* and shows clear localized error on ConfigSuspendedByAdminError', async () => {
    const ts = new TranslationService();
    const enableConfig = vi
      .fn()
      .mockRejectedValueOnce(new ConfigSuspendedByAdminError('admin'))
      .mockRejectedValueOnce(new ConfigSuspendedByAdminError('void_receipt'))
      .mockRejectedValueOnce(new ConfigSuspendedByAdminError('negative_balance'));

    const cfg = {
      id: 'cfg_susp_1',
      telegramId: 42,
      panelId: 'p1',
      configUsername: 'usr_susp_1',
      panelStatus: 'disabled',
      createdAt: new Date(),
    };
    const services = createMockServices({
      configService: {
        getOwnedConfigById: vi.fn().mockResolvedValue(cfg),
        enableConfig,
      },
    });
    services.translationService = ts;
    const harness = createBotHarness({ services, defaultLocale: 'fa' });
    registerSubscriptionRoutes(harness.bot);

    await harness.sendCallback('config:set:on:cfg_susp_1', { userId: 42 });
    expect(enableConfig).toHaveBeenCalledWith('usr_susp_1', 'p1', { actor: 'user' });
    const errText = String(harness.callsFor('editMessageText').at(-1)?.payload.text ?? '');
    expect(errText).toContain(FA_TEXTS.config_enable_suspended_by_admin);
    expect(validateTelegramMarkdown(errText).valid).toBe(true);

    // Also test void_receipt and negative_balance reasons with distinct users (avoiding 3s cooldown)
    const servicesEn = createMockServices({
      configService: {
        getOwnedConfigById: vi.fn().mockResolvedValue({ ...cfg, telegramId: 43 }),
        enableConfig,
      },
    });
    servicesEn.translationService = ts;
    const harnessEn = createBotHarness({ services: servicesEn, defaultLocale: 'en' });
    registerSubscriptionRoutes(harnessEn.bot);
    await harnessEn.sendCallback('config:set:on:cfg_susp_1', { userId: 43 });
    expect(String(harnessEn.callsFor('editMessageText').at(-1)?.payload.text ?? '')).toContain(
      EN_TEXTS.config_enable_suspended_void_receipt
    );

    const servicesNeg = createMockServices({
      configService: {
        getOwnedConfigById: vi.fn().mockResolvedValue({ ...cfg, telegramId: 44 }),
        enableConfig,
      },
    });
    servicesNeg.translationService = ts;
    const harnessNeg = createBotHarness({ services: servicesNeg, defaultLocale: 'en' });
    registerSubscriptionRoutes(harnessNeg.bot);
    await harnessNeg.sendCallback('config:set:on:cfg_susp_1', { userId: 44 });
    expect(String(harnessNeg.callsFor('editMessageText').at(-1)?.payload.text ?? '')).toContain(
      EN_TEXTS.config_enable_suspended_negative_balance
    );
  });
});

describe('v0.5.1 Admin routes: 64B callback tokens, receipt back stack, nav reset, naming dedup, ForApp errors, gift_gb & balance deduct', () => {
  it('enforces <= 64-byte UTF-8 callbacks on packageRoutes & discountRoutes with long (>36 char) and Persian IDs via i{idx}', async () => {
    clearRegisteredAdminRoutes();
    const longPkgId = 'pkg_very_long_legacy_identifier_exceeding_36_characters_9999';
    const longDiscId = 'disc_فروش_ویژه_خیلی_طولانی_بیش_از_سی_و_شش_کاراکتر_9999';
    let storedPackages = [
      {
        id: longPkgId,
        name: 'VIP Long Plan',
        gbAmount: 100,
        durationDays: 30,
        price: 250_000,
        enabled: true,
      },
    ];
    const discounts = [
      {
        id: longDiscId,
        title: 'Flash 20%',
        scope: 'all' as const,
        targetId: null,
        discountType: 'percent' as const,
        value: 20,
        maxDiscountAmount: 50_000,
        startsAt: new Date(),
        expiresAt: null,
        active: true,
      },
    ];
    const toggleDiscount = vi.fn(async () => ({ ...discounts[0]!, active: false }));
    const ts = new TranslationService();
    vi.spyOn(ts, 'getSetting').mockImplementation((key: string, def = '') =>
      key === 'packages_json' ? JSON.stringify(storedPackages) : def
    );
    vi.spyOn(ts, 'updateSetting').mockImplementation(async (key: string, val: string) => {
      if (key === 'packages_json') storedPackages = JSON.parse(val);
    });

    const services = createMockServices({
      adminIds: [1],
      isAdmin: (id) => id === 1,
      catalogDiscountService: {
        listDiscounts: vi.fn().mockResolvedValue(discounts),
        getDiscountById: vi.fn(async (id: string) => discounts.find((d) => d.id === id) ?? null),
        toggleDiscount,
      },
    });
    services.translationService = ts;

    const harness = createBotHarness({ services });
    registerPackageSalesRoutes();
    registerDiscountSalesRoutes();
    attachAdminRouter(harness.bot);

    // Packages list -> detail -> edit price -> verify every single callback <= 64 bytes
    await harness.sendCallback('adm:pkg:p:1', { userId: 1 });
    const pkgListCbs = extractCallbackDataList(
      harness.callsFor('editMessageText').at(-1)?.payload.reply_markup
    );
    expect(pkgListCbs).toContain('adm:pkg:v:i0');
    expect(pkgListCbs.every((cb) => Buffer.byteLength(cb, 'utf8') <= 64)).toBe(true);

    await harness.sendCallback('adm:pkg:v:i0', { userId: 1 });
    const pkgDetailCbs = extractCallbackDataList(
      harness.callsFor('editMessageText').at(-1)?.payload.reply_markup
    );
    expect(pkgDetailCbs).toContain('adm:pkg:ed:price:i0');
    expect(pkgDetailCbs).toContain('adm:pkg:del:i0');
    expect(pkgDetailCbs.every((cb) => Buffer.byteLength(cb, 'utf8') <= 64)).toBe(true);

    // Clone produces a new package ID capped at <= 36 chars
    await harness.sendCallback('adm:pkg:cl:i0', { userId: 1 });
    expect(storedPackages).toHaveLength(2);
    expect(storedPackages[1]!.id.length).toBeLessThanOrEqual(36);

    // Discounts list -> detail -> toggle via i0 -> verify <= 64 bytes
    await harness.sendCallback('adm:dsc:p:1', { userId: 1 });
    const dscListCbs = extractCallbackDataList(
      harness.callsFor('editMessageText').at(-1)?.payload.reply_markup
    );
    expect(dscListCbs).toContain('adm:dsc:v:i0');
    expect(dscListCbs.every((cb) => Buffer.byteLength(cb, 'utf8') <= 64)).toBe(true);

    await harness.sendCallback('adm:dsc:v:i0', { userId: 1 });
    const dscDetailCbs = extractCallbackDataList(
      harness.callsFor('editMessageText').at(-1)?.payload.reply_markup
    );
    expect(dscDetailCbs).toContain('adm:dsc:ed:title:i0');
    expect(dscDetailCbs).toContain('adm:dsc:tg:i0');
    expect(dscDetailCbs.every((cb) => Buffer.byteLength(cb, 'utf8') <= 64)).toBe(true);

    await harness.sendCallback('adm:dsc:tg:i0', { userId: 1 });
    expect(toggleDiscount).toHaveBeenCalledWith(longDiscId);
  });

  it('prevents showApprovedReceiptDetail infinite back self-loop and resets adminNavStack on admin roots & /u', async () => {
    clearRegisteredAdminRoutes();
    const ts = new TranslationService();
    const receipt = {
      id: 'rcpt_123456',
      telegramId: 555,
      amount: 100_000,
      status: 'approved',
      createdAt: new Date(),
    };
    const services = createMockServices({
      adminIds: [1],
      isAdmin: (id) => id === 1,
      walletService: {
        getTopupById: vi.fn().mockResolvedValue(receipt),
      },
      userService: {
        listReceiptsForUser: vi
          .fn()
          .mockResolvedValue({ receipts: [receipt], total: 1, page: 1, totalPages: 1 }),
        findProfile: vi.fn().mockResolvedValue({
          telegramId: 555,
          username: 'alice',
          firstName: 'Alice',
          balance: 100_000,
          reservedBalance: 0,
          totalSpend: 0,
          transactionCount: 1,
          hasUsedTrial: false,
          referralCode: 'REF555',
          referredUserCount: 0,
          referralBonusEarned: 0,
          cashbackEarned: 0,
          isBanned: false,
          activeSubscriptionCount: 0,
          createdAt: new Date(),
        }),
        searchProfiles: vi.fn().mockResolvedValue([
          {
            telegramId: 555,
            username: 'alice',
            firstName: 'Alice',
            balance: 100_000,
            reservedBalance: 0,
            totalSpend: 0,
            transactionCount: 1,
            hasUsedTrial: false,
            referralCode: 'REF555',
            referredUserCount: 0,
            referralBonusEarned: 0,
            cashbackEarned: 0,
            isBanned: false,
            activeSubscriptionCount: 0,
            createdAt: new Date(),
          },
        ]),
      },
    });
    services.translationService = ts;
    const harness = createBotHarness({ services });
    registerAdminHomeRoutes();
    registerAdminUserRoutes(harness.bot);
    registerReceiptAdminRoutes(harness.bot);
    registerAdminQuickCommands(harness.bot, harness.services);
    attachAdminRouter(harness.bot);

    // Coming from user receipts report (adm:usr:rep:receipts:555:1) -> open approved receipt -> Back MUST pop adm:usr:* (NOT self!)
    harness.setSession(1, { uiMessageIds: [100], adminNavStack: ['adm:usr:rep:receipts:555:1'] });
    await harness.sendCallback('adm:rcpt:va:rcpt_123456:1', { userId: 1, messageId: 100 });
    expect(harness.getSession(1)?.adminNavStack).toEqual(['adm:usr:rep:receipts:555:1']);
    const receiptCbs = extractCallbackDataList(
      harness.callsFor('editMessageText').at(-1)?.payload.reply_markup
    );
    expect(receiptCbs).toContain('adm:back');

    // Tapping adm:back returns to user receipts (not back into rcpt_123456)
    await harness.sendCallback('adm:back', { userId: 1, messageId: 100 });
    expect(harness.getSession(1)?.adminNavStack).toContain('adm:usr:rep:receipts:555:1');

    // Navigating to an admin root hub clears adminNavStack AND stale adminPanelAction
    const session = harness.getSession(1)!;
    pushAdminNav(session, 'adm:rcpt:va:rcpt_123456:1');
    session.adminPanelAction = 'await_api_key';
    await harness.sendCallback('adm:sales', { userId: 1, messageId: 100 });
    expect(harness.getSession(1)?.adminNavStack).toBeUndefined();
    expect(harness.getSession(1)?.adminPanelAction).toBeUndefined();

    // Entering /u also clears adminNavStack and adminPanelAction
    const s2 = harness.getSession(1)!;
    pushAdminNav(s2, 'adm:rcpt:va:rcpt_123456:1');
    s2.adminPanelAction = 'await_api_key';
    await harness.sendText('/u 555', { userId: 1 });
    expect(harness.getSession(1)?.adminNavStack).toBeUndefined();
    expect(harness.getSession(1)?.adminPanelAction).toBeUndefined();
  });

  it('prevents consecutive duplicate & repeated unique tokens in namingTemplateBuilder', () => {
    expect(appendNamingToken('{prefix}_{counter}', '{counter}', '_')).toEqual({
      template: '{prefix}_{counter}',
      exceededMaxLength: false,
      duplicateToken: true,
    });
    expect(appendNamingToken('{prefix}_{counter}_{random4}', '{counter}', '_')).toEqual({
      template: '{prefix}_{counter}_{random4}',
      exceededMaxLength: false,
      duplicateToken: true,
    });
    expect(appendNamingToken('{prefix}', '{prefix}', '_')).toEqual({
      template: '{prefix}',
      exceededMaxLength: false,
      duplicateToken: true,
    });
    expect(appendNamingToken('{prefix}_{random4}', '{random4}', '_')).toEqual({
      template: '{prefix}_{random4}',
      exceededMaxLength: false,
      duplicateToken: true,
    });
    expect(appendNamingToken('{prefix}_{counter}', '{random4}', '_')).toEqual({
      template: '{prefix}_{counter}_{random4}',
      exceededMaxLength: false,
    });
  });

  it('localizes AutomatedPaymentError codes without raw underscores and cleans up linked invoice messages on manual match', async () => {
    clearRegisteredAdminRoutes();
    const ts = new TranslationService();
    const ctxFa = {
      services: { translationService: ts },
      userLocale: 'fa',
    } as unknown as MenuContext;
    const localized = localizeAutomatedPaymentError(ctxFa, 'RECEIPT_ALREADY_APPROVED');
    expect(localized).toBe(FA_TEXTS.admin_forapp_err_already_credited);
    expect(localized).not.toContain('RECEIPT_ALREADY_APPROVED');
    expect(validateTelegramMarkdown(localized).valid).toBe(true);

    const deleteMessage = vi.fn().mockResolvedValue(true);
    const sendMessage = vi.fn().mockResolvedValue({ message_id: 950 });
    const manualMatchForAppDeposit = vi
      .fn()
      .mockRejectedValueOnce(new AutomatedPaymentError('DEPOSIT_NOT_UNMATCHED'))
      .mockResolvedValueOnce({
        deposit: { id: 'dep_1' },
        telegramId: 800,
        userId: 800,
        creditedAmount: 50_000,
        balanceAfter: 120_000,
        walletTransactionId: 'tx_1',
        relatedOrderId: 'po_800',
        relatedOrder: { id: 'po_800', metadata: JSON.stringify({ telegramMessageIds: [301] }) },
        invoiceMessageIds: [301, 302],
        invoiceMessageId: 301,
        supersededReceiptIds: [],
      });

    const services = createMockServices({
      adminIds: [1],
      isAdmin: (id) => id === 1,
      botApi: { deleteMessage, sendMessage } as never,
      userService: {
        findProfile: vi.fn().mockResolvedValue({ telegramId: 800 }),
        getLocale: vi.fn().mockResolvedValue('fa'),
      },
      automatedPaymentService: {
        listForAppDeposits: vi
          .fn()
          .mockResolvedValue({ items: [], total: 0, page: 1, totalPages: 1 }),
        manualMatchForAppDeposit,
      },
    });
    services.translationService = ts;
    const harness = createBotHarness({ services });
    registerAdminInputMiddleware(harness.bot, dispatchAdminRoute);
    registerAdminPaymentGatewayRoutes();
    attachAdminRouter(harness.bot);

    // 1. Error case: shows localized warning notice (NOT raw DEPOSIT_NOT_UNMATCHED)
    harness.setSession(1, {
      uiMessageIds: [100],
      adminInput: {
        kind: 'pg_fad_match',
        payload: { depositId: 'dep_1' },
        returnRoute: 'adm:pg:fad:1',
        createdAt: Date.now(),
      },
    });
    await harness.sendText('800', { userId: 1 });
    const confirmToken1 = harness.getSession(1).adminTargetConfirm?.token;
    expect(confirmToken1).toBeTruthy();
    await harness.sendCallback(`adm:pg:fad_cfmt:${confirmToken1}`, { userId: 1 });
    const errNotice = String(
      harness.callsFor('editMessageText').at(-1)?.payload.text ??
        harness.callsFor('sendMessage').at(-1)?.payload.text ??
        ''
    );
    expect(errNotice).toContain(FA_TEXTS.admin_forapp_err_deposit_not_unmatched);
    expect(errNotice).not.toContain('DEPOSIT_NOT_UNMATCHED');

    // 2. Success case: deletes pending invoice messages 301 & 302 and notifies user
    harness.setSession(1, {
      uiMessageIds: [100],
      adminInput: {
        kind: 'pg_fad_match',
        payload: { depositId: 'dep_1' },
        returnRoute: 'adm:pg:fad:1',
        createdAt: Date.now(),
      },
    });
    await harness.sendText('800', { userId: 1 });
    const confirmToken2 = harness.getSession(1).adminTargetConfirm?.token;
    expect(confirmToken2).toBeTruthy();
    await harness.sendCallback(`adm:pg:fad_cfmt:${confirmToken2}`, { userId: 1 });
    expect(deleteMessage).toHaveBeenCalledWith(800, 301);
    expect(deleteMessage).toHaveBeenCalledWith(800, 302);
    expect(sendMessage).toHaveBeenCalledOnce();
  });

  it('caps gift_gb promo value at 10,000 (with Persian digits) and previews negative balance accurately on admin deduct', async () => {
    clearRegisteredAdminRoutes();
    const ts = new TranslationService();
    const createPromoCode = vi.fn().mockResolvedValue(undefined);
    const promo = {
      id: '11111111-2222-3333-4444-555555555555',
      code: 'GIFTGB',
      type: 'gift_gb',
      value: 10,
      maxUses: 100,
      currentUses: 0,
      maxUsesPerUser: 1,
      minPurchaseAmount: 0,
      maxDiscountAmount: null,
      firstPurchaseOnly: false,
      expiresAt: null,
      active: true,
    };
    const services = createMockServices({
      adminIds: [1],
      isAdmin: (id) => id === 1,
      promoService: {
        getPromoCodeById: vi.fn().mockResolvedValue(promo),
        createPromoCode,
      },
      userService: {
        findProfile: vi.fn().mockResolvedValue({
          telegramId: 777,
          firstName: 'Vip',
          balance: 20_000,
          reservedBalance: 0,
          isBanned: false,
          activeSubscriptionCount: 0,
          createdAt: new Date(),
        }),
      },
    });
    services.translationService = ts;

    const harness = createBotHarness({ services });
    registerAdminInputMiddleware(harness.bot, dispatchAdminRoute);
    registerPromoAdminRoutes(harness.bot);
    registerAdminUserRoutes(harness.bot);
    attachAdminRouter(harness.bot);

    // gift_gb > 10,000 (using Persian digits ۱۰٬۰۰۱) is rejected with retry
    harness.setSession(1, {
      uiMessageIds: [100],
      adminInput: {
        kind: 'prm:edit_field',
        payload: { id: promo.id, field: 'val' },
        returnRoute: `adm:prm:edit:${promo.id}`,
        createdAt: Date.now(),
      },
    });
    await harness.sendText('۱۰۰۰۱', { userId: 1 });
    expect(createPromoCode).not.toHaveBeenCalled();

    // gift_gb = 10,000 (using Persian digits ۱۰۰۰۰) succeeds
    await harness.sendText('۱۰۰۰۰', { userId: 1 });
    expect(createPromoCode).toHaveBeenCalledWith(expect.objectContaining({ value: 10_000 }));

    // Admin balance deduct preview: 20,000 - 50,000 = -30,000 (NOT clamped to 0!)
    harness.setSession(1, { uiMessageIds: [100] });
    await harness.sendCallback('adm:usr:balp:777:deduct:50000', { userId: 1, messageId: 100 });
    const previewText = String(harness.callsFor('editMessageText').at(-1)?.payload.text ?? '');
    expect(previewText).toMatch(/[−-]۳۰٬۰۰۰|−30,000|-30,000/u);
  });
});

describe('v0.5.1 Payments wiring, negative-balance shortfall & FA/EN catalog parity', () => {
  it('shows friendly already-auto-credited notice on porder:manual if order completed concurrently, and passes paymentOrderId in topupConversation', async () => {
    const ts = new TranslationService();
    const automatedPaymentService = {
      getOrderByIdForUser: vi.fn().mockResolvedValue({
        id: 'po_already_done',
        telegramId: 55,
        provider: 'forapp_card',
        status: 'completed',
      }),
    };
    const services = createMockServices({
      automatedPaymentService,
    });
    services.translationService = ts;
    const harness = createBotHarness({ services, defaultLocale: 'fa' });
    registerPaymentOrderRoutes(harness.bot, harness.services);

    await harness.sendCallback('porder:manual:po_already_done', { userId: 55 });
    const answerCall = harness.callsFor('answerCallbackQuery').at(-1)?.payload;
    expect(answerCall?.text).toBe(FA_TEXTS.topup_order_already_auto_credited);

    // topupConversation manual fallback forwards manualFallback.orderId as paymentOrderId
    // and handles PaymentOrderAlreadyCompletedError with friendly auto-credited screen
    const submitTopupReceiptDetailed = vi
      .fn()
      .mockRejectedValue(new PaymentOrderAlreadyCompletedError('po_race_1', 75_000));
    const reply = vi.fn().mockResolvedValue({ message_id: 201 });
    const convServices = createMockServices({
      walletService: {
        getPendingReceiptForUser: vi.fn().mockResolvedValue(null),
        submitTopupReceiptDetailed,
      },
      paymentService: {
        selectCardForTopupWithDailyCaps: vi.fn().mockResolvedValue({
          id: 'card_1',
          cardNumber: '6037991122334455',
          cardHolder: 'Test',
          bankName: 'ملی',
        }),
      },
    });
    convServices.translationService = ts;
    const sessionData: Record<string, unknown> = {
      manualFallbackOrder: {
        orderId: 'po_race_1',
        amount: 75_000,
        cardId: 'card_1',
        cardNumber: '6037991122334455',
        cardHolder: 'Test',
        bankName: 'ملی',
        createdAt: Date.now(),
      },
    };
    const ctx = {
      from: { id: 55 },
      chat: { id: 55, type: 'private' },
      userLocale: 'fa',
      services: convServices,
      api: { deleteMessage: vi.fn().mockResolvedValue(true) },
      reply,
      replyWithPhoto: vi.fn().mockResolvedValue({ message_id: 202 }),
      answerCallbackQuery: vi.fn().mockResolvedValue(true),
    } as unknown as ConversationContext;

    let waitCall = 0;
    const conversation = {
      external: vi.fn(async (fn: (outsideCtx: unknown) => unknown) =>
        fn({
          from: { id: 55 },
          chat: { id: 55 },
          session: sessionData,
          services: convServices,
          api: ctx.api,
        })
      ),
      wait: vi.fn(async () => {
        waitCall++;
        if (waitCall === 1) {
          return {
            from: { id: 55 },
            chat: { id: 55, type: 'private' },
            message: {
              message_id: 301,
              photo: [{ file_id: 'file_1', file_unique_id: 'uniq_1' }],
            },
            api: ctx.api,
            services: convServices,
          };
        }
        return {
          from: { id: 55 },
          chat: { id: 55, type: 'private' },
          callbackQuery: { data: 'topup:confirm' },
          answerCallbackQuery: vi.fn().mockResolvedValue(true),
          services: convServices,
        };
      }),
    } as unknown as MyConversation;

    await topupConversation(conversation, ctx);

    expect(submitTopupReceiptDetailed).toHaveBeenCalledWith(
      expect.objectContaining({
        telegramId: 55,
        amount: 75_000,
        paymentOrderId: 'po_race_1',
      })
    );
    const lastReplyText = String(reply.mock.calls.at(-1)?.[0] ?? '');
    expect(lastReplyText).toContain(FA_TEXTS.topup_order_already_auto_credited);
  });

  it('computes exact negative-balance purchase shortfall via computePurchaseShortfall without clamping debt to 0', () => {
    const ctx = {
      services: { translationService: new TranslationService() },
      userLocale: 'en',
    } as unknown as ConversationContext;

    const screen = buildUnifiedInsufficientBalanceScreen(ctx, {
      packagePrice: 100_000,
      balance: -50_000,
      creditLimit: 0,
    });
    expect(screen).toContain('150,000');
    expect(validateTelegramMarkdown(screen).valid).toBe(true);
  });

  it('maintains 100% FA/EN key parity across TranslationCatalog.fa.ts and TranslationCatalog.en.ts', () => {
    const faKeys = Object.keys(FA_TEXTS).sort();
    const enKeys = Object.keys(EN_TEXTS).sort();
    expect(faKeys).toEqual(enKeys);
  });
});
