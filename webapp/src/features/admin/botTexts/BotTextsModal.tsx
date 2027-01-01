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
  Copy,
  Loader2,
  Sparkles,
  User,
  Shield,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Eye,
  Bold,
  Italic,
  Code2,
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

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

export function validateTelegramMarkdownClient(text: string): boolean {
  if (!text) return true;
  // Match backend `validateTemplateMarkdown`: ignore underscores inside `{snake_case}` placeholders
  const normalized = text.replace(/\{[a-z0-9_]+\}/giu, 'X');
  let inBacktick = false;
  let inAsterisk = false;
  let inUnderscore = false;
  let inLinkText = false;

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '`') {
      if (inBacktick || !isEscapedAt(normalized, i)) {
        inBacktick = !inBacktick;
      }
      continue;
    }
    if (inBacktick) continue;
    if (ch === '*') {
      if (!inAsterisk && isEscapedAt(normalized, i)) continue;
      inAsterisk = !inAsterisk;
    } else if (ch === '_') {
      if (!inUnderscore && isEscapedAt(normalized, i)) continue;
      inUnderscore = !inUnderscore;
    } else if (ch === '[') {
      if (isEscapedAt(normalized, i)) continue;
      inLinkText = true;
    } else if (ch === ']') {
      if (isEscapedAt(normalized, i)) continue;
      inLinkText = false;
    }
  }
  return !inBacktick && !inAsterisk && !inUnderscore && !inLinkText;
}

function renderSamplePreview(item: BotTextItemDto, value: string, editLocale: 'fa' | 'en'): string {
  let out = value;
  for (const ph of item.placeholders) {
    const sample = editLocale === 'en' ? ph.sampleEn : ph.sampleFa;
    out = out.replaceAll(`{${ph.name}}`, sample);
  }
  return out;
}

/**
 * Safely render Telegram Markdown v1 (*bold*, _italic_, `code`, ```pre```, [text](url))
 * into React elements with zero dangerouslySetInnerHTML so live preview matches Telegram.
 */
function renderTelegramMarkdownNodes(text: string): React.ReactNode[] {
  const tokenRe =
    /(```[\s\S]*?```|`[^`\n]+`|\*[^*\n]+\*|_[^_\n]+_|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/gu;
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let keyCounter = 0;

  for (const match of text.matchAll(tokenRe)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      nodes.push(text.slice(lastIndex, idx).replace(/\\([*_`[])/gu, '$1'));
    }
    const token = match[0];
    keyCounter += 1;
    if (token.startsWith('```') && token.endsWith('```')) {
      const inner = token.slice(3, -3).replace(/^\n/u, '');
      nodes.push(
        <pre
          key={`md-pre-${keyCounter}`}
          dir="ltr"
          className="my-1 rounded-lg bg-surface-3/80 px-2.5 py-1.5 font-mono text-[11px] overflow-x-auto"
        >
          {inner}
        </pre>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={`md-code-${keyCounter}`}
          dir="ltr"
          className="rounded bg-surface-3/90 px-1.5 py-0.5 font-mono text-[11px] text-brand-fg"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      if (isEscapedAt(text, idx)) {
        nodes.push(token.replace(/\\([*_`[])/gu, '$1'));
      } else {
        nodes.push(
          <strong key={`md-b-${keyCounter}`} className="font-bold text-ink">
            {token.slice(1, -1)}
          </strong>
        );
      }
    } else if (token.startsWith('_') && token.endsWith('_')) {
      const prevChar = idx > 0 ? text[idx - 1] : '';
      const nextChar = text[idx + token.length] ?? '';
      const inner = token.slice(1, -1);
      const isIdentifier =
        isEscapedAt(text, idx) ||
        inner.includes('_') ||
        (prevChar !== '' && /[\p{L}\p{N}]/u.test(prevChar)) ||
        (nextChar !== '' && /[\p{L}\p{N}]/u.test(nextChar));
      if (isIdentifier) {
        nodes.push(token);
      } else {
        nodes.push(
          <em key={`md-i-${keyCounter}`} className="italic">
            {inner}
          </em>
        );
      }
    } else if (match[2] && match[3]) {
      nodes.push(
        <span key={`md-a-${keyCounter}`} className="text-brand-fg underline decoration-brand/50">
          {match[2]}
        </span>
      );
    } else {
      nodes.push(token);
    }
    lastIndex = idx + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex).replace(/\\([*_`[])/gu, '$1'));
  }

  return nodes;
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
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);
  const [switchingLocale, setSwitchingLocale] = useState(false);
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const localeSwitchSeqRef = useRef(0);
  const editingKeyRef = useRef<string | null>(null);
  const draftEditedSinceSwitchRef = useRef(false);

  const cancelPendingLocaleSwitch = () => {
    localeSwitchSeqRef.current += 1;
    draftEditedSinceSwitchRef.current = false;
    setSwitchingLocale(false);
  };

  useEffect(() => {
    editingKeyRef.current = editingItem?.key ?? null;
  }, [editingItem]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    if (!isOpen) {
      cancelPendingLocaleSwitch();
      editingKeyRef.current = null;
      setEditingItem(null);
      setDraftValue('');
      setConfirmReset(false);
      setConfirmDiscard(false);
      setCopiedKey(false);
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
      setConfirmDiscard(false);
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
      setConfirmDiscard(false);
      invalidateTexts();
      triggerHaptic('success');
      onNotify(t('admin.botTexts.resetNotify'), 'success');
    },
    onError: (err: unknown) => {
      triggerHaptic('error');
      onNotify(mapApiErrorToMessage(err, t), 'error');
    },
  });

  const isDirty = Boolean(editingItem && draftValue.trim() !== editingItem.currentValue.trim());

  const handleKindChange = (nextKind: BotTextKind) => {
    if (nextKind === kind) return;
    triggerHaptic('selection');
    cancelPendingLocaleSwitch();
    editingKeyRef.current = null;
    setKind(nextKind);
    setSelectedCategory(undefined);
    setFilterMode('all');
    setPage(1);
    setEditingItem(null);
  };

  const handleAudienceChange = (nextAudience: BotTextAudience) => {
    if (nextAudience === audience) return;
    triggerHaptic('selection');
    cancelPendingLocaleSwitch();
    editingKeyRef.current = null;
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
    setConfirmReset(false);
    setConfirmDiscard(false);

    if (editingItem) {
      const targetKey = editingItem.key;
      const swapped: BotTextItemDto = {
        ...editingItem,
        currentValue: editingItem.otherLocaleValue,
        defaultValue: editingItem.otherLocaleDefaultValue ?? editingItem.defaultValue,
        otherLocaleValue: editingItem.currentValue,
        otherLocaleDefaultValue: editingItem.defaultValue,
        isCustomized: editingItem.otherLocaleCustomized,
        otherLocaleCustomized: editingItem.isCustomized,
      };
      setEditingItem(swapped);
      setDraftValue(swapped.currentValue);
      draftEditedSinceSwitchRef.current = false;
      const seq = ++localeSwitchSeqRef.current;
      setSwitchingLocale(true);
      void api
        .getAdminBotTextItem(targetKey, nextLocale)
        .then((res) => {
          if (localeSwitchSeqRef.current !== seq || editingKeyRef.current !== targetKey) return;
          setEditingItem(res.item);
          if (!draftEditedSinceSwitchRef.current) {
            setDraftValue(res.item.currentValue);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (localeSwitchSeqRef.current === seq) {
            setSwitchingLocale(false);
          }
        });
    }
  };

  const openEditor = (item: BotTextItemDto) => {
    triggerHaptic('selection');
    cancelPendingLocaleSwitch();
    editingKeyRef.current = item.key;
    setEditingItem(item);
    setDraftValue(item.currentValue);
    setConfirmReset(false);
    setConfirmDiscard(false);
    setCopiedKey(false);
  };

  const handleExitEditor = () => {
    if (isDirty && !confirmDiscard) {
      triggerHaptic('warning');
      setConfirmDiscard(true);
      return;
    }
    triggerHaptic('light');
    cancelPendingLocaleSwitch();
    editingKeyRef.current = null;
    setEditingItem(null);
    setDraftValue('');
    setConfirmReset(false);
    setConfirmDiscard(false);
  };

  const insertAtCursor = (before: string, after = '') => {
    draftEditedSinceSwitchRef.current = true;
    const el = inputRef.current;
    if (el && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const selected = draftValue.slice(start, end);
      const next = `${draftValue.slice(0, start)}${before}${selected}${after}${draftValue.slice(end)}`;
      setDraftValue(next);
      window.requestAnimationFrame(() => {
        el.focus();
        const cursorPos = selected
          ? start + before.length + selected.length + after.length
          : start + before.length;
        el.setSelectionRange(cursorPos, cursorPos);
      });
    } else {
      setDraftValue((prev) => `${prev}${before}${after}`);
    }
    triggerHaptic('light');
  };

  const copyTechnicalKey = () => {
    if (!editingItem) return;
    const text = `${editLocale}.${editingItem.key}`;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => undefined);
    }
    setCopiedKey(true);
    triggerHaptic('light');
    window.setTimeout(() => setCopiedKey(false), 1600);
  };

  const presentPlaceholders = useMemo(() => new Set(extractPlaceholders(draftValue)), [draftValue]);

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
    } else {
      if (trimmed.length > editingItem.maxLength) {
        errors.push(t('admin.botTexts.errorTooLong'));
      }
      if (
        trimmed &&
        validateTelegramMarkdownClient(editingItem.defaultValue) &&
        !validateTelegramMarkdownClient(trimmed)
      ) {
        errors.push(t('admin.botTexts.errorInvalidMarkdown'));
      }
    }
    const requiredPh = editingItem.placeholders.map((p) => p.name);
    const presentPh = [...presentPlaceholders];
    const missing = requiredPh.filter((p) => !presentPlaceholders.has(p));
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
  }, [editingItem, draftValue, presentPlaceholders, t]);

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

  const localeSwitcher = (
    <div
      role="tablist"
      aria-label="Edit language"
      className="inline-flex items-center rounded-xl bg-surface-muted/90 p-0.5 border border-line/70 shrink-0"
    >
      <button
        type="button"
        role="tab"
        aria-selected={editLocale === 'fa'}
        disabled={switchingLocale || isBusy}
        onClick={() => handleLocaleSwitch('fa')}
        className={`px-2 py-1 text-[11px] font-semibold rounded-lg transition-colors cursor-pointer ${
          editLocale === 'fa' ? 'bg-brand text-white shadow-xs' : 'text-ink-muted hover:text-ink'
        }`}
      >
        FA
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={editLocale === 'en'}
        disabled={switchingLocale || isBusy}
        onClick={() => handleLocaleSwitch('en')}
        className={`px-2 py-1 text-[11px] font-semibold rounded-lg transition-colors cursor-pointer ${
          editLocale === 'en' ? 'bg-brand text-white shadow-xs' : 'text-ink-muted hover:text-ink'
        }`}
      >
        EN
      </button>
    </div>
  );

  const customHeader = editingItem ? (
    <div className="flex items-center justify-between gap-2 min-w-0">
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <button
          type="button"
          onClick={handleExitEditor}
          aria-label={t('admin.botTexts.backToList')}
          className="rs-touch-hit w-8 h-8 rounded-full inline-flex items-center justify-center border border-line/80 bg-surface-2 text-ink-soft hover:text-ink hover:bg-surface-3 shrink-0 cursor-pointer"
        >
          <BackIcon className="w-4 h-4" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 min-w-0">
            <h3 className="m-0 text-sm font-bold text-ink truncate">
              {resolveItemTitle(editingItem)}
            </h3>
            {editingItem.isCustomized && (
              <Badge variant="warning" size="xs" dot className="shrink-0">
                {t('admin.botTexts.badgeEdited')}
              </Badge>
            )}
          </div>
          <div className="text-[11px] text-ink-muted truncate">
            {editingItem.kind === 'button'
              ? t('admin.botTexts.kindButtons')
              : t('admin.botTexts.kindMessages')}{' '}
            ·{' '}
            {editingItem.audience === 'user'
              ? t('admin.botTexts.audienceUser')
              : t('admin.botTexts.audienceAdmin')}
          </div>
        </div>
      </div>
      {localeSwitcher}
    </div>
  ) : (
    <div className="flex items-center justify-between gap-2.5 min-w-0">
      <div className="flex items-center gap-3 min-w-0 flex-1">
        <IconTile tone="accent" size="sm">
          <FileText />
        </IconTile>
        <div className="min-w-0 flex-1">
          <h3 className="m-0 font-semibold text-[15px] sm:text-base text-ink leading-[1.35] truncate">
            {t('admin.botTexts.title')}
          </h3>
          <div className="mt-0.5 text-[11.5px] text-ink-muted leading-snug truncate">
            {t('admin.botTexts.subtitle')}
          </div>
        </div>
      </div>
      {localeSwitcher}
    </div>
  );

  const modalFooter = editingItem ? (
    <div className="flex items-center justify-between gap-2 flex-wrap">
      <div className="flex items-center gap-1.5">
        {editingItem.isCustomized ? (
          confirmReset ? (
            <>
              <Button
                type="button"
                variant="danger"
                size="sm"
                disabled={isBusy}
                onClick={() => resetMutation.mutate({ key: editingItem.key, locale: editLocale })}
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
            </>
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
          )
        ) : isDirty ? (
          <span className="text-[11px] font-medium text-warn-fg">
            {t('admin.botTexts.unsavedHint')}
          </span>
        ) : null}
      </div>

      <Button
        type="button"
        variant="primary"
        size="sm"
        disabled={isBusy || !liveValidation.valid || !isDirty}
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
  ) : pagination.totalPages > 1 ? (
    <div className="flex items-center justify-between gap-2">
      <Button
        type="button"
        size="xs"
        variant="secondary"
        disabled={pagination.page <= 1}
        onClick={() => setPage((p) => Math.max(1, p - 1))}
      >
        <PrevIcon className="w-3.5 h-3.5" />
      </Button>
      <span className="text-[11px] text-ink-muted tnum">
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
  ) : undefined;

  const sampleRendered = editingItem
    ? renderSamplePreview(editingItem, draftValue, editLocale)
    : '';

  return (
    <Modal
      isOpen={isOpen}
      onClose={editingItem ? handleExitEditor : onClose}
      busy={isBusy}
      customHeader={customHeader}
      ariaLabel={t('admin.botTexts.title')}
      footer={modalFooter}
      maxWidth="2xl"
    >
      <div className="space-y-3.5">
        {editingItem ? (
          /* ── Drill-In Editor View ────────────────────────────────────────── */
          <div className="space-y-3.5">
            {/* Unsaved discard warning */}
            {confirmDiscard && (
              <AlertBanner
                tone="warn"
                action={
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="danger"
                      onClick={() => {
                        cancelPendingLocaleSwitch();
                        editingKeyRef.current = null;
                        setEditingItem(null);
                        setDraftValue('');
                        setConfirmDiscard(false);
                        setConfirmReset(false);
                      }}
                    >
                      {t('common.confirm')}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="secondary"
                      onClick={() => setConfirmDiscard(false)}
                    >
                      {t('common.cancel')}
                    </Button>
                  </div>
                }
              >
                {t('admin.botTexts.discardConfirm')}
              </AlertBanner>
            )}

            {/* Meta Description + Copyable Technical Key */}
            <div className="flex items-center justify-between gap-2 flex-wrap">
              {resolveItemDesc(editingItem) ? (
                <p className="m-0 text-xs text-ink-muted leading-relaxed flex-1 min-w-0">
                  {resolveItemDesc(editingItem)}
                </p>
              ) : (
                <span />
              )}
              <button
                type="button"
                onClick={copyTechnicalKey}
                className="inline-flex items-center gap-1.5 rounded-lg border border-line/70 bg-surface-2 px-2 py-1 text-[11px] font-mono text-ink-muted hover:text-ink transition-colors cursor-pointer shrink-0"
              >
                <span dir="ltr">
                  {editLocale}.{editingItem.key}
                </span>
                {copiedKey ? (
                  <Check className="w-3 h-3 text-ok-fg" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
              </button>
            </div>

            {/* Editor Input / Textarea + Formatting Bar */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <label htmlFor="bot-text-editor-input" className="text-xs font-semibold text-ink">
                  {t('admin.botTexts.valueLabel', {
                    lang:
                      editLocale === 'fa' ? t('admin.botTexts.langFa') : t('admin.botTexts.langEn'),
                  })}
                </label>

                <div className="flex items-center gap-2">
                  {editingItem.kind === 'message' && (
                    <div className="inline-flex items-center gap-1 rounded-lg border border-line/70 bg-surface-2 p-0.5">
                      <button
                        type="button"
                        title={t('admin.botTexts.fmtBold')}
                        aria-label={t('admin.botTexts.fmtBold')}
                        onClick={() => insertAtCursor('*', '*')}
                        className="p-1 rounded text-ink-soft hover:text-ink hover:bg-surface-3 cursor-pointer"
                      >
                        <Bold className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        title={t('admin.botTexts.fmtItalic')}
                        aria-label={t('admin.botTexts.fmtItalic')}
                        onClick={() => insertAtCursor('_', '_')}
                        className="p-1 rounded text-ink-soft hover:text-ink hover:bg-surface-3 cursor-pointer"
                      >
                        <Italic className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        title={t('admin.botTexts.fmtCode')}
                        aria-label={t('admin.botTexts.fmtCode')}
                        onClick={() => insertAtCursor('`', '`')}
                        className="p-1 rounded text-ink-soft hover:text-ink hover:bg-surface-3 cursor-pointer"
                      >
                        <Code2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                  <span
                    className={`text-[11px] font-mono tnum ${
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
              </div>

              {editingItem.kind === 'button' ? (
                <input
                  id="bot-text-editor-input"
                  name="botTextValue"
                  ref={(el) => {
                    inputRef.current = el;
                  }}
                  type="text"
                  dir={editLocale === 'en' ? 'ltr' : 'rtl'}
                  value={draftValue}
                  aria-invalid={!liveValidation.valid || undefined}
                  aria-describedby="bot-text-editor-hint"
                  onChange={(e) => {
                    draftEditedSinceSwitchRef.current = true;
                    setDraftValue(e.target.value);
                    if (confirmDiscard) setConfirmDiscard(false);
                  }}
                  className="w-full rounded-xl border border-line bg-surface-2 px-3.5 py-2.5 text-base sm:text-sm text-ink focus:border-brand rs-focus"
                />
              ) : (
                <textarea
                  id="bot-text-editor-input"
                  name="botTextValue"
                  ref={(el) => {
                    inputRef.current = el;
                  }}
                  rows={Math.min(9, Math.max(4, draftValue.split('\n').length + 1))}
                  dir={editLocale === 'en' ? 'ltr' : 'rtl'}
                  value={draftValue}
                  aria-invalid={!liveValidation.valid || undefined}
                  aria-describedby="bot-text-editor-hint"
                  onChange={(e) => {
                    draftEditedSinceSwitchRef.current = true;
                    setDraftValue(e.target.value);
                    if (confirmDiscard) setConfirmDiscard(false);
                  }}
                  className="w-full rounded-xl border border-line bg-surface-2 px-3.5 py-2.5 text-base sm:text-sm leading-relaxed text-ink focus:border-brand rs-focus resize-y"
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

            {/* Clickable Required Placeholders with Live Present/Missing Indicator */}
            {editingItem.placeholders.length > 0 && (
              <div className="space-y-1.5 rounded-xl bg-surface-2 p-3 border border-line/70">
                <div className="text-[11px] font-semibold text-ink">
                  {t('admin.botTexts.placeholdersTitle')}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {editingItem.placeholders.map((ph) => {
                    const desc = language === 'en' ? ph.descEn : ph.descFa;
                    const isPresent = presentPlaceholders.has(ph.name);
                    return (
                      <button
                        key={ph.name}
                        type="button"
                        onClick={() => insertAtCursor(`{${ph.name}}`)}
                        title={desc}
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] transition-colors cursor-pointer ${
                          isPresent
                            ? 'border-ok/35 bg-ok-soft/40 text-ink hover:bg-ok-soft/65'
                            : 'border-danger/45 bg-danger-soft/40 text-danger-fg hover:bg-danger-soft/65'
                        }`}
                      >
                        {isPresent && <Check className="w-3 h-3 text-ok-fg shrink-0" />}
                        <code dir="ltr" className="font-mono font-semibold">
                          {`{${ph.name}}`}
                        </code>
                        <span className="text-ink-muted">{desc}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Live Validation Errors */}
            {!liveValidation.valid && (
              <AlertBanner tone="danger">
                <div role="status" aria-live="polite" className="space-y-1">
                  {liveValidation.errors.map((errMsg) => (
                    <div key={errMsg}>{errMsg}</div>
                  ))}
                </div>
              </AlertBanner>
            )}

            {/* Telegram-Rendered Live Preview */}
            <div className="space-y-2 rounded-2xl border border-line/70 bg-surface-2/80 p-3">
              <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-ink-muted">
                <span className="inline-flex items-center gap-1.5">
                  <Eye className="w-3.5 h-3.5" />
                  <span>{t('admin.botTexts.previewTitle')}</span>
                </span>
                <span className="text-[10px] font-normal opacity-80">
                  {t('admin.botTexts.previewTelegramBadge')}
                </span>
              </div>

              {editingItem.kind === 'button' ? (
                <div className="flex justify-center py-1.5">
                  <span
                    dir={editLocale === 'en' ? 'ltr' : 'rtl'}
                    className="inline-flex items-center justify-center rounded-xl border border-brand/35 bg-brand-soft/75 px-5 py-2.5 text-xs font-semibold text-ink shadow-xs max-w-full truncate"
                  >
                    {sampleRendered.trim() || '—'}
                  </span>
                </div>
              ) : (
                <div
                  dir={editLocale === 'en' ? 'ltr' : 'rtl'}
                  className="rounded-2xl rounded-ts-sm bg-surface p-3 text-xs leading-relaxed text-ink border border-line/60 shadow-xs space-y-1"
                >
                  <div className="whitespace-pre-wrap break-words">
                    {renderTelegramMarkdownNodes(sampleRendered)}
                  </div>
                  <div className="flex justify-end pt-0.5">
                    <span dir="ltr" className="text-[10px] text-ink-muted/75 tnum">
                      12:00 ✓✓
                    </span>
                  </div>
                </div>
              )}
            </div>

            {/* Collapsible Default & Counterpart Language Reference */}
            <details className="group rounded-2xl border border-line/70 bg-surface-2/60">
              <summary className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-semibold text-ink-soft cursor-pointer select-none list-none">
                <span>{t('admin.botTexts.referenceSectionTitle')}</span>
                <ChevronDown className="w-4 h-4 text-ink-muted transition-transform group-open:rotate-180" />
              </summary>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 px-3 pb-3 pt-1">
                <div className="rounded-xl border border-line/60 bg-surface p-2.5 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-ink-muted">
                      {t('admin.botTexts.defaultTitle')}
                    </span>
                    {draftValue.trim() !== editingItem.defaultValue.trim() && (
                      <button
                        type="button"
                        onClick={() => {
                          triggerHaptic('light');
                          setDraftValue(editingItem.defaultValue);
                        }}
                        className="text-[11px] font-semibold text-brand-fg hover:underline cursor-pointer"
                      >
                        {t('admin.botTexts.copyDefaultBtn')}
                      </button>
                    )}
                  </div>
                  <div
                    dir={editLocale === 'en' ? 'ltr' : 'rtl'}
                    className="whitespace-pre-wrap break-words text-[11px] text-ink-muted max-h-28 overflow-y-auto"
                  >
                    {editingItem.defaultValue}
                  </div>
                </div>
                <div className="rounded-xl border border-line/60 bg-surface p-2.5 space-y-1.5">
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
                      className="text-[11px] font-semibold text-brand-fg hover:underline cursor-pointer"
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
                    className="whitespace-pre-wrap break-words text-[11px] text-ink-muted max-h-28 overflow-y-auto"
                  >
                    {editingItem.otherLocaleValue}
                  </div>
                </div>
              </div>
            </details>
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

            {/* Semantic Search Input */}
            <search className="relative block">
              <Search
                className={`w-4 h-4 text-ink-muted absolute top-1/2 -translate-y-1/2 pointer-events-none ${
                  isRTL ? 'right-3.5' : 'left-3.5'
                }`}
              />
              <input
                type="search"
                name="bot-texts-search"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={t('admin.botTexts.searchPlaceholder')}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="search"
                className={`w-full rounded-xl border border-line bg-surface-2 py-2 text-base sm:text-xs text-ink placeholder:text-ink-muted focus:border-brand rs-focus ${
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
                  className={`absolute top-1/2 -translate-y-1/2 p-1 text-ink-muted hover:text-ink cursor-pointer ${
                    isRTL ? 'left-2' : 'right-2'
                  }`}
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </search>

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
                className={`shrink-0 rounded-full px-3 py-1 text-[11px] font-semibold border transition-colors cursor-pointer ${
                  filterMode === 'all' && !selectedCategory
                    ? 'bg-brand text-white border-brand'
                    : 'bg-surface-2 border-line text-ink-muted hover:text-ink'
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
                  className={`shrink-0 inline-flex items-center gap-1 rounded-full px-3 py-1 text-[11px] font-semibold border transition-colors cursor-pointer ${
                    filterMode === 'essential' && !selectedCategory
                      ? 'bg-brand text-white border-brand'
                      : 'bg-surface-2 border-line text-ink-muted hover:text-ink'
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
                className={`shrink-0 rounded-full px-3 py-1 text-[11px] font-semibold border transition-colors cursor-pointer ${
                  filterMode === 'customized' && !selectedCategory
                    ? 'bg-warn text-warn-ink border-warn'
                    : 'bg-surface-2 border-line text-ink-muted hover:text-ink'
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
                    className={`shrink-0 rounded-full px-3 py-1 text-[11px] font-semibold border transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-brand text-white border-brand'
                        : 'bg-surface-2 border-line text-ink-muted hover:text-ink'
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
                      className="w-full text-start rounded-2xl border border-line/70 bg-surface-2 p-3 hover:border-brand/40 hover:bg-surface-3/40 transition-colors space-y-2 cursor-pointer"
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
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-xs font-bold text-ink line-clamp-1">
                                {resolveItemTitle(item)}
                              </span>
                              {item.isEssential && (
                                <Badge variant="info" size="xs" className="shrink-0">
                                  {t('admin.botTexts.badgeEssential')}
                                </Badge>
                              )}
                            </div>
                          )}

                          {item.kind === 'message' && (
                            <p
                              dir={editLocale === 'en' ? 'ltr' : 'rtl'}
                              className="m-0 text-[11px] leading-relaxed text-ink-muted line-clamp-2 whitespace-pre-line"
                            >
                              {item.currentValue.replace(/[*_`]/gu, '')}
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
                                className="rounded bg-surface px-1.5 py-0.5 text-[10px] font-mono text-brand-fg border border-line/50"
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
          </div>
        )}
      </div>
    </Modal>
  );
};
