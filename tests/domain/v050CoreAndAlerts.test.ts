import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AdminAlertService } from '../../src/domain/services/AdminAlertService.js';
import {
  BackupService,
  buildPgDumpCommand,
  decryptBackupArchive,
  encryptBackupArchive,
  type BackupTelegramClient,
} from '../../src/domain/services/BackupService.js';
import {
  CardToCardPaymentProvider,
  resolveTehranDayStartUtc,
} from '../../src/domain/services/PaymentService.js';
import { RebeccaApiClient } from '../../src/infra/RebeccaApiClient.js';
import { NowPaymentsClient } from '../../src/infra/NowPaymentsClient.js';
import type { TranslationService } from '../../src/domain/services/TranslationService.js';

function createMockTranslation(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    store,
    getSetting: vi.fn((key: string, fallback = '') => store.get(key) ?? fallback),
    getSettingBool: vi.fn((key: string, fallback = false) => {
      const val = store.get(key);
      if (val === undefined) return fallback;
      return val.trim().toLowerCase() === 'true' || val === '1';
    }),
    getSettingNum: vi.fn((key: string, fallback = 0) => {
      const val = store.get(key);
      if (val === undefined) return fallback;
      const num = Number(val);
      return Number.isFinite(num) ? num : fallback;
    }),
    get: vi.fn((key: string) => store.get(key) ?? key),
    updateSetting: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    updateSettings: vi.fn(async (pairs: Record<string, string>) => {
      for (const [k, v] of Object.entries(pairs)) store.set(k, v);
    }),
  } as unknown as TranslationService & { store: Map<string, string> };
}

describe('AdminAlertService — deduplication, cooldown, worker thresholds & recovery', () => {
  it('delivers locale-aware alerts to admins, suppresses duplicates within cooldown, and resets on clearCooldown', async () => {
    let nowMs = 1_000_000;
    const alerts = new AdminAlertService({
      cooldownMs: 60_000,
      workerFailureThreshold: 3,
      now: () => nowMs,
    });

    const delivered: Array<{ adminId: number; text: string }> = [];
    alerts.attachDelivery({
      getAdminIds: () => [101, 202],
      getAdminLocale: async (id) => (id === 101 ? 'fa' : 'en'),
      sendMessage: async (adminId, text) => {
        delivered.push({ adminId, text });
      },
    });

    expect(await alerts.notifyBackupFailure('pg_dump `timeout`')).toBe(true);
    expect(delivered).toHaveLength(2);
    expect(delivered[0]).toMatchObject({ adminId: 101 });
    expect(delivered[0]!.text).toContain('بکاپ');
    expect(delivered[1]).toMatchObject({ adminId: 202 });
    expect(delivered[1]!.text).toContain('Automated Backup Failed');

    // Suppressed during cooldown
    nowMs += 30_000;
    expect(await alerts.notifyBackupFailure('pg_dump timeout again')).toBe(false);
    expect(delivered).toHaveLength(2);

    // Allowed once cooldown elapses
    nowMs += 31_000;
    expect(await alerts.notifyBackupFailure('pg_dump timeout 3')).toBe(true);
    expect(delivered).toHaveLength(4);

    // Size warning & manual review alerts use distinct dedupe keys
    expect(await alerts.notifyBackupSizeWarning(42 * 1024 * 1024, 50 * 1024 * 1024)).toBe(true);
    expect(
      await alerts.notifyManualReviewRequired({
        kind: 'purchase_intent',
        intentId: 'intent_99',
        telegramId: 55555,
        configUsername: 'u55555_1',
        attempts: 5,
        reason: '409_conflict',
      })
    ).toBe(true);
    expect(delivered).toHaveLength(8);
  });

  it('fires worker alert only at consecutive error threshold and resets counter + cooldown on ok', async () => {
    const nowMs = 2_000_000;
    const alerts = new AdminAlertService({
      cooldownMs: 300_000,
      workerFailureThreshold: 3,
      now: () => nowMs,
    });
    const sent: string[] = [];
    alerts.attachDelivery({
      getAdminIds: () => [1],
      getAdminLocale: async () => 'en',
      sendMessage: async (_id, text) => {
        sent.push(text);
      },
    });

    await alerts.observeWorkerEvent({
      name: 'reconciler',
      status: 'error',
      durationMs: 20,
      error: new Error('db1'),
    });
    await alerts.observeWorkerEvent({
      name: 'reconciler',
      status: 'error',
      durationMs: 20,
      error: new Error('db2'),
    });
    expect(sent).toHaveLength(0);

    await alerts.observeWorkerEvent({
      name: 'reconciler',
      status: 'error',
      durationMs: 20,
      error: new TypeError('db3'),
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('reconciler');
    expect(sent[0]).toContain('TypeError');

    // Recovery resets error counter and cooldown
    await alerts.observeWorkerEvent({ name: 'reconciler', status: 'ok', durationMs: 10 });
    await alerts.observeWorkerEvent({
      name: 'reconciler',
      status: 'error',
      durationMs: 10,
      error: 'e1',
    });
    await alerts.observeWorkerEvent({
      name: 'reconciler',
      status: 'error',
      durationMs: 10,
      error: 'e2',
    });
    expect(sent).toHaveLength(1);
    await alerts.observeWorkerEvent({
      name: 'reconciler',
      status: 'error',
      durationMs: 10,
      error: 'e3',
    });
    expect(sent).toHaveLength(2);
  });
});

describe('BackupService v0.5.0 — PGPASSWORD argv safety, AES-256-GCM encryption, backoff & hooks', () => {
  it('buildPgDumpCommand passes password via PGPASSWORD env and never exposes it in argv', () => {
    const { args, envPatch } = buildPgDumpCommand(
      'postgres://rsbot_user:SuperSecret%21Pass@db.internal:5433/main_db?sslmode=require',
      '/tmp/dump.sql'
    );
    expect(args).toEqual([
      '-h',
      'db.internal',
      '-p',
      '5433',
      '-U',
      'rsbot_user',
      '-d',
      'main_db',
      '-Fc',
      '--no-owner',
      '--no-privileges',
      '-f',
      '/tmp/dump.sql',
    ]);
    expect(args.join(' ')).not.toContain('SuperSecret');
    expect(envPatch).toEqual({
      PGPASSWORD: 'SuperSecret!Pass',
      PGSSLMODE: 'require',
    });
  });

  it('encryptBackupArchive / decryptBackupArchive round-trips cleanly and rejects wrong key or tampering', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rsbot-enc-test-'));
    try {
      const plainPath = path.join(tmpDir, 'plain.tar.gz');
      const encPath = path.join(tmpDir, 'backup.tar.gz.enc');
      const decPath = path.join(tmpDir, 'decrypted.tar.gz');
      const payload = Buffer.from('rebecca-sellbot-backup-payload-2026', 'utf8');
      await fs.writeFile(plainPath, payload);

      await encryptBackupArchive(plainPath, encPath, 'strong-backup-passphrase');
      const encryptedBytes = await fs.readFile(encPath);
      expect(encryptedBytes.subarray(0, 9).toString('ascii')).toBe('RSBOTENC1');
      expect(encryptedBytes.includes(payload)).toBe(false);

      await decryptBackupArchive(encPath, decPath, 'strong-backup-passphrase');
      expect((await fs.readFile(decPath)).equals(payload)).toBe(true);

      // Wrong passphrase fails GCM authentication
      await expect(
        decryptBackupArchive(encPath, path.join(tmpDir, 'bad.tar.gz'), 'wrong-passphrase')
      ).rejects.toThrow();

      // Tampered ciphertext fails GCM authentication
      const tampered = Buffer.from(encryptedBytes);
      tampered[tampered.length - 1] = (tampered[tampered.length - 1]! ^ 0xff) & 0xff;
      const tamperedPath = path.join(tmpDir, 'tampered.enc');
      await fs.writeFile(tamperedPath, tampered);
      await expect(
        decryptBackupArchive(
          tamperedPath,
          path.join(tmpDir, 'bad2.tar.gz'),
          'strong-backup-passphrase'
        )
      ).rejects.toThrow();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('applies exponential failure backoff, invokes alert hooks, and retries sendDocument only on Markdown parse error', async () => {
    const ts = createMockTranslation({
      backup_enabled: 'true',
      backup_interval_hours: '24',
      backup_target_chat_id: '-100555',
    });
    const onFailure = vi.fn();
    const onSizeWarning = vi.fn();
    const service = new BackupService(ts, {
      databaseUrl: 'postgres://u:p@localhost:5432/db',
      instanceName: 'test_inst',
      sizeWarningThresholdBytes: 1, // trigger warning on any real archive
      onFailure,
      onSizeWarning,
      createDocumentInput: (p, n) => ({ p, n }),
    });

    // Non-markdown delivery error does NOT blindly resend a second 50MB document
    // AND triggers exponential failure backoff on the next scheduled sweep
    const t0 = new Date('2026-11-29T10:00:00Z');
    const sendDocNetworkErr = vi.fn(async () => {
      throw new Error('ECONNRESET upstream');
    });
    const tgFail: BackupTelegramClient = { sendDocument: sendDocNetworkErr };
    const firstSweep = await service.performScheduledSweep(tgFail, t0);
    expect(firstSweep.ran).toBe(true);
    expect(firstSweep.success).toBe(false);
    expect(sendDocNetworkErr).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onSizeWarning).toHaveBeenCalledTimes(1);

    // 15 minutes later -> suppressed by exponential backoff (30m base window)
    const backoffSweep = await service.performScheduledSweep(
      tgFail,
      new Date('2026-11-29T10:15:00Z')
    );
    expect(backoffSweep).toEqual({ ran: false, reason: 'backoff' });
    expect(sendDocNetworkErr).toHaveBeenCalledTimes(1);

    // Markdown entity error DOES fall back to plain caption retry
    let attempt = 0;
    const tgMarkdownFallback: BackupTelegramClient = {
      sendDocument: vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error("Bad Request: can't parse entities in caption");
        }
        return { message_id: 777 };
      }),
    };
    const res = await service.sendBackupToChat(tgMarkdownFallback, '-100555', {
      label: 'manual_backup',
      now: new Date('2026-11-29T10:35:00Z'),
    });
    expect(res.success).toBe(true);
    expect(res.messageId).toBe(777);
    expect(attempt).toBe(2);
  });
});

describe('RebeccaApiClient v0.5.0 — 520/525/526/530 retries, single-probe HALF_OPEN & authenticated checkHealth', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('retries Cloudflare 525/530 errors on idempotent GET and fires onAuthFailure on 401 in checkHealth', async () => {
    const onAuthFailure = vi.fn();
    let getCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/api/users')) {
          getCalls += 1;
          if (getCalls === 1) return new Response('SSL Handshake Failed', { status: 525 });
          if (getCalls === 2) return new Response('Origin DNS Error', { status: 530 });
          return new Response(JSON.stringify({ users: [], total: 0, status_breakdown: {} }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('Unauthorized', { status: 401 });
      })
    );

    const client = new RebeccaApiClient({
      baseUrl: 'https://panel.example.com',
      apiKey: 'rk_test_key_123456',
    });
    client.setAuthFailureHook(onAuthFailure);

    const users = await client.getUsers(0, 10);
    expect(users.users).toEqual([]);
    expect(getCalls).toBe(3);

    // Now simulate 401 on authenticated health check
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Unauthorized', { status: 401 }))
    );
    const healthy = await client.checkHealth();
    expect(healthy).toBe(false);
    expect(onAuthFailure).toHaveBeenCalledTimes(1);
  });

  it('limits HALF_OPEN circuit state to a single concurrent probe request', async () => {
    let fakeNow = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    // Trip circuit OPEN via 3 failed checkHealth calls (no backoff delay!)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Bad Gateway', { status: 502 }))
    );
    const client = new RebeccaApiClient({
      baseUrl: 'https://panel.example.com',
      apiKey: 'rk_test_key_123456',
    });

    expect(await client.checkHealth()).toBe(false);
    expect(await client.checkHealth()).toBe(false);
    expect(await client.checkHealth()).toBe(false);
    expect(client.getCircuitState()).toBe('OPEN');

    // Advance past 30s cooldown -> next call becomes the single HALF_OPEN probe
    fakeNow += 31_000;
    expect(client.getCircuitState()).toBe('HALF_OPEN');

    let resolveProbe!: (res: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveProbe = resolve;
          })
      )
    );

    const probeReq = client.getUsers(0, 1);
    // Concurrent second request while probe is in flight MUST be fast-rejected
    await expect(client.getUsers(0, 1)).rejects.toThrow();

    resolveProbe(
      new Response(JSON.stringify({ users: [], total: 0, status_breakdown: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    await expect(probeReq).resolves.toBeDefined();
    expect(client.getCircuitState()).toBe('CLOSED');
  });
});

describe('NowPaymentsClient & PaymentService v0.5.0 hardening', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('NowPaymentsClient keeps abort timer active across response body reading', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        // Simulate a response whose headers arrive fast, then body stalls until signal aborts
        return {
          ok: true,
          status: 200,
          text: () =>
            new Promise<string>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => {
                reject(new DOMException('Aborted', 'AbortError'));
              });
            }),
        } as unknown as Response;
      })
    );

    const client = new NowPaymentsClient({ timeoutMs: 30 });
    await expect(client.getApiStatus()).rejects.toThrow();
  });

  it('CardToCardPaymentProvider refuses silent legacy card fallback when configured multi-cards are capped', async () => {
    const cardsJson = JSON.stringify([
      {
        id: 'card_1',
        cardNumber: '6037997911112222',
        cardHolder: 'Card One',
        enabled: true,
        dailyLimitToman: 1_000_000,
      },
    ]);
    const ts = createMockTranslation({
      bank_cards_json: cardsJson,
      card_number: '6219861900001111',
      card_holder: 'Legacy Bypass Card',
    });

    // Selector returns null (all configured cards reached daily cap)
    const provider = new CardToCardPaymentProvider(ts, async () => null);
    const instructions = await provider.getInstructions({ amount: 500_000, telegramId: 42 });
    expect(instructions.cardNumber).toBeUndefined();
    expect(instructions.cardId).toBeUndefined();
  });

  it('resolveTehranDayStartUtc aligns consistently to Tehran midnight (UTC+03:30)', () => {
    // 2026-11-29 10:00:00Z is 13:30 Tehran -> midnight Tehran is 2026-11-28 20:30:00Z
    const start = resolveTehranDayStartUtc(new Date('2026-11-29T10:00:00.000Z'));
    expect(start.toISOString()).toBe('2026-11-28T20:30:00.000Z');
  });
});
