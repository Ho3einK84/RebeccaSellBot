import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Trash2,
  Sparkles,
  UserSearch,
  MessageSquareText,
  ChevronDown,
  AlertTriangle,
  Clock,
  Building2,
  SlidersHorizontal,
  User,
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { api } from '@/shared/lib/api.js';
import { parseSafeCurrencyInput } from '@/shared/lib/formatters.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { Button } from '@/shared/components/ui/Button.js';
import type {
  AdminForAppDepositCandidateDto,
  AdminForAppDepositDto,
} from '@/shared/types/admin.js';

interface ForAppDepositCardProps {
  deposit: AdminForAppDepositDto;
  isMatching: boolean;
  isDismissing: boolean;
  onMatch: (payload: {
    id: string;
    target?: string;
    targetTelegramId?: number;
    relatedOrderId?: string;
    overrideAmountToman?: number;
  }) => void;
  onDismiss: (id: string) => void;
  onInspectUser?: (telegramId: number) => void;
}

function formatShortId(id: string): string {
  const m = id.match(/_([a-zA-Z0-9]{4,8})$/u);
  if (m) return m[1]!;
  return id.length > 8 ? id.slice(-6) : id;
}

function formatUserLabel(user: {
  firstName?: string | null;
  lastName?: string | null;
  username?: string | null;
  telegramId: number;
}): string {
  const full = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
  if (full && user.username) return `${full} (@${user.username})`;
  if (full) return full;
  if (user.username) return `@${user.username}`;
  return String(user.telegramId);
}

function parseOverrideAmount(raw: string): number | undefined {
  const parsed = parseSafeCurrencyInput(raw);
  return parsed !== null ? parsed : undefined;
}

export const ForAppDepositCard: React.FC<ForAppDepositCardProps> = ({
  deposit,
  isMatching,
  isDismissing,
  onMatch,
  onDismiss,
  onInspectUser,
}) => {
  const { t, locale } = useLanguage();
  const { formatMoney, formatNumber, formatIsoDate } = useFormatters();
  const { triggerHaptic } = useHaptic();

  const candidates = useMemo(() => deposit.candidates ?? [], [deposit.candidates]);
  const hasCandidates = deposit.status === 'unmatched' && candidates.length > 0;

  const [selectedCandidateOrderId, setSelectedCandidateOrderId] = useState<string>(
    candidates[0]?.orderId ?? ''
  );
  const [showManualPicker, setShowManualPicker] = useState<boolean>(!hasCandidates);
  const [manualQuery, setManualQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [pickedUser, setPickedUser] = useState<{
    telegramId: number;
    label: string;
  } | null>(null);
  const [showOverrideAmount, setShowOverrideAmount] = useState(false);
  const [overrideAmountRaw, setOverrideAmountRaw] = useState('');
  const [confirmDismiss, setConfirmDismiss] = useState(false);
  const [pendingMatchConfirm, setPendingMatchConfirm] = useState<{
    label: string;
    payload: {
      id: string;
      target?: string;
      targetTelegramId?: number;
      relatedOrderId?: string;
      overrideAmountToman?: number;
    };
  } | null>(null);

  useEffect(() => {
    if (candidates.length > 0 && !candidates.some((c) => c.orderId === selectedCandidateOrderId)) {
      setSelectedCandidateOrderId(candidates[0]!.orderId);
    }
  }, [candidates, selectedCandidateOrderId]);

  useEffect(() => {
    const trimmed = manualQuery.trim();
    if (!trimmed) {
      setDebouncedQuery('');
      return;
    }
    const timer = setTimeout(() => setDebouncedQuery(trimmed), 260);
    return () => clearTimeout(timer);
  }, [manualQuery]);

  const { data: userSearchRes, isFetching: isSearchingUsers } = useQuery({
    queryKey: ['admin', 'forappUserSearch', debouncedQuery],
    queryFn: () => api.getAdminUsers({ page: 1, limit: 5, search: debouncedQuery }),
    enabled: deposit.status === 'unmatched' && showManualPicker && debouncedQuery.length >= 2,
    staleTime: 15_000,
  });

  const selectedCandidate: AdminForAppDepositCandidateDto | undefined =
    candidates.find((c) => c.orderId === selectedCandidateOrderId) ?? candidates[0];

  const statusLabel =
    deposit.status === 'matched'
      ? t('admin.paymentGateways.depositStatusMatched')
      : deposit.status === 'manual_matched'
        ? t('admin.paymentGateways.depositStatusManual')
        : deposit.status === 'unmatched'
          ? t('admin.paymentGateways.depositStatusUnmatched')
          : deposit.status === 'dismissed'
            ? t('admin.paymentGateways.depositStatusDismissed')
            : t('admin.paymentGateways.depositStatusIgnored');

  const statusVariant =
    deposit.status === 'matched' || deposit.status === 'manual_matched'
      ? 'success'
      : deposit.status === 'unmatched'
        ? 'warning'
        : 'neutral';

  const reasonKeyMap = {
    exact_requested_amount: 'admin.paymentGateways.reasonExactRequested',
    late_or_cancelled_order: 'admin.paymentGateways.reasonLateOrCancelled',
    rial_instead_of_toman: 'admin.paymentGateways.reasonRialMistake',
    extra_zero_rial: 'admin.paymentGateways.reasonExtraZero',
    near_forapp_order: 'admin.paymentGateways.reasonNearAmount',
    bank_mismatch: 'admin.paymentGateways.reasonBankMismatch',
    card_mismatch: 'admin.paymentGateways.reasonCardMismatch',
    auto_round_matched: 'admin.paymentGateways.reasonAutoRoundMatched',
  } as const;
  type ReasonCode = keyof typeof reasonKeyMap;
  const reasonLabel =
    deposit.correlationReason && deposit.correlationReason in reasonKeyMap
      ? t(reasonKeyMap[deposit.correlationReason as ReasonCode])
      : null;

  const formatDelta = (seconds: number): string => {
    const safe = Math.max(0, Math.round(seconds));
    if (safe < 60) {
      return locale === 'fa' ? `${formatNumber(safe)} ثانیه بعد` : `${safe}s after`;
    }
    const mins = Math.floor(safe / 60);
    if (mins < 60) {
      return locale === 'fa' ? `${formatNumber(mins)} دقیقه بعد` : `${mins}m after`;
    }
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    if (locale === 'fa') {
      return rem > 0
        ? `${formatNumber(hrs)} ساعت و ${formatNumber(rem)} دقیقه بعد`
        : `${formatNumber(hrs)} ساعت بعد`;
    }
    return rem > 0 ? `${hrs}h ${rem}m after` : `${hrs}h after`;
  };

  const currency = t('common.currency');
  const overrideRawTrimmed = overrideAmountRaw.trim();
  const overrideAmountToman = showOverrideAmount
    ? parseOverrideAmount(overrideRawTrimmed)
    : undefined;
  const isOverrideInvalid =
    showOverrideAmount && overrideRawTrimmed.length > 0 && overrideAmountToman === undefined;
  const creditAmountPreview = overrideAmountToman ?? deposit.amountToman;
  const searchResults = userSearchRes?.users ?? [];

  const handleQuickMatch = (cand: AdminForAppDepositCandidateDto) => {
    if (isOverrideInvalid) return;
    triggerHaptic('selection');
    setPendingMatchConfirm({
      label: formatUserLabel(cand),
      payload: {
        id: deposit.id,
        targetTelegramId: cand.telegramId,
        relatedOrderId: cand.orderId,
        ...(overrideAmountToman ? { overrideAmountToman } : {}),
      },
    });
  };

  const handleManualMatchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isOverrideInvalid) return;
    if (pickedUser) {
      triggerHaptic('selection');
      setPendingMatchConfirm({
        label: pickedUser.label,
        payload: {
          id: deposit.id,
          targetTelegramId: pickedUser.telegramId,
          ...(overrideAmountToman ? { overrideAmountToman } : {}),
        },
      });
      return;
    }
    const trimmed = manualQuery.trim();
    if (!trimmed) return;
    triggerHaptic('selection');
    setPendingMatchConfirm({
      label: trimmed,
      payload: {
        id: deposit.id,
        target: trimmed,
        ...(overrideAmountToman ? { overrideAmountToman } : {}),
      },
    });
  };

  const confirmPendingMatch = () => {
    if (!pendingMatchConfirm || isMatching) return;
    triggerHaptic('medium');
    onMatch(pendingMatchConfirm.payload);
    setPendingMatchConfirm(null);
  };

  return (
    <article
      className={`rounded-card border p-4 space-y-3 text-start transition-colors ${
        deposit.status === 'unmatched'
          ? 'bg-surface border-warn/35 shadow-[0_1px_2px_rgba(0,0,0,0.03)]'
          : 'rs-surface-plain border-line'
      }`}
    >
      {/* Card Header: Amount + Status + Reason + Bank/Time */}
      <header className="flex items-start justify-between gap-2.5 flex-wrap">
        <div className="space-y-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <bdi dir="ltr" className="text-base font-extrabold tnum text-ink tracking-tight">
              {deposit.amountToman !== null
                ? formatMoney(deposit.amountToman)
                : formatNumber(deposit.amountRial)}
            </bdi>
            <span className="text-xs font-medium text-ink-muted">
              {deposit.amountToman !== null ? currency : t('admin.paymentGateways.rialUnit')}
            </span>
            <Badge variant={statusVariant} size="xs" dot>
              {statusLabel}
            </Badge>
            {reasonLabel && (
              <Badge
                variant={
                  deposit.correlationReason === 'auto_round_matched'
                    ? 'info'
                    : deposit.status === 'unmatched'
                      ? 'warning'
                      : 'neutral'
                }
                size="xs"
              >
                {reasonLabel}
              </Badge>
            )}
          </div>

          <div className="flex items-center gap-2 text-[11px] text-ink-muted flex-wrap tnum">
            <span className="font-mono text-ink-soft">#{formatShortId(deposit.id)}</span>
            {deposit.bank && (
              <span className="inline-flex items-center gap-1">
                <Building2 className="w-3 h-3 shrink-0" />
                {deposit.bank}
              </span>
            )}
            <span>
              <bdi dir="ltr">{formatNumber(deposit.amountRial)}</bdi>{' '}
              {t('admin.paymentGateways.rialUnit')}
            </span>
            <span className="inline-flex items-center gap-1">
              <Clock className="w-3 h-3 shrink-0" />
              {formatIsoDate(deposit.receivedAt ?? deposit.createdAt)}
            </span>
          </div>
        </div>

        {/* Matched User Chip for Completed Deposits */}
        {deposit.matchedTelegramId && (
          <button
            type="button"
            disabled={!onInspectUser}
            onClick={() => onInspectUser?.(deposit.matchedTelegramId!)}
            className="inline-flex items-center gap-1.5 rounded-full border border-info/30 bg-info-soft px-2.5 h-7 text-[11px] font-semibold text-info-fg hover:bg-info/15 disabled:cursor-default cursor-pointer rs-focus shrink-0"
          >
            <User className="w-3 h-3 shrink-0" />
            <span className="max-w-[160px] truncate">
              {deposit.matchedUser
                ? formatUserLabel(deposit.matchedUser)
                : `UID ${deposit.matchedTelegramId}`}
            </span>
          </button>
        )}
      </header>

      {/* Smart Match Suggestion Panel (Unmatched Deposits with Candidates) */}
      {hasCandidates && selectedCandidate && (
        <div className="rounded-tile border border-brand/25 bg-brand-soft/45 p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-brand-fg">
              <Sparkles className="w-3.5 h-3.5 shrink-0" />
              <span>
                {candidates.length > 1
                  ? t('admin.paymentGateways.smartCandidatesTitle').replace(
                      '{count}',
                      formatNumber(candidates.length)
                    )
                  : t('admin.paymentGateways.smartSuggestionTitle')}
              </span>
            </div>
            <Badge
              variant={selectedCandidate.confidence === 'high' ? 'success' : 'warning'}
              size="xs"
            >
              {selectedCandidate.confidence === 'high'
                ? t('admin.paymentGateways.confidenceHigh')
                : t('admin.paymentGateways.confidenceMedium')}
            </Badge>
          </div>

          {/* Choice Cards when 1+ candidates exist */}
          <div className="space-y-1.5">
            {candidates.map((cand) => {
              const isSelected = cand.orderId === selectedCandidate.orderId;
              const labelName = formatUserLabel(cand);
              return (
                <label
                  key={cand.orderId}
                  className={`flex items-start gap-2.5 rounded-ctl border-2 p-2.5 transition-colors cursor-pointer bg-surface/90 ${
                    isSelected ? 'border-brand' : 'border-transparent hover:border-line-strong'
                  }`}
                >
                  {candidates.length > 1 && (
                    <input
                      type="radio"
                      name={`forapp-cand-${deposit.id}`}
                      checked={isSelected}
                      onChange={() => {
                        triggerHaptic('selection');
                        setSelectedCandidateOrderId(cand.orderId);
                      }}
                      className="mt-0.5 accent-brand shrink-0"
                    />
                  )}
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                        <span className="text-xs font-bold text-ink truncate">{labelName}</span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.preventDefault();
                            onInspectUser?.(cand.telegramId);
                          }}
                          className="text-[10.5px] font-mono text-brand-fg hover:underline cursor-pointer"
                        >
                          <bdi dir="ltr">{cand.telegramId}</bdi>
                        </button>
                      </div>
                      <span className="text-[10.5px] text-ink-muted tnum">
                        #{cand.orderShortId} · {formatDelta(cand.deltaSeconds)}
                      </span>
                    </div>

                    {/* Side-by-side amount comparison */}
                    <div className="grid grid-cols-3 gap-1.5 pt-1 text-[10.5px] tnum">
                      <div className="rounded bg-surface-2 px-2 py-1 border border-line/60">
                        <div className="text-ink-muted">
                          {t('admin.paymentGateways.amountRequestedLabel')}
                        </div>
                        <div className="font-semibold text-ink">
                          <bdi dir="ltr">{formatMoney(cand.requestedAmount)}</bdi>
                        </div>
                      </div>
                      <div className="rounded bg-surface-2 px-2 py-1 border border-line/60">
                        <div className="text-ink-muted">
                          {t('admin.paymentGateways.amountPayableLabel')}
                        </div>
                        <div className="font-semibold text-ink">
                          <bdi dir="ltr">{formatMoney(cand.payableAmount)}</bdi>
                        </div>
                      </div>
                      <div className="rounded bg-ok-soft/50 px-2 py-1 border border-ok/25">
                        <div className="text-ok-fg">
                          {t('admin.paymentGateways.amountDepositedLabel')}
                        </div>
                        <div className="font-bold text-ok-fg">
                          <bdi dir="ltr">
                            {deposit.amountToman !== null ? formatMoney(deposit.amountToman) : '—'}
                          </bdi>
                        </div>
                      </div>
                    </div>

                    {(cand.hasPendingReceipt || cand.hasApprovedReceipt) && (
                      <div className="flex items-center gap-1.5 text-[11px] text-warn-fg pt-0.5">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>
                          {cand.hasApprovedReceipt
                            ? t('admin.paymentGateways.candidateReceiptApprovedWarn')
                            : t('admin.paymentGateways.candidateReceiptPendingWarn')}
                        </span>
                      </div>
                    )}
                  </div>
                </label>
              );
            })}
          </div>

          {/* 1-Click Quick-Match Primary CTA */}
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-0.5">
            <Button
              type="button"
              size="sm"
              variant="primary"
              className="flex-1"
              disabled={isMatching || isOverrideInvalid || selectedCandidate.hasApprovedReceipt}
              loading={isMatching}
              onClick={() => handleQuickMatch(selectedCandidate)}
              icon={<CheckCircle2 className="w-4 h-4 shrink-0" />}
            >
              <span className="truncate">
                {t('admin.paymentGateways.quickMatchBtn').replace(
                  '{user}',
                  formatUserLabel(selectedCandidate)
                )}
              </span>
            </Button>

            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => setShowManualPicker((v) => !v)}
            >
              <UserSearch className="w-3.5 h-3.5 shrink-0" />
              <span>{t('admin.paymentGateways.pickOtherUserBtn')}</span>
            </Button>
          </div>
        </div>
      )}

      {/* Manual Live User Search Picker (Unmatched) */}
      {deposit.status === 'unmatched' && showManualPicker && (
        <form
          onSubmit={handleManualMatchSubmit}
          className="rounded-tile border border-line bg-surface-2/60 p-3 space-y-2.5"
        >
          <div className="space-y-1.5">
            <label
              htmlFor={`forapp-target-${deposit.id}`}
              className="block text-[11px] font-semibold text-ink-soft"
            >
              {t('admin.paymentGateways.depositMatchPlaceholder')}
            </label>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                id={`forapp-target-${deposit.id}`}
                type="text"
                dir="ltr"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={pickedUser ? pickedUser.label : manualQuery}
                onChange={(e) => {
                  setPickedUser(null);
                  setManualQuery(e.target.value);
                }}
                placeholder={t('admin.paymentGateways.userSearchPlaceholder')}
                className="flex-1 h-10 sm:h-9 px-2.5 rounded-ctl border border-line bg-surface text-base sm:text-xs text-ink rs-focus"
              />
              <Button
                type="submit"
                size="sm"
                variant="primary"
                disabled={(!pickedUser && !manualQuery.trim()) || isMatching || isOverrideInvalid}
                loading={isMatching}
                icon={<CheckCircle2 className="w-3.5 h-3.5" />}
              >
                <span>{t('admin.paymentGateways.depositMatchBtn')}</span>
              </Button>
            </div>
          </div>

          {/* Live User Autocomplete Chips */}
          {!pickedUser && debouncedQuery.length >= 2 && (
            <div className="space-y-1">
              {isSearchingUsers ? (
                <div className="text-[11px] text-ink-muted px-1">
                  {t('admin.paymentGateways.searchingUsers')}
                </div>
              ) : searchResults.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {searchResults.map((u) => {
                    const label = formatUserLabel({
                      telegramId: u.telegramId,
                      firstName: u.firstName,
                      lastName: u.lastName,
                      username: u.username,
                    });
                    return (
                      <button
                        key={u.telegramId}
                        type="button"
                        onClick={() => {
                          triggerHaptic('selection');
                          setPickedUser({ telegramId: u.telegramId, label });
                          setManualQuery(String(u.telegramId));
                        }}
                        className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 h-7 text-[11px] font-medium text-ink hover:border-brand/50 hover:bg-brand-soft/40 cursor-pointer transition-colors"
                      >
                        <User className="w-3 h-3 text-brand-fg shrink-0" />
                        <span className="truncate max-w-[160px]">{label}</span>
                        <span className="font-mono text-[10px] text-ink-muted">{u.telegramId}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="text-[11px] text-ink-muted px-1">
                  {t('admin.paymentGateways.noUsersFound')}
                </div>
              )}
            </div>
          )}
        </form>
      )}

      {/* Optional Amount Override & Dismiss Row (Unmatched) */}
      {deposit.status === 'unmatched' && (
        <div className="flex items-center justify-between gap-2 flex-wrap pt-1 border-t border-line/60">
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => setShowOverrideAmount((v) => !v)}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-ink-muted hover:text-ink cursor-pointer"
            >
              <SlidersHorizontal className="w-3 h-3" />
              <span>{t('admin.paymentGateways.overrideAmountToggle')}</span>
            </button>

            {showOverrideAmount && (
              <input
                type="text"
                inputMode="numeric"
                dir="ltr"
                value={overrideAmountRaw}
                onChange={(e) => setOverrideAmountRaw(e.target.value)}
                placeholder={String(deposit.amountToman ?? '')}
                aria-label={t('admin.paymentGateways.overrideAmountToggle')}
                aria-invalid={isOverrideInvalid ? 'true' : undefined}
                className={`w-36 h-9 sm:h-8 px-2.5 rounded-ctl border bg-surface-2 text-base sm:text-xs font-mono text-ink rs-focus ${
                  isOverrideInvalid ? 'border-danger' : 'border-line'
                }`}
              />
            )}
          </div>

          {pendingMatchConfirm && (
            <div className="w-full rounded-ctl border border-warn/35 bg-warn-soft/55 p-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="text-xs text-warn-fg leading-relaxed min-w-0">
                <span className="font-semibold">{pendingMatchConfirm.label}</span>
                {creditAmountPreview !== null && (
                  <>
                    {' — '}
                    <bdi dir="ltr" className="font-bold tnum">
                      {formatMoney(creditAmountPreview)}
                    </bdi>{' '}
                    {currency}
                  </>
                )}
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={isMatching}
                  onClick={() => setPendingMatchConfirm(null)}
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="success"
                  loading={isMatching}
                  onClick={confirmPendingMatch}
                >
                  {t('common.confirm')}
                </Button>
              </div>
            </div>
          )}

          {confirmDismiss ? (
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="danger"
                loading={isDismissing}
                onClick={() => onDismiss(deposit.id)}
              >
                {t('admin.paymentGateways.depositDismissConfirmBtn')}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={isDismissing}
                onClick={() => setConfirmDismiss(false)}
              >
                {t('common.cancel')}
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={isDismissing}
              onClick={() => setConfirmDismiss(true)}
            >
              <Trash2 className="w-3.5 h-3.5 text-danger-fg" />
              <span className="text-danger-fg">{t('admin.paymentGateways.depositDismissBtn')}</span>
            </Button>
          )}
        </div>
      )}

      {/* Expandable Raw Bank SMS (searchable via browser Find-in-page) */}
      {deposit.rawBody && (
        <details className="group rounded-ctl border border-line/60 bg-surface-2/70 px-2.5 py-1.5">
          <summary className="list-none flex items-center justify-between gap-2 text-[11px] font-medium text-ink-muted cursor-pointer select-none">
            <span className="inline-flex items-center gap-1.5">
              <MessageSquareText className="w-3.5 h-3.5 shrink-0" />
              <span>{t('admin.paymentGateways.rawSmsLabel')}</span>
              {deposit.sender && (
                <code dir="ltr" className="text-[10px] font-mono text-ink-soft">
                  ({deposit.sender})
                </code>
              )}
            </span>
            <ChevronDown className="w-3.5 h-3.5 shrink-0 transition-transform duration-150 group-open:rotate-180" />
          </summary>
          <p className="text-[11px] text-ink-soft pt-2 mt-1.5 border-t border-line/60 m-0 leading-relaxed whitespace-pre-wrap break-words">
            {deposit.rawBody}
          </p>
        </details>
      )}
    </article>
  );
};
