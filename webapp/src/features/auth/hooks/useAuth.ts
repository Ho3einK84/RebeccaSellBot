import { useState, useEffect, useCallback } from 'react';
import type { AuthResponse } from '@/shared/types/api.js';
import type { TelegramWebAppUser } from '@/shared/types/telegram.js';
import { api, ApiClientError } from '@/shared/lib/api.js';
import { preloadAdminLocale, preloadLocale } from '@/shared/i18n/LanguageContext.js';

export function useAuth() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorTitle, setErrorTitle] = useState<string | null>(null);
  const [errorLocale, setErrorLocale] = useState<'fa' | 'en' | null>(null);
  const [supportUrl, setSupportUrl] = useState<string | null>(null);
  const [supportLabel, setSupportLabel] = useState<string | null>(null);
  const [authData, setAuthData] = useState<AuthResponse | null>(null);
  const [attempt, setAttempt] = useState(0);

  const retryAuth = useCallback(() => {
    setError(null);
    setErrorCode(null);
    setErrorTitle(null);
    setSupportUrl(null);
    setSupportLabel(null);
    setLoading(true);
    setAttempt((n) => n + 1);
  }, []);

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
        const targetLocale = data.locale ?? 'fa';
        const preloadTasks: Promise<unknown>[] = [];
        if (targetLocale !== 'fa') {
          preloadTasks.push(preloadLocale(targetLocale));
        }
        if (data.role === 'admin') {
          preloadTasks.push(preloadAdminLocale(targetLocale));
        }
        if (preloadTasks.length > 0) {
          try {
            await Promise.all(preloadTasks);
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
            supportUrl?: unknown;
            supportUsername?: unknown;
            supportLabel?: unknown;
            supportEnabled?: unknown;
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
          const resolvedSupportUrl =
            payload.supportEnabled === false
              ? null
              : typeof payload.supportUrl === 'string' && payload.supportUrl.trim()
                ? payload.supportUrl.trim()
                : typeof payload.supportUsername === 'string' && payload.supportUsername.trim()
                  ? `https://t.me/${payload.supportUsername.trim().replace(/^@+/, '')}`
                  : null;
          const resolvedSupportLabel =
            typeof payload.supportLabel === 'string' && payload.supportLabel.trim()
              ? payload.supportLabel.trim()
              : null;

          if (!cancelled) {
            setErrorCode(err.code ?? null);
            setErrorTitle(
              typeof payload.title === 'string' && payload.title.trim()
                ? payload.title.trim()
                : null
            );
            setErrorLocale(resolvedLocale);
            setSupportUrl(resolvedSupportUrl);
            setSupportLabel(resolvedSupportLabel);
            setError(
              (typeof payload.message === 'string' && payload.message.trim()) ||
                err.message ||
                'authFailed'
            );
          }
        } else if (!cancelled) {
          setErrorCode('NETWORK_ERROR');
          setErrorTitle(null);
          setErrorLocale(null);
          setSupportUrl(null);
          setSupportLabel(null);
          setError('authFailed');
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
  }, [attempt]);

  return {
    loading,
    error,
    errorCode,
    errorTitle,
    errorLocale,
    supportUrl,
    supportLabel,
    authData,
    retryAuth,
  };
}
