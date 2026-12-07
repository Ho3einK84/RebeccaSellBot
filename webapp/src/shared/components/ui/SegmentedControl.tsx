import React from 'react';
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

const activeHighlightClasses: Record<SegmentedTone, string> = {
  default: 'bg-surface dark:bg-surface-3 border-line-strong shadow-[var(--shadow-xs)]',
  brand: 'bg-surface dark:bg-surface-3 border-brand/30 shadow-[var(--shadow-xs)]',
  ok: 'bg-surface dark:bg-surface-3 border-ok/30 shadow-[var(--shadow-xs)]',
  warn: 'bg-surface dark:bg-surface-3 border-warn/35 shadow-[var(--shadow-xs)]',
  danger: 'bg-surface dark:bg-surface-3 border-danger/30 shadow-[var(--shadow-xs)]',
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

/**
 * Unified Hybrid Liquid Glass segmented switcher shared across Admin and User Portal views.
 * Uses verbatim WebGL2 `GlassLens` for spring-physics travelling selection across both RTL and LTR,
 * with generous vertical scroll headroom so the magnified lens never clips, and zero-shift CSS fallback.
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

  return (
    <div
      className={`overflow-x-auto no-scrollbar overscroll-x-contain touch-pan-x py-1.5 -my-1.5 ${className}`}
    >
      <div
        role={role}
        aria-label={ariaLabel}
        data-glass-host=""
        className={`relative isolate p-1 rounded-full bg-surface-2/80 border border-line shadow-[var(--shadow-inset-track)] flex items-center gap-1 ${
          fullWidth ? 'min-w-full w-max' : 'inline-flex w-max'
        }`}
      >
        <LiquidGlassLens value={value} />

        {options.map((opt) => {
          const Icon = opt.icon;
          const active = opt.id === value;
          const tone = opt.tone ?? 'default';

          return (
            <button
              key={opt.id}
              type="button"
              role={itemRole}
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
                  className={`pointer-events-none absolute inset-0 rounded-full border [[data-glass-moving]_&]:opacity-0 ${activeHighlightClasses[tone]}`}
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
  );
}
