import React, { useEffect, useState } from 'react';
import { Search, X, RefreshCw, Loader2, Inbox } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { api } from '@/shared/lib/api.js';
import { mapApiErrorToMessage } from '@/shared/lib/errorMessages.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { Button } from '@/shared/components/ui/Button.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';
import { EmptyState } from '@/shared/components/ui/EmptyState.js';
import { Pagination } from '@/shared/components/ui/Pagination.js';
import { ForAppDepositCard } from './ForAppDepositCard.js';

type DepositFilter = 'unmatched' | 'matched' | 'dismissed' | 'all';

interface ForAppDepositsTabProps {
  isOpen: boolean;
  unmatchedCountFallback: number;
  onNotify: (message: string, type?: 'success' | 'error') => void;
  onInspectUser?: (telegramId: number) => void;
}

export const ForAppDepositsTab: React.FC<ForAppDepositsTabProps> = ({
  isOpen,
  unmatchedCountFallback,
  onNotify,
  onInspectUser,
}) => {
  const { t } = useLanguage();
  const { formatNumber } = useFormatters();
  const { triggerHaptic } = useHaptic();
  const queryClient = useQueryClient();

  const [filter, setFilter] = useState<DepositFilter>('unmatched');
  const [page, setPage] = useState(1);
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [activeDepositId, setActiveDepositId] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 280);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const {
    data: depositsData,
    isLoading,
    isFetching,
    isError,
    refetch,
  } = useQuery({
    queryKey: queryKeys.forappDeposits({
      page,
      status: filter,
      ...(debouncedSearch ? { search: debouncedSearch } : {}),
    }),
    queryFn: () =>
      api.getAdminForAppDeposits({
        page,
        limit: 10,
        status: filter,
        ...(debouncedSearch ? { search: debouncedSearch } : {}),
      }),
    enabled: isOpen,
  });

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: ['admin', 'forappDeposits'] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.paymentGateways });
    void queryClient.invalidateQueries({ queryKey: ['admin', 'receipts'] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.stats });
    void queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
    void queryClient.invalidateQueries({ queryKey: ['admin', 'userDossier'] });
  };

  const matchMutation = useMutation({
    mutationFn: (payload: {
      id: string;
      target?: string;
      targetTelegramId?: number;
      relatedOrderId?: string;
      overrideAmountToman?: number;
    }) => {
      setActiveDepositId(payload.id);
      return api.matchAdminForAppDeposit(payload.id, {
        ...(payload.target ? { target: payload.target } : {}),
        ...(payload.targetTelegramId ? { targetTelegramId: payload.targetTelegramId } : {}),
        ...(payload.relatedOrderId ? { relatedOrderId: payload.relatedOrderId } : {}),
        ...(payload.overrideAmountToman
          ? { overrideAmountToman: payload.overrideAmountToman }
          : {}),
      });
    },
    onSuccess: () => {
      invalidateAll();
      triggerHaptic('success');
      onNotify(t('admin.paymentGateways.depositMatchedNotify'), 'success');
    },
    onError: (err: unknown) => {
      triggerHaptic('error');
      onNotify(mapApiErrorToMessage(err, t, 'common.error'), 'error');
    },
    onSettled: () => setActiveDepositId(null),
  });

  const dismissMutation = useMutation({
    mutationFn: (id: string) => {
      setActiveDepositId(id);
      return api.dismissAdminForAppDeposit(id);
    },
    onSuccess: () => {
      invalidateAll();
      triggerHaptic('light');
      onNotify(t('admin.paymentGateways.depositDismissedNotify'), 'success');
    },
    onError: (err: unknown) => {
      triggerHaptic('error');
      onNotify(mapApiErrorToMessage(err, t, 'common.error'), 'error');
    },
    onSettled: () => setActiveDepositId(null),
  });

  const counts = depositsData?.counts;
  const unmatchedCount =
    counts?.unmatched ?? depositsData?.unmatchedCount ?? unmatchedCountFallback;

  return (
    <div className="space-y-3">
      {/* Status Filter Segmented Bar with Live Counts */}
      <SegmentedControl
        value={filter}
        onChange={(next) => {
          triggerHaptic('selection');
          setFilter(next);
          setPage(1);
        }}
        ariaLabel={t('admin.paymentGateways.tabDeposits')}
        options={[
          {
            id: 'unmatched',
            label: t('admin.paymentGateways.depositsFilterUnmatched'),
            count: unmatchedCount > 0 ? formatNumber(unmatchedCount) : null,
            tone: 'warn',
          },
          {
            id: 'matched',
            label: t('admin.paymentGateways.depositsFilterMatched'),
            count: counts && counts.matched > 0 ? formatNumber(counts.matched) : null,
            tone: 'ok',
          },
          {
            id: 'dismissed',
            label: t('admin.paymentGateways.depositsFilterDismissed'),
            count: counts && counts.dismissed > 0 ? formatNumber(counts.dismissed) : null,
            tone: 'default',
          },
          {
            id: 'all',
            label: t('admin.paymentGateways.depositsFilterAll'),
            tone: 'brand',
          },
        ]}
      />

      {/* Semantic Search Landmark + Refresh */}
      <search className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search className="w-4 h-4 absolute top-1/2 -translate-y-1/2 start-3 pointer-events-none text-ink-muted" />
          <input
            type="search"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder={t('admin.paymentGateways.depositsSearchPlaceholder')}
            aria-label={t('admin.paymentGateways.depositsSearchPlaceholder')}
            className="w-full h-10 ps-9 pe-9 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs text-ink placeholder:text-ink-muted rs-focus"
          />
          {searchInput && (
            <button
              type="button"
              onClick={() => setSearchInput('')}
              aria-label={t('common.clearSearch')}
              className="absolute top-1/2 -translate-y-1/2 end-1.5 w-7 h-7 inline-flex items-center justify-center rounded-full text-ink-muted hover:text-ink cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={() => {
            triggerHaptic('light');
            void refetch();
          }}
          aria-label={t('common.refresh')}
          className="h-10 w-10 px-0 shrink-0"
        >
          <RefreshCw className={`w-4 h-4 ${isFetching ? 'animate-spin' : ''}`} />
        </Button>
      </search>

      {isLoading ? (
        <div className="py-10 flex items-center justify-center">
          <Loader2 className="w-5 h-5 animate-spin text-brand-fg" />
        </div>
      ) : isError && !depositsData ? (
        <AlertBanner
          tone="danger"
          action={
            <Button
              type="button"
              size="xs"
              variant="secondary"
              icon={<RefreshCw className="w-3.5 h-3.5" />}
              onClick={() => void refetch()}
            >
              {t('common.retry')}
            </Button>
          }
        >
          {t('common.networkError')}
        </AlertBanner>
      ) : !depositsData || depositsData.items.length === 0 ? (
        <EmptyState
          icon={<Inbox className="w-6 h-6" />}
          title={t('admin.paymentGateways.depositsEmpty')}
          description={
            filter === 'unmatched'
              ? t('admin.paymentGateways.depositsEmptyUnmatchedHint')
              : undefined
          }
          className="py-8"
        />
      ) : (
        <div className="space-y-2.5">
          {depositsData.items.map((dep) => (
            <ForAppDepositCard
              key={dep.id}
              deposit={dep}
              isMatching={matchMutation.isPending && activeDepositId === dep.id}
              isDismissing={dismissMutation.isPending && activeDepositId === dep.id}
              onMatch={(payload) => matchMutation.mutate(payload)}
              onDismiss={(id) => dismissMutation.mutate(id)}
              onInspectUser={onInspectUser}
            />
          ))}

          <Pagination
            page={depositsData.page}
            totalPages={depositsData.totalPages}
            prevLabel={t('admin.users.paginationPrev')}
            nextLabel={t('admin.users.paginationNext')}
            pageLabel={t('admin.users.paginationPage')
              .replace('{page}', formatNumber(depositsData.page))
              .replace('{totalPages}', formatNumber(depositsData.totalPages))}
            onPageChange={setPage}
          />
        </div>
      )}
    </div>
  );
};
