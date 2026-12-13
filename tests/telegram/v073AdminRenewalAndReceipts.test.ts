import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerSubscriptionRoutes } from '../../src/telegram/features/subscriptions/routes.js';
import { registerReceiptAdminRoutes } from '../../src/telegram/features/admin/receiptRoutes.js';
import { registerAdminUserRoutes } from '../../src/telegram/features/admin/userRoutes.js';
import { sendAdminConfigRenewNotification } from '../../src/telegram/features/admin/adminNotifications.js';
import { attachAdminRouter } from '../../src/telegram/admin/adminRouter.js';
import { resetActionCooldowns } from '../../src/telegram/middleware/actionCooldown.js';
import { packageCatalogToken } from '../../src/telegram/packageCatalog.js';
import {
  createBotHarness,
  createMockServices,
  extractCallbackDataList,
} from './helpers/botHarness.js';

afterEach(() => {
  resetActionCooldowns();
});

describe('v0.7.3 Telegram Admin Renewal Safeguards & Unified ForApp Receipt Details', () => {
  it('routes admin insufficient-balance renewal to target user balance management instead of admin self-topup', async () => {
    const adminId = 99999;
    const targetUserId = 424242;
    const pkg = {
      id: 'pkg_50gb',
      name: '50 GB · 30d',
      gbAmount: 50,
      durationDays: 30,
      price: 150_000,
      enabled: true,
      panelId: 'legacy',
      serviceId: 1,
    };

    const services = createMockServices({
      isAdmin: vi.fn((id: number) => id === adminId),
      pricingService: {
        getPackages: vi.fn().mockReturnValue([pkg]),
      },
      configService: {
        getConfigById: vi.fn().mockResolvedValue({
          id: 'uc_target_1',
          telegramId: targetUserId,
          panelId: 'legacy',
          serviceId: 1,
          configUsername: 'h_424242_1',
          userLabel: null,
          panelStatus: 'expired',
          panelDataLimit: 50 * 1024 ** 3,
          panelUsedTraffic: 50 * 1024 ** 3,
          panelExpire: 1_700_000_000,
          autoRenewEnabled: false,
        }),
      },
      walletService: {
        getAvailableBalance: vi.fn().mockResolvedValue(20_000),
      },
    });

    const harness = createBotHarness({ services });
    registerSubscriptionRoutes(harness.bot);

    const token = packageCatalogToken([pkg]);
    await harness.sendCallback(`r:p:uc_target_1:0:${token}`, { userId: adminId, messageId: 10 });

    const editCall =
      harness.callsFor('editMessageText').at(-1) ?? harness.callsFor('sendMessage').at(-1);
    expect(editCall).toBeDefined();
    const text = String(editCall?.payload.text ?? '');
    const callbacks = extractCallbackDataList(editCall?.payload.reply_markup);

    expect(text).toContain(String(targetUserId));
    expect(callbacks).not.toContain('topup:direct');
    expect(callbacks).toContain(`adm:usr:bal:${targetUserId}`);
  });

  it('records admin_config_renewed audit and notifies target user when admin confirms renewal in Telegram', async () => {
    const adminId = 99999;
    const targetUserId = 424242;
    const recordAuditSpy = vi.fn().mockResolvedValue(undefined);

    const services = createMockServices({
      isAdmin: vi.fn((id: number) => id === adminId),
      purchaseCheckoutService: {
        claim: vi.fn().mockResolvedValue({
          id: 'co_admin_renew_1',
          telegramId: targetUserId,
          kind: 'renew_config',
          configId: 'uc_target_1',
          panelId: 'legacy',
          serviceId: 1,
          packageId: 'pkg_50gb',
          packageName: '50 GB · 30d',
          gbAmount: 50,
          durationDays: 30,
          amount: 150_000,
          quotedAmount: 150_000,
        }),
        complete: vi.fn().mockResolvedValue(undefined),
      },
      configService: {
        getConfigById: vi.fn().mockResolvedValue({
          id: 'uc_target_1',
          telegramId: targetUserId,
          panelId: 'legacy',
          serviceId: 1,
          configUsername: 'h_424242_1',
          userLabel: 'Phone',
          panelStatus: 'active',
          panelDataLimit: 50 * 1024 ** 3,
          panelUsedTraffic: 0,
          panelExpire: Math.floor(Date.now() / 1000) + 30 * 86400,
          autoRenewEnabled: false,
        }),
      },
      walletService: {
        executePurchaseSaga: vi.fn().mockResolvedValue({ configUsername: 'h_424242_1' }),
        getAvailableBalance: vi.fn().mockResolvedValue(50_000),
      },
      userService: {
        recordAdminAction: recordAuditSpy,
      },
    });

    const harness = createBotHarness({ services });
    registerSubscriptionRoutes(harness.bot);

    await harness.sendCallback('renew:confirm:co_admin_renew_1', {
      userId: adminId,
      messageId: 12,
    });

    expect(services.walletService.executePurchaseSaga).toHaveBeenCalledWith(
      expect.objectContaining({
        telegramId: targetUserId,
        allowAdminOverride: true,
      })
    );
    expect(recordAuditSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        actorTelegramId: adminId,
        action: 'admin_config_renewed',
        targetTelegramId: targetUserId,
      })
    );
    const userNotice = harness
      .callsFor('sendMessage')
      .find((c) => Number(c.payload.chat_id) === targetUserId);
    expect(userNotice).toBeDefined();
    expect(String(userNotice?.payload.text ?? '')).toContain('h_424242_1');
  });

  it('displays confirmed ForApp auto-deposit detail via adm:rcpt:va without void button', async () => {
    const adminId = 99999;

    const services = createMockServices({
      isAdmin: vi.fn((id: number) => id === adminId),
      walletService: {
        getUnifiedTopupById: vi.fn().mockResolvedValue({
          id: 'fad_1796973534475_d9df1d58',
          telegramId: 70960823,
          amount: 150_157,
          photoFileId: '',
          mediaType: 'forapp',
          status: 'approved',
          reviewedBy: null,
          createdAt: new Date('2026-12-11T07:18:54Z'),
          updatedAt: new Date('2026-12-11T07:18:54Z'),
          source: 'forapp_auto',
          bankName: 'بانک صادرات',
          forappCode: '570',
          matchedOrderId: 'po_1796973403491_9d187887',
          rawBody: 'واریز 1,501,570 ریال',
        }),
      },
    });

    const harness = createBotHarness({ services });
    registerReceiptAdminRoutes(harness.bot);
    attachAdminRouter(harness.bot);

    await harness.sendCallback('adm:rcpt:va:fad_1796973534475_d9df1d58:1', {
      userId: adminId,
      messageId: 15,
    });

    const editCall =
      harness.callsFor('editMessageText').at(-1) ?? harness.callsFor('sendMessage').at(-1);
    expect(editCall).toBeDefined();
    const text = String(editCall?.payload.text ?? '');
    const callbacks = extractCallbackDataList(editCall?.payload.reply_markup);

    expect(text).toContain('بانک صادرات');
    expect(text).toContain('570');
    expect(callbacks).toContain('adm:usr:v:70960823');
    // Immutable ForApp deposit must NOT offer manual receipt void button
    expect(callbacks.some((c) => c.startsWith('rcpt:vp:'))).toBe(false);
  });

  it('supports source filters in Telegram approved receipt history without duplicate status emojis', async () => {
    const adminId = 99999;
    const listTopupsPageSpy = vi.fn().mockResolvedValue({
      items: [
        {
          id: 'fad_1796973534475_d9df1d58',
          telegramId: 70960823,
          amount: 150_157,
          status: 'approved',
          source: 'forapp_manual',
          reviewedBy: adminId,
          bankName: 'بانک صادرات',
          createdAt: new Date('2026-12-11T07:18:54Z'),
        },
      ],
      total: 1,
      page: 1,
      totalPages: 1,
      pendingCount: 0,
    });

    const services = createMockServices({
      isAdmin: vi.fn((id: number) => id === adminId),
      walletService: {
        listTopupsPage: listTopupsPageSpy,
      },
    });

    const harness = createBotHarness({ services });
    registerReceiptAdminRoutes(harness.bot);
    attachAdminRouter(harness.bot);

    await harness.sendCallback('adm:rcpt:hs:forapp', { userId: adminId, messageId: 18 });

    expect(listTopupsPageSpy).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'approved', source: 'forapp' })
    );
    const editCall =
      harness.callsFor('editMessageText').at(-1) ?? harness.callsFor('sendMessage').at(-1);
    const callbacks = extractCallbackDataList(editCall?.payload.reply_markup);
    expect(callbacks).toContain('adm:rcpt:hs:all');
    expect(callbacks).toContain('adm:rcpt:hs:manual');
    expect(callbacks).toContain('adm:rcpt:hs:forapp');

    // Verify no duplicate `⚡ 🧾` emoji anywhere on rendered buttons
    const markupJson = JSON.stringify(editCall?.payload.reply_markup ?? {});
    expect(markupJson).not.toContain('⚡ 🧾');
    expect(markupJson).toContain('admin_receipt_forapp_queue_item_label');
  });

  it('renders localized subscription status in admin user services view and localizes custom renewal notice', async () => {
    const adminId = 99999;
    const targetUserId = 9018257015;
    const services = createMockServices({
      isAdmin: vi.fn((id: number) => id === adminId),
      translationService: {
        get: vi.fn((key: string, _locale?: string, vars?: Record<string, unknown>) => {
          if (key === 'subscription_state_active') return 'فعال';
          if (!vars || Object.keys(vars).length === 0) return key;
          const serialized = Object.entries(vars)
            .map(([k, v]) => `${k}=${String(v)}`)
            .join(',');
          return `${key}[${serialized}]`;
        }),
      },
      configService: {
        listConfigsForOwner: vi.fn().mockResolvedValue([
          {
            id: 'uc_1',
            telegramId: targetUserId,
            panelId: 'legacy',
            serviceId: 1,
            configUsername: 'h_9018257015_3560',
            panelStatus: 'active',
            panelDataLimit: 50 * 1024 ** 3,
            panelUsedTraffic: 1024 ** 3,
            panelExpire: Math.floor(Date.now() / 1000) + 15 * 86400,
            createdAt: new Date('2026-12-10T00:00:00Z'),
          },
        ]),
        getRemoteConfigDetail: vi.fn().mockResolvedValue({
          status: 'active',
          data_limit: 50 * 1024 ** 3,
          used_traffic: 1024 ** 3,
          expire: Math.floor(Date.now() / 1000) + 15 * 86400,
        }),
      },
    });

    const harness = createBotHarness({ services });
    registerAdminUserRoutes(harness.bot);
    attachAdminRouter(harness.bot);

    await harness.sendCallback(`adm:usr:sub:${targetUserId}:1`, {
      userId: adminId,
      messageId: 21,
    });

    const editCall =
      harness.callsFor('editMessageText').at(-1) ?? harness.callsFor('sendMessage').at(-1);
    const text = String(editCall?.payload.text ?? '');
    // Uses localized Persian status ("فعال") rather than raw English `"active"`
    expect(text).toContain('*subscription_status_label:* فعال');
    expect(text).not.toContain('*subscription_status_label:* active');

    // Custom renewal push notice uses target user's locale for custom package formatting
    const sendMessageSpy = vi.fn().mockResolvedValue({ message_id: 77 });
    await sendAdminConfigRenewNotification(
      { sendMessage: sendMessageSpy },
      {
        userService: { getLocale: vi.fn().mockResolvedValue('fa') } as never,
        translationService: {
          getDefaultLocale: () => 'fa',
          get: (key: string, _locale: string, vars?: Record<string, string | number>) => {
            if (key === 'custom_package_name') return `${vars?.gb} گیگ · ${vars?.days} روز`;
            return key;
          },
        } as never,
      },
      {
        telegramId: targetUserId,
        configId: 'uc_1',
        configUsername: 'h_9018257015_3560',
        packageName: '50 GB · 30d',
        gbAmount: 50,
        durationDays: 30,
        isCustom: true,
        amount: 150_000,
        balanceAfter: 50_000,
      }
    );
    expect(sendMessageSpy).toHaveBeenCalledTimes(1);
    expect(String(sendMessageSpy.mock.calls[0]?.[1] ?? '')).toContain('۵۰ گیگ · ۳۰ روز');
  });

  it('displays card number and void metadata on voided receipts and localizes rejected/group-cleared audit actions', async () => {
    const adminId = 99999;
    const services = createMockServices({
      isAdmin: vi.fn((id: number) => id === adminId),
      walletService: {
        getUnifiedTopupById: vi.fn().mockResolvedValue({
          id: 'rec_1795284580696_77bb',
          telegramId: 70960823,
          amount: 100_000,
          photoFileId: 'p1',
          mediaType: 'photo',
          status: 'voided',
          cardNumber: '6037698111306846',
          reviewedBy: adminId,
          voidedBy: adminId,
          voidedAt: new Date('2026-12-12T10:00:00Z'),
          voidReason: 'جهت تست',
          createdAt: new Date('2026-12-11T10:00:00Z'),
          updatedAt: new Date('2026-12-12T10:00:00Z'),
          source: 'manual_receipt',
        }),
      },
      userService: {
        listAuditLogsForUser: vi.fn().mockResolvedValue({
          logs: [
            {
              id: 'aud_1',
              actorTelegramId: adminId,
              action: 'topup_receipt_rejected_with_reason',
              entityType: 'topup_receipt',
              entityId: 'rec_1',
              metadata: JSON.stringify({ reason: 'unclear' }),
              createdAt: new Date('2026-12-12T10:00:00Z'),
            },
            {
              id: 'aud_2',
              actorTelegramId: adminId,
              action: 'user_group_cleared',
              entityType: 'user',
              entityId: '70960823',
              metadata: null,
              createdAt: new Date('2026-12-12T09:00:00Z'),
            },
            {
              id: 'aud_3',
              actorTelegramId: adminId,
              action: 'admin_resolve_manual_review_intent',
              entityType: 'purchase_intent',
              entityId: 'pi_1',
              metadata: null,
              createdAt: new Date('2026-12-12T08:00:00Z'),
            },
          ],
          total: 3,
          totalPages: 1,
          page: 1,
        }),
      },
    });

    const harness = createBotHarness({ services });
    registerReceiptAdminRoutes(harness.bot);
    registerAdminUserRoutes(harness.bot);
    attachAdminRouter(harness.bot);

    await harness.sendCallback('adm:rcpt:va:rec_1795284580696_77bb:1', {
      userId: adminId,
      messageId: 30,
    });
    const receiptText = String(
      (harness.callsFor('editMessageText').at(-1) ?? harness.callsFor('sendMessage').at(-1))
        ?.payload.text ?? ''
    );
    expect(receiptText).toContain('6037');
    expect(receiptText).toContain('جهت تست');
    expect(receiptText).toContain('admin_receipt_void_reason_label');

    harness.clearCalls();
    await harness.sendCallback('adm:usr:rep:audit:70960823:1', {
      userId: adminId,
      messageId: 31,
    });
    const auditText = String(
      (harness.callsFor('editMessageText').at(-1) ?? harness.callsFor('sendMessage').at(-1))
        ?.payload.text ?? ''
    );
    expect(auditText).toContain('admin_user_audit_action_receipt_rejected');
    expect(auditText).toContain('admin_user_audit_action_group_cleared');
    expect(auditText).toContain('admin_user_audit_action_manual_review_resolved');
    expect(auditText).not.toContain('topup receipt rejected with reason');
  });
});
