import React from 'react';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { formatGlassLensLabel, useGlassRuntime } from '@/shared/components/ui/glassCapability.js';
import { LiquidGlassLens } from '@/shared/components/ui/GlassPrimitives.js';

export interface BottomNavItem<T extends string> {
  id: T;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  /** Numeric badge (e.g. pending receipts or service count). */
  count?: number;
  /** Optional per-item numeric badge accent colour override. */
  badgeTone?: 'brand' | 'warn' | 'danger';
  /** Dot badge for quiet attention state without a count. */
  dot?: boolean;
  /** Optional dot colour tone. */
  dotTone?: 'ok' | 'warn' | 'danger';
}

interface BottomNavProps<T extends string> {
  items: BottomNavItem<T>[];
  activeId: T;
  onSelect: (id: T) => void;
  ariaLabel: string;
  /** Optional accent colour override kept subtle for unread counts. */
  badgeTone?: 'brand' | 'warn' | 'danger';
  className?: string;
}

/**
 * Shared floating Hybrid Liquid Glass bottom dock (`< md`) with sculpted capsule
 * translucency, WebGL2 spring-physics `GlassLens` travelling across active tabs
 * (falling back cleanly to CSS Liquid Glass without WebGL2 or under reduced motion),
 * and full Telegram safe-area support.
 */
export function BottomNav<T extends string>({
  items,
  activeId,
  onSelect,
  ariaLabel,
  badgeTone = 'brand',
  className = '',
}: BottomNavProps<T>) {
  const { locale, isRtl } = useLanguage();
  const { formatNumber } = useFormatters();
  const { triggerHaptic } = useHaptic();
  const { runtime } = useGlassRuntime();
  const isDense = items.length >= 6;
  const lensActive = Boolean(runtime);
  const lensRtlActive = lensActive && isRtl;

  return (
    <nav
      aria-label={ariaLabel}
      className={`rs-bottom-nav fixed inset-x-0 bottom-0 z-40 md:hidden pointer-events-none px-3 safe-bottom-pad ${className}`}
    >
      <div
        role="tablist"
        aria-label={ariaLabel}
        data-glass-host=""
        className="relative isolate pointer-events-auto mx-auto grid h-[62px] max-w-md grid-flow-col auto-cols-fr items-stretch rounded-[28px] px-1.5 rs-glass-dock"
      >
        <LiquidGlassLens value={activeId} />

        {items.map((item) => {
          const Icon = item.icon;
          const active = item.id === activeId;
          const itemTone = item.badgeTone ?? badgeTone;
          const badgeBg =
            itemTone === 'danger'
              ? 'bg-danger text-danger-ink'
              : itemTone === 'warn'
                ? 'bg-warn text-warn-ink'
                : 'bg-brand text-brand-ink';
          const dotBg =
            item.dotTone === 'ok' ? 'bg-ok' : item.dotTone === 'danger' ? 'bg-danger' : 'bg-warn';
          const countStr =
            item.count !== undefined && item.count > 0
              ? item.count > 99
                ? locale === 'fa'
                  ? '۹۹+'
                  : '99+'
                : formatNumber(item.count)
              : null;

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
              className={`relative my-1 flex flex-col items-center justify-center gap-0.5 min-w-0 min-h-11 rounded-[22px] px-0.5 rs-focus cursor-pointer select-none ${
                lensActive
                  ? 'transition-none'
                  : 'transition-colors duration-200 [[data-glass-moving]_&]:transition-none'
              } ${
                active
                  ? 'text-brand-fg [[data-glass-traveling]_&]:text-ink-soft/80'
                  : 'text-ink-soft/80 hover:text-ink'
              }`}
            >
              {active ? (
                <span
                  aria-hidden="true"
                  data-glass-highlight=""
                  className="pointer-events-none absolute inset-0 rounded-[22px] bg-[var(--rs-nav-pill)] [[data-glass-moving]_&]:opacity-0"
                />
              ) : null}

              <span
                className={`relative z-20 flex h-6 ${isDense ? 'w-10' : 'w-11'} items-center justify-center`}
              >
                <Icon
                  className={`relative w-[19px] h-[19px] transition-transform duration-200 ease-[var(--ease-spring)] ${
                    active ? 'scale-105 stroke-[2.25]' : 'stroke-[1.75]'
                  }`}
                />

                {countStr !== null ? (
                  <bdi
                    dir="ltr"
                    className={`tnum absolute -top-1 end-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-bold leading-none ring-2 ring-surface/90 ${badgeBg}`}
                  >
                    {countStr}
                  </bdi>
                ) : item.dot ? (
                  <span
                    className={`absolute top-0 end-1.5 w-2 h-2 rounded-full ring-2 ring-surface/90 ${dotBg}`}
                    aria-hidden="true"
                  />
                ) : null}
              </span>

              <span
                className={`relative z-20 truncate max-w-full ${
                  isDense ? 'text-[10px] sm:text-[11px]' : 'text-[10.5px] sm:text-[11px]'
                } leading-tight ${active ? 'font-semibold' : 'font-medium'}`}
              >
                {formatGlassLensLabel(item.label, lensRtlActive)}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
