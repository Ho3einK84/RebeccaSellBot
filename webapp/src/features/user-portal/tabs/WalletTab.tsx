import React, { useEffect, useRef, useState } from 'react';
import {
  Wallet,
  CreditCard,
  Copy,
  Check,
  Send,
  History,
  ExternalLink,
  Gift,
  AlertCircle,
  X,
  Upload,
  Receipt,
  ArrowLeftRight,
  ArrowRight,
  Zap,
  Coins,
  RefreshCw,
  Clock,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useLanguage } from '@/shared/i18n/LanguageContext.js';
import { useFormatters } from '@/shared/hooks/useFormatters.js';
import { useCopy } from '@/shared/hooks/useCopy.js';
import { useHaptic } from '@/shared/hooks/useHaptic.js';
import {
  openTelegramLinkAndMinimize,
  minimizeOrCloseWebApp,
} from '@/shared/lib/telegramNavigation.js';
import { api, ApiClientError } from '@/shared/lib/api.js';
import { queryKeys } from '@/shared/lib/queryKeys.js';
import { TransactionItem } from '@/features/user-portal/components/TransactionItem.js';
import { WalletTransferModal } from '@/features/user-portal/components/WalletTransferModal.js';
import { BankCardHero } from '@/shared/components/ui/BankCardHero.js';
import { ReceiptDropzone } from '@/shared/components/ui/ReceiptDropzone.js';
import {
  formatDurationClock,
  formatPercent,
  parseTopupAmountInput,
} from '@/shared/lib/formatters.js';
import { useSubmitGuard } from '@/shared/hooks/useSubmitGuard.js';
import { useUserReceipts, useUserTransactions } from '../hooks/useUserPortalData.js';
import { Button } from '@/shared/components/ui/Button.js';
import { LiquidGlassButton } from '@/shared/components/ui/GlassPrimitives.js';
import { Card } from '@/shared/components/ui/Card.js';
import { IconTile } from '@/shared/components/ui/IconTile.js';
import { Badge } from '@/shared/components/ui/Badge.js';
import { SectionHeader } from '@/shared/components/ui/SectionHeader.js';
import { Pagination } from '@/shared/components/ui/Pagination.js';
import { SegmentedControl } from '@/shared/components/ui/SegmentedControl.js';
import { SkeletonList } from '@/shared/components/ui/Skeleton.js';
import type {
  UserPortalProfile,
  UserPortalSettings,
  UserProfileResponse,
  UserTransactionRecord,
  PendingReceiptInfo,
  UserPaymentOrderDto,
  WalletDeficitContext,
  PrepareTopupResponse,
  TransactionFilterType,
} from '@/shared/types/userPortal.js';

interface WalletTabProps {
  profile: UserPortalProfile | null;
  settings: UserPortalSettings | null;
  transactions: UserTransactionRecord[];
  pendingReceipt?: PendingReceiptInfo | null;
  activePaymentOrder?: UserPaymentOrderDto | null;
  deficitContext?: WalletDeficitContext | null;
  isActive?: boolean;
  onClearDeficit?: () => void;
  onNotify: (message: string, type?: 'success' | 'error') => void;
}

const FORAPP_MANUAL_HINT_DELAY_SECONDS = 5 * 60;

const TOPUP_PRESETS = [50_000, 100_000, 200_000, 500_000];

/**
 * Compresses large receipt images client-side via Canvas (max 1600px, JPEG 0.84)
 * so uploads stay crisp, under 5 MB, and fast on mobile connections.
 */
async function encodeReceiptFile(file: File): Promise<{ base64: string; name: string }> {
  if (file.type === 'application/pdf') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ base64: String(reader.result || ''), name: file.name });
      reader.onerror = () => reject(new Error('READ_FAILED'));
      reader.readAsDataURL(file);
    });
  }

  // Compress images via Canvas when supported
  if (typeof document !== 'undefined' && file.type.startsWith('image/')) {
    try {
      const objectUrl = URL.createObjectURL(file);
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error('IMG_DECODE_FAILED'));
          el.src = objectUrl;
        });
        const maxDim = 1600;
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const scale = Math.min(maxDim / width, maxDim / height);
          width = Math.max(1, Math.round(width * scale));
          height = Math.max(1, Math.round(height * scale));
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);
          const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
          return { base64: dataUrl, name: file.name.replace(/\.[^.]+$/, '.jpg') };
        }
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    } catch {
      // Fallback to raw FileReader below
    }
  }

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ base64: String(reader.result || ''), name: file.name });
    reader.onerror = () => reject(new Error('READ_FAILED'));
    reader.readAsDataURL(file);
  });
}

export const WalletTab: React.FC<WalletTabProps> = ({
  profile,
  settings,
  transactions,
  pendingReceipt,
  activePaymentOrder,
  deficitContext,
  isActive = true,
  onClearDeficit,
  onNotify,
}) => {
  const { t, locale } = useLanguage();
  const { formatToman, formatNumber, formatIsoDate } = useFormatters();
  const { copy, isCopied } = useCopy();
  const { triggerHaptic } = useHaptic();
  const { runGuarded: runTopupGuarded } = useSubmitGuard();
  const { runGuarded: runCancelGuarded } = useSubmitGuard();
  const { runGuarded: runGiftGuarded } = useSubmitGuard();
  const queryClient = useQueryClient();

  const onNotifyRef = useRef(onNotify);
  const onClearDeficitRef = useRef(onClearDeficit);
  useEffect(() => {
    onNotifyRef.current = onNotify;
    onClearDeficitRef.current = onClearDeficit;
  }, [onNotify, onClearDeficit]);

  const [historyMode, setHistoryMode] = useState<'transactions' | 'receipts'>('transactions');
  const [txFilter, setTxFilter] = useState<TransactionFilterType>('all');
  const [page, setPage] = useState<number>(1);
  const [receiptsPage, setReceiptsPage] = useState<number>(1);

  // Payment method & Automated Order state
  const [paymentMethod, setPaymentMethod] = useState<'card' | 'crypto'>('card');
  const [activeOrder, setActiveOrder] = useState<UserPaymentOrderDto | null>(
    activePaymentOrder ?? null
  );
  const [showManualFallbackOnOrder, setShowManualFallbackOnOrder] = useState(false);
  const [confirmCancelOrder, setConfirmCancelOrder] = useState(false);
  const [isCheckingOrder, setIsCheckingOrder] = useState(false);
  const [isCancellingOrder, setIsCancellingOrder] = useState(false);
  const [remainingSeconds, setRemainingSeconds] = useState<number>(0);
  const [elapsedSeconds, setElapsedSeconds] = useState<number>(0);
  const [totalOrderSeconds, setTotalOrderSeconds] = useState<number>(0);
  const handledNpReturnIdRef = useRef<string | null>(null);

  // Native Top-Up Wizard state
  const [amountInput, setAmountInput] = useState<string>('');
  const [preparedTopup, setPreparedTopup] = useState<PrepareTopupResponse | null>(null);
  const [isPreparingTopup, setIsPreparingTopup] = useState(false);
  const [topupError, setTopupError] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<{ name: string; base64: string } | null>(null);
  const [isSubmittingReceipt, setIsSubmittingReceipt] = useState(false);
  const submittingReceiptRef = useRef(false);
  const lastAppliedDeficitRef = useRef<WalletDeficitContext | null>(null);

  // Gift code & Transfer state
  const [giftCode, setGiftCode] = useState('');
  const [isRedeemingGift, setIsRedeemingGift] = useState(false);
  const [giftFeedback, setGiftFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [isTransferModalOpen, setIsTransferModalOpen] = useState(false);

  const currency = settings?.currency || t('common.currency');
  const balance = profile?.balance ?? 0;
  const availableBalance = profile?.availableBalance ?? 0;
  const transferableBalance = profile?.transferableBalance ?? Math.max(0, availableBalance);
  const creditLimit = profile?.creditLimit ?? 0;
  const debtAmount = profile?.debtAmount ?? Math.max(0, -balance);
  const purchasingPower = profile?.purchasingPower ?? Math.max(0, availableBalance + creditLimit);
  const groupLabel = profile?.group
    ? [profile.group.badge, profile.group.name].filter(Boolean).join(' ').trim()
    : '';
  const allowPromoCodes = settings?.allowPromoCodes ?? profile?.group?.allowPromoCodes ?? true;
  const cardNumber = settings?.cardNumber || '';
  const cardHolder = settings?.cardHolder || '';
  const forappEnabled = Boolean(settings?.forappEnabled);
  const nowpaymentsEnabled = Boolean(settings?.nowpaymentsEnabled);
  const npMinAmount = settings?.nowpaymentsMinAmountToman ?? 100_000;
  const npMaxAmount = settings?.nowpaymentsMaxAmountToman ?? 50_000_000;
  const npCashbackPercent = settings?.nowpaymentsCashbackPercent ?? 0;
  const npUsdRate = settings?.nowpaymentsUsdRateToman ?? 80_000;
  const minAmount = paymentMethod === 'crypto' ? npMinAmount : (settings?.topupMinAmount ?? 10_000);
  const maxAmount =
    paymentMethod === 'crypto' ? npMaxAmount : (settings?.topupMaxAmount ?? 10_000_000);
  const allCardsCapReached = Boolean(settings?.allCardsCapReached);
  const cardPaymentEligible = settings?.cardPaymentEligible !== false;
  const cardPaymentBlockReason = settings?.cardPaymentBlockReason ?? null;
  const cardPaymentMinAccountDays = settings?.cardPaymentMinAccountDays ?? 0;
  const cardPaymentRemainingDays = settings?.cardPaymentRemainingDays ?? 0;
  const canTransferBalance = settings?.walletTransferEnabled !== false;
  const transferMinAmount = settings?.walletTransferMinAmount ?? 5_000;

  // Sync active order from profile load — also clear stale orders that became
  // terminal or disappeared on the server when profile refreshes.
  const lastServerOrderIdRef = useRef<string | null>(activePaymentOrder?.id ?? null);
  const dismissedOrderIdRef = useRef<string | null>(null);
  useEffect(() => {
    const serverId = activePaymentOrder?.id ?? null;
    if (serverId !== dismissedOrderIdRef.current) {
      dismissedOrderIdRef.current = null;
    }
    if (activePaymentOrder) {
      if (
        serverId !== dismissedOrderIdRef.current &&
        (!activeOrder || activeOrder.id === serverId)
      ) {
        setActiveOrder(activePaymentOrder);
        if (activePaymentOrder.provider === 'nowpayments') {
          setPaymentMethod('crypto');
        }
      }
    } else if (lastServerOrderIdRef.current && activeOrder?.id === lastServerOrderIdRef.current) {
      setActiveOrder(null);
      setShowManualFallbackOnOrder(false);
    }
    lastServerOrderIdRef.current = serverId;
  }, [activePaymentOrder, activeOrder]);

  // If no bank card is available (or card payment is restricted) and NOWPayments is enabled, default to crypto
  useEffect(() => {
    if (
      nowpaymentsEnabled &&
      (!cardPaymentEligible || !cardNumber || allCardsCapReached) &&
      !activeOrder
    ) {
      setPaymentMethod('crypto');
    }
  }, [nowpaymentsEnabled, cardPaymentEligible, cardNumber, allCardsCapReached, activeOrder]);

  // Live countdown & elapsed timer for active automated order (paused when tab is inactive)
  useEffect(() => {
    if (
      !isActive ||
      !activeOrder ||
      (activeOrder.status !== 'pending' && activeOrder.status !== 'confirming')
    ) {
      if (
        !activeOrder ||
        (activeOrder.status !== 'pending' && activeOrder.status !== 'confirming')
      ) {
        setRemainingSeconds(0);
        setElapsedSeconds(0);
        setTotalOrderSeconds(0);
      }
      return;
    }
    const createdMs = new Date(activeOrder.createdAt).getTime();
    const expiresMs = new Date(activeOrder.expiresAt).getTime();
    if (Number.isFinite(createdMs) && Number.isFinite(expiresMs) && expiresMs > createdMs) {
      setTotalOrderSeconds(Math.max(1, Math.floor((expiresMs - createdMs) / 1000)));
    } else {
      setTotalOrderSeconds(0);
    }
    const updateTimers = () => {
      const nowMs = Date.now();
      const diffMs = expiresMs - nowMs;
      setRemainingSeconds(Math.max(0, Math.floor(diffMs / 1000)));
      setElapsedSeconds(
        Number.isFinite(createdMs) ? Math.max(0, Math.floor((nowMs - createdMs) / 1000)) : 0
      );
    };
    updateTimers();
    const timer = setInterval(updateTimers, 1000);
    return () => clearInterval(timer);
  }, [activeOrder, isActive]);

  // Keep latest callbacks in a ref so parent re-renders never cancel an in-flight
  // ?NP_id=... recovery request or discard a settled payment confirmation.
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const npRecoveryCallbacksRef = useRef({
    currency,
    formatToman,
    onClearDeficit,
    onNotify,
    t,
    triggerHaptic,
  });
  npRecoveryCallbacksRef.current = {
    currency,
    formatToman,
    onClearDeficit,
    onNotify,
    t,
    triggerHaptic,
  };

  // Recover missed NOWPayments IPNs when returning from gateway with ?NP_id=...
  const activeOrderId = activeOrder?.id ?? null;
  const activeOrderProvider = activeOrder?.provider ?? null;
  const activeOrderStatus = activeOrder?.status ?? null;
  const activeOrderIdRef = useRef<string | null>(activeOrderId);
  activeOrderIdRef.current = activeOrderId;
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      !activeOrderId ||
      activeOrderProvider !== 'nowpayments' ||
      (activeOrderStatus !== 'pending' &&
        activeOrderStatus !== 'confirming' &&
        activeOrderStatus !== 'partially_paid')
    ) {
      return;
    }
    const params = new URLSearchParams(window.location.search);
    const npPaymentId = params.get('NP_id')?.trim();
    if (!npPaymentId || handledNpReturnIdRef.current === npPaymentId) {
      return;
    }
    handledNpReturnIdRef.current = npPaymentId;

    void (async () => {
      try {
        const res = await api.checkUserPaymentOrderStatus(activeOrderId, { npPaymentId });
        // Clean NP_id from URL only once the server responded cleanly
        try {
          const cleanParams = new URLSearchParams(window.location.search);
          if (cleanParams.get('NP_id')?.trim() === npPaymentId) {
            cleanParams.delete('NP_id');
            const nextQuery = cleanParams.toString();
            const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash}`;
            window.history.replaceState({}, '', nextUrl);
          }
        } catch {
          // Ignore history API restrictions in embedded WebViews
        }
        if (!isMountedRef.current) return;
        const cbs = npRecoveryCallbacksRef.current;
        const isStillSameOrder = activeOrderIdRef.current === activeOrderId;
        if (res.order.status === 'completed') {
          if (isStillSameOrder) {
            setActiveOrder(null);
            setShowManualFallbackOnOrder(false);
            setAmountInput('');
            cbs.onClearDeficit?.();
            queryClient.setQueryData<UserProfileResponse>(queryKeys.user.profile, (prev) =>
              prev && prev.activePaymentOrder?.id === activeOrderId
                ? { ...prev, activePaymentOrder: null }
                : prev
            );
          }
          await queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
          await queryClient.invalidateQueries({ queryKey: ['user', 'transactions'] });
          cbs.triggerHaptic('success');
          cbs.onNotify(
            cbs
              .t('user.wallet.orderCompletedToast')
              .replace(
                '{amount}',
                cbs.formatToman(res.order.creditedAmount ?? res.order.payableAmount)
              )
              .replace('{currency}', cbs.currency),
            'success'
          );
        } else if (isStillSameOrder) {
          setActiveOrder(res.order);
          const nextCachedOrder =
            res.order.status === 'pending' ||
            res.order.status === 'confirming' ||
            res.order.status === 'partially_paid'
              ? res.order
              : null;
          queryClient.setQueryData<UserProfileResponse>(queryKeys.user.profile, (prev) =>
            prev && (!prev.activePaymentOrder || prev.activePaymentOrder.id === activeOrderId)
              ? { ...prev, activePaymentOrder: nextCachedOrder }
              : prev
          );
        }
      } catch {
        // Allow retry if a transient network glitch happened before the server responded
        if (handledNpReturnIdRef.current === npPaymentId) {
          handledNpReturnIdRef.current = null;
        }
      }
    })();
  }, [activeOrderId, activeOrderProvider, activeOrderStatus, queryClient]);

  // Background auto-poll every 10s while automated order is pending/confirming.
  // Pauses automatically while the tab/WebView is hidden or WalletTab is inactive.
  useEffect(() => {
    if (
      !isActive ||
      !activeOrder ||
      (activeOrder.status !== 'pending' && activeOrder.status !== 'confirming')
    ) {
      return;
    }
    let cancelled = false;
    const poll = async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      try {
        const res = await api.checkUserPaymentOrderStatus(activeOrder.id);
        if (cancelled) return;
        if (res.order.status === 'completed') {
          setActiveOrder(null);
          setShowManualFallbackOnOrder(false);
          setConfirmCancelOrder(false);
          setAmountInput('');
          onClearDeficitRef.current?.();
          queryClient.setQueryData<UserProfileResponse>(queryKeys.user.profile, (prev) =>
            prev ? { ...prev, activePaymentOrder: null } : prev
          );
          await queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
          await queryClient.invalidateQueries({ queryKey: ['user', 'transactions'] });
          triggerHaptic('success');
          onNotifyRef.current(
            t('user.wallet.orderCompletedToast')
              .replace('{amount}', formatToman(res.order.creditedAmount ?? res.order.payableAmount))
              .replace('{currency}', currency),
            'success'
          );
        } else if (res.order.status !== activeOrder.status) {
          setActiveOrder(res.order);
          const nextCachedOrder =
            res.order.status === 'pending' ||
            res.order.status === 'confirming' ||
            res.order.status === 'partially_paid'
              ? res.order
              : null;
          queryClient.setQueryData<UserProfileResponse>(queryKeys.user.profile, (prev) =>
            prev ? { ...prev, activePaymentOrder: nextCachedOrder } : prev
          );
        }
      } catch {
        // Silent background poll failure
      }
    };
    const handleVisibilityChange = () => {
      if (!document.hidden) {
        void poll();
      }
    };
    const interval = setInterval(() => void poll(), 10_000);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    return () => {
      cancelled = true;
      clearInterval(interval);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [activeOrder, currency, formatToman, isActive, queryClient, t, triggerHaptic]);

  // Auto-fill deposit input ONLY when a new deficitContext arrives (do not overwrite
  // a user-typed amount when switching between Card and Crypto payment methods).
  useEffect(() => {
    if (!deficitContext || deficitContext.amount <= 0) {
      lastAppliedDeficitRef.current = null;
      return;
    }
    if (lastAppliedDeficitRef.current === deficitContext) {
      return;
    }
    lastAppliedDeficitRef.current = deficitContext;
    const clamped = Math.min(Math.max(deficitContext.amount, minAmount), maxAmount);
    setAmountInput(String(clamped));
    setPreparedTopup(null);
  }, [deficitContext, minAmount, maxAmount]);

  const {
    data: txQueryData,
    isFetching: isFetchingTx,
    isError: isTxError,
    refetch: refetchTx,
  } = useUserTransactions(page, 10, txFilter);
  const isLoadingTxPage = (page > 1 || txFilter !== 'all') && isFetchingTx && !txQueryData;
  const currentTransactions =
    txQueryData?.transactions ?? (page === 1 && txFilter === 'all' ? transactions : []);
  const totalPages = txQueryData?.totalPages ?? 1;

  const {
    data: receiptsQueryData,
    isFetching: isFetchingReceipts,
    isError: isReceiptsError,
    refetch: refetchReceipts,
  } = useUserReceipts(receiptsPage, 10, historyMode === 'receipts');
  const receiptsList = receiptsQueryData?.receipts ?? [];
  const receiptsTotalPages = receiptsQueryData?.totalPages ?? 1;

  const parsedAmount = parseTopupAmountInput(amountInput);
  const isAmountValid = parsedAmount >= minAmount && parsedAmount <= maxAmount;
  const validPresets = TOPUP_PRESETS.filter((v) => v >= minAmount && v <= maxAmount);

  const handleCopyCard = async (numToCopy?: string) => {
    const target = numToCopy || cardNumber;
    if (!target) return;
    triggerHaptic('light');
    const ok = await copy(target.replace(/\s+/g, ''), 'bank-card');
    if (ok) {
      onNotify(t('user.wallet.cardCopied'), 'success');
    }
  };

  const handleCopyDeficit = async () => {
    if (!deficitContext || deficitContext.amount <= 0) return;
    triggerHaptic('light');
    const ok = await copy(String(deficitContext.amount), 'deficit-amount');
    if (ok) {
      onNotify(t('user.wallet.deficitCopied'), 'success');
    }
  };

  const handleCopyPayableAmount = async () => {
    if (!preparedTopup) return;
    triggerHaptic('light');
    const ok = await copy(String(preparedTopup.payableAmount), 'payable-amount');
    if (ok) {
      onNotify(t('user.wallet.payableAmountCopied'), 'success');
    }
  };

  const handleOpenBotForReceipt = (payload?: string) => {
    triggerHaptic('medium');
    const finalPayload =
      payload ??
      (parsedAmount >= minAmount
        ? `topup_${parsedAmount}`
        : deficitContext && deficitContext.amount > 0
          ? `topup_${deficitContext.amount}`
          : 'receipt');
    const botUser = (settings?.botUsername || '').replace(/^@/, '').trim();
    if (botUser) {
      const url = `https://t.me/${botUser}?start=${finalPayload}`;
      openTelegramLinkAndMinimize(url);
      return;
    }
    minimizeOrCloseWebApp();
  };

  const handlePrepareTopup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAmountValid || isPreparingTopup) return;
    await runTopupGuarded(async () => {
      setIsPreparingTopup(true);
      setTopupError(null);
      setConfirmCancelOrder(false);
      triggerHaptic('medium');

      try {
        if (paymentMethod === 'crypto' && nowpaymentsEnabled) {
          const res = await api.createUserNowPaymentsOrder(parsedAmount);
          setActiveOrder(res.order);
          setShowManualFallbackOnOrder(false);
          queryClient.setQueryData<UserProfileResponse>(queryKeys.user.profile, (prev) =>
            prev ? { ...prev, activePaymentOrder: res.order } : prev
          );
          void queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
          triggerHaptic('success');
        } else if (paymentMethod === 'card' && forappEnabled) {
          const res = await api.createUserForAppOrder(parsedAmount);
          setActiveOrder(res.order);
          setShowManualFallbackOnOrder(false);
          setSelectedFile(null);
          queryClient.setQueryData<UserProfileResponse>(queryKeys.user.profile, (prev) =>
            prev ? { ...prev, activePaymentOrder: res.order } : prev
          );
          void queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
          triggerHaptic('success');
        } else {
          const res = await api.prepareUserTopup(parsedAmount);
          setPreparedTopup(res);
          setSelectedFile(null);
          triggerHaptic('success');
        }
      } catch (err: unknown) {
        triggerHaptic('error');
        let msg = t('common.error');
        if (err instanceof ApiClientError) {
          if (err.code === 'CARD_PAYMENT_BLOCKED') msg = t('user.wallet.cardBlockedDesc');
          else if (err.code === 'CARD_PAYMENT_ACCOUNT_TOO_NEW') {
            msg = t('user.wallet.cardAccountTooNewDesc')
              .replace('{days}', formatNumber(cardPaymentMinAccountDays))
              .replace('{remaining}', formatNumber(cardPaymentRemainingDays));
          } else if (err.code === 'ALL_CARDS_CAP_REACHED') msg = t('user.wallet.allCardsCapDesc');
          else if (err.code === 'NO_BANK_CARD') msg = t('user.wallet.cardTopupUnavailableDesc');
          else if (err.code === 'AMOUNT_TOO_SMALL_USD')
            msg = t('user.wallet.cryptoAmountTooSmallUsd');
          else if (err.code === 'PENDING_RECEIPT_EXISTS') {
            msg = t('user.wallet.pendingReceiptSubtitle');
            void queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
          } else if (err.code === 'INVALID_TOPUP_AMOUNT') msg = t('common.invalidAmount');
          else if (err.message) msg = err.message;
        }
        setTopupError(msg);
      } finally {
        setIsPreparingTopup(false);
      }
    });
  };

  const handleCheckActiveOrderStatus = async () => {
    if (!activeOrder || isCheckingOrder) return;
    setIsCheckingOrder(true);
    triggerHaptic('light');
    try {
      const res = await api.checkUserPaymentOrderStatus(activeOrder.id);
      if (res.order.status === 'completed') {
        setActiveOrder(null);
        setShowManualFallbackOnOrder(false);
        setAmountInput('');
        onClearDeficit?.();
        queryClient.setQueryData<UserProfileResponse>(queryKeys.user.profile, (prev) =>
          prev ? { ...prev, activePaymentOrder: null } : prev
        );
        await queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
        await queryClient.invalidateQueries({ queryKey: ['user', 'transactions'] });
        triggerHaptic('success');
        onNotify(
          t('user.wallet.orderCompletedToast')
            .replace('{amount}', formatToman(res.order.creditedAmount ?? res.order.payableAmount))
            .replace('{currency}', currency),
          'success'
        );
      } else {
        setActiveOrder(res.order);
        const nextCachedOrder =
          res.order.status === 'pending' ||
          res.order.status === 'confirming' ||
          res.order.status === 'partially_paid'
            ? res.order
            : null;
        queryClient.setQueryData<UserProfileResponse>(queryKeys.user.profile, (prev) =>
          prev ? { ...prev, activePaymentOrder: nextCachedOrder } : prev
        );
        if (res.order.status === 'confirming') {
          onNotify(t('user.wallet.orderConfirmingToast'), 'success');
        } else if (res.order.status === 'expired') {
          void queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
          onNotify(t('user.wallet.orderExpired'), 'error');
        } else if (res.order.status === 'partially_paid') {
          onNotify(t('user.wallet.cryptoPartialPaidWarning'), 'error');
        } else if (
          res.order.provider === 'forapp_card' &&
          res.order.status === 'pending' &&
          elapsedSeconds >= FORAPP_MANUAL_HINT_DELAY_SECONDS
        ) {
          onNotify(t('user.wallet.orderPendingDelayedToast'), 'error');
        } else {
          onNotify(t('user.wallet.orderPendingToast'), 'error');
        }
      }
    } catch {
      onNotify(t('common.error'), 'error');
    } finally {
      setIsCheckingOrder(false);
    }
  };

  const handleCancelActiveOrder = async () => {
    if (!activeOrder || isCancellingOrder) return;
    await runCancelGuarded(async () => {
      setIsCancellingOrder(true);
      triggerHaptic('medium');
      try {
        await api.cancelUserPaymentOrder(activeOrder.id);
        setActiveOrder(null);
        setShowManualFallbackOnOrder(false);
        setConfirmCancelOrder(false);
        setSelectedFile(null);
        setTopupError(null);
        queryClient.setQueryData<UserProfileResponse>(queryKeys.user.profile, (prev) =>
          prev ? { ...prev, activePaymentOrder: null } : prev
        );
        await queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
        onNotify(t('user.wallet.orderCancelledToast'), 'success');
      } catch {
        onNotify(t('common.error'), 'error');
      } finally {
        setIsCancellingOrder(false);
      }
    });
  };

  const handleOpenExternalGateway = (url: string) => {
    triggerHaptic('medium');
    const tg = typeof window !== 'undefined' ? window.Telegram?.WebApp : undefined;
    if (tg && typeof tg.openLink === 'function') {
      tg.openLink(url);
      return;
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const inputEl = e.target;
    const file = inputEl.files?.[0];
    if (!file) return;
    setTopupError(null);
    const MAX_ENCODED_BYTES = 5 * 1024 * 1024;
    // PDFs cannot be canvas-compressed; reject > 5 MB upfront, images allow up to 15 MB pre-compression.
    if (file.type === 'application/pdf' && file.size > MAX_ENCODED_BYTES) {
      setTopupError(t('user.wallet.uploadReceiptHint'));
      inputEl.value = '';
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      setTopupError(t('user.wallet.uploadReceiptHint'));
      inputEl.value = '';
      return;
    }
    try {
      const encoded = await encodeReceiptFile(file);
      const base64Payload = encoded.base64.includes(',')
        ? encoded.base64.slice(encoded.base64.indexOf(',') + 1)
        : encoded.base64;
      const estimatedBytes = Math.ceil((base64Payload.length * 3) / 4);
      if (estimatedBytes > MAX_ENCODED_BYTES) {
        setTopupError(t('user.wallet.uploadReceiptHint'));
        return;
      }
      setSelectedFile(encoded);
      triggerHaptic('selection');
    } catch {
      setTopupError(t('common.error'));
    } finally {
      // Allow re-selecting the exact same file after clearing or error
      inputEl.value = '';
    }
  };

  const handleSubmitReceipt = async () => {
    const targetAmount = preparedTopup?.payableAmount ?? activeOrder?.payableAmount;
    const targetCardId = preparedTopup?.card.id ?? activeOrder?.cardId ?? undefined;
    const targetCardNumber = preparedTopup?.card.cardNumber ?? activeOrder?.cardNumber ?? undefined;
    if (!targetAmount || !selectedFile || isSubmittingReceipt || submittingReceiptRef.current) {
      return;
    }
    submittingReceiptRef.current = true;
    setIsSubmittingReceipt(true);
    setTopupError(null);
    triggerHaptic('medium');

    try {
      const paymentOrderId = !preparedTopup && activeOrder ? activeOrder.id : undefined;
      const res = await api.submitUserTopupReceipt({
        amount: targetAmount,
        cardId: targetCardId,
        cardNumber: targetCardNumber,
        ...(paymentOrderId ? { paymentOrderId } : {}),
        fileBase64: selectedFile.base64,
        fileName: selectedFile.name,
      });
      queryClient.setQueryData<UserProfileResponse>(queryKeys.user.profile, (prev) =>
        prev ? { ...prev, activePaymentOrder: null } : prev
      );
      await queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
      await queryClient.invalidateQueries({ queryKey: ['user', 'receipts'] });
      triggerHaptic('success');
      onNotify(
        t('user.wallet.receiptSubmittedSuccess').replace('{shortId}', res.shortId),
        'success'
      );
      setPreparedTopup(null);
      setActiveOrder(null);
      setShowManualFallbackOnOrder(false);
      setSelectedFile(null);
      setAmountInput('');
      onClearDeficit?.();
    } catch (err: unknown) {
      triggerHaptic('error');
      let msg = t('common.error');
      if (err instanceof ApiClientError) {
        if (err.code === 'ORDER_ALREADY_COMPLETED') {
          setActiveOrder(null);
          setShowManualFallbackOnOrder(false);
          setSelectedFile(null);
          setAmountInput('');
          onClearDeficit?.();
          queryClient.setQueryData<UserProfileResponse>(queryKeys.user.profile, (prev) =>
            prev ? { ...prev, activePaymentOrder: null } : prev
          );
          void queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
          void queryClient.invalidateQueries({ queryKey: ['user', 'transactions'] });
          onNotify(t('user.wallet.orderAlreadyCompletedNotice'), 'success');
          return;
        }
        if (err.code === 'DUPLICATE_RECEIPT') msg = t('user.wallet.receiptDuplicateError');
        else if (err.code === 'PENDING_RECEIPT_EXISTS') {
          msg = t('user.wallet.pendingReceiptSubtitle');
          void queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
        } else if (err.message) msg = err.message;
      }
      setTopupError(msg);
    } finally {
      submittingReceiptRef.current = false;
      setIsSubmittingReceipt(false);
    }
  };

  const handleRedeemGiftCode = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = giftCode.trim();
    if (!trimmed || isRedeemingGift) return;
    await runGiftGuarded(async () => {
      setIsRedeemingGift(true);
      setGiftFeedback(null);
      triggerHaptic('medium');
      try {
        await api.redeemGiftPromo(trimmed);
        setGiftCode('');
        void queryClient.invalidateQueries({ queryKey: queryKeys.user.profile });
        void queryClient.invalidateQueries({ queryKey: ['user', 'transactions'] });
        triggerHaptic('success');
        const msg = t('user.wallet.giftCodeSuccess');
        setGiftFeedback({ type: 'success', message: msg });
        onNotify(msg, 'success');
      } catch (err: unknown) {
        triggerHaptic('error');
        let msg = t('common.networkError');
        if (
          err instanceof ApiClientError &&
          err.status >= 400 &&
          err.status < 500 &&
          err.status !== 408
        ) {
          if (err.code === 'PROMO_NOT_ALLOWED') {
            msg = t('user.shop.promoNotAllowedForGroup');
          } else if (err.code === 'PROMO_PURCHASE_ONLY') {
            msg = t('user.wallet.giftCodeNotCredit');
          } else {
            msg = t('user.shop.promoInvalid');
          }
        }
        setGiftFeedback({ type: 'error', message: msg });
      } finally {
        setIsRedeemingGift(false);
      }
    });
  };

  const activeCard = preparedTopup?.card ?? {
    id: settings?.cardId || '',
    cardNumber,
    cardHolder,
    bankName: settings?.bankName || '',
  };

  return (
    <div className="w-full flex flex-col gap-5 pb-6">
      {/* Top Wallet Summary + P2P Transfer CTA */}
      <Card padding="md" className="flex flex-col gap-3 text-start sm:p-5">
        <div className="flex items-center justify-between gap-2.5">
          <div className="flex items-center gap-3 min-w-0">
            <IconTile tone={debtAmount > 0 ? 'danger' : 'brand'} size="md">
              <Wallet />
            </IconTile>
            <div className="flex flex-col min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-xs text-ink-muted">{t('user.wallet.currentBalance')}</span>
                {groupLabel ? (
                  <Badge variant="warning" size="xs">
                    {groupLabel}
                  </Badge>
                ) : null}
              </div>
              <div className="flex items-baseline gap-1.5 mt-0.5 flex-wrap">
                <bdi
                  dir="ltr"
                  className={`text-xl sm:text-2xl tnum font-bold tracking-tight leading-none ${
                    availableBalance < 0 ? 'text-danger-fg' : 'text-ink'
                  }`}
                >
                  {formatToman(availableBalance)}
                </bdi>
                <span className="text-xs text-ink-muted font-medium">{currency}</span>
              </div>
              {profile?.reservedBalance && profile.reservedBalance > 0 ? (
                <div className="flex items-center gap-2 text-[11px] text-ink-muted tnum mt-0.5 flex-wrap">
                  <span>
                    {t('user.wallet.totalLabel').replace('{amount}', formatToman(balance))}
                  </span>
                  <span className="text-warn-fg font-medium">
                    {t('user.wallet.reservedLabel').replace(
                      '{amount}',
                      formatToman(profile.reservedBalance)
                    )}
                  </span>
                </div>
              ) : null}
            </div>
          </div>

          {canTransferBalance && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => {
                triggerHaptic('selection');
                setIsTransferModalOpen(true);
              }}
              className="shrink-0 ms-auto"
            >
              <ArrowLeftRight className="w-3.5 h-3.5 text-brand-fg shrink-0" />
              <span>{t('user.wallet.transferBalanceButton')}</span>
            </Button>
          )}
        </div>

        {(creditLimit > 0 || debtAmount > 0) && (
          <div className="pt-2.5 border-t border-line flex flex-col gap-2 text-xs tnum">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              {debtAmount > 0 && (
                <div className="rounded-tile border border-danger/25 bg-danger-soft px-3 py-2 flex items-center justify-between gap-2">
                  <span className="text-[11px] text-danger-fg">{t('user.wallet.debtLabel')}</span>
                  <span className="font-semibold text-danger-fg">
                    <bdi dir="ltr">{formatToman(debtAmount)}</bdi> {currency}
                  </span>
                </div>
              )}
              {creditLimit > 0 && (
                <>
                  <div className="rounded-tile border border-line bg-surface-2 px-3 py-2 flex items-center justify-between gap-2">
                    <span className="text-[11px] text-ink-muted">
                      {t('user.wallet.creditLimitLabel')}
                    </span>
                    <span className="font-semibold text-ink">
                      <bdi dir="ltr">{formatToman(creditLimit)}</bdi> {currency}
                    </span>
                  </div>
                  <div className="rounded-tile border border-ok/25 bg-ok-soft px-3 py-2 flex items-center justify-between gap-2">
                    <span className="text-[11px] text-ok-fg">
                      {t('user.wallet.purchasingPowerLabel')}
                    </span>
                    <span className="font-semibold text-ok-fg">
                      <bdi dir="ltr">{formatToman(purchasingPower)}</bdi> {currency}
                    </span>
                  </div>
                </>
              )}
            </div>
            {debtAmount > 0 && (
              <p className="text-[11px] text-ink-muted m-0">{t('user.wallet.debtSettleHint')}</p>
            )}
          </div>
        )}
      </Card>

      {/* Deficit Context Banner from Checkout */}
      {deficitContext && deficitContext.amount > 0 && (
        <Card tone="warn" padding="md" className="flex flex-col gap-2.5 text-start">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle className="w-4 h-4 text-warn-fg shrink-0" />
              <h3 className="text-xs sm:text-sm font-semibold text-ink m-0 truncate">
                {t('user.wallet.deficitBannerTitle')}
              </h3>
            </div>
            {onClearDeficit && (
              <button
                type="button"
                onClick={onClearDeficit}
                className="w-7 h-7 rounded-ctl inline-flex items-center justify-center text-ink-muted hover:text-ink cursor-pointer shrink-0"
                aria-label={t('common.close')}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <p className="text-xs text-ink-soft m-0 leading-relaxed tnum">
            {t('user.wallet.deficitBannerDesc')
              .replace('{item}', deficitContext.itemName)
              .replace('{amount}', formatToman(deficitContext.amount))
              .replace('{currency}', currency)}
          </p>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={isCopied('deficit-amount') ? 'success' : 'secondary'}
              onClick={() => void handleCopyDeficit()}
            >
              {isCopied('deficit-amount') ? (
                <>
                  <Check className="w-3.5 h-3.5 shrink-0" />
                  <span>{t('user.wallet.deficitCopied')}</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 shrink-0" />
                  <span>{t('user.wallet.copyDeficit')}</span>
                </>
              )}
            </Button>
          </div>
        </Card>
      )}

      {/* Pending Receipt Status Banner */}
      {pendingReceipt && (
        <Card tone="warn" padding="md" className="flex flex-col gap-3 text-start">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-warn shrink-0" aria-hidden="true" />
              <h3 className="text-xs sm:text-sm font-semibold text-ink m-0">
                {t('user.wallet.pendingReceiptTitle')}
              </h3>
            </div>

            <Badge variant="warning" size="xs">
              {t('user.wallet.pendingReceiptStatusLabel')}
            </Badge>
          </div>

          <p className="text-xs leading-relaxed text-ink-soft m-0">
            {t('user.wallet.pendingReceiptSubtitle')}
          </p>

          <div className="rounded-tile border border-warn/25 bg-surface p-3 flex items-center justify-between gap-3 text-xs tnum">
            <div className="flex flex-col">
              <span className="text-[11px] text-ink-muted">
                {t('user.wallet.pendingReceiptAmountLabel')}
              </span>
              <span className="font-semibold text-sm text-ink mt-0.5">
                <bdi dir="ltr">{formatToman(pendingReceipt.amount)}</bdi> {currency}
              </span>
            </div>

            <div className="flex flex-col items-end">
              <span className="text-[11px] text-ink-muted">
                {t('user.wallet.pendingReceiptTrackingId')}
              </span>
              <button
                type="button"
                onClick={async () => {
                  triggerHaptic('light');
                  const ok = await copy(pendingReceipt.id, 'receipt-id');
                  if (ok) {
                    onNotify(t('common.copied'), 'success');
                  }
                }}
                className="h-9 inline-flex items-center gap-1.5 text-xs font-mono text-brand-fg hover:underline cursor-pointer px-1.5 rounded-ctl rs-focus"
                aria-label={t('common.copy')}
              >
                <bdi dir="ltr">
                  {pendingReceipt.id.length > 15
                    ? `${pendingReceipt.id.slice(0, 8)}...${pendingReceipt.id.slice(-4)}`
                    : pendingReceipt.id}
                </bdi>
                {isCopied('receipt-id') ? (
                  <Check className="w-3.5 h-3.5 text-ok-fg shrink-0 anim-pop" />
                ) : (
                  <Copy className="w-3.5 h-3.5 shrink-0" />
                )}
              </button>
            </div>
          </div>
        </Card>
      )}

      {/* Main Split: Native Card/Crypto Topup & Gift Code vs Ledger / Receipts */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <div className="lg:col-span-7 flex flex-col gap-4">
          {/* Payment Method Selector when NOWPayments Crypto is active and card payment is allowed */}
          {nowpaymentsEnabled && cardPaymentEligible && !activeOrder && !preparedTopup && (
            <SegmentedControl
              value={paymentMethod}
              onChange={(next) => {
                triggerHaptic('selection');
                setPaymentMethod(next);
                setTopupError(null);
              }}
              ariaLabel={t('user.wallet.title')}
              options={[
                {
                  id: 'card',
                  label: forappEnabled
                    ? `${t('user.wallet.methodCard')} · ${t('user.wallet.methodCardAutoBadge')}`
                    : t('user.wallet.methodCard'),
                  icon: forappEnabled ? Zap : CreditCard,
                  tone: 'warn',
                },
                {
                  id: 'crypto',
                  label:
                    npCashbackPercent > 0
                      ? `${t('user.wallet.methodCrypto')} (+${formatNumber(npCashbackPercent)}%)`
                      : t('user.wallet.methodCrypto'),
                  icon: Coins,
                  tone: 'brand',
                },
              ]}
            />
          )}

          {/* Active Automated Payment Order (ForApp or NOWPayments) */}
          {activeOrder ? (
            <Card padding="lg" className="flex flex-col gap-4 text-start anim-pop">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                  {activeOrder.provider === 'nowpayments' ? (
                    <Coins className="w-4 h-4 text-brand-fg shrink-0" />
                  ) : (
                    <Zap className="w-4 h-4 text-ok-fg shrink-0" />
                  )}
                  <h3 className="text-sm font-semibold text-ink m-0">
                    {activeOrder.provider === 'nowpayments'
                      ? t('user.wallet.cryptoActiveInvoiceTitle')
                      : t('user.wallet.forappActiveInvoiceTitle')}
                  </h3>
                </div>
                <Badge
                  variant={
                    activeOrder.status === 'confirming'
                      ? 'info'
                      : activeOrder.status === 'partially_paid'
                        ? 'error'
                        : remainingSeconds > 0 && activeOrder.status !== 'expired'
                          ? 'warning'
                          : 'error'
                  }
                  size="xs"
                >
                  <Clock className="w-3 h-3 me-1 inline" />
                  {activeOrder.status === 'confirming'
                    ? t('user.wallet.orderConfirmingBadge')
                    : activeOrder.status === 'partially_paid'
                      ? t('user.wallet.cryptoPartialPaidBadge')
                      : activeOrder.status === 'expired' || remainingSeconds === 0
                        ? t('user.wallet.orderExpired')
                        : t('user.wallet.orderExpiresIn').replace(
                            '{time}',
                            formatDurationClock(remainingSeconds, locale)
                          )}
                </Badge>
              </div>

              {activeOrder.provider === 'forapp_card' ? (
                <>
                  {/* Countdown progress bar & live SMS listener indicator */}
                  {activeOrder.status === 'pending' && remainingSeconds > 0 && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="inline-flex items-center gap-1.5 text-ok-fg font-medium">
                          <span
                            className="w-2 h-2 rounded-full bg-ok animate-pulse shrink-0"
                            aria-hidden="true"
                          />
                          <span>{t('user.wallet.forappListeningSms')}</span>
                        </span>
                        <span className="text-ink-muted tnum font-mono">
                          <bdi dir="ltr">{formatDurationClock(remainingSeconds, locale)}</bdi>
                        </span>
                      </div>
                      {totalOrderSeconds > 0 && (
                        <div className="h-1.5 w-full rounded-full bg-surface-3 overflow-hidden">
                          <div
                            className={`h-full rounded-full transition-[width] duration-1000 ease-linear ${
                              remainingSeconds / totalOrderSeconds < 0.15
                                ? 'bg-danger'
                                : remainingSeconds / totalOrderSeconds < 0.35
                                  ? 'bg-warn'
                                  : 'bg-ok'
                            }`}
                            style={{
                              width: `${Math.max(2, Math.min(100, (remainingSeconds / totalOrderSeconds) * 100))}%`,
                            }}
                          />
                        </div>
                      )}
                    </div>
                  )}

                  {/* Bank Card for ForApp Auto Transfer */}
                  <BankCardHero
                    bankName={activeOrder.bankName || t('user.wallet.bankCard')}
                    cardNumber={activeOrder.cardNumber || cardNumber}
                    cardHolder={activeOrder.cardHolder || cardHolder}
                    cardNumberLabel={t('user.wallet.cardNumber')}
                    cardHolderLabel={t('user.wallet.cardHolder')}
                    copyLabel={t('user.wallet.copyCard')}
                    copiedLabel={t('user.wallet.cardCopied')}
                    copied={isCopied('bank-card')}
                    onCopy={() => void handleCopyCard(activeOrder.cardNumber || cardNumber)}
                    badgeText={t('user.wallet.methodCardAutoBadge')}
                  />

                  {/* Exact Unique Amount + Highlighted Suffix + Dual Copy (Toman & Rial) */}
                  {(() => {
                    const formattedPayable = formatToman(activeOrder.payableAmount);
                    const hasUniqueSuffix =
                      activeOrder.payableAmount !== activeOrder.requestedAmount &&
                      activeOrder.payableAmount >= 1000 &&
                      formattedPayable.length > 3;
                    const amountPrefix = hasUniqueSuffix
                      ? formattedPayable.slice(0, -3)
                      : formattedPayable;
                    const amountSuffix = hasUniqueSuffix ? formattedPayable.slice(-3) : '';
                    const exactRial =
                      activeOrder.payableAmountRial ?? activeOrder.payableAmount * 10;

                    return (
                      <div className="rounded-tile border border-ok/35 bg-ok-soft/40 p-3.5 flex flex-col gap-3">
                        <div className="flex flex-col gap-1">
                          <span className="text-[11px] font-medium text-ink-soft">
                            {t('user.wallet.uniqueAmountTitle')}
                          </span>
                          <div className="flex items-baseline gap-1.5 flex-wrap">
                            <bdi
                              dir="ltr"
                              className="inline-flex items-baseline text-xl sm:text-2xl font-bold tnum text-ink tracking-tight"
                            >
                              <span>{amountPrefix}</span>
                              {amountSuffix && (
                                <span className="px-1.5 py-0.5 ms-0.5 rounded-md bg-warn/25 text-warn-fg border border-warn/45 font-extrabold">
                                  {amountSuffix}
                                </span>
                              )}
                            </bdi>
                            <span className="text-xs font-medium text-ink-muted">{currency}</span>
                          </div>
                        </div>

                        {hasUniqueSuffix && (
                          <div className="rounded-ctl border border-warn/35 bg-warn-soft/65 px-2.5 py-2 flex items-start gap-2 text-[11px] text-warn-fg leading-relaxed">
                            <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                            <span>{t('user.wallet.forappDoNotRoundWarning')}</span>
                          </div>
                        )}

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant={isCopied('forapp-amt') ? 'success' : 'secondary'}
                            block
                            onClick={async () => {
                              triggerHaptic('light');
                              if (await copy(String(activeOrder.payableAmount), 'forapp-amt')) {
                                onNotify(t('user.wallet.payableAmountCopied'), 'success');
                              }
                            }}
                          >
                            {isCopied('forapp-amt') ? (
                              <Check className="w-3.5 h-3.5 shrink-0" />
                            ) : (
                              <Copy className="w-3.5 h-3.5 shrink-0" />
                            )}
                            <span>
                              {isCopied('forapp-amt')
                                ? t('common.copied')
                                : t('user.wallet.forappCopyTomanBtn')}
                            </span>
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant={isCopied('forapp-rial') ? 'success' : 'secondary'}
                            block
                            onClick={async () => {
                              triggerHaptic('light');
                              if (await copy(String(exactRial), 'forapp-rial')) {
                                onNotify(t('user.wallet.forappRialCopied'), 'success');
                              }
                            }}
                          >
                            {isCopied('forapp-rial') ? (
                              <Check className="w-3.5 h-3.5 shrink-0" />
                            ) : (
                              <Copy className="w-3.5 h-3.5 shrink-0" />
                            )}
                            <span>
                              {isCopied('forapp-rial')
                                ? t('common.copied')
                                : t('user.wallet.forappCopyRialBtn')}
                            </span>
                          </Button>
                        </div>

                        <div className="flex flex-col gap-1 pt-1 border-t border-ok/20">
                          <p className="text-[11px] text-ink-soft m-0 leading-relaxed tnum">
                            {t('user.wallet.forappExactRial').replace(
                              '{rial}',
                              formatNumber(exactRial)
                            )}
                          </p>
                          <p className="text-[11px] text-ok-fg m-0 leading-relaxed">
                            {t('user.wallet.forappNoReceiptNeeded')}
                          </p>
                        </div>
                      </div>
                    );
                  })()}

                  <div className="flex flex-col sm:flex-row gap-2">
                    <Button
                      type="button"
                      size="md"
                      variant="primary"
                      className="flex-1"
                      loading={isCheckingOrder}
                      onClick={() => void handleCheckActiveOrderStatus()}
                      icon={<RefreshCw className="w-4 h-4 shrink-0" />}
                    >
                      <span>
                        {isCheckingOrder
                          ? t('user.wallet.orderCheckingStatus')
                          : t('user.wallet.orderCheckStatusBtn')}
                      </span>
                    </Button>
                    {!confirmCancelOrder && (
                      <Button
                        type="button"
                        size="md"
                        variant="secondary"
                        disabled={isCancellingOrder}
                        onClick={() => {
                          triggerHaptic('warning');
                          setConfirmCancelOrder(true);
                        }}
                      >
                        <X className="w-4 h-4 shrink-0" />
                        <span>{t('user.wallet.orderCancelBtn')}</span>
                      </Button>
                    )}
                  </div>

                  {confirmCancelOrder && (
                    <div className="rounded-tile border border-warn/35 bg-warn-soft/75 p-3 flex flex-col gap-2.5 anim-pop">
                      <div className="flex items-start gap-2 text-xs text-warn-fg leading-relaxed">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                        <span>{t('user.wallet.orderCancelBtn')}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          className="flex-1"
                          disabled={isCancellingOrder}
                          onClick={() => setConfirmCancelOrder(false)}
                        >
                          {t('common.cancel')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="danger"
                          className="flex-1"
                          loading={isCancellingOrder}
                          onClick={() => void handleCancelActiveOrder()}
                        >
                          {t('common.confirm')}
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* 5-Minute Delayed Confirmation Guidance Banner */}
                  {activeOrder.status === 'pending' &&
                    remainingSeconds > 0 &&
                    elapsedSeconds >= FORAPP_MANUAL_HINT_DELAY_SECONDS &&
                    !pendingReceipt && (
                      <div className="rounded-tile border border-warn/35 bg-warn-soft/50 p-3.5 flex flex-col gap-2.5 text-start anim-pop">
                        <div className="flex items-start gap-2.5">
                          <AlertCircle className="w-4 h-4 text-warn-fg shrink-0 mt-0.5" />
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="text-xs font-semibold text-ink">
                              {t('user.wallet.forappDelayedHintTitle')}
                            </div>
                            <p className="text-[11px] text-ink-soft m-0 leading-relaxed">
                              {t('user.wallet.forappDelayedHintBody')}
                            </p>
                          </div>
                        </div>
                        {settings?.nativeReceiptUploadEnabled && !showManualFallbackOnOrder ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={() => {
                              triggerHaptic('selection');
                              setShowManualFallbackOnOrder(true);
                            }}
                          >
                            <Upload className="w-3.5 h-3.5 shrink-0" />
                            <span>{t('user.wallet.forappDelayedHintAction')}</span>
                          </Button>
                        ) : !settings?.nativeReceiptUploadEnabled && settings?.botUsername ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={() => {
                              triggerHaptic('selection');
                              openTelegramLinkAndMinimize(
                                `https://t.me/${settings.botUsername.replace(/^@+/u, '')}?start=topup`
                              );
                            }}
                          >
                            <Send className="w-3.5 h-3.5 shrink-0" />
                            <span>{t('user.wallet.sendReceiptDirect')}</span>
                          </Button>
                        ) : null}
                      </div>
                    )}

                  {/* Optional Manual Receipt Fallback */}
                  {settings?.nativeReceiptUploadEnabled && !pendingReceipt && (
                    <div className="pt-2 border-t border-line space-y-2.5">
                      <button
                        type="button"
                        onClick={() => setShowManualFallbackOnOrder((v) => !v)}
                        className="text-xs font-medium text-brand-fg hover:underline cursor-pointer"
                      >
                        {showManualFallbackOnOrder
                          ? t('user.wallet.forappManualFallbackHide')
                          : t('user.wallet.forappManualFallbackToggle')}
                      </button>

                      {showManualFallbackOnOrder && (
                        <div className="flex flex-col gap-2.5">
                          <ReceiptDropzone
                            compact
                            selectedFile={selectedFile}
                            onFileSelect={(e) => void handleFileChange(e)}
                            disabled={isSubmittingReceipt}
                            error={topupError}
                            uploadLabel={t('user.wallet.uploadReceiptLabel')}
                          />

                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            block
                            loading={isSubmittingReceipt}
                            disabled={!selectedFile || isSubmittingReceipt}
                            onClick={() => void handleSubmitReceipt()}
                            icon={<Upload className="w-4 h-4 shrink-0" />}
                          >
                            <span>
                              {isSubmittingReceipt
                                ? t('user.wallet.submittingReceipt')
                                : t('user.wallet.submitReceiptButton')}
                            </span>
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </>
              ) : (
                /* NOWPayments Active Crypto Invoice */
                <>
                  {activeOrder.status === 'confirming' && (
                    <div className="rounded-tile border border-brand/35 bg-brand-soft p-3 text-xs text-brand-fg flex items-start gap-2">
                      <RefreshCw className="w-4 h-4 shrink-0 mt-0.5 animate-spin" />
                      <span>{t('user.wallet.cryptoConfirmingBanner')}</span>
                    </div>
                  )}

                  {activeOrder.status === 'partially_paid' && (
                    <div className="rounded-tile border border-danger/35 bg-danger-soft p-3 text-xs text-danger-fg flex items-start gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>{t('user.wallet.cryptoPartialPaidWarning')}</span>
                    </div>
                  )}

                  <div className="rounded-tile border border-brand/25 bg-brand-soft/40 p-3.5 space-y-2 text-xs tnum">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-ink-muted">{t('common.amount')}</span>
                      <span className="font-bold text-sm text-ink">
                        <bdi dir="ltr">{formatToman(activeOrder.payableAmount)}</bdi> {currency}
                      </span>
                    </div>
                    {activeOrder.fiatAmountUsd && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-ink-muted">USD</span>
                        <bdi dir="ltr" className="font-mono font-semibold text-brand-fg">
                          ${activeOrder.fiatAmountUsd} USD
                        </bdi>
                      </div>
                    )}
                    {activeOrder.payCurrency && activeOrder.payAmount != null && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-ink-muted">
                          {t('user.wallet.cryptoPayAmountLabel')}
                        </span>
                        <bdi dir="ltr" className="font-mono font-semibold text-ink">
                          {activeOrder.payAmount} {activeOrder.payCurrency.toUpperCase()}
                        </bdi>
                      </div>
                    )}
                    {activeOrder.actuallyPaid != null && Number(activeOrder.actuallyPaid) > 0 && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-ink-muted">
                          {t('user.wallet.cryptoActuallyPaidLabel')}
                        </span>
                        <bdi dir="ltr" className="font-mono font-semibold text-ok-fg">
                          {activeOrder.actuallyPaid} {(activeOrder.payCurrency ?? '').toUpperCase()}
                        </bdi>
                      </div>
                    )}
                    {activeOrder.providerStatus && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-ink-muted">
                          {t('user.wallet.cryptoProviderStatusLabel')}
                        </span>
                        <bdi dir="ltr" className="font-mono text-[11px] text-ink-soft">
                          {activeOrder.providerStatus}
                        </bdi>
                      </div>
                    )}
                    {(activeOrder.cashbackPercent ?? 0) > 0 && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-ink-muted">
                          {t('user.wallet.cryptoCashbackLabel')}
                        </span>
                        <Badge variant="success" size="xs">
                          <bdi dir="ltr">
                            +{formatPercent(activeOrder.cashbackPercent ?? 0, locale)}
                          </bdi>
                        </Badge>
                      </div>
                    )}
                    {activeOrder.exchangeRateTomanPerUsd && (
                      <div className="flex items-center justify-between gap-2 pt-1 border-t border-brand/15">
                        <span className="text-ink-muted">
                          {t('user.wallet.cryptoRateBadge')
                            .replace('{rate}', formatToman(activeOrder.exchangeRateTomanPerUsd))
                            .replace('{currency}', currency)}
                        </span>
                      </div>
                    )}
                  </div>

                  {activeOrder.paymentUrl && activeOrder.status !== 'confirming' && (
                    <Button
                      type="button"
                      size="md"
                      variant="primary"
                      block
                      onClick={() => handleOpenExternalGateway(activeOrder.paymentUrl!)}
                    >
                      <ExternalLink className="w-4 h-4 shrink-0" />
                      <span>{t('user.wallet.cryptoOpenGatewayBtn')}</span>
                    </Button>
                  )}

                  <div className="flex flex-col sm:flex-row gap-2">
                    <Button
                      type="button"
                      size="md"
                      variant={activeOrder.status === 'confirming' ? 'primary' : 'secondary'}
                      className="flex-1"
                      loading={isCheckingOrder}
                      onClick={() => void handleCheckActiveOrderStatus()}
                      icon={<RefreshCw className="w-4 h-4 shrink-0" />}
                    >
                      <span>
                        {isCheckingOrder
                          ? t('user.wallet.orderCheckingStatus')
                          : t('user.wallet.orderCheckStatusBtn')}
                      </span>
                    </Button>
                    {activeOrder.status === 'pending' && !confirmCancelOrder && (
                      <Button
                        type="button"
                        size="md"
                        variant="secondary"
                        disabled={isCancellingOrder}
                        onClick={() => {
                          triggerHaptic('warning');
                          setConfirmCancelOrder(true);
                        }}
                      >
                        <X className="w-4 h-4 shrink-0" />
                        <span>{t('user.wallet.orderCancelBtn')}</span>
                      </Button>
                    )}
                    {(activeOrder.status === 'partially_paid' ||
                      activeOrder.status === 'expired' ||
                      activeOrder.status === 'failed' ||
                      activeOrder.status === 'cancelled') && (
                      <Button
                        type="button"
                        size="md"
                        variant="secondary"
                        onClick={() => {
                          triggerHaptic('selection');
                          dismissedOrderIdRef.current = activeOrder.id;
                          setActiveOrder(null);
                          setShowManualFallbackOnOrder(false);
                          setConfirmCancelOrder(false);
                          setTopupError(null);
                          queryClient.setQueryData<UserProfileResponse>(
                            queryKeys.user.profile,
                            (prev) => (prev ? { ...prev, activePaymentOrder: null } : prev)
                          );
                        }}
                      >
                        <X className="w-4 h-4 shrink-0" />
                        <span>{t('common.back')}</span>
                      </Button>
                    )}
                  </div>

                  {activeOrder.status === 'pending' && confirmCancelOrder && (
                    <div className="rounded-tile border border-warn/35 bg-warn-soft/75 p-3 flex flex-col gap-2.5 anim-pop">
                      <div className="flex items-start gap-2 text-xs text-warn-fg leading-relaxed">
                        <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                        <span>{t('user.wallet.orderCancelBtn')}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          className="flex-1"
                          disabled={isCancellingOrder}
                          onClick={() => setConfirmCancelOrder(false)}
                        >
                          {t('common.cancel')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="danger"
                          className="flex-1"
                          loading={isCancellingOrder}
                          onClick={() => void handleCancelActiveOrder()}
                        >
                          {t('common.confirm')}
                        </Button>
                      </div>
                    </div>
                  )}

                  {activeOrder.status === 'partially_paid' && settings?.supportUrl && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      block
                      onClick={() => handleOpenExternalGateway(settings.supportUrl!)}
                    >
                      <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                      <span>{t('user.dashboard.supportHelp')}</span>
                    </Button>
                  )}
                </>
              )}
            </Card>
          ) : paymentMethod === 'crypto' && nowpaymentsEnabled ? (
            /* NOWPayments Crypto Amount Selection Form */
            <Card padding="lg" className="flex flex-col gap-4 text-start">
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <Coins className="w-4 h-4 text-brand-fg shrink-0" />
                    <h3 className="text-sm font-semibold text-ink m-0">
                      {t('user.wallet.cryptoTopupTitle')}
                    </h3>
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <Badge variant="info" size="xs">
                      {t('user.wallet.cryptoRateBadge')
                        .replace('{rate}', formatToman(npUsdRate))
                        .replace('{currency}', currency)}
                    </Badge>
                    {npCashbackPercent > 0 && (
                      <Badge variant="success" size="xs">
                        {t('user.wallet.cryptoCashbackBadge').replace(
                          '{percent}',
                          formatNumber(npCashbackPercent)
                        )}
                      </Badge>
                    )}
                  </div>
                </div>
                <span className="text-[11px] text-ink-muted tnum">
                  {t('user.wallet.topupMinMaxHint')
                    .replace('{min}', formatToman(npMinAmount))
                    .replace('{max}', formatToman(npMaxAmount))
                    .replaceAll('{currency}', currency)}
                </span>
              </div>

              <form onSubmit={(e) => void handlePrepareTopup(e)} className="flex flex-col gap-3.5">
                <p className="text-xs leading-relaxed text-ink-muted m-0">
                  {t('user.wallet.cryptoTopupDesc')}
                </p>

                {validPresets.length > 0 && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {validPresets.map((val) => {
                      const selected = parsedAmount === val;
                      return (
                        <button
                          key={val}
                          type="button"
                          onClick={() => {
                            triggerHaptic('selection');
                            setAmountInput(String(val));
                            if (topupError) setTopupError(null);
                          }}
                          className={`h-9 px-2 rounded-ctl text-xs font-semibold border press rs-focus cursor-pointer tnum transition-colors ${
                            selected
                              ? 'bg-brand border-brand text-brand-ink'
                              : 'bg-surface-2 border-line text-ink-soft hover:border-line-strong'
                          }`}
                        >
                          <bdi dir="ltr">{formatToman(val)}</bdi>
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className="flex flex-col gap-1.5">
                  <label className="text-xs font-medium text-ink-soft">
                    {t('user.wallet.enterAmountLabel').replace('{currency}', currency)}
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    dir="ltr"
                    value={amountInput}
                    onChange={(e) => {
                      setAmountInput(e.target.value);
                      if (topupError) setTopupError(null);
                    }}
                    placeholder={String(npMinAmount)}
                    disabled={isPreparingTopup}
                    className="w-full min-h-11 px-3 rounded-ctl border border-line bg-surface-2 text-[16px] sm:text-sm font-mono font-semibold text-ink tnum rs-focus"
                  />
                  {parsedAmount > 0 && npUsdRate > 0 && (
                    <span className="text-[11px] text-brand-fg font-medium tnum">
                      {t('user.wallet.cryptoEstimatedUsd').replace(
                        '{usd}',
                        (Math.ceil((parsedAmount * 100) / npUsdRate) / 100).toFixed(2)
                      )}
                    </span>
                  )}
                </div>

                {topupError && (
                  <div className="rounded-tile border border-danger/30 bg-danger-soft p-2.5 text-xs text-danger-fg flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{topupError}</span>
                  </div>
                )}

                <LiquidGlassButton
                  type="submit"
                  size="md"
                  variant="primary"
                  block
                  loading={isPreparingTopup}
                  disabled={!isAmountValid || isPreparingTopup}
                  icon={<Coins />}
                >
                  {isPreparingTopup
                    ? t('user.wallet.preparingTopup')
                    : t('user.wallet.cryptoCreateInvoiceBtn')}
                </LiquidGlassButton>
              </form>
            </Card>
          ) : !cardPaymentEligible && !preparedTopup ? (
            <Card padding="lg" className="flex flex-col items-center text-center gap-3.5">
              <IconTile tone="warn" size="lg">
                <CreditCard />
              </IconTile>
              <div className="flex flex-col gap-1 max-w-sm">
                <h3 className="text-sm font-semibold text-ink m-0">
                  {t('user.wallet.cardBlockedTitle')}
                </h3>
                <p className="text-xs text-ink-muted leading-relaxed m-0">
                  {cardPaymentBlockReason === 'account_too_new'
                    ? t('user.wallet.cardAccountTooNewDesc')
                        .replace('{days}', formatNumber(cardPaymentMinAccountDays))
                        .replace('{remaining}', formatNumber(cardPaymentRemainingDays))
                    : t('user.wallet.cardBlockedDesc')}
                </p>
              </div>
            </Card>
          ) : allCardsCapReached && !preparedTopup ? (
            <Card padding="lg" className="flex flex-col items-center text-center gap-3.5">
              <IconTile tone="warn" size="lg">
                <CreditCard />
              </IconTile>
              <div className="flex flex-col gap-1 max-w-sm">
                <h3 className="text-sm font-semibold text-ink m-0">
                  {t('user.wallet.allCardsCapTitle')}
                </h3>
                <p className="text-xs text-ink-muted leading-relaxed m-0">
                  {t('user.wallet.allCardsCapDesc')}
                </p>
              </div>
            </Card>
          ) : activeCard.cardNumber ? (
            <Card padding="lg" className="flex flex-col gap-4 text-start">
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {forappEnabled ? (
                      <Zap className="w-4 h-4 text-ok-fg shrink-0" />
                    ) : (
                      <CreditCard className="w-4 h-4 text-warn-fg shrink-0" />
                    )}
                    <h3 className="text-sm font-semibold text-ink m-0">
                      {forappEnabled
                        ? t('user.wallet.forappAutoTitle')
                        : t('user.wallet.cardTopupTitle')}
                    </h3>
                  </div>
                  {preparedTopup && (
                    <button
                      type="button"
                      onClick={() => {
                        setPreparedTopup(null);
                        setSelectedFile(null);
                        setTopupError(null);
                      }}
                      className="text-xs text-brand-fg font-medium hover:underline cursor-pointer"
                    >
                      {t('user.wallet.backToAmount')}
                    </button>
                  )}
                </div>

                <span className="text-[11px] text-ink-muted tnum">
                  {t('user.wallet.topupMinMaxHint')
                    .replace('{min}', formatToman(minAmount))
                    .replace('{max}', formatToman(maxAmount))
                    .replaceAll('{currency}', currency)}
                </span>
              </div>

              {!preparedTopup ? (
                /* Step 1: Select Amount to Prepare Card & Unique Amount */
                <form
                  onSubmit={(e) => void handlePrepareTopup(e)}
                  className="flex flex-col gap-3.5"
                >
                  <p className="text-xs leading-relaxed text-ink-muted m-0">
                    {forappEnabled ? t('user.wallet.forappAutoDesc') : t('user.wallet.step1Desc')}
                  </p>

                  {validPresets.length > 0 && (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      {validPresets.map((val) => {
                        const selected = parsedAmount === val;
                        return (
                          <button
                            key={val}
                            type="button"
                            onClick={() => {
                              triggerHaptic('selection');
                              setAmountInput(String(val));
                              if (topupError) setTopupError(null);
                            }}
                            className={`h-9 px-2 rounded-ctl text-xs font-semibold border press rs-focus cursor-pointer tnum transition-colors ${
                              selected
                                ? 'bg-brand border-brand text-brand-ink'
                                : 'bg-surface-2 border-line text-ink-soft hover:border-line-strong'
                            }`}
                          >
                            <bdi dir="ltr">{formatToman(val)}</bdi>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  <div className="flex flex-col gap-1.5">
                    <label className="text-xs font-medium text-ink-soft">
                      {t('user.wallet.enterAmountLabel').replace('{currency}', currency)}
                    </label>
                    <input
                      type="text"
                      inputMode="numeric"
                      dir="ltr"
                      value={amountInput}
                      onChange={(e) => {
                        setAmountInput(e.target.value);
                        if (topupError) setTopupError(null);
                      }}
                      placeholder={String(minAmount)}
                      disabled={isPreparingTopup || Boolean(pendingReceipt)}
                      className="w-full min-h-11 px-3 rounded-ctl border border-line bg-surface-2 text-[16px] sm:text-sm font-mono font-semibold text-ink tnum rs-focus"
                    />
                  </div>

                  {topupError && (
                    <div className="rounded-tile border border-danger/30 bg-danger-soft p-2.5 text-xs text-danger-fg flex items-start gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>{topupError}</span>
                    </div>
                  )}

                  <div className="flex flex-col sm:flex-row gap-2.5">
                    <LiquidGlassButton
                      type="submit"
                      size="md"
                      variant="primary"
                      className="w-full sm:flex-1"
                      loading={isPreparingTopup}
                      disabled={!isAmountValid || isPreparingTopup || Boolean(pendingReceipt)}
                      icon={<ArrowRight className="rtl:rotate-180" />}
                      iconPosition="end"
                    >
                      {isPreparingTopup
                        ? t('user.wallet.preparingTopup')
                        : forappEnabled
                          ? t('user.wallet.forappCreateOrderBtn')
                          : t('user.wallet.prepareTopupButton')}
                    </LiquidGlassButton>
                    <Button
                      type="button"
                      size="md"
                      variant="secondary"
                      onClick={() => handleOpenBotForReceipt()}
                      className="h-10 min-h-10 rounded-full w-full sm:w-auto shrink-0"
                    >
                      <Send className="w-4 h-4 shrink-0 text-brand-fg" />
                      <span>{t('user.wallet.topupInBot')}</span>
                    </Button>
                  </div>
                </form>
              ) : (
                /* Step 2: Bank Card + Exact Unique Amount + Native Receipt Upload */
                <div className="flex flex-col gap-4 anim-pop">
                  {/* Anodized Matte Bank Card Presentation */}
                  <BankCardHero
                    showChip
                    bankName={preparedTopup.card.bankName || t('user.wallet.bankCard')}
                    cardNumber={preparedTopup.card.cardNumber}
                    cardHolder={preparedTopup.card.cardHolder}
                    cardNumberLabel={t('user.wallet.cardNumber')}
                    cardHolderLabel={t('user.wallet.cardHolder')}
                    copyLabel={t('user.wallet.copyCard')}
                    copiedLabel={t('user.wallet.cardCopied')}
                    copied={isCopied('bank-card')}
                    onCopy={() => void handleCopyCard(preparedTopup.card.cardNumber)}
                  />

                  {/* Exact Payable Amount Banner */}
                  <div
                    className={`rounded-tile border p-3.5 flex flex-col gap-2 ${
                      preparedTopup.isUniqueAmount
                        ? 'border-warn/35 bg-warn-soft'
                        : 'border-brand/25 bg-brand-soft/60'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex flex-col">
                        <span className="text-[11px] font-medium text-ink-soft">
                          {preparedTopup.isUniqueAmount
                            ? t('user.wallet.uniqueAmountTitle')
                            : t('common.amount')}
                        </span>
                        <div className="flex items-baseline gap-1.5 mt-0.5">
                          <bdi dir="ltr" className="text-lg font-bold tnum text-ink">
                            {formatToman(preparedTopup.payableAmount)}
                          </bdi>
                          <span className="text-xs font-medium text-ink-muted">{currency}</span>
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant={isCopied('payable-amount') ? 'success' : 'secondary'}
                        onClick={() => void handleCopyPayableAmount()}
                      >
                        {isCopied('payable-amount') ? (
                          <Check className="w-3.5 h-3.5" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {isCopied('payable-amount')
                            ? t('common.copied')
                            : t('user.wallet.copyPayableAmount')}
                        </span>
                      </Button>
                    </div>
                    {preparedTopup.isUniqueAmount && (
                      <p className="text-[11px] text-warn-fg m-0 leading-relaxed tnum">
                        {t('user.wallet.uniqueAmountNotice')
                          .replace('{amount}', formatToman(preparedTopup.payableAmount))
                          .replace('{currency}', currency)}
                      </p>
                    )}
                  </div>

                  {/* Native File Upload Box */}
                  {preparedTopup.nativeUploadEnabled && (
                    <div className="flex flex-col gap-2.5">
                      <ReceiptDropzone
                        selectedFile={selectedFile}
                        onFileSelect={(e) => void handleFileChange(e)}
                        disabled={isSubmittingReceipt}
                        error={topupError}
                        uploadLabel={t('user.wallet.uploadReceiptLabel')}
                        uploadHint={t('user.wallet.uploadReceiptHint')}
                        changeLabel={t('user.wallet.changeReceiptFile')}
                      />

                      <LiquidGlassButton
                        type="button"
                        size="md"
                        variant="primary"
                        block
                        loading={isSubmittingReceipt}
                        disabled={!selectedFile || isSubmittingReceipt}
                        icon={<Upload />}
                        onClick={() => void handleSubmitReceipt()}
                      >
                        {isSubmittingReceipt
                          ? t('user.wallet.submittingReceipt')
                          : t('user.wallet.submitReceiptButton')}
                      </LiquidGlassButton>
                    </div>
                  )}

                  {/* Optional Bot Fallback */}
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    block
                    onClick={() =>
                      handleOpenBotForReceipt(`topup_${preparedTopup.requestedAmount}`)
                    }
                  >
                    <Send className="w-3.5 h-3.5 shrink-0" />
                    <span>{t('user.wallet.openBotTopup')}</span>
                  </Button>
                </div>
              )}
            </Card>
          ) : (
            <Card padding="lg" className="flex flex-col items-center text-center gap-3.5">
              <IconTile tone="warn" size="lg">
                <CreditCard />
              </IconTile>
              <div className="flex flex-col gap-1 max-w-sm">
                <h3 className="text-sm font-semibold text-ink m-0">
                  {t('user.wallet.cardTopupUnavailableTitle')}
                </h3>
                <p className="text-xs text-ink-muted leading-relaxed m-0">
                  {t('user.wallet.cardTopupUnavailableDesc')}
                </p>
              </div>
              <Button size="md" variant="primary" onClick={() => handleOpenBotForReceipt('topup')}>
                <ExternalLink className="w-4 h-4 shrink-0" />
                <span>{t('user.wallet.topupInBot')}</span>
              </Button>
            </Card>
          )}

          {/* Gift Credit Redemption Card (hidden when group disallows promo codes) */}
          {allowPromoCodes && (
            <Card padding="md" className="flex flex-col gap-3 text-start">
              <div className="flex items-center gap-2">
                <Gift className="w-4 h-4 text-brand-fg shrink-0" />
                <h3 className="text-sm font-semibold text-ink m-0">
                  {t('user.wallet.giftCodeTitle')}
                </h3>
              </div>
              <p className="text-xs text-ink-muted m-0 leading-relaxed">
                {t('user.wallet.giftCodeDesc')}
              </p>
              <form
                onSubmit={(e) => void handleRedeemGiftCode(e)}
                className="flex items-center gap-2"
              >
                <input
                  type="text"
                  dir="ltr"
                  value={giftCode}
                  onChange={(e) => {
                    setGiftCode(e.target.value);
                    if (giftFeedback) setGiftFeedback(null);
                  }}
                  placeholder={t('user.wallet.giftCodePlaceholder')}
                  aria-label={t('user.wallet.giftCodeTitle')}
                  className="flex-1 h-11 px-3.5 rounded-ctl border border-line bg-surface-2 text-[16px] sm:text-sm font-mono text-ink placeholder:text-ink-muted rs-focus"
                />
                <Button
                  type="submit"
                  size="md"
                  variant="secondary"
                  disabled={!giftCode.trim() || isRedeemingGift}
                  loading={isRedeemingGift}
                  className="shrink-0"
                >
                  {t('user.wallet.giftCodeRedeem')}
                </Button>
              </form>
              {giftFeedback && (
                <p
                  className={`text-xs m-0 ${
                    giftFeedback.type === 'success' ? 'text-ok-fg' : 'text-danger-fg'
                  }`}
                >
                  {giftFeedback.message}
                </p>
              )}
            </Card>
          )}
        </div>

        {/* Right Column: Transactions Ledger + Receipt History */}
        <section className="lg:col-span-5 flex flex-col gap-3">
          <SectionHeader icon={<History />} title={t('user.wallet.txHistory')} />

          <SegmentedControl
            value={historyMode}
            onChange={(val) => {
              triggerHaptic('selection');
              setHistoryMode(val);
            }}
            ariaLabel={t('user.wallet.txHistory')}
            options={[
              {
                id: 'transactions',
                label: t('user.wallet.historyTabTransactions'),
                icon: History,
                tone: 'brand',
              },
              {
                id: 'receipts',
                label: t('user.wallet.historyTabReceipts'),
                icon: Receipt,
                tone: 'brand',
              },
            ]}
          />

          {historyMode === 'transactions' ? (
            <>
              {/* Category Filter Chips */}
              <div className="flex items-center gap-1.5 overflow-x-auto overscroll-x-contain touch-pan-x no-scrollbar rs-scroll-fade-x pb-0.5">
                {(
                  [
                    { id: 'all', label: t('user.wallet.txFilterAll') },
                    { id: 'topup', label: t('user.wallet.txFilterTopup') },
                    { id: 'purchase', label: t('user.wallet.txFilterPurchase') },
                    { id: 'rewards', label: t('user.wallet.txFilterRewards') },
                    { id: 'transfer', label: t('user.wallet.txFilterTransfer') },
                  ] as const
                ).map((chip) => (
                  <button
                    key={chip.id}
                    type="button"
                    onClick={() => {
                      triggerHaptic('selection');
                      setTxFilter(chip.id);
                      setPage(1);
                    }}
                    className={`h-8 px-2.5 rounded-full text-[11px] font-medium border shrink-0 press rs-focus cursor-pointer transition-colors ${
                      txFilter === chip.id
                        ? 'bg-brand border-brand text-brand-ink'
                        : 'bg-surface border-line text-ink-soft hover:border-line-strong'
                    }`}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>

              {isLoadingTxPage ? (
                <SkeletonList count={3} />
              ) : isTxError && currentTransactions.length === 0 ? (
                <Card padding="lg" className="flex flex-col items-center gap-2.5 text-center">
                  <p role="alert" className="text-xs text-danger-fg m-0">
                    {t('common.networkError')}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => void refetchTx()}
                  >
                    <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                    <span>{t('common.retry')}</span>
                  </Button>
                </Card>
              ) : currentTransactions.length === 0 ? (
                <Card padding="lg" className="text-center text-xs text-ink-muted">
                  {t('user.wallet.txEmpty')}
                </Card>
              ) : (
                <div className="flex flex-col gap-3">
                  <div className="rs-grouped-list divide-y divide-line anim-stagger">
                    {currentTransactions.map((tx, idx) => (
                      <div key={tx.id} className={idx >= 4 ? 'rs-list-item-auto' : undefined}>
                        <TransactionItem tx={tx} currency={currency} grouped />
                      </div>
                    ))}
                  </div>

                  <Pagination
                    page={page}
                    totalPages={totalPages}
                    disabled={isFetchingTx}
                    prevLabel={t('user.wallet.paginationPrev')}
                    nextLabel={t('user.wallet.paginationNext')}
                    pageLabel={t('user.wallet.paginationPage')
                      .replace('{page}', formatNumber(page))
                      .replace('{totalPages}', formatNumber(totalPages))}
                    onPageChange={(nextPage) => {
                      triggerHaptic('selection');
                      setPage(nextPage);
                    }}
                  />
                </div>
              )}
            </>
          ) : isFetchingReceipts && receiptsList.length === 0 ? (
            <SkeletonList count={3} />
          ) : isReceiptsError && receiptsList.length === 0 ? (
            <Card padding="lg" className="flex flex-col items-center gap-2.5 text-center">
              <p role="alert" className="text-xs text-danger-fg m-0">
                {t('common.networkError')}
              </p>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => void refetchReceipts()}
              >
                <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                <span>{t('common.retry')}</span>
              </Button>
            </Card>
          ) : receiptsList.length === 0 ? (
            <Card padding="lg" className="text-center text-xs text-ink-muted">
              {t('user.wallet.receiptsEmpty')}
            </Card>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="rs-grouped-list divide-y divide-line anim-stagger">
                {receiptsList.map((r) => {
                  const badgeVariant =
                    r.status === 'approved'
                      ? 'success'
                      : r.status === 'rejected' || r.status === 'voided'
                        ? 'error'
                        : 'warning';
                  const statusLabel =
                    r.status === 'approved'
                      ? t('common.statusApproved')
                      : r.status === 'rejected'
                        ? t('common.statusRejected')
                        : r.status === 'voided'
                          ? t('common.statusVoided')
                          : t('common.statusPending');
                  return (
                    <div
                      key={r.id}
                      className="px-4 py-3 flex items-center justify-between gap-2.5 text-start"
                    >
                      <div className="flex flex-col gap-0.5 min-w-0">
                        <div className="flex items-center gap-2">
                          <bdi dir="ltr" className="text-xs sm:text-sm font-semibold tnum text-ink">
                            {formatToman(r.amount)} {currency}
                          </bdi>
                          <Badge variant={badgeVariant} size="xs">
                            {statusLabel}
                          </Badge>
                        </div>
                        <span className="text-[11px] text-ink-muted tnum truncate">
                          <bdi dir="ltr">#{r.shortId}</bdi> · {formatIsoDate(r.createdAt)}
                          {r.cardNumber ? (
                            <>
                              {' '}
                              · <bdi dir="ltr">{r.cardNumber}</bdi>
                            </>
                          ) : null}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>

              <Pagination
                page={receiptsPage}
                totalPages={receiptsTotalPages}
                disabled={isFetchingReceipts}
                prevLabel={t('user.wallet.paginationPrev')}
                nextLabel={t('user.wallet.paginationNext')}
                pageLabel={t('user.wallet.paginationPage')
                  .replace('{page}', formatNumber(receiptsPage))
                  .replace('{totalPages}', formatNumber(receiptsTotalPages))}
                onPageChange={(nextPage) => {
                  triggerHaptic('selection');
                  setReceiptsPage(nextPage);
                }}
              />
            </div>
          )}
        </section>
      </div>

      {/* Native Wallet-to-Wallet Transfer Modal */}
      <WalletTransferModal
        isOpen={isTransferModalOpen}
        onClose={() => setIsTransferModalOpen(false)}
        availableBalance={transferableBalance}
        hasCreditLimit={creditLimit > 0}
        debtAmount={debtAmount}
        minAmount={transferMinAmount}
        currency={currency}
        onNotify={onNotify}
      />
    </div>
  );
};
