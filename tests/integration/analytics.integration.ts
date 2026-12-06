import { expect, it } from 'vitest';
import { AnalyticsService } from '../../src/domain/services/AnalyticsService.js';
import { getDb } from '../../src/infra/db.js';
import {
  analyticsDailyEvents,
  paymentOrders,
  purchaseIntents,
  topupReceipts,
  trialClaims,
  walletTransactions,
} from '../../src/infra/schema.js';
import {
  describeIntegration,
  registerIntegrationLifecycleHooks,
  seedIntegrationUser,
} from './_helpers/dbHarness.js';

describeIntegration('AnalyticsService real PostgreSQL 16 integration', () => {
  registerIntegrationLifecycleHooks();

  it('aggregates daily revenue, topups (excluding voided), new users, trials, packages, and payment methods in Asia/Tehran', async () => {
    const db = getDb();
    // Anchor at a UTC timestamp whose Asia/Tehran date (+03:30) is the NEXT calendar day!
    // E.g. yesterday 22:00 UTC => today 01:30 Asia/Tehran.
    const now = new Date();
    const tehranOffsetMs = 3.5 * 60 * 60 * 1000;
    const tehranNowMs = now.getTime() + tehranOffsetMs;
    const tehranMidnightUtcMs = tehranNowMs - (tehranNowMs % 86_400_000) - tehranOffsetMs;
    // 01:30 Asia/Tehran today (i.e. 22:00 UTC on the previous UTC day)
    const todayEarlyTehranUtc = new Date(tehranMidnightUtcMs + 90 * 60 * 1000);
    const todayTehranKey = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Tehran',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(todayEarlyTehranUtc);

    await seedIntegrationUser(500001, { createdAt: todayEarlyTehranUtc });
    await seedIntegrationUser(500002, {
      createdAt: todayEarlyTehranUtc,
      referrerId: 500001,
    });

    await db.insert(purchaseIntents).values([
      {
        id: 'pi_analytics_1',
        telegramId: 500001,
        panelId: 'legacy',
        serviceId: 1,
        amount: 150_000,
        type: 'new_config',
        status: 'completed',
        packageName: '50 GB · 30d',
        gbAmount: 50,
        durationDays: 30,
        createdAt: todayEarlyTehranUtc,
        updatedAt: todayEarlyTehranUtc,
      },
      {
        id: 'pi_analytics_refunded',
        telegramId: 500001,
        panelId: 'legacy',
        serviceId: 1,
        amount: 99_000,
        type: 'new_config',
        status: 'refunded',
        createdAt: todayEarlyTehranUtc,
        updatedAt: todayEarlyTehranUtc,
      },
    ]);

    await db.insert(topupReceipts).values([
      {
        id: 'rec_analytics_ok',
        telegramId: 500001,
        amount: 200_000,
        photoFileId: 'file_ok',
        status: 'approved',
        createdAt: todayEarlyTehranUtc,
        updatedAt: todayEarlyTehranUtc,
      },
      {
        id: 'rec_analytics_void',
        telegramId: 500001,
        amount: 300_000,
        photoFileId: 'file_void',
        status: 'voided',
        createdAt: todayEarlyTehranUtc,
        updatedAt: todayEarlyTehranUtc,
      },
    ]);

    await db.insert(walletTransactions).values([
      {
        id: 'tx_analytics_ok',
        telegramId: 500001,
        amount: 200_000,
        balanceAfter: 200_000,
        type: 'topup',
        referenceId: 'rec_analytics_ok',
        description: 'Approved receipt',
        createdAt: todayEarlyTehranUtc,
      },
      {
        id: 'tx_analytics_void_orig',
        telegramId: 500001,
        amount: 300_000,
        balanceAfter: 500_000,
        type: 'topup',
        referenceId: 'rec_analytics_void',
        description: 'Voided receipt',
        createdAt: todayEarlyTehranUtc,
      },
      {
        id: 'tx_analytics_void_rev',
        telegramId: 500001,
        amount: -300_000,
        balanceAfter: 200_000,
        type: 'topup_void',
        referenceId: 'void_rec_analytics_void',
        description: 'Void reversal',
        createdAt: todayEarlyTehranUtc,
      },
    ]);

    await db.insert(paymentOrders).values({
      id: 'po_analytics_1',
      telegramId: 500002,
      provider: 'forapp_card',
      requestedAmount: 100_000,
      payableAmount: 100_123,
      creditedAmount: 100_123,
      status: 'completed',
      expiresAt: new Date(now.getTime() + 3_600_000),
      createdAt: todayEarlyTehranUtc,
      updatedAt: todayEarlyTehranUtc,
    });

    await db.insert(trialClaims).values({
      telegramId: 500002,
      panelId: 'legacy',
      serviceId: 1,
      configUsername: 'trial_500002',
      gbAmount: 1,
      durationDays: 1,
      status: 'converted',
      createdAt: todayEarlyTehranUtc,
      updatedAt: todayEarlyTehranUtc,
    });

    await db.insert(analyticsDailyEvents).values({
      eventDate: todayTehranKey,
      eventType: 'webapp_open',
      dimension: 'all',
      count: 4,
      updatedAt: todayEarlyTehranUtc,
    });

    const report = await new AnalyticsService().getReport('7d');

    const todayPoint = report.dailySeries.find((d) => d.date === todayTehranKey);
    expect(todayPoint).toBeDefined();
    expect(todayPoint!.revenue).toBe(150_000);
    expect(todayPoint!.purchases).toBe(1);
    expect(todayPoint!.topups).toBe(200_000); // voided 300k excluded!
    expect(todayPoint!.newUsers).toBe(2);
    expect(todayPoint!.trials).toBe(1);

    expect(report.funnel.botStarts).toBe(2);
    expect(report.funnel.webappOpens).toBe(4);
    expect(report.funnel.purchaseConfirms).toBe(1);
    expect(report.funnel.trialClaims).toBe(1);
    expect(report.funnel.trialConverted).toBe(1);
    expect(report.funnel.referralSignups).toBe(1);

    expect(report.topPackages).toEqual([
      { packageName: '50 GB · 30d', count: 1, revenue: 150_000 },
    ]);
    expect(report.paymentBreakdown).toEqual(
      expect.arrayContaining([
        { method: 'forapp_card', count: 1, amount: 100_123, kind: 'topup' },
        { method: 'manual_receipt', count: 1, amount: 200_000, kind: 'topup' },
        { method: 'wallet_purchase', count: 1, amount: 150_000, kind: 'purchase' },
      ])
    );
  });
});
