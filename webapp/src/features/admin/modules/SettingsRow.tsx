import React, { type ReactNode } from 'react';
import { ChevronLeft } from 'lucide-react';
import { Badge, type BadgeVariant } from '@/shared/components/ui/Badge.js';
import { IconTile, type TileTone } from '@/shared/components/ui/IconTile.js';
import type { ModuleStatusSummary, ModuleStatusTone } from './moduleStatus.js';

const alertBadgeVariant: Record<ModuleStatusTone, BadgeVariant> = {
  ok: 'success',
  warn: 'warning',
  danger: 'error',
  info: 'info',
  neutral: 'neutral',
};

const dotColorClass: Record<ModuleStatusTone, string> = {
  ok: 'bg-ok',
  warn: 'bg-warn',
  danger: 'bg-danger',
  info: 'bg-info',
  neutral: 'bg-ink-muted',
};

export interface SettingsRowProps {
  icon: React.ComponentType<{ className?: string }>;
  tone: TileTone;
  title: string;
  description: string;
  /** Inline compact badge displayed directly beside the title (e.g. Coming Soon tag). */
  titleBadge?: ReactNode;
  /** Single high-signal live status rendered flush on the trailing edge of line 1. */
  status?: ModuleStatusSummary;
  /** Shows a subtle skeleton bar while initial summary data is loading. */
  statusLoading?: boolean;
  /** Custom trailing affordance (e.g. Open in Bot action on deferred modules). */
  trailing?: ReactNode;
  /** Draws an inset Apple Settings hairline divider aligned with the text start. */
  insetDivider?: boolean;
  /** Softens icon saturation slightly for deferred / coming-soon entries. */
  muted?: boolean;
  onClick?: () => void;
  ariaLabel?: string;
  tooltip?: string;
  className?: string;
}

/**
 * Unified Apple Settings inset-grouped row shared by all live WebApp tools
 * and deferred Bot-only ("Coming Soon") entries in `ModulesTab`.
 */
export const SettingsRow: React.FC<SettingsRowProps> = ({
  icon: Icon,
  tone,
  title,
  description,
  titleBadge,
  status,
  statusLoading = false,
  trailing,
  insetDivider = false,
  muted = false,
  onClick,
  ariaLabel,
  tooltip,
  className = '',
}) => {
  const dividerClass = insetDivider
    ? "before:content-[''] before:pointer-events-none before:absolute before:top-0 before:start-[3.625rem] sm:before:start-[3.75rem] before:end-0 before:h-px before:bg-line/85"
    : '';

  const renderStatus = () => {
    if (status) {
      if (status.emphasis === 'alert') {
        return (
          <Badge
            variant={alertBadgeVariant[status.tone]}
            size="xs"
            dot
            title={status.detail}
            className="shrink-0 tnum"
          >
            <bdi>{status.label}</bdi>
          </Badge>
        );
      }
      if (status.emphasis === 'active') {
        return (
          <span
            title={status.detail}
            className="inline-flex items-center gap-1.5 text-[11px] font-medium text-ink-soft shrink-0 whitespace-nowrap tnum"
          >
            <span
              aria-hidden="true"
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotColorClass[status.tone]}`}
            />
            <bdi>{status.label}</bdi>
          </span>
        );
      }
      return (
        <span
          title={status.detail}
          className="text-[11px] text-ink-muted/85 shrink-0 whitespace-nowrap tnum"
        >
          <bdi>{status.label}</bdi>
        </span>
      );
    }

    if (statusLoading) {
      return <span aria-hidden="true" className="h-3 w-12 rounded-full rs-skeleton shrink-0" />;
    }

    return null;
  };

  const resolvedTitle = tooltip || status?.detail;

  const content = (
    <>
      <IconTile tone={tone} size="sm" className={muted ? 'opacity-75' : ''}>
        <Icon />
      </IconTile>

      <div className="min-w-0 flex-1 flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-[13px] sm:text-[13.5px] font-semibold text-ink leading-snug truncate">
              {title}
            </span>
            {titleBadge}
          </div>
          {renderStatus()}
        </div>
        <p className="m-0 text-[11px] sm:text-[11.5px] text-ink-muted leading-snug truncate">
          {description}
        </p>
      </div>

      {trailing ? <div className="shrink-0 flex items-center">{trailing}</div> : null}

      {!trailing && onClick ? (
        <ChevronLeft
          className="w-4 h-4 text-ink-muted/55 ltr:rotate-180 shrink-0 transition-all duration-200 group-hover:text-brand-fg group-hover:-translate-x-0.5 ltr:group-hover:translate-x-0.5"
          aria-hidden="true"
        />
      ) : null}
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-label={ariaLabel}
        title={resolvedTitle}
        className={`group relative w-full min-h-[60px] px-3.5 py-3 sm:px-4 sm:py-3 flex items-center gap-3 text-start transition-colors hover:bg-surface-2/70 active:bg-surface-2 rs-focus cursor-pointer ${dividerClass} ${className}`}
      >
        {content}
      </button>
    );
  }

  return (
    <div
      title={resolvedTitle}
      className={`relative w-full min-h-[60px] px-3.5 py-3 sm:px-4 sm:py-3 flex items-center gap-3 text-start ${dividerClass} ${className}`}
    >
      {content}
    </div>
  );
};
