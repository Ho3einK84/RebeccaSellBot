import React, { type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { useHaptic } from '@/shared/hooks/useHaptic.js';

export type ButtonVariant =
  'primary' | 'tonal' | 'secondary' | 'outline' | 'ghost' | 'danger' | 'success';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  /** Optional leading icon cleanly replaced by a spinner when `loading` is true. */
  icon?: ReactNode;
  haptic?: 'light' | 'medium' | 'heavy' | 'selection';
  /** Stretch to the full width of the container. */
  block?: boolean;
}

/**
 * Token-driven control scale on 4px grid:
 * xs 32px · sm 36px · md 44px · lg 48px (`md` & `lg` meet Apple 44pt touch target).
 * Explicit `min-h-*` guards prevent flex-basis collapse if placed in column stacks.
 */
const sizeTextGapClasses: Record<ButtonSize, string> = {
  xs: 'text-xs gap-1.5',
  sm: 'text-xs gap-1.5',
  md: 'text-[13px] gap-2',
  lg: 'text-sm gap-2',
};

const sizeHeightClasses: Record<ButtonSize, string> = {
  xs: 'h-8 min-h-8',
  sm: 'h-9 min-h-9',
  md: 'h-11 min-h-11',
  lg: 'h-12 min-h-12',
};

const sizeRadiusClasses: Record<ButtonSize, string> = {
  xs: 'rounded-ctl',
  sm: 'rounded-ctl',
  md: 'rounded-ctl',
  lg: 'rounded-tile',
};

const sizePaddingClasses: Record<ButtonSize, string> = {
  xs: 'px-3',
  sm: 'px-3.5',
  md: 'px-4',
  lg: 'px-5',
};

const variantClasses: Record<ButtonVariant, string> = {
  primary:
    'bg-brand hover:bg-brand-hover text-brand-ink border border-white/15 font-semibold rs-btn-primary',
  tonal: 'bg-brand-soft hover:bg-brand/18 text-brand-fg border border-brand/20 font-semibold',
  secondary: 'bg-surface-2/85 hover:bg-surface-3/90 border border-line text-ink font-medium',
  outline: 'bg-surface/85 hover:bg-surface-2/90 border border-line-strong text-ink font-medium',
  ghost:
    'bg-transparent hover:bg-surface-2/80 border border-transparent text-ink-soft hover:text-ink font-medium',
  danger: 'bg-danger-soft hover:bg-danger/18 border border-danger/20 text-danger-fg font-semibold',
  success: 'bg-ok hover:bg-ok/90 border border-white/15 text-ok-ink font-semibold rs-btn-success',
};

export function getButtonClassName(options: {
  variant?: ButtonVariant;
  size?: ButtonSize;
  block?: boolean;
  className?: string;
}): string {
  const { variant = 'primary', size = 'md', block = false, className = '' } = options;
  const hasCustomHorizontalPadding = /(?:^|\s)(?:!?(?:p|px|ps|pe)-)/.test(className);
  const hasCustomHeight = /(?:^|\s)!?(?:h|min-h)-/.test(className);
  const hasCustomRadius = /(?:^|\s)!?rounded-/.test(className);
  return `inline-flex items-center justify-center [&>svg]:shrink-0 font-medium whitespace-nowrap select-none cursor-pointer press rs-focus disabled:opacity-45 disabled:pointer-events-none ${block ? 'w-full' : ''} ${sizeTextGapClasses[size]} ${hasCustomHeight ? '' : sizeHeightClasses[size]} ${hasCustomRadius ? '' : sizeRadiusClasses[size]} ${hasCustomHorizontalPadding ? '' : sizePaddingClasses[size]} ${variantClasses[variant]} ${className}`;
}

export const Button: React.FC<ButtonProps> = ({
  children,
  variant = 'primary',
  size = 'md',
  loading = false,
  icon,
  disabled,
  haptic = 'light',
  block = false,
  className = '',
  onClick,
  ...props
}) => {
  const { triggerHaptic } = useHaptic();

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (loading || disabled) return;
    triggerHaptic(haptic);
    onClick?.(e);
  };

  return (
    <button
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      onClick={handleClick}
      className={getButtonClassName({ variant, size, block, className })}
      {...props}
    >
      {loading ? (
        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
      ) : icon ? (
        <span
          className={`inline-flex items-center shrink-0 ${
            size === 'xs' || size === 'sm'
              ? '[&>svg]:w-3.5 [&>svg]:h-3.5'
              : '[&>svg]:w-4 [&>svg]:h-4'
          }`}
          aria-hidden="true"
        >
          {icon}
        </span>
      ) : null}
      {children}
    </button>
  );
};
