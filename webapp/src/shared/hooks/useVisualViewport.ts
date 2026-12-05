import { useEffect } from 'react';

const KEYBOARD_OPEN_THRESHOLD_PX = 120;

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return el instanceof HTMLElement && el.isContentEditable;
}

/**
 * Tracks mobile soft-keyboard height and live visual viewport metrics across iOS WKWebView,
 * Android WebView, and Telegram Mini App `viewportChanged` events.
 *
 * Publishes CSS variables on `:root`:
 * - `--rs-vvh`: current visible viewport height (px)
 * - `--rs-kb-offset`: occluded bottom keyboard height (px)
 * - `data-kb-open="true"` attribute on `<html>` while the virtual keyboard is open
 */
export function useVisualViewport(): void {
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    const root = document.documentElement;
    const vv = window.visualViewport;
    let baselineHeight = window.innerHeight;

    const syncViewport = () => {
      const innerH = window.innerHeight;
      const tg = window.Telegram?.WebApp;

      // Update baseline when viewport grows (orientation change / Telegram expand)
      if (innerH > baselineHeight) {
        baselineHeight = innerH;
      }

      if (vv) {
        const visualH = Math.max(120, Math.round(vv.height));
        const kbOffset = Math.max(0, Math.round(innerH - vv.height - vv.offsetTop));
        const kbOpen =
          kbOffset > KEYBOARD_OPEN_THRESHOLD_PX &&
          (isEditableElement(document.activeElement) || kbOffset > 160);

        root.style.setProperty('--rs-vvh', `${visualH}px`);
        root.style.setProperty('--rs-kb-offset', `${kbOpen ? kbOffset : 0}px`);
        if (kbOpen) {
          root.setAttribute('data-kb-open', 'true');
        } else {
          root.removeAttribute('data-kb-open');
        }
        return;
      }

      const fallbackH =
        typeof tg?.viewportHeight === 'number' && tg.viewportHeight > 0
          ? Math.round(tg.viewportHeight)
          : innerH;
      const stableH =
        typeof tg?.viewportStableHeight === 'number' && tg.viewportStableHeight > 0
          ? Math.round(tg.viewportStableHeight)
          : baselineHeight;
      const kbOffset = Math.max(0, stableH - fallbackH);
      const kbOpen =
        kbOffset > KEYBOARD_OPEN_THRESHOLD_PX && isEditableElement(document.activeElement);

      root.style.setProperty('--rs-vvh', `${fallbackH}px`);
      root.style.setProperty('--rs-kb-offset', `${kbOpen ? kbOffset : 0}px`);
      if (kbOpen) {
        root.setAttribute('data-kb-open', 'true');
      } else {
        root.removeAttribute('data-kb-open');
      }
    };

    let focusTimer: number | null = null;
    let settleTimer: number | null = null;

    const handleOrientationChange = () => {
      // Reset baseline on rotation so portrait -> landscape never sticks as keyboard-open
      baselineHeight = window.innerHeight;
      syncViewport();
    };

    const handleFocusChange = () => {
      if (focusTimer !== null) window.clearTimeout(focusTimer);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      // Defer slightly so iOS/Android keyboard animation updates visualViewport first
      focusTimer = window.setTimeout(syncViewport, 60);
      settleTimer = window.setTimeout(syncViewport, 260);
    };

    syncViewport();

    vv?.addEventListener('resize', syncViewport);
    vv?.addEventListener('scroll', syncViewport);
    window.addEventListener('resize', syncViewport);
    window.addEventListener('orientationchange', handleOrientationChange);
    document.addEventListener('focusin', handleFocusChange);
    document.addEventListener('focusout', handleFocusChange);

    const tg = window.Telegram?.WebApp;
    tg?.onEvent?.('viewportChanged', syncViewport);

    return () => {
      if (focusTimer !== null) window.clearTimeout(focusTimer);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      vv?.removeEventListener('resize', syncViewport);
      vv?.removeEventListener('scroll', syncViewport);
      window.removeEventListener('resize', syncViewport);
      window.removeEventListener('orientationchange', handleOrientationChange);
      document.removeEventListener('focusin', handleFocusChange);
      document.removeEventListener('focusout', handleFocusChange);
      tg?.offEvent?.('viewportChanged', syncViewport);
      root.removeAttribute('data-kb-open');
      root.style.removeProperty('--rs-vvh');
      root.style.removeProperty('--rs-kb-offset');
    };
  }, []);
}
