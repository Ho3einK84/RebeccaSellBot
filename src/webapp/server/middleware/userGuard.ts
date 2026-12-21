import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AdminService } from '../../../domain/services/AdminService.js';
import { registrationMode } from '../../../domain/services/FeatureSettings.js';
import type { ForcedJoinService } from '../../../domain/services/ForcedJoinService.js';
import { resolveRegistrationBlockedCopy } from '../../../domain/services/RegistrationPolicy.js';
import type { TranslationService } from '../../../domain/services/TranslationService.js';
import type { UserService } from '../../../domain/services/UserService.js';
import { resolveConfiguredSupportPayload } from '../../../domain/services/SupportDestination.js';
import { normalizeBasePath, stripBasePath } from '../../../infra/appBasePath.js';

export interface UserGuardDeps {
  userService: Pick<UserService, 'isBanned'> &
    Partial<Pick<UserService, 'exists' | 'findProfile' | 'getLocale'>>;
  translationService?: TranslationService;
  forcedJoinService?: ForcedJoinService;
  adminService?: AdminService;
  adminIds?: number[];
  supportUrl?: string;
  basePath?: string;
}

export function createUserAccessGuard(deps: UserGuardDeps) {
  const normalizedBasePath = deps.basePath ? normalizeBasePath(deps.basePath) : '';
  const resolveSupportPayload = () => {
    const { supportEnabled, supportUrl, supportUsername, supportLabel } =
      resolveConfiguredSupportPayload({
        translationService: deps.translationService,
        supportUrl: deps.supportUrl,
        fallbackAdminId: deps.adminService?.adminIds?.[0] ?? deps.adminIds?.[0],
        blankWhenDisabled: true,
      });
    return { supportEnabled, supportUrl, supportUsername, supportLabel };
  };

  return async function userAccessGuard(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    const telegramId = request.userSession?.telegramId;
    if (!telegramId) {
      await reply.code(401).send({ error: 'Unauthorized' });
      return;
    }

    // 1. Check ban status first (banned users always get 403 USER_BANNED with support info)
    if (await deps.userService.isBanned?.(telegramId)) {
      const support = resolveSupportPayload();
      await reply.code(403).send({
        error: 'User is banned',
        code: 'USER_BANNED',
        supportUrl: support.supportUrl,
        supportUsername: support.supportUsername,
        supportLabel: support.supportLabel,
        supportEnabled: support.supportEnabled,
      });
      return;
    }

    // 2. Maintenance mode check (`bot_enabled = false`) — mirrors Telegram botRuntime.ts
    // Admins bypass maintenance mode so they can still inspect/test the User Portal.
    const isAdmin =
      Boolean(deps.adminService?.isAdmin?.(telegramId)) ||
      Boolean(deps.adminIds?.includes(telegramId));

    if (!isAdmin && typeof deps.translationService?.getSettingBool === 'function') {
      const botEnabled = deps.translationService.getSettingBool('bot_enabled', true);
      if (!botEnabled) {
        const support = resolveSupportPayload();
        await reply.code(503).send({
          error: 'Service is currently under maintenance',
          code: 'MAINTENANCE_MODE',
          supportUrl: support.supportUrl,
          supportUsername: support.supportUsername,
          supportLabel: support.supportLabel,
          supportEnabled: support.supportEnabled,
        });
        return;
      }
    }

    // 3. New-user registration control (`open` / `invite_only` / `closed`).
    // Admins and already-registered users are never blocked.
    if (
      !isAdmin &&
      deps.translationService &&
      typeof deps.translationService.getSetting === 'function'
    ) {
      const mode = registrationMode(deps.translationService);
      if (mode !== 'open') {
        const userExists =
          typeof deps.userService.exists === 'function'
            ? await deps.userService.exists(telegramId)
            : typeof deps.userService.findProfile === 'function'
              ? Boolean(await deps.userService.findProfile(String(telegramId)))
              : true;

        if (!userExists) {
          const locale =
            typeof deps.translationService.getDefaultLocale === 'function'
              ? deps.translationService.getDefaultLocale()
              : 'fa';
          const reason = mode === 'closed' ? 'closed' : 'invite_only';
          const copy = resolveRegistrationBlockedCopy(deps.translationService, locale, reason);
          const support = resolveSupportPayload();
          await reply.code(403).send({
            error: copy.message,
            code: mode === 'closed' ? 'REGISTRATION_CLOSED' : 'REGISTRATION_INVITE_ONLY',
            title: copy.title,
            message: copy.message,
            locale,
            registrationMode: mode,
            supportUrl: support.supportUrl,
            supportUsername: support.supportUsername,
            supportLabel: support.supportLabel,
            supportEnabled: support.supportEnabled,
          });
          return;
        }
      }
    }

    // 4. Forced channel membership check for global (`all`) scope.
    // Admins bypass, and the re-check endpoint stays reachable while locked
    // (including when mounted under a subpath like `/bot<12hex>` in External App mode).
    const rawRoutePath =
      (request.routeOptions?.url ?? request.url.split('?')[0] ?? '').replace(/\/+$/u, '') || '/';
    const routePath = normalizedBasePath
      ? stripBasePath(normalizedBasePath, rawRoutePath)
      : rawRoutePath;
    if (
      !isAdmin &&
      deps.forcedJoinService &&
      routePath !== '/api/user/forced-join/check' &&
      routePath !== '/api/user/locale' &&
      deps.forcedJoinService.getScope() === 'all'
    ) {
      const check = await deps.forcedJoinService.checkMembership(telegramId, 'any');
      if (!check.allowed) {
        await reply.code(403).send({
          error: 'Channel membership required',
          code: 'CHANNEL_JOIN_REQUIRED',
          scope: check.scope,
          channels: check.missingChannels,
        });
        return;
      }
    }
  };
}
