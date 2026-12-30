# RebeccaSellBot — Configuration Reference

> **Last synced with version:** `v1.0.0-rc.2`

Reference for `.env` variables validated by [`src/infra/config.ts`](../src/infra/config.ts) and runtime database settings managed via `/admin` or the Mini App Admin Portal.

---

## 1. Environment Variables (`.env`)

### Core Runtime & Database

| Variable                | Type      | Default            | Description                                                                |
| :---------------------- | :-------- | :----------------- | :------------------------------------------------------------------------- |
| `NODE_ENV`              | Enum      | `development`      | `production`, `development`, or `test`.                                    |
| `BOT_TOKEN`             | String    | _Required_         | Telegram Bot API token from `@BotFather`.                                  |
| `ADMIN_IDS`             | CSV Ints  | `[]`               | Comma-separated positive integer Telegram user IDs for bootstrap admins.   |
| `DEFAULT_LOCALE`        | Enum      | `fa`               | Initial language for new users (`fa` or `en`).                             |
| `INSTANCE_NAME`         | String    | `main`             | Instance identifier (`[a-z0-9_-]`) for multi-instance isolation & mesh.    |
| `SUPPORT_URL`           | HTTPS URL | —                  | Optional support link override (`https://...`); defaults to primary admin. |
| `LOG_LEVEL`             | String    | `info`             | Pino log level (`fatal`, `error`, `warn`, `info`, `debug`, `trace`).       |
| `TIMEZONE`              | IANA TZ   | `Asia/Tehran`      | Timezone for timestamps and daily reset boundaries.                        |
| `SERVER_PUBLIC_IP`      | IP        | Auto-detected      | Public IPv4 override for DNS/SSL diagnostics (`HOST_IP` also accepted).    |
| `DATABASE_URL`          | URI       | _Required_         | PostgreSQL connection URI (`postgres://user:pass@host:5432/dbname`).       |
| `DATABASE_POOL_SIZE`    | Integer   | `20`               | Max PostgreSQL pool connections (`1–100`).                                 |
| `PANEL_CREDENTIALS_KEY` | Secret    | _Required in prod_ | `32–512` char key for `AES-256-GCM` credential encryption at rest.         |

### Telegram Delivery & Webhooks

| Variable                 | Type      | Default                | Description                                                                                    |
| :----------------------- | :-------- | :--------------------- | :--------------------------------------------------------------------------------------------- |
| `BOT_DELIVERY_MODE`      | Enum      | `polling`              | `polling` or `webhook` (defaults to `webhook` if `WEBHOOK_URL` set; mandatory in `rebecca`).   |
| `WEBHOOK_URL`            | HTTPS URL | —                      | Public Telegram webhook URL (auto-derived from `WEBAPP_URL` + `WEBHOOK_PATH` in `rebecca`).    |
| `WEBHOOK_AUTO_REGISTER`  | Boolean   | `true`                 | Call `setWebhook` on boot (`false` delegates registration to the host platform).               |
| `WEBHOOK_SECRET_TOKEN`   | Secret    | —                      | `1–256` char `[A-Za-z0-9_-]` secret verified on `X-Telegram-Bot-Api-Secret-Token`.             |
| `WEBHOOK_PATH`           | Path      | `/webhook`             | HTTP path for Telegram updates (derived from `WEBHOOK_URL` pathname if omitted).               |
| `WEBHOOK_PORT`           | Port      | `3000`                 | Internal webhook listener port (`WEBHOOK_HOST_PORT` / `WEBHOOK_BIND_HOST` for Docker Compose). |
| `WEBHOOK_HOST`           | Host      | `0.0.0.0`              | Internal bind address (`127.0.0.1` or `HOST` in `rebecca` mode).                               |
| `REBECCA_WEBHOOK_SECRET` | Secret    | —                      | Shared secret verified in constant time against `x-webhook-secret`.                            |
| `REBECCA_WEBHOOK_PATH`   | Path      | `/api/rebecca-webhook` | POST path for Rebecca Panel push events (`user_limited`, `user_expired`, etc.).                |

### Telegram Mini App, External Apps & Mesh

| Variable               | Type      | Default                        | Description                                                                                                  |
| :--------------------- | :-------- | :----------------------------- | :----------------------------------------------------------------------------------------------------------- |
| `EXTERNAL_APP_MODE`    | Enum      | `none`                         | `none` (Docker/VPS) or `rebecca` (single-port mode; see [rebecca-external-app.md](rebecca-external-app.md)). |
| `APP_BASE_PATH`        | Subpath   | From `WEBAPP_URL`              | Optional URL base path (e.g. `/bot1a2b3c4d5e6f` or empty for `/`).                                           |
| `HOST` / `PORT`        | Host/Port | —                              | Unified single-port bind host & port (injected by `systemd`/PaaS when sub-ports are unset).                  |
| `WEBAPP_URL`           | HTTPS URL | —                              | Public HTTPS URL enabling the Fastify + React 19 Mini App (required in `rebecca` mode).                      |
| `ADMIN_SESSION_SECRET` | Secret    | —                              | `32+` char JWT cookie secret (required with `WEBAPP_URL` in `none`; auto-persisted in `rebecca`).            |
| `WEBAPP_PORT`          | Port      | `3002`                         | Internal Fastify port (`WEBAPP_HOST_PORT` / `WEBAPP_BIND_HOST` for Docker Compose).                          |
| `WEBAPP_HOST`          | Host      | `0.0.0.0`                      | Internal Fastify bind address (`127.0.0.1` or `HOST` in `rebecca` mode).                                     |
| `TRUST_PROXY`          | Bool/CSV  | Loopback + RFC1918             | Fastify trusted-proxy override (`true`, `false`, or IP/CIDR CSV).                                            |
| `CORS_ALLOW_ALL`       | Boolean   | `false`                        | Dev-only override allowing any CORS origin; keep `false` in production.                                      |
| `REGISTRY_DIR`         | Path      | `/app/data/registry`           | Shared mesh directory for Caddy On-Demand TLS (`./data/registry`, mesh disabled in `rebecca` mode).          |
| `WEBAPP_TARGET_URL`    | URL       | `http://<instance>_bot:<port>` | Optional upstream URL override advertised in the mesh registry.                                              |

### Health, Backups, Pruning & Legacy Single-Panel Bootstrap

| Variable                              | Type      | Default     | Description                                                                                                                                                                                                                                                                                                                                                                                                  |
| :------------------------------------ | :-------- | :---------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HEALTH_CHECK_PORT`                   | Port      | `3001`      | Internal port for `/health`, `/healthz`, `/ready`, `/readyz`, `/metrics`, and fallback Rebecca webhooks.                                                                                                                                                                                                                                                                                                     |
| `ADMIN_ALERT_COOLDOWN_MINUTES`        | Integer   | `15`        | Cooldown (`1–1440` min) between duplicate admin operational alerts.                                                                                                                                                                                                                                                                                                                                          |
| `BACKUP_ENCRYPTION_PASSPHRASE`        | Secret    | —           | Enables `scrypt` + `AES-256-GCM` encryption (`RSBOTENC1` `.tar.gz.enc`) for automated & CLI backups.                                                                                                                                                                                                                                                                                                         |
| `PRUNE_*_DAYS`                        | Integer   | Varies      | Operational retention across 15 tables (`1–3650`d for `SESSIONS=30`, `CHECKOUTS=7`, `SCHEDULED_DELETIONS=7`; `7–3650`d for `AUDIT_LOGS=180`, `FORAPP_DEPOSITS=90`, `BROADCASTS=60`, `BULK_GIFTS=60`, `TERMINAL_PAYMENT_ORDERS=90`, `NOTIFICATION_DELIVERIES=90`, `INVENTORY_RESERVATIONS=30`, `PENDING_USERNAME_GRANTS=60`, `CHANNEL_POSTS=90`, `RECONCILIATION_ISSUES=30`; `30–3650`d for `ANALYTICS=730`). |
| `ALLOW_LOCAL_REBECCA_API`             | Boolean   | `false`     | `.env`-only exception allowing env-bootstrapped `REBECCA_API_URL` on loopback (`127.0.0.1`/`localhost`/`[::1]`).                                                                                                                                                                                                                                                                                             |
| `REBECCA_API_URL`                     | HTTPS URL | —           | _Optional bootstrap:_ Initial panel URL (use `/admin` → **Panels** for multi-panel management).                                                                                                                                                                                                                                                                                                              |
| `REBECCA_API_KEY`                     | Secret    | —           | _Optional bootstrap (preferred):_ Personal Rebecca `rk_...` admin Bearer API key.                                                                                                                                                                                                                                                                                                                            |
| `REBECCA_ADMIN_USERNAME` / `PASSWORD` | String    | `admin` / — | _Optional bootstrap (deprecated in Rebecca `v0.3.0`):_ Legacy JWT login credentials.                                                                                                                                                                                                                                                                                                                         |
| `REBECCA_SERVICE_ID`                  | Integer   | `1`         | _Optional bootstrap:_ Default service ID for the initial panel.                                                                                                                                                                                                                                                                                                                                              |

### Build & Version Metadata Overrides (Auto-Populated)

Injected automatically during builds (`scripts/version-info.mjs`) and overridable in git-less pipelines: `APP_VERSION`, `APP_RELEASE_CHANNEL` (`stable`/`dev`/`prerelease`), `APP_GIT_BRANCH`, `APP_GIT_SHA`, `APP_GIT_TAG`, `APP_GIT_COMMITS_AHEAD`, `APP_GIT_DIRTY`, `APP_BUILD_TIME`.

---

## 2. Runtime Settings (`/admin` & Mini App Admin Portal)

Persisted in PostgreSQL `settings` and relational policy tables; updates apply live without restarts.

### General, Access Control & Cleanup (`adm:cfg:gen`, `adm:cfg:fj`)

| Key                                    | Default   | Description                                                                                                                                     |
| :------------------------------------- | :-------- | :---------------------------------------------------------------------------------------------------------------------------------------------- |
| `bot_enabled`                          | `'true'`  | Master switch; `'false'` puts non-admins in maintenance mode (`503 MAINTENANCE_MODE`).                                                          |
| `registration_mode`                    | `'open'`  | New-user onboarding: `'open'`, `'invite_only'` (valid referral required), or `'closed'`.                                                        |
| `forced_join_scope`                    | `'off'`   | Mandatory channel join scope: `'off'`, `'all'`, `'trial_only'`, or `'purchase_and_trial'`.                                                      |
| `forced_join_channels_json`            | `'[]'`    | Required Telegram channels (`id`, `channelId`, `title`, `inviteLink`, `enabled`).                                                               |
| `language_selection_enabled`           | `'true'`  | Allow users to switch between `fa` and `en`.                                                                                                    |
| `default_locale`                       | `'fa'`    | Fallback user locale (`'fa'` or `'en'`).                                                                                                        |
| `require_phone_for_purchase` / `trial` | `'false'` | Require one-time `HMAC-SHA256` phone verification for new paid orders / free trials.                                                            |
| `phone_verify_iran_only`               | `'true'`  | Restrict phone verification to `+98` numbers.                                                                                                   |
| `first_use_nudge_enabled`              | `'true'`  | Send a connection guide 24–72h after purchase if traffic is still `0`.                                                                          |
| `expired_cleanup_enabled`              | `'false'` | Staged cleanup of expired configs (`grace_days='14'`, `warn_days='3,1'`, `enabled_at` floor, `include_limited='false'`, `exclude_vip='false'`). |

### Web Mini App (`adm:cfg:web`)

| Key              | Default   | Description                                                                   |
| :--------------- | :-------- | :---------------------------------------------------------------------------- |
| `webapp_enabled` | `'false'` | Dynamically starts/stops Fastify and toggles Mini App UI buttons.             |
| `webapp_url`     | `''`      | Public HTTPS URL registered in the mesh (with DNS/SSL pre-flight validation). |

### Storefront, Service Rules & Custom Volume (`adm:cfg:svc`, `adm:pkg:*`, `adm:cv`)

| Key                                  | Default                              | Description                                                                                    |
| :----------------------------------- | :----------------------------------- | :--------------------------------------------------------------------------------------------- |
| `packages_json`                      | 4 starter plans                      | Fixed package catalog (`adm:pkg:p:1`).                                                         |
| `package_display_mode`               | `'specs'`                            | Storefront button label format (`'specs'` or `'name'`).                                        |
| `shop_show_out_of_stock`             | `'true'`                             | Show sold-out plans with disabled badge (`'true'`) or hide them (`'false'`).                   |
| `shop_low_stock_threshold`           | `'5'`                                | Remaining units (`1–1000`) triggering low-stock badges & capacity warnings.                    |
| `on_hold_default_enabled`            | `'false'`                            | Provision new plans in Rebecca `on_hold` (start-on-first-use).                                 |
| `renewal_rollover_enabled`           | `'true'`                             | Carry remaining traffic & days into renewed subscriptions.                                     |
| `low_traffic_threshold_gb`           | `'2'`                                | Remaining GB threshold for low-traffic alerts.                                                 |
| `expiry_warning_days`                | `'3'`                                | Days before expiry for near-expiry alerts.                                                     |
| `refund_window_hours`                | `'0'`                                | Unused-config self-refund window in hours (`'0'` = unlimited).                                 |
| `naming_mode` / `naming_prefix`      | `'custom'` / `'rebecca'`             | Panel username strategy and `{prefix}` token.                                                  |
| `custom_naming_template`             | `'{prefix}_{telegram_id}_{counter}'` | Pattern for generated usernames.                                                               |
| `custom_service_name_enabled`        | `'false'`                            | Prompt buyers for a custom English username at checkout.                                       |
| `custom_volume_enabled`              | `'true'`                             | Enable custom GB/day ordering & renewal.                                                       |
| `price_per_gb` / `price_per_day`     | `'5000'` / `'0'`                     | Base custom-volume unit prices (Tomans).                                                       |
| `custom_default_days`                | `'30'`                               | Default custom-volume duration in days.                                                        |
| `custom_min_gb` / `max_gb`           | `'5'` / `'500'`                      | Selectable custom traffic bounds (GB).                                                         |
| `custom_volume_daily_limit`          | `'0'`                                | Daily Tehran-day cap (`0–100000`, `'0'` = unlimited).                                          |
| `volume_pricing_tiers_json`          | `'[]'`                               | Tiered per-GB pricing breakpoints JSON.                                                        |
| `custom_price_overrides_json`        | `'[]'`                               | Exact GB/day price override rules JSON.                                                        |
| `custom_volume_target_json`          | `'{}'`                               | Target `{ panelId, serviceId }` for custom-volume orders.                                      |
| `addon_extra_gb_enabled` / `price`   | `'false'` / `'5000'`                 | Non-resetting extra traffic add-on toggle, per-GB price, and `min`/`max` GB.                   |
| `addon_extra_days_enabled` / `price` | `'false'` / `'2000'`                 | Non-resetting extra validity add-on toggle, per-day price, and `min`/`max` d.                  |
| `next_plans_enabled`                 | `'true'`                             | Master toggle for Rebecca `next_plans` renewal queue (in addition to panel `allow_next_plan`). |
| `currency_price_rounding_step`       | `'1000'`                             | Toman rounding step (`100`, `1000`, `10000`) for fail-closed USDT plans.                       |

### Payments, Automated Gateways & Receipt Security (`adm:cfg:pay`, `adm:bc:*`, `adm:pg:*`)

| Key                                                      | Default                         | Description                                                                                                          |
| :------------------------------------------------------- | :------------------------------ | :------------------------------------------------------------------------------------------------------------------- |
| `bank_cards_json`                                        | `'[]'`                          | Multi-card rotation pool (`id`, `cardNumber`, `cardHolder`, `enabled`, `dailyCapToman`, optional `allowedGroupIds`). |
| `card_payment_min_account_days`                          | `'0'`                           | Minimum account age in days before card-to-card / ForApp payment is allowed (`0` = disabled).                        |
| `card_number` / `card_holder`                            | `'6037997900000000'` / `'Name'` | Primary/fallback card details for manual top-ups.                                                                    |
| `unique_topup_amount_enabled`                            | `'false'`                       | Add collision-free `+1..+999` Toman offset to manual card transfers.                                                 |
| `payment_message_auto_delete_hours`                      | `'0'`                           | Auto-delete Telegram card prompts after `1–48`h (`0` disables).                                                      |
| `topup_min_amount` / `max_amount`                        | `'10000'` / `'10000000'`        | Manual top-up bounds (Tomans).                                                                                       |
| `receipt_duplicate_policy`                               | `'warn'`                        | Duplicate receipt handling (`SHA-256` / `file_unique_id`): `'warn'` or `'block'`.                                    |
| `wallet_transfer_enabled` / `min_amount`                 | `'true'` / `'5000'`             | Enable positive-balance P2P wallet transfers and minimum amount.                                                     |
| `receipt_notify_enabled` / `mode` / `admins`             | `'true'` / `'full'` / `''`      | Admin receipt alerts (`'full'` or `'simple'`, optional admin ID subset).                                             |
| `forapp_enabled`                                         | `'false'`                       | Automated card-to-card matching via `POST /api/webhooks/forapp`.                                                     |
| `forapp_api_key_encrypted`                               | `''`                            | Encrypted `X-API-Key` secret for ForApp webhooks.                                                                    |
| `forapp_order_expiry_minutes`                            | `'20'`                          | Pending ForApp order TTL (`5–120` min).                                                                              |
| `forapp_auto_match_round_amount`                         | `'false'`                       | Opt-in auto-match for unambiguous single-order round-amount deposits.                                                |
| `nowpayments_enabled` / `sandbox`                        | `'false'` / `'false'`           | Automated crypto top-ups via `POST /api/webhooks/nowpayments` + sandbox flag.                                        |
| `nowpayments_api_key_encrypted` / `ipn_secret_encrypted` | `''`                            | Encrypted NOWPayments API key & `HMAC-SHA512` IPN secret.                                                            |
| `nowpayments_rate_mode` / `usd_rate_toman`               | `'manual'` / `'80000'`          | `'manual'` or `'auto'` (Nobitex/Wallex/TGJU) USDT/Toman rate + fallback.                                             |
| `nowpayments_min_amount_toman` / `max`                   | `'100000'` / `'50000000'`       | Crypto top-up bounds (Tomans).                                                                                       |
| `nowpayments_cashback_percent`                           | `'0'`                           | Optional extra cashback (`0–50%`, respects group `allow_cashback`).                                                  |
| `nowpayments_order_expiry_minutes`                       | `'60'`                          | Pending NOWPayments invoice TTL (`10–1440` min).                                                                     |

### User Groups & Fleet Inventory (Relational Tables)

- **`user_groups` (`adm:grp:l`, `/api/admin/groups`):** `discount_percent` (`0–90%`), `apply_discount_to_custom_volume`, `custom_price_per_gb`/`day`, `credit_limit >= 0`, `is_default`, and feature gates (`allow_catalog_discounts`, `allow_promo_codes`, `allow_cashback`, `allow_lucky_wheel`, `allow_custom_service_name`). Ungrouped or expired (`group_expires_at`) users inherit the default group.
- **Inventory Caps (`rebecca_panels`, `rebecca_panel_services`, `package_inventory`):** `enabled`, `max_configs`, `stock_remaining` (`NULL` = unlimited, `0` = sold out), `daily_create_limit`, and `max_purchases_per_user`. Panel/service caps apply strictly to `new_config` and `trial` (never blocking renewals).

### Free Trial, Growth, Support, Report Group & Auto Backups (`adm:trl`, `adm:grw`, `adm:cfg:adm`, `adm:rg:m`)

| Key                                                                | Default                  | Description                                                                                                                                                                                                |
| :----------------------------------------------------------------- | :----------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trial_enabled` / `trial_gb` / `trial_days`                        | `'true'` / `'1'` / `'3'` | One-time free trial toggle, traffic (supports `0.1+` GB), and days.                                                                                                                                        |
| `trial_daily_limit`                                                | `'0'`                    | Daily trial creation cap (`0–100000`, `'0'` = unlimited).                                                                                                                                                  |
| `referral_bonus_toman` / `cashback_percent`                        | `'10000'` / `'5'`        | First-purchase referral bonus (Tomans) and ongoing cashback (`0–100%`).                                                                                                                                    |
| `lucky_wheel_enabled`                                              | `'true'`                 | Enable Lucky Wheel (`min`/`max_amount` `'1000'`/`'50000'`, `base_luck` `'50'`, `decay` `'10'`, `cooldown_hours` `'24'`, `max_spins` `'5'`).                                                                |
| `support_enabled` / `support_destination`                          | `'true'` / `''`          | Toggle support button and set `@username` or `https://t.me/...` target.                                                                                                                                    |
| `backup_enabled` / `backup_interval_hours`                         | `'false'` / `'24'`       | Scheduled PostgreSQL snapshots (`1–720`h) sharing the unified destination (`report_group_chat_id` / legacy `backup_target_chat_id`) and optional `backups` Forum Topic (`backup_include_env`, encryption). |
| `referral_antifraud_enabled`                                       | `'true'`                 | Burst (`burst_max_signups`, `burst_window_minutes`) & Idle (`idle_min_invited`) referral anti-fraud detection.                                                                                             |
| `report_group_enabled` / `report_group_chat_id` / `report_topic_*` | `auto` / `''`            | Live event reporting switch + shared Telegram group/channel destination & optional 6 Forum Topics (`purchases`, `renewals`, `receipts`, `errors`, `backups`, `daily_report`); supports Backup-Only mode.   |
| `daily_report_enabled` / `daily_report_time`                       | `'false'` / `'00:00'`    | Timezone-aware daily business & operations report (`TIMEZONE`, HH:MM 24h format).                                                                                                                          |
| `device_tutorials_enabled` / `device_tutorials_disabled_os`        | `'true'` / `''`          | Master toggle and per-OS CSV disable list (`android,ios,windows,macos`) hiding tutorials fail-closed across Bot & Mini App.                                                                                |
| `device_tutorials_json`                                            | Built-in OS presets      | Customizable Android/iOS/Windows/macOS app connection tutorials synced between Bot & Mini App.                                                                                                             |
