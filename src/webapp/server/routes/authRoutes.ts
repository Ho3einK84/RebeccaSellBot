import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  MAX_TELEGRAM_INIT_DATA_LENGTH,
  validateTelegramInitData,
  type ValidatedInitData,
} from '../auth.js';
import type { AdminService } from '../../../domain/services/AdminService.js';
import type { ForcedJoinService } from '../../../domain/services/ForcedJoinService.js';
import { registrationMode } from '../../../domain/services/FeatureSettings.js';
import {
  evaluateRegistrationAccess,
  resolveRegistrationBlockedCopy,
  type ReferrerLookup,
} from '../../../domain/services/RegistrationPolicy.js';
import { resolveConfiguredSupportPayload } from '../../../domain/services/SupportDestination.js';
import type { UserService } from '../../../domain/services/UserService.js';
import type { WalletService } from '../../../domain/services/WalletService.js';
import type {
  SupportedLocale,
  TranslationService,
} from '../../../domain/services/TranslationService.js';
import { authGuard } from '../middleware/adminGuard.js';
import { createUserAccessGuard } from '../middleware/userGuard.js';
import { getAppVersionInfo, toPublicAppVersion } from '../../../infra/appVersion.js';
import { trackFunnelEvent } from '../../../domain/services/FunnelTelemetry.js';

interface ValidateRequestBody {
  initData: string;
  silentRefresh?: boolean;
}

interface LocaleRequestBody {
  locale: 'fa' | 'en';
}

function normalizeStartParamReferral(startParam: string | undefined): string | undefined {
  if (!startParam) return undefined;
  const trimmed = startParam.trim();
  if (!trimmed || !trimmed.startsWith('ref_') || trimmed.length > 128) return undefined;
  return trimmed;
}

function resolveObservedLocale(
  languageCode: string | undefined,
  defaultLocale: SupportedLocale
): SupportedLocale {
  if (!languageCode) return defaultLocale;
  const lower = languageCode.trim().toLowerCase();
  if (lower === 'fa' || lower.startsWith('fa-')) return 'fa';
  if (lower === 'en' || lower.startsWith('en-')) return 'en';
  return defaultLocale;
}

async function checkUserExists(
  userService: Pick<UserService, 'findProfile'> & Partial<Pick<UserService, 'exists'>>,
  telegramId: number
): Promise<boolean> {
  if (typeof userService.exists === 'function') {
    return userService.exists(telegramId);
  }
  if (typeof userService.findProfile === 'function') {
    return Boolean(await userService.findProfile(String(telegramId)));
  }
  return false;
}

export function registerAuthRoutes(
  app: FastifyInstance,
  options: {
    botToken: string;
    botUsername?: string;
    adminService: AdminService;
    adminIds?: number[];
    userService: UserService;
    walletService?: WalletService;
    referralService?: ReferrerLookup;
    forcedJoinService?: ForcedJoinService;
    supportUrl?: string;
    translationService: TranslationService;
    secureCookies?: boolean;
    /** Cookie `Path` attribute (`/` at root or `/<basePath>/` under a subpath). */
    cookiePath?: string;
    /** Optional subpath prefix (e.g. `/bot<12hex>`) so guard exemptions work under subpaths. */
    basePath?: string;
  }
): void {
  const cookiePath = options.cookiePath?.trim() || '/';
  const userAccessGuard = createUserAccessGuard({
    userService: options.userService,
    translationService: options.translationService,
    forcedJoinService: options.forcedJoinService,
    adminService: options.adminService,
    adminIds: options.adminIds,
    supportUrl: options.supportUrl,
    basePath: options.basePath,
  });
  // Expose the bot username for the non-Telegram guard screen CTA.
  // Outside Telegram there is no initDataUnsafe, so the WebApp cannot derive
  // the bot username from the Telegram context — the backend is the source of truth.
  app.get('/api/auth/bot-info', async (_req, reply) => {
    return reply.send({
      username: options.botUsername,
      appVersion: toPublicAppVersion(getAppVersionInfo()),
    });
  });

  const validatedInitDataCache = new WeakMap<FastifyRequest, ValidatedInitData | null>();

  const resolveValidatedInitData = (request: FastifyRequest): ValidatedInitData | null => {
    if (validatedInitDataCache.has(request)) {
      return validatedInitDataCache.get(request) ?? null;
    }
    const body = request.body as Partial<ValidateRequestBody> | undefined;
    const rawInitData = typeof body?.initData === 'string' ? body.initData : '';
    const validated = rawInitData ? validateTelegramInitData(rawInitData, options.botToken) : null;
    validatedInitDataCache.set(request, validated);
    return validated;
  };

  app.post<{ Body: ValidateRequestBody }>(
    '/api/auth/telegram-validate',
    {
      bodyLimit: 16_384,
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '1 minute',
          // Key valid Telegram HMAC signatures by verified telegramId so legitimate
          // users behind shared VPN exit IPs / CGNAT never throttle one another,
          // while invalid/forged auth attempts remain tightly throttled per IP.
          keyGenerator: (req) => {
            const validated = resolveValidatedInitData(req);
            if (validated && Number.isSafeInteger(validated.user.id) && validated.user.id > 0) {
              return `/api/auth/telegram-validate:tg:${validated.user.id}`;
            }
            const clientIp = req.ip || req.raw.socket?.remoteAddress || '127.0.0.1';
            return `/api/auth/telegram-validate:invalid:ip:${clientIp}`;
          },
        },
      },
      schema: {
        body: {
          type: 'object',
          required: ['initData'],
          properties: {
            initData: {
              type: 'string',
              minLength: 1,
              maxLength: MAX_TELEGRAM_INIT_DATA_LENGTH,
            },
            silentRefresh: {
              type: 'boolean',
            },
          },
        },
      },
    },
    async (request, reply) => {
      const validated = resolveValidatedInitData(request);
      if (!validated) {
        return reply.code(401).send({ error: 'Invalid or expired Telegram authorization data' });
      }

      const telegramId = validated.user.id;
      const isAdmin = options.adminService.isAdmin(telegramId);
      const role: 'admin' | 'user' = isAdmin ? 'admin' : 'user';
      const defaultLocale = options.translationService.getDefaultLocale();
      const startParam = validated.rawParams.start_param?.trim() || undefined;
      const referralCode = normalizeStartParamReferral(startParam);

      const languageSelectionEnabled = options.translationService.getSettingBool(
        'language_selection_enabled',
        true
      );
      const observedLocale = languageSelectionEnabled
        ? resolveObservedLocale(validated.user.language_code, defaultLocale)
        : defaultLocale;

      if (!isAdmin && typeof options.userService.isBanned === 'function') {
        const banned = await options.userService.isBanned(telegramId);
        if (banned) {
          const support = resolveConfiguredSupportPayload({
            translationService: options.translationService,
            supportUrl: options.supportUrl,
            fallbackAdminId: options.adminService?.adminIds?.[0],
          });
          return reply.code(403).send({
            error: 'User is banned',
            code: 'USER_BANNED',
            ...(support.supportEnabled && support.supportUrl
              ? {
                  supportUrl: support.supportUrl,
                  supportUsername: support.supportUsername,
                  supportLabel: support.supportLabel,
                }
              : {}),
          });
        }
      }

      // Enforce new-user registration policy BEFORE creating a user row or issuing JWT.
      const mode =
        typeof options.translationService.getSetting === 'function'
          ? registrationMode(options.translationService)
          : 'open';
      if (!isAdmin && mode !== 'open') {
        const userExists = await checkUserExists(options.userService, telegramId);
        const access = await evaluateRegistrationAccess({
          telegramId,
          isAdmin: false,
          userExists,
          settings: options.translationService,
          referralCode,
          referralService: options.referralService,
        });
        if (!access.allowed) {
          const copy = resolveRegistrationBlockedCopy(
            options.translationService,
            observedLocale,
            access.reason
          );
          const support = resolveConfiguredSupportPayload({
            translationService: options.translationService,
            supportUrl: options.supportUrl,
            fallbackAdminId: options.adminService?.adminIds?.[0],
            blankWhenDisabled: true,
          });
          return reply.code(403).send({
            error: copy.message,
            code: access.code,
            title: copy.title,
            message: copy.message,
            locale: observedLocale,
            registrationMode: mode,
            supportUrl: support.supportUrl,
            supportUsername: support.supportUsername,
            supportLabel: support.supportLabel,
            supportEnabled: support.supportEnabled,
          });
        }
      }

      // Persist Telegram profile metadata & first-touch referral attribution when a user
      // enters via WebApp (e.g. direct `t.me/bot/app?startapp=ref_...` link).
      if (typeof options.walletService?.getOrCreateUser === 'function') {
        try {
          await options.walletService.getOrCreateUser(
            telegramId,
            validated.user.username ?? null,
            validated.user.first_name ?? null,
            validated.user.last_name ?? null,
            referralCode,
            resolveObservedLocale(validated.user.language_code, defaultLocale),
            referralCode ? 'webapp_referral' : 'webapp'
          );
        } catch {
          // Non-fatal: do not block WebApp auth if profile sync fails in degraded state
        }
      }

      const token = app.jwt.sign({ telegramId, role }, { expiresIn: '12h' });

      const isSecureCookie = options.secureCookies ?? process.env.NODE_ENV === 'production';
      reply.setCookie('session', token, {
        path: cookiePath,
        httpOnly: true,
        secure: isSecureCookie,
        // Telegram Mini App webviews / desktop frames issue cross-site requests when
        // embedded over HTTPS, so SameSite=None (+ Secure + Partitioned/CHIPS) is
        // required in production while plain-HTTP local dev uses Lax.
        sameSite: isSecureCookie ? 'none' : 'lax',
        partitioned: isSecureCookie,
        maxAge: 12 * 3600,
      });

      const userLocale = await options.userService.getLocale(telegramId);
      const locale = userLocale ?? defaultLocale;

      const appVersion = getAppVersionInfo();
      const isSilentRefresh =
        request.body?.silentRefresh === true || request.headers['x-auth-refresh'] === '1';
      if (role !== 'admin' && !isSilentRefresh) {
        trackFunnelEvent('webapp_open');
      }
      return reply.code(200).send({
        token,
        role,
        user: validated.user,
        locale,
        languageSelectionEnabled,
        botUsername: options.botUsername,
        appVersion: role === 'admin' ? appVersion : toPublicAppVersion(appVersion),
        ...(startParam ? { startParam } : {}),
      });
    }
  );

  app.post('/api/auth/logout', async (_request, reply) => {
    const isSecureCookie = options.secureCookies ?? process.env.NODE_ENV === 'production';
    reply.clearCookie('session', {
      path: cookiePath,
      httpOnly: true,
      secure: isSecureCookie,
      sameSite: isSecureCookie ? 'none' : 'lax',
      partitioned: isSecureCookie,
    });
    return reply.code(200).send({ success: true });
  });

  app.post<{ Body: LocaleRequestBody }>(
    '/api/user/locale',
    {
      preHandler: [authGuard, userAccessGuard],
      schema: {
        body: {
          type: 'object',
          required: ['locale'],
          properties: {
            locale: { type: 'string', enum: ['fa', 'en'] },
          },
        },
      },
    },
    async (request, reply) => {
      const languageSelectionEnabled = options.translationService.getSettingBool(
        'language_selection_enabled',
        true
      );

      if (!languageSelectionEnabled) {
        return reply.code(403).send({ error: 'Language selection is disabled' });
      }

      const { locale } = request.body;
      const telegramId = request.userSession?.telegramId;
      if (!telegramId) {
        return reply.code(401).send({ error: 'Unauthorized' });
      }

      const isAdmin = Boolean(options.adminService?.isAdmin?.(telegramId));
      const mode =
        typeof options.translationService.getSetting === 'function'
          ? registrationMode(options.translationService)
          : 'open';
      if (!isAdmin && mode !== 'open') {
        const userExists = await checkUserExists(options.userService, telegramId);
        if (!userExists) {
          const reason = mode === 'closed' ? 'closed' : 'invite_only';
          const copy = resolveRegistrationBlockedCopy(options.translationService, locale, reason);
          return reply.code(403).send({
            error: copy.message,
            code: mode === 'closed' ? 'REGISTRATION_CLOSED' : 'REGISTRATION_INVITE_ONLY',
            title: copy.title,
            message: copy.message,
            locale,
            registrationMode: mode,
          });
        }
      }

      // Ensure local user row exists before updating locale (fixes first-visit race)
      if (typeof options.walletService?.getOrCreateUser === 'function') {
        try {
          await options.walletService.getOrCreateUser(
            telegramId,
            undefined,
            undefined,
            undefined,
            undefined,
            locale,
            'webapp'
          );
        } catch {
          // Best-effort ensure; updateLocale below still runs
        }
      }

      await options.userService.updateLocale(telegramId, locale);
      options.walletService?.invalidateUserCache?.(telegramId);

      return reply.code(200).send({
        success: true,
        locale,
      });
    }
  );
}
