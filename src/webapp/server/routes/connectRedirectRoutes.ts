import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { isBlockedSsrfHost } from '../../../infra/rebeccaBaseUrl.js';

export type SmartConnectAppId = 'happ' | 'v2rayng' | 'hiddify' | 'karing' | 'streisand' | 'v2box';

export interface ConnectRedirectRoutesOptions {
  /** WebApp session secret used to derive the AES-256-GCM sealing key for `/open?t=...`. */
  sessionSecret: string;
}

export interface SealSmartConnectTokenInput {
  subUrl: string;
  label?: string | null;
  ttlSec?: number;
}

export interface UnsealedSmartConnectPayload {
  subUrl: string;
  label: string;
  expiresAt: number;
}

const SMART_CONNECT_HKDF_INFO = Buffer.from('rsbot-smart-connect-handoff-v1', 'utf8');
const SMART_CONNECT_IV_BYTES = 12;
const SMART_CONNECT_TAG_BYTES = 16;
const DEFAULT_SMART_CONNECT_TTL_SEC = 600;
const MAX_SMART_CONNECT_TOKEN_LEN = 4096;

function deriveSmartConnectKey(sessionSecret: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(sessionSecret, 'utf8'),
      Buffer.alloc(0),
      SMART_CONNECT_HKDF_INFO,
      32
    )
  );
}

interface ClientAppDescriptor {
  id: SmartConnectAppId;
  displayName: string;
  buildDeepLink: (cleanUrl: string, label: string) => string;
  getDownloadUrl: (userAgent: string) => string;
}

const MAX_SUB_URL_LENGTH = 2048;
const MAX_LABEL_LENGTH = 64;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function stripControlChars(value: string): string {
  // Strip ASCII control characters (0x00-0x1F, 0x7F) and Unicode Cf/bidi override
  // format controls (e.g. U+202E RLO, U+2066-U+2069 isolates) to prevent display spoofing.
  const withoutFormat = value.replace(/\p{Cf}/gu, '');
  let out = '';
  for (let i = 0; i < withoutFormat.length; i += 1) {
    const code = withoutFormat.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) {
      out += withoutFormat[i];
    }
  }
  return out;
}

function detectPlatformFromUa(
  userAgent: string
): 'android' | 'ios' | 'windows' | 'macos' | 'other' {
  const ua = userAgent.toLowerCase();
  if (ua.includes('android')) return 'android';
  if (ua.includes('iphone') || ua.includes('ipad') || ua.includes('ipod')) return 'ios';
  if (ua.includes('windows') || ua.includes('win64') || ua.includes('win32')) return 'windows';
  if (ua.includes('macintosh') || ua.includes('mac os x')) return 'macos';
  return 'other';
}

const CLIENT_APP_DESCRIPTORS: Record<SmartConnectAppId, ClientAppDescriptor> = {
  happ: {
    id: 'happ',
    displayName: 'Happ',
    buildDeepLink: (cleanUrl) => `happ://add/${cleanUrl}`,
    getDownloadUrl: (ua) => {
      const platform = detectPlatformFromUa(ua);
      if (platform === 'android') {
        return 'https://github.com/Happ-proxy/happ-android/releases/latest/download/Happ.apk';
      }
      if (platform === 'ios') {
        return 'https://apps.apple.com/app/happ-proxy-utility/id6504287215';
      }
      if (platform === 'windows') {
        return 'https://github.com/Happ-proxy/happ-desktop/releases/latest/download/setup-Happ.x64.exe';
      }
      if (platform === 'macos') {
        return 'https://github.com/Happ-proxy/happ-desktop/releases/latest/download/Happ.macOS.universal.dmg';
      }
      return 'https://github.com/Happ-proxy/happ-desktop/releases/latest';
    },
  },
  v2rayng: {
    id: 'v2rayng',
    displayName: 'v2rayNG',
    buildDeepLink: (cleanUrl) => `v2rayng://install-sub?url=${encodeURIComponent(cleanUrl)}`,
    getDownloadUrl: () => 'https://github.com/2dust/v2rayNG/releases/latest',
  },
  hiddify: {
    id: 'hiddify',
    displayName: 'Hiddify',
    buildDeepLink: (cleanUrl, label) => `hiddify://import/${cleanUrl}#${encodeURIComponent(label)}`,
    getDownloadUrl: (ua) => {
      const platform = detectPlatformFromUa(ua);
      if (platform === 'android') {
        return 'https://github.com/hiddify/hiddify-app/releases/latest/download/Hiddify-Android-universal.apk';
      }
      if (platform === 'ios') {
        return 'https://apps.apple.com/app/hiddify-proxy-vpn/id6596777532';
      }
      if (platform === 'windows') {
        return 'https://github.com/hiddify/hiddify-app/releases/latest/download/Hiddify-Windows-Setup-x64.exe';
      }
      if (platform === 'macos') {
        return 'https://github.com/hiddify/hiddify-app/releases/latest/download/Hiddify-MacOS.dmg';
      }
      return 'https://github.com/hiddify/hiddify-app/releases/latest';
    },
  },
  karing: {
    id: 'karing',
    displayName: 'Karing',
    buildDeepLink: (cleanUrl) => `karing://install-config?url=${encodeURIComponent(cleanUrl)}`,
    getDownloadUrl: (ua) => {
      const platform = detectPlatformFromUa(ua);
      if (platform === 'ios') {
        return 'https://apps.apple.com/app/karing/id6472431552';
      }
      return 'https://github.com/KaringX/karing/releases/latest';
    },
  },
  streisand: {
    id: 'streisand',
    displayName: 'Streisand',
    buildDeepLink: (cleanUrl) => `streisand://import/${cleanUrl}`,
    getDownloadUrl: () => 'https://apps.apple.com/app/streisand/id6450534064',
  },
  v2box: {
    id: 'v2box',
    displayName: 'V2Box',
    buildDeepLink: (cleanUrl, label) =>
      `v2box://install-sub?url=${encodeURIComponent(cleanUrl)}&name=${encodeURIComponent(label)}`,
    getDownloadUrl: () => 'https://apps.apple.com/app/v2box-v2ray-client/id6446814690',
  },
};

export function isSmartConnectAppId(value: string): value is SmartConnectAppId {
  return Object.prototype.hasOwnProperty.call(CLIENT_APP_DESCRIPTORS, value);
}

/**
 * Validates that a candidate subscription URL is a clean public HTTPS URL without
 * control characters, embedded credentials, fragments, or private/SSRF hosts.
 */
export function sanitizeSubscriptionHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SUB_URL_LENGTH) return null;
  if (hasControlChars(trimmed) || /\s/u.test(trimmed)) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname || parsed.username || parsed.password || parsed.hash) {
      return null;
    }
    if (isBlockedSsrfHost(parsed.hostname)) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function sanitizeConnectLabel(raw: unknown): string {
  if (typeof raw !== 'string') return 'VPN';
  const cleaned = stripControlChars(raw).trim().slice(0, MAX_LABEL_LENGTH);
  return cleaned || 'VPN';
}

/**
 * Seals a validated subscription URL + label into a short-lived, stateless
 * AES-256-GCM token so `GET /open` never accepts arbitrary unauthenticated URLs
 * and never logs raw bearer subscription URLs in proxy access logs or browser history.
 */
export function sealSmartConnectToken(
  input: SealSmartConnectTokenInput,
  sessionSecret: string
): string | null {
  if (!sessionSecret || typeof sessionSecret !== 'string') return null;
  const cleanUrl = sanitizeSubscriptionHttpUrl(input.subUrl);
  if (!cleanUrl) return null;

  const label = sanitizeConnectLabel(input.label);
  const ttlSec =
    typeof input.ttlSec === 'number' && Number.isFinite(input.ttlSec) && input.ttlSec > 0
      ? Math.min(Math.floor(input.ttlSec), 3600)
      : DEFAULT_SMART_CONNECT_TTL_SEC;
  const expiresAt = Math.floor(Date.now() / 1000) + ttlSec;

  const key = deriveSmartConnectKey(sessionSecret);
  const iv = crypto.randomBytes(SMART_CONNECT_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, {
    authTagLength: SMART_CONNECT_TAG_BYTES,
  });
  const plaintext = Buffer.from(JSON.stringify({ u: cleanUrl, l: label, e: expiresAt }), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64url');
}

/**
 * Decrypts and validates a sealed SmartConnect handoff token.
 */
export function unsealSmartConnectToken(
  token: unknown,
  sessionSecret: string,
  nowSec = Math.floor(Date.now() / 1000)
): UnsealedSmartConnectPayload | null {
  if (
    typeof token !== 'string' ||
    !token ||
    token.length > MAX_SMART_CONNECT_TOKEN_LEN ||
    !sessionSecret
  ) {
    return null;
  }
  try {
    const raw = Buffer.from(token, 'base64url');
    if (raw.length <= SMART_CONNECT_IV_BYTES + SMART_CONNECT_TAG_BYTES) {
      return null;
    }
    const iv = raw.subarray(0, SMART_CONNECT_IV_BYTES);
    const tag = raw.subarray(
      SMART_CONNECT_IV_BYTES,
      SMART_CONNECT_IV_BYTES + SMART_CONNECT_TAG_BYTES
    );
    const ciphertext = raw.subarray(SMART_CONNECT_IV_BYTES + SMART_CONNECT_TAG_BYTES);

    const key = deriveSmartConnectKey(sessionSecret);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, {
      authTagLength: SMART_CONNECT_TAG_BYTES,
    });
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
      'utf8'
    );
    const parsed = JSON.parse(decrypted) as { u?: unknown; l?: unknown; e?: unknown };
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.e !== 'number' ||
      !Number.isSafeInteger(parsed.e) ||
      parsed.e < nowSec
    ) {
      return null;
    }
    const cleanUrl = sanitizeSubscriptionHttpUrl(parsed.u);
    if (!cleanUrl) return null;
    const label = sanitizeConnectLabel(parsed.l);
    return { subUrl: cleanUrl, label, expiresAt: parsed.e };
  } catch {
    return null;
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

export interface SmartConnectHandoffParams {
  appId: SmartConnectAppId;
  subUrl: string;
  label: string;
  lang: 'fa' | 'en';
  userAgent: string;
  nonce: string;
}

/**
 * Renders a minimal, self-contained HTML5 handoff page served over HTTPS so
 * Telegram Mini Apps can safely open native VPN client custom URL schemes
 * (`happ://`, `v2rayng://`, `hiddify://`, `streisand://`, `v2box://`) via
 * `Telegram.WebApp.openLink` without hitting `net::ERR_UNKNOWN_URL_SCHEME`
 * inside Telegram's mobile WebView.
 */
export function renderSmartConnectHandoffHtml(params: SmartConnectHandoffParams): string {
  const descriptor = CLIENT_APP_DESCRIPTORS[params.appId];
  const deepLink = descriptor.buildDeepLink(params.subUrl, params.label);
  const downloadUrl = descriptor.getDownloadUrl(params.userAgent);
  const isFa = params.lang !== 'en';
  const dir = isFa ? 'rtl' : 'ltr';
  const appName = descriptor.displayName;

  const copy = isFa
    ? {
        title: `اتصال خودکار به ${appName}`,
        subtitle: `در حال انتقال لینک اشتراک به اپلیکیشن ${appName}... اگر به‌صورت خودکار باز نشد، دکمه زیر را لمس کنید.`,
        openBtn: `باز کردن در ${appName}`,
        copyBtn: 'کپی لینک اشتراک',
        copiedBtn: 'کپی شد',
        copiedHint: `لینک اشتراک کپی شد. می‌توانید آن را مستقیم در ${appName} وارد کنید.`,
        downloadBtn: `دانلود ${appName}`,
        subPageBtn: 'صفحه اشتراک',
        hint: `اگر ${appName} روی دستگاه شما نصب نیست، ابتدا آن را دانلود کرده یا لینک اشتراک را کپی کنید.`,
      }
    : {
        title: `Opening ${appName}`,
        subtitle: `Handing off your subscription to ${appName}... Tap the button below if it doesn't open automatically.`,
        openBtn: `Open in ${appName}`,
        copyBtn: 'Copy Subscription Link',
        copiedBtn: 'Copied',
        copiedHint: `Subscription link copied. Paste it inside ${appName} to import.`,
        downloadBtn: `Download ${appName}`,
        subPageBtn: 'Subscription Page',
        hint: `Don't have ${appName} installed yet? Download it below or copy your subscription link.`,
      };

  return `<!doctype html>
<html lang="${isFa ? 'fa' : 'en'}" dir="${dir}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="robots" content="noindex,nofollow" />
  <title>${escapeHtml(copy.title)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f4f7fb;
      --card: rgba(255, 255, 255, 0.92);
      --border: rgba(15, 23, 42, 0.08);
      --ink: #0f172a;
      --muted: #64748b;
      --brand: #007aff;
      --brand-hover: #0066d6;
      --surface: rgba(15, 23, 42, 0.045);
      --ok: #16a34a;
      --shadow: 0 20px 45px -24px rgba(15, 23, 42, 0.28);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b111c;
        --card: rgba(19, 27, 42, 0.92);
        --border: rgba(255, 255, 255, 0.1);
        --ink: #f8fafc;
        --muted: #94a3b8;
        --brand: #2589ff;
        --brand-hover: #3b96ff;
        --surface: rgba(255, 255, 255, 0.06);
        --ok: #22c55e;
        --shadow: 0 24px 48px -24px rgba(0, 0, 0, 0.65);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100dvh;
      display: grid;
      place-items: center;
      padding: 20px;
      background:
        radial-gradient(640px 320px at 50% -10%, rgba(0, 122, 255, 0.14), transparent 70%),
        var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Tahoma, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    main {
      width: 100%;
      max-width: 400px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 24px;
      padding: 28px 22px 22px;
      box-shadow: var(--shadow);
      text-align: center;
    }
    .badge {
      width: 56px;
      height: 56px;
      margin: 0 auto 16px;
      border-radius: 18px;
      background: linear-gradient(135deg, #0a84ff, #0062e6);
      color: #fff;
      display: grid;
      place-items: center;
      font-size: 26px;
      font-weight: 700;
      box-shadow: 0 10px 24px -10px rgba(0, 122, 255, 0.7);
    }
    h1 {
      margin: 0 0 8px;
      font-size: 19px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    p.sub {
      margin: 0 0 22px;
      font-size: 13.5px;
      line-height: 1.65;
      color: var(--muted);
    }
    .actions {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }
    .btn {
      appearance: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 46px;
      padding: 0 16px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--ink);
      font: inherit;
      font-size: 14px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
      transition: transform 0.12s ease, background-color 0.15s ease, border-color 0.15s ease;
    }
    .btn:active { transform: scale(0.98); }
    .btn.primary {
      background: var(--brand);
      border-color: transparent;
      color: #fff;
      box-shadow: 0 10px 24px -12px rgba(0, 122, 255, 0.75);
    }
    .btn.primary:hover { background: var(--brand-hover); }
    .btn.secondary { font-size: 13px; min-height: 42px; }
    .btn[data-state="copied"] {
      border-color: var(--ok);
      color: var(--ok);
    }
    .hint {
      margin: 16px 0 0;
      font-size: 12px;
      line-height: 1.6;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <main>
    <div class="badge" aria-hidden="true">&#9889;</div>
    <h1>${escapeHtml(copy.title)}</h1>
    <p id="status-text" class="sub">${escapeHtml(copy.subtitle)}</p>
    <div class="actions">
      <a id="open-app" class="btn primary" href="${escapeHtml(deepLink)}">${escapeHtml(copy.openBtn)}</a>
      <button
        id="copy-sub"
        type="button"
        class="btn secondary"
        data-copy="${escapeHtml(params.subUrl)}"
        data-copied="${escapeHtml(copy.copiedBtn)}"
        data-copied-hint="${escapeHtml(copy.copiedHint)}"
      >${escapeHtml(copy.copyBtn)}</button>
      <div class="row">
        <a class="btn secondary" href="${escapeHtml(downloadUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(copy.downloadBtn)}</a>
        <a class="btn secondary" href="${escapeHtml(params.subUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(copy.subPageBtn)}</a>
      </div>
    </div>
    <p class="hint">${escapeHtml(copy.hint)}</p>
  </main>
  <script nonce="${escapeHtml(params.nonce)}">
    (function () {
      var openBtn = document.getElementById('open-app');
      var copyBtn = document.getElementById('copy-sub');
      var statusEl = document.getElementById('status-text');
      var href = openBtn && openBtn.getAttribute('href');

      if (href) {
        setTimeout(function () {
          window.location.href = href;
        }, 80);
      }

      function fallbackCopy(text, onDone) {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try {
          if (document.execCommand('copy')) onDone();
        } catch (_err) {
          // Ignore clipboard fallback errors
        }
        document.body.removeChild(ta);
      }

      if (copyBtn) {
        copyBtn.addEventListener('click', function () {
          var text = copyBtn.getAttribute('data-copy') || '';
          if (!text) return;
          var onDone = function () {
            copyBtn.textContent = copyBtn.getAttribute('data-copied') || 'Copied';
            copyBtn.setAttribute('data-state', 'copied');
            var hint = copyBtn.getAttribute('data-copied-hint');
            if (statusEl && hint) statusEl.textContent = hint;
          };
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(onDone).catch(function () {
              fallbackCopy(text, onDone);
            });
          } else {
            fallbackCopy(text, onDone);
          }
        });
      }
    })();
  </script>
</body>
</html>`;
}

/**
 * Registers the public `GET /open` HTTPS handoff endpoint used by SmartConnectButtons
 * inside Telegram Mini Apps to launch native VPN clients without triggering
 * `net::ERR_UNKNOWN_URL_SCHEME` inside Telegram's mobile WebView.
 */
export function registerConnectRedirectRoutes(
  app: FastifyInstance,
  options: ConnectRedirectRoutesOptions
): void {
  app.get(
    '/open',
    {
      config: {
        rateLimit: {
          max: 60,
          timeWindow: '1 minute',
        },
      },
    },
    async (req, reply) => {
      const query = (req.query ?? {}) as {
        app?: unknown;
        t?: unknown;
        lang?: unknown;
      };

      const rawApp = typeof query.app === 'string' ? query.app.trim().toLowerCase() : '';
      if (!isSmartConnectAppId(rawApp)) {
        return reply.code(400).send({ error: 'Unsupported client app' });
      }

      const unsealed = unsealSmartConnectToken(query.t, options.sessionSecret);
      if (!unsealed) {
        return reply.code(400).send({ error: 'Invalid or expired handoff token' });
      }

      const lang: 'fa' | 'en' =
        typeof query.lang === 'string' && query.lang.trim().toLowerCase() === 'en' ? 'en' : 'fa';
      const userAgent =
        typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';
      const nonce = crypto.randomBytes(16).toString('base64');

      const html = renderSmartConnectHandoffHtml({
        appId: rawApp,
        subUrl: unsealed.subUrl,
        label: unsealed.label,
        lang,
        userAgent,
        nonce,
      });

      return reply
        .code(200)
        .header('Content-Type', 'text/html; charset=utf-8')
        .header('Cache-Control', 'no-store')
        .header('Referrer-Policy', 'no-referrer')
        .header('X-Content-Type-Options', 'nosniff')
        .header('X-Robots-Tag', 'noindex, nofollow')
        .header(
          'Content-Security-Policy',
          `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';`
        )
        .send(html);
    }
  );
}
