import React, { useEffect, useState, type ReactNode } from 'react';
import type * as GlassRuntimeNamespace from './glassRuntime.js';

/**
 * Matches Arabic / Persian / Kurdish contextual cursive scripts where splitting a string
 * into per-character `<span>` elements breaks letter joining and ligatures.
 */
const COMPLEX_SCRIPT_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/u;

let cachedWebGL2Support: boolean | null = null;

/**
 * Probes WebGL2 availability once per browsing session without leaking a GPU context.
 * Strictly SSR-safe: returns `false` when `window`/`document`/`WebGL2RenderingContext` are absent.
 */
export function detectWebGL2Support(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof WebGL2RenderingContext === 'undefined'
  ) {
    return false;
  }

  if (cachedWebGL2Support !== null) {
    return cachedWebGL2Support;
  }

  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      failIfMajorPerformanceCaveat: false,
    });
    if (gl) {
      cachedWebGL2Support = true;
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    } else {
      cachedWebGL2Support = false;
    }
  } catch {
    cachedWebGL2Support = false;
  }

  return cachedWebGL2Support;
}

/**
 * Reads `(prefers-reduced-motion: reduce)` safely in browser and SSR environments.
 */
export function detectReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export interface GlassCapabilityState {
  mounted: boolean;
  webgl2: boolean;
  reducedMotion: boolean;
  /** True only on client when WebGL2 is available AND reduced motion is disabled. */
  enabled: boolean;
}

const SSR_CAPABILITY: GlassCapabilityState = {
  mounted: false,
  webgl2: false,
  reducedMotion: false,
  enabled: false,
};

/**
 * SSR- and hydration-safe runtime capability hook for Hybrid Liquid Glass.
 * Guarantees plain CSS Liquid Glass fallback during SSR, without WebGL2, or under reduced motion.
 */
export function useGlassCapability(): GlassCapabilityState {
  const [state, setState] = useState<GlassCapabilityState>(SSR_CAPABILITY);

  useEffect(() => {
    const webgl2 = detectWebGL2Support();
    const reducedMotion = detectReducedMotion();
    setState({
      mounted: true,
      webgl2,
      reducedMotion,
      enabled: webgl2 && !reducedMotion,
    });

    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }

    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const handleChange = () => {
      const nextReduced = mq.matches;
      setState({
        mounted: true,
        webgl2,
        reducedMotion: nextReduced,
        enabled: webgl2 && !nextReduced,
      });
    };

    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', handleChange);
      return () => mq.removeEventListener('change', handleChange);
    }

    mq.addListener(handleChange);
    return () => mq.removeListener(handleChange);
  }, []);

  return state;
}

/**
 * Detects strings containing cursive RTL scripts (Persian/Arabic).
 */
export function hasComplexScript(text: string): boolean {
  return COMPLEX_SCRIPT_RE.test(text);
}

/**
 * Wraps plain string/number labels inside a single inline span when RTL or Persian/Arabic
 * characters are present so `GlassSwap` and `GlassActionButton` animate them intact instead
 * of splitting each character into separate `<span>` nodes (which breaks Persian cursive shaping).
 */
export function wrapGlassLabel(label: ReactNode, dir?: 'rtl' | 'ltr'): ReactNode {
  if (label === null || label === undefined || typeof label === 'boolean') {
    return label;
  }
  if (typeof label === 'string' || typeof label === 'number') {
    const str = String(label);
    if (dir === 'rtl' || hasComplexScript(str)) {
      return React.createElement('span', { dir: dir ?? 'rtl', className: 'inline-block' }, str);
    }
    return label;
  }
  if (Array.isArray(label)) {
    const hasStringWithScript = label.some(
      (child) =>
        (typeof child === 'string' || typeof child === 'number') &&
        (dir === 'rtl' || hasComplexScript(String(child)))
    );
    if (hasStringWithScript) {
      return React.createElement(
        'span',
        { dir: dir ?? 'rtl', className: 'inline-flex items-center gap-1' },
        ...label
      );
    }
  }
  return label;
}

/**
 * Wraps RTL tab/option labels in Unicode Right-to-Left Embedding (`U+202B`..`U+202C`)
 * strictly when a client-side WebGL2 `GlassLens` is active in RTL. Verbatim `glass-lens.tsx`
 * draws option text into detached offscreen 2D canvases (whose default direction is LTR),
 * which otherwise flips mixed Persian+number/Latin labels like `"۹۰ روز"` or `"Orphanها"`.
 * Leaves SSR and CSS fallback strings completely untouched.
 */
export function formatGlassLensLabel(label: string, lensRtlActive: boolean): string {
  if (!lensRtlActive || !label) {
    return label;
  }
  return `\u202B${label}\u202C`;
}

/** Test-only helper to clear the cached WebGL2 probe between unit test cases. */
export function resetGlassCapabilityCacheForTest(): void {
  cachedWebGL2Support = null;
  cachedRuntimeModule = null;
  runtimeLoadPromise = null;
}

export type GlassRuntimeModule = typeof GlassRuntimeNamespace;

let cachedRuntimeModule: GlassRuntimeModule | null = null;
let runtimeLoadPromise: Promise<GlassRuntimeModule | null> | null = null;

function loadGlassRuntime(): Promise<GlassRuntimeModule | null> {
  if (cachedRuntimeModule) {
    return Promise.resolve(cachedRuntimeModule);
  }
  if (!runtimeLoadPromise) {
    runtimeLoadPromise = import('./glassRuntime.js')
      .then((mod) => {
        cachedRuntimeModule = mod;
        return mod;
      })
      .catch(() => {
        runtimeLoadPromise = null;
        return null;
      });
  }
  return runtimeLoadPromise;
}

/**
 * Lazily loads the WebGL2 `vendor-glass` runtime ONLY on clients that support WebGL2
 * and do not request reduced motion. Returns `null` on SSR, unsupported WebViews,
 * reduced motion, or while the async chunk is loading so callers render identical CSS glass.
 */
export function useGlassRuntime(): {
  runtime: GlassRuntimeModule | null;
  capability: GlassCapabilityState;
} {
  const capability = useGlassCapability();
  const [runtime, setRuntime] = useState<GlassRuntimeModule | null>(() =>
    capability.enabled ? cachedRuntimeModule : null
  );

  useEffect(() => {
    if (!capability.enabled) {
      setRuntime(null);
      return;
    }

    if (cachedRuntimeModule) {
      setRuntime(cachedRuntimeModule);
      return;
    }

    let cancelled = false;
    const triggerLoad = () => {
      if (cancelled) return;
      void loadGlassRuntime().then((mod) => {
        if (!cancelled && mod) {
          setRuntime(mod);
        }
      });
    };

    // Defer loading the 339 KiB `vendor-glass` chunk until browser idle after first paint
    // so initial Mini App startup stays crisp while CSS Liquid Glass covers first render seamlessly.
    const win =
      typeof window !== 'undefined'
        ? (window as Window & {
            requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
            cancelIdleCallback?: (id: number) => void;
          })
        : null;

    if (win && typeof win.requestIdleCallback === 'function') {
      const idleId = win.requestIdleCallback(triggerLoad, { timeout: 1500 });
      return () => {
        cancelled = true;
        win.cancelIdleCallback?.(idleId);
      };
    }

    const timer = typeof window !== 'undefined' ? window.setTimeout(triggerLoad, 250) : undefined;
    return () => {
      cancelled = true;
      if (timer !== undefined && typeof window !== 'undefined') {
        window.clearTimeout(timer);
      }
    };
  }, [capability.enabled]);

  return { runtime: capability.enabled ? runtime : null, capability };
}
