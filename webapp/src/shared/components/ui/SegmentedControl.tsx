import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import {
  detectReducedMotion,
  formatGlassLensLabel,
  useGlassRuntime,
} from '@/shared/components/ui/glassCapability.js';
import { LiquidGlassLens } from '@/shared/components/ui/GlassPrimitives.js';

export type SegmentedTone = 'default' | 'brand' | 'ok' | 'warn' | 'danger';

export interface SegmentedOption<T extends string> {
  id: T;
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
  count?: string | number | null;
  tone?: SegmentedTone;
}

interface SegmentedControlProps<T extends string> {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (id: T) => void;
  ariaLabel?: string;
  role?: 'tablist' | 'group';
  fullWidth?: boolean;
  className?: string;
}

const overflowHighlightClasses: Record<SegmentedTone, string> = {
  default: 'bg-[var(--rs-seg-pill)] border border-line-strong shadow-[var(--shadow-xs)]',
  brand: 'bg-[var(--rs-seg-pill)] border border-brand/30 shadow-[var(--shadow-xs)]',
  ok: 'bg-[var(--rs-seg-pill)] border border-ok/30 shadow-[var(--shadow-xs)]',
  warn: 'bg-[var(--rs-seg-pill)] border border-warn/35 shadow-[var(--shadow-xs)]',
  danger: 'bg-[var(--rs-seg-pill)] border border-danger/30 shadow-[var(--shadow-xs)]',
};

const activeTextToneClasses: Record<SegmentedTone, string> = {
  default: 'text-ink font-semibold',
  brand: 'text-brand-fg font-semibold',
  ok: 'text-ok-fg font-semibold',
  warn: 'text-warn-fg font-semibold',
  danger: 'text-danger-fg font-semibold',
};

const activeBadgeToneClasses: Record<SegmentedTone, string> = {
  default: 'bg-brand-soft text-brand-fg',
  brand: 'bg-brand-soft text-brand-fg',
  ok: 'bg-ok-soft text-ok-fg',
  warn: 'bg-warn text-warn-ink',
  danger: 'bg-danger-soft text-danger-fg',
};

interface ScrollEdgesState {
  overflowing: boolean;
  canScrollLeft: boolean;
  canScrollRight: boolean;
}

interface OverflowPillGeometry {
  left: number;
  width: number;
  animate: boolean;
}

const INITIAL_SCROLL_EDGES: ScrollEdgesState = {
  overflowing: false,
  canScrollLeft: false,
  canScrollRight: false,
};

/**
 * Unified Hybrid Liquid Glass segmented switcher shared across Admin and User Portal views.
 * - Non-overflowing bars (`trackWidth <= viewportWidth`): keeps `overflow-visible` so the
 *   verbatim WebGL2 `GlassLens` swells and casts its refraction rim/shadow without rectangular
 *   clipping or `<canvas>` `scrollWidth` self-poisoning, and embeds RTL labels in RLE so
 *   mixed Persian+digit labels (`۷ روز`, `۹۰ روز`, `Orphanها`) never flip on the lens canvas.
 * - Overflowing bars (4-5 options on mobile): switches cleanly to `overflow-x-auto` with
 *   `GlassLens` disabled, smooth spring-sliding CSS highlight pill, directional edge fades,
 *   and auto-centering on active tab selection in both RTL and LTR.
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  role = 'tablist',
  fullWidth = true,
  className = '',
}: SegmentedControlProps<T>) {
  const { triggerHaptic } = useHaptic();
  const { isRtl } = useLanguage();
  const { runtime } = useGlassRuntime();
  const containerRole = role === 'tablist' ? 'tablist' : 'radiogroup';
  const itemRole = role === 'tablist' ? 'tab' : 'radio';

  const scrollRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const didInitialCenterRef = useRef(false);
  const prevValueRef = useRef<T>(value);

  const [edges, setEdges] = useState<ScrollEdgesState>(INITIAL_SCROLL_EDGES);
  const [overflowPill, setOverflowPill] = useState<OverflowPillGeometry | null>(null);

  const syncOverflowPill = useCallback((animate: boolean) => {
    const trackEl = trackRef.current;
    if (!trackEl) return;
    const activeBtn = trackEl.querySelector<HTMLElement>('[data-seg-active="true"]');
    if (!activeBtn || activeBtn.offsetWidth < 1) return;
    const nextLeft = activeBtn.offsetLeft;
    const nextWidth = activeBtn.offsetWidth;
    setOverflowPill((prev) =>
      prev &&
      Math.abs(prev.left - nextLeft) < 0.5 &&
      Math.abs(prev.width - nextWidth) < 0.5 &&
      prev.animate === animate
        ? prev
        : { left: nextLeft, width: nextWidth, animate }
    );
  }, []);

  const measureEdges = useCallback(() => {
    const scrollEl = scrollRef.current;
    const trackEl = trackRef.current;
    if (!scrollEl || !trackEl) return;

    const scrollW = scrollEl.getBoundingClientRect().width;
    const trackW = trackEl.getBoundingClientRect().width;
    if (scrollW < 1 || trackW < 1) return;

    // Compare border-boxes directly (immune to GlassLens's absolute `-16px/+32px` <canvas>)
    const maxScroll = trackW - scrollW;
    if (maxScroll <= 1.5) {
      setEdges((prev) => (prev.overflowing ? INITIAL_SCROLL_EDGES : prev));
      return;
    }

    const rtl =
      typeof getComputedStyle === 'function' && getComputedStyle(scrollEl).direction === 'rtl';
    let canScrollLeft: boolean;
    let canScrollRight: boolean;

    if (!rtl) {
      canScrollLeft = scrollEl.scrollLeft > 2;
      canScrollRight = scrollEl.scrollLeft < maxScroll - 2;
    } else {
      // Negative RTL scrollLeft: 0 at physical right (start) -> -maxScroll at physical left (end)
      canScrollRight = scrollEl.scrollLeft < -2;
      canScrollLeft = -scrollEl.scrollLeft < maxScroll - 2;
    }

    setEdges((prev) =>
      prev.overflowing === true &&
      prev.canScrollLeft === canScrollLeft &&
      prev.canScrollRight === canScrollRight
        ? prev
        : { overflowing: true, canScrollLeft, canScrollRight }
    );
  }, []);

  const optionsKey = options.map((o) => `${o.id}:${o.label}:${o.count ?? ''}`).join('|');

  useEffect(() => {
    const scrollEl = scrollRef.current;
    const trackEl = trackRef.current;
    if (!scrollEl) return;

    const handleMeasure = () => {
      measureEdges();
      if (trackEl && scrollEl) {
        const isOver =
          trackEl.getBoundingClientRect().width - scrollEl.getBoundingClientRect().width > 1.5;
        if (isOver) {
          syncOverflowPill(false);
        }
      }
    };

    handleMeasure();
    const rafId =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(handleMeasure) : 0;

    if (typeof ResizeObserver === 'undefined') {
      return () => {
        if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      };
    }

    const ro = new ResizeObserver(handleMeasure);
    ro.observe(scrollEl);
    if (trackEl) ro.observe(trackEl);

    return () => {
      ro.disconnect();
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    };
  }, [measureEdges, syncOverflowPill, optionsKey, fullWidth]);

  // Manage smooth CSS pill travel & active-tab horizontal auto-centering when overflowing
  useEffect(() => {
    if (!edges.overflowing) {
      didInitialCenterRef.current = false;
      prevValueRef.current = value;
      setOverflowPill((prev) => (prev === null ? prev : null));
      return;
    }

    const valueChanged = prevValueRef.current !== value;
    prevValueRef.current = value;
    syncOverflowPill(valueChanged && didInitialCenterRef.current);

    const scrollEl = scrollRef.current;
    const trackEl = trackRef.current;
    if (!scrollEl || !trackEl || typeof scrollEl.scrollBy !== 'function') {
      didInitialCenterRef.current = true;
      return;
    }
    const activeBtn = trackEl.querySelector<HTMLElement>('[data-seg-active="true"]');
    if (!activeBtn) {
      didInitialCenterRef.current = true;
      return;
    }

    const scrollBox = scrollEl.getBoundingClientRect();
    const trackBox = trackEl.getBoundingClientRect();
    const btnBox = activeBtn.getBoundingClientRect();
    const maxScroll = trackBox.width - scrollBox.width;

    if (scrollBox.width >= 1 && btnBox.width >= 1 && maxScroll > 1.5) {
      const rtl =
        typeof getComputedStyle === 'function' && getComputedStyle(scrollEl).direction === 'rtl';
      const canLeft = rtl ? -scrollEl.scrollLeft < maxScroll - 2 : scrollEl.scrollLeft > 2;
      const canRight = rtl ? scrollEl.scrollLeft < -2 : scrollEl.scrollLeft < maxScroll - 2;
      const delta = btnBox.left + btnBox.width / 2 - (scrollBox.left + scrollBox.width / 2);

      if ((delta < -4 && canLeft) || (delta > 4 && canRight)) {
        const prefersReduced = detectReducedMotion();
        scrollEl.scrollBy({
          left: delta,
          behavior: didInitialCenterRef.current && !prefersReduced ? 'smooth' : 'auto',
        });
      }
    }

    didInitialCenterRef.current = true;
  }, [value, edges.overflowing, optionsKey, syncOverflowPill]);

  const scrollMask =
    edges.overflowing && (edges.canScrollLeft || edges.canScrollRight)
      ? edges.canScrollLeft && edges.canScrollRight
        ? 'linear-gradient(to right, transparent 0, black 20px, black calc(100% - 20px), transparent 100%)'
        : edges.canScrollLeft
          ? 'linear-gradient(to right, transparent 0, black 20px, black 100%)'
          : 'linear-gradient(to right, black 0, black calc(100% - 20px), transparent 100%)'
      : undefined;

  const activeOption = options.find((o) => o.id === value);
  const activeTone: SegmentedTone = activeOption?.tone ?? 'default';
  const lensActive = Boolean(runtime) && !edges.overflowing;
  const lensRtlActive = lensActive && isRtl;

  return (
    <div
      className={`${
        fullWidth ? 'flex flex-col w-full' : 'inline-flex flex-col'
      } min-w-0 max-w-full ${className}`}
    >
      <div
        ref={scrollRef}
        onScroll={edges.overflowing ? measureEdges : undefined}
        data-seg-overflow={edges.overflowing ? 'true' : 'false'}
        style={scrollMask ? { maskImage: scrollMask, WebkitMaskImage: scrollMask } : undefined}
        className={`min-w-0 max-w-full ${
          edges.overflowing
            ? 'overflow-x-auto no-scrollbar overscroll-x-contain touch-pan-x'
            : 'overflow-visible'
        }`}
      >
        <div
          ref={trackRef}
          role={containerRole}
          aria-label={ariaLabel}
          data-glass-host=""
          className={`relative isolate p-1 rounded-full bg-surface-2/90 border border-line shadow-[var(--shadow-inset-track)] flex items-center gap-1 shrink-0 w-max ${
            fullWidth ? 'min-w-full' : ''
          }`}
        >
          <LiquidGlassLens value={value} disabled={edges.overflowing} />

          {edges.overflowing && overflowPill ? (
            <span
              aria-hidden="true"
              style={{
                left: 0,
                width: `${overflowPill.width}px`,
                transform: `translate3d(${overflowPill.left}px, 0, 0)`,
              }}
              className={`pointer-events-none absolute top-1 bottom-1 rounded-full ${
                overflowHighlightClasses[activeTone]
              } ${
                overflowPill.animate
                  ? 'transition-[transform,width,border-color] duration-250 ease-[var(--ease-spring)] motion-reduce:transition-none'
                  : ''
              }`}
            />
          ) : null}

          {options.map((opt, idx) => {
            const Icon = opt.icon;
            const active = opt.id === value;
            const tone = opt.tone ?? 'default';

            const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
              if (options.length < 2) return;
              let nextIdx = -1;
              if (e.key === 'ArrowRight') {
                nextIdx = isRtl
                  ? (idx - 1 + options.length) % options.length
                  : (idx + 1) % options.length;
              } else if (e.key === 'ArrowLeft') {
                nextIdx = isRtl
                  ? (idx + 1) % options.length
                  : (idx - 1 + options.length) % options.length;
              } else if (e.key === 'Home') {
                nextIdx = 0;
              } else if (e.key === 'End') {
                nextIdx = options.length - 1;
              }
              if (nextIdx >= 0 && nextIdx !== idx) {
                e.preventDefault();
                const targetOpt = options[nextIdx]!;
                triggerHaptic('selection');
                onChange(targetOpt.id);
                const buttons = trackRef.current?.querySelectorAll<HTMLButtonElement>(
                  'button[role="tab"], button[role="radio"]'
                );
                buttons?.[nextIdx]?.focus();
              }
            };

            return (
              <button
                key={opt.id}
                type="button"
                role={itemRole}
                tabIndex={active ? 0 : -1}
                data-seg-active={active ? 'true' : undefined}
                aria-selected={role === 'tablist' ? active : undefined}
                aria-checked={role === 'group' ? active : undefined}
                onKeyDown={handleKeyDown}
                onClick={() => {
                  if (!active) {
                    triggerHaptic('selection');
                    onChange(opt.id);
                  }
                }}
                className={`relative ${
                  fullWidth ? 'flex-1 min-w-max' : 'shrink-0'
                } h-9 sm:h-8 px-3.5 rounded-full text-xs cursor-pointer inline-flex items-center justify-center gap-1.5 whitespace-nowrap select-none ${
                  lensActive
                    ? 'transition-none'
                    : 'transition-colors duration-200 [[data-glass-moving]_&]:transition-none'
                } rs-focus ${
                  active
                    ? `${activeTextToneClasses[tone]} [[data-glass-traveling]_&]:text-ink-soft`
                    : 'text-ink-soft hover:text-ink font-medium'
                }`}
              >
                {active && (!edges.overflowing || !overflowPill) ? (
                  <span
                    aria-hidden="true"
                    data-glass-highlight=""
                    className={`pointer-events-none absolute inset-0 rounded-full [[data-glass-moving]_&]:opacity-0 ${
                      edges.overflowing
                        ? overflowHighlightClasses[tone]
                        : 'bg-[var(--rs-seg-pill)] shadow-[var(--shadow-xs)]'
                    }`}
                  />
                ) : null}

                {Icon ? <Icon className="relative z-20 w-3.5 h-3.5 shrink-0" /> : null}
                <span className="relative z-20 truncate">
                  {formatGlassLensLabel(opt.label, lensRtlActive)}
                </span>
                {opt.count !== undefined && opt.count !== null ? (
                  <bdi
                    dir={
                      typeof opt.count === 'string' &&
                      /[\u0621-\u064A\u067E\u0686\u0698\u06A9\u06AF\u06CC]/u.test(opt.count)
                        ? 'rtl'
                        : 'ltr'
                    }
                    className={`relative z-20 tnum inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1.5 text-[10px] font-semibold leading-none shrink-0 ${
                      active ? activeBadgeToneClasses[tone] : 'bg-surface-3 text-ink-muted'
                    }`}
                  >
                    {opt.count}
                  </bdi>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
