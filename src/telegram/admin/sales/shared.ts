import {
  CatalogDiscountService,
  type CatalogDiscountScope,
  type CatalogDiscountType,
} from '../../../domain/services/CatalogDiscountService.js';
import {
  parsePackageOptionsJson,
  type PackageOption,
} from '../../../domain/services/PricingService.js';
import { normalizeInputDigits, t } from '../../locale.js';
import { sanitizeTelegramInlineCode } from '../../rendering.js';
import { buildAdminPromptScreen } from '../../ui.js';
import type { BotServices, MenuContext } from '../../types.js';
import { registerAdminInputHandler, startAdminInput } from '../adminInput.js';
import { getSettingDefinition, type SettingKey } from '../settings/catalog.js';
import { settingValidationMessage, validateAdminSetting } from '../settings/validation.js';

export const PKG_PAGE_SIZE = 6;
export const CAT_PAGE_SIZE = 6;
export const DISC_PAGE_SIZE = 6;

export interface PackageDraft {
  kind: 'pkg_add';
  name?: string;
  gbAmount?: number;
  durationDays?: number;
}

export interface DiscountDraft {
  kind: 'dsc_add';
  title?: string;
  scope?: CatalogDiscountScope;
  targetId?: string | null;
  discountType?: CatalogDiscountType;
  value?: number;
  maxDiscountAmount?: number | null;
}

export function getCatalogDiscountService(services: BotServices): CatalogDiscountService {
  return services.catalogDiscountService ?? new CatalogDiscountService();
}

export function loadPackages(ctx: MenuContext): PackageOption[] {
  if (!ctx.services) return [];
  const parsed = parsePackageOptionsJson(
    ctx.services.translationService.getSetting('packages_json')
  );
  if (parsed) return parsed.map((pkg) => ({ ...pkg }));
  return ctx.services.pricingService.getPackages().map((pkg) => ({ ...pkg }));
}

export async function savePackages(
  ctx: MenuContext,
  next: readonly PackageOption[]
): Promise<void> {
  if (!ctx.services) return;
  await ctx.services.translationService.updateSetting('packages_json', JSON.stringify(next));
}

export function parseNonNegInt(raw: string): number | undefined {
  const norm = normalizeInputDigits(raw.trim());
  if (!/^\d+$/u.test(norm)) return undefined;
  const parsed = Number(norm);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function parsePosInt(raw: string): number | undefined {
  const parsed = parseNonNegInt(raw);
  return parsed !== undefined && parsed >= 1 ? parsed : undefined;
}

export function parseDateInput(raw: string, endOfDay: boolean): Date | undefined {
  const norm = normalizeInputDigits(raw.trim());
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(norm);
  if (!match) return undefined;
  const iso = endOfDay
    ? `${match[1]}-${match[2]}-${match[3]}T23:59:59.999Z`
    : `${match[1]}-${match[2]}-${match[3]}T00:00:00.000Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

// ── 1. Custom Volume (`adm:cv`) ──────────────────────────────────────────────

export async function startSimpleSettingEdit(
  ctx: MenuContext,
  key: SettingKey,
  returnRoute: string
): Promise<void> {
  const def = getSettingDefinition(key);
  if (!def || !ctx.services) return;
  const current = ctx.services.translationService.getSetting(key, '—');
  await startAdminInput(ctx, {
    kind: 'sales:setting',
    payload: { key },
    returnRoute,
    promptText: buildAdminPromptScreen({
      emoji: '✏️',
      title: t(ctx, def.labelKey),
      body: t(ctx, 'admin_setting_value_prompt', {
        setting: t(ctx, def.labelKey),
        current_value: `\`${sanitizeTelegramInlineCode(current)}\``,
      }),
    }),
  });
}

export function registerSalesSettingInputHandler(): void {
  // Shared single-setting editor for sales modules (Custom Volume, Trial, Referral, Lucky Wheel)
  registerAdminInputHandler('sales:setting', async (ctx, text, state) => {
    if (!ctx.services) return { status: 'done' };
    const key = String(state.payload?.key ?? '') as SettingKey;
    const def = getSettingDefinition(key);
    if (!def) return { status: 'done' };
    const validated = validateAdminSetting(key, text);
    let crossFieldError: string | undefined;
    if (validated !== undefined) {
      const nextNum = Number(validated);
      const ts = ctx.services.translationService;
      if (key === 'addon_extra_gb_min') {
        const curMax = ts.getSettingNum('addon_extra_gb_max', 500);
        if (nextNum > curMax) {
          crossFieldError = t(ctx, 'admin_addons_min_exceeds_max');
        }
      } else if (key === 'addon_extra_gb_max') {
        const curMin = ts.getSettingNum('addon_extra_gb_min', 1);
        if (nextNum < curMin) {
          crossFieldError = t(ctx, 'admin_addons_max_below_min');
        }
      } else if (key === 'addon_extra_days_min') {
        const curMax = ts.getSettingNum('addon_extra_days_max', 365);
        if (nextNum > curMax) {
          crossFieldError = t(ctx, 'admin_addons_min_exceeds_max');
        }
      } else if (key === 'addon_extra_days_max') {
        const curMin = ts.getSettingNum('addon_extra_days_min', 1);
        if (nextNum < curMin) {
          crossFieldError = t(ctx, 'admin_addons_max_below_min');
        }
      }
    }
    if (validated === undefined || crossFieldError) {
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '✏️',
          title: t(ctx, def.labelKey),
          body: t(ctx, 'admin_setting_value_prompt', {
            setting: t(ctx, def.labelKey),
            current_value: `\`${sanitizeTelegramInlineCode(ctx.services.translationService.getSetting(key, '—'))}\``,
          }),
          error: crossFieldError ?? settingValidationMessage(ctx, key),
        }),
      };
    }
    await ctx.services.translationService.updateSetting(key, validated);
    return {
      status: 'done',
      notice: { tone: 'success', text: t(ctx, 'admin_setting_saved_title') },
    };
  });

  // ── Custom Volume ──
}
