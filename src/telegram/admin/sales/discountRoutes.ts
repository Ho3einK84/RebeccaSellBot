import { InlineKeyboard } from 'grammy';
import type {
  CatalogDiscountRow,
  CatalogDiscountScope,
  CatalogDiscountType,
} from '../../../domain/services/CatalogDiscountService.js';
import { callbackData } from '../../callbackData.js';
import {
  localizedDate,
  localizedNumber,
  normalizeInputDigits,
  resolveContextLocale,
  t,
} from '../../locale.js';
import { escapeTelegramMarkdown } from '../../rendering.js';
import {
  buildAdminEmptyState,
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
import { CALLBACK_SAFE_CATEGORY_ID_RE } from './categoryRoutes.js';
import {
  DISC_PAGE_SIZE,
  getCatalogDiscountService,
  loadPackages,
  parseDateInput,
  parseNonNegInt,
  parsePosInt,
  type DiscountDraft,
} from './shared.js';

function formatDiscountValue(ctx: MenuContext, discount: CatalogDiscountRow): string {
  if (discount.discountType === 'fixed') {
    return `${localizedNumber(discount.value, ctx)} ${t(ctx, 'currency_toman')}`;
  }
  return `${localizedNumber(discount.value, ctx)}${resolveContextLocale(ctx) === 'fa' ? '٪' : '%'}`;
}

function formatDiscountScope(
  ctx: MenuContext,
  discount: CatalogDiscountRow,
  resolvedTargetName?: string
): string {
  if (discount.scope === 'category') {
    const label = t(ctx, 'admin_sales_discount_scope_category');
    const target = resolvedTargetName ?? discount.targetId;
    return target ? `${label} (${escapeTelegramMarkdown(target)})` : label;
  }
  if (discount.scope === 'package') {
    const label = t(ctx, 'admin_sales_discount_scope_package');
    const pkgName =
      resolvedTargetName ??
      (discount.targetId
        ? loadPackages(ctx).find((p) => p.id === discount.targetId)?.name
        : undefined) ??
      discount.targetId;
    return pkgName ? `${label} (${escapeTelegramMarkdown(pkgName)})` : label;
  }
  return t(ctx, 'admin_sales_discount_scope_all');
}

export const MAX_CALLBACK_DISCOUNT_ID_LENGTH = 36;
export const CALLBACK_SAFE_DISCOUNT_ID_RE = /^[a-zA-Z0-9_-]{1,36}$/u;

function discountCallbackToken(discountId: string, index: number): string {
  return CALLBACK_SAFE_DISCOUNT_ID_RE.test(discountId) ? discountId : `i${index}`;
}

async function resolveDiscountByToken(
  ctx: MenuContext,
  token: string
): Promise<{
  discount: CatalogDiscountRow;
  index: number;
  discounts: CatalogDiscountRow[];
} | null> {
  if (!ctx.services) return null;
  const service = getCatalogDiscountService(ctx.services);
  const discounts = (await service.listDiscounts?.().catch(() => [])) ?? [];
  const exactIndex = discounts.findIndex((d) => d.id === token);
  if (exactIndex >= 0) {
    return { discount: discounts[exactIndex]!, index: exactIndex, discounts };
  }
  const idxMatch = /^i(\d+)$/u.exec(token);
  if (idxMatch) {
    const idx = Number(idxMatch[1]);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < discounts.length) {
      return { discount: discounts[idx]!, index: idx, discounts };
    }
  }
  const direct = await service.getDiscountById(token).catch(() => null);
  if (direct) {
    return { discount: direct, index: 0, discounts: [direct] };
  }
  return null;
}

export async function renderDiscountsListScreen(
  ctx: MenuContext,
  requestedPage = 1,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const service = getCatalogDiscountService(ctx.services);
  const discounts = await service.listDiscounts();
  const totalPages = Math.max(1, Math.ceil(discounts.length / DISC_PAGE_SIZE));
  const page = Math.min(Math.max(1, requestedPage), totalPages);
  const startIdx = (page - 1) * DISC_PAGE_SIZE;
  const visible = discounts.slice(startIdx, startIdx + DISC_PAGE_SIZE);

  const kb = new InlineKeyboard();
  visible.forEach((d, offset) => {
    const dot = d.active ? '🟢' : '⚪';
    const token = discountCallbackToken(d.id, startIdx + offset);
    kb.text(
      truncateButtonLabel(`${dot} ${d.title} · ${formatDiscountValue(ctx, d)}`),
      callbackData('adm', 'dsc', 'v', token)
    ).row();
  });

  appendAdminPagination(kb, ctx, {
    page,
    totalPages,
    pageCallback: (p) => `adm:dsc:p:${p}`,
  });

  kb.text(t(ctx, 'admin_sales_discount_create_button'), 'adm:dsc:add').row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:sales',
    backLabel: t(ctx, 'admin_menu_back_to_sales'),
    showHome: true,
  });

  const text = buildAdminScreen({
    emoji: '🔥',
    title: t(ctx, 'admin_sales_discounts_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_sales_title'),
      t(ctx, 'admin_sales_discounts_title')
    ),
    notice,
    primary: {
      emoji: '🔥',
      label: t(ctx, 'admin_sales_discounts_button'),
      value: localizedNumber(discounts.length, ctx),
      inline: true,
    },
    ...(visible.length > 0
      ? {
          sections: [
            {
              fields: visible.map((d) => ({
                emoji: d.active ? '🟢' : '⚪️',
                label: escapeTelegramMarkdown(d.title),
                value: `${formatDiscountValue(ctx, d)} · ${formatDiscountScope(ctx, d)}`,
              })),
            },
          ],
        }
      : {}),
    footer: discounts.length === 0 ? t(ctx, 'admin_sales_discounts_empty') : undefined,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderDiscountDetailScreen(
  ctx: MenuContext,
  discountIdOrToken: string,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const resolved = await resolveDiscountByToken(ctx, discountIdOrToken);
  if (!resolved) {
    await renderDiscountsListScreen(ctx, 1, {
      tone: 'warning',
      text: t(ctx, 'admin_sales_discount_not_found'),
    });
    return;
  }
  const { discount, index } = resolved;
  const token = discountCallbackToken(discount.id, index);

  let resolvedTargetName: string | undefined;
  if (discount.scope === 'category' && discount.targetId) {
    const cat = await ctx.services.packageCategoryService
      ?.getCategoryById(discount.targetId)
      .catch(() => null);
    if (cat) resolvedTargetName = `${cat.icon ? `${cat.icon} ` : ''}${cat.name}`;
  } else if (discount.scope === 'package' && discount.targetId) {
    resolvedTargetName = loadPackages(ctx).find((p) => p.id === discount.targetId)?.name;
  }

  const text = buildAdminScreen({
    emoji: '🔥',
    title: escapeTelegramMarkdown(discount.title),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_sales_title'),
      t(ctx, 'admin_sales_discounts_title'),
      discount.title
    ),
    notice,
    primary: {
      emoji: discount.active ? '🟢' : '⚪️',
      label: t(ctx, 'admin_sales_discount_value_label'),
      value: `${formatDiscountValue(ctx, discount)} · ${buildStatusBadge(ctx, discount.active ? 'active' : 'inactive')}`,
      inline: true,
    },
    sections: [
      {
        fields: [
          {
            label: t(ctx, 'admin_sales_discount_scope_label'),
            value: formatDiscountScope(ctx, discount, resolvedTargetName),
          },
          {
            label: t(ctx, 'admin_sales_discount_type_label'),
            value:
              discount.discountType === 'fixed'
                ? t(ctx, 'admin_sales_discount_type_fixed')
                : t(ctx, 'admin_sales_discount_type_percent'),
          },
          ...(discount.discountType === 'percent'
            ? [
                {
                  label: t(ctx, 'admin_sales_discount_max_cap_label'),
                  value:
                    discount.maxDiscountAmount && discount.maxDiscountAmount > 0
                      ? `${localizedNumber(discount.maxDiscountAmount, ctx)} ${t(ctx, 'currency_toman')}`
                      : t(ctx, 'admin_promo_no_cap'),
                },
              ]
            : []),
          {
            label: t(ctx, 'admin_sales_discount_starts_label'),
            value: localizedDate(new Date(discount.startsAt), ctx),
          },
          {
            label: t(ctx, 'admin_sales_discount_expires_label'),
            value: discount.expiresAt
              ? localizedDate(new Date(discount.expiresAt), ctx)
              : t(ctx, 'admin_promo_never_expires'),
          },
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(
      discount.active
        ? t(ctx, 'admin_sales_discount_deactivate_button')
        : t(ctx, 'admin_sales_discount_activate_button'),
      callbackData('adm', 'dsc', 'tg', token)
    )
    .row()
    .text(t(ctx, 'admin_cdisc_edit_title_btn'), callbackData('adm', 'dsc', 'ed', 'title', token))
    .text(t(ctx, 'admin_cdisc_edit_value_btn'), callbackData('adm', 'dsc', 'ed', 'val', token))
    .row();

  if (discount.discountType === 'percent') {
    kb.text(t(ctx, 'admin_cdisc_edit_cap_btn'), callbackData('adm', 'dsc', 'ed', 'cap', token));
  }
  kb.text(t(ctx, 'admin_cdisc_edit_expiry_btn'), callbackData('adm', 'dsc', 'ed', 'exp', token))
    .row()
    .text(t(ctx, 'admin_sales_discount_broadcast_button'), callbackData('adm', 'dsc', 'bc', token))
    .text(t(ctx, 'admin_sales_discount_delete_button'), callbackData('adm', 'dsc', 'del', token))
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:dsc:p:1',
    backLabel: `‹ ${t(ctx, 'admin_sales_discounts_title')}`,
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

// ── Route & Input Registration ───────────────────────────────────────────────

export function registerDiscountSalesRoutes(): void {
  registerAdminRoute(/^adm:dsc:p:(\d+)$/u, async (ctx, match, notice) => {
    await renderDiscountsListScreen(ctx, Number(match?.[1]) || 1, notice);
  });

  registerAdminRoute(/^adm:dsc:v:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match, notice) => {
    await renderDiscountDetailScreen(ctx, match![1]!, notice);
  });

  registerAdminRoute(/^adm:dsc:tg:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const resolved = await resolveDiscountByToken(ctx, match![1]!);
    if (!resolved) {
      await renderDiscountsListScreen(ctx, 1, {
        tone: 'warning',
        text: t(ctx, 'admin_sales_discount_not_found'),
      });
      return;
    }
    const id = resolved.discount.id;
    const updated = await getCatalogDiscountService(ctx.services).toggleDiscount(id);
    if (!updated) {
      await renderDiscountsListScreen(ctx, 1, {
        tone: 'warning',
        text: t(ctx, 'admin_sales_discount_not_found'),
      });
      return;
    }
    await renderDiscountDetailScreen(ctx, id, {
      tone: 'success',
      text: t(ctx, 'admin_sales_discount_toggled', {
        name: escapeTelegramMarkdown(updated.title),
        status: updated.active
          ? t(ctx, 'admin_overview_active')
          : t(ctx, 'admin_overview_inactive'),
      }),
    });
  });

  // Delete confirmation (vertical, safe!)
  registerAdminRoute(/^adm:dsc:del:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const resolved = await resolveDiscountByToken(ctx, match![1]!);
    if (!resolved) {
      await renderDiscountsListScreen(ctx, 1);
      return;
    }
    const { discount, index } = resolved;
    const token = discountCallbackToken(discount.id, index);
    await renderScreen(
      ctx,
      buildAdminScreen({
        emoji: '🗑️',
        title: t(ctx, 'admin_cdisc_delete_confirm_title'),
        primary: {
          emoji: '🔥',
          label: t(ctx, 'admin_sales_discount_title_label'),
          value: escapeTelegramMarkdown(discount.title),
          inline: true,
        },
        footer: t(ctx, 'admin_cdisc_delete_confirm_body'),
      }),
      {
        parse_mode: 'Markdown',
        reply_markup: buildAdminConfirmKeyboard(ctx, {
          confirmCallback: callbackData('adm', 'dsc', 'del_ok', token),
          cancelCallback: callbackData('adm', 'dsc', 'v', token),
          confirmLabel: t(ctx, 'admin_sales_discount_delete_button'),
        }),
      }
    );
  });

  registerAdminRoute(/^adm:dsc:del_ok:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const service = getCatalogDiscountService(ctx.services);
    const resolved = await resolveDiscountByToken(ctx, match![1]!);
    if (!resolved) {
      await renderDiscountsListScreen(ctx, 1, {
        tone: 'warning',
        text: t(ctx, 'admin_sales_discount_not_found'),
      });
      return;
    }
    const existing = resolved.discount;
    const deleted = await service.deleteDiscount(existing.id);
    await renderDiscountsListScreen(ctx, 1, {
      tone: deleted ? 'success' : 'warning',
      text: deleted
        ? t(ctx, 'admin_sales_discount_deleted', {
            name: escapeTelegramMarkdown(existing.title),
          })
        : t(ctx, 'admin_sales_discount_not_found'),
    });
  });

  // Broadcast confirmation (shows exact recipient count before queueing!)
  registerAdminRoute(/^adm:dsc:bc:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const resolved = await resolveDiscountByToken(ctx, match![1]!);
    if (!resolved) {
      await renderDiscountsListScreen(ctx, 1);
      return;
    }
    const { discount, index } = resolved;
    const token = discountCallbackToken(discount.id, index);
    const count = await ctx.services.broadcastService.countAudience('all');
    await renderScreen(
      ctx,
      buildAdminScreen({
        emoji: '📣',
        title: t(ctx, 'admin_cdisc_bcast_confirm_title'),
        primary: {
          emoji: '🔥',
          label: t(ctx, 'admin_sales_discount_title_label'),
          value: escapeTelegramMarkdown(discount.title),
          inline: true,
        },
        footer: t(ctx, 'admin_cdisc_bcast_confirm_body', {
          count: localizedNumber(count, ctx),
        }),
      }),
      {
        parse_mode: 'Markdown',
        reply_markup: buildAdminConfirmKeyboard(ctx, {
          confirmCallback: callbackData('adm', 'dsc', 'bc_ok', token),
          cancelCallback: callbackData('adm', 'dsc', 'v', token),
          confirmLabel: t(ctx, 'admin_cdisc_bcast_confirm_button'),
        }),
      }
    );
  });

  registerAdminRoute(/^adm:dsc:bc_ok:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    if (!ctx.services || !ctx.from) return;
    const resolved = await resolveDiscountByToken(ctx, match![1]!);
    if (!resolved) {
      await renderDiscountsListScreen(ctx, 1);
      return;
    }
    const discount = resolved.discount;
    let resolvedTargetName: string | undefined;
    if (discount.scope === 'category' && discount.targetId) {
      const cat = await ctx.services.packageCategoryService
        ?.getCategoryById(discount.targetId)
        .catch(() => null);
      if (cat) resolvedTargetName = `${cat.icon ? `${cat.icon} ` : ''}${cat.name}`;
    } else if (discount.scope === 'package' && discount.targetId) {
      resolvedTargetName = loadPackages(ctx).find((p) => p.id === discount.targetId)?.name;
    }
    const description = `${formatDiscountValue(ctx, discount)} · ${formatDiscountScope(ctx, discount, resolvedTargetName)}`;
    const dateStr = discount.expiresAt ? localizedDate(new Date(discount.expiresAt), ctx) : '∞';
    const message = t(ctx, 'admin_sales_discount_broadcast_template', {
      name: escapeTelegramMarkdown(discount.title),
      description,
      date: dateStr,
    });
    const job = await ctx.services.broadcastService.createJob({
      actorTelegramId: ctx.from.id,
      audience: 'all',
      message,
    });
    await renderDiscountDetailScreen(ctx, discount.id, {
      tone: 'success',
      text: t(ctx, 'admin_sales_discount_broadcast_queued', {
        count: localizedNumber(job.recipientCount, ctx),
      }),
    });
  });

  // Discount single-field edit + quick presets
  registerAdminRoute(
    /^adm:dsc:ep:(24h|3d|7d|30d|never|nocap):([a-zA-Z0-9_-]{1,48})$/u,
    async (ctx, match) => {
      if (!ctx.services) return;
      const preset = match![1]!;
      const resolved = await resolveDiscountByToken(ctx, match![2]!);
      if (!resolved) {
        await renderDiscountsListScreen(ctx, 1, {
          tone: 'warning',
          text: t(ctx, 'admin_sales_discount_not_found'),
        });
        return;
      }
      const id = resolved.discount.id;
      const service = getCatalogDiscountService(ctx.services);
      const now = Date.now();
      const msMap: Record<string, number> = {
        '24h': 24 * 3_600_000,
        '3d': 3 * 24 * 3_600_000,
        '7d': 7 * 24 * 3_600_000,
        '30d': 30 * 24 * 3_600_000,
      };
      try {
        if (preset === 'nocap') {
          await service.updateDiscount(id, { maxDiscountAmount: null });
        } else if (preset === 'never') {
          await service.updateDiscount(id, { expiresAt: null });
        } else {
          await service.updateDiscount(id, { expiresAt: new Date(now + msMap[preset]!) });
        }
        await renderDiscountDetailScreen(ctx, id, {
          tone: 'success',
          text: t(ctx, 'admin_cdisc_saved_notice'),
        });
      } catch {
        await renderDiscountDetailScreen(ctx, id, {
          tone: 'error',
          text: t(ctx, 'admin_cdisc_invalid_input'),
        });
      }
    }
  );

  registerAdminRoute(
    /^adm:dsc:ed:(title|val|cap|exp):([a-zA-Z0-9_-]{1,48})$/u,
    async (ctx, match) => {
      if (!ctx.services) return;
      const field = match![1]!;
      const resolved = await resolveDiscountByToken(ctx, match![2]!);
      if (!resolved) {
        await renderDiscountsListScreen(ctx, 1);
        return;
      }
      const { discount, index } = resolved;
      const id = discount.id;
      const token = discountCallbackToken(id, index);
      const promptKeyMap: Record<string, string> = {
        title: 'admin_sales_discount_title_prompt',
        val: 'admin_sales_discount_value_prompt',
        cap: 'admin_sales_discount_max_cap_prompt',
        exp: 'admin_sales_discount_expiry_prompt',
      };
      const keyboard = adminInputCancelKeyboard(ctx, (kb) => {
        if (field === 'cap') {
          kb.text(
            t(ctx, 'admin_promo_preset_no_cap'),
            callbackData('adm', 'dsc', 'ep', 'nocap', token)
          ).row();
        } else if (field === 'exp') {
          kb.text(t(ctx, 'admin_cdisc_preset_24h'), callbackData('adm', 'dsc', 'ep', '24h', token))
            .text(t(ctx, 'admin_cdisc_preset_3d'), callbackData('adm', 'dsc', 'ep', '3d', token))
            .row()
            .text(t(ctx, 'admin_cdisc_preset_7d'), callbackData('adm', 'dsc', 'ep', '7d', token))
            .text(t(ctx, 'admin_cdisc_preset_30d'), callbackData('adm', 'dsc', 'ep', '30d', token))
            .row()
            .text(
              t(ctx, 'admin_promo_preset_never'),
              callbackData('adm', 'dsc', 'ep', 'never', token)
            )
            .row();
        }
      });
      await startAdminInput(ctx, {
        kind: 'dsc:edit_field',
        payload: { id, field },
        returnRoute: callbackData('adm', 'dsc', 'v', token),
        promptText: buildAdminPromptScreen({
          emoji: '✏️',
          title: escapeTelegramMarkdown(discount.title),
          body: t(ctx, promptKeyMap[field]!),
        }),
        keyboard,
      });
    }
  );

  registerAdminInputHandler('dsc:edit_field', async (ctx, rawText, state) => {
    if (!ctx.services) return { status: 'done' };
    const id = String(state.payload?.id ?? '');
    const field = String(state.payload?.field ?? '');
    const service = getCatalogDiscountService(ctx.services);
    const existing = await service.getDiscountById(id);
    if (!existing) return { status: 'done', redirectRoute: 'adm:dsc:p:1' };

    const promptKeyMap: Record<string, string> = {
      title: 'admin_sales_discount_title_prompt',
      val: 'admin_sales_discount_value_prompt',
      cap: 'admin_sales_discount_max_cap_prompt',
      exp: 'admin_sales_discount_expiry_prompt',
    };
    const retry = () => ({
      status: 'retry' as const,
      promptText: buildAdminPromptScreen({
        emoji: '✏️',
        title: escapeTelegramMarkdown(existing.title),
        body: t(ctx, promptKeyMap[field] ?? 'admin_sales_discount_title_prompt'),
        error: t(ctx, 'admin_cdisc_invalid_input'),
      }),
    });

    try {
      if (field === 'title') {
        const title = rawText.trim();
        if (title.length < 1 || title.length > 120) return retry();
        await service.updateDiscount(id, { title });
      } else if (field === 'val') {
        const value = parsePosInt(rawText);
        if (value === undefined || (existing.discountType === 'percent' && value > 100)) {
          return retry();
        }
        await service.updateDiscount(id, { value });
      } else if (field === 'cap') {
        const cap = parseNonNegInt(rawText);
        if (cap === undefined) return retry();
        await service.updateDiscount(id, { maxDiscountAmount: cap === 0 ? null : cap });
      } else if (field === 'exp') {
        const norm = normalizeInputDigits(rawText.trim()).toLowerCase();
        if (['0', '-', 'never', 'none', 'بدون'].includes(norm)) {
          await service.updateDiscount(id, { expiresAt: null });
        } else {
          const parsed = parseDateInput(norm, true);
          if (!parsed || parsed.getTime() <= new Date(existing.startsAt).getTime()) return retry();
          await service.updateDiscount(id, { expiresAt: parsed });
        }
      }
      const resolvedAfter = await resolveDiscountByToken(ctx, id);
      const redirectToken = discountCallbackToken(id, resolvedAfter?.index ?? 0);
      return {
        status: 'done',
        redirectRoute: callbackData('adm', 'dsc', 'v', redirectToken),
        notice: { tone: 'success', text: t(ctx, 'admin_cdisc_saved_notice') },
      };
    } catch {
      return retry();
    }
  });

  // Stateless Flash Discount creation flow
  registerAdminRoute('adm:dsc:add', async (ctx) => {
    if (ctx.session) {
      ctx.session.adminDraft = { kind: 'dsc_add' } satisfies DiscountDraft;
    }
    await startAdminInput(ctx, {
      kind: 'dsc:add:title',
      returnRoute: 'adm:dsc:p:1',
      promptText: buildAdminPromptScreen({
        emoji: '🔥',
        title: t(ctx, 'admin_sales_discount_create_button'),
        body: t(ctx, 'admin_sales_discount_title_prompt'),
      }),
    });
  });

  registerAdminInputHandler('dsc:add:title', async (ctx, rawText) => {
    const title = rawText.trim();
    if (title.length < 1 || title.length > 120) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '🔥',
          title: t(ctx, 'admin_sales_discount_create_button'),
          body: t(ctx, 'admin_sales_discount_title_prompt'),
          error: t(ctx, 'admin_cdisc_invalid_input'),
        }),
      };
    }
    if (ctx.session) {
      ctx.session.adminDraft = { kind: 'dsc_add', title } as unknown as Record<string, unknown>;
    }
    const kb = new InlineKeyboard()
      .text(t(ctx, 'admin_sales_discount_scope_all'), 'adm:dsc:add:sc:all')
      .row()
      .text(t(ctx, 'admin_sales_discount_scope_category'), 'adm:dsc:add:sc:category')
      .text(t(ctx, 'admin_sales_discount_scope_package'), 'adm:dsc:add:sc:package')
      .row()
      .text(t(ctx, 'menu_cancel'), 'adm:dsc:p:1');
    await renderScreen(
      ctx,
      buildAdminPromptScreen({
        emoji: '🎯',
        title: escapeTelegramMarkdown(title),
        body: t(ctx, 'admin_sales_discount_scope_prompt'),
      }),
      { parse_mode: 'Markdown', reply_markup: kb }
    );
    return { status: 'handled' };
  });

  const renderDiscountTypePicker = async (ctx: MenuContext, draft: DiscountDraft) => {
    const kb = new InlineKeyboard()
      .text(t(ctx, 'admin_sales_discount_type_percent'), 'adm:dsc:add:ty:percent')
      .text(t(ctx, 'admin_sales_discount_type_fixed'), 'adm:dsc:add:ty:fixed')
      .row()
      .text(t(ctx, 'menu_cancel'), 'adm:dsc:p:1');
    await renderScreen(
      ctx,
      buildAdminPromptScreen({
        emoji: '💰',
        title: escapeTelegramMarkdown(draft.title ?? t(ctx, 'admin_sales_discounts_title')),
        body: t(ctx, 'admin_sales_discount_type_prompt'),
      }),
      { parse_mode: 'Markdown', reply_markup: kb }
    );
  };

  registerAdminRoute(/^adm:dsc:add:sc:(all|category|package)$/u, async (ctx, match) => {
    const scope = match![1] as CatalogDiscountScope;
    const draft = (ctx.session?.adminDraft as DiscountDraft | undefined) ?? { kind: 'dsc_add' };
    draft.scope = scope;
    draft.targetId = null;
    if (ctx.session) ctx.session.adminDraft = draft as unknown as Record<string, unknown>;

    if (scope === 'all') {
      await renderDiscountTypePicker(ctx, draft);
      return;
    }

    if (scope === 'category') {
      const cats = (await ctx.services?.packageCategoryService?.listCategories(true)) ?? [];
      if (cats.length === 0) {
        await renderDiscountsListScreen(ctx, 1, {
          tone: 'warning',
          text: t(ctx, 'shop_category_empty'),
        });
        return;
      }
      const kb = new InlineKeyboard();
      cats.slice(0, 12).forEach((c, idx) => {
        const token = CALLBACK_SAFE_CATEGORY_ID_RE.test(c.id) ? c.id : `ci${idx}`;
        kb.text(
          truncateButtonLabel(`${c.icon ? `${c.icon} ` : ''}${c.name}`),
          callbackData('adm', 'dsc', 'add', 'tg', token)
        ).row();
      });
      kb.text(t(ctx, 'menu_cancel'), 'adm:dsc:p:1');
      await renderScreen(
        ctx,
        buildAdminPromptScreen({
          emoji: '📦',
          title: escapeTelegramMarkdown(draft.title ?? t(ctx, 'admin_sales_discounts_title')),
          body: t(ctx, 'admin_sales_discount_target_prompt'),
        }),
        { parse_mode: 'Markdown', reply_markup: kb }
      );
      return;
    }

    const pkgs = loadPackages(ctx);
    if (pkgs.length === 0) {
      await renderDiscountsListScreen(ctx, 1, {
        tone: 'warning',
        text: t(ctx, 'shop_empty_message'),
      });
      return;
    }
    const kb = new InlineKeyboard();
    pkgs.slice(0, 12).forEach((p, idx) => {
      const token = CALLBACK_SAFE_CATEGORY_ID_RE.test(p.id) ? p.id : `pi${idx}`;
      kb.text(truncateButtonLabel(p.name), callbackData('adm', 'dsc', 'add', 'tg', token)).row();
    });
    kb.text(t(ctx, 'menu_cancel'), 'adm:dsc:p:1');
    await renderScreen(
      ctx,
      buildAdminPromptScreen({
        emoji: '📦',
        title: escapeTelegramMarkdown(draft.title ?? t(ctx, 'admin_sales_discounts_title')),
        body: t(ctx, 'admin_sales_discount_target_prompt'),
      }),
      { parse_mode: 'Markdown', reply_markup: kb }
    );
  });

  registerAdminRoute(/^adm:dsc:add:tg:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    const draft = (ctx.session?.adminDraft as DiscountDraft | undefined) ?? { kind: 'dsc_add' };
    let targetId = match![1]!;
    if (draft.scope === 'category') {
      const ciMatch = /^ci(\d+)$/u.exec(targetId);
      if (ciMatch) {
        const cats = (await ctx.services?.packageCategoryService?.listCategories(true)) ?? [];
        const resolved = cats[Number(ciMatch[1])];
        if (resolved) targetId = resolved.id;
      }
    } else if (draft.scope === 'package') {
      const piMatch = /^pi(\d+)$/u.exec(targetId);
      if (piMatch) {
        const resolved = loadPackages(ctx)[Number(piMatch[1])];
        if (resolved) targetId = resolved.id;
      }
    }
    draft.targetId = targetId;
    if (ctx.session) ctx.session.adminDraft = draft as unknown as Record<string, unknown>;
    await renderDiscountTypePicker(ctx, draft);
  });

  registerAdminRoute(/^adm:dsc:add:ty:(percent|fixed)$/u, async (ctx, match) => {
    const draft = (ctx.session?.adminDraft as DiscountDraft | undefined) ?? { kind: 'dsc_add' };
    draft.discountType = match![1] as CatalogDiscountType;
    if (ctx.session) ctx.session.adminDraft = draft as unknown as Record<string, unknown>;
    await startAdminInput(ctx, {
      kind: 'dsc:add:val',
      returnRoute: 'adm:dsc:p:1',
      promptText: buildAdminPromptScreen({
        emoji: '🔢',
        title: escapeTelegramMarkdown(draft.title ?? t(ctx, 'admin_sales_discounts_title')),
        body: t(ctx, 'admin_sales_discount_value_prompt'),
      }),
    });
  });

  const renderDiscountDurationPicker = async (ctx: MenuContext, draft: DiscountDraft) => {
    const kb = new InlineKeyboard()
      .text(t(ctx, 'admin_cdisc_preset_24h'), 'adm:dsc:add:dur:24h')
      .text(t(ctx, 'admin_cdisc_preset_3d'), 'adm:dsc:add:dur:3d')
      .row()
      .text(t(ctx, 'admin_cdisc_preset_7d'), 'adm:dsc:add:dur:7d')
      .text(t(ctx, 'admin_cdisc_preset_30d'), 'adm:dsc:add:dur:30d')
      .row()
      .text(t(ctx, 'admin_promo_preset_never'), 'adm:dsc:add:dur:never')
      .row()
      .text(t(ctx, 'menu_cancel'), 'adm:dsc:p:1');
    await startAdminInput(ctx, {
      kind: 'dsc:add:exp',
      returnRoute: 'adm:dsc:p:1',
      promptText: buildAdminPromptScreen({
        emoji: '⏳',
        title: escapeTelegramMarkdown(draft.title ?? t(ctx, 'admin_sales_discounts_title')),
        body: t(ctx, 'admin_sales_discount_expiry_prompt'),
      }),
      keyboard: kb,
    });
  };

  registerAdminInputHandler('dsc:add:val', async (ctx, rawText) => {
    const draft = (ctx.session?.adminDraft as DiscountDraft | undefined) ?? { kind: 'dsc_add' };
    const value = parsePosInt(rawText);
    if (value === undefined || (draft.discountType === 'percent' && value > 100)) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '🔢',
          title: escapeTelegramMarkdown(draft.title ?? t(ctx, 'admin_sales_discounts_title')),
          body: t(ctx, 'admin_sales_discount_value_prompt'),
          error: t(ctx, 'admin_cdisc_invalid_input'),
        }),
      };
    }
    draft.value = value;
    draft.maxDiscountAmount = null;
    if (ctx.session) ctx.session.adminDraft = draft as unknown as Record<string, unknown>;
    // Skip irrelevant MaxCap step for fixed discounts!
    if (draft.discountType === 'fixed') {
      await renderDiscountDurationPicker(ctx, draft);
      return { status: 'handled' };
    }
    await startAdminInput(ctx, {
      kind: 'dsc:add:cap',
      returnRoute: 'adm:dsc:p:1',
      promptText: buildAdminPromptScreen({
        emoji: '🧱',
        title: escapeTelegramMarkdown(draft.title ?? t(ctx, 'admin_sales_discounts_title')),
        body: t(ctx, 'admin_sales_discount_max_cap_prompt'),
      }),
      keyboard: adminInputCancelKeyboard(ctx, (kb) => {
        kb.text(t(ctx, 'admin_promo_preset_no_cap'), 'adm:dsc:add:nocap').row();
      }),
    });
    return { status: 'handled' };
  });

  registerAdminRoute('adm:dsc:add:nocap', async (ctx) => {
    const draft = (ctx.session?.adminDraft as DiscountDraft | undefined) ?? { kind: 'dsc_add' };
    draft.maxDiscountAmount = null;
    if (ctx.session) ctx.session.adminDraft = draft as unknown as Record<string, unknown>;
    await renderDiscountDurationPicker(ctx, draft);
  });

  registerAdminInputHandler('dsc:add:cap', async (ctx, rawText) => {
    const draft = (ctx.session?.adminDraft as DiscountDraft | undefined) ?? { kind: 'dsc_add' };
    const cap = parseNonNegInt(rawText);
    if (cap === undefined) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '🧱',
          title: escapeTelegramMarkdown(draft.title ?? t(ctx, 'admin_sales_discounts_title')),
          body: t(ctx, 'admin_sales_discount_max_cap_prompt'),
          error: t(ctx, 'admin_cdisc_invalid_input'),
        }),
      };
    }
    draft.maxDiscountAmount = cap === 0 ? null : cap;
    if (ctx.session) ctx.session.adminDraft = draft as unknown as Record<string, unknown>;
    await renderDiscountDurationPicker(ctx, draft);
    return { status: 'handled' };
  });

  const finalizeNewDiscount = async (
    ctx: MenuContext,
    expiresAt: Date | null
  ): Promise<CatalogDiscountRow | null> => {
    if (!ctx.services) return null;
    const draft = ctx.session?.adminDraft as DiscountDraft | undefined;
    if (!draft || draft.kind !== 'dsc_add' || !draft.title || !draft.value) return null;
    const created = await getCatalogDiscountService(ctx.services).createDiscount({
      title: draft.title,
      scope: draft.scope ?? 'all',
      targetId: draft.targetId ?? null,
      discountType: draft.discountType ?? 'percent',
      value: draft.value,
      maxDiscountAmount: draft.maxDiscountAmount ?? null,
      startsAt: new Date(),
      expiresAt,
      active: true,
    });
    if (ctx.session) delete ctx.session.adminDraft;
    return created;
  };

  registerAdminRoute(/^adm:dsc:add:dur:(24h|3d|7d|30d|never)$/u, async (ctx, match) => {
    const preset = match![1]!;
    const msMap: Record<string, number> = {
      '24h': 24 * 3_600_000,
      '3d': 3 * 24 * 3_600_000,
      '7d': 7 * 24 * 3_600_000,
      '30d': 30 * 24 * 3_600_000,
    };
    const expiresAt = preset === 'never' ? null : new Date(Date.now() + msMap[preset]!);
    const created = await finalizeNewDiscount(ctx, expiresAt);
    if (!created) {
      await renderDiscountsListScreen(ctx, 1, { tone: 'error', text: t(ctx, 'operation_failed') });
      return;
    }
    await renderDiscountDetailScreen(ctx, created.id, {
      tone: 'success',
      text: t(ctx, 'admin_sales_discount_created', { name: escapeTelegramMarkdown(created.title) }),
    });
  });

  registerAdminInputHandler('dsc:add:exp', async (ctx, rawText) => {
    const norm = normalizeInputDigits(rawText.trim()).toLowerCase();
    let expiresAt: Date | null | undefined;
    if (['0', '-', 'never', 'none', 'بدون'].includes(norm)) {
      expiresAt = null;
    } else {
      const parsed = parseDateInput(norm, true);
      if (parsed && parsed.getTime() > Date.now()) {
        expiresAt = parsed;
      }
    }
    if (expiresAt === undefined) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '⏳',
          title: t(ctx, 'admin_sales_discounts_title'),
          body: t(ctx, 'admin_sales_discount_expiry_prompt'),
          error: t(ctx, 'admin_cdisc_invalid_input'),
        }),
      };
    }
    const created = await finalizeNewDiscount(ctx, expiresAt);
    if (!created) {
      return {
        status: 'done',
        redirectRoute: 'adm:dsc:p:1',
        notice: { tone: 'error', text: t(ctx, 'operation_failed') },
      };
    }
    const createdResolved = await resolveDiscountByToken(ctx, created.id);
    const createdToken = discountCallbackToken(created.id, createdResolved?.index ?? 0);
    return {
      status: 'done',
      redirectRoute: callbackData('adm', 'dsc', 'v', createdToken),
      notice: {
        tone: 'success',
        text: t(ctx, 'admin_sales_discount_created', {
          name: escapeTelegramMarkdown(created.title),
        }),
      },
    };
  });

  // Safety fallback screen helper reference (unused-export prevention)
  void buildAdminEmptyState;
}
