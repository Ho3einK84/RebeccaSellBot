import { useEffect, useRef, useState } from 'react';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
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
 * travelling between 40px tabs and crisp CSS fallback. Automatically disables `GlassLens`
 * touch capture if items overflow horizontally so trackpad/touch scroll stays unobstructed.
 */
export function DesktopNav<T extends string>({
  items,
  activeId,
  onSelect,
  ariaLabel,
  badgeTone = 'brand',
}: DesktopNavProps<T>) {
  const { locale } = useLanguage();
  const { formatNumber } = useFormatters();
  const { triggerHaptic } = useHaptic();
  const scrollRef = useRef<HTMLElement>(null);
  const [isOverflowing, setIsOverflowing] = useState(false);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      setIsOverflowing(el.scrollWidth - el.clientWidth > 2);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => ro.disconnect();
  }, [items.length, locale]);

  return (
    <div className="hidden md:flex md:flex-col">
      <nav
        ref={scrollRef}
        aria-label={ariaLabel}
        className={`overflow-x-auto no-scrollbar overscroll-x-contain touch-pan-x ${
          isOverflowing ? '' : 'py-2 -my-2'
        }`}
      >
        <div
          role="tablist"
          aria-label={ariaLabel}
          data-glass-host=""
          className="relative isolate flex items-center gap-1 rounded-full border border-line rs-glass-chrome p-1.5 min-w-full w-max"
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
                aria-current={active ? 'page' : undefined}
                onClick={() => {
                  if (!active) {
                    triggerHaptic('selection');
                    onSelect(item.id);
                  }
                }}
                className={`group relative inline-flex h-10 shrink-0 items-center gap-2 px-4 text-[13px] whitespace-nowrap rounded-full rs-focus cursor-pointer select-none transition-colors duration-200 [[data-glass-moving]_&]:transition-none ${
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
                  className={`relative z-20 w-4 h-4 shrink-0 transition-colors duration-200 ${
                    active
                      ? 'text-brand-fg [[data-glass-traveling]_&]:text-ink-soft'
                      : 'text-ink-muted group-hover:text-ink-soft'
                  }`}
                />
                <span className="relative z-20">{item.label}</span>
                {countStr !== null ? (
                  <span
                    className={`relative z-20 tnum inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold ${badgeClass}`}
                  >
                    {countStr}
                  </span>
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
