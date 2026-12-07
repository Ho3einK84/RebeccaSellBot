import React, { type HTMLAttributes } from 'react';

export type CardTone = 'default' | 'subtle' | 'brand' | 'accent' | 'ok' | 'danger' | 'warn';
export type CardPadding = 'none' | 'sm' | 'md' | 'lg';

interface CardProps extends HTMLAttributes<HTMLDivElement> {
  /** Rendered as a nested surface inside another card (drops radius to match padding). */
  subCard?: boolean;
  /** Uses a crisp matte surface with zero backdrop blur for dense lists, tables, and forms. */
  plain?: boolean;
  interactive?: boolean;
  tone?: CardTone;
  padding?: CardPadding;
}

const paddingClasses: Record<CardPadding, string> = {
  none: '',
  sm: 'p-3',
  md: 'p-4',
  lg: 'p-5',
};

const toneSurfaceClasses: Record<Exclude<CardTone, 'default'>, string> = {
  subtle: 'rs-glass-subcard border-line',
  brand: 'bg-brand-soft border-brand/20',
  accent: 'bg-accent-soft border-accent/20',
  ok: 'bg-ok-soft border-ok/20',
  danger: 'bg-danger-soft border-danger/20',
  warn: 'bg-warn-soft border-warn/20',
};

export const Card: React.FC<CardProps> = ({
  children,
  className = '',
  subCard = false,
  plain = false,
  interactive = false,
  tone = 'default',
  padding = 'none',
  ...props
}) => {
  const surfaceClass =
    tone !== 'default'
      ? toneSurfaceClasses[tone]
      : subCard
        ? 'rs-glass-subcard border-line'
        : plain
          ? 'rs-surface-plain border-line'
          : 'rs-glass-card border-line';

  return (
    <div
      className={`${subCard ? 'rounded-tile' : 'rounded-card'} border ${surfaceClass} ${paddingClasses[padding]} ${
        interactive ? 'cursor-pointer rs-card-interactive' : ''
      } ${className}`}
      {...props}
    >
      {children}
    </div>
  );
};
