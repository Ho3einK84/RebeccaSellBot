import { InlineKeyboard } from 'grammy';
import {
  referralAntiFraudEnabled,
  referralBurstMaxSignups,
  referralBurstWindowMinutes,
  referralIdleMinInvited,
} from '../../../domain/services/FeatureSettings.js';
import { localizedNumber, t } from '../../locale.js';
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
            value: `${localizedNumber(cashback, ctx)}%`,
          },
          {
            label: t(ctx, 'admin_setting_referral_antifraud_enabled'),
            value: buildStatusBadge(ctx, antiFraudOn ? 'active' : 'inactive'),
          },
          ...(antiFraudOn
            ? [
                {
                  label: t(ctx, 'admin_setting_referral_burst_max_signups'),
                  value: `${localizedNumber(burstMax, ctx)} / ${localizedNumber(burstWindow, ctx)}m`,
                },
                {
                  label: t(ctx, 'admin_setting_referral_idle_min_invited'),
                  value: localizedNumber(idleMin, ctx),
                },
              ]
            : []),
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
            value: `${localizedNumber(baseLuck, ctx)}%`,
          },
          {
            label: t(ctx, 'admin_setting_lucky_wheel_decay_percent'),
            value: `${localizedNumber(decayPercent, ctx)}%`,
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

// ── 4. Packages & Categories (`adm:pkg:*`, `adm:cat:*`) ──────────────────────

export function registerGrowthRoutes(): void {
  registerAdminRoute('adm:grw', async (ctx, _m, notice) => renderGrowthScreen(ctx, notice));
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
