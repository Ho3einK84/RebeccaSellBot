import type { Transformer } from 'grammy';
import { logger } from '../infra/logger.js';
import {
  stripTelegramHtmlTags,
  upgradeMarkdownScreenToRichHtml,
  validateTelegramHtml,
} from './richHtml.js';

/**
 * Escape values interpolated into Telegram's legacy Markdown templates.
 * Templates remain administrator-editable, while untrusted values can never
 * open an entity or turn user data into formatting.
 */
export function escapeTelegramMarkdown(value: string | number): string {
  // Escape an existing backslash first, and escape `<`/`>` so untrusted values
  // interpolated into Markdown templates can never smuggle raw Telegram HTML tags
  // (`<a href=...>`, `<blockquote>`, etc.) past the Markdown-to-HTML upgrader.
  return String(value).replace(/([\\_*[\x60<>])/gu, '\\$1');
}

/**
 * Sanitize values interpolated into Telegram's legacy Markdown inline code spans (`...`).
 *
 * In Telegram legacy Markdown, code spans treat characters like `_`, `*`, `\`, and `[` as
 * raw literals, so escaping them with backslashes is harmful and shows visible `\`.
 * However, backticks (`\``) would prematurely terminate the code span, so we strip them.
 */
export function sanitizeTelegramInlineCode(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/`/gu, '')
    .replace(/[\r\n]+/gu, ' ')
    .replace(/\\+$/gu, '');
}

export const sanitizeInlineCode = sanitizeTelegramInlineCode;

export function escapeTelegramMarkdownParams(
  params: Record<string, string | number> | undefined,
  trustedKeys: readonly string[] = []
): Record<string, string | number> | undefined {
  if (!params) return undefined;
  const trusted = new Set(trustedKeys);
  return Object.fromEntries(
    Object.entries(params).map(([key, value]) => [
      key,
      trusted.has(key) ? value : escapeTelegramMarkdown(value),
    ])
  );
}

/** Telegram error emitted when an editable template contains invalid markup. */
export function isEntityParseError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return message.includes("can't parse entities") || message.includes('parse entities');
}

export interface SafeFormattingTransformerOptions {
  /**
   * When true (enabled in production bot runtime), outgoing `parse_mode: 'Markdown'`
   * payloads are automatically upgraded to Telegram Rich HTML (`<blockquote>`, `<b>`,
   * `<code>`, `<a>`) so underscore/asterisk edge cases and custom DB overrides render
   * reliably without Markdown v1 parse failures.
   */
  upgradeMarkdownToHtml?: boolean;
}

function applyHtmlUpgradeToPayload(
  payload: Record<string, unknown>
): Record<string, unknown> | null {
  // Handle editMessageMedia (`media: { caption, parse_mode }`) and sendMediaGroup (`media: [...]`)
  if (payload.media && typeof payload.media === 'object') {
    if (Array.isArray(payload.media)) {
      let changed = false;
      const upgradedMedia = payload.media.map((item) => {
        if (!item || typeof item !== 'object') return item;
        const rec = item as Record<string, unknown>;
        if (rec.parse_mode !== 'Markdown' || typeof rec.caption !== 'string') return item;
        const html = upgradeMarkdownScreenToRichHtml(rec.caption);
        if (!validateTelegramHtml(html).valid) return item;
        changed = true;
        return { ...rec, caption: html, parse_mode: 'HTML' };
      });
      return changed ? { ...payload, media: upgradedMedia } : null;
    }
    const rec = payload.media as Record<string, unknown>;
    if (rec.parse_mode === 'Markdown' && typeof rec.caption === 'string') {
      const html = upgradeMarkdownScreenToRichHtml(rec.caption);
      if (validateTelegramHtml(html).valid) {
        return { ...payload, media: { ...rec, caption: html, parse_mode: 'HTML' } };
      }
    }
  }

  if (payload.parse_mode !== 'Markdown') return null;

  const field =
    typeof payload.text === 'string'
      ? 'text'
      : typeof payload.caption === 'string'
        ? 'caption'
        : null;
  if (!field) return null;

  const rawText = payload[field] as string;
  const html = upgradeMarkdownScreenToRichHtml(rawText);
  if (!validateTelegramHtml(html).valid) return null;

  return {
    ...payload,
    [field]: html,
    parse_mode: 'HTML',
  };
}

function buildPlainFallbackPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const plainPayload: Record<string, unknown> = { ...payload };
  const wasHtml = plainPayload.parse_mode === 'HTML';
  delete plainPayload.parse_mode;

  if (wasHtml) {
    if (typeof plainPayload.text === 'string') {
      plainPayload.text = stripTelegramHtmlTags(plainPayload.text);
    }
    if (typeof plainPayload.caption === 'string') {
      plainPayload.caption = stripTelegramHtmlTags(plainPayload.caption);
    }
  }

  if (plainPayload.media && typeof plainPayload.media === 'object') {
    const stripMediaItem = (item: unknown): unknown => {
      if (!item || typeof item !== 'object') return item;
      const rec = { ...(item as Record<string, unknown>) };
      const itemWasHtml = rec.parse_mode === 'HTML';
      delete rec.parse_mode;
      if (itemWasHtml && typeof rec.caption === 'string') {
        rec.caption = stripTelegramHtmlTags(rec.caption);
      }
      return rec;
    };
    plainPayload.media = Array.isArray(plainPayload.media)
      ? plainPayload.media.map(stripMediaItem)
      : stripMediaItem(plainPayload.media);
  }

  return plainPayload;
}

function hasAnyParseMode(payload: Record<string, unknown>): boolean {
  if (payload.parse_mode) return true;
  if (payload.media && typeof payload.media === 'object') {
    if (Array.isArray(payload.media)) {
      return payload.media.some(
        (item) =>
          Boolean(item) &&
          typeof item === 'object' &&
          Boolean((item as Record<string, unknown>).parse_mode)
      );
    }
    return Boolean((payload.media as Record<string, unknown>).parse_mode);
  }
  return false;
}

/**
 * Last-resort delivery guard. Valid templates retain their formatting; a
 * malformed database override is retried as plain text instead of leaving a
 * dead button or a blank screen.
 */
export function safeFormattingTransformer(
  options: SafeFormattingTransformerOptions = {}
): Transformer {
  const upgradeMarkdownToHtml = options.upgradeMarkdownToHtml === true;

  return async (prev, method, payload, signal) => {
    const rawCandidate = payload as Record<string, unknown>;
    const effectivePayload = upgradeMarkdownToHtml
      ? ((applyHtmlUpgradeToPayload(rawCandidate) ?? payload) as typeof payload)
      : payload;

    try {
      const res = await prev(method, effectivePayload, signal);
      if (!res.ok && res.description && isEntityParseError(new Error(res.description))) {
        const candidate = effectivePayload as Record<string, unknown>;
        if (hasAnyParseMode(candidate)) {
          const plainPayload = buildPlainFallbackPayload(candidate);
          logger.warn(
            { method, parseMode: candidate.parse_mode ?? 'media', description: res.description },
            'Telegram template markup was invalid; retrying safely as plain text'
          );
          return await prev(method, plainPayload as typeof payload, signal);
        }
      }
      return res;
    } catch (error) {
      const candidate = effectivePayload as Record<string, unknown>;
      if (!hasAnyParseMode(candidate) || !isEntityParseError(error)) throw error;

      const plainPayload = buildPlainFallbackPayload(candidate);
      logger.warn(
        { method, parseMode: candidate.parse_mode ?? 'media', error },
        'Telegram template markup was invalid; retrying safely as plain text'
      );
      return prev(method, plainPayload as typeof payload, signal);
    }
  };
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

/**
 * Validate Telegram Markdown v1 syntax before persisting template changes.
 */
export function validateTelegramMarkdown(text: string): { valid: boolean; error?: string } {
  if (!text) return { valid: true };

  let inBacktick = false;
  let inAsterisk = false;
  let inUnderscore = false;
  let inLinkText = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (char === '`') {
      if (inBacktick || !isEscapedAt(text, i)) {
        inBacktick = !inBacktick;
      }
      continue;
    }

    if (inBacktick) continue;

    if (char === '*') {
      if (!inAsterisk && isEscapedAt(text, i)) continue;
      inAsterisk = !inAsterisk;
    } else if (char === '_') {
      if (!inUnderscore && isEscapedAt(text, i)) continue;
      inUnderscore = !inUnderscore;
    } else if (char === '[') {
      if (isEscapedAt(text, i)) continue;
      inLinkText = true;
    } else if (char === ']') {
      if (isEscapedAt(text, i)) continue;
      inLinkText = false;
    }
  }

  if (inBacktick) {
    return { valid: false, error: 'Unmatched backtick (`) marker' };
  }
  if (inAsterisk) {
    return { valid: false, error: 'Unmatched asterisk (*) marker' };
  }
  if (inUnderscore) {
    return { valid: false, error: 'Unmatched underscore (_) marker' };
  }
  if (inLinkText) {
    return { valid: false, error: 'Unclosed link bracket ([)' };
  }

  return { valid: true };
}
