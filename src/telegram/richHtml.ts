/**
 * Telegram Rich HTML rendering engine (standard HTML + `<blockquote>` / `<blockquote expandable>`).
 *
 * Replaces fragile Legacy Markdown v1 parsing while automatically converting
 * legacy administrator-edited Markdown templates stored in PostgreSQL into
 * clean, entity-safe Telegram HTML.
 *
 * Intentionally excludes Telegram Premium custom emojis (`<tg-emoji>`).
 */

export interface TelegramMessageEntityLike {
  type: string;
  offset: number;
  length: number;
  url?: string;
  language?: string;
}

const SUPPORTED_HTML_TAGS = new Set([
  'b',
  'strong',
  'i',
  'em',
  'u',
  'ins',
  's',
  'strike',
  'del',
  'code',
  'pre',
  'a',
  'blockquote',
  'tg-spoiler',
]);

const SAFE_URL_RE = /^(?:https?:\/\/|tg:\/\/|mailto:)/iu;

/** Escape text for safe interpolation inside Telegram HTML text nodes. */
export function escapeTelegramHtml(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}

/** Escape a string for safe interpolation inside a double-quoted HTML attribute. */
export function escapeTelegramHtmlAttr(value: string): string {
  return escapeTelegramHtml(value).replace(/"/gu, '&quot;');
}

/** Strip supported Telegram HTML tags and decode entities for plain-text fallback delivery. */
export function stripTelegramHtmlTags(html: string): string {
  if (!html) return '';
  return html
    .replace(
      /<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|a|blockquote|tg-spoiler)(?:\s+[^>]*)?>/giu,
      ''
    )
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&amp;/gu, '&');
}

/**
 * Validate Telegram HTML syntax (supported tag whitelist, safe attribute syntax,
 * and balanced LIFO nesting) before sending or saving templates.
 */
export function validateTelegramHtml(html: string): { valid: boolean; error?: string } {
  if (!html) return { valid: true };

  const stack: string[] = [];
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) {
      return { valid: false, error: 'Unclosed `<` bracket' };
    }

    const rawTag = html.slice(lt + 1, gt).trim();
    if (!rawTag) {
      return { valid: false, error: 'Empty HTML tag' };
    }

    const isClosing = rawTag.startsWith('/');
    const body = isClosing ? rawTag.slice(1).trim() : rawTag;
    const spaceIdx = body.search(/\s/u);
    const tagName = (spaceIdx === -1 ? body : body.slice(0, spaceIdx)).toLowerCase();
    const attrPart = spaceIdx === -1 ? '' : body.slice(spaceIdx + 1).trim();

    if (!SUPPORTED_HTML_TAGS.has(tagName)) {
      return { valid: false, error: `Unsupported HTML tag <${tagName}>` };
    }

    if (isClosing) {
      if (attrPart) {
        return { valid: false, error: `Closing tag </${tagName}> cannot contain attributes` };
      }
      const expected = stack.pop();
      if (expected !== tagName) {
        return {
          valid: false,
          error: expected
            ? `Mismatched closing tag </${tagName}> (expected </${expected}>)`
            : `Unexpected closing tag </${tagName}>`,
        };
      }
    } else {
      if (tagName === 'a') {
        if (!/^href="[^"]+"$/iu.test(attrPart)) {
          return { valid: false, error: 'Anchor tag <a> requires a double-quoted href attribute' };
        }
      } else if (tagName === 'blockquote') {
        if (attrPart && attrPart.toLowerCase() !== 'expandable') {
          return { valid: false, error: `Invalid blockquote attribute: ${attrPart}` };
        }
      } else if (tagName === 'code') {
        if (attrPart && !/^class="language-[a-z0-9_+-]+"$/iu.test(attrPart)) {
          return { valid: false, error: `Invalid code attribute: ${attrPart}` };
        }
      } else if (attrPart) {
        return { valid: false, error: `Tag <${tagName}> does not accept attributes` };
      }
      stack.push(tagName);
    }

    i = gt + 1;
  }

  if (stack.length > 0) {
    return { valid: false, error: `Unclosed HTML tag <${stack[stack.length - 1]}>` };
  }

  return { valid: true };
}

function isSupportedHtmlTagToken(rawTag: string): boolean {
  const trimmed = rawTag.trim();
  if (!trimmed) return false;
  const isClosing = trimmed.startsWith('/');
  const body = isClosing ? trimmed.slice(1).trim() : trimmed;
  const spaceIdx = body.search(/\s/u);
  const tagName = (spaceIdx === -1 ? body : body.slice(0, spaceIdx)).toLowerCase();
  const attrPart = spaceIdx === -1 ? '' : body.slice(spaceIdx + 1).trim();
  if (!SUPPORTED_HTML_TAGS.has(tagName)) return false;
  if (isClosing) return attrPart.length === 0;
  if (tagName === 'a') return /^href="[^"]+"$/iu.test(attrPart);
  if (tagName === 'blockquote') return !attrPart || attrPart.toLowerCase() === 'expandable';
  if (tagName === 'code') return !attrPart || /^class="language-[a-z0-9_+-]+"$/iu.test(attrPart);
  return attrPart.length === 0;
}

function isWordBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  return !/[\p{L}\p{N}]/u.test(ch);
}

/**
 * Convert legacy Telegram Markdown v1 (and mixed/custom database strings) into
 * clean, strictly valid Telegram HTML without breaking underscores, asterisks,
 * or pre-existing valid Telegram HTML tags.
 */
export function convertLegacyMarkdownToHtml(input: string): string {
  if (!input) return '';

  // Step 1: Extract fenced code blocks, inline code spans, and already-valid HTML tags
  // into placeholder tokens so Markdown conversion never touches code or existing tags.
  const placeholders: string[] = [];
  const hold = (htmlFragment: string): string => {
    const idx = placeholders.length;
    placeholders.push(htmlFragment);
    return `\uE000${idx}\uE001`;
  };

  let working = input;

  // 1a. Fenced code blocks ```lang\n...\n```
  working = working.replace(
    /```([a-z0-9_+-]*)\n?([\s\S]*?)```/giu,
    (_m, lang: string, body: string) => {
      const escapedBody = escapeTelegramHtml(body.replace(/\n$/u, ''));
      if (lang) {
        return hold(
          `<pre><code class="language-${lang.toLowerCase()}">${escapedBody}</code></pre>`
        );
      }
      return hold(`<pre>${escapedBody}</pre>`);
    }
  );

  // 1b. Inline code spans `...` (never preceded by an odd number of backslashes)
  working = working.replace(/(^|[^\\])`([^`\n]+)`/gu, (_m, prefix: string, code: string) => {
    return `${prefix}${hold(`<code>${escapeTelegramHtml(code)}</code>`)}`;
  });

  // 1c. Preserve valid existing Telegram HTML tags ONLY if the full tag sequence is balanced
  const preservedTagCandidates: Array<{ start: number; end: number; tag: string }> = [];
  const tagRegex = /<([^<>]+)>/gu;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRegex.exec(working)) !== null) {
    if (isSupportedHtmlTagToken(tagMatch[1]!)) {
      preservedTagCandidates.push({
        start: tagMatch.index,
        end: tagMatch.index + tagMatch[0].length,
        tag: tagMatch[0],
      });
    }
  }
  if (preservedTagCandidates.length > 0) {
    const onlyTags = preservedTagCandidates.map((c) => c.tag).join('');
    if (validateTelegramHtml(onlyTags).valid) {
      let rebuilt = '';
      let cursor = 0;
      for (const candidate of preservedTagCandidates) {
        rebuilt += working.slice(cursor, candidate.start);
        rebuilt += hold(candidate.tag);
        cursor = candidate.end;
      }
      rebuilt += working.slice(cursor);
      working = rebuilt;
    }
  }

  // 1d. Markdown links [label](url) — handle escaped chars in label/url safely
  working = working.replace(
    /\[((?:\\.|[^\]\n])+)\]\(((?:\\.|[^)\s])+)\)/gu,
    (_m, rawLabel: string, rawUrl: string) => {
      const cleanUrl = rawUrl.replace(/\\([\\()])/gu, '$1');
      if (!SAFE_URL_RE.test(cleanUrl)) {
        return escapeTelegramHtml(`${rawLabel} (${cleanUrl})`);
      }
      const cleanLabel = rawLabel.replace(/\\([\\_*[\]`()])/gu, '$1');
      return hold(
        `<a href="${escapeTelegramHtmlAttr(cleanUrl)}">${escapeTelegramHtml(cleanLabel)}</a>`
      );
    }
  );

  // 1e. Unescape legacy Markdown v1 backslash escapes into protected literals
  working = working.replace(/\\([\\_*[\]`()])/gu, (_m, ch: string) => {
    return hold(escapeTelegramHtml(ch));
  });

  // Step 2: Escape raw HTML special characters in remaining plain text
  working = escapeTelegramHtml(working);

  // Step 3: Convert matched *bold* spans (single-line, non-empty)
  working = working.replace(/\*([^*\n]+)\*/gu, (_m, inner: string) => {
    if (!inner.trim()) return `*${inner}*`;
    return `<b>${inner}</b>`;
  });

  // Step 4: Convert matched _italic_ spans ONLY at word/punctuation boundaries
  // so snake_case identifiers like `user_123_abc` are never mangled.
  working = working.replace(
    /(^|[\s([{"'«،.:;!?؛\u200e\u200f])_([^_\n]+?)_(?=$|[\s)\]}"'»،.:;!?؛\u200e\u200f])/gu,
    (match, prefix: string, inner: string) => {
      if (!inner.trim()) return match;
      // Avoid matching across internal underscores when inner looks like identifier
      if (inner.includes('_')) return match;
      return `${prefix}<i>${inner}</i>`;
    }
  );

  // Step 5: Restore protected placeholders (iteratively in case of nesting)
  let restored = working;
  for (let pass = 0; pass < 3 && restored.includes('\uE000'); pass += 1) {
    restored = restored.replace(/\uE000(\d+)\uE001/gu, (_m, rawIdx: string) => {
      return placeholders[Number(rawIdx)] ?? '';
    });
  }

  return restored;
}

/**
 * Upgrade a multi-block Markdown screen (from `buildUserScreen`/`buildAdminScreen`/`buildScreen`)
 * into Rich Telegram HTML using `<blockquote>` for structured KPI / detail cards while
 * preserving header hierarchy and clean footer hints.
 */
export function upgradeMarkdownScreenToRichHtml(markdownText: string): string {
  if (!markdownText) return '';

  // If the text already uses explicit blockquotes, just convert any legacy Markdown gently.
  if (/<blockquote(?:\s+expandable)?>/iu.test(markdownText)) {
    const converted = convertLegacyMarkdownToHtml(markdownText);
    return validateTelegramHtml(converted).valid
      ? converted
      : escapeTelegramHtml(stripTelegramHtmlTags(markdownText));
  }

  const rawBlocks = markdownText.split(/\n{2,}/u);
  if (rawBlocks.length <= 1) {
    const converted = convertLegacyMarkdownToHtml(markdownText);
    return validateTelegramHtml(converted).valid ? converted : escapeTelegramHtml(markdownText);
  }

  const htmlBlocks = rawBlocks.map((block, index) => {
    const htmlBlock = convertLegacyMarkdownToHtml(block);
    // Keep the top header block (index 0) outside blockquote for clean Telegram visual hierarchy.
    if (index === 0) return htmlBlock;

    const lines = block.split('\n').filter((l) => l.trim().length > 0);
    const hasStructuredLabels = lines.some((line) => {
      const stripped = line.replace(/^[\u200e\u200f]+/u, '');
      return (
        /^\*/u.test(stripped) ||
        /^•\s+/u.test(stripped) ||
        /^(?:\p{Extended_Pictographic}|[\u2600-\u27BF])/u.test(stripped)
      );
    });
    const isCodeOnly = htmlBlock.trim().startsWith('<pre>');
    const isLastBlock = index === rawBlocks.length - 1;
    // Wrap structured KPI/detail cards in <blockquote>, leaving single-line trailing hints airy.
    const shouldBox =
      !isCodeOnly &&
      hasStructuredLabels &&
      (lines.length >= 2 || (!isLastBlock && htmlBlock.includes('<b>')));

    if (shouldBox) {
      return `<blockquote>${htmlBlock}</blockquote>`;
    }
    return htmlBlock;
  });

  const result = htmlBlocks.join('\n\n');
  if (validateTelegramHtml(result).valid) {
    return result;
  }

  const fallback = convertLegacyMarkdownToHtml(markdownText);
  return validateTelegramHtml(fallback).valid ? fallback : escapeTelegramHtml(markdownText);
}

/**
 * Convert an incoming Telegram message (`text` + UTF-16 `entities`) into exact
 * Telegram HTML (bold, italic, underline, strikethrough, spoiler, code, pre,
 * text_link, blockquote, expandable_blockquote). Standard emojis only.
 */
export function extractTelegramEntitiesToHtml(
  text: string,
  entities?: readonly TelegramMessageEntityLike[]
): string {
  if (!text) return '';
  if (!entities || entities.length === 0) {
    return escapeTelegramHtml(text);
  }

  interface TagBoundary {
    pos: number;
    kind: 'open' | 'close';
    tag: string;
    order: number;
    entityLength: number;
  }

  const boundaries: TagBoundary[] = [];
  let order = 0;

  for (const entity of entities) {
    const start = Math.max(0, Math.min(text.length, entity.offset));
    const end = Math.max(start, Math.min(text.length, entity.offset + entity.length));
    if (end <= start) continue;

    let openTag: string | null = null;
    let closeTag: string | null = null;

    switch (entity.type) {
      case 'bold':
        openTag = '<b>';
        closeTag = '</b>';
        break;
      case 'italic':
        openTag = '<i>';
        closeTag = '</i>';
        break;
      case 'underline':
        openTag = '<u>';
        closeTag = '</u>';
        break;
      case 'strikethrough':
        openTag = '<s>';
        closeTag = '</s>';
        break;
      case 'spoiler':
        openTag = '<tg-spoiler>';
        closeTag = '</tg-spoiler>';
        break;
      case 'code':
        openTag = '<code>';
        closeTag = '</code>';
        break;
      case 'pre':
        openTag = entity.language
          ? `<pre><code class="language-${escapeTelegramHtmlAttr(entity.language.toLowerCase())}">`
          : '<pre>';
        closeTag = entity.language ? '</code></pre>' : '</pre>';
        break;
      case 'text_link':
        if (entity.url && SAFE_URL_RE.test(entity.url)) {
          openTag = `<a href="${escapeTelegramHtmlAttr(entity.url)}">`;
          closeTag = '</a>';
        }
        break;
      case 'blockquote':
        openTag = '<blockquote>';
        closeTag = '</blockquote>';
        break;
      case 'expandable_blockquote':
        openTag = '<blockquote expandable>';
        closeTag = '</blockquote>';
        break;
      default:
        // Intentionally skip custom_emoji & non-formatting entities (url, mention, etc.)
        break;
    }

    if (openTag && closeTag) {
      order += 1;
      boundaries.push({ pos: start, kind: 'open', tag: openTag, order, entityLength: end - start });
      boundaries.push({ pos: end, kind: 'close', tag: closeTag, order, entityLength: end - start });
    }
  }

  if (boundaries.length === 0) {
    return escapeTelegramHtml(text);
  }

  // Sort boundaries: by position ascending; at same position, closes before opens;
  // longer outer spans open first and close last.
  boundaries.sort((a, b) => {
    if (a.pos !== b.pos) return a.pos - b.pos;
    if (a.kind !== b.kind) return a.kind === 'close' ? -1 : 1;
    if (a.kind === 'open') {
      return b.entityLength - a.entityLength || a.order - b.order;
    }
    return a.entityLength - b.entityLength || b.order - a.order;
  });

  let out = '';
  let cursor = 0;
  for (const b of boundaries) {
    if (b.pos > cursor) {
      out += escapeTelegramHtml(text.slice(cursor, b.pos));
      cursor = b.pos;
    }
    out += b.tag;
  }
  if (cursor < text.length) {
    out += escapeTelegramHtml(text.slice(cursor));
  }

  return validateTelegramHtml(out).valid ? out : escapeTelegramHtml(text);
}

export interface HtmlTableRow {
  label: string;
  value: string | number;
  emoji?: string;
  /** When true, value is already safe HTML (e.g. `<code>...</code>` or `<a href=...>`). */
  rawHtmlValue?: boolean;
}

/**
 * Render a clean key-value table card inside a Telegram `<blockquote>`
 * or `<blockquote expandable>`.
 */
export function renderHtmlTableCard(
  rows: readonly HtmlTableRow[],
  options: {
    title?: string;
    emoji?: string;
    expandable?: boolean;
    bullet?: string;
  } = {}
): string {
  const { title, emoji, expandable = false, bullet = '•' } = options;
  const lines: string[] = [];

  if (title) {
    const cleanTitle = escapeTelegramHtml(title.trim());
    lines.push(emoji ? `${emoji} <b>${cleanTitle}</b>` : `<b>${cleanTitle}</b>`);
  }

  for (const row of rows) {
    const valStr = row.rawHtmlValue ? String(row.value) : escapeTelegramHtml(row.value);
    if (!valStr) continue;
    const prefix = row.emoji ? `${row.emoji} ` : bullet ? `${bullet} ` : '';
    const cleanLabel = row.label.trim();
    if (!cleanLabel || cleanLabel === '—') {
      lines.push(`${prefix}${valStr}`);
    } else {
      lines.push(`${prefix}<b>${escapeTelegramHtml(cleanLabel)}:</b> ${valStr}`);
    }
  }

  if (lines.length === 0) return '';
  const open = expandable ? '<blockquote expandable>' : '<blockquote>';
  return `${open}${lines.join('\n')}</blockquote>`;
}

/**
 * Render an expandable Telegram HTML section (`<blockquote expandable>`) for
 * verbose details like direct protocol links, live IPs, or multi-day analytics.
 */
export function renderExpandableBlock(
  title: string,
  bodyHtml: string,
  options: { emoji?: string; rawBody?: boolean } = {}
): string {
  const heading = options.emoji
    ? `${options.emoji} <b>${escapeTelegramHtml(title.trim())}</b>`
    : `<b>${escapeTelegramHtml(title.trim())}</b>`;
  const body = options.rawBody ? bodyHtml : escapeTelegramHtml(bodyHtml);
  return `<blockquote expandable>${heading}\n${body}</blockquote>`;
}

/** Helper to check if a string already appears to contain Telegram HTML markup. */
export function looksLikeTelegramHtml(text: string): boolean {
  return /<(?:b|strong|i|em|u|s|code|pre|a\s+href=|blockquote|tg-spoiler)\b/iu.test(text);
}

/** Keep unused export helper checked cleanly */
export { isWordBoundaryChar };
