import React, { useMemo, useState } from 'react';
import {
  TrendingUp,
  Filter,
  Package,
  CreditCard,
  Zap,
  Receipt,
  Coins,
  Wallet,
  RefreshCw,
  Calendar,
  Sparkles,
  Users,
  Gift,
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Card } from '@/shared/components/ui/Card.js';
import { IconTile, type TileTone } from '@/shared/components/ui/IconTile.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { SegmentedControl, type SegmentedOption } from '@/shared/components/ui/SegmentedControl.js';
import { ProgressBar } from '@/shared/components/ui/ProgressBar.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { Skeleton } from '@/shared/components/ui/Skeleton.js';
import { EmptyState } from '@/shared/components/ui/EmptyState.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { formatAnalyticsPackageLabel } from '@/shared/lib/formatters.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';

type RangeOpt = '7d' | '30d' | '90d';
type MetricOpt = 'revenue' | 'topups' | 'purchases' | 'newUsers';

function getDailyMetricValue(
  d: { revenue: number; topups: number; purchases: number; newUsers: number },
  m: MetricOpt
): number {
  if (m === 'revenue') return d.revenue;
  if (m === 'topups') return d.topups;
  if (m === 'purchases') return d.purchases;
  return d.newUsers;
}

interface PaymentMethodMeta {
  labelFa: string;
  labelEn: string;
  icon: React.ReactNode;
  tone: TileTone;
  kind: 'topup' | 'purchase';
}

function getPaymentMethodMeta(method: string, kind?: 'topup' | 'purchase'): PaymentMethodMeta {
  switch (method) {
    case 'forapp_card':
      return {
        labelFa: 'کارت‌به‌کارت خودکار',
        labelEn: 'Auto Card (ForApp)',
        icon: <Zap />,
        tone: 'ok',
        kind: 'topup',
      };
    case 'manual_receipt':
      return {
        labelFa: 'رسید کارت‌به‌کارت دستی',
        labelEn: 'Manual Receipt',
        icon: <Receipt />,
        tone: 'warn',
        kind: 'topup',
      };
    case 'nowpayments':
      return {
        labelFa: 'درگاه رمزارز (NOWPayments)',
        labelEn: 'Crypto (NOWPayments)',
        icon: <Coins />,
        tone: 'accent',
        kind: 'topup',
      };
    case 'wallet_purchase':
      return {
        labelFa: 'خرید از کیف پول',
        labelEn: 'Wallet Purchase',
        icon: <Wallet />,
        tone: 'brand',
        kind: 'purchase',
      };
    default:
      return {
        labelFa: method,
        labelEn: method,
        icon: <CreditCard />,
        tone: 'neutral',
        kind: kind ?? 'topup',
      };
  }
}

export const DetailedAnalyticsPanel: React.FC = () => {
  const { locale, t } = useLanguage();
  const { formatMoney, formatNumber, formatShortDate, formatCompactNumber } = useFormatters();
  const isFa = locale === 'fa';
  const currency = t('common.currency');
  const pctSign = isFa ? '٪' : '%';

  const [range, setRange] = useState<RangeOpt>('30d');
  const [metric, setMetric] = useState<MetricOpt>('revenue');
  const [activeDayIdx, setActiveDayIdx] = useState<number | null>(null);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: queryKeys.analytics(range),
    queryFn: () => api.getAdminAnalytics(range),
    staleTime: 60_000,
  });

  const series = useMemo(() => data?.dailySeries ?? [], [data?.dailySeries]);

  const metricStats = useMemo(() => {
    let total = 0;
    let maxVal = 0;
    let peakDate: string | null = null;
    for (const d of series) {
      const v = getDailyMetricValue(d, metric);
      total += v;
      if (v > maxVal) {
        maxVal = v;
        peakDate = d.date;
      }
    }
    const avg = series.length > 0 ? Math.round(total / series.length) : 0;
    return { total, maxVal: Math.max(1, maxVal), rawMax: maxVal, avg, peakDate };
  }, [series, metric]);

  const isCurrencyMetric = metric === 'revenue' || metric === 'topups';
  const formatMetricValue = (v: number) => (isCurrencyMetric ? formatMoney(v) : formatNumber(v));

  const rangeOptions: SegmentedOption<RangeOpt>[] = [
    { id: '7d', label: isFa ? '۷ روز' : '7D' },
    { id: '30d', label: isFa ? '۳۰ روز' : '30D' },
    { id: '90d', label: isFa ? '۹۰ روز' : '90D' },
  ];

  const metricOptions: SegmentedOption<MetricOpt>[] = [
    { id: 'revenue', label: isFa ? 'درآمد فروش' : 'Sales', tone: 'brand' },
    { id: 'topups', label: isFa ? 'شارژ کیف پول' : 'Top-ups', tone: 'ok' },
    { id: 'purchases', label: isFa ? 'تعداد خرید' : 'Orders', tone: 'default' },
    { id: 'newUsers', label: isFa ? 'کاربر جدید' : 'New Users', tone: 'default' },
  ];

  const chartGradientColors: Record<MetricOpt, { top: string; bottom: string; solid: string }> = {
    revenue: { top: 'var(--rs-brand)', bottom: 'var(--rs-accent)', solid: 'var(--rs-brand)' },
    topups: { top: 'var(--rs-ok)', bottom: 'var(--rs-brand)', solid: 'var(--rs-ok)' },
    purchases: { top: 'var(--rs-info)', bottom: 'var(--rs-brand)', solid: 'var(--rs-info)' },
    newUsers: { top: 'var(--rs-accent)', bottom: 'var(--rs-brand)', solid: 'var(--rs-accent)' },
  };
  const activeColors = chartGradientColors[metric];

  const activeDay =
    activeDayIdx !== null && activeDayIdx >= 0 && activeDayIdx < series.length
      ? series[activeDayIdx]
      : null;

  const funnel = data?.funnel;
  const trialConvPct =
    funnel && funnel.trialClaims > 0
      ? Math.round((funnel.trialConverted / funnel.trialClaims) * 100)
      : 0;

  const funnelSteps: Array<{ label: string; value: number; tone: TileTone }> = funnel
    ? [
        { label: isFa ? 'استارت ربات' : 'Bot Starts', value: funnel.botStarts, tone: 'brand' },
        { label: isFa ? 'ورود وب‌اپ' : 'WebApp Opens', value: funnel.webappOpens, tone: 'info' },
        { label: isFa ? 'بازدید فروشگاه' : 'Shop Views', value: funnel.shopEnters, tone: 'accent' },
        {
          label: isFa ? 'شروع تسویه' : 'Checkout Starts',
          value: funnel.checkoutStarts,
          tone: 'warn',
        },
        {
          label: isFa ? 'خرید موفق' : 'Confirmed Purchases',
          value: funnel.purchaseConfirms,
          tone: 'ok',
        },
      ]
    : [];
  const maxFunnel = Math.max(1, ...funnelSteps.map((s) => s.value));
  const showTrackingSinceHint = Boolean(
    data?.funnelTrackingSince && series[0]?.date && data.funnelTrackingSince > series[0].date
  );

  const topPackages = data?.topPackages.slice(0, 6) ?? [];
  const maxPkgRevenue = Math.max(1, ...topPackages.map((p) => p.revenue));

  const paymentMethods = data?.paymentBreakdown ?? [];
  const topupMethods = paymentMethods.filter((pm) => {
    const meta = getPaymentMethodMeta(pm.method, pm.kind);
    return meta.kind === 'topup';
  });
  const purchaseMethods = paymentMethods.filter((pm) => {
    const meta = getPaymentMethodMeta(pm.method, pm.kind);
    return meta.kind === 'purchase';
  });
  const totalTopupAmount = topupMethods.reduce((s, pm) => s + pm.amount, 0);

  // Chart geometry
  const svgW = 540;
  const svgH = 144;
  const padLeft = 42;
  const padRight = 8;
  const padTop = 10;
  const baseLineY = 128;
  const plotH = baseLineY - padTop;
  const plotW = svgW - padLeft - padRight;
  const barSlot = series.length > 0 ? plotW / series.length : 12;
  const barW = Math.max(3, Math.min(20, barSlot * 0.68));
  const gradientId = `rs-analytics-grad-${metric}`;

  const xAxisIndices = useMemo(() => {
    if (series.length === 0) return [];
    if (series.length <= 4) return series.map((_, i) => i);
    const last = series.length - 1;
    return [0, Math.floor(last / 3), Math.floor((last * 2) / 3), last];
  }, [series]);

  return (
    <div className="space-y-3.5">
      {/* Daily Trend Chart Card */}
      <Card plain padding="lg" className="space-y-3.5 text-start">
        {/* Card Header + Range Switcher */}
        <div className="flex items-start sm:items-center justify-between gap-2.5 flex-wrap">
          <div className="flex items-center gap-2.5 min-w-0">
            <IconTile tone="brand" size="md">
              <TrendingUp />
            </IconTile>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-ink m-0 truncate">
                {isFa ? 'تحلیل روند فروش و رفتار کاربران' : 'Sales, Users & Funnel Trends'}
              </h3>
              <p className="text-[11px] text-ink-muted m-0">
                {isFa
                  ? 'نمودار روزانه تعاملی (روی هر ستون لمس کنید)'
                  : 'Interactive daily breakdown (tap any bar)'}
              </p>
            </div>
          </div>

          <SegmentedControl
            options={rangeOptions}
            value={range}
            onChange={(next) => {
              setRange(next);
              setActiveDayIdx(null);
            }}
            fullWidth={false}
            ariaLabel={isFa ? 'بازه زمانی' : 'Time range'}
          />
        </div>

        {/* Metric Segmented Switcher */}
        <SegmentedControl
          options={metricOptions}
          value={metric}
          onChange={(next) => {
            setMetric(next);
            setActiveDayIdx(null);
          }}
          ariaLabel={isFa ? 'شاخص نمودار' : 'Chart metric'}
        />

        {isError ? (
          <AlertBanner
            tone="danger"
            action={
              <Button size="xs" variant="secondary" onClick={() => void refetch()}>
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{isFa ? 'تلاش مجدد' : 'Retry'}</span>
              </Button>
            }
          >
            {isFa ? 'دریافت گزارش تحلیلی با خطا مواجه شد.' : 'Failed to load analytics report.'}
          </AlertBanner>
        ) : isLoading && !data ? (
          <div className="space-y-3 pt-1">
            <div className="flex items-center justify-between gap-3">
              <Skeleton className="h-7 w-40" />
              <Skeleton className="h-5 w-24" />
            </div>
            <Skeleton className="h-36 w-full rounded-tile" />
          </div>
        ) : (
          <>
            {/* Hero KPI Strip OR Interactive Selected-Day Readout */}
            {activeDay ? (
              <div className="p-2.5 rounded-tile bg-brand-soft/60 border border-brand/25 flex items-center justify-between gap-2 flex-wrap text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <Calendar className="w-3.5 h-3.5 text-brand-fg shrink-0" />
                  <span className="font-semibold text-brand-fg">
                    {formatShortDate(activeDay.date)}
                  </span>
                  <span className="text-ink-muted">·</span>
                  <span className="font-bold text-ink tnum">
                    <bdi dir="ltr">{formatMetricValue(getDailyMetricValue(activeDay, metric))}</bdi>
                    {isCurrencyMetric ? (
                      <span className="text-[11px] font-normal text-ink-muted ms-1">
                        {currency}
                      </span>
                    ) : null}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-[11px] text-ink-soft tnum">
                  <span>
                    {isFa ? 'خرید:' : 'Orders:'} <b>{formatNumber(activeDay.purchases)}</b>
                  </span>
                  <span>·</span>
                  <span>
                    {isFa ? 'کاربر جدید:' : 'New:'} <b>{formatNumber(activeDay.newUsers)}</b>
                  </span>
                  <button
                    type="button"
                    onClick={() => setActiveDayIdx(null)}
                    className="text-[10px] px-1.5 py-0.5 rounded bg-surface/80 text-ink-muted hover:text-ink border border-line cursor-pointer"
                  >
                    ✕
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex items-baseline justify-between gap-2 flex-wrap px-0.5">
                <div className="flex items-baseline gap-1.5">
                  <span className="text-xl font-extrabold text-ink tnum tracking-tight">
                    <bdi dir="ltr">{formatMetricValue(metricStats.total)}</bdi>
                  </span>
                  {isCurrencyMetric ? (
                    <span className="text-xs font-medium text-ink-muted">{currency}</span>
                  ) : null}
                </div>
                <div className="flex items-center gap-2 text-[11px] text-ink-muted tnum">
                  <span>
                    {isFa ? 'میانگین روزانه:' : 'Daily avg:'}{' '}
                    <b className="text-ink-soft">
                      <bdi dir="ltr">{formatMetricValue(metricStats.avg)}</bdi>
                    </b>
                  </span>
                  {metricStats.rawMax > 0 && metricStats.peakDate ? (
                    <Badge variant="neutral" size="xs">
                      {isFa ? 'اوج:' : 'Peak:'} {formatShortDate(metricStats.peakDate)}
                    </Badge>
                  ) : null}
                </div>
              </div>
            )}

            {/* SVG Bar Chart with Y-Axis Ticks, Dashed Gridlines & Touch Hit-Targets */}
            <div dir="ltr" className="w-full pt-1 select-none">
              <svg
                viewBox={`0 0 ${svgW} ${svgH}`}
                className="w-full h-36 overflow-visible"
                role="img"
                aria-label={isFa ? 'نمودار روند روزانه' : 'Daily trend chart'}
              >
                <defs>
                  <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={activeColors.top} stopOpacity={0.95} />
                    <stop offset="100%" stopColor={activeColors.bottom} stopOpacity={0.55} />
                  </linearGradient>
                </defs>

                {/* Horizontal Gridlines + Y-axis labels (deduplicated when rawMax <= 1) */}
                {(() => {
                  const rawMax = metricStats.rawMax;
                  const ratios = rawMax <= 0 ? [0] : rawMax === 1 ? [0, 1] : [0, 0.5, 1];
                  return ratios.map((ratio) => {
                    const y = baseLineY - ratio * plotH;
                    const tickVal = Math.round(rawMax * ratio);
                    return (
                      <g key={ratio}>
                        <line
                          x1={padLeft}
                          y1={y}
                          x2={svgW - padRight}
                          y2={y}
                          stroke={ratio === 0 ? 'var(--rs-line-strong)' : 'var(--rs-line)'}
                          strokeWidth={1}
                          strokeDasharray={ratio === 0 ? undefined : '3 4'}
                        />
                        <text
                          x={padLeft - 6}
                          y={y + 3}
                          textAnchor="end"
                          fill="var(--rs-ink-muted)"
                          fontSize={9.5}
                          className="tnum"
                        >
                          {ratio === 0 ? formatNumber(0) : formatCompactNumber(tickVal)}
                        </text>
                      </g>
                    );
                  });
                })()}

                {/* Bars + Full-Height Interactive Hit Targets */}
                {series.map((d, idx) => {
                  const v = getDailyMetricValue(d, metric);
                  const h = v > 0 ? Math.max(5, (v / metricStats.maxVal) * plotH) : 2;
                  const slotX = padLeft + idx * barSlot;
                  const x = slotX + (barSlot - barW) / 2;
                  const y = baseLineY - h;
                  const isActive = activeDayIdx === idx;
                  const isDimmed = activeDayIdx !== null && !isActive;
                  return (
                    <g
                      key={d.date}
                      className="cursor-pointer"
                      onClick={() => setActiveDayIdx(isActive ? null : idx)}
                      onMouseEnter={() => setActiveDayIdx(idx)}
                      onMouseLeave={() => setActiveDayIdx(null)}
                    >
                      {/* Invisible full-height touch target */}
                      <rect
                        x={slotX}
                        y={padTop}
                        width={barSlot}
                        height={plotH}
                        fill="transparent"
                      />
                      {isActive ? (
                        <line
                          x1={slotX + barSlot / 2}
                          y1={padTop}
                          x2={slotX + barSlot / 2}
                          y2={baseLineY}
                          stroke={activeColors.solid}
                          strokeOpacity={0.28}
                          strokeWidth={1.5}
                          strokeDasharray="2 3"
                        />
                      ) : null}
                      <rect
                        x={x}
                        y={y}
                        width={barW}
                        height={h}
                        rx={Math.min(4, barW / 2)}
                        fill={v > 0 ? `url(#${gradientId})` : 'var(--rs-surface-3)'}
                        fillOpacity={
                          v > 0 ? (isActive ? 1 : isDimmed ? 0.38 : 0.92) : isActive ? 0.7 : 0.5
                        }
                        className="transition-opacity duration-150"
                      />
                    </g>
                  );
                })}
              </svg>

              {/* Localized Jalali / Short X-Axis Dates (kept LTR to align with SVG padLeft=42 / padRight=8) */}
              {xAxisIndices.length > 0 && (
                <div
                  dir="ltr"
                  className="flex items-center justify-between text-[10px] text-ink-muted pt-1.5 pl-10 pr-2 tnum"
                >
                  {xAxisIndices.map((idx) => (
                    <span key={series[idx]?.date ?? idx}>{formatShortDate(series[idx]?.date)}</span>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </Card>

      {/* Funnel + Top Packages + Payment Methods */}
      {isLoading && !data ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5">
          <Card plain padding="lg" className="lg:col-span-5 space-y-3">
            <Skeleton className="h-5 w-36" />
            <Skeleton className="h-28 w-full rounded-tile" />
          </Card>
          <div className="lg:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <Card plain padding="lg" className="space-y-2.5">
              <Skeleton className="h-5 w-32" />
              <Skeleton className="h-28 w-full rounded-tile" />
            </Card>
            <Card plain padding="lg" className="space-y-2.5">
              <Skeleton className="h-5 w-32" />
              <Skeleton className="h-28 w-full rounded-tile" />
            </Card>
          </div>
        </div>
      ) : data ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5">
          {/* Conversion Funnel Card */}
          <Card plain padding="lg" className="lg:col-span-5 space-y-3.5 text-start">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 min-w-0">
                <IconTile tone="info" size="sm">
                  <Filter />
                </IconTile>
                <span className="text-xs font-semibold text-ink truncate">
                  {isFa ? 'قیف تبدیل کاربران' : 'Conversion Funnel'}
                </span>
              </div>
              <Badge variant={trialConvPct > 0 ? 'success' : 'neutral'} size="xs">
                {isFa
                  ? `تبدیل تست: ${formatNumber(trialConvPct)}${pctSign}`
                  : `Trial → Paid: ${formatNumber(trialConvPct)}${pctSign}`}
              </Badge>
            </div>

            {showTrackingSinceHint && data.funnelTrackingSince ? (
              <div className="text-[10.5px] text-ink-muted bg-surface-2 border border-line/70 rounded-ctl px-2.5 py-1.5 leading-relaxed">
                {isFa
                  ? `ثبت رویدادهای وب‌اپ و فروشگاه از ${formatShortDate(data.funnelTrackingSince)} فعال شده است.`
                  : `WebApp & shop event tracking active since ${formatShortDate(data.funnelTrackingSince)}.`}
              </div>
            ) : null}

            <div className="space-y-2.5">
              {funnelSteps.map((step) => {
                const pct =
                  step.value > 0 ? Math.max(4, Math.round((step.value / maxFunnel) * 100)) : 0;
                return (
                  <div key={step.label} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-ink-soft">{step.label}</span>
                      <div className="flex items-center gap-1.5 tnum">
                        <span className="font-bold text-ink">{formatNumber(step.value)}</span>
                      </div>
                    </div>
                    <ProgressBar value={pct} tone={step.tone} size="sm" label={step.label} />
                  </div>
                );
              })}
            </div>

            {funnel && (
              <div className="pt-2.5 border-t border-line grid grid-cols-3 gap-2">
                <div className="p-2 rounded-ctl bg-surface-2 border border-line/60 text-center">
                  <div className="flex items-center justify-center gap-1 text-[10px] text-ink-muted">
                    <Sparkles className="w-3 h-3 text-info-fg" />
                    <span>{isFa ? 'تست' : 'Trials'}</span>
                  </div>
                  <div className="text-xs font-bold text-ink tnum mt-0.5">
                    {formatNumber(funnel.trialClaims)}
                  </div>
                </div>
                <div className="p-2 rounded-ctl bg-surface-2 border border-line/60 text-center">
                  <div className="flex items-center justify-center gap-1 text-[10px] text-ink-muted">
                    <Gift className="w-3 h-3 text-accent-fg" />
                    <span>{isFa ? 'گردونه' : 'Wheel'}</span>
                  </div>
                  <div className="text-xs font-bold text-ink tnum mt-0.5">
                    {formatNumber(funnel.wheelSpins)}
                  </div>
                </div>
                <div className="p-2 rounded-ctl bg-surface-2 border border-line/60 text-center">
                  <div className="flex items-center justify-center gap-1 text-[10px] text-ink-muted">
                    <Users className="w-3 h-3 text-ok-fg" />
                    <span>{isFa ? 'معرفی' : 'Referrals'}</span>
                  </div>
                  <div className="text-xs font-bold text-ink tnum mt-0.5">
                    {formatNumber(funnel.referralSignups)}
                  </div>
                </div>
              </div>
            )}
          </Card>

          {/* Top Packages & Payment Breakdown */}
          <div className="lg:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            {/* Top Packages Card */}
            <Card plain padding="lg" className="space-y-3 text-start">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <IconTile tone="ok" size="sm">
                    <Package />
                  </IconTile>
                  <span className="text-xs font-semibold text-ink truncate">
                    {isFa ? 'پرفروش‌ترین بسته‌ها' : 'Top Packages'}
                  </span>
                </div>
                {topPackages.length > 0 && (
                  <Badge variant="neutral" size="xs">
                    {formatNumber(topPackages.length)}
                  </Badge>
                )}
              </div>

              {topPackages.length === 0 ? (
                <EmptyState
                  icon={<Package className="w-5 h-5" />}
                  title={isFa ? 'فروشی در این بازه ثبت نشده' : 'No sales in this range'}
                  className="p-4 sm:p-5 border-dashed shadow-none bg-surface-2/60"
                />
              ) : (
                <div className="space-y-2.5">
                  {topPackages.map((pkg, idx) => {
                    const displayLabel = formatAnalyticsPackageLabel(pkg.packageName, locale);
                    const sharePct = Math.max(4, Math.round((pkg.revenue / maxPkgRevenue) * 100));
                    return (
                      <div key={pkg.packageName} className="space-y-1">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-surface-2 border border-line text-[10px] font-bold text-ink-muted shrink-0 tnum">
                              {formatNumber(idx + 1)}
                            </span>
                            <span className="font-medium text-ink truncate" title={displayLabel}>
                              {displayLabel}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0 tnum">
                            <Badge variant="neutral" size="xs">
                              {isFa
                                ? `${formatNumber(pkg.count)} فروش`
                                : `${formatNumber(pkg.count)}×`}
                            </Badge>
                            <span className="font-semibold text-ink">
                              <bdi dir="ltr">{formatMoney(pkg.revenue)}</bdi>
                              <span className="text-[10px] font-normal text-ink-muted ms-0.5">
                                {currency}
                              </span>
                            </span>
                          </div>
                        </div>
                        <ProgressBar value={sharePct} tone={idx === 0 ? 'ok' : 'brand'} size="sm" />
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>

            {/* Payment Methods Breakdown Card */}
            <Card plain padding="lg" className="space-y-3 text-start">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <IconTile tone="warn" size="sm">
                    <CreditCard />
                  </IconTile>
                  <span className="text-xs font-semibold text-ink truncate">
                    {isFa ? 'تفکیک روش‌های پرداخت' : 'Payment Breakdown'}
                  </span>
                </div>
              </div>

              {paymentMethods.length === 0 ? (
                <EmptyState
                  icon={<CreditCard className="w-5 h-5" />}
                  title={isFa ? 'تراکنشی در این بازه ثبت نشده' : 'No payments in this range'}
                  className="p-4 sm:p-5 border-dashed shadow-none bg-surface-2/60"
                />
              ) : (
                <div className="space-y-3">
                  {/* Top-up Inflows */}
                  {topupMethods.length > 0 && (
                    <div className="space-y-2">
                      <div className="text-[10.5px] font-semibold text-ink-muted">
                        {isFa ? 'ورودی شارژ کیف پول' : 'Wallet Top-up Inflows'}
                      </div>
                      {topupMethods.map((pm) => {
                        const meta = getPaymentMethodMeta(pm.method, pm.kind);
                        const share =
                          totalTopupAmount > 0
                            ? Math.round((pm.amount / totalTopupAmount) * 100)
                            : 0;
                        return (
                          <div
                            key={pm.method}
                            className="p-2.5 rounded-tile bg-surface-2 border border-line/70 space-y-1.5"
                          >
                            <div className="flex items-center justify-between gap-2 text-xs">
                              <div className="flex items-center gap-2 min-w-0">
                                <IconTile tone={meta.tone} size="sm">
                                  {meta.icon}
                                </IconTile>
                                <div className="min-w-0">
                                  <div className="font-semibold text-ink truncate">
                                    {isFa ? meta.labelFa : meta.labelEn}
                                  </div>
                                  <div className="text-[10.5px] text-ink-muted tnum">
                                    {isFa
                                      ? `${formatNumber(pm.count)} تراکنش · ${formatNumber(share)}${pctSign}`
                                      : `${formatNumber(pm.count)} tx · ${formatNumber(share)}${pctSign}`}
                                  </div>
                                </div>
                              </div>
                              <div className="text-end shrink-0 tnum">
                                <span className="font-bold text-ink">
                                  <bdi dir="ltr">{formatMoney(pm.amount)}</bdi>
                                </span>
                                <span className="text-[10px] text-ink-muted ms-1">{currency}</span>
                              </div>
                            </div>
                            <ProgressBar value={share} tone={meta.tone} size="sm" />
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Wallet Purchases (Spend) */}
                  {purchaseMethods.length > 0 && (
                    <div className="space-y-2 pt-1 border-t border-line/70">
                      <div className="text-[10.5px] font-semibold text-ink-muted">
                        {isFa ? 'مصرف خرید سرویس از کیف پول' : 'Service Purchases from Wallet'}
                      </div>
                      {purchaseMethods.map((pm) => {
                        const meta = getPaymentMethodMeta(pm.method, pm.kind);
                        return (
                          <div
                            key={pm.method}
                            className="p-2.5 rounded-tile bg-surface-2 border border-line/70 flex items-center justify-between gap-2 text-xs"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <IconTile tone={meta.tone} size="sm">
                                {meta.icon}
                              </IconTile>
                              <div className="min-w-0">
                                <div className="font-semibold text-ink truncate">
                                  {isFa ? meta.labelFa : meta.labelEn}
                                </div>
                                <div className="text-[10.5px] text-ink-muted tnum">
                                  {isFa
                                    ? `${formatNumber(pm.count)} سفارش موفق`
                                    : `${formatNumber(pm.count)} completed orders`}
                                </div>
                              </div>
                            </div>
                            <div className="text-end shrink-0 tnum">
                              <span className="font-bold text-ink">
                                <bdi dir="ltr">{formatMoney(pm.amount)}</bdi>
                              </span>
                              <span className="text-[10px] text-ink-muted ms-1">{currency}</span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </Card>
          </div>
        </div>
      ) : null}
    </div>
  );
};
