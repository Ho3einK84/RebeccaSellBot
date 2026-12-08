import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getPool } from '../../src/infra/db.js';
import {
  isBlockedSsrfHost,
  readResponseBufferWithLimit,
  readResponseTextWithLimit,
  ResponseTooLargeError,
  validateRebeccaBaseUrl,
} from '../../src/infra/rebeccaBaseUrl.js';
import { normalizeDomainInput } from '../../src/domain/services/domainVerification.js';
import { probeDomainHealth } from '../../src/infra/networkProbe.js';
import { RebeccaApiClient } from '../../src/infra/RebeccaApiClient.js';
import {
  rebeccaUserDetailSchema,
  rebeccaUserListItemSchema,
} from '../../src/infra/RebeccaApiSchemas.js';
import { ExchangeRateClient } from '../../src/infra/ExchangeRateClient.js';
import { downloadTelegramFile, isSafeTelegramFilePath } from '../../src/infra/telegramFiles.js';
import { sanitizeErrorText } from '../../src/infra/logger.js';
import { observedConfigLifecycle } from '../../src/domain/services/ConfigLifecycle.js';
import { normalizeDataLimit } from '../../src/domain/services/TrafficLimit.js';
import { RebeccaService } from '../../src/domain/services/RebeccaService.js';
import {
  ConfigService,
  ConfigSuspendedByAdminError,
  normalizeCustomServiceName,
} from '../../src/domain/services/ConfigService.js';
import { ConfigTransferService } from '../../src/domain/services/ConfigTransferService.js';
import { CleanupService } from '../../src/domain/services/CleanupService.js';
import { ConfigReconciliationService } from '../../src/domain/services/ConfigReconciliationService.js';
import { PendingUsernameGrantService } from '../../src/domain/services/PendingUsernameGrantService.js';
import { UserService } from '../../src/domain/services/UserService.js';
import {
  AdminService,
  BootstrapOwnerRemovalError,
  SelfAdminRemovalError,
} from '../../src/domain/services/AdminService.js';
import {
  BulkGiftService,
  type BulkGiftItem,
  type BulkGiftJob,
} from '../../src/domain/services/BulkGiftService.js';
import { BackupService } from '../../src/domain/services/BackupService.js';
import {
  LEGACY_PANEL_ID,
  RebeccaPanelInUseError,
  RebeccaPanelRegistry,
} from '../../src/domain/services/RebeccaPanelRegistry.js';
import { RebeccaWebhookService } from '../../src/domain/services/RebeccaWebhookService.js';
import {
  normalizeSupportDestinationInput,
  normalizeSupportUsername,
  resolveSupportDestination,
} from '../../src/domain/services/SupportDestination.js';
import {
  computePhoneHash,
  ContactVerificationService,
} from '../../src/domain/services/ContactVerificationService.js';
import { ChannelPostService } from '../../src/domain/services/ChannelPostService.js';
import {
  BroadcastService,
  serializeRichButtons,
} from '../../src/domain/services/BroadcastService.js';
import { ScheduledMessageDeletionService } from '../../src/domain/services/ScheduledMessageDeletionService.js';
import { PackageCategoryService } from '../../src/domain/services/PackageCategoryService.js';
import { AdminAlertService } from '../../src/domain/services/AdminAlertService.js';
import { sanitizeTelegramInlineCode } from '../../src/domain/services/TelegramFormatting.js';
import { resolveDayStartUtc } from '../../src/domain/services/AnalyticsService.js';
import type { TranslationService } from '../../src/domain/services/TranslationService.js';
import { createMockDb, extractSqlText } from './_helpers/mockDb.js';

vi.mock('../../src/infra/db.js', () => ({ getDb: vi.fn(), getPool: vi.fn() }));
vi.mock('../../src/infra/logger.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  };
});

describe('v0.6.1 Wave 3 — Core Domain, Cleanup, Config Lifecycle, SSRF & Identity Integrity', () => {
  const getDbMock = vi.mocked(getDb);
  const getPoolMock = vi.mocked(getPool);

  function mockUnlockedPool() {
    getPoolMock.mockReturnValue({
      query: vi.fn(async (sqlText: string, params?: unknown[]) => {
        if (sqlText.includes('INSERT INTO "config_mutation_leases"')) {
          return { rows: [{ owner_id: params?.[1] }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      }),
    } as never);
  }

  function mockBusyPool() {
    getPoolMock.mockReturnValue({
      query: vi.fn(async (sqlText: string) => {
        if (sqlText.includes('INSERT INTO "config_mutation_leases"')) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 1 };
      }),
    } as never);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    mockUnlockedPool();
  });

  describe('1. SSRF, HTTP Clients, Schemas & Logging', () => {
    it('blocks special IPv4/IPv6 ranges, single-label hosts, numeric TLDs, and enforces streaming byte limits', async () => {
      // Extended IPv4 ranges
      for (const ip of [
        '192.0.0.1',
        '198.18.0.1',
        '198.19.255.254',
        '192.0.2.10',
        '198.51.100.42',
        '203.0.113.7',
      ]) {
        expect(isBlockedSsrfHost(ip), ip).toBe(true);
      }
      expect(isBlockedSsrfHost('1.1.1.1')).toBe(false);
      expect(isBlockedSsrfHost('8.8.8.8')).toBe(false);

      // 128-bit IPv6 canonical checks
      for (const ip6 of [
        '::',
        '::1',
        '::ffff:127.0.0.1',
        '::ffff:7f00:1',
        '::ffff:169.254.169.254',
        '::127.0.0.1',
        '64:ff9b::10.0.0.1',
        '64:ff9b:1::1',
        '2002:7f00:1::1',
        '2001:0000:4136:e378::1',
        '100::1',
        'fc00::1',
        'fd12:3456::1',
        'fe80::1',
        'fec0::1',
        'ff02::1',
        '2001:db8::1',
      ]) {
        expect(isBlockedSsrfHost(ip6), ip6).toBe(true);
      }
      expect(isBlockedSsrfHost('2606:4700:4700::1111')).toBe(false);

      // Single-label hosts and numeric TLDs
      expect(isBlockedSsrfHost('redis')).toBe(true);
      expect(isBlockedSsrfHost('metadata')).toBe(true);
      expect(isBlockedSsrfHost('evil.1234')).toBe(true);
      expect(isBlockedSsrfHost('panel.example.com')).toBe(false);
      expect(() => validateRebeccaBaseUrl('https://metadata/latest')).toThrow();
      expect(() => validateRebeccaBaseUrl('https://[64:ff9b::169.254.169.254]')).toThrow();

      // Streaming byte cap rejects chunked oversized bodies even without Content-Length
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(64));
          controller.enqueue(new Uint8Array(64));
          controller.close();
        },
      });
      const bigRes = new Response(stream);
      await expect(readResponseBufferWithLimit(bigRes, 100)).rejects.toBeInstanceOf(
        ResponseTooLargeError
      );

      const okRes = new Response('hello world');
      await expect(readResponseTextWithLimit(okRes, 32)).resolves.toBe('hello world');
    });

    it('hardens normalizeDomainInput and probeDomainHealth against localhost, IPs, redirects, and bad JSON', async () => {
      expect(normalizeDomainInput('localhost').valid).toBe(false);
      expect(normalizeDomainInput('localhost', { allowLocalhost: true }).valid).toBe(true);
      expect(normalizeDomainInput('1.2.3.4').valid).toBe(false);
      expect(normalizeDomainInput('host.999').valid).toBe(false);
      expect(normalizeDomainInput('shop.example.com').valid).toBe(true);

      // probeDomainHealth rejects SSRF host without calling fetch
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const blocked = await probeDomainHealth('http://127.0.0.1/api/health');
      expect(blocked.ok).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();

      // probeDomainHealth passes redirect: 'error' and handles JSON null safely
      fetchMock.mockResolvedValueOnce(
        new Response('null', { status: 200, headers: { 'content-type': 'application/json' } })
      );
      const nullJson = await probeDomainHealth('https://shop.example.com');
      expect(nullJson.ok).toBe(false);
      expect(fetchMock).toHaveBeenCalledWith(
        'https://shop.example.com/api/health',
        expect.objectContaining({ redirect: 'error' })
      );
    });

    it('enforces redirect: error, non-retry on all dispatched POSTs, protocol filter, and tolerant schemas in RebeccaApiClient', async () => {
      const fetchMock = vi.fn().mockRejectedValue(new TypeError('network reset'));
      vi.stubGlobal('fetch', fetchMock);
      const client = new RebeccaApiClient({
        baseUrl: 'https://panel.example.com',
        apiKey: 'rk_test_key',
      });

      // Any dispatched POST must never be retried
      await expect(client.resetUserTraffic('alice')).rejects.toThrow();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
        method: 'POST',
        redirect: 'error',
      });

      // toAbsoluteSubscriptionUrl blocks non-http(s) protocols
      expect(client.toAbsoluteSubscriptionUrl('javascript:alert(1)')).toBe('');
      expect(client.toAbsoluteSubscriptionUrl('file:///etc/passwd')).toBe('');
      expect(client.toAbsoluteSubscriptionUrl('/sub/abc')).toBe(
        'https://panel.example.com/sub/abc'
      );

      // Schemas normalize expire: 0 -> null and null subscription_url / links
      const parsedDetail = rebeccaUserDetailSchema.parse({
        username: 'alice',
        status: 'active',
        used_traffic: 0,
        data_limit: 0,
        expire: 0,
        subscription_url: null,
        links: null,
      });
      expect(parsedDetail.expire).toBeNull();
      expect(parsedDetail.data_limit).toBeNull();
      expect(parsedDetail.subscription_url).toBe('');
      expect(parsedDetail.links).toEqual([]);

      const parsedItem = rebeccaUserListItemSchema.parse({
        username: 'bob',
        status: 'active',
        used_traffic: 0,
        expire: 0,
        subscription_url: null,
        links: null,
      });
      expect(parsedItem.expire).toBeNull();
      expect(parsedItem.subscription_url).toBe('');
    });

    it('enforces redirect: error in ExchangeRateClient, hardens telegramFiles, and redacts percent-encoded secrets in logger', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ stats: { 'usdt-rls': { latest: '850000' } } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );
      vi.stubGlobal('fetch', fetchMock);
      const rateClient = new ExchangeRateClient();
      const quote = await rateClient.fetchUsdTomanRate({ forceRefresh: true });
      expect(quote?.rateToman).toBe(85_000);
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' });

      // telegramFiles path & token handling
      expect(isSafeTelegramFilePath('photos/file_1.jpg')).toBe(true);
      expect(isSafeTelegramFilePath('photos/file_1.jpg?foo=1')).toBe(false);
      expect(isSafeTelegramFilePath('photos/file_1#frag')).toBe(false);
      expect(isSafeTelegramFilePath('photos\\file_1.jpg')).toBe(false);
      expect(isSafeTelegramFilePath('photos/file%201.jpg')).toBe(false);

      const tgFetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ok: true, result: { file_path: 'photos/ok.jpg' } }), {
            status: 200,
          })
        )
        .mockResolvedValueOnce(new Response(Buffer.from('img-bytes'), { status: 200 }));
      vi.stubGlobal('fetch', tgFetch);
      const dl = await downloadTelegramFile('123456:ABCdef_789', 'file_id_1');
      expect(dl.ok).toBe(true);
      if (dl.ok) {
        expect(dl.buffer.toString()).toBe('img-bytes');
      }
      expect(String(tgFetch.mock.calls[0]?.[0])).toContain('/bot123456:ABCdef_789/getFile');
      expect(String(tgFetch.mock.calls[0]?.[0])).not.toContain('%3A');
      expect(tgFetch.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' });
      expect(tgFetch.mock.calls[1]?.[1]).toMatchObject({ redirect: 'error' });

      // sanitizeErrorText redacts percent-encoded bot tokens, rbmcp_, and initData
      const sanitized = sanitizeErrorText(
        'err https://api.telegram.org/bot12345678%3AAAbbcc_112233445566778899/getFile rbmcp_SecretToken123456 initData=user%3D123&hash=abc'
      );
      expect(sanitized).not.toContain('AAbbcc');
      expect(sanitized).not.toContain('rbmcp_SecretToken123456');
      expect(sanitized).not.toContain('user%3D123');
      expect(sanitized).toContain('bot[REDACTED]');
      expect(sanitized).toContain('[REDACTED_KEY]');
      expect(sanitized).toContain('initData=[REDACTED]');
    });
  });

  describe('2. CleanupService & ConfigReconciliationService', () => {
    it('CleanupService guards trialClaims & active status even when verifyLivePanel=false, and fail-closes resolveOrphan delete', async () => {
      const deleteConfigCompletely = vi.fn().mockResolvedValue(true);
      const getConfigById = vi.fn();
      const cleanup = new CleanupService({
        configService: { getConfigById, deleteConfigCompletely } as never,
        configReconciliationService: {} as never,
        panelRegistry: {
          getService: vi.fn(() => ({
            getUser: vi.fn(),
            deleteUser: vi.fn(),
          })),
        } as never,
      });

      // previewExpiredConfigs excludes trialClaims & uses limitedSince
      const limitedSince = new Date(Date.now() - 10 * 86_400_000);
      const previewDb = createMockDb({
        selectResults: [
          [
            {
              id: 'uc_lim',
              telegramId: 101,
              panelId: 'legacy',
              serviceId: 1,
              configUsername: 'lim_user',
              panelStatus: 'limited',
              panelExpire: null,
              panelDataLimit: 1024,
              panelUsedTraffic: 1024,
              limitedSince,
              updatedAt: new Date(),
              userGroupId: null,
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(previewDb.db as never);
      const preview = await cleanup.previewExpiredConfigs({
        statuses: ['limited'],
        minDaysExpired: 5,
      });
      expect(preview.candidates[0]?.daysExpired).toBeGreaterThanOrEqual(9);
      const previewWhere = extractSqlText(previewDb.state.selectCalls[0]?.where);
      expect(previewWhere).toContain("'compensating'");
      expect(previewWhere).toContain('reconciliation_required');
      expect(previewWhere).toContain('limited_since');

      // executeExpiredCleanup refuses locally active config even with verifyLivePanel: false
      getConfigById.mockResolvedValueOnce({
        id: 'uc_active',
        telegramId: 101,
        panelId: 'legacy',
        configUsername: 'active_user',
        panelStatus: 'active',
        cleanupHoldUntil: null,
      });
      // And skips expired config when an active trialClaim references it
      getConfigById.mockResolvedValueOnce({
        id: 'uc_trial',
        telegramId: 102,
        panelId: 'legacy',
        configUsername: 'trial_user',
        panelStatus: 'expired',
        cleanupHoldUntil: null,
      });
      const execDb = createMockDb({
        selectResults: [
          [], // purchaseIntents
          [], // refundIntents
          [{ telegramId: 102 }], // trialClaims active!
        ],
      });
      getDbMock.mockReturnValue(execDb.db as never);
      const res = await cleanup.executeExpiredCleanup({
        configIds: ['uc_active', 'uc_trial'],
        verifyLivePanel: false,
        actorTelegramId: 999,
      });
      expect(res).toEqual({ deleted: 0, skipped: 2, failed: 0 });
      expect(deleteConfigCompletely).not.toHaveBeenCalled();

      // resolveOrphan(delete) fails closed when remoteCreatedAt is null
      const nullFpDb = createMockDb({
        selectResults: [
          [
            {
              id: 'iss_null_fp',
              panelId: 'legacy',
              kind: 'remote_unbound',
              configUsername: 'orphan_1',
              remoteCreatedAt: null,
              status: 'open',
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(nullFpDb.db as never);
      await expect(
        cleanup.resolveOrphan({ issueId: 'iss_null_fp', action: 'delete', actorTelegramId: 999 })
      ).rejects.toThrow('CONFIG_INCARNATION_UNVERIFIED');

      // resolveOrphan(delete) blocks when unclaimed pendingUsernameGrant references config
      const grantRefDb = createMockDb({
        selectResults: [
          [
            {
              id: 'iss_grant',
              panelId: 'legacy',
              kind: 'remote_unbound',
              configUsername: 'orphan_2',
              remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
              status: 'open',
            },
          ],
          [], // existingLocal
          [], // purchaseIntents
          [], // refundIntents
          [], // trialClaims
          [{ id: 'pug_1' }], // unclaimed pendingUsernameGrant
        ],
      });
      getDbMock.mockReturnValue(grantRefDb.db as never);
      await expect(
        cleanup.resolveOrphan({ issueId: 'iss_grant', action: 'delete', actorTelegramId: 999 })
      ).rejects.toThrow('ORPHAN_CONFIG_HAS_ACTIVE_REFERENCES');
    });

    it('ConfigReconciliationService deduplicates remote pages, isolates missing incarnation per-record, respects abort, and locks mutations', async () => {
      const panelService = {
        getUsers: vi.fn(),
        getUser: vi.fn(),
      };
      const recon = new ConfigReconciliationService({
        getEnabledPanelIds: () => ['panel_a'],
        getService: () => panelService as never,
        resolveTarget: vi.fn().mockResolvedValue({ panelId: 'panel_a', serviceId: 1 }),
      } as never);

      // Deduplicates duplicate username across pages & isolates missing created_at (REMOTE_INCARNATION_UNAVAILABLE)
      panelService.getUsers
        .mockResolvedValueOnce({
          users: [
            {
              username: 'dup_user',
              status: 'active',
              created_at: '2026-01-01T00:00:00Z',
              subscription_url: 'https://sub/dup',
            },
            {
              username: 'no_fp_user',
              status: 'active',
              created_at: null,
              subscription_url: '',
            },
          ],
          total: 3,
          status_breakdown: {},
        })
        .mockResolvedValueOnce({
          users: [
            {
              username: 'dup_user',
              status: 'active',
              created_at: '2026-01-01T00:00:00Z',
              subscription_url: 'https://sub/dup',
            },
          ],
          total: 3,
          status_breakdown: {},
        });

      const scanDb = createMockDb({
        selectResults: [[]],
        returningResults: [[{ status: 'open' }]],
      });
      getDbMock.mockReturnValue(scanDb.db as never);
      const summary = await recon.scan();
      expect(summary.failedPanels).toEqual([]);
      expect(summary.remoteUnbound).toBe(1);

      // establishRemoteBaseline honors AbortSignal before calling resolveStaleObservations
      const ac = new AbortController();
      panelService.getUsers.mockImplementationOnce(async () => {
        ac.abort();
        return { users: [], total: 0, status_breakdown: {} };
      });
      const abortedDb = createMockDb();
      getDbMock.mockReturnValue(abortedDb.db as never);
      await recon.establishRemoteBaseline(999, { signal: ac.signal });
      expect(abortedDb.state.updateCalls).toHaveLength(0);
      expect(abortedDb.state.deleteCalls).toHaveLength(0);

      // removeLocalMissing blocks when active purchaseIntent references config
      const refBlockedDb = createMockDb({
        selectResults: [
          [
            {
              id: 'iss_loc',
              panelId: 'panel_a',
              kind: 'local_missing_remote',
              configUsername: 'u_busy',
              localConfigId: 'uc_busy',
              localOwnerTelegramId: 101,
              status: 'open',
            },
          ],
          [{ id: 'pi_active' }],
        ],
      });
      getDbMock.mockReturnValue(refBlockedDb.db as never);
      await expect(recon.removeLocalMissing('iss_loc', 999)).rejects.toThrow(
        'ORPHAN_CONFIG_HAS_ACTIVE_REFERENCES'
      );
    });
  });

  describe('3. ConfigLifecycle, TrafficLimit, RebeccaService, ConfigService & ConfigTransferService', () => {
    it('tracks limitedSince without updatedAt churn, validates finite GB, and ignores timestamp/ID counter poisoning', async () => {
      const t1 = new Date('2026-05-01T10:00:00Z');
      const t2 = new Date('2026-05-02T10:00:00Z');

      const firstLimited = observedConfigLifecycle(
        { status: 'limited', used_traffic: 100, data_limit: 100, expire: null },
        t1
      );
      expect(firstLimited.limitedSince).toEqual(t1);
      expect(firstLimited.updatedAt).toEqual(t1);

      // Subsequent unchanged limited observation preserves limitedSince & avoids updatedAt churn
      const stillLimited = observedConfigLifecycle(
        { status: 'limited', used_traffic: 100, data_limit: 100, expire: null },
        t2,
        {
          panelStatus: 'limited',
          panelDataLimit: 100,
          panelExpire: null,
          panelOnHoldDuration: null,
          limitedSince: t1,
        }
      );
      expect(stillLimited.limitedSince).toEqual(t1);
      expect(stillLimited.updatedAt).toBeUndefined();

      // Reactivation clears limitedSince
      const reactivated = observedConfigLifecycle(
        { status: 'active', used_traffic: 100, data_limit: 200, expire: null },
        t2,
        {
          panelStatus: 'limited',
          panelDataLimit: 100,
          panelExpire: null,
          panelOnHoldDuration: null,
          limitedSince: t1,
        }
      );
      expect(reactivated.limitedSince).toBeNull();
      expect(reactivated.updatedAt).toEqual(t2);

      // TrafficLimit rejects Infinity / -Infinity / NaN (returns undefined instead of finite limit)
      expect(normalizeDataLimit(Number.POSITIVE_INFINITY)).toBeUndefined();
      expect(normalizeDataLimit(Number.NEGATIVE_INFINITY)).toBeUndefined();
      expect(normalizeDataLimit(Number.NaN)).toBeUndefined();
      expect(normalizeDataLimit('Infinity')).toBeUndefined();
      expect(normalizeDataLimit(1024)).toBe(1024);

      // RebeccaService ignores >=9-digit numeric suffixes (timestamps/Telegram IDs)
      const rebecca = new RebeccaService({
        resetCircuitBreaker: vi.fn(),
        isCircuitOpen: vi.fn(() => false),
        getUsers: vi.fn().mockResolvedValue({
          users: [
            { username: 'vip_42' },
            { username: 'vip_1733600000' }, // 10-digit unix timestamp must be ignored
            { username: 'vip_999999999999' }, // > INT4 must be ignored
          ],
          total: 3,
        }),
      } as never);
      await expect(rebecca.getHighestCounterForPrefix('vip_')).resolves.toBe(42);
    });

    it('rejects trailing 7+ digits in custom names, blocks non-user self-reenable, and enforces ConfigTransferService guards', async () => {
      expect(normalizeCustomServiceName('myvpn_1234567')).toBeNull();
      expect(normalizeCustomServiceName('myvpn_123')).toBe('myvpn_123');

      const rebeccaMock = {
        getUser: vi.fn().mockResolvedValue({
          username: 'alice',
          status: 'disabled',
          created_at: '2026-01-01T00:00:00Z',
          subscription_url: 'https://sub/alice',
        }),
        enableUser: vi.fn(),
        disableUser: vi.fn(),
      };
      const cfgSvc = new ConfigService(rebeccaMock as never);
      const nullReasonDisabledCfg = {
        id: 'uc_1',
        telegramId: 1001,
        panelId: 'legacy',
        serviceId: 1,
        configUsername: 'alice',
        panelStatus: 'disabled',
        disabledReason: null,
        remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
      };
      // User cannot self-enable when disabledReason is null (unknown/admin)
      getDbMock.mockReturnValue(
        createMockDb({ selectResults: [[nullReasonDisabledCfg], [nullReasonDisabledCfg]] })
          .db as never
      );
      await expect(cfgSvc.enableConfig('alice', 'legacy', 'user')).rejects.toBeInstanceOf(
        ConfigSuspendedByAdminError
      );
      expect(rebeccaMock.enableUser).not.toHaveBeenCalled();

      // User cannot downgrade already-disabled admin config to disabledReason='user'
      getDbMock.mockReturnValue(
        createMockDb({ selectResults: [[nullReasonDisabledCfg], [nullReasonDisabledCfg]] })
          .db as never
      );
      await expect(cfgSvc.disableConfig('alice', 'legacy', 'user')).rejects.toBeInstanceOf(
        ConfigSuspendedByAdminError
      );
      expect(rebeccaMock.disableUser).not.toHaveBeenCalled();

      // ConfigTransferService blocks transfer when an active refund intent exists
      rebeccaMock.getUser.mockResolvedValueOnce({
        username: 'alice',
        status: 'active',
        created_at: '2026-01-01T00:00:00Z',
        subscription_url: 'https://sub/alice',
      });
      const transferSvc = new ConfigTransferService(rebeccaMock as never);
      const activeCfg = {
        id: 'uc_t1',
        telegramId: 1001,
        panelId: 'legacy',
        serviceId: 1,
        configUsername: 'alice',
        panelStatus: 'active',
        disabledReason: null,
        remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
      };
      getDbMock.mockReturnValue(
        createMockDb({
          selectResults: [
            [{ telegramId: 2002, isBanned: false }],
            [activeCfg],
            [activeCfg],
            [
              { telegramId: 1001, isBanned: false },
              { telegramId: 2002, isBanned: false },
            ], // participantRows inside tx
            [], // purchaseIntents
            [{ id: 'ri_active' }], // refundIntents!
          ],
        }).db as never
      );
      await expect(
        transferSvc.transfer({
          configId: 'uc_t1',
          fromTelegramId: 1001,
          toTelegramId: 2002,
          actorTelegramId: 1001,
        })
      ).rejects.toThrow('CONFIG_TRANSFER_ACTIVE_OPERATION');

      // Non-admin cannot transfer expired config
      rebeccaMock.getUser.mockResolvedValueOnce({
        username: 'alice',
        status: 'expired',
        created_at: '2026-01-01T00:00:00Z',
        subscription_url: 'https://sub/alice',
      });
      const expiredCfg = { ...activeCfg, panelStatus: 'expired' };
      getDbMock.mockReturnValue(
        createMockDb({
          selectResults: [[{ telegramId: 2002, isBanned: false }], [expiredCfg], [expiredCfg]],
        }).db as never
      );
      await expect(
        transferSvc.transfer({
          configId: 'uc_t1',
          fromTelegramId: 1001,
          toTelegramId: 2002,
          actorTelegramId: 1001,
        })
      ).rejects.toThrow('CONFIG_EXPIRED_CANNOT_TRANSFER');
    });
  });

  describe('4. PendingUsernameGrantService, UserService & AdminService', () => {
    it('enforces config pair consistency, isNewUser=false block, banned check, and remote verification on PendingUsernameGrantService', async () => {
      const svc = new PendingUsernameGrantService();

      // Half-populated config pair rejected
      await expect(
        svc.upsertGrant({
          username: 'alice_tg',
          assignedConfigPanelId: 'legacy',
          assignedConfigUsername: null,
          actorTelegramId: 1,
        })
      ).rejects.toThrow('INVALID_ASSIGNED_CONFIG_PAIR');

      // Username-change hijack blocked when isNewUser === false
      await expect(
        svc.claimGrantForUser(101, 'alice_tg', { isNewUser: false })
      ).resolves.toBeNull();

      // Banned user cannot claim grant inside tx
      const bannedDb = createMockDb({
        selectResults: [
          [
            {
              id: 'pug_1',
              usernameLower: 'alice_tg',
              initialBalance: 50_000,
              groupId: null,
              groupDurationDays: null,
              assignedConfigPanelId: null,
              assignedConfigUsername: null,
              createdBy: 1,
            },
          ],
          [{ telegramId: 101, isBanned: true }],
        ],
      });
      getDbMock.mockReturnValue(bannedDb.db as never);
      await expect(svc.claimGrantForUser(101, 'alice_tg', { isNewUser: true })).resolves.toBeNull();
      expect(bannedDb.state.updateCalls).toHaveLength(0);

      // Already-bound config throws and rolls back instead of silently dropping config
      const conflictDb = createMockDb({
        selectResults: [
          [
            {
              id: 'pug_2',
              usernameLower: 'bob_tg',
              initialBalance: 10_000,
              groupId: null,
              groupDurationDays: null,
              assignedConfigPanelId: 'legacy',
              assignedConfigUsername: 'cfg_taken',
              createdBy: 1,
            },
          ],
          [{ telegramId: 202, isBanned: false }],
          [{ id: 'uc_other', telegramId: 999, configUsername: 'cfg_taken' }],
        ],
        returningResults: [
          [
            {
              id: 'pug_2',
              usernameLower: 'bob_tg',
              initialBalance: 10_000,
              groupId: null,
              groupDurationDays: null,
              assignedConfigPanelId: 'legacy',
              assignedConfigUsername: 'cfg_taken',
              createdBy: 1,
            },
          ],
        ],
      });
      getDbMock.mockReturnValue(conflictDb.db as never);
      await expect(svc.claimGrantForUser(202, 'bob_tg')).rejects.toThrow(
        'PENDING_GRANT_CONFIG_ALREADY_BOUND'
      );
    });

    it('rejects ambiguous usernames, redacts subUrl metadata, blocks banning admins, and protects bootstrap owners & self-removal', async () => {
      const userSvc = new UserService();
      // Ambiguous username (>1 match) returns null
      getDbMock.mockReturnValue(
        createMockDb({
          selectResults: [
            [
              { telegramId: 1, username: 'dup' },
              { telegramId: 2, username: 'dup' },
            ],
            [
              { telegramId: 1, username: 'dup' },
              { telegramId: 2, username: 'dup' },
            ],
          ],
        }).db as never
      );
      await expect(userSvc.findExactProfileByIdentifier('@dup')).resolves.toBeNull();
      await expect(userSvc.findTransferRecipient('@dup')).resolves.toBeNull();

      // Banning an admin throws CANNOT_BAN_ADMIN
      getDbMock.mockReturnValue(
        createMockDb({ selectResults: [[{ telegramId: 1001 }]] }).db as never
      );
      await expect(userSvc.setBanned(1001, true, 999)).rejects.toThrow('CANNOT_BAN_ADMIN');

      // Audit metadata redacts subUrl / sub_url
      const auditDb = createMockDb();
      getDbMock.mockReturnValue(auditDb.db as never);
      await userSvc.recordAdminAction({
        actorTelegramId: 1,
        action: 'inspect',
        entityType: 'config',
        entityId: 'uc_1',
        metadata: { subUrl: 'https://secret/sub/tok', sub_url: 'https://secret/2', safe: 'ok' },
      });
      const persisted = JSON.parse(auditDb.state.insertCalls[0]?.values.metadata as string);
      expect(persisted).toEqual({
        subUrl: '[REDACTED]',
        sub_url: '[REDACTED]',
        safe: 'ok',
      });

      // AdminService blocks self-removal and non-bootstrap removal of bootstrap owner
      const adminSvc = new AdminService();
      getDbMock.mockReturnValue(
        createMockDb({
          selectResults: [
            [
              { telegramId: 1001, addedBy: null },
              { telegramId: 2002, addedBy: 1001 },
            ],
          ],
        }).db as never
      );
      await expect(adminSvc.removeAdmin(2002, 2002)).rejects.toBeInstanceOf(SelfAdminRemovalError);

      getDbMock.mockReturnValue(
        createMockDb({
          selectResults: [
            [
              { telegramId: 1001, addedBy: null },
              { telegramId: 2002, addedBy: 1001 },
            ],
          ],
        }).db as never
      );
      await expect(adminSvc.removeAdmin(1001, 2002)).rejects.toBeInstanceOf(
        BootstrapOwnerRemovalError
      );
    });
  });

  describe('5. BulkGiftService, BackupService, RebeccaPanelRegistry & RebeccaWebhookService', () => {
    it('BulkGiftService fails closed when local config deleted, requeues on busy lock, and wakes worker on cancel', async () => {
      const bulkSvc = new BulkGiftService({
        getUser: vi.fn(),
        updateUser: vi.fn(),
      } as never);
      const woken: string[] = [];
      bulkSvc.registerJobQueuedHook((id) => woken.push(id));

      getDbMock.mockReturnValue(
        createMockDb({ returningResults: [[{ id: 'job_1' }]] }).db as never
      );
      await expect(bulkSvc.requestCancel('job_1', 999)).resolves.toBe(true);
      expect(woken).toEqual(['job_1']);

      const job = { id: 'job_1', actorTelegramId: 999, giftGb: 5, giftDays: 0 } as BulkGiftJob;
      const item = {
        jobId: 'job_1',
        configId: 'cfg_gone',
        telegramId: 101,
        panelId: 'legacy',
        serviceId: 1,
        configUsername: 'gone_u',
        status: 'processing',
        attempts: 1,
      } as BulkGiftItem;

      // Missing local config fails closed with LOCAL_CONFIG_DELETED
      getDbMock.mockReturnValue(
        createMockDb({
          selectResults: [[{ status: 'running' }], []],
          returningResults: [[{ configId: 'cfg_gone' }]],
        }).db as never
      );
      await expect(bulkSvc.applyGiftToItem(job, item)).resolves.toEqual({
        status: 'skipped',
        reason: 'LOCAL_CONFIG_DELETED',
      });

      // Transient ConfigMutationBusyError requeues back to pending when attempts < 5
      mockBusyPool();
      const requeueDb = createMockDb();
      getDbMock.mockReturnValue(requeueDb.db as never);
      await expect(bulkSvc.applyGiftToItem(job, item)).resolves.toEqual({
        status: 'skipped',
        reason: 'CONFIG_MUTATION_BUSY_REQUEUED',
      });
      expect(requeueDb.state.updateCalls[0]?.set).toMatchObject({ status: 'pending' });
    });

    it('BackupService does not leak isBackingUp on validation errors and rejects placeholder dump outside NODE_ENV=test', async () => {
      const ts = {
        getSetting: vi.fn(() => ''),
        getSettingBool: vi.fn(() => false),
      } as unknown as TranslationService;
      const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'rsbot-v061-bak-'));
      try {
        const svc = new BackupService(ts, {
          databaseUrl: 'postgres://u:p@127.0.0.1:5432/db',
          instanceName: 'main_1',
          tempBaseDir: tmpBase,
        });
        await expect(svc.createBackupBundle({ label: '../evil' })).rejects.toThrow(
          'INVALID_BACKUP_LABEL'
        );
        // Lock was NOT leaked — valid call succeeds immediately
        const okBundle = await svc.createBackupBundle({ label: 'safe_label' });
        expect(path.dirname(okBundle.archivePath)).not.toBe(tmpBase);
        const parentStat = await fs.stat(path.dirname(okBundle.archivePath));
        expect(parentStat.mode & 0o777).toBe(0o700);
        await okBundle.cleanup();

        const origEnv = process.env.NODE_ENV;
        try {
          process.env.NODE_ENV = 'development';
          await expect(svc.createBackupBundle({ label: 'dev_fail' })).rejects.toThrow(
            /DATABASE_DUMP_FAILED/
          );
        } finally {
          process.env.NODE_ENV = origEnv;
        }
      } finally {
        await fs.rm(tmpBase, { recursive: true, force: true });
      }
    });

    it('RebeccaPanelRegistry blocks deletePanel when unclaimed pendingUsernameGrants exist and RebeccaWebhookService blocks ambiguous cross-panel fanout', async () => {
      const registry = new RebeccaPanelRegistry({ serviceId: 1 }, 'test-secret-key-0123456789abcd');
      const blockedPanelDb = createMockDb({
        selectResults: [
          [
            {
              id: LEGACY_PANEL_ID,
              enabled: true,
              isDefault: true,
              baseUrl: 'https://a.example.com',
              apiKeyEncrypted: 'x',
              adminPasswordEncrypted: null,
            },
            {
              id: 'rp_2',
              enabled: true,
              isDefault: false,
              baseUrl: 'https://b.example.com',
              apiKeyEncrypted: 'x',
              adminPasswordEncrypted: null,
            },
          ],
          [{ value: 0 }],
          [{ value: 0 }],
          [{ value: 0 }],
          [{ value: 0 }],
          [{ value: 0 }],
          [{ value: 0 }],
          [{ value: 0 }],
          [{ value: 0 }],
          [{ value: 0 }],
          [{ value: 0 }],
          [{ value: 1 }], // unclaimed pendingUsernameGrant!
          [],
        ],
      });
      getDbMock.mockReturnValue(blockedPanelDb.db as never);
      await expect(registry.deletePanel('rp_2')).rejects.toBeInstanceOf(RebeccaPanelInUseError);

      // RebeccaWebhookService: cross-panel ambiguity skipped & incarnation mismatch ignored
      const sendMessage = vi.fn().mockResolvedValue({ message_id: 1 });
      const webhookSvc = new RebeccaWebhookService({
        panels: {} as never,
        translationService: {
          resolveLocale: () => 'en',
          get: (k: string) => k,
        } as never,
        telegramApi: { sendMessage },
        secret: 'top-secret-webhook',
      });
      expect(webhookSvc.verifySecret('top-secret-webhook')).toBe(true);
      expect(webhookSvc.verifySecret('short')).toBe(false);

      // Ambiguous across panel-a and panel-b without panelId -> skipped
      getDbMock.mockReturnValue(
        createMockDb({
          selectResults: [
            [
              {
                configId: 'c1',
                panelId: 'panel-a',
                configUsername: 'same',
                telegramId: 10,
                locale: 'en',
              },
              {
                configId: 'c2',
                panelId: 'panel-b',
                configUsername: 'same',
                telegramId: 20,
                locale: 'en',
              },
            ],
          ],
        }).db as never
      );
      const ambig = await webhookSvc.handleWebhook(
        { username: 'same', action: 'user_limited' },
        'top-secret-webhook'
      );
      expect(ambig.matchedConfigs).toBe(0);
      expect(sendMessage).not.toHaveBeenCalled();

      // Incarnation mismatch ignored
      getDbMock.mockReturnValue(
        createMockDb({
          selectResults: [
            [
              {
                configId: 'c1',
                panelId: 'panel-a',
                configUsername: 'u1',
                telegramId: 10,
                locale: 'en',
                remoteCreatedAt: 'created:2026-01-01T00:00:00Z',
              },
            ],
          ],
        }).db as never
      );
      const mismatch = await webhookSvc.handleWebhook(
        {
          username: 'u1',
          action: 'user_limited',
          panelId: 'panel-a',
          user: { created_at: '2026-06-01T00:00:00Z' },
        },
        'top-secret-webhook'
      );
      expect(mismatch.matchedConfigs).toBe(0);
      expect(sendMessage).not.toHaveBeenCalled();
    });
  });

  describe('6. SupportDestination, ContactVerification, ChannelPost, Broadcast, Utilities & Analytics', () => {
    it('hardens SupportDestination, ContactVerificationService, and ChannelPostService', async () => {
      // SupportDestination: numeric ID checked before username; no negative t.me/ URL
      expect(normalizeSupportDestinationInput('123456789')).toBe('123456789');
      expect(normalizeSupportDestinationInput('@12345')).toBeUndefined();
      expect(normalizeSupportUsername('-1001234567890')).toBe('');
      expect(normalizeSupportUsername('ab12')).toBe('');
      expect(resolveSupportDestination({ rawDestination: '-1001234567890' })).toMatchObject({
        isConfigured: false,
        kind: 'none',
        url: '',
      });

      // ContactVerificationService refuses overwriting an already-verified phone
      const phoneSvc = new ContactVerificationService({ botToken: '123:secret' });
      const existingHash = computePhoneHash('+989120000001', '123:secret');
      getDbMock.mockReturnValue(
        createMockDb({
          selectResults: [[], [{ phoneHash: existingHash, phoneVerifiedAt: new Date() }]],
          returningResults: [[]], // WHERE phone_verified_at IS NULL matched 0 rows
        }).db as never
      );
      await expect(
        phoneSvc.verifyAndBindPhone({ telegramId: 101, rawPhoneNumber: '09120000002' })
      ).resolves.toEqual({ ok: false, reason: 'already_bound' });

      // ChannelPostService: rejects unsafe inviteLink, claims 'publishing', and never marks 'failed' after sendPost succeeds
      const cpSvc = new ChannelPostService();
      await expect(
        cpSvc.upsertChannel({
          chatId: '@chan1',
          inviteLink: 'javascript:alert(1)',
          actorTelegramId: 1,
        })
      ).rejects.toThrow('INVALID_INVITE_LINK');

      const postRow = {
        id: 'cp_1',
        channelId: 'ch_1',
        text: 'Hello',
        parseMode: 'HTML',
        mediaType: 'none',
        mediaFileId: null,
        buttonsJson: null,
        disableNotification: false,
        pinMessage: false,
        status: 'publishing',
      };
      // If DB persistence throws AFTER sendPost succeeded, do NOT overwrite with status: 'failed'
      const updateCalls: Array<Record<string, unknown>> = [];
      let updateIdx = 0;
      const customDb = {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => [{ id: 'ch_1', chatId: '@chan1' }],
            }),
          }),
        }),
        update: () => ({
          set: (vals: Record<string, unknown>) => {
            updateCalls.push(vals);
            updateIdx += 1;
            return {
              where: () => ({
                returning: async () => {
                  if (updateIdx === 1) return [postRow]; // claim 'publishing'
                  throw new Error('PG_CONN_LOST'); // post-send persistence fails
                },
              }),
            };
          },
        }),
      };
      getDbMock.mockReturnValue(customDb as never);
      await expect(
        cpSvc.publishPost('cp_1', {
          getChatInfo: vi.fn(),
          sendPost: vi.fn().mockResolvedValue({ messageId: 555 }),
          editPost: vi.fn(),
          deletePost: vi.fn(),
        })
      ).rejects.toThrow('PG_CONN_LOST');
      expect(updateCalls.some((u) => u.status === 'failed')).toBe(false);
    });

    it('hardens BroadcastService, ScheduledMessageDeletionService, PackageCategoryService, AdminAlertService, TelegramFormatting & AnalyticsService', async () => {
      // BroadcastService: non-array serializeRichButtons & CAST timestamp in nextRunnableJob
      expect(serializeRichButtons('not-an-array' as unknown as null)).toBeNull();
      const bDb = createMockDb({ selectResults: [[]] });
      getDbMock.mockReturnValue(bDb.db as never);
      await new BroadcastService().nextRunnableJob();
      expect(extractSqlText(bDb.state.selectCalls[0]?.where)).toContain('CAST(');

      // ScheduledMessageDeletionService: markAttemptFailed guards status = 'pending'
      const delDb = createMockDb({ returningResults: [[{ status: 'pending' }]] });
      getDbMock.mockReturnValue(delDb.db as never);
      await new ScheduledMessageDeletionService().markAttemptFailed('del_1', 'err', {
        retryable: true,
      });
      expect(extractSqlText(delDb.state.updateCalls[0]?.where)).toContain('status =');

      // PackageCategoryService: validates ID & displayOrder, deletes category discounts in tx
      const catSvc = new PackageCategoryService({
        getSetting: vi.fn(() => '[]'),
        updateSetting: vi.fn(),
      } as never);
      await expect(catSvc.createCategory({ id: '../bad', name: 'X' })).rejects.toThrow(
        'INVALID_CATEGORY_ID'
      );
      await expect(catSvc.createCategory({ name: 'X', displayOrder: Number.NaN })).rejects.toThrow(
        'INVALID_DISPLAY_ORDER'
      );
      const catDelDb = createMockDb({ returningResults: [[{ id: 'cat_1' }]] });
      getDbMock.mockReturnValue(catDelDb.db as never);
      await expect(catSvc.deleteCategory('cat_1')).resolves.toBe(true);
      expect(catDelDb.state.transactionCount).toBe(1);
      expect(catDelDb.state.deleteCalls).toHaveLength(2);

      // AdminAlertService bounds lastSentAt Map at 5,000 entries
      const alertSvc = new AdminAlertService({ cooldownMs: 60_000, now: () => 10_000 });
      alertSvc.attachDelivery({
        getAdminIds: () => [1],
        getAdminLocale: async () => 'en',
        sendMessage: async () => undefined,
      });
      for (let i = 0; i < 5_050; i += 1) {
        await alertSvc.notify({
          kind: 'backup_failed',
          dedupeKey: `k_${i}`,
          messageFa: 'f',
          messageEn: 'e',
        });
      }
      const mapSize = (alertSvc as unknown as { lastSentAt: Map<string, number> }).lastSentAt.size;
      expect(mapSize).toBeLessThanOrEqual(5_000);

      // TelegramFormatting strips trailing backslashes inside inline code
      expect(sanitizeTelegramInlineCode('abc\\')).toBe('abc');
      expect(sanitizeTelegramInlineCode('a`b\\\\')).toBe('ab');

      // AnalyticsService resolveDayStartUtc calculates exact local midnight across IANA timezones
      expect(
        resolveDayStartUtc(new Date('2026-05-10T21:00:00Z'), 'Asia/Tehran').toISOString()
      ).toBe('2026-05-10T20:30:00.000Z');
      expect(
        resolveDayStartUtc(new Date('2026-07-10T02:00:00Z'), 'America/New_York').toISOString()
      ).toBe('2026-07-09T04:00:00.000Z');
      expect(
        resolveDayStartUtc(new Date('2026-01-10T02:00:00Z'), 'America/New_York').toISOString()
      ).toBe('2026-01-09T05:00:00.000Z');
      expect(
        resolveDayStartUtc(new Date('2026-05-10T19:00:00Z'), 'Asia/Kolkata').toISOString()
      ).toBe('2026-05-10T18:30:00.000Z');
    });
  });
});
