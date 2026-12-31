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
      case 'ADDON_EXTRA_GB_DISABLED':
        return t('user.services.addonExtraGbDisabled');
      case 'ADDON_EXTRA_DAYS_DISABLED':
        return t('user.services.addonExtraDaysDisabled');
      case 'CURRENCY_RATE_UNAVAILABLE':
        return t('user.shop.currencyRateUnavailable');
      case 'CARD_PAYMENT_BLOCKED':
        return t('user.wallet.cardBlockedDesc');
      case 'CARD_PAYMENT_ACCOUNT_TOO_NEW':
        return t('user.wallet.cardAccountTooNewGeneric');
      case 'NEXT_PLAN_NOT_SUPPORTED':
        return t('user.services.nextPlanDisabledError');
      case 'NEXT_PLAN_NOT_ELIGIBLE':
        return t('user.services.nextPlanNotEligibleError');
      case 'NO_NEXT_PLAN_QUEUED':
        return t('user.services.nextPlanEmptyError');
      case 'CONFIG_DISABLED_CANNOT_ADDON':
        return t('user.services.addonUnavailableDisabled');
      case 'CONFIG_EXPIRED_CANNOT_ADD_GB':
        return t('user.services.addonUnavailableExpired');
      case 'CONFIG_UNLIMITED_CANNOT_ADD_GB':
        return t('user.services.addonUnavailableUnlimited');
      case 'CONFIG_NEVER_EXPIRES_CANNOT_ADD_DAYS':
        return t('user.services.addonUnavailableNeverExpires');
      case 'CONFIG_HAS_ACTIVE_INTENTS':
        return t('user.services.configHasActiveIntentsError');
      case 'TUTORIALS_DISABLED':
        return t('user.tutorials.disabledError');
      case 'GIFT_REWARD_USED':
        return t('user.services.refundReasonGiftUsed');
      case 'PRICE_MISMATCH':
      case 'PURCHASE_QUOTE_CHANGED':
      case 'FIRST_PURCHASE_ALREADY_USED':
        return t('user.shop.priceChangedRetry');
      case 'CONFIG_DISABLED_CANNOT_RENEW':
        return t('user.services.addonUnavailableDisabled');
      case 'CONFIG_EXPIRED_CANNOT_TRANSFER':
        return t('user.services.addonUnavailableExpired');
      case 'CONFIG_SUSPENDED_CANNOT_TRANSFER':
        return t('user.services.addonUnavailableDisabled');
      case 'CONFIG_TRANSFER_ACTIVE_OPERATION':
        return t('user.services.configHasActiveIntentsError');
      case 'INVALID_ADDON_BOUNDS':
        return t('common.invalidAddonBounds');
      case 'INVALID_REPORT_GROUP_CHAT_ID':
        return t('common.invalidReportGroupChatId');
      case 'REPORT_GROUP_NOT_CONFIGURED':
        return t('admin.reportGroup.errorNotConfigured');
      case 'REPORT_GROUP_NOT_FORUM':
        return t('admin.reportGroup.errorNotForum');
      case 'MISSING_MANAGE_TOPICS_PERMISSION':
        return t('admin.reportGroup.errorMissingPermission');
      case 'REPORT_GROUP_UNREACHABLE':
        return t('admin.reportGroup.errorUnreachable');
      case 'INVALID_BACKUP_INTERVAL':
        return t('admin.reportGroup.validationBackupInterval');
      case 'BACKUP_ALREADY_IN_PROGRESS':
        return t('admin.reportGroup.backupAlreadyRunning');
      case 'BACKUP_SERVICE_UNAVAILABLE':
        return t('admin.reportGroup.backupUnavailable');
      case 'VIP_BANK_CARD_RESTRICTED':
        return t('user.wallet.cardBlockedDesc');
      case 'INVALID_DAILY_REPORT_TIME':
        return t('common.invalidDailyReportTime');
      case 'INVALID_TUTORIALS':
        return t('common.invalidTutorials');
      case 'BOT_TEXT_KEY_NOT_FOUND':
        return t('admin.botTexts.errorNotFound');
      case 'EMPTY':
        return t('admin.botTexts.errorEmpty');
      case 'TOO_LONG':
        return t('admin.botTexts.errorTooLong');
      case 'BUTTON_MULTILINE':
        return t('admin.botTexts.errorButtonMultiline');
      case 'BUTTON_TOO_LONG':
        return t('admin.botTexts.errorButtonTooLong');
      case 'MISSING_PLACEHOLDERS':
        return t('admin.botTexts.errorMissingPlaceholders');
      case 'EXTRA_PLACEHOLDERS':
        return t('admin.botTexts.errorExtraPlaceholders');
      case 'INVALID_MARKDOWN':
        return t('admin.botTexts.errorInvalidMarkdown');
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
