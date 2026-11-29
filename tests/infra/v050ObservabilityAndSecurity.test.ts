import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoistedDb = vi.hoisted(() => ({
  getDb: vi.fn(),
}));

vi.mock('../../src/infra/db.js', () => ({
  getDb: hoistedDb.getDb,
}));

import { MetricsRegistry, metrics } from '../../src/infra/metrics.js';
import {
  startHealthCheckServer,
  stopHealthCheckServer,
  markHealthReady,
  getHealthCheckServer,
} from '../../src/infra/healthcheck.js';
import { isBlockedSsrfHost, validateRebeccaBaseUrl } from '../../src/infra/rebeccaBaseUrl.js';
import { downloadTelegramFile, extensionForContentType } from '../../src/infra/telegramFiles.js';
import { PostgresSessionAdapter, runWithSessionContext } from '../../src/infra/sessionAdapter.js';

async function httpGet(
  port: number,
  reqPath: string
): Promise<{ status: number; body: string; contentType: string }> {
  return await new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: reqPath }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
          contentType: String(res.headers['content-type'] ?? ''),
        });
      });
    });
    req.on('error', reject);
  });
}

describe('MetricsRegistry & internal /metrics Prometheus exposition', () => {
  afterEach(async () => {
    await stopHealthCheckServer();
    metrics.reset();
    vi.restoreAllMocks();
  });

  it('tracks counters, worker durations, gauges, label escaping, and renders valid Prometheus 0.0.4 text', () => {
    const reg = new MetricsRegistry();
    reg.registerCollector({
      getDbPoolStats: () => ({ total: 10, idle: 6, waiting: 1 }),
      getActiveJobsCount: () => 2,
      getPanelCircuitStates: () => ({
        panel_ok: 'CLOSED',
        panel_probe: 'HALF_OPEN',
        panel_down: 'OPEN',
      }),
    });

    reg.incBotUpdate('message');
    reg.incBotUpdate('callback_query');
    reg.incBotError('telegram');
    reg.incBotError('webapp');
    reg.recordWorkerRun('reconciler', 'ok', 150);
    reg.recordWorkerRun('reconciler', 'skipped', 0);
    reg.recordWorkerRun('backup', 'error', 500);
    reg.incAdminAlert('backup_failed', 'sent');
    reg.incAdminAlert('backup_failed', 'suppressed');
    reg.incHttpRequest(200);
    reg.incHttpRequest(503);
    reg.inc('rsbot_custom_total', { label: 'a"b\\c\nd' }, 3);
    // Negative / non-finite deltas are safely ignored
    reg.inc('rsbot_custom_total', { label: 'ignored' }, -5);
    reg.inc('rsbot_custom_total', { label: 'ignored' }, Number.NaN);

    const text = reg.renderPrometheus();
    expect(text).toContain('# TYPE rsbot_process_uptime_seconds gauge');
    expect(text).toContain('rsbot_db_pool_total_connections 10');
    expect(text).toContain('rsbot_db_pool_idle_connections 6');
    expect(text).toContain('rsbot_db_pool_waiting_clients 1');
    expect(text).toContain('rsbot_active_jobs 2');
    expect(text).toContain('rsbot_panel_circuit_state{panel_id="panel_ok"} 0');
    expect(text).toContain('rsbot_panel_circuit_state{panel_id="panel_probe"} 1');
    expect(text).toContain('rsbot_panel_circuit_state{panel_id="panel_down"} 2');
    expect(text).toContain('rsbot_bot_updates_total{kind="message"} 1');
    expect(text).toContain('rsbot_worker_runs_total{job="reconciler",status="ok"} 1');
    expect(text).toContain('rsbot_worker_runs_total{job="reconciler",status="skipped"} 1');
    expect(text).toContain('rsbot_worker_duration_seconds_count{job="reconciler"} 1');
    expect(text).toContain('rsbot_worker_duration_seconds_sum{job="reconciler"} 0.15');
    expect(text).toContain('rsbot_admin_alerts_total{kind="backup_failed",status="sent"} 1');
    expect(text).toContain('rsbot_http_requests_total{status_class="2xx"} 1');
    expect(text).toContain('rsbot_http_requests_total{status_class="5xx"} 1');
    expect(text).toContain('rsbot_custom_total{label="a\\"b\\\\c\\nd"} 3');
    expect(text).not.toContain('label="ignored"');

    reg.reset();
    expect(reg.renderPrometheus()).not.toContain('rsbot_http_requests_total');
  });

  it('serves Prometheus metrics on GET /metrics of the internal health server', async () => {
    metrics.reset();
    metrics.incBotUpdate('message');
    await startHealthCheckServer(0);
    markHealthReady();
    const addr = getHealthCheckServer()!.address();
    expect(addr && typeof addr === 'object').toBe(true);
    const port = (addr as { port: number }).port;

    const metricsRes = await httpGet(port, '/metrics');
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.contentType).toContain('text/plain');
    expect(metricsRes.body).toContain('rsbot_bot_updates_total{kind="message"} 1');
    expect(metricsRes.body).toContain('rsbot_process_memory_rss_bytes');
  });
});

describe('rebeccaBaseUrl SSRF protection', () => {
  it('blocks loopback, RFC1918, link-local metadata, CGNAT, private IPv6, and internal hostnames', () => {
    const blockedHosts = [
      'localhost',
      'sub.localhost',
      'panel.local',
      'metadata.internal',
      '127.0.0.1',
      '127.255.255.254',
      '10.0.0.5',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '[::1]',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
    ];
    for (const host of blockedHosts) {
      expect(isBlockedSsrfHost(host), `expected ${host} to be blocked`).toBe(true);
    }

    expect(() => validateRebeccaBaseUrl('https://169.254.169.254')).toThrow(
      'REBECCA_API_URL must target a public HTTPS host'
    );
    expect(() => validateRebeccaBaseUrl('https://127.0.0.1:2087')).toThrow(
      'REBECCA_API_URL must target a public HTTPS host'
    );
    expect(() => validateRebeccaBaseUrl('https://[::1]:2087')).toThrow(
      'REBECCA_API_URL must target a public HTTPS host'
    );
    expect(() => validateRebeccaBaseUrl('https://10.0.0.2:8000')).toThrow(
      'REBECCA_API_URL must target a public HTTPS host'
    );
    expect(() => validateRebeccaBaseUrl('https://metadata.internal')).toThrow(
      'REBECCA_API_URL must target a public HTTPS host'
    );
    expect(() => validateRebeccaBaseUrl('http://panel.netiva.ir:2087')).toThrow(
      'REBECCA_API_URL must use HTTPS'
    );
  });

  it('accepts public hostnames and public IPs', () => {
    expect(isBlockedSsrfHost('panel.netiva.ir')).toBe(false);
    expect(isBlockedSsrfHost('85.17.142.160')).toBe(false);
    expect(validateRebeccaBaseUrl('https://panel.netiva.ir:2087/')).toBe(
      'https://panel.netiva.ir:2087'
    );
    expect(validateRebeccaBaseUrl('https://85.17.142.160:2087')).toBe('https://85.17.142.160:2087');
  });
});

describe('telegramFiles magic-byte PDF detection & extension mapping', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('maps MIME types cleanly to download file extensions', () => {
    expect(extensionForContentType('application/pdf')).toBe('.pdf');
    expect(extensionForContentType('application/pdf; charset=binary')).toBe('.pdf');
    expect(extensionForContentType('image/png')).toBe('.png');
    expect(extensionForContentType('image/webp')).toBe('.webp');
    expect(extensionForContentType('image/gif')).toBe('.gif');
    expect(extensionForContentType('image/jpeg')).toBe('.jpg');
    expect(extensionForContentType('application/octet-stream')).toBe('.bin');
  });

  it('detects %PDF- magic bytes even when Telegram serves application/octet-stream', async () => {
    const pdfBytes = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n', 'utf8');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/getFile')) {
          return new Response(
            JSON.stringify({ ok: true, result: { file_path: 'documents/file_42' } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(pdfBytes, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      })
    );

    const downloaded = await downloadTelegramFile('123456:TESTTOKEN', 'doc_file_id_1');
    expect(downloaded.contentType).toBe('application/pdf');
    expect(downloaded.buffer.subarray(0, 5).toString('utf8')).toBe('%PDF-');
  });
});

describe('PostgresSessionAdapter — L1 post-DB consistency & AsyncLocalStorage isolation', () => {
  beforeEach(() => {
    hoistedDb.getDb.mockReset();
  });

  it('does NOT poison L1 cache when DB write fails, and populates L1 only after DB commit', async () => {
    const stored = new Map<string, string>();
    let failNextWrite = true;

    const mockDb = {
      select: vi.fn(() => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              const val = stored.get('chat:100');
              return val !== undefined ? [{ key: 'chat:100', value: val }] : [];
            },
          }),
        }),
      })),
      insert: vi.fn(() => ({
        values: (row: { key: string; value: string }) => ({
          onConflictDoUpdate: async () => {
            if (failNextWrite) {
              throw new Error('PG_WRITE_TRANSIENT');
            }
            stored.set(row.key, row.value);
          },
        }),
      })),
      delete: vi.fn(() => ({
        where: async () => {
          stored.delete('chat:100');
        },
      })),
    };
    hoistedDb.getDb.mockReturnValue(mockDb);

    const adapter = new PostgresSessionAdapter<{ step: string }>({ ttlMs: 60_000 });

    // Failed write must throw and MUST NOT populate L1 cache
    await expect(adapter.write('chat:100', { step: 'unpersisted' })).rejects.toThrow(
      'SESSION_WRITE_FAILED'
    );
    expect(await adapter.read('chat:100')).toBeUndefined();
    expect(mockDb.select).toHaveBeenCalledTimes(1);

    // Succeeding write populates L1, so subsequent read hits L1 without DB query
    failNextWrite = false;
    await adapter.write('chat:100', { step: 'persisted' });
    const cached = await adapter.read('chat:100');
    expect(cached).toEqual({ step: 'persisted' });
    expect(mockDb.select).toHaveBeenCalledTimes(1);

    // Unchanged write after read is elided (no extra DB upsert)
    await adapter.write('chat:100', { step: 'persisted' });
    expect(mockDb.insert).toHaveBeenCalledTimes(2); // 1 failed + 1 succeeded

    // Delete evicts both DB and L1
    await adapter.delete('chat:100');
    expect(await adapter.read('chat:100')).toBeUndefined();
    expect(mockDb.select).toHaveBeenCalledTimes(2);
  });

  it('isolates per-update readSnapshots via runWithSessionContext across concurrent updates', async () => {
    const stored = new Map<string, string>([['chat:200', JSON.stringify({ count: 1 })]]);
    let upsertCalls = 0;

    const mockDb = {
      select: vi.fn(() => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ key: 'chat:200', value: stored.get('chat:200')! }],
          }),
        }),
      })),
      insert: vi.fn(() => ({
        values: (row: { key: string; value: string }) => ({
          onConflictDoUpdate: async () => {
            upsertCalls += 1;
            stored.set(row.key, row.value);
          },
        }),
      })),
    };
    hoistedDb.getDb.mockReturnValue(mockDb);

    const adapter = new PostgresSessionAdapter<{ count: number }>({ ttlMs: 60_000 });

    let releaseUpdateA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseUpdateA = resolve;
    });

    // Update A reads count=1, pauses; Update B reads count=1 & writes count=2;
    // Update A then writes count=1 — because A's snapshot was count=1, A's unchanged write is elided
    // and does NOT clobber Update B's persisted count=2!
    const updateA = runWithSessionContext(async () => {
      const s = await adapter.read('chat:200');
      expect(s).toEqual({ count: 1 });
      await gateA;
      await adapter.write('chat:200', { count: 1 });
    });

    const updateB = runWithSessionContext(async () => {
      const s = await adapter.read('chat:200');
      expect(s).toEqual({ count: 1 });
      await adapter.write('chat:200', { count: 2 });
    });

    await updateB;
    releaseUpdateA();
    await updateA;

    expect(upsertCalls).toBe(1);
    expect(JSON.parse(stored.get('chat:200')!)).toEqual({ count: 2 });
  });
});
