import React, { useState } from 'react';
import { History, Filter, RotateCcw, ChevronLeft, ChevronRight, User } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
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

export const AuditLogsModal: React.FC<AuditLogsModalProps> = ({
  isOpen,
  onClose,
  onInspectUser,
}) => {
  const { t, locale } = useLanguage();
  const { formatNumber, formatId, formatIsoDate } = useFormatters();
  const { triggerHaptic } = useHaptic();

  const [draft, setDraft] = useState<FilterState>(EMPTY_FILTERS);
  const [applied, setApplied] = useState<FilterState>(EMPTY_FILTERS);
  const [page, setPage] = useState(1);

  const normalizedTarget = normalizeInputDigits(applied.targetTelegramId).trim();
  const parsedTargetId =
    normalizedTarget && /^\d+$/u.test(normalizedTarget) ? Number(normalizedTarget) : undefined;
  const parsedActorId =
    applied.actor !== '' && /^\d+$/u.test(applied.actor) ? Number(applied.actor) : undefined;

  const queryParams = {
    ...(parsedActorId !== undefined ? { actorTelegramId: parsedActorId } : {}),
    ...(parsedTargetId !== undefined ? { targetTelegramId: parsedTargetId } : {}),
    ...(applied.action ? { action: applied.action } : {}),
    ...(applied.from ? { from: new Date(`${applied.from}T00:00:00Z`).toISOString() } : {}),
    ...(applied.to ? { to: new Date(`${applied.to}T23:59:59.999Z`).toISOString() } : {}),
    page,
    limit: PAGE_LIMIT,
  };

  const { data, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: queryKeys.auditLogs(queryParams),
    queryFn: () => api.getAdminAuditLogs(queryParams),
    enabled: isOpen,
    staleTime: 15_000,
  });

  const handleApply = (e: React.FormEvent) => {
    e.preventDefault();
    triggerHaptic('selection');
    setPage(1);
    setApplied({ ...draft });
  };

  const handleReset = () => {
    triggerHaptic('light');
    setDraft(EMPTY_FILTERS);
    setApplied(EMPTY_FILTERS);
    setPage(1);
  };

  const hasActiveFilters =
    Boolean(applied.action) ||
    applied.actor !== '' ||
    Boolean(applied.targetTelegramId.trim()) ||
    Boolean(applied.from) ||
    Boolean(applied.to);

  const items = data?.items ?? [];
  const totalPages = data?.totalPages ?? 1;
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
    >
      <div className="space-y-4">
        {/* Filter Form */}
        <form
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
                dir="ltr"
                inputMode="numeric"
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
              {hasActiveFilters && (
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

        {/* Summary Strip */}
        <div className="flex items-center justify-between gap-2 px-1">
          <Badge variant="neutral" size="xs" className="tnum">
            {t('admin.auditLogs.totalEvents', { count: formatNumber(total) })}
          </Badge>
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
        ) : isLoading ? (
          <SkeletonList count={4} />
        ) : items.length === 0 ? (
          <div className="py-10 text-center text-xs text-ink-muted">
            {t('admin.auditLogs.empty')}
          </div>
        ) : (
          <div className="space-y-2">
            {items.map((entry) => {
              const formatted = formatAuditEntry(entry, locale);
              const actorDisplay = formatted.isSystem
                ? t('admin.auditLogs.filterActorSystem')
                : entry.actorUsername
                  ? `@${entry.actorUsername} (#${formatId(entry.actorTelegramId)})`
                  : entry.actorFirstName
                    ? `${entry.actorFirstName} (#${formatId(entry.actorTelegramId)})`
                    : `#${formatId(entry.actorTelegramId)}`;

              return (
                <article
                  key={entry.id}
                  className="p-3 sm:p-3.5 rounded-tile border border-line bg-surface-2 space-y-2 text-xs"
                >
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <IconTile tone={formatted.tone} size="sm" className="shrink-0 mt-0.5">
                        <History />
                      </IconTile>
                      <div className="space-y-1 min-w-0">
                        <div className="font-semibold text-xs sm:text-sm text-ink leading-snug">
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
                                className="px-1.5 py-0.5 rounded bg-surface-3/80 text-ink-soft tnum"
                              >
                                {detail}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 flex-wrap pt-1.5 border-t border-line/70 text-[11px] tnum text-ink-muted">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span>
                        {t('admin.auditLogs.actorLabel')}{' '}
                        <strong className="font-medium text-ink-soft">{actorDisplay}</strong>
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
                              {t('admin.auditLogs.targetLabel')}{' '}
                              <bdi dir="ltr">
                                {entry.targetUsername
                                  ? `@${entry.targetUsername}`
                                  : `#${formatId(entry.targetTelegramId)}`}
                              </bdi>
                            </span>
                          </button>
                        ) : (
                          <span>
                            {t('admin.auditLogs.targetLabel')}{' '}
                            <bdi dir="ltr" className="text-ink-soft font-medium">
                              #{formatId(entry.targetTelegramId)}
                            </bdi>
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

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between gap-2 pt-2 border-t border-line">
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
        )}
      </div>
    </Modal>
  );
};
