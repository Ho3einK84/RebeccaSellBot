import { InlineKeyboard } from 'grammy';
import {
  referralAntiFraudEnabled,
  referralBurstMaxSignups,
  referralBurstWindowMinutes,
  referralIdleMinInvited,
} from '../../../domain/services/FeatureSettings.js';
import { localizedNumber, resolveContextLocale, t } from '../../locale.js';
import { escapeTelegramMarkdown } from '../../rendering.js';
import {
  buildAdminScreen,
  buildBreadcrumb,
  buildStatusBadge,
  renderScreen,
  type AdminScreenNotice,
} from '../../ui.js';
import type { MenuContext } from '../../types.js';
import { appendAdminFooterNav, markAdminContext } from '../adminNav.js';
import { registerAdminRoute } from '../adminRouter.js';
import type { SettingKey } from '../settings/catalog.js';
import { startSimpleSettingEdit } from './shared.js';

export async function renderGrowthScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const ts = ctx.services.translationService;
  const refBonus = ts.getSettingNum('referral_bonus_toman', 10_000);
  const cashback = ts.getSettingNum('cashback_percent', 5);
  const wheelOn = ts.getSettingBool('lucky_wheel_enabled', true);
  const antiFraudOn = referralAntiFraudEnabled(ts);
  const burstMax = referralBurstMaxSignups(ts);
  const burstWindow = referralBurstWindowMinutes(ts);
  const idleMin = referralIdleMinInvited(ts);
  const isFa = resolveContextLocale(ctx) === 'fa';
  const openFraudCount =
    (await ctx.services.referralFraudService?.countOpenFlags?.().catch(() => 0)) ?? 0;

  const text = buildAdminScreen({
    emoji: '🎡',
    title: t(ctx, 'admin_growth_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_sales_title'),
      t(ctx, 'admin_growth_title')
    ),
    notice,
    sections: [
      {
        emoji: '👥',
        title: t(ctx, 'admin_setting_group_referral'),
        fields: [
          {
            label: t(ctx, 'admin_setting_referral_bonus_toman'),
            value: `${localizedNumber(refBonus, ctx)} ${t(ctx, 'currency_toman')}`,
          },
          {
            label: t(ctx, 'admin_setting_cashback_percent'),
            value: `${localizedNumber(cashback, ctx)}${isFa ? '٪' : '%'}`,
          },
          {
            label: t(ctx, 'admin_setting_referral_antifraud_enabled'),
            value: buildStatusBadge(ctx, antiFraudOn ? 'active' : 'inactive'),
          },
          ...(antiFraudOn
            ? [
                {
                  label: t(ctx, 'admin_setting_referral_burst_max_signups'),
                  value: isFa
                    ? `${localizedNumber(burstMax, ctx)} در ${localizedNumber(burstWindow, ctx)} دقیقه`
                    : `${localizedNumber(burstMax, ctx)} / ${localizedNumber(burstWindow, ctx)}m`,
                },
                {
                  label: t(ctx, 'admin_setting_referral_idle_min_invited'),
                  value: localizedNumber(idleMin, ctx),
                },
              ]
            : []),
          {
            label: isFa ? 'صف بررسی ضدتقلب رفرال' : 'Open Fraud Flags',
            value:
              openFraudCount > 0
                ? buildStatusBadge(ctx, 'warning', localizedNumber(openFraudCount, ctx))
                : localizedNumber(0, ctx),
          },
        ],
      },
      {
        emoji: '🎡',
        title: t(ctx, 'admin_sales_lucky_wheel_title'),
        fields: [
          {
            label: t(ctx, 'admin_setting_lucky_wheel_enabled'),
            value: buildStatusBadge(ctx, wheelOn ? 'active' : 'inactive'),
          },
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(t(ctx, 'admin_setting_referral_bonus_toman'), 'adm:grw:ed:referral_bonus_toman')
    .text(t(ctx, 'admin_setting_cashback_percent'), 'adm:grw:ed:cashback_percent')
    .row()
    .text(
      `${t(ctx, 'admin_setting_referral_antifraud_enabled')}: ${antiFraudOn ? '🟢' : '⚪'}`,
      'adm:grw:af:tg'
    )
    .row()
    .text(
      t(ctx, 'admin_setting_referral_burst_max_signups'),
      'adm:grw:ed:referral_burst_max_signups'
    )
    .text(
      t(ctx, 'admin_setting_referral_burst_window_minutes'),
      'adm:grw:ed:referral_burst_window_minutes'
    )
    .row()
    .text(t(ctx, 'admin_setting_referral_idle_min_invited'), 'adm:grw:ed:referral_idle_min_invited')
    .row()
    .text(
      openFraudCount > 0
        ? isFa
          ? `🚨 صف بررسی ضدتقلب رفرال (${localizedNumber(openFraudCount, ctx)})`
          : `🚨 Fraud Review Queue (${openFraudCount})`
        : isFa
          ? '🛡️ صف بررسی ضدتقلب رفرال'
          : '🛡️ Referral Fraud Queue',
      'adm:rff:q:1'
    )
    .row()
    .text(
      `${t(ctx, 'admin_setting_lucky_wheel_enabled')}: ${buildStatusBadge(ctx, wheelOn ? 'active' : 'inactive')}`,
      'adm:grw:w:tg'
    )
    .row()
    .text(t(ctx, 'admin_growth_wheel_settings_button'), 'adm:grw:wheel')
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:sales',
    backLabel: t(ctx, 'admin_menu_back_to_sales'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderLuckyWheelScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const ts = ctx.services.translationService;
  const isFa = resolveContextLocale(ctx) === 'fa';
  const enabled = ts.getSettingBool('lucky_wheel_enabled', true);
  const minAmount = ts.getSettingNum('lucky_wheel_min_amount', 1_000);
  const maxAmount = ts.getSettingNum('lucky_wheel_max_amount', 50_000);
  const baseLuck = ts.getSettingNum('lucky_wheel_base_luck_percent', 50);
  const decayPercent = ts.getSettingNum('lucky_wheel_decay_percent', 10);
  const cooldownHours = ts.getSettingNum('lucky_wheel_cooldown_hours', 24);
  const maxSpins = ts.getSettingNum('lucky_wheel_max_spins', 5);

  const text = buildAdminScreen({
    emoji: '🎡',
    title: t(ctx, 'admin_sales_lucky_wheel_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_sales_title'),
      t(ctx, 'admin_growth_title'),
      t(ctx, 'admin_sales_lucky_wheel_title')
    ),
    notice,
    primary: {
      emoji: enabled ? '🟢' : '⚪️',
      label: t(ctx, 'admin_setting_lucky_wheel_enabled'),
      value: buildStatusBadge(ctx, enabled ? 'active' : 'inactive'),
      inline: true,
    },
    sections: [
      {
        fields: [
          {
            label: t(ctx, 'admin_setting_lucky_wheel_min_amount'),
            value: `${localizedNumber(minAmount, ctx)} ${t(ctx, 'currency_toman')}`,
          },
          {
            label: t(ctx, 'admin_setting_lucky_wheel_max_amount'),
            value: `${localizedNumber(maxAmount, ctx)} ${t(ctx, 'currency_toman')}`,
          },
          {
            label: t(ctx, 'admin_setting_lucky_wheel_base_luck_percent'),
            value: `${localizedNumber(baseLuck, ctx)}${isFa ? '٪' : '%'}`,
          },
          {
            label: t(ctx, 'admin_setting_lucky_wheel_decay_percent'),
            value: `${localizedNumber(decayPercent, ctx)}${isFa ? '٪' : '%'}`,
          },
          {
            label: t(ctx, 'admin_setting_lucky_wheel_cooldown_hours'),
            value: `${localizedNumber(cooldownHours, ctx)} ${t(ctx, 'hours_unit')}`,
          },
          {
            label: t(ctx, 'admin_setting_lucky_wheel_max_spins'),
            value: localizedNumber(maxSpins, ctx),
          },
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(
      `${t(ctx, 'admin_setting_lucky_wheel_enabled')}: ${buildStatusBadge(ctx, enabled ? 'active' : 'inactive')}`,
      'adm:grw:w:tg:wheel'
    )
    .row()
    .text(t(ctx, 'admin_setting_lucky_wheel_min_amount'), 'adm:grw:ed:lucky_wheel_min_amount')
    .text(t(ctx, 'admin_setting_lucky_wheel_max_amount'), 'adm:grw:ed:lucky_wheel_max_amount')
    .row()
    .text(
      t(ctx, 'admin_setting_lucky_wheel_base_luck_percent'),
      'adm:grw:ed:lucky_wheel_base_luck_percent'
    )
    .text(t(ctx, 'admin_setting_lucky_wheel_decay_percent'), 'adm:grw:ed:lucky_wheel_decay_percent')
    .row()
    .text(
      t(ctx, 'admin_setting_lucky_wheel_cooldown_hours'),
      'adm:grw:ed:lucky_wheel_cooldown_hours'
    )
    .text(t(ctx, 'admin_setting_lucky_wheel_max_spins'), 'adm:grw:ed:lucky_wheel_max_spins')
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:grw',
    backLabel: `‹ ${t(ctx, 'admin_growth_title')}`,
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderReferralFraudQueueScreen(
  ctx: MenuContext,
  page = 1,
  notice?: AdminScreenNotice
): Promise<void> {
  const svc = ctx.services?.referralFraudService;
  if (!svc) return;
  markAdminContext(ctx);
  const isFa = resolveContextLocale(ctx) === 'fa';
  const safePage = Math.max(1, Math.trunc(page));
  const res = await svc.listFlags({ status: 'open', page: safePage, limit: 5 });

  const fields =
    res.items.length > 0
      ? res.items.map((flag) => {
          const reasonText =
            flag.reason === 'burst_signups'
              ? isFa
                ? 'ثبت‌نام انبوه (Burst)'
                : 'Burst Signups'
              : isFa
                ? 'زیرمجموعه غیرفعال (Idle)'
                : 'Idle Referrals';
          const who = flag.referrerUsername
            ? `@${escapeTelegramMarkdown(flag.referrerUsername)} (\`${flag.referrerTelegramId}\`)`
            : `\`${flag.referrerTelegramId}\``;
          const heldText =
            flag.heldAmount > 0
              ? ` · ${localizedNumber(flag.heldAmount, ctx)} ${t(ctx, 'currency_toman')}`
              : '';
          return {
            label: `🚨 ${who}`,
            value: `${reasonText}${heldText}`,
          };
        })
      : [
          {
            label: isFa ? 'وضعیت' : 'Status',
            value: isFa
              ? 'هیچ گزارش باز ضدتقلب رفرال وجود ندارد.'
              : 'No open referral fraud flags.',
          },
        ];

  const text = buildAdminScreen({
    emoji: '🚨',
    title: isFa ? 'صف بررسی ضدتقلب رفرال' : 'Referral Anti-Fraud Queue',
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_sales_title'),
      t(ctx, 'admin_growth_title'),
      isFa ? 'صف ضدتقلب' : 'Fraud Queue'
    ),
    notice,
    primary: {
      emoji: res.openCount > 0 ? '⚠️' : '🟢',
      label: isFa ? 'گزارش‌های منتظر بررسی' : 'Open Flags',
      value: `${localizedNumber(res.openCount, ctx)} · ${isFa ? 'صفحه' : 'Page'} ${localizedNumber(res.page, ctx)}/${localizedNumber(res.totalPages, ctx)}`,
      inline: true,
    },
    sections: [{ fields }],
    footer: isFa
      ? 'با «تأیید و رفع تعلیق» پاداش معلق‌شده آزاد و حساب رفرال کاربر دوباره فعال می‌شود.'
      : 'Approve releases held rewards and unsuspends referral payouts for the user.',
  });

  const kb = new InlineKeyboard();
  for (const flag of res.items) {
    kb.text(`✅ ${flag.referrerTelegramId}`, `adm:rff:qa:${flag.id}`)
      .text(`❌ ${flag.referrerTelegramId}`, `adm:rff:qr:${flag.id}`)
      .text('👤', `adm:usr:v:${flag.referrerTelegramId}`)
      .row();
  }
  if (res.totalPages > 1) {
    if (res.page > 1) kb.text(isFa ? '◀️ قبلی' : '◀️ Prev', `adm:rff:q:${res.page - 1}`);
    if (res.page < res.totalPages) {
      kb.text(isFa ? 'بعدی ▶️' : 'Next ▶️', `adm:rff:q:${res.page + 1}`);
    }
    kb.row();
  }
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:grw',
    backLabel: `‹ ${t(ctx, 'admin_growth_title')}`,
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export function registerGrowthRoutes(): void {
  registerAdminRoute('adm:grw', async (ctx, _m, notice) => renderGrowthScreen(ctx, notice));
  registerAdminRoute(/^adm:rff:q:(\d+)$/u, async (ctx, match, notice) => {
    await renderReferralFraudQueueScreen(ctx, Number(match?.[1] ?? 1), notice);
  });
  registerAdminRoute(/^adm:rff:qa:([A-Za-z0-9_-]{8,36})$/u, async (ctx, match) => {
    const svc = ctx.services?.referralFraudService;
    const flagId = match?.[1];
    if (!svc || !flagId) return;
    const res = await svc.approveFlag(flagId, ctx.from!.id, { unsuspendReferrer: true });
    await renderReferralFraudQueueScreen(ctx, 1, {
      tone: res?.approved ? 'success' : 'info',
      text: res?.approved
        ? t(ctx, 'admin_user_rff_approved')
        : t(ctx, 'admin_user_rff_already_resolved'),
    });
  });
  registerAdminRoute(/^adm:rff:qr:([A-Za-z0-9_-]{8,36})$/u, async (ctx, match) => {
    const svc = ctx.services?.referralFraudService;
    const flagId = match?.[1];
    if (!svc || !flagId) return;
    const res = await svc.rejectFlag(flagId, ctx.from!.id);
    await renderReferralFraudQueueScreen(ctx, 1, {
      tone: res?.rejected ? 'warning' : 'info',
      text: res?.rejected
        ? t(ctx, 'admin_user_rff_rejected')
        : t(ctx, 'admin_user_rff_already_resolved'),
    });
  });
  registerAdminRoute('adm:grw:wheel', async (ctx, _m, notice) =>
    renderLuckyWheelScreen(ctx, notice)
  );
  registerAdminRoute('adm:grw:w:tg', async (ctx) => {
    if (!ctx.services) return;
    const next = !ctx.services.translationService.getSettingBool('lucky_wheel_enabled', true);
    await ctx.services.translationService.updateSetting('lucky_wheel_enabled', String(next));
    await renderGrowthScreen(ctx, { tone: 'success', text: t(ctx, 'admin_setting_saved_title') });
  });
  registerAdminRoute('adm:grw:w:tg:wheel', async (ctx) => {
    if (!ctx.services) return;
    const next = !ctx.services.translationService.getSettingBool('lucky_wheel_enabled', true);
    await ctx.services.translationService.updateSetting('lucky_wheel_enabled', String(next));
    await renderLuckyWheelScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });
  registerAdminRoute('adm:grw:af:tg', async (ctx) => {
    if (!ctx.services) return;
    const next = !referralAntiFraudEnabled(ctx.services.translationService);
    await ctx.services.translationService.updateSetting('referral_antifraud_enabled', String(next));
    await renderGrowthScreen(ctx, { tone: 'success', text: t(ctx, 'admin_setting_saved_title') });
  });
  registerAdminRoute(
    /^adm:grw:ed:(referral_bonus_toman|cashback_percent|referral_burst_max_signups|referral_burst_window_minutes|referral_idle_min_invited|lucky_wheel_min_amount|lucky_wheel_max_amount|lucky_wheel_base_luck_percent|lucky_wheel_decay_percent|lucky_wheel_cooldown_hours|lucky_wheel_max_spins)$/u,
    async (ctx, match) => {
      const key = match![1] as SettingKey;
      const returnRoute = key.startsWith('lucky_wheel_') ? 'adm:grw:wheel' : 'adm:grw';
      await startSimpleSettingEdit(ctx, key, returnRoute);
    }
  );

  // ── Packages ──
}
