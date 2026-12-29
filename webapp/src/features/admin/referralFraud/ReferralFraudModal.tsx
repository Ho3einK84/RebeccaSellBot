import React, { useEffect, useState } from 'react';
import { ShieldAlert, Check, X, Loader2, Sliders, AlertTriangle } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';

interface ReferralFraudModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
  onInspectUser?: (telegramId: number) => void;
}

export const ReferralFraudModal: React.FC<ReferralFraudModalProps> = ({
  isOpen,
  onClose,
  onNotify,
  onInspectUser,
}) => {
  const { t } = useLanguage();
  const { formatMoney, formatNumber, formatIsoDate } = useFormatters();
  const queryClient = useQueryClient();

  const [statusFilter, setStatusFilter] = useState<'open' | 'approved' | 'rejected' | 'settings'>(
    'open'
  );
  const [burstMax, setBurstMax] = useState('5');
  const [burstWindow, setBurstWindow] = useState('10');
  const [idleMin, setIdleMin] = useState('10');

  const queryStatus = statusFilter === 'settings' ? 'open' : statusFilter;
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: queryKeys.referralFraud(queryStatus, 1),
    queryFn: () => api.getAdminReferralFraud({ status: queryStatus, page: 1, limit: 30 }),
    enabled: isOpen,
  });

  useEffect(() => {
    if (data?.settings) {
      setBurstMax(String(data.settings.burstMaxSignups));
      setBurstWindow(String(data.settings.burstWindowMinutes));
      setIdleMin(String(data.settings.idleMinInvited));
    }
  }, [data?.settings]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['admin', 'referralFraud'] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.modulesSummary });
  };

  const approveMutation = useMutation({
    mutationFn: (id: string) => api.approveAdminReferralFraudFlag(id, true),
    onSuccess: () => {
      invalidate();
      onNotify(t('admin.referralFraud.approvedNotify'), 'success');
    },
    onError: (err: Error) => onNotify(err.message || t('common.error'), 'error'),
  });

  const rejectMutation = useMutation({
    mutationFn: (id: string) => api.rejectAdminReferralFraudFlag(id),
    onSuccess: () => {
      invalidate();
      onNotify(t('admin.referralFraud.rejectedNotify'), 'success');
    },
    onError: (err: Error) => onNotify(err.message || t('common.error'), 'error'),
  });

  const settingsMutation = useMutation({
    mutationFn: api.updateAdminReferralFraudSettings,
    onSuccess: () => {
      invalidate();
      onNotify(t('admin.referralFraud.settingsSavedNotify'), 'success');
    },
    onError: (err: Error) => onNotify(err.message || t('common.error'), 'error'),
  });

  if (!isOpen) return null;

  const items = data?.items ?? [];
  const settings = data?.settings;
  const isBusy =
    approveMutation.isPending || rejectMutation.isPending || settingsMutation.isPending;

  const handleSaveThresholds = (e: React.FormEvent) => {
    e.preventDefault();
    const bMax = Number(normalizeInputDigits(burstMax));
    const bWin = Number(normalizeInputDigits(burstWindow));
    const iMin = Number(normalizeInputDigits(idleMin));
    settingsMutation.mutate({
      ...(Number.isSafeInteger(bMax) && bMax >= 2 ? { burstMaxSignups: bMax } : {}),
      ...(Number.isSafeInteger(bWin) && bWin >= 1 ? { burstWindowMinutes: bWin } : {}),
      ...(Number.isSafeInteger(iMin) && iMin >= 2 ? { idleMinInvited: iMin } : {}),
    });
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t('admin.referralFraud.title')}
      subtitle={t('admin.referralFraud.subtitle')}
      icon={
        <IconTile tone="danger" size="sm">
          <ShieldAlert />
        </IconTile>
      }
      maxWidth="lg"
      footer={
        <Button type="button" variant="secondary" block onClick={onClose}>
          {t('common.close')}
        </Button>
      }
    >
      {isLoading ? (
        <div className="py-12 flex flex-col items-center justify-center gap-2">
          <Loader2 className="w-6 h-6 animate-spin text-brand-fg" />
          <span className="text-xs text-ink-muted">{t('common.loading')}</span>
        </div>
      ) : (
        <div className="space-y-4 text-start">
          {isError && (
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
          )}

          <SegmentedControl
            value={statusFilter}
            onChange={setStatusFilter}
            ariaLabel={t('admin.referralFraud.title')}
            options={[
              {
                id: 'open',
                label: t('admin.referralFraud.tabOpen'),
                icon: AlertTriangle,
                count: formatNumber(data?.openCount ?? 0),
                tone: 'warn',
              },
              {
                id: 'approved',
                label: t('admin.referralFraud.tabApproved'),
                icon: Check,
              },
              {
                id: 'rejected',
                label: t('admin.referralFraud.tabRejected'),
                icon: X,
              },
              {
                id: 'settings',
                label: t('admin.referralFraud.tabSettings'),
                icon: Sliders,
              },
            ]}
          />

          {statusFilter === 'settings' ? (
            <form onSubmit={handleSaveThresholds} className="space-y-3">
              <Card subCard padding="md" className="flex items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <span className="text-xs font-semibold text-ink block">
                    {t('admin.referralFraud.enabledLabel')}
                  </span>
                  <span className="text-[11px] text-ink-muted block">
                    {t('admin.referralFraud.enabledDesc')}
                  </span>
                </div>
                <Switch
                  checked={Boolean(settings?.enabled)}
                  disabled={isBusy}
                  onChange={(next) => settingsMutation.mutate({ enabled: next })}
                  ariaLabel={t('admin.referralFraud.enabledLabel')}
                />
              </Card>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-ink block">
                    {t('admin.referralFraud.burstMaxLabel')}
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    dir="ltr"
                    value={burstMax}
                    onChange={(e) => setBurstMax(e.target.value)}
                    className="w-full h-10 px-3 rounded-tile border border-line bg-surface text-ink tnum text-sm outline-none rs-focus"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-ink block">
                    {t('admin.referralFraud.burstWindowLabel')}
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    dir="ltr"
                    value={burstWindow}
                    onChange={(e) => setBurstWindow(e.target.value)}
                    className="w-full h-10 px-3 rounded-tile border border-line bg-surface text-ink tnum text-sm outline-none rs-focus"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-semibold text-ink block">
                    {t('admin.referralFraud.idleMinLabel')}
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    dir="ltr"
                    value={idleMin}
                    onChange={(e) => setIdleMin(e.target.value)}
                    className="w-full h-10 px-3 rounded-tile border border-line bg-surface text-ink tnum text-sm outline-none rs-focus"
                  />
                </div>
              </div>

              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={settingsMutation.isPending}
                disabled={isBusy}
                block
              >
                {t('common.save')}
              </Button>
            </form>
          ) : items.length === 0 ? (
            <Card subCard padding="md" className="text-center py-6">
              <p className="text-xs text-ink-muted m-0">{t('admin.referralFraud.empty')}</p>
            </Card>
          ) : (
            <div className="space-y-2.5">
              {items.map((flag) => (
                <Card key={flag.id} subCard padding="md" className="space-y-2.5">
                  <div className="flex items-start justify-between gap-2 flex-wrap">
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <button
                          type="button"
                          onClick={() => {
                            if (onInspectUser) {
                              onClose();
                              onInspectUser(flag.referrerTelegramId);
                            }
                          }}
                          className="font-mono text-xs font-semibold text-brand-fg hover:underline cursor-pointer"
                        >
                          {flag.referrerUsername
                            ? `@${flag.referrerUsername}`
                            : `#${flag.referrerTelegramId}`}
                        </button>
                        <Badge
                          variant={flag.reason === 'burst_signups' ? 'error' : 'warning'}
                          size="xs"
                        >
                          {flag.reason === 'burst_signups'
                            ? t('admin.referralFraud.reasonBurst')
                            : t('admin.referralFraud.reasonIdle')}
                        </Badge>
                        {flag.heldAmount > 0 && (
                          <Badge variant="info" size="xs" className="tnum">
                            {t('admin.referralFraud.heldAmountBadge', {
                              amount: formatMoney(flag.heldAmount),
                              currency: t('common.currency'),
                            })}
                          </Badge>
                        )}
                      </div>
                      <span className="text-[11px] text-ink-muted tnum block">
                        #{flag.referrerTelegramId} · {formatIsoDate(flag.createdAt)}
                      </span>
                    </div>

                    {flag.status === 'open' && (
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="success"
                          disabled={isBusy}
                          loading={approveMutation.isPending}
                          onClick={() => approveMutation.mutate(flag.id)}
                        >
                          <Check className="w-3 h-3" />
                          <span>{t('admin.referralFraud.approveBtn')}</span>
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="danger"
                          disabled={isBusy}
                          loading={rejectMutation.isPending}
                          onClick={() => rejectMutation.mutate(flag.id)}
                        >
                          <X className="w-3 h-3" />
                          <span>{t('admin.referralFraud.rejectBtn')}</span>
                        </Button>
                      </div>
                    )}
                  </div>
                </Card>
              ))}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
};
