import React, { useEffect, useRef, useState } from 'react';
import {
  Zap,
  Copy,
  Check,
  KeyRound,
  Save,
  RefreshCw,
  BookOpen,
  ExternalLink,
  ChevronDown,
  Sparkles,
  Activity,
  Clock,
  ShieldAlert,
  Inbox,
  CreditCard,
} from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useCopy } from '@/shared/hooks/useCopy.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import { openExternalLink } from '@/shared/lib/telegramNavigation.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import type { AdminForAppConfigDto, AdminPaymentGatewaysResponse } from '@/shared/types/admin.js';

const FORAPP_GITHUB_URL = 'https://github.com/erfjab/forapp';
const EXPIRY_PRESETS = [15, 20, 30, 45, 60];

interface ForAppSettingsTabProps {
  config: AdminForAppConfigDto;
  onNotify: (message: string, type?: 'success' | 'error') => void;
  onOpenDeposits: () => void;
}

function parseIntField(raw: string): number | undefined {
  const cleaned = normalizeInputDigits(raw).replace(/[^\d]/g, '').trim();
  if (!cleaned) return undefined;
  const num = Number(cleaned);
  return Number.isSafeInteger(num) ? num : undefined;
}

export const ForAppSettingsTab: React.FC<ForAppSettingsTabProps> = ({
  config,
  onNotify,
  onOpenDeposits,
}) => {
  const { t } = useLanguage();
  const { formatMoney, formatNumber, formatIsoDate } = useFormatters();
  const { copy, isCopied } = useCopy();
  const { triggerHaptic } = useHaptic();
  const queryClient = useQueryClient();

  const [enabled, setEnabled] = useState(config.enabled);
  const [autoMatchRound, setAutoMatchRound] = useState(Boolean(config.autoMatchRoundAmount));
  const [expiry, setExpiry] = useState(String(config.orderExpiryMinutes));
  const [isDirty, setIsDirty] = useState(false);
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);

  const hydratedRef = useRef(false);
  useEffect(() => {
    if (hydratedRef.current && isDirty) return;
    hydratedRef.current = true;
    setEnabled(config.enabled);
    setAutoMatchRound(Boolean(config.autoMatchRoundAmount));
    setExpiry(String(config.orderExpiryMinutes));
  }, [config, isDirty]);

  const saveMutation = useMutation({
    mutationFn: () =>
      api.updateAdminForAppConfig({
        enabled,
        autoMatchRoundAmount: autoMatchRound,
        orderExpiryMinutes: parseIntField(expiry),
      }),
    onSuccess: (res) => {
      setIsDirty(false);
      queryClient.setQueryData<AdminPaymentGatewaysResponse>(queryKeys.paymentGateways, (prev) =>
        prev ? { ...prev, forapp: res.forapp } : prev
      );
      triggerHaptic('success');
      onNotify(t('admin.paymentGateways.savedNotify'), 'success');
    },
    onError: (err: Error) => {
      triggerHaptic('error');
      onNotify(err.message || t('common.error'), 'error');
    },
  });

  const rotateKeyMutation = useMutation({
    mutationFn: () => api.rotateAdminForAppKey(),
    onSuccess: (res) => {
      setConfirmRotate(false);
      setRevealedKey(res.apiKey);
      queryClient.setQueryData<AdminPaymentGatewaysResponse>(queryKeys.paymentGateways, (prev) =>
        prev ? { ...prev, forapp: res.forapp } : prev
      );
      triggerHaptic('success');
      onNotify(t('admin.paymentGateways.keyRotatedNotify'), 'success');
    },
    onError: (err: Error) => {
      triggerHaptic('error');
      onNotify(err.message || t('common.error'), 'error');
    },
  });

  const stats = config.stats;
  const parsedExpiry = parseIntField(expiry);
  const isExpiryValid = parsedExpiry !== undefined && parsedExpiry >= 5 && parsedExpiry <= 120;
  const isReady = config.enabled && config.apiKeyConfigured && Boolean(config.webhookUrl);
  const currency = t('common.currency');

  return (
    <form
      className="space-y-3.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (!isExpiryValid) {
          onNotify(t('admin.paymentGateways.forappExpiryRangeError'), 'error');
          return;
        }
        saveMutation.mutate();
      }}
    >
      {/* Hero Status & Master Switch */}
      <Card padding="md" className="space-y-3 text-start">
        <div className="flex items-center gap-3">
          <IconTile tone={enabled ? 'ok' : 'neutral'} size="md">
            <Zap />
          </IconTile>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-semibold text-ink">
                {t('admin.paymentGateways.forappEnabledLabel')}
              </span>
              <Badge variant={isReady ? 'success' : enabled ? 'warning' : 'neutral'} size="xs" dot>
                {isReady
                  ? t('admin.paymentGateways.statusReady')
                  : enabled
                    ? t('admin.paymentGateways.statusNeedsSetup')
                    : t('admin.paymentGateways.statusDisabled')}
              </Badge>
            </div>
            <p className="text-xs text-ink-muted m-0 leading-relaxed">
              {t('admin.paymentGateways.forappEnabledDesc')}
            </p>
          </div>
          <Switch
            checked={enabled}
            onChange={(next) => {
              setEnabled(next);
              setIsDirty(true);
            }}
            ariaLabel={t('admin.paymentGateways.forappEnabledLabel')}
          />
        </div>

        {/* Live Operational KPIs */}
        {stats && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-3 border-t border-line/70">
            <div className="rounded-tile border border-line/70 bg-surface-2 px-2.5 py-2">
              <div className="flex items-center gap-1 text-[10.5px] text-ink-muted">
                <Activity className="w-3 h-3 text-ok-fg shrink-0" />
                <span className="truncate">{t('admin.paymentGateways.stats24hLabel')}</span>
              </div>
              <div className="text-sm font-bold text-ink tnum mt-0.5">
                {formatNumber(stats.matched24h)}
              </div>
            </div>

            <div className="rounded-tile border border-line/70 bg-surface-2 px-2.5 py-2">
              <div className="flex items-center gap-1 text-[10.5px] text-ink-muted">
                <Zap className="w-3 h-3 text-brand-fg shrink-0" />
                <span className="truncate">{t('admin.paymentGateways.stats7dVolumeLabel')}</span>
              </div>
              <div className="text-xs font-bold text-ink tnum mt-1 truncate">
                <bdi dir="ltr">{formatMoney(stats.totalVolume7dToman)}</bdi>{' '}
                <span className="text-[10px] font-normal text-ink-muted">{currency}</span>
              </div>
            </div>

            <div className="rounded-tile border border-line/70 bg-surface-2 px-2.5 py-2">
              <div className="flex items-center gap-1 text-[10.5px] text-ink-muted">
                <CreditCard className="w-3 h-3 text-info-fg shrink-0" />
                <span className="truncate">{t('admin.paymentGateways.statsActiveCardsLabel')}</span>
              </div>
              <div className="text-sm font-bold text-ink tnum mt-0.5">
                {formatNumber(stats.activeCardsCount)}
              </div>
            </div>

            <button
              type="button"
              onClick={onOpenDeposits}
              className={`rounded-tile border px-2.5 py-2 text-start cursor-pointer transition-colors rs-focus ${
                config.unmatchedCount > 0
                  ? 'border-warn/40 bg-warn-soft/50 hover:bg-warn-soft/75'
                  : 'border-line/70 bg-surface-2 hover:bg-surface-3/60'
              }`}
            >
              <div className="flex items-center gap-1 text-[10.5px] text-ink-muted">
                <Inbox
                  className={`w-3 h-3 shrink-0 ${config.unmatchedCount > 0 ? 'text-warn-fg' : 'text-ink-muted'}`}
                />
                <span className="truncate">
                  {t('admin.paymentGateways.depositsFilterUnmatched')}
                </span>
              </div>
              <div
                className={`text-sm font-bold tnum mt-0.5 ${
                  config.unmatchedCount > 0 ? 'text-warn-fg' : 'text-ink'
                }`}
              >
                {formatNumber(config.unmatchedCount)}
              </div>
            </button>
          </div>
        )}

        {stats?.lastWebhookAt && (
          <div className="flex items-center gap-1.5 text-[11px] text-ink-muted tnum">
            <Clock className="w-3 h-3 shrink-0" />
            <span>
              {t('admin.paymentGateways.lastWebhookLabel')}: {formatIsoDate(stats.lastWebhookAt)}
            </span>
          </div>
        )}
      </Card>

      {/* Smart Round-Amount Matching Policy */}
      <Card padding="md" className="space-y-2.5 text-start border-brand/20">
        <div className="flex items-start gap-3">
          <IconTile tone={autoMatchRound ? 'brand' : 'info'} size="md">
            <Sparkles />
          </IconTile>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-semibold text-ink">
                {t('admin.paymentGateways.forappAutoRoundLabel')}
              </span>
              <Badge variant={autoMatchRound ? 'success' : 'info'} size="xs">
                {autoMatchRound
                  ? t('admin.paymentGateways.forappAutoRoundBadgeOn')
                  : t('admin.paymentGateways.forappAutoRoundBadgeOff')}
              </Badge>
            </div>
            <p className="text-xs text-ink-muted m-0 leading-relaxed">
              {t('admin.paymentGateways.forappAutoRoundDesc')}
            </p>
          </div>
          <Switch
            checked={autoMatchRound}
            onChange={(next) => {
              setAutoMatchRound(next);
              setIsDirty(true);
            }}
            ariaLabel={t('admin.paymentGateways.forappAutoRoundLabel')}
          />
        </div>
        <div className="rounded-ctl bg-surface-2 border border-line/70 px-3 py-2 text-[11px] text-ink-soft leading-relaxed">
          {t('admin.paymentGateways.forappExternalIgnoredNote')}
        </div>
      </Card>

      {/* Webhook URL */}
      <Card padding="md" className="space-y-2 text-start">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-ink-soft">
            {t('admin.paymentGateways.webhookUrlLabel')}
          </span>
          <Badge variant="neutral" size="xs">
            POST · JSON
          </Badge>
        </div>
        {config.webhookUrl ? (
          <div className="flex items-center gap-2">
            <code
              dir="ltr"
              className="flex-1 text-xs font-mono bg-surface-2 border border-line rounded-ctl px-3 py-2 text-ink break-all select-all"
            >
              {config.webhookUrl}
            </code>
            <Button
              type="button"
              size="sm"
              variant={isCopied('fa-webhook') ? 'success' : 'secondary'}
              onClick={async () => {
                if (await copy(config.webhookUrl!, 'fa-webhook')) {
                  triggerHaptic('light');
                  onNotify(t('common.copied'), 'success');
                }
              }}
            >
              {isCopied('fa-webhook') ? (
                <Check className="w-4 h-4" />
              ) : (
                <Copy className="w-4 h-4" />
              )}
            </Button>
          </div>
        ) : (
          <AlertBanner tone="warn">{t('admin.paymentGateways.webhookMissing')}</AlertBanner>
        )}
      </Card>

      {/* X-API-Key with Safe Rotation Confirm */}
      <Card padding="md" className="space-y-3 text-start">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-brand-fg" />
            <span className="text-xs font-semibold text-ink">
              {t('admin.paymentGateways.apiKeyLabel')}
            </span>
          </div>
          <Badge variant={config.apiKeyConfigured ? 'success' : 'neutral'} size="xs">
            {config.apiKeyConfigured
              ? `${t('admin.paymentGateways.configured')} (${config.apiKeyMasked ?? '••••'})`
              : t('admin.paymentGateways.notConfigured')}
          </Badge>
        </div>

        {revealedKey && (
          <div className="rounded-tile border border-ok/35 bg-ok-soft/60 p-3 space-y-2">
            <div className="text-xs font-semibold text-ok-fg">
              {t('admin.paymentGateways.newKeyBannerTitle')}
            </div>
            <div className="flex items-center gap-2">
              <code
                dir="ltr"
                className="flex-1 text-xs font-mono bg-surface border border-ok/30 rounded-ctl px-2.5 py-2 text-ink break-all select-all"
              >
                {revealedKey}
              </code>
              <Button
                type="button"
                size="sm"
                variant={isCopied('fa-key') ? 'success' : 'secondary'}
                onClick={async () => {
                  if (await copy(revealedKey, 'fa-key')) {
                    triggerHaptic('light');
                    onNotify(t('common.copied'), 'success');
                  }
                }}
              >
                {isCopied('fa-key') ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
              </Button>
            </div>
          </div>
        )}

        {confirmRotate ? (
          <div className="rounded-tile border border-warn/35 bg-warn-soft/50 p-3 space-y-2.5">
            <div className="flex items-start gap-2 text-xs text-ink">
              <ShieldAlert className="w-4 h-4 text-warn-fg shrink-0 mt-0.5" />
              <span className="leading-relaxed">
                {t('admin.paymentGateways.rotateKeyConfirmText')}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="danger"
                loading={rotateKeyMutation.isPending}
                onClick={() => rotateKeyMutation.mutate()}
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{t('admin.paymentGateways.rotateKeyConfirmBtn')}</span>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={rotateKeyMutation.isPending}
                onClick={() => setConfirmRotate(false)}
              >
                {t('common.cancel')}
              </Button>
            </div>
          </div>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            loading={rotateKeyMutation.isPending}
            onClick={() => {
              if (config.apiKeyConfigured) {
                setConfirmRotate(true);
              } else {
                rotateKeyMutation.mutate();
              }
            }}
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>
              {rotateKeyMutation.isPending
                ? t('admin.paymentGateways.rotatingKey')
                : t('admin.paymentGateways.rotateKeyBtn')}
            </span>
          </Button>
        )}
      </Card>

      {/* Expiry Presets + Save */}
      <Card padding="md" className="space-y-3 text-start">
        <div className="space-y-2">
          <label
            htmlFor="forapp-expiry-input"
            className="block text-xs font-semibold text-ink-soft"
          >
            {t('admin.paymentGateways.expiryMinutesLabel')}
          </label>
          <div className="flex items-center gap-1.5 flex-wrap">
            {EXPIRY_PRESETS.map((preset) => {
              const active = parsedExpiry === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => {
                    triggerHaptic('selection');
                    setExpiry(String(preset));
                    setIsDirty(true);
                  }}
                  className={`h-8 px-2.5 rounded-ctl text-xs font-semibold border cursor-pointer tnum transition-colors rs-focus ${
                    active
                      ? 'bg-brand border-brand text-brand-ink'
                      : 'bg-surface-2 border-line text-ink-soft hover:border-line-strong'
                  }`}
                >
                  {formatNumber(preset)} {t('admin.paymentGateways.minutesShort')}
                </button>
              );
            })}
          </div>
          <input
            id="forapp-expiry-input"
            name="orderExpiryMinutes"
            type="text"
            inputMode="numeric"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            dir="ltr"
            value={expiry}
            aria-invalid={!isExpiryValid}
            onChange={(e) => {
              setExpiry(e.target.value);
              setIsDirty(true);
            }}
            className="w-full h-11 px-3 rounded-ctl border border-line bg-surface-2 text-sm font-mono text-ink rs-focus"
          />
        </div>

        <Button
          type="submit"
          variant="primary"
          block
          loading={saveMutation.isPending}
          disabled={saveMutation.isPending}
        >
          <Save className="w-4 h-4" />
          <span>
            {saveMutation.isPending
              ? t('admin.paymentGateways.saving')
              : t('admin.paymentGateways.saveBtn')}
          </span>
        </Button>
      </Card>

      {/* Progressive Disclosure Setup Guide (auto-collapsed once configured) */}
      <Card padding="md" className="border-info/25 bg-surface text-start">
        <details open={!config.apiKeyConfigured} className="group">
          <summary className="list-none flex items-center gap-2.5 cursor-pointer select-none rs-focus rounded-ctl">
            <IconTile tone="info" size="sm">
              <BookOpen />
            </IconTile>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold text-ink">
                {t('admin.paymentGateways.forappGuideTitle')}
              </div>
              <div className="text-[11px] text-ink-muted">
                {t('admin.paymentGateways.forappGuideSubtitle')}
              </div>
            </div>
            <ChevronDown className="w-4 h-4 text-ink-muted shrink-0 transition-transform duration-200 group-open:rotate-180" />
          </summary>

          <div className="space-y-3 pt-3">
            <p className="text-xs text-ink-soft m-0 leading-relaxed">
              {t('admin.paymentGateways.forappAboutDesc')}
            </p>
            <ol className="m-0 p-0 list-none space-y-2 pt-2 border-t border-line/70">
              {(
                [
                  ['1', 'forappGuideStep1Title', 'forappGuideStep1Desc'],
                  ['2', 'forappGuideStep2Title', 'forappGuideStep2Desc'],
                  ['3', 'forappGuideStep3Title', 'forappGuideStep3Desc'],
                  ['4', 'forappGuideStep4Title', 'forappGuideStep4Desc'],
                ] as const
              ).map(([stepNum, titleKey, descKey]) => (
                <li key={stepNum} className="flex items-start gap-2.5">
                  <span className="tnum inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-info-soft border border-info/25 text-[11px] font-bold text-info-fg mt-0.5">
                    {formatNumber(Number(stepNum))}
                  </span>
                  <div className="min-w-0 flex-1 text-xs leading-relaxed">
                    <span className="font-semibold text-ink">
                      {t(`admin.paymentGateways.${titleKey}`)}:{' '}
                    </span>
                    <span className="text-ink-muted">{t(`admin.paymentGateways.${descKey}`)}</span>
                  </div>
                </li>
              ))}
            </ol>

            <div className="pt-2 border-t border-line/70 flex items-center justify-between gap-2 flex-wrap">
              <span className="text-[11px] text-ink-muted">
                {t('admin.paymentGateways.forappOpenSourceNote')}
              </span>
              <button
                type="button"
                onClick={() => openExternalLink(FORAPP_GITHUB_URL)}
                className="inline-flex items-center gap-1.5 rounded-ctl border border-brand/30 bg-brand-soft px-2.5 h-8 text-xs font-semibold text-brand-fg hover:bg-brand/15 rs-focus press cursor-pointer shrink-0 transition-colors"
              >
                <span>{t('admin.paymentGateways.forappGithubBtn')}</span>
                <ExternalLink className="w-3.5 h-3.5 shrink-0" />
              </button>
            </div>
          </div>
        </details>
      </Card>
    </form>
  );
};
