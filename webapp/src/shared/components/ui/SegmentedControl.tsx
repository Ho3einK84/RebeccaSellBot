import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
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

const INITIAL_SCROLL_EDGES: ScrollEdgesState = {
  overflowing: false,
  canScrollLeft: false,
  canScrollRight: false,
};

/**
 * Unified Hybrid Liquid Glass segmented switcher shared across Admin and User Portal views.
 * Uses verbatim WebGL2 `GlassLens` for spring-physics travelling selection when all options fit
 * within the viewport. Whenever options overflow horizontally (e.g. 4-5 filters on mobile),
 * automatically disables `GlassLens` (which otherwise sets `touch-action: pan-y` and intercepts
 * horizontal drags) so native touch scrolling, subtle edge fades, and active-tab auto-centering
 * work smoothly in both RTL and LTR.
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
  const itemRole = role === 'tablist' ? 'tab' : 'radio';

  const scrollRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState<ScrollEdgesState>(INITIAL_SCROLL_EDGES);

  const measureEdges = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    if (maxScroll <= 2) {
      setEdges((prev) => (prev.overflowing ? INITIAL_SCROLL_EDGES : prev));
      return;
    }

    const isRtl =
      typeof getComputedStyle === 'function' && getComputedStyle(el).direction === 'rtl';
    let canScrollLeft: boolean;
    let canScrollRight: boolean;

    if (!isRtl || el.scrollLeft > 0) {
      canScrollLeft = el.scrollLeft > 2;
      canScrollRight = el.scrollLeft < maxScroll - 2;
    } else {
      // Standard negative RTL scrollLeft: 0 at right (start) edge -> -maxScroll at left (end) edge
      canScrollRight = el.scrollLeft < -2;
      canScrollLeft = Math.abs(el.scrollLeft) < maxScroll - 2;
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
    const el = scrollRef.current;
    const track = trackRef.current;
    if (!el) return;

    measureEdges();
    const rafId =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(measureEdges) : 0;

    if (typeof ResizeObserver === 'undefined') {
      return () => {
        if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      };
    }

    const ro = new ResizeObserver(measureEdges);
    ro.observe(el);
    if (track) ro.observe(track);

    return () => {
      ro.disconnect();
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    };
  }, [measureEdges, optionsKey]);

  // Smoothly scroll the active option into view horizontally ONLY when overflowing
  useEffect(() => {
    if (!edges.overflowing) return;
    const scrollEl = scrollRef.current;
    const trackEl = trackRef.current;
    if (!scrollEl || !trackEl || typeof scrollEl.scrollBy !== 'function') return;
    const activeBtn = trackEl.querySelector<HTMLElement>('[data-seg-active="true"]');
    if (!activeBtn) return;

    const scrollBox = scrollEl.getBoundingClientRect();
    const btnBox = activeBtn.getBoundingClientRect();
    if (scrollBox.width < 1 || btnBox.width < 1) return;

    const pad = 16;
    if (btnBox.left < scrollBox.left + pad || btnBox.right > scrollBox.right - pad) {
      const delta = btnBox.left + btnBox.width / 2 - (scrollBox.left + scrollBox.width / 2);
      scrollEl.scrollBy({ left: delta, behavior: 'smooth' });
    }
  }, [value, edges.overflowing]);

  const scrollMask =
    edges.overflowing && (edges.canScrollLeft || edges.canScrollRight)
      ? edges.canScrollLeft && edges.canScrollRight
        ? 'linear-gradient(to right, transparent 0, black 20px, black calc(100% - 20px), transparent 100%)'
        : edges.canScrollLeft
          ? 'linear-gradient(to right, transparent 0, black 20px, black 100%)'
          : 'linear-gradient(to right, black 0, black calc(100% - 20px), transparent 100%)'
      : undefined;

  return (
    <div
      className={`${fullWidth ? 'flex flex-col' : 'inline-flex flex-col max-w-full'} ${className}`}
    >
      <div
        ref={scrollRef}
        onScroll={measureEdges}
        data-seg-overflow={edges.overflowing ? 'true' : 'false'}
        style={scrollMask ? { maskImage: scrollMask, WebkitMaskImage: scrollMask } : undefined}
        className={`overflow-x-auto no-scrollbar overscroll-x-contain touch-pan-x ${
          edges.overflowing ? '' : 'py-1.5 -my-1.5'
        }`}
      >
        <div
          ref={trackRef}
          role={role}
          aria-label={ariaLabel}
          data-glass-host=""
          className={`relative isolate p-1 rounded-full bg-surface-2/90 border border-line shadow-[var(--shadow-inset-track)] flex items-center gap-1 ${
            fullWidth ? 'min-w-full w-max' : 'inline-flex w-max'
          }`}
        >
          <LiquidGlassLens value={value} disabled={edges.overflowing} />

          {options.map((opt) => {
            const Icon = opt.icon;
            const active = opt.id === value;
            const tone = opt.tone ?? 'default';

            return (
              <button
                key={opt.id}
                type="button"
                role={itemRole}
                data-seg-active={active ? 'true' : undefined}
                aria-selected={role === 'tablist' ? active : undefined}
                aria-checked={role === 'group' ? active : undefined}
                aria-pressed={role === 'group' ? active : undefined}
                onClick={() => {
                  if (!active) {
                    triggerHaptic('selection');
                    onChange(opt.id);
                  }
                }}
                className={`relative ${
                  fullWidth ? 'flex-1 min-w-max' : 'shrink-0'
                } h-8 px-3.5 rounded-full text-xs cursor-pointer inline-flex items-center justify-center gap-1.5 whitespace-nowrap select-none transition-colors duration-200 [[data-glass-moving]_&]:transition-none rs-focus ${
                  active
                    ? `${activeTextToneClasses[tone]} [[data-glass-traveling]_&]:text-ink-soft`
                    : 'text-ink-soft hover:text-ink font-medium'
                }`}
              >
                {active ? (
                  <span
                    aria-hidden="true"
                    data-glass-highlight=""
                    className={`pointer-events-none absolute inset-0 rounded-full [[data-glass-moving]_&]:opacity-0 ${
                      edges.overflowing ? overflowHighlightClasses[tone] : 'bg-[var(--rs-seg-pill)]'
                    }`}
                  />
                ) : null}

                {Icon ? <Icon className="relative z-20 w-3.5 h-3.5 shrink-0" /> : null}
                <span className="relative z-20 truncate">{opt.label}</span>
                {opt.count !== undefined && opt.count !== null ? (
                  <span
                    className={`relative z-20 tnum inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1.5 text-[10px] font-semibold leading-none shrink-0 ${
                      active ? activeBadgeToneClasses[tone] : 'bg-surface-3 text-ink-muted'
                    }`}
                  >
                    {opt.count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
