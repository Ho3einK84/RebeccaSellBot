import React, { type ReactNode } from 'react';
import { ChevronLeft } from 'lucide-react';

export interface ListRowProps {
  icon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  badge?: ReactNode;
  trailing?: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  showChevron?: boolean;
  ariaLabel?: string;
  tooltip?: string;
  className?: string;
}

/**
 * Standardized Apple Settings inset grouped row shared across ModulesTab, lists, and dossiers.
 */
export const ListRow: React.FC<ListRowProps> = ({
  icon,
  title,
  subtitle,
  badge,
  trailing,
  onClick,
  disabled = false,
  showChevron = Boolean(onClick),
  ariaLabel,
  tooltip,
  className = '',
}) => {
  const inner = (
    <>
      {icon ? <span className="shrink-0 flex items-center">{icon}</span> : null}
      <div className="min-w-0 flex-1 text-start">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs sm:text-sm font-semibold text-ink leading-snug">{title}</span>
          {badge}
        </div>
        {subtitle ? (
          <p className="text-[11px] sm:text-xs text-ink-muted mt-0.5 mb-0 leading-relaxed line-clamp-2">
            {subtitle}
          </p>
        ) : null}
      </div>
      {trailing ? <div className="shrink-0 flex items-center gap-1.5">{trailing}</div> : null}
      {showChevron ? (
        <ChevronLeft
          className="w-4 h-4 text-ink-muted shrink-0 ltr:rotate-180 opacity-65"
          aria-hidden="true"
        />
      ) : null}
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        title={tooltip}
        onClick={onClick}
        className={`group w-full px-3.5 sm:px-4 py-3 min-h-14 flex items-center gap-3 text-start hover:bg-surface-2/75 active:bg-surface-2 transition-colors cursor-pointer rs-focus disabled:opacity-45 disabled:pointer-events-none ${className}`}
      >
        {inner}
      </button>
    );
  }

  return (
    <div className={`w-full px-3.5 sm:px-4 py-3 flex items-center gap-3 text-start ${className}`}>
      {inner}
    </div>
  );
};
