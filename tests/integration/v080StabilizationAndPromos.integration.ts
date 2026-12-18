import { expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { getDb } from '../../src/infra/db.js';
import {
  analyticsDailyEvents,
  catalogDiscounts,
  channelPosts,
  configReconciliationIssues,
  inventoryReservations,
  managedChannels,
  packageInventory,
  pendingUsernameGrants,
  promoCodes,
  rebeccaPanels,
} from '../../src/infra/schema.js';
import { runDataPruningSweep } from '../../src/jobs/dataPruning.js';
import { PromoService } from '../../src/domain/services/PromoService.js';
import { CatalogDiscountService } from '../../src/domain/services/CatalogDiscountService.js';
import { UserService } from '../../src/domain/services/UserService.js';
import {
  describeIntegration,
  registerIntegrationLifecycleHooks,
  seedIntegrationUser,
} from './_helpers/dbHarness.js';

describeIntegration(
  'v0.8.0 PostgreSQL 19 integration (pruning, promos, discounts, L1 cache)',
  () => {
    registerIntegrationLifecycleHooks();

    it('prunes all 5 new operational tables safely while preserving active/capped records', async () => {
      const db = getDb();
      const userId = 9_800_001;
      await seedIntegrationUser(userId);

      // Ensure a panel exists for FK references
      const [panel] = await db.select({ id: rebeccaPanels.id }).from(rebeccaPanels).limit(1);
      const panelId = panel?.id ?? 'legacy';

      const now = new Date('2026-12-18T12:00:00Z');
      const oldDate = new Date(now.getTime() - 120 * 86_400_000);
      const freshDate = new Date(now.getTime() - 2 * 86_400_000);

      // 1. inventory_reservations: capped package committed row MUST survive; uncapped/released old rows pruned
      await db.insert(packageInventory).values([
        { packageId: 'pkg_capped', maxPurchasesPerUser: 2 },
        { packageId: 'pkg_uncapped', maxPurchasesPerUser: null },
      ]);
      await db.insert(inventoryReservations).values([
        {
          id: 'ir_old_released',
          kind: 'purchase',
          referenceId: 'ref_old_released',
          telegramId: userId,
          operationType: 'new_config',
          panelId,
          serviceId: 1,
          packageId: 'pkg_capped',
          status: 'released',
          createdAt: oldDate,
          updatedAt: oldDate,
        },
        {
          id: 'ir_old_committed_capped',
          kind: 'purchase',
          referenceId: 'ref_old_committed_capped',
          telegramId: userId,
          operationType: 'new_config',
          panelId,
          serviceId: 1,
          packageId: 'pkg_capped',
          status: 'committed',
          createdAt: oldDate,
          updatedAt: oldDate,
        },
        {
          id: 'ir_old_committed_uncapped',
          kind: 'purchase',
          referenceId: 'ref_old_committed_uncapped',
          telegramId: userId,
          operationType: 'new_config',
          panelId,
          serviceId: 1,
          packageId: 'pkg_uncapped',
          status: 'committed',
          createdAt: oldDate,
          updatedAt: oldDate,
        },
        {
          id: 'ir_active_reserved',
          kind: 'purchase',
          referenceId: 'ref_active_reserved',
          telegramId: userId,
          operationType: 'new_config',
          panelId,
          serviceId: 1,
          packageId: 'pkg_uncapped',
          status: 'reserved',
          createdAt: oldDate,
          updatedAt: oldDate,
        },
      ]);

      // 2. pending_username_grants: old claimed & old expired pruned; active unclaimed survives
      await db.insert(pendingUsernameGrants).values([
        {
          id: 'pug_old_claimed',
          usernameLower: 'claimed_old',
          createdBy: 12345,
          claimedByTelegramId: userId,
          claimedAt: oldDate,
          createdAt: oldDate,
          updatedAt: oldDate,
        },
        {
          id: 'pug_old_expired',
          usernameLower: 'expired_old',
          createdBy: 12345,
          expiresAt: oldDate,
          createdAt: oldDate,
          updatedAt: oldDate,
        },
        {
          id: 'pug_pending_fresh',
          usernameLower: 'fresh_pending',
          createdBy: 12345,
          expiresAt: new Date(now.getTime() + 10 * 86_400_000),
          createdAt: freshDate,
          updatedAt: freshDate,
        },
      ]);

      // 3. channel_posts: old published/failed pruned; draft & fresh published survive
      await db.insert(managedChannels).values({
        id: 'ch_prune_test',
        chatId: '@prune_channel_test',
        title: 'Prune Channel',
        canPost: true,
      });
      await db.insert(channelPosts).values([
        {
          id: 'cp_old_pub',
          channelId: 'ch_prune_test',
          actorTelegramId: 12345,
          text: 'Old published post',
          status: 'published',
          publishedAt: oldDate,
          createdAt: oldDate,
          updatedAt: oldDate,
        },
        {
          id: 'cp_old_draft',
          channelId: 'ch_prune_test',
          actorTelegramId: 12345,
          text: 'Old draft post',
          status: 'draft',
          createdAt: oldDate,
          updatedAt: oldDate,
        },
      ]);

      // 4. config_reconciliation_issues: old resolved pruned; open survives
      await db.insert(configReconciliationIssues).values([
        {
          kind: 'remote_unbound',
          panelId,
          configUsername: 'old_resolved_orphan',
          status: 'resolved',
          firstSeenAt: oldDate,
          lastSeenAt: oldDate,
          resolvedAt: oldDate,
        },
        {
          kind: 'remote_unbound',
          panelId,
          configUsername: 'still_open_orphan',
          status: 'open',
          firstSeenAt: oldDate,
          lastSeenAt: oldDate,
        },
      ]);

      // 5. analytics_daily_events: >730d pruned; recent survives
      await db.insert(analyticsDailyEvents).values([
        {
          eventDate: '2023-01-01',
          eventType: 'bot_start',
          dimension: 'all',
          count: 10,
        },
        {
          eventDate: '2026-12-10',
          eventType: 'bot_start',
          dimension: 'all',
          count: 25,
        },
      ]);

      const result = await runDataPruningSweep(now);

      expect(result.deletedByTable.inventory_reservations).toBe(2);
      expect(result.deletedByTable.pending_username_grants).toBe(2);
      expect(result.deletedByTable.channel_posts).toBe(1);
      expect(result.deletedByTable.config_reconciliation_issues).toBe(1);
      expect(result.deletedByTable.analytics_daily_events).toBe(1);

      // Verify exact survivors
      const remainingReservations = await db.select().from(inventoryReservations);
      expect(remainingReservations.map((r) => r.id).sort()).toEqual([
        'ir_active_reserved',
        'ir_old_committed_capped',
      ]);

      const remainingGrants = await db.select().from(pendingUsernameGrants);
      expect(remainingGrants.map((g) => g.id)).toEqual(['pug_pending_fresh']);

      const remainingPosts = await db.select().from(channelPosts);
      expect(remainingPosts.map((p) => p.id)).toEqual(['cp_old_draft']);

      const remainingIssues = await db.select().from(configReconciliationIssues);
      expect(remainingIssues.map((i) => i.configUsername)).toEqual(['still_open_orphan']);

      const remainingAnalytics = await db.select().from(analyticsDailyEvents);
      expect(remainingAnalytics.map((a) => a.eventDate)).toEqual(['2026-12-10']);
    });

    it('executes PromoService stats/filters/updates, CatalogDiscountService scope updates, and UserService L1 cache invalidation on real PostgreSQL 19', async () => {
      const db = getDb();
      await db.delete(catalogDiscounts);

      // 1. PromoService v0.8.0 extensions
      const promoService = new PromoService();
      await promoService.createPromoCode({
        code: 'V080TEST',
        type: 'discount_percent',
        value: 20,
        maxUses: 5,
        maxUsesPerUser: 1,
      });
      const bulkCodes = await promoService.createBulkPromoCodes({
        count: 2,
        prefix: 'GFT',
        type: 'gift_credit',
        value: 15_000,
        maxUses: 1,
      });
      expect(bulkCodes).toHaveLength(2);

      const promo = (await promoService.getPromoCode('V080TEST'))!;
      expect(promo).toBeDefined();

      // Simulate 5 uses -> exhausted
      await db.update(promoCodes).set({ currentUses: 5 }).where(eq(promoCodes.id, promo.id));

      const exhaustedList = await promoService.listCodes(1, 10, undefined, 'exhausted');
      expect(exhaustedList.total).toBe(1);
      expect(exhaustedList.items[0]?.code).toBe('V080TEST');

      const giftList = await promoService.listCodes(1, 10, undefined, 'all', {
        typeFilter: 'gift',
      });
      expect(giftList.total).toBe(2);

      const stats = await promoService.getPromoSummaryStats();
      expect(stats).toEqual({
        totalCount: 3,
        activeCount: 2,
        giftCount: 2,
        discountCount: 1,
        totalRedemptions: 5,
      });

      // Updating maxUses below currentUses throws PROMO_MAX_USES_BELOW_CURRENT_USAGE
      await expect(promoService.updatePromoCodeById(promo.id, { maxUses: 3 })).rejects.toThrow(
        'PROMO_MAX_USES_BELOW_CURRENT_USAGE'
      );
      // Non-positive usage limits must reject with PROMO_LIMIT_INVALID instead of clamping to 1
      await expect(promoService.updatePromoCodeById(promo.id, { maxUses: 0 })).rejects.toThrow(
        'PROMO_LIMIT_INVALID'
      );
      await expect(
        promoService.updatePromoCodeById(promo.id, { maxUsesPerUser: -2 })
      ).rejects.toThrow('PROMO_LIMIT_INVALID');
      const updatedPromo = await promoService.updatePromoCodeById(promo.id, {
        maxUses: 10,
        active: false,
      });
      expect(updatedPromo?.maxUses).toBe(10);
      expect(updatedPromo?.active).toBe(false);

      // Inactive exhausted/expired codes must appear under 'inactive', NOT 'exhausted' or 'expired'
      await db
        .update(promoCodes)
        .set({ currentUses: 10, expiresAt: new Date(Date.now() - 60_000) })
        .where(eq(promoCodes.id, promo.id));
      const expiredList = await promoService.listCodes(1, 10, undefined, 'expired');
      expect(expiredList.total).toBe(0);
      const exhaustedAfterInactive = await promoService.listCodes(1, 10, undefined, 'exhausted');
      expect(exhaustedAfterInactive.total).toBe(0);
      const inactiveList = await promoService.listCodes(1, 10, undefined, 'inactive');
      expect(inactiveList.items.map((p) => p.code)).toContain('V080TEST');

      // 2. CatalogDiscountService scope change clears targetId when switched to 'all'
      const discountService = new CatalogDiscountService();
      const createdDisc = await discountService.createDiscount({
        title: 'VIP Category Flash',
        scope: 'category',
        targetId: 'cat_vip',
        discountType: 'percent',
        value: 25,
      });
      const updatedDisc = await discountService.updateDiscount(createdDisc.id, {
        scope: 'all',
        value: 15,
      });
      expect(updatedDisc?.scope).toBe('all');
      expect(updatedDisc?.targetId).toBeNull();
      expect(updatedDisc?.value).toBe(15);

      // 3. UserService L1 access cache serves cached values and immediately invalidates on write
      const userId = 9_800_002;
      await seedIntegrationUser(userId, { locale: 'fa', isBanned: false });
      const userService = new UserService();
      expect(await userService.exists(userId)).toBe(true);
      expect(await userService.isBanned(userId)).toBe(false);
      expect(await userService.getLocale(userId)).toBe('fa');

      await userService.setBanned(userId, true);
      expect(await userService.isBanned(userId)).toBe(true);

      await userService.updateLocale(userId, 'en');
      expect(await userService.getLocale(userId)).toBe('en');

      await db.delete(catalogDiscounts);
    });
  }
);
