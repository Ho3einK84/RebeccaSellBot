import { InlineKeyboard } from 'grammy';
import {
  customVolumeDailyLimit,
  trialDailyLimit,
} from '../../../domain/services/FeatureSettings.js';
import {
  CUSTOM_VOLUME_INVENTORY_ID,
  MAX_INVENTORY_VALUE,
  TRIAL_INVENTORY_ID,
} from '../../../domain/services/InventoryService.js';
import { localizedNumber, normalizeInputDigits, t } from '../../locale.js';
import {
  buildAdminPromptScreen,
  buildAdminScreen,
  buildBreadcrumb,
  buildStatusBadge,
  renderScreen,
  type AdminScreenNotice,
} from '../../ui.js';
import type { MenuContext } from '../../types.js';
import { appendAdminFooterNav, markAdminContext } from '../adminNav.js';
import { registerAdminRoute } from '../adminRouter.js';
import {
  adminInputCancelKeyboard,
  registerAdminInputHandler,
  startAdminInput,
} from '../adminInput.js';
import type { SettingKey } from '../settings/catalog.js';
import { parseNonNegInt, startSimpleSettingEdit } from './shared.js';

export async function renderCustomVolumeScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const ts = ctx.services.translationService;
  const enabled = ts.getSettingBool('custom_volume_enabled', true);
  const pricePerGb = ts.getSettingNum('price_per_gb', 5000);
  const defaultDays = ts.getSettingNum('custom_default_days', 30);
  const dailyLim = customVolumeDailyLimit(ts);
  const customAvail = await ctx.services.inventoryService
    ?.getCustomVolumeAvailability(ctx.services.pricingService.getCustomVolumeTarget())
    .catch(() => null);

  const text = buildAdminScreen({
    emoji: '📐',
    title: t(ctx, 'admin_sales_custom_volume_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_sales_title'),
      t(ctx, 'admin_sales_custom_volume_title')
    ),
    notice,
    primary: {
      emoji: enabled ? '🟢' : '⚪️',
      label: t(ctx, 'admin_setting_custom_volume_enabled'),
      value: buildStatusBadge(ctx, enabled ? 'active' : 'inactive'),
      inline: true,
    },
    sections: [
      {
        fields: [
          {
            label: t(ctx, 'admin_setting_price_per_gb'),
            value: `${localizedNumber(pricePerGb, ctx)} ${t(ctx, 'currency_toman')}`,
          },
          {
            label: t(ctx, 'admin_setting_custom_default_days'),
            value: `${localizedNumber(defaultDays, ctx)} ${t(ctx, 'days_unit')}`,
          },
          {
            label: t(ctx, 'admin_panel_stock_label'),
            value:
              customAvail?.stockRemaining !== null && customAvail?.stockRemaining !== undefined
                ? localizedNumber(customAvail.stockRemaining, ctx)
                : t(ctx, 'unlimited'),
          },
          {
            label: t(ctx, 'admin_panel_daily_limit_label'),
            value:
              dailyLim > 0
                ? `${localizedNumber(customAvail?.todayCreatedCount ?? 0, ctx)} / ${localizedNumber(dailyLim, ctx)}`
                : `${localizedNumber(customAvail?.todayCreatedCount ?? 0, ctx)} / ♾️`,
          },
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(
      `${t(ctx, 'admin_setting_custom_volume_enabled')}: ${buildStatusBadge(ctx, enabled ? 'active' : 'inactive')}`,
      'adm:cv:tg'
    )
    .row()
    .text(t(ctx, 'admin_setting_price_per_gb'), 'adm:cv:ed:price_per_gb')
    .text(t(ctx, 'admin_setting_custom_default_days'), 'adm:cv:ed:custom_default_days')
    .row()
    .text(t(ctx, 'admin_panel_edit_stock_button'), 'adm:cv:inv:stk')
    .text(t(ctx, 'admin_panel_edit_daily_limit_button'), 'adm:cv:inv:dly')
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:sales',
    backLabel: t(ctx, 'admin_menu_back_to_sales'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

// ── 2. Free Trial (`adm:trl`) ────────────────────────────────────────────────

export async function renderTrialScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const ts = ctx.services.translationService;
  const enabled = ts.getSettingBool('trial_enabled', true);
  const trialGb = ts.getSettingNum('trial_gb', 1);
  const trialDays = ts.getSettingNum('trial_days', 3);
  const requirePhone = ts.getSettingBool('require_phone_for_trial', false);
  const dailyLim = trialDailyLimit(ts);
  const trialAvail = await ctx.services.inventoryService?.getTrialAvailability().catch(() => null);

  const text = buildAdminScreen({
    emoji: '🎁',
    title: t(ctx, 'admin_sales_trial_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_sales_title'),
      t(ctx, 'admin_sales_trial_title')
    ),
    notice,
    primary: {
      emoji: enabled ? '🟢' : '⚪️',
      label: t(ctx, 'admin_setting_trial_enabled'),
      value: buildStatusBadge(ctx, enabled ? 'active' : 'inactive'),
      inline: true,
    },
    sections: [
      {
        fields: [
          {
            label: t(ctx, 'admin_setting_trial_gb'),
            value: `${localizedNumber(trialGb, ctx)} ${t(ctx, 'traffic_unit_gb')}`,
          },
          {
            label: t(ctx, 'admin_setting_trial_days'),
            value: `${localizedNumber(trialDays, ctx)} ${t(ctx, 'days_unit')}`,
          },
          {
            label: t(ctx, 'admin_panel_stock_label'),
            value:
              trialAvail?.stockRemaining !== null && trialAvail?.stockRemaining !== undefined
                ? localizedNumber(trialAvail.stockRemaining, ctx)
                : t(ctx, 'unlimited'),
          },
          {
            label: t(ctx, 'admin_panel_daily_limit_label'),
            value:
              dailyLim > 0
                ? `${localizedNumber(trialAvail?.todayCreatedCount ?? 0, ctx)} / ${localizedNumber(dailyLim, ctx)}`
                : `${localizedNumber(trialAvail?.todayCreatedCount ?? 0, ctx)} / ♾️`,
          },
          {
            label: t(ctx, 'admin_setting_require_phone_for_trial'),
            value: buildStatusBadge(ctx, requirePhone ? 'active' : 'inactive'),
          },
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(
      `${t(ctx, 'admin_setting_trial_enabled')}: ${buildStatusBadge(ctx, enabled ? 'active' : 'inactive')}`,
      'adm:trl:tg'
    )
    .row()
    .text(t(ctx, 'admin_setting_trial_gb'), 'adm:trl:ed:trial_gb')
    .text(t(ctx, 'admin_setting_trial_days'), 'adm:trl:ed:trial_days')
    .row()
    .text(t(ctx, 'admin_panel_edit_stock_button'), 'adm:trl:inv:stk')
    .text(t(ctx, 'admin_panel_edit_daily_limit_button'), 'adm:trl:inv:dly')
    .row()
    .text(t(ctx, 'admin_cfg_phone_shortcut'), 'adm:cfg:gen')
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:sales',
    backLabel: t(ctx, 'admin_menu_back_to_sales'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

// ── 3. Growth & Rewards (`adm:grw` & `adm:grw:wheel`) ────────────────────────

export function registerCustomVolumeAndTrialRoutes(): void {
  registerAdminRoute('adm:cv', async (ctx, _m, notice) => renderCustomVolumeScreen(ctx, notice));
  registerAdminRoute('adm:cv:tg', async (ctx) => {
    if (!ctx.services) return;
    const next = !ctx.services.translationService.getSettingBool('custom_volume_enabled', true);
    await ctx.services.translationService.updateSetting('custom_volume_enabled', String(next));
    await renderCustomVolumeScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });
  registerAdminRoute(/^adm:cv:ed:(price_per_gb|custom_default_days)$/u, async (ctx, match) => {
    await startSimpleSettingEdit(ctx, match![1] as SettingKey, 'adm:cv');
  });
  registerAdminRoute(/^adm:cv:inv:(stk|dly)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const field = match![1]!;
    const currentDisplay =
      field === 'stk'
        ? await (async () => {
            const rec = await ctx
              .services!.inventoryService?.getPackageInventoryRecord(CUSTOM_VOLUME_INVENTORY_ID)
              .catch(() => null);
            return rec && rec.stockRemaining !== null
              ? localizedNumber(rec.stockRemaining, ctx)
              : t(ctx, 'unlimited');
          })()
        : (() => {
            const lim = customVolumeDailyLimit(ctx.services!.translationService);
            return lim > 0 ? localizedNumber(lim, ctx) : t(ctx, 'unlimited');
          })();
    await startAdminInput(ctx, {
      kind: 'sales:sku_inv',
      payload: { scope: 'cv', field, currentDisplay },
      returnRoute: 'adm:cv',
      promptText: buildAdminPromptScreen({
        emoji: '📦',
        title: t(
          ctx,
          field === 'stk' ? 'admin_panel_edit_stock_button' : 'admin_panel_edit_daily_limit_button'
        ),
        body: t(
          ctx,
          field === 'stk' ? 'admin_panel_stock_prompt' : 'admin_pkg_daily_limit_prompt',
          { current: currentDisplay }
        ),
      }),
      keyboard: adminInputCancelKeyboard(ctx, (kb) => {
        kb.text(t(ctx, 'admin_panel_limit_unlimited_button'), `adm:cv:ul:${field}`).row();
      }),
    });
  });
  registerAdminRoute(/^adm:cv:ul:(stk|dly)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    if (ctx.session) delete ctx.session.adminInput;
    const field = match![1]!;
    if (field === 'stk') {
      await ctx.services.inventoryService?.setPackageInventory(CUSTOM_VOLUME_INVENTORY_ID, {
        stockRemaining: null,
      });
    } else {
      await ctx.services.translationService.updateSetting('custom_volume_daily_limit', '0');
    }
    await renderCustomVolumeScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  // ── Free Trial ──
  registerAdminRoute('adm:trl', async (ctx, _m, notice) => renderTrialScreen(ctx, notice));
  registerAdminRoute('adm:trl:tg', async (ctx) => {
    if (!ctx.services) return;
    const next = !ctx.services.translationService.getSettingBool('trial_enabled', true);
    await ctx.services.translationService.updateSetting('trial_enabled', String(next));
    await renderTrialScreen(ctx, { tone: 'success', text: t(ctx, 'admin_setting_saved_title') });
  });
  registerAdminRoute(/^adm:trl:ed:(trial_gb|trial_days)$/u, async (ctx, match) => {
    await startSimpleSettingEdit(ctx, match![1] as SettingKey, 'adm:trl');
  });
  registerAdminRoute(/^adm:trl:inv:(stk|dly)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const field = match![1]!;
    const currentDisplay =
      field === 'stk'
        ? await (async () => {
            const rec = await ctx
              .services!.inventoryService?.getPackageInventoryRecord(TRIAL_INVENTORY_ID)
              .catch(() => null);
            return rec && rec.stockRemaining !== null
              ? localizedNumber(rec.stockRemaining, ctx)
              : t(ctx, 'unlimited');
          })()
        : (() => {
            const lim = trialDailyLimit(ctx.services!.translationService);
            return lim > 0 ? localizedNumber(lim, ctx) : t(ctx, 'unlimited');
          })();
    await startAdminInput(ctx, {
      kind: 'sales:sku_inv',
      payload: { scope: 'trl', field, currentDisplay },
      returnRoute: 'adm:trl',
      promptText: buildAdminPromptScreen({
        emoji: '📦',
        title: t(
          ctx,
          field === 'stk' ? 'admin_panel_edit_stock_button' : 'admin_panel_edit_daily_limit_button'
        ),
        body: t(
          ctx,
          field === 'stk' ? 'admin_panel_stock_prompt' : 'admin_pkg_daily_limit_prompt',
          { current: currentDisplay }
        ),
      }),
      keyboard: adminInputCancelKeyboard(ctx, (kb) => {
        kb.text(t(ctx, 'admin_panel_limit_unlimited_button'), `adm:trl:ul:${field}`).row();
      }),
    });
  });
  registerAdminRoute(/^adm:trl:ul:(stk|dly)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    if (ctx.session) delete ctx.session.adminInput;
    const field = match![1]!;
    if (field === 'stk') {
      await ctx.services.inventoryService?.setPackageInventory(TRIAL_INVENTORY_ID, {
        stockRemaining: null,
      });
    } else {
      await ctx.services.translationService.updateSetting('trial_daily_limit', '0');
    }
    await renderTrialScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminInputHandler('sales:sku_inv', async (ctx, rawText, state) => {
    if (!ctx.services) return { status: 'done' };
    const scope = String(state.payload?.scope ?? 'cv');
    const field = String(state.payload?.field ?? 'stk');
    const returnRoute = scope === 'trl' ? 'adm:trl' : 'adm:cv';
    const skuId = scope === 'trl' ? TRIAL_INVENTORY_ID : CUSTOM_VOLUME_INVENTORY_ID;
    const settingKey = scope === 'trl' ? 'trial_daily_limit' : 'custom_volume_daily_limit';
    const trimmed = normalizeInputDigits(rawText.trim()).toLowerCase();
    const isUnlimited = ['-', 'unlimited', 'none', 'نامحدود'].includes(trimmed);
    const parsed = isUnlimited ? null : parseNonNegInt(rawText);
    const maxAllowed = field === 'dly' ? 100_000 : MAX_INVENTORY_VALUE;
    if (!isUnlimited && (parsed === undefined || parsed === null || parsed > maxAllowed)) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '📦',
          title: t(
            ctx,
            field === 'stk'
              ? 'admin_panel_edit_stock_button'
              : 'admin_panel_edit_daily_limit_button'
          ),
          body: t(
            ctx,
            field === 'stk' ? 'admin_panel_stock_prompt' : 'admin_pkg_daily_limit_prompt',
            { current: String(state.payload?.currentDisplay ?? '—') }
          ),
          error: t(ctx, 'admin_setting_invalid'),
        }),
      };
    }
    if (field === 'stk') {
      await ctx.services.inventoryService?.setPackageInventory(skuId, { stockRemaining: parsed });
    } else {
      await ctx.services.translationService.updateSetting(
        settingKey,
        String(parsed === null ? 0 : parsed)
      );
    }
    return {
      status: 'done',
      redirectRoute: returnRoute,
      notice: { tone: 'success', text: t(ctx, 'admin_setting_saved_title') },
    };
  });

  // ── Growth & Rewards (Referral + Cashback + Lucky Wheel) ──
}
