# RebeccaSellBot — Telegram Delivery Layer & UI Architecture

> **Last synced with version:** `v1.0.0-rc.1`

Telegram is strictly an ephemeral delivery and UI layer. Modules under [`src/telegram/`](../src/telegram/) never query PostgreSQL or instantiate panel HTTP clients directly; all business logic flows through `ctx.services`.

---

## 1. Update Pipeline (`src/telegram/botRuntime.ts`)

```text
Incoming Telegram Update
  ├─► 1. Transport & Outbound Transformers
  │      ├─ @grammyjs/runner + sequentialize (polling) OR webhookCallback(bot, 'http' | 'fastify')
  │      ├─ @grammyjs/auto-retry + apiThrottler() + safeFormattingTransformer()
  │      └─ uiMessageTrackingTransformer() (AsyncLocalStorage) + detachedTasks.ts (drained on shutdown)
  ├─► 2. Context & Security Guards
  │      ├─ Service Injection → Private Chat Gate (+ Report Group Admin Callbacks) → Registration Policy → User Upsert & Locale
  │      ├─ Admin Callback Firewall → PostgresSessionAdapter → cleanChatUiMiddleware()
  │      └─ Ban Guard → Maintenance Guard → Forced Channel Join Guard
  ├─► 3. Non-Blocking Pre-Conversation Layer
  │      ├─ Early `ui:dismiss` popover close
  │      └─ registerAdminInputMiddleware() (`session.adminInput`, 5m TTL, auto-clears on nav)
  ├─► 4. Conversations (@grammyjs/conversations + conversationContextMiddleware)
  ├─► 5. Rate Limit & Cooldown Guards
  └─► 6. Stateless Admin (`adm:*`) & Feature Routers
```

---

## 2. Clean-Chat UI & Design System (`ui.ts`, `designSystem.ts`)

Every outbound message carries one of four roles via `AsyncLocalStorage`:

| Role           | Lifecycle                                                      | Examples                                                       |
| :------------- | :------------------------------------------------------------- | :------------------------------------------------------------- |
| `screen`       | Edited in place (`renderScreen`) or replaced on navigation.    | Home dashboard, storefront, stateless `adm:*` menus.           |
| `prompt`       | Auto-deleted when the input or conversation completes/cancels. | Custom GB input, receipt photo prompt, `adminInput` prompts.   |
| `artifact`     | **Immutable (`rememberArtifactMessage`):** never auto-deleted. | Subscription links, QR codes, receipt push cards, promo lists. |
| `notification` | Durable async alerts tracked outside screen navigation.        | Low-quota warnings, first-use nudges, void/expiry notices.     |

### UX Invariants

- **Unified RTL-Safe Screens:** `buildUserScreen` / `buildAdminScreen` share Markdown-escaped breadcrumbs, inline notice banners, and vertically stacked destructive confirmations.
- **Clean-Chat Discipline:** `ui:dismiss` works even mid-input; QR popovers replace prior QR messages via `session.activeQrPopoverMessageId`; per-update `UiTurnState` prevents stranded `"⏳ Processing..."` screens; replacement artifacts clear superseded prompts; custom phone `ReplyKeyboard`s dismiss cleanly without leaving orphan messages.
- **Normalization & Canonical Badges:** `normalizeInputDigits` converts Persian (`۰–۹`) / Arabic (`٠–٩`) digits to ASCII; status formatters emit exactly one canonical emoji per state.
- **Detached Tasks & Push Safety:** `launchDetachedTelegramTask` detaches `AsyncLocalStorage` and guards late edits with `screenRevision`; untracked post-restart push messages are never overwritten in place; `PostgresSessionAdapter` refreshes `updated_at` every 12h during write-elision.
- **White-Label Surface:** Regular users see zero version/brand strings; admins see concise SemVer tags (`🏷️ v0.9.5` or `🧪 v0.9.5-dev.N · <sha>`) on Admin Home, Settings, Stats, and `/version`.

---

## 3. Stateless Admin Architecture (`src/telegram/admin/`)

Day-to-day administration uses restart-proof stateless `adm:*` routes backed by PostgreSQL sessions:

```text
src/telegram/admin/
├── adminNav.ts / adminRouter.ts / adminInput.ts   (64-byte admCb, nav stack [max 8], 5m text input engine)
├── adminHome.ts / adminCommands.ts                (Command Center, cached panel health, BotCommandScopeChat)
├── adminSalesRoutes.ts + sales/                   (Packages, Categories, Custom Volume, Trial, Growth, Discounts)
├── adminSettingsRoutes.ts + settings/             (General/Security, Payments, Bank Cards, Naming, WebApp, Backup)
├── adminPaymentGatewayRoutes.ts                   (ForApp & NOWPayments setup, KPIs, key rotation, quick-match)
├── adminForcedJoinRoutes.ts                       (Forced channel join scope & multi-channel manager)
└── adminTextsRoutes.ts + texts/                   (Bilingual FA/EN text browser, search & live preview)
```

| Prefix                                                | Scope                                                                                                                                                                                                                                            |
| :---------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `adm:home` · `adm:stats`                              | Command Center, live KPIs/alerts, cached panel health, DB latency, SemVer badge.                                                                                                                                                                 |
| `adm:rcpt:*`                                          | Pending receipt queue, batch approve, unified approved history (incl. ForApp), voiding.                                                                                                                                                          |
| `adm:usr:*` · `adm:grp:*`                             | Paginated CRM, wallet adjustments, user groups & expiry assignment, group CRUD.                                                                                                                                                                  |
| `adm:sales` · `adm:pkg:*`                             | Packages, categories, stock/per-user caps, Custom Volume (`adm:cv`), Add-ons (`adm:add`), Trial (`adm:trl`).                                                                                                                                     |
| `adm:prm:*` · `adm:dsc:*`                             | Promo Center, flash discounts (`adm:dsc:*`), and Growth & Rewards (`adm:grw`).                                                                                                                                                                   |
| `adm:pnl:*` · `adm:orp:*`                             | Panel/service registry, `/api/v2/services` sync, unified role/quotas/telemetry & compatibility diagnostics (`panelLimitsView.ts` + `PanelLimitsDiagnostics.ts`), capacity caps, orphan reconciliation.                                           |
| `adm:msg` · `adm:gift:*`                              | Group-filtered broadcasts, DMs, and durable Bulk Gift campaigns.                                                                                                                                                                                 |
| `adm:cfg:*` · `adm:bc:*`                              | 8-section Settings Hub, Bank Cards, Forced Join (`adm:fj:*`), Gateways (`adm:pg:*`).                                                                                                                                                             |
| `adm:txt:*`                                           | Bilingual bot texts & buttons editor (separated Messages vs. Buttons × User vs. Admin) with placeholder, Markdown, and button validation.                                                                                                        |
| `adm:rg:*` · `adm:tut:*` · `adm:aud:*` · `adm:pgft:*` | Native Telegram Admin screens for unified Report Group & Auto Backup (shared destination, Backup-Only or Full mode, 1-tap 6-topic auto-creation, manual backup & Daily Report), Device Tutorials, Global Audit Log Explorer, and Purchase Gifts. |
| `adm:rff:*` · `tut:*`                                 | Referral anti-fraud inline Approve/Reject & queue (`adm:rff:*`), strict Report Group allowlist (`isReportGroupSafeCallbackData`: receipt & fraud actions only, never PII admin screens), and OS tutorials (`tut:*`).                             |

### Admin Quick Commands (`BotCommandScopeChat`)

Registered per admin chat on startup (customers see only `/start`): `/admin`, `/r` (receipts queue), `/u [query]` (user lookup), `/stats`, `/version`, and `/cancel`.

---

## 4. Conversations & Callback Guards (`src/telegram/conversations/`)

Multi-step interactive flows use `@grammyjs/conversations`:

```text
src/telegram/conversations/
├── user/
│   ├── purchaseConversations.ts       (Package checkout, custom service name, custom GB/day)
│   ├── renewalConversations.ts        (Package/custom renewal, auto-renew binding)
│   ├── configConversations.ts         (Personal 40-char label, P2P service transfer)
│   ├── topupConversation.ts           (Manual, ForApp & NOWPayments top-ups)
│   ├── promoConversation.ts           (Promo & gift redemption)
│   └── walletTransferConversation.ts  (Positive-balance-only P2P wallet transfer)
└── adminConversations/
    ├── messaging.ts                   (Broadcast composer & DM wizard)
    ├── panels.ts                      (Panel creation wizard — zero secrets stored)
    └── promos.ts                      (Single & bulk promo generation)
```

> [!CAUTION]
> **Zero-Secret Replay Rule:** Panel API keys and passwords never enter `@grammyjs/conversations` replay state. They are captured via a one-shot handler in [`panelRoutes.ts`](../src/telegram/features/admin/panelRoutes.ts) (auto-cleared on `/admin`, `/start`, or 5m TTL), encrypted immediately with `CredentialCipher`, and deleted from chat.

- **64-Byte Callback Guard ([`callbackData.ts`](../src/telegram/callbackData.ts)):** Enforces Telegram's 64-byte UTF-8 `callback_data` limit at build time using compact stable IDs (`adm:*`, `buy:confirm:<id>`, `ui:dismiss`).
- **Bilingual Parity:** `TranslationCatalog.fa.ts` and `TranslationCatalog.en.ts` maintain 100% key and `{placeholder}` parity, enforced by automated tests.

---

## 5. Mini App ↔ Telegram Synchronization (`webappNotifications.ts`)

- **Permanent Chat Artifacts:** Mini App purchases, renewals, trials, and link revocations deliver immutable Telegram subscription cards with deep-link return buttons.
- **P2P Transfer Notices:** Wallet and service transfer recipients receive instant localized DMs.
- **Contact & Deep-Link Bridges:** `bot.on('message:contact')` handles `Telegram.WebApp.requestContact()` outside conversations (`contact.user_id === from.id`); `?start=topup_<amount>` pre-fills bot top-ups; WebApp receipt uploads stream directly to Telegram via `InputFile`. See [webapp-architecture.md](webapp-architecture.md).
