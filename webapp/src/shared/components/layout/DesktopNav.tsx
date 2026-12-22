import { useCallback, useEffect, useRef, useState } from 'react';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { formatGlassLensLabel, useGlassRuntime } from '@/shared/components/ui/glassCapability.js';
import { LiquidGlassLens } from '@/shared/components/ui/GlassPrimitives.js';
import type { BottomNavItem } from './BottomNav.js';

interface DesktopNavProps<T extends string> {
  items: BottomNavItem<T>[];
  activeId: T;
  onSelect: (id: T) => void;
  ariaLabel: string;
  badgeTone?: 'brand' | 'warn' | 'danger';
}

/**
 * Floating Hybrid Liquid Glass pill rail on `md+` screens with WebGL2 spring `GlassLens`
 * travelling between 40px tabs and crisp CSS fallback. Keeps `overflow-visible` whenever
 * tabs fit so the lens refraction/shadow never clips or self-poisons `scrollWidth`, and
 * falls back cleanly to horizontal scroll if tabs ever exceed container width.
 */
export function DesktopNav<T extends string>({
  items,
  activeId,
  onSelect,
  ariaLabel,
  badgeTone = 'brand',
}: DesktopNavProps<T>) {
  const { locale, isRtl } = useLanguage();
  const { formatNumber } = useFormatters();
  const { triggerHaptic } = useHaptic();
  const { runtime } = useGlassRuntime();
  const scrollRef = useRef<HTMLElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [isOverflowing, setIsOverflowing] = useState(false);

  const measure = useCallback(() => {
    const scrollEl = scrollRef.current;
    const trackEl = trackRef.current;
    if (!scrollEl || !trackEl) return;
    const scrollW = scrollEl.getBoundingClientRect().width;
    const trackW = trackEl.getBoundingClientRect().width;
    if (scrollW < 1 || trackW < 1) return;
    setIsOverflowing(trackW - scrollW > 1.5);
  }, []);

  const itemsKey = items.map((item) => `${item.id}:${item.label}:${item.count ?? ''}`).join('|');

  useEffect(() => {
    const scrollEl = scrollRef.current;
    const trackEl = trackRef.current;
    if (!scrollEl) return;
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(scrollEl);
    if (trackEl) ro.observe(trackEl);
    return () => ro.disconnect();
  }, [measure, itemsKey, locale]);

  const lensActive = Boolean(runtime) && !isOverflowing;
  const lensRtlActive = lensActive && isRtl;

  return (
    <div className="hidden md:flex md:flex-col min-w-0 max-w-full">
      <nav
        ref={scrollRef}
        aria-label={ariaLabel}
        className={`min-w-0 max-w-full ${
          isOverflowing
            ? 'overflow-x-auto no-scrollbar overscroll-x-contain touch-pan-x'
            : 'overflow-visible'
        }`}
      >
        <div
          ref={trackRef}
          role="tablist"
          aria-label={ariaLabel}
          data-glass-host=""
          className="relative isolate flex items-center gap-1 rounded-full border border-line rs-glass-chrome p-1.5 min-w-full w-max shrink-0"
        >
          <LiquidGlassLens value={activeId} disabled={isOverflowing} />

          {items.map((item) => {
            const Icon = item.icon;
            const active = item.id === activeId;
            const countStr =
              item.count !== undefined && item.count > 0
                ? item.count > 99
                  ? locale === 'fa'
                    ? '۹۹+'
                    : '99+'
                  : formatNumber(item.count)
                : null;

            const itemTone = item.badgeTone ?? badgeTone;
            const badgeClass =
              itemTone === 'danger'
                ? 'bg-danger-soft text-danger-fg border border-danger/25'
                : itemTone === 'warn'
                  ? 'bg-warn-soft text-warn-fg border border-warn/30'
                  : active
                    ? 'bg-brand-soft text-brand-fg border border-brand/25'
                    : 'bg-surface-2/80 text-ink-soft border border-line';
            const dotBg =
              item.dotTone === 'ok' ? 'bg-ok' : item.dotTone === 'danger' ? 'bg-danger' : 'bg-warn';

            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  if (!active) {
                    triggerHaptic('selection');
                    onSelect(item.id);
                  }
                }}
                className={`group relative inline-flex h-10 shrink-0 items-center gap-2 px-4 text-[13px] whitespace-nowrap rounded-full rs-focus cursor-pointer select-none ${
                  lensActive
                    ? 'transition-none'
                    : 'transition-colors duration-200 [[data-glass-moving]_&]:transition-none'
                } ${
                  active
                    ? 'font-semibold text-brand-fg [[data-glass-traveling]_&]:text-ink-soft'
                    : 'font-medium text-ink-soft hover:text-ink'
                }`}
              >
                {active ? (
                  <span
                    aria-hidden="true"
                    data-glass-highlight=""
                    className="pointer-events-none absolute inset-0 rounded-full bg-[var(--rs-nav-pill)] [[data-glass-moving]_&]:opacity-0"
                  />
                ) : null}

                <Icon
                  className={`relative z-20 w-4 h-4 shrink-0 ${
                    lensActive ? 'transition-none' : 'transition-colors duration-200'
                  } ${
                    active
                      ? 'text-brand-fg [[data-glass-traveling]_&]:text-ink-soft'
                      : 'text-ink-muted group-hover:text-ink-soft'
                  }`}
                />
                <span className="relative z-20">
                  {formatGlassLensLabel(item.label, lensRtlActive)}
                </span>
                {countStr !== null ? (
                  <bdi
                    dir="ltr"
                    className={`relative z-20 tnum inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold ${badgeClass}`}
                  >
                    {countStr}
                  </bdi>
                ) : item.dot ? (
                  <span
                    className={`relative z-20 w-1.5 h-1.5 rounded-full shrink-0 ${dotBg}`}
                    aria-hidden="true"
                  />
                ) : null}
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
