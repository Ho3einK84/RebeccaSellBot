# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **Service Naming Mode Button Labels (`serviceNamingRoutes.ts`):** Fixed the `adm:cfg:svc:mode` screen showing raw translation keys (e.g. `admin_setting_naming_mode_prefix_number`) instead of localized names, by resolving the existing `admin_setting_naming_mode_val_*` keys.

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

[Unreleased]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.4.0...dev
[0.4.0]: https://github.com/Ho3einK84/RebeccaSellBot/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Ho3einK84/RebeccaSellBot/releases/tag/v0.3.0
