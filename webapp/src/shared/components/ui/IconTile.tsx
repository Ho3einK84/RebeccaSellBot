import React, { type ReactNode } from 'react';

export type TileTone = 'brand' | 'accent' | 'ok' | 'warn' | 'danger' | 'info' | 'neutral';
export type TileSize = 'sm' | 'md' | 'lg' | 'xl';

const toneClasses: Record<TileTone, string> = {
  brand: 'bg-brand-soft text-brand-fg border-brand/20',
  accent: 'bg-accent-soft text-accent-fg border-accent/20',
  ok: 'bg-ok-soft text-ok-fg border-ok/20',
  warn: 'bg-warn-soft text-warn-fg border-warn/20',
  danger: 'bg-danger-soft text-danger-fg border-danger/20',
  info: 'bg-info-soft text-info-fg border-info/20',
  neutral: 'bg-surface-2/85 text-ink-soft border-line',
};

const sizeClasses: Record<TileSize, string> = {
  sm: 'w-8 h-8 rounded-[11px] [&>svg]:w-4 [&>svg]:h-4',
  md: 'w-10 h-10 rounded-[13px] [&>svg]:w-[19px] [&>svg]:h-[19px]',
  lg: 'w-12 h-12 rounded-[16px] [&>svg]:w-5 [&>svg]:h-5',
  xl: 'w-14 h-14 rounded-[18px] [&>svg]:w-6 [&>svg]:h-6',
};

interface IconTileProps {
  children: ReactNode;
  tone?: TileTone;
  size?: TileSize;
  className?: string;
}

export const IconTile: React.FC<IconTileProps> = ({
  children,
  tone = 'neutral',
  size = 'md',
  className = '',
}) => (
  <span
    className={`inline-flex items-center justify-center shrink-0 border rs-icon-tile-sheen shadow-[var(--rs-specular-top)] transition-transform duration-200 ease-[var(--ease-spring)] group-hover:scale-[1.06] ${sizeClasses[size]} ${toneClasses[tone]} ${className}`}
    aria-hidden="true"
  >
    {children}
  </span>
);
