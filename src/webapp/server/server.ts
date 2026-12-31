import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import crypto from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyCompress from '@fastify/compress';
import fastifyStatic from '@fastify/static';
import fastifyCookie from '@fastify/cookie';
import fastifyJwt from '@fastify/jwt';
import fastifyRateLimit, { type FastifyRateLimitStoreCtor } from '@fastify/rate-limit';
import fastifyCors from '@fastify/cors';
import { sql } from 'drizzle-orm';
import type { Config } from '../../infra/config.js';
import type { BotServices } from '../../telegram/types.js';
import { getDb, isDatabaseInitialized } from '../../infra/db.js';
import { CredentialCipher } from '../../infra/CredentialCipher.js';
import { metrics, type HttpRequestScope } from '../../infra/metrics.js';
import { DomainRegistryService } from '../../domain/services/DomainRegistryService.js';
import { PackageCategoryService } from '../../domain/services/PackageCategoryService.js';
import { PricingService } from '../../domain/services/PricingService.js';
import { CatalogDiscountService } from '../../domain/services/CatalogDiscountService.js';
import { ContactVerificationService } from '../../domain/services/ContactVerificationService.js';
import { AutomatedPaymentService } from '../../domain/services/AutomatedPaymentService.js';
import { BulkGiftService } from '../../domain/services/BulkGiftService.js';
import { ForcedJoinService } from '../../domain/services/ForcedJoinService.js';
import { PaymentService } from '../../domain/services/PaymentService.js';
import { ChannelPostService } from '../../domain/services/ChannelPostService.js';
import { AnalyticsService } from '../../domain/services/AnalyticsService.js';
import { CleanupService } from '../../domain/services/CleanupService.js';
import { PendingUsernameGrantService } from '../../domain/services/PendingUsernameGrantService.js';
import {
  RebeccaWebhookService,
  type RebeccaWebhookPayload,
} from '../../domain/services/RebeccaWebhookService.js';
import { logger } from '../../infra/logger.js';
import { getAppVersionInfo, toPublicAppVersion } from '../../infra/appVersion.js';
import {
  extractBasePathFromUrl,
  getCookiePath,
  joinBasePath,
  normalizeBasePath,
  stripBasePath,
} from '../../infra/appBasePath.js';
import { getHealthSnapshot, type HealthSnapshot } from '../../infra/healthcheck.js';
import { registerAuthRoutes } from './routes/authRoutes.js';
import { registerAdminRoutes } from './routes/adminRoutes.js';
import { registerAdminGroupRoutes } from './routes/adminGroupRoutes.js';
import { registerAdminForcedJoinAndGiftRoutes } from './routes/adminForcedJoinAndGiftRoutes.js';
import { registerAdminPackageRoutes } from './routes/adminPackageRoutes.js';
import { registerAdminPaymentRoutes } from './routes/adminPaymentRoutes.js';
import { registerAdminBroadcastRoutes } from './routes/adminBroadcastRoutes.js';
import { registerAdminChannelRoutes } from './routes/adminChannelRoutes.js';
import { registerAdminAnalyticsRoutes } from './routes/adminAnalyticsRoutes.js';
import { registerAdminCleanupRoutes } from './routes/adminCleanupRoutes.js';
import { registerAdminPromoAndDiscountRoutes } from './routes/adminPromoAndDiscountRoutes.js';
import { registerAdminModulesSummaryRoute } from './routes/admin/modulesSummaryRoute.js';
import { registerPaymentWebhookRoutes } from './routes/paymentWebhookRoutes.js';
import { registerUserRoutes } from './routes/userRoutes.js';
import { registerConnectRedirectRoutes } from './routes/connectRedirectRoutes.js';

export interface WebAppServerHandle {
  server: FastifyInstance;
  close: () => Promise<void>;
}

/**
 * Resolves trusted proxy configuration constrained to the actual proxy hop
 * behind Caddy (loopback and RFC1918 private subnets).
 */
export function resolveTrustProxy(config: Config): boolean | string | string[] {
  const explicit = (config as unknown as Record<string, unknown>).TRUST_PROXY;
  if (explicit !== undefined) {
    if (explicit === true || explicit === 'true') return true;
    if (explicit === false || explicit === 'false') return false;
    if (typeof explicit === 'string') {
      const parts = explicit
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      return parts.length === 1 ? parts[0] : parts;
    }
  }
  return ['127.0.0.1', '::1', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];
}

/**
 * Build a CORS allowlist from the configured public origins.
 * Fail-closed: returns an empty array when no public origins are configured.
 */
export function resolveCorsAllowlist(config: Config): string[] {
  const origins = new Set<string>();
  for (const raw of [config.WEBAPP_URL, config.WEBHOOK_URL]) {
    if (!raw) continue;
    try {
      origins.add(new URL(raw).origin);
    } catch {
      // ignore unparseable URLs; validation lives in config schema
    }
  }
  return [...origins];
}

/**
 * Build a live CORS allowlist that merges static environment URLs with the
 * runtime `webapp_url` setting managed in the database.
 */
export function resolveLiveCorsAllowlist(config: Config, services: BotServices): string[] {
  const origins = new Set<string>(resolveCorsAllowlist(config));
  const dynamicCandidates = [
    services.webAppUrl,
    typeof services.translationService?.getSetting === 'function'
      ? services.translationService.getSetting('webapp_url')
      : undefined,
  ];
  for (const raw of dynamicCandidates) {
    if (!raw || typeof raw !== 'string') continue;
    try {
      origins.add(new URL(raw).origin);
    } catch {
      // ignore malformed runtime URL
    }
  }
  return [...origins];
}

const SESSION_SECRET_SETTING_KEY = 'webapp_session_secret_encrypted';

/**
 * Resolves the JWT/cookie signing secret for the WebApp server.
 * Priority:
 *  1. Explicit `ADMIN_SESSION_SECRET` env var.
 *  2. Encrypted random 256-bit secret persisted in `bot_settings`
 *     (`webapp_session_secret_encrypted`), generated once on first boot.
 *  3. Ephemeral random 256-bit secret (isolated unit tests without settings store).
 * Never derives the session secret deterministically from `BOT_TOKEN`.
 */
export async function resolveWebAppSessionSecret(
  config: Config,
  services: BotServices
): Promise<string> {
  if (config.ADMIN_SESSION_SECRET && config.ADMIN_SESSION_SECRET.trim().length > 0) {
    const trimmed = config.ADMIN_SESSION_SECRET.trim();
    if (config.NODE_ENV === 'production' && trimmed.length < 32) {
      throw new Error('ADMIN_SESSION_SECRET must be at least 32 characters in production');
    }
    return trimmed;
  }

  const translationService = services.translationService;
  const hasSettingsStore =
    Boolean(translationService) && typeof translationService.getSetting === 'function';

  if (hasSettingsStore) {
    const cipher = new CredentialCipher(config.PANEL_CREDENTIALS_KEY ?? config.BOT_TOKEN);
    const stored = translationService.getSetting(SESSION_SECRET_SETTING_KEY, '').trim();
    if (stored) {
      try {
        const decrypted = cipher.decrypt(stored);
        if (decrypted && decrypted.length >= 32) {
          return decrypted;
        }
      } catch (err) {
        logger.warn(
          { err },
          'Failed to decrypt persisted WebApp session secret; regenerating a fresh random secret'
        );
      }
    }

    const generated = crypto.randomBytes(32).toString('hex');
    if (typeof translationService.updateSetting === 'function') {
      try {
        const encrypted = cipher.encrypt(generated);
        if (encrypted) {
          await translationService.updateSetting(SESSION_SECRET_SETTING_KEY, encrypted);
        }
      } catch (err) {
        logger.warn(
          { err },
          'Could not persist generated WebApp session secret; continuing with in-memory secret'
        );
      }
    }
    return generated;
  }

  return crypto.randomBytes(32).toString('hex');
}

async function withProbeTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Resolve CORS options for Fastify.
 * Fail-closed:
 *  - empty allowlist => CORS disabled (origin: false, credentials: false)
 *  - configured allowlist => matching origins allowed with credentials: true
 *  - wildcard (*) => strictly opt-in and WITHOUT credentials
 */
export function resolveCorsOptions(config: Config): {
  origin: string[] | string | boolean;
  credentials: boolean;
} {
  const allowlist = resolveCorsAllowlist(config);
  const allowWildcard =
    (config as unknown as Record<string, unknown>).CORS_ALLOW_ALL === true ||
    (config as unknown as Record<string, unknown>).CORS_ALLOW_ALL === 'true';

  if (allowWildcard) {
    return {
      origin: '*',
      credentials: false,
    };
  }

  if (allowlist.length > 0) {
    return {
      origin: allowlist,
      credentials: true,
    };
  }

  return {
    origin: false,
    credentials: false,
  };
}

/**
 * Extracts verified client identity for rate limiting (authenticated telegramId or fallback IP).
 */
export function extractClientIdentity(req: FastifyRequest): string {
  if (
    req.userSession?.telegramId &&
    Number.isSafeInteger(req.userSession.telegramId) &&
    req.userSession.telegramId > 0
  ) {
    return `user:${req.userSession.telegramId}`;
  }

  const candidates: string[] = [];
  if (typeof req.headers?.authorization === 'string') {
    const spaceIdx = req.headers.authorization.indexOf(' ');
    if (spaceIdx > 0 && req.headers.authorization.slice(0, spaceIdx).toLowerCase() === 'bearer') {
      const candidate = req.headers.authorization.slice(spaceIdx + 1).trim();
      if (candidate) {
        candidates.push(candidate);
      }
    }
  }
  if (
    typeof req.cookies?.session === 'string' &&
    req.cookies.session.length > 0 &&
    req.cookies.session !== candidates[0]
  ) {
    candidates.push(req.cookies.session);
  }

  if (candidates.length > 0 && req.server.jwt) {
    for (const token of candidates) {
      try {
        const verified = req.server.jwt.verify(token) as { telegramId?: unknown } | null;
        if (
          verified &&
          typeof verified.telegramId === 'number' &&
          Number.isSafeInteger(verified.telegramId) &&
          verified.telegramId > 0
        ) {
          return `user:${verified.telegramId}`;
        }
      } catch {
        // Try next candidate or fall back to IP
      }
    }
  }

  const clientIp = req.ip || req.raw.socket.remoteAddress || '127.0.0.1';
  return `ip:${clientIp}`;
}

/**
 * Pre-route, per-identity rate limit key generator.
 */
export function resolveRateLimitKey(req: FastifyRequest): string {
  const route = req.routeOptions?.url ?? req.raw.url?.split('?')[0] ?? 'unknown';
  const identity = extractClientIdentity(req);
  return `${route}:${identity}`;
}

export const WEBAPP_CSRF_HEADER = 'x-requested-with';
export const WEBAPP_CSRF_HEADER_VALUE = 'RebeccaWebApp';

export const SPA_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://telegram.org",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self' https://web.telegram.org https://webk.telegram.org https://webz.telegram.org",
].join('; ');

const DEFAULT_PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=()';
const HSTS_HEADER_VALUE = 'max-age=31536000; includeSubDomains';

function isHttpsRequest(req: FastifyRequest): boolean {
  if (req.protocol === 'https') return true;
  const rawProto = req.headers['x-forwarded-proto'];
  const firstProto = (Array.isArray(rawProto) ? rawProto[0] : rawProto)
    ?.split(',')[0]
    ?.trim()
    .toLowerCase();
  return firstProto === 'https';
}

const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const STATIC_ASSET_EXT_REGEX =
  /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|eot|otf|json|webmanifest|txt|xml|wasm|pdf|mp4|webm)$/iu;
const REBECCA_WEBHOOK_MAX_BYTES = 1_048_576; // 1 MiB
const HEALTH_DB_CACHE_TTL_MS = 5_000;

/**
 * Classifies an HTTP request URL into a Prometheus metric scope so internal
 * liveness/TLS/scrape probes never distort customer-facing API error rates.
 */
export function resolveHttpMetricsScope(
  rawUrl: string | undefined,
  basePath = ''
): HttpRequestScope {
  const rawPathname = (rawUrl?.split('?')[0] ?? '/').replace(/\/+$/, '') || '/';
  const pathname = basePath ? stripBasePath(basePath, rawPathname) : rawPathname;
  if (
    rawPathname === '/health' ||
    rawPathname === '/healthz' ||
    rawPathname === '/ready' ||
    rawPathname === '/readyz' ||
    rawPathname === '/metrics' ||
    rawPathname === '/api/caddy-check' ||
    pathname === '/api/health' ||
    pathname === '/api/caddy-check' ||
    pathname === '/metrics'
  ) {
    return 'probe';
  }
  if (pathname.startsWith('/api/')) {
    return 'api';
  }
  return 'static';
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;');
}

function injectBasePathMeta(html: string, basePath: string): string {
  const escapedBasePath = escapeHtmlAttr(basePath);
  const metaTag = `<meta name="rsbot-base-path" content="${escapedBasePath}" />`;
  // Anchor Vite's relative `./assets/...` references to `${basePath}/assets/...`
  // in the cached response HTML so deep SPA fallback URLs (e.g. `/bot12hex/services/1`)
  // still load static assets cleanly while `dist/webapp/index.html` on disk stays portable.
  let transformed = html.replace(
    /((?:src|href)=["'])\.\/assets\//giu,
    `$1${escapedBasePath}/assets/`
  );
  if (/<meta\s+name=["']rsbot-base-path["'][^>]*>/iu.test(transformed)) {
    transformed = transformed.replace(/<meta\s+name=["']rsbot-base-path["'][^>]*>/iu, metaTag);
  } else if (/<\/head>/iu.test(transformed)) {
    transformed = transformed.replace(/<\/head>/iu, `  ${metaTag}\n  </head>`);
  } else {
    transformed = `${metaTag}\n${transformed}`;
  }
  return transformed;
}

function resolveTelegramWebhookMountPath(config: Config, basePath: string): string {
  const rawPath = (config.WEBHOOK_PATH || '/webhook').trim();
  const normalizedPath =
    (rawPath.startsWith('/') ? rawPath : `/${rawPath}`).replace(/\/+$/u, '') || '/';

  // If WEBHOOK_URL was explicitly set with a custom pathname that matches WEBHOOK_PATH
  // (e.g. `https://panel.example.com/custom-tg-hook` outside `basePath`), mount that exact
  // pathname rather than blindly prepending `basePath` and causing a 404 mismatch.
  if (config.WEBHOOK_URL) {
    try {
      const explicitPathname = new URL(config.WEBHOOK_URL).pathname.replace(/\/+$/u, '') || '/';
      if (explicitPathname !== '/' && explicitPathname === normalizedPath) {
        return explicitPathname;
      }
    } catch {
      // Ignore unparseable WEBHOOK_URL and fall back to basePath joining
    }
  }

  const joined = joinBasePath(basePath, normalizedPath);
  return joined.replace(/\/+$/u, '') || '/';
}

/**
 * Returns true when a request path targets a bundled asset or static file
 * extension that MUST return HTTP 404 when missing instead of the SPA HTML shell.
 */
export function isStaticAssetPath(rawUrl: string): boolean {
  const pathname = rawUrl.split('?')[0] ?? '';
  if (pathname === '/assets' || pathname.startsWith('/assets/')) {
    return true;
  }
  return STATIC_ASSET_EXT_REGEX.test(pathname);
}

function isLocalDevOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

export interface CreateWebAppServerOptions {
  /** Whether to register @fastify/static for dist/webapp assets. Defaults to true. */
  serveStatic?: boolean;
  /** Optional static asset root override (primarily for tests). */
  staticRoot?: string;
  /** Optional custom @fastify/rate-limit store constructor (e.g. resettable store in tests). */
  rateLimitStore?: FastifyRateLimitStoreCtor;
  /** Optional DB readiness probe override for `/api/health` and `/readyz` (primarily for tests). */
  probeDatabase?: () => Promise<void>;
  /** Optional Rebecca webhook processor override (primarily for tests). */
  rebeccaWebhookService?: Pick<RebeccaWebhookService, 'handleWebhook'>;
  /** Optional grammY Fastify webhook handler for single-port unified HTTP mode. */
  telegramWebhookHandler?: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  /** Optional health lifecycle snapshot provider for unified `/healthz` & `/readyz` probes. */
  healthSnapshotProvider?: () => HealthSnapshot;
}

/**
 * Return true only for loopback or private RFC1918/link-local Docker bridge sockets.
 * Used to guard internal-only endpoints (`/api/caddy-check`) and mesh hop headers.
 */
export function isInternalMeshOrLoopbackAddress(rawAddr: string | undefined): boolean {
  if (!rawAddr || typeof rawAddr !== 'string') return false;
  const trimmed = rawAddr.trim().toLowerCase();
  const normalized = trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;

  if (normalized === '::1' || normalized === 'localhost') return true;
  if (net.isIPv6(normalized)) {
    const firstHextet = normalized.split(':')[0] ?? '';
    if (firstHextet) {
      const val = Number.parseInt(firstHextet, 16);
      if (Number.isInteger(val)) {
        if ((val & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
        if ((val & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      }
    }
    return false;
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(normalized);
  if (!ipv4Match) return false;
  const a = Number(ipv4Match[1]);
  const b = Number(ipv4Match[2]);
  const c = Number(ipv4Match[3]);
  const d = Number(ipv4Match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;

  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 Docker bridge
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  return false;
}

export async function createWebAppServer(
  config: Config,
  services: BotServices,
  options?: CreateWebAppServerOptions
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false, // Logging is handled via central pino logger without credential leakage
    trustProxy: resolveTrustProxy(config),
  });

  const sessionSecret = await resolveWebAppSessionSecret(config, services);

  const allowWildcardCors =
    (config as unknown as Record<string, unknown>).CORS_ALLOW_ALL === true ||
    (config as unknown as Record<string, unknown>).CORS_ALLOW_ALL === 'true';

  if (allowWildcardCors) {
    await app.register(fastifyCors, {
      origin: '*',
      credentials: false,
    });
  } else {
    await app.register(fastifyCors, {
      origin: (origin, cb) => {
        if (!origin) {
          cb(null, false);
          return;
        }
        const allowlist = resolveLiveCorsAllowlist(config, services);
        cb(null, allowlist.includes(origin));
      },
      credentials: true,
    });
  }

  const basePath =
    config.APP_BASE_PATH !== undefined
      ? normalizeBasePath(config.APP_BASE_PATH)
      : extractBasePathFromUrl(config.WEBAPP_URL);
  const isRebeccaExternalApp = config.EXTERNAL_APP_MODE === 'rebecca';
  const isUnifiedHttpServer =
    config.UNIFIED_HTTP_SERVER === true ||
    Boolean(options?.telegramWebhookHandler) ||
    Boolean(options?.healthSnapshotProvider);

  // Record HTTP response status classes separated by scope (`api` | `probe` | `static`)
  // so internal Caddy/Prometheus probes never distort customer API error rates.
  app.addHook('onResponse', (req, reply, done) => {
    metrics.incHttpRequest(
      reply.statusCode,
      resolveHttpMetricsScope(req.raw.url ?? req.url, basePath)
    );
    done();
  });

  // Centralized error handler: never leak raw 5xx internal details or stacks to clients
  app.setErrorHandler((err, request, reply) => {
    const fastifyErr = err as Error & {
      statusCode?: number;
      validation?: unknown;
      code?: string;
    };
    if (fastifyErr.validation) {
      return reply.code(400).send({ error: 'Invalid request payload' });
    }

    const statusCode =
      typeof fastifyErr.statusCode === 'number' &&
      fastifyErr.statusCode >= 400 &&
      fastifyErr.statusCode < 600
        ? fastifyErr.statusCode
        : 500;

    if (statusCode === 429) {
      return reply.code(429).send({ error: fastifyErr.message || 'Too Many Requests' });
    }

    if (statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ error: fastifyErr.message || 'Bad Request' });
    }

    logger.error(
      {
        err,
        method: request.method,
        route: request.routeOptions?.url ?? request.url.split('?')[0],
        statusCode,
      },
      'Unhandled WebApp server error'
    );
    metrics.incBotError('webapp');
    return reply.code(500).send({ error: 'Internal Server Error' });
  });

  app.addHook('onSend', async (req, reply, payload) => {
    if (!reply.getHeader('x-content-type-options')) {
      reply.header('X-Content-Type-Options', 'nosniff');
    }
    if (!reply.getHeader('referrer-policy')) {
      reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    }
    if (!reply.getHeader('permissions-policy')) {
      reply.header('Permissions-Policy', DEFAULT_PERMISSIONS_POLICY);
    }
    if (isHttpsRequest(req) && !reply.getHeader('strict-transport-security')) {
      reply.header('Strict-Transport-Security', HSTS_HEADER_VALUE);
    }
    const rawPathname = (req.raw.url ?? req.url).split('?')[0] ?? '/';
    const scopedPathname = basePath ? stripBasePath(basePath, rawPathname) : rawPathname;
    if (
      (scopedPathname.startsWith('/api/') || scopedPathname === '/api') &&
      !reply.getHeader('cache-control')
    ) {
      reply.header('Cache-Control', 'no-store');
    }
    return payload;
  });

  await app.register(fastifyCompress, {
    global: true,
    threshold: 1024,
    encodings: ['br', 'gzip', 'deflate'],
  });

  await app.register(fastifyCookie, {
    secret: sessionSecret,
  });

  await app.register(fastifyJwt, {
    secret: sessionSecret,
    sign: { algorithm: 'HS256' },
    verify: { algorithms: ['HS256'] },
  });

  await app.register(fastifyRateLimit, {
    max: 100,
    timeWindow: '1 minute',
    hook: 'preHandler',
    keyGenerator: resolveRateLimitKey,
    ...(options?.rateLimitStore ? { store: options.rateLimitStore } : {}),
  });

  const domainRegistry =
    services.domainRegistryService ??
    new DomainRegistryService(config.REGISTRY_DIR, undefined, {
      enabled: !isRebeccaExternalApp,
    });

  const HOP_BY_HOP_HEADERS = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'proxy-connection',
    'te',
    'trailers',
    'transfer-encoding',
    'upgrade',
  ]);

  const rawRebeccaWebhookPath =
    (config.REBECCA_WEBHOOK_PATH || '/api/rebecca-webhook').replace(/\/+$/, '') || '/';
  const scopedRebeccaWebhookPath = stripBasePath(basePath, rawRebeccaWebhookPath);
  const telegramWebhookFullPath = resolveTelegramWebhookMountPath(config, basePath);
  const scopedTelegramWebhookPath = stripBasePath(basePath, telegramWebhookFullPath);
  const csrfExemptPaths = new Set(['/api/auth/telegram-validate', scopedRebeccaWebhookPath]);
  if (options?.telegramWebhookHandler) {
    csrfExemptPaths.add(scopedTelegramWebhookPath);
  }

  // Multi-instance mesh reverse proxy dispatcher (disabled in Rebecca External App mode)
  // When Caddy's catch-all reverse proxies traffic to this primary container,
  // transparently stream and dispatch requests intended for peer instances.
  if (!isRebeccaExternalApp) {
    app.addHook('onRequest', async (req, reply) => {
      // Caddy TLS verification and internal health/Prometheus endpoints are always handled locally
      const requestPath = (req.raw.url?.split('?')[0] ?? '').replace(/\/+$/, '') || '/';
      if (
        requestPath === '/api/caddy-check' ||
        requestPath === '/metrics' ||
        requestPath === '/health' ||
        requestPath === '/healthz' ||
        requestPath === '/ready' ||
        requestPath === '/readyz'
      ) {
        return;
      }

      const hostHeader = req.headers.host;
      if (!hostHeader) return;
      const trimmedHostHeader = hostHeader.trim().toLowerCase();
      const incomingHost = trimmedHostHeader.startsWith('[')
        ? trimmedHostHeader.slice(
            1,
            trimmedHostHeader.indexOf(']') > 0 ? trimmedHostHeader.indexOf(']') : undefined
          )
        : (trimmedHostHeader.split(':')[0] ?? '');
      if (!incomingHost) return;

      // Check if the request is destined for this local instance
      const localWebAppUrl =
        services.translationService?.getSetting('webapp_url') || config.WEBAPP_URL;
      let localDomain: string | undefined;
      if (localWebAppUrl) {
        try {
          localDomain = new URL(localWebAppUrl).hostname.toLowerCase();
        } catch {
          // ignore invalid URL format
        }
      }

      let localWebhookDomain: string | undefined;
      if (config.WEBHOOK_URL) {
        try {
          localWebhookDomain = new URL(config.WEBHOOK_URL).hostname.toLowerCase();
        } catch {
          // ignore invalid URL format
        }
      }

      const isLocal =
        incomingHost === 'localhost' ||
        incomingHost === '127.0.0.1' ||
        incomingHost === '0.0.0.0' ||
        (localDomain && incomingHost === localDomain) ||
        (localWebhookDomain && incomingHost === localWebhookDomain);

      if (isLocal) {
        return;
      }

      // Check if the domain belongs to a peer instance in the shared registry
      const peerRecord = domainRegistry.findByDomain(incomingHost);
      if (!peerRecord) {
        return;
      }

      // Never proxy to ourselves
      if (peerRecord.instance === config.INSTANCE_NAME) {
        return;
      }

      // Trust `x-rsbot-proxy-hops` ONLY when the TCP peer is inside the internal
      // loopback/Docker mesh; ignore spoofed hop headers arriving directly from
      // outside the mesh (Caddy also strips external X-Rsbot-Proxy-Hops).
      const isInternalSocket = isInternalMeshOrLoopbackAddress(req.raw.socket?.remoteAddress);
      const rawHopsHeader = isInternalSocket ? req.headers['x-rsbot-proxy-hops'] : undefined;
      const rawHopsStr = Array.isArray(rawHopsHeader) ? rawHopsHeader[0] : rawHopsHeader;
      let currentHops = 0;
      if (rawHopsStr !== undefined && rawHopsStr !== '') {
        const parsedHops = Number(rawHopsStr);
        if (!Number.isInteger(parsedHops) || parsedHops < 0) {
          return reply.code(400).send({ error: 'Invalid proxy hop header' });
        }
        currentHops = parsedHops;
      }
      if (currentHops >= 3) {
        return reply.code(508).send({ error: 'Loop detected across instance reverse proxies' });
      }

      let targetUrl: URL;
      try {
        targetUrl = new URL(peerRecord.target);
      } catch {
        logger.warn(
          { target: peerRecord.target, instance: peerRecord.instance, host: incomingHost },
          'Invalid peer target URL in domain registry'
        );
        return reply.code(502).send({ error: 'Bad Gateway' });
      }

      if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
        logger.warn(
          { protocol: targetUrl.protocol, instance: peerRecord.instance, host: incomingHost },
          'Unsupported peer target protocol in domain registry'
        );
        return reply.code(502).send({ error: 'Bad Gateway' });
      }

      reply.hijack();

      const forwardHeaders: http.OutgoingHttpHeaders = {};
      const connectionTokens = new Set(
        typeof req.headers.connection === 'string'
          ? req.headers.connection
              .split(',')
              .map((h) => h.trim().toLowerCase())
              .filter(Boolean)
          : []
      );
      for (const [key, value] of Object.entries(req.raw.headers)) {
        const lower = key.toLowerCase();
        if (
          HOP_BY_HOP_HEADERS.has(lower) ||
          connectionTokens.has(lower) ||
          lower === 'x-rsbot-proxy-hops'
        ) {
          continue;
        }
        forwardHeaders[key] = value;
      }
      forwardHeaders.host = hostHeader;
      forwardHeaders['x-forwarded-host'] = hostHeader;
      forwardHeaders['x-forwarded-for'] = req.ip || req.raw.socket.remoteAddress || '';
      forwardHeaders['x-forwarded-proto'] = 'https';
      forwardHeaders['x-rsbot-proxy-hops'] = String(currentHops + 1);

      const transport = targetUrl.protocol === 'https:' ? https : http;
      let timedOut = false;

      const proxyReq = transport.request(
        {
          hostname: targetUrl.hostname,
          port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
          path: req.raw.url,
          method: req.raw.method,
          headers: forwardHeaders,
          timeout: 15_000,
        },
        (proxyRes) => {
          const responseHeaders: http.OutgoingHttpHeaders = {};
          const resConnTokens = new Set(
            typeof proxyRes.headers.connection === 'string'
              ? proxyRes.headers.connection
                  .split(',')
                  .map((h) => h.trim().toLowerCase())
                  .filter(Boolean)
              : []
          );
          for (const [key, value] of Object.entries(proxyRes.headers)) {
            const lower = key.toLowerCase();
            if (HOP_BY_HOP_HEADERS.has(lower) || resConnTokens.has(lower)) {
              continue;
            }
            responseHeaders[key] = value;
          }
          reply.raw.writeHead(proxyRes.statusCode || 200, responseHeaders);
          proxyRes.on('error', (resErr) => {
            logger.warn(
              { err: resErr.message, instance: peerRecord.instance, host: incomingHost },
              'Multi-instance mesh proxy response stream failed'
            );
            if (!reply.raw.writableEnded) {
              reply.raw.destroy(resErr);
            }
          });
          proxyRes.pipe(reply.raw);
        }
      );

      proxyReq.on('timeout', () => {
        timedOut = true;
        proxyReq.destroy(new Error('Upstream mesh proxy timeout'));
      });

      proxyReq.on('error', (err) => {
        logger.warn(
          {
            err: err.message,
            target: peerRecord.target,
            instance: peerRecord.instance,
            host: incomingHost,
          },
          'Multi-instance mesh proxy request failed'
        );
        if (!reply.raw.headersSent) {
          reply.raw.writeHead(timedOut ? 504 : 502, { 'content-type': 'application/json' });
          reply.raw.end(
            JSON.stringify({
              error: timedOut ? 'Gateway Timeout' : 'Bad Gateway',
            })
          );
        } else if (!reply.raw.writableEnded) {
          reply.raw.destroy(err);
        }
      });

      req.raw.on('error', (reqErr) => {
        logger.warn(
          { err: reqErr.message, instance: peerRecord.instance, host: incomingHost },
          'Multi-instance mesh proxy client request stream failed'
        );
        if (!proxyReq.destroyed) {
          proxyReq.destroy(reqErr);
        }
      });

      reply.raw.on('error', () => {
        if (!proxyReq.destroyed) {
          proxyReq.destroy();
        }
      });

      reply.raw.on('close', () => {
        if (!reply.raw.writableEnded && !proxyReq.destroyed) {
          proxyReq.destroy();
        }
      });

      req.raw.pipe(proxyReq);
    });
  }

  // Cookie CSRF Protection for SameSite=None session cookies.
  // Runs in `onRequest` (after @fastify/cookie parses cookies and after mesh proxy
  // hijacking) so even bodiless POSTs (e.g. /delete, /rotate-key, /revoke, /toggle-status)
  // are rejected with 403 before body parsing or route handlers execute.
  app.addHook('onRequest', async (req, reply) => {
    if (reply.sent) return;

    const method = req.method.toUpperCase();
    if (SAFE_HTTP_METHODS.has(method)) return;

    const hasSessionCookie =
      typeof req.cookies?.session === 'string' && req.cookies.session.length > 0;
    if (!hasSessionCookie) return;

    const rawRequestPath =
      (req.raw.url?.split('?')[0] ?? req.url.split('?')[0] ?? '').replace(/\/+$/, '') || '/';
    const scopedRequestPath = stripBasePath(basePath, rawRequestPath);
    if (
      csrfExemptPaths.has(scopedRequestPath) ||
      rawRequestPath === telegramWebhookFullPath ||
      scopedRequestPath.startsWith('/api/webhooks/')
    ) {
      return;
    }

    // 1. Require custom non-simple header (`X-Requested-With: RebeccaWebApp`)
    const rawXrw = req.headers[WEBAPP_CSRF_HEADER];
    const xrw = (Array.isArray(rawXrw) ? rawXrw[0] : rawXrw)?.trim();
    if (xrw !== WEBAPP_CSRF_HEADER_VALUE) {
      return reply.code(403).send({
        error: 'Forbidden: missing or invalid CSRF header',
        code: 'CSRF_FORBIDDEN',
      });
    }

    // 2. Validate Origin (or Referer fallback strictly when Origin is absent)
    const rawOrigin = req.headers.origin;
    const originHeader = (Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin)?.trim();
    let candidateOrigin: string | null = null;

    if (originHeader !== undefined && originHeader !== '') {
      if (originHeader.toLowerCase() === 'null') {
        return reply.code(403).send({
          error: 'Forbidden: untrusted origin',
          code: 'CSRF_FORBIDDEN',
        });
      }
      try {
        candidateOrigin = new URL(originHeader).origin;
      } catch {
        return reply.code(403).send({
          error: 'Forbidden: invalid origin',
          code: 'CSRF_FORBIDDEN',
        });
      }
    } else {
      const rawReferer = req.headers.referer;
      const refererHeader = (Array.isArray(rawReferer) ? rawReferer[0] : rawReferer)?.trim();
      if (refererHeader) {
        try {
          candidateOrigin = new URL(refererHeader).origin;
        } catch {
          return reply.code(403).send({
            error: 'Forbidden: invalid referer',
            code: 'CSRF_FORBIDDEN',
          });
        }
      }
    }

    if (!candidateOrigin) {
      return reply.code(403).send({
        error: 'Forbidden: missing origin',
        code: 'CSRF_FORBIDDEN',
      });
    }

    const allowedOrigins = resolveLiveCorsAllowlist(config, services);
    const isOriginAllowed =
      allowedOrigins.includes(candidateOrigin) ||
      (config.NODE_ENV !== 'production' &&
        allowedOrigins.length === 0 &&
        isLocalDevOrigin(candidateOrigin));

    if (!isOriginAllowed) {
      return reply.code(403).send({
        error: 'Forbidden: origin not allowed',
        code: 'CSRF_FORBIDDEN',
      });
    }
  });

  // 5-second in-memory DB readiness probe cache (with singleflight dedupe)
  // so frequent Caddy/LB health checks never hammer PostgreSQL with SELECT 1.
  let cachedHealthDbProbe: { ok: boolean; dbLatencyMs: number; checkedAt: number } | null = null;
  let healthDbProbeInFlight: Promise<{ ok: boolean; dbLatencyMs: number }> | null = null;

  const runCachedHealthDbProbe = async (): Promise<{ ok: boolean; dbLatencyMs: number }> => {
    const now = Date.now();
    if (cachedHealthDbProbe && now - cachedHealthDbProbe.checkedAt < HEALTH_DB_CACHE_TTL_MS) {
      return {
        ok: cachedHealthDbProbe.ok,
        dbLatencyMs: cachedHealthDbProbe.dbLatencyMs,
      };
    }
    if (healthDbProbeInFlight) {
      return healthDbProbeInFlight;
    }

    healthDbProbeInFlight = (async () => {
      const startedAt = Date.now();
      try {
        const probePromise =
          typeof options?.probeDatabase === 'function'
            ? options.probeDatabase()
            : getDb()
                .execute(sql`SELECT 1`)
                .then(() => undefined);
        await withProbeTimeout(probePromise, 2_000, 'Database health probe timed out');
        const result = { ok: true, dbLatencyMs: Date.now() - startedAt };
        cachedHealthDbProbe = { ...result, checkedAt: Date.now() };
        return result;
      } catch (err) {
        logger.warn({ err }, 'WebApp /api/health database readiness probe failed');
        const result = { ok: false, dbLatencyMs: Date.now() - startedAt };
        cachedHealthDbProbe = { ...result, checkedAt: Date.now() };
        return result;
      } finally {
        healthDbProbeInFlight = null;
      }
    })();

    return healthDbProbeInFlight;
  };

  // Internal Prometheus `/metrics` endpoint on Fastify (loopback / private mesh sockets only).
  // Mirrors the internal health server while keeping external/proxied traffic strictly blocked.
  app.get('/metrics', { config: { rateLimit: false } }, async (req, reply) => {
    const rawRemote = req.raw.socket?.remoteAddress;
    const isProxied = Boolean(
      req.headers['x-forwarded-for'] ||
      req.headers['x-forwarded-host'] ||
      req.headers['x-forwarded-proto']
    );
    if (!isInternalMeshOrLoopbackAddress(rawRemote) || isProxied) {
      return reply.code(403).send({ error: 'Forbidden' });
    }

    const payload = metrics.renderPrometheus();
    return reply
      .code(200)
      .header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .send(payload);
  });

  // Root-level lifecycle probes (`/health`, `/healthz`, `/ready`, `/readyz`) for unified single-port mode.
  if (isUnifiedHttpServer) {
    const readHealthSnapshot = options?.healthSnapshotProvider ?? getHealthSnapshot;
    const buildUnifiedHealthPayload = (req: FastifyRequest) => {
      const snapshot = readHealthSnapshot();
      const rawRemote = req.raw.socket?.remoteAddress;
      const isProxied = Boolean(
        req.headers['x-forwarded-for'] ||
        req.headers['x-forwarded-host'] ||
        req.headers['x-forwarded-proto']
      );
      const internalRequest = isInternalMeshOrLoopbackAddress(rawRemote) && !isProxied;
      const appVersion = getAppVersionInfo();
      const publicVersion = toPublicAppVersion(appVersion);
      return {
        snapshot,
        body: internalRequest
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
            },
      };
    };

    for (const healthPath of ['/health', '/healthz']) {
      app.get(healthPath, { config: { rateLimit: false } }, async (req, reply) => {
        const { snapshot, body } = buildUnifiedHealthPayload(req);
        return reply.code(snapshot.state === 'failed' ? 503 : 200).send(body);
      });
    }

    for (const readyPath of ['/ready', '/readyz']) {
      app.get(readyPath, { config: { rateLimit: false } }, async (req, reply) => {
        const { snapshot, body } = buildUnifiedHealthPayload(req);
        if (snapshot.state !== 'ready') {
          return reply.code(503).send(body);
        }
        const shouldProbeDb =
          typeof options?.probeDatabase === 'function' ||
          isDatabaseInitialized() ||
          !process.env.VITEST;
        if (shouldProbeDb) {
          const probe = await runCachedHealthDbProbe();
          if (!probe.ok) {
            return reply.code(503).send({ ...body, database: 'unavailable' });
          }
        }
        return reply.code(200).send(body);
      });
    }
  }

  // Telegram Bot API Webhook route on the unified Fastify server (rate-limit exempt;
  // authenticated via grammY's X-Telegram-Bot-Api-Secret-Token verification).
  if (options?.telegramWebhookHandler) {
    const telegramWebhookHandler = options.telegramWebhookHandler;
    app.post(
      telegramWebhookFullPath,
      {
        bodyLimit: REBECCA_WEBHOOK_MAX_BYTES,
        config: { rateLimit: false },
      },
      async (request, reply) => {
        await telegramWebhookHandler(request, reply);
        return reply;
      }
    );

    const telegramWebhookCollidesWithSpaRoot =
      telegramWebhookFullPath === '/' ||
      (Boolean(basePath) &&
        (telegramWebhookFullPath === basePath || telegramWebhookFullPath === `${basePath}/`));
    app.route({
      method: telegramWebhookCollidesWithSpaRoot
        ? ['PUT', 'PATCH', 'DELETE']
        : ['GET', 'PUT', 'PATCH', 'DELETE'],
      url: telegramWebhookFullPath,
      config: { rateLimit: false },
      handler: async (_request, reply) => {
        return reply.code(405).send({ error: 'Method Not Allowed' });
      },
    });
  }

  // Caddy On-Demand TLS verification endpoint
  // Caddy calls: GET /api/caddy-check?domain=... directly over loopback/Docker bridge.
  // Public/proxied requests are always denied (403) so external callers cannot enumerate tenants.
  app.get('/api/caddy-check', async (req, reply) => {
    const rawRemote = req.raw.socket?.remoteAddress;
    const isProxied = Boolean(
      req.headers['x-forwarded-for'] ||
      req.headers['x-forwarded-host'] ||
      req.headers['x-forwarded-proto']
    );
    if (!isInternalMeshOrLoopbackAddress(rawRemote) || isProxied) {
      return reply.code(403).send({ error: 'Forbidden' });
    }

    const domainQuery = (req.query as { domain?: string })?.domain?.toLowerCase().trim();
    if (!domainQuery) {
      return reply.code(400).send({ error: 'Missing domain parameter' });
    }

    const configuredWebAppUrl =
      services.translationService?.getSetting('webapp_url') || config.WEBAPP_URL;

    let allowedHost: string | undefined;
    if (configuredWebAppUrl) {
      try {
        allowedHost = new URL(configuredWebAppUrl).hostname.toLowerCase();
      } catch {
        // invalid URL format ignored
      }
    }

    let webhookHost: string | undefined;
    if (config.WEBHOOK_URL) {
      try {
        webhookHost = new URL(config.WEBHOOK_URL).hostname.toLowerCase();
      } catch {
        // invalid URL format ignored
      }
    }

    if (
      (allowedHost && domainQuery === allowedHost) ||
      (webhookHost && domainQuery === webhookHost)
    ) {
      return reply.code(200).send({ allowed: true, domain: domainQuery });
    }

    // Check shared multi-instance registry for peer bot domains
    const registeredPeer = domainRegistry.findByDomain(domainQuery);
    if (registeredPeer) {
      return reply.code(200).send({
        allowed: true,
        domain: domainQuery,
        instance: registeredPeer.instance,
      });
    }

    return reply.code(403).send({ allowed: false, domain: domainQuery });
  });

  // Redirect bare subpath (e.g. `/bot1a2b3c4d5e6f?tab=shop`) -> `/bot1a2b3c4d5e6f/?tab=shop`
  // so Vite's relative `./assets/...` URLs always resolve inside the subpath.
  if (basePath) {
    app.get(basePath, { config: { rateLimit: false } }, async (req, reply) => {
      const rawUrl = req.raw.url ?? req.url;
      const queryIdx = rawUrl.indexOf('?');
      const query = queryIdx >= 0 ? rawUrl.slice(queryIdx) : '';
      return reply.code(301).redirect(`${basePath}/${query}`);
    });
  }

  // Pre-render cached SPA index.html with injected `<meta name="rsbot-base-path" ...>`
  // once at server boot for zero per-request filesystem I/O.
  const staticRoot = options?.staticRoot ?? path.resolve(process.cwd(), 'dist/webapp');
  const hasStaticDir = options?.serveStatic !== false && fs.existsSync(staticRoot);
  const indexHtmlPath = path.join(staticRoot, 'index.html');
  const fallbackIndexHtml = injectBasePathMeta(
    '<!DOCTYPE html><html><head></head><body>WebApp building...</body></html>',
    basePath
  );
  let renderedIndexHtml = fallbackIndexHtml;
  if (hasStaticDir && fs.existsSync(indexHtmlPath)) {
    try {
      const rawIndexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
      renderedIndexHtml = injectBasePathMeta(rawIndexHtml, basePath);
    } catch (err) {
      logger.warn({ err, indexHtmlPath }, 'Failed to read dist/webapp/index.html; using fallback');
    }
  }

  // Rebecca Panel Webhook service
  const resolvedRebeccaWebhookService: Pick<RebeccaWebhookService, 'handleWebhook'> | undefined =
    options?.rebeccaWebhookService ??
    (services.panelRegistry && services.translationService
      ? new RebeccaWebhookService({
          panels: services.panelRegistry,
          translationService: services.translationService,
          telegramApi: {
            sendMessage: (chatId, text, sendOpts) => {
              if (!services.botApi) return Promise.resolve(undefined);
              const parseMode =
                sendOpts?.parse_mode === 'HTML' ||
                sendOpts?.parse_mode === 'MarkdownV2' ||
                sendOpts?.parse_mode === 'Markdown'
                  ? sendOpts.parse_mode
                  : undefined;
              return services.botApi.sendMessage(chatId, text, {
                ...(parseMode ? { parse_mode: parseMode } : {}),
                ...(sendOpts?.reply_markup ? { reply_markup: sendOpts.reply_markup } : {}),
              });
            },
          },
          walletService: services.walletService,
          pricingService: services.pricingService,
          configReconciliationService: services.configReconciliationService,
          secret: config.REBECCA_WEBHOOK_SECRET,
        })
      : undefined);

  // Scoped Application Routes & Static Assets (mounted at root `/` or under `APP_BASE_PATH`)
  await app.register(
    async (scoped) => {
      // Health check / readiness endpoint on webapp port
      scoped.get('/api/health', { config: { rateLimit: false } }, async (_req, reply) => {
        const appVersion = getAppVersionInfo();
        const shouldProbeDb =
          typeof options?.probeDatabase === 'function' ||
          isDatabaseInitialized() ||
          !process.env.VITEST;

        if (shouldProbeDb) {
          const probe = await runCachedHealthDbProbe();
          if (probe.ok) {
            return reply.send({
              status: 'ok',
              component: 'webapp',
              database: 'ok',
              dbLatencyMs: probe.dbLatencyMs,
              version: appVersion.displayVersion,
              channel: appVersion.channel,
            });
          }
          return reply.code(503).send({
            status: 'degraded',
            component: 'webapp',
            database: 'unavailable',
            version: appVersion.displayVersion,
            channel: appVersion.channel,
          });
        }

        return reply.send({
          status: 'ok',
          component: 'webapp',
          version: appVersion.displayVersion,
          channel: appVersion.channel,
        });
      });

      // Rebecca Panel Webhook mounted directly on Fastify so panel webhooks
      // work behind Caddy / Rebecca proxy in both polling and webhook modes.
      scoped.post(
        scopedRebeccaWebhookPath,
        {
          bodyLimit: REBECCA_WEBHOOK_MAX_BYTES,
          config: {
            rateLimit: {
              max: 120,
              timeWindow: '1 minute',
            },
          },
        },
        async (request, reply) => {
          if (!resolvedRebeccaWebhookService) {
            return reply.code(503).send({ error: 'Rebecca webhook service unavailable' });
          }
          let payload: unknown = request.body;
          if (typeof payload === 'string') {
            try {
              payload = JSON.parse(payload);
            } catch {
              return reply.code(400).send({ error: 'Invalid JSON payload' });
            }
          }
          const result = await resolvedRebeccaWebhookService.handleWebhook(
            payload as RebeccaWebhookPayload | RebeccaWebhookPayload[],
            request.headers['x-webhook-secret']
          );
          return reply.code(result.statusCode).send(result);
        }
      );

      scoped.route({
        method: ['GET', 'PUT', 'PATCH', 'DELETE'],
        url: scopedRebeccaWebhookPath,
        handler: async (_request, reply) => {
          return reply.code(405).send({ error: 'Method Not Allowed' });
        },
      });

      // REST API Routes
      const hasTranslationService =
        Boolean(services.translationService) &&
        typeof services.translationService?.getSetting === 'function';
      const resolvedForcedJoinService =
        services.forcedJoinService ??
        (hasTranslationService
          ? new ForcedJoinService({
              translationService: services.translationService,
              getAdapter: () =>
                services.botApi
                  ? {
                      getChatMember: (chatId, userId) =>
                        services.botApi!.getChatMember(chatId, userId),
                      getMe: () => services.botApi!.getMe(),
                      getChat: (chatId) => services.botApi!.getChat(chatId),
                    }
                  : undefined,
              isAdmin: (telegramId) =>
                Boolean(services.adminService?.isAdmin?.(telegramId)) ||
                Boolean(services.adminIds?.includes(telegramId)),
            })
          : undefined);

      const resolvedPaymentService =
        services.paymentService ??
        (hasTranslationService
          ? new PaymentService(services.translationService, services.walletService)
          : undefined);
      const automatedPaymentBaseService =
        services.paymentService && typeof services.paymentService.registerProvider === 'function'
          ? services.paymentService
          : hasTranslationService
            ? new PaymentService(services.translationService, services.walletService)
            : undefined;

      registerAuthRoutes(scoped, {
        botToken: config.BOT_TOKEN,
        botUsername: services.botUsername,
        adminService: services.adminService,
        adminIds: services.adminIds,
        userService: services.userService,
        walletService: services.walletService,
        referralService: services.referralService,
        forcedJoinService: resolvedForcedJoinService,
        supportUrl: services.supportUrl ?? config.SUPPORT_URL,
        translationService: services.translationService,
        // `secure: true` cookies are rejected by browsers over plain HTTP, which
        // broke session login on local dev. Only require Secure in production.
        secureCookies: config.NODE_ENV === 'production',
        cookiePath: getCookiePath(basePath),
        basePath,
      });

      registerAdminRoutes(scoped, {
        walletService: services.walletService,
        userService: services.userService,
        configService: services.configService,
        configTransferService: services.configTransferService,
        pricingService: services.pricingService,
        paymentService: resolvedPaymentService ?? services.paymentService,
        panelRegistry: services.panelRegistry,
        inventoryService: services.inventoryService,
        catalogDiscountService: services.catalogDiscountService ?? new CatalogDiscountService(),
        purchaseCheckoutService: services.purchaseCheckoutService,
        botToken: config.BOT_TOKEN,
        adminService: services.adminService,
        adminIds: services.adminIds,
        botApi: services.botApi,
        translationService: services.translationService,
        userGroupService: services.userGroupService,
        pendingUsernameGrantService:
          services.pendingUsernameGrantService ??
          (services.panelRegistry
            ? new PendingUsernameGrantService(services.panelRegistry)
            : undefined),
        purchaseGiftService: services.purchaseGiftService,
        referralFraudService: services.referralFraudService,
        reportGroupService: services.reportGroupService,
        backupService: services.backupService,
        tutorialService: services.tutorialService,
        timezone: config.TIMEZONE || process.env.TZ || 'Asia/Tehran',
      });

      registerAdminGroupRoutes(scoped, {
        userGroupService: services.userGroupService,
        adminService: services.adminService,
      });

      const resolvedPricingService =
        services.pricingService ??
        (hasTranslationService ? new PricingService(services.translationService) : undefined);
      const resolvedCategoryService =
        typeof services.packageCategoryService?.listCategories === 'function'
          ? services.packageCategoryService
          : hasTranslationService
            ? new PackageCategoryService(services.translationService)
            : undefined;

      registerAdminPackageRoutes(scoped, {
        pricingService: resolvedPricingService,
        packageCategoryService: resolvedCategoryService,
        translationService: services.translationService,
        panelRegistry: services.panelRegistry,
        inventoryService: services.inventoryService,
        userService: services.userService,
        adminService: services.adminService,
      });

      const resolvedCatalogDiscountService =
        services.catalogDiscountService ?? new CatalogDiscountService();
      const resolvedContactVerificationService =
        services.contactVerificationService ??
        new ContactVerificationService({
          translationService: services.translationService,
          botToken: config.BOT_TOKEN,
        });

      const resolvedAutomatedPaymentService =
        services.automatedPaymentService ??
        (hasTranslationService && automatedPaymentBaseService
          ? new AutomatedPaymentService({
              translationService: services.translationService,
              paymentService: automatedPaymentBaseService,
              walletService: services.walletService,
              userGroupService: services.userGroupService,
              credentialSecret: config.PANEL_CREDENTIALS_KEY ?? config.BOT_TOKEN,
              resolvePublicBaseUrl: () => {
                if (isRebeccaExternalApp && config.WEBAPP_URL) {
                  return config.WEBAPP_URL;
                }
                const webAppCandidate =
                  services.webAppUrl ||
                  services.translationService?.getSetting('webapp_url', '').trim() ||
                  config.WEBAPP_URL;
                if (webAppCandidate) return webAppCandidate;
                if (config.WEBHOOK_URL) {
                  try {
                    return `${new URL(config.WEBHOOK_URL).origin}${basePath}`;
                  } catch {
                    return config.WEBHOOK_URL;
                  }
                }
                return undefined;
              },
            })
          : undefined);

      registerPaymentWebhookRoutes(scoped, {
        automatedPaymentService: resolvedAutomatedPaymentService,
        userService: services.userService,
        translationService: services.translationService,
        adminService: services.adminService,
        adminIds: services.adminIds,
        botApi: services.botApi,
      });

      const resolvedBulkGiftService =
        services.bulkGiftService ??
        (services.panelRegistry ? new BulkGiftService(services.panelRegistry) : undefined);

      registerAdminPaymentRoutes(scoped, {
        automatedPaymentService: resolvedAutomatedPaymentService,
        userService: services.userService,
        adminService: services.adminService,
        adminIds: services.adminIds,
        translationService: services.translationService,
        botApi: services.botApi,
      });

      registerAdminForcedJoinAndGiftRoutes(scoped, {
        forcedJoinService: resolvedForcedJoinService,
        bulkGiftService: resolvedBulkGiftService,
        panelRegistry: services.panelRegistry,
        userService: services.userService,
        adminService: services.adminService,
      });

      const resolvedChannelPostService = services.channelPostService ?? new ChannelPostService();
      const resolvedAnalyticsService = services.analyticsService ?? new AnalyticsService();
      const resolvedCleanupService =
        services.cleanupService ??
        new CleanupService({
          configService: services.configService,
          configReconciliationService: services.configReconciliationService,
          translationService: services.translationService,
          panelRegistry: services.panelRegistry,
          promoService: services.promoService,
          inventoryService: services.inventoryService,
          referralService: services.referralService,
          invalidateUserCache: (telegramId) =>
            services.walletService.invalidateUserCache(telegramId),
        });
      const resolvePublicWebAppUrl = () => {
        if (isRebeccaExternalApp && config.WEBAPP_URL) {
          return config.WEBAPP_URL;
        }
        return (
          services.translationService?.getSetting('webapp_url', '').trim() ||
          services.webAppUrl ||
          config.WEBAPP_URL
        );
      };

      registerAdminBroadcastRoutes(scoped, {
        broadcastService: services.broadcastService,
        adminService: services.adminService,
        botApi: services.botApi,
        resolveWebAppUrl: resolvePublicWebAppUrl,
      });

      registerAdminChannelRoutes(scoped, {
        channelPostService: resolvedChannelPostService,
        forcedJoinService: resolvedForcedJoinService,
        adminService: services.adminService,
        botApi: services.botApi,
        resolveWebAppUrl: resolvePublicWebAppUrl,
      });

      registerAdminAnalyticsRoutes(scoped, {
        analyticsService: resolvedAnalyticsService,
        adminService: services.adminService,
      });

      registerAdminCleanupRoutes(scoped, {
        cleanupService: resolvedCleanupService,
        adminService: services.adminService,
      });

      registerAdminPromoAndDiscountRoutes(scoped, {
        promoService: services.promoService,
        catalogDiscountService: resolvedCatalogDiscountService,
        pricingService: resolvedPricingService,
        packageCategoryService: resolvedCategoryService,
        userService: services.userService,
        adminService: services.adminService,
      });

      registerAdminModulesSummaryRoute(scoped, {
        adminService: services.adminService,
        translationService: services.translationService,
        paymentService: resolvedPaymentService,
        automatedPaymentService: resolvedAutomatedPaymentService,
        forcedJoinService: resolvedForcedJoinService,
        bulkGiftService: resolvedBulkGiftService,
        userGroupService: services.userGroupService,
        broadcastService: services.broadcastService,
        channelPostService: resolvedChannelPostService,
        cleanupService: resolvedCleanupService,
        promoService: services.promoService,
        catalogDiscountService: resolvedCatalogDiscountService,
        purchaseGiftService: services.purchaseGiftService,
        referralFraudService: services.referralFraudService,
        reportGroupService: services.reportGroupService,
        tutorialService: services.tutorialService,
      });

      registerUserRoutes(scoped, {
        userService: services.userService,
        walletService: services.walletService,
        configService: services.configService,
        pricingService: resolvedPricingService,
        packageCategoryService: resolvedCategoryService,
        promoService: services.promoService,
        paymentService: resolvedPaymentService ?? services.paymentService,
        automatedPaymentService: resolvedAutomatedPaymentService,
        translationService: services.translationService,
        botUsername: services.botUsername,
        botApi: services.botApi,
        adminService: services.adminService,
        adminIds: services.adminIds,
        supportUrl: services.supportUrl ?? config.SUPPORT_URL,
        webAppUrl: services.webAppUrl ?? config.WEBAPP_URL,
        luckyWheelService: services.luckyWheelService,
        trialService: services.trialService,
        referralService: services.referralService,
        refundService: services.refundService,
        configTransferService: services.configTransferService,
        panelRegistry: services.panelRegistry,
        inventoryService: services.inventoryService,
        userGroupService: services.userGroupService,
        purchaseGiftService: services.purchaseGiftService,
        reportGroupService: services.reportGroupService,
        tutorialService: services.tutorialService,
        purchaseCheckoutService: services.purchaseCheckoutService,
        catalogDiscountService: resolvedCatalogDiscountService,
        contactVerificationService: resolvedContactVerificationService,
        forcedJoinService: resolvedForcedJoinService,
        basePath,
        sessionSecret,
      });

      registerConnectRedirectRoutes(scoped, { sessionSecret });

      // Static assets served from dist/webapp (with index disabled so our
      // cached meta-injected HTML handler always serves `/` and `/index.html`).
      if (hasStaticDir) {
        await scoped.register(fastifyStatic, {
          root: staticRoot,
          prefix: '/',
          index: false,
          wildcard: false,
          globIgnore: ['server/**', 'index.html'],
          allowedPath: (pathname) => {
            // Prevent accidental leaking of server artifacts or raw un-injected index.html
            return (
              pathname !== '/index.html' &&
              !pathname.startsWith('/server') &&
              !pathname.endsWith('.ts')
            );
          },
          setHeaders: (reply, filePath) => {
            const fileName = path.basename(filePath).toLowerCase();
            if (fileName === 'index.html' || fileName.endsWith('.html')) {
              reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
            } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
              reply.header('Cache-Control', 'public, max-age=31536000, immutable');
            }
          },
        });
      }

      const sendSpaShell = async (_req: FastifyRequest, reply: FastifyReply) => {
        return reply
          .code(200)
          .header('Cache-Control', 'no-cache, no-store, must-revalidate')
          .header('Content-Security-Policy', SPA_CONTENT_SECURITY_POLICY)
          .type('text/html; charset=utf-8')
          .send(renderedIndexHtml);
      };

      scoped.get(
        '/',
        basePath ? { prefixTrailingSlash: 'slash', config: { rateLimit: false } } : {},
        sendSpaShell
      );
      scoped.get('/index.html', sendSpaShell);
    },
    basePath ? { prefix: basePath } : {}
  );

  // SPA fallback for client-side routes within the active basePath
  app.setNotFoundHandler(async (request, reply) => {
    const rawPath = request.url.split('?')[0] ?? '';
    const isInsideBasePath =
      !basePath || rawPath === `${basePath}/` || rawPath.startsWith(`${basePath}/`);
    const scopedPath = stripBasePath(basePath, rawPath);
    if (
      request.method === 'GET' &&
      isInsideBasePath &&
      !scopedPath.startsWith('/api/') &&
      scopedPath !== '/api' &&
      !isStaticAssetPath(scopedPath)
    ) {
      return reply
        .code(200)
        .header('Cache-Control', 'no-cache, no-store, must-revalidate')
        .header('Content-Security-Policy', SPA_CONTENT_SECURITY_POLICY)
        .type('text/html; charset=utf-8')
        .send(renderedIndexHtml);
    }
    return reply.code(404).send({ error: 'Not Found' });
  });

  return app;
}

export async function startWebAppServer(
  config: Config,
  services: BotServices,
  options?: CreateWebAppServerOptions
): Promise<WebAppServerHandle> {
  const server = await createWebAppServer(config, services, options);

  await server.listen({
    port: config.WEBAPP_PORT,
    host: config.WEBAPP_HOST,
  });

  logger.info(
    {
      host: config.WEBAPP_HOST,
      port: config.WEBAPP_PORT,
      basePath: config.APP_BASE_PATH || '/',
      unifiedHttpServer: config.UNIFIED_HTTP_SERVER,
      url: services.webAppUrl || config.WEBAPP_URL,
    },
    'Telegram Mini App Fastify server running'
  );

  let isClosing = false;
  const close = async (): Promise<void> => {
    if (isClosing) return;
    isClosing = true;
    logger.info('Closing Telegram Mini App Fastify server...');
    await server.close();
    logger.info('Telegram Mini App Fastify server closed gracefully');
  };

  return { server, close };
}
