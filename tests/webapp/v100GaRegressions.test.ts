import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { upgradeMarkdownScreenToRichHtml } from '../../src/telegram/richHtml.js';
import {
  escapeTelegramMarkdown,
  sanitizeTelegramInlineCode,
} from '../../src/telegram/rendering.js';
import { formatRemainingDiscountDuration } from '../../src/domain/services/PricingService.js';
import { Bot } from 'grammy';
import { configureBotRuntime } from '../../src/telegram/botRuntime.js';
import type { BotServices, MenuContext } from '../../src/telegram/types.js';
import { TranslationService } from '../../src/domain/services/TranslationService.js';
import { ReportGroupService } from '../../src/domain/services/ReportGroupService.js';
import { createWebAppServer } from '../../src/webapp/server/server.js';
import {
  createMockUserServices,
  createTestConfig,
  TEST_ADMIN_SESSION_SECRET,
} from './helpers/webappTestHarness.js';
import {
  checkoutReducer,
  initialCheckoutState,
} from '../../webapp/src/features/user-portal/components/checkoutState.js';
import { ApiClientError } from '../../webapp/src/shared/lib/api.js';
import { mapApiErrorToMessage } from '../../webapp/src/shared/lib/errorMessages.js';
import { LanguageProvider } from '../../webapp/src/shared/i18n/LanguageContext.js';
import { ReportGroupModal } from '../../webapp/src/features/admin/reportGroup/ReportGroupModal.js';

describe('v1.0.0 GA Pre-Release Audit Regressions (Telegram, Security & WebApp)', () => {
  it('P0-Security-3: escaped Markdown links and adjacent escaped angle brackets never smuggle HTML tags', () => {
    const evilLink = escapeTelegramMarkdown('[Click](https://evil.example)');
    const renderedLink = upgradeMarkdownScreenToRichHtml(`• *Service:* \`u1\` (${evilLink})`);
    expect(renderedLink).not.toContain('<a href=');
    expect(renderedLink).toContain('[Click](https://evil.example)');

    const evilAdjacent = escapeTelegramMarkdown('><b') + '>bold</b>';
    const renderedAdjacent = upgradeMarkdownScreenToRichHtml(evilAdjacent);
    expect(renderedAdjacent).not.toContain('<b>bold</b>');

    // Legitimate trusted Markdown links still upgrade cleanly
    const legit = upgradeMarkdownScreenToRichHtml('[Docs](https://example.com)');
    expect(legit).toContain('<a href="https://example.com">Docs</a>');

    // Inline code sanitizer strips backticks, newlines, and trailing backslashes
    expect(sanitizeTelegramInlineCode('VIP_`50`\nnext\\')).toBe('VIP_50 next');
  });

  it('P0-Crash-4: formatRemainingDiscountDuration safely handles JSON-deserialized ISO date strings', () => {
    const now = new Date('2026-12-30T12:00:00Z');
    const isoFuture = '2026-12-31T14:00:00.000Z';
    expect(formatRemainingDiscountDuration(isoFuture, 'en', now)).toBe('1d 2h');
    expect(formatRemainingDiscountDuration('not-a-date', 'en', now)).toBe('Limited time');
    expect(formatRemainingDiscountDuration(new Date('2026-12-29T00:00:00Z'), 'en', now)).toBe(
      'Ended'
    );
  });

  it('P1-4d3f193-13: @username-configured Report Group permits allowlisted admin moderation callbacks', async () => {
    const ts = new TranslationService();
    vi.spyOn(ts, 'getSetting').mockImplementation((key, fb = '') => {
      if (key === 'report_group_enabled') return 'true';
      if (key === 'report_group_chat_id') return '@my_ops_group';
      return fb;
    });
    const services = {
      isAdmin: (id: number) => id === 777,
      adminIds: [777],
      translationService: ts,
      userService: {
        isBanned: vi.fn(async () => false),
        exists: vi.fn(async () => true),
        getLocale: vi.fn(async () => 'en'),
      },
      walletService: {},
    } as unknown as BotServices;

    const bot = new Bot<MenuContext>('123456:TESTTOKEN', {
      botInfo: {
        id: 999,
        is_bot: true,
        first_name: 'TestBot',
        username: 'TestBot',
        can_join_groups: true,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: false,
        has_topics_enabled: false,
        allows_users_to_create_topics: false,
      },
    });
    configureBotRuntime(bot, services, {
      sessionStorage: {
        read: () => undefined,
        write: () => undefined,
        delete: () => undefined,
      },
    });

    let reachedHandler = false;
    bot.callbackQuery(/^adm:rff:ok:/u, async () => {
      reachedHandler = true;
    });
    const answerCalls: unknown[] = [];
    bot.api.config.use(async (_prev, method, payload) => {
      if (method === 'answerCallbackQuery') answerCalls.push(payload);
      return { ok: true, result: true } as never;
    });

    await bot.handleUpdate({
      update_id: 1,
      callback_query: {
        id: 'cb_1',
        from: { id: 777, is_bot: false, first_name: 'Admin' },
        chat_instance: 'ci_1',
        data: 'adm:rff:ok:flag_12345678',
        message: {
          message_id: 10,
          date: 1_798_600_000,
          chat: {
            id: -1001234567890,
            type: 'supergroup',
            title: 'Ops Group',
            username: 'MY_OPS_GROUP',
          },
          text: 'Fraud Alert',
        },
      },
    });

    expect(reachedHandler).toBe(true);
    expect(answerCalls).toHaveLength(0);
  });

  it('P1-Infra-3 & P1-4d3f193-14: unified /healthz returns 503 on failed state, and Report Group auto-create/test return code on 400 and 200 on partial creation', async () => {
    const ts = new TranslationService();
    const store = new Map<string, string>([
      ['report_group_chat_id', '-100555444'],
      ['report_group_enabled', 'true'],
    ]);
    vi.spyOn(ts, 'getSetting').mockImplementation((k, fb = '') => store.get(k) ?? fb);
    vi.spyOn(ts, 'updateSettings').mockImplementation(async (entries) => {
      for (const [k, v] of Object.entries(entries)) store.set(k, v);
    });

    const rg = new ReportGroupService(ts);
    let mode: 'not_forum' | 'partial' = 'not_forum';
    rg.attachTransport({
      sendMessage: vi.fn(async () => {
        throw new Error('400: Bad Request: chat not found');
      }),
      getChat: vi.fn(async () => ({
        id: -100555444,
        type: 'supergroup',
        is_forum: mode === 'partial',
      })),
      createForumTopic: vi.fn(async (_chatId, name) => {
        if (name.includes('Purchases') || name.includes('خرید')) {
          return { message_thread_id: 77 };
        }
        throw new Error('400: Bad Request: FLOOD_WAIT');
      }),
    });

    let healthState: 'ready' | 'failed' = 'failed';
    const { mockServices } = createMockUserServices();
    const baseServices: BotServices = {
      ...mockServices,
      translationService: ts,
      reportGroupService: rg,
      adminIds: [777],
      isAdmin: (id) => id === 777,
      adminService: {
        ...mockServices.adminService,
        adminIds: [777],
        isAdmin: (id: number) => id === 777,
      } as BotServices['adminService'],
      userService: {
        ...mockServices.userService,
        recordAdminAction: vi.fn(async () => undefined),
      } as BotServices['userService'],
    };
    const config = createTestConfig({
      UNIFIED_HTTP_SERVER: true,
      ADMIN_SESSION_SECRET: TEST_ADMIN_SESSION_SECRET,
      ADMIN_IDS: [777],
    });
    const app = await createWebAppServer(config, baseServices, {
      healthSnapshotProvider: () => ({
        state: healthState,
        phase: healthState === 'failed' ? 'fatal' : 'running',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    });

    try {
      const failedHealth = await app.inject({ method: 'GET', url: '/healthz' });
      expect(failedHealth.statusCode).toBe(503);

      healthState = 'ready';
      const okHealth = await app.inject({ method: 'GET', url: '/healthz' });
      expect(okHealth.statusCode).toBe(200);

      const adminToken = app.jwt.sign({ telegramId: 777, role: 'admin' });
      const authHeaders = {
        authorization: `Bearer ${adminToken}`,
        'x-requested-with': 'RebeccaWebApp',
      };

      // Non-forum auto-create returns HTTP 400 WITH machine-readable `code`
      const notForumRes = await app.inject({
        method: 'POST',
        url: '/api/admin/report-group/auto-create-topics',
        headers: authHeaders,
        payload: { locale: 'en' },
      });
      expect(notForumRes.statusCode).toBe(400);
      expect(notForumRes.json()).toMatchObject({
        ok: false,
        code: 'REPORT_GROUP_NOT_FORUM',
      });

      // Partial creation returns HTTP 200 so UI hydrates created topics and shows partial summary
      mode = 'partial';
      const partialRes = await app.inject({
        method: 'POST',
        url: '/api/admin/report-group/auto-create-topics',
        headers: authHeaders,
        payload: { locale: 'en' },
      });
      expect(partialRes.statusCode).toBe(200);
      expect(partialRes.json()).toMatchObject({
        ok: false,
        created: { purchases: 77 },
      });

      // Connection test error returns classified `code` (no raw grammY error leak)
      const testRes = await app.inject({
        method: 'POST',
        url: '/api/admin/report-group/test',
        headers: authHeaders,
        payload: { topic: 'connection', locale: 'en' },
      });
      expect(testRes.statusCode).toBe(400);
      expect(testRes.json()).toMatchObject({
        ok: false,
        code: 'REPORT_GROUP_UNREACHABLE',
      });
    } finally {
      await app.close();
    }
  });

  it('P1-WebApp-9 & P2-8: checkoutReducer resets isProcessing, errorMessages maps GA codes, and ReportGroupModal renders cleanly under SSR', () => {
    const busyState = { ...initialCheckoutState, step: 'review' as const, isProcessing: true };
    expect(
      checkoutReducer(busyState, {
        type: 'CREATE_SUCCESS',
        checkout: { checkoutId: 'chk_2' } as never,
      }).isProcessing
    ).toBe(false);
    expect(
      checkoutReducer(busyState, { type: 'CREATE_INSUFFICIENT_BALANCE', deficit: 5000 })
        .isProcessing
    ).toBe(false);
    expect(checkoutReducer(busyState, { type: 'CREATE_ERROR', message: 'fail' }).isProcessing).toBe(
      false
    );

    const tStub = (k: string) => `t:${k}`;
    expect(
      mapApiErrorToMessage(new ApiClientError('raw', 409, 'PURCHASE_QUOTE_CHANGED'), tStub as never)
    ).toBe('t:user.shop.priceChangedRetry');
    expect(
      mapApiErrorToMessage(
        new ApiClientError('raw', 409, 'FIRST_PURCHASE_ALREADY_USED'),
        tStub as never
      )
    ).toBe('t:user.shop.priceChangedRetry');
    expect(
      mapApiErrorToMessage(
        new ApiClientError('raw', 409, 'CONFIG_DISABLED_CANNOT_RENEW'),
        tStub as never
      )
    ).toBe('t:user.services.addonUnavailableDisabled');

    const qc = new QueryClient();
    const html = renderToStaticMarkup(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(
          LanguageProvider,
          { initialLocale: 'fa' },
          React.createElement(ReportGroupModal, {
            isOpen: true,
            onClose: () => undefined,
            onNotify: () => undefined,
          })
        )
      )
    );
    expect(html.length).toBeGreaterThan(100);
  });
});
