import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  type ReactNode,
} from 'react';
import type {
  SupportedLocale,
  NestedTranslationKey,
  TranslationSchema,
  DeepPartial,
} from './types.js';
import { coreFa } from './locales/core-fa.js';
import { api } from '@/shared/lib/api.js';

type CoreDict = DeepPartial<Omit<TranslationSchema, 'admin'>>;
type AdminDict = DeepPartial<TranslationSchema['admin']>;

// Keep default customer/core `fa` dictionary synchronous for zero-flash first paint & SSR,
// while keeping the ~100 KB `admin` dictionary out of the customer bundle and lazy-loading
// secondary locales (`en`, `admin-en`) on demand.
const loadedCoreLocales: Partial<Record<SupportedLocale, CoreDict>> = {
  fa: coreFa,
};
const loadedAdminLocales: Partial<Record<SupportedLocale, AdminDict>> = {};

const inflightCoreLoads: Partial<Record<SupportedLocale, Promise<CoreDict>>> = {};
const inflightAdminLoads: Partial<Record<SupportedLocale, Promise<AdminDict>>> = {};

let adminScopeRegistered = false;
const localeReadyListeners = new Set<() => void>();

function notifyLocaleReady(): void {
  for (const listener of localeReadyListeners) {
    listener();
  }
}

/**
 * Called at module load time by Admin-only chunks (e.g. `AdminLayout`) so the Persian
 * admin dictionary is available synchronously the instant the lazy Admin chunk loads,
 * without adding ~100 KB to regular customer downloads.
 */
export function registerAdminLocaleDictionary(locale: SupportedLocale, dict: AdminDict): void {
  adminScopeRegistered = true;
  loadedAdminLocales[locale] = dict;
  notifyLocaleReady();
}

export async function preloadAdminLocale(target: SupportedLocale): Promise<AdminDict> {
  adminScopeRegistered = true;
  const cached = loadedAdminLocales[target];
  if (cached) return cached;

  const inflight = inflightAdminLoads[target];
  if (inflight) return inflight;

  const promise = (async () => {
    if (target === 'en') {
      const mod = await import('./locales/admin-en.js');
      loadedAdminLocales.en = mod.adminEn;
      notifyLocaleReady();
      return mod.adminEn;
    }
    const mod = await import('./locales/admin-fa.js');
    loadedAdminLocales.fa = mod.adminFa;
    notifyLocaleReady();
    return mod.adminFa;
  })().finally(() => {
    delete inflightAdminLoads[target];
  });

  inflightAdminLoads[target] = promise;
  return promise;
}

export async function preloadLocale(
  target: SupportedLocale
): Promise<DeepPartial<TranslationSchema>> {
  const corePromise = (async (): Promise<CoreDict> => {
    const cached = loadedCoreLocales[target];
    if (cached) return cached;

    const inflight = inflightCoreLoads[target];
    if (inflight) return inflight;

    const promise = (async () => {
      if (target === 'en') {
        const mod = await import('./locales/core-en.js');
        loadedCoreLocales.en = mod.coreEn;
        notifyLocaleReady();
        return mod.coreEn;
      }
      return coreFa;
    })().finally(() => {
      delete inflightCoreLoads[target];
    });

    inflightCoreLoads[target] = promise;
    return promise;
  })();

  const [coreDict, adminDict] = await Promise.all([
    corePromise,
    adminScopeRegistered ? preloadAdminLocale(target) : Promise.resolve(loadedAdminLocales[target]),
  ]);

  return adminDict ? { ...coreDict, admin: adminDict } : coreDict;
}

function getNestedValue(obj: unknown, path: string): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const parts = path.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    if (current && typeof current === 'object' && part in (current as Record<string, unknown>)) {
      current = (current as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return typeof current === 'string' ? current : undefined;
}

export interface LanguageContextType {
  locale: SupportedLocale;
  isRtl: boolean;
  languageSelectionEnabled: boolean;
  t: (
    key: NestedTranslationKey,
    params?: Record<string, string | number>,
    targetLocale?: SupportedLocale
  ) => string;
  setLocale: (newLocale: SupportedLocale) => Promise<boolean>;
}

const LanguageContext = createContext<LanguageContextType | null>(null);

export interface LanguageProviderProps {
  children: ReactNode;
  initialLocale?: SupportedLocale;
  languageSelectionEnabled?: boolean;
}

export const LanguageProvider: React.FC<LanguageProviderProps> = ({
  children,
  initialLocale = 'fa',
  languageSelectionEnabled = true,
}) => {
  const [locale, setLocaleState] = useState<SupportedLocale>(initialLocale);
  const [loadedVersion, setLoadedVersion] = useState(0);
  const localeRef = useRef<SupportedLocale>(locale);
  const localeReqSeqRef = useRef(0);
  const isRtl = locale === 'fa';

  useEffect(() => {
    localeRef.current = locale;
  }, [locale]);

  useEffect(() => {
    const onReady = () => setLoadedVersion((v) => v + 1);
    localeReadyListeners.add(onReady);
    return () => {
      localeReadyListeners.delete(onReady);
    };
  }, []);

  // Sync locale state if initialLocale changes
  useEffect(() => {
    if (initialLocale) {
      setLocaleState(initialLocale);
    }
  }, [initialLocale]);

  // Lazily hydrate non-default locale bundle when selected or once admin scope registers
  useEffect(() => {
    const needsCore = !loadedCoreLocales[locale];
    const needsAdmin = adminScopeRegistered && !loadedAdminLocales[locale];
    if (!needsCore && !needsAdmin) return;
    let cancelled = false;
    void preloadLocale(locale).then(() => {
      if (!cancelled) {
        setLoadedVersion((v) => v + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [locale, loadedVersion]);

  // Sync html dir and lang attributes when locale changes
  useEffect(() => {
    document.documentElement.dir = isRtl ? 'rtl' : 'ltr';
    document.documentElement.lang = locale;
  }, [locale, isRtl]);

  const t = useCallback(
    (
      key: NestedTranslationKey,
      params?: Record<string, string | number>,
      targetLocale?: SupportedLocale
    ): string => {
      void loadedVersion;
      const activeLocale = targetLocale ?? locale;
      let text: string | undefined;

      if (key.startsWith('admin.')) {
        const subKey = key.slice(6);
        const activeAdmin = loadedAdminLocales[activeLocale];
        const fallbackAdmin = loadedAdminLocales.fa;
        text = getNestedValue(activeAdmin, subKey) ?? getNestedValue(fallbackAdmin, subKey);
        if (
          text === undefined &&
          typeof window !== 'undefined' &&
          !loadedAdminLocales[activeLocale]
        ) {
          void preloadAdminLocale(activeLocale);
        }
      } else {
        const currentCore = loadedCoreLocales[activeLocale] ?? loadedCoreLocales.fa ?? coreFa;
        text = getNestedValue(currentCore, key) ?? getNestedValue(coreFa, key);
      }

      let resolved = text ?? key;
      if (params) {
        for (const [paramKey, val] of Object.entries(params)) {
          resolved = resolved.replaceAll(`{${paramKey}}`, String(val));
        }
      }
      return resolved;
    },
    [locale, loadedVersion]
  );

  const setLocale = useCallback(
    async (newLocale: SupportedLocale): Promise<boolean> => {
      if (!languageSelectionEnabled || newLocale === localeRef.current) {
        return false;
      }

      const previousLocale = localeRef.current;
      const seq = ++localeReqSeqRef.current;
      // Load dictionary before flipping locale if not yet cached
      if (
        !loadedCoreLocales[newLocale] ||
        (adminScopeRegistered && !loadedAdminLocales[newLocale])
      ) {
        try {
          await preloadLocale(newLocale);
          setLoadedVersion((v) => v + 1);
        } catch {
          // Fallback dictionary remains usable even if chunk fails
        }
      }
      if (seq !== localeReqSeqRef.current) return false;
      // Optimistic update
      localeRef.current = newLocale;
      setLocaleState(newLocale);

      const ok = await api.updateUserLocale(newLocale);
      if (!ok) {
        // Revert only if no newer locale toggle superseded this request
        if (seq === localeReqSeqRef.current) {
          localeRef.current = previousLocale;
          setLocaleState(previousLocale);
        }
        return false;
      }
      return true;
    },
    [languageSelectionEnabled]
  );

  const value = useMemo<LanguageContextType>(
    () => ({
      locale,
      isRtl,
      languageSelectionEnabled,
      t,
      setLocale,
    }),
    [locale, isRtl, languageSelectionEnabled, t, setLocale]
  );

  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
};

export const useLanguage = (): LanguageContextType => {
  const context = useContext(LanguageContext);
  if (!context) {
    throw new Error('useLanguage must be used within a LanguageProvider');
  }
  return context;
};
