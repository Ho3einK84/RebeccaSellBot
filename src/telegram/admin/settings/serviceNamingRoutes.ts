import { InlineKeyboard } from 'grammy';
import {
  customServiceNameEnabled,
  nextPlansEnabled,
  onHoldDefaultEnabled,
  renewalRolloverEnabled,
} from '../../../domain/services/FeatureSettings.js';
import {
  previewConfigName,
  previewCustomNamingTemplate,
} from '../../../domain/services/ConfigService.js';
import { localizedNumber, t, tm } from '../../locale.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../../rendering.js';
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
import { registerAdminInputHandler, startAdminInput } from '../adminInput.js';
import {
  activeNamingFormula,
  displayAdminSettingValue,
  truncateButtonLabel,
} from './presentation.js';
import {
  MAX_NAMING_TEMPLATE_LENGTH,
  validateAdminSetting,
  validateNamingTemplateDetailed,
} from './validation.js';
import {
  appendNamingToken,
  buildAdvancedNamingTemplateKeyboard,
  buildAdvancedNamingTemplateScreen,
  buildNamingPresetsKeyboard,
  buildNamingPresetsScreen,
  createNamingTemplateDraft,
  formatNamingTemplateValidationError,
  NAMING_TEMPLATE_PRESETS,
  nextNamingSeparator,
  popLastNamingSegment,
  readNamingTemplateDraft,
  resolveBuilderToken,
  type NamingTemplateDraft,
} from './namingTemplateBuilder.js';

const DEFAULT_CUSTOM_NAMING_TEMPLATE = '{prefix}_{telegram_id}_{counter}';

function clearNamingTemplateDraft(ctx: MenuContext): void {
  if (ctx.session?.adminDraft?.kind === 'naming_tmpl') {
    delete ctx.session.adminDraft;
  }
}

async function saveNamingTemplateChoice(
  ctx: MenuContext,
  normalizedTemplate: string
): Promise<AdminScreenNotice> {
  if (!ctx.services) {
    return { tone: 'error', text: t(ctx, 'admin_setting_save_failed') };
  }
  const ts = ctx.services.translationService;
  const prevTemplate = ts.getSetting('custom_naming_template', DEFAULT_CUSTOM_NAMING_TEMPLATE);
  const prevMode = ts.getSetting('naming_mode', 'custom');
  await ts.updateSetting('custom_naming_template', normalizedTemplate);
  await ts.updateSetting('naming_mode', 'custom');
  try {
    await ctx.services.configService.syncCounters();
  } catch {
    await ts.updateSetting('custom_naming_template', prevTemplate).catch(() => undefined);
    await ts.updateSetting('naming_mode', prevMode).catch(() => undefined);
    return { tone: 'error', text: t(ctx, 'admin_setting_apply_failed') };
  }
  clearNamingTemplateDraft(ctx);
  const prefix = ts.getSetting('naming_prefix', 'rebecca');
  const sample = previewCustomNamingTemplate(normalizedTemplate, prefix).preview;
  return {
    tone: 'success',
    text: tm(ctx, 'admin_naming_saved_notice', { username: sanitizeTelegramInlineCode(sample) }, [
      'username',
    ]),
  };
}

async function openAdvancedNamingTemplateStudio(
  ctx: MenuContext,
  options?: {
    draft?: NamingTemplateDraft;
    notice?: AdminScreenNotice;
    resetDraft?: boolean;
  }
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const ts = ctx.services.translationService;
  const savedTemplate = ts.getSetting('custom_naming_template', DEFAULT_CUSTOM_NAMING_TEMPLATE);
  const prefix = ts.getSetting('naming_prefix', 'rebecca');
  const namingMode = ts.getSetting('naming_mode', 'custom');

  const draft =
    options?.draft ??
    (options?.resetDraft
      ? createNamingTemplateDraft(savedTemplate)
      : readNamingTemplateDraft(ctx.session?.adminDraft, savedTemplate));

  if (ctx.session) {
    ctx.session.adminDraft = draft as unknown as Record<string, unknown>;
  }

  const promptText = buildAdvancedNamingTemplateScreen(ctx, {
    savedTemplate,
    draft,
    prefix,
    notice: options?.notice,
  });
  const keyboard = buildAdvancedNamingTemplateKeyboard(ctx, {
    savedTemplate,
    draft,
    namingMode,
  });

  await startAdminInput(ctx, {
    kind: 'cfg:naming_template',
    returnRoute: 'adm:cfg:svc',
    promptText,
    keyboard,
  });
}

export async function renderServiceRulesScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice,
  sampleOverride?: { sampleId: number; sampleCounter: number }
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  clearNamingTemplateDraft(ctx);
  const ts = ctx.services.translationService;
  const mode = ts.getSetting('naming_mode', 'custom');
  const prefix = ts.getSetting('naming_prefix', 'rebecca');
  const template = ts.getSetting('custom_naming_template', DEFAULT_CUSTOM_NAMING_TEMPLATE);
  const formula = activeNamingFormula(mode, template);
  const preview = previewConfigName(ts, sampleOverride?.sampleId, sampleOverride?.sampleCounter);
  const customNameOn = customServiceNameEnabled(ts);
  const displayMode = ts.getSetting('package_display_mode', 'specs') === 'name' ? 'name' : 'specs';
  const onHoldOn = onHoldDefaultEnabled(ts);
  const rolloverOn = renewalRolloverEnabled(ts);
  const nextPlansOn = nextPlansEnabled(ts);
  const lowTraffic = ts.getSetting('low_traffic_threshold_gb', '2');
  const expiryWarn = ts.getSettingNum('expiry_warning_days', 3);
  const refundHours = ts.getSettingNum('refund_window_hours', 24);

  const text = buildAdminScreen({
    emoji: '🏷️',
    title: t(ctx, 'admin_cfg_service_button'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_menu_settings'),
      t(ctx, 'admin_cfg_service_button')
    ),
    notice,
    primary: {
      emoji: '✨',
      label: t(ctx, 'admin_naming_preview_label'),
      value: `\u200e\`${sanitizeTelegramInlineCode(preview)}\`\u200e`,
      inline: false,
    },
    sections: [
      {
        emoji: '🏷️',
        title: t(ctx, 'admin_naming_config_section'),
        fields: [
          {
            label: t(ctx, 'admin_naming_active_mode'),
            value: displayAdminSettingValue(ctx, 'naming_mode'),
          },
          {
            label: t(ctx, 'admin_naming_prefix_label'),
            value: `\u200e\`${sanitizeTelegramInlineCode(prefix)}\`\u200e`,
          },
          {
            label: t(ctx, 'admin_naming_template_label'),
            value: `\n\u200e\`${sanitizeTelegramInlineCode(formula)}\`\u200e`,
          },
          {
            label: t(ctx, 'admin_setting_custom_service_name_enabled'),
            value: buildStatusBadge(ctx, customNameOn ? 'active' : 'inactive'),
          },
        ],
      },
      {
        emoji: '⚙️',
        title: t(ctx, 'admin_pkg_settings_btn'),
        fields: [
          {
            label: t(ctx, 'admin_pkg_display_mode_label'),
            value:
              displayMode === 'name'
                ? t(ctx, 'admin_pkg_display_mode_name')
                : t(ctx, 'admin_pkg_display_mode_specs'),
          },
          {
            label: t(ctx, 'admin_setting_on_hold_default_enabled'),
            value: buildStatusBadge(ctx, onHoldOn ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_renewal_rollover_enabled'),
            value: buildStatusBadge(ctx, rolloverOn ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_next_plans_enabled'),
            value: buildStatusBadge(ctx, nextPlansOn ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_low_traffic_threshold_gb'),
            value: `${escapeTelegramMarkdown(lowTraffic)} ${t(ctx, 'traffic_unit_gb')}`,
          },
          {
            label: t(ctx, 'admin_setting_expiry_warning_days'),
            value: `${localizedNumber(expiryWarn, ctx)} ${t(ctx, 'days_unit')}`,
          },
          {
            label: t(ctx, 'admin_setting_refund_window_hours'),
            value:
              refundHours === 0
                ? t(ctx, 'admin_pkg_unlimited_refund')
                : `${localizedNumber(refundHours, ctx)} ${t(ctx, 'hours_unit')}`,
          },
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(t(ctx, 'admin_naming_btn_change_mode'), 'adm:cfg:svc:mode')
    .text(t(ctx, 'admin_naming_btn_refresh_preview'), 'adm:cfg:svc:ref')
    .row()
    .text(
      truncateButtonLabel(`${t(ctx, 'admin_naming_btn_edit_prefix')}: ${prefix}`, 48),
      'adm:cfg:ed:naming_prefix:svc'
    )
    .row()
    .text(t(ctx, 'admin_naming_btn_edit_template'), 'adm:cfg:svc:tmpl')
    .row()
    .text(
      truncateButtonLabel(
        `${t(ctx, 'admin_setting_custom_service_name_enabled')}: ${customNameOn ? '🟢' : '⚪'}`
      ),
      'adm:cfg:tg:custom_service_name_enabled:svc'
    )
    .row()
    .text(
      `${t(ctx, 'admin_pkg_display_mode_label')}: ${displayMode === 'name' ? t(ctx, 'admin_pkg_display_mode_name') : t(ctx, 'admin_pkg_display_mode_specs')}`,
      'adm:cfg:svc:dmode'
    )
    .row()
    .text(
      `${t(ctx, 'admin_setting_on_hold_default_enabled')}: ${onHoldOn ? '🟢' : '⚪'}`,
      'adm:cfg:tg:on_hold_default_enabled:svc'
    )
    .row()
    .text(
      `${t(ctx, 'admin_setting_renewal_rollover_enabled')}: ${rolloverOn ? '🟢' : '⚪'}`,
      'adm:cfg:tg:renewal_rollover_enabled:svc'
    )
    .row()
    .text(
      `${t(ctx, 'admin_setting_next_plans_enabled')}: ${nextPlansOn ? '🟢' : '⚪'}`,
      'adm:cfg:tg:next_plans_enabled:svc'
    )
    .row()
    .text(
      t(ctx, 'admin_setting_low_traffic_threshold_gb'),
      'adm:cfg:ed:low_traffic_threshold_gb:svc'
    )
    .text(t(ctx, 'admin_setting_expiry_warning_days'), 'adm:cfg:ed:expiry_warning_days:svc')
    .row()
    .text(t(ctx, 'admin_setting_refund_window_hours'), 'adm:cfg:ed:refund_window_hours:svc')
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg',
    backLabel: t(ctx, 'admin_cfg_back_settings'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

// ── 4. Web Mini App (`adm:cfg:web` + `adm:cfg:web:dns`) ──────────────────────

export function registerServiceNamingRoutes(): void {
  registerAdminRoute('adm:cfg:svc:ref', async (ctx) => {
    const sampleId = Math.floor(1_000_000_000 + Math.random() * 8_999_999_999);
    const sampleCounter = Math.floor(1 + Math.random() * 99);
    await renderServiceRulesScreen(ctx, undefined, { sampleId, sampleCounter });
  });

  registerAdminRoute('adm:cfg:svc:dmode', async (ctx) => {
    if (!ctx.services) return;
    const cur = ctx.services.translationService.getSetting('package_display_mode', 'specs');
    await ctx.services.translationService.updateSetting(
      'package_display_mode',
      cur === 'name' ? 'specs' : 'name'
    );
    await renderServiceRulesScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  registerAdminRoute('adm:cfg:svc:mode', async (ctx) => {
    if (!ctx.services) return;
    const ts = ctx.services.translationService;
    const current = ts.getSetting('naming_mode', 'custom');
    const preview = previewConfigName(ts);
    const modes = [
      'prefix_number',
      'telegramid_number',
      'prefix_telegramid_number',
      'prefix_random',
      'random_alphanumeric',
      'prefix_date_counter',
      'custom',
    ] as const;
    const kb = new InlineKeyboard();
    for (const m of modes) {
      kb.text(
        `${current === m ? '✅ ' : ''}${t(ctx, `admin_setting_naming_mode_val_${m}`)}`,
        `adm:cfg:svc:setm:${m}`
      ).row();
    }
    appendAdminFooterNav(kb, ctx, { backCallback: 'adm:cfg:svc', showHome: true });
    await renderScreen(
      ctx,
      buildAdminScreen({
        emoji: '🏷️',
        title: t(ctx, 'admin_setting_naming_mode'),
        breadcrumb: buildBreadcrumb(
          t(ctx, 'admin_menu_settings'),
          t(ctx, 'admin_cfg_service_button'),
          t(ctx, 'admin_setting_naming_mode')
        ),
        primary: {
          emoji: '✨',
          label: t(ctx, 'admin_naming_preview_label'),
          value: `\u200e\`${sanitizeTelegramInlineCode(preview)}\`\u200e`,
          inline: false,
        },
        sections: [
          {
            fields: [
              {
                label: t(ctx, 'admin_naming_active_mode'),
                value: displayAdminSettingValue(ctx, 'naming_mode'),
              },
            ],
          },
        ],
        footer: t(ctx, 'admin_naming_mode_custom_hint'),
      }),
      { parse_mode: 'Markdown', reply_markup: kb }
    );
  });

  registerAdminRoute(/^adm:cfg:svc:setm:([a-z_]+)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const mode = validateAdminSetting('naming_mode', match![1]!);
    if (mode) {
      await ctx.services.translationService.updateSetting('naming_mode', mode);
      await ctx.services.configService.syncCounters().catch(() => {
        // best-effort sync
      });
      if (mode === 'custom') {
        await openAdvancedNamingTemplateStudio(ctx, {
          resetDraft: true,
          notice: { tone: 'success', text: t(ctx, 'admin_naming_custom_mode_activated') },
        });
        return;
      }
    }
    await renderServiceRulesScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  // Advanced Custom Naming Template Studio (`adm:cfg:svc:tmpl`, `adm:cfg:svc:tb:*`, `adm:cfg:svc:tpls`)
  registerAdminRoute('adm:cfg:svc:tmpl', async (ctx) => {
    await openAdvancedNamingTemplateStudio(ctx);
  });

  registerAdminRoute(/^adm:cfg:svc:tb:add:([a-z0-9_]+)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const token = resolveBuilderToken(match![1]!);
    if (!token) return;
    const saved = ctx.services.translationService.getSetting(
      'custom_naming_template',
      DEFAULT_CUSTOM_NAMING_TEMPLATE
    );
    const draft = readNamingTemplateDraft(ctx.session?.adminDraft, saved);
    const appended = appendNamingToken(draft.template, token.token, draft.separator);
    await openAdvancedNamingTemplateStudio(ctx, {
      draft: { ...draft, template: appended.template },
      ...(appended.exceededMaxLength
        ? {
            notice: {
              tone: 'warning' as const,
              text: t(ctx, 'admin_naming_err_too_long', {
                max: localizedNumber(MAX_NAMING_TEMPLATE_LENGTH, ctx),
              }),
            },
          }
        : appended.duplicateToken
          ? {
              notice: {
                tone: 'warning' as const,
                text: t(ctx, 'admin_naming_err_duplicate_token'),
              },
            }
          : {}),
    });
  });

  registerAdminRoute('adm:cfg:svc:tb:sep', async (ctx) => {
    if (!ctx.services) return;
    const saved = ctx.services.translationService.getSetting(
      'custom_naming_template',
      DEFAULT_CUSTOM_NAMING_TEMPLATE
    );
    const draft = readNamingTemplateDraft(ctx.session?.adminDraft, saved);
    await openAdvancedNamingTemplateStudio(ctx, {
      draft: { ...draft, separator: nextNamingSeparator(draft.separator) },
    });
  });

  registerAdminRoute('adm:cfg:svc:tb:undo', async (ctx) => {
    if (!ctx.services) return;
    const saved = ctx.services.translationService.getSetting(
      'custom_naming_template',
      DEFAULT_CUSTOM_NAMING_TEMPLATE
    );
    const draft = readNamingTemplateDraft(ctx.session?.adminDraft, saved);
    await openAdvancedNamingTemplateStudio(ctx, {
      draft: { ...draft, template: popLastNamingSegment(draft.template) },
    });
  });

  registerAdminRoute('adm:cfg:svc:tb:clear', async (ctx) => {
    if (!ctx.services) return;
    const saved = ctx.services.translationService.getSetting(
      'custom_naming_template',
      DEFAULT_CUSTOM_NAMING_TEMPLATE
    );
    const draft = readNamingTemplateDraft(ctx.session?.adminDraft, saved);
    await openAdvancedNamingTemplateStudio(ctx, {
      draft: { ...draft, template: '' },
    });
  });

  registerAdminRoute('adm:cfg:svc:tb:reset', async (ctx) => {
    if (!ctx.services) return;
    const saved = ctx.services.translationService.getSetting(
      'custom_naming_template',
      DEFAULT_CUSTOM_NAMING_TEMPLATE
    );
    const draft = readNamingTemplateDraft(ctx.session?.adminDraft, saved);
    await openAdvancedNamingTemplateStudio(ctx, {
      draft: { ...draft, template: saved },
    });
  });

  registerAdminRoute('adm:cfg:svc:tb:ref', async (ctx) => {
    if (!ctx.services) return;
    const saved = ctx.services.translationService.getSetting(
      'custom_naming_template',
      DEFAULT_CUSTOM_NAMING_TEMPLATE
    );
    const draft = readNamingTemplateDraft(ctx.session?.adminDraft, saved);
    await openAdvancedNamingTemplateStudio(ctx, {
      draft: {
        ...draft,
        sampleId: Math.floor(1_000_000_000 + Math.random() * 8_999_999_999),
        sampleCounter: Math.floor(1 + Math.random() * 99),
      },
    });
  });

  registerAdminRoute('adm:cfg:svc:tb:save', async (ctx) => {
    if (!ctx.services) return;
    const saved = ctx.services.translationService.getSetting(
      'custom_naming_template',
      DEFAULT_CUSTOM_NAMING_TEMPLATE
    );
    const draft = readNamingTemplateDraft(ctx.session?.adminDraft, saved);
    const validation = validateNamingTemplateDetailed(draft.template);
    if (!validation.valid) {
      await openAdvancedNamingTemplateStudio(ctx, {
        draft,
        notice: {
          tone: 'error',
          text: formatNamingTemplateValidationError(ctx, validation),
        },
      });
      return;
    }
    const notice = await saveNamingTemplateChoice(ctx, validation.normalized);
    await renderServiceRulesScreen(ctx, notice);
  });

  registerAdminRoute('adm:cfg:svc:tpls', async (ctx) => {
    if (!ctx.services) return;
    markAdminContext(ctx);
    const ts = ctx.services.translationService;
    const savedTemplate = ts.getSetting('custom_naming_template', DEFAULT_CUSTOM_NAMING_TEMPLATE);
    const prefix = ts.getSetting('naming_prefix', 'rebecca');
    await renderScreen(ctx, buildNamingPresetsScreen(ctx, { savedTemplate, prefix }), {
      parse_mode: 'Markdown',
      reply_markup: buildNamingPresetsKeyboard(ctx, savedTemplate),
    });
  });

  registerAdminRoute(/^adm:cfg:svc:tpl:([a-z0-9_]+)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const preset = NAMING_TEMPLATE_PRESETS.find((p) => p.id === match![1]);
    if (!preset) return;
    const notice = await saveNamingTemplateChoice(ctx, preset.template);
    await renderServiceRulesScreen(ctx, notice);
  });

  registerAdminInputHandler('cfg:naming_template', async (ctx, rawText) => {
    if (!ctx.services) return { status: 'done' };
    const ts = ctx.services.translationService;
    const validation = validateNamingTemplateDetailed(rawText);
    if (!validation.valid) {
      const savedTemplate = ts.getSetting('custom_naming_template', DEFAULT_CUSTOM_NAMING_TEMPLATE);
      const prefix = ts.getSetting('naming_prefix', 'rebecca');
      const namingMode = ts.getSetting('naming_mode', 'custom');
      const draft = readNamingTemplateDraft(ctx.session?.adminDraft, savedTemplate);
      return {
        status: 'retry',
        promptText: buildAdvancedNamingTemplateScreen(ctx, {
          savedTemplate,
          draft,
          prefix,
          notice: {
            tone: 'error',
            text: formatNamingTemplateValidationError(ctx, validation),
          },
        }),
        keyboard: buildAdvancedNamingTemplateKeyboard(ctx, {
          savedTemplate,
          draft,
          namingMode,
        }),
      };
    }
    const notice = await saveNamingTemplateChoice(ctx, validation.normalized);
    return {
      status: 'done',
      redirectRoute: 'adm:cfg:svc',
      notice,
    };
  });

  // ── Web Mini App routes (`adm:cfg:web:*`) ──
}
