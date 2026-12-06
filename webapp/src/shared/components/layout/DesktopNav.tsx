import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import type { BottomNavItem } from './BottomNav.js';

interface DesktopNavProps<T extends string> {
  items: BottomNavItem<T>[];
  activeId: T;
  onSelect: (id: T) => void;
  ariaLabel: string;
  badgeTone?: 'brand' | 'warn' | 'danger';
}

/**
 * Floating Apple Liquid Glass pill rail on `md+` screens with luminous active lens pill
 * and unified badge styling.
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

  return (
    <nav
      aria-label={ariaLabel}
      className="hidden md:flex items-center gap-1 rounded-card border border-line rs-glass-chrome p-1.5 overflow-x-auto no-scrollbar"
    >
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
            aria-current={active ? 'page' : undefined}
            onClick={() => onSelect(item.id)}
            className={`group relative inline-flex h-10 items-center gap-2 px-3.5 text-[13px] whitespace-nowrap rounded-tile border rs-focus press cursor-pointer transition-all duration-200 ${
              active
                ? 'font-semibold text-brand-fg bg-brand-soft border-brand/25 rs-glass-lens'
                : 'font-medium text-ink-soft border-transparent hover:text-ink hover:bg-surface-2/75'
            }`}
          >
            <Icon
              className={`w-4 h-4 shrink-0 transition-colors duration-200 ${
                active ? 'text-brand-fg' : 'text-ink-muted group-hover:text-ink-soft'
              }`}
            />
            <span>{item.label}</span>
            {countStr !== null ? (
              <span
                className={`tnum inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold ${badgeClass}`}
              >
                {countStr}
              </span>
            ) : item.dot ? (
              <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotBg}`} aria-hidden="true" />
            ) : null}
          </button>
        );
      })}
    </nav>
  );
}
