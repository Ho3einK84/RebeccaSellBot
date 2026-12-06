export const useThemeTokens = () => {
  return {
    cardClass: 'rs-glass-card border-line',
    subCardClass: 'rs-glass-subcard border-line',
    headerClass: 'rs-glass-chrome border-b border-line',
    inputClass:
      'bg-surface-2/75 border-line-strong text-ink placeholder:text-ink-muted focus:border-brand focus:bg-surface focus:ring-3 focus:ring-brand/15 shadow-[var(--shadow-xs)]',
    textPrimary: 'text-ink',
    textSecondary: 'text-ink-soft',
    textMuted: 'text-ink-muted',
    tabInactiveClass:
      'text-ink-soft hover:text-ink hover:bg-surface-2/80 border-line-strong rs-glass-card',
    tableRowClass: 'border-b border-line hover:bg-surface-2/70 transition-colors',
    modalBoxClass: 'rs-glass-modal border-line-strong text-ink shadow-[var(--shadow-popover)]',
  };
};
