import { useEffect } from 'react';

const KEYBOARD_OPEN_THRESHOLD_PX = 120;

export interface VisualViewportMetricsInput {
  innerHeight: number;
  baselineHeight: number;
  tgStableHeight: number;
  tgViewportHeight: number;
  editableFocused: boolean;
  visualViewport: {
    height: number;
    offsetTop: number;
  } | null;
}

export interface VisualViewportMetricsResult {
  nextBaselineHeight: number;
  vvhPx: number;
  /**
   * Bottom inset (px) required for `position: fixed; inset: 0` overlays to clear
   * an overlay soft keyboard (iOS WKWebView / `resizes-visual`).
   *
   * On Android `adjustResize` WebViews where `window.innerHeight` already shrinks
   * alongside `visualViewport.height`, this resolves to `0` so bottom sheets are
   * never double-shifted upward away from the keyboard.
   */
  kbOverlayOffsetPx: number;
  /**
   * Top inset (px) for `position: fixed; inset: 0` overlays when iOS WKWebView
   * pans `visualViewport.offsetTop` downward while an overlay keyboard is open.
   */
  vvTopOffsetPx: number;
  kbOpen: boolean;
}

/**
 * Pure viewport & soft-keyboard geometry calculation shared by `useVisualViewport`
 * and unit tests across Android (`adjustResize` / `adjustPan`), iOS WKWebView, and
 * Telegram Mini App containers.
 */
export function computeVisualViewportMetrics(
  input: VisualViewportMetricsInput
): VisualViewportMetricsResult {
  const {
    innerHeight: innerH,
    baselineHeight,
    tgStableHeight: tgStableH,
    tgViewportHeight: tgViewportH,
    editableFocused,
    visualViewport: vv,
  } = input;

  let nextBaseline = baselineHeight;

  if (vv) {
    const visualH = Math.max(120, Math.round(vv.height));
    const vvTop = Math.max(0, Math.round(vv.offsetTop));
    const overlayGap = Math.max(0, Math.round(innerH - vv.height));

    // Update baseline upward on expand, and recalibrate downward when no editable
    // control is focused and there is no overlay keyboard gap (e.g. desktop window
    // shrink, tablet split-screen, Telegram half-sheet drag-down, or orientation change).
    if (innerH > nextBaseline) {
      nextBaseline = innerH;
    } else if (!editableFocused && overlayGap < 40) {
      nextBaseline = innerH;
    }

    const referenceH =
      !editableFocused && overlayGap < 40 ? innerH : Math.max(innerH, nextBaseline, tgStableH);
    // Compare against referenceH for keyboard-open detection (covers both iOS overlay
    // keyboards where innerH stays large AND Android adjustResize WebViews where innerH
    // shrinks alongside vv.height). Do NOT subtract vv.offsetTop so scrolled iOS WebViews
    // do not drop keyboard detection.
    const kbDetectedHeight = Math.max(0, Math.round(referenceH - vv.height));
    const kbOpen =
      kbDetectedHeight > KEYBOARD_OPEN_THRESHOLD_PX && (editableFocused || overlayGap > 160);

    // Only pad `fixed inset-0` overlays by the portion of `innerH` actually occluded
    // by an overlay keyboard (`innerH - visualH`), preserving:
    //   innerH - vvTopOffsetPx - kbOverlayOffsetPx === Math.min(innerH, visualH)
    const overlaySlack = Math.max(0, Math.round(innerH - visualH));
    const vvTopOffsetPx = kbOpen ? Math.min(vvTop, overlaySlack) : 0;
    const kbOverlayOffsetPx = kbOpen ? Math.max(0, overlaySlack - vvTopOffsetPx) : 0;

    return {
      nextBaselineHeight: nextBaseline,
      vvhPx: visualH,
      kbOverlayOffsetPx,
      vvTopOffsetPx,
      kbOpen,
    };
  }

  if (innerH > nextBaseline || !editableFocused) {
    nextBaseline = innerH;
  }
  const referenceH = !editableFocused ? innerH : Math.max(innerH, nextBaseline, tgStableH);
  const fallbackH = tgViewportH > 0 ? Math.round(tgViewportH) : innerH;
  const kbDetectedHeight = Math.max(0, referenceH - fallbackH);
  const kbOpen = kbDetectedHeight > KEYBOARD_OPEN_THRESHOLD_PX && editableFocused;
  const kbOverlayOffsetPx = kbOpen ? Math.max(0, Math.round(innerH - fallbackH)) : 0;

  return {
    nextBaselineHeight: nextBaseline,
    vvhPx: fallbackH,
    kbOverlayOffsetPx,
    vvTopOffsetPx: 0,
    kbOpen,
  };
}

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
    let lastVvTop = '';
    let lastKbOpen = false;

    const applyMetrics = (vvhPx: number, kbOffsetPx: number, vvTopPx: number, kbOpen: boolean) => {
      const nextVvh = `${vvhPx}px`;
      const nextKbOffset = `${kbOpen ? kbOffsetPx : 0}px`;
      const nextVvTop = `${kbOpen ? vvTopPx : 0}px`;
      if (nextVvh !== lastVvh) {
        root.style.setProperty('--rs-vvh', nextVvh);
        lastVvh = nextVvh;
      }
      if (nextKbOffset !== lastKbOffset) {
        root.style.setProperty('--rs-kb-offset', nextKbOffset);
        lastKbOffset = nextKbOffset;
      }
      if (nextVvTop !== lastVvTop) {
        root.style.setProperty('--rs-vv-top', nextVvTop);
        lastVvTop = nextVvTop;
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
      const tgViewportH =
        typeof tg?.viewportHeight === 'number' && tg.viewportHeight > 0
          ? Math.round(tg.viewportHeight)
          : 0;
      const editableFocused = isEditableElement(document.activeElement);

      const result = computeVisualViewportMetrics({
        innerHeight: innerH,
        baselineHeight,
        tgStableHeight: tgStableH,
        tgViewportHeight: tgViewportH,
        editableFocused,
        visualViewport: vv ? { height: vv.height, offsetTop: vv.offsetTop } : null,
      });

      baselineHeight = result.nextBaselineHeight;
      applyMetrics(result.vvhPx, result.kbOverlayOffsetPx, result.vvTopOffsetPx, result.kbOpen);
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
      root.style.removeProperty('--rs-vv-top');
    };
  }, []);
}
