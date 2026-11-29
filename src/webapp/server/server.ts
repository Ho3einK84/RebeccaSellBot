import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyCookie from '@fastify/cookie';
import fastifyJwt from '@fastify/jwt';
import fastifyRateLimit, { type FastifyRateLimitStoreCtor } from '@fastify/rate-limit';
import fastifyCors from '@fastify/cors';
import type { Config } from '../../infra/config.js';
import type { BotServices } from '../../telegram/types.js';
import { DomainRegistryService } from '../../domain/services/DomainRegistryService.js';
import { PackageCategoryService } from '../../domain/services/PackageCategoryService.js';
import { PricingService } from '../../domain/services/PricingService.js';
import { CatalogDiscountService } from '../../domain/services/CatalogDiscountService.js';
import { ContactVerificationService } from '../../domain/services/ContactVerificationService.js';
import { AutomatedPaymentService } from '../../domain/services/AutomatedPaymentService.js';
import { BulkGiftService } from '../../domain/services/BulkGiftService.js';
import { ForcedJoinService } from '../../domain/services/ForcedJoinService.js';
import { PaymentService } from '../../domain/services/PaymentService.js';
import { logger } from '../../infra/logger.js';
import { getAppVersionInfo } from '../../infra/appVersion.js';
import { registerAuthRoutes } from './routes/authRoutes.js';
import { registerAdminRoutes } from './routes/adminRoutes.js';
import { registerAdminGroupRoutes } from './routes/adminGroupRoutes.js';
import { registerAdminForcedJoinAndGiftRoutes } from './routes/adminForcedJoinAndGiftRoutes.js';
import { registerAdminPackageRoutes } from './routes/adminPackageRoutes.js';
import { registerAdminPaymentRoutes } from './routes/adminPaymentRoutes.js';
import { registerPaymentWebhookRoutes } from './routes/paymentWebhookRoutes.js';
import { registerUserRoutes } from './routes/userRoutes.js';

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

  let token: string | undefined = req.cookies?.session;
  if (!token && typeof req.headers?.authorization === 'string') {
    const spaceIdx = req.headers.authorization.indexOf(' ');
    if (spaceIdx > 0 && req.headers.authorization.slice(0, spaceIdx).toLowerCase() === 'bearer') {
      const candidate = req.headers.authorization.slice(spaceIdx + 1).trim();
      if (candidate) {
        token = candidate;
      }
    }
  }

  if (token && req.server.jwt) {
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
      // Fallback to IP on invalid or forged token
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

export interface CreateWebAppServerOptions {
  /** Whether to register @fastify/static for dist/webapp assets. Defaults to true. */
  serveStatic?: boolean;
  /** Optional custom @fastify/rate-limit store constructor (e.g. resettable store in tests). */
  rateLimitStore?: FastifyRateLimitStoreCtor;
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
  if (
    normalized.startsWith('fc') ||
    normalized.startsWith('fd') ||
    normalized.startsWith('fe80:')
  ) {
    return true;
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

  const sessionSecret =
    config.ADMIN_SESSION_SECRET ||
    crypto.createHmac('sha256', config.BOT_TOKEN).update('WebAppSessionSecret').digest('hex');

  await app.register(fastifyCors, resolveCorsOptions(config));

  await app.register(fastifyCookie, {
    secret: sessionSecret,
  });

  await app.register(fastifyJwt, {
    secret: sessionSecret,
  });

  await app.register(fastifyRateLimit, {
    max: 100,
    timeWindow: '1 minute',
    hook: 'preHandler',
    keyGenerator: resolveRateLimitKey,
    ...(options?.rateLimitStore ? { store: options.rateLimitStore } : {}),
  });

  const domainRegistry =
    services.domainRegistryService ?? new DomainRegistryService(config.REGISTRY_DIR);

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

  // Multi-instance mesh reverse proxy dispatcher
  // When Caddy's catch-all reverse proxies traffic to this primary container,
  // transparently stream and dispatch requests intended for peer instances.
  app.addHook('onRequest', async (req, reply) => {
    // Caddy TLS verification endpoint is always handled locally
    const requestPath = req.raw.url?.split('?')[0] ?? '';
    if (requestPath === '/api/caddy-check') {
      return;
    }

    const hostHeader = req.headers.host;
    if (!hostHeader) return;
    const incomingHost = hostHeader.split(':')[0].trim().toLowerCase();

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
        reply.raw.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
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

    reply.raw.on('close', () => {
      if (!reply.raw.writableEnded && !proxyReq.destroyed) {
        proxyReq.destroy();
      }
    });

    req.raw.pipe(proxyReq);
  });

  // Health check endpoint on webapp port
  app.get('/api/health', async (_req, reply) => {
    const appVersion = getAppVersionInfo();
    return reply.send({
      status: 'ok',
      component: 'webapp',
      version: appVersion.displayVersion,
      channel: appVersion.channel,
    });
  });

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

  // REST API Routes
  registerAuthRoutes(app, {
    botToken: config.BOT_TOKEN,
    botUsername: services.botUsername,
    adminService: services.adminService,
    userService: services.userService,
    walletService: services.walletService,
    referralService: services.referralService,
    translationService: services.translationService,
    // `secure: true` cookies are rejected by browsers over plain HTTP, which
    // broke session login on local dev. Only require Secure in production.
    secureCookies: config.NODE_ENV === 'production',
  });

  registerAdminRoutes(app, {
    walletService: services.walletService,
    userService: services.userService,
    configService: services.configService,
    pricingService: services.pricingService,
    paymentService: services.paymentService,
    panelRegistry: services.panelRegistry,
    inventoryService: services.inventoryService,
    botToken: config.BOT_TOKEN,
    adminService: services.adminService,
    adminIds: services.adminIds,
    botApi: services.botApi,
    translationService: services.translationService,
    userGroupService: services.userGroupService,
  });

  registerAdminGroupRoutes(app, {
    userGroupService: services.userGroupService,
    adminService: services.adminService,
  });

  const hasTranslationService =
    Boolean(services.translationService) &&
    typeof services.translationService?.getSetting === 'function';
  const resolvedPricingService =
    services.pricingService ??
    (hasTranslationService ? new PricingService(services.translationService) : undefined);
  const resolvedCategoryService =
    typeof services.packageCategoryService?.listCategories === 'function'
      ? services.packageCategoryService
      : hasTranslationService
        ? new PackageCategoryService(services.translationService)
        : undefined;

  registerAdminPackageRoutes(app, {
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

  const resolvedPaymentService =
    services.paymentService && typeof services.paymentService.registerProvider === 'function'
      ? services.paymentService
      : hasTranslationService
        ? new PaymentService(services.translationService, services.walletService)
        : undefined;

  const resolvedAutomatedPaymentService =
    services.automatedPaymentService ??
    (hasTranslationService && resolvedPaymentService
      ? new AutomatedPaymentService({
          translationService: services.translationService,
          paymentService: resolvedPaymentService,
          walletService: services.walletService,
          userGroupService: services.userGroupService,
          credentialSecret: config.PANEL_CREDENTIALS_KEY ?? config.BOT_TOKEN,
          resolvePublicBaseUrl: () =>
            services.webAppUrl ||
            services.translationService?.getSetting('webapp_url', '').trim() ||
            config.WEBAPP_URL ||
            config.WEBHOOK_URL,
        })
      : undefined);

  registerPaymentWebhookRoutes(app, {
    automatedPaymentService: resolvedAutomatedPaymentService,
    userService: services.userService,
    translationService: services.translationService,
    adminService: services.adminService,
    adminIds: services.adminIds,
    botApi: services.botApi,
  });

  const resolvedForcedJoinService =
    services.forcedJoinService ??
    (hasTranslationService
      ? new ForcedJoinService({
          translationService: services.translationService,
          getAdapter: () =>
            services.botApi
              ? {
                  getChatMember: (chatId, userId) => services.botApi!.getChatMember(chatId, userId),
                  getMe: () => services.botApi!.getMe(),
                  getChat: (chatId) => services.botApi!.getChat(chatId),
                }
              : undefined,
          isAdmin: (telegramId) =>
            Boolean(services.adminService?.isAdmin?.(telegramId)) ||
            Boolean(services.adminIds?.includes(telegramId)),
        })
      : undefined);

  const resolvedBulkGiftService =
    services.bulkGiftService ??
    (services.panelRegistry ? new BulkGiftService(services.panelRegistry) : undefined);

  registerAdminPaymentRoutes(app, {
    automatedPaymentService: resolvedAutomatedPaymentService,
    userService: services.userService,
    adminService: services.adminService,
    adminIds: services.adminIds,
    translationService: services.translationService,
    botApi: services.botApi,
  });

  registerAdminForcedJoinAndGiftRoutes(app, {
    forcedJoinService: resolvedForcedJoinService,
    bulkGiftService: resolvedBulkGiftService,
    panelRegistry: services.panelRegistry,
    userService: services.userService,
    adminService: services.adminService,
  });

  registerUserRoutes(app, {
    userService: services.userService,
    walletService: services.walletService,
    configService: services.configService,
    pricingService: resolvedPricingService,
    packageCategoryService: resolvedCategoryService,
    promoService: services.promoService,
    paymentService: services.paymentService,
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
    purchaseCheckoutService: services.purchaseCheckoutService,
    catalogDiscountService: resolvedCatalogDiscountService,
    contactVerificationService: resolvedContactVerificationService,
    forcedJoinService: resolvedForcedJoinService,
  });

  // Static files & SPA fallback
  const staticRoot = path.resolve(process.cwd(), 'dist/webapp');
  if (options?.serveStatic !== false && fs.existsSync(staticRoot)) {
    await app.register(fastifyStatic, {
      root: staticRoot,
      prefix: '/',
      wildcard: false,
      allowedPath: (pathname) => {
        // Prevent accidental leaking of server artifacts
        return !pathname.startsWith('/server') && !pathname.endsWith('.ts');
      },
    });

    app.setNotFoundHandler(async (request, reply) => {
      if (request.method === 'GET' && !request.url.startsWith('/api/')) {
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({ error: 'Not Found' });
    });
  } else {
    // If static files have not been built yet (e.g. testing)
    app.setNotFoundHandler(async (request, reply) => {
      if (request.method === 'GET' && !request.url.startsWith('/api/')) {
        return reply
          .code(200)
          .type('text/html')
          .send('<!DOCTYPE html><html><body>WebApp building...</body></html>');
      }
      return reply.code(404).send({ error: 'Not Found' });
    });
  }

  return app;
}

export async function startWebAppServer(
  config: Config,
  services: BotServices
): Promise<WebAppServerHandle> {
  const server = await createWebAppServer(config, services);

  await server.listen({
    port: config.WEBAPP_PORT,
    host: config.WEBAPP_HOST,
  });

  logger.info(
    {
      host: config.WEBAPP_HOST,
      port: config.WEBAPP_PORT,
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
