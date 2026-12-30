import { loadConfig } from './infra/config.js';
import { getAppVersionInfo } from './infra/appVersion.js';
import { initLogger, logger } from './infra/logger.js';
import { initDatabase, closeDatabase, getPool } from './infra/db.js';
import { metrics } from './infra/metrics.js';
import { autoMigrate } from './infra/migrate.js';
import { ExchangeRateClient } from './infra/ExchangeRateClient.js';
import { RebeccaPanelRegistry } from './domain/services/RebeccaPanelRegistry.js';
import { PurchaseCheckoutService } from './domain/services/PurchaseCheckoutService.js';
import { TranslationService } from './domain/services/TranslationService.js';
import { WalletService } from './domain/services/WalletService.js';
import { ConfigService } from './domain/services/ConfigService.js';
import { PricingService } from './domain/services/PricingService.js';
import { PromoService } from './domain/services/PromoService.js';
import { ReferralService } from './domain/services/ReferralService.js';
import { TrialService } from './domain/services/TrialService.js';
import { UserService } from './domain/services/UserService.js';
import { AdminService } from './domain/services/AdminService.js';
import { RefundService } from './domain/services/RefundService.js';
import { ConfigTransferService } from './domain/services/ConfigTransferService.js';
import { ConfigReconciliationService } from './domain/services/ConfigReconciliationService.js';
import { BroadcastService } from './domain/services/BroadcastService.js';
import { PackageCategoryService } from './domain/services/PackageCategoryService.js';
import { PaymentService } from './domain/services/PaymentService.js';
import { AutomatedPaymentService } from './domain/services/AutomatedPaymentService.js';
import { BackupService } from './domain/services/BackupService.js';
import { AdminAlertService } from './domain/services/AdminAlertService.js';
import { LuckyWheelService } from './domain/services/LuckyWheelService.js';
import { CatalogDiscountService } from './domain/services/CatalogDiscountService.js';
import { ContactVerificationService } from './domain/services/ContactVerificationService.js';
import { ForcedJoinService } from './domain/services/ForcedJoinService.js';
import { BulkGiftService } from './domain/services/BulkGiftService.js';
import { ScheduledMessageDeletionService } from './domain/services/ScheduledMessageDeletionService.js';
import { UserGroupService } from './domain/services/UserGroupService.js';
import { PurchaseGiftService } from './domain/services/PurchaseGiftService.js';
import { ReferralFraudService } from './domain/services/ReferralFraudService.js';
import { ReportGroupService } from './domain/services/ReportGroupService.js';
import { TutorialService } from './domain/services/TutorialService.js';
import { InventoryService } from './domain/services/InventoryService.js';
import { PendingUsernameGrantService } from './domain/services/PendingUsernameGrantService.js';
import { ChannelPostService } from './domain/services/ChannelPostService.js';
import { AnalyticsService } from './domain/services/AnalyticsService.js';
import { CleanupService } from './domain/services/CleanupService.js';
import {
  flushFunnelEvents,
  stopFunnelTelemetryFlusher,
} from './domain/services/FunnelTelemetry.js';
import { DomainRegistryService } from './domain/services/DomainRegistryService.js';
import {
  normalizeDomainInput,
  verifyDomainSslAndReachability,
} from './domain/services/domainVerification.js';
import {
  createFastifyTelegramWebhookHandler,
  initializeBot,
  setupBot,
  startBot,
  startWebhookServer,
  registerWebhook,
  type PollingRunnerHandle,
  type WebhookServerHandle,
} from './telegram/bot.js';
import { syncAdminBotCommands } from './telegram/admin/adminCommands.js';
import { InputFile, InlineKeyboard } from 'grammy';
import type { BotServices } from './telegram/types.js';
import { startWebAppServer, type WebAppServerHandle } from './webapp/server/server.js';
import type http from 'node:http';
import { RebeccaWebhookService } from './domain/services/RebeccaWebhookService.js';
import {
  getHealthSnapshot,
  markHealthFailed,
  markHealthReady,
  markHealthStopping,
  setHealthPhase,
  startHealthCheckServer,
  stopHealthCheckServer,
  registerHealthCheckFallbackHandler,
} from './infra/healthcheck.js';
import { startNotifierCron, stopNotifierCron } from './jobs/notifier.js';
import {
  registerManualReviewAlertHook,
  startReconciliationCron,
  stopReconciliationCron,
} from './jobs/reconciler.js';
import { startTrialCleanupCron, stopTrialCleanupCron } from './jobs/trialCleanup.js';
import { startAutoRenewalCron, stopAutoRenewalCron } from './jobs/autoRenewal.js';
import { startBroadcastWorker, stopBroadcastWorker } from './jobs/broadcast.js';
import { startChannelPostsWorker, stopChannelPostsWorker } from './jobs/channelPosts.js';
import { startBulkGiftWorker, stopBulkGiftWorker } from './jobs/bulkGift.js';
import { startBackupCron, stopBackupCron } from './jobs/backup.js';
import { startFirstUseNudgeJob, stopFirstUseNudgeJob } from './jobs/firstUseNudge.js';
import {
  startExpiredConfigCleanupJob,
  stopExpiredConfigCleanupJob,
} from './jobs/expiredConfigCleanup.js';
import {
  startForAppFallbackNudgeJob,
  stopForAppFallbackNudgeJob,
} from './jobs/forappFallbackNudge.js';
import {
  startScheduledMessageDeletionJob,
  stopScheduledMessageDeletionJob,
} from './jobs/scheduledMessageDeletion.js';
import { startDataPruningWorker, stopDataPruningWorker } from './jobs/dataPruning.js';
import { startDailyReportCron, stopDailyReportCron } from './jobs/dailyReport.js';
import { jobRunner } from './jobs/workerRuntime.js';
import { waitForDetachedTelegramTasks } from './telegram/detachedTasks.js';

const WORKER_SHUTDOWN_TIMEOUT_MS = 30_000;
const REBECCA_WEBHOOK_MAX_BYTES = 1024 * 1024;
let activeWebhookHandle: WebhookServerHandle | null = null;
let activeWebAppHandle: WebAppServerHandle | null = null;
let activeRunnerHandle: PollingRunnerHandle | null = null;
let activeBot: ReturnType<typeof setupBot> | null = null;
let activeTranslationService: TranslationService | null = null;
let shuttingDown = false;

export interface RebeccaWebhookTarget {
  handleWebhook(
    payload: unknown,
    secretHeader: string | string[] | undefined
  ): Promise<{ statusCode: number }>;
}

export interface StartupWebAppState {
  webAppUrl: string | undefined;
  shouldRegisterMesh: boolean;
}

/** Resolve startup WebApp URL and whether the instance belongs in the mesh registry. */
export function resolveStartupWebAppState(
  envWebAppUrl: string | undefined,
  storedWebAppEnabled: boolean,
  storedWebAppUrl: string
): StartupWebAppState {
  const normalizedEnvUrl = envWebAppUrl?.trim();
  const normalizedStoredUrl = storedWebAppUrl.trim();
  if (normalizedEnvUrl) {
    return { webAppUrl: normalizedEnvUrl, shouldRegisterMesh: true };
  }
  if (storedWebAppEnabled && normalizedStoredUrl) {
    return { webAppUrl: normalizedStoredUrl, shouldRegisterMesh: true };
  }
  return { webAppUrl: undefined, shouldRegisterMesh: false };
}

/**
 * Create the HTTP fallback handler for Rebecca panel webhook notifications.
 * Enforces exact path matching, POST method, 1 MiB UTF-8 byte ceiling, and
 * separates JSON parse errors (400) from downstream service errors (500).
 */
export function createRebeccaWebhookRequestHandler(
  rebeccaWebhookService: RebeccaWebhookTarget,
  webhookPath?: string
): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean> {
  const targetPath = (webhookPath || '/api/rebecca-webhook').replace(/\/+$/, '') || '/';

  return async (req, res) => {
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?')[0].replace(/\/+$/, '') || '/';

    // Exact match only: a suffix match would let `/evil/api/rebecca-webhook`
    // reach the event processor (user DMs + reconciliation scan = spam/DoS).
    if (pathname !== targetPath) {
      return false;
    }

    if (req.method !== 'POST') {
      if (!res.headersSent) {
        res.writeHead(405, { 'Content-Type': 'text/plain' });
        res.end('Method Not Allowed');
      }
      return true;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for await (const chunk of req) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
        totalBytes += buf.byteLength;
        if (totalBytes > REBECCA_WEBHOOK_MAX_BYTES) {
          if (!res.headersSent) {
            res.writeHead(413, { 'Content-Type': 'text/plain', Connection: 'close' });
            res.end('Payload Too Large', () => {
              req.destroy();
            });
          } else {
            req.destroy();
          }
          return true;
        }
        chunks.push(buf);
      }
    } catch {
      if (!res.headersSent) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid request body' }));
      }
      return true;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      if (!res.headersSent) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
      }
      return true;
    }

    try {
      const secretHeader = req.headers['x-webhook-secret'];
      const result = await rebeccaWebhookService.handleWebhook(parsed, secretHeader);
      if (!res.headersSent) {
        res.writeHead(result.statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      }
    } catch (err) {
      logger.error({ err }, 'Unhandled error while processing Rebecca webhook');
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Internal Server Error' }));
      }
    }
    return true;
  };
}

export interface DynamicWebAppDeps {
  startServer: () => Promise<WebAppServerHandle>;
  persistEnabledState: (url: string) => Promise<void>;
  registerDomain: () => void;
  unregisterDomain: () => void;
  getRuntimeUrl: () => string | undefined;
  setRuntimeUrl: (url: string | undefined) => void;
  getExistingHandle: () => WebAppServerHandle | null;
  setHandle: (handle: WebAppServerHandle | null) => void;
  probeSsl: (url: string, timeoutMs: number) => Promise<{ ok: boolean }>;
}

/**
 * Start the WebApp server before mutating mesh registry or persisted settings,
 * rolling back runtime/server/mesh state if any activation step fails.
 */
export async function activateDynamicWebApp(
  normalizedUrl: string,
  deps: DynamicWebAppDeps
): Promise<{ success: true; sslActive: boolean; normalizedUrl: string }> {
  const previousUrl = deps.getRuntimeUrl();
  const hadExistingHandle = deps.getExistingHandle() !== null;
  let startedHandle: WebAppServerHandle | null = null;
  let domainRegistered = false;

  const rollback = async () => {
    if (domainRegistered) {
      try {
        deps.unregisterDomain();
      } catch {
        // best-effort rollback
      }
    }
    deps.setRuntimeUrl(previousUrl);
    if (startedHandle) {
      deps.setHandle(null);
      await startedHandle.close().catch(() => {});
    }
  };

  if (!hadExistingHandle) {
    startedHandle = await deps.startServer();
    deps.setHandle(startedHandle);
  }

  try {
    deps.setRuntimeUrl(normalizedUrl);
    deps.registerDomain();
    domainRegistered = true;
    await deps.persistEnabledState(normalizedUrl);
  } catch (err) {
    await rollback();
    throw err;
  }

  let sslActive: boolean;
  try {
    const probeRes = await deps.probeSsl(normalizedUrl, 10000);
    sslActive = probeRes.ok;
  } catch {
    sslActive = false;
  }

  return { success: true, sslActive, normalizedUrl };
}

function stopScheduledWorkers(): void {
  stopReconciliationCron();
  stopNotifierCron();
  stopTrialCleanupCron();
  stopAutoRenewalCron();
  stopBroadcastWorker();
  stopChannelPostsWorker();
  stopBulkGiftWorker();
  stopBackupCron();
  stopFirstUseNudgeJob();
  stopExpiredConfigCleanupJob();
  stopForAppFallbackNudgeJob();
  stopScheduledMessageDeletionJob();
  stopDataPruningWorker();
  stopDailyReportCron();
  stopFunnelTelemetryFlusher();
}

async function drainWorkers(): Promise<void> {
  const [jobsDrained, detachedDrained] = await Promise.all([
    jobRunner.waitForIdle(WORKER_SHUTDOWN_TIMEOUT_MS),
    waitForDetachedTelegramTasks(Math.min(WORKER_SHUTDOWN_TIMEOUT_MS, 10_000)),
  ]);
  if (!jobsDrained) {
    logger.warn(
      { activeJobs: jobRunner.activeJobNames(), timeoutMs: WORKER_SHUTDOWN_TIMEOUT_MS },
      'Timed out waiting for background workers during shutdown'
    );
  }
  if (!detachedDrained) {
    logger.warn('Timed out waiting for detached Telegram background tasks during shutdown');
  }
}

async function shutdown(
  signal: string,
  options: { exitCode?: number; preserveFailedHealth?: boolean } = {}
): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (!options.preserveFailedHealth) {
    markHealthStopping();
  }
  logger.info({ signal }, 'Shutting down gracefully...');
  let exitCode = options.exitCode ?? 0;
  stopScheduledWorkers();
  jobRunner.abortAll();

  if (activeWebAppHandle) {
    await activeWebAppHandle.close().catch((err) => {
      exitCode = 1;
      logger.error({ err }, 'Failed to close Web App server during shutdown');
    });
    activeWebAppHandle = null;
  }

  if (activeWebhookHandle) {
    await activeWebhookHandle.close().catch((err) => {
      exitCode = 1;
      logger.error({ err }, 'Failed to close webhook server during shutdown');
    });
    activeWebhookHandle = null;
  }

  if (activeRunnerHandle?.isRunning()) {
    await activeRunnerHandle.stop().catch((err) => {
      exitCode = 1;
      logger.error({ err }, 'Failed to stop Telegram polling runner during shutdown');
    });
    activeRunnerHandle = null;
  } else if (activeBot?.isRunning()) {
    await activeBot.stop().catch((err) => {
      exitCode = 1;
      logger.error({ err }, 'Failed to stop Telegram polling during shutdown');
    });
  }
  await drainWorkers().catch((err) => {
    exitCode = 1;
    logger.error({ err }, 'Failed to drain background workers during shutdown');
  });
  if (activeTranslationService) {
    await activeTranslationService.stopAutoRefresh().catch((err) => {
      logger.warn({ err }, 'Failed to stop translation cache auto-refresh during shutdown');
    });
    activeTranslationService = null;
  }
  await flushFunnelEvents().catch(() => undefined);
  await stopHealthCheckServer().catch((err) => {
    exitCode = 1;
    logger.error({ err }, 'Failed to close health check server during shutdown');
  });
  await closeDatabase().catch((err) => {
    exitCode = 1;
    logger.error({ err }, 'Failed to close database during shutdown');
  });
  process.exit(exitCode);
}

async function main() {
  initLogger();
  const appVersion = getAppVersionInfo();
  logger.info(
    {
      version: appVersion.displayVersion,
      fullVersion: appVersion.fullVersion,
      channel: appVersion.channel,
      branch: appVersion.branch,
      commit: appVersion.commit,
    },
    'Starting RebeccaSellBot...'
  );

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  const config = loadConfig();
  if (!config.UNIFIED_HTTP_SERVER) {
    const healthCheckHost =
      config.BOT_DELIVERY_MODE === 'webhook' && config.WEBHOOK_PORT === config.HEALTH_CHECK_PORT
        ? config.WEBHOOK_HOST
        : '127.0.0.1';
    await startHealthCheckServer(config.HEALTH_CHECK_PORT, healthCheckHost);
  }

  setHealthPhase('database_migrations');
  const { db } = initDatabase(config.DATABASE_URL, config.DATABASE_POOL_SIZE);
  await autoMigrate(db);

  setHealthPhase('services_initialization');
  const translationService = new TranslationService({ defaultLocale: config.DEFAULT_LOCALE });
  activeTranslationService = translationService;
  await translationService.ensureDefaultSettings();
  await translationService.startAutoRefresh();
  if (!config.PANEL_CREDENTIALS_KEY) {
    logger.warn(
      'PANEL_CREDENTIALS_KEY is unset; the bot token is being used as a legacy credential key fallback'
    );
  }
  const panelRegistry = new RebeccaPanelRegistry(
    {
      ...(config.REBECCA_API_URL ? { baseUrl: config.REBECCA_API_URL } : {}),
      ...(config.REBECCA_API_KEY ? { apiKey: config.REBECCA_API_KEY } : {}),
      ...(config.REBECCA_ADMIN_USERNAME ? { adminUsername: config.REBECCA_ADMIN_USERNAME } : {}),
      ...(config.REBECCA_ADMIN_PASSWORD ? { adminPassword: config.REBECCA_ADMIN_PASSWORD } : {}),
      serviceId: config.REBECCA_SERVICE_ID,
      allowLocalLoopback: config.ALLOW_LOCAL_REBECCA_API,
    },
    config.PANEL_CREDENTIALS_KEY ?? config.BOT_TOKEN
  );
  await panelRegistry.initialize(translationService);

  const inventoryService = new InventoryService(translationService);
  const userGroupService = new UserGroupService();
  const referralService = new ReferralService(translationService, userGroupService);
  const promoService = new PromoService(userGroupService);
  const walletService = new WalletService(
    panelRegistry,
    translationService,
    referralService,
    promoService,
    userGroupService,
    inventoryService
  );
  const pendingUsernameGrantService = new PendingUsernameGrantService(panelRegistry);
  walletService.setPendingUsernameGrantService(pendingUsernameGrantService);
  const purchaseGiftService = new PurchaseGiftService(panelRegistry);
  purchaseGiftService.registerInvalidationHook((telegramId) =>
    walletService.invalidateUserCache(telegramId)
  );
  const referralFraudService = new ReferralFraudService(translationService);
  referralFraudService.registerInvalidationHook((telegramId) =>
    walletService.invalidateUserCache(telegramId)
  );
  const reportGroupService = new ReportGroupService(translationService);
  const tutorialService = new TutorialService(translationService);
  walletService.setReferralFraudService(referralFraudService);
  referralService.setReferralFraudService(referralFraudService);
  userGroupService.registerInvalidationHook((telegramId) =>
    walletService.invalidateUserCache(telegramId)
  );
  referralService.registerInvalidationHook((telegramId) =>
    walletService.invalidateUserCache(telegramId)
  );
  promoService.registerInvalidationHook((telegramId) =>
    walletService.invalidateUserCache(telegramId)
  );
  const configService = new ConfigService(panelRegistry, translationService);
  configService.registerInvalidationHook((telegramId) =>
    walletService.invalidateUserCache(telegramId)
  );
  const exchangeRateClient = new ExchangeRateClient();
  const pricingService = new PricingService(translationService, exchangeRateClient);
  const purchaseCheckoutService = new PurchaseCheckoutService(panelRegistry, inventoryService);
  const trialService = new TrialService(panelRegistry, translationService, inventoryService);
  trialService.registerInvalidationHook((telegramId) =>
    walletService.invalidateUserCache(telegramId)
  );
  const userService = new UserService();
  userService.registerInvalidationHook((telegramId) =>
    walletService.invalidateUserCache(telegramId)
  );
  walletService.registerAccessCacheInvalidationHook((telegramId) =>
    userService.invalidateAccessCache(telegramId)
  );
  const adminService = new AdminService();
  await adminService.initialize(config.ADMIN_IDS);
  const refundService = new RefundService(panelRegistry, translationService, inventoryService);
  refundService.registerInvalidationHook((telegramId) =>
    walletService.invalidateUserCache(telegramId)
  );
  const configTransferService = new ConfigTransferService(panelRegistry);
  configTransferService.registerInvalidationHook((telegramId) =>
    walletService.invalidateUserCache(telegramId)
  );
  const configReconciliationService = new ConfigReconciliationService(panelRegistry);
  configReconciliationService.registerInvalidationHook((telegramId) =>
    walletService.invalidateUserCache(telegramId)
  );
  const broadcastService = new BroadcastService();
  const channelPostService = new ChannelPostService();
  const analyticsService = new AnalyticsService();
  const cleanupService = new CleanupService({
    configService,
    configReconciliationService,
    translationService,
    panelRegistry,
    promoService,
    inventoryService,
    referralService,
    invalidateUserCache: (telegramId) => walletService.invalidateUserCache(telegramId),
  });
  const packageCategoryService = new PackageCategoryService(translationService);
  const paymentService = new PaymentService(translationService, walletService);
  // Hydrate today's card daily-cap usage from PostgreSQL immediately on startup so
  // daily caps survive container restarts even before the first async top-up query.
  await paymentService.getTodayCardUsageMap().catch((err) => {
    logger.warn({ err }, 'Startup card daily-usage hydration failed; will hydrate on demand');
  });
  let currentWebAppUrl: string | undefined;
  const automatedPaymentService = new AutomatedPaymentService({
    translationService,
    paymentService,
    walletService,
    userGroupService,
    exchangeRateClient,
    credentialSecret: config.PANEL_CREDENTIALS_KEY ?? config.BOT_TOKEN,
    resolvePublicBaseUrl: () => {
      if (config.EXTERNAL_APP_MODE === 'rebecca' && config.WEBAPP_URL) {
        return config.WEBAPP_URL;
      }
      const webAppCandidate =
        currentWebAppUrl ||
        translationService.getSetting('webapp_url', '').trim() ||
        config.WEBAPP_URL;
      if (webAppCandidate) return webAppCandidate;
      if (config.WEBHOOK_URL) {
        try {
          return `${new URL(config.WEBHOOK_URL).origin}${config.APP_BASE_PATH}`;
        } catch {
          return config.WEBHOOK_URL;
        }
      }
      return undefined;
    },
  });
  const backupService = new BackupService(translationService, {
    databaseUrl: config.DATABASE_URL,
    instanceName: config.INSTANCE_NAME,
    createDocumentInput: (filePath, fileName) => new InputFile(filePath, fileName),
  });
  const luckyWheelService = new LuckyWheelService(translationService, userGroupService);
  luckyWheelService.registerInvalidationHook((telegramId) =>
    walletService.invalidateUserCache(telegramId)
  );
  const catalogDiscountService = new CatalogDiscountService();
  const contactVerificationService = new ContactVerificationService({
    translationService,
    botToken: config.BOT_TOKEN,
  });
  const bulkGiftService = new BulkGiftService(panelRegistry);
  bulkGiftService.registerInvalidationHook((telegramId) =>
    walletService.invalidateUserCache(telegramId)
  );
  const scheduledMessageDeletionService = new ScheduledMessageDeletionService();
  const botApiRef: { current?: BotServices['botApi'] } = {};
  const forcedJoinService = new ForcedJoinService({
    translationService,
    isAdmin: (telegramId) => adminService.isAdmin(telegramId),
    getAdapter: () =>
      botApiRef.current
        ? {
            getChatMember: (chatId, userId) => botApiRef.current!.getChatMember(chatId, userId),
            getMe: () => botApiRef.current!.getMe(),
            getChat: async (chatId) => {
              const chat = await botApiRef.current!.getChat(chatId);
              return {
                id: chat.id,
                title: 'title' in chat ? chat.title : undefined,
                username: 'username' in chat ? chat.username : undefined,
                invite_link: 'invite_link' in chat ? chat.invite_link : undefined,
              };
            },
          }
        : undefined,
  });

  const isExternalAppManaged = config.EXTERNAL_APP_MODE === 'rebecca';
  const meshRegistryEnabled = !isExternalAppManaged;
  const domainRegistryService = new DomainRegistryService(config.REGISTRY_DIR, undefined, {
    enabled: meshRegistryEnabled,
  });

  const storedWebAppEnabled = translationService.getSettingBool('webapp_enabled', false);
  const storedWebAppUrl = translationService.getSetting('webapp_url').trim();
  const startupWebApp = resolveStartupWebAppState(
    config.WEBAPP_URL,
    storedWebAppEnabled,
    storedWebAppUrl
  );

  currentWebAppUrl = startupWebApp.webAppUrl;
  const rebeccaWebhookServiceRef: { current: RebeccaWebhookService | undefined } = {
    current: undefined,
  };

  // On startup, register any active WebApp domain (whether from .env or DB) in the shared mesh registry
  // Skip Caddy multi-instance mesh registration when hosted as a Rebecca External App.
  if (meshRegistryEnabled && startupWebApp.shouldRegisterMesh && currentWebAppUrl) {
    try {
      const parsed = new URL(currentWebAppUrl);
      domainRegistryService.register({
        instance: config.INSTANCE_NAME,
        domain: parsed.hostname,
        url: currentWebAppUrl,
        target:
          config.WEBAPP_TARGET_URL || `http://${config.INSTANCE_NAME}_bot:${config.WEBAPP_PORT}`,
        hostPort: config.WEBAPP_HOST_PORT,
      });
    } catch {
      // ignore invalid URL format on boot
    }
  }

  const enableWebApp = async (
    inputUrl: string
  ): Promise<{ success: boolean; error?: string; sslActive?: boolean; normalizedUrl?: string }> => {
    if (isExternalAppManaged) {
      return {
        success: false,
        error: 'Mini App domain is managed by Rebecca External App configuration (WEBAPP_URL)',
      };
    }

    const normalized = normalizeDomainInput(inputUrl, { preserveBasePath: true });
    if (!normalized.valid) {
      return { success: false, error: normalized.error || 'Invalid domain or URL format' };
    }

    try {
      return await activateDynamicWebApp(normalized.url, {
        startServer: () =>
          startWebAppServer(config, services, {
            ...(rebeccaWebhookServiceRef.current
              ? { rebeccaWebhookService: rebeccaWebhookServiceRef.current }
              : {}),
            ...(config.UNIFIED_HTTP_SERVER ? { healthSnapshotProvider: getHealthSnapshot } : {}),
          }),
        persistEnabledState: (url) =>
          translationService.updateSettings({
            webapp_url: url,
            webapp_enabled: 'true',
          }),
        registerDomain: () =>
          domainRegistryService.register({
            instance: config.INSTANCE_NAME,
            domain: normalized.hostname,
            url: normalized.url,
            target:
              config.WEBAPP_TARGET_URL ||
              `http://${config.INSTANCE_NAME}_bot:${config.WEBAPP_PORT}`,
            hostPort: config.WEBAPP_HOST_PORT,
          }),
        unregisterDomain: () => domainRegistryService.unregister(config.INSTANCE_NAME),
        getRuntimeUrl: () => currentWebAppUrl,
        setRuntimeUrl: (url) => {
          currentWebAppUrl = url;
          services.webAppUrl = url;
        },
        getExistingHandle: () => activeWebAppHandle,
        setHandle: (handle) => {
          activeWebAppHandle = handle;
        },
        probeSsl: (url, timeoutMs) => verifyDomainSslAndReachability(url, timeoutMs),
      });
    } catch (err) {
      logger.error({ err }, 'Failed to dynamically enable WebApp');
      return {
        success: false,
        error: err instanceof Error ? err.message : 'Failed to start WebApp server',
      };
    }
  };

  const disableWebApp = async (): Promise<void> => {
    if (isExternalAppManaged) {
      return;
    }
    domainRegistryService.unregister(config.INSTANCE_NAME);
    await translationService.updateSetting('webapp_enabled', 'false');
    currentWebAppUrl = undefined;
    services.webAppUrl = undefined;
    // In unified single-port mode the Fastify instance also hosts Telegram/Rebecca
    // webhooks and `/healthz` + `/readyz`; never tear down the shared HTTP server.
    if (activeWebAppHandle && !config.UNIFIED_HTTP_SERVER) {
      const handle = activeWebAppHandle;
      activeWebAppHandle = null;
      await handle.close().catch((err) => {
        logger.error({ err }, 'Error closing WebApp server on disable');
      });
    }
  };

  const isWebAppRunning = (): boolean => {
    return activeWebAppHandle !== null;
  };

  const services: BotServices = {
    walletService,
    configService,
    pricingService,
    packageCategoryService,
    paymentService,
    automatedPaymentService,
    purchaseCheckoutService,
    promoService,
    referralService,
    trialService,
    translationService,
    panelRegistry,
    userService,
    adminService,
    refundService,
    configTransferService,
    configReconciliationService,
    broadcastService,
    backupService,
    luckyWheelService,
    catalogDiscountService,
    contactVerificationService,
    forcedJoinService,
    bulkGiftService,
    scheduledMessageDeletionService,
    userGroupService,
    inventoryService,
    pendingUsernameGrantService,
    channelPostService,
    analyticsService,
    cleanupService,
    purchaseGiftService,
    referralFraudService,
    reportGroupService,
    tutorialService,
    supportUrl: config.SUPPORT_URL,
    webAppUrl: currentWebAppUrl,
    webAppManagedExternally: isExternalAppManaged,
    webAppPort: config.WEBAPP_HOST_PORT ?? config.WEBAPP_PORT,
    webAppHostPort: config.WEBAPP_HOST_PORT,
    domainRegistryService,
    enableWebApp,
    disableWebApp,
    isWebAppRunning,
    adminIds: adminService.adminIds,
    isAdmin: (telegramId: number) => adminService.isAdmin(telegramId),
  };

  setHealthPhase('telegram_initialization');
  const bot = setupBot(config, services);
  activeBot = bot;
  await initializeBot(bot);
  void syncAdminBotCommands(bot, services);

  // Expose the resolved bot username and bot API to services for WebApp notifications
  services.botUsername = bot.botInfo.username;
  services.botApi = bot.api;
  botApiRef.current = bot.api;
  reportGroupService.attachTransport(
    {
      sendMessage: (chatId, text, opts) => bot.api.sendMessage(chatId, text, opts),
      sendPhoto: (chatId, fileId, opts) => bot.api.sendPhoto(chatId, fileId, opts),
      sendDocument: (chatId, fileId, opts) => bot.api.sendDocument(chatId, fileId, opts),
      createForumTopic: (chatId, name, opts) => bot.api.createForumTopic(chatId, name, opts),
      getChat: (chatId) =>
        bot.api.getChat(chatId).then((chat) => ({
          is_forum: 'is_forum' in chat ? Boolean(chat.is_forum) : false,
          title: 'title' in chat ? chat.title : undefined,
          type: chat.type,
        })),
    },
    { botUsername: bot.botInfo.username }
  );

  // Wire centralized operational admin alerts & Prometheus telemetry collectors
  const adminAlertService = new AdminAlertService({
    cooldownMs: config.ADMIN_ALERT_COOLDOWN_MINUTES * 60_000,
  });
  adminAlertService.attachDelivery({
    getAdminIds: () => adminService.adminIds,
    getAdminLocale: async (adminId) => {
      const loc = await userService.getLocale(adminId).catch(() => undefined);
      return loc === 'en' ? 'en' : 'fa';
    },
    sendMessage: async (adminId, text) => {
      await bot.api.sendMessage(adminId, text, { parse_mode: 'Markdown' });
    },
  });

  metrics.registerCollector({
    getDbPoolStats: () => {
      try {
        const pool = getPool();
        return {
          total: pool.totalCount,
          idle: pool.idleCount,
          waiting: pool.waitingCount,
        };
      } catch {
        return null;
      }
    },
    getPanelCircuitStates: () => panelRegistry.getCircuitStates(),
    getActiveJobsCount: () => jobRunner.activeJobNames().length,
  });

  jobRunner.registerObserver({
    onComplete: (name, durationMs) => {
      void adminAlertService.observeWorkerEvent({ name, status: 'ok', durationMs });
    },
    onError: (name, durationMs, _consecutiveFailures, error) => {
      void adminAlertService.observeWorkerEvent({ name, status: 'error', durationMs, error });
    },
  });

  registerManualReviewAlertHook(async (alert) => {
    await adminAlertService.notifyManualReviewRequired({
      kind: alert.kind,
      intentId: alert.intentId,
      telegramId: alert.telegramId,
      configUsername: alert.configUsername ?? '—',
      attempts: alert.retryCount,
      reason: alert.reason,
    });
    const safeReason = alert.reason.slice(0, 300).replace(/([_*`[\]])/gu, '\\$1');
    void reportGroupService
      .notifyErrorOrManualReview({
        title: 'نیاز به بررسی دستی تراکنش',
        body:
          `• نوع: \`${alert.kind}\`\n` +
          `• شناسه: \`${alert.intentId}\`\n` +
          `• کاربر: \`${alert.telegramId}\`\n` +
          `• سرویس: \`${alert.configUsername ?? '—'}\`\n` +
          `• دلیل: ${safeReason}`,
        telegramId: alert.telegramId,
      })
      .catch(() => {});
  });

  backupService.registerAlertHooks({
    onFailure: async (errMsg) => {
      await adminAlertService.notifyBackupFailure(errMsg);
      const safeErr = errMsg.slice(0, 220).replace(/`/gu, "'");
      void reportGroupService
        .notifyErrorOrManualReview({
          title: 'خطا در بکاپ خودکار',
          body: `\`${safeErr}\``,
        })
        .catch(() => {});
    },
    onSizeWarning: async (sizeBytes, limitBytes) => {
      await adminAlertService.notifyBackupSizeWarning(sizeBytes, limitBytes);
    },
  });

  referralFraudService.registerAlertHook(async (alert) => {
    const kb = new InlineKeyboard()
      .text(
        translationService.get('admin_user_rff_approve_btn', 'fa'),
        `adm:rff:ok:${alert.flagId}`
      )
      .text(
        translationService.get('admin_user_rff_reject_btn', 'fa'),
        `adm:rff:rej:${alert.flagId}`
      );
    const reasonLabel =
      alert.reason === 'burst_signups'
        ? 'ثبت‌نام انبوه در بازهٔ کوتاه (Burst)'
        : 'زیرمجموعه‌های غیرفعال بدون خرید (Idle)';
    const heldLine =
      alert.heldAmount > 0
        ? `\n💰 پاداش معلق‌شده: *${alert.heldAmount.toLocaleString('fa-IR')} تومان*`
        : '';
    const msg =
      `🚨 *هشدار ضدتقلب رفرال*\n\n` +
      `👤 معرف: \`${alert.referrerTelegramId}\`\n` +
      `🔍 الگو: ${reasonLabel}${heldLine}\n` +
      `🆔 شناسهٔ گزارش: \`${alert.flagId}\`\n\n` +
      `پاداش‌های رفرال این کاربر تا زمان بررسی ادمین به‌صورت خودکار معلق شد.`;
    for (const adminId of adminService.adminIds) {
      await bot.api
        .sendMessage(adminId, msg, { parse_mode: 'Markdown', reply_markup: kb })
        .catch(() => {});
    }
    void reportGroupService
      .notifyErrorOrManualReview({
        title: 'هشدار ضدتقلب رفرال',
        body:
          `• معرف: \`${alert.referrerTelegramId}\`\n` +
          `• الگو: ${reasonLabel}${heldLine}\n` +
          `• شناسهٔ گزارش: \`${alert.flagId}\``,
        telegramId: alert.referrerTelegramId,
        actionButtons: [
          [
            {
              text: translationService.get('admin_user_rff_approve_btn', 'fa'),
              callback_data: `adm:rff:ok:${alert.flagId}`,
            },
            {
              text: translationService.get('admin_user_rff_reject_btn', 'fa'),
              callback_data: `adm:rff:rej:${alert.flagId}`,
            },
          ],
          ...(services.botUsername
            ? [
                [
                  {
                    text: '🤖 مدیریت در پی‌وی ربات',
                    url: `https://t.me/${services.botUsername}`,
                  },
                ],
              ]
            : []),
        ],
      })
      .catch(() => {});
  });

  startNotifierCron(panelRegistry, translationService, bot.api, purchaseGiftService);
  startReconciliationCron(panelRegistry, {
    promoService,
    referralService,
    trialService,
    refundService,
    configReconciliationService,
    purchaseCheckoutService,
    inventoryService,
    purchaseGiftService,
    pricingService,
    invalidateUserCache: (telegramId) => walletService.invalidateUserCache(telegramId),
  });
  startTrialCleanupCron(panelRegistry, configService);
  startAutoRenewalCron(panelRegistry, walletService, pricingService, translationService, bot.api, {
    userGroupService,
    catalogDiscountService,
    reportGroupService,
  });
  const resolveRuntimeWebAppUrl = () => {
    if (isExternalAppManaged && config.WEBAPP_URL) {
      return config.WEBAPP_URL;
    }
    return (
      translationService.getSetting('webapp_url', '').trim() ||
      currentWebAppUrl ||
      config.WEBAPP_URL
    );
  };
  startBroadcastWorker(broadcastService, bot.api, { resolveWebAppUrl: resolveRuntimeWebAppUrl });
  startChannelPostsWorker(channelPostService, bot.api, {
    resolveWebAppUrl: resolveRuntimeWebAppUrl,
  });
  startBulkGiftWorker({
    bulkGiftService,
    telegramApi: bot.api,
    userService,
    configService,
    translationService,
  });
  startBackupCron(backupService, bot.api, undefined, reportGroupService);
  startDailyReportCron({
    reportGroupService,
    timezone: config.TIMEZONE || process.env.TZ || 'Asia/Tehran',
    getAdminIds: () => adminService.adminIds,
  });
  startFirstUseNudgeJob({
    panels: panelRegistry,
    translationService,
    telegramApi: bot.api,
    supportUrl: config.SUPPORT_URL,
  });
  startExpiredConfigCleanupJob({
    panels: panelRegistry,
    configService,
    translationService,
    telegramApi: bot.api,
  });
  startForAppFallbackNudgeJob({
    translationService,
    telegramApi: bot.api,
    scheduledMessageDeletionService,
  });
  startScheduledMessageDeletionJob({
    service: scheduledMessageDeletionService,
    telegramApi: bot.api,
  });
  startDataPruningWorker();

  const rebeccaWebhookService = new RebeccaWebhookService({
    panels: panelRegistry,
    translationService,
    telegramApi: {
      sendMessage: (chatId, text, options) => {
        const parseMode =
          options?.parse_mode === 'HTML' ||
          options?.parse_mode === 'MarkdownV2' ||
          options?.parse_mode === 'Markdown'
            ? options.parse_mode
            : undefined;
        return bot.api.sendMessage(chatId, text, {
          ...(parseMode ? { parse_mode: parseMode } : {}),
          ...(options?.reply_markup ? { reply_markup: options.reply_markup } : {}),
        });
      },
    },
    walletService,
    pricingService,
    userGroupService,
    catalogDiscountService,
    configReconciliationService,
    secret: config.REBECCA_WEBHOOK_SECRET,
  });
  rebeccaWebhookServiceRef.current = rebeccaWebhookService;

  const handleRebeccaWebhookRequest = createRebeccaWebhookRequestHandler(
    rebeccaWebhookService,
    config.REBECCA_WEBHOOK_PATH
  );

  let pollingTask: Promise<void> | null = null;

  if (config.UNIFIED_HTTP_SERVER) {
    const telegramWebhookHandler =
      config.BOT_DELIVERY_MODE === 'webhook'
        ? createFastifyTelegramWebhookHandler(bot, config)
        : undefined;

    activeWebAppHandle = await startWebAppServer(config, services, {
      telegramWebhookHandler,
      healthSnapshotProvider: getHealthSnapshot,
      rebeccaWebhookService,
    });

    if (config.BOT_DELIVERY_MODE === 'webhook') {
      if (config.WEBHOOK_AUTO_REGISTER) {
        await registerWebhook(bot, config);
      } else {
        logger.info(
          { url: config.WEBHOOK_URL, path: config.WEBHOOK_PATH },
          'Skipping automatic Telegram webhook registration (WEBHOOK_AUTO_REGISTER=false)'
        );
      }
      logger.info(
        {
          url: config.WEBHOOK_URL,
          webAppUrl: currentWebAppUrl,
          basePath: config.APP_BASE_PATH || '/',
          host: config.WEBAPP_HOST,
          port: config.WEBAPP_PORT,
          externalAppMode: config.EXTERNAL_APP_MODE,
        },
        'RebeccaSellBot running in unified single-port webhook mode'
      );
    } else {
      activeRunnerHandle = await startBot(bot);
      pollingTask = activeRunnerHandle.task() ?? null;
      logger.info(
        {
          host: config.WEBAPP_HOST,
          port: config.WEBAPP_PORT,
          basePath: config.APP_BASE_PATH || '/',
        },
        'RebeccaSellBot running in unified single-port polling mode'
      );
    }
  } else {
    registerHealthCheckFallbackHandler(handleRebeccaWebhookRequest);

    if (currentWebAppUrl) {
      activeWebAppHandle = await startWebAppServer(config, services, {
        rebeccaWebhookService,
      });
    }

    if (config.BOT_DELIVERY_MODE === 'webhook') {
      activeWebhookHandle = await startWebhookServer(bot, config, handleRebeccaWebhookRequest);
      if (config.WEBHOOK_AUTO_REGISTER) {
        await registerWebhook(bot, config);
      } else {
        logger.info(
          { url: config.WEBHOOK_URL, path: config.WEBHOOK_PATH },
          'Skipping automatic Telegram webhook registration (WEBHOOK_AUTO_REGISTER=false)'
        );
      }
      logger.info(
        { url: config.WEBHOOK_URL, port: config.WEBHOOK_PORT },
        'RebeccaSellBot running in webhook mode'
      );
    } else {
      activeRunnerHandle = await startBot(bot);
      pollingTask = activeRunnerHandle.task() ?? null;
      logger.info('RebeccaSellBot running in concurrent long-polling mode');
    }
  }

  markHealthReady();

  // A full Rebecca counter scan can take seconds on a large or degraded panel.
  // It must not delay Telegram responsiveness. ConfigService still enforces a
  // target-specific sync before generating the first name on an unsynchronised
  // panel, so moving this warm-up off the startup critical path does not weaken
  // username-collision safety.
  void jobRunner
    .run('config-counter-warmup', async () => {
      await configService.syncCounters();
    })
    .catch((err) => {
      logger.warn({ err }, 'Background counter warm-up failed; will sync on-demand per panel');
    });

  if (pollingTask) {
    await pollingTask;
  }
}

if (!process.env.VITEST) {
  process.on('unhandledRejection', (reason) => {
    metrics.incBotError('unhandled_rejection');
    logger.error(
      { err: reason instanceof Error ? reason : new Error(String(reason)) },
      'Unhandled promise rejection'
    );
  });

  process.on('uncaughtException', (err) => {
    metrics.incBotError('uncaught_exception');
    markHealthFailed(err);
    logger.fatal({ err }, 'Uncaught exception — initiating emergency shutdown');
    const forceExit = setTimeout(() => {
      process.exit(1);
    }, 10_000);
    forceExit.unref();
    void shutdown('uncaughtException', {
      exitCode: 1,
      preserveFailedHealth: true,
    }).finally(() => {
      process.exit(1);
    });
  });

  main().catch(async (err) => {
    markHealthFailed(err);
    logger.fatal({ err }, 'Fatal error on application startup or delivery lifecycle');
    stopScheduledWorkers();
    jobRunner.abortAll();
    if (activeWebAppHandle) {
      await activeWebAppHandle.close().catch((closeErr) => {
        logger.error({ err: closeErr }, 'Failed to close Web App server after fatal error');
      });
    }
    if (activeWebhookHandle) {
      await activeWebhookHandle.close().catch((closeErr) => {
        logger.error({ err: closeErr }, 'Failed to close webhook server after fatal error');
      });
    }
    if (activeRunnerHandle?.isRunning()) {
      await activeRunnerHandle.stop().catch((stopErr) => {
        logger.error({ err: stopErr }, 'Failed to stop Telegram polling runner after fatal error');
      });
      activeRunnerHandle = null;
    } else if (activeBot?.isRunning()) {
      await activeBot.stop().catch((stopErr) => {
        logger.error({ err: stopErr }, 'Failed to stop Telegram bot after fatal error');
      });
    }
    await drainWorkers().catch((drainErr) => {
      logger.error({ err: drainErr }, 'Failed to drain workers after fatal error');
    });
    await stopHealthCheckServer().catch((healthErr) => {
      logger.error({ err: healthErr }, 'Failed to close health server after fatal error');
    });
    await closeDatabase().catch((closeErr) => {
      logger.error({ err: closeErr }, 'Failed to close database after fatal error');
    });
    process.exit(1);
  });
}
