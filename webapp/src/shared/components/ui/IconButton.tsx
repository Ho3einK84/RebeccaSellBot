import React, { type ButtonHTMLAttributes, type ReactNode } from 'react';
import { useHaptic } from '@/shared/hooks/useHaptic.js';

export type IconButtonTone = 'neutral' | 'brand' | 'primary' | 'danger' | 'warn' | 'ok';

interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  children: ReactNode;
  /** Accessible label — required for icon-only actions. */
  label: string;
  tone?: IconButtonTone;
  size?: 'xs' | 'sm' | 'md';
  shape?: 'squircle' | 'pill';
  active?: boolean;
}

const toneClasses: Record<IconButtonTone, string> = {
  neutral:
    'bg-surface/85 dark:bg-surface-2/80 border-line text-ink-soft hover:text-ink hover:border-line-strong hover:bg-surface-2 shadow-[var(--shadow-xs)]',
  brand: 'bg-brand-soft border-brand/25 text-brand-fg hover:bg-brand/20 shadow-[var(--shadow-xs)]',
  primary: 'bg-brand hover:bg-brand-hover border-white/15 text-brand-ink rs-btn-primary',
  danger:
    'bg-danger-soft border-danger/25 text-danger-fg hover:bg-danger/20 shadow-[var(--shadow-xs)]',
  warn: 'bg-warn-soft border-warn/25 text-warn-fg hover:bg-warn/20 shadow-[var(--shadow-xs)]',
  ok: 'bg-ok-soft border-ok/25 text-ok-fg hover:bg-ok/20 shadow-[var(--shadow-xs)]',
};

const sizeClasses = {
  xs: 'w-8 h-8 [&>svg]:w-4 [&>svg]:h-4',
  sm: 'w-9 h-9 [&>svg]:w-4 [&>svg]:h-4',
  md: 'w-11 h-11 [&>svg]:w-[18px] [&>svg]:h-[18px]',
} as const;

export const IconButton: React.FC<IconButtonProps> = ({
  children,
  label,
  tone = 'neutral',
  size = 'sm',
  shape = 'squircle',
  active = false,
  className = '',
  onClick,
  disabled,
  ...props
}) => {
  const { triggerHaptic } = useHaptic();

  const displayClass = /\bhidden\b/.test(className) ? '' : 'inline-flex';
  const radiusClass = shape === 'pill' ? 'rounded-full' : 'rounded-ctl';

  return (
    <button
      type="button"
      aria-label={label}
      title={props.title ?? label}
      disabled={disabled}
      onClick={(e) => {
        if (disabled) return;
        triggerHaptic('light');
        onClick?.(e);
      }}
      className={`${displayClass} rs-touch-hit items-center justify-center shrink-0 border transition-all duration-150 rs-focus press cursor-pointer disabled:opacity-40 disabled:pointer-events-none ${radiusClass} ${sizeClasses[size]} ${
        active ? toneClasses.brand : toneClasses[tone]
      } ${className}`}
      {...props}
    >
      {children}
    </button>
  );
};
