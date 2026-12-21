import React, { useEffect, useRef } from 'react';
import { Search, X, Users, Filter, ArrowUpDown, Tags, UserPlus } from 'lucide-react';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { Button } from '@/shared/components/ui/Button.js';
import { IconButton } from '@/shared/components/ui/IconButton.js';
import { Select } from '@/shared/components/ui/Input.js';
import { SectionHeader } from '@/shared/components/ui/SectionHeader.js';
import type { UserFilterType, UserSortType } from '@/shared/types/admin.js';

interface UserSearchBarProps {
  searchQuery: string;
  onSearchChange: (value: string) => void;
  onSearch: (value?: string) => void;
  onClear: () => void;
  totalCount: number;
  filter?: UserFilterType;
  onFilterChange?: (filter: UserFilterType) => void;
  sort?: UserSortType;
  onSortChange?: (sort: UserSortType) => void;
  onOpenUserGroups?: () => void;
  onOpenAddUser?: () => void;
}

export const UserSearchBar: React.FC<UserSearchBarProps> = ({
  searchQuery,
  onSearchChange,
  onSearch,
  onClear,
  totalCount,
  filter = 'all',
  onFilterChange,
  sort = 'newest',
  onSortChange,
  onOpenUserGroups,
  onOpenAddUser,
}) => {
  const { t } = useLanguage();
  const { formatNumber } = useFormatters();

  // Debounced live search so admins don't have to tap Search every time on mobile.
  // Cancels cleanly when Enter / Search / Clear triggers immediately.
  const didMountRef = useRef(false);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelPendingDebounce = () => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  };
  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    cancelPendingDebounce();
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      onSearch(searchQuery);
    }, 320);
    return cancelPendingDebounce;
  }, [searchQuery, onSearch]);

  const filterOptions: Array<{ id: UserFilterType; label: string }> = [
    { id: 'all', label: t('admin.users.filterAll') },
    { id: 'active_subs', label: t('admin.users.filterActiveSubs') },
    { id: 'has_balance', label: t('admin.users.filterHasBalance') },
    { id: 'negative_balance', label: t('admin.users.filterNegativeBalance') },
    { id: 'banned', label: t('admin.users.filterBanned') },
  ];

  const sortOptions: Array<{ id: UserSortType; label: string }> = [
    { id: 'newest', label: t('admin.users.sortNewest') },
    { id: 'balance_desc', label: t('admin.users.sortBalanceDesc') },
    { id: 'subs_desc', label: t('admin.users.sortSubsDesc') },
    { id: 'spend_desc', label: t('admin.users.sortSpendDesc') },
  ];

  return (
    <div className="space-y-3">
      {/* Top Header Row — matches ReceiptsTab with icon-only actions pinned top-left */}
      <div className="flex flex-row justify-between items-center gap-2">
        <SectionHeader
          icon={<Users />}
          title={t('admin.users.title')}
          count={formatNumber(totalCount)}
          className="flex-1 min-w-0"
        />

        {(onOpenUserGroups || onOpenAddUser) && (
          <div className="flex items-center gap-2 shrink-0">
            {onOpenUserGroups && (
              <IconButton
                size="sm"
                tone="neutral"
                label={t('admin.users.manageGroupsBtn')}
                onClick={onOpenUserGroups}
              >
                <Tags className="text-brand-fg" />
              </IconButton>
            )}
            {onOpenAddUser && (
              <IconButton
                size="sm"
                tone="primary"
                label={t('admin.users.addUserBtn')}
                onClick={onOpenAddUser}
              >
                <UserPlus />
              </IconButton>
            )}
          </div>
        )}
      </div>

      {/* Liquid Glass Search Row */}
      <div className="flex gap-2">
        <div className="relative flex-1">
          <Search className="w-4 h-4 absolute start-3.5 top-1/2 -translate-y-1/2 pointer-events-none text-ink-muted" />
          <input
            type="text"
            className="w-full h-11 ps-10 pe-10 text-base sm:text-sm rounded-tile border border-line rs-search-input text-ink placeholder:text-ink-muted outline-none rs-focus"
            placeholder={t('admin.users.searchPlaceholder')}
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                cancelPendingDebounce();
                onSearch(searchQuery);
              }
            }}
          />
          {searchQuery && (
            <button
              type="button"
              className="absolute end-2 top-1/2 -translate-y-1/2 w-8 h-8 flex items-center justify-center rounded-full text-ink-muted hover:text-ink hover:bg-surface-2/85 cursor-pointer rs-focus"
              onClick={() => {
                cancelPendingDebounce();
                onClear();
              }}
              aria-label={t('common.clearSearch')}
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
        <Button
          type="button"
          variant="primary"
          size="md"
          onClick={() => {
            cancelPendingDebounce();
            onSearch(searchQuery);
          }}
        >
          <Search className="w-4 h-4" />
          <span>{t('admin.users.searchBtn')}</span>
        </Button>
      </div>

      {/* Filter Pills & Sort */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2 pt-0.5">
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0 no-scrollbar overscroll-x-contain touch-pan-x rs-scroll-fade-x">
          <Filter className="w-3.5 h-3.5 shrink-0 me-0.5 text-ink-muted" />
          {filterOptions.map((opt) => {
            const isSelected = filter === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => onFilterChange?.(opt.id)}
                className={`h-9 px-3.5 rounded-full text-xs shrink-0 select-none cursor-pointer border rs-focus press transition-colors duration-150 ${
                  isSelected
                    ? 'bg-brand-soft border-brand/30 text-brand-fg font-semibold'
                    : 'bg-surface border-line text-ink-soft hover:border-line-strong hover:text-ink font-medium'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-auto">
          <ArrowUpDown className="w-3.5 h-3.5 text-ink-muted shrink-0" />
          <Select
            compact
            value={sort}
            onChange={(e) => onSortChange?.(e.target.value as UserSortType)}
            className="w-auto min-w-[140px]"
          >
            {sortOptions.map((s) => (
              <option key={s.id} value={s.id} className="bg-surface text-ink">
                {s.label}
              </option>
            ))}
          </Select>
        </div>
      </div>
    </div>
  );
};
