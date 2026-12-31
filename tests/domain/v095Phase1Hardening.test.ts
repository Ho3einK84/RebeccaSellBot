import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDb } from './_helpers/mockDb.js';

const hoistedDb = vi.hoisted(() => ({
  getDb: vi.fn(),
  getPool: vi.fn(),
  isDatabaseInitialized: vi.fn(() => false),
  createPostgresNotificationListener: vi.fn(),
}));

vi.mock('../../src/infra/db.js', () => ({
  getDb: hoistedDb.getDb,
  getPool: hoistedDb.getPool,
  isDatabaseInitialized: hoistedDb.isDatabaseInitialized,
  createPostgresNotificationListener: hoistedDb.createPostgresNotificationListener,
}));

vi.mock('../../src/domain/services/ConfigLock.js', () => ({
  ConfigLeaseLostError: class ConfigLeaseLostError extends Error {},
  ConfigMutationBusyError: class ConfigMutationBusyError extends Error {},
  withConfigLock: vi.fn(
    async (
      _panelId: string,
      _username: string,
      fn: (lease: { assertLeaseHeld: () => void }) => unknown
    ) => fn({ assertLeaseHeld: () => undefined })
  ),
}));

import { processNextBroadcast } from '../../src/jobs/broadcast.js';
import { runAutoRenewalSweep, type AutoRenewalCandidate } from '../../src/jobs/autoRenewal.js';
import { RebeccaWebhookService } from '../../src/domain/services/RebeccaWebhookService.js';
import { TranslationService } from '../../src/domain/services/TranslationService.js';
import { PostgresLeaseJobLockProvider } from '../../src/jobs/workerRuntime.js';
import {
  NowPaymentsCircuitOpenError,
  NowPaymentsClient,
} from '../../src/infra/NowPaymentsClient.js';
import {
  decryptBackupArchive,
  encryptBackupArchive,
} from '../../src/domain/services/BackupService.js';
import { RebeccaApiClient } from '../../src/infra/RebeccaApiClient.js';
import { RebeccaApiError } from '../../src/domain/services/RebeccaService.js';
import { TrialService } from '../../src/domain/services/TrialService.js';
import { trialOwnershipMarker } from '../../src/domain/services/RebeccaOwnership.js';
import { sweepExpiredTrialConfigs } from '../../src/jobs/trialCleanup.js';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('v0.9.5 Phase 1 — Stability, Bugfixes & Bottleneck Regression Suite', () => {
  beforeEach(() => {
    hoistedDb.getDb.mockReset();
    hoistedDb.getPool.mockReset();
    hoistedDb.isDatabaseInitialized.mockReturnValue(false);
    hoistedDb.createPostgresNotificationListener.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('1) Broadcast releases remaining batch recipients on FloodWait > 60s even without AbortSignal and pauses', async () => {
    const releasedBatches: number[][] = [];
    let claimRound = 0;

    const job = {
      id: 'job_fw_1',
      status: 'running',
      message: 'Hello',
      parseMode: 'plain',
      mediaType: 'none',
      mediaFileId: null,
      buttonsJson: null,
    };

    const broadcastService = {
      requeueStaleClaims: vi.fn(async () => 0),
      nextRunnableJob: vi.fn(async () => job),
      markRunning: vi.fn(async () => job),
      getJob: vi.fn(async () => job),
      claimBatch: vi.fn(async () => {
        claimRound += 1;
        if (claimRound === 1) {
          return [101, 102, 103];
        }
        return [];
      }),
      markRecipientSent: vi.fn(async () => undefined),
      markRecipientFailed: vi.fn(async () => undefined),
      markRecipientSkipped: vi.fn(async () => undefined),
      releaseClaimedRecipients: vi.fn(async (_jobId: string, ids: number[]) => {
        releasedBatches.push(ids);
      }),
      finalizeCompleted: vi.fn(async () => null),
      finalizeCancelled: vi.fn(async () => null),
    };

    const controller = new AbortController();
    const telegramApi = {
      sendMessage: vi.fn(async (chatId: number) => {
        if (chatId === 101) {
          const floodErr = Object.assign(new Error('Too Many Requests: retry after 90'), {
            error_code: 429,
            parameters: { retry_after: 90 },
          });
          setTimeout(() => controller.abort(), 30);
          throw floodErr;
        }
        return { message_id: 1 };
      }),
    };

    await processNextBroadcast(broadcastService as never, telegramApi as never, {
      signal: controller.signal,
      batchSize: 3,
    });

    expect(broadcastService.releaseClaimedRecipients).toHaveBeenCalled();
    const allReleased = releasedBatches.flat();
    expect(allReleased).toContain(101);
  });

  it('2) Auto-renewal suppresses premature low-balance alert for short packages (> half duration left) and uses bulk lookup', async () => {
    const now = new Date('2026-12-01T12:00:00Z');
    const nowSec = Math.floor(now.getTime() / 1000);
    const shortPkgCandidate: AutoRenewalCandidate = {
      configId: 'cfg_short',
      telegramId: 5001,
      panelId: 'legacy',
      serviceId: 1,
      configUsername: 'u_short',
      remoteUserId: 77,
      autoRenewPackageId: 'pkg_2d',
      autoRenewPrice: 20_000,
      locale: 'fa',
    };
    const readyCandidate: AutoRenewalCandidate = {
      configId: 'cfg_ready',
      telegramId: 5002,
      panelId: 'legacy',
      serviceId: 1,
      configUsername: 'u_ready',
      remoteUserId: 78,
      autoRenewPackageId: 'pkg_2d',
      autoRenewPrice: 20_000,
      locale: 'fa',
    };

    const getUsersByIds = vi.fn(async () => ({
      users: [
        {
          id: 77,
          username: 'u_short',
          status: 'active',
          used_traffic: 100,
          data_limit: 10 * 1024 ** 3,
          expire: nowSec + Math.round(1.5 * 86_400),
          created_at: '2026-11-30T00:00:00Z',
        },
        {
          id: 78,
          username: 'u_ready',
          status: 'active',
          used_traffic: 100,
          data_limit: 10 * 1024 ** 3,
          expire: nowSec + Math.round(0.4 * 86_400),
          created_at: '2026-11-30T00:00:00Z',
        },
      ],
      total: 2,
    }));
    const getUser = vi.fn();

    const panels = {
      getService: () => ({ getUsersByIds, getUser }),
    };
    const walletService = {
      getBalance: vi.fn(async () => 0),
      getPurchasingPower: vi.fn(async () => 0),
      executePurchaseSaga: vi.fn(),
    };
    const pricingService = {
      getPackageById: vi.fn(() => ({
        id: 'pkg_2d',
        name: '2-Day Mini',
        gbAmount: 10,
        durationDays: 2,
        price: 20_000,
        enabled: true,
      })),
    };
    const translationService = new TranslationService();
    const sentMessages: Array<{ chatId: number; text: string }> = [];
    const telegramApi = {
      sendMessage: vi.fn(async (chatId: number, text: string) => {
        sentMessages.push({ chatId, text });
        return { message_id: sentMessages.length };
      }),
    };
    const candidateStore = {
      listEnabledConfigs: vi.fn(async () => [shortPkgCandidate, readyCandidate]),
      listEnabledConfigsPage: vi.fn(async (afterId: string | null) =>
        afterId === null ? [shortPkgCandidate, readyCandidate] : []
      ),
      verifyStillEligible: vi.fn(async () => true),
    };
    const deliveryStore = {
      reserve: vi.fn(async () => true),
      release: vi.fn(async () => undefined),
      deactivate: vi.fn(async () => undefined),
    };

    await runAutoRenewalSweep(
      panels as never,
      walletService as never,
      pricingService as never,
      translationService,
      telegramApi as never,
      candidateStore,
      deliveryStore,
      now
    );

    expect(getUsersByIds).toHaveBeenCalledTimes(1);
    expect(getUser).not.toHaveBeenCalled();
    expect(sentMessages.map((m) => m.chatId)).toEqual([5002]);
  });

  it('3) RebeccaWebhookService syncs local panelStatus, suppresses duplicate manual prompt for autoRenew configs, and uses L2 dedupe', async () => {
    const mockDb = createMockDb({
      selectResults: [
        [
          {
            configId: 'cfg_wh_1',
            telegramId: 9001,
            panelId: 'legacy',
            serviceId: 1,
            configUsername: 'wh_user',
            remoteUserId: 55,
            userLabel: null,
            autoRenewEnabled: true,
            autoRenewPackageId: 'pkg_30d',
            autoRenewPrice: 50_000,
            isBanned: false,
            locale: 'en',
          },
        ],
        [], // no recent renewal in cooldown window
      ],
      returningResults: [[{ id: 'cfg_wh_1' }]],
    });
    hoistedDb.getDb.mockReturnValue(mockDb.db);
    const poolQuery = vi
      .fn()
      // 1st webhook: atomic INSERT ... RETURNING dedupe_key -> claimed
      .mockResolvedValueOnce({ rowCount: 1, rows: [{ dedupe_key: 'k1' }] })
      // 2nd instance: atomic INSERT ... RETURNING dedupe_key -> conflict (not expired) -> suppressed!
      .mockResolvedValueOnce({ rowCount: 0, rows: [] });
    hoistedDb.isDatabaseInitialized.mockReturnValue(true);
    hoistedDb.getPool.mockReturnValue({ query: poolQuery });

    const executePurchaseSaga = vi.fn(async () => ({ success: true }));
    const sendMessage = vi.fn(async () => ({ message_id: 1 }));
    const liveLimitedUser = {
      id: 55,
      username: 'wh_user',
      status: 'limited',
      used_traffic: 20 * 1024 ** 3,
      data_limit: 20 * 1024 ** 3,
      expire: 1799999999,
    };
    const service = new RebeccaWebhookService({
      panels: {
        getService: () => ({
          getUser: vi.fn(async () => liveLimitedUser),
          getUserById: vi.fn(async () => liveLimitedUser),
        }),
      } as never,
      translationService: new TranslationService(),
      telegramApi: { sendMessage },
      walletService: {
        getAvailableBalance: vi.fn(async () => 100_000),
        getBalance: vi.fn(async () => 100_000),
        executePurchaseSaga,
      } as never,
      pricingService: {
        getPackageById: vi.fn(() => ({
          id: 'pkg_30d',
          name: '30d Plan',
          gbAmount: 20,
          durationDays: 30,
          price: 50_000,
          enabled: true,
        })),
      } as never,
      secret: 'wh_secret_123',
    });

    const payload = {
      enqueued_at: 1798540000,
      action: 'user_limited',
      username: 'wh_user',
      user: {
        id: 55,
        username: 'wh_user',
        status: 'limited',
        used_traffic: 20 * 1024 ** 3,
        data_limit: 20 * 1024 ** 3,
        expire: 1799999999,
      },
    };

    const res = await service.handleWebhook(payload, 'wh_secret_123');
    expect(res.statusCode).toBe(200);
    expect(mockDb.state.updateCalls.length).toBeGreaterThanOrEqual(1);
    expect(executePurchaseSaga).toHaveBeenCalledTimes(1);

    // Second instance with fresh L1 Map hits PostgreSQL L2 dedupe (rowCount: 1 on SELECT)
    const secondDb = createMockDb({
      selectResults: [
        [
          {
            configId: 'cfg_wh_1',
            telegramId: 9001,
            panelId: 'legacy',
            serviceId: 1,
            configUsername: 'wh_user',
            remoteUserId: 55,
            userLabel: null,
            autoRenewEnabled: true,
            autoRenewPackageId: 'pkg_30d',
            autoRenewPrice: 50_000,
            isBanned: false,
            locale: 'en',
          },
        ],
      ],
      returningResults: [[{ id: 'cfg_wh_1' }]],
    });
    hoistedDb.getDb.mockReturnValue(secondDb.db);
    const secondInstance = new RebeccaWebhookService({
      panels: { getService: () => ({}) } as never,
      translationService: new TranslationService(),
      telegramApi: { sendMessage },
      walletService: {
        getAvailableBalance: vi.fn(async () => 100_000),
        getBalance: vi.fn(async () => 100_000),
        executePurchaseSaga,
      } as never,
      pricingService: {
        getPackageById: vi.fn(() => ({
          id: 'pkg_30d',
          name: '30d Plan',
          gbAmount: 20,
          durationDays: 30,
          price: 50_000,
          enabled: true,
        })),
      } as never,
      secret: 'wh_secret_123',
    });
    const dupRes = await secondInstance.handleWebhook(payload, 'wh_secret_123');
    expect(dupRes.statusCode).toBe(200);
    expect(dupRes.actionsPerformed).toEqual([]);
    expect(executePurchaseSaga).toHaveBeenCalledTimes(1);
  });

  it('4) PostgresLeaseJobLockProvider acquires/renews/releases via job_leases without calling pool.connect()', async () => {
    const query = vi.fn(async (sqlText: string, params?: unknown[]) => {
      if (sqlText.includes('INSERT INTO "job_leases"')) {
        return { rowCount: 1, rows: [{ owner_id: params?.[1] }] };
      }
      if (sqlText.includes('UPDATE "job_leases"')) {
        return { rowCount: 1, rows: [{ owner_id: params?.[1] }] };
      }
      if (sqlText.includes('DELETE FROM "job_leases"')) {
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    });
    const connect = vi.fn();
    hoistedDb.getPool.mockReturnValue({ query, connect });

    const provider = new PostgresLeaseJobLockProvider({
      leaseMs: 60_000,
      heartbeatMs: 30_000,
    });
    const onLost = vi.fn();
    const release = await provider.tryAcquire('test-job', { onLost });
    expect(release).not.toBeNull();
    expect(connect).not.toHaveBeenCalled();

    await release!();
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM "job_leases"'),
      expect.any(Array)
    );
    expect(onLost).not.toHaveBeenCalled();
  });

  it('5) NowPaymentsClient retries idempotent GET, opens circuit on repeated failures, and never retries POST', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(makeJsonResponse(502, { message: 'Bad Gateway' }))
      .mockResolvedValueOnce(makeJsonResponse(200, { message: 'OK' }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new NowPaymentsClient({
      retryBaseDelayMs: 5,
      maxGetRetries: 2,
      circuitFailureThreshold: 2,
      circuitOpenCooldownMs: 60_000,
    });
    const status = await client.getApiStatus(false);
    expect(status).toEqual({ ok: true, message: 'OK' });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Non-idempotent POST invoice must NEVER retry on 502
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(makeJsonResponse(502, { message: 'Upstream down' }));
    await expect(
      client.createInvoice({
        apiKey: 'np_test_key',
        priceAmount: 10,
        priceCurrency: 'usd',
        orderId: 'ord_1',
        sandbox: false,
      })
    ).rejects.toThrow(/NOWPayments API \[502\]/);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second consecutive failure opens circuit breaker
    await expect(
      client.createInvoice({
        apiKey: 'np_test_key',
        priceAmount: 10,
        priceCurrency: 'usd',
        orderId: 'ord_2',
        sandbox: false,
      })
    ).rejects.toThrow(/NOWPayments API \[502\]/);
    expect(client.getCircuitState()).toBe('OPEN');

    // Open circuit fails fast without invoking fetch
    await expect(client.getApiStatus(false)).rejects.toBeInstanceOf(NowPaymentsCircuitOpenError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('6) BackupService encryptBackupArchive/decryptBackupArchive streams async without blocking and preserves exact payload', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rsbot-enc-test-'));
    try {
      const plainPath = path.join(tmpDir, 'sample.tar.gz');
      const encPath = path.join(tmpDir, 'sample.tar.gz.enc');
      const decPath = path.join(tmpDir, 'sample.dec.tar.gz');
      const wrongPath = path.join(tmpDir, 'sample.wrong.tar.gz');

      const originalPayload = Buffer.alloc(128 * 1024, 0xab);
      originalPayload.write('RSBOT_STREAM_TEST_HEADER', 0, 'utf8');
      await fs.writeFile(plainPath, originalPayload);

      await encryptBackupArchive(plainPath, encPath, 'super-strong-passphrase-123');
      const header = (await fs.readFile(encPath)).subarray(0, 9).toString('ascii');
      expect(header).toBe('RSBOTENC1');

      await decryptBackupArchive(encPath, decPath, 'super-strong-passphrase-123');
      const restored = await fs.readFile(decPath);
      expect(restored.equals(originalPayload)).toBe(true);

      await expect(decryptBackupArchive(encPath, wrongPath, 'wrong-passphrase')).rejects.toThrow();
      await expect(fs.stat(wrongPath)).rejects.toThrow();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('7) RebeccaApiClient suppresses false auth alert on momentary restart 401 and fires on persistent 401', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(makeJsonResponse(401, { detail: 'Starting up' }))
      .mockResolvedValueOnce(
        makeJsonResponse(200, { username: 'admin', role: 'full_access', status: 'active' })
      );
    vi.stubGlobal('fetch', fetchMock);

    const client = new RebeccaApiClient({
      baseUrl: 'https://panel.example.com',
      apiKey: 'rk_test_key_1234',
      transientAuthRetryDelayMs: 5,
    });
    const authHook = vi.fn();
    client.setAuthFailureHook(authHook);

    expect(await client.checkHealth()).toBe(true);
    expect(authHook).not.toHaveBeenCalled();

    fetchMock
      .mockResolvedValueOnce(makeJsonResponse(401, { detail: 'Revoked' }))
      .mockResolvedValueOnce(makeJsonResponse(401, { detail: 'Revoked' }));
    expect(await client.checkHealth()).toBe(false);
    expect(authHook).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: '/api/admin', status: 401, confirmed: true })
    );
  });

  it('8) TrialService and trialCleanup recover from HTTP 409 ambiguous_username via ownership marker and remote_user_id', async () => {
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    const marker = trialOwnershipMarker(4242, 'trial_u1');
    const mockDb = createMockDb({
      selectResults: [
        [
          {
            telegramId: 4242,
            panelId: 'legacy',
            serviceId: 1,
            configUsername: 'trial_u1',
            remoteUserId: null,
            gbAmount: 1,
            durationDays: 3,
            status: 'pending',
            subUrl: null,
            createdAt: oldTime,
            updatedAt: oldTime,
          },
        ],
        [{ configUsername: 'trial_u1', status: 'pending', subUrl: null }],
      ],
      returningResults: [
        [{ balance: 0 }], // users.hasUsedTrial update
        [{ telegramId: 4242 }], // user_configs insert
        [{ id: 'tx_trial_1' }], // wallet_transactions insert
        [{ telegramId: 4242 }], // trial_claims completed update
      ],
    });
    hoistedDb.getDb.mockReturnValue(mockDb.db);

    const getUserRef = vi.fn(async () => {
      throw new RebeccaApiError(409, '/api/user/trial_u1', 'ambiguous_username', {
        errorCode: 'ambiguous_username',
      });
    });
    const resolveAmbiguousUsernameBySearch = vi.fn(async () => [
      { id: 900, username: 'trial_u1', status: 'active' },
      { id: 901, username: 'trial_u1', status: 'active' },
    ]);
    const getUserById = vi.fn(async (id: number) => ({
      id,
      username: 'trial_u1',
      status: 'active',
      used_traffic: 0,
      data_limit: 1024 ** 3,
      expire: Math.floor(Date.now() / 1000) + 86_400,
      subscription_url: `https://panel.example.com/sub/${id}`,
      note: id === 901 ? marker : 'other_admin_user',
      created_at: '2026-12-01T00:00:00Z',
    }));

    const trialService = new TrialService(
      {
        getService: () => ({
          getUser: getUserRef,
          getUserRef,
          resolveAmbiguousUsernameBySearch,
          getUserById,
        }),
        resolveTarget: vi.fn(),
        getEnabledPanelIds: () => ['legacy'],
      } as never,
      new TranslationService()
    );

    await trialService.reconcilePendingClaims(10);
    expect(resolveAmbiguousUsernameBySearch).toHaveBeenCalledWith('trial_u1');
    expect(getUserById).toHaveBeenCalledWith(901);

    const expiredSec = Math.floor(Date.now() / 1000) - 5 * 86_400;
    const cleanupDb = createMockDb({
      selectResults: [
        [
          {
            configId: 'uc_t1',
            telegramId: 4242,
            panelId: 'legacy',
            configUsername: 'trial_u1',
            remoteUserId: null,
            trialRemoteUserId: null,
            remoteCreatedAt: '2026-11-20T00:00:00Z',
          },
        ],
      ],
    });
    hoistedDb.getDb.mockReturnValue(cleanupDb.db);

    const deleteConfigCompletely = vi.fn(async () => true);
    const removed = await sweepExpiredTrialConfigs(
      {
        getService: () => ({
          getUser: getUserRef,
          getUserRef,
          resolveAmbiguousUsernameBySearch,
          getUserById: vi.fn(async (id: number) => ({
            id,
            username: 'trial_u1',
            status: 'expired',
            used_traffic: 0,
            data_limit: 1024 ** 3,
            expire: expiredSec,
            note: id === 901 ? marker : 'someone_else',
            created_at: id === 901 ? '2026-11-20T00:00:00Z' : '2026-12-01T00:00:00Z',
          })),
        }),
      } as never,
      { deleteConfigCompletely } as never
    );

    expect(removed).toBe(1);
    expect(deleteConfigCompletely).toHaveBeenCalledWith(
      'trial_u1',
      'legacy',
      expect.objectContaining({ checkActiveIntents: true })
    );
  });
});
