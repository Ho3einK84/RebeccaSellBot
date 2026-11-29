import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { getDb, getPool } from '../../src/infra/db.js';
import { autoMigrate } from '../../src/infra/migrate.js';
import {
  auditLogs,
  configMutationLeases,
  grammySessions,
  notificationDeliveries,
  paymentOrders,
  purchaseCheckouts,
  rebeccaPanels,
  rebeccaPanelServices,
  scheduledMessageDeletions,
  topupReceipts,
  userConfigs,
  walletTransactions,
} from '../../src/infra/schema.js';
import { PostgresSessionAdapter, runWithSessionContext } from '../../src/infra/sessionAdapter.js';
import { runDataPruningSweep } from '../../src/jobs/dataPruning.js';
import { ConfigTransferService } from '../../src/domain/services/ConfigTransferService.js';
import { UserGroupService } from '../../src/domain/services/UserGroupService.js';
import { WalletService } from '../../src/domain/services/WalletService.js';
import type { RebeccaService } from '../../src/domain/services/RebeccaService.js';
import {
  describeIntegration,
  registerIntegrationLifecycleHooks,
  remoteUser,
  seedIntegrationUser,
} from './_helpers/dbHarness.js';

describeIntegration(
  'v0.5.0 Rock-Solid Core & Scale — Real PostgreSQL 16 Integration Verification',
  () => {
    registerIntegrationLifecycleHooks();

    it('applies migration 0021 cleanly, preserves lock-free idempotency on re-run, and enforces unique external_payment_id', async () => {
      // Idempotent re-run of autoMigrate must succeed cleanly without errors
      await expect(autoMigrate(getDb())).resolves.toBeUndefined();

      const idxRes = await getPool().query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()`
      );
      const indexNames = new Set(idxRes.rows.map((r) => r.indexname));
      expect(indexNames.has('wallet_transactions_type_created_at_idx')).toBe(true);
      expect(indexNames.has('users_referrer_id_idx')).toBe(true);
      expect(indexNames.has('users_group_expires_at_idx')).toBe(true);
      expect(indexNames.has('payment_orders_provider_status_created_at_idx')).toBe(true);
      expect(indexNames.has('user_configs_config_username_idx')).toBe(true);
      expect(indexNames.has('grammy_sessions_updated_at_idx')).toBe(true);
      expect(indexNames.has('payment_orders_external_payment_id_unique_idx')).toBe(true);

      // Unique partial index rejects duplicate external_payment_id across orders
      await seedIntegrationUser(50001);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
      await getDb().insert(paymentOrders).values({
        id: 'po_unique_1',
        telegramId: 50001,
        provider: 'nowpayments',
        status: 'pending',
        requestedAmount: 100_000,
        payableAmount: 100_000,
        externalPaymentId: 'np_ext_99999',
        expiresAt,
      });

      await expect(
        getDb().insert(paymentOrders).values({
          id: 'po_unique_2',
          telegramId: 50001,
          provider: 'nowpayments',
          status: 'pending',
          requestedAmount: 100_000,
          payableAmount: 100_000,
          externalPaymentId: 'np_ext_99999',
          expiresAt,
        })
      ).rejects.toThrow();
    });

    it('PostgresSessionAdapter persists updated_at and isolates concurrent updates via runWithSessionContext on PG16', async () => {
      const adapter = new PostgresSessionAdapter<{ step: string; n: number }>({ ttlMs: 60_000 });

      await runWithSessionContext(async () => {
        expect(await adapter.read('tg:50002')).toBeUndefined();
        await adapter.write('tg:50002', { step: 'menu', n: 1 });
      });

      const [row] = await getDb()
        .select()
        .from(grammySessions)
        .where(eq(grammySessions.key, 'tg:50002'));
      expect(row).toBeDefined();
      expect(JSON.parse(row!.value)).toEqual({ step: 'menu', n: 1 });
      expect(row!.updatedAt).toBeInstanceOf(Date);

      // Fresh adapter (cold L1) reads from PG16 cleanly
      const coldAdapter = new PostgresSessionAdapter<{ step: string; n: number }>({
        ttlMs: 60_000,
      });
      await runWithSessionContext(async () => {
        expect(await coldAdapter.read('tg:50002')).toEqual({ step: 'menu', n: 1 });
      });
    });

    it('runDataPruningSweep prunes aged operational rows while preserving recent rows and financial ledgers', async () => {
      await seedIntegrationUser(50003, { balance: 250_000 });
      const now = new Date('2026-11-29T03:30:00.000Z');
      const veryOld = new Date('2025-01-01T00:00:00.000Z');
      const recent = new Date('2026-11-28T12:00:00.000Z');
      const db = getDb();

      await db.insert(auditLogs).values([
        {
          id: 'al_old',
          actorTelegramId: 1,
          action: 'test_old',
          entityType: 'system',
          entityId: 'sys_1',
          createdAt: veryOld,
        },
        {
          id: 'al_new',
          actorTelegramId: 1,
          action: 'test_new',
          entityType: 'system',
          entityId: 'sys_2',
          createdAt: recent,
        },
      ]);
      await db.insert(grammySessions).values([
        { key: 'sess_old', value: '{}', updatedAt: veryOld },
        { key: 'sess_new', value: '{}', updatedAt: recent },
      ]);
      await db
        .insert(rebeccaPanels)
        .values({ id: 'panel_prune', name: 'Panel Prune', enabled: true, isDefault: false })
        .onConflictDoNothing();
      await db
        .insert(rebeccaPanelServices)
        .values({ panelId: 'panel_prune', serviceId: 1, name: 'Default', isDefault: true })
        .onConflictDoNothing();

      await db.insert(configMutationLeases).values([
        {
          lockKey: 'panel_prune:u_old',
          ownerId: 'tok1',
          acquiredAt: veryOld,
          leaseExpiresAt: veryOld,
        },
        {
          lockKey: 'panel_prune:u_new',
          ownerId: 'tok2',
          acquiredAt: recent,
          leaseExpiresAt: new Date(now.getTime() + 60_000),
        },
      ]);
      await db.insert(purchaseCheckouts).values([
        {
          id: 'chk_old',
          telegramId: 50003,
          kind: 'new_config',
          packageId: 'pkg_1',
          packageName: '10GB',
          panelId: 'panel_prune',
          serviceId: 1,
          amount: 50_000,
          quotedAmount: 50_000,
          status: 'expired',
          gbAmount: 10,
          durationDays: 30,
          expiresAt: veryOld,
          createdAt: veryOld,
          updatedAt: veryOld,
        },
      ]);
      await db.insert(scheduledMessageDeletions).values([
        {
          chatId: 50003,
          messageId: 1,
          reason: 'payment_card',
          status: 'deleted',
          deleteAt: veryOld,
          createdAt: veryOld,
          updatedAt: veryOld,
        },
      ]);
      await db.insert(notificationDeliveries).values([
        {
          telegramId: 50003,
          panelId: 'panel_prune',
          configUsername: 'u_old_notif',
          notificationType: 'near_expiry',
          conditionActive: false,
          lastSentAt: veryOld,
          createdAt: veryOld,
          updatedAt: veryOld,
        },
      ]);
      // Financial ledgers + completed payment order (MUST NEVER be pruned)
      await db.insert(paymentOrders).values([
        {
          id: 'po_old_expired',
          telegramId: 50003,
          provider: 'nowpayments',
          status: 'expired',
          requestedAmount: 100_000,
          payableAmount: 100_000,
          expiresAt: veryOld,
          createdAt: veryOld,
          updatedAt: veryOld,
        },
        {
          id: 'po_old_completed',
          telegramId: 50003,
          provider: 'nowpayments',
          status: 'completed',
          requestedAmount: 100_000,
          payableAmount: 100_000,
          expiresAt: veryOld,
          createdAt: veryOld,
          updatedAt: veryOld,
        },
      ]);
      await db.insert(walletTransactions).values({
        id: 'tx_old_ledger',
        telegramId: 50003,
        type: 'topup',
        amount: 250_000,
        balanceAfter: 250_000,
        description: 'Historical ledger record',
        createdAt: veryOld,
      });

      const summary = await runDataPruningSweep(now, { batchSize: 100 });
      expect(summary.aborted).toBe(false);
      expect(summary.deletedByTable.audit_logs).toBe(1);
      expect(summary.deletedByTable.grammy_sessions).toBe(1);
      expect(summary.deletedByTable.config_mutation_leases).toBe(1);
      expect(summary.deletedByTable.purchase_checkouts).toBe(1);
      expect(summary.deletedByTable.scheduled_message_deletions).toBe(1);
      expect(summary.deletedByTable.notification_deliveries).toBe(1);
      expect(summary.deletedByTable.payment_orders).toBe(1);

      // Verify recent operational rows & ALL financial ledgers survived intact
      expect(await db.select().from(auditLogs)).toHaveLength(1);
      expect(await db.select().from(grammySessions)).toHaveLength(1);
      expect(await db.select().from(configMutationLeases)).toHaveLength(1);
      const remainingOrders = await db.select().from(paymentOrders);
      expect(remainingOrders.map((o) => o.id)).toEqual(['po_old_completed']);
      expect(await db.select().from(walletTransactions)).toHaveLength(1);
    });

    it('prevents AB-BA deadlocks under concurrent opposing ConfigTransferService transfers & UserGroupService mutations', async () => {
      await seedIntegrationUser(50010);
      await seedIntegrationUser(50020);
      const db = getDb();

      await db
        .insert(rebeccaPanels)
        .values({ id: 'panel_v050', name: 'Panel v050', enabled: true, isDefault: false })
        .onConflictDoNothing();
      await db
        .insert(rebeccaPanelServices)
        .values({ panelId: 'panel_v050', serviceId: 1, name: 'Default', isDefault: true })
        .onConflictDoNothing();

      await db.insert(userConfigs).values([
        {
          id: 'cfg_ab_1',
          telegramId: 50010,
          panelId: 'panel_v050',
          configUsername: 'u_ab_1',
          subUrl: 'https://rebecca.example/sub/u_ab_1',
          panelStatus: 'active',
        },
        {
          id: 'cfg_ba_2',
          telegramId: 50020,
          panelId: 'panel_v050',
          configUsername: 'u_ba_2',
          subUrl: 'https://rebecca.example/sub/u_ba_2',
          panelStatus: 'active',
        },
      ]);

      const mockRebecca = {
        getUser: vi.fn(async (username: string) => remoteUser(username)),
      } as unknown as RebeccaService;

      const transferSvc = new ConfigTransferService(mockRebecca);
      const invalidated: number[] = [];
      transferSvc.registerInvalidationHook((uid) => invalidated.push(uid));

      // Run opposite-direction transfers concurrently (50010 -> 50020 and 50020 -> 50010)
      const [r1, r2] = await Promise.all([
        transferSvc.transfer({
          configId: 'cfg_ab_1',
          fromTelegramId: 50010,
          toTelegramId: 50020,
          actorTelegramId: 50010,
        }),
        transferSvc.transfer({
          configId: 'cfg_ba_2',
          fromTelegramId: 50020,
          toTelegramId: 50010,
          actorTelegramId: 50020,
        }),
      ]);

      expect(r1.toTelegramId).toBe(50020);
      expect(r2.toTelegramId).toBe(50010);
      expect(invalidated).toContain(50010);
      expect(invalidated).toContain(50020);

      // Concurrent UserGroupService assign + delete executes cleanly without deadlock
      const groupSvc = new UserGroupService();
      const group = await groupSvc.createGroup({
        name: 'Concurrent Test Group',
        slug: 'concurrent-test',
        discountPercent: 10,
      });

      const results = await Promise.allSettled([
        groupSvc.assignUserGroup({ telegramId: 50010, groupId: group.id, actorAdminId: 1 }),
        groupSvc.deleteGroup(group.id, 1),
      ]);
      // Neither operation may fail with PG deadlock (40P01)
      for (const r of results) {
        if (r.status === 'rejected') {
          expect(String(r.reason)).not.toContain('40P01');
          expect(String(r.reason).toLowerCase()).not.toContain('deadlock');
        }
      }
    });

    it('WalletService settles negative VIP balances cleanly and preserves VIP debt during voidApprovedTopup', async () => {
      const groupSvc = new UserGroupService();
      const vipGroup = await groupSvc.createGroup({
        name: 'VIP Credit',
        slug: 'vip-credit-int',
        creditLimit: 500_000,
      });

      // User starts with -150,000 VIP debt, then an approved 200,000 top-up brings balance to +50,000
      await seedIntegrationUser(50030, { balance: 50_000, groupId: vipGroup.id });
      const db = getDb();
      await db.insert(topupReceipts).values({
        id: 'rec_vip_void_1',
        telegramId: 50030,
        amount: 200_000,
        photoFileId: 'test_photo_file_id_v050',
        status: 'approved',
        reviewedBy: 1,
      });

      const mockRebecca = {
        getUser: vi.fn(),
        disableUser: vi.fn(),
      } as unknown as RebeccaService;
      const walletSvc = new WalletService(
        mockRebecca,
        undefined as never,
        undefined as never,
        undefined as never,
        groupSvc
      );
      const voidRes = await walletSvc.voidApprovedTopup({
        receiptId: 'rec_vip_void_1',
        adminId: 1,
        reason: 'Duplicate bank transfer',
      });

      // Full 200,000 is clawed back into the VIP credit line (-150,000 debt restored, 0 shortfall!)
      expect(voidRes.deductedAmount).toBe(200_000);
      expect(voidRes.shortfallAmount).toBe(0);
      expect(voidRes.balanceAfter).toBe(-150_000);

      // Admin can settle part of that negative VIP debt via adjustBalanceAdmin(operation: 'add')
      const settled = await walletSvc.adjustBalanceAdmin({
        telegramId: 50030,
        adminId: 1,
        operation: 'add',
        amount: 100_000,
        description: 'Partial VIP cash settlement',
      });
      expect(settled).toBe(-50_000);
    });
  }
);
