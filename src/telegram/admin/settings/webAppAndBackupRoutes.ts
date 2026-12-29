import { InlineKeyboard } from 'grammy';
import { formatWebAppLaunchUrl } from '../../../infra/appBasePath.js';
import {
  checkDomainDns,
  getServerPublicIp,
  normalizeDomainInput,
  verifyDomainSslAndReachability,
} from '../../../domain/services/domainVerification.js';
import { localizedDateTime, localizedNumber, t } from '../../locale.js';
import { escapeTelegramMarkdown, sanitizeTelegramInlineCode } from '../../rendering.js';
import {
  buildAdminPromptScreen,
  buildAdminScreen,
  buildBreadcrumb,
  buildStatusBadge,
  renderScreen,
  type AdminScreenNotice,
} from '../../ui.js';
import type { ConversationContext, MenuContext } from '../../types.js';
import { appendAdminFooterNav, buildAdminConfirmKeyboard, markAdminContext } from '../adminNav.js';
import { registerAdminRoute } from '../adminRouter.js';
import { registerAdminInputHandler, startAdminInput } from '../adminInput.js';
import {
  createDetachedTaskSnapshot,
  deliverDetachedScreen,
  launchDetachedTelegramTask,
} from '../../detachedTasks.js';

async function buildWebAppScreenPayload(
  ctx: ConversationContext,
  notice?: AdminScreenNotice
): Promise<{ text: string; kb: InlineKeyboard }> {
  const ts = ctx.services!.translationService;
  const managedExternally = Boolean(ctx.services!.webAppManagedExternally);
  const enabled = managedExternally
    ? Boolean(ctx.services!.webAppUrl)
    : ts.getSettingBool('webapp_enabled', false) && Boolean(ctx.services!.webAppUrl);
  const webAppUrl = ctx.services!.webAppUrl || ts.getSetting('webapp_url', '').trim();
  const port = ctx.services!.webAppHostPort ?? ctx.services!.webAppPort ?? 3002;
  const isRunning = ctx.services!.isWebAppRunning
    ? ctx.services!.isWebAppRunning()
    : Boolean(ctx.services!.webAppUrl);
  const serverIp = (await getServerPublicIp().catch(() => '')) || '';

  const text = buildAdminScreen({
    emoji: '🌐',
    title: t(ctx, 'admin_webapp_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_menu_settings'),
      t(ctx, 'admin_webapp_title')
    ),
    notice,
    primary: {
      emoji: enabled ? '🟢' : '⚪️',
      label: t(ctx, 'admin_webapp_status_label'),
      value: buildStatusBadge(ctx, enabled ? 'active' : 'inactive'),
      inline: true,
    },
    sections: [
      {
        emoji: '🔌',
        title: t(ctx, 'admin_webapp_connection_title'),
        fields: [
          {
            label: t(ctx, 'admin_webapp_url_label'),
            value: webAppUrl
              ? `\`${sanitizeTelegramInlineCode(webAppUrl)}\``
              : t(ctx, 'admin_setting_not_configured'),
          },
          {
            label: t(ctx, 'admin_webapp_port_label'),
            value: `\`${sanitizeTelegramInlineCode(String(port))}\``,
          },
          {
            label: t(ctx, 'admin_webapp_server_state_label'),
            value: isRunning
              ? t(ctx, 'admin_webapp_server_running')
              : t(ctx, 'admin_webapp_server_stopped'),
          },
          ...(serverIp
            ? [
                {
                  label: t(ctx, 'admin_webapp_server_ip_label'),
                  value: `\`${sanitizeTelegramInlineCode(serverIp)}\``,
                },
              ]
            : []),
        ],
      },
    ],
  });

  const kb = new InlineKeyboard();
  if (enabled && webAppUrl) {
    kb.webApp(t(ctx, 'admin_webapp_preview_button'), formatWebAppLaunchUrl(webAppUrl)).row();
  }
  if (!managedExternally) {
    kb.text(
      enabled ? t(ctx, 'admin_webapp_toggle_disable') : t(ctx, 'admin_webapp_toggle_enable'),
      'adm:cfg:web:tg'
    )
      .row()
      .text(
        webAppUrl ? t(ctx, 'admin_webapp_change_url') : t(ctx, 'admin_webapp_edit_url'),
        'adm:cfg:web:url'
      );
  }
  if (webAppUrl) {
    kb.row().text(t(ctx, 'admin_webapp_verify_dns_button'), 'adm:cfg:web:dns');
  }
  kb.row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg',
    backLabel: t(ctx, 'admin_cfg_back_settings'),
    showHome: true,
  });

  return { text, kb };
}

export async function renderWebAppScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const { text, kb } = await buildWebAppScreenPayload(ctx, notice);
  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

// ── 5. Auto Backup (`adm:cfg:bak`) ───────────────────────────────────────────

function buildBackupScreenPayload(
  ctx: ConversationContext,
  notice?: AdminScreenNotice
): { text: string; kb: InlineKeyboard } {
  const ts = ctx.services!.translationService;
  const enabled = ts.getSettingBool('backup_enabled', false);
  const intervalHours = ts.getSettingNum('backup_interval_hours', 24);
  const targetChatId = ts.getSetting('backup_target_chat_id', '').trim();
  const includeEnv = ts.getSettingBool('backup_include_env', true);
  const lastRunRaw = ts.getSetting('backup_last_run_at', '').trim();
  const lastStatus = ts.getSetting('backup_last_status', '').trim();

  const parsedLastRun = lastRunRaw ? new Date(lastRunRaw) : undefined;
  const formattedLastRun =
    parsedLastRun && !Number.isNaN(parsedLastRun.getTime())
      ? localizedDateTime(parsedLastRun, ctx)
      : '—';

  const statusDisplay =
    lastStatus === 'success'
      ? `✅ ${t(ctx, 'admin_setting_saved_title')}`
      : lastStatus.startsWith('error:')
        ? `⚠️ ${escapeTelegramMarkdown(lastStatus.slice(6).trim())}`
        : lastStatus
          ? escapeTelegramMarkdown(lastStatus)
          : '—';

  const text = buildAdminScreen({
    emoji: '💾',
    title: t(ctx, 'admin_backup_title'),
    breadcrumb: buildBreadcrumb(
      t(ctx, 'admin_home_title'),
      t(ctx, 'admin_menu_settings'),
      t(ctx, 'admin_backup_title')
    ),
    notice,
    primary: {
      emoji: enabled ? '🟢' : '⚪️',
      label: t(ctx, 'admin_setting_backup_enabled'),
      value: buildStatusBadge(ctx, enabled ? 'active' : 'inactive'),
      inline: true,
    },
    sections: [
      {
        fields: [
          {
            label: t(ctx, 'admin_setting_backup_interval_hours'),
            value: `${localizedNumber(intervalHours, ctx)} ${t(ctx, 'hours_unit')}`,
          },
          {
            label: t(ctx, 'admin_setting_backup_target_chat_id'),
            value: targetChatId
              ? `\`${sanitizeTelegramInlineCode(targetChatId)}\``
              : t(ctx, 'admin_setting_not_configured'),
          },
          {
            label: t(ctx, 'admin_setting_backup_include_env'),
            value: buildStatusBadge(ctx, includeEnv ? 'active' : 'inactive'),
          },
          { label: t(ctx, 'admin_setting_backup_last_run'), value: formattedLastRun },
          { label: t(ctx, 'admin_setting_backup_last_status'), value: statusDisplay },
        ],
      },
    ],
  });

  const kb = new InlineKeyboard()
    .text(
      `${t(ctx, 'admin_setting_backup_enabled')}: ${enabled ? '🟢' : '⚪'}`,
      'adm:cfg:tg:backup_enabled:bak'
    )
    .row()
    .text(t(ctx, 'admin_setting_backup_interval_hours'), 'adm:cfg:ed:backup_interval_hours:bak')
    .text(t(ctx, 'admin_setting_backup_target_chat_id'), 'adm:cfg:ed:backup_target_chat_id:bak')
    .row()
    .text(
      `${t(ctx, 'admin_setting_backup_include_env')}: ${includeEnv ? '🟢' : '⚪'}`,
      'adm:cfg:tg:backup_include_env:bak'
    )
    .row()
    .text(t(ctx, 'admin_backup_send_now_button'), 'adm:cfg:bak:send')
    .row();
  appendAdminFooterNav(kb, ctx, {
    backCallback: 'adm:cfg',
    backLabel: t(ctx, 'admin_cfg_back_settings'),
    showHome: true,
  });

  return { text, kb };
}

export async function renderBackupScreen(
  ctx: MenuContext,
  notice?: AdminScreenNotice
): Promise<void> {
  if (!ctx.services) return;
  markAdminContext(ctx);
  const { text, kb } = buildBackupScreenPayload(ctx, notice);
  await renderScreen(ctx, text, { parse_mode: 'Markdown', reply_markup: kb });
}

// ── 6. Admins & Support (`adm:cfg:adm`) ──────────────────────────────────────

export function registerWebAppAndBackupRoutes(): void {
  registerAdminRoute('adm:cfg:web:tg', async (ctx) => {
    if (!ctx.services) return;
    if (ctx.services.webAppManagedExternally) {
      await renderWebAppScreen(ctx, {
        tone: 'info',
        text: escapeTelegramMarkdown(
          'Mini App domain is managed by Rebecca External App configuration (WEBAPP_URL).'
        ),
      });
      return;
    }
    const ts = ctx.services.translationService;
    const enabled = ts.getSettingBool('webapp_enabled', false) && Boolean(ctx.services.webAppUrl);
    const webAppUrl = ctx.services.webAppUrl || ts.getSetting('webapp_url', '').trim();
    if (enabled) {
      await ctx.services.disableWebApp?.();
      await renderWebAppScreen(ctx, {
        tone: 'info',
        text: t(ctx, 'admin_webapp_disabled_success'),
      });
      return;
    }
    if (!webAppUrl) {
      const port = ctx.services.webAppHostPort ?? ctx.services.webAppPort ?? 3002;
      const ip = sanitizeTelegramInlineCode(
        (await getServerPublicIp().catch(() => '')) || 'SERVER_IP'
      );
      await startAdminInput(ctx, {
        kind: 'cfg:webapp_url',
        returnRoute: 'adm:cfg:web',
        promptText: buildAdminPromptScreen({
          emoji: '🌐',
          title: t(ctx, 'admin_webapp_prompt_title'),
          body: t(ctx, 'admin_webapp_prompt_url', { port, serverIp: ip }),
        }),
      });
      return;
    }
    const services = ctx.services;
    const api = ctx.api;
    const snapshot = createDetachedTaskSnapshot(ctx);
    const { chatId, messageId, expectedRevision, renderCtx } = snapshot;
    const started = launchDetachedTelegramTask('adm:cfg:web:enable', async () => {
      const res = await services.enableWebApp?.(webAppUrl);
      const notice: AdminScreenNotice = !res?.success
        ? {
            tone: 'error',
            text: escapeTelegramMarkdown(res?.error || t(renderCtx, 'operation_failed')),
          }
        : {
            tone: 'success',
            text: res.sslActive
              ? t(renderCtx, 'admin_webapp_enabled_success', {
                  url: sanitizeTelegramInlineCode(res.normalizedUrl || webAppUrl),
                })
              : t(renderCtx, 'admin_webapp_enabled_pending_ssl', {
                  url: sanitizeTelegramInlineCode(res.normalizedUrl || webAppUrl),
                }),
          };
      const screen = await buildWebAppScreenPayload(renderCtx, notice);
      await deliverDetachedScreen(api, chatId, messageId, screen.text, screen.kb, {
        expectedRevision,
      });
    });
    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') }).catch(() => {});
    if (!started) return;
  });

  registerAdminRoute('adm:cfg:web:url', async (ctx) => {
    if (!ctx.services) return;
    if (ctx.services.webAppManagedExternally) {
      await renderWebAppScreen(ctx, {
        tone: 'info',
        text: escapeTelegramMarkdown(
          'Mini App domain is managed by Rebecca External App configuration (WEBAPP_URL).'
        ),
      });
      return;
    }
    const port = ctx.services.webAppHostPort ?? ctx.services.webAppPort ?? 3002;
    const ip = sanitizeTelegramInlineCode(
      (await getServerPublicIp().catch(() => '')) || 'SERVER_IP'
    );
    await startAdminInput(ctx, {
      kind: 'cfg:webapp_url',
      returnRoute: 'adm:cfg:web',
      promptText: buildAdminPromptScreen({
        emoji: '🌐',
        title: t(ctx, 'admin_webapp_prompt_title'),
        body: t(ctx, 'admin_webapp_prompt_url', { port, serverIp: ip }),
      }),
    });
  });

  registerAdminInputHandler('cfg:webapp_url', async (ctx, rawText) => {
    if (!ctx.services) return { status: 'done' };
    const normalized = normalizeDomainInput(rawText.trim(), { preserveBasePath: true });
    if (!normalized.valid) {
      const port = ctx.services.webAppHostPort ?? ctx.services.webAppPort ?? 3002;
      const ip = sanitizeTelegramInlineCode(
        (await getServerPublicIp().catch(() => '')) || 'SERVER_IP'
      );
      return {
        status: 'retry',
        promptText: buildAdminPromptScreen({
          emoji: '🌐',
          title: t(ctx, 'admin_webapp_invalid_url_title'),
          body: t(ctx, 'admin_webapp_prompt_url', { port, serverIp: ip }),
          error: t(ctx, 'admin_webapp_invalid_url'),
        }),
      };
    }
    const serverIp = (await getServerPublicIp().catch(() => '')) || '';
    const dnsResult = await checkDomainDns(normalized.hostname, serverIp);
    if (dnsResult.resolved && !dnsResult.matchesServer && serverIp) {
      if (ctx.session) {
        ctx.session.adminDraft = { kind: 'webapp_url', url: normalized.url };
      }
      await renderScreen(
        ctx,
        buildAdminScreen({
          emoji: '⚠️',
          title: t(ctx, 'admin_webapp_dns_warning_title'),
          footer: t(ctx, 'admin_webapp_dns_mismatch_warning', {
            domain: sanitizeTelegramInlineCode(normalized.hostname),
            resolvedIp: sanitizeTelegramInlineCode(dnsResult.ips.join(', ') || 'N/A'),
            serverIp: sanitizeTelegramInlineCode(serverIp),
          }),
        }),
        {
          parse_mode: 'Markdown',
          reply_markup: buildAdminConfirmKeyboard(ctx, {
            confirmCallback: 'adm:cfg:web:proceed',
            cancelCallback: 'adm:cfg:web',
            confirmLabel: t(ctx, 'admin_webapp_dns_btn_proceed'),
            cancelLabel: t(ctx, 'admin_webapp_dns_btn_cancel'),
          }),
        }
      );
      return { status: 'handled' };
    }
    const res = await ctx.services.enableWebApp?.(normalized.url);
    if (!res?.success) {
      return {
        status: 'done',
        redirectRoute: 'adm:cfg:web',
        notice: {
          tone: 'error',
          text: escapeTelegramMarkdown(res?.error || t(ctx, 'operation_failed')),
        },
      };
    }
    const safeUrl = sanitizeTelegramInlineCode(res.normalizedUrl || normalized.url);
    return {
      status: 'done',
      redirectRoute: 'adm:cfg:web',
      notice: {
        tone: 'success',
        text: res.sslActive
          ? t(ctx, 'admin_webapp_enabled_success', { url: safeUrl })
          : t(ctx, 'admin_webapp_enabled_pending_ssl', { url: safeUrl }),
      },
    };
  });

  registerAdminRoute('adm:cfg:web:proceed', async (ctx) => {
    if (!ctx.services) return;
    const url = String(ctx.session?.adminDraft?.url ?? '');
    if (ctx.session) delete ctx.session.adminDraft;
    if (!url) {
      await renderWebAppScreen(ctx);
      return;
    }
    const services = ctx.services;
    const api = ctx.api;
    const snapshot = createDetachedTaskSnapshot(ctx);
    const { chatId, messageId, expectedRevision, renderCtx } = snapshot;
    launchDetachedTelegramTask('adm:cfg:web:enable', async () => {
      const res = await services.enableWebApp?.(url);
      const notice: AdminScreenNotice = !res?.success
        ? {
            tone: 'error',
            text: escapeTelegramMarkdown(res?.error || t(renderCtx, 'operation_failed')),
          }
        : {
            tone: 'success',
            text: res.sslActive
              ? t(renderCtx, 'admin_webapp_enabled_success', {
                  url: sanitizeTelegramInlineCode(res.normalizedUrl || url),
                })
              : t(renderCtx, 'admin_webapp_enabled_pending_ssl', {
                  url: sanitizeTelegramInlineCode(res.normalizedUrl || url),
                }),
          };
      const screen = await buildWebAppScreenPayload(renderCtx, notice);
      await deliverDetachedScreen(api, chatId, messageId, screen.text, screen.kb, {
        expectedRevision,
      });
    });
    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') }).catch(() => {});
  });

  // Dedicated DNS/SSL Diagnostics screen (NEVER overwritten!)
  registerAdminRoute('adm:cfg:web:dns', async (ctx) => {
    if (!ctx.services) return;
    markAdminContext(ctx);
    const webAppUrl =
      ctx.services.webAppUrl || ctx.services.translationService.getSetting('webapp_url', '').trim();
    const normalized = normalizeDomainInput(webAppUrl, { preserveBasePath: true });
    if (!normalized.valid) {
      await renderWebAppScreen(ctx, { tone: 'error', text: t(ctx, 'admin_webapp_invalid_url') });
      return;
    }
    const api = ctx.api;
    const snapshot = createDetachedTaskSnapshot(ctx);
    const { chatId, messageId, expectedRevision, renderCtx } = snapshot;
    await ctx.answerCallbackQuery({ text: t(ctx, 'operation_in_progress') }).catch(() => {});
    launchDetachedTelegramTask('adm:cfg:web:dns', async () => {
      const serverIp = (await getServerPublicIp().catch(() => '')) || '';
      const [dnsResult, sslProbe] = await Promise.all([
        checkDomainDns(normalized.hostname, serverIp),
        verifyDomainSslAndReachability(normalized.url, 6000),
      ]);
      const dnsStatus = !dnsResult.resolved
        ? t(renderCtx, 'admin_webapp_dns_unresolved')
        : dnsResult.matchesServer || !serverIp
          ? t(renderCtx, 'admin_webapp_dns_match_ok')
          : t(renderCtx, 'admin_webapp_dns_match_mismatch');

      const text = buildAdminScreen({
        emoji: sslProbe.ok ? '✅' : '⚠️',
        title: t(renderCtx, 'admin_webapp_dns_check_title'),
        breadcrumb: buildBreadcrumb(
          t(renderCtx, 'admin_menu_settings'),
          t(renderCtx, 'admin_webapp_title'),
          t(renderCtx, 'admin_webapp_dns_check_title')
        ),
        sections: [
          {
            fields: [
              {
                label: t(renderCtx, 'admin_webapp_url_label'),
                value: `\`${sanitizeTelegramInlineCode(normalized.url)}\``,
              },
              { label: t(renderCtx, 'admin_webapp_dns_status_label'), value: dnsStatus },
              ...(dnsResult.ips.length > 0
                ? [
                    {
                      label: t(renderCtx, 'admin_webapp_dns_ips_label'),
                      value: `\`${sanitizeTelegramInlineCode(dnsResult.ips.join(', '))}\``,
                    },
                  ]
                : []),
              ...(serverIp
                ? [
                    {
                      label: t(renderCtx, 'admin_webapp_server_ip_label'),
                      value: `\`${sanitizeTelegramInlineCode(serverIp)}\``,
                    },
                  ]
                : []),
              {
                label: t(renderCtx, 'admin_webapp_ssl_status_label'),
                value: sslProbe.ok
                  ? t(renderCtx, 'admin_webapp_ssl_reachable')
                  : t(renderCtx, 'admin_webapp_ssl_unreachable'),
              },
              ...(!sslProbe.ok && sslProbe.error
                ? [
                    {
                      label: t(renderCtx, 'admin_webapp_ssl_error_note'),
                      value: escapeTelegramMarkdown(sslProbe.error),
                    },
                  ]
                : []),
            ],
          },
        ],
      });
      const kb = new InlineKeyboard()
        .text(t(renderCtx, 'admin_broadcast_refresh_button'), 'adm:cfg:web:dns')
        .row();
      appendAdminFooterNav(kb, renderCtx, {
        backCallback: 'adm:cfg:web',
        backLabel: `‹ ${t(renderCtx, 'admin_webapp_title')}`,
        showHome: true,
      });
      await deliverDetachedScreen(api, chatId, messageId, text, kb, { expectedRevision });
    });
  });

  // ── Backup send now (`adm:cfg:bak:send`) ──
  registerAdminRoute('adm:cfg:bak:send', async (ctx) => {
    if (!ctx.services) return;
    const configuredChatId = ctx.services.translationService
      .getSetting('backup_target_chat_id', '')
      .trim();
    const fallbackTarget = ctx.services.reportGroupService?.getBackupTarget?.() ?? null;
    const targetChatId = configuredChatId || fallbackTarget?.chatId || '';
    const messageThreadId = !configuredChatId ? fallbackTarget?.messageThreadId : undefined;
    if (!targetChatId) {
      await renderBackupScreen(ctx, {
        tone: 'warning',
        text: t(ctx, 'admin_setting_not_configured'),
      });
      return;
    }
    const services = ctx.services;
    const api = ctx.api;
    const snapshot = createDetachedTaskSnapshot(ctx);
    const { chatId, messageId, locale, expectedRevision, renderCtx } = snapshot;
    const started = launchDetachedTelegramTask('adm:cfg:bak:send', async () => {
      const result = await services.backupService.sendBackupToChat(api, targetChatId, {
        label: 'manual_backup',
        locale,
        ...(messageThreadId ? { messageThreadId } : {}),
      });
      if (services.reportGroupService?.notifyBackupSummary) {
        void services.reportGroupService
          .notifyBackupSummary({
            success: Boolean(result.success),
            ...(result.fileName ? { fileName: result.fileName } : {}),
            ...(result.sizeBytes ? { sizeBytes: result.sizeBytes } : {}),
            ...(result.error ? { error: result.error } : {}),
          })
          .catch(() => {});
      }
      const screen = buildBackupScreenPayload(renderCtx, {
        tone: result.success ? 'success' : 'error',
        text: result.success
          ? t(renderCtx, 'admin_backup_send_success')
          : t(renderCtx, 'admin_backup_send_failed', {
              error: escapeTelegramMarkdown(result.error ?? 'Unknown error'),
            }),
      });
      await deliverDetachedScreen(api, chatId, messageId, screen.text, screen.kb, {
        expectedRevision,
      });
    });
    await ctx
      .answerCallbackQuery({
        text: started ? t(ctx, 'admin_backup_sending_notice') : t(ctx, 'operation_in_progress'),
      })
      .catch(() => {
        // ignore already-answered callback
      });
  });

  // ── Bank Cards Stateless Routes (`adm:bc:*`) ──
}
