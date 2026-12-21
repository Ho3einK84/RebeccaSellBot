import { ApiClientError } from './api.js';
import type { NestedTranslationKey } from '@/shared/i18n/types.js';

type TranslateFn = (key: NestedTranslationKey) => string;

const RAW_INTERNAL_ERROR_RE =
  /^(?:HTTP\s+\d+|Request timed out|Failed to fetch|NetworkError|Load failed|SyntaxError|TypeError|[A-Z][A-Z0-9_]{3,})/u;

/**
 * Translates thrown API / network errors into clean, localized UI messages so raw
 * English HTTP status strings, SQL errors, or SCREAMING_SNAKE codes never leak to users.
 */
export function mapApiErrorToMessage(
  err: unknown,
  t: TranslateFn,
  fallbackKey: NestedTranslationKey = 'common.error'
): string {
  if (err instanceof ApiClientError) {
    switch (err.code) {
      case 'REQUEST_TIMEOUT':
      case 'INVALID_RESPONSE':
      case 'NETWORK_ERROR':
        return t('common.networkError');
      case 'PANEL_DOWN':
        return t('user.services.panelDownError');
      case 'INSUFFICIENT_BALANCE':
        return t('user.shop.insufficientBalance');
      case 'INVALID_TOPUP_AMOUNT':
      case 'INVALID_AMOUNT':
        return t('common.invalidAmount');
      case 'DUPLICATE_RECEIPT':
        return t('user.wallet.receiptDuplicateError');
      case 'PENDING_RECEIPT_EXISTS':
        return t('user.wallet.pendingReceiptSubtitle');
      case 'PROMO_NOT_ALLOWED':
        return t('user.shop.promoNotAllowedForGroup');
      case 'PROMO_PURCHASE_ONLY':
        return t('user.wallet.giftCodeNotCredit');
      case 'TRANSFER_TARGET_NOT_FOUND':
        return t('user.services.transferTargetNotFound');
      case 'TRANSFER_TO_SELF':
        return t('user.services.transferToSelf');
      case 'TRANSFER_TARGET_BANNED':
        return t('user.services.transferTargetBanned');
      case 'USER_BANNED':
        return t('user.accountBannedDesc');
      default:
        break;
    }

    if (err.status === 408 || err.status >= 500) {
      return t('common.networkError');
    }
    if (err.message && !RAW_INTERNAL_ERROR_RE.test(err.message.trim())) {
      return err.message;
    }
    return t(fallbackKey);
  }

  if (err instanceof TypeError || (err instanceof DOMException && err.name === 'TimeoutError')) {
    return t('common.networkError');
  }

  if (err instanceof Error && err.message && !RAW_INTERNAL_ERROR_RE.test(err.message.trim())) {
    return err.message;
  }

  return t(fallbackKey);
}
