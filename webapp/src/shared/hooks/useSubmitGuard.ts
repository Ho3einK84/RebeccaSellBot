import { useCallback, useRef } from 'react';

/**
 * Synchronous ref-based lock that prevents double-tap duplicate submissions
 * before React state disables submit buttons on the next render frame.
 */
export function useSubmitGuard() {
  const inFlightRef = useRef(false);

  const runGuarded = useCallback(async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    if (inFlightRef.current) return undefined;
    inFlightRef.current = true;
    try {
      return await fn();
    } finally {
      inFlightRef.current = false;
    }
  }, []);

  return { inFlightRef, runGuarded };
}
