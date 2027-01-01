/**
 * Pure Telegram formatting helpers shared inside the domain layer so domain
 * services never depend on the Telegram transport adapter (`src/telegram/` or `grammy`).
 */

/** Escape untrusted values interpolated into Telegram legacy Markdown text. */
export function escapeTelegramMarkdown(value: string | number): string {
  // Escape `<` and `>` as well so untrusted values (e.g. service labels) can
  // never smuggle raw Telegram HTML tags (`<a href=...>`, `<blockquote>`) past
  // the Markdown-to-HTML upgrader.
  return String(value).replace(/([\\_*[\x60<>])/gu, '\\$1');
}

/** Strip backticks, newlines, and trailing backslashes from values embedded inside Telegram Markdown inline-code spans. */
export function sanitizeTelegramInlineCode(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/[\r\n]+/gu, ' ')
    .replace(/`/gu, '')
    .replace(/\\+$/u, '');
}

/** Isolate a Left-to-Right span (units, dates, +/-%, codes) inside an RTL Telegram line. */
export function bidiLtr(value: string): string {
  return value ? `\u2066${value}\u2069` : '';
}

/** Isolate a label whose script may be Latin or mixed inside an RTL Telegram line. */
export function bidiAuto(value: string): string {
  return value ? `\u2068${value}\u2069` : '';
}

/** Join inline segments inside a Persian RTL line with RLM-anchored separators. */
export function joinRtlSegments(parts: readonly string[], separator = ' · '): string {
  const clean = parts.filter((part) => part.length > 0);
  if (clean.length <= 1) return clean[0] ?? '';
  return clean.join(`\u200f${separator}\u200f`);
}

/** Prepend RLM to every non-empty line of a standalone Persian Telegram message. */
export function formatPersianLines(content: string): string {
  if (!content) return content;
  const rlm = '\u200f';
  const lrm = '\u200e';
  return content
    .split('\n')
    .map((line) => {
      if (!line || line.startsWith(rlm) || line.startsWith(lrm)) return line;
      return `${rlm}${line}`;
    })
    .join('\n');
}

/** Resolve a bilingual "FA | EN" label into the requested locale. */
export function resolveBilingualLabel(raw: string, locale: 'fa' | 'en'): string {
  const trimmed = raw.trim();
  if (!trimmed.includes('|')) return trimmed;
  const parts = trimmed.split('|').map((s) => s.trim());
  const faPart = parts[0] || '';
  const enPart = parts[1] || faPart;
  return locale === 'fa' ? faPart || enPart : enPart || faPart;
}

/** Resolve a validated IANA timezone (defaults to TIMEZONE env or Asia/Tehran). */
export function resolveSafeTimezone(preferred?: string): string {
  const candidate = (preferred ?? process.env.TIMEZONE ?? 'Asia/Tehran').trim() || 'Asia/Tehran';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'UTC';
  }
}

/**
 * Format a config username together with its optional private `userLabel`
 * for Telegram legacy Markdown output (`\`username\`` when no label is set,
 * `\`username\` (label)` when set so existing username patterns stay intact).
 */
export function formatTelegramConfigRef(configUsername: string, userLabel?: string | null): string {
  const safeCode = `\`${sanitizeTelegramInlineCode(configUsername)}\``;
  const trimmedLabel = userLabel?.trim();
  if (!trimmedLabel) return safeCode;
  return `${safeCode} (${escapeTelegramMarkdown(trimmedLabel)})`;
}

/** Format a compact button title showing `userLabel` alongside `configUsername` when present. */
export function formatConfigButtonTitle(
  configUsername: string,
  userLabel?: string | null,
  maxChars = 28
): string {
  const trimmedLabel = userLabel?.trim();
  const raw = trimmedLabel ? `${trimmedLabel} (${configUsername})` : configUsername;
  const chars = [...raw];
  if (chars.length <= maxChars) return raw;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

export interface WebhookAlertScreenInput {
  emoji: string;
  title: string;
  subtitle?: string;
  primary: { emoji?: string; label: string; value: string | number };
}

/** Compose a webhook alert screen matching the bot's directional Markdown convention. */
export function formatWebhookAlertScreen(input: WebhookAlertScreenInput): string {
  const cleanTitle = input.title
    .trim()
    .replace(/^\*+|\*+$/g, '')
    .trim();
  const headerLine = input.emoji ? `${input.emoji} *${cleanTitle}*` : `*${cleanTitle}*`;
  const trimmedSubtitle = input.subtitle?.trim();
  const headerBlock = trimmedSubtitle
    ? trimmedSubtitle.startsWith('_') && trimmedSubtitle.endsWith('_')
      ? `${headerLine}\n${trimmedSubtitle}`
      : trimmedSubtitle.includes('_')
        ? `${headerLine}\n${trimmedSubtitle}`
        : `${headerLine}\n_${trimmedSubtitle}_`
    : headerLine;

  const primaryValue = String(input.primary.value);
  const icon =
    input.primary.emoji && !primaryValue.trimStart().startsWith(input.primary.emoji)
      ? `${input.primary.emoji} `
      : '';
  const primaryBlock = `${icon}*${input.primary.label}*\n${primaryValue}`;

  const content = `${headerBlock}\n\n${primaryBlock}`;
  const isRtl =
    /[\u0600-\u06ff]/u.test(input.title) || /[\u0600-\u06ff]/u.test(String(input.primary.label));

  if (isRtl) {
    const rlm = '\u200f';
    const lrm = '\u200e';
    return content
      .split('\n')
      .map((line) =>
        !line || line.startsWith(rlm) || line.startsWith(lrm) ? line : `${rlm}${line}`
      )
      .join('\n');
  }

  const lrm = '\u200e';
  const rlm = '\u200f';
  return content
    .split('\n')
    .map((line) => {
      if (!line) return line;
      const clean = line.replaceAll(rlm, '');
      if (clean.startsWith(lrm)) return clean;
      return /[\u0600-\u06ff]/u.test(clean) ? `${lrm}${clean}` : clean;
    })
    .join('\n');
}
