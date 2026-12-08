/**
 * Pure support-destination parser shared between Telegram bot menus and WebApp API routes.
 *
 * Supports:
 * - `@username`, `username`, `https://t.me/username`, `telegram.me/username`
 * - Numeric Telegram user IDs (`123456789` -> `tg://user?id=123456789`)
 * - Full HTTPS/tg URLs (e.g. `SUPPORT_URL`)
 * - Fallback to the first configured admin ID
 */

export interface ResolvedSupportDestination {
  url: string;
  username: string;
  label: string;
  isConfigured: boolean;
  kind: 'username' | 'telegram_id' | 'url' | 'none';
}

const SUPPORT_USERNAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{4,31}$/u;

export function normalizeSupportUsername(raw: string | undefined | null): string {
  if (!raw) return '';
  let str = raw.trim();
  if (!str) return '';
  // Numeric Telegram IDs (positive or negative) are not usernames
  if (/^-?\d+$/u.test(str)) return '';
  str = str.replace(/^https?:\/\//i, '');
  str = str.replace(/^(?:www\.)?(?:t\.me|telegram\.me)\//i, '');
  str = str.replace(/^@+/, '');
  str = str.split('?')[0].split('#')[0];
  str = str.split('/')[0].trim();
  if (!SUPPORT_USERNAME_RE.test(str)) return '';
  return str;
}

export function resolveSupportDestination(params: {
  rawDestination?: string | null;
  supportUrl?: string | null;
  fallbackAdminId?: number | null;
}): ResolvedSupportDestination {
  const dest = params.rawDestination?.trim() ?? '';
  if (dest) {
    if (/^[1-9]\d{4,16}$/u.test(dest)) {
      return {
        url: `tg://user?id=${dest}`,
        username: '',
        label: dest,
        isConfigured: true,
        kind: 'telegram_id',
      };
    }

    const tgUserMatch = /^tg:\/\/user\?id=([1-9]\d{4,16})$/iu.exec(dest);
    if (tgUserMatch) {
      return {
        url: `tg://user?id=${tgUserMatch[1]}`,
        username: '',
        label: tgUserMatch[1]!,
        isConfigured: true,
        kind: 'telegram_id',
      };
    }

    const tgLinkMatch =
      /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/([a-zA-Z][a-zA-Z0-9_]{4,31})(?:[/?#].*)?$/iu.exec(
        dest
      );
    if (tgLinkMatch) {
      const username = tgLinkMatch[1]!;
      return {
        url: `https://t.me/${username}`,
        username,
        label: `@${username}`,
        isConfigured: true,
        kind: 'username',
      };
    }

    if (/^https?:\/\//iu.test(dest)) {
      try {
        const parsed = new URL(dest);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          return {
            url: parsed.toString(),
            username: '',
            label: parsed.hostname,
            isConfigured: true,
            kind: 'url',
          };
        }
      } catch {
        // Fall through
      }
    }

    // Negative group/channel chat IDs are not valid t.me/<username> URLs.
    if (!/^-\d+$/u.test(dest)) {
      const stripped = dest.replace(/^@+/u, '').trim();
      if (SUPPORT_USERNAME_RE.test(stripped)) {
        return {
          url: `https://t.me/${stripped}`,
          username: stripped,
          label: `@${stripped}`,
          isConfigured: true,
          kind: 'username',
        };
      }

      const fallbackNormalized = normalizeSupportUsername(dest);
      if (fallbackNormalized) {
        return {
          url: `https://t.me/${fallbackNormalized}`,
          username: fallbackNormalized,
          label: `@${fallbackNormalized}`,
          isConfigured: true,
          kind: 'username',
        };
      }
    }
  }

  const configuredUrl = params.supportUrl?.trim() ?? '';
  if (configuredUrl) {
    const normalizedFromUrl = normalizeSupportUsername(configuredUrl);
    if (
      /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\//iu.test(configuredUrl) &&
      normalizedFromUrl
    ) {
      return {
        url: `https://t.me/${normalizedFromUrl}`,
        username: normalizedFromUrl,
        label: `@${normalizedFromUrl}`,
        isConfigured: true,
        kind: 'username',
      };
    }
    if (/^(?:https?:|tg:)/iu.test(configuredUrl)) {
      return {
        url: configuredUrl,
        username: '',
        label: configuredUrl,
        isConfigured: true,
        kind: 'url',
      };
    }
  }

  const adminId = params.fallbackAdminId;
  if (typeof adminId === 'number' && Number.isSafeInteger(adminId) && adminId > 0) {
    return {
      url: `tg://user?id=${adminId}`,
      username: '',
      label: String(adminId),
      isConfigured: true,
      kind: 'telegram_id',
    };
  }

  return {
    url: '',
    username: '',
    label: '',
    isConfigured: false,
    kind: 'none',
  };
}

export interface SupportSettingsReader {
  getSetting(key: string, fallback?: string): string;
  getSettingBool?(key: string, fallback?: boolean): boolean;
}

export interface ConfiguredSupportPayload {
  supportEnabled: boolean;
  supportUrl: string;
  supportUsername: string;
  supportLabel: string;
  isConfigured: boolean;
  resolved: ResolvedSupportDestination;
}

/**
 * Shared support resolver for Telegram menus, WebApp user guards, and user profile routes.
 * When `blankWhenDisabled` is true (e.g. access-guard payloads), URL/username/label are
 * blanked out if `support_enabled` is false.
 */
export function resolveConfiguredSupportPayload(params: {
  translationService?: SupportSettingsReader;
  supportUrl?: string | null;
  fallbackAdminId?: number | null;
  blankWhenDisabled?: boolean;
}): ConfiguredSupportPayload {
  const rawDestination = params.translationService?.getSetting('support_destination', '') || '';
  const resolved = resolveSupportDestination({
    rawDestination,
    supportUrl: params.supportUrl,
    fallbackAdminId: params.fallbackAdminId,
  });
  const supportEnabled =
    typeof params.translationService?.getSettingBool === 'function'
      ? params.translationService.getSettingBool('support_enabled', true)
      : (params.translationService?.getSetting('support_enabled', 'true') ?? 'true') !== 'false';
  const hideValues = Boolean(params.blankWhenDisabled && !supportEnabled);
  return {
    supportEnabled,
    supportUrl: hideValues ? '' : resolved.url,
    supportUsername: hideValues ? '' : resolved.username,
    supportLabel: hideValues ? '' : resolved.label,
    isConfigured: resolved.isConfigured,
    resolved,
  };
}

/**
 * Validate and normalize admin input for the `support_destination` setting.
 * Supports `@username` / `username` (5–32 chars), `https://t.me/<username>`,
 * `tg://user?id=<id>`, and numeric Telegram user/chat IDs (including Persian/Arabic digits).
 */
export function normalizeSupportDestinationInput(rawValue: string): string | undefined {
  const value = rawValue.trim();
  if (value === '') return '';

  const tgLinkMatch =
    /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me)\/([a-zA-Z][a-zA-Z0-9_]{4,31})(?:[/?#].*)?$/iu.exec(
      value
    );
  if (tgLinkMatch) {
    return `@${tgLinkMatch[1]!}`;
  }

  const tgUserMatch = /^tg:\/\/user\?id=([1-9]\d{3,19})$/iu.exec(value);
  if (tgUserMatch) {
    return tgUserMatch[1]!;
  }

  // Check numeric Telegram IDs BEFORE username matching so ASCII digits like
  // "123456789" are normalized as numeric IDs rather than "@123456789".
  if (!value.startsWith('@')) {
    const isNegative = value.startsWith('-');
    const digitsOnly = (isNegative ? value.slice(1) : value)
      .replace(/[۰-۹]/gu, (d) => String(d.charCodeAt(0) - 0x06f0))
      .replace(/[٠-٩]/gu, (d) => String(d.charCodeAt(0) - 0x0660))
      .replace(/[,_،٬\s]/gu, '');
    if (/^[1-9]\d{3,19}$/u.test(digitsOnly)) {
      return isNegative ? `-${digitsOnly}` : digitsOnly;
    }
  }

  const username = value.startsWith('@') ? value.slice(1) : value;
  if (SUPPORT_USERNAME_RE.test(username)) {
    return `@${username}`;
  }

  return undefined;
}
