import React, { useEffect, useState } from 'react';
import { UserPlus, Trash2, Clock, Check } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Input, Select } from '@/shared/components/ui/Input.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { Skeleton } from '@/shared/components/ui/Skeleton.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { mapApiErrorToMessage } from '@/shared/lib/errorMessages.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { normalizeInputDigits, parseTopupAmountInput } from '@/shared/lib/formatters.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';

interface AddUserModalProps {
  isOpen: boolean;
  onClose: () => void;
  onUserResolved?: (telegramId: number) => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

export const AddUserModal: React.FC<AddUserModalProps> = ({
  isOpen,
  onClose,
  onUserResolved,
  onNotify,
}) => {
  const { t } = useLanguage();
  const { formatMoney, formatNumber, formatIsoDate } = useFormatters();
  const queryClient = useQueryClient();
  const currency = t('common.currency');

  const [identifier, setIdentifier] = useState('');
  const [balanceStr, setBalanceStr] = useState('');
  const [groupId, setGroupId] = useState('');
  const [groupDaysStr, setGroupDaysStr] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const { data: groupsData } = useQuery({
    queryKey: queryKeys.userGroups,
    queryFn: () => api.getAdminUserGroups(),
    enabled: isOpen,
    staleTime: 60_000,
  });

  const { data: grantsData, isLoading: loadingGrants } = useQuery({
    queryKey: queryKeys.pendingGrants,
    queryFn: () => api.getPendingUsernameGrants(false),
    enabled: isOpen,
    staleTime: 15_000,
  });

  const groups = groupsData?.groups ?? [];
  const pendingGrants = grantsData?.grants ?? [];

  useEffect(() => {
    if (!isOpen) {
      setIdentifier('');
      setBalanceStr('');
      setGroupId('');
      setGroupDaysStr('');
      setNote('');
      setError(null);
      setConfirmDeleteId(null);
    } else {
      setError(null);
    }
  }, [isOpen]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedId = normalizeInputDigits(identifier).trim();
    if (!cleanedId || submitting) return;

    const normalizedBalance = normalizeInputDigits(balanceStr)
      .trim()
      .replace(/[,٬،_\s]+/gu, '');
    let initialBalance = 0;
    if (normalizedBalance) {
      if (normalizedBalance === '0') {
        initialBalance = 0;
      } else {
        const parsedBalance = parseTopupAmountInput(balanceStr);
        if (parsedBalance <= 0) {
          setError(t('admin.addUser.initialBalanceMustBeA'));
          return;
        }
        initialBalance = parsedBalance;
      }
    }
    const normalizedDays = normalizeInputDigits(groupDaysStr).trim();
    let groupDurationDays: number | null = null;
    if (groupId && normalizedDays) {
      if (!/^\d+$/u.test(normalizedDays)) {
        setError(t('admin.addUser.groupDurationMustBeA'));
        return;
      }
      const parsedDays = Number.parseInt(normalizedDays, 10);
      if (!Number.isSafeInteger(parsedDays) || parsedDays < 1 || parsedDays > 3650) {
        setError(t('admin.addUser.groupDurationMustBeBetween'));
        return;
      }
      groupDurationDays = parsedDays;
    }

    setSubmitting(true);
    setError(null);
    try {
      const res = await api.createOrGrantUser({
        identifier: cleanedId,
        initialBalance,
        groupId: groupId || null,
        groupDurationDays,
        note: note.trim() || null,
      });

      if (res.mode === 'existing_user' || res.mode === 'created_by_id') {
        onNotify(
          res.mode === 'existing_user'
            ? t('admin.addUser.existingUserUpdated')
            : t('admin.addUser.userCreatedByTelegramId'),
          'success'
        );
        if (res.user?.telegramId) {
          onUserResolved?.(res.user.telegramId);
        }
        onClose();
      } else {
        onNotify(t('admin.addUser.preRegistrationSavedWillAuto'), 'success');
        setIdentifier('');
        setBalanceStr('');
        setGroupId('');
        setGroupDaysStr('');
        setNote('');
        void queryClient.invalidateQueries({ queryKey: queryKeys.pendingGrants });
      }
    } catch (err: unknown) {
      setError(mapApiErrorToMessage(err, t, 'admin.addUser.operationFailed'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteGrant = async (id: string) => {
    setDeletingId(id);
    try {
      await api.deletePendingUsernameGrant(id);
      setConfirmDeleteId(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.pendingGrants });
      onNotify(t('admin.addUser.pendingGrantDeleted'), 'success');
    } catch {
      onNotify(t('admin.addUser.failedToDelete'), 'error');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="lg"
      title={t('admin.addUser.addPreRegisterUser')}
      subtitle={t('admin.addUser.preRegisteredGrantsAutoApply')}
      icon={
        <IconTile tone="brand" size="sm">
          <UserPlus />
        </IconTile>
      }
      footer={
        <div className="flex items-center gap-2">
          <Button type="button" variant="secondary" className="flex-1" onClick={onClose}>
            {t('admin.addUser.close')}
          </Button>
          <Button
            type="submit"
            form="add-user-grant-form"
            variant="primary"
            className="flex-1"
            loading={submitting}
            disabled={!identifier.trim() || submitting}
            icon={<Check className="w-3.5 h-3.5" />}
          >
            <span>{t('admin.addUser.saveApply')}</span>
          </Button>
        </div>
      }
    >
      <div className="space-y-4 text-start">
        <form id="add-user-grant-form" onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
          <div className="space-y-1">
            <label className="text-xs font-semibold text-ink block">
              {t('admin.addUser.telegramUsernameOrNumericId')}
            </label>
            <Input
              dir="ltr"
              required
              placeholder={t('admin.addUser.usernameOr123456789')}
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-xs font-semibold text-ink block">
                {t('admin.addUser.initialBalanceOptional', { v0: currency })}
              </label>
              <Input
                dir="ltr"
                inputMode="numeric"
                placeholder="0"
                value={balanceStr}
                onChange={(e) => setBalanceStr(e.target.value)}
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-semibold text-ink block">
                {t('admin.addUser.userGroupVipOptional')}
              </label>
              <Select value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                <option value="">{t('admin.addUser.none')}</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.badge ? `${g.badge} ` : ''}
                    {g.name}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          {groupId && (
            <div className="space-y-1">
              <label className="text-xs font-semibold text-ink block">
                {t('admin.addUser.groupDurationDaysEmptyPermanent')}
              </label>
              <Input
                dir="ltr"
                inputMode="numeric"
                placeholder="30"
                value={groupDaysStr}
                onChange={(e) => setGroupDaysStr(e.target.value)}
              />
            </div>
          )}

          <div className="space-y-1">
            <label className="text-xs font-semibold text-ink block">
              {t('admin.addUser.noteOptional')}
            </label>
            <Input
              placeholder={t('admin.addUser.eGWelcomeCredit')}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>

          {error && <AlertBanner tone="danger">{error}</AlertBanner>}
        </form>

        {/* Pending unclaimed @username grants list */}
        <div className="pt-3 border-t border-line space-y-2.5">
          <div className="flex items-center justify-between text-xs font-semibold text-ink-soft">
            <span className="inline-flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-brand-fg" />
              <span>{t('admin.addUser.pendingFirstStartGrants')}</span>
            </span>
            <Badge variant="neutral" size="xs">
              {formatNumber(pendingGrants.length)}
            </Badge>
          </div>

          {loadingGrants ? (
            <div className="space-y-2">
              <Skeleton className="h-12 w-full rounded-ctl" />
              <Skeleton className="h-12 w-full rounded-ctl" />
            </div>
          ) : pendingGrants.length === 0 ? (
            <div className="p-3 rounded-tile bg-surface-2/70 border border-dashed border-line text-xs text-ink-muted text-center">
              {t('admin.addUser.noPendingUsernameGrants')}
            </div>
          ) : (
            <div className="space-y-2 max-h-52 overflow-y-auto">
              {pendingGrants.map((g) => (
                <div
                  key={g.id}
                  className="p-2.5 rounded-tile border border-line bg-surface-2 space-y-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <bdi dir="ltr" className="font-mono font-semibold text-brand-fg">
                          @{g.usernameLower}
                        </bdi>
                        {g.initialBalance > 0 && (
                          <Badge variant="success" size="xs">
                            <bdi dir="ltr">+{formatMoney(g.initialBalance)}</bdi> {currency}
                          </Badge>
                        )}
                        {g.groupId && (
                          <Badge variant="info" size="xs">
                            {groups.find((gr) => gr.id === g.groupId)?.name ?? g.groupId}
                            {g.groupDurationDays
                              ? t('admin.addUser.d', { v0: formatNumber(g.groupDurationDays) })
                              : ''}
                          </Badge>
                        )}
                      </div>
                      <div className="text-[10.5px] text-ink-muted truncate tnum">
                        {formatIsoDate(g.createdAt)}
                        {g.note ? ` · ${g.note}` : ''}
                      </div>
                    </div>

                    {confirmDeleteId === g.id ? (
                      <div className="flex items-center gap-1 shrink-0">
                        <Button
                          type="button"
                          size="xs"
                          variant="danger"
                          loading={deletingId === g.id}
                          onClick={() => void handleDeleteGrant(g.id)}
                        >
                          {t('admin.addUser.delete')}
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          {t('admin.addUser.cancel')}
                        </Button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(g.id)}
                        className="w-7 h-7 rounded-ctl border border-danger/25 bg-danger-soft text-danger-fg inline-flex items-center justify-center shrink-0 cursor-pointer hover:bg-danger/20 transition-colors"
                        aria-label={t('admin.addUser.deletePendingGrant')}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
};
