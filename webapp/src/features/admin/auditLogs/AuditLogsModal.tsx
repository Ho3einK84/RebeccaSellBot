import React, { useEffect, useMemo, useState } from 'react';
import {
  History,
  Filter,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  User,
  Users,
  CreditCard,
  Server,
  Settings,
  Search,
  X,
  RefreshCw,
  SlidersHorizontal,
} from 'lucide-react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Input, Select } from '@/shared/components/ui/Input.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { SkeletonList } from '@/shared/components/ui/Skeleton.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { formatAuditEntry } from '@/shared/lib/auditFormatters.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import type { GlobalAuditLogCategory, GlobalAuditLogItem } from '@/shared/types/admin.js';

interface AuditLogsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onInspectUser?: (telegramId: number) => void;
}

interface FilterState {
  action: string;
  actor: string; // '' | '0' | '<telegramId>'
  targetTelegramId: string;
  from: string;
  to: string;
}

const EMPTY_FILTERS: FilterState = {
  action: '',
  actor: '',
  targetTelegramId: '',
  from: '',
  to: '',
};

const PAGE_LIMIT = 20;

const CATEGORY_TABS: Array<{
  id: '' | GlobalAuditLogCategory;
  labelKey: string;
}> = [
  { id: '', labelKey: 'admin.auditLogs.catAll' },
  { id: 'payments', labelKey: 'admin.auditLogs.catPayments' },
  { id: 'services', labelKey: 'admin.auditLogs.catServices' },
  { id: 'users', labelKey: 'admin.auditLogs.catUsers' },
  { id: 'system', labelKey: 'admin.auditLogs.catSystem' },
];

function CategoryIcon({ category }: { category: GlobalAuditLogCategory }) {
  switch (category) {
    case 'payments':
      return <CreditCard />;
    case 'services':
      return <Server />;
    case 'users':
      return <Users />;
    case 'system':
      return <Settings />;
  }
}

export const AuditLogsModal: React.FC<AuditLogsModalProps> = ({
  isOpen,
  onClose,
  onInspectUser,
}) => {
  const { t, locale, isRtl } = useLanguage();
  const { formatNumber, formatId, formatIsoDate } = useFormatters();
  const { triggerHaptic } = useHaptic();

  const [category, setCategory] = useState<'' | GlobalAuditLogCategory>('');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [draft, setDraft] = useState<FilterState>(EMPTY_FILTERS);
  const [applied, setApplied] = useState<FilterState>(EMPTY_FILTERS);
  const [page, setPage] = useState(1);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 240);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    if (!isOpen) {
      setFiltersOpen(false);
      setExpandedIds({});
    }
  }, [isOpen]);

  const normalizedTarget = normalizeInputDigits(applied.targetTelegramId).trim();
  const parsedTargetId =
    normalizedTarget && /^\d+$/u.test(normalizedTarget) ? Number(normalizedTarget) : undefined;
  const parsedActorId =
    applied.actor !== '' && /^\d+$/u.test(applied.actor) ? Number(applied.actor) : undefined;

  const queryParams = useMemo(
    () => ({
      ...(parsedActorId !== undefined ? { actorTelegramId: parsedActorId } : {}),
      ...(parsedTargetId !== undefined ? { targetTelegramId: parsedTargetId } : {}),
      ...(applied.action ? { action: applied.action } : {}),
      ...(!applied.action && category ? { category } : {}),
      ...(debouncedSearch ? { search: debouncedSearch } : {}),
      ...(applied.from ? { from: applied.from } : {}),
      ...(applied.to ? { to: applied.to } : {}),
      page,
      limit: PAGE_LIMIT,
    }),
    [parsedActorId, parsedTargetId, applied, category, debouncedSearch, page]
  );

  const { data, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: queryKeys.auditLogs(queryParams),
    queryFn: () => api.getAdminAuditLogs(queryParams),
    enabled: isOpen,
    staleTime: 15_000,
    placeholderData: keepPreviousData,
  });

  const handleApply = (e: React.FormEvent) => {
    e.preventDefault();
    triggerHaptic('selection');
    setPage(1);
    setApplied({ ...draft });
    setFiltersOpen(false);
  };

  const handleReset = () => {
    triggerHaptic('light');
    setDraft(EMPTY_FILTERS);
    setApplied(EMPTY_FILTERS);
    setCategory('');
    setSearchInput('');
    setDebouncedSearch('');
    setPage(1);
  };

  const advancedFilterCount =
    (applied.action ? 1 : 0) +
    (applied.actor !== '' ? 1 : 0) +
    (applied.targetTelegramId.trim() ? 1 : 0) +
    (applied.from ? 1 : 0) +
    (applied.to ? 1 : 0);

  const hasAnyFilters = advancedFilterCount > 0 || Boolean(category) || Boolean(debouncedSearch);

  // Support both canonical `items` and legacy `logs` field defensively
  const items: GlobalAuditLogItem[] = data?.items ?? data?.logs ?? [];
  const totalPages = Math.max(1, data?.totalPages ?? 1);
  const total = data?.total ?? 0;
  const availableActions = data?.availableActions ?? [];
  const availableActors = data?.availableActors ?? [];

  const getActionLabel = (actionKey: string): string => {
    const sample = formatAuditEntry(
      {
        id: 'preview',
        actorTelegramId: 1,
        action: actionKey,
        entityType: '',
        entityId: '',
        createdAt: '',
      },
      locale
    );
    return sample.title;
  };

  const toggleExpanded = (id: string) => {
    triggerHaptic('light');
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const paginationFooter =
    totalPages > 1 ? (
      <div className="flex items-center justify-between gap-2">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={page <= 1 || isFetching}
          onClick={() => {
            triggerHaptic('light');
            setPage((p) => Math.max(1, p - 1));
          }}
        >
          <ChevronRight className="w-4 h-4 ltr:rotate-180" />
          <span>{t('admin.auditLogs.prevPage')}</span>
        </Button>

        <span className="text-xs text-ink-muted tnum">
          {t('admin.auditLogs.pageInfo', {
            page: formatNumber(page),
            totalPages: formatNumber(totalPages),
          })}
        </span>

        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={page >= totalPages || isFetching}
          onClick={() => {
            triggerHaptic('light');
            setPage((p) => Math.min(totalPages, p + 1));
          }}
        >
          <span>{t('admin.auditLogs.nextPage')}</span>
          <ChevronLeft className="w-4 h-4 ltr:rotate-180" />
        </Button>
      </div>
    ) : undefined;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="2xl"
      icon={
        <IconTile tone="info" size="sm">
          <History />
        </IconTile>
      }
      title={t('admin.auditLogs.title')}
      subtitle={t('admin.auditLogs.subtitle')}
      footer={paginationFooter}
    >
      <div className="space-y-3">
        {/* Category Quick-Filter Pills (Single-Row Scrollable) */}
        <div
          role="tablist"
          aria-label={t('admin.auditLogs.filterAction')}
          className="flex items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar flex-nowrap"
        >
          {CATEGORY_TABS.map((tab) => {
            const active = !applied.action && category === tab.id;
            return (
              <button
                key={tab.id || 'all'}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  triggerHaptic('selection');
                  setCategory(tab.id);
                  if (applied.action) {
                    setDraft((prev) => ({ ...prev, action: '' }));
                    setApplied((prev) => ({ ...prev, action: '' }));
                  }
                  setPage(1);
                }}
                className={`shrink-0 rounded-full px-3 py-1.5 text-[11px] font-semibold border transition-colors cursor-pointer ${
                  active
                    ? 'bg-brand text-white border-brand shadow-xs'
                    : 'bg-surface-2 border-line text-ink-soft hover:text-ink'
                }`}
              >
                {t(tab.labelKey as never)}
              </button>
            );
          })}
        </div>

        {/* Compact Search + Collapsible Advanced Filter Toggle + Refresh */}
        <search className="flex items-center gap-2">
          <div className="relative flex-1 min-w-0">
            <Search
              className={`w-4 h-4 text-ink-muted absolute top-1/2 -translate-y-1/2 pointer-events-none ${
                isRtl ? 'right-3' : 'left-3'
              }`}
            />
            <input
              type="search"
              name="audit-search"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={t('admin.auditLogs.searchPlaceholder')}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              enterKeyHint="search"
              className={`w-full rounded-xl border border-line bg-surface-2 py-2 text-base sm:text-xs text-ink placeholder:text-ink-muted focus:border-brand rs-focus ${
                isRtl ? 'pr-9 pl-8' : 'pl-9 pr-8'
              }`}
            />
            {searchInput && (
              <button
                type="button"
                aria-label={t('admin.auditLogs.resetFilters')}
                onClick={() => {
                  setSearchInput('');
                  setDebouncedSearch('');
                  setPage(1);
                }}
                className={`absolute top-1/2 -translate-y-1/2 p-1 text-ink-muted hover:text-ink cursor-pointer ${
                  isRtl ? 'left-1.5' : 'right-1.5'
                }`}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <Button
            type="button"
            size="sm"
            variant={filtersOpen || advancedFilterCount > 0 ? 'primary' : 'secondary'}
            aria-expanded={filtersOpen}
            aria-controls="audit-advanced-filters"
            onClick={() => {
              triggerHaptic('selection');
              setFiltersOpen((v) => !v);
            }}
            className="shrink-0"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">{t('admin.auditLogs.advancedFilters')}</span>
            {advancedFilterCount > 0 && (
              <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 rounded-full bg-white/20 text-[10px] font-bold tnum">
                {formatNumber(advancedFilterCount)}
              </span>
            )}
          </Button>

          <Button
            type="button"
            size="sm"
            variant="secondary"
            aria-label={t('admin.auditLogs.refresh')}
            title={t('admin.auditLogs.refresh')}
            disabled={isFetching}
            onClick={() => {
              triggerHaptic('light');
              void refetch();
            }}
            className="shrink-0 px-2.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isFetching ? 'animate-spin' : ''}`} />
          </Button>
        </search>

        {/* Collapsible Advanced Filters Drawer */}
        {filtersOpen && (
          <form
            id="audit-advanced-filters"
            onSubmit={handleApply}
            className="p-3.5 rounded-tile border border-line bg-surface-2 space-y-3"
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
              <div>
                <label
                  htmlFor="audit-action-filter"
                  className="block text-[11px] font-medium text-ink-soft mb-1"
                >
                  {t('admin.auditLogs.filterAction')}
                </label>
                <Select
                  id="audit-action-filter"
                  name="action"
                  value={draft.action}
                  onChange={(e) => setDraft((prev) => ({ ...prev, action: e.target.value }))}
                >
                  <option value="">{t('admin.auditLogs.filterActionAll')}</option>
                  {availableActions.map((act) => (
                    <option key={act} value={act}>
                      {getActionLabel(act)}
                    </option>
                  ))}
                </Select>
              </div>

              <div>
                <label
                  htmlFor="audit-actor-filter"
                  className="block text-[11px] font-medium text-ink-soft mb-1"
                >
                  {t('admin.auditLogs.filterActor')}
                </label>
                <Select
                  id="audit-actor-filter"
                  name="actor"
                  value={draft.actor}
                  onChange={(e) => setDraft((prev) => ({ ...prev, actor: e.target.value }))}
                >
                  <option value="">{t('admin.auditLogs.filterActorAll')}</option>
                  <option value="0">{t('admin.auditLogs.filterActorSystem')}</option>
                  {availableActors
                    .filter((a) => a.telegramId > 0)
                    .map((actor) => {
                      const label = actor.username
                        ? `@${actor.username} (#${actor.telegramId})`
                        : actor.firstName
                          ? `${actor.firstName} (#${actor.telegramId})`
                          : `#${actor.telegramId}`;
                      return (
                        <option key={actor.telegramId} value={String(actor.telegramId)}>
                          {label}
                        </option>
                      );
                    })}
                </Select>
              </div>

              <div>
                <label
                  htmlFor="audit-target-filter"
                  className="block text-[11px] font-medium text-ink-soft mb-1"
                >
                  {t('admin.auditLogs.filterTargetUser')}
                </label>
                <Input
                  id="audit-target-filter"
                  name="targetTelegramId"
                  dir="ltr"
                  inputMode="numeric"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  className="tnum"
                  value={draft.targetTelegramId}
                  placeholder={t('admin.auditLogs.filterTargetPlaceholder')}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, targetTelegramId: e.target.value }))
                  }
                />
              </div>

              <div>
                <label
                  htmlFor="audit-from-filter"
                  className="block text-[11px] font-medium text-ink-soft mb-1"
                >
                  {t('admin.auditLogs.filterFrom')}
                </label>
                <Input
                  id="audit-from-filter"
                  name="from"
                  type="date"
                  dir="ltr"
                  value={draft.from}
                  onChange={(e) => setDraft((prev) => ({ ...prev, from: e.target.value }))}
                />
              </div>

              <div>
                <label
                  htmlFor="audit-to-filter"
                  className="block text-[11px] font-medium text-ink-soft mb-1"
                >
                  {t('admin.auditLogs.filterTo')}
                </label>
                <Input
                  id="audit-to-filter"
                  name="to"
                  type="date"
                  dir="ltr"
                  value={draft.to}
                  onChange={(e) => setDraft((prev) => ({ ...prev, to: e.target.value }))}
                />
              </div>

              <div className="flex items-end gap-2">
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  className="flex-1"
                  loading={isFetching && !isLoading}
                >
                  <Filter className="w-3.5 h-3.5" />
                  <span>{t('admin.auditLogs.applyFilters')}</span>
                </Button>
                {hasAnyFilters && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={handleReset}
                    title={t('admin.auditLogs.resetFilters')}
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                  </Button>
                )}
              </div>
            </div>
          </form>
        )}

        {/* Summary Strip + Quick Reset */}
        <div className="flex items-center justify-between gap-2 px-0.5 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            <Badge variant="neutral" size="xs" className="tnum">
              {t('admin.auditLogs.totalEvents', { count: formatNumber(total) })}
            </Badge>
            {hasAnyFilters && (
              <button
                type="button"
                onClick={handleReset}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-brand-fg hover:underline cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>{t('admin.auditLogs.resetFilters')}</span>
              </button>
            )}
          </div>
          {totalPages > 1 && (
            <span className="text-[11px] text-ink-muted tnum">
              {t('admin.auditLogs.pageInfo', {
                page: formatNumber(page),
                totalPages: formatNumber(totalPages),
              })}
            </span>
          )}
        </div>

        {/* Error / Loading / List */}
        {isError ? (
          <AlertBanner
            tone="danger"
            action={
              <Button type="button" size="xs" variant="secondary" onClick={() => void refetch()}>
                {t('common.retry')}
              </Button>
            }
          >
            {t('common.networkError')}
          </AlertBanner>
        ) : isLoading && items.length === 0 ? (
          <SkeletonList count={5} />
        ) : items.length === 0 ? (
          <div className="py-10 text-center flex flex-col items-center gap-2 rounded-tile border border-dashed border-line bg-surface-2/50">
            <p className="m-0 text-xs text-ink-muted">{t('admin.auditLogs.empty')}</p>
            {hasAnyFilters && (
              <Button type="button" size="xs" variant="secondary" onClick={handleReset}>
                <RotateCcw className="w-3 h-3" />
                <span>{t('admin.auditLogs.resetFilters')}</span>
              </Button>
            )}
          </div>
        ) : (
          <div className={`space-y-2 ${isFetching ? 'opacity-75 transition-opacity' : ''}`}>
            {items.map((entry) => {
              const formatted = formatAuditEntry(entry, locale);
              const actorUsername = entry.actorUsername ?? entry.actorProfile?.username ?? null;
              const actorFirstName = entry.actorFirstName ?? entry.actorProfile?.firstName ?? null;
              const targetUsername = entry.targetUsername ?? entry.targetProfile?.username ?? null;
              const targetFirstName =
                entry.targetFirstName ?? entry.targetProfile?.firstName ?? null;

              const actorDisplay = formatted.isSystem
                ? t('admin.auditLogs.filterActorSystem')
                : actorUsername
                  ? `@${actorUsername} (#${formatId(entry.actorTelegramId)})`
                  : actorFirstName
                    ? `${actorFirstName} (#${formatId(entry.actorTelegramId)})`
                    : `#${formatId(entry.actorTelegramId)}`;

              const targetDisplay = targetUsername
                ? `@${targetUsername}`
                : targetFirstName
                  ? `${targetFirstName} (#${formatId(entry.targetTelegramId ?? 0)})`
                  : `#${formatId(entry.targetTelegramId ?? 0)}`;

              const isExpanded = Boolean(expandedIds[entry.id]);

              return (
                <article
                  key={entry.id}
                  className="p-3 sm:p-3.5 rounded-tile border border-line bg-surface-2 space-y-2 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                      <IconTile tone={formatted.tone} size="sm" className="shrink-0 mt-0.5">
                        <CategoryIcon category={formatted.category} />
                      </IconTile>
                      <div className="space-y-1 min-w-0 flex-1">
                        <div className="font-semibold text-xs sm:text-sm text-ink leading-snug break-words">
                          {formatted.title}
                        </div>
                        {(formatted.details.length > 0 || formatted.entityBadge) && (
                          <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
                            {formatted.entityBadge && (
                              <span className="px-1.5 py-0.5 rounded bg-surface border border-line text-ink-soft font-medium">
                                {formatted.entityBadge}
                              </span>
                            )}
                            {formatted.details.map((detail, idx) => (
                              <span
                                key={`${entry.id}-d-${idx}`}
                                className="px-1.5 py-0.5 rounded bg-surface-3/80 text-ink-soft tnum break-all"
                              >
                                {detail}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>

                    {formatted.metadataPairs.length > 0 && (
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        aria-label={
                          isExpanded
                            ? t('admin.auditLogs.detailsHide')
                            : t('admin.auditLogs.detailsShow')
                        }
                        title={
                          isExpanded
                            ? t('admin.auditLogs.detailsHide')
                            : t('admin.auditLogs.detailsShow')
                        }
                        onClick={() => toggleExpanded(entry.id)}
                        className="shrink-0 p-1.5 rounded-lg border border-line/70 bg-surface text-ink-muted hover:text-ink transition-colors cursor-pointer"
                      >
                        {isExpanded ? (
                          <ChevronUp className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}
                  </div>

                  {isExpanded && formatted.metadataPairs.length > 0 && (
                    <div
                      dir="ltr"
                      className="rounded-xl bg-surface border border-line/70 p-2.5 space-y-1 text-[11px] font-mono text-ink-soft"
                    >
                      <div className="flex items-center justify-between gap-2 text-[10px] text-ink-muted border-b border-line/50 pb-1">
                        <span>action: {entry.action}</span>
                        <span>entity: {entry.entityType}</span>
                      </div>
                      {formatted.metadataPairs.map((pair) => (
                        <div key={`${entry.id}-m-${pair.key}`} className="flex gap-2 break-all">
                          <span className="text-ink-muted shrink-0">{pair.key}:</span>
                          <span className="text-ink">{pair.value}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2 flex-wrap pt-1.5 border-t border-line/70 text-[11px] tnum text-ink-muted">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span>
                        {t('admin.auditLogs.actorLabel')}{' '}
                        <strong className="font-medium text-ink-soft">
                          <bdi>{actorDisplay}</bdi>
                        </strong>
                      </span>
                      {entry.targetTelegramId && entry.targetTelegramId > 0 ? (
                        onInspectUser ? (
                          <button
                            type="button"
                            onClick={() => {
                              triggerHaptic('selection');
                              onClose();
                              onInspectUser(entry.targetTelegramId!);
                            }}
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-brand-soft/70 text-brand-fg hover:bg-brand-soft cursor-pointer font-medium"
                          >
                            <User className="w-3 h-3" />
                            <span>
                              {t('admin.auditLogs.targetLabel')} <bdi>{targetDisplay}</bdi>
                            </span>
                          </button>
                        ) : (
                          <span>
                            {t('admin.auditLogs.targetLabel')}{' '}
                            <bdi className="text-ink-soft font-medium">{targetDisplay}</bdi>
                          </span>
                        )
                      ) : null}
                    </div>
                    <bdi dir="ltr">{formatIsoDate(entry.createdAt)}</bdi>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
};
