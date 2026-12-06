import React, { type HTMLAttributes } from 'react';

export type CardTone = 'default' | 'subtle' | 'brand' | 'accent' | 'ok' | 'danger' | 'warn';
export type CardPadding = 'none' | 'sm' | 'md' | 'lg';

interface CardProps extends HTMLAttributes<HTMLDivElement> {
  /** Rendered as a nested surface inside another card (drops radius to match padding). */
  subCard?: boolean;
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
  brand: 'bg-brand-soft border-brand/25 shadow-[var(--shadow-card)]',
  accent: 'bg-accent-soft border-accent/25 shadow-[var(--shadow-card)]',
  ok: 'bg-ok-soft border-ok/25 shadow-[var(--shadow-card)]',
  danger: 'bg-danger-soft border-danger/25 shadow-[var(--shadow-card)]',
  warn: 'bg-warn-soft border-warn/25 shadow-[var(--shadow-card)]',
};

export const Card: React.FC<CardProps> = ({
  children,
  className = '',
  subCard = false,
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
