import { InlineKeyboard } from 'grammy';
import {
  addonExtraDaysEnabled,
  addonExtraDaysMax,
  addonExtraDaysMin,
  addonExtraDaysPricePerDay,
  addonExtraGbEnabled,
  addonExtraGbMax,
  addonExtraGbMin,
  addonExtraGbPricePerGb,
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

export async function renderAddonsScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const ts = ctx.services.translationService;
  const gbOn = addonExtraGbEnabled(ts);
  const gbPrice = addonExtraGbPricePerGb(ts);
  const gbMin = addonExtraGbMin(ts);
  const gbMax = addonExtraGbMax(ts);
  const daysOn = addonExtraDaysEnabled(ts);
  const daysPrice = addonExtraDaysPricePerDay(ts);
  const daysMin = addonExtraDaysMin(ts);
  const daysMax = addonExtraDaysMax(ts);
  const currency = t(ctx, 'currency_toman');
  const gbUnit = t(ctx, 'traffic_unit_gb');
  const daysUnit = t(ctx, 'days_unit');

  const text = buildAdminScreen({
    emoji: '🧩',
    title: t(ctx, 'admin_sales_addons_title'),
    subtitle: t(ctx, 'admin_sales_addons_subtitle'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_sales_title'),
      t(ctx, 'admin_sales_addons_title')
    ),
    notice,
    sections: [
      {
        emoji: '➕',
        title: t(ctx, 'admin_setting_addon_extra_gb_enabled'),
        fields: [
          {
            label: t(ctx, 'admin_setting_addon_extra_gb_enabled'),
            value: buildStatusBadge(ctx, gbOn ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_addon_extra_gb_price_per_gb'),
            value: `${localizedNumber(gbPrice, ctx)} ${currency}`,
          },
          {
            label: t(ctx, 'admin_addons_range_label'),
            value: `${localizedNumber(gbMin, ctx)} – ${localizedNumber(gbMax, ctx)} ${gbUnit}`,
          },
        ],
      },
      {
        emoji: '📅',
        title: t(ctx, 'admin_setting_addon_extra_days_enabled'),
        fields: [
          {
            label: t(ctx, 'admin_setting_addon_extra_days_enabled'),
            value: buildStatusBadge(ctx, daysOn ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_addon_extra_days_price_per_day'),
            value: `${localizedNumber(daysPrice, ctx)} ${currency}`,
          },
          {
            label: t(ctx, 'admin_addons_range_label'),
            value: `${localizedNumber(daysMin, ctx)} – ${localizedNumber(daysMax, ctx)} ${daysUnit}`,
          },
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(
      `${t(ctx, 'admin_setting_addon_extra_gb_enabled')}: ${gbOn ? '🟢' : '⚪'}`,
      'adm:add:tg:gb'
    )
    .row()
    .text(
      t(ctx, 'admin_setting_addon_extra_gb_price_per_gb'),
      'adm:add:ed:addon_extra_gb_price_per_gb'
    )
    .row()
    .text(t(ctx, 'admin_setting_addon_extra_gb_min'), 'adm:add:ed:addon_extra_gb_min')
    .text(t(ctx, 'admin_setting_addon_extra_gb_max'), 'adm:add:ed:addon_extra_gb_max')
    .row()
    .text(
      `${t(ctx, 'admin_setting_addon_extra_days_enabled')}: ${daysOn ? '🟢' : '⚪'}`,
      'adm:add:tg:days'
    )
    .row()
    .text(
      t(ctx, 'admin_setting_addon_extra_days_price_per_day'),
      'adm:add:ed:addon_extra_days_price_per_day'
    )
    .row()
    .text(t(ctx, 'admin_setting_addon_extra_days_min'), 'adm:add:ed:addon_extra_days_min')
    .text(t(ctx, 'admin_setting_addon_extra_days_max'), 'adm:add:ed:addon_extra_days_max')
    .row();

  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:sales',
    backLabel: t(ctx, 'admin_menu_back_to_sales'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export function registerAddonSalesRoutes(): void {
  registerAdminRoute('adm:add', async (ctx, _m, notice) => renderAddonsScreen(ctx, notice));

  registerAdminRoute('adm:add:tg:gb', async (ctx) => {
    if (!ctx.services) return;
    const next = !addonExtraGbEnabled(ctx.services.translationService);
    await ctx.services.translationService.updateSetting('addon_extra_gb_enabled', String(next));
    if (ctx.from?.id && typeof ctx.services.userService.recordAdminAction === 'function') {
      await ctx.services.userService
        .recordAdminAction({
          actorTelegramId: ctx.from.id,
          action: 'admin_update_setting',
          entityType: 'setting',
          entityId: 'addon_extra_gb_enabled',
          metadata: { key: 'addon_extra_gb_enabled', value: String(next), source: 'telegram' },
        })
        .catch(() => undefined);
    }
    await renderAddonsScreen(ctx, { tone: 'success', text: t(ctx, 'admin_setting_saved_title') });
  });

  registerAdminRoute('adm:add:tg:days', async (ctx) => {
    if (!ctx.services) return;
    const next = !addonExtraDaysEnabled(ctx.services.translationService);
    await ctx.services.translationService.updateSetting('addon_extra_days_enabled', String(next));
    if (ctx.from?.id && typeof ctx.services.userService.recordAdminAction === 'function') {
      await ctx.services.userService
        .recordAdminAction({
          actorTelegramId: ctx.from.id,
          action: 'admin_update_setting',
          entityType: 'setting',
          entityId: 'addon_extra_days_enabled',
          metadata: { key: 'addon_extra_days_enabled', value: String(next), source: 'telegram' },
        })
        .catch(() => undefined);
    }
    await renderAddonsScreen(ctx, { tone: 'success', text: t(ctx, 'admin_setting_saved_title') });
  });

  registerAdminRoute(
    /^adm:add:ed:(addon_extra_gb_price_per_gb|addon_extra_gb_min|addon_extra_gb_max|addon_extra_days_price_per_day|addon_extra_days_min|addon_extra_days_max)$/u,
    async (ctx, match) => {
      const key = match![1] as SettingKey;
      await startSimpleSettingEdit(ctx, key, 'adm:add');
    }
  );
}
