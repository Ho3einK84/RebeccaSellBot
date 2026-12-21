import { useState, useRef, useEffect, useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import {
  isTelegramWebApp,
  openTelegramLinkAndMinimize,
  supportsTelegramVersion,
} from '@/shared/lib/telegramNavigation.js';

export interface UseTelegramContactVerificationOptions {
  botUsername?: string;
  onVerified?: () => void;
  onFallbackOpened?: () => void;
}

/**
 * Verifies a user's Telegram phone number without leaving the Mini App when
 * Telegram Client supports `WebApp.requestContact()` (Bot API 6.9+), polling
 * `/api/user/profile` briefly until the bot's `message:contact` handler persists
 * the keyed HMAC-SHA256 hash. Automatically falls back to `?start=verify_phone`
 * on older Telegram clients or browsers.
 */
export function useTelegramContactVerification(
  options: UseTelegramContactVerificationOptions = {}
) {
  const queryClient = useQueryClient();
  const [isVerifying, setIsVerifying] = useState(false);
  const [statusMessage, setStatusMessage] = useState<'waiting' | 'cancelled' | 'timeout' | null>(
    null
  );
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const callbackTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const pollInFlightRef = useRef(false);
  const completedRef = useRef(false);
  const verifyingRef = useRef(false);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const stopPolling = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (callbackTimeoutRef.current) {
      clearTimeout(callbackTimeoutRef.current);
      callbackTimeoutRef.current = null;
    }
    pollInFlightRef.current = false;
    verifyingRef.current = false;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [stopPolling]);

  const supportsNativeRequestContact =
    isTelegramWebApp() &&
    supportsTelegramVersion('6.9') &&
    typeof window.Telegram?.WebApp?.requestContact === 'function';

  const openBotFallback = useCallback(() => {
    const cleanBot = (optionsRef.current.botUsername || '').replace(/^@/, '').trim();
    if (cleanBot) {
      openTelegramLinkAndMinimize(`https://t.me/${cleanBot}?start=verify_phone`);
    }
    optionsRef.current.onFallbackOpened?.();
  }, []);

  const startVerification = useCallback(() => {
    if (verifyingRef.current) return;
    const tg = typeof window !== 'undefined' ? window.Telegram?.WebApp : undefined;
    if (!supportsNativeRequestContact || !tg?.requestContact) {
      openBotFallback();
      return;
    }

    stopPolling();
    verifyingRef.current = true;
    setIsVerifying(true);
    setStatusMessage('waiting');
    completedRef.current = false;

    let callbackFired = false;
    callbackTimeoutRef.current = setTimeout(() => {
      if (!callbackFired && mountedRef.current) {
        verifyingRef.current = false;
        setIsVerifying(false);
        setStatusMessage('timeout');
      }
    }, 15_000);

    try {
      tg.requestContact((sent) => {
        if (callbackFired) return;
        callbackFired = true;
        if (callbackTimeoutRef.current) {
          clearTimeout(callbackTimeoutRef.current);
          callbackTimeoutRef.current = null;
        }
        if (!mountedRef.current) {
          verifyingRef.current = false;
          return;
        }
        if (!sent) {
          verifyingRef.current = false;
          setIsVerifying(false);
          setStatusMessage('cancelled');
          return;
        }

        let attempts = 0;
        const maxAttempts = 12; // ~18 seconds total

        const checkNow = async () => {
          if (pollInFlightRef.current || completedRef.current) return;
          pollInFlightRef.current = true;
          attempts += 1;
          try {
            const profileRes = await api.getUserProfile();
            if (!mountedRef.current || completedRef.current) return;
            const phoneStillRequired =
              Boolean(profileRes.user.phoneVerificationRequired) ||
              Boolean(profileRes.trial?.phoneVerificationRequired);
            if (profileRes.user.phoneVerified || !phoneStillRequired) {
              completedRef.current = true;
              stopPolling();
              setIsVerifying(false);
              setStatusMessage(null);
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: queryKeys.user.profile }),
                queryClient.invalidateQueries({ queryKey: queryKeys.user.trial }),
              ]);
              optionsRef.current.onVerified?.();
              return;
            }
          } catch {
            // Ignore transient poll errors
          } finally {
            pollInFlightRef.current = false;
          }

          if (attempts >= maxAttempts && mountedRef.current && !completedRef.current) {
            stopPolling();
            setIsVerifying(false);
            setStatusMessage('timeout');
          }
        };

        void checkNow();
        timerRef.current = setInterval(() => {
          void checkNow();
        }, 1500);
      });
    } catch {
      stopPolling();
      setIsVerifying(false);
      openBotFallback();
    }
  }, [openBotFallback, queryClient, stopPolling, supportsNativeRequestContact]);

  return {
    supportsNativeRequestContact,
    isVerifying,
    statusMessage,
    startVerification,
    openBotFallback,
  };
}
