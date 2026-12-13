import { describe, expect, it, vi } from 'vitest';
import type { Bot } from 'grammy';
import {
  buildForAppOrderInvoiceScreen,
  registerPaymentOrderRoutes,
} from '../../src/telegram/features/paymentOrderRoutes.js';
import { validateTelegramMarkdown } from '../../src/telegram/rendering.js';
import {
  registerAdminPaymentGatewayRoutes,
  renderForAppGuideScreen,
  renderForAppSettingsScreen,
} from '../../src/telegram/admin/adminPaymentGatewayRoutes.js';
import {
  clearRegisteredAdminRoutes,
  dispatchAdminRoute,
} from '../../src/telegram/admin/adminRouter.js';
import { sendAdminForAppUnmatchedDepositAlert } from '../../src/telegram/features/admin/adminNotifications.js';
import type { BotServices, MenuContext, SessionData } from '../../src/telegram/types.js';
import { TranslationService } from '../../src/domain/services/TranslationService.js';

function createFakeBotHarness() {
  const handlers: Array<{
    pattern: string | RegExp;
    fn: (ctx: MenuContext) => Promise<void>;
  }> = [];
  const bot = {
    callbackQuery: vi.fn((pattern: string | RegExp, fn: (ctx: MenuContext) => Promise<void>) => {
      handlers.push({ pattern, fn });
    }),
  } as unknown as Bot<MenuContext>;

  const dispatch = async (data: string, ctx: MenuContext) => {
    for (const h of handlers) {
      if (typeof h.pattern === 'string') {
        if (h.pattern === data) {
          (ctx as unknown as { match: string }).match = data;
          await h.fn(ctx);
          return true;
        }
      } else {
        const match = h.pattern.exec(data);
        if (match) {
          (ctx as unknown as { match: RegExpExecArray }).match = match;
          await h.fn(ctx);
          return true;
        }
      }
    }
    return false;
  };

  return { bot, dispatch };
}

function createCallbackContext(
  services: BotServices,
  overrides: { messageId?: number; session?: SessionData } = {}
) {
  const messageId = overrides.messageId ?? 701;
  const session: SessionData = overrides.session ?? { artifactMessageIds: [messageId] };
  const api = {
    deleteMessage: vi.fn(async () => true),
  };
  const ctx = {
    from: { id: 55555, language_code: 'fa' },
    chat: { id: 55555, type: 'private' },
    callbackQuery: {
      id: 'cb_1',
      message: { message_id: messageId },
    },
    api,
    session,
    services,
    userLocale: 'fa' as const,
    answerCallbackQuery: vi.fn(async () => true),
    editMessageReplyMarkup: vi.fn(async () => true),
    editMessageText: vi.fn(async () => ({ message_id: messageId })),
    reply: vi.fn(async () => ({ message_id: messageId + 1 })),
    conversation: {
      enter: vi.fn(async () => {}),
    },
  } as unknown as MenuContext;

  return { ctx, api, session };
}

describe('Telegram paymentOrderRoutes UX lifecycle', () => {
  it('deletes the unpaid invoice message on cancel and clears artifact tracking', async () => {
    const { bot, dispatch } = createFakeBotHarness();
    const automatedPaymentService = {
      cancelOrderForUser: vi.fn(async () => ({
        id: 'po_123_abcd',
        telegramId: 55555,
        status: 'cancelled',
      })),
      getOrderByIdForUser: vi.fn(),
      checkOrderStatusForUser: vi.fn(),
    };
    const services = {
      translationService: new TranslationService(),
      automatedPaymentService,
    } as unknown as BotServices;

    registerPaymentOrderRoutes(bot, services);
    const { ctx, api, session } = createCallbackContext(services, {
      messageId: 810,
      session: { artifactMessageIds: [810] },
    });

    await dispatch('porder:cancel:po_123_abcd', ctx);

    expect(api.deleteMessage).toHaveBeenCalledWith(55555, 810);
    expect(session.artifactMessageIds).toEqual([]);
    expect(ctx.reply).toHaveBeenCalledTimes(1);
    expect(session.uiMessageIds).toContain(811);
  });

  it('deletes stale pending invoice on check completion while preserving durable receipt artifact', async () => {
    const { bot, dispatch } = createFakeBotHarness();
    const automatedPaymentService = {
      cancelOrderForUser: vi.fn(async () => null),
      getOrderByIdForUser: vi.fn(async () => ({
        id: 'po_done_1',
        telegramId: 55555,
        status: 'completed',
      })),
      checkOrderStatusForUser: vi.fn(async () => ({
        order: {
          id: 'po_done_1',
          telegramId: 55555,
          provider: 'forapp_card',
          status: 'completed',
          payableAmount: 50_000,
          creditedAmount: 50_000,
          cashbackAmount: 0,
          metadata: JSON.stringify({ telegramMessageIds: [900] }),
        },
        newlyCompleted: false,
        balanceAfter: 100_000,
      })),
    };
    const services = {
      translationService: new TranslationService(),
      automatedPaymentService,
    } as unknown as BotServices;

    registerPaymentOrderRoutes(bot, services);

    // Attempt to cancel a completed order must NEVER delete the message
    const cancelCase = createCallbackContext(services, {
      messageId: 901,
      session: { artifactMessageIds: [901] },
    });
    await dispatch('porder:cancel:po_done_1', cancelCase.ctx);
    expect(cancelCase.api.deleteMessage).not.toHaveBeenCalled();
    expect(cancelCase.ctx.editMessageReplyMarkup).toHaveBeenCalledWith({ reply_markup: undefined });
    expect(cancelCase.session.artifactMessageIds).toContain(901);

    // Check status on completed order deletes stale pending invoice(s) and preserves new completion receipt
    const checkCase = createCallbackContext(services, {
      messageId: 902,
      session: { artifactMessageIds: [900, 902] },
    });
    await dispatch('porder:check:po_done_1', checkCase.ctx);
    expect(checkCase.api.deleteMessage).toHaveBeenCalledWith(55555, 900);
    expect(checkCase.api.deleteMessage).toHaveBeenCalledWith(55555, 902);
    expect(checkCase.session.artifactMessageIds).not.toContain(900);
    expect(checkCase.session.artifactMessageIds).not.toContain(902);
    expect(checkCase.session.artifactMessageIds).toContain(903);
  });

  it('removes pending ForApp invoice when transitioning to manual receipt fallback', async () => {
    const { bot, dispatch } = createFakeBotHarness();
    const automatedPaymentService = {
      getOrderByIdForUser: vi.fn(async () => ({
        id: 'po_fa_5',
        telegramId: 55555,
        provider: 'forapp_card',
        status: 'pending',
        payableAmount: 49_178,
        cardId: 'card_1',
        cardNumber: '6037698111306846',
        cardHolder: 'Hossein Karimi',
        bankName: 'بانک صادرات',
      })),
    };
    const services = {
      translationService: new TranslationService(),
      automatedPaymentService,
    } as unknown as BotServices;

    registerPaymentOrderRoutes(bot, services);
    const { ctx, api, session } = createCallbackContext(services, {
      messageId: 950,
      session: { artifactMessageIds: [950] },
    });

    await dispatch('porder:manual:po_fa_5', ctx);

    expect(api.deleteMessage).toHaveBeenCalledWith(55555, 950);
    expect(session.artifactMessageIds).toEqual([]);
    expect(session.manualFallbackOrder).toMatchObject({
      orderId: 'po_fa_5',
      amount: 49_178,
    });
    expect(ctx.conversation.enter).toHaveBeenCalledWith('topupConversation');
  });

  it('renders ForApp admin settings and setup guide with explanation and official GitHub link', async () => {
    const automatedPaymentService = {
      getForAppAdminConfig: vi.fn(async () => ({
        enabled: true,
        apiKeyConfigured: true,
        apiKeyMasked: 'abcd••••1234',
        orderExpiryMinutes: 20,
        webhookUrl: 'https://rs.netiva.ir/api/webhooks/forapp',
        unmatchedCount: 0,
      })),
    };
    const services = {
      translationService: new TranslationService(),
      automatedPaymentService,
    } as unknown as BotServices;

    const settingsCase = createCallbackContext(services, {
      messageId: 960,
      session: { uiMessageIds: [960] },
    });
    await renderForAppSettingsScreen(settingsCase.ctx);
    const settingsCall = (settingsCase.ctx.editMessageText as ReturnType<typeof vi.fn>).mock
      .calls[0];
    expect(settingsCall?.[0]).toContain('ForApp');
    expect(settingsCall?.[0]).toContain('Webhook');
    const settingsButtons = settingsCall?.[1]?.reply_markup?.inline_keyboard?.flat() ?? [];
    expect(
      settingsButtons.some((b: { callback_data?: string }) => b.callback_data === 'adm:pg:fa:guide')
    ).toBe(true);
    expect(
      settingsButtons.some((b: { url?: string }) => b.url === 'https://github.com/erfjab/forapp')
    ).toBe(true);

    const guideCase = createCallbackContext(services, {
      messageId: 961,
      session: { uiMessageIds: [961] },
    });
    await renderForAppGuideScreen(guideCase.ctx);
    const guideCall = (guideCase.ctx.editMessageText as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(guideCall?.[0]).toContain('erfjab/forapp');
    expect(guideCall?.[0]).toContain('https://rs.netiva.ir/api/webhooks/forapp');
    const guideButtons = guideCall?.[1]?.reply_markup?.inline_keyboard?.flat() ?? [];
    expect(
      guideButtons.some((b: { url?: string }) => b.url === 'https://github.com/erfjab/forapp')
    ).toBe(true);
  });

  it('shows delayed manual-receipt guidance on porder:check once 5 minutes have elapsed', async () => {
    const { bot, dispatch } = createFakeBotHarness();
    const checkOrderStatusForUser = vi
      .fn()
      .mockResolvedValueOnce({
        order: {
          id: 'po_fa_fresh',
          telegramId: 55555,
          provider: 'forapp_card',
          status: 'pending',
          payableAmount: 49_104,
          cashbackAmount: 0,
          createdAt: new Date(Date.now() - 60_000),
        },
        newlyCompleted: false,
      })
      .mockResolvedValueOnce({
        order: {
          id: 'po_fa_delayed',
          telegramId: 55555,
          provider: 'forapp_card',
          status: 'pending',
          payableAmount: 49_104,
          cashbackAmount: 0,
          createdAt: new Date(Date.now() - 6 * 60_000),
        },
        newlyCompleted: false,
      });
    const services = {
      translationService: new TranslationService(),
      automatedPaymentService: { checkOrderStatusForUser },
    } as unknown as BotServices;

    registerPaymentOrderRoutes(bot, services);

    const freshCase = createCallbackContext(services, { messageId: 970, session: {} });
    await dispatch('porder:check:po_fa_fresh', freshCase.ctx);
    expect(freshCase.ctx.answerCallbackQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('هنوز واریزی ثبت نشده است'),
        show_alert: true,
      })
    );

    const delayedCase = createCallbackContext(services, { messageId: 971, session: {} });
    await dispatch('porder:check:po_fa_delayed', delayedCase.ctx);
    expect(delayedCase.ctx.answerCallbackQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('ارسال دستی فیش'),
        show_alert: true,
      })
    );
  });

  it('renders ForApp invoice card number as contiguous 16-digit mono without BiDi markers or spaces', () => {
    const services = {
      translationService: new TranslationService(),
    } as unknown as BotServices;
    const { ctx } = createCallbackContext(services);

    const screen = buildForAppOrderInvoiceScreen(
      ctx as never,
      {
        id: 'po_1795548358344_50d1148f',
        payableAmount: 100_077,
        payableAmountRial: 1_000_770,
        cardNumber: '۶۲۱۹-۸۶۱۹-۸۳۶۱-۰۹۹۸',
        cardHolder: 'مجتبی مرتضوی',
        bankName: 'بلوبانک (سامان)',
        expiresAt: new Date('2026-11-24T19:45:58Z'),
      } as never
    );

    expect(screen).toContain('`6219861983610998`');
    expect(screen).toContain('`100077`');
    expect(screen).toContain('`1000770`');
    expect(screen).not.toContain('\u200E');
    expect(validateTelegramMarkdown(screen).valid).toBe(true);
  });

  it('renders 1-tap quick-match buttons (<=64 bytes) on unmatched alerts, executes quick-match in-place, and prompts before rotating existing ForApp API key', async () => {
    const translationService = new TranslationService();
    const sentMessages: Array<{ chatId: number; text: string; options: Record<string, unknown> }> =
      [];
    const fakeApi = {
      sendMessage: vi.fn(async (chatId: number, text: string, options: Record<string, unknown>) => {
        sentMessages.push({ chatId, text, options });
        return { message_id: 500 };
      }),
      deleteMessage: vi.fn(async () => true),
    };

    const mockServices = {
      translationService,
      userService: {
        getLocale: vi.fn(async () => 'fa'),
      },
      adminIds: [12345],
    } as unknown as BotServices;

    await sendAdminForAppUnmatchedDepositAlert(fakeApi as never, mockServices, {
      depositId: 'fad_1797170000000_abcd1234',
      amountRial: 1_500_000,
      amountToman: 150_000,
      bank: 'بانک ملی',
      sender: 'MELLI',
      correlationReason: 'exact_requested_amount',
      candidates: [
        {
          orderId: 'po_1797170000000_11223344',
          orderShortId: '11223344',
          telegramId: 55555,
          firstName: 'سارا',
          lastName: null,
          username: 'sara_user',
          requestedAmount: 150_000,
          payableAmount: 150_208,
          orderStatus: 'pending',
          reason: 'exact_requested_amount',
          confidence: 'high',
          deltaSeconds: 95,
          hasPendingReceipt: false,
          hasApprovedReceipt: false,
        },
      ],
    });

    expect(sentMessages).toHaveLength(1);
    const alertText = sentMessages[0]!.text;
    expect(validateTelegramMarkdown(alertText).valid).toBe(true);
    const alertMarkup = (
      sentMessages[0]!.options.reply_markup as {
        inline_keyboard: Array<Array<{ text: string; callback_data?: string }>>;
      }
    ).inline_keyboard.flat();
    const quickBtn = alertMarkup.find((b) => b.callback_data?.startsWith('adm:pg:fad:qm:'));
    expect(quickBtn).toBeDefined();
    expect(Buffer.byteLength(quickBtn!.callback_data!, 'utf8')).toBeLessThanOrEqual(64);

    // Test 1-tap quick-match callback route & key rotation confirmation route
    const manualMatchForAppDeposit = vi.fn(async () => ({
      deposit: { id: 'fad_1797170000000_abcd1234', status: 'manual_matched' },
      userId: 55555,
      telegramId: 55555,
      creditedAmount: 150_000,
      balanceAfter: 250_000,
      walletTransactionId: 'wtx_qm_1',
      relatedOrderId: 'po_1797170000000_11223344',
      invoiceMessageIds: [801],
    }));
    const automatedPaymentService = {
      getForAppAdminConfig: vi.fn(async () => ({
        enabled: true,
        apiKeyConfigured: true,
        apiKeyMasked: 'abcd••••1234',
        orderExpiryMinutes: 20,
        autoMatchRoundAmount: false,
        webhookUrl: 'https://bot.example.com/api/webhooks/forapp',
        unmatchedCount: 1,
      })),
      getForAppDepositDetail: vi.fn(async () => ({
        id: 'fad_1797170000000_abcd1234',
        status: 'unmatched',
        amountRial: 1_500_000,
        amountToman: 150_000,
        bank: 'بانک ملی',
        candidates: [
          {
            orderId: 'po_1797170000000_11223344',
            orderShortId: '11223344',
            telegramId: 55555,
            firstName: 'سارا',
            lastName: null,
            username: 'sara_user',
            requestedAmount: 150_000,
            payableAmount: 150_208,
            orderStatus: 'pending',
            reason: 'exact_requested_amount',
            confidence: 'high',
            deltaSeconds: 95,
            hasPendingReceipt: false,
            hasApprovedReceipt: false,
          },
        ],
      })),
      manualMatchForAppDeposit,
      rotateForAppApiKey: vi.fn(),
    };
    const routeServices = {
      translationService,
      automatedPaymentService,
      userService: { getLocale: vi.fn(async () => 'fa') },
    } as unknown as BotServices;

    clearRegisteredAdminRoutes();
    registerAdminPaymentGatewayRoutes();

    // 1. Key rotation on already-configured ForApp shows confirmation instead of rotating immediately
    const rotCase = createCallbackContext(routeServices, {
      messageId: 980,
      session: { uiMessageIds: [980] },
    });
    expect(await dispatchAdminRoute(rotCase.ctx, 'adm:pg:fa:rot')).toBe(true);
    expect(automatedPaymentService.rotateForAppApiKey).not.toHaveBeenCalled();
    const rotCall = (rotCase.ctx.editMessageText as ReturnType<typeof vi.fn>).mock.calls[0];
    const rotButtons = rotCall?.[1]?.reply_markup?.inline_keyboard?.flat() ?? [];
    expect(
      rotButtons.some((b: { callback_data?: string }) => b.callback_data === 'adm:pg:fa:rot:go')
    ).toBe(true);

    // 2. 1-tap quick-match executes immediately and updates alert in-place
    const qmCase = createCallbackContext(routeServices, {
      messageId: 981,
      session: {},
    });
    (qmCase.api as Record<string, unknown>).sendMessage = vi.fn(async () => ({ message_id: 982 }));
    expect(await dispatchAdminRoute(qmCase.ctx, 'adm:pg:fad:qm:fad_1797170000000_abcd1234:0')).toBe(
      true
    );
    expect(manualMatchForAppDeposit).toHaveBeenCalledWith(
      expect.objectContaining({
        depositId: 'fad_1797170000000_abcd1234',
        targetTelegramId: 55555,
        relatedOrderId: 'po_1797170000000_11223344',
      })
    );
    expect(qmCase.ctx.editMessageText).toHaveBeenCalledTimes(1);
    const updatedText = (qmCase.ctx.editMessageText as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(validateTelegramMarkdown(updatedText).valid).toBe(true);
  });
});
