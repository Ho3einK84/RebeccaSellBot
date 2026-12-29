import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Copy,
  Wallet,
  QrCode,
  Power,
  RotateCcw,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Check,
  ArrowUpRight,
  ArrowDownLeft,
  ArrowLeftRight,
  Image as ImageIcon,
  Loader2,
  Send,
  History,
  Tags,
  Pencil,
  Plus,
  Server,
  ShoppingBag,
  Receipt,
  Zap,
  Info,
  Calendar,
  Sparkles,
  Activity,
  Wifi,
} from 'lucide-react';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { mapApiErrorToMessage } from '@/shared/lib/errorMessages.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Avatar } from '@/shared/components/ui/Avatar.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { Button } from '@/shared/components/ui/Button.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { ProgressBar } from '@/shared/components/ui/ProgressBar.js';
import { Input } from '@/shared/components/ui/Input.js';
import { SegmentedControl, type SegmentedOption } from '@/shared/components/ui/SegmentedControl.js';
import { api } from '@/shared/lib/api.js';
import { normalizeInputDigits } from '@/shared/lib/formatters.js';
import { UserConfigQrModal } from './UserConfigQrModal.js';
import { UserConfirmModal } from './UserConfirmModal.js';
import { UserDirectMessageModal } from './UserDirectMessageModal.js';
import { UserGroupAssignModal } from './UserGroupAssignModal.js';
import { ConfigCreateEditModal } from './ConfigCreateEditModal.js';
import { AdminRenewConfigModal } from './AdminRenewConfigModal.js';
import { ReceiptPhotoModal } from '@/features/admin/receipts/components/ReceiptPhotoModal.js';
import { ReceiptDetailModal } from '@/features/admin/receipts/components/ReceiptDetailModal.js';
import {
  getTransactionTypeLabel,
  formatTransactionDescription,
} from '@/shared/lib/transactionFormatters.js';
import { formatAuditEntry } from '@/shared/lib/auditFormatters.js';
import { withBasePath } from '@/shared/lib/basePath.js';
import type { UserDossierResponse } from '@/shared/types/api.js';
import type {
  AdminConfigUsageResponse,
  AssignUserGroupPayload,
  TopupReceipt,
  UserProfile,
  UserConfigItem,
} from '@/shared/types/admin.js';

type DossierTabId = 'finances' | 'configs' | 'transactions' | 'orders' | 'receipts' | 'audit';

interface UserDossierModalProps {
  dossier: UserDossierResponse | null;
  onClose: () => void;
  onOpenBalanceModal: (user: UserProfile) => void;
  onCopyId: (id: string, key: string) => void;
  isCopied?: (key: string) => boolean;
  onNotify?: (message: string, type?: 'success' | 'error') => void;
  onBanUser?: (telegramId: number, isBanned: boolean, reason?: string) => Promise<void>;
  onSendMessage?: (telegramId: number, message: string) => Promise<void>;
  onToggleConfig?: (
    telegramId: number,
    configUsername: string,
    panelId?: string
  ) => Promise<{ status?: string } | void>;
  onResetConfigUsage?: (
    telegramId: number,
    configUsername: string,
    panelId?: string
  ) => Promise<void>;
  onRevokeConfigSubUrl?: (
    telegramId: number,
    configUsername: string,
    panelId?: string
  ) => Promise<void>;
  onSyncConfig?: (telegramId: number, configUsername: string, panelId?: string) => Promise<void>;
  onAssignGroup?: (telegramId: number, payload: AssignUserGroupPayload) => Promise<void>;
  onRefreshDossier?: () => void;
}

export const UserDossierModal: React.FC<UserDossierModalProps> = ({
  dossier,
  onClose,
  onOpenBalanceModal,
  onCopyId,
  isCopied = () => false,
  onNotify,
  onBanUser,
  onSendMessage,
  onToggleConfig,
  onResetConfigUsage,
  onRevokeConfigSubUrl,
  onSyncConfig,
  onAssignGroup,
  onRefreshDossier,
}) => {
  const { t, locale } = useLanguage();
  const {
    formatMoney,
    formatNumber,
    formatId,
    formatIsoDate,
    formatBytes,
    formatReceiptShortId,
    sanitizeDisplayName,
  } = useFormatters();

  const [activeTab, setActiveTab] = useState<DossierTabId>('finances');

  // Sub-modals state
  const [qrModalConfig, setQrModalConfig] = useState<UserConfigItem | null>(null);
  const [confirmModal, setConfirmModal] = useState<{
    type: 'ban' | 'unban' | 'reset-usage' | 'revoke' | 'disable-config';
    config?: UserConfigItem;
  } | null>(null);
  const [isDmModalOpen, setIsDmModalOpen] = useState(false);
  const [isGroupModalOpen, setIsGroupModalOpen] = useState(false);
  const [configEditor, setConfigEditor] = useState<{
    mode: 'create' | 'edit';
    config?: UserConfigItem | null;
  } | null>(null);
  const [renewTargetConfig, setRenewTargetConfig] = useState<UserConfigItem | null>(null);
  const [receiptDetailTarget, setReceiptDetailTarget] = useState<TopupReceipt | null>(null);
  const [expandedTelemetryId, setExpandedTelemetryId] = useState<string | null>(null);
  const [telemetryByConfigId, setTelemetryByConfigId] = useState<
    Record<string, AdminConfigUsageResponse>
  >({});
  const [telemetryLoadingId, setTelemetryLoadingId] = useState<string | null>(null);
  const [transferTargetConfig, setTransferTargetConfig] = useState<UserConfigItem | null>(null);
  const [transferRecipient, setTransferRecipient] = useState('');
  const [isTransferring, setIsTransferring] = useState(false);
  const [isUpdatingCardPolicy, setIsUpdatingCardPolicy] = useState(false);

  const [pendingActions, setPendingActions] = useState<Set<string>>(() => new Set());
  const [photoTarget, setPhotoTarget] = useState<{ id: string; mediaType?: string } | null>(null);

  const addPendingAction = useCallback((key: string) => {
    setPendingActions((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

  const removePendingAction = useCallback((key: string) => {
    setPendingActions((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const notifyAction = useCallback(
    (message: string, type: 'success' | 'error' = 'success') => {
      onNotify?.(message, type);
    },
    [onNotify]
  );

  const handlePhotoError = useCallback(() => {
    onNotify?.(t('admin.receipts.noPhoto'), 'error');
  }, [onNotify, t]);

  // Reset to first tab whenever a different user dossier is opened
  useEffect(() => {
    setActiveTab('finances');
    setQrModalConfig(null);
    setConfirmModal(null);
    setConfigEditor(null);
    setRenewTargetConfig(null);
    setReceiptDetailTarget(null);
    setExpandedTelemetryId(null);
    setTelemetryByConfigId({});
    setTelemetryLoadingId(null);
    setTransferTargetConfig(null);
    setTransferRecipient('');
    setIsTransferring(false);
    setIsDmModalOpen(false);
    setIsGroupModalOpen(false);
    setPendingActions(new Set());
    setPhotoTarget(null);
  }, [dossier?.summary?.user?.telegramId]);

  const ordersCount =
    dossier?.totals?.orders ??
    Math.max(dossier?.summary?.totalOrdersCount ?? 0, dossier?.orders?.length ?? 0);
  const receiptsCount =
    dossier?.totals?.receipts ??
    Math.max(dossier?.summary?.totalReceiptsCount ?? 0, dossier?.receipts?.length ?? 0);
  const configsCount = dossier?.configs?.length ?? 0;
  const transactionsCount =
    dossier?.totals?.transactions ??
    Math.max(dossier?.summary?.totalTransactions ?? 0, dossier?.transactions?.length ?? 0);
  const auditLogsCount =
    dossier?.totals?.auditLogs ??
    Math.max(dossier?.summary?.auditEventsCount ?? 0, dossier?.auditLogs?.length ?? 0);

  const tabOptions: SegmentedOption<DossierTabId>[] = useMemo(
    () => [
      { id: 'finances', label: t('admin.users.tabFinances'), icon: Wallet },
      {
        id: 'configs',
        label: t('admin.users.tabConfigs'),
        icon: Server,
        count: formatNumber(configsCount),
      },
      {
        id: 'transactions',
        label: t('admin.users.tabTransactions'),
        icon: ArrowLeftRight,
        count: formatNumber(transactionsCount),
      },
      {
        id: 'orders',
        label: t('admin.users.tabOrders'),
        icon: ShoppingBag,
        count: formatNumber(ordersCount),
      },
      {
        id: 'receipts',
        label: t('admin.users.tabReceipts'),
        icon: Receipt,
        count: formatNumber(receiptsCount),
      },
      {
        id: 'audit',
        label: t('admin.users.tabAudit'),
        icon: History,
        count: formatNumber(auditLogsCount),
      },
    ],
    [t, formatNumber, configsCount, transactionsCount, ordersCount, receiptsCount, auditLogsCount]
  );

  if (!dossier) return null;

  const {
    summary,
    orders = [],
    receipts = [],
    configs = [],
    transactions = [],
    auditLogs = [],
  } = dossier;
  const user = summary.user;
  const isTargetAdmin = Boolean(dossier.isAdmin || user.isAdmin);
  const { displayName } = sanitizeDisplayName(
    user.firstName,
    user.lastName,
    user.username ? `@${user.username}` : t('user.guestUser')
  );
  const creditLimit = user.creditLimit ?? user.group?.creditLimit ?? 0;
  const purchasingPower = Math.max(0, user.balance - (user.reservedBalance ?? 0) + creditLimit);

  const handleSendDirectMessage = async (message: string) => {
    if (!onSendMessage) return;
    addPendingAction('dm');
    try {
      await onSendMessage(user.telegramId, message);
      notifyAction(t('admin.users.dmSuccess'), 'success');
      setIsDmModalOpen(false);
    } catch (err: unknown) {
      const msg = mapApiErrorToMessage(err, t, 'admin.users.dmFailed');
      notifyAction(msg, 'error');
    } finally {
      removePendingAction('dm');
    }
  };

  const handleAssignGroupSubmit = async (payload: AssignUserGroupPayload) => {
    if (!onAssignGroup) return;
    addPendingAction('group');
    try {
      await onAssignGroup(user.telegramId, payload);
      notifyAction(t('admin.users.assignGroupSuccess'), 'success');
      setIsGroupModalOpen(false);
    } catch (err: unknown) {
      const msg = mapApiErrorToMessage(err, t, 'admin.users.assignGroupFailed');
      notifyAction(msg, 'error');
    } finally {
      removePendingAction('group');
    }
  };

  const handleConfirmAction = async (reason?: string) => {
    if (!confirmModal) return;
    const { type, config } = confirmModal;
    addPendingAction(type);
    try {
      if (type === 'ban' && onBanUser) {
        await onBanUser(user.telegramId, true, reason);
        notifyAction(t('admin.users.banSuccess'), 'success');
      } else if (type === 'unban' && onBanUser) {
        await onBanUser(user.telegramId, false, reason);
        notifyAction(t('admin.users.unbanSuccess'), 'success');
      } else if (type === 'reset-usage' && config && onResetConfigUsage) {
        await onResetConfigUsage(user.telegramId, config.configUsername, config.panelId);
        notifyAction(t('admin.users.resetUsageSuccess'), 'success');
      } else if (type === 'revoke' && config && onRevokeConfigSubUrl) {
        await onRevokeConfigSubUrl(user.telegramId, config.configUsername, config.panelId);
        notifyAction(t('admin.users.revokeSuccess'), 'success');
      } else if (type === 'disable-config' && config && onToggleConfig) {
        await handleToggle(config, { suppressErrorToast: true });
      }
      setConfirmModal(null);
    } catch (err: unknown) {
      const msg = mapApiErrorToMessage(err, t, 'admin.users.actionFailed');
      notifyAction(msg, 'error');
    } finally {
      removePendingAction(type);
    }
  };

  const handleToggle = async (cfg: UserConfigItem, options?: { suppressErrorToast?: boolean }) => {
    if (!onToggleConfig) return;
    const key = `toggle-${cfg.id}`;
    addPendingAction(key);
    try {
      const res = await onToggleConfig(user.telegramId, cfg.configUsername, cfg.panelId);
      const nextStatus =
        res && typeof res.status === 'string'
          ? res.status
          : cfg.panelStatus === 'active'
            ? 'disabled'
            : 'active';
      notifyAction(
        nextStatus === 'disabled'
          ? t('admin.users.toggleSuccessDisabled')
          : t('admin.users.toggleSuccessActive'),
        'success'
      );
    } catch (err: unknown) {
      if (!options?.suppressErrorToast) {
        const msg = mapApiErrorToMessage(err, t, 'admin.users.actionFailed');
        notifyAction(msg, 'error');
      }
      throw err;
    } finally {
      removePendingAction(key);
    }
  };

  const handleSync = async (cfg: UserConfigItem) => {
    if (!onSyncConfig) return;
    const key = `sync-${cfg.id}`;
    addPendingAction(key);
    try {
      await onSyncConfig(user.telegramId, cfg.configUsername, cfg.panelId);
      notifyAction(t('admin.users.syncSuccess'), 'success');
    } catch (err: unknown) {
      const msg = mapApiErrorToMessage(err, t, 'admin.users.actionFailed');
      notifyAction(msg, 'error');
    } finally {
      removePendingAction(key);
    }
  };

  const handleToggleTelemetry = async (cfg: UserConfigItem) => {
    if (expandedTelemetryId === cfg.id) {
      setExpandedTelemetryId(null);
      return;
    }
    setExpandedTelemetryId(cfg.id);
    setTelemetryLoadingId(cfg.id);
    try {
      const usage = await api.getAdminConfigUsage(user.telegramId, cfg.configUsername, cfg.panelId);
      setTelemetryByConfigId((prev) => ({ ...prev, [cfg.id]: usage }));
    } catch (err: unknown) {
      const msg = mapApiErrorToMessage(err, t, 'admin.users.actionFailed');
      notifyAction(msg, 'error');
    } finally {
      setTelemetryLoadingId((cur) => (cur === cfg.id ? null : cur));
    }
  };

  const handleActivateNextPlan = async (cfg: UserConfigItem) => {
    const key = `next-plan-${cfg.id}`;
    addPendingAction(key);
    try {
      await api.activateAdminConfigNextPlan(user.telegramId, cfg.configUsername, cfg.panelId);
      notifyAction(t('admin.users.telemetryActivateNextPlanSuccess'), 'success');
      onRefreshDossier?.();
      const refreshed = await api
        .getAdminConfigUsage(user.telegramId, cfg.configUsername, cfg.panelId)
        .catch(() => null);
      if (refreshed) {
        setTelemetryByConfigId((prev) => ({ ...prev, [cfg.id]: refreshed }));
      }
    } catch (err: unknown) {
      const msg = mapApiErrorToMessage(err, t, 'admin.users.actionFailed');
      notifyAction(msg, 'error');
    } finally {
      removePendingAction(key);
    }
  };

  const handleTransferConfigSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transferTargetConfig || isTransferring) return;
    const normalized = normalizeInputDigits(transferRecipient).trim();
    if (!normalized) return;
    setIsTransferring(true);
    try {
      const res = await api.transferAdminUserConfig(
        user.telegramId,
        transferTargetConfig.configUsername,
        {
          recipient: normalized,
          panelId: transferTargetConfig.panelId,
        }
      );
      notifyAction(
        t('admin.users.transferSuccess', {
          username: res.configUsername,
          target: formatId(res.toTelegramId),
        }),
        'success'
      );
      setTransferTargetConfig(null);
      setTransferRecipient('');
      onRefreshDossier?.();
    } catch (err: unknown) {
      const msg = mapApiErrorToMessage(err, t, 'admin.users.transferFailed');
      notifyAction(msg, 'error');
    } finally {
      setIsTransferring(false);
    }
  };

  const handleSetCardPolicy = async (policy: 'allow' | 'block' | null) => {
    if (isUpdatingCardPolicy) return;
    setIsUpdatingCardPolicy(true);
    try {
      await api.setAdminUserCardPolicy(user.telegramId, policy);
      notifyAction(t('admin.users.cardPolicyUpdated'), 'success');
      onRefreshDossier?.();
    } catch (err: unknown) {
      const msg = mapApiErrorToMessage(err, t, 'admin.users.actionFailed');
      notifyAction(msg, 'error');
    } finally {
      setIsUpdatingCardPolicy(false);
    }
  };

  const dossierHeader = (
    <div className="flex items-center gap-3 min-w-0">
      <Avatar
        name={user.firstName}
        username={user.username}
        size="md"
        className="shrink-0 ring-1 ring-line"
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 flex-wrap">
          <h3 className="text-sm sm:text-base font-semibold m-0 truncate text-ink">
            {displayName}
          </h3>
          {user.isBanned ? (
            <Badge variant="error" dot size="xs">
              {t('admin.users.bannedBadge')}
            </Badge>
          ) : (
            <Badge variant="success" dot size="xs">
              {t('admin.users.activeBadge')}
            </Badge>
          )}
          {isTargetAdmin && (
            <Badge variant="info" size="xs">
              {t('admin.users.adminBadge')}
            </Badge>
          )}
          {user.group && (
            <Badge variant="primary" size="xs">
              {user.group.badge || user.group.name}
            </Badge>
          )}
          {user.referralRewardsSuspended && (
            <Badge variant="warning" size="xs">
              {t('admin.users.referralSuspendedBadge')}
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-1.5 text-xs mt-1 flex-wrap">
          <span className="text-brand-fg tnum">
            {user.username ? (
              <bdi dir="ltr" className="font-medium">
                @{user.username}
              </bdi>
            ) : (
              <span className="text-ink-muted">{t('admin.users.noUsername')}</span>
            )}
          </span>
          <span className="text-ink-muted opacity-50">·</span>
          <button
            type="button"
            className="inline-flex items-center gap-1 tnum text-[11px] px-2 h-6 rounded-md border press rs-focus cursor-pointer bg-surface-2 border-line hover:border-line-strong text-ink-soft hover:text-ink"
            onClick={() => onCopyId(String(user.telegramId), 'dossier-id')}
            title={t('common.copy')}
          >
            <bdi dir="ltr" className="tnum font-medium">
              #{formatId(user.telegramId)}
            </bdi>
            {isCopied('dossier-id') ? (
              <Check className="w-3 h-3 text-ok-fg shrink-0" />
            ) : (
              <Copy className="w-3 h-3 opacity-60 shrink-0" />
            )}
          </button>
        </div>
      </div>
    </div>
  );

  // Symmetric compact action bar (header already carries the close X button)
  const dossierFooter = (
    <div className="grid grid-cols-2 sm:flex sm:items-center gap-2">
      <Button
        type="button"
        variant="primary"
        size="sm"
        onClick={() => onOpenBalanceModal(user)}
        className="sm:flex-1"
      >
        <Wallet className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate">{t('admin.users.btnChangeBalance')}</span>
      </Button>

      {onAssignGroup && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => setIsGroupModalOpen(true)}
          className="sm:flex-1"
        >
          <Tags className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{t('admin.users.btnChangeGroup')}</span>
        </Button>
      )}

      {onSendMessage && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => setIsDmModalOpen(true)}
          className="sm:flex-1"
        >
          <Send className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{t('admin.users.btnSendMessage')}</span>
        </Button>
      )}

      {onBanUser && (!isTargetAdmin || user.isBanned) && (
        <Button
          type="button"
          variant={user.isBanned ? 'success' : 'danger'}
          size="sm"
          onClick={() =>
            setConfirmModal({
              type: user.isBanned ? 'unban' : 'ban',
            })
          }
          className="sm:flex-1"
        >
          {user.isBanned ? (
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
          ) : (
            <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
          )}
          <span className="truncate">
            {user.isBanned ? t('admin.users.btnUnban') : t('admin.users.btnBan')}
          </span>
        </Button>
      )}
    </div>
  );

  return (
    <>
      <Modal
        isOpen={Boolean(dossier)}
        onClose={onClose}
        maxWidth="2xl"
        customHeader={dossierHeader}
        footer={dossierFooter}
      >
        <div className="space-y-4 min-h-[52vh] sm:min-h-[380px]">
          {/* Unified Scrollable Dossier Tabs */}
          <SegmentedControl
            options={tabOptions}
            value={activeTab}
            onChange={setActiveTab}
            ariaLabel={displayName}
            fullWidth={false}
          />

          {/* Sub-tab 1: Finances & Overview */}
          {activeTab === 'finances' && (
            <div className="space-y-3">
              {/* Prominent Wallet & Group Hero */}
              <div className="p-4 rounded-tile border border-brand/20 bg-gradient-to-br from-surface-2 via-surface-2 to-brand-soft/35 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-1">
                  <span className="text-[11px] font-medium text-ink-muted block">
                    {t('admin.users.userCurBalance')}
                  </span>
                  <div className="flex items-baseline gap-1.5 flex-wrap">
                    <bdi
                      dir="ltr"
                      className={`text-2xl font-bold tnum tracking-tight ${
                        user.balance < 0 ? 'text-danger-fg' : 'text-ok-fg'
                      }`}
                    >
                      {formatMoney(user.balance)}
                    </bdi>
                    <span className="text-xs font-normal text-ink-muted">
                      {t('common.currency')}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap text-[11px] text-ink-soft tnum pt-0.5">
                    {(user.reservedBalance ?? 0) > 0 && (
                      <span className="text-warn-fg font-medium">
                        {t('admin.users.userReservedBalance')}:{' '}
                        <bdi dir="ltr">{formatMoney(user.reservedBalance ?? 0)}</bdi>
                      </span>
                    )}
                    {creditLimit > 0 && (
                      <span>
                        {t('admin.users.userPurchasingPower')}:{' '}
                        <bdi dir="ltr" className="font-semibold text-ink">
                          {formatMoney(purchasingPower)}
                        </bdi>{' '}
                        {t('common.currency')}
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex flex-col items-start sm:items-end gap-1.5 border-t sm:border-t-0 pt-2.5 sm:pt-0 border-line">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-xs font-semibold text-ink">
                      {user.group
                        ? user.group.badge?.trim() && user.group.name?.trim()
                          ? user.group.badge.includes(user.group.name)
                            ? user.group.badge
                            : `${user.group.badge} ${user.group.name}`
                          : user.group.badge || user.group.name
                        : t('admin.users.userGroupNone')}
                    </span>
                    {user.group?.discountPercent ? (
                      <Badge variant="success" size="xs" className="tnum">
                        -{formatNumber(user.group.discountPercent)}%
                      </Badge>
                    ) : null}
                  </div>
                  {user.group?.isAssigned && (
                    <span className="text-[10.5px] text-ink-muted tnum">
                      {user.group.expiresAt
                        ? t('admin.users.userGroupExpires', {
                            date: formatIsoDate(user.group.expiresAt),
                          })
                        : t('admin.users.userGroupPermanent')}
                    </span>
                  )}
                  {user.createdAt && (
                    <span className="inline-flex items-center gap-1 text-[10.5px] text-ink-muted tnum">
                      <Calendar className="w-3 h-3 opacity-70" />
                      <span>{t('admin.users.userJoinedAt')}:</span>
                      <bdi dir="ltr">{formatIsoDate(user.createdAt)}</bdi>
                    </span>
                  )}
                </div>
              </div>

              {/* Structured KPI Grid */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                <div className="p-3.5 rounded-tile border border-line bg-surface-2">
                  <span className="text-[11px] font-medium block text-ink-muted">
                    {t('admin.users.userTotalDeposit')}
                  </span>
                  <div className="mt-1.5 flex items-baseline gap-1 flex-wrap">
                    <bdi dir="ltr" className="text-base font-bold tnum text-ink">
                      {formatMoney(summary.totalDeposit)}
                    </bdi>
                    <span className="text-[11px] font-normal text-ink-muted">
                      {t('common.currency')}
                    </span>
                  </div>
                </div>

                <div className="p-3.5 rounded-tile border border-line bg-surface-2">
                  <span className="text-[11px] font-medium block text-ink-muted">
                    {t('admin.users.userTotalSpend')}
                  </span>
                  <div className="mt-1.5 flex items-baseline gap-1 flex-wrap">
                    <bdi dir="ltr" className="text-base font-bold tnum text-ink">
                      {formatMoney(summary.totalSpend)}
                    </bdi>
                    <span className="text-[11px] font-normal text-ink-muted">
                      {t('common.currency')}
                    </span>
                  </div>
                </div>

                <div className="p-3.5 rounded-tile border border-line bg-surface-2">
                  <span className="text-[11px] font-medium block text-ink-muted">
                    {t('admin.users.userActiveConfigs')}
                  </span>
                  <div className="mt-1.5 flex items-baseline gap-1.5 tnum">
                    <span className="text-base font-bold text-brand-fg">
                      {formatNumber(summary.activeConfigsCount)}
                    </span>
                    <span className="text-[11px] text-ink-muted">
                      / {formatNumber(summary.totalConfigsCount)}
                    </span>
                  </div>
                </div>

                <div className="p-3.5 rounded-tile border border-line bg-surface-2">
                  <span className="text-[11px] font-medium block text-ink-muted">
                    {t('admin.users.userApprovedReceipts')}
                  </span>
                  <div className="text-base font-bold tnum mt-1.5 text-ok-fg">
                    {formatNumber(summary.receiptsApprovedCount)}
                  </div>
                  {(summary.forappApprovedCount ?? 0) > 0 && (
                    <div className="text-[10.5px] text-brand-fg mt-0.5 flex items-center gap-1 tnum">
                      <Zap className="w-3 h-3 shrink-0" />
                      <span>
                        {t('admin.users.userApprovedReceiptsForAppSub', {
                          count: formatNumber(summary.forappApprovedCount ?? 0),
                        })}
                      </span>
                    </div>
                  )}
                </div>

                {user.hasUsedTrial !== undefined && (
                  <div className="p-3.5 rounded-tile border border-line bg-surface-2">
                    <span className="text-[11px] font-medium block text-ink-muted">
                      {t('admin.users.userTrialStatus')}
                    </span>
                    <div className="text-sm font-semibold mt-1.5 text-ink">
                      {user.hasUsedTrial
                        ? t('admin.users.userTrialUsed')
                        : t('admin.users.userTrialUnused')}
                    </div>
                  </div>
                )}

                {(user.referredUserCount !== undefined || summary.totalReferralBonus > 0) && (
                  <div className="p-3.5 rounded-tile border border-line bg-surface-2">
                    <span className="text-[11px] font-medium block text-ink-muted">
                      {t('admin.users.userReferralSummary')}
                    </span>
                    <div className="text-xs font-semibold mt-1.5 text-ink tnum">
                      {t('admin.users.userReferralCount', {
                        count: formatNumber(user.referredUserCount ?? 0),
                        bonus: formatMoney(summary.totalReferralBonus),
                        currency: t('common.currency'),
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Card-to-Card Payment Policy (Whitelist / Blacklist) */}
              <div className="p-3.5 rounded-tile border border-line bg-surface-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div className="space-y-0.5">
                  <span className="text-xs font-semibold text-ink block">
                    {t('admin.users.cardPolicyTitle')}
                  </span>
                  <span className="text-[11px] text-ink-muted block">
                    {t('admin.users.cardPolicyDesc')}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {(
                    [
                      { value: null, label: t('admin.users.cardPolicyDefault') },
                      { value: 'allow', label: t('admin.users.cardPolicyAllow') },
                      { value: 'block', label: t('admin.users.cardPolicyBlock') },
                    ] as const
                  ).map((opt) => {
                    const active = (user.cardPaymentPolicy ?? null) === opt.value;
                    return (
                      <Button
                        key={String(opt.value)}
                        type="button"
                        size="xs"
                        variant={
                          active
                            ? opt.value === 'block'
                              ? 'danger'
                              : opt.value === 'allow'
                                ? 'success'
                                : 'primary'
                            : 'secondary'
                        }
                        disabled={isUpdatingCardPolicy || active}
                        onClick={() => void handleSetCardPolicy(opt.value)}
                      >
                        {opt.label}
                      </Button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* Sub-tab 2: Configs & Subscriptions */}
          {activeTab === 'configs' && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-ink-soft">
                  <span>{t('admin.users.tabConfigs')}</span>
                  <Badge variant="neutral" size="xs">
                    {formatNumber(configs.length)}
                  </Badge>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="primary"
                  onClick={() => setConfigEditor({ mode: 'create', config: null })}
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t('admin.users.createServiceBtn')}</span>
                </Button>
              </div>
              {configs.length === 0 ? (
                <div className="py-8 text-center space-y-2.5">
                  <p className="text-xs m-0 text-ink-muted">{t('admin.users.noConfigs')}</p>
                </div>
              ) : (
                configs.map((cfg) => {
                  const usedTraffic = cfg.panelUsedTraffic || 0;
                  const dataLimit = cfg.panelDataLimit || 0;
                  const progressPct =
                    dataLimit > 0
                      ? Math.min(100, Math.round((usedTraffic / dataLimit) * 100))
                      : null;

                  const nowSeconds = Math.floor(Date.now() / 1000);
                  const isExpired = cfg.panelExpire ? cfg.panelExpire <= nowSeconds : false;
                  const daysLeft = cfg.panelExpire
                    ? Math.max(0, Math.ceil((cfg.panelExpire - nowSeconds) / 86400))
                    : null;

                  const isToggling = pendingActions.has(`toggle-${cfg.id}`);
                  const isSyncing = pendingActions.has(`sync-${cfg.id}`);

                  return (
                    <article
                      key={cfg.id}
                      className="p-3.5 sm:p-4 rounded-tile border border-line bg-surface-2 space-y-3 transition-colors"
                    >
                      {/* Config Title and Badges */}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                          <bdi
                            dir="ltr"
                            className="font-mono font-semibold text-xs sm:text-sm truncate text-ink"
                          >
                            {cfg.configUsername}
                          </bdi>
                          {cfg.userLabel && (
                            <span className="text-[11px] px-2 py-0.5 rounded-ctl border font-medium bg-brand-soft/60 border-brand/20 text-brand-fg truncate max-w-[140px]">
                              {cfg.userLabel}
                            </span>
                          )}
                          <span className="text-[11px] px-2 py-0.5 rounded-ctl border font-medium bg-surface border-line text-ink-soft">
                            {cfg.panelName || cfg.panelId}
                          </span>
                          {cfg.autoRenewEnabled && (
                            <span className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded-ctl bg-ok-soft text-ok-fg font-medium">
                              <Sparkles className="w-2.5 h-2.5" />
                              <span>{t('admin.users.autoRenewBadge')}</span>
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5">
                          {isExpired ? (
                            <Badge variant="neutral" size="xs">
                              {t('admin.users.statusExpired')}
                            </Badge>
                          ) : cfg.panelStatus === 'disabled' ? (
                            <Badge variant="error" size="xs">
                              {t('admin.users.statusDisabled')}
                            </Badge>
                          ) : cfg.panelStatus === 'limited' ? (
                            <Badge variant="warning" size="xs">
                              {t('admin.users.statusLimited')}
                            </Badge>
                          ) : cfg.panelStatus === 'on_hold' ? (
                            <Badge variant="warning" size="xs">
                              {t('admin.users.statusOnHold')}
                            </Badge>
                          ) : (
                            <Badge variant="success" dot size="xs">
                              {t('admin.users.statusActive')}
                            </Badge>
                          )}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs pt-0.5">
                        <div className="space-y-1.5">
                          <div className="flex justify-between items-center text-[11px] gap-2">
                            <span className="text-ink-muted">{t('admin.users.configTraffic')}</span>
                            <span className="tnum font-semibold text-ink">
                              {formatBytes(usedTraffic)}
                              <span className="text-ink-muted font-normal mx-1">
                                {t('admin.users.trafficOfSeparator')}
                              </span>
                              {dataLimit > 0
                                ? formatBytes(dataLimit)
                                : t('admin.users.configTrafficUnlimited')}
                              {progressPct !== null &&
                                ` (${formatNumber(progressPct)}${t('admin.users.percentSuffix')})`}
                            </span>
                          </div>
                          {progressPct !== null && (
                            <ProgressBar
                              value={progressPct}
                              tone={progressPct > 90 ? 'danger' : progressPct > 70 ? 'warn' : 'ok'}
                              size="sm"
                            />
                          )}
                        </div>

                        <div className="flex items-center justify-between sm:justify-end gap-2 text-[11px]">
                          <span className="text-ink-muted">{t('admin.users.configExpire')}</span>
                          <span className="tnum font-medium text-ink">
                            {cfg.panelStatus === 'on_hold'
                              ? cfg.panelOnHoldExpireDuration && cfg.panelOnHoldExpireDuration > 0
                                ? t('admin.users.configExpireOnHoldDays', {
                                    days: formatNumber(
                                      Math.max(1, Math.round(cfg.panelOnHoldExpireDuration / 86400))
                                    ),
                                  })
                                : t('admin.users.configExpireOnHold')
                              : cfg.panelExpire
                                ? isExpired
                                  ? t('admin.users.configExpired')
                                  : t('admin.users.configExpireDaysLeft', {
                                      days: formatNumber(daysLeft || 0),
                                    })
                                : t('admin.users.configExpireUnlimited')}
                          </span>
                        </div>
                      </div>

                      {/* Config Action Toolbar */}
                      <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-line">
                        <button
                          type="button"
                          onClick={() => setRenewTargetConfig(cfg)}
                          className="h-8 px-2.5 rounded-ctl border text-xs font-semibold flex items-center gap-1 press rs-focus cursor-pointer bg-ok-soft border-ok/30 text-ok-fg hover:bg-ok/15"
                        >
                          <RefreshCw className="w-3 h-3" />
                          <span>{t('admin.users.btnRenewPaid')}</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => setConfigEditor({ mode: 'edit', config: cfg })}
                          className="h-8 px-2.5 rounded-ctl border text-xs font-medium flex items-center gap-1 press rs-focus cursor-pointer bg-surface border-line text-ink-soft hover:border-line-strong hover:text-ink"
                        >
                          <Pencil className="w-3 h-3 opacity-70" />
                          <span>{t('admin.users.btnEditDirect')}</span>
                        </button>

                        {cfg.subUrl && (
                          <>
                            <button
                              type="button"
                              onClick={() => onCopyId(cfg.subUrl!, `sub-${cfg.id}`)}
                              className={`h-8 px-2.5 rounded-ctl border text-xs font-medium flex items-center gap-1 press rs-focus cursor-pointer ${
                                isCopied(`sub-${cfg.id}`)
                                  ? 'bg-ok-soft border-ok/30 text-ok-fg'
                                  : 'bg-surface border-line text-ink-soft hover:border-line-strong hover:text-ink'
                              }`}
                            >
                              {isCopied(`sub-${cfg.id}`) ? (
                                <Check className="w-3 h-3 text-ok-fg" />
                              ) : (
                                <Copy className="w-3 h-3 opacity-60" />
                              )}
                              <span>
                                {isCopied(`sub-${cfg.id}`) ? t('common.copied') : t('common.copy')}
                              </span>
                            </button>

                            <button
                              type="button"
                              onClick={() => setQrModalConfig(cfg)}
                              className="h-8 px-2.5 rounded-ctl border text-xs font-medium flex items-center gap-1 press rs-focus cursor-pointer bg-brand-soft border-brand/25 text-brand-fg hover:bg-brand/15"
                            >
                              <QrCode className="w-3 h-3" />
                              <span>{t('admin.users.btnShowQr')}</span>
                            </button>
                          </>
                        )}

                        {onToggleConfig && (
                          <button
                            type="button"
                            disabled={isToggling}
                            onClick={() => {
                              if (cfg.panelStatus === 'disabled') {
                                void handleToggle(cfg).catch(() => undefined);
                              } else {
                                setConfirmModal({ type: 'disable-config', config: cfg });
                              }
                            }}
                            className={`h-8 px-2.5 rounded-ctl border text-xs font-medium flex items-center gap-1 press rs-focus cursor-pointer disabled:opacity-50 ${
                              cfg.panelStatus === 'disabled'
                                ? 'bg-ok-soft border-ok/30 text-ok-fg hover:bg-ok/15'
                                : 'bg-danger-soft border-danger/25 text-danger-fg hover:bg-danger/15'
                            }`}
                          >
                            {isToggling ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Power className="w-3 h-3" />
                            )}
                            <span>
                              {cfg.panelStatus === 'disabled'
                                ? t('admin.users.btnToggleEnable')
                                : t('admin.users.btnToggleDisable')}
                            </span>
                          </button>
                        )}

                        {onResetConfigUsage && (
                          <button
                            type="button"
                            onClick={() => setConfirmModal({ type: 'reset-usage', config: cfg })}
                            className="h-8 px-2.5 rounded-ctl border text-xs font-medium flex items-center gap-1 press rs-focus cursor-pointer bg-surface border-line text-ink-soft hover:border-line-strong hover:text-ink"
                          >
                            <RotateCcw className="w-3 h-3 opacity-60" />
                            <span>{t('admin.users.btnResetTraffic')}</span>
                          </button>
                        )}

                        {onRevokeConfigSubUrl && (
                          <button
                            type="button"
                            onClick={() => setConfirmModal({ type: 'revoke', config: cfg })}
                            className="h-8 px-2.5 rounded-ctl border text-xs font-medium flex items-center gap-1 press rs-focus cursor-pointer bg-surface border-line text-ink-soft hover:border-line-strong hover:text-ink"
                          >
                            <RefreshCw className="w-3 h-3 opacity-60" />
                            <span>{t('admin.users.btnRevokeSub')}</span>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => void handleToggleTelemetry(cfg)}
                          className={`h-8 px-2.5 rounded-ctl border text-xs font-medium flex items-center gap-1 press rs-focus cursor-pointer ${
                            expandedTelemetryId === cfg.id
                              ? 'bg-brand-soft border-brand/30 text-brand-fg'
                              : 'bg-surface border-line text-ink-soft hover:border-line-strong hover:text-ink'
                          }`}
                        >
                          <Activity className="w-3 h-3" />
                          <span>{t('admin.users.btnLiveTelemetry')}</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setTransferTargetConfig(cfg);
                            setTransferRecipient('');
                          }}
                          className="h-8 px-2.5 rounded-ctl border text-xs font-medium flex items-center gap-1 press rs-focus cursor-pointer bg-surface border-line text-ink-soft hover:border-line-strong hover:text-ink"
                        >
                          <ArrowLeftRight className="w-3 h-3 opacity-70" />
                          <span>{t('admin.users.btnTransferOwnership')}</span>
                        </button>

                        {onSyncConfig && (
                          <button
                            type="button"
                            disabled={isSyncing}
                            onClick={() => void handleSync(cfg)}
                            className="h-8 px-2.5 rounded-ctl border text-xs font-medium flex items-center gap-1 press rs-focus cursor-pointer disabled:opacity-50 ms-auto bg-surface border-line text-ink-muted hover:text-ink hover:border-line-strong"
                          >
                            <RefreshCw
                              className={`w-3 h-3 opacity-70 ${isSyncing ? 'animate-spin' : ''}`}
                            />
                            <span>{t('admin.users.btnSync')}</span>
                          </button>
                        )}
                      </div>

                      {/* Expandable Live Telemetry (Online IPs, Per-Node Usage, Next Plans) */}
                      {expandedTelemetryId === cfg.id &&
                        (() => {
                          const telemetry = telemetryByConfigId[cfg.id];
                          const isLoadingTel = telemetryLoadingId === cfg.id;
                          const totalNodesTraffic =
                            telemetry?.nodes.reduce(
                              (sum, n) => sum + Math.max(0, n.usedTraffic),
                              0
                            ) ?? 0;
                          const isActivatingNext = pendingActions.has(`next-plan-${cfg.id}`);
                          return (
                            <div className="p-3 rounded-ctl border border-line bg-surface space-y-2.5 text-xs">
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
                                  <Activity className="w-3.5 h-3.5 text-brand-fg" />
                                  <span>{t('admin.users.telemetryTitle')}</span>
                                  {telemetry && (
                                    <Badge
                                      variant={telemetry.isOnline ? 'success' : 'neutral'}
                                      size="xs"
                                      dot
                                    >
                                      {telemetry.isOnline
                                        ? t('admin.users.telemetryOnlineNow')
                                        : t('admin.users.telemetryOffline')}
                                    </Badge>
                                  )}
                                </span>
                                {telemetry && (
                                  <span className="text-[11px] text-ink-muted tnum">
                                    {t('admin.users.telemetryLastOnline')}{' '}
                                    <strong className="text-ink font-medium">
                                      {telemetry.onlineAt
                                        ? formatIsoDate(telemetry.onlineAt)
                                        : t('admin.users.telemetryNeverConnected')}
                                    </strong>
                                  </span>
                                )}
                              </div>

                              {isLoadingTel && !telemetry ? (
                                <div className="flex items-center gap-2 text-[11px] text-ink-muted py-1">
                                  <Loader2 className="w-3.5 h-3.5 animate-spin text-brand-fg" />
                                  <span>{t('admin.users.telemetryLoading')}</span>
                                </div>
                              ) : telemetry ? (
                                <div className="space-y-2.5">
                                  {/* Connected Online IPs */}
                                  <div className="space-y-1">
                                    <div className="flex items-center justify-between gap-2 text-[11px]">
                                      <span className="inline-flex items-center gap-1 font-medium text-ink-soft">
                                        <Wifi className="w-3 h-3 text-ok-fg" />
                                        <span>{t('admin.users.telemetryOnlineIps')}</span>
                                      </span>
                                      <bdi dir="ltr" className="font-mono text-ok-fg tnum">
                                        {formatNumber(telemetry.onlineIps.length)}
                                        {telemetry.ipLimit > 0
                                          ? ` / ${formatNumber(telemetry.ipLimit)}`
                                          : ''}
                                      </bdi>
                                    </div>
                                    {telemetry.onlineIps.length > 0 ? (
                                      <div className="flex flex-wrap gap-1">
                                        {telemetry.onlineIps.map((ip) => (
                                          <bdi
                                            key={ip}
                                            dir="ltr"
                                            className="px-2 py-0.5 rounded bg-surface-2 border border-line font-mono text-[10.5px] text-ink-soft tnum"
                                          >
                                            {ip}
                                          </bdi>
                                        ))}
                                      </div>
                                    ) : (
                                      <span className="text-[11px] text-ink-muted">
                                        {t('admin.users.telemetryNoOnlineIps')}
                                      </span>
                                    )}
                                  </div>

                                  {/* Per-Node Usage */}
                                  <div className="space-y-1.5 pt-2 border-t border-line/70">
                                    <span className="block text-[11px] font-medium text-ink-soft">
                                      {t('admin.users.telemetryNodeUsage')}
                                    </span>
                                    {telemetry.nodes.length > 0 ? (
                                      <div className="space-y-1.5">
                                        {telemetry.nodes.slice(0, 8).map((node, idx) => {
                                          const pct =
                                            totalNodesTraffic > 0
                                              ? Math.max(
                                                  4,
                                                  Math.round(
                                                    (node.usedTraffic / totalNodesTraffic) * 100
                                                  )
                                                )
                                              : 0;
                                          return (
                                            <div
                                              key={`${node.nodeId ?? idx}`}
                                              className="space-y-0.5"
                                            >
                                              <div className="flex items-center justify-between gap-2 text-[11px]">
                                                <span className="inline-flex items-center gap-1 text-ink-soft truncate">
                                                  <Server className="w-3 h-3 opacity-60 shrink-0" />
                                                  <span className="truncate">{node.nodeName}</span>
                                                </span>
                                                <span className="font-medium text-ink tnum shrink-0">
                                                  {formatBytes(node.usedTraffic)}
                                                </span>
                                              </div>
                                              <div className="h-1.5 w-full rounded-full bg-surface-3 overflow-hidden">
                                                <div
                                                  className="h-full rounded-full bg-brand"
                                                  style={{ width: `${pct}%` }}
                                                />
                                              </div>
                                            </div>
                                          );
                                        })}
                                      </div>
                                    ) : (
                                      <span className="text-[11px] text-ink-muted">
                                        {t('admin.users.telemetryNoNodeUsage')}
                                      </span>
                                    )}
                                  </div>

                                  {/* Queued Next Plans + Activate */}
                                  {telemetry.nextPlans.length > 0 && (
                                    <div className="flex items-center justify-between gap-2 flex-wrap pt-2 border-t border-line/70">
                                      <Badge variant="warning" size="xs" className="tnum">
                                        {t('admin.users.telemetryNextPlans', {
                                          count: formatNumber(telemetry.nextPlans.length),
                                        })}
                                      </Badge>
                                      <Button
                                        type="button"
                                        size="xs"
                                        variant="primary"
                                        loading={isActivatingNext}
                                        disabled={isActivatingNext}
                                        onClick={() => void handleActivateNextPlan(cfg)}
                                      >
                                        <Zap className="w-3 h-3" />
                                        <span>{t('admin.users.telemetryActivateNextPlan')}</span>
                                      </Button>
                                    </div>
                                  )}
                                </div>
                              ) : null}
                            </div>
                          );
                        })()}
                    </article>
                  );
                })
              )}
            </div>
          )}

          {/* Sub-tab 3: Transactions List (Clean stacked rows — zero title truncation!) */}
          {activeTab === 'transactions' && (
            <div className="space-y-2">
              {transactions.length === 0 ? (
                <p className="text-xs text-center py-8 m-0 text-ink-muted">
                  {t('admin.users.noTransactions')}
                </p>
              ) : (
                transactions.map((tx) => {
                  const isCredit = tx.amount > 0;
                  const typeLabel = getTransactionTypeLabel(tx.type, tx.description, t);
                  const friendlyDesc = formatTransactionDescription(tx.description, locale);
                  return (
                    <article
                      key={tx.id}
                      className="p-3 sm:p-3.5 rounded-tile border border-line bg-surface-2 space-y-2 text-xs"
                    >
                      {/* Row 1: Icon + Full Type Title + Signed Amount */}
                      <div className="flex items-center justify-between gap-2.5">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <IconTile
                            tone={isCredit ? 'ok' : 'danger'}
                            size="sm"
                            className="shrink-0"
                          >
                            {isCredit ? <ArrowDownLeft /> : <ArrowUpRight />}
                          </IconTile>
                          <span className="font-semibold text-xs sm:text-sm text-ink leading-snug">
                            {typeLabel}
                          </span>
                        </div>
                        <div
                          className={`tnum font-bold text-xs sm:text-sm shrink-0 ${
                            isCredit ? 'text-ok-fg' : 'text-danger-fg'
                          }`}
                        >
                          <bdi dir="ltr">
                            {isCredit ? '+' : ''}
                            {formatMoney(tx.amount)}
                          </bdi>{' '}
                          <span className="font-normal text-[11px] text-ink-muted">
                            {t('common.currency')}
                          </span>
                        </div>
                      </div>

                      {/* Row 2: Full Description (wrapped cleanly, no broken RTL clipping) */}
                      {friendlyDesc && (
                        <p className="m-0 text-[11.5px] leading-relaxed text-ink-soft break-words">
                          {friendlyDesc}
                        </p>
                      )}

                      {/* Row 3: Date + Balance After */}
                      <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-line/70 text-[11px] tnum text-ink-muted">
                        <bdi dir="ltr">{formatIsoDate(tx.createdAt)}</bdi>
                        <span>
                          {t('admin.users.txBalanceAfter')}:{' '}
                          <bdi dir="ltr" className="font-medium text-ink-soft">
                            {formatMoney(tx.balanceAfter)}
                          </bdi>
                        </span>
                      </div>
                    </article>
                  );
                })
              )}
              {transactionsCount > transactions.length && transactions.length > 0 && (
                <p className="text-[11px] text-center text-ink-muted tnum pt-1 m-0">
                  {t('admin.users.showingLatestOf', {
                    shown: formatNumber(transactions.length),
                    total: formatNumber(transactionsCount),
                  })}
                </p>
              )}
            </div>
          )}

          {/* Sub-tab 4: Orders List (Consistent type badge + clean ASCII short ID) */}
          {activeTab === 'orders' && (
            <div className="space-y-2">
              {orders.length === 0 ? (
                <p className="text-xs text-center py-8 m-0 text-ink-muted">
                  {t('admin.users.noOrders')}
                </p>
              ) : (
                orders.map((order) => {
                  const orderStatusBadge =
                    order.status === 'completed'
                      ? {
                          variant: 'success' as const,
                          label: t('admin.users.orderStatusCompleted'),
                        }
                      : order.status === 'needs_manual_review'
                        ? {
                            variant: 'error' as const,
                            label: t('admin.users.orderStatusManualReview'),
                          }
                        : order.status === 'failed'
                          ? { variant: 'error' as const, label: t('admin.users.orderStatusFailed') }
                          : order.status === 'refunded'
                            ? {
                                variant: 'neutral' as const,
                                label: t('admin.users.orderStatusRefunded'),
                              }
                            : {
                                variant: 'warning' as const,
                                label: t('admin.users.orderStatusPending'),
                              };
                  const specParts: string[] = [];
                  if (order.gbAmount && order.gbAmount > 0) {
                    specParts.push(
                      t('admin.users.orderSpecGb', { count: formatNumber(order.gbAmount) })
                    );
                  }
                  if (order.durationDays && order.durationDays > 0) {
                    specParts.push(
                      t('admin.users.orderSpecDays', { count: formatNumber(order.durationDays) })
                    );
                  }
                  const isRenew = order.type === 'renew_config';
                  const typeLabel = isRenew
                    ? t('admin.users.orderTypeRenew')
                    : t('admin.users.orderTypeNew');
                  const pkgLabel = order.packageName?.trim() || specParts.join(' · ');
                  const shortOrderId = formatReceiptShortId(order.id);
                  const orderCopyKey = `order-${order.id}`;

                  return (
                    <article
                      key={order.id}
                      className="p-3 sm:p-3.5 rounded-tile border border-line bg-surface-2 space-y-2 text-xs"
                    >
                      {/* Top Row: Type + Package + Amount */}
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <Badge variant={isRenew ? 'info' : 'primary'} size="xs">
                              {typeLabel}
                            </Badge>
                            {pkgLabel && (
                              <span className="font-semibold text-xs sm:text-sm text-ink">
                                {pkgLabel}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="text-end shrink-0">
                          <div
                            className={`tnum font-bold text-xs sm:text-sm ${
                              order.status === 'completed'
                                ? 'text-ok-fg'
                                : order.status === 'failed' ||
                                    order.status === 'needs_manual_review'
                                  ? 'text-danger-fg'
                                  : 'text-warn-fg'
                            }`}
                          >
                            <bdi dir="ltr">{formatMoney(order.amount)}</bdi>{' '}
                            <span className="font-normal text-[11px] text-ink-muted">
                              {t('common.currency')}
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* Bottom Row: Config Username + Short ASCII ID + Status + Date */}
                      <div className="flex items-center justify-between gap-2 flex-wrap pt-1.5 border-t border-line/70 text-[11px] text-ink-muted">
                        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                          <Badge variant={orderStatusBadge.variant} dot size="xs">
                            {orderStatusBadge.label}
                          </Badge>
                          {order.configUsername && (
                            <bdi dir="ltr" className="font-mono text-ink-soft font-medium">
                              {order.configUsername}
                            </bdi>
                          )}
                          <button
                            type="button"
                            onClick={() => onCopyId(order.id, orderCopyKey)}
                            className="inline-flex items-center gap-1 font-mono text-[10.5px] px-1.5 h-5 rounded border border-line bg-surface hover:border-line-strong text-ink-soft cursor-pointer"
                            title={order.id}
                          >
                            <bdi dir="ltr">#{shortOrderId}</bdi>
                            {isCopied(orderCopyKey) ? (
                              <Check className="w-2.5 h-2.5 text-ok-fg" />
                            ) : (
                              <Copy className="w-2.5 h-2.5 opacity-60" />
                            )}
                          </button>
                        </div>
                        <bdi dir="ltr" className="tnum shrink-0">
                          {formatIsoDate(order.createdAt)}
                        </bdi>
                      </div>
                    </article>
                  );
                })
              )}
              {ordersCount > orders.length && orders.length > 0 && (
                <p className="text-[11px] text-center text-ink-muted tnum pt-1 m-0">
                  {t('admin.users.showingLatestOf', {
                    shown: formatNumber(orders.length),
                    total: formatNumber(ordersCount),
                  })}
                </p>
              )}
            </div>
          )}

          {/* Sub-tab 5: Receipts & Confirmed ForApp Card-to-Card Deposits */}
          {activeTab === 'receipts' && (
            <div className="space-y-2">
              {receipts.length === 0 ? (
                <p className="text-xs text-center py-8 m-0 text-ink-muted">
                  {t('admin.users.noReceipts')}
                </p>
              ) : (
                receipts.map((rec) => {
                  const isForAppAuto = rec.source === 'forapp_auto';
                  const isForAppManual = rec.source === 'forapp_manual';
                  const isForApp = isForAppAuto || isForAppManual;
                  const shortId = formatReceiptShortId(rec.id);

                  return (
                    <article
                      key={rec.id}
                      className="p-3 sm:p-3.5 rounded-tile border border-line bg-surface-2 space-y-2 text-xs"
                    >
                      {/* Row 1: Amount + Source & Status Badges */}
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="font-bold tnum text-sm text-ink">
                          <bdi dir="ltr">{formatMoney(rec.amount)}</bdi>{' '}
                          <span className="font-normal text-[11px] text-ink-muted">
                            {t('common.currency')}
                          </span>
                        </div>

                        <div className="flex items-center gap-1.5 flex-wrap">
                          {isForApp ? (
                            <Badge variant="info" size="xs">
                              <Zap className="w-3 h-3" />
                              <span>
                                {isForAppManual
                                  ? t('admin.receipts.badgeForAppManual')
                                  : t('admin.receipts.badgeForAppAuto')}
                              </span>
                            </Badge>
                          ) : (
                            <Badge variant="neutral" size="xs">
                              {t('admin.receipts.badgeManualReceipt')}
                            </Badge>
                          )}

                          <Badge
                            variant={
                              rec.status === 'approved'
                                ? 'success'
                                : rec.status === 'rejected'
                                  ? 'error'
                                  : rec.status === 'voided'
                                    ? 'neutral'
                                    : 'warning'
                            }
                            dot
                            size="xs"
                          >
                            {rec.status === 'approved'
                              ? t('common.statusApproved')
                              : rec.status === 'rejected'
                                ? t('common.statusRejected')
                                : rec.status === 'voided'
                                  ? t('common.statusVoided')
                                  : t('common.statusPending')}
                          </Badge>
                        </div>
                      </div>

                      {/* Row 2: Short ID + Bank/Card + Actions + Date */}
                      <div className="flex items-center justify-between gap-2 flex-wrap pt-1.5 border-t border-line/70 text-[11px] text-ink-muted">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <bdi dir="ltr" className="font-mono text-ink-soft">
                            #{shortId}
                          </bdi>
                          {rec.bankName && (
                            <>
                              <span className="opacity-40">·</span>
                              <span className="text-ink-soft">{rec.bankName}</span>
                            </>
                          )}
                          {rec.forappCode && rec.forappCode !== '000' && (
                            <>
                              <span className="opacity-40">·</span>
                              <span className="tnum">
                                {t('admin.receipts.forappCode')}:{' '}
                                <bdi dir="ltr" className="font-mono text-ink-soft">
                                  {rec.forappCode}
                                </bdi>
                              </span>
                            </>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5">
                          {rec.photoFileId && (
                            <button
                              type="button"
                              className="inline-flex items-center gap-1 text-[11px] px-2 h-6 rounded-ctl border press rs-focus cursor-pointer bg-brand-soft border-brand/25 hover:bg-brand/15 text-brand-fg"
                              onClick={() =>
                                setPhotoTarget({
                                  id: rec.id,
                                  mediaType: rec.mediaType ?? undefined,
                                })
                              }
                              title={t('admin.receipts.viewPhoto')}
                            >
                              <ImageIcon className="w-3 h-3" />
                              <span className="hidden sm:inline">
                                {t('admin.receipts.viewPhoto')}
                              </span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 text-[11px] px-2 h-6 rounded-ctl border press rs-focus cursor-pointer bg-surface border-line hover:border-line-strong text-ink-soft"
                            onClick={() =>
                              setReceiptDetailTarget({
                                id: rec.id,
                                telegramId: user.telegramId,
                                amount: rec.amount,
                                status: rec.status,
                                createdAt: rec.createdAt,
                                updatedAt: rec.updatedAt,
                                photoFileId: rec.photoFileId ?? undefined,
                                mediaType: rec.mediaType ?? undefined,
                                reviewedBy: rec.reviewedBy ?? null,
                                cardNumber: rec.cardNumber ?? null,
                                duplicateOfReceiptId: rec.duplicateOfReceiptId ?? null,
                                voidedAt: rec.voidedAt ?? null,
                                voidedBy: rec.voidedBy ?? null,
                                voidReason: rec.voidReason ?? null,
                                source: rec.source ?? 'manual_receipt',
                                bankName: rec.bankName ?? null,
                                forappCode: rec.forappCode ?? null,
                                matchedOrderId: rec.matchedOrderId ?? null,
                                rawBody: rec.rawBody ?? null,
                                cardSummary: rec.cardSummary ?? null,
                                user: {
                                  username: user.username,
                                  firstName: user.firstName,
                                  lastName: user.lastName,
                                  balance: user.balance,
                                },
                              })
                            }
                            title={t('admin.receipts.details')}
                          >
                            <Info className="w-3 h-3" />
                            <span>{t('admin.receipts.details')}</span>
                          </button>
                          <bdi dir="ltr" className="text-[10.5px] tnum">
                            {formatIsoDate(rec.createdAt)}
                          </bdi>
                        </div>
                      </div>
                    </article>
                  );
                })
              )}
              {receiptsCount > receipts.length && receipts.length > 0 && (
                <p className="text-[11px] text-center text-ink-muted tnum pt-1 m-0">
                  {t('admin.users.showingLatestOf', {
                    shown: formatNumber(receipts.length),
                    total: formatNumber(receiptsCount),
                  })}
                </p>
              )}
            </div>
          )}

          {/* Sub-tab 6: Audit Logs (Fully Localized Human-Readable Cards) */}
          {activeTab === 'audit' && (
            <div className="space-y-2">
              {auditLogs.length === 0 ? (
                <p className="text-xs text-center py-8 m-0 text-ink-muted">
                  {t('admin.users.noAuditLogs')}
                </p>
              ) : (
                auditLogs.map((entry) => {
                  const formatted = formatAuditEntry(entry, locale);
                  return (
                    <article
                      key={entry.id}
                      className="p-3 sm:p-3.5 rounded-tile border border-line bg-surface-2 space-y-2 text-xs"
                    >
                      <div className="flex items-start justify-between gap-2.5">
                        <div className="flex items-start gap-2.5 min-w-0">
                          <IconTile tone={formatted.tone} size="sm" className="shrink-0 mt-0.5">
                            <History />
                          </IconTile>
                          <div className="space-y-1 min-w-0">
                            <div className="font-semibold text-xs sm:text-sm text-ink leading-snug">
                              {formatted.title}
                            </div>
                            {(formatted.details.length > 0 || formatted.entityBadge) && (
                              <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
                                {formatted.entityBadge && (
                                  <span className="px-1.5 py-0.5 rounded bg-surface border border-line text-ink-soft font-medium">
                                    {formatted.entityBadge}
                                  </span>
                                )}
                                {formatted.details.map((detail, idx) => (
                                  <span
                                    key={`${entry.id}-d-${idx}`}
                                    className="px-1.5 py-0.5 rounded bg-surface-3/80 text-ink-soft tnum"
                                  >
                                    {detail}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-line/70 text-[11px] tnum text-ink-muted">
                        <span>
                          {formatted.isSystem
                            ? t('admin.users.auditActorSystem')
                            : t('admin.users.auditActor', {
                                id: formatId(entry.actorTelegramId),
                              })}
                        </span>
                        <bdi dir="ltr">{formatIsoDate(entry.createdAt)}</bdi>
                      </div>
                    </article>
                  );
                })
              )}
              {auditLogsCount > auditLogs.length && auditLogs.length > 0 && (
                <p className="text-[11px] text-center text-ink-muted tnum pt-1 m-0">
                  {t('admin.users.showingLatestOf', {
                    shown: formatNumber(auditLogs.length),
                    total: formatNumber(auditLogsCount),
                  })}
                </p>
              )}
            </div>
          )}
        </div>
      </Modal>

      <UserDirectMessageModal
        user={user}
        isOpen={isDmModalOpen}
        onClose={() => setIsDmModalOpen(false)}
        onSend={handleSendDirectMessage}
        loading={pendingActions.has('dm')}
      />

      <UserGroupAssignModal
        user={user}
        isOpen={isGroupModalOpen}
        onClose={() => setIsGroupModalOpen(false)}
        onSubmit={handleAssignGroupSubmit}
        loading={pendingActions.has('group')}
      />

      <UserConfigQrModal
        config={qrModalConfig}
        onClose={() => setQrModalConfig(null)}
        onCopy={onCopyId}
        isCopied={qrModalConfig ? isCopied(`qr-${qrModalConfig.id}`) : false}
      />

      {confirmModal && (
        <UserConfirmModal
          isOpen={Boolean(confirmModal)}
          onClose={() => setConfirmModal(null)}
          onConfirm={(reason) => void handleConfirmAction(reason)}
          loading={pendingActions.has(confirmModal.type)}
          title={
            confirmModal.type === 'ban'
              ? t('admin.users.banConfirmTitle')
              : confirmModal.type === 'unban'
                ? t('admin.users.unbanConfirmTitle')
                : confirmModal.type === 'reset-usage'
                  ? t('admin.users.resetTrafficConfirmTitle')
                  : confirmModal.type === 'disable-config'
                    ? t('admin.users.btnToggleDisable')
                    : t('admin.users.revokeConfirmTitle')
          }
          description={
            confirmModal.type === 'ban'
              ? t('admin.users.banConfirmDesc')
              : confirmModal.type === 'unban'
                ? t('admin.users.unbanConfirmDesc')
                : confirmModal.type === 'reset-usage'
                  ? t('admin.users.resetTrafficConfirmDesc')
                  : confirmModal.type === 'disable-config'
                    ? `${confirmModal.config?.configUsername ?? ''}`
                    : t('admin.users.revokeConfirmDesc')
          }
          confirmLabel={
            confirmModal.type === 'ban'
              ? t('admin.users.btnBan')
              : confirmModal.type === 'unban'
                ? t('admin.users.btnUnban')
                : confirmModal.type === 'reset-usage'
                  ? t('admin.users.btnResetTraffic')
                  : confirmModal.type === 'disable-config'
                    ? t('admin.users.btnToggleDisable')
                    : t('admin.users.btnRevokeSub')
          }
          variant={
            confirmModal.type === 'ban' || confirmModal.type === 'disable-config'
              ? 'danger'
              : confirmModal.type === 'unban'
                ? 'primary'
                : 'warning'
          }
          showReasonInput={confirmModal.type === 'ban'}
          reasonPlaceholder={t('admin.users.banReasonPlaceholder')}
        />
      )}

      <ConfigCreateEditModal
        isOpen={Boolean(configEditor)}
        mode={configEditor?.mode ?? 'create'}
        telegramId={user.telegramId}
        existingConfig={configEditor?.config ?? null}
        onClose={() => setConfigEditor(null)}
        onSaved={() => onRefreshDossier?.()}
        onNotify={notifyAction}
      />

      <AdminRenewConfigModal
        isOpen={Boolean(renewTargetConfig)}
        user={user}
        config={renewTargetConfig}
        onClose={() => setRenewTargetConfig(null)}
        onOpenBalanceModal={onOpenBalanceModal}
        onRenewed={() => onRefreshDossier?.()}
        onNotify={notifyAction}
      />

      {/* Admin Service Ownership Transfer Modal */}
      <Modal
        isOpen={Boolean(transferTargetConfig)}
        onClose={() => {
          if (!isTransferring) {
            setTransferTargetConfig(null);
            setTransferRecipient('');
          }
        }}
        busy={isTransferring}
        maxWidth="sm"
        icon={
          <IconTile tone="brand" size="sm">
            <ArrowLeftRight />
          </IconTile>
        }
        title={t('admin.users.transferModalTitle')}
        subtitle={
          transferTargetConfig
            ? t('admin.users.transferModalSubtitle', {
                username: transferTargetConfig.configUsername,
              })
            : undefined
        }
        footer={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="flex-1"
              disabled={isTransferring}
              onClick={() => {
                setTransferTargetConfig(null);
                setTransferRecipient('');
              }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              form="admin-config-transfer-form"
              variant="primary"
              size="sm"
              className="flex-1"
              loading={isTransferring}
              disabled={isTransferring || !transferRecipient.trim()}
            >
              {t('admin.users.transferConfirmBtn')}
            </Button>
          </div>
        }
      >
        <form
          id="admin-config-transfer-form"
          onSubmit={(e) => void handleTransferConfigSubmit(e)}
          className="space-y-3"
        >
          <div>
            <label
              htmlFor="admin-transfer-recipient-input"
              className="block text-xs font-medium text-ink-soft mb-1"
            >
              {t('admin.users.transferRecipientLabel')}
            </label>
            <Input
              id="admin-transfer-recipient-input"
              dir="ltr"
              value={transferRecipient}
              placeholder={t('admin.users.transferRecipientPlaceholder')}
              onChange={(e) => setTransferRecipient(e.target.value)}
            />
          </div>
          <p className="text-[11px] leading-relaxed text-warn-fg bg-warn-soft border border-warn/25 rounded-ctl p-2.5 m-0">
            {t('admin.users.transferWarning')}
          </p>
        </form>
      </Modal>

      <ReceiptDetailModal
        receipt={receiptDetailTarget}
        onClose={() => setReceiptDetailTarget(null)}
        onViewPhoto={(r) => {
          setReceiptDetailTarget(null);
          setPhotoTarget({ id: r.id, mediaType: r.mediaType });
        }}
      />

      <ReceiptPhotoModal
        photoUrl={
          photoTarget
            ? withBasePath(`/api/admin/receipts/${encodeURIComponent(photoTarget.id)}/photo`)
            : null
        }
        receiptId={photoTarget?.id ?? null}
        mediaType={photoTarget?.mediaType}
        onClose={() => setPhotoTarget(null)}
        onErrorNotify={handlePhotoError}
      />
    </>
  );
};
