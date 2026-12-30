import http from 'node:http';
import net from 'node:net';
import { sql } from 'drizzle-orm';
import { getAppVersionInfo, toPublicAppVersion } from './appVersion.js';
import { logger } from './logger.js';
import { getDb } from './db.js';
import { metrics } from './metrics.js';

function isInternalHealthPeer(rawAddr: string | undefined): boolean {
  if (!rawAddr || typeof rawAddr !== 'string') return false;
  const trimmed = rawAddr.trim().toLowerCase();
  const normalized = trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
  if (normalized === '::1' || normalized === 'localhost') return true;
  if (net.isIPv6(normalized)) {
    const first = Number.parseInt(normalized.split(':')[0] ?? '', 16);
    if (Number.isInteger(first) && ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80)) {
      return true;
    }
    return false;
  }
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(normalized);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isInternalUnproxiedRequest(req: http.IncomingMessage): boolean {
  const isProxied = Boolean(
    req.headers['x-forwarded-for'] ||
    req.headers['x-forwarded-host'] ||
    req.headers['x-forwarded-proto']
  );
  return !isProxied && isInternalHealthPeer(req.socket?.remoteAddress);
}

export type HealthState = 'starting' | 'ready' | 'stopping' | 'failed';

export interface HealthSnapshot {
  state: HealthState;
  phase: string;
  startedAt: string;
  updatedAt: string;
  errorName?: string;
}

export function getHealthSnapshot(): HealthSnapshot {
  return { ...snapshot };
}

let server: http.Server | null = null;
let serverPort: number | null = null;
let snapshot: HealthSnapshot = createInitialSnapshot();

export type HttpFallbackHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse
) => Promise<boolean>;

let fallbackHandler: HttpFallbackHandler | null = null;

export function registerHealthCheckFallbackHandler(handler: HttpFallbackHandler | null): void {
  fallbackHandler = handler;
}

export function getHealthCheckServer(): http.Server | null {
  return server;
}

export function isHealthCheckServerRunningOn(port: number): boolean {
  return Boolean(server?.listening && serverPort === port);
}

function createInitialSnapshot(): HealthSnapshot {
  const now = new Date().toISOString();
  return {
    state: 'starting',
    phase: 'boot',
    startedAt: now,
    updatedAt: now,
  };
}

function updateSnapshot(update: Partial<HealthSnapshot>): void {
  snapshot = {
    ...snapshot,
    ...update,
    updatedAt: new Date().toISOString(),
  };
}

export function setHealthPhase(phase: string): void {
  updateSnapshot({ state: 'starting', phase, errorName: undefined });
}

export function markHealthReady(): void {
  updateSnapshot({ state: 'ready', phase: 'running', errorName: undefined });
}

export function markHealthStopping(): void {
  updateSnapshot({ state: 'stopping', phase: 'shutdown' });
}

export function markHealthFailed(error: unknown): void {
  updateSnapshot({
    state: 'failed',
    phase: 'startup_failed',
    errorName: error instanceof Error ? error.name : typeof error,
  });
}

export async function startHealthCheckServer(
  port: number,
  host = '127.0.0.1'
): Promise<http.Server> {
  if (server) return server;
  snapshot = createInitialSnapshot();

  const candidate = http.createServer((req, res) => {
    void handleHealthRequest(req, res);
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        candidate.off('listening', onListening);
        if (server === candidate) {
          server = null;
        }
        serverPort = null;
        reject(error);
      };
      const onListening = () => {
        candidate.off('error', onError);
        const address = candidate.address();
        server = candidate;
        serverPort = typeof address === 'object' && address ? address.port : port;
        resolve();
      };
      candidate.once('error', onError);
      candidate.once('listening', onListening);
      candidate.listen(port, host);
    });
  } catch (error) {
    candidate.close();
    throw error;
  }

  logger.info({ host, port: serverPort }, 'Health check HTTP server running');
  candidate.on('error', (err) => {
    logger.error({ err, port: serverPort }, 'Health check HTTP server failed');
  });

  return candidate;
}

async function handleHealthRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?')[0].replace(/\/+$/, '') || '/';
    const internalRequest = isInternalUnproxiedRequest(req);
    const appVersion = getAppVersionInfo();
    const publicVersion = toPublicAppVersion(appVersion);
    const body = JSON.stringify(
      internalRequest
        ? {
            ...snapshot,
            uptime: process.uptime(),
            version: appVersion.displayVersion,
            fullVersion: appVersion.fullVersion,
            channel: appVersion.channel,
            branch: appVersion.branch,
            commit: appVersion.commit,
          }
        : {
            state: snapshot.state,
            uptime: process.uptime(),
            version: publicVersion.displayVersion,
            channel: publicVersion.channel,
          }
    );

    if (pathname === '/health' || pathname === '/healthz') {
      const statusCode = snapshot.state === 'failed' ? 503 : 200;
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }

    if (pathname === '/ready' || pathname === '/readyz') {
      const databaseReady = snapshot.state === 'ready' && (await probeDatabase());
      res.writeHead(databaseReady ? 200 : 503, {
        'Content-Type': 'application/json',
      });
      res.end(body);
      return;
    }

    if (pathname === '/metrics') {
      if (!internalRequest) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Forbidden' }));
        return;
      }
      const payload = metrics.renderPrometheus();
      res.writeHead(200, {
        'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(payload);
      return;
    }

    if (fallbackHandler) {
      const handled = await fallbackHandler(req, res);
      if (handled) return;
    }

    if (!res.headersSent) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    }
  } catch {
    if (!res.headersSent) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...snapshot, database: 'unavailable' }));
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

async function probeDatabase(): Promise<boolean> {
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      getDb().execute(sql`SELECT 1`),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('DB_HEALTH_TIMEOUT')), 2_000);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function stopHealthCheckServer(): Promise<void> {
  const activeServer = server;
  server = null;
  serverPort = null;
  fallbackHandler = null;
  if (!activeServer?.listening) return;
  activeServer.closeIdleConnections?.();
  await new Promise<void>((resolve, reject) => {
    activeServer.close((error) => (error ? reject(error) : resolve()));
  });
}
