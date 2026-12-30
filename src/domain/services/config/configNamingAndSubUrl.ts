import crypto from 'crypto';
import type { RebeccaUserDetail } from '../RebeccaService.js';

export const CREDENTIAL_KEY_RE = /^[a-f0-9-]{16,128}$/i;
export const OPAQUE_SUBSCRIPTION_TOKEN_RE = /^(?=.*[a-z])(?=.*[A-Z])[A-Za-z0-9_-]{15,}$/;
export const URL_CANDIDATE_RE = /https:\/\/[^\s<>"'`\\]+/giu;
export const MAX_REBECCA_USERNAME_LENGTH = 32;
export const MIN_REBECCA_USERNAME_LENGTH = 3;
export const MAX_COUNTER = 2_147_483_647;
const CUSTOM_NAME_SUFFIX_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export const CUSTOM_SERVICE_NAME_RE = /^[a-z][a-z0-9_]{2,20}$/u;
export const MAX_CONFIG_USER_LABEL_LENGTH = 40;

export type SanitizeConfigUserLabelResult =
  { valid: true; value: string | null } | { valid: false; reason: 'too_long' | 'invalid' };

export class ConfigLabelValidationError extends Error {
  constructor(public readonly reason: 'too_long' | 'invalid') {
    super(reason === 'too_long' ? 'USER_LABEL_TOO_LONG' : 'INVALID_USER_LABEL');
    this.name = 'ConfigLabelValidationError';
  }
}

function isStrippedLabelChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code <= 0x1f) {
    return code !== 0x09 && code !== 0x0a && code !== 0x0d;
  }
  return (
    code === 0x7f ||
    code === 0x200b ||
    (code >= 0x200d && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}

/**
 * Sanitize and validate an optional user-supplied service label (`max 40` chars).
 * Preserves Persian ZWNJ (`\u200c`) while stripping control and directional
 * override characters and collapsing repeated whitespace/newlines.
 */
export function sanitizeConfigUserLabel(
  raw: string | null | undefined
): SanitizeConfigUserLabelResult {
  if (raw === null || raw === undefined) {
    return { valid: true, value: null };
  }
  if (typeof raw !== 'string') {
    return { valid: false, reason: 'invalid' };
  }
  const cleaned = [...raw]
    .filter((ch) => !isStrippedLabelChar(ch))
    .join('')
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/\s{2,}/gu, ' ')
    .trim();

  if (!cleaned) {
    return { valid: true, value: null };
  }
  if (/[<>]/u.test(cleaned)) {
    return { valid: false, reason: 'invalid' };
  }
  if ([...cleaned].length > MAX_CONFIG_USER_LABEL_LENGTH) {
    return { valid: false, reason: 'too_long' };
  }
  return { valid: true, value: cleaned };
}

/** Normalize and validate a customer-supplied custom service name. */
export function normalizeCustomServiceName(raw: string): string | null {
  const normalized = raw
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff`]/gu, '')
    .replace(/[۰-۹]/gu, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/gu, (d) => String(d.charCodeAt(0) - 0x0660))
    .trim()
    .toLowerCase();
  if (!CUSTOM_SERVICE_NAME_RE.test(normalized)) return null;
  // Disallow large numeric suffixes (>= 7 digits) that could spoof Telegram IDs or poison counters.
  if (/_\d{7,}$/u.test(normalized)) return null;
  return normalized;
}

/** Check whether a custom naming template includes a random uniqueness token. */
export function templateHasRandomToken(template: string): boolean {
  return (
    template.includes('{random4}') ||
    template.includes('{random6}') ||
    template.includes('{random8}')
  );
}

/**
 * Determine whether a custom naming template requires sequential counter
 * generation. Templates that already include `{random4}`, `{random6}`, or
 * `{random8}` without `{counter}` are collision-resistant on their own and
 * must not have an extra `_{counter}` appended.
 */
export function templateUsesCounter(template: string): boolean {
  return template.includes('{counter}') || !templateHasRandomToken(template);
}

export function randomAlphanumericSuffix(length: number): string {
  const bytes = crypto.randomBytes(length);
  let suffix = '';
  for (let i = 0; i < length; i += 1) {
    suffix += CUSTOM_NAME_SUFFIX_ALPHABET[bytes[i]! % CUSTOM_NAME_SUFFIX_ALPHABET.length];
  }
  return suffix;
}

/** Normalize names to Rebecca's verified 3–32 character username contract. */
export function sanitize(name: string): string {
  return name.replace(/[^a-zA-Z0-9._@-]/g, '_').toLowerCase();
}

export function toRebeccaUsername(name: string, counter: number): string {
  const suffix = `_${counter}`;
  let normalized = sanitize(name);
  if (!normalized) normalized = `cfg${suffix}`;

  if (normalized.length > MAX_REBECCA_USERNAME_LENGTH) {
    const prefixLength = MAX_REBECCA_USERNAME_LENGTH - suffix.length;
    const prefix = normalized.slice(0, Math.max(0, prefixLength)) || 'cfg';
    normalized = `${prefix}${suffix}`;
  }

  if (normalized.length < MIN_REBECCA_USERNAME_LENGTH) {
    normalized = `cfg${suffix}`;
  }
  if (normalized.length > MAX_REBECCA_USERNAME_LENGTH) {
    throw new Error('CONFIG_USERNAME_TOO_LONG');
  }
  return normalized;
}

export function toRebeccaRandomUsername(name: string, randomTail: string): string {
  const cleanTail = sanitize(randomTail) || '8f2d';
  const suffix = `_${cleanTail}`;
  let normalized = sanitize(name);
  if (!normalized) normalized = `cfg${suffix}`;

  if (normalized.length > MAX_REBECCA_USERNAME_LENGTH) {
    const prefixLength = MAX_REBECCA_USERNAME_LENGTH - suffix.length;
    const head = normalized.slice(0, Math.max(0, prefixLength)).replace(/_+$/u, '') || 'cfg';
    normalized = `${head}${suffix}`.slice(0, MAX_REBECCA_USERNAME_LENGTH);
  }

  if (normalized.length < MIN_REBECCA_USERNAME_LENGTH) {
    normalized = `cfg${suffix}`.slice(0, MAX_REBECCA_USERNAME_LENGTH);
  }
  return normalized;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getDateTokens(now = new Date()): {
  date: string;
  year: string;
  yy: string;
  month: string;
  day: string;
  jalali_year: string;
  jyear: string;
  jalali_month: string;
  jmonth: string;
  jalali_day: string;
  jday: string;
} {
  const yy = String(now.getFullYear()).slice(-2);
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const dateStr = `${yy}${month}`;

  let jyear = '1405';
  let jmonth = '01';
  let jday = '01';
  try {
    const parts = new Intl.DateTimeFormat('en-US-u-ca-persian', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    const pYear = parts.find((p) => p.type === 'year')?.value;
    const pMonth = parts.find((p) => p.type === 'month')?.value;
    const pDay = parts.find((p) => p.type === 'day')?.value;
    if (pYear) jyear = pYear;
    if (pMonth) jmonth = pMonth.padStart(2, '0');
    if (pDay) jday = pDay.padStart(2, '0');
  } catch {
    // Fallback if Persian calendar locale not supported in environment
  }

  return {
    date: dateStr,
    year,
    yy,
    month,
    day,
    jalali_year: jyear,
    jyear,
    jalali_month: jmonth,
    jmonth,
    jalali_day: jday,
    jday,
  };
}

export function renderNamingTemplate(
  template: string,
  values: {
    prefix: string;
    telegramId: number | string;
    counter?: number | string;
    random4: string;
    random6: string;
    random8: string;
    dateTokens?: ReturnType<typeof getDateTokens>;
  }
): string {
  const dt = values.dateTokens ?? getDateTokens();
  return template
    .replaceAll('{prefix}', values.prefix)
    .replaceAll('{telegram_id}', String(values.telegramId))
    .replaceAll('{counter}', values.counter !== undefined ? String(values.counter) : '')
    .replaceAll('{random4}', values.random4)
    .replaceAll('{random6}', values.random6)
    .replaceAll('{random8}', values.random8)
    .replaceAll('{date}', dt.date)
    .replaceAll('{year}', dt.year)
    .replaceAll('{yy}', dt.yy)
    .replaceAll('{month}', dt.month)
    .replaceAll('{day}', dt.day)
    .replaceAll('{jalali_year}', dt.jalali_year)
    .replaceAll('{jyear}', dt.jyear)
    .replaceAll('{jalali_month}', dt.jalali_month)
    .replaceAll('{jmonth}', dt.jmonth)
    .replaceAll('{jalali_day}', dt.jalali_day)
    .replaceAll('{jday}', dt.jday);
}

export function templateCounterPattern(template: string, prefix: string): RegExp {
  const primaryMarker = '__counter_primary__';
  const additionalMarker = '__counter_additional__';
  let foundCounter = false;
  let source = template.replace(/\{counter\}/g, () => {
    if (!foundCounter) {
      foundCounter = true;
      return primaryMarker;
    }
    return additionalMarker;
  });
  if (!foundCounter) source += `_${primaryMarker}`;
  source = source
    .replaceAll('{prefix}', prefix)
    .replaceAll('{telegram_id}', '__telegram__')
    .replaceAll('{random4}', '__random__')
    .replaceAll('{random6}', '__random6__')
    .replaceAll('{random8}', '__random8__')
    .replaceAll('{date}', '__date__')
    .replaceAll('{year}', '__year__')
    .replaceAll('{yy}', '__yy__')
    .replaceAll('{month}', '__month__')
    .replaceAll('{day}', '__day__')
    .replaceAll('{jalali_year}', '__jyear__')
    .replaceAll('{jyear}', '__jyear__')
    .replaceAll('{jalali_month}', '__jmonth__')
    .replaceAll('{jmonth}', '__jmonth__')
    .replaceAll('{jalali_day}', '__jday__')
    .replaceAll('{jday}', '__jday__');
  const projected = sanitize(source)
    .replace(primaryMarker, '0')
    .replaceAll(additionalMarker, '0')
    .replaceAll('__telegram__', '999999999999999')
    .replaceAll('__random__', '0000')
    .replaceAll('__random6__', '000000')
    .replaceAll('__random8__', '00000000')
    .replaceAll('__date__', '0000')
    .replaceAll('__year__', '0000')
    .replaceAll('__yy__', '00')
    .replaceAll('__month__', '00')
    .replaceAll('__day__', '00')
    .replaceAll('__jyear__', '0000')
    .replaceAll('__jmonth__', '00')
    .replaceAll('__jday__', '00');
  if (projected.length > MAX_REBECCA_USERNAME_LENGTH) {
    return /_(?<counter>\d+)$/i;
  }
  source = escapeRegExp(sanitize(source))
    .replace(primaryMarker, '(?<counter>\\d+)')
    .replaceAll(additionalMarker, '\\d+')
    .replaceAll('__telegram__', '\\d+')
    .replaceAll('__random__', '[a-f0-9]{4}')
    .replaceAll('__random6__', '[a-f0-9]{6}')
    .replaceAll('__random8__', '[a-f0-9]{8}')
    .replaceAll('__date__', '\\d{4}')
    .replaceAll('__year__', '\\d{4}')
    .replaceAll('__yy__', '\\d{2}')
    .replaceAll('__month__', '\\d{2}')
    .replaceAll('__day__', '\\d{2}')
    .replaceAll('__jyear__', '\\d{4}')
    .replaceAll('__jmonth__', '\\d{2}')
    .replaceAll('__jday__', '\\d{2}');
  return new RegExp(`^${source}$`, 'i');
}

export interface CustomNamingTemplatePreview {
  /** Final Rebecca-compliant username (3–32 chars, lowercase, sanitized). */
  preview: string;
  /** True when the template lacked `{counter}` and `{random*}`, so `_{counter}` was auto-appended. */
  autoCounterAppended: boolean;
  /** True when the rendered candidate exceeded Rebecca's 32-character limit and was trimmed. */
  truncated: boolean;
}

export function previewCustomNamingTemplate(
  template: string,
  prefix: string,
  sampleTelegramId = 6698253699,
  sampleCounter = 1,
  now = new Date()
): CustomNamingTemplatePreview {
  const isDefaultSeed = sampleTelegramId === 6698253699 && sampleCounter === 1;
  const seedDigest = isDefaultSeed
    ? ''
    : crypto.createHash('sha256').update(`${sampleTelegramId}:${sampleCounter}`).digest('hex');
  const random4 = isDefaultSeed ? '8f2d' : seedDigest.slice(0, 4);
  const random6 = isDefaultSeed ? 'a7f9b2' : seedDigest.slice(4, 10);
  const random8 = isDefaultSeed ? 'd3f1a24c' : seedDigest.slice(10, 18);

  const dateTokens = getDateTokens(now);
  const usesCounter = templateUsesCounter(template);
  const autoCounterAppended = usesCounter && !template.includes('{counter}');
  const rendered = renderNamingTemplate(template, {
    prefix,
    telegramId: sampleTelegramId,
    counter: usesCounter ? sampleCounter : undefined,
    random4,
    random6,
    random8,
    dateTokens,
  });

  if (!usesCounter) {
    const fallbackTail = template.includes('{random8}')
      ? random8
      : template.includes('{random6}')
        ? random6
        : random4;
    const rawNormalized = sanitize(rendered);
    return {
      preview: toRebeccaRandomUsername(rendered, fallbackTail),
      autoCounterAppended: false,
      truncated: rawNormalized.length > MAX_REBECCA_USERNAME_LENGTH,
    };
  }

  const name = template.includes('{counter}') ? rendered : `${rendered}_${sampleCounter}`;
  const rawNormalized = sanitize(name);
  return {
    preview: toRebeccaUsername(name, sampleCounter),
    autoCounterAppended,
    truncated: rawNormalized.length > MAX_REBECCA_USERNAME_LENGTH,
  };
}

export function previewConfigName(
  translationService: { getSetting: (key: string, fallback?: string) => string },
  sampleTelegramId = 6698253699,
  sampleCounter = 1
): string {
  const mode = translationService.getSetting('naming_mode', 'custom');
  const prefix = translationService.getSetting('naming_prefix', 'rebecca');
  const now = new Date();
  const yy = String(now.getFullYear()).slice(-2);
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dateStr = `${yy}${mm}`;

  const isDefaultSeed = sampleTelegramId === 6698253699 && sampleCounter === 1;
  const seedDigest = isDefaultSeed
    ? ''
    : crypto.createHash('sha256').update(`${sampleTelegramId}:${sampleCounter}`).digest('hex');
  const random6 = isDefaultSeed ? 'a7f9b2' : seedDigest.slice(4, 10);
  const random8 = isDefaultSeed ? 'd3f1a24c' : seedDigest.slice(10, 18);

  if (mode === 'prefix_number') {
    return toRebeccaUsername(`${prefix}_${sampleCounter}`, sampleCounter);
  }
  if (mode === 'telegramid_number') {
    return toRebeccaUsername(`${sampleTelegramId}_${sampleCounter}`, sampleCounter);
  }
  if (mode === 'prefix_telegramid_number') {
    return toRebeccaUsername(`${prefix}_${sampleTelegramId}_${sampleCounter}`, sampleCounter);
  }
  if (mode === 'prefix_random') {
    return toRebeccaRandomUsername(`${prefix}_${random6}`, random6);
  }
  if (mode === 'random_alphanumeric') {
    const shortPrefix = sanitize(prefix).slice(0, 4) || 'cfg';
    return toRebeccaRandomUsername(`${shortPrefix}_${random8}`, random8);
  }
  if (mode === 'prefix_date_counter') {
    return toRebeccaUsername(`${prefix}_${dateStr}_${sampleCounter}`, sampleCounter);
  }
  const template = translationService.getSetting(
    'custom_naming_template',
    '{prefix}_{telegram_id}_{counter}'
  );
  return previewCustomNamingTemplate(template, prefix, sampleTelegramId, sampleCounter, now)
    .preview;
}

export function prefixCounterPattern(prefix: string): RegExp {
  const normalized = sanitize(prefix);
  if (`${normalized}_${MAX_COUNTER}`.length > MAX_REBECCA_USERNAME_LENGTH) {
    return /_(?<counter>\d+)$/i;
  }
  return new RegExp(`^${escapeRegExp(normalized)}_(?<counter>\\d+)$`, 'i');
}

export function prefixDateCounterPattern(prefix: string): RegExp {
  const normalized = sanitize(prefix);
  if (`${normalized}_9999_${MAX_COUNTER}`.length > MAX_REBECCA_USERNAME_LENGTH) {
    return /_(?<counter>\d+)$/i;
  }
  return new RegExp(`^${escapeRegExp(normalized)}_\\d{4}_(?<counter>\\d+)$`, 'i');
}

export function prefixTelegramIdCounterPattern(prefix: string): RegExp {
  const normalized = sanitize(prefix);
  if (`${normalized}_999999999999999_${MAX_COUNTER}`.length > MAX_REBECCA_USERNAME_LENGTH) {
    return /_(?<counter>\d+)$/i;
  }
  return new RegExp(`^${escapeRegExp(normalized)}_\\d+_(?<counter>\\d+)$`, 'i');
}

export function trimMessagePunctuation(value: string): string {
  return value.replace(/[.,!?;:]+$/u, '').replace(/[)\]}]+$/u, '');
}

export function normalizeSubscriptionUrl(value: string): URL | null {
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      return null;
    }
    parsed.hash = '';
    return parsed;
  } catch {
    return null;
  }
}

export function isLikelySubscriptionUrl(url: URL): boolean {
  const terminalSegment = url.pathname.split('/').filter(Boolean).at(-1);
  return (
    terminalSegment !== undefined &&
    (CREDENTIAL_KEY_RE.test(terminalSegment) || OPAQUE_SUBSCRIPTION_TOKEN_RE.test(terminalSegment))
  );
}

export function subscriptionUrlBelongsToUser(submittedUrl: URL, user: RebeccaUserDetail): boolean {
  return canonicalSubscriptionUrls(user).some((candidate) => {
    const normalized = normalizeSubscriptionUrl(candidate);
    return normalized?.toString() === submittedUrl.toString();
  });
}

export function canonicalSubscriptionUrls(user: RebeccaUserDetail): string[] {
  const variants = user.subscription_urls;
  const aliases =
    variants && typeof variants === 'object'
      ? Object.values(variants).filter((value): value is string => typeof value === 'string')
      : [];
  return [user.subscription_url, user.key_subscription_url, ...aliases].filter(
    (value): value is string => typeof value === 'string' && value.length > 0
  );
}

export function explicitUsernameFromSubscriptionUrl(url: URL): string | null {
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length < 3) return null;
  const encodedUsername = parts.at(-2);
  if (!encodedUsername) return null;
  try {
    const username = decodeURIComponent(encodedUsername);
    return /^[a-z0-9_-]{1,128}$/i.test(username) ? username : null;
  } catch {
    return null;
  }
}
