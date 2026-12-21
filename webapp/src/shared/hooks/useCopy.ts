import { useState, useCallback, useEffect, useRef } from 'react';
import { copyToClipboard } from '@/shared/lib/formatters.js';
import { useHaptic } from './useHaptic.js';

export function useCopy(timeout = 2000) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { triggerHaptic } = useHaptic();

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const copy = useCallback(
    async (text: string, id: string = 'default') => {
      const success = await copyToClipboard(text);
      if (success) {
        setCopiedId(id);
        triggerHaptic('success');
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
        }
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          setCopiedId((curr) => (curr === id ? null : curr));
        }, timeout);
      }
      return success;
    },
    [triggerHaptic, timeout]
  );

  const isCopied = useCallback((id: string = 'default') => copiedId === id, [copiedId]);

  return { copy, isCopied, copiedId };
}
