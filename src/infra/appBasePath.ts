/**
 * Pure utilities for normalizing, combining, and stripping optional deployment
 * base paths (e.g. `""` at domain root or `"/bot1a2b3c4d5e6f"` under a reverse
 * proxy subpath such as Rebecca External Apps).
 */

const MAX_BASE_PATH_LENGTH = 128;
const BASE_PATH_SEGMENT_RE = /^[A-Za-z0-9._-]+$/u;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Normalize an optional application base path to either `""` (root) or a clean
 * leading-slash path without trailing slash (e.g. `"/bot1a2b3c4d5e6f"`).
 *
 * Rejects path traversal (`..`, `.`), backslashes, query/fragment delimiters,
 * whitespace, control characters, empty segments (`//`), and unsafe characters.
 */
export function normalizeBasePath(raw?: string | null): string {
  if (raw === undefined || raw === null) return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '/') return '';

  if (
    trimmed.length > MAX_BASE_PATH_LENGTH ||
    hasControlChars(trimmed) ||
    /\s/u.test(trimmed) ||
    trimmed.includes('\\') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('%')
  ) {
    throw new Error('Invalid APP_BASE_PATH');
  }

  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const withoutTrailing = withLeading.replace(/\/+$/u, '');
  if (!withoutTrailing) return '';

  const segments = withoutTrailing.slice(1).split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || !BASE_PATH_SEGMENT_RE.test(segment)) {
      throw new Error('Invalid APP_BASE_PATH');
    }
  }

  return withoutTrailing;
}

/**
 * Non-throwing variant of `normalizeBasePath`. Returns `null` if invalid.
 */
export function tryNormalizeBasePath(raw?: string | null): string | null {
  try {
    return normalizeBasePath(raw);
  } catch {
    return null;
  }
}

/**
 * Extract and validate the optional subpath from a public HTTP(S) URL.
 * Returns `""` when the URL is absent or points to root (`/`).
 */
export function extractBasePathFromUrl(rawUrl?: string | null): string {
  if (!rawUrl || !rawUrl.trim()) return '';
  const trimmed = rawUrl.trim();
  const parsed = new URL(trimmed);

  // Inspect the raw authority-stripped path before WHATWG URL dot-segment
  // normalization so traversal payloads like `/bot/../admin` are rejected.
  const schemeEnd = trimmed.indexOf('://');
  if (schemeEnd >= 0) {
    const afterScheme = trimmed.slice(schemeEnd + 3);
    const firstPathIdx = afterScheme.search(/[/?#]/u);
    if (firstPathIdx >= 0 && afterScheme[firstPathIdx] === '/') {
      const rawTail = afterScheme.slice(firstPathIdx);
      const rawPathOnly = rawTail.split(/[?#]/u)[0] ?? '';
      if (rawPathOnly && rawPathOnly !== '/') {
        return normalizeBasePath(rawPathOnly);
      }
    }
  }

  return normalizeBasePath(parsed.pathname);
}

/**
 * Join a normalized base path and a route path without duplicating the prefix.
 */
export function joinBasePath(basePath: string, routePath: string): string {
  const normalizedBase = normalizeBasePath(basePath);
  const trimmedRoute = routePath.trim();
  const normalizedRoute = !trimmedRoute
    ? '/'
    : trimmedRoute.startsWith('/')
      ? trimmedRoute
      : `/${trimmedRoute}`;

  if (!normalizedBase) {
    return normalizedRoute;
  }

  if (normalizedRoute === '/') {
    return `${normalizedBase}/`;
  }

  if (normalizedRoute === normalizedBase || normalizedRoute.startsWith(`${normalizedBase}/`)) {
    return normalizedRoute;
  }

  return `${normalizedBase}${normalizedRoute}`;
}

/**
 * Strip the active base path from a request URL/pathname for subpath-agnostic
 * matching (CSRF exemptions, webhook routes, Prometheus scope, static checks).
 */
export function stripBasePath(basePath: string, rawPath: string): string {
  const normalizedBase = normalizeBasePath(basePath);
  const pathOnly = (rawPath.split('?')[0] ?? '/').replace(/\/+$/u, '') || '/';

  if (!normalizedBase) {
    return pathOnly;
  }

  if (pathOnly === normalizedBase) {
    return '/';
  }

  if (pathOnly.startsWith(`${normalizedBase}/`)) {
    return pathOnly.slice(normalizedBase.length) || '/';
  }

  return pathOnly;
}

/**
 * Return the session cookie `Path` attribute for isolating cookies across
 * multiple bots hosted under different subpaths on the same domain.
 */
export function getCookiePath(basePath: string): string {
  const normalizedBase = normalizeBasePath(basePath);
  return normalizedBase ? `${normalizedBase}/` : '/';
}

/**
 * Format a Telegram Mini App launch URL so non-root subpath URLs always include
 * a trailing slash (e.g. `https://panel.example.com/bot1a2b3c4d5e6f/`).
 * This avoids an unnecessary 301 redirect and prevents mobile WebView quirks
 * with `#tgWebAppData=...` fragments across redirects, while keeping root URLs unchanged.
 */
export function formatWebAppLaunchUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.pathname && parsed.pathname !== '/' && !parsed.pathname.endsWith('/')) {
      parsed.pathname = `${parsed.pathname}/`;
      return parsed.toString();
    }
    return rawUrl;
  } catch {
    return rawUrl;
  }
}
