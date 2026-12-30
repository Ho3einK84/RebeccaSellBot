# RebeccaSellBot — Telegram Mini App Architecture

> **Last synced with version:** `v1.0.0-rc.2`

Unified User & Admin **Telegram Mini App** built with **Fastify 5** + **React 19** / **Tailwind CSS v4** / **@ui-sdk/react** Liquid Glass / **TanStack Query**, providing feature parity with the Telegram bot.

---

## 1. Auth, Guards, Subpath & Bundle Architecture

```text
Mini App Launch (initData + optional start_param / query)
  ├─► POST /api/auth/telegram-validate (authRoutes.ts)
  │      ├─ Verifies HMAC-SHA256 initData (≤ 8 KiB / 32 keys), enforces registration_mode
  │      ├─ Upserts user profile & first-touch referral (`ref_*`)
  │      └─ Mints HTTP-only `SameSite=None; Secure; Partitioned` JWT cookie scoped to `Path=${basePath}/`
  ├─► Cookie CSRF Guard (server.ts)
  │      └─ State-changing cookie routes require `X-Requested-With: RebeccaWebApp` + allowed Origin/Referer
  └─► userGuard (/api/user/*)
         ├─ 403 USER_BANNED (includes resolved support link)
         ├─ 503 MAINTENANCE_MODE (admins bypass)
         ├─ 403 REGISTRATION_INVITE_ONLY / REGISTRATION_CLOSED
         └─ 403 CHANNEL_JOIN_REQUIRED (when forced_join_scope = all; admins bypass)
```

- **Subpath-Agnostic Build, Compression & Security Headers (`vite.config.ts`, `basePath.ts`, `server.ts`):** Builds with `base: './'` so one `dist/webapp` works at `/` or `/bot<12hex>`. Fastify serves Brotli/Gzip responses via `@fastify/compress`, enforces CSP (`frame-ancestors`), `Referrer-Policy`, `Permissions-Policy`, conditional HSTS, and `Cache-Control: no-store` on `/api/*`, caches `index.html` with `<meta name="rsbot-base-path" content="..." />`, redirects bare `${basePath}` (`301`) to `${basePath}/` preserving query strings, isolates session cookies per subpath, and normalizes subpath paths inside `userGuard`.
- **Lean Code-Split WebView Bundle & Instant Transitions:** Lazy-loaded tabs/modals, split `core-{fa,en}` vs lazy `admin-{fa,en}` locale chunks (keeping ~92 KB of Admin copy out of customer downloads), `requestIdleCallback`-deferred `vendor-glass` chunk loading (shipping `0 B` of WebGL2 to non-WebGL2 or `prefers-reduced-motion` clients, pruning unused sweep/gather/popup/wave modules, and reading per-tone active label colors synchronously in `GlassLens`), visited-tab state caching (`content-visibility: hidden` + `inert`), below-the-fold list virtualization (`content-visibility: auto`), hardened Portal modals with focus trap, `#root` `inert`, `busy` dismissal locks, overlay-aware `useVisualViewport` keyboard geometry (zero double-offset on Android `adjustResize` + full visual-viewport tracking on iOS WKWebView), pure-CSS `overscroll-behavior: contain` scroll isolation, WCAG AA calibrated tokens, and RTL-aware horizontal scroll fade hints.
- **Defensive & Aggregated Client (`api.ts`, `UserPortal.tsx`, `ModulesTab.tsx`):** Parallelized single-round-trip `GET /api/user/bootstrap` (hydrating profile/configs/transactions) and lightweight `GET /api/admin/modules/summary` (replacing 9 parallel queries without external exchange-rate stalls), `?includeHealth=0` panel pickers, 20s timeouts, single-flight `401` recovery (`onSessionExpired`), non-408 4xx retry suppression, atomic BulkGift/Broadcast idempotency, and explicit `ApiClientError(202)` handling for pending settlement states.

---

## 2. Backend Route Map (`src/webapp/server/routes/`)

| Module                        | Endpoints                                                                                                                                                                                                                                                                      | Scope                                                                                                                                                                                                                                                                                                                                                                |
| :---------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `user/profileRoutes.ts`       | `GET /api/user/{bootstrap,profile,tutorials}`, `POST /api/user/locale`, `/forced-join/check`, `/trial/*`, `/wheel/*`                                                                                                                                                           | Aggregated bootstrap, profile (group, credit/debt, card eligibility, support), OS tutorials, locale sync, forced join, trial, Lucky Wheel.                                                                                                                                                                                                                           |
| `user/configRoutes.ts`        | `GET /api/user/configs`, `POST .../sync-all`, `/claim`, `PATCH .../:id/label`, `.../:id/{usage,renewal-options,addon-options,activate-next-plan,refund-quote,auto-renew,toggle-status,revoke,refresh,delete,transfer}`                                                         | Subscription lifecycle, external claim, per-node usage, next-plan activation, non-resetting add-ons, renewals, P2P, refunds.                                                                                                                                                                                                                                         |
| `user/shopRoutes.ts`          | `GET /api/user/{packages,quote}`, `POST /api/user/promo/{quote,redeem}`, `POST /api/user/checkout[/:id/confirm]`                                                                                                                                                               | First-purchase/USDT/group/flash-sale pricing, add-ons, next_plans, purchase gifts, stock caps (`409`), promo codes, 3-phase saga.                                                                                                                                                                                                                                    |
| `user/walletRoutes.ts`        | `GET /api/user/{transactions,receipts}`, `POST /api/user/topup/{prepare,receipt,forapp-order,nowpayments-order}`, `/orders/*`, `/wallet/transfer/*`                                                                                                                            | Ledger, zero-disk receipt uploads, ForApp/NOWPayments orders, positive-only P2P transfers.                                                                                                                                                                                                                                                                           |
| `authRoutes.ts` & `server.ts` | `GET /api/health`, `/api/caddy-check`, `/metrics` (loopback), `POST /api/rebecca-webhook`, `/api/auth/*`                                                                                                                                                                       | Health probes, Caddy TLS check, Rebecca webhook, sanitized `appVersion`, `initData` auth.                                                                                                                                                                                                                                                                            |
| `connectRedirectRoutes.ts`    | `GET /open?app=<id>&t=<sealed>`                                                                                                                                                                                                                                                | HKDF + `AES-256-GCM` sealed SmartConnect redirect with nonce CSP and `no-referrer`.                                                                                                                                                                                                                                                                                  |
| `paymentWebhookRoutes.ts`     | `POST /api/webhooks/forapp`, `POST /api/webhooks/nowpayments`                                                                                                                                                                                                                  | Public gateway webhooks (`X-API-Key` / `HMAC-SHA512`).                                                                                                                                                                                                                                                                                                               |
| `admin/` & `admin*Routes.ts`  | `/api/admin/{overview,audit-logs,modules/summary,users,receipts,panels,packages,categories,pricing/custom,promos,discounts,purchase-gifts,referral-fraud,report-group,tutorials,bot-texts,groups,payment-gateways,forced-join,bulk-gift,channels,analytics,broadcast,cleanup}` | Modular Admin Portal REST APIs (CRM, online IPs/node usage/transfer, Global Audit Log Explorer, Purchase Gifts, Referral Anti-Fraud, unified Report Group & Auto Backup with manual backup trigger and auto-created Forum topics, Device Tutorials, separated Bot Texts & Buttons Editor, unified receipts, promos, discounts, panels, groups, gateways, campaigns). |

---

## 3. Bot ↔ Mini App Sync

1. **Permanent Chat Artifacts (`webappNotifications.ts`):** Purchases, renewals, trials, and revocations post permanent Telegram cards with deep links back to the service; P2P transfers notify recipients via DM.
2. **Zero-Disk Receipt Uploads:** `POST /api/user/topup/receipt` validates magic bytes (`JPEG`/`PNG`/`WEBP`/`PDF`, `≤ 5 MiB`), hashes `SHA-256`, and streams directly via Bot API into the shared review queue.
3. **Native Phone Verification:** `useTelegramContactVerification.ts` triggers `WebApp.requestContact()` and polls until `bot.on('message:contact')` stores the `HMAC-SHA256` digest.
4. **Bi-Directional Deep Links (`deepLinks.ts`):** Query params / `start_param` deep-link Bot → Mini App tabs/modals; `?start=topup_<amount>` deep-links Mini App → Bot top-up.

---

## 4. Frontend Structure (`webapp/src/`)

```text
webapp/src/
├── app/App.tsx                                  (Bootstrap, locale/theme hydration, portal routing)
├── shared/
│   ├── components/{layout,liquid-glass,ui}/     (AppShell, TopBar, lazy WebGL2 Liquid Glass, primitives)
│   ├── lib/{api,appVersion,auditFormatters,basePath,deepLinks,queryKeys,transactionFormatters}.ts
│   ├── hooks/useTelegramContactVerification.ts  (Native contact sharing + polling)
│   ├── i18n/locales/{fa,en}.ts                  (100% key-parity bilingual catalog)
│   └── types/{admin,api,telegram,userPortal}.ts
└── features/
    ├── auth/                                    (initData bootstrap & AuthErrorScreen)
    ├── admin/                                   (Overview, Users/Dossier + AdminRenew + Usage + Transfer,
    │                                             Receipts + ForApp, Packages/Stock/USDT, Panels/Services/Telemetry,
    │                                             Promos, Discounts, PurchaseGifts, ReferralFraud, ReportGroup,
    │                                             Tutorials, AuditLogs, Groups, BankCards, PaymentGateways,
    │                                             ForcedJoin, BulkGift, Broadcast, Channels, Analytics, Cleanup)
    └── user-portal/
        ├── tabs/{Dashboard,Services,Shop,Wallet,Referral}Tab.tsx
        └── components/                          (ForcedJoinGate, LuckyWheel, FreeTrial, SmartConnect,
                                                  ServiceManagement + Add-ons + NextPlans, AutoRenew, Checkout,
                                                  ClaimSubLink, TutorialsModal, ConfigTransfer, ConfigDeleteRefund,
                                                  WalletTransfer)
```
