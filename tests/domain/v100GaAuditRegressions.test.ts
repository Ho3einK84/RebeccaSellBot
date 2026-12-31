import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoistedDb = vi.hoisted(() => ({
  getDb: vi.fn(),
  getPool: vi.fn(),
  isDatabaseInitialized: vi.fn(() => false),
}));

vi.mock('../../src/infra/db.js', () => hoistedDb);

import { createMockDb } from './_helpers/mockDb.js';
import {
  BackupService,
  type BackupTelegramClient,
} from '../../src/domain/services/BackupService.js';
import {
  ReportGroupService,
  normalizeUnifiedGroupChatId,
} from '../../src/domain/services/ReportGroupService.js';
import { TranslationService } from '../../src/domain/services/TranslationService.js';
import { RebeccaWebhookService } from '../../src/domain/services/RebeccaWebhookService.js';
import { computeBulkGiftMutation } from '../../src/domain/services/BulkGiftService.js';
import { runAutoRenewalSweep } from '../../src/jobs/autoRenewal.js';
import { runBackupSweep } from '../../src/jobs/backup.js';
import { processNextBulkGift } from '../../src/jobs/bulkGift.js';
import { createLogger } from '../../src/infra/logger.js';
import type { RebeccaService } from '../../src/domain/services/RebeccaService.js';

function makeTranslationService(initial: Record<string, string> = {}): TranslationService {
  const ts = new TranslationService();
  const store = new Map<string, string>(Object.entries(initial));
  vi.spyOn(ts, 'getSetting').mockImplementation((k, fb = '') => store.get(k) ?? fb);
  vi.spyOn(ts, 'getSettingBool').mockImplementation((k, fb = false) => {
    const raw = store.get(k);
    if (raw === undefined) return fb;
    const lower = raw.trim().toLowerCase();
    return fb ? lower !== 'false' && lower !== '0' : lower === 'true' || lower === '1';
  });
  vi.spyOn(ts, 'updateSetting').mockImplementation(async (k, v) => {
    store.set(k, v);
  });
  vi.spyOn(ts, 'updateSettings').mockImplementation(async (entries) => {
    for (const [k, v] of Object.entries(entries)) {
      store.set(k, v);
    }
  });
  return ts;
}

describe('v1.0.0 GA Pre-Release Audit Regressions (Domain, Jobs & Ops)', () => {
  beforeEach(() => {
    hoistedDb.getDb.mockReset();
    hoistedDb.getPool.mockReset();
    hoistedDb.isDatabaseInitialized.mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('P1-4d3f193-11: BackupService BACKUP_ALREADY_IN_PROGRESS never corrupts status, backoff, or fires onFailureHook', async () => {
    const ts = makeTranslationService({
      backup_enabled: 'true',
      backup_target_chat_id: '-100555666',
      backup_last_status: 'success',
      backup_interval_hours: '12',
    });
    const backupSvc = new BackupService(ts, {
      instanceName: 'ga_test',
      databaseUrl: 'postgres://u:p@127.0.0.1:5432/db',
    });
    const onFailure = vi.fn();
    backupSvc.registerAlertHooks({ onFailure });

    let markUploadStarted!: () => void;
    const uploadStarted = new Promise<void>((resolve) => {
      markUploadStarted = resolve;
    });
    let releaseFirstUpload!: () => void;
    const firstUploadRelease = new Promise<void>((resolve) => {
      releaseFirstUpload = resolve;
    });
    const api: BackupTelegramClient = {
      sendDocument: vi.fn(async () => {
        markUploadStarted();
        await firstUploadRelease;
        return { message_id: 101 };
      }),
    };

    // Start first backup (holds isBackingUp = true while awaiting upload)
    const firstRun = backupSvc.sendBackupToChat(api, '-100555666', { label: 'manual_backup' });
    await uploadStarted;

    const concurrent = await backupSvc.sendBackupToChat(api, '-100555666', {
      label: 'manual_backup',
    });
    expect(concurrent.success).toBe(false);
    expect(concurrent.error).toContain('BACKUP_ALREADY_IN_PROGRESS');
    expect(onFailure).not.toHaveBeenCalled();
    expect(ts.getSetting('backup_last_status')).toBe('success');

    releaseFirstUpload();
    const firstRes = await firstRun;
    expect(firstRes.success).toBe(true);
    expect(onFailure).not.toHaveBeenCalled();
    expect(ts.getSetting('backup_last_status')).toBe('success');
  });

  it('P1-4d3f193-15: BackupService and ReportGroupService fall back to root chat on FORUM_NOT_ENABLED / not a forum', async () => {
    const ts = makeTranslationService({
      report_group_chat_id: '-100999888',
      report_group_enabled: 'true',
      report_topic_backups: '42',
    });
    const backupSvc = new BackupService(ts, {
      instanceName: 'ga_forum_fb',
      databaseUrl: 'postgres://u:p@127.0.0.1:5432/db',
    });
    const sendDocument = vi
      .fn()
      .mockRejectedValueOnce(new Error('400: Bad Request: FORUM_NOT_ENABLED'))
      .mockResolvedValueOnce({ message_id: 555 });
    const res = await backupSvc.sendBackupToChat({ sendDocument }, '-100999888', {
      label: 'manual_backup',
      messageThreadId: 42,
    });
    expect(res.success).toBe(true);
    expect(sendDocument).toHaveBeenCalledTimes(2);
    expect(sendDocument.mock.calls[1]![2]).not.toHaveProperty('message_thread_id');

    const rg = new ReportGroupService(ts);
    const sendMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error('400: Bad Request: the chat is not a forum'))
      .mockResolvedValueOnce({ message_id: 556 });
    rg.attachTransport({ sendMessage });
    await rg.updateConfig({ enabled: false, backup: { enabled: true } });
    const conn = await rg.testConnection('en');
    expect(conn.ok).toBe(true);
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('P1-4d3f193-12,16,18 & P2-1: ReportGroupService BiDi stripping, empty-chat reset, stale-topic echo drop, and autoCreateTopics dedupe', async () => {
    // BiDi marks copied from Persian UI and Unicode minus are stripped cleanly
    expect(normalizeUnifiedGroupChatId('\u2066-1001234567890\u2069')).toBe('-1001234567890');
    expect(normalizeUnifiedGroupChatId('\u200E−۱۰۰۱۲۳۴۵۶۷۸۹۰')).toBe('-1001234567890');
    expect(normalizeUnifiedGroupChatId('\u2066@my_ops_channel\u2069')).toBe('@my_ops_channel');

    const ts = makeTranslationService({
      report_group_chat_id: '-100111222',
      report_group_enabled: 'true',
      backup_enabled: 'true',
      report_topic_purchases: '11',
      report_topic_backups: '15',
    });
    const rg = new ReportGroupService(ts);

    // Switching chatId while client echoes old topics verbatim MUST clear stale topics
    const switched = await rg.updateConfig({
      chatId: '@new_backup_channel',
      enabled: false,
      backup: { enabled: true },
      topics: {
        purchases: 11,
        renewals: null,
        receipts: null,
        errors: null,
        backups: 15,
        daily_report: null,
      },
    });
    expect(switched.chatId).toBe('@new_backup_channel');
    expect(switched.topics.purchases).toBeNull();
    expect(switched.topics.backups).toBeNull();

    // Clearing chatId MUST disable both live reports and backup and wipe all topics
    const cleared = await rg.updateConfig({ chatId: '' });
    expect(cleared.chatId).toBe('');
    expect(cleared.enabled).toBe(false);
    expect(cleared.backup.enabled).toBe(false);
    expect(cleared.mode).toBe('unconfigured');

    // Enabling without chatId MUST stay disabled
    const noDest = await rg.updateConfig({ enabled: true, backup: { enabled: true } });
    expect(noDest.enabled).toBe(false);
    expect(noDest.backup.enabled).toBe(false);

    // Concurrent autoCreateTopics calls coalesce into one Telegram topic-creation pass
    await rg.updateConfig({ chatId: '-100777888', enabled: true });
    let nextThread = 100;
    const createForumTopic = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 15));
      nextThread += 1;
      return { message_thread_id: nextThread };
    });
    rg.attachTransport({
      sendMessage: vi.fn(async () => ({})),
      getChat: vi.fn(async () => ({ id: -100777888, type: 'supergroup', is_forum: true })),
      createForumTopic,
    });
    const [r1, r2] = await Promise.all([
      rg.autoCreateTopics({ locale: 'en' }),
      rg.autoCreateTopics({ locale: 'en' }),
    ]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(createForumTopic).toHaveBeenCalledTimes(6);

    // runBackupSweep skips duplicate notifyBackupSummary when backups & errors share the same thread
    const notifyBackupSummary = vi.fn(async () => true);
    await runBackupSweep(
      {
        performScheduledSweep: vi.fn(async () => ({
          ran: true,
          success: false,
          error: 'DISK_FULL',
        })),
      } as unknown as BackupService,
      {} as never,
      new Date(),
      {
        getBackupTarget: () => ({ chatId: '-100777888' }),
        notifyBackupSummary,
        getConfig: () => ({
          ...rg.getConfig(),
          topics: {
            purchases: null,
            renewals: null,
            receipts: null,
            errors: null,
            backups: null,
            daily_report: null,
          },
        }),
      }
    );
    expect(notifyBackupSummary).not.toHaveBeenCalled();
  });

  it('P1-Domain-4: runAutoRenewalSweep fails closed when catalogDiscountService throws transient DB error', async () => {
    const disableAutoRenew = vi.fn(async () => undefined);
    const executePurchaseSaga = vi.fn();
    const summary = await runAutoRenewalSweep(
      { getUser: vi.fn() } as unknown as RebeccaService,
      { executePurchaseSaga } as never,
      { getPackages: () => [] } as never,
      makeTranslationService(),
      { sendMessage: vi.fn() } as never,
      {
        listEnabledConfigs: vi.fn(async () => []),
        disableAutoRenew,
      },
      {
        reserve: vi.fn(async () => true),
        release: vi.fn(async () => undefined),
        deactivate: vi.fn(async () => undefined),
      },
      new Date(),
      {
        catalogDiscountService: {
          listActiveDiscounts: vi.fn(async () => {
            throw new Error('PG_TRANSIENT_TIMEOUT');
          }),
        },
      }
    );
    expect(summary).toEqual({ checked: 0, renewed: 0, skipped: 0 });
    expect(disableAutoRenew).not.toHaveBeenCalled();
    expect(executePurchaseSaga).not.toHaveBeenCalled();
  });

  it('P1-Domain-6 & P1-Domain-4: RebeccaWebhookService suppresses alerts on stale events and fails closed on policy DB error', async () => {
    // 1) Stale user_expired event older than lastSyncedAt suppresses user Telegram alert completely
    const staleDb = createMockDb({
      selectResults: [
        [
          {
            configId: 'cfg_stale_1',
            telegramId: 4001,
            panelId: 'legacy',
            serviceId: 1,
            configUsername: 'stale_u',
            remoteUserId: 91,
            userLabel: null,
            panelStatus: 'active',
            panelExpire: 1_800_000_000,
            panelDataLimit: 20 * 1024 ** 3,
            lastSyncedAt: new Date(1_798_600_000_000),
            autoRenewEnabled: false,
            autoRenewPackageId: null,
            autoRenewPrice: null,
            isBanned: false,
            locale: 'en',
          },
        ],
      ],
    });
    hoistedDb.getDb.mockReturnValue(staleDb.db);
    const sendMessage = vi.fn(async () => ({ message_id: 1 }));
    const webhookSvc = new RebeccaWebhookService({
      panels: {} as never,
      translationService: makeTranslationService(),
      telegramApi: { sendMessage },
      secret: 'sec_1',
    });
    const staleRes = await webhookSvc.handleWebhook(
      {
        action: 'user_expired',
        username: 'stale_u',
        enqueued_at: 1_798_500_000, // older than lastSyncedAt (1_798_600_000)
        user: { id: 91, username: 'stale_u', status: 'expired', expire: 1_798_500_000 },
      },
      'sec_1'
    );
    expect(staleRes.statusCode).toBe(200);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(staleRes.actionsPerformed).toEqual([]);

    // 2) Policy DB error in evaluateAutoRenewOnWebhook fails closed (never charges full undiscounted price)
    const policyFailDb = createMockDb({
      selectResults: [
        [
          {
            configId: 'cfg_vip_1',
            telegramId: 4002,
            panelId: 'legacy',
            serviceId: 1,
            configUsername: 'vip_u',
            remoteUserId: 92,
            userLabel: null,
            panelStatus: 'active',
            lastSyncedAt: null,
            autoRenewEnabled: true,
            autoRenewPackageId: 'pkg_30d',
            autoRenewPrice: 100_000,
            isBanned: false,
            locale: 'en',
          },
        ],
        [], // no recent renewal
      ],
      returningResults: [[{ id: 'cfg_vip_1' }]],
    });
    hoistedDb.getDb.mockReturnValue(policyFailDb.db);
    const executePurchaseSaga = vi.fn();
    const vipWebhook = new RebeccaWebhookService({
      panels: {
        getService: () => ({
          getUserById: vi.fn(async () => ({
            id: 92,
            username: 'vip_u',
            status: 'expired',
            used_traffic: 0,
            data_limit: 10 * 1024 ** 3,
            expire: 1_700_000_000,
          })),
        }),
      } as never,
      translationService: makeTranslationService(),
      telegramApi: { sendMessage },
      walletService: {
        executePurchaseSaga,
        getAvailableBalance: vi.fn(async () => 200_000),
      } as never,
      pricingService: {
        getPackages: () => [
          {
            id: 'pkg_30d',
            name: '30d',
            gbAmount: 10,
            durationDays: 30,
            price: 80_000,
            enabled: true,
          },
        ],
      } as never,
      userGroupService: {
        getEffectiveUserPolicy: vi.fn(async () => {
          throw new Error('PG_GROUP_LOOKUP_TIMEOUT');
        }),
      } as never,
      secret: 'sec_2',
    });
    const policyRes = await vipWebhook.handleWebhook(
      {
        action: 'user_expired',
        username: 'vip_u',
        enqueued_at: 1_798_700_000,
        user: { id: 92, username: 'vip_u', status: 'expired' },
      },
      'sec_2'
    );
    expect(policyRes.statusCode).toBe(200);
    expect(executePurchaseSaga).not.toHaveBeenCalled();
  });

  it('P1-Domain-7: BulkGiftService tolerates 120s expire clock skew and bulkGift worker never double-gifts on notify/batch throw', async () => {
    const plan = computeBulkGiftMutation(
      {
        status: 'active',
        data_limit: 10 * 1024 ** 3,
        expire: 1_800_000_000 - 30, // 30s clock skew behind planned newExpire
      } as never,
      { giftGb: 0, giftDays: 7 },
      {
        attempts: 2,
        newDataLimit: null,
        newExpire: 1_800_000_000,
        newOnHoldDuration: null,
        previousOnHoldDuration: null,
      },
      1_799_000_000
    );
    expect(plan.action).toBe('already_applied');

    const applyGiftToItem = vi.fn();
    const job = {
      id: 'bg_err_1',
      status: 'running',
      giftGb: 5,
      giftDays: 0,
      notifyUsers: true,
      targetStatuses: '["active"]',
    };
    const batch = [{ configId: 'uc_1', telegramId: 1001, configUsername: 'u1', attempts: 1 }];
    await processNextBulkGift(
      {
        requeueStaleClaims: vi.fn(async () => 0),
        nextRunnableJob: vi.fn(async () => job),
        markRunning: vi.fn(async () => job),
        getJob: vi.fn(async () => job),
        claimBatch: vi.fn().mockResolvedValueOnce(batch).mockResolvedValue([]),
        tryApplyBatchViaBulkAction: vi.fn(async () => {
          throw new Error('UNEXPECTED_POST_DISPATCH_ERR');
        }),
        applyGiftToItem,
        markItemNotified: vi.fn(),
        finalizeCompleted: vi.fn(async () => job),
        finalizeCancelled: vi.fn(),
      } as never,
      {
        telegramApi: { sendMessage: vi.fn() } as never,
        translationService: makeTranslationService(),
        interBatchDelayMs: 0,
      }
    );
    expect(applyGiftToItem).not.toHaveBeenCalled();
  });

  it('P2-Infra: createLogger safely trims/validates LOG_LEVEL without crashing pino', () => {
    vi.stubEnv('LOG_LEVEL', '  DEBUG  ');
    const debugLogger = createLogger();
    expect(debugLogger.level).toBe('debug');

    vi.stubEnv('LOG_LEVEL', '   ');
    const blankLogger = createLogger();
    expect(blankLogger.level).toBe('info');

    vi.stubEnv('LOG_LEVEL', 'not_a_level');
    const fallbackLogger = createLogger();
    expect(fallbackLogger.level).toBe('info');
  });

  it('P0-Ops-6 & P1-Ops-2: rsbot/install.sh Docker crypto fallback uses /work/pass.txt + -u uid:gid, and install.sh env_value_from_file does not rotate keys', () => {
    const repoRoot = path.resolve(import.meta.dirname, '../..');
    const rsbotSrc = fs.readFileSync(path.join(repoRoot, 'scripts/rsbot'), 'utf8');
    const installSrc = fs.readFileSync(path.join(repoRoot, 'install.sh'), 'utf8');

    expect(rsbotSrc).not.toMatch(/dc run[^\n]*--env-file/u);
    expect(rsbotSrc).toContain('-u "$(id -u):$(id -g)"');
    expect(rsbotSrc).toContain('/work/pass.txt');
    expect(installSrc).toContain('-u "$(id -u):$(id -g)"');
    expect(installSrc).toContain('/work/pass.txt');

    // Live bash test of install.sh env_value_from_file (tail -n 1) + set_env_value_in_file idempotency
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsbot-env-test-'));
    try {
      const envFile = path.join(tmpDir, '.env');
      fs.writeFileSync(
        envFile,
        'BOT_TOKEN=123:abc\nPANEL_CREDENTIALS_KEY=\nADMIN_SESSION_SECRET=\n'
      );
      const helperScript = `
        set -euo pipefail
        ${installSrc.slice(
          installSrc.indexOf('env_value_from_file()'),
          installSrc.indexOf('OS_ID=""')
        )}
        ${installSrc.slice(
          installSrc.indexOf('set_env_value_in_file()'),
          installSrc.indexOf('ensure_existing_env_complete()')
        )}
        set_env_value_in_file "${envFile}" PANEL_CREDENTIALS_KEY "fixed_secret_abc"
        val1="$(env_value_from_file "${envFile}" PANEL_CREDENTIALS_KEY)"
        # Re-check: key is now present, count of lines must stay 1
        cnt="$(grep -c '^PANEL_CREDENTIALS_KEY=' "${envFile}")"
        printf '%s|%s' "$val1" "$cnt"
      `;
      const out = execFileSync('bash', ['-c', helperScript], { encoding: 'utf8' });
      expect(out).toBe('fixed_secret_abc|1');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
