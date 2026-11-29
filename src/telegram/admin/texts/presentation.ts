/**
 * Pure formatting helpers for the stateless Admin Bot Texts editor (`adm:txt:*`).
 */
import type { SupportedLocale } from '../../../domain/services/TranslationService.js';
import { stripLeadingEmoji } from '../../locale.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../../rendering.js';
import { PLACEHOLDER_DESCRIPTIONS } from './catalog.js';

export const KEYS_PER_PAGE = 8;
const MAX_BUTTON_LABEL_CHARS = 48;

export type KeyListEntry = {
  key: string;
  activeText: string;
  isCustomized: boolean;
  essentialLabel?: string;
};

function truncateChars(value: string, maxChars: number): { text: string; truncated: boolean } {
  const chars = [...value];
  if (chars.length <= maxChars) return { text: value, truncated: false };
  return { text: `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`, truncated: true };
}

function cleanSnippetFromText(raw: string): string {
  const firstLine =
    raw
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !/^[─\-=_]+$/u.test(line)) ?? '';
  return firstLine.replace(/[*_`]/gu, '').replace(/\s+/gu, ' ').trim();
}

function shortKeyHint(key: string): string {
  const trimmed = key.startsWith('admin_') ? key.slice('admin_'.length) : key;
  const parts = trimmed.split('_').filter(Boolean);
  if (parts.length <= 2) return trimmed;
  return `${parts[0]}_${parts[1]}`;
}

export function formatKeyListButtonLabels(
  entries: readonly KeyListEntry[],
  locale: SupportedLocale
): string[] {
  const baseLabels = entries.map((entry) => {
    if (entry.essentialLabel) return entry.essentialLabel;
    const snippet = cleanSnippetFromText(entry.activeText);
    const qualified = `${locale}.${entry.key}`;
    if (!snippet || snippet === qualified || snippet === entry.key) {
      return entry.key;
    }
    return snippet;
  });

  const labelCounts = new Map<string, number>();
  for (const label of baseLabels) {
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  }

  return entries.map((entry, idx) => {
    let label = baseLabels[idx]!;
    if ((labelCounts.get(label) ?? 0) > 1 && !entry.essentialLabel) {
      label = `${label} (${shortKeyHint(entry.key)})`;
    }

    const hasLeadingEmoji = stripLeadingEmoji(label) !== label;
    if (entry.isCustomized) {
      if (hasLeadingEmoji) {
        const trimmed = truncateChars(label, MAX_BUTTON_LABEL_CHARS - 4).text;
        return `${trimmed} · ✏️`;
      }
      const trimmed = truncateChars(label, MAX_BUTTON_LABEL_CHARS - 3).text;
      return `✏️ ${trimmed}`;
    }

    return truncateChars(label, MAX_BUTTON_LABEL_CHARS).text;
  });
}

export function formatPlaceholderLines(
  placeholders: readonly string[],
  uiLocale: SupportedLocale
): string {
  return placeholders
    .map((name) => {
      const desc = PLACEHOLDER_DESCRIPTIONS[name]?.[uiLocale] ?? PLACEHOLDER_DESCRIPTIONS[name]?.fa;
      const token = `\`{${sanitizeTelegramInlineCode(name)}}\``;
      return desc ? `• ${token} — ${escapeTelegramMarkdown(desc)}` : `• ${token}`;
    })
    .join('\n');
}
