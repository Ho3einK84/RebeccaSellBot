/**
 * Stable entry point for live Telegram admin conversations.
 *
 * Legacy settings/texts/wallet/lifecycle wizards were replaced by the stateless
 * `adm:*` router and deleted in v0.5.0.
 */

export * from './adminConversations/promos.js';
export * from './adminConversations/messaging.js';
export * from './adminConversations/panels.js';
