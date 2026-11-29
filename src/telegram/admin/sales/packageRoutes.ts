import { InlineKeyboard } from 'grammy';
import {
  generatePackageId,
  hasDuplicatePackageName,
  MAX_PACKAGE_COUNT,
  type PackageOption,
} from '../../../domain/services/PricingService.js';
import {
  onHoldDefaultEnabled,
  renewalRolloverEnabled,
  shopShowOutOfStock,
} from '../../../domain/services/FeatureSettings.js';
import { MAX_INVENTORY_VALUE } from '../../../domain/services/InventoryService.js';
import { localizedNumber, normalizeInputDigits, t } from '../../locale.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../../rendering.js';
import {
  buildAdminPromptScreen,
  buildAdminScreen,
  buildBreadcrumb,
  buildStatusBadge,
  renderScreen,
  type AdminScreenNotice,
} from '../../ui.js';
import type { MenuContext } from '../../types.js';
import {
  appendAdminFooterNav,
  appendAdminPagination,
  buildAdminConfirmKeyboard,
  markAdminContext,
} from '../adminNav.js';
import { registerAdminRoute } from '../adminRouter.js';
import {
  adminInputCancelKeyboard,
  registerAdminInputHandler,
  startAdminInput,
} from '../adminInput.js';
import { truncateButtonLabel } from '../settings/presentation.js';
import {
  CAT_PAGE_SIZE,
  loadPackages,
  parseNonNegInt,
  parsePosInt,
  PKG_PAGE_SIZE,
  savePackages,
  type PackageDraft,
} from './shared.js';

export async function renderPackagesListScreen(
  ctx: MenuContext,
  requestedPage = 1,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const packages = loadPackages(ctx);
  const totalPages = Math.max(1, Math.ceil(packages.length / PKG_PAGE_SIZE));
  const page = Math.min(Math.max(1, requestedPage), totalPages);
  const visible = packages.slice((page - 1) * PKG_PAGE_SIZE, page * PKG_PAGE_SIZE);
  const activeCount = packages.filter((p) => p.enabled !== false).length;
  const inactiveCount = packages.length - activeCount;
  const availMap = await ctx.services.inventoryService
    ?.getPackagesAvailabilityMap(visible)
    .catch(() => null);
  const showOutOfStock = shopShowOutOfStock(ctx.services.translationService);

  const kb = new InlineKeyboard();
  for (const pkg of visible) {
    const avail = availMap?.get(pkg.id);
    const icon = pkg.enabled === false ? '⚪' : avail && !avail.available ? '🔴' : '🟢';
    const stockBadge =
      avail && avail.stockRemaining !== null
        ? ` · 📦${localizedNumber(avail.stockRemaining, ctx)}`
        : '';
    kb.text(
      truncateButtonLabel(
        `${icon} ${pkg.name} · ${localizedNumber(pkg.gbAmount, ctx)} ${t(ctx, 'traffic_unit_gb')}${stockBadge}`
      ),
      `adm:pkg:v:${pkg.id}`
    ).row();
  }

  appendAdminPagination(kb, ctx, {
    page,
    totalPages,
    pageCallback: (p) => `adm:pkg:p:${p}`,
  });

  kb.text(t(ctx, 'admin_pkg_add'), 'adm:pkg:add')
    .text(t(ctx, 'admin_pkg_categories_button'), 'adm:cat:p:1')
    .row()
    .text(
      `${t(ctx, 'admin_pkg_show_out_of_stock_btn')}: ${showOutOfStock ? '🟢' : '⚪'}`,
      'adm:pkg:soos'
    )
    .text(t(ctx, 'admin_cfg_service_button'), 'adm:cfg:svc')
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:sales',
    backLabel: t(ctx, 'admin_menu_back_to_sales'),
    showHome: true,
  });

  const text = buildAdminScreen({
    emoji: '📦',
    title: t(ctx, 'admin_package_manager_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_sales_title'),
      t(ctx, 'admin_package_manager_title')
    ),
    notice,
    primary: {
      emoji: '📦',
      label: t(ctx, 'admin_pkg_total_label'),
      value: t(ctx, 'admin_pkg_summary_value', {
        total: localizedNumber(packages.length, ctx),
        active: localizedNumber(activeCount, ctx),
        inactive: localizedNumber(inactiveCount, ctx),
      }),
      inline: true,
    },
    ...(visible.length > 0
      ? {
          sections: [
            {
              fields: visible.map((pkg) => ({
                emoji: pkg.enabled !== false ? '🟢' : '⚪️',
                label: escapeTelegramMarkdown(pkg.name),
                value: `${localizedNumber(pkg.gbAmount, ctx)} ${t(ctx, 'traffic_unit_gb')} · ${localizedNumber(pkg.durationDays, ctx)} ${t(ctx, 'days_unit')} · ${localizedNumber(pkg.price, ctx)} ${t(ctx, 'currency_toman')}`,
              })),
            },
          ],
        }
      : {}),
    footer:
      packages.length === 0
        ? t(ctx, 'admin_pkg_empty_list_hint')
        : totalPages > 1
          ? t(ctx, 'admin_pkg_page_status', {
              page: localizedNumber(page, ctx),
              total: localizedNumber(totalPages, ctx),
            })
          : undefined,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderPackageDetailScreen(
  ctx: MenuContext,
  pkgId: string,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const packages = loadPackages(ctx);
  const index = packages.findIndex((p) => p.id === pkgId);
  if (index === -1) {
    await renderPackagesListScreen(ctx, 1, {
      tone: 'warning',
      text: t(ctx, 'operation_failed'),
    });
    return;
  }
  const pkg = packages[index]!;
  const isEnabled = pkg.enabled !== false;
  const category = pkg.categoryId
    ? await ctx.services.packageCategoryService?.getCategoryById(pkg.categoryId).catch(() => null)
    : null;
  const panel = pkg.panelId ? ctx.services.panelRegistry.getPanel(pkg.panelId) : undefined;
  const serviceName =
    panel?.services.find((s) => s.serviceId === pkg.serviceId)?.name ??
    (pkg.serviceId !== undefined ? `#${pkg.serviceId}` : undefined);
  const targetLabel = panel
    ? `${panel.name}${serviceName ? ` · ${serviceName}` : ''}`
    : t(ctx, 'admin_pkg_default_target');

  const ts = ctx.services.translationService;
  const globalOnHold = onHoldDefaultEnabled(ts);
  const globalRollover = renewalRolloverEnabled(ts);
  const effectiveOnHold = pkg.startOnFirstUse ?? globalOnHold;
  const effectiveRollover = pkg.rolloverQuota ?? globalRollover;
  const onHoldLabel =
    pkg.startOnFirstUse === undefined
      ? `${t(ctx, 'admin_pkg_override_default')} (${globalOnHold ? t(ctx, 'admin_overview_active') : t(ctx, 'admin_overview_inactive')})`
      : buildStatusBadge(ctx, pkg.startOnFirstUse ? 'active' : 'inactive');
  const rolloverLabel =
    pkg.rolloverQuota === undefined
      ? `${t(ctx, 'admin_pkg_override_default')} (${globalRollover ? t(ctx, 'admin_overview_active') : t(ctx, 'admin_overview_inactive')})`
      : buildStatusBadge(ctx, pkg.rolloverQuota ? 'active' : 'inactive');

  const inv = await ctx.services.inventoryService
    ?.getPackageInventoryRecord(pkg.id)
    .catch(() => null);
  const stockDisplay =
    inv && inv.stockRemaining !== null
      ? localizedNumber(inv.stockRemaining, ctx)
      : t(ctx, 'unlimited');
  const userLimitDisplay =
    inv && inv.maxPurchasesPerUser !== null
      ? localizedNumber(inv.maxPurchasesPerUser, ctx)
      : t(ctx, 'unlimited');
  const soldDisplay = localizedNumber(inv?.soldCount ?? 0, ctx);

  const text = buildAdminScreen({
    emoji: '📦',
    title: escapeTelegramMarkdown(pkg.name),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_sales_title'),
      t(ctx, 'admin_package_manager_title'),
      pkg.name
    ),
    notice,
    primary: {
      emoji: isEnabled ? '🟢' : '⚪️',
      label: t(ctx, 'admin_pkg_status_label'),
      value: buildStatusBadge(ctx, isEnabled ? 'active' : 'inactive'),
      inline: true,
    },
    sections: [
      {
        fields: [
          {
            label: t(ctx, 'admin_pkg_gb_label'),
            value: `${localizedNumber(pkg.gbAmount, ctx)} ${t(ctx, 'traffic_unit_gb')}`,
          },
          {
            label: t(ctx, 'admin_pkg_days_label'),
            value: `${localizedNumber(pkg.durationDays, ctx)} ${t(ctx, 'days_unit')}`,
          },
          {
            label: t(ctx, 'admin_pkg_price_label'),
            value: `${localizedNumber(pkg.price, ctx)} ${t(ctx, 'currency_toman')}`,
          },
          {
            label: t(ctx, 'admin_pkg_stock_label'),
            value: stockDisplay,
          },
          {
            label: t(ctx, 'admin_pkg_user_limit_label'),
            value: userLimitDisplay,
          },
          {
            label: t(ctx, 'admin_pkg_sold_label'),
            value: soldDisplay,
          },
          {
            label: t(ctx, 'admin_pkg_category_label'),
            value: category
              ? escapeTelegramMarkdown(
                  `${category.icon ? `${category.icon} ` : ''}${category.name}`
                )
              : t(ctx, 'admin_pkg_no_category'),
          },
          {
            label: t(ctx, 'admin_pkg_target_label'),
            value: escapeTelegramMarkdown(targetLabel),
          },
          {
            label: t(ctx, 'admin_setting_on_hold_default_enabled'),
            value: onHoldLabel,
          },
          {
            label: t(ctx, 'admin_setting_renewal_rollover_enabled'),
            value: rolloverLabel,
          },
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(
      isEnabled ? t(ctx, 'admin_pkg_disable_btn') : t(ctx, 'admin_pkg_enable_btn'),
      `adm:pkg:tg:${pkg.id}`
    )
    .text(t(ctx, 'admin_pkg_clone_btn'), `adm:pkg:cl:${pkg.id}`)
    .row()
    .text(t(ctx, 'admin_pkg_edit_name_btn'), `adm:pkg:ed:name:${pkg.id}`)
    .text(t(ctx, 'admin_pkg_edit_gb_btn'), `adm:pkg:ed:gb:${pkg.id}`)
    .row()
    .text(t(ctx, 'admin_pkg_edit_days_btn'), `adm:pkg:ed:days:${pkg.id}`)
    .text(t(ctx, 'admin_pkg_edit_price_btn'), `adm:pkg:ed:price:${pkg.id}`)
    .row()
    .text(t(ctx, 'admin_pkg_edit_stock_btn'), `adm:pkg:ed:stk:${pkg.id}`)
    .text(t(ctx, 'admin_pkg_edit_user_limit_btn'), `adm:pkg:ed:lim:${pkg.id}`)
    .row()
    .text(t(ctx, 'admin_pkg_edit_category_btn'), `adm:pkg:cat:${pkg.id}:1`)
    .text(t(ctx, 'admin_pkg_edit_target_btn'), `adm:pkg:tgt:${pkg.id}`)
    .row()
    .text(
      `${t(ctx, 'admin_pkg_on_hold_btn')}: ${effectiveOnHold ? '🟢' : '⚪'}`,
      `adm:pkg:oh:${pkg.id}`
    )
    .text(
      `${t(ctx, 'admin_pkg_rollover_btn')}: ${effectiveRollover ? '🟢' : '⚪'}`,
      `adm:pkg:ro:${pkg.id}`
    )
    .row();

  if (index > 0) {
    kb.text(t(ctx, 'admin_pkg_move_up_btn'), `adm:pkg:mv:up:${pkg.id}`);
  }
  if (index < packages.length - 1) {
    kb.text(t(ctx, 'admin_pkg_move_down_btn'), `adm:pkg:mv:dn:${pkg.id}`);
  }
  if (index > 0 || index < packages.length - 1) kb.row();

  kb.text(t(ctx, 'admin_pkg_delete_btn'), `adm:pkg:del:${pkg.id}`).row();

  const page = Math.floor(index / PKG_PAGE_SIZE) + 1;
  appendAdminFooterNav(kb, ctx, {
    backCallback: `adm:pkg:p:${page}`,
    backLabel: t(ctx, 'admin_pkg_detail_back_btn'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export function registerPackageSalesRoutes(): void {
  registerAdminRoute('adm:pkg:soos', async (ctx) => {
    if (!ctx.services) return;
    const next = !shopShowOutOfStock(ctx.services.translationService);
    await ctx.services.translationService.updateSetting('shop_show_out_of_stock', String(next));
    await renderPackagesListScreen(ctx, 1, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:pkg:p:(\d+)$/u, async (ctx, match, notice) => {
    await renderPackagesListScreen(ctx, Number(match?.[1]) || 1, notice);
  });

  registerAdminRoute(/^adm:pkg:v:([a-z0-9_-]{1,64})$/u, async (ctx, match, notice) => {
    await renderPackageDetailScreen(ctx, match![1]!, notice);
  });

  registerAdminRoute(/^adm:pkg:tg:([a-z0-9_-]{1,64})$/u, async (ctx, match) => {
    const id = match![1]!;
    const pkgs = loadPackages(ctx);
    const next = pkgs.map((p) => (p.id === id ? { ...p, enabled: p.enabled === false } : p));
    await savePackages(ctx, next);
    await renderPackageDetailScreen(ctx, id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:pkg:oh:([a-z0-9_-]{1,64})$/u, async (ctx, match) => {
    const id = match![1]!;
    const pkgs = loadPackages(ctx);
    const next = pkgs.map((p) => {
      if (p.id !== id) return p;
      const nextVal =
        p.startOnFirstUse === undefined ? true : p.startOnFirstUse ? false : undefined;
      return { ...p, startOnFirstUse: nextVal };
    });
    await savePackages(ctx, next);
    await renderPackageDetailScreen(ctx, id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:pkg:ro:([a-z0-9_-]{1,64})$/u, async (ctx, match) => {
    const id = match![1]!;
    const pkgs = loadPackages(ctx);
    const next = pkgs.map((p) => {
      if (p.id !== id) return p;
      const nextVal = p.rolloverQuota === undefined ? true : p.rolloverQuota ? false : undefined;
      return { ...p, rolloverQuota: nextVal };
    });
    await savePackages(ctx, next);
    await renderPackageDetailScreen(ctx, id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:pkg:mv:(up|dn):([a-z0-9_-]{1,64})$/u, async (ctx, match) => {
    const dir = match![1] === 'up' ? -1 : 1;
    const id = match![2]!;
    const pkgs = loadPackages(ctx);
    const idx = pkgs.findIndex((p) => p.id === id);
    const target = idx + dir;
    if (idx >= 0 && target >= 0 && target < pkgs.length) {
      const [moved] = pkgs.splice(idx, 1);
      pkgs.splice(target, 0, moved!);
      await savePackages(ctx, pkgs);
    }
    await renderPackageDetailScreen(ctx, id);
  });

  registerAdminRoute(/^adm:pkg:cl:([a-z0-9_-]{1,64})$/u, async (ctx, match) => {
    const id = match![1]!;
    const pkgs = loadPackages(ctx);
    if (pkgs.length >= MAX_PACKAGE_COUNT) {
      await renderPackageDetailScreen(ctx, id, {
        tone: 'warning',
        text: t(ctx, 'admin_pkg_limit_reached', {
          count: localizedNumber(MAX_PACKAGE_COUNT, ctx),
        }),
      });
      return;
    }
    const sourceIdx = pkgs.findIndex((p) => p.id === id);
    const source = sourceIdx >= 0 ? pkgs[sourceIdx] : undefined;
    if (!source) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const suffix = t(ctx, 'admin_pkg_copy_suffix');
    let cloneName = `${source.name} ${suffix}`.trim();
    let copyCount = 2;
    while (hasDuplicatePackageName(pkgs, cloneName)) {
      cloneName = `${source.name} ${suffix} ${copyCount++}`.trim();
    }
    const clone: PackageOption = {
      ...source,
      id: generatePackageId(cloneName, pkgs),
      name: cloneName,
    };
    const next = [...pkgs.slice(0, sourceIdx + 1), clone, ...pkgs.slice(sourceIdx + 1)];
    await savePackages(ctx, next);
    const sourceInv = await ctx.services?.inventoryService
      ?.getPackageInventoryRecord(source.id)
      .catch(() => null);
    if (
      sourceInv &&
      (sourceInv.stockRemaining !== null || sourceInv.maxPurchasesPerUser !== null)
    ) {
      await ctx.services?.inventoryService
        ?.setPackageInventory(clone.id, {
          stockRemaining: sourceInv.stockRemaining,
          maxPurchasesPerUser: sourceInv.maxPurchasesPerUser,
        })
        .catch(() => undefined);
    }
    await renderPackageDetailScreen(ctx, clone.id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:pkg:del:([a-z0-9_-]{1,64})$/u, async (ctx, match) => {
    const id = match![1]!;
    const pkg = loadPackages(ctx).find((p) => p.id === id);
    if (!pkg) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const text = buildAdminScreen({
      emoji: '🗑️',
      title: t(ctx, 'admin_pkg_delete_title'),
      primary: {
        emoji: '📦',
        label: t(ctx, 'admin_pkg_name_label'),
        value: escapeTelegramMarkdown(pkg.name),
        inline: true,
      },
      footer: t(ctx, 'admin_pkg_delete_confirm', { name: escapeTelegramMarkdown(pkg.name) }),
    });
    await renderScreen(ctx, text, {
      parse_mode: 'Markdown',
      reply_markup: buildAdminConfirmKeyboard(ctx, {
        confirmCallback: `adm:pkg:del_ok:${id}`,
        cancelCallback: `adm:pkg:v:${id}`,
        confirmLabel: t(ctx, 'admin_pkg_delete_btn'),
      }),
    });
  });

  registerAdminRoute(/^adm:pkg:del_ok:([a-z0-9_-]{1,64})$/u, async (ctx, match) => {
    const id = match![1]!;
    const next = loadPackages(ctx).filter((p) => p.id !== id);
    await savePackages(ctx, next);
    await ctx.services?.inventoryService?.deletePackageInventory(id).catch(() => undefined);
    await renderPackagesListScreen(ctx, 1, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:pkg:ul:(stk|lim):([a-z0-9_-]{1,64})$/u, async (ctx, match) => {
    if (!ctx.services) return;
    if (ctx.session) delete ctx.session.adminInput;
    const field = match![1]!;
    const id = match![2]!;
    await ctx.services.inventoryService?.setPackageInventory(
      id,
      field === 'stk' ? { stockRemaining: null } : { maxPurchasesPerUser: null }
    );
    await renderPackageDetailScreen(ctx, id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  // Package single-field edits via non-blocking adminInput
  const formatPkgFieldPrompt = (
    ctx: MenuContext,
    pkg: PackageOption,
    field: string,
    currentOverride?: string
  ): string => {
    const promptKeyMap: Record<string, string> = {
      name: 'admin_pkg_name_prompt',
      gb: 'admin_pkg_gb_prompt',
      days: 'admin_pkg_days_prompt',
      price: 'admin_pkg_price_prompt',
      stk: 'admin_pkg_stock_prompt',
      lim: 'admin_pkg_user_limit_prompt',
    };
    const currentVal =
      currentOverride ??
      (field === 'name'
        ? sanitizeTelegramInlineCode(pkg.name)
        : field === 'gb'
          ? localizedNumber(pkg.gbAmount, ctx)
          : field === 'days'
            ? localizedNumber(pkg.durationDays, ctx)
            : localizedNumber(pkg.price, ctx));
    return t(ctx, promptKeyMap[field]!, { current: currentVal });
  };

  registerAdminRoute(
    /^adm:pkg:ed:(name|gb|days|price|stk|lim):([a-z0-9_-]{1,64})$/u,
    async (ctx, match) => {
      const field = match![1]!;
      const id = match![2]!;
      const pkg = loadPackages(ctx).find((p) => p.id === id);
      if (!pkg) {
        await renderPackagesListScreen(ctx, 1);
        return;
      }
      let currentDisplay: string | undefined;
      if (field === 'stk' || field === 'lim') {
        const inv = await ctx.services?.inventoryService
          ?.getPackageInventoryRecord(id)
          .catch(() => null);
        const val =
          field === 'stk' ? (inv?.stockRemaining ?? null) : (inv?.maxPurchasesPerUser ?? null);
        currentDisplay = val === null ? t(ctx, 'unlimited') : localizedNumber(val, ctx);
      }
      await startAdminInput(ctx, {
        kind: 'pkg:edit_field',
        payload: { id, field, ...(currentDisplay !== undefined ? { currentDisplay } : {}) },
        returnRoute: `adm:pkg:v:${id}`,
        promptText: buildAdminPromptScreen({
          emoji: '✏️',
          title: escapeTelegramMarkdown(pkg.name),
          body: formatPkgFieldPrompt(ctx, pkg, field, currentDisplay),
        }),
        ...(field === 'stk' || field === 'lim'
          ? {
              keyboard: adminInputCancelKeyboard(ctx, (kb) => {
                kb.text(
                  t(ctx, 'admin_panel_limit_unlimited_button'),
                  `adm:pkg:ul:${field}:${id}`
                ).row();
              }),
            }
          : {}),
      });
    }
  );

  registerAdminInputHandler('pkg:edit_field', async (ctx, text, state) => {
    const id = String(state.payload?.id ?? '');
    const field = String(state.payload?.field ?? '');
    const currentDisplay =
      typeof state.payload?.currentDisplay === 'string' ? state.payload.currentDisplay : undefined;
    const pkgs = loadPackages(ctx);
    const pkg = pkgs.find((p) => p.id === id);
    if (!pkg) return { status: 'done', redirectRoute: 'adm:pkg:p:1' };

    const retry = (errText: string) => ({
      status: 'retry' as const,
      promptText: buildAdminPromptScreen({
        emoji: '✏️',
        title: escapeTelegramMarkdown(pkg.name),
        body: formatPkgFieldPrompt(ctx, pkg, field, currentDisplay),
        error: errText,
      }),
    });

    if (field === 'name') {
      const trimmed = text.trim();
      if (trimmed.length < 1 || trimmed.length > 120) {
        return retry(t(ctx, 'admin_setting_invalid'));
      }
      const excludeIndex = pkgs.findIndex((p) => p.id === id);
      if (hasDuplicatePackageName(pkgs, trimmed, excludeIndex)) {
        return retry(t(ctx, 'admin_pkg_duplicate_name'));
      }
      await savePackages(
        ctx,
        pkgs.map((p) => (p.id === id ? { ...p, name: trimmed } : p))
      );
    } else if (field === 'gb') {
      const val = parsePosInt(text);
      if (val === undefined || val > 100_000) return retry(t(ctx, 'admin_setting_invalid'));
      await savePackages(
        ctx,
        pkgs.map((p) => (p.id === id ? { ...p, gbAmount: val } : p))
      );
    } else if (field === 'days') {
      const val = parsePosInt(text);
      if (val === undefined || val > 3_650) return retry(t(ctx, 'admin_setting_invalid'));
      await savePackages(
        ctx,
        pkgs.map((p) => (p.id === id ? { ...p, durationDays: val } : p))
      );
    } else if (field === 'price') {
      const val = parseNonNegInt(text);
      if (val === undefined) return retry(t(ctx, 'admin_setting_invalid'));
      await savePackages(
        ctx,
        pkgs.map((p) => (p.id === id ? { ...p, price: val } : p))
      );
    } else if (field === 'stk') {
      const norm = normalizeInputDigits(text.trim()).toLowerCase();
      const isUnlimited = ['-', 'unlimited', 'none', 'نامحدود'].includes(norm);
      const val = isUnlimited ? null : parseNonNegInt(text);
      if (!isUnlimited && (val === undefined || val === null || val > MAX_INVENTORY_VALUE)) {
        return retry(t(ctx, 'admin_setting_invalid'));
      }
      await ctx.services?.inventoryService?.setPackageInventory(id, { stockRemaining: val });
    } else if (field === 'lim') {
      const norm = normalizeInputDigits(text.trim()).toLowerCase();
      const isUnlimited = ['-', 'unlimited', 'none', 'نامحدود'].includes(norm);
      const val = isUnlimited ? null : parsePosInt(text);
      if (!isUnlimited && (val === undefined || val === null || val > MAX_INVENTORY_VALUE)) {
        return retry(t(ctx, 'admin_setting_invalid'));
      }
      await ctx.services?.inventoryService?.setPackageInventory(id, { maxPurchasesPerUser: val });
    }
    return {
      status: 'done',
      redirectRoute: `adm:pkg:v:${id}`,
      notice: { tone: 'success', text: t(ctx, 'admin_setting_saved_title') },
    };
  });

  // Package category assignment (paginated; compact index callbacks stay <= 64 bytes)
  registerAdminRoute(/^adm:pkg:cat:([a-z0-9_-]{1,64}):(\d+)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const pkgId = match![1]!;
    const reqPage = Number(match?.[2]) || 1;
    const pkgs = loadPackages(ctx);
    const pkgIdx = pkgs.findIndex((p) => p.id === pkgId);
    if (pkgIdx < 0) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const cats = (await ctx.services.packageCategoryService?.listCategories(true)) ?? [];
    const totalPages = Math.max(1, Math.ceil(cats.length / CAT_PAGE_SIZE));
    const page = Math.min(Math.max(1, reqPage), totalPages);
    const startIdx = (page - 1) * CAT_PAGE_SIZE;
    const visible = cats.slice(startIdx, startIdx + CAT_PAGE_SIZE);

    const kb = new InlineKeyboard()
      .text(t(ctx, 'admin_pkg_no_category'), `adm:pkg:sc:${pkgIdx}:n`)
      .row();
    visible.forEach((c, offset) => {
      kb.text(
        truncateButtonLabel(`${c.icon ? `${c.icon} ` : ''}${c.name}`),
        `adm:pkg:sc:${pkgIdx}:${startIdx + offset}`
      ).row();
    });
    appendAdminPagination(kb, ctx, {
      page,
      totalPages,
      pageCallback: (p) => `adm:pkg:cat:${pkgId}:${p}`,
    });
    appendAdminFooterNav(kb, ctx, { backCallback: `adm:pkg:v:${pkgId}` });

    await renderScreen(
      ctx,
      buildAdminScreen({
        emoji: '📂',
        title: t(ctx, 'admin_pkg_category_label'),
      }),
      { parse_mode: 'Markdown', reply_markup: kb }
    );
  });

  registerAdminRoute(/^adm:pkg:sc:(\d+):(n|\d+)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const pkgIdx = Number(match![1]);
    const pkgs = loadPackages(ctx);
    const targetPkg = pkgs[pkgIdx];
    if (!targetPkg) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    let catId: string | undefined;
    if (match![2] !== 'n') {
      const cats = (await ctx.services.packageCategoryService?.listCategories(true)) ?? [];
      catId = cats[Number(match![2])]?.id;
    }
    const next = pkgs.map((p) => (p.id === targetPkg.id ? { ...p, categoryId: catId } : p));
    await savePackages(ctx, next);
    await renderPackageDetailScreen(ctx, targetPkg.id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(
    /^adm:pkg:setcat:([a-z0-9_-]{1,64}):([a-z0-9_-]{1,64})$/u,
    async (ctx, match) => {
      const pkgId = match![1]!;
      const catId = match![2] === 'none' ? undefined : match![2]!;
      const next = loadPackages(ctx).map((p) => (p.id === pkgId ? { ...p, categoryId: catId } : p));
      await savePackages(ctx, next);
      await renderPackageDetailScreen(ctx, pkgId, {
        tone: 'success',
        text: t(ctx, 'admin_setting_saved_title'),
      });
    }
  );

  // Package target panel/service picker (compact index callbacks stay <= 64 bytes)
  registerAdminRoute(/^adm:pkg:tgt:([a-z0-9_-]{1,64})$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const pkgId = match![1]!;
    const pkgs = loadPackages(ctx);
    const pkgIdx = pkgs.findIndex((p) => p.id === pkgId);
    if (pkgIdx < 0) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    const panels = ctx.services.panelRegistry.listPanels();
    const kb = new InlineKeyboard()
      .text(t(ctx, 'admin_pkg_default_target'), `adm:pkg:st:${pkgIdx}:d:0`)
      .row();
    panels.forEach((panel, panelIdx) => {
      for (const svc of panel.services) {
        kb.text(
          truncateButtonLabel(`${panel.enabled ? '🟢' : '⚪'} ${panel.name} · ${svc.name}`),
          `adm:pkg:st:${pkgIdx}:${panelIdx}:${svc.serviceId}`
        ).row();
      }
    });
    appendAdminFooterNav(kb, ctx, { backCallback: `adm:pkg:v:${pkgId}` });
    await renderScreen(
      ctx,
      buildAdminScreen({ emoji: '🖥️', title: t(ctx, 'admin_pkg_target_label') }),
      { parse_mode: 'Markdown', reply_markup: kb }
    );
  });

  registerAdminRoute(/^adm:pkg:st:(\d+):(d|\d+):(\d+)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const pkgIdx = Number(match![1]);
    const pkgs = loadPackages(ctx);
    const targetPkg = pkgs[pkgIdx];
    if (!targetPkg) {
      await renderPackagesListScreen(ctx, 1);
      return;
    }
    let panelId: string | undefined;
    let serviceId: number | undefined;
    if (match![2] !== 'd') {
      const panels = ctx.services.panelRegistry.listPanels();
      const panel = panels[Number(match![2])];
      if (panel) {
        panelId = panel.id;
        serviceId = Number(match![3]);
      }
    }
    const next = pkgs.map((p) => (p.id === targetPkg.id ? { ...p, panelId, serviceId } : p));
    await savePackages(ctx, next);
    await renderPackageDetailScreen(ctx, targetPkg.id, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(
    /^adm:pkg:settgt:([a-z0-9_-]{1,64}):([a-z0-9_-]{1,40}):(\d+)$/u,
    async (ctx, match) => {
      const pkgId = match![1]!;
      const panelId = match![2] === 'default' ? undefined : match![2]!;
      const serviceId = panelId ? Number(match![3]) : undefined;
      const next = loadPackages(ctx).map((p) =>
        p.id === pkgId ? { ...p, panelId, serviceId } : p
      );
      await savePackages(ctx, next);
      await renderPackageDetailScreen(ctx, pkgId, {
        tone: 'success',
        text: t(ctx, 'admin_setting_saved_title'),
      });
    }
  );

  // Package creation via non-blocking adminDraft + adminInput (duplicate name checked at step 1!)
  registerAdminRoute('adm:pkg:add', async (ctx) => {
    const pkgs = loadPackages(ctx);
    if (pkgs.length >= MAX_PACKAGE_COUNT) {
      await renderPackagesListScreen(ctx, 1, {
        tone: 'warning',
        text: t(ctx, 'admin_pkg_limit_reached', {
          count: localizedNumber(MAX_PACKAGE_COUNT, ctx),
        }),
      });
      return;
    }
    if (ctx.session) {
      ctx.session.adminDraft = { kind: 'pkg_add' } satisfies PackageDraft;
    }
    await startAdminInput(ctx, {
      kind: 'pkg:add:step',
      payload: { step: 'name' },
      returnRoute: 'adm:pkg:p:1',
      promptText: buildAdminPromptScreen({
        emoji: '➕',
        title: t(ctx, 'admin_pkg_add'),
        body: t(ctx, 'admin_pkg_name_prompt', { current: '—' }),
      }),
    });
  });

  registerAdminInputHandler('pkg:add:step', async (ctx, rawText, state) => {
    const step = String(state.payload?.step ?? 'name');
    const draft = (ctx.session?.adminDraft as PackageDraft | undefined) ?? { kind: 'pkg_add' };
    const pkgs = loadPackages(ctx);

    const retry = (bodyKey: string, errKey: string) => ({
      status: 'retry' as const,
      promptText: buildAdminPromptScreen({
        emoji: '➕',
        title: t(ctx, 'admin_pkg_add'),
        body: t(ctx, bodyKey, { current: '—' }),
        error: t(ctx, errKey),
      }),
    });

    if (step === 'name') {
      const name = rawText.trim();
      if (name.length < 1 || name.length > 120)
        return retry('admin_pkg_name_prompt', 'admin_setting_invalid');
      if (hasDuplicatePackageName(pkgs, name))
        return retry('admin_pkg_name_prompt', 'admin_pkg_duplicate_name');
      draft.name = name;
      if (ctx.session) ctx.session.adminDraft = draft as unknown as Record<string, unknown>;
      await startAdminInput(ctx, {
        kind: 'pkg:add:step',
        payload: { step: 'gb' },
        returnRoute: 'adm:pkg:p:1',
        promptText: buildAdminPromptScreen({
          emoji: '➕',
          title: escapeTelegramMarkdown(name),
          body: t(ctx, 'admin_pkg_gb_prompt', { current: '—' }),
        }),
      });
      return { status: 'handled' };
    }

    if (step === 'gb') {
      const gb = parsePosInt(rawText);
      if (gb === undefined || gb > 100_000)
        return retry('admin_pkg_gb_prompt', 'admin_setting_invalid');
      draft.gbAmount = gb;
      if (ctx.session) ctx.session.adminDraft = draft as unknown as Record<string, unknown>;
      await startAdminInput(ctx, {
        kind: 'pkg:add:step',
        payload: { step: 'days' },
        returnRoute: 'adm:pkg:p:1',
        promptText: buildAdminPromptScreen({
          emoji: '➕',
          title: escapeTelegramMarkdown(draft.name ?? t(ctx, 'admin_pkg_add')),
          body: t(ctx, 'admin_pkg_days_prompt', { current: '—' }),
        }),
      });
      return { status: 'handled' };
    }

    if (step === 'days') {
      const days = parsePosInt(rawText);
      if (days === undefined || days > 3_650)
        return retry('admin_pkg_days_prompt', 'admin_setting_invalid');
      draft.durationDays = days;
      if (ctx.session) ctx.session.adminDraft = draft as unknown as Record<string, unknown>;
      await startAdminInput(ctx, {
        kind: 'pkg:add:step',
        payload: { step: 'price' },
        returnRoute: 'adm:pkg:p:1',
        promptText: buildAdminPromptScreen({
          emoji: '➕',
          title: escapeTelegramMarkdown(draft.name ?? t(ctx, 'admin_pkg_add')),
          body: t(ctx, 'admin_pkg_price_prompt', { current: '—' }),
        }),
      });
      return { status: 'handled' };
    }

    const price = parseNonNegInt(rawText);
    if (price === undefined) return retry('admin_pkg_price_prompt', 'admin_setting_invalid');
    const created: PackageOption = {
      id: generatePackageId(draft.name ?? 'package', pkgs),
      name: draft.name ?? 'Package',
      gbAmount: draft.gbAmount ?? 10,
      durationDays: draft.durationDays ?? 30,
      price,
      enabled: true,
    };
    await savePackages(ctx, [...pkgs, created]);
    if (ctx.session) delete ctx.session.adminDraft;
    return {
      status: 'done',
      redirectRoute: `adm:pkg:v:${created.id}`,
      notice: { tone: 'success', text: t(ctx, 'admin_setting_saved_title') },
    };
  });

  // ── Categories ──
}
