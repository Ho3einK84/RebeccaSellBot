import path from 'node:path';
import { z } from 'zod';
import dotenv from 'dotenv';
import { validateRebeccaBaseUrl } from './rebeccaBaseUrl.js';
import {
  extractBasePathFromUrl,
  joinBasePath,
  normalizeBasePath,
  stripBasePath,
} from './appBasePath.js';

dotenv.config();

const positiveIntegerSchema = (name: string, defaultValue?: number) =>
  z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim();
      if (!trimmed && defaultValue !== undefined) {
        return String(defaultValue);
      }
      return trimmed;
    })
    .pipe(
      z
        .string({ message: `${name} is required` })
        .regex(/^[1-9]\d*$/, `${name} must be a positive integer`)
        .transform((value) => Number(value))
        .pipe(z.number().int().safe().positive(`${name} must be a positive integer`))
    );

const optionalPositiveIntegerSchema = (name: string) =>
  z
    .string()
    .optional()
    .transform((value) => {
      const trimmed = value?.trim();
      return trimmed ? trimmed : undefined;
    })
    .pipe(
      z
        .string()
        .regex(/^[1-9]\d*$/, `${name} must be a positive integer`)
        .transform((value) => Number(value))
        .pipe(z.number().int().safe().positive(`${name} must be a positive integer`))
        .optional()
    );

const portRange = (name: string) =>
  optionalPositiveIntegerSchema(name).pipe(
    z.number().max(65_535, `${name} is out of range`).optional()
  );

const optionalSecretSchema = z
  .string()
  .optional()
  .transform((value) => value?.trim() || undefined);

const optionalBooleanSchema = (name: string, defaultValue: boolean) =>
  z
    .string()
    .optional()
    .transform((value, ctx) => {
      const trimmed = value?.trim().toLowerCase();
      if (!trimmed) return defaultValue;
      if (trimmed === 'true' || trimmed === '1') return true;
      if (trimmed === 'false' || trimmed === '0') return false;
      ctx.addIssue({
        code: 'custom',
        message: `${name} must be a boolean (true/false/1/0)`,
      });
      return z.NEVER;
    });

const panelCredentialsKeySchema = optionalSecretSchema.refine(
  (value) => !value || (value.length >= 32 && value.length <= 512),
  'PANEL_CREDENTIALS_KEY must contain 32–512 characters'
);

const optionalStringWithDefault = (defaultValue: string) =>
  z
    .string()
    .optional()
    .transform((value) => value?.trim() || defaultValue);

const configSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    EXTERNAL_APP_MODE: z
      .string()
      .optional()
      .transform((value) => value?.trim().toLowerCase() || 'none')
      .pipe(z.enum(['none', 'rebecca'])),
    APP_BASE_PATH: z
      .string()
      .optional()
      .transform((value, ctx) => {
        if (value === undefined) return undefined;
        const trimmed = value.trim();
        if (!trimmed) return undefined;
        try {
          return normalizeBasePath(trimmed);
        } catch {
          ctx.addIssue({
            code: 'custom',
            message: 'APP_BASE_PATH must be a clean URL subpath without traversal segments',
          });
          return z.NEVER;
        }
      }),
    WEBHOOK_AUTO_REGISTER: optionalBooleanSchema('WEBHOOK_AUTO_REGISTER', true),
    ALLOW_LOCAL_REBECCA_API: optionalBooleanSchema('ALLOW_LOCAL_REBECCA_API', false),
    HOST: optionalSecretSchema,
    BOT_TOKEN: z.string().min(1, 'BOT_TOKEN is required'),
    ADMIN_IDS: z
      .string()
      .optional()
      .transform((value, ctx) => {
        if (!value || !value.trim()) return [];
        const rawIds = value.split(',').map((rawId) => rawId.trim());
        const invalidIds = rawIds.filter(
          (rawId) => !/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(Number(rawId))
        );
        if (invalidIds.length > 0) {
          ctx.addIssue({
            code: 'custom',
            message: 'ADMIN_IDS must contain only positive integer IDs',
          });
          return z.NEVER;
        }
        return rawIds.map(Number);
      })
      .pipe(z.array(z.number().int().positive())),
    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
    DATABASE_POOL_SIZE: positiveIntegerSchema('DATABASE_POOL_SIZE', 20).pipe(
      z.number().max(100, 'DATABASE_POOL_SIZE is out of range')
    ),
    // Legacy single-panel bootstrap only. A fresh installation may leave all
    // Rebecca values empty and configure one or more panels from Telegram.
    REBECCA_API_URL: optionalSecretSchema,
    REBECCA_API_KEY: optionalSecretSchema,
    REBECCA_ADMIN_USERNAME: optionalStringWithDefault('admin'),
    REBECCA_ADMIN_PASSWORD: optionalSecretSchema,
    REBECCA_SERVICE_ID: positiveIntegerSchema('REBECCA_SERVICE_ID', 1).pipe(
      z.number().max(2_147_483_647, 'REBECCA_SERVICE_ID is out of range')
    ),
    PANEL_CREDENTIALS_KEY: panelCredentialsKeySchema,
    PORT: portRange('PORT'),
    HEALTH_CHECK_PORT: portRange('HEALTH_CHECK_PORT'),
    DEFAULT_LOCALE: z.enum(['fa', 'en']).default('fa'),
    TIMEZONE: optionalSecretSchema,
    LOG_LEVEL: z
      .string()
      .optional()
      .transform((value) => value?.trim().toLowerCase() || undefined)
      .pipe(z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional()),
    INSTANCE_NAME: optionalStringWithDefault('main'),
    SUPPORT_URL: z
      .string()
      .optional()
      .transform((val) => {
        const trimmed = val?.trim();
        return trimmed ? trimmed : undefined;
      })
      .pipe(
        z
          .string()
          .url('SUPPORT_URL must be a valid URL')
          .startsWith('https://', 'SUPPORT_URL must start with https://')
          .optional()
      ),
    BOT_DELIVERY_MODE: z.enum(['polling', 'webhook']).optional(),
    WEBHOOK_URL: z
      .string()
      .optional()
      .transform((val) => val?.trim() || undefined)
      .refine((val) => {
        if (!val) return true;
        if (!val.startsWith('https://')) return false;
        try {
          new URL(val);
          return true;
        } catch {
          return false;
        }
      }, 'WEBHOOK_URL must be a valid HTTPS URL'),
    WEBHOOK_SECRET_TOKEN: optionalSecretSchema,
    WEBHOOK_PORT: portRange('WEBHOOK_PORT'),
    WEBHOOK_HOST_PORT: portRange('WEBHOOK_HOST_PORT'),
    WEBHOOK_PATH: z
      .string()
      .optional()
      .transform((val) => {
        const trimmed = val?.trim();
        if (!trimmed) return undefined;
        const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
        return withLeading.replace(/\/+$/u, '') || '/';
      }),
    WEBHOOK_HOST: optionalSecretSchema,
    REBECCA_WEBHOOK_SECRET: optionalSecretSchema,
    REBECCA_WEBHOOK_PATH: z
      .string()
      .optional()
      .transform((val) => {
        const trimmed = val?.trim();
        if (!trimmed) return '/api/rebecca-webhook';
        const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
        return withLeading.replace(/\/+$/u, '') || '/';
      }),
    WEBAPP_URL: z
      .string()
      .optional()
      .transform((val) => val?.trim() || undefined)
      .refine((val) => {
        if (!val) return true;
        if (!val.startsWith('https://')) return false;
        try {
          new URL(val);
          return true;
        } catch {
          return false;
        }
      }, 'WEBAPP_URL must be a valid HTTPS URL'),
    WEBAPP_PORT: portRange('WEBAPP_PORT'),
    WEBAPP_HOST_PORT: portRange('WEBAPP_HOST_PORT'),
    WEBAPP_HOST: optionalSecretSchema,
    ADMIN_SESSION_SECRET: optionalSecretSchema,
    BACKUP_ENCRYPTION_PASSPHRASE: optionalSecretSchema,
    TRUST_PROXY: z
      .string()
      .optional()
      .transform((val) => {
        const trimmed = val?.trim();
        if (!trimmed) return undefined;
        const lower = trimmed.toLowerCase();
        if (lower === 'true') return true;
        if (lower === 'false') return false;
        return trimmed;
      }),
    CORS_ALLOW_ALL: z
      .string()
      .optional()
      .transform((val) => {
        const lower = val?.trim().toLowerCase();
        return lower === 'true' || lower === '1';
      }),
    ADMIN_ALERT_COOLDOWN_MINUTES: positiveIntegerSchema('ADMIN_ALERT_COOLDOWN_MINUTES', 15).pipe(
      z.number().max(1440, 'ADMIN_ALERT_COOLDOWN_MINUTES is out of range')
    ),
    PRUNE_AUDIT_LOGS_DAYS: positiveIntegerSchema('PRUNE_AUDIT_LOGS_DAYS', 180).pipe(
      z
        .number()
        .min(7, 'PRUNE_AUDIT_LOGS_DAYS is out of range')
        .max(3650, 'PRUNE_AUDIT_LOGS_DAYS is out of range')
    ),
    PRUNE_SESSIONS_DAYS: positiveIntegerSchema('PRUNE_SESSIONS_DAYS', 30).pipe(
      z
        .number()
        .min(1, 'PRUNE_SESSIONS_DAYS is out of range')
        .max(3650, 'PRUNE_SESSIONS_DAYS is out of range')
    ),
    PRUNE_CHECKOUTS_DAYS: positiveIntegerSchema('PRUNE_CHECKOUTS_DAYS', 7).pipe(
      z
        .number()
        .min(1, 'PRUNE_CHECKOUTS_DAYS is out of range')
        .max(3650, 'PRUNE_CHECKOUTS_DAYS is out of range')
    ),
    PRUNE_FORAPP_DEPOSITS_DAYS: positiveIntegerSchema('PRUNE_FORAPP_DEPOSITS_DAYS', 90).pipe(
      z
        .number()
        .min(7, 'PRUNE_FORAPP_DEPOSITS_DAYS is out of range')
        .max(3650, 'PRUNE_FORAPP_DEPOSITS_DAYS is out of range')
    ),
    PRUNE_BROADCASTS_DAYS: positiveIntegerSchema('PRUNE_BROADCASTS_DAYS', 60).pipe(
      z
        .number()
        .min(7, 'PRUNE_BROADCASTS_DAYS is out of range')
        .max(3650, 'PRUNE_BROADCASTS_DAYS is out of range')
    ),
    PRUNE_BULK_GIFTS_DAYS: positiveIntegerSchema('PRUNE_BULK_GIFTS_DAYS', 60).pipe(
      z
        .number()
        .min(7, 'PRUNE_BULK_GIFTS_DAYS is out of range')
        .max(3650, 'PRUNE_BULK_GIFTS_DAYS is out of range')
    ),
    PRUNE_SCHEDULED_DELETIONS_DAYS: positiveIntegerSchema('PRUNE_SCHEDULED_DELETIONS_DAYS', 7).pipe(
      z
        .number()
        .min(1, 'PRUNE_SCHEDULED_DELETIONS_DAYS is out of range')
        .max(3650, 'PRUNE_SCHEDULED_DELETIONS_DAYS is out of range')
    ),
    PRUNE_TERMINAL_PAYMENT_ORDERS_DAYS: positiveIntegerSchema(
      'PRUNE_TERMINAL_PAYMENT_ORDERS_DAYS',
      90
    ).pipe(
      z
        .number()
        .min(7, 'PRUNE_TERMINAL_PAYMENT_ORDERS_DAYS is out of range')
        .max(3650, 'PRUNE_TERMINAL_PAYMENT_ORDERS_DAYS is out of range')
    ),
    PRUNE_NOTIFICATION_DELIVERIES_DAYS: positiveIntegerSchema(
      'PRUNE_NOTIFICATION_DELIVERIES_DAYS',
      90
    ).pipe(
      z
        .number()
        .min(7, 'PRUNE_NOTIFICATION_DELIVERIES_DAYS is out of range')
        .max(3650, 'PRUNE_NOTIFICATION_DELIVERIES_DAYS is out of range')
    ),
    PRUNE_INVENTORY_RESERVATIONS_DAYS: positiveIntegerSchema(
      'PRUNE_INVENTORY_RESERVATIONS_DAYS',
      30
    ).pipe(
      z
        .number()
        .min(7, 'PRUNE_INVENTORY_RESERVATIONS_DAYS is out of range')
        .max(3650, 'PRUNE_INVENTORY_RESERVATIONS_DAYS is out of range')
    ),
    PRUNE_PENDING_USERNAME_GRANTS_DAYS: positiveIntegerSchema(
      'PRUNE_PENDING_USERNAME_GRANTS_DAYS',
      60
    ).pipe(
      z
        .number()
        .min(7, 'PRUNE_PENDING_USERNAME_GRANTS_DAYS is out of range')
        .max(3650, 'PRUNE_PENDING_USERNAME_GRANTS_DAYS is out of range')
    ),
    PRUNE_CHANNEL_POSTS_DAYS: positiveIntegerSchema('PRUNE_CHANNEL_POSTS_DAYS', 90).pipe(
      z
        .number()
        .min(7, 'PRUNE_CHANNEL_POSTS_DAYS is out of range')
        .max(3650, 'PRUNE_CHANNEL_POSTS_DAYS is out of range')
    ),
    PRUNE_RECONCILIATION_ISSUES_DAYS: positiveIntegerSchema(
      'PRUNE_RECONCILIATION_ISSUES_DAYS',
      30
    ).pipe(
      z
        .number()
        .min(7, 'PRUNE_RECONCILIATION_ISSUES_DAYS is out of range')
        .max(3650, 'PRUNE_RECONCILIATION_ISSUES_DAYS is out of range')
    ),
    PRUNE_ANALYTICS_DAYS: positiveIntegerSchema('PRUNE_ANALYTICS_DAYS', 730).pipe(
      z
        .number()
        .min(30, 'PRUNE_ANALYTICS_DAYS is out of range')
        .max(3650, 'PRUNE_ANALYTICS_DAYS is out of range')
    ),
    REGISTRY_DIR: optionalSecretSchema,
    WEBAPP_TARGET_URL: z
      .string()
      .optional()
      .transform((val) => val?.trim() || undefined)
      .refine((val) => {
        if (!val) return true;
        try {
          const u = new URL(val);
          return u.protocol === 'http:' || u.protocol === 'https:';
        } catch {
          return false;
        }
      }, 'WEBAPP_TARGET_URL must be a valid HTTP/HTTPS URL'),
  })
  .transform((val, ctx) => {
    const isRebeccaExternalApp = val.EXTERNAL_APP_MODE === 'rebecca';
    const rawDeliveryMode = val.BOT_DELIVERY_MODE;

    let normalizedRebeccaApiUrl: string | undefined;
    if (val.REBECCA_API_URL) {
      try {
        normalizedRebeccaApiUrl = validateRebeccaBaseUrl(val.REBECCA_API_URL, {
          allowLocalLoopback: val.ALLOW_LOCAL_REBECCA_API,
        });
      } catch {
        ctx.addIssue({
          code: 'custom',
          path: ['REBECCA_API_URL'],
          message: val.ALLOW_LOCAL_REBECCA_API
            ? 'REBECCA_API_URL must be a clean public HTTPS origin or loopback URL'
            : 'REBECCA_API_URL must be a clean HTTPS origin URL',
        });
      }
    }

    let derivedBasePath = '';
    if (val.APP_BASE_PATH !== undefined) {
      derivedBasePath = val.APP_BASE_PATH;
    } else if (val.WEBAPP_URL) {
      try {
        derivedBasePath = extractBasePathFromUrl(val.WEBAPP_URL);
      } catch {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBAPP_URL'],
          message: 'WEBAPP_URL contains an invalid subpath',
        });
      }
    }

    const effectiveMode: 'polling' | 'webhook' = isRebeccaExternalApp
      ? 'webhook'
      : (val.BOT_DELIVERY_MODE ?? (val.WEBHOOK_URL ? 'webhook' : 'polling'));

    let effectivePath = val.WEBHOOK_PATH;
    if (!effectivePath) {
      if (val.WEBHOOK_URL) {
        try {
          const parsed = new URL(val.WEBHOOK_URL);
          const normalizedPathname = parsed.pathname.replace(/\/+$/u, '') || '/';
          if (normalizedPathname !== '/') {
            effectivePath = normalizedPathname;
          }
        } catch {
          // ignore
        }
      }
      effectivePath = effectivePath || '/webhook';
    }

    let effectiveWebhookUrl = val.WEBHOOK_URL;
    if (isRebeccaExternalApp && !effectiveWebhookUrl && val.WEBAPP_URL) {
      try {
        const parsedWebApp = new URL(val.WEBAPP_URL);
        const fullWebhookPath = joinBasePath(derivedBasePath, effectivePath);
        effectiveWebhookUrl = `${parsedWebApp.origin}${fullWebhookPath}`;
      } catch {
        // WEBAPP_URL validation errors are reported by the field schema
      }
    }

    const hasExplicitSubPorts =
      val.WEBAPP_PORT !== undefined ||
      val.WEBHOOK_PORT !== undefined ||
      val.HEALTH_CHECK_PORT !== undefined;
    const unifiedHttpServer =
      isRebeccaExternalApp || (val.PORT !== undefined && !hasExplicitSubPorts);

    let effectiveWebAppPort: number;
    let effectiveHealthPort: number;
    let effectiveWebhookPort: number;
    if (unifiedHttpServer) {
      const unifiedPort = val.PORT ?? val.WEBAPP_PORT ?? 3000;
      effectiveWebAppPort = unifiedPort;
      effectiveHealthPort = unifiedPort;
      effectiveWebhookPort = unifiedPort;
    } else {
      effectiveWebAppPort = val.WEBAPP_PORT ?? 3002;
      effectiveHealthPort = val.HEALTH_CHECK_PORT ?? val.PORT ?? 3001;
      effectiveWebhookPort = val.WEBHOOK_PORT ?? val.PORT ?? 3000;
    }

    const effectiveWebhookHostPort = val.WEBHOOK_HOST_PORT ?? effectiveWebhookPort;
    const effectiveWebAppHostPort = val.WEBAPP_HOST_PORT ?? effectiveWebAppPort;
    const defaultUnifiedHost = isRebeccaExternalApp ? '127.0.0.1' : '0.0.0.0';
    const effectiveWebAppHost =
      val.WEBAPP_HOST ?? (unifiedHttpServer ? (val.HOST ?? defaultUnifiedHost) : '0.0.0.0');
    const effectiveWebhookHost = val.WEBHOOK_HOST ?? val.HOST ?? defaultUnifiedHost;
    const effectiveRegistryDir =
      val.REGISTRY_DIR ??
      (isRebeccaExternalApp ? path.resolve(process.cwd(), 'data/registry') : '/app/data/registry');

    return {
      ...val,
      REBECCA_API_URL: normalizedRebeccaApiUrl,
      APP_BASE_PATH: derivedBasePath,
      UNIFIED_HTTP_SERVER: unifiedHttpServer,
      WEBAPP_PORT: effectiveWebAppPort,
      HEALTH_CHECK_PORT: effectiveHealthPort,
      WEBHOOK_PORT: effectiveWebhookPort,
      WEBHOOK_HOST_PORT: effectiveWebhookHostPort,
      WEBAPP_HOST_PORT: effectiveWebAppHostPort,
      WEBAPP_HOST: effectiveWebAppHost,
      WEBHOOK_HOST: effectiveWebhookHost,
      REGISTRY_DIR: effectiveRegistryDir,
      BOT_DELIVERY_MODE: effectiveMode,
      WEBHOOK_URL: effectiveWebhookUrl,
      WEBHOOK_PATH: effectivePath,
      __rawDeliveryMode: rawDeliveryMode,
    };
  })
  .superRefine((value, ctx) => {
    if (value.NODE_ENV === 'production' && !value.PANEL_CREDENTIALS_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['PANEL_CREDENTIALS_KEY'],
        message: 'PANEL_CREDENTIALS_KEY is required in production',
      });
    }
    if (value.EXTERNAL_APP_MODE === 'rebecca') {
      if (value.__rawDeliveryMode === 'polling') {
        ctx.addIssue({
          code: 'custom',
          path: ['BOT_DELIVERY_MODE'],
          message: 'BOT_DELIVERY_MODE must be "webhook" when EXTERNAL_APP_MODE=rebecca',
        });
      }
      if (!value.WEBAPP_URL) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBAPP_URL'],
          message: 'WEBAPP_URL is required when EXTERNAL_APP_MODE=rebecca',
        });
      }
    }
    if (value.BOT_DELIVERY_MODE === 'webhook') {
      if (!value.WEBHOOK_URL) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBHOOK_URL'],
          message: 'WEBHOOK_URL is required when webhook delivery is enabled',
        });
      }
      if (!value.WEBHOOK_SECRET_TOKEN) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBHOOK_SECRET_TOKEN'],
          message: 'WEBHOOK_SECRET_TOKEN is required when webhook delivery is enabled',
        });
      } else if (!/^[A-Za-z0-9_-]{1,256}$/.test(value.WEBHOOK_SECRET_TOKEN)) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBHOOK_SECRET_TOKEN'],
          message:
            'WEBHOOK_SECRET_TOKEN must contain only 1–256 alphanumeric characters, underscores, or hyphens',
        });
      }
      if (!value.UNIFIED_HTTP_SERVER && value.WEBHOOK_PORT === value.HEALTH_CHECK_PORT) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBHOOK_PORT'],
          message: 'WEBHOOK_PORT must differ from HEALTH_CHECK_PORT',
        });
      }
      if (
        value.UNIFIED_HTTP_SERVER &&
        stripBasePath(value.APP_BASE_PATH, value.WEBHOOK_PATH) === '/'
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBHOOK_PATH'],
          message: 'WEBHOOK_PATH must be a non-root route path when unified HTTP server is enabled',
        });
      }
    }
    if (
      (value.UNIFIED_HTTP_SERVER || value.WEBAPP_URL) &&
      stripBasePath(value.APP_BASE_PATH, value.REBECCA_WEBHOOK_PATH) === '/'
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['REBECCA_WEBHOOK_PATH'],
        message: 'REBECCA_WEBHOOK_PATH must be a non-root route path',
      });
    }
    if (value.WEBAPP_URL) {
      if (value.EXTERNAL_APP_MODE === 'rebecca') {
        if (value.ADMIN_SESSION_SECRET && value.ADMIN_SESSION_SECRET.length < 32) {
          ctx.addIssue({
            code: 'custom',
            path: ['ADMIN_SESSION_SECRET'],
            message:
              'ADMIN_SESSION_SECRET must contain at least 32 characters when WEBAPP_URL is configured',
          });
        }
      } else if (!value.ADMIN_SESSION_SECRET || value.ADMIN_SESSION_SECRET.length < 32) {
        ctx.addIssue({
          code: 'custom',
          path: ['ADMIN_SESSION_SECRET'],
          message:
            'ADMIN_SESSION_SECRET must contain at least 32 characters when WEBAPP_URL is configured',
        });
      }
      if (!value.UNIFIED_HTTP_SERVER && value.WEBAPP_PORT === value.HEALTH_CHECK_PORT) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBAPP_PORT'],
          message: 'WEBAPP_PORT must differ from HEALTH_CHECK_PORT',
        });
      }
      if (
        !value.UNIFIED_HTTP_SERVER &&
        value.BOT_DELIVERY_MODE === 'webhook' &&
        value.WEBAPP_PORT === value.WEBHOOK_PORT
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBAPP_PORT'],
          message: 'WEBAPP_PORT must differ from WEBHOOK_PORT',
        });
      }
    }
    if (!value.REBECCA_API_URL) return;
    if (value.REBECCA_API_KEY || value.REBECCA_ADMIN_PASSWORD) return;
    if (value.NODE_ENV !== 'production') return;

    ctx.addIssue({
      code: 'custom',
      path: ['REBECCA_API_KEY'],
      message: 'REBECCA_API_KEY or REBECCA_ADMIN_PASSWORD is required in production',
    });
  })
  .transform(({ __rawDeliveryMode: _, ...clean }) => clean);

export type Config = z.infer<typeof configSchema>;

let parsedConfig: Config | null = null;

export function resetConfigForTesting(): void {
  parsedConfig = null;
}

export function loadConfig(): Config {
  if (parsedConfig) return parsedConfig;
  const result = configSchema.safeParse(process.env);
  if (!result.success) {
    console.error('Invalid environment variables:', result.error.flatten().fieldErrors);
    throw new Error('Invalid environment configuration');
  }
  parsedConfig = result.data;
  return parsedConfig;
}
