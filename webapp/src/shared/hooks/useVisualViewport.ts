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
 * Android WebView (`adjustResize` & `adjustPan`), and Telegram Mini App `viewportChanged` events.
 *
 * Writes `:root` CSS variables and `data-kb-open` strictly on value deltas so scrolling
 * never thrashes WebGL2 `MutationObserver` texture invalidations.
 */
export function useVisualViewport(): void {
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    const root = document.documentElement;
    const vv = window.visualViewport;
    let baselineHeight = window.innerHeight;
    let lastVvh = '';
    let lastKbOffset = '';
    let lastKbOpen = false;

    const applyMetrics = (vvhPx: number, kbOffsetPx: number, kbOpen: boolean) => {
      const nextVvh = `${vvhPx}px`;
      const nextKbOffset = `${kbOpen ? kbOffsetPx : 0}px`;
      if (nextVvh !== lastVvh) {
        root.style.setProperty('--rs-vvh', nextVvh);
        lastVvh = nextVvh;
      }
      if (nextKbOffset !== lastKbOffset) {
        root.style.setProperty('--rs-kb-offset', nextKbOffset);
        lastKbOffset = nextKbOffset;
      }
      if (kbOpen !== lastKbOpen) {
        if (kbOpen) {
          root.setAttribute('data-kb-open', 'true');
        } else {
          root.removeAttribute('data-kb-open');
        }
        lastKbOpen = kbOpen;
      }
    };

    const syncViewport = () => {
      const innerH = window.innerHeight;
      const tg = window.Telegram?.WebApp;
      const tgStableH =
        typeof tg?.viewportStableHeight === 'number' && tg.viewportStableHeight > 0
          ? Math.round(tg.viewportStableHeight)
          : 0;
      const editableFocused = isEditableElement(document.activeElement);

      if (vv) {
        const visualH = Math.max(120, Math.round(vv.height));
        const overlayGap = Math.max(0, Math.round(innerH - vv.height));

        // Update baseline upward on expand, and recalibrate downward when no editable
        // control is focused and there is no overlay keyboard gap (e.g. desktop window
        // shrink, tablet split-screen, Telegram half-sheet drag-down, or orientation change).
        if (innerH > baselineHeight) {
          baselineHeight = innerH;
        } else if (!editableFocused && overlayGap < 40) {
          baselineHeight = innerH;
        }

        const referenceH =
          !editableFocused && overlayGap < 40
            ? innerH
            : Math.max(innerH, baselineHeight, tgStableH);
        // Compare against referenceH (covers both iOS overlay keyboards where innerH stays
        // large AND Android adjustResize WebViews where innerH shrinks alongside vv.height).
        // Do NOT subtract vv.offsetTop so scrolled iOS WebViews do not drop keyboard detection.
        const kbOffset = Math.max(0, Math.round(referenceH - vv.height));
        const kbOpen =
          kbOffset > KEYBOARD_OPEN_THRESHOLD_PX && (editableFocused || overlayGap > 160);

        applyMetrics(visualH, kbOffset, kbOpen);
        return;
      }

      if (innerH > baselineHeight || !editableFocused) {
        baselineHeight = innerH;
      }
      const referenceH = !editableFocused ? innerH : Math.max(innerH, baselineHeight, tgStableH);
      const fallbackH =
        typeof tg?.viewportHeight === 'number' && tg.viewportHeight > 0
          ? Math.round(tg.viewportHeight)
          : innerH;
      const kbOffset = Math.max(0, referenceH - fallbackH);
      const kbOpen = kbOffset > KEYBOARD_OPEN_THRESHOLD_PX && editableFocused;

      applyMetrics(fallbackH, kbOffset, kbOpen);
    };

    let focusTimer: number | null = null;
    let settleTimer: number | null = null;
    let orientationTimer: number | null = null;

    const handleOrientationChange = () => {
      // Reset baseline immediately and once more after mobile innerHeight settles
      baselineHeight = window.innerHeight;
      syncViewport();
      if (orientationTimer !== null) window.clearTimeout(orientationTimer);
      orientationTimer = window.setTimeout(() => {
        baselineHeight = window.innerHeight;
        syncViewport();
      }, 150);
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
      if (orientationTimer !== null) window.clearTimeout(orientationTimer);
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
