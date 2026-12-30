import crypto from 'node:crypto';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { getDb } from '../../infra/db.js';
import { CredentialCipher } from '../../infra/CredentialCipher.js';
import { RebeccaApiClient } from '../../infra/RebeccaApiClient.js';
import { validateRebeccaBaseUrl } from '../../infra/rebeccaBaseUrl.js';
import {
  auditLogs,
  bulkGiftItems,
  bulkGiftJobs,
  inventoryReservations,
  pendingUsernameGrants,
  purchaseIntents,
  purchaseCheckouts,
  notificationDeliveries,
  configReconciliationIssues,
  rebeccaPanels,
  rebeccaPanelServices,
  refundIntents,
  trialClaims,
  userConfigs,
  settings,
} from '../../infra/schema.js';
import { logger } from '../../infra/logger.js';
import {
  RebeccaApiError,
  RebeccaService,
  type RebeccaAdminLimitsSnapshot,
  type RebeccaNodeSummary,
  type RebeccaServiceSummary,
  type RebeccaSystemStats,
  type RebeccaUserUsagePoint,
} from './RebeccaService.js';
import type { TranslationService } from './TranslationService.js';

export const LEGACY_PANEL_ID = 'legacy';
const MAX_SERVICE_ID = 2_147_483_647;

export class RebeccaPanelNotConfiguredError extends Error {
  constructor(readonly panelId?: string) {
    super('REBECCA_PANEL_NOT_CONFIGURED');
    this.name = 'RebeccaPanelNotConfiguredError';
  }
}

export class RebeccaPanelInUseError extends Error {
  constructor(readonly panelId: string) {
    super('REBECCA_PANEL_IN_USE');
    this.name = 'RebeccaPanelInUseError';
  }
}

export type LegacyRebeccaBootstrap = {
  baseUrl?: string;
  apiKey?: string;
  adminUsername?: string;
  adminPassword?: string;
  serviceId: number;
  /** Only allow local loopback for the env-bootstrapped legacy panel when explicitly enabled. */
  allowLocalLoopback?: boolean;
};

export type RebeccaPanelSummary = {
  id: string;
  name: string;
  baseUrl?: string;
  enabled: boolean;
  isDefault: boolean;
  credentialConfigured: boolean;
  credentialMode: 'api_key' | 'password' | 'none';
  maxConfigs: number | null;
  stockRemaining: number | null;
  dailyCreateLimit: number | null;
  services: RebeccaPanelServiceSummary[];
};

export type RebeccaPanelServiceSummary = {
  serviceId: number;
  name: string;
  enabled: boolean;
  isDefault: boolean;
  maxConfigs: number | null;
  stockRemaining: number | null;
  dailyCreateLimit: number | null;
};

export type RebeccaTarget = {
  panelId: string;
  panelName: string;
  serviceId: number;
  serviceName: string;
  service: RebeccaService;
};

export type CreateRebeccaPanelInput = {
  name: string;
  baseUrl: string;
  apiKey?: string;
  adminUsername?: string;
  adminPassword?: string;
  serviceId: number;
  serviceName: string;
  maxConfigs?: number | null;
  stockRemaining?: number | null;
  dailyCreateLimit?: number | null;
};

export type RebeccaPanelConnectionTestResult = {
  ok: boolean;
  latencyMs: number;
  adminUsername?: string;
  role?: string;
  adminStatus?: string;
  legacyPasswordAuth: boolean;
};

export type RebeccaRemotePanelServiceItem = RebeccaServiceSummary & {
  alreadyImported: boolean;
  localName: string | null;
  localEnabled: boolean | null;
  localIsDefault: boolean;
};

export type RebeccaPanelServiceSyncResult = {
  added: number;
  updated: number;
  totalRemote: number;
  brokenServices: number[];
  noHostServices: number[];
  services: RebeccaPanelServiceSummary[];
};

export type RebeccaPanelTelemetrySnapshot = {
  fetchedAt: string;
  panelId: string;
  panelName: string;
  credentialMode: 'api_key' | 'password' | 'none';
  system: RebeccaSystemStats | null;
  nodes: RebeccaNodeSummary[];
  accountNodes: RebeccaUserUsagePoint[];
  nodeSource: 'nodes' | 'myaccount_nodes' | 'unavailable';
};

type LoadedPanel = typeof rebeccaPanels.$inferSelect;

/**
 * Runtime registry and persistence boundary for every Rebecca panel.
 * Domain services request an explicit panel target; no mutable global client
 * can silently redirect an in-flight financial operation.
 */
export class RebeccaPanelRegistry {
  private readonly cipher: CredentialCipher;
  private readonly clients = new Map<string, RebeccaService>();
  private readonly clientFingerprints = new Map<string, string>();
  private panels: RebeccaPanelSummary[] = [];

  constructor(
    private readonly bootstrap: LegacyRebeccaBootstrap,
    credentialSecret: string
  ) {
    this.cipher = new CredentialCipher(credentialSecret);
  }

  async initialize(translationService: TranslationService): Promise<void> {
    const db = getDb();
    const [existingLegacy] = await db
      .select({ id: rebeccaPanels.id })
      .from(rebeccaPanels)
      .where(eq(rebeccaPanels.id, LEGACY_PANEL_ID))
      .limit(1);
    const legacySeeded = !existingLegacy;

    if (legacySeeded) {
      await db
        .insert(rebeccaPanels)
        .values({ id: LEGACY_PANEL_ID, name: 'پنل اصلی', enabled: false, isDefault: true })
        .onConflictDoNothing();
      await db
        .insert(rebeccaPanelServices)
        .values({
          panelId: LEGACY_PANEL_ID,
          serviceId: validServiceId(this.bootstrap.serviceId) ? this.bootstrap.serviceId : 1,
          name: 'سرویس پیش‌فرض',
          isDefault: true,
        })
        .onConflictDoNothing();
    }

    const [legacy] = await db
      .select()
      .from(rebeccaPanels)
      .where(eq(rebeccaPanels.id, LEGACY_PANEL_ID))
      .limit(1);
    if (!legacy) throw new Error('LEGACY_PANEL_BOOTSTRAP_FAILED');

    const storedUrl = translationService.getStoredSetting('rebecca_api_url');
    const storedKey = translationService.getStoredSetting('rebecca_api_key');
    const storedService = positiveServiceId(
      translationService.getStoredSetting('rebecca_service_id')
    );

    // Initial Drizzle migration seeds an empty `legacy` placeholder row before
    // the app boots for the first time (`baseUrl: null`, no credentials,
    // `enabled: false`). Treat that untouched placeholder—and any incomplete
    // prior bootstrap where credentials were saved without a URL—the same as a
    // freshly seeded panel so .env bootstrap values actually take effect, while
    // never overwriting a configured or admin-disabled panel on restart.
    const isUnconfiguredLegacy =
      legacySeeded ||
      (!legacy.baseUrl && !legacy.apiKeyEncrypted && !legacy.adminPasswordEncrypted);
    const isIncompleteLegacyBootstrap =
      !legacy.baseUrl && !legacy.enabled && Boolean(this.bootstrap.baseUrl);
    const shouldBootstrapLegacyEnv = isUnconfiguredLegacy || isIncompleteLegacyBootstrap;
    const hasBootstrapConnection = Boolean(
      this.bootstrap.baseUrl || this.bootstrap.apiKey || this.bootstrap.adminPassword
    );

    const shouldBootstrapUrl = shouldBootstrapLegacyEnv || !legacy.baseUrl || Boolean(storedUrl);
    const baseUrl =
      legacy.baseUrl ||
      storedUrl ||
      (shouldBootstrapLegacyEnv ? this.bootstrap.baseUrl : undefined);
    const apiKey = storedKey || this.bootstrap.apiKey;
    const adminPassword = this.bootstrap.adminPassword;
    const shouldImportCredentials =
      Boolean(storedKey) || (!legacy.apiKeyEncrypted && !legacy.adminPasswordEncrypted);

    if ((shouldBootstrapUrl && baseUrl) || (shouldImportCredentials && (apiKey || adminPassword))) {
      let normalizedUrl: string | null = legacy.baseUrl ?? null;
      if (baseUrl) {
        try {
          normalizedUrl = validateRebeccaBaseUrl(baseUrl, {
            allowLocalLoopback: this.bootstrap.allowLocalLoopback === true,
          });
        } catch {
          normalizedUrl = null;
          logger.warn({ panelId: LEGACY_PANEL_ID }, 'Invalid legacy Rebecca URL was disabled');
        }
      }
      const nextHasCredentials = Boolean(
        legacy.apiKeyEncrypted ||
        legacy.adminPasswordEncrypted ||
        (shouldImportCredentials && (apiKey || adminPassword))
      );
      const nextEnabled =
        normalizedUrl === null
          ? false
          : shouldBootstrapLegacyEnv || storedUrl || storedKey
            ? nextHasCredentials
            : legacy.enabled && nextHasCredentials;

      await db
        .update(rebeccaPanels)
        .set({
          baseUrl: normalizedUrl,
          ...(shouldImportCredentials
            ? {
                apiKeyEncrypted: this.cipher.encrypt(apiKey),
                adminUsername: this.bootstrap.adminUsername || 'admin',
                adminPasswordEncrypted: this.cipher.encrypt(adminPassword),
              }
            : {}),
          enabled: nextEnabled,
          updatedAt: new Date(),
        })
        .where(eq(rebeccaPanels.id, LEGACY_PANEL_ID));
    }

    const desiredServiceId =
      storedService ??
      (shouldBootstrapLegacyEnv && hasBootstrapConnection ? this.bootstrap.serviceId : undefined);
    if (desiredServiceId !== undefined && validServiceId(desiredServiceId)) {
      await db.transaction(async (tx) => {
        if (shouldBootstrapLegacyEnv && desiredServiceId !== 1) {
          // Remove the unused service_id=1 placeholder seeded by the initial
          // migration so restricted reseller tokens are not left with a stale
          // unauthorized service entry. Use a SAVEPOINT so an existing FK
          // reference on (legacy, 1) never aborts the bootstrap transaction.
          await tx.execute(sql`SAVEPOINT legacy_placeholder_cleanup`);
          try {
            await tx
              .delete(rebeccaPanelServices)
              .where(
                and(
                  eq(rebeccaPanelServices.panelId, LEGACY_PANEL_ID),
                  eq(rebeccaPanelServices.serviceId, 1)
                )
              );
            await tx.execute(sql`RELEASE SAVEPOINT legacy_placeholder_cleanup`);
          } catch (err) {
            if (isForeignKeyViolation(err)) {
              await tx.execute(sql`ROLLBACK TO SAVEPOINT legacy_placeholder_cleanup`);
              await tx.execute(sql`RELEASE SAVEPOINT legacy_placeholder_cleanup`);
              logger.warn(
                { panelId: LEGACY_PANEL_ID, desiredServiceId },
                'Keeping legacy service_id=1 row because existing records reference it'
              );
            } else {
              throw err;
            }
          }
        }
        await tx
          .update(rebeccaPanelServices)
          .set({ isDefault: false, updatedAt: new Date() })
          .where(eq(rebeccaPanelServices.panelId, LEGACY_PANEL_ID));
        await tx
          .insert(rebeccaPanelServices)
          .values({
            panelId: LEGACY_PANEL_ID,
            serviceId: desiredServiceId,
            name: 'سرویس پیش‌فرض',
            isDefault: true,
          })
          .onConflictDoUpdate({
            target: [rebeccaPanelServices.panelId, rebeccaPanelServices.serviceId],
            set: { isDefault: true, updatedAt: new Date() },
          });
      });
    }

    // Remove legacy plaintext settings only after their durable import.
    for (const key of ['rebecca_api_url', 'rebecca_api_key', 'rebecca_service_id']) {
      if (translationService.getStoredSetting(key) !== undefined) {
        await translationService.deleteSetting(key);
      }
    }
    await this.reload();
  }

  async reload(): Promise<void> {
    const db = getDb();
    const [panelRows, serviceRows] = await Promise.all([
      db.select().from(rebeccaPanels),
      db.select().from(rebeccaPanelServices),
    ]);
    const activePanelIds = new Set<string>();
    this.panels = panelRows.map((panel) => {
      const services = serviceRows
        .filter((service) => service.panelId === panel.id)
        .map((service) => ({
          serviceId: service.serviceId,
          name: service.name,
          enabled: service.enabled ?? true,
          isDefault: service.isDefault,
          maxConfigs: service.maxConfigs ?? null,
          stockRemaining: service.stockRemaining ?? null,
          dailyCreateLimit: service.dailyCreateLimit ?? null,
        }))
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.serviceId - b.serviceId);
      const credentialMode = panel.apiKeyEncrypted
        ? 'api_key'
        : panel.adminPasswordEncrypted
          ? 'password'
          : 'none';
      if (panel.enabled && panel.baseUrl && credentialMode !== 'none') {
        activePanelIds.add(panel.id);
        const fingerprint = JSON.stringify([
          panel.baseUrl,
          panel.apiKeyEncrypted ?? '',
          panel.adminUsername ?? '',
          panel.adminPasswordEncrypted ?? '',
          panel.name,
        ]);
        // Preserve existing healthy clients (and their cached JWTs & circuit-breaker state)
        // when this panel's connection config has not changed.
        if (this.clientFingerprints.get(panel.id) !== fingerprint || !this.clients.has(panel.id)) {
          try {
            const allowLocalLoopback =
              panel.id === LEGACY_PANEL_ID && this.bootstrap.allowLocalLoopback === true;
            const service = new RebeccaService(
              new RebeccaApiClient({
                baseUrl: validateRebeccaBaseUrl(panel.baseUrl, { allowLocalLoopback }),
                allowLocalLoopback,
                ...(panel.apiKeyEncrypted
                  ? { apiKey: this.cipher.decrypt(panel.apiKeyEncrypted) }
                  : {
                      adminUsername: panel.adminUsername || 'admin',
                      adminPassword: this.cipher.decrypt(panel.adminPasswordEncrypted),
                    }),
              }),
              { panelId: panel.id, panelName: panel.name }
            );
            this.clients.set(panel.id, service);
            this.clientFingerprints.set(panel.id, fingerprint);
          } catch (error) {
            this.clients.delete(panel.id);
            this.clientFingerprints.delete(panel.id);
            logger.error(
              { panelId: panel.id, errorName: error instanceof Error ? error.name : typeof error },
              'Rebecca panel client could not be loaded'
            );
          }
        }
      } else {
        this.clients.delete(panel.id);
        this.clientFingerprints.delete(panel.id);
      }
      return {
        id: panel.id,
        name: panel.name,
        ...(panel.baseUrl ? { baseUrl: panel.baseUrl } : {}),
        enabled: panel.enabled,
        isDefault: panel.isDefault,
        credentialConfigured: credentialMode !== 'none',
        credentialMode,
        maxConfigs: panel.maxConfigs ?? null,
        stockRemaining: panel.stockRemaining ?? null,
        dailyCreateLimit: panel.dailyCreateLimit ?? null,
        services,
      };
    });

    // Evict clients for any panels that were deleted.
    for (const existingId of [...this.clients.keys()]) {
      if (!activePanelIds.has(existingId)) {
        this.clients.delete(existingId);
        this.clientFingerprints.delete(existingId);
      }
    }
  }

  getCircuitStates(): Record<string, 'CLOSED' | 'OPEN' | 'HALF_OPEN'> {
    const out: Record<string, 'CLOSED' | 'OPEN' | 'HALF_OPEN'> = {};
    for (const panel of this.panels) {
      const service = this.clients.get(panel.id);
      if (service) {
        out[panel.id] = service.getCircuitState();
      } else {
        out[panel.id] = panel.enabled ? 'OPEN' : 'CLOSED';
      }
    }
    for (const [panelId, service] of this.clients.entries()) {
      if (!(panelId in out)) {
        out[panelId] = service.getCircuitState();
      }
    }
    return out;
  }

  listPanels(): RebeccaPanelSummary[] {
    return this.panels.map((panel) => ({
      ...panel,
      services: panel.services.map((service) => ({ ...service })),
    }));
  }

  getPanel(panelId: string): RebeccaPanelSummary | undefined {
    const panel = this.panels.find((candidate) => candidate.id === panelId);
    return panel
      ? { ...panel, services: panel.services.map((service) => ({ ...service })) }
      : undefined;
  }

  getService(panelId: string): RebeccaService {
    const service = this.clients.get(panelId);
    if (!service) throw new RebeccaPanelNotConfiguredError(panelId);
    return service;
  }

  getEnabledPanelIds(): string[] {
    return this.panels.filter((panel) => this.clients.has(panel.id)).map((panel) => panel.id);
  }

  async resolveTarget(panelId?: string, serviceId?: number): Promise<RebeccaTarget> {
    const panel = panelId
      ? this.panels.find((candidate) => candidate.id === panelId)
      : (this.panels.find((candidate) => candidate.isDefault && this.clients.has(candidate.id)) ??
        this.panels.find((candidate) => this.clients.has(candidate.id)));
    if (!panel || !this.clients.has(panel.id)) {
      throw new RebeccaPanelNotConfiguredError(panelId);
    }
    const selectedService = serviceId
      ? panel.services.find((candidate) => candidate.serviceId === serviceId)
      : (panel.services.find((candidate) => candidate.isDefault) ?? panel.services[0]);
    if (!selectedService) throw new Error('REBECCA_SERVICE_ID_NOT_CONFIGURED');
    return {
      panelId: panel.id,
      panelName: panel.name,
      serviceId: selectedService.serviceId,
      serviceName: selectedService.name,
      service: this.clients.get(panel.id)!,
    };
  }

  async createPanel(input: CreateRebeccaPanelInput): Promise<RebeccaPanelSummary> {
    const values = validatePanelInput(input);
    const db = getDb();
    const panelId = `rp_${crypto.randomBytes(6).toString('hex')}`;
    await db.transaction(async (tx) => {
      const existingPanels = await tx
        .select({
          id: rebeccaPanels.id,
          enabled: rebeccaPanels.enabled,
          isDefault: rebeccaPanels.isDefault,
          baseUrl: rebeccaPanels.baseUrl,
          apiKeyEncrypted: rebeccaPanels.apiKeyEncrypted,
          adminPasswordEncrypted: rebeccaPanels.adminPasswordEncrypted,
        })
        .from(rebeccaPanels);
      const hasEnabledDefault = existingPanels.some(
        (panel) => panel.isDefault && isPanelRowUsable(panel)
      );
      if (!hasEnabledDefault) {
        await tx.update(rebeccaPanels).set({ isDefault: false, updatedAt: new Date() });
      }
      await tx.insert(rebeccaPanels).values({
        id: panelId,
        name: values.name,
        baseUrl: values.baseUrl,
        apiKeyEncrypted: this.cipher.encrypt(values.apiKey),
        adminUsername: values.adminUsername || 'admin',
        adminPasswordEncrypted: this.cipher.encrypt(values.adminPassword),
        enabled: true,
        isDefault: !hasEnabledDefault,
        ...(values.maxConfigs !== undefined ? { maxConfigs: values.maxConfigs } : {}),
        ...(values.stockRemaining !== undefined ? { stockRemaining: values.stockRemaining } : {}),
        ...(values.dailyCreateLimit !== undefined
          ? { dailyCreateLimit: values.dailyCreateLimit }
          : {}),
      });
      await tx.insert(rebeccaPanelServices).values({
        panelId,
        serviceId: values.serviceId,
        name: values.serviceName,
        enabled: true,
        isDefault: true,
      });
    });
    await this.reload();
    return this.getPanel(panelId)!;
  }

  async updatePanel(
    panelId: string,
    changes: {
      name?: string;
      baseUrl?: string;
      apiKey?: string | null;
      adminUsername?: string;
      adminPassword?: string | null;
      maxConfigs?: number | null;
      stockRemaining?: number | null;
      dailyCreateLimit?: number | null;
    }
  ): Promise<void> {
    const panel = await this.requirePanelRow(panelId);
    const name = changes.name?.trim();
    if (name !== undefined && (name.length < 1 || name.length > 80)) {
      throw new Error('PANEL_NAME_INVALID');
    }
    const maxConfigs = normalizeOptionalLimit(changes.maxConfigs, 'PANEL_LIMIT_INVALID');
    const stockRemaining = normalizeOptionalLimit(changes.stockRemaining, 'PANEL_LIMIT_INVALID');
    const dailyCreateLimit = normalizeOptionalLimit(
      changes.dailyCreateLimit,
      'PANEL_LIMIT_INVALID'
    );
    const baseUrl = changes.baseUrl
      ? this.validateUpdatedPanelBaseUrl(panel, changes.baseUrl)
      : undefined;
    const apiKeyEncrypted =
      changes.apiKey === undefined ? undefined : this.cipher.encrypt(changes.apiKey || undefined);
    const passwordEncrypted =
      changes.adminPassword === undefined
        ? undefined
        : this.cipher.encrypt(changes.adminPassword || undefined);
    const nextHasCredential =
      Boolean(apiKeyEncrypted === undefined ? panel.apiKeyEncrypted : apiKeyEncrypted) ||
      Boolean(passwordEncrypted === undefined ? panel.adminPasswordEncrypted : passwordEncrypted);
    await getDb()
      .update(rebeccaPanels)
      .set({
        ...(name === undefined ? {} : { name }),
        ...(baseUrl === undefined ? {} : { baseUrl }),
        ...(apiKeyEncrypted === undefined ? {} : { apiKeyEncrypted }),
        ...(changes.adminUsername === undefined
          ? {}
          : { adminUsername: changes.adminUsername.trim() || 'admin' }),
        ...(passwordEncrypted === undefined ? {} : { adminPasswordEncrypted: passwordEncrypted }),
        ...(maxConfigs === undefined ? {} : { maxConfigs }),
        ...(stockRemaining === undefined ? {} : { stockRemaining }),
        ...(dailyCreateLimit === undefined ? {} : { dailyCreateLimit }),
        enabled: Boolean(baseUrl ?? panel.baseUrl) && nextHasCredential && panel.enabled,
        updatedAt: new Date(),
      })
      .where(eq(rebeccaPanels.id, panelId));
    await this.reload();
  }

  async setPanelEnabled(panelId: string, enabled: boolean): Promise<void> {
    await getDb().transaction(async (tx) => {
      const rows = await tx
        .select({
          id: rebeccaPanels.id,
          enabled: rebeccaPanels.enabled,
          isDefault: rebeccaPanels.isDefault,
          baseUrl: rebeccaPanels.baseUrl,
          apiKeyEncrypted: rebeccaPanels.apiKeyEncrypted,
          adminPasswordEncrypted: rebeccaPanels.adminPasswordEncrypted,
        })
        .from(rebeccaPanels);
      const panel = rows.find((row) => row.id === panelId);
      if (!panel) throw new Error('PANEL_NOT_FOUND');
      if (
        enabled &&
        (!panel.baseUrl || (!panel.apiKeyEncrypted && !panel.adminPasswordEncrypted))
      ) {
        throw new RebeccaPanelNotConfiguredError(panelId);
      }

      const replacement =
        !enabled && panel.isDefault
          ? rows.find((candidate) => candidate.id !== panelId && isPanelRowUsable(candidate))
          : undefined;
      const makeDefault =
        enabled &&
        !rows.some(
          (candidate) =>
            candidate.id !== panelId && candidate.isDefault && isPanelRowUsable(candidate)
        );

      if (makeDefault) {
        await tx.update(rebeccaPanels).set({ isDefault: false, updatedAt: new Date() });
      }
      await tx
        .update(rebeccaPanels)
        .set({
          enabled,
          ...(makeDefault ? { isDefault: true } : replacement ? { isDefault: false } : {}),
          updatedAt: new Date(),
        })
        .where(eq(rebeccaPanels.id, panelId));
      if (replacement) {
        await tx
          .update(rebeccaPanels)
          .set({ isDefault: true, updatedAt: new Date() })
          .where(eq(rebeccaPanels.id, replacement.id));
      }
    });
    await this.reload();
  }

  async setDefaultPanel(panelId: string): Promise<void> {
    if (!this.clients.has(panelId)) throw new RebeccaPanelNotConfiguredError(panelId);
    await getDb().transaction(async (tx) => {
      await tx.update(rebeccaPanels).set({ isDefault: false, updatedAt: new Date() });
      const [updated] = await tx
        .update(rebeccaPanels)
        .set({ isDefault: true, updatedAt: new Date() })
        .where(eq(rebeccaPanels.id, panelId))
        .returning({ id: rebeccaPanels.id });
      if (!updated) throw new Error('PANEL_NOT_FOUND');
    });
    await this.reload();
  }

  async addService(
    panelId: string,
    serviceId: number,
    name: string,
    options?: {
      enabled?: boolean;
      maxConfigs?: number | null;
      stockRemaining?: number | null;
      dailyCreateLimit?: number | null;
    }
  ): Promise<void> {
    await this.requirePanelRow(panelId);
    if (!validServiceId(serviceId)) throw new Error('SERVICE_ID_INVALID');
    const normalizedName = name.trim();
    if (!normalizedName || normalizedName.length > 80) throw new Error('SERVICE_NAME_INVALID');
    const maxConfigs = normalizeOptionalLimit(options?.maxConfigs, 'SERVICE_LIMIT_INVALID');
    const stockRemaining = normalizeOptionalLimit(options?.stockRemaining, 'SERVICE_LIMIT_INVALID');
    const dailyCreateLimit = normalizeOptionalLimit(
      options?.dailyCreateLimit,
      'SERVICE_LIMIT_INVALID'
    );
    const enabled = options?.enabled ?? true;
    const existing = this.getPanel(panelId)?.services ?? [];
    await getDb()
      .insert(rebeccaPanelServices)
      .values({
        panelId,
        serviceId,
        name: normalizedName,
        enabled,
        isDefault: existing.length === 0,
        ...(maxConfigs !== undefined ? { maxConfigs } : {}),
        ...(stockRemaining !== undefined ? { stockRemaining } : {}),
        ...(dailyCreateLimit !== undefined ? { dailyCreateLimit } : {}),
      })
      .onConflictDoUpdate({
        target: [rebeccaPanelServices.panelId, rebeccaPanelServices.serviceId],
        set: {
          name: normalizedName,
          ...(options?.enabled !== undefined ? { enabled: options.enabled } : {}),
          ...(maxConfigs !== undefined ? { maxConfigs } : {}),
          ...(stockRemaining !== undefined ? { stockRemaining } : {}),
          ...(dailyCreateLimit !== undefined ? { dailyCreateLimit } : {}),
          updatedAt: new Date(),
        },
      });
    await this.reload();
  }

  async updateService(
    panelId: string,
    serviceId: number,
    changes: {
      name?: string;
      enabled?: boolean;
      maxConfigs?: number | null;
      stockRemaining?: number | null;
      dailyCreateLimit?: number | null;
    }
  ): Promise<void> {
    await this.requirePanelRow(panelId);
    if (!validServiceId(serviceId)) throw new Error('SERVICE_ID_INVALID');
    const normalizedName = changes.name?.trim();
    if (normalizedName !== undefined && (!normalizedName || normalizedName.length > 80)) {
      throw new Error('SERVICE_NAME_INVALID');
    }
    const maxConfigs = normalizeOptionalLimit(changes.maxConfigs, 'SERVICE_LIMIT_INVALID');
    const stockRemaining = normalizeOptionalLimit(changes.stockRemaining, 'SERVICE_LIMIT_INVALID');
    const dailyCreateLimit = normalizeOptionalLimit(
      changes.dailyCreateLimit,
      'SERVICE_LIMIT_INVALID'
    );
    const [updated] = await getDb()
      .update(rebeccaPanelServices)
      .set({
        ...(normalizedName === undefined ? {} : { name: normalizedName }),
        ...(changes.enabled === undefined ? {} : { enabled: changes.enabled }),
        ...(maxConfigs === undefined ? {} : { maxConfigs }),
        ...(stockRemaining === undefined ? {} : { stockRemaining }),
        ...(dailyCreateLimit === undefined ? {} : { dailyCreateLimit }),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(rebeccaPanelServices.panelId, panelId),
          eq(rebeccaPanelServices.serviceId, serviceId)
        )
      )
      .returning({ serviceId: rebeccaPanelServices.serviceId });
    if (!updated) throw new Error('SERVICE_NOT_FOUND');
    await this.reload();
  }

  async setDefaultService(panelId: string, serviceId: number): Promise<void> {
    await getDb().transaction(async (tx) => {
      await tx
        .update(rebeccaPanelServices)
        .set({ isDefault: false, updatedAt: new Date() })
        .where(eq(rebeccaPanelServices.panelId, panelId));
      const [updated] = await tx
        .update(rebeccaPanelServices)
        .set({ isDefault: true, updatedAt: new Date() })
        .where(
          and(
            eq(rebeccaPanelServices.panelId, panelId),
            eq(rebeccaPanelServices.serviceId, serviceId)
          )
        )
        .returning({ serviceId: rebeccaPanelServices.serviceId });
      if (!updated) throw new Error('SERVICE_NOT_FOUND');
    });
    await this.reload();
  }

  async deleteService(panelId: string, serviceId: number): Promise<void> {
    const panel = this.getPanel(panelId);
    const service = panel?.services.find((candidate) => candidate.serviceId === serviceId);
    if (!panel || !service) throw new Error('SERVICE_NOT_FOUND');
    if (service.isDefault || panel.services.length <= 1) throw new Error('SERVICE_IS_DEFAULT');
    const references = await this.countServiceReferences(panelId, serviceId);
    if (references > 0) throw new Error('SERVICE_IN_USE');
    await getDb().transaction(async (tx) => {
      await tx
        .delete(purchaseCheckouts)
        .where(
          and(
            eq(purchaseCheckouts.panelId, panelId),
            eq(purchaseCheckouts.serviceId, serviceId),
            inArray(purchaseCheckouts.status, ['expired', 'failed'])
          )
        );
      await tx
        .delete(inventoryReservations)
        .where(
          and(
            eq(inventoryReservations.panelId, panelId),
            eq(inventoryReservations.serviceId, serviceId),
            inArray(inventoryReservations.status, ['released', 'refunded'])
          )
        );
      await tx
        .delete(rebeccaPanelServices)
        .where(
          and(
            eq(rebeccaPanelServices.panelId, panelId),
            eq(rebeccaPanelServices.serviceId, serviceId)
          )
        );
    });
    await this.reload();
  }

  async deletePanel(panelId: string): Promise<void> {
    await getDb().transaction(async (tx) => {
      const panelRows = await tx
        .select({
          id: rebeccaPanels.id,
          enabled: rebeccaPanels.enabled,
          isDefault: rebeccaPanels.isDefault,
          baseUrl: rebeccaPanels.baseUrl,
          apiKeyEncrypted: rebeccaPanels.apiKeyEncrypted,
          adminPasswordEncrypted: rebeccaPanels.adminPasswordEncrypted,
        })
        .from(rebeccaPanels);
      const targetPanel = panelRows.find((row) => row.id === panelId);
      if (!targetPanel) throw new Error('PANEL_NOT_FOUND');
      if (panelRows.length <= 1) throw new RebeccaPanelInUseError(panelId);

      if (await this.countPanelReferences(panelId, tx)) {
        throw new RebeccaPanelInUseError(panelId);
      }

      const replacementId = panelRows.find(
        (candidate) => candidate.id !== panelId && isPanelRowUsable(candidate)
      )?.id;

      // Clear historical claimed pending-grant panel references so the RESTRICT
      // FK does not block removing an otherwise unused panel (pair cleared atomically).
      await tx
        .update(pendingUsernameGrants)
        .set({
          assignedConfigPanelId: null,
          assignedConfigUsername: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(pendingUsernameGrants.assignedConfigPanelId, panelId),
            isNotNull(pendingUsernameGrants.claimedAt)
          )
        );

      // Purge non-blocking terminal historical rows that hold RESTRICT FKs so
      // unused/test panels can be deleted cleanly once no active references exist.
      await tx
        .delete(purchaseCheckouts)
        .where(
          and(
            eq(purchaseCheckouts.panelId, panelId),
            inArray(purchaseCheckouts.status, ['expired', 'failed'])
          )
        );
      await tx
        .delete(configReconciliationIssues)
        .where(
          and(
            eq(configReconciliationIssues.panelId, panelId),
            eq(configReconciliationIssues.status, 'resolved')
          )
        );
      await tx
        .delete(notificationDeliveries)
        .where(
          and(
            eq(notificationDeliveries.panelId, panelId),
            eq(notificationDeliveries.conditionActive, false)
          )
        );
      await tx
        .delete(inventoryReservations)
        .where(
          and(
            eq(inventoryReservations.panelId, panelId),
            inArray(inventoryReservations.status, ['released', 'refunded'])
          )
        );
      const [panel] = await tx
        .delete(rebeccaPanels)
        .where(eq(rebeccaPanels.id, panelId))
        .returning({ wasDefault: rebeccaPanels.isDefault });
      if (!panel) throw new Error('PANEL_NOT_FOUND');
      if (panel.wasDefault && replacementId) {
        await tx
          .update(rebeccaPanels)
          .set({ isDefault: true, updatedAt: new Date() })
          .where(eq(rebeccaPanels.id, replacementId));
      }
    });
    await this.reload();
  }

  async testConnection(panelId: string): Promise<RebeccaPanelConnectionTestResult> {
    const startedAt = performance.now();
    const panel = this.getPanel(panelId);
    const legacyPasswordAuth = panel?.credentialMode === 'password';
    try {
      const service = this.getService(panelId);
      service.resetCircuitBreaker();
      if (typeof service.getCurrentAdmin === 'function') {
        try {
          const admin = await service.getCurrentAdmin();
          const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
          const active = admin.status.trim().toLowerCase() === 'active';
          return {
            ok: active,
            latencyMs,
            adminUsername: admin.username,
            role: admin.role,
            adminStatus: admin.status,
            legacyPasswordAuth,
          };
        } catch (err) {
          if (!(err instanceof RebeccaApiError && err.status === 404)) {
            throw err;
          }
          // Fall back to lightweight user listing only on 404 from very old Rebecca builds.
        }
      }
      await service.getUsers(0, 1);
      return {
        ok: true,
        latencyMs: Math.max(1, Math.round(performance.now() - startedAt)),
        legacyPasswordAuth,
      };
    } catch {
      return {
        ok: false,
        latencyMs: Math.max(1, Math.round(performance.now() - startedAt)),
        legacyPasswordAuth,
      };
    }
  }

  async getPanelUsage(panelId: string): Promise<{ activeConfigsCount: number }> {
    const db = getDb();
    const [row] = await db
      .select({ count: sql<number>`count(*)` })
      .from(userConfigs)
      .where(
        and(
          eq(userConfigs.panelId, panelId),
          sql`${userConfigs.panelStatus} IS DISTINCT FROM 'deleted'`
        )
      );
    return { activeConfigsCount: Number(row?.count ?? 0) };
  }

  async healthSummary(): Promise<{ configured: number; healthy: number }> {
    const services = [...this.clients.values()];
    const checks = await Promise.all(services.map((service) => service.checkHealth()));
    return { configured: services.length, healthy: checks.filter(Boolean).length };
  }

  private validateUpdatedPanelBaseUrl(panel: LoadedPanel, rawBaseUrl: string): string {
    // Allow preserving an unchanged env-bootstrapped loopback URL on the legacy panel
    // when ALLOW_LOCAL_REBECCA_API=true so admins can still rename/rotate API keys/edit
    // limits without permitting arbitrary new loopback or private URLs from the UI.
    if (
      panel.id === LEGACY_PANEL_ID &&
      this.bootstrap.allowLocalLoopback === true &&
      panel.baseUrl
    ) {
      try {
        const candidate = validateRebeccaBaseUrl(rawBaseUrl, { allowLocalLoopback: true });
        if (candidate === panel.baseUrl) {
          return candidate;
        }
      } catch {
        // Fall through to strict public HTTPS validation
      }
    }
    return validateRebeccaBaseUrl(rawBaseUrl);
  }

  private async requirePanelRow(panelId: string): Promise<LoadedPanel> {
    const [panel] = await getDb()
      .select()
      .from(rebeccaPanels)
      .where(eq(rebeccaPanels.id, panelId))
      .limit(1);
    if (!panel) throw new Error('PANEL_NOT_FOUND');
    return panel;
  }

  private async countPanelReferences(
    panelId: string,
    dbOrTx: Pick<ReturnType<typeof getDb>, 'select'> = getDb()
  ): Promise<number> {
    const rows = await Promise.all([
      dbOrTx
        .select({ value: sql<number>`count(*)` })
        .from(userConfigs)
        .where(eq(userConfigs.panelId, panelId)),
      dbOrTx
        .select({ value: sql<number>`count(*)` })
        .from(purchaseIntents)
        .where(eq(purchaseIntents.panelId, panelId)),
      dbOrTx
        .select({ value: sql<number>`count(*)` })
        .from(refundIntents)
        .where(eq(refundIntents.panelId, panelId)),
      dbOrTx
        .select({ value: sql<number>`count(*)` })
        .from(trialClaims)
        .where(eq(trialClaims.panelId, panelId)),
      dbOrTx
        .select({ value: sql<number>`count(*)` })
        .from(purchaseCheckouts)
        .where(
          and(
            eq(purchaseCheckouts.panelId, panelId),
            inArray(purchaseCheckouts.status, ['pending', 'processing', 'completed'])
          )
        ),
      dbOrTx
        .select({ value: sql<number>`count(*)` })
        .from(notificationDeliveries)
        .where(
          and(
            eq(notificationDeliveries.panelId, panelId),
            eq(notificationDeliveries.conditionActive, true)
          )
        ),
      dbOrTx
        .select({ value: sql<number>`count(*)` })
        .from(configReconciliationIssues)
        .where(
          and(
            eq(configReconciliationIssues.panelId, panelId),
            inArray(configReconciliationIssues.status, ['open', 'ignored'])
          )
        ),
      dbOrTx
        .select({ value: sql<number>`count(*)` })
        .from(bulkGiftJobs)
        .where(eq(bulkGiftJobs.panelId, panelId)),
      dbOrTx
        .select({ value: sql<number>`count(*)` })
        .from(bulkGiftItems)
        .where(eq(bulkGiftItems.panelId, panelId)),
      dbOrTx
        .select({ value: sql<number>`count(*)` })
        .from(inventoryReservations)
        .where(
          and(
            eq(inventoryReservations.panelId, panelId),
            inArray(inventoryReservations.status, ['reserved', 'committed'])
          )
        ),
      dbOrTx
        .select({ value: sql<number>`count(*)` })
        .from(pendingUsernameGrants)
        .where(
          and(
            eq(pendingUsernameGrants.assignedConfigPanelId, panelId),
            isNull(pendingUsernameGrants.claimedAt)
          )
        ),
    ]);
    return (
      rows.reduce((total, [row]) => total + Number(row?.value ?? 0), 0) +
      (await this.countSettingReferences(panelId, undefined, dbOrTx))
    );
  }

  private async countServiceReferences(panelId: string, serviceId: number): Promise<number> {
    const db = getDb();
    const rows = await Promise.all([
      db
        .select({ value: sql<number>`count(*)` })
        .from(userConfigs)
        .where(and(eq(userConfigs.panelId, panelId), eq(userConfigs.serviceId, serviceId))),
      db
        .select({ value: sql<number>`count(*)` })
        .from(purchaseIntents)
        .where(and(eq(purchaseIntents.panelId, panelId), eq(purchaseIntents.serviceId, serviceId))),
      db
        .select({ value: sql<number>`count(*)` })
        .from(trialClaims)
        .where(and(eq(trialClaims.panelId, panelId), eq(trialClaims.serviceId, serviceId))),
      db
        .select({ value: sql<number>`count(*)` })
        .from(purchaseCheckouts)
        .where(
          and(
            eq(purchaseCheckouts.panelId, panelId),
            eq(purchaseCheckouts.serviceId, serviceId),
            inArray(purchaseCheckouts.status, ['pending', 'processing', 'completed'])
          )
        ),
      db
        .select({ value: sql<number>`count(*)` })
        .from(bulkGiftJobs)
        .where(and(eq(bulkGiftJobs.panelId, panelId), eq(bulkGiftJobs.serviceId, serviceId))),
      db
        .select({ value: sql<number>`count(*)` })
        .from(bulkGiftItems)
        .where(and(eq(bulkGiftItems.panelId, panelId), eq(bulkGiftItems.serviceId, serviceId))),
      db
        .select({ value: sql<number>`count(*)` })
        .from(inventoryReservations)
        .where(
          and(
            eq(inventoryReservations.panelId, panelId),
            eq(inventoryReservations.serviceId, serviceId),
            inArray(inventoryReservations.status, ['reserved', 'committed'])
          )
        ),
    ]);
    return (
      rows.reduce((total, [row]) => total + Number(row?.value ?? 0), 0) +
      (await this.countSettingReferences(panelId, serviceId))
    );
  }

  private async countSettingReferences(
    panelId: string,
    serviceId?: number,
    dbOrTx: Pick<ReturnType<typeof getDb>, 'select'> = getDb()
  ): Promise<number> {
    const rows = await dbOrTx
      .select({ key: settings.key, value: settings.value })
      .from(settings)
      .where(
        inArray(settings.key, [
          'packages_json',
          'custom_volume_target_json',
          'custom_volume_panel_id',
          'custom_volume_service_id',
        ])
      );
    const values = Object.fromEntries(rows.map((row) => [row.key, row.value]));
    let currentCustomTarget: { panelId?: unknown; serviceId?: unknown } | undefined;
    try {
      const parsed: unknown = JSON.parse(values['custom_volume_target_json'] ?? '{}');
      if (typeof parsed === 'object' && parsed !== null) currentCustomTarget = parsed;
    } catch {
      // Invalid settings are ignored by PricingService too.
    }
    let count =
      currentCustomTarget?.panelId === panelId &&
      (serviceId === undefined || currentCustomTarget.serviceId === serviceId)
        ? 1
        : 0;
    if (
      values['custom_volume_panel_id'] === panelId &&
      (serviceId === undefined || Number(values['custom_volume_service_id']) === serviceId)
    ) {
      count += 1;
    }
    try {
      const packages: unknown = JSON.parse(values['packages_json'] ?? '[]');
      if (Array.isArray(packages)) {
        count += packages.filter(
          (pkg) =>
            typeof pkg === 'object' &&
            pkg !== null &&
            (pkg as { panelId?: unknown }).panelId === panelId &&
            (serviceId === undefined || (pkg as { serviceId?: unknown }).serviceId === serviceId)
        ).length;
      }
    } catch {
      // Invalid package JSON is ignored by PricingService too.
    }
    return count;
  }

  /**
   * Domain-level accessor for Rebecca `/api/admin` + `/api/myaccount` role limits
   * so Telegram handlers never need to call `panelRegistry.getService(...)`.
   */
  async getPanelAdminLimits(
    panelId: string,
    options: { forceRefresh?: boolean } = {}
  ): Promise<RebeccaAdminLimitsSnapshot> {
    const service = this.getService(panelId);
    return service.getAdminLimitsSnapshot(options);
  }

  /**
   * Discover services available on the remote Rebecca panel via `GET /api/v2/services`
   * and annotate each entry with its local import status.
   */
  async listRemotePanelServices(
    panelId: string,
    options: { forceRefresh?: boolean } = {}
  ): Promise<RebeccaRemotePanelServiceItem[]> {
    const service = this.getService(panelId);
    const localPanel = this.getPanel(panelId);
    const localMap = new Map(
      (localPanel?.services ?? []).map((entry) => [entry.serviceId, entry] as const)
    );

    const collected: RebeccaServiceSummary[] = [];
    const seenIds = new Set<number>();
    let offset = 0;
    const limit = 200;
    const maxPages = 5;

    for (let page = 0; page < maxPages; page += 1) {
      const response = await service.listServices({
        offset,
        limit,
        forceRefresh: options.forceRefresh && page === 0,
      });
      for (const item of response.services) {
        if (seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        collected.push(item);
      }
      offset += response.services.length;
      if (response.services.length === 0 || offset >= response.total) break;
    }

    return collected.map((item) => {
      const local = localMap.get(item.id);
      return {
        ...item,
        alreadyImported: Boolean(local),
        localName: local?.name ?? null,
        localEnabled: local ? local.enabled : null,
        localIsDefault: local?.isDefault ?? false,
      };
    });
  }

  /**
   * Synchronize local `rebecca_panel_services` rows from remote `GET /api/v2/services`.
   * Adds any missing remote services (and optionally updates names of existing ones)
   * without auto-deleting local services that may carry foreign-key references.
   */
  async syncPanelServicesFromRemote(
    panelId: string,
    options: { updateExistingNames?: boolean; actorTelegramId?: number } = {}
  ): Promise<RebeccaPanelServiceSyncResult> {
    await this.requirePanelRow(panelId);
    const remoteServices = await this.listRemotePanelServices(panelId, { forceRefresh: true });
    const brokenServices = remoteServices.filter((s) => s.broken).map((s) => s.id);
    const noHostServices = remoteServices.filter((s) => !s.has_hosts).map((s) => s.id);

    let added = 0;
    let updated = 0;
    await getDb().transaction(async (tx) => {
      const existingRows = await tx
        .select()
        .from(rebeccaPanelServices)
        .where(eq(rebeccaPanelServices.panelId, panelId));
      const existingMap = new Map(existingRows.map((row) => [row.serviceId, row] as const));
      let hasDefault = existingRows.some((row) => row.isDefault);

      for (const remote of remoteServices) {
        if (!validServiceId(remote.id)) continue;
        const normalizedName = (remote.name.trim() || `Service #${remote.id}`).slice(0, 80);
        const existing = existingMap.get(remote.id);
        if (!existing) {
          await tx
            .insert(rebeccaPanelServices)
            .values({
              panelId,
              serviceId: remote.id,
              name: normalizedName,
              enabled: true,
              isDefault: !hasDefault,
            })
            .onConflictDoNothing();
          hasDefault = true;
          added += 1;
        } else if (options.updateExistingNames && existing.name !== normalizedName) {
          await tx
            .update(rebeccaPanelServices)
            .set({ name: normalizedName, updatedAt: new Date() })
            .where(
              and(
                eq(rebeccaPanelServices.panelId, panelId),
                eq(rebeccaPanelServices.serviceId, remote.id)
              )
            );
          updated += 1;
        }
      }

      if (
        typeof options.actorTelegramId === 'number' &&
        Number.isSafeInteger(options.actorTelegramId) &&
        options.actorTelegramId > 0
      ) {
        await tx.insert(auditLogs).values({
          id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          actorTelegramId: options.actorTelegramId,
          action: 'admin_panel_services_sync',
          entityType: 'rebecca_panel',
          entityId: panelId,
          metadata: JSON.stringify({
            panelId,
            totalRemote: remoteServices.length,
            added,
            updated,
            brokenServices,
            noHostServices,
          }),
        });
      }
    });

    await this.reload();
    return {
      added,
      updated,
      totalRemote: remoteServices.length,
      brokenServices,
      noHostServices,
      services: this.getPanel(panelId)?.services ?? [],
    };
  }

  /**
   * Live panel telemetry snapshot combining `GET /api/system` and `GET /api/nodes`
   * (with automatic reseller fallback to `GET /api/myaccount/nodes` on 403/404).
   */
  async getPanelTelemetry(
    panelId: string,
    options: { forceRefresh?: boolean } = {}
  ): Promise<RebeccaPanelTelemetrySnapshot> {
    const panel = this.getPanel(panelId);
    if (!panel) throw new Error('PANEL_NOT_FOUND');
    const service = this.getService(panelId);

    const isPermissionOrMissing = (err: unknown): boolean =>
      err instanceof RebeccaApiError && (err.status === 403 || err.status === 404);

    const systemPromise =
      typeof service.getSystemStats === 'function'
        ? service.getSystemStats({ forceRefresh: options.forceRefresh }).catch((err: unknown) => {
            if (isPermissionOrMissing(err)) return null;
            throw err;
          })
        : Promise.resolve(null);

    const nodesPromise = (async (): Promise<{
      nodes: RebeccaNodeSummary[];
      accountNodes: RebeccaUserUsagePoint[];
      nodeSource: 'nodes' | 'myaccount_nodes' | 'unavailable';
    }> => {
      if (typeof service.listNodes === 'function') {
        try {
          const nodes = await service.listNodes();
          return { nodes, accountNodes: [], nodeSource: 'nodes' };
        } catch (err) {
          if (!isPermissionOrMissing(err)) throw err;
        }
      }
      if (typeof service.getMyAccountNodes === 'function') {
        try {
          const account = await service.getMyAccountNodes();
          return {
            nodes: [],
            accountNodes: account.node_usages,
            nodeSource: 'myaccount_nodes',
          };
        } catch (err) {
          if (!isPermissionOrMissing(err)) throw err;
        }
      }
      return { nodes: [], accountNodes: [], nodeSource: 'unavailable' };
    })();

    const [system, nodeResult] = await Promise.all([systemPromise, nodesPromise]);

    return {
      fetchedAt: new Date().toISOString(),
      panelId: panel.id,
      panelName: panel.name,
      credentialMode: panel.credentialMode,
      system,
      nodes: nodeResult.nodes,
      accountNodes: nodeResult.accountNodes,
      nodeSource: nodeResult.nodeSource,
    };
  }
}

function validatePanelInput(input: CreateRebeccaPanelInput): CreateRebeccaPanelInput {
  const name = input.name.trim();
  const serviceName = input.serviceName.trim();
  if (!name || name.length > 80) throw new Error('PANEL_NAME_INVALID');
  if (!serviceName || serviceName.length > 80) throw new Error('SERVICE_NAME_INVALID');
  if (!validServiceId(input.serviceId)) throw new Error('SERVICE_ID_INVALID');
  if (!input.apiKey && !input.adminPassword) throw new Error('PANEL_CREDENTIAL_MISSING');
  const maxConfigs = normalizeOptionalLimit(input.maxConfigs, 'PANEL_LIMIT_INVALID');
  const stockRemaining = normalizeOptionalLimit(input.stockRemaining, 'PANEL_LIMIT_INVALID');
  const dailyCreateLimit = normalizeOptionalLimit(input.dailyCreateLimit, 'PANEL_LIMIT_INVALID');
  return {
    ...input,
    name,
    serviceName,
    baseUrl: validateRebeccaBaseUrl(input.baseUrl),
    ...(maxConfigs !== undefined ? { maxConfigs } : {}),
    ...(stockRemaining !== undefined ? { stockRemaining } : {}),
    ...(dailyCreateLimit !== undefined ? { dailyCreateLimit } : {}),
  };
}

function normalizeOptionalLimit(
  value: number | null | undefined,
  errorCode: string
): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_SERVICE_ID) {
    throw new Error(errorCode);
  }
  return value;
}

function validServiceId(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_SERVICE_ID;
}

function positiveServiceId(value: string | undefined): number | undefined {
  if (!value || !/^[1-9]\d*$/u.test(value.trim())) return undefined;
  const parsed = Number(value);
  return validServiceId(parsed) ? parsed : undefined;
}

function isPanelRowUsable(row: {
  enabled: boolean;
  baseUrl: string | null;
  apiKeyEncrypted: string | null;
  adminPasswordEncrypted: string | null;
}): boolean {
  return (
    row.enabled &&
    Boolean(row.baseUrl) &&
    Boolean(row.apiKeyEncrypted || row.adminPasswordEncrypted)
  );
}

function isForeignKeyViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { code?: unknown; cause?: { code?: unknown } };
  return record.code === '23503' || record.cause?.code === '23503';
}
