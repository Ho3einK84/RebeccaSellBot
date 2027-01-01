# RebeccaSellBot — System Architecture

> **Last synced with version:** `v1.0.2`

Multi-panel Telegram commerce and subscription platform for **Rebecca Panel**. Combines a clean-chat Telegram bot (`grammY`), unified User/Admin Mini App (`Fastify 5` + `React 19`), 3-phase financial & inventory saga engine, and 14 background workers on **PostgreSQL 19** (`Drizzle ORM`).

---

## 1. High-Level Topology

```mermaid
flowchart TD
    subgraph Clients["Clients"]
        User["📱 Customer (Telegram)"]
        Admin["🛡️ Admin (Telegram)"]
        MiniApp["🌐 Telegram Mini App (React 19)"]
    end

    subgraph Ingress["Ingress & Transport"]
        Proxy["Caddy Mesh / Rebecca Gateway"]
        BotRuntime["botRuntime.ts (Runner / Webhook)"]
        Fastify["Fastify 5 (Mini App, APIs, Webhooks, Probes)"]
    end

    subgraph Core["Application Core"]
        Delivery["Telegram Layer (src/telegram)\nUI Engine, Stateless adm:*, Conversations"]
        Domain["Domain Layer (src/domain/services)\nSaga, Inventory, Groups, Pricing, Payments, Configs, Access, Growth"]
        Jobs["14 Background Workers (src/jobs)\nworkerRuntime.ts (job_leases + AbortSignal + Observers)"]
        Infra["Infrastructure (src/infra)\nPostgreSQL 19 (Drizzle), CredentialCipher, RebeccaApiClient"]
    end

    subgraph Fleet["Rebecca Panel Fleet"]
        Panels["Panel 1..N (HTTPS REST)"]
    end

    User & Admin <-->|MTProto| BotRuntime
    MiniApp <-->|HTTPS| Proxy --> Fastify
    BotRuntime --> Delivery --> Domain
    Fastify --> Domain
    Jobs --> Domain
    Domain --> Infra <-->|HTTPS REST| Panels
```

### Architectural Invariants

1. **Zero Panel DB Touch:** All provisioning, quota/telemetry queries, `/api/v2/services` discovery, lifecycle updates, and link rotations run exclusively over HTTPS REST (`RebeccaApiClient`), preferring `rk_...` Bearer keys and numeric `remote_user_id` (`/api/users/by-id/:id`) with fail-closed `409` recovery.
2. **Strict Layer Isolation (`scripts/check-architecture.mjs`):** `src/telegram/*` never touches `db`/`schema`/`RebeccaApiClient`; `src/domain/*` never imports `grammy`/`src/telegram/*`; `src/infra/*` owns DB, crypto, and HTTP.
3. **Flexible Delivery:** Outbound Long Polling by default (zero open ports), reverse-proxied Webhook mode (`X-Telegram-Bot-Api-Secret-Token`), or single-port unified Fastify hosting under `EXTERNAL_APP_MODE=rebecca` ([rebecca-external-app.md](rebecca-external-app.md)).

---

## 2. Financial Engine, Inventory & Payments

- **64-Bit Integer Accounting & VIP Credit (`DbNumber.ts`, `UserGroupService.ts`):** All amounts use signed 64-bit safe integers (Tomans) with `reserved_balance >= 0` and `credit_limit >= 0`. Purchasing power is `balance - reserved_balance + effectiveCreditLimit` (snapshotted on `purchase_intents` so VIP revocation never breaks in-flight settlement). Top-ups naturally settle negative debt; P2P balance transfers strictly require positive real balance (`balance - reserved_balance >= amount`).
- **3-Phase Purchase & Inventory Saga (`WalletPurchaseSaga.ts`, `InventoryService.ts`):**

```text
1. RESERVE (DB Tx)    Lock user (FOR UPDATE) + panel/service/package inventory (FOR NO KEY UPDATE);
                      snapshot price, creditLimit, discounts, promo, and create leased purchase_intents.
2. DISPATCH (REST)    Provision or renew on target Rebecca panel (applying on_hold / rollover rules).
3a. COMMIT            Deduct balance, commit inventory sold_count, upsert user_configs, deliver artifact.
3b. COMPENSATE        On definitive error, release funds, inventory, and promo cap; log diagnostics.
```

Crash/timeout during Phase 2 marks `'reconciliation_required'`; `reconciler` settles financial and inventory state against remote panel truth once the foreground lease expires.

- **New-Creation Isolation (`InventoryService.ts`):** Panel/service `enabled`, `max_configs`, `stock_remaining`, and `daily_create_limit` apply only to new provisioning (`new_config`, `trial`)—existing subscribers can always renew. `package_inventory` tracks package, custom-volume (`__custom_volume__`), and trial (`__trial__`) stock and per-user caps, automatically restored on failed checkouts or self-refunds.
- **Payment Gateways & Receipt Fraud Controls (`AutomatedPaymentService.ts`, `WalletService.ts`, `PaymentService.ts`):**
  - **ForApp (`POST /api/webhooks/forapp`):** Unique non-round amounts (`+1..+899` Toman, `offset % 10 !== 0`), timing-safe `X-API-Key` + `Idempotency-Key`, pre-DB filtering of non-deposit/unrelated SMSes, atomic matching under `FOR UPDATE`, optional unambiguous round-amount matching, and `payment_order_id` anti-double-credit locking.
  - **NOWPayments (`POST /api/webhooks/nowpayments`):** Hosted crypto invoices with manual or live USDT/Toman rates (Nobitex/Wallex/TGJU), `HMAC-SHA512` IPN verification, optional cashback, and `AES-256-GCM` stored secrets.
  - **Receipts, Anti-Fraud & Multi-Card Pool:** Dual `file_unique_id` + `SHA-256` deduplication (`warn`/`block`), zero-disk WebApp receipt streaming (`≤ 5 MiB`), atomic approved-receipt voiding (`topup_void`), card account-age & per-user `allow`/`block` policies, group-scoped VIP bank cards (`allowedGroupIds` with public fallback), optional card-prompt auto-deletion, and daily-capped card rotation (`bank_cards_json`).

---

## 3. Storefront, Groups, Access Gates & Lifecycle

- **User Groups, Pricing & Incentives (`UserGroupService`, `CatalogDiscountService`, `PricingService`, `PurchaseGiftService`, `ReferralFraudService`):** Tiers in `user_groups` control `discount_percent`, custom GB/day rates, `credit_limit`, expiry (`group_expires_at`), and feature gates. Fixed packages support `firstPurchasePrice`, separate `forPurchase`/`forRenewal` visibility, hourly plans (`durationHours`), `checkoutNote`, optional fail-closed USDT pricing with configurable Toman rounding step, and package-level `ipLimit`/`speedLimitKbps`/`dataLimitResetStrategy`. Active/limited services support non-resetting `extra_gb`/`extra_days` add-ons and native Rebecca `next_plans` reservation + activation. Purchase Gifts & Early-Renewal Incentives award extra GB/days, wallet credit, or single-use promos with refund clawback; Referral Anti-Fraud flags Burst/Idle abuse and holds payouts until review.
- **Access Gates (`RegistrationPolicy`, `ForcedJoinService`, `ContactVerificationService`):** Enforces `registration_mode` (`open`/`invite_only`/`closed`), real-time multi-channel forced join (`off`/`all`/`trial_only`/`purchase_and_trial`), and `HMAC-SHA256` phone verification (no raw numbers stored) across Bot and Mini App.
- **Lifecycle, Ops & Tutorials (`ReportGroupService`, `TutorialService`):** Supports `on_hold`, quota/time rollover, preset/custom auto-renewal, buyer-chosen usernames, 40-char local personal labels (`user_label`), durable bulk gift campaigns (via `/api/users/actions`), structured OS connection tutorials (Android/iOS/Windows/macOS), 1-tap SmartConnect deep links, Telegram Report Group Forum Topics + daily digest, subscription URL rotation, and unified support resolution (`SupportDestination.ts`).

---

## 4. Background Workers (`src/jobs/`)

All 14 workers run under `workerRuntime.ts` (`jobRunner`) using row-based PostgreSQL `job_leases` with heartbeat renewal (zero pool pinning), overlap protection, `AdminAlertService` error propagation, Prometheus metrics, and 30s graceful shutdown draining:

| Worker                     | Schedule       | Responsibility                                                                                    |
| :------------------------- | :------------- | :------------------------------------------------------------------------------------------------ |
| `reconciler`               | Every `1m`     | Settles pending purchase/refund/trial intents & leases; diff-guarded status syncs & orphan scans. |
| `notifier`                 | `0 * * * *`    | Hourly low-traffic & near-expiry alerts via bulk panel snapshots with durable deduplication.      |
| `autoRenewal`              | `20 * * * *`   | Evaluates auto-renew configs (preset & custom) using group pricing, VIP credit, & price cap.      |
| `firstUseNudge`            | `40 * * * *`   | Sends a 1-time connection guide 24–72h after purchase if live traffic is still `0`.               |
| `expiredConfigCleanup`     | `15 */6 * * *` | Staged warnings and cleanup of long-expired configs verified live via `getUser`.                  |
| `trialCleanup`             | `45 3 * * *`   | Daily removal of expired free-trial configs past grace window (via `remote_user_id`).             |
| `dataPruning`              | `30 3 * * *`   | Daily batched `ctid` pruning across 15 operational tables (`PRUNE_*_DAYS`); preserves ledgers.    |
| `backup`                   | `*/10 * * * *` | Dispatches scheduled compressed (streaming `RSBOTENC1`-encrypted) snapshots to Telegram/Topic.    |
| `dailyReport`              | `*/5 * * * *`  | Timezone-aware daily business & ops digest (`TIMEZONE`, default `00:00`) with day-over-day delta. |
| `broadcast`                | `5s–60s` loop  | Adaptive backoff loop; claims 15 recipients/batch (concurrency 3, FloodWait >60s safe release).   |
| `channelPosts`             | `30s` loop     | Publishes scheduled channel announcements via `ChannelPostService`.                               |
| `bulkGift`                 | `5s–60s` loop  | Adaptive backoff loop; runs durable bulk GB/day gifts (`/api/users/actions`, batch 10, alerts).   |
| `forappFallbackNudge`      | `* * * * *`    | Sends a 5-minute manual-receipt fallback prompt for still-pending ForApp orders.                  |
| `scheduledMessageDeletion` | `* * * * *`    | Auto-deletes expired Telegram card/payment prompts (`payment_message_auto_delete_hours`).         |

---

## 5. Mini App & Multi-Instance Mesh

```text
HTTPS (*.example.com) → Caddy Ingress (ask /api/caddy-check) → Fastify 5
  ├─ Local domain → Serve Mini App + /api/* + webhooks
  └─ Peer domain  → Proxy over rsbot_mesh via /app/data/registry/*.json (loop-guarded)
```

In `EXTERNAL_APP_MODE=rebecca`, Caddy mesh registration/proxying is disabled and all routes multiplex onto a single `HOST:PORT` Fastify server under `APP_BASE_PATH`. See [webapp-architecture.md](webapp-architecture.md) and [rebecca-external-app.md](rebecca-external-app.md).

---

## 6. Database Schema (`src/infra/schema.ts`)

42-table PostgreSQL 19 schema managed by Drizzle ORM via the baseline (`drizzle/0000_initial_schema.sql`), additive `v0.9.5` upgrade (`drizzle/0001_v095_upgrade.sql`), and additive `v1.0.0` hardening migration (`drizzle/0002_v100_hardening.sql`), advisory-locked startup migrations (`src/infra/migrate.ts`), and an isolated pre-`v0.7.0` upgrader (`src/infra/legacySchemaUpgrade.ts`):

| Category                    | Tables                                                                                                                                                                                                                         |
| :-------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Panels & Fleet**          | `rebecca_panels`, `rebecca_panel_services`, `config_counters`                                                                                                                                                                  |
| **Users, Groups & Auth**    | `user_groups`, `users`, `bot_admins`, `grammy_sessions`, `pending_username_grants`, `referral_fraud_flags`                                                                                                                     |
| **Wallet & Payments**       | `wallet_transactions`, `topup_receipts`, `payment_orders`, `forapp_deposits`, `scheduled_message_deletions`                                                                                                                    |
| **Commerce & Sagas**        | `purchase_checkouts`, `purchase_intents`, `refund_intents`, `trial_claims`, `package_categories`, `catalog_discounts`, `package_inventory`, `inventory_reservations`, `purchase_gifts`, `purchase_gift_grants`                 |
| **Subscriptions & Ops**     | `user_configs`, `config_mutation_leases`, `config_reconciliation_issues`, `notification_deliveries`, `job_leases`, `rebecca_webhook_dedupe`                                                                                    |
| **Growth, Channels & Logs** | `promo_codes`, `code_redemptions`, `lucky_wheel_spins`, `broadcast_jobs`, `broadcast_recipients`, `managed_channels`, `channel_posts`, `bulk_gift_jobs`, `bulk_gift_items`, `analytics_daily_events`, `settings`, `audit_logs` |
