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
        const hrefMatch = /^href="([^"]+)"$/iu.exec(attrPart);
        if (!hrefMatch || !SAFE_URL_RE.test(hrefMatch[1]!)) {
          return {
            valid: false,
            error: 'Anchor tag <a> requires a safe double-quoted href attribute',
          };
        }
        if (stack.includes('a')) {
          return { valid: false, error: 'Nested <a> tags are not supported by Telegram' };
        }
      } else if (tagName === 'blockquote') {
        if (attrPart && attrPart.toLowerCase() !== 'expandable') {
          return { valid: false, error: `Invalid blockquote attribute: ${attrPart}` };
        }
        if (stack.includes('blockquote')) {
          return { valid: false, error: 'Nested <blockquote> tags are not supported by Telegram' };
        }
      } else if (tagName === 'code') {
        if (attrPart && !/^class="language-[a-z0-9_+-]+"$/iu.test(attrPart)) {
          return { valid: false, error: `Invalid code attribute: ${attrPart}` };
        }
      } else if (attrPart) {
        return { valid: false, error: `Tag <${tagName}> does not accept attributes` };
      }

      // Telegram disallows formatting tags inside <code> or <pre> (except <pre><code class="...">)
      const parent = stack[stack.length - 1];
      if (parent === 'code') {
        return { valid: false, error: `Tag <${tagName}> cannot be nested inside <code>` };
      }
      if (parent === 'pre' && tagName !== 'code') {
        return { valid: false, error: `Tag <${tagName}> cannot be nested inside <pre>` };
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
  if (tagName === 'a') {
    const hrefMatch = /^href="([^"]+)"$/iu.exec(attrPart);
    return Boolean(hrefMatch && SAFE_URL_RE.test(hrefMatch[1]!));
  }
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
function createUniqueSentinel(input: string, baseChar: string): string {
  let token = `${baseChar}RSBPH_`;
  let attempt = 0;
  while (input.includes(token)) {
    attempt += 1;
    token = `${baseChar}RSBPH${attempt}_`;
  }
  return token;
}

export function convertLegacyMarkdownToHtml(input: string): string {
  if (!input) return '';

  // Step 1: Extract fenced code blocks, inline code spans, and already-valid HTML tags
  // into per-call unique placeholder tokens guaranteed absent from `input` so untrusted
  // text containing PUA characters can never collide or trigger cubic expansion.
  const openSentinel = createUniqueSentinel(input, '\uE000');
  const closeSentinel = '\uE001';
  const placeholders: string[] = [];
  const hold = (htmlFragment: string): string => {
    const idx = placeholders.length;
    placeholders.push(htmlFragment);
    return `${openSentinel}${idx}${closeSentinel}`;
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

  // 1b. Inline code spans `...` (ignore escaped backticks `\` only when preceded by odd backslashes)
  working = working.replace(
    /(^|[^\\])((?:\\\\)*)`([^`\n]+)`/gu,
    (_m, prefix: string, slashes: string, code: string) => {
      return `${prefix}${slashes}${hold(`<code>${escapeTelegramHtml(code)}</code>`)}`;
    }
  );

  // 1b-2. Protect backslash-escaped angle brackets (`\<`, `\>`) emitted by
  // `escapeTelegramMarkdown` BEFORE Step 1c so untrusted user values can never
  // smuggle balanced HTML tags (`<a href=...>`, `<blockquote>`) into raw HTML.
  // Use negative lookbehind so immediately adjacent escaped brackets (`\>\<`)
  // are all matched without consuming the preceding character.
  working = working.replace(/(?<!\\)((?:\\\\)*)\\([<>])/gu, (_m, slashes: string, ch: string) => {
    return `${slashes}${hold(escapeTelegramHtml(ch))}`;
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
  let hadBalancedHtml = false;
  if (preservedTagCandidates.length > 0) {
    const onlyTags = preservedTagCandidates.map((c) => c.tag).join('');
    if (validateTelegramHtml(onlyTags).valid) {
      hadBalancedHtml = true;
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

  // When existing valid HTML tags were preserved, also protect existing HTML entities from double-escaping.
  if (hadBalancedHtml) {
    working = working.replace(/&(?:amp|lt|gt|quot);/gu, (entity) => hold(entity));
  }

  // 1d. Markdown links [label](url) — only match unescaped `[` (even backslash count)
  // so `escapeTelegramMarkdown("[Click](https://evil.example)")` (`\[...](...)`) can
  // never smuggle clickable phishing links into rendered Telegram HTML.
  working = working.replace(
    /(?<!\\)((?:\\\\)*)\[((?:\\.|[^\]\n])+)\]\(((?:\\.|[^)\s])+)\)/gu,
    (_m, slashes: string, rawLabel: string, rawUrl: string) => {
      const cleanUrl = rawUrl.replace(/\\([\\()])/gu, '$1');
      if (!SAFE_URL_RE.test(cleanUrl)) {
        return `${slashes}${hold(escapeTelegramHtml(`${rawLabel} (${cleanUrl})`))}`;
      }
      const cleanLabel = rawLabel.replace(/\\([\\_*[\]`()])/gu, '$1');
      return `${slashes}${hold(
        `<a href="${escapeTelegramHtmlAttr(cleanUrl)}">${escapeTelegramHtml(cleanLabel)}</a>`
      )}`;
    }
  );

  // 1e. Unescape legacy Markdown v1 backslash escapes into protected literals
  working = working.replace(/\\([\\_*[\]`()<>])/gu, (_m, ch: string) => {
    return hold(escapeTelegramHtml(ch));
  });

  // Step 2: Escape raw HTML special characters in remaining plain text
  working = escapeTelegramHtml(working);

  // Step 3: Convert matched *bold* spans (single-line, non-empty)
  working = working.replace(/\*([^*\n]+)\*/gu, (_m, inner: string) => {
    if (!inner.trim()) return `*${inner}*`;
    return `<b>${inner}</b>`;
  });

  // Step 4: Convert matched _italic_ spans ONLY at word/punctuation/tag boundaries
  // so snake_case identifiers like `user_123_abc` are never mangled.
  working = working.replace(
    /(^|[\s([{"'«،.:;!?؛>\u200e\u200f\u2066-\u2069])_([^_\n]+?)_(?=$|[\s)\]}"'»،.:;!?؛<\u200e\u200f\u2066-\u2069])/gu,
    (match, prefix: string, inner: string) => {
      if (!inner.trim()) return match;
      // Avoid matching across internal underscores when inner looks like identifier
      if (inner.includes('_')) return match;
      return `${prefix}<i>${inner}</i>`;
    }
  );

  // Step 5: Single non-recursive restore pass (O(N), never re-scans substituted user content)
  const escapedOpen = openSentinel.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const placeholderRegex = new RegExp(`${escapedOpen}(\\d+)${closeSentinel}`, 'gu');
  const restored = working.replace(placeholderRegex, (_m, rawIdx: string) => {
    return placeholders[Number(rawIdx)] ?? '';
  });

  return restored;
}

/**
 * Upgrade a multi-block Markdown screen (from `buildUserScreen`/`buildAdminScreen`/`buildScreen`)
 * into Rich Telegram HTML using `<blockquote>` for structured KPI / detail cards while
 * preserving header hierarchy and clean footer hints.
 */
export function upgradeMarkdownScreenToRichHtml(markdownText: string): string {
  if (!markdownText) return '';

  // If the text already uses explicit unescaped blockquotes, convert any legacy Markdown gently.
  if (/(^|[^\\])(?:\\\\)*<blockquote(?:\s+expandable)?>/iu.test(markdownText)) {
    const converted = convertLegacyMarkdownToHtml(markdownText);
    return validateTelegramHtml(converted).valid
      ? converted
      : escapeTelegramHtml(stripTelegramHtmlTags(markdownText));
  }

  // Protect fenced code blocks containing blank lines before splitting into blocks
  const fenceOpen = createUniqueSentinel(markdownText, '\uE010');
  const fenceClose = '\uE011';
  const fencedBlocks: string[] = [];
  const shielded = markdownText.replace(/```[a-z0-9_+-]*\n?[\s\S]*?```/giu, (m) => {
    const idx = fencedBlocks.length;
    fencedBlocks.push(m);
    return `${fenceOpen}${idx}${fenceClose}`;
  });

  const escapedFenceOpen = fenceOpen.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const fenceRegex = new RegExp(`${escapedFenceOpen}(\\d+)${fenceClose}`, 'gu');
  const rawBlocks = shielded
    .split(/\n{2,}/u)
    .map((b) => b.replace(fenceRegex, (_m, idx: string) => fencedBlocks[Number(idx)] ?? ''));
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
      const stripped = line.replace(/^[\u200e\u200f\u2066-\u2069]+/u, '');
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

  interface EntitySpan {
    id: number;
    start: number;
    end: number;
    openTag: string;
    closeTag: string;
    priority: number;
    isCode: boolean;
    isBlockquote: boolean;
  }

  const spans: EntitySpan[] = [];
  let nextId = 0;

  for (const entity of entities) {
    const start = Math.max(0, Math.min(text.length, entity.offset));
    const end = Math.max(start, Math.min(text.length, entity.offset + entity.length));
    if (end <= start) continue;

    let openTag: string | null = null;
    let closeTag: string | null = null;
    let priority = 50;
    let isCode = false;
    let isBlockquote = false;

    switch (entity.type) {
      case 'blockquote':
        openTag = '<blockquote>';
        closeTag = '</blockquote>';
        priority = 10;
        isBlockquote = true;
        break;
      case 'expandable_blockquote':
        openTag = '<blockquote expandable>';
        closeTag = '</blockquote>';
        priority = 10;
        isBlockquote = true;
        break;
      case 'text_link':
        if (entity.url && SAFE_URL_RE.test(entity.url)) {
          openTag = `<a href="${escapeTelegramHtmlAttr(entity.url)}">`;
          closeTag = '</a>';
          priority = 20;
        }
        break;
      case 'bold':
        openTag = '<b>';
        closeTag = '</b>';
        priority = 30;
        break;
      case 'italic':
        openTag = '<i>';
        closeTag = '</i>';
        priority = 35;
        break;
      case 'underline':
        openTag = '<u>';
        closeTag = '</u>';
        priority = 40;
        break;
      case 'strikethrough':
        openTag = '<s>';
        closeTag = '</s>';
        priority = 45;
        break;
      case 'spoiler':
        openTag = '<tg-spoiler>';
        closeTag = '</tg-spoiler>';
        priority = 50;
        break;
      case 'code':
        openTag = '<code>';
        closeTag = '</code>';
        priority = 90;
        isCode = true;
        break;
      case 'pre': {
        const cleanLang = entity.language
          ? entity.language.toLowerCase().replace(/[^a-z0-9_+-]/gu, '')
          : '';
        openTag = cleanLang
          ? `<pre><code class="language-${escapeTelegramHtmlAttr(cleanLang)}">`
          : '<pre>';
        closeTag = cleanLang ? '</code></pre>' : '</pre>';
        priority = 95;
        isCode = true;
        break;
      }
      default:
        break;
    }

    if (openTag && closeTag) {
      nextId += 1;
      spans.push({ id: nextId, start, end, openTag, closeTag, priority, isCode, isBlockquote });
    }
  }

  if (spans.length === 0) {
    return escapeTelegramHtml(text);
  }

  // Stack-reopen rendering handles overlapping entities cleanly without losing formatting
  const points = Array.from(
    new Set<number>([0, text.length, ...spans.flatMap((s) => [s.start, s.end])])
  ).sort((a, b) => a - b);

  let out = '';
  let activeStack: EntitySpan[] = [];

  for (let i = 0; i < points.length - 1; i += 1) {
    const segStart = points[i]!;
    const segEnd = points[i + 1]!;
    if (segEnd <= segStart) continue;

    // Select active spans covering [segStart, segEnd); enforce Telegram nesting constraints:
    // - at most one blockquote
    // - code/pre cannot contain other formatting tags (and skips non-blockquote inner tags)
    let covering = spans
      .filter((s) => s.start <= segStart && s.end >= segEnd)
      .sort(
        (a, b) => a.priority - b.priority || b.end - b.start - (a.end - a.start) || a.id - b.id
      );

    let seenBlockquote = false;
    let seenLink = false;
    const hasCode = covering.some((s) => s.isCode);
    covering = covering.filter((s) => {
      if (s.isBlockquote) {
        if (seenBlockquote) return false;
        seenBlockquote = true;
        return true;
      }
      if (hasCode && !s.isCode) {
        return false;
      }
      if (s.openTag.startsWith('<a ')) {
        if (seenLink) return false;
        seenLink = true;
      }
      return true;
    });
    if (hasCode) {
      // Keep only one code/pre span (outermost/first)
      let keptCode = false;
      covering = covering.filter((s) => {
        if (!s.isCode) return true;
        if (keptCode) return false;
        keptCode = true;
        return true;
      });
    }

    // Find longest shared prefix with activeStack to avoid redundant close/reopen
    let common = 0;
    while (
      common < activeStack.length &&
      common < covering.length &&
      activeStack[common]!.id === covering[common]!.id
    ) {
      common += 1;
    }

    for (let j = activeStack.length - 1; j >= common; j -= 1) {
      out += activeStack[j]!.closeTag;
    }
    for (let j = common; j < covering.length; j += 1) {
      out += covering[j]!.openTag;
    }
    activeStack = covering;
    out += escapeTelegramHtml(text.slice(segStart, segEnd));
  }

  for (let j = activeStack.length - 1; j >= 0; j -= 1) {
    out += activeStack[j]!.closeTag;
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
    rtl?: boolean;
  } = {}
): string {
  const { title, emoji, expandable = false, bullet = '•', rtl = false } = options;
  const lines: string[] = [];

  if (title) {
    const cleanTitle = escapeTelegramHtml(title.trim());
    lines.push(emoji ? `${emoji} <b>${cleanTitle}</b>` : `<b>${cleanTitle}</b>`);
  }

  for (const row of rows) {
    const valStr = row.rawHtmlValue ? String(row.value) : escapeTelegramHtml(row.value);
    if (!valStr) continue;
    const normEmoji = row.emoji ? row.emoji.replaceAll('\uFE0F', '') : '';
    const normVal = valStr.trimStart().replaceAll('\uFE0F', '');
    const repeatsEmoji = normEmoji.length > 0 && normVal.startsWith(normEmoji);
    const prefix =
      row.emoji && !repeatsEmoji ? `${row.emoji} ` : !row.emoji && bullet ? `${bullet} ` : '';
    const cleanLabel = row.label.trim();
    if (!cleanLabel || cleanLabel === '—') {
      lines.push(`${prefix}${valStr}`);
    } else if (rtl && /[A-Za-z][^A-Za-z\u0600-\u06ff]*$/u.test(cleanLabel)) {
      lines.push(`${prefix}<b>\u2068${escapeTelegramHtml(cleanLabel)}\u2069:</b>\u200f ${valStr}`);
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
  const trimmedTitle = title.trim();
  const heading = trimmedTitle
    ? options.emoji
      ? `${options.emoji} <b>${escapeTelegramHtml(trimmedTitle)}</b>`
      : `<b>${escapeTelegramHtml(trimmedTitle)}</b>`
    : '';
  const body = options.rawBody ? bodyHtml : escapeTelegramHtml(bodyHtml);
  return heading
    ? `<blockquote expandable>${heading}\n${body}</blockquote>`
    : `<blockquote expandable>${body}</blockquote>`;
}

/** Helper to check if a string already appears to contain Telegram HTML markup. */
export function looksLikeTelegramHtml(text: string): boolean {
  return /<(?:b|strong|i|em|u|s|code|pre|a\s+href=|blockquote|tg-spoiler)\b/iu.test(text);
}

/** Keep unused export helper checked cleanly */
export { isWordBoundaryChar };
