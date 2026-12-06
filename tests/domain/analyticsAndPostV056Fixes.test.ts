import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resolveSafeTimezone } from '../../src/domain/services/AnalyticsService.js';
import { CleanupService } from '../../src/domain/services/CleanupService.js';
import { safeFormattingTransformer } from '../../src/telegram/rendering.js';
import { validateTelegramHtml } from '../../src/telegram/richHtml.js';
import { renderAdminAnalyticsReportScreen } from '../../src/telegram/admin/adminHome.js';
import { registerAdminChannelBotRoutes } from '../../src/telegram/features/admin/channelRoutes.js';
import { registerAdminInputMiddleware } from '../../src/telegram/admin/adminInput.js';
import { createBotHarness, createMockServices } from '../telegram/helpers/botHarness.js';

describe('Post-v0.5.6 Analytics & Bugfix Regressions', () => {
  it('validates IANA timezones safely in AnalyticsService and falls back to Asia/Tehran', () => {
    expect(resolveSafeTimezone('Asia/Tehran')).toBe('Asia/Tehran');
    expect(resolveSafeTimezone('UTC')).toBe('UTC');
    expect(resolveSafeTimezone('Europe/Berlin')).toBe('Europe/Berlin');
    expect(resolveSafeTimezone("Asia/Tehran'; DROP TABLE users; --")).toBe('Asia/Tehran');
    expect(resolveSafeTimezone('Invalid/Not_A_Zone')).toBe('Asia/Tehran');
    expect(resolveSafeTimezone('')).toBe('Asia/Tehran');
  });

  it('uses explicit UTC-to-local literal SQL expression in AnalyticsService so PostgreSQL GROUP BY never fails', () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'src/domain/services/AnalyticsService.ts'),
      'utf8'
    );
    expect(src).toContain("AT TIME ZONE 'UTC') AT TIME ZONE ${TIMEZONE_SQL_LITERAL}");
    expect(src).not.toContain('AT TIME ZONE ${TIMEZONE}');
  });

  it('allows explicit on_hold deletion in CleanupService while protecting expired configs renewed into on_hold', async () => {
    const capturedAbortFns: Array<(live: { status: string; expire: number | null }) => boolean> =
      [];

    const makeCleanup = (panelStatus: string) =>
      new CleanupService({
        configService: {
          getConfigById: vi.fn().mockResolvedValue({
            id: `cfg_${panelStatus}`,
            telegramId: 100,
            panelId: 'legacy',
            serviceId: 1,
            configUsername: `u_${panelStatus}`,
            panelStatus,
            cleanupHoldUntil: null,
          }),
          deleteConfigCompletely: vi.fn(
            async (
              _username: string,
              _panelId: string,
              opts?: {
                abortIfRemote?: (live: { status: string; expire: number | null }) => boolean;
              }
            ) => {
              if (opts?.abortIfRemote) capturedAbortFns.push(opts.abortIfRemote);
              return true;
            }
          ),
        } as never,
      });

    // Mock getDb() for the intent/refund checks & audit log insert
    const dbMod = await import('../../src/infra/db.js');
    const selectChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue([]),
    };
    const insertChain = {
      values: vi.fn().mockResolvedValue(undefined),
    };
    const spy = vi.spyOn(dbMod, 'getDb').mockReturnValue({
      select: vi.fn().mockReturnValue(selectChain),
      insert: vi.fn().mockReturnValue(insertChain),
    } as never);

    try {
      await makeCleanup('expired').executeExpiredCleanup({
        configIds: ['cfg_expired'],
        verifyLivePanel: true,
        actorTelegramId: 1,
      });
      await makeCleanup('on_hold').executeExpiredCleanup({
        configIds: ['cfg_on_hold'],
        verifyLivePanel: true,
        actorTelegramId: 1,
      });
    } finally {
      spy.mockRestore();
    }

    expect(capturedAbortFns).toHaveLength(2);
    const [expiredGuard, onHoldGuard] = capturedAbortFns;
    // Expired config renewed into on_hold MUST be aborted (protected)
    expect(expiredGuard!({ status: 'on_hold', expire: null })).toBe(true);
    expect(expiredGuard!({ status: 'active', expire: null })).toBe(true);
    expect(expiredGuard!({ status: 'expired', expire: 1 })).toBe(false);
    // Explicitly selected on_hold config is allowed when still on_hold, but still aborts if activated
    expect(onHoldGuard!({ status: 'on_hold', expire: null })).toBe(false);
    expect(onHoldGuard!({ status: 'active', expire: null })).toBe(true);
  });

  it('retries editMessageMedia and sendMediaGroup as plain text on Telegram entity parse errors', async () => {
    const transformer = safeFormattingTransformer({ upgradeMarkdownToHtml: true });

    const editCalls: Array<Record<string, unknown>> = [];
    const editPrev = vi.fn(async (_method: string, payload: unknown) => {
      const rec = payload as Record<string, unknown>;
      editCalls.push(rec);
      if (editCalls.length === 1) {
        return {
          ok: false as const,
          error_code: 400,
          description: "Bad Request: can't parse entities: Can't find end of tag",
        };
      }
      return { ok: true as const, result: true };
    });

    await transformer(editPrev as never, 'editMessageMedia', {
      chat_id: 1,
      message_id: 2,
      media: {
        type: 'photo',
        media: 'file_123',
        caption: '<b>broken',
        parse_mode: 'HTML',
      },
    } as never);

    expect(editCalls).toHaveLength(2);
    const retryMedia = editCalls[1]?.media as Record<string, unknown>;
    expect(retryMedia.parse_mode).toBeUndefined();
    expect(retryMedia.caption).toBe('broken');

    const groupCalls: Array<Record<string, unknown>> = [];
    const groupPrev = vi.fn(async (_method: string, payload: unknown) => {
      const rec = payload as Record<string, unknown>;
      groupCalls.push(rec);
      if (groupCalls.length === 1) {
        throw new Error("Bad Request: can't parse entities");
      }
      return { ok: true as const, result: [] };
    });

    await transformer(groupPrev as never, 'sendMediaGroup', {
      chat_id: 1,
      media: [{ type: 'photo', media: 'f1', caption: '<b>hi</b>', parse_mode: 'HTML' }],
    } as never);

    expect(groupCalls).toHaveLength(2);
    const retryGroupMedia = groupCalls[1]?.media as Array<Record<string, unknown>>;
    expect(retryGroupMedia[0]?.parse_mode).toBeUndefined();
    expect(retryGroupMedia[0]?.caption).toBe('hi');
  });

  it('preserves the channel post publish confirmation screen after ch:post admin input (returns handled, not done)', async () => {
    const createPost = vi.fn().mockResolvedValue({
      id: 'cp_test_1',
      channelId: 'ch_1',
      text: '<b>Hello Channel</b>',
      status: 'draft',
    });
    const dispatchRoute = vi.fn().mockResolvedValue(true);

    const harness = createBotHarness({
      services: createMockServices({
        isAdmin: vi.fn().mockReturnValue(true),
        channelPostService: {
          createPost,
          getChannel: vi.fn().mockResolvedValue({ id: 'ch_1', chatId: '-1001', title: 'News' }),
          listChannels: vi.fn().mockResolvedValue([]),
          listPosts: vi.fn().mockResolvedValue([]),
        } as never,
      }),
    });

    registerAdminInputMiddleware(harness.bot, dispatchRoute);
    registerAdminChannelBotRoutes();

    // Seed active `ch:post` input prompt in session
    harness.setSession(1, {
      adminInput: {
        kind: 'ch:post',
        payload: { channelId: 'ch_1' },
        returnRoute: 'adm:ch:v:ch_1',
        createdAt: Date.now(),
      },
    });

    await harness.sendText('Hello Channel', { userId: 1, locale: 'fa' });

    expect(createPost).toHaveBeenCalledTimes(1);
    // Must NOT redirect back to channel detail and wipe out the preview confirmation screen
    expect(dispatchRoute).not.toHaveBeenCalled();

    const sent = harness.callsFor('sendMessage').at(-1)?.payload;
    expect(String(sent?.text ?? '')).toContain('پیش‌نمایش پست');
  });

  it('renders localized Persian package specs, RTL funnel arrows, and wallet top-ups in Telegram analytics report', async () => {
    const harness = createBotHarness({
      services: createMockServices({
        analyticsService: {
          getReport: vi.fn().mockResolvedValue({
            range: '30d',
            days: 30,
            dailySeries: [
              {
                date: '2026-12-05',
                revenue: 1_051_500,
                topups: 1_903_941,
                newUsers: 6,
                purchases: 8,
                trials: 3,
              },
            ],
            funnel: {
              botStarts: 6,
              webappOpens: 2,
              shopEnters: 1,
              checkoutStarts: 2,
              purchaseConfirms: 8,
              purchaseFailed: 0,
              trialClaims: 3,
              trialConverted: 1,
              wheelSpins: 5,
              referralSignups: 0,
            },
            topPackages: [{ packageName: '50 GB · 30d', count: 8, revenue: 1_051_500 }],
            paymentBreakdown: [
              { method: 'forapp_card', count: 5, amount: 358_560, kind: 'topup' },
              { method: 'wallet_purchase', count: 8, amount: 1_051_500, kind: 'purchase' },
            ],
            serviceStatuses: { active: 10 },
          }),
        } as never,
      }),
    });

    harness.bot.callbackQuery('test:analytics', async (ctx) => {
      await renderAdminAnalyticsReportScreen(ctx, '30d');
    });

    await harness.sendCallback('test:analytics', { userId: 1, locale: 'fa' });

    const rendered =
      harness.callsFor('editMessageText').at(-1)?.payload ??
      harness.callsFor('sendMessage').at(-1)?.payload;
    const html = String(rendered?.text ?? '');
    expect(validateTelegramHtml(html).valid).toBe(true);
    expect(html).toContain('۵۰ گیگ · ۳۰ روز');
    expect(html).not.toContain('50 GB · 30d');
    expect(html).toContain('۱٬۰۵۱٬۵۰۰');
    expect(html).toContain('۱٬۹۰۳٬۹۴۱');
    expect(html).toContain('۱ ← ۲ ← ۸');
    expect(html).toContain('۳ ← ۱');
  });

  it('keeps WebApp DetailedAnalyticsPanel X-axis LTR-aligned and CleanupModal prune labels synced with dataPruning tables', () => {
    const analyticsSrc = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'webapp/src/features/admin/overview/components/DetailedAnalyticsPanel.tsx'
      ),
      'utf8'
    );
    expect(analyticsSrc).toContain(
      'className="flex items-center justify-between text-[10px] text-ink-muted pt-1.5 pl-10 pr-2 tnum"'
    );

    const cleanupSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'webapp/src/features/admin/cleanup/CleanupModal.tsx'),
      'utf8'
    );
    for (const table of [
      'config_mutation_leases',
      'grammy_sessions',
      'purchase_checkouts',
      'scheduled_message_deletions',
      'forapp_deposits',
      'broadcast_jobs',
      'bulk_gift_jobs',
      'payment_orders',
      'notification_deliveries',
      'audit_logs',
    ]) {
      expect(cleanupSrc).toContain(`${table}:`);
    }
  });
});
