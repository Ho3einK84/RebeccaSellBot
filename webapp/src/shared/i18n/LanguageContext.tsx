import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  type ReactNode,
} from 'react';
import type {
  SupportedLocale,
  NestedTranslationKey,
  TranslationSchema,
  DeepPartial,
} from './types.js';
import { fa } from './locales/fa.js';
import { api } from '@/shared/lib/api.js';

// Keep default `fa` dictionary synchronous for zero-flash first paint & SSR,
// while lazy-loading secondary locales (`en`) on demand to shrink initial JS transfer.
const loadedLocales: Partial<Record<SupportedLocale, DeepPartial<TranslationSchema>>> = {
  fa,
};
const inflightLocaleLoads: Partial<
  Record<SupportedLocale, Promise<DeepPartial<TranslationSchema>>>
> = {};

export async function preloadLocale(
  target: SupportedLocale
): Promise<DeepPartial<TranslationSchema>> {
  const cached = loadedLocales[target];
  if (cached) return cached;

  const inflight = inflightLocaleLoads[target];
  if (inflight) return inflight;

  const promise = (async () => {
    if (target === 'en') {
      const mod = await import('./locales/en.js');
      loadedLocales.en = mod.en;
      return mod.en;
    }
    return fa;
  })().finally(() => {
    delete inflightLocaleLoads[target];
  });

  inflightLocaleLoads[target] = promise;
  return promise;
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
  const isRtl = locale === 'fa';

  // Sync locale state if initialLocale changes
  useEffect(() => {
    if (initialLocale) {
      setLocaleState(initialLocale);
    }
  }, [initialLocale]);

  // Lazily hydrate non-default locale bundle when selected
  useEffect(() => {
    if (loadedLocales[locale]) return;
    let cancelled = false;
    void preloadLocale(locale).then(() => {
      if (!cancelled) {
        setLoadedVersion((v) => v + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [locale]);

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
      const currentDict = loadedLocales[activeLocale] ?? loadedLocales.fa ?? fa;
      let text = getNestedValue(currentDict, key) ?? getNestedValue(fa, key) ?? key;

      if (params) {
        for (const [paramKey, val] of Object.entries(params)) {
          text = text.replaceAll(`{${paramKey}}`, String(val));
        }
      }
      return text;
    },
    [locale, loadedVersion]
  );

  const setLocale = async (newLocale: SupportedLocale): Promise<boolean> => {
    if (!languageSelectionEnabled || newLocale === locale) {
      return false;
    }

    const previousLocale = locale;
    // Load dictionary before flipping locale if not yet cached
    if (!loadedLocales[newLocale]) {
      try {
        await preloadLocale(newLocale);
        setLoadedVersion((v) => v + 1);
      } catch {
        // Fallback dictionary remains usable even if chunk fails
      }
    }
    // Optimistic update
    setLocaleState(newLocale);

    const ok = await api.updateUserLocale(newLocale);
    if (!ok) {
      // Revert if API failed
      setLocaleState(previousLocale);
      return false;
    }
    return true;
  };

  return (
    <LanguageContext.Provider
      value={{
        locale,
        isRtl,
        languageSelectionEnabled,
        t,
        setLocale,
      }}
    >
      {children}
    </LanguageContext.Provider>
  );
};

export const useLanguage = (): LanguageContextType => {
  const context = useContext(LanguageContext);
  if (!context) {
    throw new Error('useLanguage must be used within a LanguageProvider');
  }
  return context;
};
