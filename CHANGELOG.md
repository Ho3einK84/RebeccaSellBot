# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.9.7] - 2026-12-29

Focused **UI consistency, RTL/BiDi stabilization, Telegram Richtext polish, and Telegram ↔ WebApp bugfix** release — zero database migrations and 100% drop-in compatible with `v0.9.6`.

### Changed

- **USD Pricing Controls Moved to Packages Menu (`packageRoutes.ts`, `paymentSettingsRoutes.ts`):** Relocated USD/USDT price rounding step and USD rate validity window from Telegram **Payment Settings** into **Packages** for full parity with WebApp (`PackagesTab`), replacing dark-mode-dim `💲` and ambiguous Persian wording (`رُندینگ USDT`) with crisp high-contrast controls (`💱 رُند قیمت دلاری`, `⏱️ اعتبار نرخ دلار`, and `💱 ارز (تومان/دلار)`), while retaining backward-compatible callback aliases (`adm:cfg:pay:rnd`, `adm:cfg:pay:age`) for older messages.
- **Full Richtext / Blockquote Connection Tutorials & Dark-Mode Icon Polish (`tutorialRoutes.ts`, `mainMenu.ts`, `TranslationCatalog.{fa,en}.ts`, `panelLimitsView.ts`, `panelRoutes.ts`, `customVolumeAndTrialRoutes.ts`):** Upgraded all Telegram connection tutorial screens (platform picker, OS app list, app guide, and empty states) and the Telegram Support screen to native Rich HTML `<blockquote>` cards with clean breadcrumbs, deduplicated OS emojis, spaced numbered steps, and Smart Connect guidance; replaced dark-mode-dim monochrome symbols (`♾️` → `∞`, `✖️` → `❌`, `↺` → `↩️`, bare `⏱` → `⏱️`) across Telegram screens and catalogs.
- **Dismissible Approved Receipts (`receiptRoutes.ts`, `adminNotifications.ts`, `paymentOrderRoutes.ts`, `topupConversation.ts`):** Added a `✕ بستن` / `✕ Close` (`ui:dismiss`) button to private-chat Telegram approved receipt cards (post-approval/rejection/already-reviewed results, approved receipt detail, and media void results) as well as customer receipt approval, automated top-up success, and already-credited notifications, while keeping Report Group audit messages free of private-only dismiss callbacks.
- **Telegram Service Management UI Overhaul & Persian Left-Side Usage Bar (`subscriptions/routes.ts`, `designSystem.ts`, `broadcastRoutes.ts`, `bulkGiftRoutes.ts`, `TranslationCatalog.{fa,en}.ts`):** Rebuilt the Telegram service detail card into 3 cohesive Rich HTML `<blockquote>` cards (unified Overview consolidating status/online badge, personal label, auto-renew, next plans, reset strategy, and device/speed limits; `📊` Usage & Validity showing remaining + used/total volume; and `🔗` Connection with BiDi-isolated date/time and tap-to-copy `<code>` subscription URL), reversed Persian RTL progress bars in `renderSleekProgressBar` so the fillable usage bar sits cleanly on the visual left (`⬜️⬜️⬜️⬜️🟩🟩🟩🟩 · ۴۴٪`) while preserving LTR English order, and refined action keyboard emojis & mobile button labels (`⏸️`, `⏹️`, `🗑️`, `🔗 لینک‌ها و آی‌پی`, `🏷️ برچسب سرویس`).

### Fixed

- **RTL/BiDi Scrambling Across Telemetry, Nodes, Labels & Mixed-Script Screens (`locale.ts`, `designSystem.ts`, `richHtml.ts`, `panelLimitsView.ts`, `reportGroupRoutes.ts`, `subscriptions/routes.ts`, `auditLogRoutes.ts`, `adminHome.ts`, `PanelLimitsModal.tsx`):** Added shared Unicode BiDi isolation helpers (`bidiLtr`, `bidiRtl`, `bidiAuto`, `joinRtlSegments`), isolated Latin-ending key-value labels before Persian digits at the design-system layer (`renderHtmlTableCard` & `buildUserSection`) to prevent UAX #9 Rule W7 detachment, isolated negative Report Group Chat IDs (`-100...`) and `#topic` IDs, and fixed Persian RTL reordering across **Panel Quota & Telemetry** (splitting Panel Version & Xray Core onto separate non-wrapping lines, isolating `DE 🇩🇪` / `Xray 26.11.9` / `۴۹٫۹۹ ترابایت`, CPU/RAM metrics, account node traffic, and per-service rows), subscription per-node traffic & direct links, Global Audit Log cards, Analytics top packages/payment methods, and WebApp `PanelLimitsModal`.
- **Markdown Escaping Leaks, Input Parsing & Timezone Accuracy (`designSystem.ts`, `phoneVerification.ts`, `mainMenu.ts`, `panelRoutes.ts`, `groupRoutes.ts`, `purchaseGiftsRoutes.ts`, `packageRoutes.ts`, `auditLogRoutes.ts`, `subscriptions/routes.ts`):** Fixed missing `parse_mode: 'Markdown'` on all 5 Telegram phone-verification result/cancel screens (preventing raw `*title*` leaks) and `custom_volume_unavailable`; unescaped legacy Markdown backslashes inside `buildRichHtmlScreen` breadcrumbs and removed double `escapeTelegramMarkdown(...)` wrapping in `buildBreadcrumb(...)` calls; fixed Telegram USDT package price editor (`adm:pkg:ed:cur`) to accept Persian decimals (`۲٫۵`), trailing `USDT` (`$3.5 USDT`), and `تومان` → `IRT`; fixed missing `APPLICATION_TIMEZONE` in Telegram Global Audit Log timestamps and subscription `formatOnline` times; fixed hourly packages (`durationHours`) and USDT prices in Telegram shop/renewal buttons (`formatPackageButtonLabel`) and admin package list/detail screens; localized reset strategies and replaced stray English `m`/`d`/`%`/`(GB)`/`(broken)` labels in Persian screens.
- **WebApp & Telegram Parity, Validation & Mobile UX (`BotTextsModal.tsx`, `ShopTab.tsx`, `adminTextsRoutes.ts`, `reportGroupRoutes.ts`, `AuditLogsModal.tsx`, `TutorialsModal.tsx`, `ReportGroupModal.tsx`, `PurchaseGiftsModal.tsx`, `CustomTariffsSection.tsx`, `reportGroupAndTutorialRoutes.ts`, `ui.ts`):**
  - Fixed `BotTextsModal` client-side Markdown validation falsely rejecting messages containing `{snake_case}` placeholders (`{first_name}`, `{sub_url}`, `{days_unit}`, etc.) and aligned default-template Markdown gating with backend `validateBotTextOverride`; fixed snake_case/escaped formatting in live preview, eliminated nested React `setState` updaters in `BotTextsModal` and `ShopTab`, prevented stale async `handleLocaleSwitch` race overwrites and user-typing clobbering, and calibrated active `filterCustomized` chip contrast (`text-warn-ink`).
  - Fixed Telegram `adm:txt:vlang`, `adm:txt:rst_ok`, and `txt:edit` revert-to-default losing key focus when invoked from `customized`/`search` modes, fixed plain-text fallback Markdown leak on button previews (`adm:txt:prev`), and aligned Telegram Bot Texts & Report Group topic/time edits with WebApp audit logging.
  - Fixed broken non-existent Tailwind `xs:inline` class in `AuditLogsModal`, restored `>=16px` (`text-base sm:text-xs`) mobile font sizes across `AuditLogsModal`, `BotTextsModal`, and `UserTutorialsModal` search/select controls to prevent iOS Safari zoom, localized USD rounding option digits in `CustomTariffsSection`, passed `locale` when auto-creating Report Group topics via `PUT /api/admin/report-group`, added client-side percent/early-days/validity/max-uses range checks in `PurchaseGiftsModal`, and added `tut:*`, `addon:*`, `config:next_plan*`, `subs:page:*`, `adm:add`, and `adm:cat` to Clean-Chat ephemeral callback patterns.

## [0.9.6] - 2026-12-29

Full **Telegram ↔ WebApp parity, upgraded Texts & Buttons editor, Report Group auto-topic creation, Global Audit Log overhaul, and verified connection tutorials** release — zero database migrations and 100% drop-in compatible with `v0.9.5`.

### Added

- **Separated Bot Texts & Buttons Editor (Telegram + WebApp):** Rebuilt text customization around a shared domain classifier (`TranslationTextCatalog`) that splits every catalog entry cleanly into **Messages vs. Button Labels** and **User UI vs. Admin UI**, with essential-first ordering, live Telegram Markdown bubble preview & formatting toolbar, clickable `{placeholder}` status chips, sticky editor header/footer, single-line button validation, and full REST/UI parity (`GET/PUT/DELETE /api/admin/bot-texts`, `GET /api/admin/bot-texts/:key`, `BotTextsModal` promoted to active WebApp tools).
- **Telegram Admin Parity & Rich HTML Global Audit Log:** Added full native Telegram Admin screens for **Report Group** (`adm:rg:*`), **Device Tutorials** (`adm:tut:*`), **Global Audit Log Explorer** (`adm:aud:*` with Rich HTML cards, category filters, profile names, and complete action catalog `AuditActionCatalog`), **Purchase Gifts** (`adm:pgft:*`), **Referral Anti-Fraud review queue** (`adm:rff:q:*`), **VIP Bank Card group assignment** (`adm:bc:grp:*`), and **v0.9.5 Package & USDT Pricing fields** (`firstPurchasePrice`, `forPurchase`/`forRenewal`, `durationHours`, `checkoutNote`, `USDT` pricing/rounding/TTL, `ipLimit`, `speedLimitKbps`, `dataLimitResetStrategy`).
- **One-Tap Report Group Forum Topic Auto-Creation:** Added `createForumTopic` & `getChat` transport wiring (`POST /api/admin/report-group/auto-create-topics` + Telegram `adm:rg:auto`) so all 6 Forum topics (`purchases`, `renewals`, `receipts`, `errors`, `backups`, `daily_report`) are created automatically on new group setup or with a single tap in WebApp and Telegram.

### Fixed

- **WebApp Global Audit Logs & Bot Texts UX:** Fixed `GET /api/admin/audit-logs` response field mismatch (`items`/`logs` + flattened actor/target profiles) that left `AuditLogsModal` empty despite positive event totals, added category quick-filters, live search, collapsible advanced filters, and expandable metadata inspection, mapped all ~90 admin/system audit actions in both Telegram and WebApp (eliminating raw escaped underscores), and fixed instant FA/EN switching in `BotTextsModal`.
- **Verified Connection Tutorials & Direct Connect:** Replaced dead HTTP-404 Happ Play Store (`com.happproxy`) and `happ.su/main/download` URLs with verified GitHub/App Store releases, added auto-healing for legacy saved tutorial URLs, added `Karing` across all 4 platforms plus `V2Box` (iOS) and `v2rayN` (macOS), shortened direct-connect button labels, fixed `v2rayng://install-sub?url=...`, Windows UA detection, and iPadOS Safari detection.
- **Cross-Platform Parity & Edge-Case Hardening:** Enforced VIP bank card group restrictions on WebApp manual top-up receipts (`403 VIP_BANK_CARD_RESTRICTED`), decoupled Report Group receipt routing from DM receipt alerts, added Report Group fallback to manual Telegram backups, kept group-chat receipt confirmations free of blocked DM-only callbacks, fixed admin config transfer (`recipient`/`toTelegramId`) and `useNextPlan` admin renewal wiring, passed `isRenewal` to WebApp promo quoting, aligned hourly `next_plans` and rollover previews across Telegram and WebApp, wired Purchase Gifts & Report Group notifications into custom-volume flows, and hardened Telegram package GB/IRT input validation.

## [0.9.5] - 2026-12-29

Major **commerce, retention, anti-fraud, Rebecca native API, and production stability** release with a 100% additive zero-downtime PostgreSQL 19 migration (`drizzle/0001_v095_upgrade.sql`, 37 → 42 tables) fully compatible with live `v0.9.1` databases.

### Added

- **Non-Resetting Add-Ons & Next-Plan Queuing:** Buy `extra_gb` and `extra_days` on active/limited configs without resetting used traffic, and queue/activate native Rebecca `next_plans` across Telegram and Mini App.
- **Pricing Engine & Rebecca Native Limits:** Added `firstPurchasePrice`, separate `forPurchase` / `forRenewal` visibility, hourly plans (`durationHours`), checkout notes, fail-closed `USDT` pricing with configurable Toman rounding (`100` / `1000` / `10000`), and package-level `ipLimit`, `speedLimitKbps`, and `dataLimitResetStrategy`.
- **Purchase Gifts & Early-Renewal Incentives:** Automated bonus GB, days, wallet credit, or single-use promo codes on first purchase, specific package/category, or early renewal, with automatic clawback on refund.
- **Anti-Fraud & VIP Bank Cards:** Added Referral Anti-Fraud (Burst/Idle detection, payout holds, admin review queue), Card Payment Anti-Fraud (`minAccountDays` + per-user `allow`/`block` enforced in Bot, Mini App, and ForApp), and group-scoped VIP bank cards (`allowedGroupIds`).
- **Telegram Report Group & Daily Report:** Optional 6-topic Forum routing (`purchases`, `renewals`, `receipts`, `errors`, `backups`, `daily_report`) with live synced actions and timezone-aware automated Daily Reports.
- **Device Tutorials & Admin/User Parity:** OS-categorized setup guides (`Android`, `iOS`, `Windows`, `macOS`) with full admin CRUD, Global Audit Log Explorer, external sub-link claiming in User Portal, live online IPs / per-node traffic / config transfer in User Dossier, and independent fail-closed feature toggles across Telegram Admin and WebApp.

### Fixed

- **Worker & Runtime Stability:** Replaced session-pinned advisory locks with `job_leases` + heartbeats, eliminated N+1 worker queries via bulk/service-scoped Rebecca snapshots, fixed Broadcast `FloodWait > 60s` pauses, migrated Backup `RSBOTENC1` encryption to async streaming, and added PostgreSQL `LISTEN`/`NOTIFY` auto-reconnect + resilient Translation cache retention.
- **Webhook, API & Auto-Renewal Reliability:** Wired Rebecca webhook status updates + PostgreSQL deduplication (`rebecca_webhook_dedupe`), fixed premature short-plan auto-renewal alerts, added retry/circuit-breaker protection to NOWPayments `GET` calls, and tolerated single transient `401` responses during Rebecca restarts.
- **Financial & Security Hardening:** Hardened `on_hold` add-on & `next_plans` reconciliation, BigInt micro-USDT math, refund guards for add-ons/redeemed gifts/referral holds, Report Group backup fallback, and strict Report Group callback allowlisting so PII admin screens never render in group chats.

### Changed

- **Dependencies & Testing:** Upgraded Fastify, grammY, `node-cron`, Vite, React Query, Lucide, TypeScript-ESLint, Prettier, and `@ui-sdk/*`; aligned pre-`v0.7.0` migration test fixtures; expanded automated coverage to `118` unit suites (`1,177` tests) and `13` PostgreSQL 19 integration suites (`55` tests).

## [0.9.1] - 2026-12-22

Targeted **Mini App mobile keyboard & Liquid Glass UI bugfix + Telegram service button emoji & unified Panel Role/Quotas/Telemetry upgrade** — zero database migrations and full backward compatibility with `v0.9.0`.

### Added

- **Unified Panel Role, Quotas, Compatibility Diagnostics & Live Telemetry (`src/domain/services/PanelLimitsDiagnostics.ts`, `src/telegram/features/admin/panelLimitsView.ts`, `panelRoutes.ts`, `panelManagementRoutes.ts`):**
  - Extracted panel role/package/service compatibility warning evaluation into a shared domain module (`evaluatePanelCompatibilityWarnings`) consumed identically by both WebApp `GET /api/admin/panels/:id/limits` and the Telegram admin panel screen.
  - Upgraded Telegram's admin panel limits view (`a:p:lim:*`) to full feature parity with WebApp `PanelLimitsModal`: localized admin roles (including `full_access`, `reseller`, `readonly`) and status badges, expiry & traffic calculation basis, auto-scaled KB/MB/GB/TB byte formatting, sleek quota progress bars & remaining balances, localized compatibility warning cards, live Rebecca/Xray system & node telemetry (`/api/system`, `/api/nodes`, `/api/myaccount/nodes`), per-service traffic + user quotas, collapsible 12-flag user permissions matrix with per-user min/max data limits, live refresh/retry actions, and strict 4096-character Telegram HTML budget enforcement.
  - Added regression test suite `tests/webapp/v091UiFixesAndPanelLimits.test.ts` covering visual viewport keyboard math, Liquid Glass color transitions, Telegram button emojis, compatibility diagnostics, and Telegram HTML budget safety.

### Fixed

- **WebApp Bottom-Sheet Keyboard Over-Shift on Android (`webapp/src/shared/hooks/useVisualViewport.ts`, `webapp/src/styles/app.css`):**
  - Separated keyboard-open detection (`data-kb-open`) from overlay inset calculation (`computeVisualViewportMetrics`) so Android `adjustResize` WebViews—where `window.innerHeight` already shrinks above the soft keyboard—apply `0px` bottom overlay padding instead of double-shifting modals (e.g. Wallet Transfer) off the top of the screen, while preserving exact overlay padding (`--rs-kb-offset` + `--rs-vv-top`) on iOS WKWebView.
- **WebApp Liquid Glass Horizontal Menu Text Color Lag (`webapp/src/shared/components/liquid-glass/glass-lens.tsx`, `SegmentedControl.tsx`, `BottomNav.tsx`, `DesktopNav.tsx`):**
  - Removed stale `keepColor` restoration and the delayed 400ms post-settle color read in `GlassLens`; added synchronous `readSelectedColor` (bypassing CSS transitions and `data-glass-traveling` overrides) with immediate `view.dirty = true` invalidation and disabled redundant `transition-colors` while WebGL2 `GlassLens` is active so per-tone horizontal tabs (`brand`/`ok`/`warn`/`danger`) paint the newly selected text color on frame 1 instead of holding the previous tab's color for ~1 second.
- **Telegram Service Management Button Emojis (`TranslationCatalog.fa.ts`, `TranslationCatalog.en.ts`, `configConversations.ts`):**
  - Replaced non-emoji monochrome Unicode arrows (`↻`, `⇄`) on the Refresh and Transfer Service buttons (and transfer conversation headers) with standard emojis (`🔃 به‌روزرسانی` / `🔃 Refresh`, `🔀 انتقال سرویس` / `🔀 Transfer Service`).

## [0.9.0] - 2026-12-21

Comprehensive **Telegram Mini App UI/UX, financial safety, accessibility (WCAG AA), responsive RTL, bundle performance, and WebApp API reliability upgrade** — zero database schema migrations and full backward compatibility with `v0.8.0`.

### Added

- **Hardened Core UI Primitives & Accessibility (`webapp/src/shared/components/ui/`):**
  - Hardened `Modal.tsx` with keyboard focus trap, safe container initial focus (avoiding mobile soft-keyboard auto-pop), focus restoration, ref-counted `#root` `inert`, backdrop wheel/touch scroll-lock (without mutating `document.body.style.overflow`), `busy` close/Escape/BackButton locking, and 44px touch close targets.
  - Added reusable `Field`, `Checkbox`, `ConfirmModal` (unifying `UserConfirmModal`, `DeletePanelModal`, `VoidReceiptModal`, `BatchApproveModal`, and `RejectReceiptModal`), `StatusScreen` (unifying `AuthErrorScreen`, `AuthLoadingScreen`, `ForcedJoinFullScreen`, `ErrorBoundary`, and all 4 `UserPortal` full-screen gates), `ListRow`, `QrFrame` (unifying all 4 QR views), `ReceiptDropzone`, and `BankCardHero` primitives, `Button` `icon` prop (migrated across all 85 loading buttons), accessible `AlertBanner` live regions, roving-tabindex RTL `SegmentedControl`, and `rs-touch-hit` coarse-pointer 44px targets.
  - Added standalone local visual/DOM regression audit script `scripts/audit-webapp-ui.mjs` (excluded from CI) verifying zero horizontal overflow, RTL/LTR parity, and WebGL2 glass stability across `360–1280px`.
  - Added `useSubmitGuard` synchronous double-submit lock, `createIdempotencyKey` / `countTelegramVisibleChars`, and shared `mapApiErrorToMessage` error localizer.
  - Added dedicated `tests/webapp/v090UiHardeningAndApiFixes.test.ts` regression suite covering financial parsing, RTL/BiDi, accessibility, locale splitting, and backend API hardening.

### Fixed

- **P0 Financial Input & Chunk-Reload Safety (`main.tsx`, `App.tsx`, `formatters.ts`, `WalletTransferModal.tsx`, `ForAppDepositCard.tsx`, `BalanceModal.tsx`):**
  - Fixed synchronous `sessionStorage.removeItem('rsbot_chunk_reloaded')` in `main.tsx` that defeated chunk-reload loop protection; deferred clearing until post-hydration stabilization in `App.tsx`.
  - Replaced raw `.replace(/[^\d]/g, '')` currency parsing with `parseSafeCurrencyInput` / `parseSafeIntegerInput` so pasted decimal values like `"50,000.00"` or `"۵۰٬۰۰۰٫۰۰"` parse as `50000` (not `5000000` / 100×) and non-zero fractions or negatives are rejected.
- **Unconfirmed Irreversible Actions & Silent Error States:**
  - Added 2-step confirmation guards and double-submit locks across Wallet Transfer, Delete Config Without Refund, Order Cancel, ForApp Deposit Match, NOWPayments API/IPN Secret Clear, Channel Publish, and Config Disable.
  - Surfaced ForApp `topupError` fallback alerts, NOWPayments `partially_paid`/`expired` recovery with support CTA, Checkout price-change & retry recovery, localized `USER_BANNED` & `REGISTRATION_*` screens with support CTA, and explicit `isError` + Retry states across Admin tabs, `ReceiptSettingsModal`, and all 11 Admin module modals.
  - Fixed Lucky Wheel `diff === 0` 1-second infinite polling leak, stale Auto-Renew quotes, hidden-tab timer churn in `WalletTab`, `DetailedAnalyticsPanel` missing optional chaining on `topPackages`, dirty-form overwrites on refetch (`ReceiptSettingsModal`, `CustomTariffsSection`, `PackageFormModal`, `UserGroupAssignModal`), and `ForAppDepositCard` memoization ESLint warning.
- **Mobile, RTL/BiDi, WCAG AA Contrast & Telegram SDK Reliability:**
  - Fixed `.safe-bottom-pad` on `BottomNav` (preserving 12px bottom breathing room at 0px safe area), `PanelCard` 360px action-row wrapping, `UserTable` `lg:` breakpoint (preventing 768px horizontal overflow), `UserMobileCard` `<bdi dir="ltr">` `@username` truncation, `ServiceTrafficBar` Persian BiDi `<bdi>` isolation, `DashboardTab` active badge single-line pill, and `ShopTab` above-the-fold density on 360px viewports.
  - Enforced `>=16px` mobile font sizes across raw inputs to prevent iOS Safari auto-zoom, calibrated WCAG AA button contrast tokens (`--rs-ok-ink`, `--rs-warn-ink`), and aligned light canvas background (`#f1f3f8`).
  - Fixed `useVisualViewport` Android `adjustResize` keyboard detection + delta-gated CSS writes, `useTelegramBackButton` modal-over-tab priority, `useTelegramContactVerification` timeout & single-flight guards, and `SmartConnectButtons` WebView handoff fallback.
- **WebApp Backend API Integrity & Latency (`src/webapp/server/`, `src/domain/services/`):**
  - Parallelized independent DB/rate lookups in `GET /api/user/profile` and `GET /api/user/bootstrap` (with 1.5s USD rate timeout fallback), switched `GET /api/admin/modules/summary` to lightweight gateway checks (eliminating external exchange-rate stalls) while exposing `broadcasts.inProgressCount` and `cleanup.openOrphansCount`, and added `?includeHealth=0` to `GET /api/admin/panels` for dropdown pickers.
  - Fixed `GET /api/admin/stats` returning `503 STATS_UNAVAILABLE` instead of `200 { stats: null }` on DB failure, `adminGuardWithCheck` evaluating all valid cookie/Bearer tokens, `userGuard` exempting `/api/user/locale` from global forced-join lockout, `authRoutes` including support links on registration-blocked 403s, atomic `POST /api/admin/promos` conflict rejection (`409`), BulkGift & Broadcast DB-level idempotency (`referenceId`/`idempotencyKey`), ForApp out-of-range page re-querying, `receipts/batch-action` partial outcome counts (`skippedCount`, `failedIds`), `gift_gb` bonus inclusion in Telegram checkout artifacts, and stricter route validations (`customVolumeEnabled` on `/api/user/quote`, past `scheduledAt`, unknown `cardNumber`, zero `add`/`deduct` balance, negative `minDaysExpired`).

### Changed

- **Split Customer & Admin Locale Bundles + Trimmed Liquid Glass Runtime (`webapp/src/shared/i18n/`, `webapp/src/shared/components/liquid-glass/`, `webapp/vite.config.ts`):**
  - Split `fa`/`en` translation dictionaries into `core-{fa,en}.ts` and lazy `admin-{fa,en}.ts` chunks (cutting initial customer `locale-fa` transfer from `133.5 kB` to `41.3 kB`, `-69%`) and migrated all remaining hardcoded UI `isFa ?` conditionals and raw `err.message` leaks across User Portal and Admin modals to dictionary-backed keys and `mapApiErrorToMessage`.
  - Removed 5,555 LOC of unused dead `liquid-glass` runtime modules (`glass-popup.tsx`, `glass-sweep.ts`, `glass-wave-model.ts`, `glass-wave-renderer.ts`, `glass-gather.ts`) and their dead build chunks, fixed `webglcontextlost` observer/listener cleanup in `engine.ts`, localized `GlassToaster` close label, and replaced `background-attachment: fixed` with a dedicated `.rs-canvas-ambient-layer` sibling for smooth Liquid Glass scrolling.

## [0.8.0] - 2026-12-18

Comprehensive **production stabilization, database bloat & write-amplification reduction, Mini App speed & security hardening, and native Admin Promo/Gift Codes & Seasonal Discounts** release — preserving full backward compatibility with the `v0.7.5` 37-table PostgreSQL 19 schema (zero destructive migrations).

### Added

- **Native Admin Promo & Gift Codes + Seasonal Discounts (`src/webapp/server/routes/adminPromoAndDiscountRoutes.ts`, `PromoService.ts`, `CatalogDiscountService.ts`, `PromosModal.tsx`, `DiscountsModal.tsx`, `ModulesTab.tsx`, `AdminLayout.tsx`):**
  - Added full Admin REST APIs for Promo & Gift codes (`GET/POST /api/admin/promos` with single create & 1–50 bulk generation, `PATCH/DELETE /api/admin/promos/:id`, `GET /api/admin/promos/:id/redemptions`) and Seasonal / Catalog Discounts (`GET/POST /api/admin/discounts`, `PATCH/DELETE /api/admin/discounts/:id` with resolved category/package selector targets), recording all changes to `audit_logs` and syncing human-readable labels across WebApp (`auditFormatters.ts`) and Telegram (`TranslationCatalog.{fa,en}.ts`, `userRoutes.ts`).
  - Added lazy-loaded RTL-safe `PromosModal.tsx` (top KPIs, filter chips, search, single create & bulk generator with 1-click "Copy all codes", usage progress bars, instant active switch, limit/expiry editor, redemptions viewer, and safe delete guard) and `DiscountsModal.tsx` (live/scheduled/expired status badges, visual store/category/package picker with zero manual ID typing, quick duration presets, instant toggle, edit, and delete).
  - Promoted **Promo & Gift Codes** and **Seasonal Discounts** into Zone 1 ("Sales & Campaigns") of `ModulesTab` with live pills powered by `/api/admin/modules/summary`, while keeping the remaining 6 bot modules untouched in Zone 2.
- **Aggregated Fast-Start Endpoints & L1 User Access Cache (`profileRoutes.ts`, `modulesSummaryRoute.ts`, `UserService.ts`, `WalletService.ts`, `UserPortal.tsx`, `ModulesTab.tsx`):**
  - Added `GET /api/user/bootstrap` consolidating `profile`, `configs`, and recent `transactions` into 1 round-trip with direct TanStack Query cache hydration, while deferring `useUserPackages` until entering Shop or opening checkout so Dashboard-only visits avoid extra requests and never emit false `shop_enter` analytics.
  - Added `GET /api/admin/modules/summary` collapsing 9 concurrent `ModulesTab` mount queries into a single lightweight request (including live promo & seasonal discount counts).
  - Added a bounded L1 access cache (`5,000` users, `30s` TTL) in `UserService` serving `isBanned()`, `exists()`, and `getLocale()` from a unified lookup with immediate write-through invalidation on ban/unban, locale updates, and user creation.
- **HTTP Compression & Hardened Security Headers (`package.json`, `src/webapp/server/server.ts`):**
  - Enabled `@fastify/compress` (Brotli `br` + Gzip, `threshold: 1024`) cutting Mini App JS/CSS/JSON transfer sizes by ~72%.
  - Added strict default HTTP security headers without clobbering route-specific headers: `Content-Security-Policy` (`SPA_CONTENT_SECURITY_POLICY` with Telegram `frame-ancestors`), `Referrer-Policy: strict-origin-when-cross-origin` (preserving `no-referrer` on `/open`), `Permissions-Policy`, conditional HTTPS `Strict-Transport-Security`, and `Cache-Control: no-store` on all `/api/*` responses.
- **Expanded 15-Table Operational Data Pruning (`src/jobs/dataPruning.ts`, `CleanupModal.tsx`):**
  - Added 5 batched `ctid` + `LIMIT` pruning rules (preserving financial ledgers and capped per-user purchase counts): `inventory_reservations` (`PRUNE_INVENTORY_RESERVATIONS_DAYS=30`), `pending_username_grants` (`PRUNE_PENDING_USERNAME_GRANTS_DAYS=60`), `channel_posts` (`PRUNE_CHANNEL_POSTS_DAYS=90`), global `resolved` `config_reconciliation_issues` across deleted/disabled panels (`PRUNE_RECONCILIATION_ISSUES_DAYS=30`), and `analytics_daily_events` (`PRUNE_ANALYTICS_DAYS=730`).
- **Graceful Shutdown Draining for Detached Telegram Tasks (`src/telegram/detachedTasks.ts`, `src/index.ts`):**
  - Tracked in-flight detached Telegram tasks and drained them via `waitForDetachedTelegramTasks()` during worker shutdown.

### Fixed

- **Telegram Admin Text Editor Missing-Placeholder Warnings (`src/telegram/admin/adminTextsRoutes.ts`):**
  - Replaced `ts.get()` calls without params with `ts.getRawTemplate()` when displaying and editing templates, eliminating production `level:40` missing-placeholder warnings and preserving raw `{placeholder}` tokens intact.
- **External App / Subpath Forced-Join Lockout (`src/webapp/server/middleware/userGuard.ts`, `server.ts`):**
  - Normalized `request.routeOptions.url` via `stripBasePath(basePath, ...)` before checking `/api/user/forced-join/check`, fixing users getting stuck behind `forced_join_scope = 'all'` under subpath mounts (`/bot<12hex>`).
- **PostgreSQL Write Amplification & Dead-Tuple Bloat (`src/domain/services/ConfigLifecycle.ts`, `src/jobs/reconciler.ts`, `src/domain/services/ConfigReconciliationService.ts`):**
  - Added `hasConfigLifecycleChanged` + 1-hour heartbeat diff-guard before updating `user_configs` during subscription status syncs (>90% write reduction).
  - Added per-panel diff-guard + 6-hour heartbeat to `ConfigReconciliationService.scan()` (skipping redundant `UPDATE`s on unchanged `open`/`ignored` rows while accurately resolving stale keys in a single combined `UPDATE` per panel).

### Changed

- **Modularized Admin Backend Routes (`src/webapp/server/routes/adminRoutes.ts`, `src/webapp/server/routes/admin/`):**
  - Split the 3,862-line `adminRoutes.ts` into clean, maintainable domain modules (`shared.ts`, `overviewRoutes.ts`, `receiptManagementRoutes.ts`, `userManagementRoutes.ts`, `panelManagementRoutes.ts`) registered via `adminRoutes.ts`.
- **Modern Web Performance & Polish (`Modal.tsx`, `app.css`, `glassCapability.ts`, `AdminLayout.tsx`, `UserPortal.tsx`, `UserSearchBar.tsx`, `UsersTab.tsx`, `ReceiptsTab.tsx`, `WalletTab.tsx`, `ShopTab.tsx`):**
  - Removed `document.body.style.overflow` lock in `Modal.tsx` in favor of pure CSS `overscroll-behavior: contain` + non-scrollable backdrop containment and dynamic stacked `z-index` for nested modals.
  - Added RTL-aware scroll-driven horizontal fade hints (`.rs-scroll-fade-x`), visited-tab rendering state caching (`content-visibility: hidden` + `inert` with `display: none` fallback), below-the-fold list virtualization (`.rs-list-item-auto`), and `requestIdleCallback`-deferred loading of the 339 KiB `vendor-glass` chunk.

## [0.7.5] - 2026-12-18

Native **Rebecca External Apps** hosting support (single-port Fastify unification, subpath-agnostic Mini App build, per-bot cookie isolation, pre-built runtime ZIP + `manifest.json` + optional Ed25519 signing, Node 22+ LTS compatibility) and a clean **Day-One Drizzle Migration Squash** with automatic zero-downtime upgrades for existing `v0.1`–`v0.7.3` databases.

### Added

- **Rebecca External Apps Mode & Single-Port Unified Fastify Server (`src/infra/appBasePath.ts`, `src/infra/config.ts`, `src/telegram/bot.ts`, `src/webapp/server/server.ts`, `src/index.ts`):**
  - Added `EXTERNAL_APP_MODE=rebecca`, `APP_BASE_PATH`, `WEBHOOK_AUTO_REGISTER`, `ALLOW_LOCAL_REBECCA_API`, and `UNIFIED_HTTP_SERVER` config contract.
  - Multiplexed Mini App SPA, `/api/*`, Telegram Bot API webhook (`createFastifyTelegramWebhookHandler` via grammY's native `fastify` adapter), Rebecca Panel webhook, ForApp & NOWPayments webhooks, SmartConnect `/open`, and loopback `/health`, `/healthz`, `/ready`, `/readyz`, `/metrics` onto a single `HOST:PORT` Fastify server.
  - Added full subpath mounting (`/bot<12hex>` or root `/`): automatic `301` redirect from bare `${basePath}` to `${basePath}/` preserving query strings, boot-time cached `<meta name="rsbot-base-path" content="..." />` injection into `index.html`, subpath-aware CSRF exemption & Prometheus metric scoping, per-subpath session cookie isolation (`Path=/bot<12hex>/`), and disabled Caddy mesh directory writes under `ProtectSystem=strict`.
  - Added strictly scoped `ALLOW_LOCAL_REBECCA_API=true` loopback allowance (`127.0.0.1` / `localhost` / `[::1]`) solely for env-bootstrapped same-host Rebecca panels while preserving full SSRF protection on all admin-managed panel inputs.
- **Subpath-Agnostic Frontend Bundle (`webapp/vite.config.ts`, `webapp/src/shared/lib/basePath.ts`, `api.ts`, `deepLinks.ts`, `SmartConnectButtons.tsx`, `ReceiptsTab.tsx`, `UserDossierModal.tsx`):**
  - Switched Vite `base` to `'./'` so a single pre-built `dist/webapp` bundle runs unchanged at `/` or any reverse-proxy subpath without rebuilding on the target VPS.
  - Added idempotent `withBasePath()` and `getAppBaseUrl()` helpers wired across `fetchWithAuth()`, SmartConnect `/open` handoff links, and receipt photo previews.
- **Pre-Built Runtime ZIP Packaging & Release Manifest (`scripts/package-runtime.mjs`, `.github/workflows/release.yml`, `.github/workflows/ci.yml`):**
  - Added `npm run package:runtime` producing deterministic `dist/release/rebeccasellbot-<version>.zip` (< 32 MiB, sanitized runtime-only `package.json` & pruned `package-lock.json`), `manifest.json` (SHA-256 + minimum Node/PostgreSQL metadata), and optional Ed25519 `manifest.json.sig` when `RELEASE_SIGNING_PRIVATE_KEY` is configured.
  - Added [`docs/rebecca-external-app.md`](docs/rebecca-external-app.md) documenting the single-port external app runtime contract, minimal `.env` specification, and release artifact format.

### Changed

- **Clean Drizzle Migration Squash & Isolated Legacy Upgrade (`drizzle/0000_initial_schema.sql`, `drizzle/meta/_journal.json`, `drizzle/meta/0000_snapshot.json`, `src/infra/legacySchemaUpgrade.ts`, `src/infra/migrate.ts`):**
  - Squashed 26 historical SQL migrations (`0000`–`0025`) into a single schema-aligned `0000_initial_schema.sql` baseline pinned to `when: 1797160000000` (zero-touch no-op for `v0.7.0–v0.7.3` databases, instant single-pass bootstrap for fresh installs, passing `drizzle-kit check`).
  - Moved legacy pre-`v0.7.0` idempotent upgrade DDL out of the hot startup path into `src/infra/legacySchemaUpgrade.ts`, invoked exclusively when an older pre-baseline database is detected.
- **Node 22+ LTS Compatibility (`package.json`, `scripts/build.mjs`):**
  - Widened `engines.node` to `>=22 <27` (`npm >=10 <12`) and set `esbuild` target to `node22` so pre-built release bundles run natively across Node 22, 24, and 26 LTS hosts.
- **Subpath-Safe Webhook & Domain URL Resolution (`AutomatedPaymentService.ts`, `domainVerification.ts`, `validation.ts`, `BackupService.ts`):**
  - Preserved valid subpaths when computing ForApp & NOWPayments webhook URLs (`resolveBaseUrl`), validating `webapp_url` settings (with SSRF host checks), and exporting backup `.env` files.

## [0.7.3] - 2026-12-13

Unified **Admin Service Renewal** across Telegram and WebApp (with transparent user-wallet billing, target-user balance shortcut, admin audit logging, and user push notifications), **Unified Deposits & Receipts** merging confirmed ForApp card-to-card deposits into Receipts across WebApp and Telegram, and a full **Admin User Management & Dossier UI/UX overhaul**.

### Added

- **Unified Paid Admin Service Renewal (Telegram + WebApp Parity):**
  - Added `GET /api/admin/users/:id/configs/:configUsername/renewal-options` (with live remote panel rollover refresh & authoritative server-side `?customGb=` pricing quotes via `resolveCustomPriceWithDiscount`) and `POST /api/admin/users/:id/configs/:configUsername/renew` (including `202 PURCHASE_OUTCOME_PENDING` reconciliation safety) in `adminRoutes.ts`, plus `AdminRenewConfigModal.tsx` in the User Dossier so admins can renew a user's service using packages or custom volume directly from the **target user's wallet** (with group/catalog discounts, volume tiers, rollover preview, shortfall checks, 1-tap user balance top-up shortcut, 2-step confirmation, `admin_config_renewed` audit log, and target-locale Telegram push notice via `sendAdminConfigRenewNotification`).
  - Upgraded Telegram admin renewal (`subscriptions/routes.ts`, `renewalConversations.ts`, `shared.ts`, `checkoutRenderer.ts`) with explicit target-user wallet notices (`admin_renew_acting_for_user_notice`), target-user group policy pricing during custom-volume prompts, replacing `topup:direct` on insufficient user balance with a direct `adm:usr:bal:<targetTelegramId>` shortcut, recording `admin_config_renewed` audit logs, and notifying the renewed user in their own locale.
- **Unified Receipts with Confirmed ForApp Card-to-Card Deposits (`WalletService.ts`, `UserService.ts`, `adminRoutes.ts`, `receiptRoutes.ts`, `userRoutes.ts`, `ReceiptsTab.tsx`, `ReceiptCard.tsx`, `ReceiptDetailModal.tsx`, `UserDossierModal.tsx`):**
  - Merged confirmed `forapp_deposits` (`matched` and `manual_matched`) into `WalletService.listTopupsPage` (with Persian/Arabic digit & `#` search normalization and deterministic SQL tie-breaking), `WalletService.getUnifiedTopupById`, `UserService.listReceiptsForUser`, and `UserService.getUserReportSummary` (`forappApprovedCount`), plus case-insensitive `fad_` ID search in `UserService`.
  - Added deposit source filter controls (`All` / `Manual Receipts` / `Auto Card-to-Card (ForApp)`) in both WebApp `ReceiptsTab` and Telegram Approved Receipt History (`adm:rcpt:hs:*`), distinct single-emoji ForApp auto/manual badges, bank name, tracking code, payment order reference, tap-to-copy IDs/codes, raw bank SMS preview in `ReceiptDetailModal` and Telegram `adm:rcpt:va:fad_*`, ForApp counts in Telegram User Reports Hub, and immutability guards across single and batch manual receipt actions.
- **Human-Readable Localized Audit Log & Transaction Formatters (`webapp/src/shared/lib/auditFormatters.ts`, `transactionFormatters.ts`, `userRoutes.ts`):**
  - Synced both WebApp and Telegram audit log formatters across all live backend audit action keys (`forapp_topup_matched`, `forapp_topup_round_matched`, `nowpayments_topup_completed`, `admin_balance_adjustment`, `admin_create_user_config`, `admin_toggle_user_config`, etc.), preserving config usernames intact without ID mangling, and added gateway cashback + smart round-amount ForApp transaction descriptions.

### Changed

- **Admin Users & Dossier Mobile UI/UX Overhaul (`UserDossierModal.tsx`, `UserMobileCard.tsx`, `UserTable.tsx`, `UserSearchBar.tsx`, `useAdminUsers.ts`, `userRoutes.ts`):**
  - Rebuilt Dossier Transactions cards into a clean 3-row hierarchy so Persian titles never truncate to 1–3 letters on mobile and config usernames render cleanly without RTL clipping; stabilized Dossier modal height across tabs and added truncated-list indicators (`showingLatestOf`) plus complete receipt metadata forwarding.
  - Rebuilt Dossier Orders cards to always show consistent order-type pills (`Renewal` / `New Service`) alongside package specs and tap-to-copy ASCII short IDs (fixing mixed Persian digits inside `pi_...` IDs).
  - Upgraded Dossier Finances with a hero wallet/group/purchasing-power summary banner, join date, and ForApp deposit breakdown; added distinct `Renew (Wallet)` vs `Edit Panel` actions in Configs; streamlined the mobile footer into a symmetric action bar; added icons to dossier tabs, total spend metrics, accessible semantic table markup, clickable headers to user cards/tables, and flicker-free debounced search with stable pagination to `UserSearchBar`.
  - Localized raw English service statuses (`active` → `فعال`, etc.) in Telegram's admin user services screen (`renderUserSubscriptions`).

## [0.7.2] - 2026-12-13

Smart **ForApp** round-amount matching & 1-tap reconciliation, professional **ForApp UI overhaul** across Telegram and Mini App (Admin & User portals), strict privacy preservation keeping unrelated external transfers `ignored`, and **NOWPayments** diagnostics, confirmation grace, cashback policy, and IPN recovery fixes.

### Added

- **Smart ForApp Round-Amount Matching & Multi-Candidate Reconciliation (`FeatureSettings.ts`, `forAppProcessor.ts`, `helpers.ts`, `AutomatedPaymentService.ts`, `adminPaymentRoutes.ts`):**
  - Added opt-in `forapp_auto_match_round_amount` setting (default `false`): when enabled, unambiguous single-order active pending round-amount transfers on a compatible bank card auto-credit the exact deposited amount (`note: auto_round_matched:<orderId>`, audit `forapp_topup_round_matched`); multi-order collisions safely fall back to unmatched with ranked candidates.
  - Added `correlateForAppDepositCandidates` returning up to 3 ranked candidates with user identity (`firstName`, `lastName`, `username`, `telegramId`), order amounts (`requestedAmount`, `payableAmount`), timing delta, confidence level, and manual-receipt status badges — while tightening round-amount matching to active pending orders + 30-minute post-expiry grace (excluding cancelled/stale/superseded orders so unrelated personal card transfers remain strictly `ignored` with zero DB inserts).
  - Added `ForAppAdminStats` (`matched24hCount`, `matched7dAmount`, `lastWebhookAt`, `activeCardsCount`), server-side deposit `search`, cross-status tab `counts`, and automatic post-commit dismissal of superseded unmatched deposits when a manual receipt for the same order is approved (`WalletService.approveTopup`).
- **1-Tap Quick-Match & Upgraded Admin/User ForApp UI (Telegram & WebApp):**
  - **Telegram (`adminNotifications.ts`, `adminPaymentGatewayRoutes.ts`, `adminHome.ts`, `paymentOrderRoutes.ts`):** Added 1-tap quick-match buttons (`adm:pg:fad:qm:<depositId>:<idx>`) directly on unmatched alerts and deposit detail views, live ForApp stats & deposit history filters (`Unmatched`/`Matched`/`All`), API key rotation confirmation screen, Admin Home unmatched alert bullet, and tap-to-copy raw Toman + Rial amounts on user invoices.
  - **WebApp (`PaymentGatewaysModal.tsx`, `ForAppSettingsTab.tsx`, `ForAppDepositsTab.tsx`, `ForAppDepositCard.tsx`, `NowPaymentsSettingsTab.tsx`, `ReceiptsTab.tsx`, `WalletTab.tsx`):** Modularized the Payment Gateways modal into dedicated tabs with live KPIs, inline searchable user picker, candidate choice cards with Requested/Unique/Deposited comparison and 1-click quick match, collapsible raw SMS viewer, live unmatched badge on `ReceiptsTab`, and an upgraded User Wallet invoice featuring highlighted unique last-3-digit suffix, anti-rounding warning, dual Toman/Rial copy pills, and animated countdown bar.
- **NOWPayments Diagnostics & Missed-IPN Recovery (`NowPaymentsClient.ts`, `nowPaymentsProcessor.ts`, `walletRoutes.ts`, `paymentWebhookRoutes.ts`):**
  - Added authenticated `NowPaymentsClient.verifyApiKey` (used by `testConnection` to surface live API, API Key, IPN Secret, Webhook, and Exchange Rate diagnostics).
  - Added `?NP_id=` return-URL recovery (`GET /api/user/topup/orders/:id/status?npPaymentId=...`) and real-time admin alerts (`sendAdminNowPaymentsRejectedAlert`) when an IPN is rejected for `amount_mismatch`, `sandbox_mismatch`, or `payment_id_conflict`.

### Fixed

- **NOWPayments Edge Cases & UX Gaps (`AutomatedPaymentService.ts`, `profileRoutes.ts`, `walletRoutes.ts`, `topupConversation.ts`, `WalletTab.tsx`):**
  - Fixed `getActivePendingOrderForUser` hiding `confirming` (now retained for `CONFIRMING_ORDER_GRACE_MS` = 24h) and `partially_paid` orders.
  - Fixed `NowPaymentsPaymentProvider.isEnabled()` to respect live runtime settings override, aligned WebApp USD preview rounding with backend ceiling math, hid Cancel while an order is `confirming`/`partially_paid`, exposed `payCurrency`/`payAmount`/`actuallyPaid`/`providerStatus`/`cashbackPercent` in `/api/user/profile`, checked user group `allowCashback` before showing cashback in Telegram top-up prompts, and differentiated upstream `401/403` vs `400` min-amount errors.
- **ForApp Matched Filter (`forAppProcessor.ts`):** Fixed `listDeposits({ status: 'matched' })` to include both `matched` and `manual_matched` records.

## [0.7.1] - 2026-12-13

Runtime, database, and dependency modernization release — **PostgreSQL 19** (`postgres:19-alpine` + `postgresql19-client`) with automatic, rollback-protected `rsbot` major-version database migration, **Node.js 26.15.0 Active LTS**, merged Dependabot updates & latest compatible npm packages, and modern CSS standards polish.

### Added

- **Automatic PostgreSQL Major-Version Migration (`scripts/rsbot`, `tests/jobs/deployScripts.test.ts`):**
  - Added `ensure_postgres_major_upgrade` (hooked into `rsbot update` and `rsbot up`) to detect legacy PostgreSQL 16/17/18 data volumes, freeze bot writes, export a validated `pg_dump -Fc` snapshot, save a permanent pre-upgrade safety backup bundle (`pre_pg<old>_to_<new>_*.tar.gz[.enc]`), atomically stash legacy volume files, initialize PostgreSQL 19 under the canonical `/var/lib/postgresql/19/docker` layout, restore transactionally, run `VACUUM ANALYZE`, verify table and Drizzle migration counts, refuse automatic downgrades, and roll back automatically on any failure.
- **Dependabot Grouping (`.github/dependabot.yml`):**
  - Added a dedicated `ui-sdk` group (`@ui-sdk/*`) so `@ui-sdk/core` and `@ui-sdk/react` updates are always coordinated in a single peer-compatible pull request.

### Changed

- **PostgreSQL 19 & Node.js 26.15.0 Active LTS (`Dockerfile`, `docker-compose.yml`, `BackupService.ts`, `install.sh`, `.github/workflows/{ci,release}.yml`, `package.json`):**
  - Upgraded the database service from `postgres:16-alpine` (`/var/lib/postgresql/data`) to `postgres:19-alpine` (canonical PG 18+/19 `/var/lib/postgresql` mount) across Docker Compose, CI, and generated backup compose files.
  - Upgraded container runtime, CI/release workflows, and `install.sh` fallback from Node `24.18.0` / `postgresql16-client` (and legacy `node:22-alpine` fallback) to **Node.js `26.15.0-alpine`** (`npm@11.21.3`) with `postgresql19-client`, keeping `engines.node` compatible with both Node 24 LTS and Node 26 LTS (`>=24 <27`).
- **Dependencies & Dependabot Merges (`package.json`, `package-lock.json`):**
  - Merged Dependabot PRs `#55`, `#56`, `#57`, and `#58` and upgraded packages to their latest compatible releases: `fastify` (`5.12.8` → `5.12.9`), `@tanstack/react-query` (`5.108.4` → `5.108.7`), `@ui-sdk/core` & `@ui-sdk/react` (`0.1.0-beta.13` → `0.1.0-beta.25`), `@vitejs/plugin-react` (`6.3.0` → `6.3.1`), `eslint` (`10.16.0` → `10.17.0`), `lucide-react` (`1.86.0` → `1.91.0`), `prettier` (`3.10.1` → `3.10.2`), `tsx` (`4.23.15` → `4.23.16`), `typescript-eslint` (`8.74.0` → `8.75.0`), `vite` (`8.4.1` → `8.4.2`), and `@types/node` (`26.6.11` → `26.6.12`). Note: `typescript` stays on `6.0.3` (latest 6.x) until `typescript-eslint` supports TypeScript 7.
  - Removed the deprecated `@types/node-cron` stub (`node-cron@4.6.0` ships built-in TypeScript types) and unused `daisyui` devDependency.
- **Modern Web CSS Polish (`webapp/src/styles/app.css`):**
  - Upgraded scrollbars to standard `scrollbar-width` / `scrollbar-color` with `@supports not (scrollbar-color: auto)` WebKit fallbacks (removing legacy IE `-ms-overflow-style`), added `@layer base` `text-wrap: balance` for `h1`–`h3` headings, and added `overscroll-behavior: contain` to `.rs-modal-backdrop`.

## [0.7.0] - 2026-12-13

Full **Rebecca Panel API `v0.3.0`** integration upgrade — canonical numeric `remote_user_id` & `/api/users/by-id/:id` endpoints, fail-closed `409` duplicate-username recovery & remote rename sync, HTTP `429` rate-limit backoff, N+1 worker/sync elimination, `/api/v2/services` auto-discovery & sync, live `/api/system` + `/api/nodes` panel telemetry, and expanded admin/user config controls.

### Added

- **Rebecca API `v0.3.0` Client, Schemas & Contracts (`RebeccaApiSchemas.ts`, `RebeccaApiClient.ts`, `RebeccaService.ts`):**
  - Expanded user, list, and admin Zod schemas for Rebecca `v0.3.0` fields (`id`, `credential_key`, `key_subscription_url`, `is_online`, `data_limit_reset_strategy`, `speed_limit_kbps`, `on_hold_timeout`, `auto_delete_in_days`, `sub_last_user_agent`, `contact_number`, `admin_id`, `group`, `tags`, `next_plans`, `usage_total`, `online_total`, `periodic_usage_reset`, `allow_next_plan`, `advanced_actions`, `set_flow`, `allow_custom_key`, `manage_speed_limit`, `max_speed_limit_per_user`, `user_speed_limit_enabled`).
  - Added strict Zod schemas for Services v2 (`GET /api/v2/services`, `GET /api/v2/services/:id`, `GET /api/v2/services/:id/users`), System Stats (`GET /api/system`, stripping historical time-series arrays), Nodes (`GET /api/nodes` & `GET /api/myaccount/nodes` with strict schemas stripping `node_certificate_key`, `node_certificate`, and proxy secrets), and Bulk User Actions (`POST /api/users/actions`, `POST /api/v2/services/:id/users/actions`).
  - Added canonical numeric ID methods (`getUserById`, `updateUserById`, `patchUserById`, `deleteUserById`, `resetUserTrafficById`, `revokeSubscriptionById`, `getUserUsageById`, `getUserOnlineIpsById`, `activateNextPlanById`, `getUsersByIds`) and standalone ID-first domain dispatch helpers (`rebeccaGetUser`, `rebeccaUpdateUser`, `rebeccaPatchUser`, `rebeccaDeleteUser`, `rebeccaResetUserTraffic`, `rebeccaRevokeSubscription`, `rebeccaGetUserUsage`, `rebeccaGetUserOnlineIps`, `rebeccaEnableUser`, `rebeccaDisableUser`).
- **Database Migration `0025` (`drizzle/0025_v070_rebecca_api_upgrade.sql`, `schema.ts`, `migrate.ts`):**
  - Added nullable positive safe-integer `remote_user_id` (`BIGINT`) columns and CHECK constraints on `user_configs`, `purchase_intents`, and `config_reconciliation_issues`, plus a partial unique index `user_configs_panel_remote_user_id_unique` on `(panel_id, remote_user_id) WHERE remote_user_id IS NOT NULL` and idempotent startup guards in `src/infra/migrate.ts`.
- **Services Auto-Discovery, Panel Telemetry & Admin/User Portal Upgrades (`RebeccaPanelRegistry.ts`, `adminRoutes.ts`, `user/configRoutes.ts`, `panelRoutes.ts`, `webapp/src/`):**
  - Added `GET /api/admin/panels/:id/remote-services`, `POST /api/admin/panels/:id/services/sync` (non-destructive import from `/api/v2/services` with `brokenServices` & `noHostServices` health badges), and `GET /api/admin/panels/:id/telemetry` (`/api/system` + `/api/nodes`, falling back to `/api/myaccount/nodes` for reseller tokens), plus Telegram admin `Sync from Rebecca` (`a:p:sync:<panelId>`) and legacy password auth warnings.
  - Extended Admin Config Create/Edit (`POST /api/admin/users/:id/configs`, `PATCH /api/admin/users/:id/configs/:configUsername`, `ConfigCreateEditModal.tsx`) with `speedLimitKbps`, `dataLimitResetStrategy`, `serviceId` reassignment (edit), and safe `newUsername` renaming via `PATCH /api/users/by-id/:id` (migrating `user_configs.config_username` and `notification_deliveries`).
  - Enriched User Portal `GET /api/user/configs/:id/usage` & `ServiceManagementModal.tsx` with live `isOnline` badge, `speedLimitKbps`, `dataLimitResetStrategy`, `subLastUserAgent`, and `nextPlans` display.

### Changed

- **ID-First Lifecycle, `409` Recovery & Remote Rename Sync (`ConfigIncarnation.ts`, `ConfigService.ts`, `WalletPurchaseSaga.ts`, `WalletSupport.ts`, `TrialService.ts`, `RefundService.ts`, `BulkGiftService.ts`, `CleanupService.ts`, `PendingUsernameGrantService.ts`, `ConfigReconciliationService.ts`, `RebeccaWebhookService.ts`):**
  - Switched all remote lookups, renewals, revocations, usage/IP queries, enable/disable toggles, refunds, bulk gifts, and deletions to prefer numeric `remote_user_id` (`/api/users/by-id/:id`) with opportunistic atomic `remote_user_id` backfill for legacy rows.
  - Added fail-closed `409` duplicate-username handling (`isAmbiguousUsernameConflict` vs `isUsernameExistsConflict`), exact `subUrl`/`note` candidate resolution on `409` search recovery, `remote_user_id` incarnation verification (`ConfigIncarnationMismatchError`), and safe local username sync when a subscription is renamed on the Rebecca panel.
  - Upgraded `checkHealth()` and `testConnection()` to verify active admin identity via `GET /api/admin` (`status === 'active'`, `404`-only fallback to `GET /api/users?offset=0&limit=1`) and surface `legacy_password_auth`, `service_broken:<id>`, and `service_no_hosts:<id>` diagnostics in `GET /api/admin/panels/:id/limits`.
- **N+1 Elimination & Worker Efficiency (`reconciler.ts`, `notifier.ts`, `autoRenewal.ts`, `expiredConfigCleanup.ts`, `firstUseNudge.ts`, `ConfigReconciliationService.ts`, `ConfigService.ts`):**
  - Replaced per-config N+1 `getUser()` sweeps in `notifier.ts` with one paginated bulk `GET /api/users?links=false` snapshot per panel (matched by `remoteUserId` then `configUsername`).
  - Upgraded `POST /api/user/configs/sync-all` to batch-fetch numeric IDs via `GET /api/users?ids=...&links=false` (`batchRefreshOwnerConfigs`).
  - Added server-side `serviceId` filtering in `ConfigReconciliationService` (`<= 10` services) with dual `byId`/`byUsername` matching and per-config absence verification.

### Fixed

- **Rebecca API `v0.3.0` Payload Hygiene, Error Redaction & `429` Retry (`RebeccaApiClient.ts`):**
  - Stripped deprecated `inbounds` and `proxies` fields from create/update/patch payloads so Rebecca `v0.3.0` service-based provisioning works cleanly.
  - Added bounded HTTP `429` backoff (`Retry-After` clamped `[100ms, 2000ms]`) for idempotent `GET` requests without tripping the panel circuit breaker.
  - Parsed structured JSON `detail` messages in `RebeccaApiError` with credential/URL redaction and 200-char capping, and surfaced actionable structured errors on admin config mutations.

## [0.6.1] - 2026-12-08

Comprehensive backend security hardening, financial/wallet race remediation, SSRF & Telegram injection defense, WebApp auth/handoff sealing, worker/pruning reliability fixes, and CLI/Docker hardening.

### Security

- **Financial, Refund & Automated Payment Integrity (`RefundService.ts`, `WalletService.ts`, `nowPaymentsProcessor.ts`, `forAppProcessor.ts`, `NowPaymentsClient.ts`, `PurchaseCheckoutService.ts`, `0024_v061_security_and_stability.sql`):**
  - Blocked refunds on `void_receipt` / `admin`-disabled, expired, or banned-user services across `quote()`, `acquireRefundIntent()`, and `executeDeleteWithRefund()`, verified config ownership before crediting on `404`, and guarded `markForReconciliation()` status transitions.
  - Restricted `WalletService.submitTopupReceipt()` `paymentOrderId` fallback linkage strictly to `forapp_card` orders, added `computeReservedBalanceFloorInTx()` & `TOPUP_VOID_PURCHASE_IN_PROGRESS` protection against voiding receipts mid-purchase, serialized cross-user receipt fingerprint checks with advisory locks, and locked `topup_receipts` before `payment_orders` in NOWPayments settlement to eliminate double-crediting.
  - Hardened `NowPaymentsClient` (`https:` invoice URL enforcement, finite positive amount checks, depth-capped prototype-safe JSON sorting, `redirect: 'error'`, 2 MiB response body cap) and fail-closed NOWPayments settlement & ForApp bank-card integrity checks.
  - Added PostgreSQL migration `drizzle/0024_v061_security_and_stability.sql` (plus UTC session timezone & advisory-locked startup migration) adding `user_configs.limited_since`, `forapp_card` one-pending-per-user partial index, `pending_username_grants` partial unique index, `channel_posts` `'publishing'` claim state, and `refund_intents` `'reconciliation_required'` status constraint.
- **Sealed `/open` Smart-Connect Handoff & WebApp Hardening (`connectRedirectRoutes.ts`, `auth.ts`, `authRoutes.ts`, `server.ts`, `adminRoutes.ts`, `user/*.ts`, `SmartConnectButtons.tsx`, `deploy/caddy/Caddyfile`):**
  - Replaced unauthenticated `/open?url=...` query parameters with stateless short-lived **AES-256-GCM** sealed handoff tokens (`?app=<id>&t=<sealed>&lang=<fa|en>`), rejecting raw `?url=` with `400`, enforcing `https:`-only public non-SSRF URLs, stripping bidi format characters (`\p{Cf}`), and switching Caddy's `Content-Security-Policy` and `Referrer-Policy` to `?` default headers so `/open`'s per-request nonce CSP and `no-referrer` stay intact.
  - Hardened `validateTelegramInitData` (8 KiB length / 32-key cap, strict `auth_date`, null-prototype params), pinned Fastify JWT verification to `HS256` with `>=32`-char production secret check, added `POST /api/auth/logout`, applied `userAccessGuard` to `POST /api/user/locale`, enforced cookie-to-Bearer fallback across auth guards & rate-limit identity, and fixed IPv6 loopback/mesh detection and mesh proxy error/hop-by-hop handling.
  - Masked P2P transfer recipient previews (`buildMaskedRecipientPreview`) with uniform `404` responses, validated `receipt_notify_admins` against active admins (max 50), stopped writing `newSubUrl` to `audit_logs`, added `default-src 'none'; sandbox` CSP & attachment disposition for PDF receipts, and enforced `expectedTelegramId` ownership checks on non-refund deletes.
- **SSRF, Identity, Admin Registry & Telegram Bot Defense (`rebeccaBaseUrl.ts`, `RebeccaApiClient.ts`, `RebeccaWebhookService.ts`, `AdminService.ts`, `UserService.ts`, `PendingUsernameGrantService.ts`, `richHtml.ts`, `rendering.ts`, `callbackData.ts`, `botRuntime.ts`, `maintenanceRoutes.ts`, `adminPaymentGatewayRoutes.ts`):**
  - Added 128-bit IPv6 private/ULA/mapped/6to4/Teredo CIDR blocking, expanded IPv4 & single-label hostname SSRF checks, `redirect: 'error'`, response byte caps, and zero post-dispatch retries on `POST` mutations across Rebecca/ExchangeRate/Telegram file clients; migrated Rebecca webhook secret verification to SHA-256 `timingSafeEqual` with multi-panel ambiguity protection.
  - Protected bootstrap owner administrators (`added_by IS NULL`) from removal by non-owner admins (`BootstrapOwnerRemovalError`) and blocked self-removal (`SelfAdminRemovalError`) and admin banning (`CANNOT_BAN_ADMIN`).
  - Hardened Telegram `richHtml` placeholder restoration (unique per-call sentinel + single non-recursive pass, safe `href` scheme validation, `\<`/`\>` escaping in `escapeTelegramMarkdown`), rejected `:` smuggling in `callbackData`, capped `actionCooldown` memory at 10,000 entries, enforced fail-closed registration checks when `mode !== 'open'`, intersected `receipt_notify_admins` with live `adminIds`, required explicit two-step target confirmation for `adm:add` / `orp:assign` / `pg_fad_match`, and re-evaluated live prices/discounts/policies after conversation `wait()` steps.
- **CLI, Docker & Dependency Patching (`scripts/rsbot`, `docker-compose.yml`, `Dockerfile`, `scripts/build.mjs`, `package-lock.json`):**
  - Fixed `env_value_from_file` last-wins duplicate-key parsing (`tail -n 1`) & atomic in-place env updates, validated ports/hosts & eliminated inline JS string interpolation in `scripts/rsbot`, encrypted `pre_restore` safety backups when passphrase is configured, added `--passphrase-file`, `0700` lock dir, `COPY`-safe SQL comment filtering, and 64 KiB streaming `RSBOTENC1` encryption/decryption.
  - Required explicit `DB_PASSWORD` in `docker-compose.yml`, dropped Linux capabilities (`cap_drop: [ALL]`) & added `no-new-privileges:true` on the `bot` container, and patched `minimatch` & `cross-spawn` via `npm audit fix` (0 production vulnerabilities).

### Fixed

- **Cleanup, Reconciliation & Background Workers (`CleanupService.ts`, `ConfigReconciliationService.ts`, `ConfigService.ts`, `workerRuntime.ts`, `reconciler.ts`, `expiredConfigCleanup.ts`, `trialCleanup.ts`, `autoRenewal.ts`, `notifier.ts`, `dataPruning.ts`, `healthcheck.ts`, `sessionAdapter.ts`):**
  - Aborted in-flight background jobs immediately if the PostgreSQL advisory-lock `PoolClient` emits `error`/`end`, eliminating split-brain execution on DB disconnect.
  - Prevented false-positive config deletion in `reconciler.ts` via targeted `getUser` confirmation before marking deleted, tracked `user_configs.limited_since` accurately across sync/reconciler/cleanup, excluded unactivated `on_hold` configs from auto-renewal, fixed `expire === 0` unlimited-expiry handling, and added immediate escalation when `requireManualReview` triggers.
  - Preserved matched `forapp_deposits` & FK-referenced `payment_orders` in `dataPruning.ts`, fixed `@username` mention regex in `firstUseNudge.ts`, enforced exact paths & internal-only `/metrics` + redacted external health in `healthcheck.ts`, and added corrupt-JSON recovery + 256 KiB payload cap in `PostgresSessionAdapter`.
  - Fixed `UserGroupService.deleteGroup()` so expired members are never resurrected, prevented `CatalogDiscountService` / `InventoryService` integer overflows, and fixed `SupportDestination.ts` numeric ID parsing ahead of username validation.

## [0.6.0] - 2026-12-07

Hybrid Liquid Glass WebApp UI/UX overhaul — selectively integrates verbatim WebGL2 Liquid Glass (`bilalgursen/liquid-glass`) on showcase interactive controls paired with a calmer, minimalist CSS surface system across User Portal and Admin Console, full RTL/Persian shaping safety, lazy chunk isolation, and zero-shift CSS fallback.

### Added

- **Hybrid Liquid Glass Infrastructure (`webapp/src/shared/components/liquid-glass/`, `glassCapability.ts`, `glassRuntime.tsx`, `GlassPrimitives.tsx`):**
  - Vendored 15 verbatim engine and control modules from `bilalgursen/liquid-glass` (shared single WebGL2 context, `live={false}` by default, zero Three.js dependency, excluding `controls/` in favor of polished native `.rs-switch`, `.rs-range`, and `.rs-checkbox`).
  - Added SSR-safe capability probing (`detectWebGL2Support()`, `detectReducedMotion()`, live `prefers-reduced-motion` subscription via `useGlassCapability()`), strict lazy chunk loading (`useGlassRuntime()` + `vendor-glass` isolated chunk in `webapp/vite.config.ts` with `includeDependenciesRecursively: false` so non-WebGL2 / reduced-motion clients download `0 B` of WebGL2 code), and Persian/Arabic cursive ligature protection (`hasComplexScript()`, `wrapGlassLabel()`).
  - Built typed, haptic-synced, theme-aware UI wrappers (`LiquidGlassLens`, `LiquidGlassButton`, `LiquidActionButton`, `LiquidButtonGroup` / `Item` / `Separator`, `LiquidSlideToConfirm`) with zero-layout-shift CSS Liquid Glass fallback.
  - Added localized bilingual strings (`fa.ts`, `en.ts`) for slide-to-confirm payment instructions, notification center labels, and trial status badges, plus SSR, RTL, Three.js-exclusion, and `GlassToaster` queue contract regression tests in `tests/webapp/frontendComponentsSsr.test.ts`.
- **Upgraded Cleanup Center & Orphans Workflow (`CleanupService.ts`, `adminCleanupRoutes.ts`, `CleanupModal.tsx`, `OrphansSection.tsx`, `adminCleanupRoutes.test.ts`):**
  - Redesigned the `Orphans` workspace with interactive KPI summary tiles (`Remote Unbound`, `Missing Remote`, `Ignored`), guarded `Mark Manual (Baseline)` and `Clean Local` maintenance controls, search/panel/kind filters, multi-select batch `Ignore` / `Reopen` / `Delete` actions (up to 50 items), on-demand **Live Panel Snapshot Inspector** (live status, traffic bar, expiry, last online, panel note & note-extracted owner suggestion), and an inline **Smart User Picker** searching users live by name, `@username`, or Telegram ID.
  - Added backend endpoints (`GET /api/admin/cleanup/orphans/:id/snapshot`, `POST /api/admin/cleanup/orphans/bulk-resolve`, `POST /api/admin/cleanup/orphans/baseline`, `POST /api/admin/cleanup/orphans/clean-local-missing`), `reopen` resolution support, enriched `localOwner` / `suggestedOwner` summaries, and dedicated route tests.

### Changed

- **Navigation, Feedback & Design System (`app.css`, `BottomNav.tsx`, `DesktopNav.tsx`, `SegmentedControl.tsx`, `HeaderUtilityActions.tsx`, `Toast.tsx`, `providers.tsx`, `ThemeContext.tsx`, `Card.tsx`, `Button.tsx`, `StatCard.tsx`, `TopBar.tsx`):**
  - Upgraded `BottomNav`, `DesktopNav`, and `SegmentedControl` with the spring-physics travelling WebGL2 `GlassLens` (opaque theme-matched resting pills, vertical scroll headroom to avoid clipping during +35% lens magnification, synchronized `useHaptic()` feedback, and instant theme remounting via `useOptionalTheme()` + synchronous `applyDocumentTheme()`).
  - Consolidated `HeaderUtilityActions` (theme, language, refresh) into a unified single-lens `LiquidButtonGroup` capsule.
  - Upgraded `ToastProvider` to render WebGL2 `GlassToaster` (`gather={false}` for Telegram `VisualViewport` stability, top-center safe-area alignment, deduplication, and `ToastContainer` CSS fallback).
  - Decluttered card materials in `app.css` (calmer matte `.rs-glass-card` with `blur(12px)`, new zero-blur `.rs-surface-plain` / `<Card plain>`, and polished native `.rs-switch` & `.rs-range` thumbs while keeping `-webkit-backdrop-filter` ordered before `backdrop-filter`).
- **User Portal Minimalist & Showcase Upgrade (`DashboardTab.tsx`, `FreeTrialSection.tsx`, `ServicesTab.tsx`, `SmartConnectButtons.tsx`, `ShopTab.tsx`, `WalletTab.tsx`, `ReferralTab.tsx`, `CheckoutModal.tsx`, `UserPortalHeader.tsx`):**
  - Streamlined the `DashboardTab` Obsidian hero card with paired 40px `LiquidGlassButton` CTAs (`tinted` primary Top Up + `clear` frosted Buy Service with calibrated dark tint for AAA Light/Dark contrast), upgraded `FreeTrialSection` to `LiquidActionButton` (gooey droplet with RTL-safe label layout), and elevated urgent renew, featured plan, custom volume, top-up, share, and recommended Smart Connect CTAs to `LiquidGlassButton`.
  - Grouped `ServicesTab` utility actions into `LiquidButtonGroup`, upgraded status filters to `SegmentedControl` with `GlassLens`, and replaced final payment confirmation in `CheckoutModal` with `LiquidSlideToConfirm` (48px track, localized amount prompt, and accessible CSS tap button fallback).
- **Admin Console Visual Harmony & GPU Hygiene (`AdminHeader.tsx`, `UserSearchBar.tsx`, `UserTable.tsx`, `UserMobileCard.tsx`, `ReceiptCard.tsx`, `PanelCard.tsx`, `PackageCard.tsx`, `OverviewAnalytics.tsx`, `CleanupModal.tsx`):**
  - Unified header/filter control heights (`h-9`) and switched dense list cards, tables, analytics panels, and cleanup sections to crisp zero-blur `plain` matte surfaces so long admin lists stay fast with zero GPU overhead.

### Fixed

- **Telegram Mini App `Happ` & Smart-Connect `net::ERR_UNKNOWN_URL_SCHEME` (`connectRedirectRoutes.ts`, `server.ts`, `deepLinks.ts`, `SmartConnectButtons.tsx`):**
  - Added a strictly validated, nonce-CSP HTTPS handoff endpoint (`GET /open`) and routed custom VPN client schemes (`happ://`, `v2rayng://`, `hiddify://`, `streisand://`, `v2box://`) through `Telegram.WebApp.openLink` inside Telegram Mini Apps so Android/iOS/Desktop WebViews launch the external browser cleanly without replacing the Mini App with `net::ERR_UNKNOWN_URL_SCHEME`, complete with bilingual FA/EN retry, clipboard copy, OS-aware download, and sub-page fallback actions.
- **Horizontal Scroll Blocking, Lens Clipping & RTL Canvas Bidi on `SegmentedControl` & `DesktopNav` (`SegmentedControl.tsx`, `DesktopNav.tsx`, `BottomNav.tsx`, `glassCapability.ts`, `ShopTab.tsx`, `WalletTab.tsx`):**
  - Replaced `scrollWidth - clientWidth` overflow detection (which was self-poisoned by `GlassLens`'s `-16px/+32px` absolute `<canvas>`, falsely latching non-overflowing bars like `۷ / ۳۰ / ۹۰ روز` into masked overflow mode and disabling `GlassLens`) with direct border-box width comparison (`trackBox.width - scrollBox.width > 1.5`) via `ResizeObserver`.
  - Kept non-overflowing `SegmentedControl` and `DesktopNav` wrappers `overflow-visible` (zero negative margins, zero rectangular clipping of the swollen WebGL2 `GlassLens` rim and drop shadow) while switching overflowing strips cleanly to `overflow-x-auto` (`touch-pan-x`, `overscroll-x-contain`) with a smooth spring-sliding CSS highlight pill, iOS-bounce-safe RTL/LTR directional edge fades, and active-tab horizontal auto-centering.
  - Added `formatGlassLensLabel()` (`U+202B`..`U+202C` RTL embedding active strictly when client-side WebGL2 `GlassLens` is mounted in RTL, plus `<bdi dir="ltr">` count badges) so detached Canvas2D label rendering inside `GlassLens` never reverses mixed Persian+digit/Latin labels (`۹۰ روز`, `۷ روز`, `Orphanها`).
- **Cross-Layer Modal Button Cutout Artifact (`glassRuntime.tsx`, `Modal.tsx`):** Disabled global cross-layer WebGL2 button SDF cohesion (`COHESION.on = false`) so stacked `CheckoutModal` buttons over underlying `ShopTab` buttons never carve white notches, and triggered `glass-measure` on modal sheet `onAnimationEnd`.
- **Delayed Mobile `BottomNav` Active Border Pop-In (`app.css`, `BottomNav.tsx`, `DesktopNav.tsx`):** Replaced transparent/bordered `[data-glass-highlight]` resting pills with borderless theme-matched opaque `--rs-nav-pill` / `--rs-seg-pill` fills so the WebGL2-to-DOM settle handoff is seamless with zero delayed border flash.
- **Analytics, Receipts & Haptic Polish (`DetailedAnalyticsPanel.tsx`, `OverviewAnalytics.tsx`, `useFormatters.ts`, `CheckoutModal.tsx`, `GlassPrimitives.tsx`):** Deduplicated low-count (`<= 1`) Y-axis chart labels, prevented premature Persian subtitle truncation on mobile analytics cards, preserved ASCII hex receipt short IDs (`#2fbb`), eliminated duplicate slide-to-confirm success haptics, and improved `LiquidButtonGroup` surface contrast.

## [0.5.7] - 2026-12-06

Apple Liquid Glass WebApp UI overhaul, minimalist sheet & panel-services redesign, true cross-browser `backdrop-filter` blur fix, mobile icon-button fix, and PostgreSQL analytics/admin stability fixes.

### Changed

- **Apple Liquid Glass WebApp UI & Minimalist Visual System (`app.css`, `ThemeContext.tsx`, `useThemeTokens.ts`, `TopBar.tsx`, `BottomNav.tsx`, `DesktopNav.tsx`, `Card.tsx`, `Modal.tsx`, `Button.tsx`, `IconButton.tsx`, `SegmentedControl.tsx`):**
  - Introduced unified light/dark Apple Liquid Glass surface tokens, ambient backdrop blooms, specular rim highlights, and floating sculpted mobile `BottomNav` & desktop capsule rails with active glass lens pills.
  - Upgraded `Modal.tsx` into a minimalist high-clarity Apple sheet (seamless mobile grab handle + sticky header, soft frosted `rs-modal-backdrop`, flattened nested card hierarchy inside `.rs-modal-sheet`, non-truncating subtitle wrap, and clean footer framing without ghost text bleed-through).
- **Grouped `Settings & More` (`تنظیمات و بیشتر`) & Icon-Only Users Header (`ModulesTab.tsx`, `UserSearchBar.tsx`, `fa.ts`, `en.ts`):**
  - Renamed the section to **تنظیمات و بیشتر** (`Settings & More`), added live active/bot module counters, and organized all 9 live WebApp tools into 4 Apple Settings-style inset grouped categories (`پرداخت و مالی`, `کاربران و رشد`, `ارتباطات و کانال‌ها`, `نگهداری و پاکسازی`) cleanly separated from bot-only modules.
  - Replaced the Users header text buttons with crisp icon-only top-left `IconButton` actions matching the Receipts pattern, and unified single-row headers across Panels, Packages, Receipts, Overview, and User Portal.
- **Panel Services Management & Limits Editor Overhaul (`ManageServicesModal.tsx`, `EditPanelModal.tsx`):**
  - Removed the inner `max-h-80 overflow-y-auto` scroll trap that clipped the expanded limits form on mobile.
  - Added a minimalist 3-column live quota telemetry strip (`Capacity`, `Quota`, `Daily`) with capacity progress bars per service, redesigned the inline limits editor into clean inset cards with live usage/stop-on-zero badges, 1-tap per-field clear (`×`) and Reset All actions, and gave the Add Service form spacious non-truncating layout.

### Fixed

- **Mobile Header Icon Collapse (`Button.tsx`, `PanelsTab.tsx`, `PackagesTab.tsx`, `ReceiptsTab.tsx`, `ServicesTab.tsx`):** Suppressed `Button`'s default horizontal size padding (`px-3.5`/`px-4`) whenever custom padding (`px-0`) is passed and enforced `[&>svg]:shrink-0`, fixing Tailwind v4 stylesheet-order collisions that crushed mobile header icons on Panels & Sales pages.
- **Android WebView / Chromium `backdrop-filter` Stripping (`app.css`):** Ordered `-webkit-backdrop-filter` before standard `backdrop-filter` across all glass rules so Vite/LightningCSS emits both declarations, restoring real frosted Liquid Glass blur on the mobile bottom dock, chrome bars, cards, and modal backdrops.
- **Analytics SQL `GROUP BY` & Timezone Inversion (`AnalyticsService.ts`, `adminHome.ts`, `DetailedAnalyticsPanel.tsx`):**
  - Replaced duplicate bound `${TIMEZONE}` parameters in `SELECT` / `GROUP BY` (`TO_CHAR(... AT TIME ZONE $1)` vs `$3/$4`) with a strictly IANA-validated literal SQL expression and fixed naive UTC `timestamp without time zone` conversion (`(col AT TIME ZONE 'UTC') AT TIME ZONE '<tz>'`), restoring live daily revenue, purchases, top-ups, new users, trials, and wallet purchase breakdown across WebApp and Telegram.
  - Localized Telegram analytics package specs (`۵۰ گیگ · ۳۰ روز`), added wallet top-ups to Period Summary, fixed Persian RTL funnel arrows (`←`), and aligned WebApp chart X-axis dates directly beneath the SVG plot area (`dir="ltr"`, `pl-10 pr-2`).
- **Post-v0.5.5/v0.5.6 Regressions (`channelRoutes.ts`, `CleanupService.ts`, `rendering.ts`, `CleanupModal.tsx`, `AddUserModal.tsx`, `PanelLimitsModal.tsx`):**
  - Returned `{ status: 'handled' }` from the Telegram `ch:post` input handler so the post preview & Publish confirmation screen is no longer immediately overwritten by channel detail.
  - Allowed explicitly selected `on_hold` configs to be deleted in `CleanupService.executeExpiredCleanup()` while continuing to protect expired/limited configs renewed into `on_hold`, and anchored `EXTRACT(EPOCH FROM updated_at)` unambiguously to UTC.
  - Extended `safeFormattingTransformer` parse-error checks (`hasAnyParseMode`) to `editMessageMedia` and `sendMediaGroup` so nested `media.parse_mode` failures actually trigger plain-text retry.
  - Synced `CleanupModal` prune table labels with all 10 snake_case tables returned by `dataPruning.ts`, rejected invalid/negative initial balance input in `AddUserModal`, and caught refresh errors in `PanelLimitsModal`.

## [0.5.6] - 2026-12-05

Complete v0.5.5 stabilization & WebApp UI/UX overhaul — fixes all bugs discovered across the v0.5.5 release (Telegram `config:links` overflow, Rich HTML/RTL corruption, backend domain/cleanup/reconciler/broadcast/channel/analytics hardening, Fastify API validation) and upgrades every new v0.5.5 WebApp screen with full RTL/BiDi accuracy, localized labels, and design-system polish.

### Fixed

- **Telegram `config:links` & `config:links_txt` (`subscriptions/routes.ts`):** Dynamically budgeted direct protocol links (`<= 2,400` HTML chars) and capped inline IPs to 10 (`+N more`) so Rebecca configs with 12+ long XHTTP/Reality URLs no longer exceed Telegram's 4,096-character limit or fall back to `"تغییر سرویس انجام نشد."`; eliminated double `answerCallbackQuery()` and tracked `.txt` exports via `rememberArtifactMessage()`.
- **Telegram Rich HTML, RTL & Admin Flows (`richHtml.ts`, `locale.ts`, `designSystem.ts`, `rendering.ts`, `ui.ts`, `userRoutes.ts`, `panelRoutes.ts`, `channelRoutes.ts`, `maintenanceRoutes.ts`, `messaging.ts`, `adminHome.ts`, `topupConversation.ts`, `generalAndSecurityRoutes.ts`, `baseRoutes.ts`):**
  - Made `formatPersianScreen()` HTML-aware (injects `\u200f` inside `<blockquote>` tags and skips `<pre>` blocks), enforced safe URL schemes and non-nesting in `validateTelegramHtml()`, eliminated double-escaping and broken fenced blocks in Markdown→HTML conversion, and upgraded `extractTelegramEntitiesToHtml()` to handle overlapping Telegram entities cleanly.
  - Extended `safeFormattingTransformer` to `editMessageMedia`/`sendMediaGroup`; added v0.5.5 callbacks to ephemeral Clean-Chat adoption & conversation escape routing; preserved spaces/underscores in `usr:add_grant` `@username` parsing; added 2-step confirmations, cooldowns, and detached background execution for destructive cleanup/channel operations; fixed `a:p:lim` quota formatting & cap; hardened broadcast media conversation cancellation/caption limits; added `topup_min_amount <= topup_max_amount` cross-validation; fixed `cap_exceeded` card leak & album cleanup in top-up flow; wired missing `shop_enter` and renewal funnel events.
- **Backend Domain, Schemas, Cleanup & Workers (`RebeccaApiSchemas.ts`, `RebeccaService.ts`, `UserService.ts`, `WalletService.ts`, `PendingUsernameGrantService.ts`, `ConfigService.ts`, `CleanupService.ts`, `reconciler.ts`, `AnalyticsService.ts`, `FunnelTelemetry.ts`, `BroadcastService.ts`, `jobs/broadcast.ts`, `ChannelPostService.ts`, `jobs/channelPosts.ts`, `autoRenewal.ts`):**
  - Allowed Go `null` slices in Rebecca schemas; invalidated admin limits cache on panel reconnect; added strict exact-match `findExactProfileByIdentifier()` for username grants; fixed duplicate receipt bypass after 10 rejections; resolved real panel `serviceId` and prevented re-claim `reference_id` collisions; hardened direct config numeric/status validation, `on_hold` extension, and reseller `ip_limit` omission.
  - Enforced mandatory `expired_cleanup_enabled_at` safety floor, wired `expired_cleanup_include_limited` & `expired_cleanup_exclude_vip`, applied `minDaysExpired` to limited/disabled/on_hold configs, made live expired deletion fail-closed inside `withConfigLock`, fixed orphan suggested-owner regex (`u6698253699_1`), hardened `resolveManualReviewIntent()` with panel verification and lock/ownership checks, anchored analytics to exact Tehran midnight with SQL aggregation and historical funnel backfill, coalesced funnel telemetry flushes, fixed broadcast 500ms spin-loop and 1,024-char caption limit, and added channel post publish race locks and canonical chat IDs.
- **WebApp Server API Hardening (`server.ts`, `adminAnalyticsRoutes.ts`, `adminBroadcastRoutes.ts`, `adminChannelRoutes.ts`, `adminCleanupRoutes.ts`, `adminRoutes.ts`, `authRoutes.ts`, `user/configRoutes.ts`, `user/shopRoutes.ts`, `user/walletRoutes.ts`):** Added missing rate limits, UUID/numeric/HTML/caption validation, safe error mapping (no raw `500` leaks), live DB `webapp_url` priority, skipped admin/silent-refresh `webapp_open` funnel inflation, validated user bank card selection prior to receipt upload, and returned `503 PANEL_DOWN` / `NO_BANK_CARD` cleanly.

### Changed

- **WebApp UI/UX & RTL/BiDi Overhaul:**
  - **`DetailedAnalyticsPanel.tsx` & `formatters.ts`:** Replaced flat bars with an interactive touch/hover SVG chart (Y-axis compact ticks, dashed gridlines, Jalali X-axis dates, selected-day detail bar), `<SegmentedControl>` range/metric switchers (including Top-ups), zero-width accurate funnel bars + engagement strip + tracking-since notice, ranked Top Packages with localized specs (`۵۰ گیگ · ۳۰ روز` instead of scrambled `GB · 30d 50`), and Payment Breakdown with localized method labels separating top-up inflows from wallet purchases.
  - **`PanelLimitsModal.tsx`:** Removed mixed English/Persian (`active`, `Full Access`) and flipped `<bdi dir="ltr">` wrappers around Persian units, upgraded `formatBytes` with TB tier and Persian decimals (`۷٫۷۷ ترابایت`), added 2-col quota progress cards, full 8-item permission matrix, per-service progress bars, and corrected footer button hierarchy.
  - **`UsersTab.tsx`, `UserSearchBar.tsx`, `AddUserModal.tsx`, `ConfigCreateEditModal.tsx`, `UserDossierModal.tsx`:** Moved the giant standalone `Add User` banner cleanly into `UserSearchBar` (fixing `(username@)` BiDi flip), upgraded Add User & Config Create/Edit modals with React Query, Persian digit normalization, dirty-tracked edit fields, quick-pick GB/day presets, inline delete confirm, and cache invalidation.
  - **`BroadcastModal.tsx`, `ChannelsModal.tsx`, `CleanupModal.tsx`, `ModulesTab.tsx`:** Standardized on `<SegmentedControl>`, `<Switch>`, `.rs-checkbox`, `<ProgressBar>`, `<AlertBanner>`, `<SkeletonList>`, `<EmptyState>`, sticky `<Modal footer>`, interactive HTML formatting toolbars, live 1,024/4,000 char counters, two-step confirmations on destructive/broadcast actions, localized status/audience/table badges, hidden-selection pruning on Cleanup filter changes, and live status pills on the 3 new `ModulesTab` cards.
  - **`ServiceManagementModal.tsx`, `WalletTab.tsx`, `ServicesTab.tsx`, `Modal.tsx`, `useVisualViewport.ts`:** Fixed RTL/BiDi flips on per-node bytes, label counter, `.txt`, and wallet credit/debt tiles; added **Copy All** direct links and iOS-safe deferred blob revocation for `.txt` download; prevented background polling from overwriting unsaved label edits; fixed desktop modal vertical centering and orientation-change viewport baseline reset.

## [0.5.5] - 2026-12-05

Stability, mobile/iOS WebApp polish, 22 audited financial/gateway/admin fixes, Rich HTML Telegram rendering, Rebecca-native panel limits & live connection diagnostics, Broadcast v2, Managed Channels & Posts, Daily Funnel Analytics, and the Cleanup & Maintenance Center (Migration `0023`).

### Fixed

- **React #310 Crash & Hooks Guard (`ServiceManagementModal.tsx`, `eslint.config.js`):** Moved `useRef(false)` above the early `if (!isOpen || !config) return null` return to resolve the production `Minified React error #310` crash when opening Service Management, and enabled `eslint-plugin-react-hooks` (`rules-of-hooks: error`, `exhaustive-deps: warn`) across `webapp/src`.
- **Mobile & iOS WebApp UX (`useVisualViewport.ts`, `Modal.tsx`, `BottomNav.tsx`, `Input.tsx`, `ServicesTab.tsx`, `app.css`):** Added `visualViewport` keyboard offset tracking (`--rs-vvh`, `--rs-kb-offset`, `data-kb-open`) to prevent modals from hiding under iOS keyboards, enforced `16px` mobile input font floors to stop iOS auto-zoom, added LIFO Escape handling for nested modals, and eliminated header/button truncation on `ServicesTab`.
- **22 Audited Financial, Gateway, Receipt & Admin Bugs:**
  - Released wallet reservations in `WalletPurchaseSaga` on any pre-callback lock error (including `CONFIG_MUTATION_LOCK_UNAVAILABLE`).
  - Synced `purchase_checkouts.status` during `reconciler.ts` recovery/failure and added `listManualReviewIntents` / `resolveManualReviewIntent` (`complete` / `refund_release`).
  - Wrapped config-name resolution in `try/catch` and avoided prematurely marking checkouts/promos failed on `PurchaseOutcomePendingError` across WebApp and Telegram purchase/renewal flows.
  - Prevented rejected receipts from blocking resubmission as duplicates (`WalletService.ts`), cleaned up orphaned Telegram receipt media on conflict (`walletRoutes.ts`), aligned top-up bounds and ForApp `+899` offset daily-cap checks (`forAppProcessor.ts`), fixed Export Development Bank (`edbi`) vs Saderat (`saderat`) bank matching (`PaymentService.ts`), handled multi-photo top-up albums cleanly (`topupConversation.ts`), guarded ForApp manual fallback against active pending receipts (`paymentOrderRoutes.ts`), and fixed 100× decimal inflation & BiDi marks in WebApp/backend digit parsers.
  - Isolated admin renewals from the admin's own session promo/deficit state, validated config ownership on `renew:confirm`, fixed admin return routing after service mutations, displayed real package specs & color-coded statuses in WebApp user orders, removed the `Math.max(0, ...)` balance preview clamp for negative VIP credit users, and fixed escaped trailing `\*` heading formatting in `designSystem.ts`.

### Added

- **Rich Telegram HTML Engine (`src/telegram/richHtml.ts`, `designSystem.ts`, `rendering.ts`, `botRuntime.ts`):** Added automatic production Markdown-to-HTML upgrade (`<blockquote>`, `<blockquote expandable>`, `validateTelegramHtml`, clean plain-text tag-strip fallback) and `buildRichHtmlScreen` / `extractTelegramEntitiesToHtml`.
- **Rebecca Panel Role Limits, Live Online IPs & Direct Protocol Links (`RebeccaApiClient.ts`, `RebeccaService.ts`, `ConfigService.ts`, `PanelLimitsModal.tsx`, `ServiceManagementModal.tsx`, `panelRoutes.ts`, `subscriptions/routes.ts`):** Added `GET /api/admin`, `GET /api/myaccount`, and `GET /api/user/:username/ips` support; displays panel admin role/quotas/per-service limits + package compatibility warnings in WebApp & Bot, and displays live connected IPs, direct `links[]`, and `.txt` config export in user Service Management.
- **`@username` Pre-Registration & Direct Rebecca Config Management (`PendingUsernameGrantService.ts`, `AddUserModal.tsx`, `ConfigCreateEditModal.tsx`, `userRoutes.ts`, Migration `0023`):** Admins can pre-register `@username` grants (initial balance, VIP group, assigned config) that auto-claim on `/start`, and create/edit Rebecca configs (`data_limit`, `expire`, `ip_limit`, `status`, `note`) directly from User Dossier.
- **Broadcast v2 & Managed Channels/Posts (`BroadcastService.ts`, `ChannelPostService.ts`, `jobs/broadcast.ts`, `jobs/channelPosts.ts`, `BroadcastModal.tsx`, `ChannelsModal.tsx`, `channelRoutes.ts`, Migration `0023`):** Rich HTML, photo/video media, multi-row inline action/URL buttons, silent/pin toggles, scheduling, test-to-self preview, combined filters (`expiring_soon`, `trial_unconverted`, `has_balance` × group × panel × locale), 1-click Forced Join channel import, admin post-rights testing, and live edit/delete of published channel posts.
- **Daily Funnel Analytics & Cleanup Center (`AnalyticsService.ts`, `FunnelTelemetry.ts`, `CleanupService.ts`, `DetailedAnalyticsPanel.tsx`, `CleanupModal.tsx`, `adminHome.ts`, `maintenanceRoutes.ts`, Migration `0023`):** Batched daily event persistence (`analytics_daily_events`) with `7d/30d/90d` SVG trends, conversion funnels, top packages, and payment breakdowns in WebApp & Bot; plus a unified Cleanup Center for live-verified expired config deletion, WebApp orphan resolution, `needs_manual_review` settlement, manual DB pruning, and Bot `topup_min_amount`/`topup_max_amount` settings parity.

## [0.5.2] - 2026-12-05

Telegram Clean-Chat UI single-screen overhaul — eliminates leftover messages, stale inline keyboards, stacked Cancel buttons, and duplicate prompts across customer menus, conversations, invoices, QR popovers, and phone verification.

### Fixed

- **Clean-Chat Core, Replacement Artifacts & Ephemeral UI Adoption (`ui.ts`, `bot.ts`, `coreRoutes.ts`, `adminPaymentGatewayRoutes.ts`):**
  - Added per-update `UiTurnState` tracking (`activeMessageId`, `didRenderScreen`, `sentReplacementArtifact`, `didExplicitDelete`, `hadTrackedPromptBefore`) so sending replacement artifacts without `ui:dismiss` (ForApp/NOWPayments invoices, admin receipt photo views) cleanly deletes the superseded prompt/queue screen while preserving underlying screens beneath `ui:dismiss` popovers.
  - Added bounded `ephemeralUiMessageKeys` + `EPHEMERAL_UI_ONLY_CALLBACK_PATTERNS` so confirmed ephemeral UI screens (`main-menu/*`, `shop-menu/*`, `wallet-menu/*`, `trial:claim`, `wheel:*`, `checkout:*`, `buy:confirm:*`, `renew:*`, `autorenew:*`, `config:*`, `conversation:cancel`, etc.) edit cleanly in place even after session loss/restart, while untracked durable push notifications (`nav:shop`, `subs:page:*`, `porder:*`, media, `ui:dismiss`, `?tab=`) remain strictly protected.
  - Tracked `turn.activeMessageId` across intra-update `renderUiScreen` and `replyInConversationWithRole` calls so two-step handlers (e.g. `"⏳ Processing..."` → result/artifact) edit the progress message in place instead of stranding it when the first render fell back to `reply`.
  - Preserved the active user screen on alert-only callbacks against durable push/invoice messages (e.g. `porder:check` while pending), cleaned stale screens in `bot.catch` while registering error screens for in-place Back navigation, stripped dead inline keyboards on expired fallback messages in `coreRoutes.ts`, and tagged ForApp rotated-key popovers with `withUiMessageRole('artifact', ...)`.
- **Menu Navigation & Localized Outdated Recovery (`mainMenu.ts`):** Removed all `ctx.menu.nav(...)` calls across `mainMenu`, `shopMenu`, and `walletMenu` in favor of passing the target `Menu` directly via `renderScreen(..., { reply_markup })` so edit-unavailable fallbacks never emit buttonless or duplicate menus, and added localized FA/EN `onMenuOutdated` handlers that refresh text + keyboard cleanly in place.
- **Conversation Prompts, In-Place Button Steps & Artifact Cleanup (`ui.ts`, `walletTransferConversation.ts`, `configConversations.ts`, `purchaseConversations.ts`, `renewalConversations.ts`, `baseRoutes.ts`, `subscriptions/routes.ts`, `botRuntime.ts`, `types.ts`):**
  - Resolved the current update's callback message via `outsideCtx` in `replyInConversationWithRole` so button steps inside multi-turn conversations edit the active prompt in place instead of sending new messages; preserved active button prompts in `waitForCallbackInput` on accidental stray text; and expanded `forwardConversationNavigation` to escape cleanly on grammY menu, storefront, wheel, trial, locale, and config callbacks.
  - Merged validation errors into single unified prompts in `transferBalanceConversation`, `transferConfigConversation`, and `editConfigLabelConversation` (eliminating stacked double-Cancel prompts), and unified `autoRenewCustomConversation` cancel handling onto `conversation:cancel` to eliminate double cancellation messages.
  - Deleted stale progress messages on edit fallback in `purchaseConversations.ts` / `renewalConversations.ts`, edited Trial Preview in place into the durable buttonless artifact on `trial:claim`, and tracked `session.activeQrPopoverMessageId` so double-tapping `config:qr:<id>` replaces the previous QR photo without disturbing Subscription Detail.
- **Single-Message Stateless Phone Verification (`phoneVerification.ts`):** Replaced dual-message `{ remove_keyboard: true }` + continuation flows across all contact, cancel, and escape exit paths (`handleStatelessPhoneContact`, `handlePhoneVerificationCancel`, `dismissPendingPhoneKeyboardIfActive`) with a temporary `{ remove_keyboard: true }` carrier deleted immediately before rendering one unified screen with full status text and inline navigation buttons.

### Changed

- **Dependencies:** Upgraded `@fastify/static` (`10.1.11` → `11.0.0`), `vitest` & `@vitest/coverage-v8` (`5.1.1` → `5.1.2`), `vite` (`8.3.8` → `8.4.1`), `eslint` (`10.15.0` → `10.16.0`), `lucide-react` (`1.80.0` → `1.86.0`), `daisyui` (`5.8.2` → `5.8.3`), `@types/node` (`26.6.7` → `26.6.11`), and `@types/react` (`19.3.1` → `19.3.3`).

## [0.5.1] - 2026-12-01

Stability, security, payment isolation, Telegram concurrency, and encrypted backup lifecycle hotfix release (Migration `0022`).

### Security

- **Mini App Cookie CSRF Protection & CHIPS (`server.ts`, `authRoutes.ts`, `api.ts`):** Enforced mandatory `X-Requested-With: RebeccaWebApp` header and `Origin` (or `Referer` fallback) verification on all cookie-authenticated non-safe HTTP methods (including bodiless `POST` endpoints such as `/delete`, `/rotate-key`, `/revoke`, `/toggle-status`, and `/cancel`; exempting external webhooks and `/api/auth/telegram-validate`), and enabled `Partitioned` (`CHIPS`) on production session cookies for Telegram Web iframes.
- **ForApp Personal SMS Privacy & Offset Isolation (`forAppProcessor.ts`, `helpers.ts`, `PaymentService.ts`):** Rejected non-deposit, non-rial, round, and uncorrelated personal bank SMS deliveries **before** any PostgreSQL insert (eliminating `rawBody` PII storage and admin spam), constrained unique payable offsets to `offset % 10 !== 0` (`1..899`, 810 slots), removed fuzzy `±2,000` Toman correlation on cancelled/expired orders, and enforced strict bank+card compatibility.
- **Suspension Bypass Closure (`ConfigService.ts`, `WalletService.ts`, Telegram & WebApp routes, Migration `0022`):** Persisted `user_configs.disabled_reason` (`'user' | 'admin' | 'void_receipt'`) via `actor`-aware `disableConfig`/`enableConfig`/`toggleConfig` and blocked user self-reenable (`ConfigSuspendedByAdminError` / HTTP `403`) whenever a config was suspended by an admin/voided receipt or the user's effective balance is negative.
- **Caddy Reverse Proxy Security Headers (`deploy/caddy/Caddyfile`):** Added `Strict-Transport-Security`, `Permissions-Policy`, and Telegram-Web-compatible `Content-Security-Policy` (`frame-ancestors 'self' https://web.telegram.org https://*.telegram.org;`).
- **Encrypted Backup Passphrase Vault & Full `RSBOTENC1` Round-Trip (`BackupService.ts`, `scripts/rsbot`, `install.sh`):** Encrypted DB-stored `backup_encryption_passphrase` via `CredentialCipher` (with transparent legacy plaintext fallback and fail-closed key validation), added `RSBOTENC1` `.tar.gz.enc` detection/decryption/listing/pruning across `rsbot backup`, `rsbot backups`, `rsbot prune-backups`, `rsbot restore` (`--passphrase`), and `install.sh --from-backup` (`--backup-passphrase`), passing passphrases strictly via environment variable into `0600` trap-cleaned workspaces.

### Fixed

- **Anti-2x-Credit Payment Locks (`WalletService.ts`, `forAppProcessor.ts`, `PaymentService.ts`, Migration `0022`):** Linked manual fallback receipts to automated orders via `topup_receipts.payment_order_id` (plus partial unique index `topup_receipts_active_payment_order_unique`) and enforced `FOR UPDATE` locking across `submitTopupReceiptDetailed` (throwing `PaymentOrderAlreadyCompletedError`), `approveTopup`, and `manualMatchDeposit` (rejecting `'ignored'` deposits, completing linked orders, superseding pending receipts, counting `'manual_matched'` in daily card caps, and cleaning up pending invoice messages). Expired stale ForApp orders prior to daily-cap card selection.
- **NOWPayments & `ExchangeRateClient` Resilience (`nowPaymentsProcessor.ts`, `ExchangeRateClient.ts`):** Required `ipnSecret` and public webhook URL in `NowPaymentsProcessor.isEnabled()`, suppressed duplicate `'partially_paid'` alert/audit storms when `actuallyPaid` has not increased, and added singleflight deduplication, 2-minute failure/stale backoff, and a `±35%` deviation circuit breaker to `ExchangeRateClient`.
- **Financial Saga, Reconciler, `ConfigLock` & Panel Resilience (`reconciler.ts`, `WalletPurchaseSaga.ts`, `WalletSupport.ts`, `ConfigLock.ts`, `RefundService.ts`, `RebeccaApiClient.ts`, `RebeccaPanelRegistry.ts`, `RebeccaWebhookService.ts`):** Protected `reserved_balance` during transient panel outages with exponential backoff and a 72h safety ceiling without incrementing `retryCount`, aligned renewal `expectedExpire` tolerance to `±60s`, wrapped `new_config` & reconciliation mutations under `withConfigLock` with `RETURNING` lease-loss fencing (`ConfigLeaseLostError` / `assertLeaseHeld`), centralized negative-balance shortfall math (`computePurchaseShortfall`), hardened `RefundService` with lock/incarnation/promo-release checks, downgraded routine `GET /api/user/*` 404 logs to `debug` while treating deterministic `404`/`409` as `HALF_OPEN` recovery probes, emitted circuit states for all registered panels while relaxing terminal FK checks on panel deletion, and fixed dead webhook CTA `sub:detail:<id>` → `renew:open:<id>`.
- **Telegram Concurrency, Stateless Clean-Chat & Route Bugs (`detachedTasks.ts`, `ui.ts`, `AdminAlertService.ts`, `subscriptions/routes.ts`, `receiptRoutes.ts`, `adminRouter.ts`, `packageRoutes.ts`, `discountRoutes.ts`, `adminPaymentGatewayRoutes.ts`, `namingTemplateBuilder.ts`, `serviceNamingRoutes.ts`, `promoRoutes.ts`, `userRoutes.ts`):** Broke dead `AsyncLocalStorage` inheritance (`runOutsideTelegramContexts` / `runOutsideSessionContext`) with immutable task snapshots and `screenRevision` guards, protected untracked post-restart push messages/receipts from in-place edits or deletion, fixed `showApprovedReceiptDetail` back-stack self-loop and admin root navigation resets, enforced `<=64`-byte `i{idx}` callback tokens and 36-char package/discount IDs, added `sub:detail:<id>` alias, hid `[⏸ Disable]` on expired/depleted configs, resolved `custom_Xgb_Yd` auto-renew labels, prevented consecutive duplicate naming tokens, fixed raw translation keys on `adm:cfg:svc:mode`, aligned `gift_gb` cap to `10,000`, localized `AutomatedPaymentError` codes, and escaped dynamic inline-code values.
- **Fastify Endpoints, Metrics Probe Separation & React 19 Client (`server.ts`, `metrics.ts`, `authRoutes.ts`, `adminRoutes.ts`, `ErrorBoundary.tsx`, `WalletTab.tsx`, `UserPortal.tsx`, `LanguageContext.tsx`, `useAuth.ts`, `App.tsx`, `AutoRenewModal.tsx`):** Mounted `/api/rebecca-webhook` and loopback/mesh-only `/metrics` on Fastify (`:3002`), added `scope="api"|"probe"|"static"` to `rsbot_http_requests_total` (eliminating false 4xx alerts from `/api/caddy-check` scanners), cached `/api/health` DB pings for 5s, separated `/api/auth/telegram-validate` rate limiting by verified `telegramId` for shared VPN IPs, returned real `404` for missing `/assets/*` with `no-cache` `index.html` and Safari/WKWebView chunk recovery, synced `WalletTab` profile on order create/cancel, wired `UserPortal` `onSessionExpired`, preloaded non-FA locales to eliminate Persian flash, invalidated cross-portal caches on portal switch, fixed VIP discount preview in `AutoRenewModal`, and persisted admin `/sync` results to DB.
- **Background Workers, Session Refresh & Operational Env Parity (`src/jobs/*`, `sessionAdapter.ts`, `config.ts`, `docker-compose.yml`, `scripts/rsbot`, `install.sh`):** Rethrew fatal sweep-level errors across all 7 swallowing workers (plus `dataPruning` cron `.catch(...)`) so `AdminAlertService` and Prometheus `status="error"` metrics fire accurately, pruned aged unresolved `'unmatched'` `forapp_deposits` (`>90d`), added incarnation-scoped `notification_deliveries` keys + `condition_active = false` deactivation on delete, filtered banned users (`eq(users.isBanned, false)`) from nudge/cleanup workers, wrapped worker pushes with `withUiMessageRole('notification')` + `registerDurablePushMessage`, added periodic 12h `grammy_sessions.updated_at` refresh during write-elision, added host-side `/api/health` probing to `rsbot verify`, and aligned all 13 operational env vars (`BACKUP_ENCRYPTION_PASSPHRASE`, `TRUST_PROXY`, `CORS_ALLOW_ALL`, `ADMIN_ALERT_COOLDOWN_MINUTES`, and `PRUNE_*`) across `config.ts`, `docker-compose.yml`, and `install.sh`.

## [0.5.0] - 2026-11-29

**"Rock-Solid Core & Scale"** — Comprehensive scalability, concurrency, database integrity, observability, backup security, legacy admin removal, and WebApp performance release (Migration `0021`).

### Added

- **Concurrent Telegram Polling & Per-Chat Isolation (`@grammyjs/runner`, `@grammyjs/auto-retry`, `detachedTasks.ts`):** Switched polling to concurrent `@grammyjs/runner` with per-chat `sequentialize`, bounded `auto-retry` on Telegram `429`s, and detached execution for long-running tasks (Lucky Wheel animations, orphan scans, manual backups, SSL/DNS probes) so slow handlers never stall the update loop.
- **Periodic Operational Data Pruning Worker (`src/jobs/dataPruning.ts` + Migration `0021`):** Daily `03:30 UTC` batched retention sweeper across 10 operational tables (`audit_logs`, `grammy_sessions`, `purchase_checkouts`, `forapp_deposits`, `broadcast_jobs`, `bulk_gift_jobs`, `scheduled_message_deletions`, `config_mutation_leases`, `notification_deliveries`, and terminal abandoned `payment_orders`) with configurable `PRUNE_*_DAYS` windows while strictly preserving all financial ledgers.
- **Prometheus Metrics & Automated Admin Alerting (`metrics.ts`, `healthcheck.ts`, `AdminAlertService.ts`):** Added zero-dependency Prometheus 0.0.4 `/metrics` exposition on the internal health port (`3001`, blocked externally in Caddy), centralized deduplicated cooldown-aware Telegram admin alerts (panel `401` auth failures, backup failures & `>= 40 MB` Telegram size warnings, repeated cron failures `>= 3`, and `needs_manual_review` intents), and process-level `unhandledRejection`/`uncaughtException` handlers.
- **Optional AES-256-GCM Backup Archive Encryption (`BackupService.ts`):** Added `BACKUP_ENCRYPTION_PASSPHRASE` (`scrypt` + `AES-256-GCM` `RSBOTENC1` envelope) alongside `PGPASSWORD` env injection (eliminating database passwords from `pg_dump` argv) and exponential failure backoff (`30m -> 6h`).
- **Hot-Path Database Indexes & Retry Dead-Lettering (Migration `0021`):** Added `retry_count`/`next_retry_at` + `needs_manual_review` state on `purchase_intents` (and deferred bonuses), `grammy_sessions.updated_at`, partial unique index on `payment_orders.external_payment_id`, and composite indexes on `wallet_transactions(type, created_at)`, `users(referrer_id)`, `users(group_expires_at)`, `payment_orders(provider, status, created_at)`, and `user_configs(config_username)`.
- **Zero-SPOF Caddy Multi-Upstream Failover (`deploy/caddy/Caddyfile`):** Eliminated single-point-of-failure `main_bot` routing via health-checked multi-upstream failover (`RSBOT_CADDY_UPSTREAMS`) and documented direct per-domain routing, while blocking `/metrics*` and `/api/caddy-check*` at ingress.

### Changed

- **Legacy Admin Removal & Giant File Decomposition (~10K LOC Removed):** Removed obsolete legacy admin menu (`adminMenu.ts`) and deprecated conversation wizards superseded by stateless `adm:*` routes, pruned 138 unused translation keys, redirected legacy `admin:sales:*` callbacks to `dispatchAdminRoute`, split monolithic route/service modules (`adminSalesRoutes`, `adminSettingsRoutes`, `adminPackageRoutes`, `userConversations`, `AutomatedPaymentService`), and unified `SupportDestination`/`PricingService`/`formatToman`/`formatReceiptShortId`.
- **WebApp Bundle Splitting & Performance (`vite.config.ts`, `AdminLayout.tsx`, `UserPortal.tsx`, `LanguageContext.tsx`):** Reduced main WebApp entry chunk `index-*.js` from `493.21 kB` to `49.42 kB` (-90%) via route/tab/modal `React.lazy`, dynamic `en` locale loading, lazy `qrcode` loading, and vendor chunking (`vendor-react`, `vendor-query`, `vendor-icons`, `vendor-qr`), targeting `es2020/chrome90/safari14`.
- **Unified PostgreSQL 16 Client Image (`Dockerfile`):** Standardized container runtime image on `postgresql16-client` only (removing unused `postgresql18-client`).

### Fixed

- **Session L1 Consistency & Concurrency (`sessionAdapter.ts`):** Moved L1 cache population strictly after PostgreSQL write commit and isolated per-update `readSnapshots` via `AsyncLocalStorage` (`runWithSessionContext`).
- **Reconciler & Orphan Scan Hardening (`reconciler.ts`, `ConfigReconciliationService.ts`, `ConfigService.ts`):** Decoupled bulk-paginated `syncSubscriptionStatuses` (`GET /api/users`, excluding `deleted`) from the 1-minute financial reconciler, prevented poison-pill starvation with exponential retry backoff and `needs_manual_review`, fixed permanent wallet lock on `409 Conflict`, upgraded `{random4}` uniqueness checks, scoped orphan scans to bot-managed `service_id`s with concurrent-purchase protection, and auto-resolved stale `local_missing_remote` issues.
- **Worker Reliability & Graceful Shutdown (`src/jobs/*`):** Propagated `AbortSignal`, UTC cron timezones, cold-start jitter, and shared `isPermanentTelegramDeliveryError` (403 blocked/deactivated) across all workers; fixed `autoRenewal` banned/deleted/404 handling & rollover dates; fixed `broadcast`/`bulkGift` abort release, `Promise.allSettled`, incarnation checks, `on_hold_expire_duration = null` preservation, and adaptive idle backoff; added `FOR UPDATE` in `forappFallbackNudge` and exponential backoff in `scheduledMessageDeletion`.
- **DB AB-BA Deadlocks & Lock-Free Startup (`ConfigTransferService`, `ReferralService`, `UserGroupService`, `RefundService`, `migrate.ts`):** Eliminated all AB-BA row-lock deadlocks via deterministic ascending lock ordering and removed per-startup `DROP/ADD CONSTRAINT` statements from `migrate.ts`.
- **Financial, VIP, Payment & Panel Resilience (`WalletService`, `WalletPurchaseSaga`, `AutomatedPaymentService`, `NowPaymentsClient`, `PaymentService`, `RefundService`, `TrialService`, `PromoService`, `RebeccaPanelRegistry`, `RebeccaApiClient`):** Prevented VIP debt forgiveness in `voidApprovedTopup`, included renewed configs in `disablePurchasedConfigs`, blocked renewing `disabled` configs, enabled negative VIP balance admin settlement, aligned `monthStart` to Tehran time, fixed `'promo'` reward filter, wired `userCache` invalidation across mutating services, hardened NOWPayments (`is_fixed_rate`, `priceCurrency === 'usd'`, `actuallyPaid >= payAmount`, order-pinned `sandbox`, forward-only transitions, `23505` external ID guard, live inquiry on `expired`, 24h `confirming` expiry, response-body timeout), hydrated daily card usage from DB without legacy fallback bypass, added Cloudflare `520/525/526/530` retries, single-probe `HALF_OPEN`, token-compare `401` invalidation, and authenticated `checkHealth()` with immediate `401` admin alerts.
- **WebApp Security, Readiness & UX (`server.ts`, `authRoutes.ts`, `rebeccaBaseUrl.ts`, `telegramFiles.ts`, `webapp/src/*`):** Added SSRF host blocking (`isBlockedSsrfHost`), `%PDF-` magic-byte receipt detection & preview, centralized 5xx error redaction, persisted encrypted random session secret fallback, dynamic runtime CORS, `/api/health` DB readiness probe (`503 degraded`), `SameSite=None; Secure` cookies in production, `ChunkLoadError` single-reload recovery, `--tg-viewport-stable-height` layout stability, non-dismissible modal BackButton lock, 20s request timeout + admin session-expired recovery, `WalletTab` visibility-paused polling & 5 MB receipt cap, `ShopTab` keyed quotes & conditional countdown timer, and `useRef` double-submit locks.

## [0.4.1] - 2026-11-29

Emergency security, financial integrity, Telegram UX, and multi-instance operational hardening hotfix release (Migration `0020`).

### Fixed

- **C1 — Referral Bonus Exploit Prevention (`ReferralService` + Migration `0020`):** Required `purchaseAmount > 0` in `calculateBonusSnapshot` and `processCompletedPurchase`, and added `users.referral_bonus_paid_at` with atomic conditional claiming and historical backfill so each invited user can trigger at most one referral bonus payout.
- **C2 — ForApp Payable Amount Uniqueness, Cool-Down & Bank/Card Verification (`PaymentService`, `AutomatedPaymentService`, Migration `0020`):** Added partial unique index `payment_orders_forapp_pending_payable_unique` on active pending `forapp_card` orders, transactional savepoint retry on `23505` collisions, a 45-minute cool-down window before recycling expired/cancelled amounts, and canonical Iranian bank/card verification in `processForAppWebhook` (holding mismatches as `unmatched`).
- **C3 — Partial Renewal Traffic-Reset Detection (`WalletPurchaseSaga`, `reconciler.ts`, Migration `0020`):** Persisted `previous_used_traffic` and `reset_dispatched_at` on `purchase_intents` prior to `resetUserTraffic`; `determineRenewalOutcome` now classifies dropped `used_traffic` after a `resetUserTraffic` timeout as `partial_renewal` and withholds automatic refund under `reconciliation_required`.
- **C4 — Zero-Deadlock Config Mutation Leases (`ConfigLock`, `db.ts`, Migration `0020`):** Replaced main-pool session advisory locks with lightweight row-based leases (`config_mutation_leases`) with periodic heartbeat renewal so waiting on Rebecca HTTP requests never pins a main `pg.Pool` socket, and configured `statement_timeout` (30s) and `idle_in_transaction_session_timeout` (60s) on `pg.Pool`.
- **C5 — Telegram 64-Byte Callback Safety for Persian Categories (`PackageCategoryService`, `adminSalesRoutes.ts`, Migration `0020`):** Switched category ID generation to compact pure-ASCII `cat_<12hex>`, migrated existing non-ASCII/oversized category IDs across `package_categories`, `catalog_discounts`, and `packages_json`, and enforced `callbackData()` + index-safe fallback across `adm:cat:*` and `adm:dsc:add:tg:*`.
- **Telegram Durable Push Artifacts & Active Conversation UX (`ui.ts`, `webappNotifications.ts`, `adminNotifications.ts`, `receiptRoutes.ts`):** Prevented push messages (subscription links, receipt approve/reject/void alerts, admin receipt photos) from being tracked as editable/deletable `uiMessageIds` or deleted on admin exit, and deferred cleanup in `cleanChatUiMiddleware` so clicking disallowed buttons during an active conversation preserves the prompt and `[Cancel]` button.

### Security

- **Fail-Closed Rebecca Webhook (`RebeccaWebhookService`):** Rejected webhook deliveries (`503`) when `REBECCA_WEBHOOK_SECRET` is unset and capped batch payloads at 50 events per request (`413`).
- **Zero Raw Phone Numbers in `grammy_sessions` (`phoneVerification.ts`):** Migrated `verifyPhoneConversation` to a stateless one-step ReplyKeyboard handler so raw phone numbers never enter `@grammyjs/conversations` replay logs, always invalidating `walletService` user cache on bind and removing `ReplyKeyboard` on every exit path.
- **WebApp Admin Auth & Live Role Verification (`adminGuard.ts`, `userGuard.ts`, `authRoutes.ts`, `profileRoutes.ts`, `shopRoutes.ts`):** Returned `401 Unauthorized` for missing/expired/invalid admin tokens (enabling frontend auto-refresh), removed `?token=` query-string auth across all endpoints including receipt photos, and enforced live `adminService.isAdmin(telegramId)` checks everywhere instead of trusting stale JWT `role === 'admin'`.
- **Panel API Key & `adminInput` Leak Closure (`adminInput.ts`, `adminRouter.ts`, `panelRoutes.ts`):** Cleared pending panel secret state on every `adm:*` and panel callback transition and cleared `ctx.session.adminInput` prior to handler invocation (preserving it only on `{ status: 'retry' }` or explicit `startAdminInput`).
- **Admin Double-Click Idempotency (`userRoutes.ts`, `bulkGiftRoutes.ts`, `BulkGiftService.ts`):** Added one-time confirmation tokens, per-action cooldowns, pre-`await` draft consumption, and deterministic `referenceId` idempotency to `adm:usr:balc:*` and `adm:gift:run`.
- **Caddy & Multi-Instance Mesh Hardening (`Caddyfile`, `server.ts`, `DomainRegistryService.ts`):** Blocked public/proxied access to `/api/caddy-check`, cached domain registry reads with mtime/TTL invalidation, ignored external `x-rsbot-proxy-hops` headers (and stripped them in Caddyfile), and sanitized 502/504 mesh proxy error responses.
- **Multi-Instance Compose & `rsbot` CLI Hardening (`docker-compose.yml`, `Dockerfile`, `scripts/rsbot`, `install.sh`):** Marked `rsbot_registry` and `rsbot_mesh` `external: true`, targeted `uninstall` cleanup exclusively to `/app/data/registry/${INSTANCE}.json`, hardened backup `tar` validation against hard-links/spaces/non-allowlist files with allowlist extraction, validated and parameterized `DB_NAME`/`DB_USER` in `terminate_db_backends`, added per-instance `flock` locking, and scoped `docker image prune` to project-labeled images (`com.rebeccasellbot.managed=true`).

## [0.4.0] - 2026-11-27

Adds atomic fleet, service, and package inventory controls across the Telegram Bot and Mini App, minimal SemVer release-channel telemetry (`main` / `dev`), and a redesigned responsive Mini App header architecture.

### Added

- **Panel, Service & Package Inventory Engine (`InventoryService` + Migration `0019`):** Atomic PostgreSQL reservation, commit, release, reconciliation, and refund-restoration engine supporting per-panel and per-service pause toggles (`enabled`), concurrent config capacity (`maxConfigs`), consumable new-creation quotas (`stockRemaining`), and Tehran-midnight daily creation caps (`dailyCreateLimit`) — strictly scoping panel/service caps to new provisioning (`new_config` and `trial`) so existing subscribers can always renew (`renew_config` and `autoRenewal`).
- **Package, Custom-Volume & Trial Stock Controls:** Per-package stock counters and per-user purchase limits (`package_inventory`), custom-volume and free-trial stock/daily caps, storefront sold-out visibility toggle (`shop_show_out_of_stock`), low-stock warning threshold (`shop_low_stock_threshold`), Admin Overview fleet capacity alerts, `PATCH /api/admin/panels/:id/services/:serviceId`, and `HTTP 409` concurrent stock-exhaustion handling across Bot and Mini App checkouts.
- **Minimal SemVer 2.0.0 Version & Release-Channel Telemetry:** Automated `stable` (`main`), `dev`, and `prerelease` build metadata resolution (`v0.4.0`, `v0.4.0-dev.N+<sha>`) wired across Docker, Compose, `rsbot`, `install.sh`, esbuild (`dist/build-info.json`), and Vite — surfaced minimally in admin-only `/version`, Telegram Admin Home/Settings/Stats, `/api/health`, `/readyz`, WebApp Admin Header & Build Info card, and white-label WebApp footers (with internal build metadata omitted for end users and zero Telegram user clutter).

### Changed

- **Responsive Mini App Header Architecture:** Redesigned `TopBar`, `HeaderUtilityActions`, `AdminHeader`, and `UserPortalHeader` with a compact utility capsule and dedicated mobile quick-action bar (`320px+`), eliminating RTL/LTR title truncation and action crowding across mobile and desktop viewports.
- **Inventory & Capacity UX Clarity:** Standardized concise Persian/English terminology, live usage counters, distinct panel/service limit badges, and single-line micro-hints distinguishing concurrent **Max Total Configs** from consumable **New Creation Quota** and **Daily Creation Limit**.

### Fixed

- **Zero-Deadlock Concurrent Inventory Locking:** Locked `rebecca_panels` and `rebecca_panel_services` rows with `FOR NO KEY UPDATE` instead of `FOR UPDATE` so parallel child inserts (`FOR KEY SHARE` foreign-key checks) never deadlock during concurrent checkouts, while preserving `NULL` (unlimited) stock if toggled mid-flight.
- **Responsive Display Utility Precedence (`Badge` / `IconButton`):** Prevented base `inline-flex` classes from overriding responsive `hidden md:inline-flex` and `hidden sm:inline-flex` utilities in Tailwind CSS v4 builds.
- **Self-Updating `rsbot` Release Pulls:** Updated `rsbot update` to fetch remote SemVer tags prior to building and re-exec the newly pulled `scripts/rsbot` when advancing across commits.

## [0.3.0] - 2026-11-26

First official GitHub release of **RebeccaSellBot** — delivering unified Telegram Bot & Mini App commerce, multi-panel fleet orchestration, VIP user groups, and automated payment gateways.

### Added

- **Unified Telegram Bot & Mini App (`Fastify 5` + `React 19`):** Full User Portal and Admin Command Center sharing a unified matte design system, dark/light themes, Persian (`fa`) & English (`en`) i18n parity, Persian digit normalization, and bi-directional deep links.
- **Storefront, Tariffs & VIP User Groups:** Fixed and categorized packages, tiered custom GB/day ordering, flash sales, catalog & group discounts with anti-double-discount rules, VIP credit limits, custom service naming studio, and 40-char personal service labels.
- **Automated & Manual Top-Ups:** Automated ForApp card-to-card SMS matching (`+1..+999` unique Toman rounding, 5-minute manual fallback hint), NOWPayments crypto invoices with live USDT/Toman exchange feeds (Nobitex, Wallex, TGJU) or manual rate, DB-backed daily bank card caps, 2-step manual receipts, and positive-balance-only P2P transfers.
- **Subscription Lifecycle & Engagement:** Start-on-first-use (`on_hold`), renewal rollover, preset & credit-aware custom auto-renewal, self-refund quotes, P2P service transfers, fractional sub-1 GB free trials, 8-slice SVG Lucky Wheel, referral rewards, forced channel join, registration policies (`open` / `invite_only` / `closed`), and durable bulk GB/day gift campaigns.
- **Stateless Admin Hub & Multi-Panel Fleet:** Stateless `adm:*` admin navigation, non-blocking input engine, Customer 360 user dossier, negative-balance filter, 1-click receipt queue, unmatched deposit matcher, orphan reconciliation, dual-mode bot texts editor, and multi-panel Rebecca REST fleet management with circuit-breaker resilience.
- **Deployment & Operations:** Guided 1-command `install.sh` (TTY pipe safe, `--env-file`, `--from-backup`), multi-instance `rsbot` CLI (`list`, `up`, `down`, `status`, `verify`, `env`, `logs`, `update`, `backup`, `restore`, `all`), automated Caddy On-Demand TLS mesh (`rsbot_mesh` / `rsbot_registry`), and transactional PostgreSQL 16 backup/restore with pre-restore rollback snapshots.
- **GitHub & Release Standardization:** Standardized `main` / `dev` branching model, `CHANGELOG.md`, `CONTRIBUTING.md`, GitHub release-notes categorization, and automated tag-driven GitHub Releases.

### Security

- **At-Rest Credential Vault (`AES-256-GCM`):** Encrypted storage for Rebecca panel credentials and ForApp/NOWPayments gateway secrets (`PANEL_CREDENTIALS_KEY`), with zero-secret conversation replay handling.
- **Receipt Fraud & Privacy Controls:** `SHA-256` + `file_unique_id` receipt deduplication, atomic approved-receipt voiding (`topup_void`), zero-disk WebApp magic-byte uploads, optional payment prompt auto-deletion (`payment_message_auto_delete_hours`), and `HMAC-SHA256` phone verification without storing raw phone numbers.
- **Webhook & Session Hardening:** Constant-time verification for Telegram, Rebecca, ForApp (`X-API-Key`), and NOWPayments (`HMAC-SHA512`) webhooks; `HMAC-SHA256` Mini App `initData` validation with HTTP-only JWT cookies; fail-closed CORS and per-route rate limiting.

### Engineering

- **Financial Integrity:** 64-bit safe-integer minor-unit accounting (`DbNumber`) with a 3-phase `FOR UPDATE` purchase/renewal saga and automatic failure compensation.
- **Parallel Verification Gate:** `scripts/verify.mjs` enforcing static layer boundaries (`architecture:check`), parallel incremental TypeScript checks, ESLint 10, Prettier, Vitest unit & PostgreSQL integration/concurrency suites, and esbuild + Vite production builds.

[Unreleased]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.9.7...dev
[0.9.7]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.9.6...v0.9.7
[0.9.6]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.9.5...v0.9.6
[0.9.5]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.9.1...v0.9.5
[0.9.1]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.7.5...v0.8.0
[0.7.5]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.7.3...v0.7.5
[0.7.3]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.5.7...v0.6.0
[0.5.2]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Ho3einK84/RebeccaSellBot/releases/tag/v0.3.0
