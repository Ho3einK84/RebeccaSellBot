import React, { useState, useMemo, useEffect } from 'react';
import {
  Wifi,
  Copy,
  Check,
  QrCode,
  ShieldCheck,
  ShoppingBag,
  Settings2,
  RefreshCw,
  Search,
  Link2,
  X,
  BookOpen,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useCopy } from '@/shared/hooks/useCopy.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import type {
  CustomVolumeSettings,
  TrialClaimResponse,
  UserConfigRecord,
  UserTrialStatus,
} from '@/shared/types/userPortal.js';
import {
  ServiceStatusDot,
  ServiceStatusBadge,
  ServiceAutoRenewBadge,
  ServiceTrafficBar,
  ServiceExpiryView,
  formatServiceCreatedDate,
  isConfigUrgent,
} from '@/features/user-portal/components/ServiceStatusTraffic.js';
import { ServiceManagementModal } from '@/features/user-portal/components/ServiceManagementModal.js';
import { ClaimSubLinkModal } from '@/features/user-portal/components/ClaimSubLinkModal.js';
import { FreeTrialBanner } from '@/features/user-portal/components/FreeTrialSection.js';
import { Button } from '@/shared/components/ui/Button.js';
import {
  LiquidButtonGroup,
  LiquidButtonGroupItem,
  LiquidButtonGroupSeparator,
  LiquidGlassButton,
} from '@/shared/components/ui/GlassPrimitives.js';
import { Card } from '@/shared/components/ui/Card.js';
import { EmptyState } from '@/shared/components/ui/EmptyState.js';
import { SectionHeader } from '@/shared/components/ui/SectionHeader.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';

interface ServicesTabProps {
  configs: UserConfigRecord[];
  botUsername?: string;
  currency?: string;
  customVolumeSettings?: CustomVolumeSettings;
  trial?: UserTrialStatus | null;
  initialConfigId?: string | null;
  onClearInitialConfig?: () => void;
  onOpenQr: (subUrl: string, configUsername: string) => void;
  onGoToShop: () => void;
  onRenewConfig?: (config: UserConfigRecord) => void;
  onTrialClaimed?: (res: TrialClaimResponse) => void;
  onOpenTutorials?: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

type ServiceFilterType = 'all' | 'active' | 'attention' | 'inactive';

export const ServicesTab: React.FC<ServicesTabProps> = ({
  configs,
  botUsername,
  currency,
  customVolumeSettings,
  trial,
  initialConfigId,
  onClearInitialConfig,
  onOpenQr,
  onGoToShop,
  onRenewConfig,
  onTrialClaimed,
  onOpenTutorials,
  onNotify,
}) => {
  const { t, locale } = useLanguage();
  const { copy, isCopied } = useCopy();
  const { triggerHaptic } = useHaptic();
  const { formatNumber } = useFormatters();
  const queryClient = useQueryClient();

  const [selectedConfigId, setSelectedConfigId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<ServiceFilterType>('all');
  const [isClaimModalOpen, setIsClaimModalOpen] = useState(false);
  const [isSyncingAll, setIsSyncingAll] = useState(false);

  useEffect(() => {
    if (initialConfigId && configs.some((c) => c.id === initialConfigId)) {
      setSelectedConfigId(initialConfigId);
      onClearInitialConfig?.();
    }
  }, [initialConfigId, configs, onClearInitialConfig]);

  const selectedConfig = useMemo(
    () => configs.find((c) => c.id === selectedConfigId) ?? null,
    [configs, selectedConfigId]
  );

  const filteredConfigs = useMemo(() => {
    const q = normalizeInputDigits(searchQuery.trim()).toLowerCase();
    const nowSec = Math.floor(Date.now() / 1000);
    return configs.filter((c) => {
      if (
        q &&
        !c.configUsername.toLowerCase().includes(q) &&
        !(c.userLabel ?? '').toLowerCase().includes(q)
      ) {
        return false;
      }
      if (statusFilter === 'active') {
        return c.panelStatus === 'active' || c.panelStatus === 'on_hold';
      }
      if (statusFilter === 'attention') {
        return isConfigUrgent(c, nowSec);
      }
      if (statusFilter === 'inactive') {
        return (
          c.panelStatus === 'disabled' || c.panelStatus === 'expired' || c.panelStatus === 'limited'
        );
      }
      return true;
    });
  }, [configs, searchQuery, statusFilter]);

  const handleCopySub = async (subUrl: string, id: string) => {
    triggerHaptic('light');
    const ok = await copy(subUrl, id);
    if (ok) {
      onNotify(t('user.services.linkCopied'), 'success');
    }
  };

  const handleQrClick = (subUrl: string, username: string) => {
    triggerHaptic('selection');
    onOpenQr(subUrl, username);
  };

  const handleManageClick = (configId: string) => {
    triggerHaptic('selection');
    setSelectedConfigId(configId);
  };

  const handleRenewClick = (config: UserConfigRecord) => {
    triggerHaptic('medium');
    onRenewConfig?.(config);
  };

  const handleSyncAll = async () => {
    if (isSyncingAll || configs.length === 0) return;
    setIsSyncingAll(true);
    triggerHaptic('light');
    try {
      const res = await api.syncAllUserConfigs();
      await queryClient.invalidateQueries({ queryKey: queryKeys.user.configs });
      triggerHaptic('success');
      onNotify(
        t('user.services.syncAllSuccess').replace('{synced}', formatNumber(res.synced)),
        'success'
      );
    } catch {
      triggerHaptic('error');
      onNotify(t('user.services.refreshFailed'), 'error');
    } finally {
      setIsSyncingAll(false);
    }
  };

  return (
    <div className="w-full flex flex-col gap-4 pb-6">
      <div className="flex flex-row items-center justify-between gap-2">
        <SectionHeader
          icon={<Wifi />}
          title={t('user.services.title')}
          count={formatNumber(configs.length)}
          className="flex-1 min-w-0"
        />

        <div className="flex items-center justify-end gap-2 shrink-0">
          <LiquidButtonGroup size="md" aria-label={t('user.services.title')}>
            <LiquidButtonGroupItem
              onClick={() => setIsClaimModalOpen(true)}
              title={t('user.services.claimLinkButton')}
              aria-label={t('user.services.claimLinkButton')}
              haptic="selection"
              className="!px-2.5 sm:!px-3.5"
            >
              <Link2 className="w-4 h-4 text-brand-fg shrink-0" />
              <span className="hidden sm:inline text-xs font-medium">
                {t('user.services.claimLinkButton')}
              </span>
            </LiquidButtonGroupItem>

            {onOpenTutorials && (
              <>
                <LiquidButtonGroupSeparator />
                <LiquidButtonGroupItem
                  onClick={onOpenTutorials}
                  title={t('user.services.tutorialsButton')}
                  aria-label={t('user.services.tutorialsButton')}
                  haptic="selection"
                  className="!px-2.5 sm:!px-3.5"
                >
                  <BookOpen className="w-4 h-4 text-info-fg shrink-0" />
                  <span className="hidden sm:inline text-xs font-medium">
                    {t('user.services.tutorialsButton')}
                  </span>
                </LiquidButtonGroupItem>
              </>
            )}

            {configs.length > 0 && (
              <>
                <LiquidButtonGroupSeparator />
                <LiquidButtonGroupItem
                  onClick={() => void handleSyncAll()}
                  disabled={isSyncingAll}
                  title={t('user.services.syncAll')}
                  aria-label={t('user.services.syncAll')}
                  className="!px-2.5 sm:!px-3.5"
                >
                  <RefreshCw
                    className={`w-4 h-4 text-brand-fg shrink-0 ${isSyncingAll ? 'animate-spin' : ''}`}
                  />
                  <span className="hidden sm:inline text-xs font-medium">
                    {t('user.services.syncAll')}
                  </span>
                </LiquidButtonGroupItem>
              </>
            )}
          </LiquidButtonGroup>

          {configs.length > 0 && (
            <>
              <span className="inline-flex sm:hidden">
                <LiquidGlassButton
                  size="md"
                  variant="primary"
                  icon={<ShoppingBag />}
                  onClick={onGoToShop}
                  title={t('user.dashboard.buyService')}
                  aria-label={t('user.dashboard.buyService')}
                />
              </span>
              <span className="hidden sm:inline-flex">
                <LiquidGlassButton
                  size="md"
                  variant="primary"
                  icon={<ShoppingBag />}
                  onClick={onGoToShop}
                >
                  {t('user.dashboard.buyService')}
                </LiquidGlassButton>
              </span>
            </>
          )}
        </div>
      </div>

      {/* Search & Status Filter Controls (shown when user has multiple services) */}
      {configs.length >= 2 && (
        <div className="flex flex-col sm:flex-row gap-2.5">
          <div className="relative w-full sm:flex-1">
            <Search className="w-4 h-4 text-ink-muted absolute start-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('user.services.searchPlaceholder')}
              className="w-full h-10 ps-10 pe-9 rounded-tile border border-line rs-search-input text-[16px] sm:text-[13px] text-ink placeholder:text-ink-muted outline-none rs-focus"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label={t('common.clearSearch')}
                className="absolute end-2 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full flex items-center justify-center text-ink-muted hover:text-ink hover:bg-surface-2 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <SegmentedControl<ServiceFilterType>
            value={statusFilter}
            onChange={setStatusFilter}
            ariaLabel={t('user.services.title')}
            fullWidth
            className="w-full sm:w-auto"
            options={[
              { id: 'all', label: t('user.services.filterAll'), tone: 'brand' },
              { id: 'active', label: t('user.services.filterActive'), tone: 'ok' },
              { id: 'attention', label: t('user.services.filterAttention'), tone: 'warn' },
              { id: 'inactive', label: t('user.services.filterInactive'), tone: 'danger' },
            ]}
          />
        </div>
      )}

      {configs.length === 0 ? (
        <div className="flex flex-col gap-4">
          <FreeTrialBanner
            trial={trial}
            botUsername={botUsername}
            onClaimed={onTrialClaimed}
            onNotify={onNotify}
          />
          <EmptyState
            icon={<ShieldCheck />}
            tone="brand"
            title={t('user.services.emptyTitle')}
            description={t('user.services.emptyDesc')}
            action={
              <div className="flex items-center gap-2.5 flex-wrap justify-center">
                <LiquidGlassButton size="md" icon={<ShoppingBag />} onClick={onGoToShop}>
                  {t('user.services.buyFirst')}
                </LiquidGlassButton>
                <Button
                  variant="secondary"
                  size="md"
                  className="h-10 min-h-10 rounded-full"
                  onClick={() => setIsClaimModalOpen(true)}
                >
                  <Link2 className="w-4 h-4" />
                  <span>{t('user.services.claimLinkButton')}</span>
                </Button>
              </div>
            }
            className="my-2"
          />
        </div>
      ) : filteredConfigs.length === 0 ? (
        <Card padding="lg" className="text-center flex flex-col items-center gap-2.5">
          <span className="text-xs text-ink-muted">{t('common.noData')}</span>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setSearchQuery('');
              setStatusFilter('all');
            }}
          >
            {t('common.clearSearch')}
          </Button>
        </Card>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5 anim-stagger">
          {filteredConfigs.map((c) => {
            const isSubCopied = isCopied(`sub-${c.id}`);
            const urgent = isConfigUrgent(c);

            return (
              <Card
                key={c.id}
                padding="md"
                className={`flex flex-col justify-between gap-3.5 text-start transition-all duration-200 hover:border-line-strong hover:shadow-[var(--shadow-card-hover)] ${
                  urgent ? 'border-warn/45' : ''
                }`}
              >
                <div className="flex flex-col gap-3">
                  {/* Header: Name, Personal Label, Auto-renew, and Status */}
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <ServiceStatusDot status={c.panelStatus} />
                      {c.userLabel ? (
                        <div className="flex flex-col min-w-0">
                          <span className="text-[13.5px] font-semibold truncate text-ink">
                            {c.userLabel}
                          </span>
                          <bdi dir="ltr" className="text-[11px] font-mono truncate text-ink-muted">
                            {c.configUsername}
                          </bdi>
                        </div>
                      ) : (
                        <bdi
                          dir="ltr"
                          className="text-[13.5px] font-mono font-medium truncate text-ink"
                        >
                          {c.configUsername}
                        </bdi>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <ServiceAutoRenewBadge enabled={c.autoRenewEnabled} />
                      <ServiceStatusBadge status={c.panelStatus} />
                    </div>
                  </div>

                  {/* Traffic Usage Bar */}
                  <ServiceTrafficBar
                    dataLimit={c.panelDataLimit}
                    usedTraffic={c.panelUsedTraffic}
                  />

                  {/* Expiration Info & Created Date */}
                  <div className="flex items-center justify-between text-xs text-ink-muted pt-2.5 border-t border-line gap-2 flex-wrap">
                    <ServiceExpiryView
                      expireTimestampSec={c.panelExpire}
                      panelStatus={c.panelStatus}
                      onHoldExpireDurationSec={c.panelOnHoldExpireDuration}
                    />

                    <span className="text-[11px] text-ink-muted tnum">
                      {formatServiceCreatedDate(c.createdAt, locale, t)}
                    </span>
                  </div>
                </div>

                {/* Actions: Renew, Copy Link, QR, and Manage Service */}
                <div className="flex flex-col gap-2 pt-0.5">
                  {onRenewConfig && urgent && (
                    <LiquidGlassButton
                      size="md"
                      variant="primary"
                      block
                      haptic="medium"
                      icon={<RefreshCw />}
                      onClick={() => handleRenewClick(c)}
                    >
                      {t('user.services.renewQuick')}
                    </LiquidGlassButton>
                  )}

                  {c.subUrl && (
                    <div className="flex items-center gap-2">
                      <Button
                        size="md"
                        variant={isSubCopied ? 'success' : 'secondary'}
                        onClick={() => void handleCopySub(c.subUrl!, `sub-${c.id}`)}
                        className="flex-1 min-w-0"
                      >
                        {isSubCopied ? (
                          <>
                            <Check className="w-4 h-4 shrink-0 anim-pop" />
                            <span className="truncate">{t('user.services.linkCopied')}</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-4 h-4 shrink-0" />
                            <span className="truncate">{t('user.services.copyLink')}</span>
                          </>
                        )}
                      </Button>

                      <Button
                        size="md"
                        variant="tonal"
                        onClick={() => handleQrClick(c.subUrl!, c.configUsername)}
                        className="w-11 px-0 shrink-0"
                        title={t('user.services.showQr')}
                        aria-label={t('user.services.showQr')}
                      >
                        <QrCode className="w-4 h-4" />
                      </Button>
                    </div>
                  )}

                  <div className="flex items-center gap-2">
                    {onRenewConfig && !urgent && (
                      <Button
                        size="md"
                        variant="tonal"
                        onClick={() => handleRenewClick(c)}
                        className="flex-1 min-w-0"
                        title={t('user.services.renewNow')}
                        aria-label={t('user.services.renewNow')}
                      >
                        <RefreshCw className="w-4 h-4 text-brand-fg shrink-0" />
                        <span className="truncate">{t('user.services.renewNow')}</span>
                      </Button>
                    )}

                    <Button
                      size="md"
                      variant="outline"
                      onClick={() => handleManageClick(c.id)}
                      className="flex-1 min-w-0"
                      title={t('user.services.manage')}
                      aria-label={t('user.services.manage')}
                    >
                      <Settings2 className="w-4 h-4 text-brand-fg shrink-0" />
                      <span className="truncate">{t('user.services.manage')}</span>
                    </Button>
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {/* Claim Existing Subscription Link Modal */}
      <ClaimSubLinkModal
        isOpen={isClaimModalOpen}
        onClose={() => setIsClaimModalOpen(false)}
        onNotify={onNotify}
      />

      {/* Service Management Modal */}
      <ServiceManagementModal
        isOpen={selectedConfig !== null}
        onClose={() => setSelectedConfigId(null)}
        config={selectedConfig}
        botUsername={botUsername}
        currency={currency}
        customVolumeSettings={customVolumeSettings}
        onOpenQr={onOpenQr}
        onRenewConfig={onRenewConfig}
        onNotify={onNotify}
      />
    </div>
  );
};
