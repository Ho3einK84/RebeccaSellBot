import { EventEmitter } from 'node:events';
import http from 'node:http';
import type net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockPool = {
  connect: vi.fn(),
};
const mockDb = {
  select: vi.fn(),
  insert: vi.fn(),
  delete: vi.fn(),
  update: vi.fn(),
  execute: vi.fn(async () => ({ rows: [{ '?column?': 1 }] })),
};

vi.mock('../../src/infra/db.js', () => ({
  getPool: () => mockPool,
  getDb: () => mockDb,
  checkDatabaseHealth: vi.fn(async () => ({ ok: true, latencyMs: 1 })),
  getPoolDiagnostics: vi.fn(() => ({ total: 1, idle: 1, waiting: 0 })),
}));

import { JobRunner, PostgresAdvisoryJobLockProvider } from '../../src/jobs/workerRuntime.js';
import { PostgresSessionAdapter } from '../../src/infra/sessionAdapter.js';
import {
  markHealthReady,
  startHealthCheckServer,
  stopHealthCheckServer,
} from '../../src/infra/healthcheck.js';

function httpRequest(
  port: number,
  path: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
      );
    });
    req.on('error', reject);
    req.end();
  });
}

describe('v0.6.1 Wave 4a Jobs & Infrastructure Hardening', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.execute.mockResolvedValue({ rows: [{ '?column?': 1 }] });
  });

  afterEach(async () => {
    await stopHealthCheckServer();
  });

  it('aborts the job AbortSignal when the PostgreSQL advisory-lock client disconnects mid-run', async () => {
    const fakeClient = Object.assign(new EventEmitter(), {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
        return { rows: [] };
      }),
      release: vi.fn(),
    });
    mockPool.connect.mockResolvedValueOnce(fakeClient);

    const runner = new JobRunner(new PostgresAdvisoryJobLockProvider());
    let abortedInsideJob = false;
    await runner.run('v061_disconnect_test', async (signal) => {
      expect(signal.aborted).toBe(false);
      fakeClient.emit('error', new Error('connection terminated unexpectedly'));
      abortedInsideJob = signal.aborted;
    });

    expect(abortedInsideJob).toBe(true);
    expect(fakeClient.release).toHaveBeenCalledWith(expect.any(Error));
  });

  it('recovers cleanly from corrupt JSON in PostgresSessionAdapter.read and enforces 256 KiB payload cap', async () => {
    const adapter = new PostgresSessionAdapter<Record<string, unknown>>();
    const limit = vi
      .fn()
      .mockResolvedValueOnce([{ value: '{corrupt-json', updatedAt: new Date() }]);
    const where = vi.fn(() => ({ limit }));
    const from = vi.fn(() => ({ where }));
    mockDb.select.mockReturnValueOnce({ from });

    const recovered = await adapter.read('user_corrupt');
    expect(recovered).toBeUndefined();

    // Oversized write (>256 KiB) must be rejected without invoking DB insert
    const oversized = { blob: 'x'.repeat(300 * 1024) };
    let caughtWriteErr: unknown;
    try {
      await adapter.write('user_huge', oversized);
    } catch (err) {
      caughtWriteErr = err;
    }
    expect(caughtWriteErr).toBeInstanceOf(Error);
    expect((caughtWriteErr as Error).message).toBe('SESSION_WRITE_FAILED');
    expect(String(((caughtWriteErr as Error).cause as Error | undefined)?.message ?? '')).toMatch(
      /SESSION_PAYLOAD_TOO_LARGE/u
    );
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('enforces exact paths, redacts external health details, and restricts /metrics to direct local probes', async () => {
    const server = await startHealthCheckServer(0);
    markHealthReady();
    const port = (server.address() as net.AddressInfo).port;

    // Exact path matching: /healthz/extra must 404
    const extraPath = await httpRequest(port, '/healthz/extra');
    expect(extraPath.status).toBe(404);

    // Direct loopback /readyz includes internal diagnostics (fullVersion/branch/commit)
    const localReady = await httpRequest(port, '/readyz');
    expect(localReady.status).toBe(200);
    const localJson = JSON.parse(localReady.body);
    expect(localJson).toHaveProperty('fullVersion');
    expect(localJson).toHaveProperty('phase');

    // Proxied request (with X-Forwarded-For) receives redacted /readyz and 403 on /metrics
    const proxiedReady = await httpRequest(port, '/readyz', { 'x-forwarded-for': '203.0.113.5' });
    expect(proxiedReady.status).toBe(200);
    const proxiedJson = JSON.parse(proxiedReady.body);
    expect(proxiedJson).not.toHaveProperty('fullVersion');
    expect(proxiedJson).not.toHaveProperty('commit');
    expect(proxiedJson).not.toHaveProperty('phase');

    const proxiedMetrics = await httpRequest(port, '/metrics', {
      'x-forwarded-for': '203.0.113.5',
    });
    expect(proxiedMetrics.status).toBe(403);

    const localMetrics = await httpRequest(port, '/metrics');
    expect(localMetrics.status).toBe(200);
  });
});
