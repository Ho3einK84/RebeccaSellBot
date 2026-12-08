import { isIPv4 } from 'node:net';
import { logger } from './logger.js';
import {
  assertPublicDnsResolutionIfLive,
  isBlockedSsrfHost,
  readResponseTextWithLimit,
} from './rebeccaBaseUrl.js';

let cachedPublicIp: { ip: string; expiresAt: number } | null = null;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const MAX_PUBLIC_IP_RESPONSE_BYTES = 1024;
const MAX_HEALTH_PROBE_RESPONSE_BYTES = 64 * 1024;

export function clearCachedPublicIpForTesting(): void {
  cachedPublicIp = null;
}

const PUBLIC_IP_SERVICES = [
  'https://api.ipify.org',
  'https://icanhazip.com',
  'https://ifconfig.me/ip',
] as const;

/**
 * Discovers the server's public IP address with caching and fallback providers.
 */
export async function fetchServerPublicIp(): Promise<string | null> {
  const envIp = process.env.SERVER_PUBLIC_IP?.trim() || process.env.HOST_IP?.trim();
  if (envIp) {
    return envIp;
  }

  const now = Date.now();
  if (cachedPublicIp && cachedPublicIp.expiresAt > now) {
    return cachedPublicIp.ip;
  }
  cachedPublicIp = null;

  for (const serviceUrl of PUBLIC_IP_SERVICES) {
    try {
      const res = await fetch(serviceUrl, {
        redirect: 'error',
        signal: AbortSignal.timeout(2500),
        headers: { Accept: 'text/plain', 'User-Agent': 'RebeccaSellBot-HealthProbe/1.0' },
      });
      if (res.ok) {
        const text = (await readResponseTextWithLimit(res, MAX_PUBLIC_IP_RESPONSE_BYTES)).trim();
        if (isIPv4(text)) {
          cachedPublicIp = { ip: text, expiresAt: now + CACHE_TTL_MS };
          return text;
        }
      } else {
        await res.body?.cancel?.().catch(() => {});
      }
    } catch (err) {
      logger.debug({ err, serviceUrl }, 'Failed to fetch public IP from provider');
    }
  }

  return null;
}

export interface DomainHealthProbeResult {
  ok: boolean;
  status?: number;
  data?: unknown;
  error?: string;
}

/**
 * Probes the webapp health endpoint over HTTPS to verify reverse proxy and trigger Caddy On-Demand TLS.
 */
export async function probeDomainHealth(
  targetUrl: string,
  timeoutMs = 8000
): Promise<DomainHealthProbeResult> {
  const healthUrl = targetUrl.replace(/\/+$/, '') + '/api/health';
  try {
    const parsed = new URL(healthUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, error: 'Unsupported health probe protocol' };
    }
    if (isBlockedSsrfHost(parsed.hostname)) {
      return { ok: false, error: 'Blocked SSRF target host' };
    }
    await assertPublicDnsResolutionIfLive(parsed.hostname);

    const res = await fetch(parsed.toString(), {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json', 'User-Agent': 'RebeccaSellBot-Probe/1.0' },
    });

    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      return {
        ok: false,
        status: res.status,
        error: `HTTP ${res.status} ${res.statusText}`,
      };
    }

    const rawText = await readResponseTextWithLimit(res, MAX_HEALTH_PROBE_RESPONSE_BYTES);
    const json: unknown = JSON.parse(rawText);
    if (
      json &&
      typeof json === 'object' &&
      !Array.isArray(json) &&
      (json as { status?: unknown }).status === 'ok' &&
      (json as { component?: unknown }).component === 'webapp'
    ) {
      return { ok: true, status: res.status, data: json };
    }

    return {
      ok: false,
      status: res.status,
      error: 'Invalid health check payload returned',
      data: json,
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown network probe error';
    logger.debug({ err, healthUrl }, 'Domain health probe failed');
    return {
      ok: false,
      error: errorMessage,
    };
  }
}
