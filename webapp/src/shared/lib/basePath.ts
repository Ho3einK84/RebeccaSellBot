/**
 * Client-side base-path helper for subpath-agnostic Mini App builds.
 *
 * The backend injects `<meta name="rsbot-base-path" content="/bot1a2b3c4d5e6f" />`
 * (or `content=""` at domain root) into `index.html` at boot time so a single
 * pre-built `dist/webapp` bundle works seamlessly at `/` or any subpath.
 */

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/u;
const EXTERNAL_URL_RE = /^(?:https?:|blob:|data:|\/\/)/iu;

export function normalizeClientBasePath(raw?: string | null): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '/') return '';
  if (
    trimmed.length > 128 ||
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('%') ||
    /\s/u.test(trimmed)
  ) {
    return '';
  }

  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const withoutTrailing = withLeading.replace(/\/+$/u, '');
  if (!withoutTrailing) return '';

  const segments = withoutTrailing.slice(1).split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || !SAFE_SEGMENT_RE.test(segment)) {
      return '';
    }
  }
  return withoutTrailing;
}

export function getAppBasePath(): string {
  if (typeof document === 'undefined') return '';
  const meta = document.querySelector('meta[name="rsbot-base-path"]');
  return normalizeClientBasePath(meta?.getAttribute('content'));
}

/**
 * Prefix a root-relative path (e.g. `/api/user/profile`) with the active app
 * base path. Idempotent: calling twice never duplicates the prefix, and full
 * URLs (`https://...`, `blob:...`, `data:...`) are returned unchanged.
 */
export function withBasePath(path: string, basePathOverride?: string): string {
  if (!path || EXTERNAL_URL_RE.test(path)) {
    return path;
  }
  const basePath =
    basePathOverride !== undefined ? normalizeClientBasePath(basePathOverride) : getAppBasePath();

  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  if (!basePath) {
    return normalizedPath;
  }

  if (
    normalizedPath === basePath ||
    normalizedPath.startsWith(`${basePath}/`) ||
    normalizedPath.startsWith(`${basePath}?`)
  ) {
    return normalizedPath;
  }

  return `${basePath}${normalizedPath}`;
}

/**
 * Return the full public base URL of the Mini App (`origin + basePath`),
 * without a trailing slash (e.g. `https://panel.example.com/bot1a2b3c4d5e6f`).
 */
export function getAppBaseUrl(basePathOverride?: string): string {
  const basePath =
    basePathOverride !== undefined ? normalizeClientBasePath(basePathOverride) : getAppBasePath();
  if (typeof window === 'undefined' || !window.location?.origin) {
    return basePath;
  }
  return `${window.location.origin.replace(/\/+$/u, '')}${basePath}`;
}
