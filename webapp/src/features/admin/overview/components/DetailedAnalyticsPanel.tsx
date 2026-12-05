import React, { useState } from 'react';
import { TrendingUp, Filter, Package, CreditCard } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Card } from '@/shared/components/ui/Card.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { api } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';

type RangeOpt = '7d' | '30d' | '90d';

export const DetailedAnalyticsPanel: React.FC = () => {
  const { locale } = useLanguage();
  const { formatMoney, formatNumber } = useFormatters();
  const isFa = locale === 'fa';
  const [range, setRange] = useState<RangeOpt>('30d');
  const [metric, setMetric] = useState<'revenue' | 'purchases' | 'newUsers'>('revenue');

  const { data, isLoading } = useQuery({
    queryKey: queryKeys.analytics(range),
    queryFn: () => api.getAdminAnalytics(range),
    staleTime: 60_000,
  });

  const series = data?.dailySeries ?? [];
  const maxVal = Math.max(
    1,
    ...series.map((d) =>
      metric === 'revenue' ? d.revenue : metric === 'purchases' ? d.purchases : d.newUsers
    )
  );
  const totalInMetric = series.reduce(
    (sum, d) =>
      sum + (metric === 'revenue' ? d.revenue : metric === 'purchases' ? d.purchases : d.newUsers),
    0
  );

  const funnel = data?.funnel;
  const trialConvPct =
    funnel && funnel.trialClaims > 0
      ? Math.round((funnel.trialConverted / funnel.trialClaims) * 100)
      : 0;

  const funnelSteps = funnel
    ? [
        { label: isFa ? 'استارت ربات' : 'Bot Starts', value: funnel.botStarts },
        { label: isFa ? 'ورود وب‌اپ' : 'WebApp Opens', value: funnel.webappOpens },
        { label: isFa ? 'ورود فروشگاه' : 'Shop Views', value: funnel.shopEnters },
        { label: isFa ? 'شروع تسویه' : 'Checkout Starts', value: funnel.checkoutStarts },
        { label: isFa ? 'خرید موفق' : 'Confirmed Purchases', value: funnel.purchaseConfirms },
      ]
    : [];
  const maxFunnel = Math.max(1, ...funnelSteps.map((s) => s.value));

  const svgW = 540;
  const svgH = 120;
  const padX = 8;
  const baseLineY = 108;
  const maxH = 92;
  const barSlot = series.length > 0 ? (svgW - padX * 2) / series.length : 12;
  const barW = Math.max(2, Math.min(18, barSlot * 0.72));

  return (
    <div className="space-y-3.5">
      {/* Daily Trend Chart Card */}
      <Card padding="lg" className="space-y-3.5 text-start">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2.5 min-w-0">
            <IconTile tone="brand" size="md">
              <TrendingUp />
            </IconTile>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-ink m-0 truncate">
                {isFa ? 'تحلیل روند فروش، کاربران و رفتار' : 'Sales, Users & Funnel Trends'}
              </h3>
              <p className="text-xs text-ink-muted m-0">
                {metric === 'revenue'
                  ? isFa
                    ? `جمع درآمد بازه: ${formatMoney(totalInMetric)} تومان`
                    : `Period revenue: ${formatMoney(totalInMetric)} Toman`
                  : metric === 'purchases'
                    ? isFa
                      ? `جمع خریدها: ${formatNumber(totalInMetric)}`
                      : `Total purchases: ${formatNumber(totalInMetric)}`
                    : isFa
                      ? `کاربران جدید: ${formatNumber(totalInMetric)}`
                      : `New users: ${formatNumber(totalInMetric)}`}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            {(['7d', '30d', '90d'] as const).map((r) => (
              <Button
                key={r}
                variant={range === r ? 'primary' : 'secondary'}
                size="xs"
                onClick={() => setRange(r)}
              >
                {r === '7d'
                  ? isFa
                    ? '۷ روز'
                    : '7D'
                  : r === '30d'
                    ? isFa
                      ? '۳۰ روز'
                      : '30D'
                    : isFa
                      ? '۹۰ روز'
                      : '90D'}
              </Button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          {[
            { id: 'revenue' as const, fa: 'درآمد', en: 'Revenue' },
            { id: 'purchases' as const, fa: 'تعداد خرید', en: 'Purchases' },
            { id: 'newUsers' as const, fa: 'کاربر جدید', en: 'New Users' },
          ].map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setMetric(m.id)}
              className={`px-2.5 py-1 rounded-full text-[11px] font-medium border cursor-pointer transition-colors ${
                metric === m.id
                  ? 'border-brand bg-brand-soft text-brand-fg'
                  : 'border-line bg-surface-2 text-ink-muted hover:text-ink'
              }`}
            >
              {isFa ? m.fa : m.en}
            </button>
          ))}
        </div>

        {isLoading && !data ? (
          <div className="h-28 rounded-ctl bg-surface-2 animate-pulse" />
        ) : (
          <div dir="ltr" className="w-full">
            <svg viewBox={`0 0 ${svgW} ${svgH}`} className="w-full h-28 overflow-visible">
              <line
                x1={padX}
                y1={baseLineY}
                x2={svgW - padX}
                y2={baseLineY}
                stroke="var(--rs-line-strong)"
                strokeWidth={1}
              />
              {series.map((d, idx) => {
                const v =
                  metric === 'revenue'
                    ? d.revenue
                    : metric === 'purchases'
                      ? d.purchases
                      : d.newUsers;
                const h = v > 0 ? Math.max(4, (v / maxVal) * maxH) : 2;
                const x = padX + idx * barSlot + (barSlot - barW) / 2;
                const y = baseLineY - h;
                return (
                  <rect
                    key={d.date}
                    x={x}
                    y={y}
                    width={barW}
                    height={h}
                    rx={2}
                    fill="var(--rs-brand)"
                    fillOpacity={v > 0 ? 0.88 : 0.16}
                  >
                    <title>{`${d.date}: ${v}`}</title>
                  </rect>
                );
              })}
            </svg>
            {series.length > 1 && (
              <div className="flex items-center justify-between text-[10px] text-ink-muted font-mono pt-1">
                <span>{series[0]?.date}</span>
                <span>{series[Math.floor(series.length / 2)]?.date}</span>
                <span>{series[series.length - 1]?.date}</span>
              </div>
            )}
          </div>
        )}
      </Card>

      {/* Funnel + Top Packages + Payment Methods */}
      {data && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5">
          {/* Funnel Card */}
          <Card padding="lg" className="lg:col-span-5 space-y-3 text-start">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <IconTile tone="info" size="sm">
                  <Filter />
                </IconTile>
                <span className="text-xs font-semibold text-ink">
                  {isFa ? 'قیف تبدیل کاربران' : 'Conversion Funnel'}
                </span>
              </div>
              <Badge variant="success" size="xs">
                {isFa ? `تبدیل تست: ${trialConvPct}%` : `Trial->Paid: ${trialConvPct}%`}
              </Badge>
            </div>
            <div className="space-y-2">
              {funnelSteps.map((step) => {
                const pct = Math.max(4, Math.round((step.value / maxFunnel) * 100));
                return (
                  <div key={step.label} className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-ink-muted">{step.label}</span>
                      <span className="font-semibold tnum text-ink">
                        {formatNumber(step.value)}
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-surface-3 overflow-hidden">
                      <div className="h-full bg-brand rounded-full" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
            {funnel && (
              <div className="pt-2 border-t border-line flex items-center justify-between text-[11px] text-ink-muted flex-wrap gap-2">
                <span>
                  {isFa ? 'تست:' : 'Trials:'} <b>{formatNumber(funnel.trialClaims)}</b>
                </span>
                <span>
                  {isFa ? 'گردونه:' : 'Wheel:'} <b>{formatNumber(funnel.wheelSpins)}</b>
                </span>
                <span>
                  {isFa ? 'معرفی:' : 'Referrals:'} <b>{formatNumber(funnel.referralSignups)}</b>
                </span>
              </div>
            )}
          </Card>

          {/* Top Packages & Payments */}
          <div className="lg:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <Card padding="lg" className="space-y-2.5 text-start">
              <div className="flex items-center gap-2">
                <IconTile tone="ok" size="sm">
                  <Package />
                </IconTile>
                <span className="text-xs font-semibold text-ink">
                  {isFa ? 'پرفروش‌ترین بسته‌ها' : 'Top Packages'}
                </span>
              </div>
              {data.topPackages.length === 0 ? (
                <p className="text-xs text-ink-muted m-0">
                  {isFa ? 'فروشی در این بازه ثبت نشده.' : 'No sales in range.'}
                </p>
              ) : (
                <div className="space-y-2">
                  {data.topPackages.slice(0, 6).map((pkg) => (
                    <div
                      key={pkg.packageName}
                      className="flex items-center justify-between gap-2 text-xs border-b border-line/60 pb-1.5 last:border-0"
                    >
                      <span className="truncate text-ink">{pkg.packageName}</span>
                      <span className="shrink-0 tnum text-ink-muted">
                        {formatNumber(pkg.count)}× • {formatMoney(pkg.revenue)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </Card>

            <Card padding="lg" className="space-y-2.5 text-start">
              <div className="flex items-center gap-2">
                <IconTile tone="warn" size="sm">
                  <CreditCard />
                </IconTile>
                <span className="text-xs font-semibold text-ink">
                  {isFa ? 'تفکیک روش‌های پرداخت' : 'Payment Breakdown'}
                </span>
              </div>
              {data.paymentBreakdown.length === 0 ? (
                <p className="text-xs text-ink-muted m-0">
                  {isFa ? 'تراکنشی در این بازه ثبت نشده.' : 'No payments in range.'}
                </p>
              ) : (
                <div className="space-y-2">
                  {data.paymentBreakdown.map((pm) => (
                    <div
                      key={pm.method}
                      className="flex items-center justify-between gap-2 text-xs border-b border-line/60 pb-1.5 last:border-0"
                    >
                      <span className="font-mono text-ink truncate">{pm.method}</span>
                      <span className="shrink-0 tnum text-ink-muted">
                        {formatNumber(pm.count)}× • {formatMoney(pm.amount)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </div>
        </div>
      )}
    </div>
  );
};
