/**
 * Telegram Admin Texts catalog re-export.
 * Single source of truth lives in `domain/services/TranslationTextCatalog.ts`
 * so Telegram Admin and WebApp Admin share 100% identical classification & metadata.
 */
export {
  alternateLocale,
  classifyTextAudience,
  classifyTextKind,
  classifyTranslationKey,
  countTranslationKeysByBucket,
  ESSENTIAL_USER_BUTTONS,
  ESSENTIAL_USER_TEXTS,
  filterTranslationKeys,
  getCategoriesForAudience,
  getEssentialButtonItem,
  getEssentialTextItem,
  getSamplePlaceholderValues,
  getTextCategory,
  localeDisplayLabel,
  matchesTranslationKeyFilter,
  MAX_BUTTON_LABEL_LENGTH,
  PLACEHOLDER_DESCRIPTIONS,
  PLACEHOLDER_METADATA,
  TEXT_CATEGORIES,
  validateBotTextOverride,
  validateTelegramMarkdownSyntax,
  validateTemplateMarkdownSyntax,
  type BotTextValidationResult,
  type EssentialButtonItem,
  type EssentialTextItem,
  type PlaceholderMeta,
  type TextAudience,
  type TextCategory,
  type TextCategoryId,
  type TextItemKind,
  type TranslationBucketCounts,
  type TranslationKeyFilter,
} from '../../../domain/services/TranslationTextCatalog.js';
