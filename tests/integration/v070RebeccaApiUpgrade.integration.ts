import { and, eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { getDb, getPool } from '../../src/infra/db.js';
import { auditLogs, notificationDeliveries, userConfigs } from '../../src/infra/schema.js';
import { ConfigService } from '../../src/domain/services/ConfigService.js';
import { ConfigReconciliationService } from '../../src/domain/services/ConfigReconciliationService.js';
import { RebeccaPanelRegistry } from '../../src/domain/services/RebeccaPanelRegistry.js';
import type {
  RebeccaService,
  RebeccaUserDetail,
} from '../../src/domain/services/RebeccaService.js';
import { syncSubscriptionStatuses } from '../../src/jobs/reconciler.js';
import {
  describeIntegration,
  registerIntegrationLifecycleHooks,
  remoteUser,
  seedIntegrationUser,
} from './_helpers/dbHarness.js';

function createMockPanelRegistry(service: Partial<RebeccaService>): RebeccaPanelRegistry {
  return {
    getEnabledPanelIds: () => ['legacy'],
    getService: () => service as RebeccaService,
    resolveTarget: async () => ({ panelId: 'legacy', serviceId: 1 }),
    getPanel: () => ({
      id: 'legacy',
      name: 'Legacy',
      enabled: true,
      isDefault: true,
      credentialConfigured: true,
      credentialMode: 'api_key',
      services: [{ serviceId: 1, name: 'Default', enabled: true, isDefault: true }],
    }),
  } as unknown as RebeccaPanelRegistry;
}

describeIntegration('v0.7.0 Rebecca API v0.3.0 PostgreSQL 16 integration', () => {
  registerIntegrationLifecycleHooks();

  it('enforces migration 0025 remote_user_id CHECK constraints and partial unique index', async () => {
    const db = getDb();
    await seedIntegrationUser(7001);

    // Invalid remote_user_id values (0, negative, > MAX_SAFE_INTEGER) are rejected by CHECK.
    for (const invalidId of [0, -5, 9_007_199_254_740_992]) {
      await expect(
        getPool().query(
          `INSERT INTO user_configs (id, telegram_id, panel_id, service_id, config_username, remote_user_id)
           VALUES ($1, 7001, 'legacy', 1, $2, $3)`,
          [`uc_bad_${invalidId}`, `bad_${invalidId}`, invalidId]
        )
      ).rejects.toThrow();
    }

    // Multiple NULL remote_user_id rows on the same panel are allowed.
    await db.insert(userConfigs).values([
      {
        id: 'uc_null_1',
        telegramId: 7001,
        panelId: 'legacy',
        serviceId: 1,
        configUsername: 'null_user_1',
        remoteUserId: null,
      },
      {
        id: 'uc_null_2',
        telegramId: 7001,
        panelId: 'legacy',
        serviceId: 1,
        configUsername: 'null_user_2',
        remoteUserId: null,
      },
    ]);

    // Duplicate non-NULL (panel_id, remote_user_id) is rejected by the partial unique index.
    await db.insert(userConfigs).values({
      id: 'uc_id_1',
      telegramId: 7001,
      panelId: 'legacy',
      serviceId: 1,
      configUsername: 'id_user_1',
      remoteUserId: 12345,
    });
    await expect(
      db.insert(userConfigs).values({
        id: 'uc_id_2',
        telegramId: 7001,
        panelId: 'legacy',
        serviceId: 1,
        configUsername: 'id_user_2',
        remoteUserId: 12345,
      })
    ).rejects.toThrow();
  });

  it('migrates notification_deliveries safely on rename even with colliding historical rows and never touches other users', async () => {
    const db = getDb();
    await seedIntegrationUser(7010);
    await seedIntegrationUser(7011);

    await db.insert(userConfigs).values({
      id: 'uc_rename_bar',
      telegramId: 7010,
      panelId: 'legacy',
      serviceId: 1,
      configUsername: 'bar',
      remoteUserId: 555,
      remoteCreatedAt: 'created:2026-05-01T00:00:00Z',
      subUrl: 'https://panel.example.com/sub/bar555',
    });

    // Historical notification row for same owner+target AND another user's row for source username
    await db.insert(notificationDeliveries).values([
      {
        telegramId: 7010,
        panelId: 'legacy',
        configUsername: 'foo',
        notificationType: 'low_traffic',
        conditionActive: false,
      },
      {
        telegramId: 7010,
        panelId: 'legacy',
        configUsername: 'bar',
        notificationType: 'low_traffic',
        conditionActive: true,
      },
      {
        telegramId: 7011,
        panelId: 'legacy',
        configUsername: 'bar',
        notificationType: 'low_traffic',
        conditionActive: true,
      },
    ]);

    const beforeRemote: RebeccaUserDetail = remoteUser('bar', {
      id: 555,
      created_at: '2026-05-01T00:00:00Z',
      subscription_url: 'https://panel.example.com/sub/bar555',
    });
    const afterRemote: RebeccaUserDetail = remoteUser('foo', {
      id: 555,
      created_at: '2026-05-01T00:00:00Z',
      subscription_url: 'https://panel.example.com/sub/bar555',
    });

    const configService = new ConfigService(
      createMockPanelRegistry({
        getUserById: async () => beforeRemote,
        patchUserById: async () => afterRemote,
      }),
      { getSetting: (_k: string, d: string) => d } as never
    );

    const updated = await configService.adminUpdateConfig({
      telegramId: 7010,
      configUsername: 'bar',
      panelId: 'legacy',
      newUsername: 'foo',
      actorTelegramId: 1,
    });
    expect(updated.username).toBe('foo');

    const [renamedCfg] = await db
      .select()
      .from(userConfigs)
      .where(eq(userConfigs.id, 'uc_rename_bar'));
    expect(renamedCfg?.configUsername).toBe('foo');

    const ownerDeliveries = await db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.telegramId, 7010));
    expect(ownerDeliveries).toHaveLength(1);
    expect(ownerDeliveries[0]?.configUsername).toBe('foo');
    expect(ownerDeliveries[0]?.conditionActive).toBe(true);

    // Other user's historical delivery record must remain untouched!
    const otherDeliveries = await db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.telegramId, 7011));
    expect(otherDeliveries).toHaveLength(1);
    expect(otherDeliveries[0]?.configUsername).toBe('bar');
  });

  it('migrates notification_deliveries safely on batchRefreshOwnerConfigs rename without 23505 or cross-user leakage', async () => {
    const db = getDb();
    await seedIntegrationUser(7040);
    await seedIntegrationUser(7041);

    const [seededCfg] = await db
      .insert(userConfigs)
      .values({
        id: 'uc_batch_rename_old',
        telegramId: 7040,
        panelId: 'legacy',
        serviceId: 1,
        configUsername: 'batch_old',
        remoteUserId: 666,
        remoteCreatedAt: 'created:2026-05-01T00:00:00Z',
        subUrl: 'https://panel.example.com/sub/batch666',
      })
      .returning();

    // Colliding historical row for same owner+target AND another user's row for source username
    await db.insert(notificationDeliveries).values([
      {
        telegramId: 7040,
        panelId: 'legacy',
        configUsername: 'batch_new',
        notificationType: 'low_traffic',
        conditionActive: false,
      },
      {
        telegramId: 7040,
        panelId: 'legacy',
        configUsername: 'batch_old',
        notificationType: 'low_traffic',
        conditionActive: true,
      },
      {
        telegramId: 7041,
        panelId: 'legacy',
        configUsername: 'batch_old',
        notificationType: 'low_traffic',
        conditionActive: true,
      },
    ]);

    const renamedRemote: RebeccaUserDetail = remoteUser('batch_new', {
      id: 666,
      created_at: '2026-05-01T00:00:00Z',
      subscription_url: 'https://panel.example.com/sub/batch666',
    });

    const configService = new ConfigService(
      createMockPanelRegistry({
        getUsersByIds: async () => ({
          users: [renamedRemote],
          total: 1,
          status_breakdown: { active: 1 },
        }),
      }),
      { getSetting: (_k: string, d: string) => d } as never
    );

    const result = await configService.batchRefreshOwnerConfigs(7040, [seededCfg!]);
    expect(result).toEqual({ syncedCount: 1, failedCount: 0 });

    const [renamedCfg] = await db
      .select()
      .from(userConfigs)
      .where(eq(userConfigs.id, 'uc_batch_rename_old'));
    expect(renamedCfg?.configUsername).toBe('batch_new');

    const ownerDeliveries = await db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.telegramId, 7040));
    expect(ownerDeliveries).toHaveLength(1);
    expect(ownerDeliveries[0]?.configUsername).toBe('batch_new');
    expect(ownerDeliveries[0]?.conditionActive).toBe(true);

    // Other user's delivery record for the source username must remain untouched!
    const otherDeliveries = await db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.telegramId, 7041));
    expect(otherDeliveries).toHaveLength(1);
    expect(otherDeliveries[0]?.configUsername).toBe('batch_old');
    expect(otherDeliveries[0]?.conditionActive).toBe(true);
  });

  it('reconciles duplicate-username remote panels without PostgreSQL 21000 crashes and preserves locally bound legacy configs', async () => {
    const db = getDb();
    await seedIntegrationUser(7020);

    // Legacy local config without remoteUserId matching id=100 (while id=200 shares the same username!)
    await db.insert(userConfigs).values({
      id: 'uc_dup_legacy',
      telegramId: 7020,
      panelId: 'legacy',
      serviceId: 1,
      configUsername: 'dup_bound',
      remoteUserId: null,
      remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
      subUrl: 'https://panel.example.com/sub/bound100',
    });

    const dupPanelService: Partial<RebeccaService> = {
      getUsers: (async () => ({
        users: [
          // Duplicate unbound remote users sharing the same username ('dup_orphan')
          remoteUser('dup_orphan', {
            id: 301,
            created_at: '2026-03-01T00:00:00Z',
            subscription_url: 'https://panel.example.com/sub/orphan301',
          }),
          remoteUser('dup_orphan', {
            id: 302,
            created_at: '2026-04-01T00:00:00Z',
            subscription_url: 'https://panel.example.com/sub/orphan302',
          }),
          // Duplicate username where id=100 belongs to our local legacy config and id=200 does not
          remoteUser('dup_bound', {
            id: 100,
            created_at: '2026-01-01T00:00:00Z',
            subscription_url: 'https://panel.example.com/sub/bound100',
          }),
          remoteUser('dup_bound', {
            id: 200,
            created_at: '2026-06-01T00:00:00Z',
            subscription_url: 'https://panel.example.com/sub/other200',
          }),
        ],
        total: 4,
        status_breakdown: { active: 4 },
      })) as RebeccaService['getUsers'],
    };

    const recon = new ConfigReconciliationService(createMockPanelRegistry(dupPanelService));
    const summary = await recon.scan({ serviceScoped: false });
    expect(summary.localMissingRemote).toBe(0);

    const [boundAfter] = await db
      .select()
      .from(userConfigs)
      .where(eq(userConfigs.id, 'uc_dup_legacy'));
    expect(boundAfter?.remoteUserId).toBe(100);
    expect(boundAfter?.panelStatus).toBe('active');

    // Baseline establishment must also handle duplicate unbound usernames without PG 21000
    const baseline = await recon.establishRemoteBaseline(1, { serviceScoped: false });
    expect(baseline.ignoredUnbound).toBeGreaterThanOrEqual(1);
  });

  it('refuses to backfill mismatched remote_user_id in syncSubscriptionStatuses and recognizes renamed configs by remote_user_id in claimSubLink', async () => {
    const db = getDb();
    await seedIntegrationUser(7030);
    await seedIntegrationUser(7031);

    // Local legacy row whose username was recreated by another user on Rebecca
    await db.insert(userConfigs).values({
      id: 'uc_recreated_ali',
      telegramId: 7030,
      panelId: 'legacy',
      serviceId: 1,
      configUsername: 'ali',
      remoteUserId: null,
      remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
      subUrl: 'https://panel.example.com/sub/old_ali_token',
    });

    const syncSvc = {
      getUsers: async () => ({
        users: [
          remoteUser('ali', {
            id: 9999,
            created_at: '2026-12-01T00:00:00Z',
            subscription_url: 'https://panel.example.com/sub/new_other_user_token',
          }),
        ],
        total: 1,
        status_breakdown: { active: 1 },
      }),
    } as unknown as RebeccaService;

    await syncSubscriptionStatuses(syncSvc, 50);
    const [aliAfter] = await db
      .select()
      .from(userConfigs)
      .where(eq(userConfigs.id, 'uc_recreated_ali'));
    expect(aliAfter?.remoteUserId).toBeNull();

    // Claiming a subscription link for a config that already exists locally under a different
    // username but the SAME remote_user_id must return idempotent success for the owner and
    // claim_already_claimed for another user (never an unhandled 23505 failure).
    await db.insert(userConfigs).values({
      id: 'uc_renamed_claim',
      telegramId: 7030,
      panelId: 'legacy',
      serviceId: 1,
      configUsername: 'old_local_name',
      remoteUserId: 7777,
      remoteCreatedAt: 'created:2026-05-01T00:00:00Z',
      subUrl: 'https://panel.example.com/sub/Secret7777TokenAbc',
    });

    const renamedRemote = remoteUser('new_remote_name', {
      id: 7777,
      created_at: '2026-05-01T00:00:00Z',
      subscription_url: 'https://panel.example.com/sub/Secret7777TokenAbc',
      subscription_urls: { default: 'https://panel.example.com/sub/Secret7777TokenAbc' },
      key_subscription_url: 'https://panel.example.com/sub/key/a1b2c3d4e5f67890abcd',
    });
    const claimSvc = new ConfigService(
      createMockPanelRegistry({
        getUserById: async () => renamedRemote,
        getUsers: (async () => ({
          users: [renamedRemote],
          total: 1,
          status_breakdown: { active: 1 },
        })) as RebeccaService['getUsers'],
      }),
      { getSetting: (_k: string, d: string) => d } as never
    );

    const ownerClaim = await claimSvc.claimSubLink(
      7030,
      'https://panel.example.com/sub/Secret7777TokenAbc'
    );
    expect(ownerClaim.success).toBe(true);
    expect(ownerClaim.messageKey).toBe('claimed_success');

    // Also verifies Rebecca v0.3.0 key_subscription_url recognition & conflict protection
    const intruderClaim = await claimSvc.claimSubLink(
      7031,
      'https://panel.example.com/sub/key/a1b2c3d4e5f67890abcd'
    );
    expect(intruderClaim.success).toBe(false);
    expect(intruderClaim.messageKey).toBe('claim_already_claimed');
  });

  it('persists new services and audit_logs on syncPanelServicesFromRemote against PostgreSQL 16', async () => {
    const db = getDb();
    const registry = new RebeccaPanelRegistry(
      { serviceId: 1 },
      'test_secret_32_bytes_min_len_1234'
    );
    await registry.reload();
    (registry as unknown as { clients: Map<string, unknown> }).clients.set('legacy', {
      listServices: async () => ({
        services: [
          {
            id: 42,
            name: 'NL-Direct',
            description: 'Direct XHTTP',
            usage_coefficient: 1,
            used_traffic: 0,
            lifetime_used_traffic: 0,
            host_count: 3,
            user_count: 10,
            has_hosts: true,
            broken: false,
          },
        ],
        total: 1,
      }),
    });

    const syncResult = await registry.syncPanelServicesFromRemote('legacy', {
      actorTelegramId: 9001,
    });
    expect(syncResult.added).toBe(1);
    expect(syncResult.services.some((s) => s.serviceId === 42 && s.name === 'NL-Direct')).toBe(
      true
    );

    const audits = await db
      .select()
      .from(auditLogs)
      .where(
        and(eq(auditLogs.action, 'admin_panel_services_sync'), eq(auditLogs.entityId, 'legacy'))
      );
    expect(audits).toHaveLength(1);
    expect(audits[0]?.actorTelegramId).toBe(9001);

    // Clean up catalog service #42 so subsequent tests see only seeded default service #1
    await getPool().query(
      `DELETE FROM rebecca_panel_services WHERE panel_id = 'legacy' AND service_id = 42`
    );
  });
});
