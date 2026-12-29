import type { PanelCompatibilityWarning } from '../../../domain/services/PanelLimitsDiagnostics.js';
import type { RebeccaPanelTelemetrySnapshot } from '../../../domain/services/RebeccaPanelRegistry.js';
import type { RebeccaAdminLimitsSnapshot } from '../../../domain/services/RebeccaService.js';
import type { SupportedLocale } from '../../../domain/services/TranslationService.js';
import {
  buildRichHtmlScreen,
  renderSleekProgressBar,
  type RichHtmlSection,
} from '../../designSystem.js';
import {
  bidiAuto,
  bidiLtr,
  bidiRtl,
  joinRtlSegments,
  localizedDateTimeForLocale,
  localizedNumberForLocale,
} from '../../locale.js';
import { escapeTelegramHtml } from '../../richHtml.js';

const TELEGRAM_HTML_BUDGET = 3950;

export interface PanelLimitsRenderParams {
  panelName: string;
  breadcrumb?: string;
  locale: SupportedLocale;
  limits: RebeccaAdminLimitsSnapshot;
  telemetry?: RebeccaPanelTelemetrySnapshot | null;
  warnings?: readonly PanelCompatibilityWarning[];
}

function fmtNum(value: number, locale: SupportedLocale): string {
  return localizedNumberForLocale(Math.round(value), locale);
}

function fmtDec(value: number, locale: SupportedLocale, maxFractionDigits = 1): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Number(value.toFixed(maxFractionDigits));
  return localizedNumberForLocale(rounded, locale);
}

function fmtPercent(value: number, locale: SupportedLocale, maxFractionDigits = 0): string {
  const num =
    maxFractionDigits > 0 ? fmtDec(value, locale, maxFractionDigits) : fmtNum(value, locale);
  return locale === 'fa' ? `${num}٪` : `${num}%`;
}

/**
 * Matches WebApp `formatBytes` (`webapp/src/shared/lib/formatters.ts`) so
 * traffic sizes and live bandwidth read identically across WebApp and Telegram.
 */
export function formatPanelBytes(
  bytes: number | null | undefined,
  locale: SupportedLocale
): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  const safe = Math.max(0, bytes);
  if (safe === 0) return locale === 'fa' ? '۰ بایت' : '0 B';
  const tb = safe / 1024 ** 4;
  if (tb >= 1) {
    const val = fmtDec(tb, locale, 2);
    return locale === 'fa' ? `${val} ترابایت` : `${val} TB`;
  }
  const gb = safe / 1024 ** 3;
  if (gb >= 1) {
    const val = fmtDec(gb, locale, 1);
    return locale === 'fa' ? `${val} گیگابایت` : `${val} GB`;
  }
  const mb = safe / 1024 ** 2;
  if (mb >= 1) {
    const val = fmtDec(mb, locale, 1);
    return locale === 'fa' ? `${val} مگابایت` : `${val} MB`;
  }
  const kb = safe / 1024;
  if (kb >= 1) {
    const val = fmtNum(kb, locale);
    return locale === 'fa' ? `${val} کیلوبایت` : `${val} KB`;
  }
  const val = fmtNum(safe, locale);
  return locale === 'fa' ? `${val} بایت` : `${val} B`;
}

export function localizePanelRole(role: string, locale: SupportedLocale): string {
  const r = role.trim().toLowerCase();
  const isFa = locale === 'fa';
  if (r === 'full_access' || r === 'sudo' || r === 'owner' || r === 'superadmin') {
    return isFa ? 'دسترسی کامل' : 'Full Access';
  }
  if (r === 'reseller' || r === 'standard' || r === 'limited') {
    return isFa ? 'فروشنده' : 'Reseller';
  }
  if (r === 'readonly' || r === 'viewer') {
    return isFa ? 'فقط مشاهده' : 'Read Only';
  }
  return role;
}

export function localizePanelAdminStatus(
  status: string,
  locale: SupportedLocale
): { emoji: string; label: string } {
  const s = status.trim().toLowerCase();
  const isFa = locale === 'fa';
  if (s === 'active') return { emoji: '🟢', label: isFa ? 'فعال' : 'Active' };
  if (s === 'disabled') return { emoji: '🔴', label: isFa ? 'غیرفعال' : 'Disabled' };
  if (s === 'expired') return { emoji: '🔴', label: isFa ? 'منقضی' : 'Expired' };
  if (s === 'limited') return { emoji: '🟡', label: isFa ? 'محدودشده' : 'Limited' };
  return { emoji: '⚪', label: status };
}

export function localizePanelTrafficBasis(
  basis: string | null | undefined,
  locale: SupportedLocale
): string | null {
  if (!basis) return null;
  const b = basis.trim().toLowerCase();
  const isFa = locale === 'fa';
  if (b === 'used_traffic') return isFa ? 'ترافیک مصرفی' : 'Used Traffic';
  if (b === 'created_traffic') return isFa ? 'حجم تخصیصی' : 'Allocated Traffic';
  return basis;
}

export function localizePanelWarningReason(reason: string, locale: SupportedLocale): string {
  const isFa = locale === 'fa';
  if (reason === 'legacy_password_auth') {
    return isFa
      ? 'این پنل با نام کاربری و رمز عبور متصل است؛ توصیه می‌شود به کلید API ربکا (پشتیبانی 2FA و پایداری بیشتر) مهاجرت کنید.'
      : 'This panel uses legacy password authentication; switch to a Rebecca API key for 2FA compatibility and stability.';
  }
  if (reason.startsWith('service_broken:')) {
    const rawId = reason.split(':')[1] ?? '';
    const sid = Number(rawId);
    const idText = Number.isFinite(sid) ? fmtNum(sid, locale) : rawId;
    return isFa
      ? `سرویس ${bidiLtr(`#${idText}`)} روی پنل ربکا معیوب گزارش شده است.`
      : `Service #${idText} is reported as broken on Rebecca.`;
  }
  if (reason.startsWith('service_no_hosts:')) {
    const rawId = reason.split(':')[1] ?? '';
    const sid = Number(rawId);
    const idText = Number.isFinite(sid) ? fmtNum(sid, locale) : rawId;
    return isFa
      ? `سرویس ${bidiLtr(`#${idText}`)} هیچ هاست فعالی ندارد؛ ساخت اشتراک با خطا یا لینک خالی مواجه می‌شود.`
      : `Service #${idText} has no hosts configured on Rebecca.`;
  }
  if (reason.startsWith('service_not_allowed:')) {
    const rawId = reason.split(':')[1] ?? '';
    const sid = Number(rawId);
    const idText = Number.isFinite(sid) ? fmtNum(sid, locale) : rawId;
    return isFa
      ? `سرویس ${bidiLtr(`#${idText}`)} در لیست سرویس‌های مجاز این ادمین نیست.`
      : `Service #${idText} is not in this admin's allowed services.`;
  }
  if (reason.startsWith('exceeds_max_per_user_gb:')) {
    const rawGb = reason.split(':')[1] ?? '';
    const gb = Number(rawGb);
    const gbText = Number.isFinite(gb) ? fmtDec(gb, locale, 1) : rawGb;
    return isFa
      ? `حجم بسته از سقف مجاز هر کاربر (${gbText} گیگابایت) بیشتر است.`
      : `Package exceeds max traffic per user (${gbText} GB).`;
  }
  if (reason.startsWith('below_min_per_user_gb:')) {
    const rawGb = reason.split(':')[1] ?? '';
    const gb = Number(rawGb);
    const gbText = Number.isFinite(gb) ? fmtDec(gb, locale, 1) : rawGb;
    return isFa
      ? `حجم بسته از حداقل مجاز هر کاربر (${gbText} گیگابایت) کمتر است.`
      : `Package is below min traffic per user (${gbText} GB).`;
  }
  if (reason === 'unlimited_data_not_allowed') {
    return isFa
      ? 'این ادمین اجازه ساخت سرویس با حجم نامحدود را ندارد.'
      : 'This admin is not allowed to create unlimited-data configs.';
  }
  if (reason === 'on_hold_not_allowed') {
    return isFa
      ? 'این ادمین اجازه ساخت سرویس «شروع با اولین اتصال» را ندارد.'
      : 'This admin is not allowed to create On-Hold configs.';
  }
  if (reason === 'create_not_allowed') {
    return isFa
      ? 'دسترسی ساخت کاربر برای این ادمین پنل غیرفعال است.'
      : 'User creation permission is disabled for this panel admin.';
  }
  if (reason === 'admin_expired') {
    return isFa ? 'اکانت ادمین این پنل منقضی شده است.' : 'This panel admin account has expired.';
  }
  if (reason.startsWith('admin_status:')) {
    const st = localizePanelAdminStatus(reason.split(':')[1] ?? '', locale).label;
    return isFa ? `وضعیت اکانت ادمین پنل «${st}» است.` : `Panel admin status is "${st}".`;
  }
  return reason;
}

function buildPermissionLines(
  limits: RebeccaAdminLimitsSnapshot,
  locale: SupportedLocale
): string[] {
  const perms = limits.userPermissions;
  if (!perms) return [];
  const isFa = locale === 'fa';
  const items: Array<{ label: string; allowed: boolean }> = [
    { label: isFa ? 'ساخت کاربر' : 'Create User', allowed: perms.create },
    { label: isFa ? 'حذف کاربر' : 'Delete User', allowed: perms.delete },
    {
      label: isFa ? 'شروع با اولین اتصال' : 'On-Hold Activation',
      allowed: perms.create_on_hold,
    },
    {
      label:
        perms.manage_ip_limit && perms.max_ip_limit_per_user
          ? isFa
            ? `محدودیت IP (حداکثر ${fmtNum(perms.max_ip_limit_per_user, locale)})`
            : `IP Limit (max ${fmtNum(perms.max_ip_limit_per_user, locale)})`
          : isFa
            ? 'محدودیت IP'
            : 'IP Limit',
      allowed: perms.manage_ip_limit,
    },
    { label: isFa ? 'ریست ترافیک' : 'Reset Usage', allowed: perms.reset_usage },
    { label: isFa ? 'تغییر لینک اشتراک' : 'Revoke Link', allowed: perms.revoke },
    { label: isFa ? 'حجم نامحدود' : 'Unlimited Data', allowed: perms.allow_unlimited_data },
    { label: isFa ? 'زمان نامحدود' : 'Unlimited Expiry', allowed: perms.allow_unlimited_expire },
    ...(perms.manage_speed_limit !== undefined
      ? [
          {
            label:
              perms.manage_speed_limit && perms.max_speed_limit_per_user
                ? isFa
                  ? `محدودیت سرعت (تا ${bidiLtr(`${fmtNum(perms.max_speed_limit_per_user, locale)} Kbps`)})`
                  : `Speed Limit (max ${fmtNum(perms.max_speed_limit_per_user, locale)} Kbps)`
                : isFa
                  ? 'محدودیت سرعت'
                  : 'Speed Limit',
            allowed: perms.manage_speed_limit,
          },
        ]
      : []),
    ...(perms.periodic_usage_reset !== undefined
      ? [
          {
            label: isFa ? 'ریست دوره‌ای ترافیک' : 'Periodic Traffic Reset',
            allowed: perms.periodic_usage_reset,
          },
        ]
      : []),
    ...(perms.allow_next_plan !== undefined
      ? [
          {
            label: isFa ? 'پلن بعدی (Next Plan)' : 'Next Plan Queue',
            allowed: perms.allow_next_plan,
          },
        ]
      : []),
    ...(perms.allow_custom_key !== undefined
      ? [
          {
            label: isFa ? 'کلید اشتراک دلخواه' : 'Custom Credential Key',
            allowed: perms.allow_custom_key,
          },
        ]
      : []),
  ];

  const lines = items.map(
    (item) => `${item.allowed ? '✅' : '❌'} ${escapeTelegramHtml(item.label)}`
  );

  if (perms.min_data_limit_per_user && perms.min_data_limit_per_user > 0) {
    lines.push(
      `• <b>${isFa ? 'حداقل حجم هر کاربر' : 'Min/user'}:</b> ${escapeTelegramHtml(formatPanelBytes(perms.min_data_limit_per_user, locale))}`
    );
  }
  if (perms.max_data_limit_per_user && perms.max_data_limit_per_user > 0) {
    lines.push(
      `• <b>${isFa ? 'حداکثر حجم هر کاربر' : 'Max/user'}:</b> ${escapeTelegramHtml(formatPanelBytes(perms.max_data_limit_per_user, locale))}`
    );
  }

  return lines;
}

function buildSectionsWithCaps(
  params: PanelLimitsRenderParams,
  caps: { maxWarnings: number; maxNodes: number; maxServices: number; includePermissions: boolean }
): RichHtmlSection[] {
  const { limits, telemetry, locale } = params;
  const warnings = params.warnings ?? [];
  const isFa = locale === 'fa';
  const ofSep = isFa ? ' از ' : ' / ';
  const unlimitedText = isFa ? '∞ نامحدود' : '∞ Unlimited';

  const roleLabel = localizePanelRole(limits.role, locale);
  const statusMeta = localizePanelAdminStatus(limits.status, locale);
  const basisLabel = localizePanelTrafficBasis(limits.trafficBasis, locale);

  const hasDataLimit = limits.dataLimit !== null && limits.dataLimit > 0;
  const trafficSummary = `${formatPanelBytes(limits.usedTraffic, locale)}${ofSep}${
    hasDataLimit ? formatPanelBytes(limits.dataLimit, locale) : unlimitedText
  }`;
  const trafficDetails: string[] = [escapeTelegramHtml(trafficSummary)];
  if (hasDataLimit && limits.dataLimit) {
    const bar = renderSleekProgressBar(limits.usedTraffic, limits.dataLimit, {
      barLength: 8,
      locale,
    });
    if (bar) trafficDetails.push(escapeTelegramHtml(bar));
    if (limits.remainingData !== null) {
      trafficDetails.push(
        `${isFa ? 'باقی‌مانده' : 'Remaining'}: <b>${escapeTelegramHtml(formatPanelBytes(limits.remainingData, locale))}</b>`
      );
    }
  }

  const hasUsersLimit = limits.usersLimit !== null && limits.usersLimit > 0;
  const usersUnit = isFa ? ' کاربر' : ' users';
  const usersSummary = `${fmtNum(limits.currentUsersCount, locale)}${ofSep}${
    limits.usersLimit !== null ? `${fmtNum(limits.usersLimit, locale)}${usersUnit}` : unlimitedText
  }`;
  const usersDetails: string[] = [escapeTelegramHtml(usersSummary)];
  if (hasUsersLimit && limits.usersLimit) {
    const bar = renderSleekProgressBar(limits.currentUsersCount, limits.usersLimit, {
      barLength: 8,
      locale,
    });
    if (bar) usersDetails.push(escapeTelegramHtml(bar));
    if (limits.remainingUsers !== null) {
      usersDetails.push(
        `${isFa ? 'ظرفیت باقی‌مانده' : 'Remaining slots'}: <b>${escapeTelegramHtml(fmtNum(limits.remainingUsers, locale))}</b>`
      );
    }
  }

  const identityFields: NonNullable<RichHtmlSection['fields']> = [
    {
      label: isFa ? 'ادمین پنل' : 'Admin',
      value: isFa
        ? joinRtlSegments([
            bidiLtr(`<code>${escapeTelegramHtml(limits.username)}</code>`),
            escapeTelegramHtml(roleLabel),
          ])
        : `<code>${escapeTelegramHtml(limits.username)}</code> · ${escapeTelegramHtml(roleLabel)}`,
      rawHtmlValue: true,
    },
    {
      label: isFa ? 'وضعیت' : 'Status',
      value: `${statusMeta.emoji} ${statusMeta.label}`,
    },
  ];

  if (limits.expire && limits.expire > 0) {
    identityFields.push({
      label: isFa ? 'انقضا' : 'Expires',
      value: localizedDateTimeForLocale(new Date(limits.expire * 1000), locale),
    });
  }

  if (basisLabel) {
    identityFields.push({
      label: isFa ? 'مبنای محاسبه' : 'Basis',
      value: basisLabel,
    });
  }

  identityFields.push(
    {
      label: isFa ? 'سقف ترافیک ادمین' : 'Traffic Quota',
      value: trafficDetails.join('\n  '),
      rawHtmlValue: true,
    },
    {
      label: isFa ? 'سقف کاربران' : 'Users Quota',
      value: usersDetails.join('\n  '),
      rawHtmlValue: true,
    }
  );

  const sections: RichHtmlSection[] = [{ fields: identityFields }];

  // Compatibility warnings (identical rules & localized copy as WebApp PanelLimitsModal)
  if (warnings.length > 0) {
    const visibleWarnings = warnings.slice(0, caps.maxWarnings);
    const hiddenWarnings = warnings.length - visibleWarnings.length;
    const warnLines = visibleWarnings.map((w) => {
      const safePkgName = escapeTelegramHtml(w.packageName);
      const safeReason = escapeTelegramHtml(localizePanelWarningReason(w.reason, locale));
      return isFa
        ? `• <b>${bidiAuto(safePkgName)}:</b>\u200f ${safeReason}`
        : `• <b>${safePkgName}:</b> ${safeReason}`;
    });
    if (hiddenWarnings > 0) {
      warnLines.push(
        `<i>${escapeTelegramHtml(
          isFa
            ? `+ ${fmtNum(hiddenWarnings, locale)} هشدار دیگر`
            : `+ ${fmtNum(hiddenWarnings, locale)} more warnings`
        )}</i>`
      );
    }
    sections.push({
      emoji: '⚠️',
      title: isFa
        ? `هشدار ناسازگاری با محدودیت پنل (${fmtNum(warnings.length, locale)} مورد)`
        : `Panel Compatibility Warnings (${fmtNum(warnings.length, locale)})`,
      expandable: warnings.length > 3,
      bodyHtml: warnLines.join('\n'),
    });
  }

  // Live System & Node Telemetry (matches WebApp PanelLimitsModal)
  if (
    telemetry &&
    (telemetry.system || telemetry.nodes.length > 0 || telemetry.accountNodes.length > 0)
  ) {
    const sys = telemetry.system;
    if (sys) {
      const xrayDot = sys.xray_running ? '🟢' : '🔴';
      const xrayText = sys.xray_version || (sys.xray_running ? 'OK' : 'DOWN');
      const speedText = formatPanelBytes(sys.total_outgoing_bandwidth_speed, locale);
      const liveSpeedValue = isFa ? `↓ ${bidiRtl(`${speedText} بر ثانیه`)}` : `↓ ${speedText}/s`;
      const ramValue = sys.memory ? fmtPercent(sys.memory.percent, locale, 1) : '—';
      const cpuPart = `CPU ${fmtPercent(sys.cpu_usage, locale, 1)}`;
      const ramPart = `RAM ${ramValue}`;
      const sysFields: NonNullable<RichHtmlSection['fields']> = [];
      if (sys.version) {
        const versionCode = `<code>${escapeTelegramHtml(sys.version)}</code>`;
        sysFields.push({
          label: isFa ? 'نسخه پنل' : 'Panel Version',
          value: isFa ? bidiLtr(versionCode) : versionCode,
          rawHtmlValue: true,
        });
      }
      const xrayCode = `<code>Xray ${escapeTelegramHtml(xrayText)}</code>`;
      sysFields.push(
        {
          label: isFa ? 'هسته Xray' : 'Xray Core',
          value: isFa ? `${xrayDot}\u200f ${bidiLtr(xrayCode)}` : `${xrayDot} ${xrayCode}`,
          rawHtmlValue: true,
        },
        {
          label: isFa ? 'کاربران آنلاین' : 'Online Users',
          value: `${fmtNum(sys.online_users, locale)}${ofSep}${fmtNum(sys.total_user, locale)}`,
        },
        {
          label: isFa ? 'منابع سرور' : 'CPU / RAM',
          value: isFa
            ? joinRtlSegments([bidiLtr(cpuPart), bidiLtr(ramPart)])
            : `${cpuPart} · ${ramPart}`,
        },
        {
          label: isFa ? 'پهنای باند زنده' : 'Live Speed',
          value: liveSpeedValue,
        }
      );

      sections.push({
        emoji: '📡',
        title: isFa ? 'تله‌متری زنده سرور و نودها' : 'Live System & Node Telemetry',
        fields: sysFields,
      });
    }

    if (telemetry.nodes.length > 0) {
      const visibleNodes = telemetry.nodes.slice(0, caps.maxNodes);
      const hiddenNodes = telemetry.nodes.length - visibleNodes.length;
      const nodeLines = visibleNodes.map((node) => {
        const statusLower = node.status.toLowerCase();
        const ok = statusLower === 'connected' || statusLower === 'online';
        const dot = ok ? '🟢' : '🔴';
        const hasHostMetrics = node.cpu_usage_percent > 0 || node.memory_usage_percent > 0;
        const totalTraffic = node.uplink + node.downlink;
        const safeName = escapeTelegramHtml(node.name);
        if (isFa) {
          const namePart = `${dot}\u200f ${bidiAuto(`<b>${safeName}</b>`)}`;
          let metaHtml: string;
          if (hasHostMetrics) {
            metaHtml = joinRtlSegments([
              bidiLtr(escapeTelegramHtml(`CPU ${fmtPercent(node.cpu_usage_percent, locale)}`)),
              bidiLtr(escapeTelegramHtml(`RAM ${fmtPercent(node.memory_usage_percent, locale)}`)),
            ]);
          } else {
            const core = node.xray_version
              ? `Xray ${node.xray_version}`
              : (node.xray_status ?? node.status);
            const corePart = bidiLtr(escapeTelegramHtml(core));
            metaHtml =
              totalTraffic > 0
                ? joinRtlSegments([
                    corePart,
                    bidiRtl(escapeTelegramHtml(formatPanelBytes(totalTraffic, locale))),
                  ])
                : corePart;
          }
          return joinRtlSegments([namePart, metaHtml], ' — ');
        }
        let meta: string;
        if (hasHostMetrics) {
          meta = `CPU ${fmtPercent(node.cpu_usage_percent, locale)} · RAM ${fmtPercent(
            node.memory_usage_percent,
            locale
          )}`;
        } else {
          const core = node.xray_version
            ? `Xray ${node.xray_version}`
            : (node.xray_status ?? node.status);
          meta = totalTraffic > 0 ? `${core} · ${formatPanelBytes(totalTraffic, locale)}` : core;
        }
        return `${dot} <b>${safeName}</b> — ${escapeTelegramHtml(meta)}`;
      });
      if (hiddenNodes > 0) {
        nodeLines.push(
          `<i>${escapeTelegramHtml(
            isFa
              ? `+ ${fmtNum(hiddenNodes, locale)} نود دیگر`
              : `+ ${fmtNum(hiddenNodes, locale)} more nodes`
          )}</i>`
        );
      }
      sections.push({
        emoji: '🖥️',
        title: isFa
          ? `نودها (${fmtNum(telemetry.nodes.length, locale)})`
          : `Nodes (${fmtNum(telemetry.nodes.length, locale)})`,
        expandable: telemetry.nodes.length > 3,
        bodyHtml: nodeLines.join('\n'),
      });
    } else if (telemetry.accountNodes.length > 0) {
      const visibleAccNodes = telemetry.accountNodes.slice(0, caps.maxNodes);
      const hiddenAccNodes = telemetry.accountNodes.length - visibleAccNodes.length;
      const accLines = visibleAccNodes.map((n) => {
        const safeName = escapeTelegramHtml(n.node_name);
        const safeTraffic = escapeTelegramHtml(formatPanelBytes(n.used_traffic, locale));
        return isFa
          ? `• ${bidiAuto(`<b>${safeName}</b>`)}\u200f: \u200f${bidiRtl(safeTraffic)}`
          : `• <b>${safeName}</b>: ${safeTraffic}`;
      });
      if (hiddenAccNodes > 0) {
        accLines.push(
          `<i>${escapeTelegramHtml(
            isFa
              ? `+ ${fmtNum(hiddenAccNodes, locale)} نود دیگر`
              : `+ ${fmtNum(hiddenAccNodes, locale)} more nodes`
          )}</i>`
        );
      }
      sections.push({
        emoji: '🖥️',
        title: isFa ? 'مصرف نودهای اکانت' : 'Account Node Traffic',
        expandable: telemetry.accountNodes.length > 3,
        bodyHtml: accLines.join('\n'),
      });
    }
  }

  // Per-Service Quotas (traffic + percentage + user quota)
  if (limits.serviceLimits.length > 0) {
    const visibleServices = limits.serviceLimits.slice(0, caps.maxServices);
    const hiddenServices = limits.serviceLimits.length - visibleServices.length;
    const svcLines = visibleServices.map((sl) => {
      const svcTitle = escapeTelegramHtml(
        sl.serviceName ??
          (isFa
            ? `سرویس ${fmtNum(sl.serviceId, locale)}`
            : `Service #${fmtNum(sl.serviceId, locale)}`)
      );
      const hasSvcDataLimit = sl.dataLimit !== null && sl.dataLimit > 0;
      const pctSuffix =
        hasSvcDataLimit && sl.dataLimit
          ? ` (${fmtPercent(Math.min(100, Math.round((sl.usedTraffic / sl.dataLimit) * 100)), locale)})`
          : '';
      const trafficPart = `${formatPanelBytes(sl.usedTraffic, locale)}${ofSep}${
        hasSvcDataLimit ? formatPanelBytes(sl.dataLimit, locale) : isFa ? 'نامحدود' : 'Unlimited'
      }${pctSuffix}`;
      const usersPart =
        sl.usersLimit !== null
          ? isFa
            ? `${fmtNum(sl.currentUsersCount, locale)} از ${fmtNum(sl.usersLimit, locale)} کاربر`
            : `${fmtNum(sl.currentUsersCount, locale)} / ${fmtNum(sl.usersLimit, locale)} users`
          : sl.currentUsersCount > 0
            ? isFa
              ? `${fmtNum(sl.currentUsersCount, locale)} کاربر (نامحدود)`
              : `${fmtNum(sl.currentUsersCount, locale)} users (unlimited)`
            : isFa
              ? 'کاربر نامحدود'
              : 'Unlimited users';
      if (isFa) {
        const headerLine = `• ${bidiAuto(`<b>${svcTitle}</b>`)}\u200f ${bidiLtr(`(<code>#${sl.serviceId}</code>)`)}`;
        const metricsLine = `  ${joinRtlSegments([
          `📊 ${bidiRtl(escapeTelegramHtml(trafficPart))}`,
          `👥 ${bidiRtl(escapeTelegramHtml(usersPart))}`,
        ])}`;
        return `${headerLine}\n${metricsLine}`;
      }
      return `• <b>${svcTitle}</b> (<code>#${sl.serviceId}</code>)\n  📊 ${escapeTelegramHtml(trafficPart)} · 👥 ${escapeTelegramHtml(usersPart)}`;
    });
    if (hiddenServices > 0) {
      svcLines.push(
        `<i>${escapeTelegramHtml(
          isFa
            ? `+ ${fmtNum(hiddenServices, locale)} سرویس دیگر`
            : `+ ${fmtNum(hiddenServices, locale)} more services`
        )}</i>`
      );
    }
    sections.push({
      emoji: '🗂️',
      title: isFa
        ? `سهمیه تفکیکی سرویس‌ها (${fmtNum(limits.serviceLimits.length, locale)})`
        : `Per-Service Quotas (${fmtNum(limits.serviceLimits.length, locale)})`,
      expandable: true,
      bodyHtml: svcLines.join('\n'),
    });
  }

  // User Permissions Matrix (collapsible, identical 12 flags + min/max per-user limits as WebApp)
  if (caps.includePermissions && limits.userPermissions) {
    const permLines = buildPermissionLines(limits, locale);
    if (permLines.length > 0) {
      sections.push({
        emoji: '🔐',
        title: isFa ? 'دسترسی‌های ساخت و مدیریت کاربر' : 'User Permissions',
        expandable: true,
        bodyHtml: permLines.join('\n'),
      });
    }
  }

  return sections;
}

/**
 * Renders the unified Rebecca panel role, quotas, compatibility warnings,
 * live system/node telemetry, per-service quotas, and user permissions matrix
 * as Telegram Rich HTML, staying strictly within Telegram's 4096-character budget.
 */
export function renderPanelLimitsHtml(params: PanelLimitsRenderParams): string {
  const { panelName, breadcrumb, locale, limits } = params;
  const isFa = locale === 'fa';
  const syncedText = limits.fetchedAt
    ? `${isFa ? 'بروزرسانی:' : 'Synced:'} ${localizedDateTimeForLocale(new Date(limits.fetchedAt), locale)}`
    : undefined;

  const renderWith = (caps: {
    maxWarnings: number;
    maxNodes: number;
    maxServices: number;
    includePermissions: boolean;
  }) =>
    buildRichHtmlScreen({
      emoji: '🛡️',
      title: isFa
        ? `سهمیه و تله‌متری — ${bidiAuto(panelName)}`
        : `Role, Quotas & Telemetry — ${panelName}`,
      breadcrumb,
      subtitle: syncedText,
      direction: isFa ? 'rtl' : 'ltr',
      sections: buildSectionsWithCaps(params, caps),
    });

  const capStages = [
    { maxWarnings: 10, maxNodes: 12, maxServices: 18, includePermissions: true },
    { maxWarnings: 6, maxNodes: 8, maxServices: 10, includePermissions: true },
    { maxWarnings: 4, maxNodes: 5, maxServices: 6, includePermissions: true },
    { maxWarnings: 3, maxNodes: 4, maxServices: 4, includePermissions: false },
  ];

  let html = renderWith(capStages[0]!);
  for (let i = 1; i < capStages.length && html.length > TELEGRAM_HTML_BUDGET; i += 1) {
    html = renderWith(capStages[i]!);
  }
  return html;
}
