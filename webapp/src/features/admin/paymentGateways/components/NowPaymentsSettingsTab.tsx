import React, { useEffect, useRef, useState } from 'react';
import {
  Coins,
  Copy,
  Check,
  Save,
  ShieldCheck,
  CheckCircle2,
  XCircle,
  CircleDashed,
  Trash2,
} from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useCopy } from '@/shared/hooks/useCopy.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { parseSafeIntegerInput } from '@/shared/lib/formatters.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Switch } from '@/shared/components/ui/Switch.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import type {
  AdminNowPaymentsConfigDto,
  AdminPaymentGatewaysResponse,
  TestNowPaymentsResponse,
} from '@/shared/types/admin.js';

interface NowPaymentsSettingsTabProps {
  config: AdminNowPaymentsConfigDto;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

function parseIntField(raw: string): number | undefined {
  const parsed = parseSafeIntegerInput(raw, { min: 0 });
  return parsed !== null ? parsed : undefined;
}

export const NowPaymentsSettingsTab: React.FC<NowPaymentsSettingsTabProps> = ({
  config,
  onNotify,
}) => {
  const { t } = useLanguage();
  const { formatNumber } = useFormatters();
  const { copy, isCopied } = useCopy();
  const { triggerHaptic } = useHaptic();
  const queryClient = useQueryClient();

  const [enabled, setEnabled] = useState(config.enabled);
  const [sandbox, setSandbox] = useState(config.sandbox);
  const [apiKey, setApiKey] = useState('');
  const [ipnSecret, setIpnSecret] = useState('');
  const [rateMode, setRateMode] = useState<'manual' | 'auto'>(config.rateMode);
  const [manualRate, setManualRate] = useState(String(config.manualUsdRateToman));
  const [minAmount, setMinAmount] = useState(String(config.minAmountToman));
  const [maxAmount, setMaxAmount] = useState(String(config.maxAmountToman));
  const [cashback, setCashback] = useState(String(config.cashbackPercent));
  const [expiry, setExpiry] = useState(String(config.orderExpiryMinutes));
  const [isDirty, setIsDirty] = useState(false);
  const [confirmClearSecret, setConfirmClearSecret] = useState<'apiKey' | 'ipnSecret' | null>(null);
  const [lastTestResult, setLastTestResult] = useState<TestNowPaymentsResponse | null>(null);

  const hydratedRef = useRef(false);
  useEffect(() => {
    if (hydratedRef.current && isDirty) return;
    hydratedRef.current = true;
    setEnabled(config.enabled);
    setSandbox(config.sandbox);
    setRateMode(config.rateMode);
    setManualRate(String(config.manualUsdRateToman));
    setMinAmount(String(config.minAmountToman));
    setMaxAmount(String(config.maxAmountToman));
    setCashback(String(config.cashbackPercent));
    setExpiry(String(config.orderExpiryMinutes));
  }, [config, isDirty]);

  const saveMutation = useMutation({
    mutationFn: () =>
      api.updateAdminNowPaymentsConfig({
        enabled,
        sandbox,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(ipnSecret.trim() ? { ipnSecret: ipnSecret.trim() } : {}),
        rateMode,
        manualUsdRateToman: parseIntField(manualRate),
        minAmountToman: parseIntField(minAmount),
        maxAmountToman: parseIntField(maxAmount),
        cashbackPercent: parseIntField(cashback),
        orderExpiryMinutes: parseIntField(expiry),
      }),
    onSuccess: (res) => {
      setApiKey('');
      setIpnSecret('');
      setIsDirty(false);
      queryClient.setQueryData<AdminPaymentGatewaysResponse>(queryKeys.paymentGateways, (prev) =>
        prev ? { ...prev, nowpayments: res.nowpayments } : prev
      );
      triggerHaptic('success');
      onNotify(t('admin.paymentGateways.savedNotify'), 'success');
    },
    onError: (err: Error) => {
      triggerHaptic('error');
      onNotify(err.message || t('common.error'), 'error');
    },
  });

  // Isolated secret deletion mutation — never persists unrelated dirty draft fields
  const clearSecretMutation = useMutation({
    mutationFn: (field: 'apiKey' | 'ipnSecret') =>
      api.updateAdminNowPaymentsConfig(field === 'apiKey' ? { apiKey: null } : { ipnSecret: null }),
    onSuccess: (res, field) => {
      setConfirmClearSecret(null);
      if (field === 'apiKey') setApiKey('');
      else setIpnSecret('');
      queryClient.setQueryData<AdminPaymentGatewaysResponse>(queryKeys.paymentGateways, (prev) =>
        prev ? { ...prev, nowpayments: res.nowpayments } : prev
      );
      triggerHaptic('success');
      onNotify(t('admin.paymentGateways.savedNotify'), 'success');
    },
    onError: (err: Error) => {
      triggerHaptic('error');
      onNotify(err.message || t('common.error'), 'error');
    },
  });

  const testMutation = useMutation({
    mutationFn: () => api.testAdminNowPayments(),
    onSuccess: (res) => {
      setLastTestResult(res);
      if (res.ok) {
        triggerHaptic('success');
        onNotify(
          t('admin.paymentGateways.npTestOk').replace('{rate}', formatNumber(res.rateToman)),
          'success'
        );
      } else {
        triggerHaptic('error');
        onNotify(t('admin.paymentGateways.npTestFailed').replace('{reason}', res.message), 'error');
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.paymentGateways });
    },
    onError: (err: Error) => {
      triggerHaptic('error');
      onNotify(err.message || t('common.error'), 'error');
    },
  });

  const isFullyReady =
    config.enabled &&
    config.apiKeyConfigured &&
    config.ipnSecretConfigured &&
    Boolean(config.webhookUrl);
  const rateSourceDisplay = config.effectiveRateProvider
    ? `${config.effectiveRateSource}/${config.effectiveRateProvider}`
    : config.effectiveRateSource;

  const renderCheckPill = (label: string, state: 'ok' | 'fail' | 'idle') => (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2.5 h-6 text-[11px] font-medium border ${
        state === 'ok'
          ? 'bg-ok-soft border-ok/30 text-ok-fg'
          : state === 'fail'
            ? 'bg-danger-soft border-danger/30 text-danger-fg'
            : 'bg-surface-2 border-line text-ink-muted'
      }`}
    >
      {state === 'ok' ? (
        <CheckCircle2 className="w-3 h-3 shrink-0" />
      ) : state === 'fail' ? (
        <XCircle className="w-3 h-3 shrink-0" />
      ) : (
        <CircleDashed className="w-3 h-3 shrink-0" />
      )}
      <span>{label}</span>
    </span>
  );

  return (
    <form
      className="space-y-3.5"
      onSubmit={(e) => {
        e.preventDefault();
        saveMutation.mutate();
      }}
    >
      {/* Enable & Sandbox Card */}
      <Card padding="md" className="space-y-3 text-start">
        <div className="flex items-center gap-3">
          <IconTile tone={enabled ? 'brand' : 'neutral'} size="md">
            <Coins />
          </IconTile>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-semibold text-ink">
                {t('admin.paymentGateways.npEnabledLabel')}
              </span>
              <Badge
                variant={isFullyReady ? 'success' : enabled ? 'warning' : 'neutral'}
                size="xs"
                dot
              >
                {isFullyReady
                  ? t('admin.paymentGateways.statusReady')
                  : enabled
                    ? t('admin.paymentGateways.statusNeedsSetup')
                    : t('admin.paymentGateways.statusDisabled')}
              </Badge>
            </div>
            <p className="text-xs text-ink-muted m-0 leading-relaxed">
              {t('admin.paymentGateways.npEnabledDesc')}
            </p>
          </div>
          <Switch
            checked={enabled}
            onChange={(next) => {
              setEnabled(next);
              setIsDirty(true);
            }}
            ariaLabel={t('admin.paymentGateways.npEnabledLabel')}
          />
        </div>

        <div className="pt-3 border-t border-line flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-sm font-semibold text-ink">
              {t('admin.paymentGateways.npSandboxLabel')}
            </div>
            <p className="text-xs text-ink-muted m-0 mt-0.5">
              {t('admin.paymentGateways.npSandboxDesc')}
            </p>
          </div>
          <Switch
            checked={sandbox}
            onChange={(next) => {
              setSandbox(next);
              setIsDirty(true);
            }}
            ariaLabel={t('admin.paymentGateways.npSandboxLabel')}
          />
        </div>
      </Card>

      {/* Diagnostic Test Result Card */}
      {lastTestResult && (
        <Card
          padding="md"
          tone={lastTestResult.ok ? 'ok' : 'danger'}
          className="space-y-2 text-start anim-pop"
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-xs font-semibold text-ink">
              {t('admin.paymentGateways.npDiagnosticsTitle')}
            </span>
            <Badge variant={lastTestResult.sandbox ? 'warning' : 'success'} size="xs">
              {lastTestResult.sandbox ? 'Sandbox' : 'Live'}
            </Badge>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            {renderCheckPill('API', lastTestResult.apiReachable ? 'ok' : 'fail')}
            {renderCheckPill(
              'API Key',
              lastTestResult.apiKeyValid === true
                ? 'ok'
                : lastTestResult.apiKeyConfigured
                  ? 'fail'
                  : 'idle'
            )}
            {renderCheckPill('IPN Secret', lastTestResult.ipnSecretConfigured ? 'ok' : 'idle')}
            {renderCheckPill('Webhook', lastTestResult.webhookConfigured ? 'ok' : 'idle')}
          </div>
          <p className="text-[11px] text-ink-soft m-0 leading-relaxed tnum">
            {lastTestResult.message} · USD:{' '}
            <bdi dir="ltr">{formatNumber(lastTestResult.rateToman)}</bdi> (
            {lastTestResult.rateProvider
              ? `${lastTestResult.rateSource}/${lastTestResult.rateProvider}`
              : lastTestResult.rateSource}
            )
          </p>
        </Card>
      )}

      {/* IPN Webhook URL */}
      <Card padding="md" className="space-y-2 text-start">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-ink-soft">
            {t('admin.paymentGateways.webhookUrlLabel')}
          </span>
          <Badge variant="neutral" size="xs">
            HMAC-SHA512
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
              variant={isCopied('np-webhook') ? 'success' : 'secondary'}
              onClick={async () => {
                if (await copy(config.webhookUrl!, 'np-webhook')) {
                  triggerHaptic('light');
                  onNotify(t('common.copied'), 'success');
                }
              }}
            >
              {isCopied('np-webhook') ? (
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

      {/* Encrypted Credentials */}
      <Card padding="md" className="space-y-3 text-start">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <label htmlFor="np-api-key" className="text-xs font-semibold text-ink-soft">
              {t('admin.paymentGateways.npApiKeyLabel')}
            </label>
            <div className="flex items-center gap-1.5">
              <Badge variant={config.apiKeyConfigured ? 'success' : 'neutral'} size="xs">
                {config.apiKeyConfigured
                  ? `${t('admin.paymentGateways.configured')}${config.apiKeyMasked ? ` (${config.apiKeyMasked})` : ''}`
                  : t('admin.paymentGateways.notConfigured')}
              </Badge>
              {config.apiKeyConfigured &&
                (confirmClearSecret === 'apiKey' ? (
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      disabled={clearSecretMutation.isPending}
                      onClick={() => setConfirmClearSecret(null)}
                    >
                      {t('common.cancel')}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="danger"
                      loading={clearSecretMutation.isPending}
                      onClick={() => clearSecretMutation.mutate('apiKey')}
                    >
                      {t('common.confirm')}
                    </Button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={saveMutation.isPending || clearSecretMutation.isPending}
                    onClick={() => {
                      triggerHaptic('warning');
                      setConfirmClearSecret('apiKey');
                    }}
                    title={t('admin.paymentGateways.clearSecretBtn')}
                    aria-label={t('admin.paymentGateways.clearSecretBtn')}
                    className="inline-flex items-center justify-center w-8 h-8 rounded-ctl text-ink-muted hover:text-danger-fg hover:bg-danger-soft/50 cursor-pointer rs-focus"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                ))}
            </div>
          </div>
          <input
            id="np-api-key"
            type="password"
            dir="ltr"
            autoComplete="new-password"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            value={apiKey}
            onChange={(e) => {
              setApiKey(e.target.value);
              setIsDirty(true);
            }}
            placeholder={t('admin.paymentGateways.npApiKeyPlaceholder')}
            className="w-full h-11 px-3 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs font-mono text-ink rs-focus"
          />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <label htmlFor="np-ipn-secret" className="text-xs font-semibold text-ink-soft">
              {t('admin.paymentGateways.npIpnSecretLabel')}
            </label>
            <div className="flex items-center gap-1.5">
              <Badge variant={config.ipnSecretConfigured ? 'success' : 'neutral'} size="xs">
                {config.ipnSecretConfigured
                  ? `${t('admin.paymentGateways.configured')}${config.ipnSecretMasked ? ` (${config.ipnSecretMasked})` : ''}`
                  : t('admin.paymentGateways.notConfigured')}
              </Badge>
              {config.ipnSecretConfigured &&
                (confirmClearSecret === 'ipnSecret' ? (
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      disabled={clearSecretMutation.isPending}
                      onClick={() => setConfirmClearSecret(null)}
                    >
                      {t('common.cancel')}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="danger"
                      loading={clearSecretMutation.isPending}
                      onClick={() => clearSecretMutation.mutate('ipnSecret')}
                    >
                      {t('common.confirm')}
                    </Button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={saveMutation.isPending || clearSecretMutation.isPending}
                    onClick={() => {
                      triggerHaptic('warning');
                      setConfirmClearSecret('ipnSecret');
                    }}
                    title={t('admin.paymentGateways.clearSecretBtn')}
                    aria-label={t('admin.paymentGateways.clearSecretBtn')}
                    className="inline-flex items-center justify-center w-8 h-8 rounded-ctl text-ink-muted hover:text-danger-fg hover:bg-danger-soft/50 cursor-pointer rs-focus"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                ))}
            </div>
          </div>
          <input
            id="np-ipn-secret"
            type="password"
            dir="ltr"
            autoComplete="new-password"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            value={ipnSecret}
            onChange={(e) => {
              setIpnSecret(e.target.value);
              setIsDirty(true);
            }}
            placeholder={t('admin.paymentGateways.npIpnSecretPlaceholder')}
            className="w-full h-11 px-3 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs font-mono text-ink rs-focus"
          />
        </div>
      </Card>

      {/* Rate, Limits, Cashback */}
      <Card padding="md" className="space-y-3 text-start">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="text-xs font-semibold text-ink-soft">
            {t('admin.paymentGateways.npRateModeLabel')}
          </span>
          <Badge variant="info" size="xs">
            {t('admin.paymentGateways.npEffectiveRateBadge')
              .replace('{rate}', formatNumber(config.effectiveUsdRateToman))
              .replace('{source}', rateSourceDisplay)}
          </Badge>
        </div>

        <SegmentedControl
          value={rateMode}
          onChange={(next) => {
            setRateMode(next);
            setIsDirty(true);
          }}
          ariaLabel={t('admin.paymentGateways.npRateModeLabel')}
          options={[
            {
              id: 'manual',
              label: t('admin.paymentGateways.npRateModeManual'),
              tone: 'brand',
            },
            {
              id: 'auto',
              label: t('admin.paymentGateways.npRateModeAuto'),
              tone: 'ok',
            },
          ]}
        />

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block space-y-1">
            <span className="text-xs text-ink-soft">
              {t('admin.paymentGateways.npManualRateLabel')}
            </span>
            <input
              type="text"
              inputMode="numeric"
              dir="ltr"
              value={manualRate}
              onChange={(e) => {
                setManualRate(e.target.value);
                setIsDirty(true);
              }}
              className="w-full h-10 px-3 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs font-mono text-ink rs-focus"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-xs text-ink-soft">
              {t('admin.paymentGateways.npCashbackLabel')}
            </span>
            <input
              type="text"
              inputMode="numeric"
              dir="ltr"
              value={cashback}
              onChange={(e) => {
                setCashback(e.target.value);
                setIsDirty(true);
              }}
              className="w-full h-10 px-3 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs font-mono text-ink rs-focus"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-xs text-ink-soft">
              {t('admin.paymentGateways.npMinAmountLabel')}
            </span>
            <input
              type="text"
              inputMode="numeric"
              dir="ltr"
              value={minAmount}
              onChange={(e) => {
                setMinAmount(e.target.value);
                setIsDirty(true);
              }}
              className="w-full h-10 px-3 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs font-mono text-ink rs-focus"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-xs text-ink-soft">
              {t('admin.paymentGateways.npMaxAmountLabel')}
            </span>
            <input
              type="text"
              inputMode="numeric"
              dir="ltr"
              value={maxAmount}
              onChange={(e) => {
                setMaxAmount(e.target.value);
                setIsDirty(true);
              }}
              className="w-full h-10 px-3 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs font-mono text-ink rs-focus"
            />
          </label>

          <label className="block space-y-1 sm:col-span-2">
            <span className="text-xs text-ink-soft">
              {t('admin.paymentGateways.npExpiryLabel')}
            </span>
            <input
              type="text"
              inputMode="numeric"
              dir="ltr"
              value={expiry}
              onChange={(e) => {
                setExpiry(e.target.value);
                setIsDirty(true);
              }}
              className="w-full h-10 px-3 rounded-ctl border border-line bg-surface-2 text-base sm:text-xs font-mono text-ink rs-focus"
            />
          </label>
        </div>

        <div className="flex flex-col sm:flex-row gap-2 pt-1">
          <Button
            type="submit"
            variant="primary"
            className="flex-1"
            loading={saveMutation.isPending}
            disabled={saveMutation.isPending}
            icon={<Save className="w-4 h-4" />}
          >
            <span>
              {saveMutation.isPending
                ? t('admin.paymentGateways.saving')
                : t('admin.paymentGateways.saveBtn')}
            </span>
          </Button>
          <Button
            type="button"
            variant="secondary"
            loading={testMutation.isPending}
            onClick={() => testMutation.mutate()}
            icon={<ShieldCheck className="w-4 h-4 text-ok-fg" />}
          >
            <span>
              {testMutation.isPending
                ? t('admin.paymentGateways.npTesting')
                : t('admin.paymentGateways.npTestBtn')}
            </span>
          </Button>
        </div>
      </Card>
    </form>
  );
};
