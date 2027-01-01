/**
 * Database-backed settings and translation service.
 *
 * The `settings` table deliberately remains a generic string key/value store:
 * operational values and locale-qualified bot copy use the same durable
 * persistence path. The in-memory map contains only committed database
 * overrides; hardcoded defaults stay separate so a missing, deleted, or
 * temporarily unreadable row can never make a bot handler fail.
 */
import crypto from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import {
  createPostgresNotificationListener,
  getDb,
  type PostgresNotificationListenerHandle,
} from '../../infra/db.js';
import { settings } from '../../infra/schema.js';
import { logger } from '../../infra/logger.js';
import {
  CONFIGURATION_DEFAULTS,
  DEFAULT_LOCALE,
  DEFAULT_SETTINGS,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from './TranslationCatalog.js';
import { FA_TEXTS } from './TranslationCatalog.fa.js';

export { DEFAULT_LOCALE, DEFAULT_SETTINGS, SUPPORTED_LOCALES } from './TranslationCatalog.js';
export type { SupportedLocale } from './TranslationCatalog.js';

export type TranslationServiceOptions = {
  /** Used when no usable Telegram/user locale is available. */
  defaultLocale?: string;
};

const SETTINGS_NOTIFY_CHANNEL = 'settings_updated';
const DEFAULT_SETTINGS_REFRESH_INTERVAL_MS = 60_000;

export class TranslationService {
  /** Only committed DB overrides live here; defaults are never mutable cache state. */
  private cache = new Map<string, string>();
  private readonly defaultLocale: SupportedLocale;
  private readonly instanceId = crypto.randomBytes(6).toString('hex');
  private reloadInFlight: Promise<boolean> | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private listenHandle: PostgresNotificationListenerHandle | null = null;
  private notifyDebounceTimer: NodeJS.Timeout | null = null;
  private lastLoadedAtMs: number | null = null;
  /** Monotonic counter incremented on every local write so in-flight DB reloads never clobber fresher local edits. */
  private mutationEpoch = 0;
  private readonly keyMutationEpoch = new Map<string, number>();

  constructor(options: TranslationServiceOptions = {}) {
    this.defaultLocale = normalizeLocale(options.defaultLocale, DEFAULT_LOCALE);
  }

  async init(): Promise<void> {
    await this.reloadCache();
  }

  /**
   * Load DB overrides into a new map and swap it in one assignment. Existing
   * readers see either the prior complete cache or the new complete cache,
   * never a transient empty/partially populated map.
   *
   * On transient DB errors, the last known healthy cache is preserved intact
   * so brief database blips never silently reset runtime settings/packages/copy
   * back to stock defaults.
   */
  async reloadCache(options: { silent?: boolean } = {}): Promise<boolean> {
    if (this.reloadInFlight) {
      return this.reloadInFlight;
    }
    const isInitialLoad = this.lastLoadedAtMs === null;
    const startEpoch = this.mutationEpoch;
    let run: Promise<boolean> | null = null;
    run = (async (): Promise<boolean> => {
      try {
        const rows = await getDb().select().from(settings);
        const nextCache = new Map(rows.map((row) => [row.key, row.value]));

        // Preserve any local writes committed while this SELECT was in flight.
        if (this.mutationEpoch !== startEpoch) {
          for (const [key, ep] of this.keyMutationEpoch) {
            if (ep > startEpoch) {
              if (this.cache.has(key)) {
                nextCache.set(key, this.cache.get(key)!);
              } else {
                nextCache.delete(key);
              }
            }
          }
        }
        // Prune mutation markers already captured by or older than this snapshot.
        for (const [key, ep] of this.keyMutationEpoch) {
          if (ep <= startEpoch) {
            this.keyMutationEpoch.delete(key);
          }
        }

        let changed = nextCache.size !== this.cache.size;
        if (!changed) {
          for (const [key, value] of nextCache) {
            if (this.cache.get(key) !== value) {
              changed = true;
              break;
            }
          }
        }

        this.cache = nextCache;
        this.lastLoadedAtMs = Date.now();
        if (isInitialLoad || changed) {
          logger.info({ overrides: this.cache.size }, 'Translation and settings cache loaded');
        } else if (!options.silent) {
          logger.debug({ overrides: this.cache.size }, 'Translation and settings cache unchanged');
        }
        return true;
      } catch (err) {
        logger.error(
          {
            errorName: err instanceof Error ? err.name : typeof err,
            retainedOverrides: this.cache.size,
            hadPriorLoad: this.lastLoadedAtMs !== null,
          },
          'Failed to reload settings cache; preserving last known healthy cache'
        );
        return false;
      } finally {
        if (this.reloadInFlight === run) {
          this.reloadInFlight = null;
        }
      }
    })();
    this.reloadInFlight = run;
    return run;
  }

  /**
   * Start safe background cache refresh (periodic fallback + optional PostgreSQL
   * LISTEN/NOTIFY on a dedicated non-pool client) for multi-replica consistency.
   */
  async startAutoRefresh(
    options: { intervalMs?: number; enableListenNotify?: boolean } = {}
  ): Promise<void> {
    await this.stopAutoRefresh();
    const intervalMs = Math.max(
      5_000,
      Math.trunc(options.intervalMs ?? DEFAULT_SETTINGS_REFRESH_INTERVAL_MS)
    );
    this.refreshTimer = setInterval(() => {
      void this.reloadCache({ silent: true });
    }, intervalMs);
    this.refreshTimer.unref?.();

    if (
      options.enableListenNotify !== false &&
      typeof createPostgresNotificationListener === 'function'
    ) {
      const selfPrefix = `${this.instanceId}|`;
      this.listenHandle = await createPostgresNotificationListener(
        SETTINGS_NOTIFY_CHANNEL,
        (payload) => {
          // Ignore notifications emitted by this own process: local cache was already updated atomically.
          if (typeof payload === 'string' && payload.startsWith(selfPrefix)) {
            return;
          }
          if (this.notifyDebounceTimer) return;
          this.notifyDebounceTimer = setTimeout(() => {
            this.notifyDebounceTimer = null;
            void this.reloadCache({ silent: true });
          }, 150);
          this.notifyDebounceTimer.unref?.();
        }
      ).catch(() => null);
    }
  }

  async stopAutoRefresh(): Promise<void> {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.notifyDebounceTimer) {
      clearTimeout(this.notifyDebounceTimer);
      this.notifyDebounceTimer = null;
    }
    if (this.listenHandle) {
      const handle = this.listenHandle;
      this.listenHandle = null;
      await handle.close().catch(() => undefined);
    }
  }

  private emitSettingsUpdatedNotification(payload: string): void {
    try {
      const db = getDb();
      if (typeof (db as { execute?: unknown }).execute === 'function') {
        const taggedPayload = `${this.instanceId}|${payload}`.slice(0, 120);
        void (db as { execute: (query: unknown) => Promise<unknown> })
          .execute(sql`SELECT pg_notify(${SETTINGS_NOTIFY_CHANNEL}, ${taggedPayload})`)
          .catch(() => undefined);
      }
    } catch {
      // Best-effort cross-replica cache signal; never fail persisted writes.
    }
  }

  /** Resolve Telegram-style locale values such as `fa-IR` and `en_US`. */
  resolveLocale(locale?: string): SupportedLocale {
    return normalizeLocale(locale, this.getDefaultLocale());
  }

  getDefaultLocale(): SupportedLocale {
    const configured = this.cache.get('default_locale');
    return normalizeLocale(configured, this.defaultLocale);
  }

  /** Enumerate the stable text catalogue available to the Telegram editor. */
  getTranslationKeys(): string[] {
    return Object.keys(FA_TEXTS).sort();
  }

  hasTranslationKey(key: string): boolean {
    return Object.hasOwn(FA_TEXTS, key);
  }

  /** Return list of un-prefixed keys that have active database overrides in the specified locale. */
  getCustomizedKeys(locale?: SupportedLocale): string[] {
    const targetLocale = locale ? normalizeLocale(locale) : undefined;
    const customized: string[] = [];
    for (const key of this.cache.keys()) {
      const match = key.match(/^(fa|en)\.(.+)$/u);
      if (match) {
        const [, loc, bareKey] = match;
        if (!targetLocale || loc === targetLocale) {
          if (this.hasTranslationKey(bareKey!) && !customized.includes(bareKey!)) {
            customized.push(bareKey!);
          }
        }
      }
    }
    return customized.sort();
  }

  /**
   * Unified normalized search across translation keys, optional metadata
   * labels/descriptions, active values, and hardcoded defaults.
   *
   * Supports Persian/Arabic letter folding (ي/ك/ة/أ/إ/آ), diacritic removal,
   * Persian/Arabic digit normalization (۰-۹ / ٠-٩ -> 0-9), and ZWNJ/space matching.
   */
  searchTranslations(
    query: string,
    locale: SupportedLocale = DEFAULT_LOCALE,
    filterOrOptions?: ((key: string) => boolean) | TranslationSearchOptions
  ): string[] {
    const compiledQuery = compileSearchQuery(query);
    if (!compiledQuery) return [];

    const options: TranslationSearchOptions =
      typeof filterOrOptions === 'function' ? { filter: filterOrOptions } : (filterOrOptions ?? {});
    const targetLocale = normalizeLocale(locale);
    const allKeys = this.getTranslationKeys();
    const matches: Array<{ key: string; rank: number }> = [];

    for (const key of allKeys) {
      if (options.filter && !options.filter(key)) continue;

      const normalizedKey = normalizeSearchText(key);
      const spacedKey = normalizeSearchText(key.replaceAll('_', ' '));
      let rank: number | undefined;

      if (normalizedKey === compiledQuery.spaced || spacedKey === compiledQuery.spaced) {
        rank = 0;
      } else if (
        normalizedKey.startsWith(compiledQuery.spaced) ||
        spacedKey.startsWith(compiledQuery.spaced)
      ) {
        rank = 1;
      } else if (
        matchesNormalizedSearch(key, compiledQuery) ||
        matchesNormalizedSearch(key.replaceAll('_', ' '), compiledQuery)
      ) {
        rank = 2;
      } else {
        const extraRaw = options.extraText?.(key);
        const extraParts =
          extraRaw === undefined ? [] : Array.isArray(extraRaw) ? extraRaw : [extraRaw];
        if (extraParts.some((part) => matchesNormalizedSearch(part, compiledQuery))) {
          rank = 3;
        } else {
          const qualifiedKey = `${targetLocale}.${key}`;
          const activeText = this.getRawTemplate(key, targetLocale);
          const defaultText = DEFAULT_SETTINGS[qualifiedKey];
          if (
            matchesNormalizedSearch(activeText, compiledQuery) ||
            (defaultText !== undefined && matchesNormalizedSearch(defaultText, compiledQuery))
          ) {
            rank = 4;
          }
        }
      }

      if (rank !== undefined) {
        matches.push({ key, rank });
      }
    }

    return matches
      .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.key.localeCompare(b.key)))
      .map((entry) => entry.key);
  }

  /**
   * Resolve the raw, un-interpolated template string for a specific locale
   * (persisted override if valid, otherwise hardcoded default). Preserves
   * `{placeholders}` verbatim and avoids missing-placeholder fallback warnings.
   */
  getRawTemplate(key: string, locale?: string): string {
    const { messageKey, requestedLocale } = this.parseTranslationKey(key, locale);
    const qualifiedKey = `${requestedLocale}.${messageKey}`;
    return this.resolveTranslationTemplate(qualifiedKey) ?? DEFAULT_SETTINGS[qualifiedKey] ?? key;
  }

  /**
   * Resolve a localized bot string. Translation lookup deliberately never
   * falls through to an unqualified setting key: a missing `en.foo` must use
   * a known language fallback, not accidentally expose an operational value.
   */
  get(key: string, locale?: string, params?: Record<string, string | number>): string {
    const { messageKey, requestedLocale } = this.parseTranslationKey(key, locale);
    const activeDefault = this.getDefaultLocale();
    const localeOrder = uniqueLocales([
      requestedLocale,
      activeDefault,
      this.defaultLocale,
      DEFAULT_LOCALE,
      ...SUPPORTED_LOCALES,
    ]);
    const qualifiedKeys = localeOrder.map((candidateLocale) => `${candidateLocale}.${messageKey}`);

    // Resolve one locale at a time: its persisted override, then its
    // immutable fallback, before considering another locale. A customized FA
    // string must therefore never displace a valid hardcoded EN string.
    const value =
      firstDefined(qualifiedKeys, (candidate) => this.resolveTranslationTemplate(candidate)) ?? key;

    const rendered = interpolate(value, params);
    // Check placeholders that belong to the translation template, not braces
    // introduced by a replacement value. Naming-template values intentionally
    // contain literals such as `{telegram_id}` and must survive interpolation.
    if (!hasMissingTemplatePlaceholders(value, params)) return rendered;

    const hardcodedFallback =
      firstDefined(qualifiedKeys, (candidate) => DEFAULT_SETTINGS[candidate]) ?? value;
    const safeFallback = interpolate(hardcodedFallback, params).replaceAll(
      /\{[a-z0-9_]+\}/giu,
      '—'
    );
    logger.warn({ key: messageKey }, 'Translation rendered with missing placeholder values');
    return safeFallback;
  }

  getSetting(key: string, defaultValue?: string): string {
    return this.cache.get(key) ?? DEFAULT_SETTINGS[key] ?? defaultValue ?? '';
  }

  /** Return only a committed database override, never a hardcoded fallback. */
  getStoredSetting(key: string): string | undefined {
    return this.cache.get(key);
  }

  getSettingNum(key: string, defaultValue = 0): number {
    const value = this.getSetting(key);
    if (value.trim() === '') return defaultValue;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : defaultValue;
  }

  getSettingBool(key: string, defaultValue = false): boolean {
    switch (this.getSetting(key).trim().toLowerCase()) {
      case 'true':
      case '1':
        return true;
      case 'false':
      case '0':
        return false;
      default:
        return defaultValue;
    }
  }

  /**
   * Persist a setting first, then atomically replace the local cache entry.
   * A failed write therefore cannot leak an uncommitted value into handlers.
   */
  async updateSetting(key: string, value: string): Promise<void> {
    assertValidTranslationOverride(key, value);
    const now = new Date();
    await getDb()
      .insert(settings)
      .values({ key, value, updatedAt: now })
      .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now } });

    const nextCache = new Map(this.cache);
    nextCache.set(key, value);
    this.mutationEpoch += 1;
    this.keyMutationEpoch.set(key, this.mutationEpoch);
    this.cache = nextCache;
    this.emitSettingsUpdatedNotification(key);
    logger.info({ key }, 'Setting persisted and local cache updated');
  }

  /**
   * Bulk changes are transactional. The cache remains untouched until the
   * transaction commits, then receives every edit in one map replacement.
   */
  async updateSettings(pairs: Record<string, string>): Promise<void> {
    const entries = Object.entries(pairs);
    if (entries.length === 0) return;
    for (const [key, value] of entries) assertValidTranslationOverride(key, value);

    const now = new Date();
    const db = getDb();
    await db.transaction(async (tx) => {
      await tx
        .insert(settings)
        .values(entries.map(([key, value]) => ({ key, value, updatedAt: now })))
        .onConflictDoUpdate({
          target: settings.key,
          set: { value: sql`excluded.value`, updatedAt: now },
        });
    });

    const nextCache = new Map(this.cache);
    this.mutationEpoch += 1;
    for (const [key, value] of entries) {
      nextCache.set(key, value);
      this.keyMutationEpoch.set(key, this.mutationEpoch);
    }
    this.cache = nextCache;
    this.emitSettingsUpdatedNotification(`bulk:${entries.length}`);
    logger.info({ count: entries.length }, 'Settings persisted and local cache updated');
  }

  /** Delete an override and immediately reveal its immutable fallback, if any. */
  async deleteSetting(key: string): Promise<void> {
    await getDb().delete(settings).where(eq(settings.key, key));
    const nextCache = new Map(this.cache);
    nextCache.delete(key);
    this.mutationEpoch += 1;
    this.keyMutationEpoch.set(key, this.mutationEpoch);
    this.cache = nextCache;
    this.emitSettingsUpdatedNotification(`del:${key}`);
    logger.info({ key }, 'Setting override deleted and local cache updated');
  }

  /** Return the effective settings view (defaults overlaid by DB overrides). */
  getAllSettings(): Record<string, string> {
    return Object.fromEntries(new Map([...Object.entries(DEFAULT_SETTINGS), ...this.cache]));
  }

  /** Seed missing configuration defaults and sync stock translation copy. */
  async ensureDefaultSettings(): Promise<void> {
    const now = new Date();
    const db = getDb();

    await db
      .insert(settings)
      .values(
        Object.entries(CONFIGURATION_DEFAULTS).map(([key, value]) => ({
          key,
          value,
          updatedAt: now,
        }))
      )
      .onConflictDoNothing();

    // Clean up auto-seeded stock translation keys from settings table so the bot
    // uses the latest code defaults in DEFAULT_SETTINGS, while preserving admin edits.
    try {
      const rows = await db.select().from(settings);
      const stockKeysToDelete: string[] = [];
      for (const row of rows) {
        if (!row.key.startsWith('fa.') && !row.key.startsWith('en.')) continue;
        const codeDefault = DEFAULT_SETTINGS[row.key];
        if (!codeDefault) continue;

        // Equality is the only safe evidence that a row was auto-seeded. Emoji
        // heuristics previously deleted legitimate administrator copy.
        if (row.value === codeDefault) {
          stockKeysToDelete.push(row.key);
        }
      }
      if (stockKeysToDelete.length > 0) {
        await db.delete(settings).where(inArray(settings.key, stockKeysToDelete));
      }
    } catch (err) {
      logger.warn({ err }, 'Failed to sync stock translation settings');
    }

    await this.reloadCache();
  }

  private parseTranslationKey(
    key: string,
    locale?: string
  ): { messageKey: string; requestedLocale: SupportedLocale } {
    const explicitLocale = key.match(/^(fa|en)\.(.+)$/iu);
    if (explicitLocale) {
      return {
        messageKey: explicitLocale[2]!,
        requestedLocale: normalizeLocale(explicitLocale[1], this.defaultLocale),
      };
    }
    return { messageKey: key, requestedLocale: this.resolveLocale(locale) };
  }

  private resolveTranslationTemplate(qualifiedKey: string): string | undefined {
    const hardcoded = DEFAULT_SETTINGS[qualifiedKey];
    const override = this.cache.get(qualifiedKey);
    if (override === undefined) return hardcoded;
    return isValidTranslationOverride(override, hardcoded) ? override : hardcoded;
  }
}

export type TranslationSearchOptions = {
  filter?: (key: string) => boolean;
  /** Optional extra searchable text (labels/descriptions) attached to a key. */
  extraText?: (key: string) => string | readonly string[] | undefined;
};

type CompiledSearchQuery = {
  spaced: string;
  joined: string;
};

const ARABIC_DIACRITICS_REGEX = /[\u064b-\u065f\u0670\u0640\u200e\u200f]/gu;

function foldSearchChars(value: string): string {
  return value
    .replace(ARABIC_DIACRITICS_REGEX, '')
    .replace(/[يیى]/gu, 'ی')
    .replace(/[كک]/gu, 'ک')
    .replace(/[ةۀ]/gu, 'ه')
    .replace(/[أإآ]/gu, 'ا')
    .replace(/[۰-۹]/gu, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/gu, (d) => String(d.charCodeAt(0) - 0x0660))
    .toLowerCase();
}

/**
 * Normalize Persian/Arabic characters, digits, diacritics, and whitespace for
 * consistent, forgiving text search across keys, labels, and copy.
 */
export function normalizeSearchText(value: string): string {
  if (!value) return '';
  return foldSearchChars(value)
    .replace(/\u200c/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function normalizeSearchTextZwnjJoined(value: string): string {
  if (!value) return '';
  return foldSearchChars(value)
    .replace(/\u200c/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function compileSearchQuery(query: string): CompiledSearchQuery | undefined {
  const spaced = normalizeSearchText(query);
  if (!spaced) return undefined;
  return {
    spaced,
    joined: normalizeSearchTextZwnjJoined(query),
  };
}

function matchesNormalizedSearch(haystack: string, query: CompiledSearchQuery): boolean {
  if (!haystack) return false;
  const spacedHaystack = normalizeSearchText(haystack);
  if (spacedHaystack.includes(query.spaced)) return true;
  const joinedHaystack = normalizeSearchTextZwnjJoined(haystack);
  return joinedHaystack.includes(query.joined) || joinedHaystack.includes(query.spaced);
}

export function normalizeLocale(
  locale: string | undefined,
  fallback: SupportedLocale = DEFAULT_LOCALE
): SupportedLocale {
  const primary = locale?.trim().toLowerCase().split(/[-_]/u)[0];
  return primary === 'fa' || primary === 'en' ? primary : fallback;
}

function uniqueLocales(locales: readonly SupportedLocale[]): SupportedLocale[] {
  return [...new Set(locales)];
}

function firstDefined(
  keys: readonly string[],
  read: (key: string) => string | undefined
): string | undefined {
  for (const key of keys) {
    const value = read(key);
    if (value !== undefined) return value;
  }
  return undefined;
}

function interpolate(value: string, params?: Record<string, string | number>): string {
  if (!params) return value;
  return value.replace(/`\{sub_url\}`|\{([a-z0-9_]+)\}/giu, (match, key?: string) => {
    if (match === '`{sub_url}`') {
      if (!Object.prototype.hasOwnProperty.call(params, 'sub_url')) return match;
      const replacement = String(params.sub_url);
      // Older persisted copy placed subscription URLs in inline-code markers.
      // A Markdown link must not be wrapped in code, otherwise Telegram renders
      // the literal text instead of a tappable full URL.
      return replacement.startsWith('[https://') ? replacement : `\`${replacement}\``;
    }
    if (key && Object.prototype.hasOwnProperty.call(params, key)) {
      return String(params[key]);
    }
    return match;
  });
}

export function templatePlaceholders(value: string): string[] {
  return [...new Set([...value.matchAll(/\{([a-z0-9_]+)\}/giu)].map((match) => match[1]!))].sort();
}

export type DetailedValidationResult = {
  valid: boolean;
  errorReason?: 'EMPTY' | 'TOO_LONG' | 'MISSING_PLACEHOLDERS' | 'EXTRA_PLACEHOLDERS';
  missingPlaceholders: string[];
  extraPlaceholders: string[];
};

export function validateTranslationOverrideDetailed(
  value: string,
  hardcoded?: string
): DetailedValidationResult {
  const trimmed = value.trim();
  if (!trimmed) {
    return { valid: false, errorReason: 'EMPTY', missingPlaceholders: [], extraPlaceholders: [] };
  }
  if (value.length > 4_096) {
    return {
      valid: false,
      errorReason: 'TOO_LONG',
      missingPlaceholders: [],
      extraPlaceholders: [],
    };
  }
  if (hardcoded === undefined) {
    return { valid: true, missingPlaceholders: [], extraPlaceholders: [] };
  }

  const valuePlaceholders = templatePlaceholders(value);
  const hardcodedPlaceholders = templatePlaceholders(hardcoded);

  const missingPlaceholders = hardcodedPlaceholders.filter((p) => !valuePlaceholders.includes(p));
  const extraPlaceholders = valuePlaceholders.filter((p) => !hardcodedPlaceholders.includes(p));

  if (missingPlaceholders.length > 0) {
    return {
      valid: false,
      errorReason: 'MISSING_PLACEHOLDERS',
      missingPlaceholders,
      extraPlaceholders,
    };
  }
  if (extraPlaceholders.length > 0) {
    return {
      valid: false,
      errorReason: 'EXTRA_PLACEHOLDERS',
      missingPlaceholders,
      extraPlaceholders,
    };
  }

  return { valid: true, missingPlaceholders: [], extraPlaceholders: [] };
}

export function isValidTranslationOverride(value: string, hardcoded?: string): boolean {
  return validateTranslationOverrideDetailed(value, hardcoded).valid;
}

function assertValidTranslationOverride(key: string, value: string): void {
  if (!/^(fa|en)\./u.test(key)) return;
  if (!isValidTranslationOverride(value, DEFAULT_SETTINGS[key])) {
    throw new Error('TRANSLATION_TEMPLATE_INVALID');
  }
}

function hasMissingTemplatePlaceholders(
  template: string,
  params?: Record<string, string | number>
): boolean {
  return templatePlaceholders(template).some((key) => !params || !Object.hasOwn(params, key));
}
