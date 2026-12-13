import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createWebAppServer } from '../../src/webapp/server/server.js';
import { PurchaseInProgressError } from '../../src/domain/services/WalletContracts.js';
import {
  createMockAdminServices,
  createResettableRateLimitStore,
  createTestConfig,
  withWebAppClientHeaders,
} from './helpers/webappTestHarness.js';
import { Providers } from '../../webapp/src/app/providers.js';
import { formatAuditEntry } from '../../webapp/src/shared/lib/auditFormatters.js';
import { formatTransactionDescription } from '../../webapp/src/shared/lib/transactionFormatters.js';
import { ReceiptCard } from '../../webapp/src/features/admin/receipts/components/ReceiptCard.js';
import { ReceiptDetailModal } from '../../webapp/src/features/admin/receipts/components/ReceiptDetailModal.js';
import { UserDossierModal } from '../../webapp/src/features/admin/users/components/UserDossierModal.js';
import { UserTable } from '../../webapp/src/features/admin/users/components/UserTable.js';

describe('v0.7.3 Admin Paid Renewal, Unified ForApp Receipts & WebApp UI Polish', () => {
  let app: FastifyInstance;
  let adminCookie: string;
  const rateLimits = createResettableRateLimitStore();
  const {
    mockServices,
    mockWalletService,
    mockUserService,
    mockConfigService,
    mockPricingService,
  } = createMockAdminServices();
  const mockConfig = createTestConfig();

  beforeAll(async () => {
    app = withWebAppClientHeaders(
      await createWebAppServer(mockConfig, mockServices, {
        serveStatic: false,
        rateLimitStore: rateLimits.Store,
      })
    );
    adminCookie = app.jwt.sign({ telegramId: 12345, role: 'admin' });
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  it('forwards source filter on GET /api/admin/receipts and blocks manual action on fad_ ForApp deposits', async () => {
    (mockWalletService as Record<string, unknown>).listTopupsPage = vi.fn().mockResolvedValue({
      items: [
        {
          id: 'fad_1796973534475_d9df1d58',
          telegramId: 70960823,
          amount: 150_157,
          photoFileId: '',
          mediaType: 'forapp',
          status: 'approved',
          reviewedBy: null,
          source: 'forapp_auto',
          bankName: 'بانک صادرات',
          forappCode: '570',
          matchedOrderId: 'po_1234_abcd',
          rawBody: 'واریز 1,501,570 ریال',
          createdAt: new Date('2026-12-11T07:18:54Z'),
          updatedAt: new Date('2026-12-11T07:18:54Z'),
          user: { username: 'ali', firstName: 'Ali', lastName: null, balance: 150_157 },
        },
      ],
      total: 1,
      page: 1,
      totalPages: 1,
      pendingCount: 0,
    });

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/admin/receipts?status=approved&source=forapp',
      cookies: { session: adminCookie },
    });
    expect(listRes.statusCode).toBe(200);
    const body = listRes.json();
    expect(body.items[0]).toMatchObject({
      id: 'fad_1796973534475_d9df1d58',
      source: 'forapp_auto',
      bankName: 'بانک صادرات',
      forappCode: '570',
    });

    const actionRes = await app.inject({
      method: 'POST',
      url: '/api/admin/receipts/fad_1796973534475_d9df1d58/action',
      cookies: { session: adminCookie },
      payload: { action: 'void' },
    });
    expect(actionRes.statusCode).toBe(400);
    expect(actionRes.json().code).toBe('FORAPP_DEPOSIT_IMMUTABLE');

    // Uppercase FAD_ ID must also be rejected as immutable
    const upperActionRes = await app.inject({
      method: 'POST',
      url: '/api/admin/receipts/FAD_1796973534475_D9DF1D58/action',
      cookies: { session: adminCookie },
      payload: { action: 'approve' },
    });
    expect(upperActionRes.statusCode).toBe(400);
    expect(upperActionRes.json().code).toBe('FORAPP_DEPOSIT_IMMUTABLE');

    // Batch approve cleanly skips automated fad_ deposit IDs without touching approveTopup
    const approveSpy = vi.fn();
    (mockWalletService as Record<string, unknown>).approveTopup = approveSpy;
    const batchRes = await app.inject({
      method: 'POST',
      url: '/api/admin/receipts/batch-action',
      cookies: { session: adminCookie },
      payload: { ids: ['fad_1796973534475_d9df1d58'], action: 'approve' },
    });
    expect(batchRes.statusCode).toBe(200);
    expect(batchRes.json().approvedCount).toBe(0);
    expect(approveSpy).not.toHaveBeenCalled();
  });

  it('serves renewal options priced against target user wallet and executes paid renewal with audit + notice', async () => {
    mockConfigService.listConfigsForOwner.mockResolvedValue([
      {
        id: 'uc_target_1',
        telegramId: 424242,
        panelId: 'legacy',
        serviceId: 1,
        configUsername: 'h_424242_1',
        userLabel: 'Phone',
        subUrl: 'https://sub.example.test/h_424242_1',
        panelStatus: 'active',
        panelDataLimit: 50 * 1024 ** 3,
        panelUsedTraffic: 10 * 1024 ** 3,
        panelExpire: Math.floor(Date.now() / 1000) + 5 * 86400,
        panelOnHoldExpireDuration: null,
        autoRenewEnabled: false,
        isClaimed: true,
        createdAt: new Date('2026-11-01T00:00:00Z'),
      },
    ]);
    mockPricingService.getPackages.mockReturnValue([
      {
        id: 'pkg_50gb',
        name: '50 GB · 30d',
        gbAmount: 50,
        durationDays: 30,
        price: 150_000,
        enabled: true,
        panelId: 'legacy',
        serviceId: 1,
      },
    ]);
    (mockWalletService as Record<string, unknown>).getAvailableBalance = vi
      .fn()
      .mockResolvedValue(50_000);

    // 1. Options show exact shortfall when target user balance is insufficient
    const optRes = await app.inject({
      method: 'GET',
      url: '/api/admin/users/424242/configs/h_424242_1/renewal-options',
      cookies: { session: adminCookie },
    });
    expect(optRes.statusCode).toBe(200);
    const optBody = optRes.json();
    expect(optBody.wallet.availableBalance).toBe(50_000);
    expect(optBody.packages[0]).toMatchObject({
      id: 'pkg_50gb',
      effectivePrice: 150_000,
      canAfford: false,
      shortfall: 100_000,
    });

    // 2. Attempting paid renewal when target user is short returns 400 INSUFFICIENT_BALANCE
    const shortRes = await app.inject({
      method: 'POST',
      url: '/api/admin/users/424242/configs/h_424242_1/renew',
      cookies: { session: adminCookie },
      payload: { mode: 'package', packageId: 'pkg_50gb' },
    });
    expect(shortRes.statusCode).toBe(400);
    expect(shortRes.json()).toMatchObject({
      code: 'INSUFFICIENT_BALANCE',
      shortfall: 100_000,
    });

    // 3. With sufficient user balance, renewal charges target user's wallet & records admin audit
    (mockWalletService as Record<string, unknown>).getAvailableBalance = vi
      .fn()
      .mockResolvedValueOnce(200_000)
      .mockResolvedValueOnce(50_000);
    (mockWalletService as Record<string, unknown>).executePurchaseSaga = vi
      .fn()
      .mockResolvedValue({ configUsername: 'h_424242_1' });
    const recordAuditSpy = vi.fn().mockResolvedValue(undefined);
    (mockUserService as Record<string, unknown>).recordAdminAction = recordAuditSpy;

    const okRes = await app.inject({
      method: 'POST',
      url: '/api/admin/users/424242/configs/h_424242_1/renew',
      cookies: { session: adminCookie },
      payload: { mode: 'package', packageId: 'pkg_50gb', notifyUser: true },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json()).toMatchObject({
      success: true,
      configUsername: 'h_424242_1',
      amount: 150_000,
      balanceAfter: 50_000,
    });
    expect((mockWalletService as Record<string, unknown>).executePurchaseSaga).toHaveBeenCalledWith(
      expect.objectContaining({
        telegramId: 424242,
        type: 'renew_config',
        amount: 150_000,
        allowAdminOverride: true,
      })
    );
    expect(recordAuditSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        actorTelegramId: 12345,
        action: 'admin_config_renewed',
        targetTelegramId: 424242,
        entityId: 'uc_target_1',
      })
    );

    // 4. Authoritative custom quote via ?customGb= and 202 PURCHASE_OUTCOME_PENDING handling
    (mockServices.translationService as unknown as Record<string, unknown>).getSetting = vi.fn(
      (key: string, fb = '') => (key === 'custom_volume_enabled' ? 'true' : fb)
    );
    (mockServices.translationService as unknown as Record<string, unknown>).getSettingNum = vi.fn(
      (_k: string, fb = 0) => fb
    );
    (mockPricingService as Record<string, unknown>).resolveCustomPriceWithDiscount = vi
      .fn()
      .mockReturnValue({
        originalPrice: 400_000,
        effectivePrice: 360_000,
        discountAmount: 40_000,
        groupDiscountPercent: 10,
        activeDiscountTitle: 'Flash 10%',
        pricePerGb: 4_500,
        pricePerDay: 0,
      });
    (mockWalletService as Record<string, unknown>).getAvailableBalance = vi
      .fn()
      .mockResolvedValue(400_000);

    const customOptRes = await app.inject({
      method: 'GET',
      url: '/api/admin/users/424242/configs/h_424242_1/renewal-options?customGb=80',
      cookies: { session: adminCookie },
    });
    expect(customOptRes.statusCode).toBe(200);
    expect(customOptRes.json().customVolume.quote).toMatchObject({
      gbAmount: 80,
      originalPrice: 400_000,
      effectivePrice: 360_000,
      discountAmount: 40_000,
      canAfford: true,
      shortfall: 0,
    });

    const pendingErr = Object.assign(new Error('pending verification'), {
      name: 'PurchaseOutcomePendingError',
      code: 'PURCHASE_OUTCOME_PENDING',
    });
    (mockWalletService as Record<string, unknown>).executePurchaseSaga = vi
      .fn()
      .mockRejectedValue(pendingErr);
    const pendingRes = await app.inject({
      method: 'POST',
      url: '/api/admin/users/424242/configs/h_424242_1/renew',
      cookies: { session: adminCookie },
      payload: { mode: 'package', packageId: 'pkg_50gb' },
    });
    expect(pendingRes.statusCode).toBe(202);
    expect(pendingRes.json().code).toBe('PURCHASE_OUTCOME_PENDING');

    // 5. PurchaseInProgressError maps to 409 PURCHASE_IN_PROGRESS; USER_BANNED maps to 403 USER_BANNED
    (mockWalletService as Record<string, unknown>).executePurchaseSaga = vi
      .fn()
      .mockRejectedValue(new PurchaseInProgressError('pi_inflight_1'));
    const inFlightRes = await app.inject({
      method: 'POST',
      url: '/api/admin/users/424242/configs/h_424242_1/renew',
      cookies: { session: adminCookie },
      payload: { mode: 'package', packageId: 'pkg_50gb' },
    });
    expect(inFlightRes.statusCode).toBe(409);
    expect(inFlightRes.json().code).toBe('PURCHASE_IN_PROGRESS');

    (mockWalletService as Record<string, unknown>).executePurchaseSaga = vi
      .fn()
      .mockRejectedValue(new Error('USER_BANNED'));
    const bannedRes = await app.inject({
      method: 'POST',
      url: '/api/admin/users/424242/configs/h_424242_1/renew',
      cookies: { session: adminCookie },
      payload: { mode: 'package', packageId: 'pkg_50gb' },
    });
    expect(bannedRes.statusCode).toBe(403);
    expect(bannedRes.json().code).toBe('USER_BANNED');

    // 6. GET /api/admin/users/:id includes exact totals matching list queries (including voided receipts)
    mockUserService.listReceiptsForUser.mockResolvedValueOnce({
      receipts: [],
      total: 7,
      totalPages: 1,
      page: 1,
    });
    mockUserService.listOrdersForUser.mockResolvedValueOnce({
      orders: [],
      total: 5,
      totalPages: 1,
      page: 1,
    });
    const dossierRes = await app.inject({
      method: 'GET',
      url: '/api/admin/users/55555',
      cookies: { session: adminCookie },
    });
    expect(dossierRes.statusCode).toBe(200);
    expect(dossierRes.json().totals).toMatchObject({
      orders: 5,
      receipts: 7,
    });
  });

  it('formats audit entries, ForApp transaction descriptions, and SSR-renders upgraded receipts & dossier cards', () => {
    const auditFa = formatAuditEntry(
      {
        id: 'aud_1',
        actorTelegramId: 6698253699,
        action: 'topup_receipt_approved',
        entityType: 'topup_receipt',
        entityId: 'rec_1794669182416_15c5',
        metadata: JSON.stringify({ amount: 200_000 }),
        createdAt: '2026-12-10T10:00:00Z',
      },
      'fa'
    );
    expect(auditFa.title).toBe('تأیید فیش واریزی');
    expect(auditFa.tone).toBe('ok');
    expect(auditFa.entityBadge).toBe('رسید #15c5');
    expect(auditFa.details.some((d) => d.includes('تومان'))).toBe(true);

    const renewAuditEn = formatAuditEntry(
      {
        id: 'aud_2',
        actorTelegramId: 99999,
        action: 'admin_config_renewed',
        entityType: 'user_config',
        entityId: 'uc_1',
        metadata: JSON.stringify({
          configUsername: 'h_123_1',
          amount: 150_000,
          source: 'webapp',
        }),
        createdAt: '2026-12-13T10:00:00Z',
      },
      'en'
    );
    expect(renewAuditEn.title).toBe('Service Renewed by Admin');
    expect(renewAuditEn.details).toContain('WebApp');

    expect(formatTransactionDescription('ForApp auto card-to-card deposit', 'fa')).toContain(
      'ForApp'
    );
    expect(
      formatTransactionDescription('Smart ForApp round-amount card-to-card top-up (po_1)', 'fa')
    ).toContain('مبلغ رُند');
    // Gateway cashback must NOT be mislabeled as a deposit
    const npCashbackFa = formatTransactionDescription(
      'NOWPayments gateway cashback (5%) for po_123',
      'fa'
    );
    expect(npCashbackFa).toContain('کش‌بک');
    expect(npCashbackFa).not.toContain('شارژ ارز دیجیتال');

    // Real backend audit actions & preserving configUsername without mangling
    const forAppMatchedAudit = formatAuditEntry(
      {
        id: 'aud_3',
        actorTelegramId: 0,
        action: 'forapp_topup_matched',
        entityType: 'payment_order',
        entityId: 'po_1796973403491_9d187887',
        metadata: JSON.stringify({ amount: 150_157 }),
        createdAt: '2026-12-13T10:00:00Z',
      },
      'fa'
    );
    expect(forAppMatchedAudit.title).toBe('تأیید واریز خودکار ForApp');
    expect(forAppMatchedAudit.isSystem).toBe(true);
    expect(forAppMatchedAudit.entityBadge).toBe('سفارش پرداخت #9d187887');

    const toggleCfgAudit = formatAuditEntry(
      {
        id: 'aud_4',
        actorTelegramId: 12345,
        action: 'admin_toggle_user_config',
        entityType: 'user_config',
        entityId: 'h_956526947_83',
        metadata: JSON.stringify({ status: 'disabled' }),
        createdAt: '2026-12-13T10:00:00Z',
      },
      'fa'
    );
    expect(toggleCfgAudit.title).toBe('تغییر وضعیت سرویس');
    expect(toggleCfgAudit.entityBadge).toBe('سرویس h_956526947_83');
    expect(toggleCfgAudit.details).toContain('غیرفعال');

    // Real production audit actions & entity types verified from live DB
    const rejectedReasonAudit = formatAuditEntry(
      {
        id: 'aud_5',
        actorTelegramId: 6698253699,
        action: 'topup_receipt_rejected_with_reason',
        entityType: 'topup_receipt',
        entityId: 'rec_1794669182416_15c5',
        metadata: JSON.stringify({ reason: 'unclear' }),
        createdAt: '2026-12-13T10:00:00Z',
      },
      'fa'
    );
    expect(rejectedReasonAudit.title).toBe('رد فیش واریزی');
    expect(rejectedReasonAudit.tone).toBe('danger');

    const walletAddAudit = formatAuditEntry(
      {
        id: 'aud_6',
        actorTelegramId: 6698253699,
        action: 'wallet_add',
        entityType: 'user_wallet',
        entityId: '956526947',
        metadata: JSON.stringify({ amount: 50_000 }),
        createdAt: '2026-12-13T10:00:00Z',
      },
      'fa'
    );
    expect(walletAddAudit.entityBadge).toBe('کیف پول #956526947');

    const groupClearedAudit = formatAuditEntry(
      {
        id: 'aud_7',
        actorTelegramId: 6698253699,
        action: 'user_group_cleared',
        entityType: 'user',
        entityId: '956526947',
        metadata: null,
        createdAt: '2026-12-13T10:00:00Z',
      },
      'fa'
    );
    expect(groupClearedAudit.title).toBe('حذف گروه کاربری');
    expect(groupClearedAudit.tone).toBe('warn');

    const botAdminAudit = formatAuditEntry(
      {
        id: 'aud_8',
        actorTelegramId: 6698253699,
        action: 'admin_added',
        entityType: 'bot_admin',
        entityId: '956526947',
        metadata: null,
        createdAt: '2026-12-13T10:00:00Z',
      },
      'fa'
    );
    expect(botAdminAudit.entityBadge).toBe('مدیر ربات #956526947');

    const orphanAudit = formatAuditEntry(
      {
        id: 'aud_9',
        actorTelegramId: 6698253699,
        action: 'orphan_local_binding_removed',
        entityType: 'config_reconciliation_issue',
        entityId: 'iss_1',
        metadata: null,
        createdAt: '2026-12-13T10:00:00Z',
      },
      'fa'
    );
    expect(orphanAudit.entityBadge).toBe('تطبیق سرویس #iss_1');

    // Standard internal English admin dashboard notes localize cleanly
    expect(
      formatTransactionDescription('Admin 6698253699: add; Admin dashboard manual panel', 'fa')
    ).toBe('شارژ دستی از پنل مدیریت');
    expect(
      formatTransactionDescription('Admin 6698253699: deduct; Admin dashboard manual panel', 'fa')
    ).toBe('کسر دستی از پنل مدیریت');

    const tableHtml = renderToStaticMarkup(
      React.createElement(
        Providers,
        { initialLocale: 'fa' },
        React.createElement(UserTable, {
          users: [
            {
              telegramId: 956526947,
              username: 'zarzadhm',
              firstName: 'Mohammad',
              lastName: null,
              balance: 30_000,
              totalSpend: 600_000,
              activeSubscriptionCount: 2,
            },
          ],
          onInspect: () => {},
          onOpenBalanceModal: () => {},
          onCopyId: () => {},
          inspectingId: null,
        })
      )
    );
    expect(tableHtml).toContain('role="region"');
    expect(tableHtml).toContain('scope="col"');

    const forAppReceipt = {
      id: 'fad_1796973534475_d9df1d58',
      telegramId: 70960823,
      amount: 150_157,
      status: 'approved',
      createdAt: '2026-12-11T07:18:54Z',
      source: 'forapp_auto' as const,
      bankName: 'بانک صادرات',
      forappCode: '570',
      matchedOrderId: 'po_1796973403491_9d187887',
      rawBody: 'واریز 1,501,570 ریال',
      user: { username: 'ali', firstName: 'Ali', lastName: null, balance: 150_157 },
    };

    const cardHtml = renderToStaticMarkup(
      React.createElement(
        Providers,
        { initialLocale: 'fa' },
        React.createElement(ReceiptCard, {
          receipt: forAppReceipt,
          onInspectUser: () => {},
        })
      )
    );
    expect(cardHtml).toContain('کارت‌به‌کارت خودکار');
    expect(cardHtml).toContain('بانک صادرات');

    const detailHtml = renderToStaticMarkup(
      React.createElement(
        Providers,
        { initialLocale: 'fa' },
        React.createElement(ReceiptDetailModal, {
          receipt: forAppReceipt,
          onClose: () => {},
          onVoid: () => {},
        })
      )
    );
    expect(detailHtml).toContain('واریز 1,501,570 ریال');
    // Void button must NOT appear for immutable ForApp deposits
    expect(detailHtml).not.toContain('ابطال رسید');

    const dossierHtml = renderToStaticMarkup(
      React.createElement(
        Providers,
        { initialLocale: 'fa' },
        React.createElement(UserDossierModal, {
          dossier: {
            summary: {
              user: {
                telegramId: 956526947,
                username: 'zarzadhm',
                firstName: 'Mohammad',
                lastName: null,
                balance: 30_000,
                totalSpend: 600_000,
                activeSubscriptionCount: 2,
                createdAt: '2026-10-01T10:00:00Z',
              },
              totalDeposit: 600_000,
              totalSpend: 600_000,
              totalRefund: 0,
              totalCashback: 30_000,
              totalReferralBonus: 0,
              totalLuckyWheel: 0,
              totalTransactions: 11,
              activeConfigsCount: 2,
              totalConfigsCount: 2,
              totalOrdersCount: 4,
              receiptsApprovedCount: 4,
              receiptsRejectedCount: 0,
              receiptsPendingCount: 0,
              forappApprovedCount: 1,
              totalReceiptsCount: 4,
              auditEventsCount: 3,
            },
            orders: [],
            receipts: [],
            configs: [],
            transactions: [],
            auditLogs: [],
            totals: {
              orders: 5,
              receipts: 6,
              transactions: 11,
              auditLogs: 3,
            },
          },
          onClose: () => {},
          onOpenBalanceModal: () => {},
          onCopyId: () => {},
        })
      )
    );
    expect(dossierHtml).toContain('Mohammad');
    expect(dossierHtml).toContain('ForApp');
    // Uses authoritative totals.receipts (6 -> ۶) rather than summary.totalReceiptsCount (4 -> ۴)
    expect(dossierHtml).toContain('۶');
  });
});
