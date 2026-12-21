/**
 * Detects whether the page is genuinely running inside a Telegram Mini App host
 * (as opposed to a standard browser where `telegram-web-app.js` loaded with
 * `platform === 'unknown'` and empty `initData`).
 */
export function isTelegramWebApp(): boolean {
  if (typeof window === 'undefined') return false;
  const tg = window.Telegram?.WebApp;
  if (!tg) return false;
  if (typeof tg.initData === 'string' && tg.initData.trim().length > 0) {
    return true;
  }
  return typeof tg.platform === 'string' && tg.platform.length > 0 && tg.platform !== 'unknown';
}

/**
 * Checks Telegram WebApp Bot API version cleanly, returning false outside Telegram.
 */
export function supportsTelegramVersion(minVersion: string): boolean {
  if (!isTelegramWebApp()) return false;
  const tg = window.Telegram?.WebApp;
  if (!tg) return false;
  if (typeof tg.isVersionAtLeast === 'function') {
    return tg.isVersionAtLeast(minVersion);
  }
  const current = typeof tg.version === 'string' ? tg.version : '';
  if (!current) return false;
  const a = current.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const b = minVersion.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  return true;
}

function isBrowserStubTelegramSdk(): boolean {
  if (typeof window === 'undefined') return true;
  const tg = window.Telegram?.WebApp;
  if (!tg) return true;
  // When `telegram-web-app.js` loads in a regular desktop/mobile browser,
  // it sets `platform: 'unknown'` and `initData: ''`.
  return tg.platform === 'unknown' && !tg.initData;
}

/**
 * Safely opens a Telegram deep link and minimizes or closes the WebApp so the user
 * transitions immediately into the Telegram chat with the target command/action active.
 */
export function openTelegramLinkAndMinimize(url: string, delayMs: number = 150): void {
  if (typeof window === 'undefined') return;
  const tg = window.Telegram?.WebApp;
  if (tg?.openTelegramLink && !isBrowserStubTelegramSdk()) {
    tg.openTelegramLink(url);
    setTimeout(() => {
      if (typeof tg.minimize === 'function') {
        tg.minimize();
      } else if (typeof tg.close === 'function') {
        tg.close();
      }
    }, delayMs);
  } else if (typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

/**
 * Safely opens an external HTTPS URL using Telegram's native `openLink` API
 * inside Mini Apps, falling back to a new browser tab outside Telegram.
 */
export function openExternalLink(url: string): void {
  if (typeof window === 'undefined') return;
  const tg = window.Telegram?.WebApp;
  if (typeof tg?.openLink === 'function' && !isBrowserStubTelegramSdk()) {
    tg.openLink(url);
  } else if (typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

/**
 * Minimizes the WebApp if supported by the Telegram client (API 8.0+),
 * falling back to closing it.
 */
export function minimizeOrCloseWebApp(): void {
  if (typeof window === 'undefined') return;
  const tg = window.Telegram?.WebApp;
  if (!isBrowserStubTelegramSdk() && typeof tg?.minimize === 'function') {
    tg.minimize();
  } else if (!isBrowserStubTelegramSdk() && typeof tg?.close === 'function') {
    tg.close();
  } else if (typeof window.close === 'function') {
    window.close();
  }
}
