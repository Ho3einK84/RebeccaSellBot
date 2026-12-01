import { useState, useEffect } from 'react';
import type { AuthResponse } from '@/shared/types/api.js';
import type { TelegramWebAppUser } from '@/shared/types/telegram.js';
import { api, ApiClientError } from '@/shared/lib/api.js';
import { preloadLocale } from '@/shared/i18n/LanguageContext.js';

export function useAuth() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorTitle, setErrorTitle] = useState<string | null>(null);
  const [errorLocale, setErrorLocale] = useState<'fa' | 'en' | null>(null);
  const [authData, setAuthData] = useState<AuthResponse | null>(null);

  useEffect(() => {
    const tg = window.Telegram?.WebApp;
    if (tg) {
      tg.ready();
      tg.expand();
      if (tg.disableVerticalSwipes) {
        tg.disableVerticalSwipes();
      }
    }

    const initData = tg?.initData;

    if (!initData) {
      // If opened in browser outside Telegram during development/testing
      if (import.meta.env.DEV) {
        // `?role=user` renders the end-user experience instead of the admin one,
        // so both surfaces can be previewed locally without a Telegram session.
        const devRole =
          new URLSearchParams(window.location.search).get('role') === 'user' ? 'user' : 'admin';
        const mockUser: TelegramWebAppUser = {
          id: 123456789,
          first_name: devRole === 'user' ? 'علی' : 'مدیر',
          last_name: devRole === 'user' ? 'رضایی' : 'سیستم',
          username: devRole === 'user' ? 'ali_rezaei' : 'admin',
        };
        setAuthData({
          role: devRole,
          user: mockUser,
          locale: 'fa',
          languageSelectionEnabled: true,
        });
        setLoading(false);
        return;
      }

      setError('telegramOnly');
      setLoading(false);
      return;
    }

    let cancelled = false;

    api
      .validateTelegramAuth(initData)
      .then(async (data) => {
        if (data.locale && data.locale !== 'fa') {
          try {
            await preloadLocale(data.locale);
          } catch {
            // Non-fatal: fallback dictionary remains usable if secondary locale chunk fails
          }
        }
        if (!cancelled) {
          setAuthData(data);
        }
      })
      .catch(async (err: unknown) => {
        if (err instanceof ApiClientError) {
          const payload = (err.data && typeof err.data === 'object' ? err.data : {}) as {
            title?: unknown;
            message?: unknown;
            locale?: unknown;
            error?: unknown;
          };
          const resolvedLocale =
            payload.locale === 'en' || payload.locale === 'fa' ? payload.locale : null;
          if (resolvedLocale && resolvedLocale !== 'fa') {
            try {
              await preloadLocale(resolvedLocale);
            } catch {
              // Non-fatal
            }
          }
          if (!cancelled) {
            setErrorCode(err.code ?? null);
            setErrorTitle(
              typeof payload.title === 'string' && payload.title.trim()
                ? payload.title.trim()
                : null
            );
            setErrorLocale(resolvedLocale);
            setError(
              (typeof payload.message === 'string' && payload.message.trim()) ||
                err.message ||
                'authFailed'
            );
          }
        } else if (!cancelled) {
          setErrorCode(null);
          setErrorTitle(null);
          setErrorLocale(null);
          setError(err instanceof Error ? err.message : 'authFailed');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  return { loading, error, errorCode, errorTitle, errorLocale, authData };
}
