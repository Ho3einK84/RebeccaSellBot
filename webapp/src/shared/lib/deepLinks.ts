import type { UserTabType } from '@/shared/types/userPortal.js';
import { normalizeClientBasePath } from './basePath.js';

export interface DeepLinkTarget {
  tab?: UserTabType;
  configId?: string;
  focusWheel?: boolean;
  openTrial?: boolean;
}

const VALID_TABS = new Set<UserTabType>(['dashboard', 'services', 'shop', 'wallet', 'referral']);

/**
 * Parses Telegram Mini App `start_param` (e.g. `tab_wheel`, `tab_trial`, `cfg_uc_123`)
 * and URL query parameters (`?tab=services&config=uc_123`) into a structured navigation target.
 */
export function parseWebAppDeepLink(
  startParam?: string | null,
  search?: string | null
): DeepLinkTarget {
  const result: DeepLinkTarget = {};

  const rawStart = (startParam || '').trim();
  if (rawStart) {
    const lower = rawStart.toLowerCase();
    if (lower === 'tab_wheel' || lower === 'wheel' || lower === 'lucky_wheel') {
      result.tab = 'referral';
      result.focusWheel = true;
    } else if (lower === 'tab_trial' || lower === 'trial') {
      result.tab = 'dashboard';
      result.openTrial = true;
    } else if (lower === 'tab_rewards' || lower === 'rewards' || lower === 'tab_referral') {
      result.tab = 'referral';
    } else if (lower === 'tab_shop' || lower === 'shop') {
      result.tab = 'shop';
    } else if (lower === 'tab_wallet' || lower === 'wallet' || lower === 'topup') {
      result.tab = 'wallet';
    } else if (lower === 'tab_services' || lower === 'services') {
      result.tab = 'services';
    } else if (rawStart.startsWith('cfg_')) {
      const cfgId = rawStart.slice(4).trim();
      if (cfgId) {
        result.tab = 'services';
        result.configId = cfgId;
      }
    }
  }

  if (search) {
    try {
      const params = new URLSearchParams(search);
      const qTab = params.get('tab')?.trim().toLowerCase();
      if (qTab === 'wheel' || qTab === 'rewards') {
        result.tab = 'referral';
        if (qTab === 'wheel') result.focusWheel = true;
      } else if (qTab === 'trial') {
        result.tab = 'dashboard';
        result.openTrial = true;
      } else if (qTab && VALID_TABS.has(qTab as UserTabType)) {
        result.tab = qTab as UserTabType;
      }
      const qConfig = params.get('config')?.trim();
      if (qConfig) {
        result.tab = 'services';
        result.configId = qConfig;
      }
    } catch {
      // Ignore malformed search strings
    }
  }

  return result;
}

export interface ClientConnectLink {
  id: 'happ' | 'v2rayng' | 'hiddify' | 'karing' | 'streisand' | 'v2box' | 'browser';
  name: string;
  url: string;
  recommended: boolean;
  platformTag: 'ios' | 'android' | 'desktop' | 'all';
}

/**
 * Generates platform-aware one-tap VPN client import links for a subscription URL.
 * Uses `window.Telegram.WebApp.platform` to surface the best apps first.
 */
export function buildClientConnectLinks(
  subUrl: string,
  platform?: string,
  configUsername?: string
): ClientConnectLink[] {
  const cleanUrl = subUrl.trim();
  if (!cleanUrl) return [];

  const encoded = encodeURIComponent(cleanUrl);
  const label = encodeURIComponent(configUsername || 'VPN');
  const normPlatform = (platform || '').toLowerCase();
  const isIos = normPlatform === 'ios' || normPlatform === 'macos';
  const isAndroid = normPlatform === 'android';

  const links: ClientConnectLink[] = [
    {
      id: 'happ',
      name: 'Happ',
      url: `happ://add/${cleanUrl}`,
      recommended: isIos || isAndroid,
      platformTag: 'all',
    },
    {
      id: 'hiddify',
      name: 'Hiddify',
      url: `hiddify://import/${cleanUrl}#${label}`,
      recommended: !isIos && !isAndroid,
      platformTag: 'all',
    },
    {
      id: 'v2rayng',
      name: 'v2rayNG',
      url: `v2rayng://install-sub?url=${encoded}`,
      recommended: isAndroid,
      platformTag: 'android',
    },
    {
      id: 'karing',
      name: 'Karing',
      url: `karing://install-config?url=${encoded}`,
      recommended: isIos || isAndroid,
      platformTag: 'all',
    },
    {
      id: 'streisand',
      name: 'Streisand',
      url: `streisand://import/${cleanUrl}`,
      recommended: isIos,
      platformTag: 'ios',
    },
    {
      id: 'v2box',
      name: 'V2Box',
      url: `v2box://install-sub?url=${encoded}&name=${label}`,
      recommended: isIos,
      platformTag: 'ios',
    },
    {
      id: 'browser',
      name: 'Sub Page',
      url: cleanUrl,
      recommended: false,
      platformTag: 'all',
    },
  ];

  // Prioritize recommended apps for the detected platform
  return links.sort((a, b) => Number(b.recommended) - Number(a.recommended));
}

export type SmartConnectCustomAppId = Exclude<ClientConnectLink['id'], 'browser'>;

export interface SmartConnectHandoffOptions {
  /** Public app origin or full base URL (`https://example.com` or `https://example.com/bot12hex`). */
  origin: string;
  /** Optional explicit subpath override (combined cleanly without duplication). */
  basePath?: string;
  appId: SmartConnectCustomAppId;
  handoffToken: string;
  lang?: 'fa' | 'en';
}

/**
 * Builds a same-origin HTTPS `/open` handoff URL using a server-sealed short-lived
 * token so Telegram Mini Apps launch native VPN client custom schemes without
 * hitting `net::ERR_UNKNOWN_URL_SCHEME`, without open-URL abuse, and without
 * leaking raw bearer subscription URLs into proxy logs or browser history.
 */
export function buildSmartConnectHandoffUrl(options: SmartConnectHandoffOptions): string | null {
  const cleanOrigin = options.origin.trim().replace(/\/+$/u, '');
  const cleanToken = options.handoffToken.trim();
  if (!cleanOrigin || !cleanToken || !/^[A-Za-z0-9_-]{32,4096}$/u.test(cleanToken)) {
    return null;
  }

  let baseOrigin: string;
  let basePath: string;
  try {
    const originParsed = new URL(cleanOrigin);
    if (
      (originParsed.protocol !== 'https:' && originParsed.protocol !== 'http:') ||
      originParsed.username ||
      originParsed.password ||
      originParsed.search ||
      originParsed.hash
    ) {
      return null;
    }
    baseOrigin = originParsed.origin;
    basePath =
      options.basePath !== undefined
        ? normalizeClientBasePath(options.basePath)
        : normalizeClientBasePath(originParsed.pathname);
  } catch {
    return null;
  }

  const params = new URLSearchParams();
  params.set('app', options.appId);
  params.set('t', cleanToken);
  params.set('lang', options.lang === 'en' ? 'en' : 'fa');

  return `${baseOrigin}${basePath}/open?${params.toString()}`;
}
