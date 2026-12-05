import { describe, expect, it, vi } from 'vitest';
import { InlineKeyboard } from 'grammy';
import {
  cleanChatUiMiddleware,
  forwardConversationNavigation,
  promptInConversation,
  registerDurablePushMessage,
  registerEphemeralUiMessage,
  renderScreen,
  waitForCallbackInput,
  withUiMessageRole,
} from '../../src/telegram/ui.js';
import {
  mainMenu,
  renderHomeDashboard,
  shopMenu,
  walletMenu,
} from '../../src/telegram/keyboards/mainMenu.js';
import { topupConversation } from '../../src/telegram/conversations/user/topupConversation.js';
import {
  autoRenewCustomConversation,
  editConfigLabelConversation,
  transferBalanceConversation,
  transferConfigConversation,
} from '../../src/telegram/conversations/userConversations.js';
import { registerBaseRoutes } from '../../src/telegram/features/baseRoutes.js';
import { registerCoreRoutes } from '../../src/telegram/features/coreRoutes.js';
import { registerPaymentOrderRoutes } from '../../src/telegram/features/paymentOrderRoutes.js';
import { registerSubscriptionRoutes } from '../../src/telegram/features/subscriptions/routes.js';
import {
  dismissPendingPhoneKeyboardIfActive,
  startPhoneVerificationPrompt,
} from '../../src/telegram/features/phoneVerification.js';
import type { ConversationContext, MyConversation } from '../../src/telegram/types.js';
import {
  createBotHarness,
  createMockServices,
  extractCallbackDataList,
} from './helpers/botHarness.js';
import { createConversationHarness } from './helpers/conversationHarness.js';

describe('Clean-Chat UI Regression Suite (Single-Screen Guarantee)', () => {
  it('deletes the amount prompt when ForApp invoice is created via preset click', async () => {
    const createForAppOrder = vi.fn().mockResolvedValue({
      id: 'ord_fa_1',
      provider: 'forapp',
      status: 'pending',
      amount: 100_000,
      payableAmount: 100_000,
      payableAmountRial: 1_000_123,
      cardNumber: '6037997900000000',
      cardHolder: 'Test Holder',
      bankName: 'Melli',
      expiresAt: new Date(Date.now() + 15 * 60_000),
      createdAt: new Date(),
    });
    const services = createMockServices({
      paymentService: {
        selectCardForTopupWithDailyCaps: vi.fn().mockResolvedValue({
          id: 'card_1',
          cardNumber: '6037997900000000',
          cardHolder: 'Test Holder',
          bankName: 'Melli',
          enabled: true,
        }),
        getActiveBankCards: vi.fn(() => [
          {
            id: 'card_1',
            cardNumber: '6037997900000000',
            cardHolder: 'Test Holder',
            bankName: 'Melli',
            enabled: true,
          },
        ]),
      },
      automatedPaymentService: {
        isForAppEnabled: vi.fn(() => true),
        isNowPaymentsEnabled: vi.fn(() => false),
        createForAppOrder,
        attachTelegramMessageId: vi.fn().mockResolvedValue(undefined),
      },
    });
    const harness = createConversationHarness({
      services,
      defaultLocale: 'fa',
      conversations: [['topupConversation', topupConversation]],
    });
    harness.bot.command('topup', async (ctx) => {
      await ctx.conversation.enter('topupConversation');
    });

    await harness.sendText('/topup', { userId: 501 });
    const promptCalls = harness.callsFor('sendMessage');
    expect(promptCalls).toHaveLength(1);
    const promptMsgId = harness.getSession(501)?.promptMessageIds?.[0];
    expect(promptMsgId).toBeDefined();

    // Clicking preset button creates the ForApp invoice artifact and MUST delete the old amount prompt.
    await harness.sendCallback('amount:100000', { userId: 501, messageId: promptMsgId });
    expect(createForAppOrder).toHaveBeenCalledOnce();
    const deletedIds = harness
      .callsFor('deleteMessage')
      .map((call) => Number(call.payload.message_id));
    expect(deletedIds).toContain(promptMsgId);

    const invoiceCall = harness.callsFor('sendMessage').at(-1);
    expect(extractCallbackDataList(invoiceCall?.payload.reply_markup)).toContain(
      'porder:check:ord_fa_1'
    );
  });

  it('deletes the amount prompt and typed input when NOWPayments invoice is created via typed text', async () => {
    const createNowPaymentsOrder = vi.fn().mockResolvedValue({
      id: 'ord_np_1',
      provider: 'nowpayments',
      status: 'pending',
      amount: 200_000,
      payableAmount: 200_000,
      usdAmount: 2.5,
      payCurrency: 'usdttrc20',
      paymentUrl: 'https://nowpayments.io/payment/?iid=1',
      expiresAt: new Date(Date.now() + 30 * 60_000),
      createdAt: new Date(),
    });
    const services = createMockServices({
      paymentService: {
        selectCardForTopupWithDailyCaps: vi.fn().mockResolvedValue(null),
        getActiveBankCards: vi.fn(() => []),
      },
      automatedPaymentService: {
        isForAppEnabled: vi.fn(() => false),
        isNowPaymentsEnabled: vi.fn(() => true),
        resolveUsdToTomanRate: vi.fn().mockResolvedValue({ rateToman: 80_000, source: 'manual' }),
        createNowPaymentsOrder,
        attachTelegramMessageId: vi.fn().mockResolvedValue(undefined),
      },
    });
    const harness = createConversationHarness({
      services,
      defaultLocale: 'fa',
      conversations: [['topupConversation', topupConversation]],
    });
    harness.bot.command('topup', async (ctx) => {
      await ctx.conversation.enter('topupConversation');
    });

    await harness.sendText('/topup', { userId: 502 });
    const promptMsgId = harness.getSession(502)?.promptMessageIds?.[0];
    expect(promptMsgId).toBeDefined();

    await harness.sendText('200000', { userId: 502 });
    expect(createNowPaymentsOrder).toHaveBeenCalledOnce();
    const deletedIds = harness
      .callsFor('deleteMessage')
      .map((call) => Number(call.payload.message_id));
    expect(deletedIds).toContain(promptMsgId);
  });

  it('keeps inline buttons intact on mainMenu -> shopMenu / walletMenu even when editMessageText fails', async () => {
    const services = createMockServices({
      pricingService: {
        getPackages: vi.fn(() => [
          {
            id: 'pkg_1',
            name: 'Basic 10GB',
            gb: 10,
            durationDays: 30,
            price: 50_000,
            enabled: true,
          },
        ]),
      },
    });
    const harness = createBotHarness({ services, defaultLocale: 'fa' });
    harness.bot.use(mainMenu);
    harness.bot.command('start', async (ctx) => {
      await renderScreen(ctx, await renderHomeDashboard(ctx), { reply_markup: mainMenu });
    });

    await harness.sendText('/start', { userId: 503 });
    const homeMsgCall = harness.callsFor('sendMessage')[0]!;
    const homeButtons = extractCallbackDataList(homeMsgCall.payload.reply_markup);
    const shopBtnData = homeButtons[0]!;
    expect(shopBtnData).toMatch(/^main-menu\//u);

    const homeMsgId = harness.getSession(503)?.uiMessageIds?.[0];
    expect(homeMsgId).toBeDefined();

    // Force editMessageText to fail (e.g. >48h old message) -> fallback reply MUST still include shopMenu buttons AND delete old home message!
    harness.pushApiError({
      method: 'editMessageText',
      description: "Bad Request: message can't be edited",
    });
    await harness.sendCallback(shopBtnData, { userId: 503, messageId: homeMsgId });

    const shopReply = harness.callsFor('sendMessage').at(-1);
    const shopButtons = extractCallbackDataList(shopReply?.payload.reply_markup);
    expect(shopButtons.length).toBeGreaterThan(0);
    expect(shopButtons.some((cb) => cb.startsWith('shop-menu/'))).toBe(true);
    const deletedIds = harness.callsFor('deleteMessage').map((c) => Number(c.payload.message_id));
    expect(deletedIds).toContain(homeMsgId);

    // Clicking Back inside shopMenu navigates cleanly back to mainMenu with mainMenu buttons
    const shopMsgId = harness.getSession(503)?.uiMessageIds?.[0];
    expect(shopMsgId).toBeDefined();
    const backBtnData = shopButtons.at(-1)!;
    harness.clearCalls();
    await harness.sendCallback(backBtnData, { userId: 503, messageId: shopMsgId });
    expect(harness.callsFor('sendMessage')).toHaveLength(0);
    const backEdit = harness.callsFor('editMessageText').at(-1);
    const backButtons = extractCallbackDataList(backEdit?.payload.reply_markup);
    expect(backButtons.some((cb) => cb.startsWith('main-menu/'))).toBe(true);
    expect(shopMenu).toBeDefined();
    expect(walletMenu).toBeDefined();
  });

  it('adopts untracked ephemeral UI menu callbacks in place while protecting untracked push notifications', async () => {
    const services = createMockServices();
    const harness = createBotHarness({ services, defaultLocale: 'fa' });
    harness.bot.use(mainMenu);
    harness.bot.command('start', async (ctx) => {
      await renderScreen(ctx, await renderHomeDashboard(ctx), { reply_markup: mainMenu });
    });
    harness.bot.callbackQuery('nav:shop', async (ctx) => {
      await ctx.answerCallbackQuery();
      await renderScreen(ctx, 'Shop screen', {
        reply_markup: new InlineKeyboard().text('Back', 'nav:main'),
      });
    });

    // Render home once to obtain a valid grammY menu callback payload (includes fingerprint)
    await harness.sendText('/start', { userId: 504 });
    const mainMenuShopCb = extractCallbackDataList(
      harness.callsFor('sendMessage')[0]?.payload.reply_markup
    )[0]!;
    expect(mainMenuShopCb).toMatch(/^main-menu\//u);

    // 1. Untracked push notification with `nav:shop` (e.g. after bot restart) MUST NOT be edited or deleted
    harness.clearCalls();
    harness.setSession(504, {});
    await harness.sendCallback('nav:shop', {
      userId: 504,
      messageId: 901,
      untrackedMessage: true,
    });
    expect(harness.callsFor('editMessageText')).toHaveLength(0);
    expect(harness.callsFor('sendMessage')).toHaveLength(1);
    expect(
      harness.callsFor('deleteMessage').map((c) => Number(c.payload.message_id))
    ).not.toContain(901);

    // 2. Untracked ephemeral UI callback (`main-menu/...`) IS adopted and edited in place instead of duplicating
    harness.clearCalls();
    harness.setSession(504, {}); // simulate post-restart empty session
    await harness.sendCallback(mainMenuShopCb, {
      userId: 504,
      messageId: 902,
      untrackedMessage: true,
    });
    // Menu handler edited message 902 in place without sending a duplicate message
    expect(harness.callsFor('editMessageText').length).toBeGreaterThanOrEqual(1);
    expect(harness.callsFor('editMessageText')[0]?.payload.message_id).toBe(902);
    expect(harness.callsFor('sendMessage')).toHaveLength(0);
  });

  it('preserves the user active screen when tapping an alert-only button on a durable invoice message', async () => {
    const services = createMockServices({
      automatedPaymentService: {
        checkOrderStatusForUser: vi.fn().mockResolvedValue({
          order: {
            id: 'ord_pending_1',
            userTelegramId: 505,
            provider: 'forapp',
            status: 'pending',
            amount: 50_000,
            payableAmount: 50_000,
            payableAmountRial: 500_010,
            expiresAt: new Date(Date.now() + 10 * 60_000),
            metadata: {},
          },
          newlyCompleted: false,
        }),
      },
    });
    const harness = createBotHarness({
      services,
      defaultLocale: 'fa',
      initialSession: {
        '505:505': { uiMessageIds: [200], artifactMessageIds: [250] },
      },
    });
    registerPaymentOrderRoutes(harness.bot, services);

    await harness.sendCallback('porder:check:ord_pending_1', {
      userId: 505,
      messageId: 250,
    });

    expect(harness.callsFor('answerCallbackQuery')).toHaveLength(1);
    expect(harness.callsFor('deleteMessage')).toHaveLength(0);
    expect(harness.getSession(505)?.uiMessageIds).toContain(200);
  });

  it('keeps single prompt and single Cancel button across retries in transferBalance, transferConfig, and autoRenewCustom', async () => {
    const services = createMockServices({
      translationService: {
        getSettingBool: vi.fn((k: string, fb: boolean) =>
          k === 'wallet_transfer_enabled' || k === 'config_transfer_enabled' ? true : fb
        ),
        getSettingNum: vi.fn((_k: string, fb: number) => fb),
      },
      walletService: {
        getAvailableBalance: vi.fn().mockResolvedValue(500_000),
      },
      userService: {
        getUserByTelegramId: vi.fn().mockResolvedValue(null),
        findProfile: vi.fn().mockResolvedValue(null),
      },
      configService: {
        getOwnedConfigById: vi.fn().mockResolvedValue({
          id: 'cfg_tr_1',
          panelId: 'p1',
          serviceId: 1,
          configUsername: 'u506_1',
        }),
      },
    });

    const harness = createConversationHarness({
      services,
      defaultLocale: 'fa',
      conversations: [
        ['transferBalanceConversation', transferBalanceConversation],
        ['transferConfigConversation', transferConfigConversation],
        ['editConfigLabelConversation', editConfigLabelConversation],
        ['autoRenewCustomConversation', autoRenewCustomConversation],
      ],
    });
    harness.bot.command('tb', (ctx) => ctx.conversation.enter('transferBalanceConversation'));
    harness.bot.command('tc', async (ctx) => {
      ctx.session.transferConfigId = 'cfg_tr_1';
      await ctx.conversation.enter('transferConfigConversation');
    });
    harness.bot.command('ar', async (ctx) => {
      ctx.session.pendingConfigId = 'cfg_tr_1';
      await ctx.conversation.enter('autoRenewCustomConversation');
    });

    // 1. transferBalance invalid recipient text -> ONLY 1 new prompt sent (never 2 stacked Cancel prompts)
    await harness.sendText('/tb', { userId: 506 });
    const initialPromptId = harness.getSession(506)?.promptMessageIds?.[0];
    expect(initialPromptId).toBeDefined();
    harness.clearCalls();
    await harness.sendText('not_a_number', { userId: 506 });
    expect(harness.callsFor('sendMessage')).toHaveLength(1);
    expect(harness.callsFor('deleteMessage').map((c) => Number(c.payload.message_id))).toContain(
      initialPromptId
    );

    // Self-transfer -> ONLY 1 new prompt sent
    const secondPromptId = harness.getSession(506)?.promptMessageIds?.[0];
    expect(secondPromptId).toBeDefined();
    harness.clearCalls();
    await harness.sendText('506', { userId: 506 });
    expect(harness.callsFor('sendMessage')).toHaveLength(1);
    expect(harness.callsFor('deleteMessage').map((c) => Number(c.payload.message_id))).toContain(
      secondPromptId
    );

    // Cancel exits cleanly with 1 edit in place
    const thirdPromptId = harness.getSession(506)?.promptMessageIds?.[0];
    expect(thirdPromptId).toBeDefined();
    harness.clearCalls();
    await harness.sendCallback('conversation:cancel', { userId: 506, messageId: thirdPromptId });
    expect(harness.callsFor('sendMessage')).toHaveLength(0);
    expect(harness.callsFor('editMessageText')).toHaveLength(1);

    // 2. transferConfig unknown user -> ONLY 1 unified prompt sent
    harness.clearCalls();
    await harness.sendText('/tc', { userId: 507 });
    const tcPromptId = harness.getSession(507)?.promptMessageIds?.[0];
    expect(tcPromptId).toBeDefined();
    harness.clearCalls();
    await harness.sendText('99999999', { userId: 507 });
    expect(harness.callsFor('sendMessage')).toHaveLength(1);
    expect(harness.callsFor('deleteMessage').map((c) => Number(c.payload.message_id))).toContain(
      tcPromptId
    );
    await harness.sendCallback('conversation:cancel', {
      userId: 507,
      messageId: harness.getSession(507)?.promptMessageIds?.[0],
    });

    // 3. autoRenewCustom cancel at confirmation -> ONLY 1 cancel screen (never 2!)
    harness.clearCalls();
    await harness.sendText('/ar', { userId: 508 });
    await harness.sendText('20', { userId: 508 });
    const confirmMsgId = harness.getSession(508)?.promptMessageIds?.[0];
    expect(confirmMsgId).toBeDefined();
    const confirmButtons = extractCallbackDataList(
      harness.callsFor('sendMessage').at(-1)?.payload.reply_markup
    );
    expect(confirmButtons).toContain('conversation:cancel');
    harness.clearCalls();
    await harness.sendCallback('conversation:cancel', { userId: 508, messageId: confirmMsgId });
    expect(harness.callsFor('sendMessage')).toHaveLength(0);
    expect(harness.callsFor('editMessageText')).toHaveLength(1);
  });

  it('preserves active button prompt when stray text is typed during waitForCallbackInput and escapes on menu buttons', async () => {
    async function buttonStepConversation(conversation: MyConversation, ctx: ConversationContext) {
      await promptInConversation(conversation, ctx, 'Choose an option', {
        reply_markup: new InlineKeyboard()
          .text('Option A', 'opt:a')
          .row()
          .text('Cancel', 'conversation:cancel'),
      });
      await waitForCallbackInput(conversation, ['opt:']);
    }

    const harness = createConversationHarness({
      defaultLocale: 'fa',
      conversations: [['buttonStepConversation', buttonStepConversation]],
    });
    harness.bot.command('btn', (ctx) => ctx.conversation.enter('buttonStepConversation'));

    await harness.sendText('/btn', { userId: 509 });
    const promptId = harness.getSession(509)?.promptMessageIds?.[0];
    expect(promptId).toBeDefined();

    // Stray text is deleted, zero new messages are sent, and the button prompt stays alive!
    harness.clearCalls();
    await harness.sendText('hello accidental text', { userId: 509 });
    expect(harness.callsFor('sendMessage')).toHaveLength(0);
    expect(harness.callsFor('editMessageText')).toHaveLength(0);
    expect(harness.callsFor('deleteMessage')).toHaveLength(1);
    expect(harness.callsFor('deleteMessage')[0]?.payload.message_id).not.toBe(promptId);
    expect(harness.getSession(509)?.promptMessageIds).toContain(promptId);

    // forwardConversationNavigation halts on menu/shop/wheel/trial/config callbacks, not internal ones
    const haltCases = [
      'main-menu/0/0',
      'shop-menu/0/0',
      'wallet-menu/0/0',
      'shop:open',
      'checkout:resume',
      'buy:confirm:co_1',
      'trial:claim',
      'wheel:open',
      'locale:en',
      'config:view:cfg_1',
      'autorenew:on:cfg_1',
      'renew:open:cfg_1',
    ];
    for (const cb of haltCases) {
      const halt = vi.fn().mockResolvedValue(undefined);
      await forwardConversationNavigation(
        { halt } as unknown as MyConversation,
        { callbackQuery: { data: cb }, session: {} } as unknown as ConversationContext
      );
      expect(halt, `expected halt for ${cb}`).toHaveBeenCalledWith({ next: true });
    }

    const stayCases = [
      'amount:50000',
      'topup:method:card',
      'autorenew:custom_confirm',
      'set-group:vip',
    ];
    for (const cb of stayCases) {
      const halt = vi.fn().mockResolvedValue(undefined);
      await forwardConversationNavigation(
        { halt } as unknown as MyConversation,
        { callbackQuery: { data: cb }, session: {} } as unknown as ConversationContext
      );
      expect(halt, `expected NO halt for ${cb}`).not.toHaveBeenCalled();
    }
  });

  it('edits the in-turn progress screen in place when the first renderScreen fell back to reply', async () => {
    const harness = createBotHarness({ defaultLocale: 'fa' });
    harness.bot.callbackQuery('test:two-step', async (ctx) => {
      await ctx.answerCallbackQuery();
      await renderScreen(ctx, '⏳ Processing...', {
        reply_markup: new InlineKeyboard().text('Wait', 'ui:noop'),
      });
      await renderScreen(ctx, '✅ Completed!', {
        reply_markup: new InlineKeyboard().text('Home', 'nav:main'),
      });
    });

    // Simulate clicking from an untracked message so first renderScreen replies instead of editing
    await harness.sendCallback('test:two-step', {
      userId: 510,
      messageId: 800,
      untrackedMessage: true,
    });

    // Only ONE sendMessage ("Processing..."), then edited in place to "Completed!"
    expect(harness.callsFor('sendMessage')).toHaveLength(1);
    expect(harness.callsFor('editMessageText')).toHaveLength(1);
    expect(String(harness.callsFor('editMessageText')[0]?.payload.text)).toContain('Completed!');
  });

  it('replaces prior QR popover on double-tap while preserving Subscription Detail, and cleans admin queue on photo view', async () => {
    const services = createMockServices({
      configService: {
        getOwnedConfigById: vi.fn().mockResolvedValue({
          id: 'cfg_qr_1',
          panelId: 'p1',
          serviceId: 1,
          configUsername: 'u511_1',
          subUrl: 'https://example.com/sub/u511_1',
        }),
        getRemoteConfigDetail: vi.fn().mockResolvedValue({
          subscription_url: 'https://example.com/sub/u511_1',
        }),
        extractSubUrl: vi.fn(() => 'https://example.com/sub/u511_1'),
      },
    });
    const harness = createBotHarness({
      services,
      defaultLocale: 'fa',
      initialSession: { '511:511': { uiMessageIds: [300] } },
    });
    registerSubscriptionRoutes(harness.bot);

    // Tap QR twice -> first QR photo is deleted before second is sent; Subscription Detail (300) stays untouched
    await harness.sendCallback('config:qr:cfg_qr_1', { userId: 511, messageId: 300 });
    const firstQrId = harness.getSession(511)?.activeQrPopoverMessageId;
    expect(firstQrId).toBeDefined();
    expect(harness.callsFor('deleteMessage')).toHaveLength(0);

    await harness.sendCallback('config:qr:cfg_qr_1', { userId: 511, messageId: 300 });
    const secondQrId = harness.getSession(511)?.activeQrPopoverMessageId;
    expect(secondQrId).toBeDefined();
    expect(secondQrId).not.toBe(firstQrId);
    const deletedIds = harness.callsFor('deleteMessage').map((c) => Number(c.payload.message_id));
    expect(deletedIds).toContain(firstQrId);
    expect(deletedIds).not.toContain(300);

    // Admin opening a non-dismissible receipt photo artifact deletes the previous tracked queue screen
    const adminHarness = createBotHarness({
      defaultLocale: 'fa',
      initialSession: { '1:1': { uiMessageIds: [400] } },
    });
    adminHarness.bot.callbackQuery('receipt:open:1', async (ctx) => {
      await ctx.answerCallbackQuery();
      await withUiMessageRole('artifact', () =>
        ctx.replyWithPhoto('photo_id', {
          caption: 'Receipt #1',
          reply_markup: new InlineKeyboard().text('Approve', 'receipt:approve:1'),
        })
      );
    });
    await adminHarness.sendCallback('receipt:open:1', { userId: 1, messageId: 400 });
    expect(
      adminHarness.callsFor('deleteMessage').map((c) => Number(c.payload.message_id))
    ).toContain(400);
  });

  it('edits Trial Preview in place into buttonless artifact on trial:claim and strips dead buttons in expired fallback', async () => {
    const services = createMockServices({
      panelRegistry: {
        resolveTarget: vi.fn().mockResolvedValue({ panelId: 'p1', serviceId: 1 }),
      },
      configService: {
        generateConfigName: vi.fn().mockResolvedValue('trial_512'),
      },
      trialService: {
        isEligible: vi.fn().mockResolvedValue({ eligible: true }),
        claimTrial: vi.fn().mockResolvedValue({
          success: true,
          configUsername: 'trial_512',
          subUrl: 'https://example.com/sub/trial_512',
        }),
      },
      contactVerificationService: {
        shouldRequirePhoneForTrial: vi.fn().mockResolvedValue(false),
      },
    });
    const harness = createBotHarness({
      services,
      defaultLocale: 'fa',
      initialSession: { '512:512': { uiMessageIds: [600] } },
    });
    registerBaseRoutes(harness.bot, services);

    await harness.sendCallback('trial:claim', { userId: 512, messageId: 600 });
    // Trial Preview message 600 was edited in place into the durable buttonless artifact
    const trialEdit = harness.callsFor('editMessageText')[0];
    expect(trialEdit?.payload.message_id).toBe(600);
    expect(String(trialEdit?.payload.text)).toContain('trial_512');
    expect(trialEdit?.payload.reply_markup).toBeUndefined();
    expect(harness.getSession(512)?.artifactMessageIds).toContain(600);
    // Followed by ONE continuation navigation message below it
    expect(harness.callsFor('sendMessage')).toHaveLength(1);
    expect(harness.callsFor('deleteMessage')).toHaveLength(0);

    // Expired fallback on an untracked non-push message strips dead inline buttons
    const coreHarness = createBotHarness({ services, defaultLocale: 'fa' });
    registerCoreRoutes(coreHarness.bot, services);
    await coreHarness.sendCallback('legacy:dead_btn:99', {
      userId: 513,
      messageId: 700,
      untrackedMessage: true,
    });
    expect(coreHarness.callsFor('sendMessage')).toHaveLength(1);
    expect(coreHarness.callsFor('editMessageReplyMarkup')).toHaveLength(1);
    expect(coreHarness.callsFor('editMessageReplyMarkup')[0]?.payload.message_id).toBe(700);
    expect(coreHarness.callsFor('editMessageReplyMarkup')[0]?.payload.reply_markup).toBeUndefined();

    // Registered ephemeral UI message (e.g. bot.catch error screen) edits cleanly in place on nav:main
    coreHarness.clearCalls();
    coreHarness.setSession(513, {});
    registerEphemeralUiMessage(513, 705);
    await coreHarness.sendCallback('nav:main', {
      userId: 513,
      messageId: 705,
      untrackedMessage: true,
    });
    expect(coreHarness.callsFor('editMessageText')[0]?.payload.message_id).toBe(705);
    expect(coreHarness.callsFor('sendMessage')).toHaveLength(0);

    // Registered durable push message is NEVER stripped by expired fallback
    coreHarness.clearCalls();
    registerDurablePushMessage(513, 710);
    await coreHarness.sendCallback('legacy:push_btn:1', {
      userId: 513,
      messageId: 710,
      untrackedMessage: true,
    });
    expect(coreHarness.callsFor('editMessageReplyMarkup')).toHaveLength(0);
  });

  it('silently deletes the temporary remove_keyboard carrier and old phone prompt when escaping phone verification', async () => {
    const services = createMockServices();
    const harness = createBotHarness({ services, defaultLocale: 'fa' });
    harness.bot.command('verify', async (ctx) => {
      await startPhoneVerificationPrompt(ctx, 'shop');
    });
    harness.bot.command('home', async (ctx) => {
      await dismissPendingPhoneKeyboardIfActive(ctx);
      await renderScreen(ctx, 'Home Screen', {
        reply_markup: new InlineKeyboard().text('Shop', 'nav:shop'),
      });
    });

    await harness.sendText('/verify', { userId: 514 });
    const phonePromptId = harness.getSession(514)?.promptMessageIds?.[0];
    expect(phonePromptId).toBeDefined();

    harness.clearCalls();
    await harness.sendText('/home', { userId: 514 });

    // Both the temporary remove_keyboard carrier AND the old phone prompt are deleted; only Home Screen stays tracked
    const sends = harness.callsFor('sendMessage');
    const removeKbCall = sends.find(
      (c) => (c.payload.reply_markup as { remove_keyboard?: boolean } | undefined)?.remove_keyboard
    );
    expect(removeKbCall).toBeDefined();
    const homeCall = sends.find((c) => String(c.payload.text).includes('Home Screen'));
    expect(homeCall).toBeDefined();

    const deletedIds = harness.callsFor('deleteMessage').map((c) => Number(c.payload.message_id));
    expect(deletedIds).toContain(phonePromptId);
    // Temporary remove_keyboard carrier was also immediately deleted
    expect(deletedIds.length).toBeGreaterThanOrEqual(2);
    expect(harness.getSession(514)?.uiMessageIds).toHaveLength(1);
    expect(harness.getSession(514)?.promptMessageIds ?? []).toHaveLength(0);
    expect(cleanChatUiMiddleware).toBeDefined();
  });
});
