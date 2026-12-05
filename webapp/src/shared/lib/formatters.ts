export function toPersianDigits(value: string | number): string {
  const str = String(value);
  const persianDigits = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];
  return str.replace(/[0-9]/g, (d) => persianDigits[Number(d)] ?? d);
}

export function normalizeInputDigits(input: string): string {
  const persianDigits = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];
  const arabicDigits = ['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'];
  let res = input.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu, '');
  for (let i = 0; i < 10; i++) {
    res = res.replaceAll(persianDigits[i]!, String(i)).replaceAll(arabicDigits[i]!, String(i));
  }
  return res;
}

/**
 * Safely parses a user-entered currency amount (handles Persian/Arabic digits,
 * thousands separators, BiDi marks, and trailing decimals like `50,000.00` without
 * multiplying by 100 or accepting negative signs).
 */
export function parseTopupAmountInput(input: string): number {
  const normalized = normalizeInputDigits(input).trim();
  if (!normalized || normalized.startsWith('-')) return 0;
  const stripped = normalized.replace(/[,٬،_\s]+/gu, '').replace(/٫/gu, '.');
  const match = /^(\d+)(?:\.(\d*))?$/u.exec(stripped);
  if (!match) return 0;
  const intValue = Number.parseInt(match[1]!, 10);
  if (!Number.isSafeInteger(intValue) || intValue <= 0) return 0;
  return intValue;
}

export function formatMoney(amount: number, locale: string = 'fa'): string {
  if (!Number.isFinite(amount)) return '-';
  const rounded = Math.round(amount);
  if (locale === 'fa') {
    const formatted = rounded.toLocaleString('en-US');
    return toPersianDigits(formatted.replace(/,/g, '٬'));
  }
  return rounded.toLocaleString('en-US');
}

export function formatNumber(num: number, locale: string = 'fa'): string {
  if (!Number.isFinite(num)) return '-';
  const rounded = Math.round(num);
  if (locale === 'fa') {
    const formatted = rounded.toLocaleString('en-US');
    return toPersianDigits(formatted.replace(/,/g, '٬'));
  }
  return rounded.toLocaleString('en-US');
}

export function formatDecimal(num: number, locale: string = 'fa', maxFractionDigits = 3): string {
  if (!Number.isFinite(num)) return '-';
  const formatted = num.toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxFractionDigits,
  });
  if (locale === 'fa') {
    return toPersianDigits(formatted.replace(/,/g, '٬').replace(/\./g, '٫'));
  }
  return formatted;
}

export function formatId(value: string | number | null | undefined, locale: string = 'fa'): string {
  if (value === null || value === undefined || value === '') return '-';
  const raw = String(value);
  return locale === 'fa' ? toPersianDigits(raw) : raw;
}

export function formatCardNumberSpaced(raw: string): string {
  const cleaned = normalizeInputDigits(raw).replace(/\D/g, '');
  return cleaned.replace(/(\d{4})/g, '$1 ').trim();
}

/**
 * Strip invisible/blank filler characters commonly used in Telegram display names
 * (Hangul filler \u3164, Braille blank \u2800, zero-width & directional marks)
 * so blank-looking names fall back cleanly just like the Telegram admin UI.
 */
const INVISIBLE_NAME_CHARS_RE =
  /(?:\p{Cc}|\p{Cf}|\p{Zl}|\p{Zp}|\u034F|\u115F|\u1160|\u17B4|\u17B5|\u2800|\u3000|\u3164|\uFFA0)+/gu;

export function formatReceiptShortId(receiptId: string): string {
  const match = receiptId.match(/_([a-zA-Z0-9]{4,8})$/u);
  if (match) return match[1]!;
  return receiptId.length > 8 ? receiptId.slice(-6) : receiptId;
}

export function getAvatarChar(name?: string | null, username?: string | null): string {
  const cleanName = (name ?? '').replace(INVISIBLE_NAME_CHARS_RE, ' ').trim();
  const cleanUsername = (username ?? '').replace(INVISIBLE_NAME_CHARS_RE, ' ').trim();
  const raw = cleanName || cleanUsername;
  if (!raw) return '👤';
  const clean = raw.replace(/[\u200B-\u200F\uFEFF\u00AD\u2060-\u206F\uFFF0-\uFFFF]/g, '').trim();
  if (!clean) return '👤';
  const match = clean.match(/\p{L}|\p{N}/u);
  if (match) return match[0].toUpperCase();
  const chars = Array.from(clean);
  return chars[0] || '👤';
}

export function sanitizeDisplayName(
  firstName?: string | null,
  lastName?: string | null,
  fallback = 'کاربر'
): { displayName: string; isMeaningful: boolean; initials: string } {
  const cleanFirst = (firstName ?? '')
    .replace(INVISIBLE_NAME_CHARS_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const cleanLast = (lastName ?? '')
    .replace(INVISIBLE_NAME_CHARS_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const rawName = [cleanFirst, cleanLast].filter(Boolean).join(' ').trim();
  const isMeaningful = rawName.replace(/[\s.,_\-!?:;~*#@^&()[\]{}|/\\]/g, '').length > 0;
  const displayName = isMeaningful ? rawName : fallback;
  const initials = isMeaningful ? ((cleanFirst[0] || '') + (cleanLast[0] || '')).toUpperCase() : '';

  return { displayName, isMeaningful, initials };
}

export function legacyCopy(text: string): boolean {
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const successful = document.execCommand('copy');
    document.body.removeChild(textarea);
    return successful;
  } catch {
    return false;
  }
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return legacyCopy(text);
    }
  }
  return legacyCopy(text);
}

export function formatIsoDate(isoString?: string | null, locale: string = 'fa'): string {
  if (!isoString) return '-';
  try {
    const date = new Date(isoString);
    if (isNaN(date.getTime())) return isoString;
    return new Intl.DateTimeFormat(locale === 'fa' ? 'fa-IR' : 'en-US', {
      dateStyle: 'short',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return isoString;
  }
}

/**
 * Format a `YYYY-MM-DD` calendar date key (or ISO string) into a compact localized
 * day/month label (`۱۶ آبان` in Persian Jalali, `Nov 7` in English).
 */
export function formatShortDate(ymdOrIso?: string | null, locale: string = 'fa'): string {
  if (!ymdOrIso) return '-';
  try {
    const normalized = /^\d{4}-\d{2}-\d{2}$/u.test(ymdOrIso) ? `${ymdOrIso}T12:00:00Z` : ymdOrIso;
    const date = new Date(normalized);
    if (isNaN(date.getTime())) return ymdOrIso;
    return new Intl.DateTimeFormat(locale === 'fa' ? 'fa-IR' : 'en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(date);
  } catch {
    return ymdOrIso;
  }
}

/** Compact axis number (`1.2M`, `450K`, or Persian `۱٫۲M` / `۴۵۰K`). */
export function formatCompactNumber(num: number, locale: string = 'fa'): string {
  if (!Number.isFinite(num)) return '-';
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (abs >= 1_000_000_000) {
    return `${sign}${formatDecimal(abs / 1_000_000_000, locale, 1)}B`;
  }
  if (abs >= 1_000_000) {
    return `${sign}${formatDecimal(abs / 1_000_000, locale, 1)}M`;
  }
  if (abs >= 1_000) {
    return `${sign}${formatDecimal(abs / 1_000, locale, 1)}K`;
  }
  return formatNumber(num, locale);
}

/**
 * Localize fallback package labels produced by AnalyticsService (e.g. `50 GB · 30d`,
 * `Renewal`, `New Config`) so RTL screens never scramble `50 GB · 30d` into `GB · 30d 50`.
 */
export function formatAnalyticsPackageLabel(rawName: string, locale: string = 'fa'): string {
  const trimmed = rawName.trim();
  if (!trimmed) return '-';
  const specMatch = /^(\d+(?:\.\d+)?)\s*GB\s*[·•/-]\s*(\d+)\s*d$/iu.exec(trimmed);
  if (specMatch) {
    const gb = Number(specMatch[1]);
    const days = Number(specMatch[2]);
    if (locale === 'fa') {
      return `${formatDecimal(gb, 'fa', 1)} گیگ · ${formatNumber(days, 'fa')} روز`;
    }
    return `${formatDecimal(gb, 'en', 1)} GB · ${formatNumber(days, 'en')}d`;
  }
  if (locale === 'fa') {
    if (trimmed === 'Renewal') return 'تمدید سرویس';
    if (trimmed === 'New Config') return 'سرویس جدید';
  }
  return trimmed;
}

export function formatBytes(bytes?: number | null, locale: string = 'fa'): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '-';
  const safe = Math.max(0, bytes);
  if (safe === 0) return locale === 'fa' ? '۰ بایت' : '0 B';
  const tb = safe / (1024 * 1024 * 1024 * 1024);
  if (tb >= 1) {
    const formatted = formatDecimal(tb, locale, 2);
    return locale === 'fa' ? `${formatted} ترابایت` : `${formatted} TB`;
  }
  const gb = safe / (1024 * 1024 * 1024);
  if (gb >= 1) {
    const formatted = formatDecimal(gb, locale, 1);
    return locale === 'fa' ? `${formatted} گیگابایت` : `${formatted} GB`;
  }
  const mb = safe / (1024 * 1024);
  if (mb >= 1) {
    const formatted = formatDecimal(mb, locale, 1);
    return locale === 'fa' ? `${formatted} مگابایت` : `${formatted} MB`;
  }
  const kb = safe / 1024;
  if (kb >= 1) {
    const formatted = formatNumber(Math.round(kb), locale);
    return locale === 'fa' ? `${formatted} کیلوبایت` : `${formatted} KB`;
  }
  return locale === 'fa'
    ? `${formatNumber(Math.round(safe), locale)} بایت`
    : `${formatNumber(Math.round(safe), locale)} B`;
}
