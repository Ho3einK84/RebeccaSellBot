import { InlineKeyboard } from 'grammy';
import {
  deviceTutorialsEnabled,
  expiredCleanupGraceDays,
  registrationMode,
} from '../../../domain/services/FeatureSettings.js';
import { countConfigsApproachingCleanup } from '../../../jobs/expiredConfigCleanup.js';
import { localizedNumber, resolveContextLocale, t, tm } from '../../locale.js';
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
import { appendAdminFooterNav, markAdminContext } from '../adminNav.js';
import { registerAdminRoute } from '../adminRouter.js';
import {
  adminInputCancelKeyboard,
  registerAdminInputHandler,
  startAdminInput,
} from '../adminInput.js';
import { applyAdminSettingUpdate, getSettingDefinition, type SettingKey } from './catalog.js';
import { displayAdminSettingValue, truncateButtonLabel } from './presentation.js';
import { settingValidationMessage, validateAdminSetting } from './validation.js';
import { renderPaymentSettingsScreen } from './paymentSettingsRoutes.js';
import { renderServiceRulesScreen } from './serviceNamingRoutes.js';
import { renderBackupScreen, renderWebAppScreen } from './webAppAndBackupRoutes.js';

export async function renderGeneralSettingsScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const ts = ctx.services.translationService;
  const botEnabled = ts.getSettingBool('bot_enabled', true);
  const regMode = registrationMode(ts);
  const langSelection = ts.getSettingBool('language_selection_enabled', true);
  const tutorialsOn = deviceTutorialsEnabled(ts);
  const defLocale = ts.getSetting('default_locale', 'fa') === 'en' ? 'en' : 'fa';
  const reqPhonePurchase = ts.getSettingBool('require_phone_for_purchase', false);
  const reqPhoneTrial = ts.getSettingBool('require_phone_for_trial', false);
  const iranOnly = ts.getSettingBool('phone_verify_iran_only', true);
  const nudgeOn = ts.getSettingBool('first_use_nudge_enabled', true);
  const cleanupOn = ts.getSettingBool('expired_cleanup_enabled', false);
  const graceDays = ts.getSettingNum('expired_cleanup_grace_days', 14);
  const warnDays = ts.getSetting('expired_cleanup_warn_days', '3,1');

  let approachingCount: number | undefined;
  try {
    const preview = await countConfigsApproachingCleanup(ts);
    approachingCount = preview.approachingDeletion;
  } catch {
    approachingCount = undefined;
  }

  const text = buildAdminScreen({
    emoji: '🛠️',
    title: t(ctx, 'admin_cfg_general_button'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_menu_settings'),
      t(ctx, 'admin_cfg_general_button')
    ),
    notice,
    primary: {
      emoji: botEnabled ? '🟢' : '🔴',
      label: t(ctx, 'admin_setting_bot_enabled'),
      value: botEnabled ? t(ctx, 'admin_overview_active') : t(ctx, 'admin_overview_maintenance'),
      inline: true,
    },
    sections: [
      {
        emoji: '🌐',
        title: t(ctx, 'admin_overview_language'),
        fields: [
          {
            label: t(ctx, 'admin_setting_default_locale'),
            value:
              defLocale === 'en'
                ? t(ctx, 'admin_setting_locale_en')
                : t(ctx, 'admin_setting_locale_fa'),
          },
          {
            label: t(ctx, 'admin_setting_language_selection_enabled'),
            value: buildStatusBadge(ctx, langSelection ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_device_tutorials_enabled'),
            value: buildStatusBadge(ctx, tutorialsOn ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_registration_mode'),
            value: escapeTelegramMarkdown(displayAdminSettingValue(ctx, 'registration_mode')),
          },
        ],
      },
      {
        emoji: '📱',
        title: t(ctx, 'admin_cfg_phone_section'),
        fields: [
          {
            label: t(ctx, 'admin_setting_require_phone_for_purchase'),
            value: buildStatusBadge(ctx, reqPhonePurchase ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_require_phone_for_trial'),
            value: buildStatusBadge(ctx, reqPhoneTrial ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_phone_verify_iran_only'),
            value: buildStatusBadge(ctx, iranOnly ? 'active' : 'inactive'),
          },
        ],
      },
      {
        emoji: '🧹',
        title: t(ctx, 'admin_cfg_retention_section'),
        fields: [
          {
            label: t(ctx, 'admin_setting_first_use_nudge_enabled'),
            value: buildStatusBadge(ctx, nudgeOn ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_expired_cleanup_enabled'),
            value: buildStatusBadge(ctx, cleanupOn ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_expired_cleanup_grace_days'),
            value: `${localizedNumber(graceDays, ctx)} ${t(ctx, 'days_unit')}`,
          },
          {
            label: t(ctx, 'admin_setting_expired_cleanup_warn_days'),
            value: `\`${sanitizeTelegramInlineCode(warnDays)}\``,
          },
          ...(approachingCount !== undefined
            ? [
                {
                  label: t(ctx, 'admin_setting_expired_cleanup_preview', {
                    count: localizedNumber(approachingCount, ctx),
                  }),
                  value: '',
                },
              ]
            : []),
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(
      truncateButtonLabel(
        `${t(ctx, 'admin_setting_bot_enabled')}: ${buildStatusBadge(ctx, botEnabled ? 'active' : 'inactive')}`
      ),
      'adm:cfg:tg:bot_enabled:gen'
    )
    .row()
    .text(
      truncateButtonLabel(
        `${t(ctx, 'admin_setting_registration_mode')}: ${
          regMode === 'open' ? '🟢' : regMode === 'invite_only' ? '🎟' : '🔒'
        } ${displayAdminSettingValue(ctx, 'registration_mode')}`
      ),
      'adm:cfg:reg'
    )
    .row()
    .text(
      `${t(ctx, 'admin_setting_default_locale')}: ${defLocale === 'en' ? '🇬🇧' : '🦁'}`,
      'adm:cfg:gen:locale'
    )
    .row()
    .text(
      truncateButtonLabel(
        `${t(ctx, 'admin_setting_language_selection_enabled')}: ${langSelection ? '🟢' : '⚪'}`
      ),
      'adm:cfg:tg:language_selection_enabled:gen'
    )
    .row()
    .text(
      truncateButtonLabel(
        `${t(ctx, 'admin_setting_device_tutorials_enabled')}: ${tutorialsOn ? '🟢' : '⚪'}`
      ),
      'adm:cfg:tg:device_tutorials_enabled:gen'
    )
    .row()
    .text(
      truncateButtonLabel(
        `${t(ctx, 'admin_setting_require_phone_for_purchase')}: ${reqPhonePurchase ? '🟢' : '⚪'}`
      ),
      'adm:cfg:tg:require_phone_for_purchase:gen'
    )
    .row()
    .text(
      truncateButtonLabel(
        `${t(ctx, 'admin_setting_require_phone_for_trial')}: ${reqPhoneTrial ? '🟢' : '⚪'}`
      ),
      'adm:cfg:tg:require_phone_for_trial:gen'
    )
    .row()
    .text(
      truncateButtonLabel(
        `${t(ctx, 'admin_setting_phone_verify_iran_only')}: ${iranOnly ? '🟢' : '⚪'}`
      ),
      'adm:cfg:tg:phone_verify_iran_only:gen'
    )
    .row()
    .text(
      truncateButtonLabel(
        `${t(ctx, 'admin_setting_first_use_nudge_enabled')}: ${nudgeOn ? '🟢' : '⚪'}`
      ),
      'adm:cfg:tg:first_use_nudge_enabled:gen'
    )
    .row()
    .text(
      truncateButtonLabel(
        `${t(ctx, 'admin_setting_expired_cleanup_enabled')}: ${cleanupOn ? '🟢' : '⚪'}`
      ),
      'adm:cfg:tg:expired_cleanup_enabled:gen'
    )
    .row()
    .text(
      t(ctx, 'admin_setting_expired_cleanup_grace_days'),
      'adm:cfg:ed:expired_cleanup_grace_days:gen'
    )
    .row()
    .text(
      t(ctx, 'admin_setting_expired_cleanup_warn_days'),
      'adm:cfg:ed:expired_cleanup_warn_days:gen'
    )
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg',
    backLabel: t(ctx, 'admin_cfg_back_settings'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderRegistrationSettingsScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const ts = ctx.services.translationService;
  const current = registrationMode(ts);

  const text = buildAdminScreen({
    emoji: '🔐',
    title: t(ctx, 'admin_registration_screen_title'),
    subtitle: t(ctx, 'admin_registration_screen_subtitle'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_menu_settings'),
      t(ctx, 'admin_cfg_general_button'),
      t(ctx, 'admin_setting_registration_mode')
    ),
    notice,
    primary: {
      emoji: current === 'open' ? '🟢' : current === 'invite_only' ? '🎟' : '🔒',
      label: t(ctx, 'admin_registration_mode_label'),
      value: escapeTelegramMarkdown(displayAdminSettingValue(ctx, 'registration_mode')),
      inline: true,
    },
    footer: [
      t(ctx, 'admin_registration_desc_open'),
      t(ctx, 'admin_registration_desc_invite_only'),
      t(ctx, 'admin_registration_desc_closed'),
    ].join('\n'),
  });

  const kb = new InlineKeyboard()
    .text(
      `${current === 'open' ? '✅ ' : '🟢 '}${t(ctx, 'admin_registration_mode_open')}`,
      'adm:cfg:reg:set:open'
    )
    .row()
    .text(
      `${current === 'invite_only' ? '✅ ' : '🎟 '}${t(ctx, 'admin_registration_mode_invite_only')}`,
      'adm:cfg:reg:set:invite_only'
    )
    .row()
    .text(
      `${current === 'closed' ? '✅ ' : '🔒 '}${t(ctx, 'admin_registration_mode_closed')}`,
      'adm:cfg:reg:set:closed'
    )
    .row()
    .text(
      t(ctx, 'admin_registration_edit_invite_text_button'),
      'adm:txt:open:registration_invite_only_message'
    )
    .row()
    .text(
      t(ctx, 'admin_registration_edit_closed_text_button'),
      'adm:txt:open:registration_closed_message'
    )
    .row();

  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg:gen',
    backLabel: t(ctx, 'admin_cfg_general_button'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

export async function renderAdminsAndSupportScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const ts = ctx.services.translationService;
  const supportOn = ts.getSettingBool('support_enabled', true);
  const supportDest = displayAdminSettingValue(ctx, 'support_destination');
  const adminCount = ctx.services.adminIds?.length ?? 0;

  const text = buildAdminScreen({
    emoji: '🛡️',
    title: t(ctx, 'admin_cfg_admins_support_button'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_menu_settings'),
      t(ctx, 'admin_cfg_admins_support_button')
    ),
    notice,
    sections: [
      {
        emoji: '💬',
        title: t(ctx, 'admin_cfg_support_section'),
        fields: [
          {
            label: t(ctx, 'admin_setting_support_enabled'),
            value: buildStatusBadge(ctx, supportOn ? 'active' : 'inactive'),
          },
          {
            label: t(ctx, 'admin_setting_support_destination'),
            value: `\`${sanitizeTelegramInlineCode(supportDest)}\``,
          },
        ],
      },
      {
        emoji: '🛡️',
        title: t(ctx, 'admin_registry_title'),
        fields: [
          {
            label: t(ctx, 'admin_registry_count_label'),
            value: localizedNumber(adminCount, ctx),
          },
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(
      `${t(ctx, 'admin_setting_support_enabled')}: ${supportOn ? '🟢' : '⚪'}`,
      'adm:cfg:tg:support_enabled:adm'
    )
    .row()
    .text(t(ctx, 'admin_setting_support_destination'), 'adm:cfg:ed:support_destination:adm')
    .row()
    .text(t(ctx, 'admin_registry_title'), 'admin:admins:open')
    .text(t(ctx, 'admin_add_admin_button'), 'admin:admins:add')
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg',
    backLabel: t(ctx, 'admin_cfg_back_settings'),
    showHome: true,
  });

  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

// ── Route & Input Registration ───────────────────────────────────────────────

export function registerGeneralAndSecurityRoutes(): void {
  // Section views
  registerAdminRoute('adm:cfg:gen', async (ctx, _m, notice) =>
    renderGeneralSettingsScreen(ctx, notice)
  );
  registerAdminRoute('adm:cfg:pay', async (ctx, _m, notice) =>
    renderPaymentSettingsScreen(ctx, notice)
  );
  registerAdminRoute('adm:cfg:svc', async (ctx, _m, notice) =>
    renderServiceRulesScreen(ctx, notice)
  );
  registerAdminRoute('adm:cfg:web', async (ctx, _m, notice) => renderWebAppScreen(ctx, notice));
  registerAdminRoute('adm:cfg:bak', async (ctx, _m, notice) => renderBackupScreen(ctx, notice));
  registerAdminRoute('adm:cfg:adm', async (ctx, _m, notice) =>
    renderAdminsAndSupportScreen(ctx, notice)
  );

  const sectionRouteMap: Record<string, string> = {
    gen: 'adm:cfg:gen',
    pay: 'adm:cfg:pay',
    svc: 'adm:cfg:svc',
    bak: 'adm:cfg:bak',
    adm: 'adm:cfg:adm',
  };

  // Generic 1-tap boolean toggle across all Settings sections
  registerAdminRoute(/^adm:cfg:tg:([a-z_]+):(gen|pay|svc|bak|adm)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const key = match![1] as SettingKey;
    const section = match![2]!;
    const def = getSettingDefinition(key);
    if (!def || def.editor.type !== 'boolean') return;
    const defaultTrue = new Set([
      'bot_enabled',
      'language_selection_enabled',
      'device_tutorials_enabled',
      'next_plans_enabled',
      'referral_antifraud_enabled',
      'support_enabled',
      'wallet_transfer_enabled',
      'receipt_notify_enabled',
      'renewal_rollover_enabled',
      'first_use_nudge_enabled',
      'phone_verify_iran_only',
      'backup_include_env',
    ]);
    const current = ctx.services.translationService.getSettingBool(key, defaultTrue.has(key));
    await applyAdminSettingUpdate(ctx.services.translationService, key, String(!current));
    const notice: AdminScreenNotice = {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    };
    if (section === 'gen') await renderGeneralSettingsScreen(ctx, notice);
    else if (section === 'pay') await renderPaymentSettingsScreen(ctx, notice);
    else if (section === 'svc') await renderServiceRulesScreen(ctx, notice);
    else if (section === 'bak') await renderBackupScreen(ctx, notice);
    else await renderAdminsAndSupportScreen(ctx, notice);
  });

  // Generic single-setting text edit via non-blocking adminInput
  registerAdminRoute(/^adm:cfg:ed:([a-z_]+):(gen|pay|svc|bak|adm)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const key = match![1] as SettingKey;
    const section = match![2]!;
    const def = getSettingDefinition(key);
    if (!def) return;
    const current = ctx.services.translationService.getSetting(key, '—');
    const kb = adminInputCancelKeyboard(ctx, (inner) => {
      if (key === 'support_destination' || key === 'backup_target_chat_id') {
        inner.text(t(ctx, 'admin_setting_clear_button'), `adm:cfg:clr:${key}:${section}`).row();
      }
    });
    await startAdminInput(ctx, {
      kind: 'cfg:setting',
      payload: { key, section },
      returnRoute: sectionRouteMap[section] ?? 'adm:cfg',
      promptText: buildAdminPromptScreen({
        emoji: '✏️',
        title: t(ctx, def.labelKey),
        body:
          key === 'naming_prefix'
            ? tm(
                ctx,
                'admin_setting_naming_prefix_prompt',
                { current: sanitizeTelegramInlineCode(current) },
                ['current']
              )
            : key === 'payment_message_auto_delete_hours'
              ? `${t(ctx, 'admin_setting_payment_message_auto_delete_prompt_hint')}\n\n${t(
                  ctx,
                  'admin_setting_value_prompt',
                  {
                    setting: t(ctx, def.labelKey),
                    current_value: `\`${sanitizeTelegramInlineCode(current)}\``,
                  }
                )}`
              : t(ctx, 'admin_setting_value_prompt', {
                  setting: t(ctx, def.labelKey),
                  current_value: `\`${sanitizeTelegramInlineCode(current)}\``,
                }),
      }),
      keyboard: kb,
    });
  });

  registerAdminRoute(
    /^adm:cfg:clr:(support_destination|backup_target_chat_id):(adm|bak)$/u,
    async (ctx, match) => {
      if (!ctx.services) return;
      const key = match![1] as SettingKey;
      const section = match![2]!;
      await applyAdminSettingUpdate(ctx.services.translationService, key, '');
      const notice: AdminScreenNotice = {
        tone: 'success',
        text: t(ctx, 'admin_setting_saved_title'),
      };
      if (section === 'bak') await renderBackupScreen(ctx, notice);
      else await renderAdminsAndSupportScreen(ctx, notice);
    }
  );

  registerAdminInputHandler('cfg:setting', async (ctx, text, state) => {
    if (!ctx.services) return { status: 'done' };
    const key = String(state.payload?.key ?? '') as SettingKey;
    const def = getSettingDefinition(key);
    if (!def) return { status: 'done' };
    const graceDays =
      key === 'expired_cleanup_warn_days'
        ? expiredCleanupGraceDays(ctx.services.translationService)
        : undefined;
    const validated = validateAdminSetting(
      key,
      text,
      graceDays !== undefined ? { graceDays } : undefined
    );
    let crossFieldError: string | undefined;
    if (validated !== undefined && (key === 'topup_min_amount' || key === 'topup_max_amount')) {
      const nextNum = Number(validated);
      const curMin = ctx.services.translationService.getSettingNum('topup_min_amount', 10_000);
      const curMax = ctx.services.translationService.getSettingNum('topup_max_amount', 50_000_000);
      if (key === 'topup_min_amount' && nextNum > curMax) {
        crossFieldError =
          resolveContextLocale(ctx) === 'fa'
            ? `حداقل مبلغ شارژ نمی‌تواند از حداکثر فعلی (${localizedNumber(curMax, ctx)} تومان) بیشتر باشد.`
            : `Minimum top-up cannot exceed current maximum (${localizedNumber(curMax, ctx)} Toman).`;
      } else if (key === 'topup_max_amount' && nextNum < curMin) {
        crossFieldError =
          resolveContextLocale(ctx) === 'fa'
            ? `حداکثر مبلغ شارژ نمی‌تواند از حداقل فعلی (${localizedNumber(curMin, ctx)} تومان) کمتر باشد.`
            : `Maximum top-up cannot be less than current minimum (${localizedNumber(curMin, ctx)} Toman).`;
      }
    }
    if (validated === undefined || crossFieldError) {
      const current = ctx.services.translationService.getSetting(key, '—');
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '✏️',
          title: t(ctx, def.labelKey),
          body:
            key === 'naming_prefix'
              ? tm(
                  ctx,
                  'admin_setting_naming_prefix_prompt',
                  { current: sanitizeTelegramInlineCode(current) },
                  ['current']
                )
              : t(ctx, 'admin_setting_value_prompt', {
                  setting: t(ctx, def.labelKey),
                  current_value: `\`${sanitizeTelegramInlineCode(current)}\``,
                }),
          error: crossFieldError ?? settingValidationMessage(ctx, key),
        }),
      };
    }
    const prev = ctx.services.translationService.getSetting(key, '');
    await applyAdminSettingUpdate(ctx.services.translationService, key, validated);
    if (key === 'naming_prefix') {
      try {
        await ctx.services.configService.syncCounters();
      } catch {
        await ctx.services.translationService.updateSetting(key, prev);
        return {
          status: 'done',
          notice: { tone: 'error', text: t(ctx, 'admin_setting_apply_failed') },
        };
      }
    }
    return {
      status: 'done',
      notice: { tone: 'success', text: t(ctx, 'admin_setting_saved_title') },
    };
  });

  // General: toggle default locale
  registerAdminRoute('adm:cfg:gen:locale', async (ctx) => {
    if (!ctx.services) return;
    const cur = ctx.services.translationService.getSetting('default_locale', 'fa');
    await ctx.services.translationService.updateSetting(
      'default_locale',
      cur === 'en' ? 'fa' : 'en'
    );
    await renderGeneralSettingsScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_setting_saved_title'),
    });
  });

  // General: new-user registration control (`open` / `invite_only` / `closed`)
  registerAdminRoute('adm:cfg:reg', async (ctx, _m, notice) =>
    renderRegistrationSettingsScreen(ctx, notice)
  );

  registerAdminRoute(/^adm:cfg:reg:set:(open|invite_only|closed)$/u, async (ctx, match) => {
    if (!ctx.services) return;
    const mode = validateAdminSetting('registration_mode', match![1]!);
    if (!mode) return;
    await applyAdminSettingUpdate(ctx.services.translationService, 'registration_mode', mode);
    await renderRegistrationSettingsScreen(ctx, {
      tone: 'success',
      text: t(ctx, 'admin_registration_mode_updated'),
    });
  });

  // Payment: receipt mode, duplicate policy, named notify admins
}
