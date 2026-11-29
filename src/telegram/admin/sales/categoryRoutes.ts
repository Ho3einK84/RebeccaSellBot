import { InlineKeyboard } from 'grammy';
import type { PackageCategory } from '../../../domain/services/PackageCategoryService.js';
import { callbackData } from '../../callbackData.js';
import { localizedNumber, t } from '../../locale.js';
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
import { registerAdminInputHandler, startAdminInput } from '../adminInput.js';
import { truncateButtonLabel } from '../settings/presentation.js';
import { CAT_PAGE_SIZE, loadPackages } from './shared.js';

export const CALLBACK_SAFE_CATEGORY_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/u;

function categoryCallbackToken(catId: string, index: number): string {
  return CALLBACK_SAFE_CATEGORY_ID_RE.test(catId) ? catId : `i${index}`;
}

async function resolveCategoryByToken(
  ctx: MenuContext,
  token: string
): Promise<{ category: PackageCategory; index: number; categories: PackageCategory[] } | null> {
  const categories = (await ctx.services?.packageCategoryService?.listCategories(true)) ?? [];
  const exactIndex = categories.findIndex((c) => c.id === token);
  if (exactIndex >= 0) {
    return { category: categories[exactIndex]!, index: exactIndex, categories };
  }
  const idxMatch = /^i(\d+)$/u.exec(token);
  if (idxMatch) {
    const idx = Number(idxMatch[1]);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < categories.length) {
      return { category: categories[idx]!, index: idx, categories };
    }
  }
  return null;
}

export async function renderCategoriesListScreen(
  ctx: MenuContext,
  requestedPage = 1,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const categories = (await ctx.services.packageCategoryService?.listCategories(true)) ?? [];
  const packages = loadPackages(ctx);
  const totalPages = Math.max(1, Math.ceil(categories.length / CAT_PAGE_SIZE));
  const page = Math.min(Math.max(1, requestedPage), totalPages);
  const startIdx = (page - 1) * CAT_PAGE_SIZE;
  const visible = categories.slice(startIdx, startIdx + CAT_PAGE_SIZE);

  const kb = new InlineKeyboard();
  visible.forEach((cat, offset) => {
    const linked = packages.filter((p) => p.categoryId === cat.id).length;
    const status = cat.enabled ? '🟢' : '⚪';
    const token = categoryCallbackToken(cat.id, startIdx + offset);
    kb.text(
      truncateButtonLabel(
        `${status} ${cat.icon ? `${cat.icon} ` : ''}${cat.name} (${localizedNumber(linked, ctx)})`
      ),
      callbackData('adm', 'cat', 'v', token)
    ).row();
  });

  appendAdminPagination(kb, ctx, {
    page,
    totalPages,
    pageCallback: (p) => callbackData('adm', 'cat', 'p', p),
  });

  kb.text(t(ctx, 'admin_category_add_button'), callbackData('adm', 'cat', 'add')).row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:pkg:p:1',
    backLabel: t(ctx, 'admin_menu_back_to_packages'),
    showHome: true,
  });

  const text = buildAdminScreen({
    emoji: '📂',
    title: t(ctx, 'admin_category_manager_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_sales_title'),
      t(ctx, 'admin_package_manager_title'),
      t(ctx, 'admin_category_manager_title')
    ),
    notice,
    primary: {
      emoji: '📂',
      label: t(ctx, 'admin_pkg_categories_button'),
      value: localizedNumber(categories.length, ctx),
      inline: true,
    },
    ...(visible.length > 0
      ? {
          sections: [
            {
              fields: visible.map((cat) => {
                const linked = packages.filter((p) => p.categoryId === cat.id).length;
                return {
                  emoji: cat.enabled ? '🟢' : '⚪️',
                  label: escapeTelegramMarkdown(`${cat.icon ? `${cat.icon} ` : ''}${cat.name}`),
                  value: t(ctx, 'admin_category_count_badge', {
                    count: localizedNumber(linked, ctx),
                  }),
                };
              }),
            },
          ],
        }
      : {}),
    footer: categories.length === 0 ? t(ctx, 'admin_category_empty_hint') : undefined,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderCategoryDetailScreen(
  ctx: MenuContext,
  catTokenOrId: string,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const resolved = await resolveCategoryByToken(ctx, catTokenOrId);
  if (!resolved) {
    await renderCategoriesListScreen(ctx, 1);
    return;
  }
  const { category: cat, index, categories } = resolved;
  const token = categoryCallbackToken(cat.id, index);
  const linked = loadPackages(ctx).filter((p) => p.categoryId === cat.id).length;

  const text = buildAdminScreen({
    emoji: cat.icon || '📂',
    title: escapeTelegramMarkdown(cat.name),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_package_manager_title'),
      t(ctx, 'admin_category_manager_title'),
      cat.name
    ),
    notice,
    primary: {
      emoji: cat.enabled ? '🟢' : '⚪️',
      label: t(ctx, 'admin_pkg_status_label'),
      value: buildStatusBadge(ctx, cat.enabled ? 'active' : 'inactive'),
      inline: true,
    },
    sections: [
      {
        fields: [
          {
            label: t(ctx, 'admin_category_icon_label'),
            value: cat.icon ? escapeTelegramMarkdown(cat.icon) : '—',
          },
          {
            label: t(ctx, 'admin_category_desc_label'),
            value: cat.description ? escapeTelegramMarkdown(cat.description) : '—',
          },
          {
            label: t(ctx, 'admin_category_packages_count_label'),
            value: t(ctx, 'admin_category_count_badge', { count: localizedNumber(linked, ctx) }),
          },
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(t(ctx, 'admin_category_edit_name_btn'), callbackData('adm', 'cat', 'ed', 'name', token))
    .text(t(ctx, 'admin_category_edit_icon_btn'), callbackData('adm', 'cat', 'ed', 'icon', token))
    .row()
    .text(t(ctx, 'admin_category_edit_desc_btn'), callbackData('adm', 'cat', 'ed', 'desc', token))
    .text(
      cat.enabled ? t(ctx, 'admin_pkg_disable_btn') : t(ctx, 'admin_pkg_enable_btn'),
      callbackData('adm', 'cat', 'tg', token)
    )
    .row();
  if (index > 0) {
    kb.text(t(ctx, 'admin_pkg_move_up_btn'), callbackData('adm', 'cat', 'mv', 'up', token));
  }
  if (index < categories.length - 1) {
    kb.text(t(ctx, 'admin_pkg_move_down_btn'), callbackData('adm', 'cat', 'mv', 'dn', token));
  }
  if (index > 0 || index < categories.length - 1) kb.row();
  kb.text(t(ctx, 'admin_category_delete_btn'), callbackData('adm', 'cat', 'del', token)).row();

  appendAdminFooterNav(kb, ctx, {
    backCallback: callbackData('adm', 'cat', 'p', 1),
    backLabel: t(ctx, 'admin_menu_back_to_categories'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

// ── 5. Flash / Catalog Discounts (`adm:dsc:*`) ───────────────────────────────

export function registerCategorySalesRoutes(): void {
  registerAdminRoute(/^adm:cat:p:(\d+)$/u, async (ctx, match, notice) => {
    await renderCategoriesListScreen(ctx, Number(match?.[1]) || 1, notice);
  });

  registerAdminRoute(/^adm:cat:v:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match, notice) => {
    await renderCategoryDetailScreen(ctx, match![1]!, notice);
  });

  registerAdminRoute(/^adm:cat:tg:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const resolved = await resolveCategoryByToken(ctx, match![1]!);
    if (!resolved) {
      await renderCategoriesListScreen(ctx, 1);
      return;
    }
    const { category: cat, index } = resolved;
    await ctx.services.packageCategoryService?.updateCategory(cat.id, { enabled: !cat.enabled });
    await renderCategoryDetailScreen(ctx, categoryCallbackToken(cat.id, index), {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute(/^adm:cat:mv:(up|dn):([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    if (!ctx.services?.packageCategoryService) return;
    const dir = match![1] === 'up' ? -1 : 1;
    const resolved = await resolveCategoryByToken(ctx, match![2]!);
    if (!resolved) {
      await renderCategoriesListScreen(ctx, 1);
      return;
    }
    const { category: current, index: idx, categories: list } = resolved;
    const targetIdx = idx + dir;
    if (idx >= 0 && targetIdx >= 0 && targetIdx < list.length) {
      const a = list[idx]!;
      const b = list[targetIdx]!;
      await ctx.services.packageCategoryService.updateCategory(a.id, { displayOrder: targetIdx });
      await ctx.services.packageCategoryService.updateCategory(b.id, { displayOrder: idx });
    }
    await renderCategoryDetailScreen(ctx, current.id);
  });

  registerAdminRoute(/^adm:cat:ed:(name|icon|desc):([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    const field = match![1]!;
    const resolved = await resolveCategoryByToken(ctx, match![2]!);
    if (!resolved) {
      await renderCategoriesListScreen(ctx, 1);
      return;
    }
    const { category: cat, index } = resolved;
    const token = categoryCallbackToken(cat.id, index);
    const body =
      field === 'name'
        ? t(ctx, 'admin_category_name_prompt')
        : field === 'icon'
          ? t(ctx, 'admin_category_icon_prompt')
          : t(ctx, 'admin_category_desc_prompt', {
              current: sanitizeTelegramInlineCode(cat.description || '—'),
            });
    await startAdminInput(ctx, {
      kind: 'cat:edit_field',
      payload: { id: cat.id, token, field },
      returnRoute: callbackData('adm', 'cat', 'v', token),
      promptText: buildAdminPromptScreen({
        emoji: '✏️',
        title: escapeTelegramMarkdown(cat.name),
        body,
      }),
    });
  });

  registerAdminInputHandler('cat:edit_field', async (ctx, text, state) => {
    if (!ctx.services?.packageCategoryService) return { status: 'done' };
    const id = String(state.payload?.id ?? '');
    const token = String(state.payload?.token ?? id);
    const field = String(state.payload?.field ?? 'name');
    const trimmed = text.trim();
    if (field === 'name') {
      if (trimmed.length < 1 || trimmed.length > 100) {
        return {
          status: 'retry',
          promptText: buildAdminPromptScreen({
            emoji: '✏️',
            title: t(ctx, 'admin_category_manager_title'),
            body: t(ctx, 'admin_category_name_prompt'),
            error: t(ctx, 'admin_setting_invalid'),
          }),
        };
      }
      await ctx.services.packageCategoryService.updateCategory(id, { name: trimmed });
    } else if (field === 'desc') {
      if (trimmed.length > 240) {
        return {
          status: 'retry',
          promptText: buildAdminPromptScreen({
            emoji: '✏️',
            title: t(ctx, 'admin_category_manager_title'),
            body: t(ctx, 'admin_category_desc_prompt', { current: '—' }),
            error: t(ctx, 'admin_setting_invalid'),
          }),
        };
      }
      await ctx.services.packageCategoryService.updateCategory(id, {
        description: trimmed === '-' ? '' : trimmed,
      });
    } else {
      await ctx.services.packageCategoryService.updateCategory(id, {
        icon: trimmed === '-' ? '' : trimmed.slice(0, 16),
      });
    }
    return {
      status: 'done',
      redirectRoute: callbackData('adm', 'cat', 'v', token),
      notice: { tone: 'success', text: t(ctx, 'admin_setting_saved_title') },
    };
  });

  registerAdminRoute('adm:cat:add', async (ctx) => {
    await startAdminInput(ctx, {
      kind: 'cat:add',
      returnRoute: callbackData('adm', 'cat', 'p', 1),
      promptText: buildAdminPromptScreen({
        emoji: '➕',
        title: t(ctx, 'admin_category_add_button'),
        body: t(ctx, 'admin_category_name_prompt'),
      }),
    });
  });

  registerAdminInputHandler('cat:add', async (ctx, text) => {
    if (!ctx.services?.packageCategoryService) return { status: 'done' };
    const name = text.trim();
    if (name.length < 1 || name.length > 100) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '➕',
          title: t(ctx, 'admin_category_add_button'),
          body: t(ctx, 'admin_category_name_prompt'),
          error: t(ctx, 'admin_setting_invalid'),
        }),
      };
    }
    const created = await ctx.services.packageCategoryService.createCategory({ name });
    const redirectToken = CALLBACK_SAFE_CATEGORY_ID_RE.test(created.id)
      ? callbackData('adm', 'cat', 'v', created.id)
      : callbackData('adm', 'cat', 'p', 1);
    return {
      status: 'done',
      redirectRoute: redirectToken,
      notice: { tone: 'success', text: t(ctx, 'admin_setting_saved_title') },
    };
  });

  registerAdminRoute(/^adm:cat:del:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    const resolved = await resolveCategoryByToken(ctx, match![1]!);
    if (!resolved) {
      await renderCategoriesListScreen(ctx, 1);
      return;
    }
    const { category: cat, index } = resolved;
    const token = categoryCallbackToken(cat.id, index);
    await renderScreen(
      ctx,
      buildAdminScreen({
        emoji: '🗑️',
        title: t(ctx, 'admin_category_delete_btn'),
        primary: {
          emoji: '📂',
          label: t(ctx, 'admin_category_manager_title'),
          value: escapeTelegramMarkdown(cat.name),
          inline: true,
        },
        footer: t(ctx, 'admin_category_delete_confirm', { name: escapeTelegramMarkdown(cat.name) }),
      }),
      {
        parse_mode: 'Markdown',
        reply_markup: buildAdminConfirmKeyboard(ctx, {
          confirmCallback: callbackData('adm', 'cat', 'del_ok', token),
          cancelCallback: callbackData('adm', 'cat', 'v', token),
          confirmLabel: t(ctx, 'admin_category_delete_btn'),
        }),
      }
    );
  });

  registerAdminRoute(/^adm:cat:del_ok:([a-zA-Z0-9_-]{1,48})$/u, async (ctx, match) => {
    const resolved = await resolveCategoryByToken(ctx, match![1]!);
    if (resolved) {
      await ctx.services?.packageCategoryService?.deleteCategory(resolved.category.id);
    }
    await renderCategoriesListScreen(ctx, 1, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  // ── Catalog / Flash Discounts (`adm:dsc:*`) ──
}
