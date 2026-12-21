import React, { type ReactNode } from 'react';
import { Card } from './Card.js';
import { IconTile, type TileTone } from './IconTile.js';

export interface StatusScreenProps {
  icon: ReactNode;
  tone?: TileTone;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  maxWidth?: 'sm' | 'md';
  dir?: 'rtl' | 'ltr';
}

/**
 * Unified full-screen gate/status layout for Auth errors, Banned users,
 * Registration Closed/Invite-Only, Maintenance, Session Expired, and Forced Join.
 */
export const StatusScreen: React.FC<StatusScreenProps> = ({
  icon,
  tone = 'neutral',
  title,
  description,
  children,
  actions,
  footer,
  maxWidth = 'sm',
  dir,
}) => {
  return (
    <div
      dir={dir}
      className="relative min-h-[var(--rs-vh)] w-full overflow-y-auto flex items-center justify-center p-4 sm:p-6 rs-canvas-bg bg-canvas text-ink safe-top safe-bottom"
    >
      <div aria-hidden="true" className="rs-canvas-ambient-layer" />
      <Card
        padding="lg"
        className={`relative z-10 w-full ${maxWidth === 'md' ? 'max-w-md' : 'max-w-sm'} flex flex-col items-center text-center gap-4 anim-rise`}
      >
        <IconTile tone={tone} size="xl">
          {icon}
        </IconTile>

        <div className="space-y-1.5 w-full">
          <h1 className="text-base sm:text-lg font-bold text-ink m-0 leading-[1.4]">{title}</h1>
          {description ? (
            <div className="text-xs sm:text-sm text-ink-muted leading-relaxed m-0">
              {description}
            </div>
          ) : null}
        </div>

        {children ? <div className="w-full">{children}</div> : null}

        {actions ? <div className="w-full flex flex-col gap-2.5 pt-1">{actions}</div> : null}

        {footer ? (
          <div className="w-full pt-2 border-t border-line text-[11px] text-ink-muted">
            {footer}
          </div>
        ) : null}
      </Card>
    </div>
  );
};
