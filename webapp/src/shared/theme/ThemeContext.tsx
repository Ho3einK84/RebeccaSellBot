import React, { createContext, useContext, useState, useEffect, type ReactNode } from 'react';

export type ThemeMode = 'dark' | 'light';

interface ThemeContextType {
  theme: ThemeMode;
  isDark: boolean;
  toggleTheme: () => void;
  setTheme: (mode: ThemeMode) => void;
}

const ThemeContext = createContext<ThemeContextType | null>(null);

const STORAGE_KEY = 'rsbot_miniapp_theme';

const THEME_CHROME_COLORS = {
  dark: {
    canvas: '#05060a',
    surface: '#131620',
  },
  light: {
    canvas: '#eef1f7',
    surface: '#ffffff',
  },
} as const;

function applyDocumentTheme(theme: ThemeMode): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.setAttribute('data-theme', theme);
  root.style.colorScheme = theme;
  if (theme === 'dark') {
    root.classList.add('dark');
    root.classList.remove('light');
  } else {
    root.classList.add('light');
    root.classList.remove('dark');
  }
}

export const ThemeProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [theme, setThemeState] = useState<ThemeMode>(() => {
    // 1. Check local storage
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === 'dark' || saved === 'light') {
        return saved;
      }
    } catch {
      // ignore storage errors
    }

    // 2. Check Telegram WebApp colorScheme
    if (typeof window !== 'undefined') {
      const tgScheme = window.Telegram?.WebApp?.colorScheme;
      if (tgScheme === 'dark' || tgScheme === 'light') {
        return tgScheme;
      }

      // 3. Fallback to system preferences, default to dark
      if (window.matchMedia?.('(prefers-color-scheme: light)').matches) {
        return 'light';
      }
    }
    return 'dark';
  });

  // Apply theme to document and sync with Telegram native chrome
  useEffect(() => {
    applyDocumentTheme(theme);

    const tg = window.Telegram?.WebApp;
    if (tg) {
      const colors = THEME_CHROME_COLORS[theme];
      try {
        tg.setHeaderColor?.(colors.canvas);
        tg.setBackgroundColor?.(colors.canvas);
        tg.setBottomBarColor?.(colors.surface);
      } catch {
        // Older Telegram clients may not support hex colors on all setters
      }
    }
  }, [theme]);

  // Listen to Telegram themeChanged events when user has no manual override
  useEffect(() => {
    const tg = window.Telegram?.WebApp;
    if (!tg?.onEvent) return;

    const handleTelegramThemeChange = () => {
      try {
        const manual = localStorage.getItem(STORAGE_KEY);
        if (!manual) {
          const newScheme = tg.colorScheme;
          if (newScheme === 'dark' || newScheme === 'light') {
            applyDocumentTheme(newScheme);
            setThemeState(newScheme);
          }
        }
      } catch {
        // ignore storage errors
      }
    };

    tg.onEvent('themeChanged', handleTelegramThemeChange);
    return () => {
      tg.offEvent?.('themeChanged', handleTelegramThemeChange);
    };
  }, []);

  const setTheme = (mode: ThemeMode) => {
    applyDocumentTheme(mode);
    setThemeState(mode);
    try {
      localStorage.setItem(STORAGE_KEY, mode);
    } catch {
      // ignore storage errors
    }
    window.Telegram?.WebApp?.HapticFeedback?.selectionChanged();
  };

  const toggleTheme = () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
  };

  return (
    <ThemeContext.Provider
      value={{
        theme,
        isDark: theme === 'dark',
        toggleTheme,
        setTheme,
      }}
    >
      {children}
    </ThemeContext.Provider>
  );
};

export const useTheme = (): ThemeContextType => {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return context;
};

/** Safe read-only theme hook usable inside shared UI primitives rendered outside ThemeProvider (e.g. SSR unit tests). */
export const useOptionalTheme = (): ThemeMode => {
  const context = useContext(ThemeContext);
  return context?.theme ?? 'dark';
};
