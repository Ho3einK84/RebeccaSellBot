/**
 * Stable barrel for user-facing Telegram conversations.
 *
 * Implementations live in focused modules under ./user/.
 */
export {
  buildCustomCheckoutScreen,
  promptCustomServiceName,
  type CustomNamePromptResult,
} from './user/shared.js';
export {
  buyPackageCustomNameConversation,
  customAmountConversation,
} from './user/purchaseConversations.js';
export {
  autoRenewCustomConversation,
  renewConfigConversation,
} from './user/renewalConversations.js';
export { promoConversation } from './user/promoConversation.js';
export {
  editConfigLabelConversation,
  transferConfigConversation,
} from './user/configConversations.js';
export { transferBalanceConversation } from './user/walletTransferConversation.js';
export {
  buildTopupPresets,
  computeReceiptFileSha256,
  formatCardNumberGrouped,
  topupConversation,
  type TopupReceiptMediaInput,
} from './user/topupConversation.js';
