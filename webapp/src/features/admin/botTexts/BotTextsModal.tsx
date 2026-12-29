import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowLeft,
  FileText,
  MousePointerClick,
  Search,
  X,
  RotateCcw,
  Check,
  Loader2,
  Sparkles,
  User,
  Shield,
  ChevronLeft,
  ChevronRight,
  Eye,
} from 'lucide-react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import { api } from '@/shared/lib/api.js';
import { mapApiErrorToMessage } from '@/shared/lib/errorMessages.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import type {
  BotTextAudience,
  BotTextCategoryId,
  BotTextItemDto,
  BotTextKind,
} from '@/shared/types/admin.js';
import { Modal } from '@/shared/components/ui/Modal.js';
import { Button } from '@/shared/components/ui/Button.js';
import { Card } from '@/shared/components/ui/Card.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { AlertBanner } from '@/shared/components/ui/AlertBanner.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';

interface BotTextsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

const CATEGORY_LABEL_KEYS: Record<BotTextCategoryId, string> = {
  user_home_nav: 'admin.botTexts.catUserHomeNav',
  user_shop_offers: 'admin.botTexts.catUserShopOffers',
  user_wallet: 'admin.botTexts.catUserWallet',
  user_services: 'admin.botTexts.catUserServices',
  admin_users_receipts: 'admin.botTexts.catAdminUsersReceipts',
  admin_sales_promos: 'admin.botTexts.catAdminSalesPromos',
  admin_panels_infra: 'admin.botTexts.catAdminPanelsInfra',
  admin_system_texts: 'admin.botTexts.catAdminSystemTexts',
};

function extractPlaceholders(value: string): string[] {
  const matches = value.matchAll(/\{([a-z0-9_]+)\}/giu);
  const found = new Set<string>();
  for (const m of matches) {
    if (m[1]) found.add(m[1]);
  }
  return [...found].sort();
}

function renderSamplePreview(item: BotTextItemDto, value: string, editLocale: 'fa' | 'en'): string {
  let out = value;
  for (const ph of item.placeholders) {
    const sample = editLocale === 'en' ? ph.sampleEn : ph.sampleFa;
    out = out.replaceAll(`{${ph.name}}`, sample);
  }
  return out;
}

export const BotTextsModal: React.FC<BotTextsModalProps> = ({ isOpen, onClose, onNotify }) => {
  const { t, locale: language, isRtl: isRTL } = useLanguage();
  const { formatNumber } = useFormatters();
  const { triggerHaptic } = useHaptic();
  const queryClient = useQueryClient();

  const [kind, setKind] = useState<BotTextKind>('message');
  const [audience, setAudience] = useState<BotTextAudience>('user');
  const [editLocale, setEditLocale] = useState<'fa' | 'en'>(language === 'en' ? 'en' : 'fa');
  const [filterMode, setFilterMode] = useState<'all' | 'essential' | 'customized'>('all');
  const [selectedCategory, setSelectedCategory] = useState<BotTextCategoryId | undefined>(
    undefined
  );
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [page, setPage] = useState(1);

  // Drill-in editor state
  const [editingItem, setEditingItem] = useState<BotTextItemDto | null>(null);
  const [draftValue, setDraftValue] = useState('');
  const [confirmReset, setConfirmReset] = useState(false);
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    if (!isOpen) {
      setEditingItem(null);
      setDraftValue('');
      setConfirmReset(false);
    }
  }, [isOpen]);

  const queryParams = useMemo(
    () => ({
      locale: editLocale,
      kind,
      audience,
      category: selectedCategory,
      filter: filterMode,
      search: debouncedSearch || undefined,
      page,
      limit: 25,
    }),
    [editLocale, kind, audience, selectedCategory, filterMode, debouncedSearch, page]
  );

  const { data, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: queryKeys.adminBotTexts(queryParams),
    queryFn: () => api.getAdminBotTexts(queryParams),
    enabled: isOpen,
    placeholderData: keepPreviousData,
  });

  const invalidateTexts = () => {
    void queryClient.invalidateQueries({ queryKey: ['admin', 'botTexts'] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.modulesSummary });
  };

  const saveMutation = useMutation({
    mutationFn: (payload: { key: string; locale: 'fa' | 'en'; value: string }) =>
      api.updateAdminBotText(payload.key, { locale: payload.locale, value: payload.value }),
    onSuccess: (res) => {
      setEditingItem(res.item);
      setDraftValue(res.item.currentValue);
      setConfirmReset(false);
      invalidateTexts();
      triggerHaptic('success');
      onNotify(t('admin.botTexts.savedNotify'), 'success');
    },
    onError: (err: unknown) => {
      triggerHaptic('error');
      onNotify(mapApiErrorToMessage(err, t), 'error');
    },
  });

  const resetMutation = useMutation({
    mutationFn: (payload: { key: string; locale: 'fa' | 'en' }) =>
      api.resetAdminBotText(payload.key, payload.locale),
    onSuccess: (res) => {
      setEditingItem(res.item);
      setDraftValue(res.item.currentValue);
      setConfirmReset(false);
      invalidateTexts();
      triggerHaptic('success');
      onNotify(t('admin.botTexts.resetNotify'), 'success');
    },
    onError: (err: unknown) => {
      triggerHaptic('error');
      onNotify(mapApiErrorToMessage(err, t), 'error');
    },
  });

  const handleKindChange = (nextKind: BotTextKind) => {
    if (nextKind === kind) return;
    triggerHaptic('selection');
    setKind(nextKind);
    setSelectedCategory(undefined);
    setFilterMode('all');
    setPage(1);
    setEditingItem(null);
  };

  const handleAudienceChange = (nextAudience: BotTextAudience) => {
    if (nextAudience === audience) return;
    triggerHaptic('selection');
    setAudience(nextAudience);
    setSelectedCategory(undefined);
    if (nextAudience === 'admin' && filterMode === 'essential') {
      setFilterMode('all');
    }
    setPage(1);
    setEditingItem(null);
  };

  const handleLocaleSwitch = (nextLocale: 'fa' | 'en') => {
    if (nextLocale === editLocale) return;
    triggerHaptic('selection');
    setEditLocale(nextLocale);
    setPage(1);
    if (editingItem) {
      // Switch active editor directly to the counterpart language seamlessly
      const swapped: BotTextItemDto = {
        ...editingItem,
        currentValue: editingItem.otherLocaleValue,
        otherLocaleValue: editingItem.currentValue,
        isCustomized: editingItem.otherLocaleCustomized,
        otherLocaleCustomized: editingItem.isCustomized,
      };
      setEditingItem(swapped);
      setDraftValue(swapped.currentValue);
      setConfirmReset(false);
      // Refresh exact defaultValue for new locale in background
      void api
        .getAdminBotTexts({
          locale: nextLocale,
          kind: editingItem.kind,
          audience: editingItem.audience,
          search: editingItem.key,
          limit: 10,
        })
        .then((res) => {
          const fresh = res.items.find((i) => i.key === editingItem.key);
          if (fresh) {
            setEditingItem(fresh);
            setDraftValue(fresh.currentValue);
          }
        })
        .catch(() => undefined);
    }
  };

  const openEditor = (item: BotTextItemDto) => {
    triggerHaptic('selection');
    setEditingItem(item);
    setDraftValue(item.currentValue);
    setConfirmReset(false);
  };

  const insertPlaceholder = (name: string) => {
    const token = `{${name}}`;
    const el = inputRef.current;
    if (el && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const next = `${draftValue.slice(0, start)}${token}${draftValue.slice(end)}`;
      setDraftValue(next);
      window.requestAnimationFrame(() => {
        el.focus();
        const pos = start + token.length;
        el.setSelectionRange(pos, pos);
      });
    } else {
      setDraftValue((prev) => `${prev}${token}`);
    }
    triggerHaptic('light');
  };

  // Real-time client validation for active editor item
  const liveValidation = useMemo(() => {
    if (!editingItem) return { valid: true, errors: [] as string[] };
    const trimmed = draftValue.trim();
    const errors: string[] = [];
    if (!trimmed) {
      errors.push(t('admin.botTexts.errorEmpty'));
    }
    if (editingItem.kind === 'button') {
      if (/[\r\n]/u.test(draftValue)) {
        errors.push(t('admin.botTexts.errorButtonMultiline'));
      }
      if ([...trimmed].length > editingItem.maxLength) {
        errors.push(t('admin.botTexts.errorButtonTooLong'));
      }
    } else if (trimmed.length > editingItem.maxLength) {
      errors.push(t('admin.botTexts.errorTooLong'));
    }
    const requiredPh = editingItem.placeholders.map((p) => p.name);
    const presentPh = extractPlaceholders(draftValue);
    const missing = requiredPh.filter((p) => !presentPh.includes(p));
    const extra = presentPh.filter((p) => !requiredPh.includes(p));
    if (missing.length > 0) {
      errors.push(
        t('admin.botTexts.missingPhLive', {
          list: missing.map((p) => `{${p}}`).join('، '),
        })
      );
    }
    if (extra.length > 0) {
      errors.push(
        t('admin.botTexts.extraPhLive', {
          list: extra.map((p) => `{${p}}`).join('، '),
        })
      );
    }
    return { valid: errors.length === 0, errors };
  }, [editingItem, draftValue, t]);

  if (!isOpen) return null;

  const counts = data?.counts;
  const items = data?.items ?? [];
  const pagination = data?.pagination ?? { page: 1, limit: 25, total: 0, totalPages: 1 };
  const categories = data?.categories ?? [];

  const msgTotal = counts ? counts.messageUser + counts.messageAdmin : 0;
  const btnTotal = counts ? counts.buttonUser + counts.buttonAdmin : 0;
  const activeUserCount = counts ? (kind === 'button' ? counts.buttonUser : counts.messageUser) : 0;
  const activeAdminCount = counts
    ? kind === 'button'
      ? counts.buttonAdmin
      : counts.messageAdmin
    : 0;
  const activeScopeCustomCount = counts
    ? kind === 'button'
      ? audience === 'user'
        ? counts.customizedButtonUser
        : counts.customizedButtonAdmin
      : audience === 'user'
        ? counts.customizedMessageUser
        : counts.customizedMessageAdmin
    : 0;

  const BackIcon = isRTL ? ArrowRight : ArrowLeft;
  const PrevIcon = isRTL ? ChevronRight : ChevronLeft;
  const NextIcon = isRTL ? ChevronLeft : ChevronRight;
  const isBusy = saveMutation.isPending || resetMutation.isPending;

  const resolveItemTitle = (item: BotTextItemDto): string => {
    const label = language === 'en' ? item.labelEn : item.labelFa;
    if (label) return label;
    const firstLine =
      item.currentValue
        .split('\n')
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? item.key;
    return firstLine.replace(/[*_`]/gu, '').slice(0, 72);
  };

  const resolveItemDesc = (item: BotTextItemDto): string | null =>
    language === 'en' ? item.descEn : item.descFa;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      busy={isBusy}
      title={t('admin.botTexts.title')}
      maxWidth="2xl"
    >
      <div className="space-y-4">
        {/* Header Card */}
        <Card padding="sm" className="flex items-start gap-3">
          <IconTile tone={kind === 'button' ? 'accent' : 'brand'} size="md">
            {kind === 'button' ? <MousePointerClick /> : <FileText />}
          </IconTile>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <p className="m-0 text-xs leading-relaxed text-ink-muted">
                {t('admin.botTexts.subtitle')}
              </p>
              {/* Compact Language Toggle */}
              <div
                role="tablist"
                aria-label="Edit language"
                className="inline-flex items-center rounded-xl bg-surface-muted/80 p-0.5 border border-line/70 shrink-0"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={editLocale === 'fa'}
                  onClick={() => handleLocaleSwitch('fa')}
                  className={`px-2.5 py-1 text-[11px] font-semibold rounded-lg transition-colors ${
                    editLocale === 'fa'
                      ? 'bg-brand text-white shadow-xs'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  {t('admin.botTexts.langFa')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={editLocale === 'en'}
                  onClick={() => handleLocaleSwitch('en')}
                  className={`px-2.5 py-1 text-[11px] font-semibold rounded-lg transition-colors ${
                    editLocale === 'en'
                      ? 'bg-brand text-white shadow-xs'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  {t('admin.botTexts.langEn')}
                </button>
              </div>
            </div>
          </div>
        </Card>

        {editingItem ? (
          /* ── Drill-In Editor View ────────────────────────────────────────── */
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  setEditingItem(null);
                  setConfirmReset(false);
                }}
              >
                <BackIcon className="w-4 h-4" />
                <span>{t('admin.botTexts.backToList')}</span>
              </Button>

              <div className="flex items-center gap-1.5 flex-wrap">
                <Badge variant={editingItem.kind === 'button' ? 'info' : 'primary'} size="xs">
                  {editingItem.kind === 'button'
                    ? t('admin.botTexts.kindButtons')
                    : t('admin.botTexts.kindMessages')}
                </Badge>
                <Badge variant={editingItem.audience === 'user' ? 'success' : 'neutral'} size="xs">
                  {editingItem.audience === 'user'
                    ? t('admin.botTexts.audienceUser')
                    : t('admin.botTexts.audienceAdmin')}
                </Badge>
                {editingItem.isCustomized ? (
                  <Badge variant="warning" size="xs" dot>
                    {t('admin.botTexts.badgeEdited')}
                  </Badge>
                ) : (
                  <Badge variant="neutral" size="xs">
                    {t('admin.botTexts.badgeDefault')}
                  </Badge>
                )}
              </div>
            </div>

            <Card padding="md" className="space-y-4">
              <div className="space-y-1">
                <h3 className="m-0 text-sm font-bold text-ink">{resolveItemTitle(editingItem)}</h3>
                {resolveItemDesc(editingItem) && (
                  <p className="m-0 text-xs text-ink-muted leading-relaxed">
                    {resolveItemDesc(editingItem)}
                  </p>
                )}
                <code
                  dir="ltr"
                  className="inline-block text-[11px] px-2 py-0.5 rounded-md bg-surface-muted text-ink-muted font-mono"
                >
                  {editLocale}.{editingItem.key}
                </code>
              </div>

              {/* Input / Textarea */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="bot-text-editor-input" className="text-xs font-semibold text-ink">
                    {t('admin.botTexts.valueLabel', {
                      lang:
                        editLocale === 'fa'
                          ? t('admin.botTexts.langFa')
                          : t('admin.botTexts.langEn'),
                    })}
                  </label>
                  <span
                    className={`text-[11px] font-mono ${
                      [...draftValue.trim()].length > editingItem.maxLength
                        ? 'text-danger-fg font-semibold'
                        : 'text-ink-muted'
                    }`}
                  >
                    {t('admin.botTexts.charsCount', {
                      current: formatNumber([...draftValue.trim()].length),
                      max: formatNumber(editingItem.maxLength),
                    })}
                  </span>
                </div>

                {editingItem.kind === 'button' ? (
                  <input
                    id="bot-text-editor-input"
                    ref={(el) => {
                      inputRef.current = el;
                    }}
                    type="text"
                    dir={editLocale === 'en' ? 'ltr' : 'rtl'}
                    value={draftValue}
                    onChange={(e) => setDraftValue(e.target.value)}
                    aria-describedby="bot-text-editor-hint"
                    className="w-full rounded-xl border border-line bg-surface px-3.5 py-2.5 text-sm text-ink focus:border-brand focus:outline-none"
                  />
                ) : (
                  <textarea
                    id="bot-text-editor-input"
                    ref={(el) => {
                      inputRef.current = el;
                    }}
                    rows={Math.min(10, Math.max(4, draftValue.split('\n').length + 1))}
                    dir={editLocale === 'en' ? 'ltr' : 'rtl'}
                    value={draftValue}
                    onChange={(e) => setDraftValue(e.target.value)}
                    aria-describedby="bot-text-editor-hint"
                    className="w-full rounded-xl border border-line bg-surface px-3.5 py-2.5 text-sm leading-relaxed text-ink focus:border-brand focus:outline-none resize-y"
                  />
                )}

                <p id="bot-text-editor-hint" className="m-0 text-[11px] text-ink-muted">
                  {editingItem.kind === 'button'
                    ? t('admin.botTexts.buttonValueHint', {
                        max: formatNumber(editingItem.maxLength),
                      })
                    : t('admin.botTexts.messageValueHint')}
                </p>
              </div>

              {/* Clickable Placeholders */}
              {editingItem.placeholders.length > 0 && (
                <div className="space-y-2 rounded-xl bg-surface-muted/60 p-3 border border-line/60">
                  <div className="text-[11px] font-semibold text-ink">
                    {t('admin.botTexts.placeholdersTitle')}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {editingItem.placeholders.map((ph) => {
                      const desc = language === 'en' ? ph.descEn : ph.descFa;
                      return (
                        <button
                          key={ph.name}
                          type="button"
                          onClick={() => insertPlaceholder(ph.name)}
                          title={desc}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-brand/25 bg-brand-soft/40 px-2.5 py-1 text-[11px] text-ink hover:bg-brand-soft/70 transition-colors"
                        >
                          <code dir="ltr" className="font-mono font-semibold text-brand-fg">
                            {`{${ph.name}}`}
                          </code>
                          <span className="text-ink-muted">{desc}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Live validation errors */}
              {!liveValidation.valid && (
                <AlertBanner tone="danger">
                  <div className="space-y-1">
                    {liveValidation.errors.map((errMsg) => (
                      <div key={errMsg}>{errMsg}</div>
                    ))}
                  </div>
                </AlertBanner>
              )}

              {/* Live Preview */}
              <div className="space-y-1.5 rounded-xl border border-line/70 bg-surface-muted/40 p-3">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-ink-muted">
                  <Eye className="w-3.5 h-3.5" />
                  <span>{t('admin.botTexts.previewTitle')}</span>
                </div>
                {editingItem.kind === 'button' ? (
                  <div className="space-y-1.5 pt-1">
                    <div className="text-[11px] text-ink-muted">
                      {t('admin.botTexts.buttonPreviewHint')}
                    </div>
                    <div className="flex justify-center py-1">
                      <span
                        dir={editLocale === 'en' ? 'ltr' : 'rtl'}
                        className="inline-flex items-center justify-center rounded-xl border border-brand/30 bg-brand-soft/70 px-5 py-2 text-xs font-semibold text-ink shadow-xs max-w-full truncate"
                      >
                        {renderSamplePreview(editingItem, draftValue || ' ', editLocale)}
                      </span>
                    </div>
                  </div>
                ) : (
                  <div
                    dir={editLocale === 'en' ? 'ltr' : 'rtl'}
                    className="whitespace-pre-wrap break-words rounded-lg bg-surface p-2.5 text-xs leading-relaxed text-ink border border-line/50"
                  >
                    {renderSamplePreview(editingItem, draftValue, editLocale)}
                  </div>
                )}
              </div>

              {/* Default Value & Counterpart Language Reference */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="rounded-xl border border-line/60 bg-surface-muted/30 p-2.5 space-y-1">
                  <div className="text-[11px] font-semibold text-ink-muted">
                    {t('admin.botTexts.defaultTitle')}
                  </div>
                  <div
                    dir={editLocale === 'en' ? 'ltr' : 'rtl'}
                    className="whitespace-pre-wrap break-words text-[11px] text-ink-muted max-h-24 overflow-y-auto"
                  >
                    {editingItem.defaultValue}
                  </div>
                </div>
                <div className="rounded-xl border border-line/60 bg-surface-muted/30 p-2.5 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-ink-muted">
                      {t('admin.botTexts.otherLangTitle', {
                        lang:
                          editLocale === 'fa'
                            ? t('admin.botTexts.langEn')
                            : t('admin.botTexts.langFa'),
                      })}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleLocaleSwitch(editLocale === 'fa' ? 'en' : 'fa')}
                      className="text-[11px] font-semibold text-brand-fg hover:underline"
                    >
                      {t('admin.botTexts.switchToLang', {
                        lang:
                          editLocale === 'fa'
                            ? t('admin.botTexts.langEn')
                            : t('admin.botTexts.langFa'),
                      })}
                    </button>
                  </div>
                  <div
                    dir={editLocale === 'fa' ? 'ltr' : 'rtl'}
                    className="whitespace-pre-wrap break-words text-[11px] text-ink-muted max-h-24 overflow-y-auto"
                  >
                    {editingItem.otherLocaleValue}
                  </div>
                </div>
              </div>

              {/* Action Buttons */}
              <div className="flex items-center justify-between gap-2 flex-wrap pt-2 border-t border-line/70">
                <div>
                  {editingItem.isCustomized &&
                    (confirmReset ? (
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          variant="danger"
                          size="sm"
                          disabled={isBusy}
                          onClick={() =>
                            resetMutation.mutate({ key: editingItem.key, locale: editLocale })
                          }
                        >
                          {resetMutation.isPending ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <RotateCcw className="w-3.5 h-3.5" />
                          )}
                          <span>{t('common.confirm')}</span>
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => setConfirmReset(false)}
                        >
                          {t('common.cancel')}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => setConfirmReset(true)}
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>{t('admin.botTexts.resetBtn')}</span>
                      </Button>
                    ))}
                </div>

                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={
                    isBusy ||
                    !liveValidation.valid ||
                    draftValue.trim() === editingItem.currentValue.trim()
                  }
                  onClick={() =>
                    saveMutation.mutate({
                      key: editingItem.key,
                      locale: editLocale,
                      value: draftValue,
                    })
                  }
                >
                  {saveMutation.isPending ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Check className="w-3.5 h-3.5" />
                  )}
                  <span>{t('admin.botTexts.saveBtn')}</span>
                </Button>
              </div>
            </Card>
          </div>
        ) : (
          /* ── Browse & Filter View ────────────────────────────────────────── */
          <div className="space-y-3">
            {/* Level 1: Messages vs Buttons */}
            <SegmentedControl<BotTextKind>
              value={kind}
              onChange={handleKindChange}
              options={[
                {
                  id: 'message',
                  label: t('admin.botTexts.kindMessages'),
                  icon: FileText,
                  count: msgTotal > 0 ? formatNumber(msgTotal) : undefined,
                  tone: 'brand',
                },
                {
                  id: 'button',
                  label: t('admin.botTexts.kindButtons'),
                  icon: MousePointerClick,
                  count: btnTotal > 0 ? formatNumber(btnTotal) : undefined,
                  tone: 'ok',
                },
              ]}
            />

            {/* Level 2: User UI vs Admin UI */}
            <SegmentedControl<BotTextAudience>
              value={audience}
              onChange={handleAudienceChange}
              options={[
                {
                  id: 'user',
                  label: t('admin.botTexts.audienceUser'),
                  icon: User,
                  count: activeUserCount > 0 ? formatNumber(activeUserCount) : undefined,
                  tone: 'brand',
                },
                {
                  id: 'admin',
                  label: t('admin.botTexts.audienceAdmin'),
                  icon: Shield,
                  count: activeAdminCount > 0 ? formatNumber(activeAdminCount) : undefined,
                  tone: 'default',
                },
              ]}
            />

            {/* Search Input */}
            <div className="relative">
              <Search
                className={`w-4 h-4 text-ink-muted absolute top-1/2 -translate-y-1/2 pointer-events-none ${
                  isRTL ? 'right-3.5' : 'left-3.5'
                }`}
              />
              <input
                type="search"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={t('admin.botTexts.searchPlaceholder')}
                className={`w-full rounded-xl border border-line bg-surface py-2 text-xs text-ink placeholder:text-ink-muted focus:border-brand focus:outline-none ${
                  isRTL ? 'pr-10 pl-9' : 'pl-10 pr-9'
                }`}
              />
              {searchInput && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    setSearchInput('');
                    setDebouncedSearch('');
                    setPage(1);
                  }}
                  className={`absolute top-1/2 -translate-y-1/2 p-1 text-ink-muted hover:text-ink ${
                    isRTL ? 'left-2' : 'right-2'
                  }`}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {/* Single-Row Scrollable Filter & Category Chips */}
            <div
              role="tablist"
              aria-label="Filter bot texts"
              className="flex items-center gap-1.5 overflow-x-auto pb-1 no-scrollbar flex-nowrap"
            >
              <button
                type="button"
                role="tab"
                aria-selected={filterMode === 'all' && !selectedCategory}
                onClick={() => {
                  setFilterMode('all');
                  setSelectedCategory(undefined);
                  setPage(1);
                }}
                className={`shrink-0 rounded-full px-3 py-1 text-[11px] font-semibold border transition-colors ${
                  filterMode === 'all' && !selectedCategory
                    ? 'bg-brand text-white border-brand'
                    : 'bg-surface border-line text-ink-muted hover:text-ink'
                }`}
              >
                {t('admin.botTexts.filterAll')}
              </button>

              {audience === 'user' && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={filterMode === 'essential' && !selectedCategory}
                  onClick={() => {
                    setFilterMode('essential');
                    setSelectedCategory(undefined);
                    setPage(1);
                  }}
                  className={`shrink-0 inline-flex items-center gap-1 rounded-full px-3 py-1 text-[11px] font-semibold border transition-colors ${
                    filterMode === 'essential' && !selectedCategory
                      ? 'bg-brand text-white border-brand'
                      : 'bg-surface border-line text-ink-muted hover:text-ink'
                  }`}
                >
                  <Sparkles className="w-3 h-3" />
                  <span>{t('admin.botTexts.filterEssential')}</span>
                </button>
              )}

              <button
                type="button"
                role="tab"
                aria-selected={filterMode === 'customized' && !selectedCategory}
                onClick={() => {
                  setFilterMode('customized');
                  setSelectedCategory(undefined);
                  setPage(1);
                }}
                className={`shrink-0 rounded-full px-3 py-1 text-[11px] font-semibold border transition-colors ${
                  filterMode === 'customized' && !selectedCategory
                    ? 'bg-warn text-white border-warn'
                    : 'bg-surface border-line text-ink-muted hover:text-ink'
                }`}
              >
                {t('admin.botTexts.filterCustomized')} ({formatNumber(activeScopeCustomCount)})
              </button>

              {categories.map((cat) => {
                const isSelected = selectedCategory === cat.id;
                const labelKey = CATEGORY_LABEL_KEYS[cat.id];
                return (
                  <button
                    key={cat.id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    onClick={() => {
                      setFilterMode('all');
                      setSelectedCategory(isSelected ? undefined : cat.id);
                      setPage(1);
                    }}
                    className={`shrink-0 rounded-full px-3 py-1 text-[11px] font-semibold border transition-colors ${
                      isSelected
                        ? 'bg-brand text-white border-brand'
                        : 'bg-surface border-line text-ink-muted hover:text-ink'
                    }`}
                  >
                    {t(labelKey as never)} ({formatNumber(cat.count)})
                  </button>
                );
              })}
            </div>

            {/* Error State */}
            {isError && (
              <AlertBanner
                tone="danger"
                action={
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    onClick={() => void refetch()}
                  >
                    {t('common.retry')}
                  </Button>
                }
              >
                {t('common.networkError')}
              </AlertBanner>
            )}

            {/* Loading / Items List */}
            {isLoading && items.length === 0 ? (
              <div className="flex items-center justify-center py-10 text-ink-muted gap-2 text-xs">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>{t('common.loading')}</span>
              </div>
            ) : items.length === 0 ? (
              <Card padding="lg" className="text-center space-y-1">
                <div className="text-sm font-semibold text-ink">
                  {t('admin.botTexts.emptyTitle')}
                </div>
                <p className="m-0 text-xs text-ink-muted">{t('admin.botTexts.emptyDesc')}</p>
              </Card>
            ) : (
              <div className={`space-y-2 ${isFetching ? 'opacity-75 transition-opacity' : ''}`}>
                {items.map((item) => {
                  const desc = resolveItemDesc(item);
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => openEditor(item)}
                      className="w-full text-start rounded-2xl border border-line/70 bg-surface p-3 hover:border-brand/40 hover:bg-surface-muted/30 transition-colors space-y-2"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          {item.kind === 'button' ? (
                            <div className="flex items-center gap-2 flex-wrap">
                              <span
                                dir={editLocale === 'en' ? 'ltr' : 'rtl'}
                                className="inline-flex items-center rounded-xl border border-brand/25 bg-brand-soft/60 px-3 py-1 text-xs font-semibold text-ink max-w-full truncate"
                              >
                                {item.currentValue}
                              </span>
                              {item.isEssential && (
                                <Badge variant="info" size="xs">
                                  {t('admin.botTexts.badgeEssential')}
                                </Badge>
                              )}
                            </div>
                          ) : (
                            <div className="text-xs font-bold text-ink line-clamp-1">
                              {resolveItemTitle(item)}
                            </div>
                          )}

                          {item.kind === 'message' && (
                            <p
                              dir={editLocale === 'en' ? 'ltr' : 'rtl'}
                              className="m-0 text-[11px] leading-relaxed text-ink-muted line-clamp-2 whitespace-pre-line"
                            >
                              {item.currentValue}
                            </p>
                          )}

                          {desc && (
                            <p className="m-0 text-[11px] text-ink-muted/90 line-clamp-1">{desc}</p>
                          )}
                        </div>

                        <div className="flex flex-col items-end gap-1 shrink-0">
                          {item.isCustomized ? (
                            <Badge variant="warning" size="xs" dot>
                              {t('admin.botTexts.badgeEdited')}
                            </Badge>
                          ) : (
                            <Badge variant="neutral" size="xs">
                              {t('admin.botTexts.editBtn')}
                            </Badge>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2 flex-wrap pt-1 border-t border-line/40">
                        <code
                          dir="ltr"
                          className="text-[10px] font-mono text-ink-muted truncate max-w-[65%]"
                        >
                          {item.key}
                        </code>
                        {item.placeholders.length > 0 && (
                          <div className="flex items-center gap-1 flex-wrap">
                            {item.placeholders.slice(0, 3).map((ph) => (
                              <span
                                key={ph.name}
                                dir="ltr"
                                className="rounded bg-surface-muted px-1.5 py-0.5 text-[10px] font-mono text-brand-fg"
                              >
                                {`{${ph.name}}`}
                              </span>
                            ))}
                            {item.placeholders.length > 3 && (
                              <span className="text-[10px] text-ink-muted">
                                +{formatNumber(item.placeholders.length - 3)}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Pagination Bar */}
            {pagination.totalPages > 1 && (
              <div className="flex items-center justify-between gap-2 pt-2 border-t border-line/70">
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={pagination.page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  <PrevIcon className="w-3.5 h-3.5" />
                </Button>
                <span className="text-[11px] text-ink-muted">
                  {t('admin.botTexts.paginationInfo', {
                    page: formatNumber(pagination.page),
                    totalPages: formatNumber(pagination.totalPages),
                    total: formatNumber(pagination.total),
                  })}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  disabled={pagination.page >= pagination.totalPages}
                  onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
                >
                  <NextIcon className="w-3.5 h-3.5" />
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
};
