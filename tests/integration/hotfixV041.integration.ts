import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { getDb, getPool } from '../../src/infra/db.js';
import {
  catalogDiscounts,
  configMutationLeases,
  packageCategories,
  paymentOrders,
  purchaseIntents,
  settings,
  users,
  walletTransactions,
} from '../../src/infra/schema.js';
import { TranslationService } from '../../src/domain/services/TranslationService.js';
import { ReferralService } from '../../src/domain/services/ReferralService.js';
import { PaymentService } from '../../src/domain/services/PaymentService.js';
import { AutomatedPaymentService } from '../../src/domain/services/AutomatedPaymentService.js';
import {
  configLockKey,
  ConfigMutationBusyError,
  withConfigLock,
} from '../../src/domain/services/ConfigLock.js';
import { PackageCategoryService } from '../../src/domain/services/PackageCategoryService.js';
import type { RebeccaService } from '../../src/domain/services/RebeccaService.js';
import { PARTIAL_RENEWAL_REVIEW_MESSAGE } from '../../src/domain/services/WalletContracts.js';
import { reconcilePendingIntents } from '../../src/jobs/reconciler.js';
import {
  describeIntegration,
  registerIntegrationLifecycleHooks,
  remoteUser,
  seedIntegrationUser,
} from './_helpers/dbHarness.js';

describeIntegration('Hotfix v0.4.1 Critical P0 PostgreSQL Integration (C1–C5)', () => {
  registerIntegrationLifecycleHooks();

  it('C1: blocks 0-Toman referral bonuses and enforces strictly one payout per invited user via referral_bonus_paid_at', async () => {
    await seedIntegrationUser(71001, { balance: 0 }); // referrer
    await seedIntegrationUser(71002, { balance: 500_000, referrerId: 71001 }); // invited buyer

    const ts = new TranslationService();
    await ts.ensureDefaultSettings();
    await ts.updateSettings({ referral_bonus_toman: '25000', cashback_percent: '0' });
    const referralService = new ReferralService(ts);
    const db = getDb();

    // 1. 0-Toman purchase snapshot must yield 0 referral bonus
    const zeroSnap = await db.transaction((tx) =>
      referralService.calculateBonusSnapshot(tx, 71002, 0)
    );
    expect(zeroSnap.referrerTelegramId).toBeNull();
    expect(zeroSnap.referralBonusAmount).toBe(0);

    // Insert a 0-Toman completed intent and try settling -> referrer stays at 0
    await db.insert(purchaseIntents).values({
      id: 'pi_c1_zero',
      telegramId: 71002,
      panelId: 'legacy',
      serviceId: 1,
      amount: 0,
      type: 'new_config',
      status: 'completed',
      configUsername: 'cfg_c1_zero',
      referrerTelegramId: 71001,
      referralBonusAmount: 25_000,
      cashbackAmount: 0,
      cashbackPercent: 0,
    });
    await referralService.processCompletedPurchase(71002, 0, 'pi_c1_zero');
    const [refAfterZero] = await db
      .select({ balance: users.balance })
      .from(users)
      .where(eq(users.telegramId, 71001));
    expect(refAfterZero?.balance).toBe(0);

    // 2. Two paid completed intents for the SAME invited user -> strictly ONE referral bonus ever paid
    await db.insert(purchaseIntents).values([
      {
        id: 'pi_c1_paid_1',
        telegramId: 71002,
        panelId: 'legacy',
        serviceId: 1,
        amount: 100_000,
        type: 'new_config',
        status: 'completed',
        configUsername: 'cfg_c1_p1',
        referrerTelegramId: 71001,
        referralBonusAmount: 25_000,
        cashbackAmount: 0,
        cashbackPercent: 0,
      },
      {
        id: 'pi_c1_paid_2',
        telegramId: 71002,
        panelId: 'legacy',
        serviceId: 1,
        amount: 100_000,
        type: 'new_config',
        status: 'completed',
        configUsername: 'cfg_c1_p2',
        referrerTelegramId: 71001,
        referralBonusAmount: 25_000,
        cashbackAmount: 0,
        cashbackPercent: 0,
      },
    ]);

    await Promise.all([
      referralService.processCompletedPurchase(71002, 100_000, 'pi_c1_paid_1'),
      referralService.processCompletedPurchase(71002, 100_000, 'pi_c1_paid_2'),
    ]);

    const [refFinal] = await db
      .select({ balance: users.balance })
      .from(users)
      .where(eq(users.telegramId, 71001));
    const [invitedFinal] = await db
      .select({ referralBonusPaidAt: users.referralBonusPaidAt })
      .from(users)
      .where(eq(users.telegramId, 71002));
    const bonusTxs = await db
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.telegramId, 71001));

    expect(refFinal?.balance).toBe(25_000);
    expect(invitedFinal?.referralBonusPaidAt).toBeInstanceOf(Date);
    expect(bonusTxs).toHaveLength(1);
  });

  it('C2: enforces ForApp unique pending payable_amount index, 45-min cool-down, and bank mismatch protection', async () => {
    await seedIntegrationUser(72001, { balance: 0 });
    await seedIntegrationUser(72002, { balance: 0 });

    const ts = new TranslationService();
    await ts.ensureDefaultSettings();
    await ts.updateSettings({
      card_number: '6037997900000001', // Bank Melli
      card_holder: 'Holder',
      forapp_enabled: 'true',
      forapp_order_expiry_minutes: '20',
      webapp_url: 'https://bot.example.com',
    });

    const ps = new PaymentService(ts);
    const svc = new AutomatedPaymentService({
      translationService: ts,
      paymentService: ps,
      credentialSecret: 'integration_test_master_secret_key_32b!',
    });
    const { apiKey } = await svc.rotateForAppApiKey();

    // 1. Concurrent orders for the same requested amount get strictly distinct payableAmount values
    const [orderA, orderB] = await Promise.all([
      svc.createForAppOrder({ telegramId: 72001, requestedAmount: 100_000, locale: 'fa' }),
      svc.createForAppOrder({ telegramId: 72002, requestedAmount: 100_000, locale: 'fa' }),
    ]);
    expect(orderA.payableAmount).not.toBe(orderB.payableAmount);

    // 2. Direct duplicate pending insert must violate payment_orders_forapp_pending_payable_unique
    await expect(
      getDb()
        .insert(paymentOrders)
        .values({
          id: 'po_dup_violation',
          telegramId: 72002,
          provider: 'forapp_card',
          status: 'pending',
          requestedAmount: 100_000,
          payableAmount: orderA.payableAmount,
          payableAmountRial: orderA.payableAmount * 10,
          expiresAt: new Date(Date.now() + 600_000),
        })
    ).rejects.toThrow();

    // 3. Recently cancelled ForApp order stays in 45-minute cool-down exclusion set
    await svc.cancelOrderForUser(orderB.id, 72002);
    const allocWithCooldown = await ps.allocateUniquePayableAmount(orderB.payableAmount - 1, {
      mode: 'add',
      minOffset: 1,
      maxOffset: 1,
      cooldownMinutes: 45,
    });
    expect(allocWithCooldown.payableAmount).not.toBe(orderB.payableAmount);

    // 4. SMS from wrong bank (Mellat instead of Melli) does NOT auto-credit orderA
    const mismatch = await svc.processForAppWebhook({
      apiKeyHeader: apiKey,
      idempotencyKeyHeader: 'forapp-c2-bank-mismatch',
      body: {
        id: 'forapp-c2-bank-mismatch',
        amount: orderA.payableAmountRial,
        unit: 'rial',
        is_deposit: true,
        bank: 'بانک ملت',
      },
    });
    expect(mismatch.outcome).toBe('unmatched');
    expect(mismatch.deposit?.note).toBe(`bank_mismatch:${orderA.id}`);

    const [userA] = await getDb()
      .select({ balance: users.balance })
      .from(users)
      .where(eq(users.telegramId, 72001));
    expect(userA?.balance).toBe(0);
  });

  it('C3: reconciler detects partial_renewal when remote.used_traffic dropped below previous_used_traffic and withholds refund', async () => {
    await seedIntegrationUser(73001, { balance: 100_000, reservedBalance: 50_000 });
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    const prevExpire = Math.floor(Date.now() / 1000) + 86_400;

    await getDb()
      .insert(purchaseIntents)
      .values({
        id: 'pi_c3_partial',
        telegramId: 73001,
        panelId: 'legacy',
        serviceId: 1,
        amount: 50_000,
        type: 'renew_config',
        status: 'pending',
        configUsername: 'cfg_c3_reset',
        gbAmount: 30,
        durationDays: 30,
        previousDataLimit: 30 * 1024 ** 3,
        previousExpire: prevExpire,
        previousStatus: 'active',
        previousUsedTraffic: 15 * 1024 ** 3,
        resetDispatchedAt: oldTime,
        expectedDataLimit: 30 * 1024 ** 3,
        expectedExpire: prevExpire + 30 * 86_400,
        expectedStatus: 'active',
        errorMessage: 'Remote outcome unknown; awaiting reconciliation',
        createdAt: oldTime,
        updatedAt: oldTime,
      });

    const mockRebecca = {
      getUser: vi.fn(async () =>
        remoteUser('cfg_c3_reset', {
          status: 'active',
          data_limit: 30 * 1024 ** 3,
          expire: prevExpire,
          used_traffic: 0, // Traffic was reset before resetUserTraffic timed out!
        })
      ),
    } as unknown as RebeccaService;

    const resolved = await reconcilePendingIntents(mockRebecca);
    expect(resolved).toBe(0);

    const [intentRow] = await getDb()
      .select()
      .from(purchaseIntents)
      .where(eq(purchaseIntents.id, 'pi_c3_partial'));
    const [userRow] = await getDb().select().from(users).where(eq(users.telegramId, 73001));

    expect(intentRow?.status).toBe('reconciliation_required');
    expect(intentRow?.errorMessage).toBe(PARTIAL_RENEWAL_REVIEW_MESSAGE);
    // Reservation must NOT be refunded automatically!
    expect(userRow?.reservedBalance).toBe(50_000);
  });

  it('C4: withConfigLock uses non-blocking row leases, blocks contention, allows inner DB queries, and reclaims expired leases', async () => {
    let releaseInner!: () => void;
    const innerGate = new Promise<void>((resolve) => {
      releaseInner = resolve;
    });

    const firstCall = withConfigLock('legacy', 'lease_user_1', async () => {
      // Execute a real DB query inside withConfigLock to prove pool is not deadlocked
      const check = await getPool().query('SELECT 1 AS ok');
      expect(check.rows[0]?.ok).toBe(1);
      await innerGate;
      return 'done_1';
    });

    // Wait until lease row is visible in PostgreSQL
    await vi.waitFor(async () => {
      const rows = await getDb().select().from(configMutationLeases);
      expect(rows.length).toBe(1);
    });

    // Second concurrent lock on same config fails fast with ConfigMutationBusyError
    await expect(
      withConfigLock('legacy', 'LEASE_USER_1', async () => 'should_not_run')
    ).rejects.toBeInstanceOf(ConfigMutationBusyError);

    releaseInner();
    await expect(firstCall).resolves.toBe('done_1');

    // Lease row must be deleted cleanly on release
    const remaining = await getDb().select().from(configMutationLeases);
    expect(remaining).toHaveLength(0);

    // Stale expired lease from a crashed process on the exact same lock_key is reclaimed atomically
    const exactKey = configLockKey('legacy', 'lease_user_1').toString();
    await getDb().execute(sql`
      INSERT INTO "config_mutation_leases" ("lock_key", "owner_id", "acquired_at", "lease_expires_at")
      VALUES (${exactKey}, 'dead_owner', now() - interval '10 minutes', now() - interval '5 minutes')
    `);

    const resAfterExpiry = await withConfigLock('legacy', 'lease_user_1', async () => 'reclaimed');
    expect(resAfterExpiry).toBe('reclaimed');
    expect(await getDb().select().from(configMutationLeases)).toHaveLength(0);
  });

  it('C5: PackageCategoryService creates pure-ASCII cat_<12hex> IDs and migration 0020 rewrites legacy Persian category IDs everywhere', async () => {
    const ts = new TranslationService();
    await ts.ensureDefaultSettings();
    const catSvc = new PackageCategoryService(ts);

    const created = await catSvc.createCategory({
      name: 'سرویس‌های ویژه پرمصرف گیمینگ و ترید',
      icon: '🚀',
    });

    expect(created.id).toMatch(/^cat_[0-9a-f]{12}$/u);
    expect(Buffer.byteLength(`adm:cat:ed:name:${created.id}`, 'utf8')).toBeLessThanOrEqual(64);

    const [row] = await getDb()
      .select()
      .from(packageCategories)
      .where(eq(packageCategories.id, created.id));
    expect(row?.name).toBe('سرویس‌های ویژه پرمصرف گیمینگ و ترید');

    // Seed a legacy Persian category ID + linked catalog discount + packages_json reference,
    // then replay migration 0020 SQL to verify atomic ASCII ID rewriting across all references.
    const legacyId = 'cat_سرویس_ویژه_تست';
    await getDb().insert(packageCategories).values({
      id: legacyId,
      name: 'دسته قدیمی فارسی',
      icon: '🔥',
      sortOrder: 9,
      enabled: true,
    });
    await getDb().insert(catalogDiscounts).values({
      id: 'disc_legacy_cat',
      title: 'تخفیف دسته فارسی',
      scope: 'category',
      targetId: legacyId,
      discountType: 'percent',
      value: 15,
      startsAt: new Date(),
      active: true,
    });
    await getDb()
      .insert(settings)
      .values({
        key: 'packages_json',
        value: JSON.stringify([
          {
            id: 'pkg_legacy_1',
            name: 'Plan 1',
            gbAmount: 20,
            durationDays: 30,
            price: 100_000,
            categoryId: legacyId,
          },
        ]),
      })
      .onConflictDoUpdate({
        target: settings.key,
        set: {
          value: JSON.stringify([
            {
              id: 'pkg_legacy_1',
              name: 'Plan 1',
              gbAmount: 20,
              durationDays: 30,
              price: 100_000,
              categoryId: legacyId,
            },
          ]),
        },
      });

    const migrationSql = readFileSync(
      resolve(process.cwd(), 'drizzle/0020_hotfix_v041_integrity_and_leases.sql'),
      'utf8'
    );
    for (const stmt of migrationSql
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean)) {
      await getPool().query(stmt);
    }

    const migratedCats = await getDb()
      .select()
      .from(packageCategories)
      .where(eq(packageCategories.name, 'دسته قدیمی فارسی'));
    expect(migratedCats).toHaveLength(1);
    const migratedId = migratedCats[0]!.id;
    expect(migratedId).toMatch(/^cat_[0-9a-f]{12}$/u);
    expect(migratedId).not.toBe(legacyId);

    const [migratedDisc] = await getDb()
      .select()
      .from(catalogDiscounts)
      .where(eq(catalogDiscounts.id, 'disc_legacy_cat'));
    expect(migratedDisc?.targetId).toBe(migratedId);

    const [pkgSetting] = await getDb()
      .select()
      .from(settings)
      .where(eq(settings.key, 'packages_json'));
    const parsedPkgs = JSON.parse(pkgSetting?.value ?? '[]') as Array<{ categoryId?: string }>;
    expect(parsedPkgs[0]?.categoryId).toBe(migratedId);
  });
});
