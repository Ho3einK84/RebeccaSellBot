/**
 * Validation and safe live-preview helpers for the stateless Admin Bot Texts editor (`adm:txt:*`).
 */
import type { ConversationContext } from '../../types.js';
import type { SupportedLocale } from '../../../domain/services/TranslationService.js';
import {
  ensureEnglishLineDirection,
  ensurePersianLineDirection,
  localizedNumber,
  t,
} from '../../locale.js';
import { sanitizeTelegramInlineCode, validateTelegramMarkdown } from '../../rendering.js';
import {
  localeDisplayLabel,
  MAX_BUTTON_LABEL_LENGTH,
  type BotTextValidationResult,
} from './catalog.js';

const MAX_LIVE_PREVIEW_CHARS = 3_400;

export function formatValidationError(
  validation: BotTextValidationResult,
  ctx: ConversationContext
): string {
  if (validation.errorReason === 'EMPTY') {
    return t(ctx, 'admin_text_error_empty');
  }
  if (validation.errorReason === 'TOO_LONG') {
    return t(ctx, 'admin_text_error_too_long');
  }
  if (validation.errorReason === 'BUTTON_MULTILINE') {
    return t(ctx, 'admin_text_error_button_multiline');
  }
  if (validation.errorReason === 'BUTTON_TOO_LONG') {
    return t(ctx, 'admin_text_error_button_too_long', {
      max: localizedNumber(MAX_BUTTON_LABEL_LENGTH, ctx),
    });
  }
  if (validation.errorReason === 'INVALID_MARKDOWN') {
    return t(ctx, 'admin_text_invalid_markdown', {
      error: validation.markdownError ?? '',
    });
  }

  const lines: string[] = [];
  if (validation.missingPlaceholders.length > 0) {
    lines.push(
      t(ctx, 'admin_text_error_missing_placeholders', {
        placeholders: validation.missingPlaceholders
          .map((p) => `\`{${sanitizeTelegramInlineCode(p)}}\``)
          .join('، '),
      })
    );
  }
  if (validation.extraPlaceholders.length > 0) {
    lines.push(
      t(ctx, 'admin_text_error_extra_placeholders', {
        placeholders: validation.extraPlaceholders
          .map((p) => `\`{${sanitizeTelegramInlineCode(p)}}\``)
          .join('، '),
      })
    );
  }
  return lines.length > 0 ? lines.join('\n') : t(ctx, 'admin_text_error_empty');
}

/**
 * Validate Telegram Markdown v1 syntax on a translation template without
 * falsely flagging underscores inside `{snake_case}` placeholders.
 */
export function validateTemplateMarkdown(template: string): { valid: boolean; error?: string } {
  const placeholderNeutralized = template.replace(/\{[a-z0-9_]+\}/giu, 'X');
  return validateTelegramMarkdown(placeholderNeutralized);
}

export type LivePreviewPayload = {
  text: string;
  plainFallbackText: string;
  parseMode: 'Markdown' | undefined;
  usedFallback: boolean;
};

export function composeLivePreviewPayload(
  ctx: ConversationContext,
  key: string,
  editLocale: SupportedLocale,
  renderedSample: string
): LivePreviewPayload {
  const directedSample =
    editLocale === 'fa'
      ? ensurePersianLineDirection(renderedSample)
      : ensureEnglishLineDirection(renderedSample);

  const sampleChars = [...directedSample];
  const truncated = sampleChars.length > MAX_LIVE_PREVIEW_CHARS;
  const visibleSample = truncated
    ? `${sampleChars.slice(0, MAX_LIVE_PREVIEW_CHARS - 1).join('')}…`
    : directedSample;

  const title = t(ctx, 'admin_text_preview_title');
  const langBadge = localeDisplayLabel(editLocale);
  const truncNote = truncated ? `\n\n${t(ctx, 'admin_text_preview_truncated')}` : '';

  const rawMarkdownHeader = `👁️ *${title}*\n\`${sanitizeTelegramInlineCode(key)}\` · ${langBadge}`;
  const markdownHeader =
    editLocale === 'fa'
      ? ensurePersianLineDirection(rawMarkdownHeader)
      : ensureEnglishLineDirection(rawMarkdownHeader);
  const markdownMessage = `${markdownHeader}\n\n${visibleSample}${truncNote}`;
  const rawPlainHeader = `👁️ ${title}\n${key} · ${langBadge}`;
  const plainHeader =
    editLocale === 'fa'
      ? ensurePersianLineDirection(rawPlainHeader)
      : ensureEnglishLineDirection(rawPlainHeader);
  const plainFallbackText = `${plainHeader}\n\n${visibleSample}${truncNote}\n\n${t(ctx, 'admin_text_preview_fallback_notice')}`;

  if (validateTelegramMarkdown(markdownMessage).valid) {
    return {
      text: markdownMessage,
      plainFallbackText,
      parseMode: 'Markdown',
      usedFallback: false,
    };
  }

  return {
    text: plainFallbackText,
    plainFallbackText,
    parseMode: undefined,
    usedFallback: true,
  };
}
