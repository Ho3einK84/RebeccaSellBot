import React, { useEffect, useState } from 'react';
import { UserPlus, Trash2, Clock, Check, AlertCircle } from 'lucide-react';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Input, Select } from '@/shared/components/ui/Input.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { parseTopupAmountInput } from '@/shared/lib/formatters.js';
import { api } from '@/shared/lib/api.js';
import type { AdminUserGroupDto, PendingUsernameGrantDto } from '@/shared/types/admin.js';

interface AddUserModalProps {
  isOpen: boolean;
  onClose: () => void;
  onUserResolved?: (telegramId: number) => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

export const AddUserModal: React.FC<AddUserModalProps> = ({
  isOpen,
  onClose,
  onUserResolved,
  onNotify,
}) => {
  const { locale } = useLanguage();
  const { formatMoney, formatIsoDate } = useFormatters();
  const isFa = locale === 'fa';

  const [identifier, setIdentifier] = useState('');
  const [balanceStr, setBalanceStr] = useState('');
  const [groupId, setGroupId] = useState('');
  const [groupDaysStr, setGroupDaysStr] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [groups, setGroups] = useState<AdminUserGroupDto[]>([]);
  const [pendingGrants, setPendingGrants] = useState<PendingUsernameGrantDto[]>([]);
  const [loadingGrants, setLoadingGrants] = useState(false);

  const loadAuxData = async () => {
    setLoadingGrants(true);
    try {
      const [gRes, pRes] = await Promise.all([
        api.getAdminUserGroups().catch(() => ({ groups: [] })),
        api.getPendingUsernameGrants(false).catch(() => ({ grants: [] })),
      ]);
      setGroups(gRes.groups ?? []);
      setPendingGrants(pRes.grants ?? []);
    } finally {
      setLoadingGrants(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      setError(null);
      void loadAuxData();
    } else {
      setIdentifier('');
      setBalanceStr('');
      setGroupId('');
      setGroupDaysStr('');
      setNote('');
      setError(null);
    }
  }, [isOpen]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = identifier.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const initialBalance = balanceStr.trim() ? parseTopupAmountInput(balanceStr) : 0;
      const groupDurationDays = groupDaysStr.trim() ? Number.parseInt(groupDaysStr, 10) : null;
      const res = await api.createOrGrantUser({
        identifier: trimmed,
        initialBalance,
        groupId: groupId || null,
        groupDurationDays:
          groupDurationDays && Number.isSafeInteger(groupDurationDays) && groupDurationDays > 0
            ? groupDurationDays
            : null,
        note: note.trim() || null,
      });

      if (res.mode === 'existing_user' || res.mode === 'created_by_id') {
        onNotify(
          res.mode === 'existing_user'
            ? isFa
              ? 'کاربر پیدا شد و تغییرات اعمال گردید'
              : 'Existing user updated'
            : isFa
              ? 'کاربر با شناسه تلگرام ثبت شد'
              : 'User created by Telegram ID',
          'success'
        );
        if (res.user?.telegramId) {
          onUserResolved?.(res.user.telegramId);
        }
        onClose();
      } else {
        onNotify(
          isFa
            ? 'پیش‌ثبت برای @username انجام شد و با اولین /start خودکار اعمال می‌شود'
            : 'Pre-registered for @username — will auto-apply on first /start',
          'success'
        );
        setIdentifier('');
        setBalanceStr('');
        setGroupId('');
        setGroupDaysStr('');
        setNote('');
        await loadAuxData();
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : isFa ? 'خطا در ثبت کاربر' : 'Operation failed');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteGrant = async (id: string) => {
    try {
      await api.deletePendingUsernameGrant(id);
      setPendingGrants((prev) => prev.filter((g) => g.id !== id));
      onNotify(isFa ? 'پیش‌ثبت حذف شد' : 'Pending grant deleted', 'success');
    } catch {
      onNotify(isFa ? 'حذف ناموفق بود' : 'Failed to delete', 'error');
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      maxWidth="lg"
      title={isFa ? 'افزودن / پیش‌ثبت کاربر با یوزرنیم' : 'Add / Pre-register User'}
      subtitle={
        isFa
          ? 'اگر کاربر هنوز ربات را استارت نزده باشد، با اولین /start خودکار متصل می‌شود'
          : 'Pre-registered @username grants auto-claim on first /start'
      }
      icon={
        <IconTile tone="brand" size="sm">
          <UserPlus />
        </IconTile>
      }
      footer={
        <div className="flex items-center gap-2">
          <Button type="button" variant="secondary" className="flex-1" onClick={onClose}>
            {isFa ? 'بستن' : 'Close'}
          </Button>
          <Button
            type="submit"
            form="add-user-grant-form"
            variant="primary"
            className="flex-1"
            loading={submitting}
            disabled={!identifier.trim() || submitting}
          >
            <Check className="w-3.5 h-3.5" />
            <span>{isFa ? 'ثبت / اعمال' : 'Save / Apply'}</span>
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <form id="add-user-grant-form" onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
          <div className="space-y-1">
            <label className="text-xs font-semibold text-ink block">
              {isFa
                ? 'یوزرنیم تلگرام (@username) یا آیدی عددی'
                : 'Telegram @username or numeric ID'}
            </label>
            <Input
              dir="ltr"
              required
              placeholder="@username or 123456789"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-xs font-semibold text-ink block">
                {isFa ? 'اعتبار اولیه (تومان - اختیاری)' : 'Initial Balance (optional)'}
              </label>
              <Input
                dir="ltr"
                inputMode="numeric"
                placeholder="0"
                value={balanceStr}
                onChange={(e) => setBalanceStr(e.target.value)}
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-semibold text-ink block">
                {isFa ? 'گروه کاربری / VIP (اختیاری)' : 'User Group / VIP (optional)'}
              </label>
              <Select value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                <option value="">{isFa ? '— بدون تغییر گروه —' : '— None —'}</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.badge ? `${g.badge} ` : ''}
                    {g.name}
                  </option>
                ))}
              </Select>
            </div>
          </div>

          {groupId && (
            <div className="space-y-1">
              <label className="text-xs font-semibold text-ink block">
                {isFa
                  ? 'مدت عضویت گروه (روز - خالی = نامحدود)'
                  : 'Group Duration (days, empty = unlimited)'}
              </label>
              <Input
                dir="ltr"
                inputMode="numeric"
                placeholder="30"
                value={groupDaysStr}
                onChange={(e) => setGroupDaysStr(e.target.value)}
              />
            </div>
          )}

          <div className="space-y-1">
            <label className="text-xs font-semibold text-ink block">
              {isFa ? 'یادداشت (اختیاری)' : 'Note (optional)'}
            </label>
            <Input
              placeholder={isFa ? 'مثلاً هدیه مشتری جدید' : 'e.g. Welcome credit'}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>

          {error && (
            <div className="p-2.5 rounded-tile border border-danger/30 bg-danger-soft text-xs text-danger-fg flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}
        </form>

        {/* Pending unclaimed @username grants list */}
        <div className="pt-3 border-t border-line space-y-2">
          <div className="flex items-center justify-between text-xs font-semibold text-ink-soft">
            <span className="inline-flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-brand-fg" />
              <span>
                {isFa ? 'در انتظار اولین استارت (/start)' : 'Pending First /start Grants'}
              </span>
            </span>
            <Badge variant="neutral" size="xs">
              {pendingGrants.length}
            </Badge>
          </div>

          {loadingGrants ? (
            <p className="text-xs text-ink-muted text-center py-3 m-0">
              {isFa ? 'در حال بارگذاری...' : 'Loading...'}
            </p>
          ) : pendingGrants.length === 0 ? (
            <p className="text-xs text-ink-muted text-center py-3 m-0">
              {isFa ? 'هیچ پیش‌ثبت معلقی وجود ندارد.' : 'No pending username grants.'}
            </p>
          ) : (
            <div className="space-y-1.5 max-h-48 overflow-y-auto">
              {pendingGrants.map((g) => (
                <div
                  key={g.id}
                  className="p-2.5 rounded-ctl border border-line bg-surface-2 flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <bdi dir="ltr" className="font-mono font-semibold text-brand-fg">
                        @{g.usernameLower}
                      </bdi>
                      {g.initialBalance > 0 && (
                        <Badge variant="success" size="xs">
                          +{formatMoney(g.initialBalance)}
                        </Badge>
                      )}
                      {g.groupId && (
                        <Badge variant="info" size="xs">
                          {groups.find((gr) => gr.id === g.groupId)?.name ?? g.groupId}
                        </Badge>
                      )}
                    </div>
                    <div className="text-[10.5px] text-ink-muted truncate">
                      {formatIsoDate(g.createdAt)}
                      {g.note ? ` · ${g.note}` : ''}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleDeleteGrant(g.id)}
                    className="w-7 h-7 rounded-ctl border border-danger/25 bg-danger-soft text-danger-fg inline-flex items-center justify-center shrink-0 cursor-pointer"
                    aria-label="Delete"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
};
