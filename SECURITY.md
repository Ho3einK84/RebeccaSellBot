# Security Policy

> **Last synced with version:** `v1.0.0-rc.1`

## Reporting a Vulnerability

Do not open public issues with suspected vulnerabilities, credentials, subscription URLs, or database dumps. Use **GitHub Private Vulnerability Reporting** with the affected version/commit, impact, and redacted reproduction steps.

---

## Cryptographic & Privacy Safeguards

- **At-Rest Vault (`AES-256-GCM`) & Streaming Encrypted Backups (`RSBOTENC1`):** Panel API keys/passwords, ForApp & NOWPayments secrets, fallback WebApp session secrets, and backup passphrases are encrypted via `CredentialCipher` (random 12-byte IVs, key derived from `PANEL_CREDENTIALS_KEY`). Backups pass DB credentials via `PGPASSWORD` env only and use non-blocking async `scrypt` + streaming `AES-256-GCM` encryption (`.tar.gz.enc`).
- **SSRF & Rebecca API `v0.3.0` Hygiene:** Panel URLs require public HTTPS and reject loopback, RFC1918, CGNAT, metadata, private IPv6, and `.local`/`.internal` hosts (`ALLOW_LOCAL_REBECCA_API=true` is a `.env`-only exception strictly for `127.0.0.1`/`localhost`/`[::1]` env bootstrap). Personal `rk_...` Bearer keys are preferred over password/JWT auth; remote operations target numeric `remote_user_id` (`/api/users/by-id/:id`) with fail-closed `409` incarnation checks, sanitized error messages, and stripped `/api/nodes` certificates.
- **Zero-Secret Conversation Replay:** Panel credentials are captured outside `@grammyjs/conversations` replay state, encrypted immediately, and the plaintext Telegram message is deleted.
- **Privacy-First Phone Gate & SMS Filtering:** Verified phone numbers are never stored or logged—only an `HMAC-SHA256` digest keyed from `BOT_TOKEN` (`users.phone_hash`) with strict `contact.user_id === ctx.from.id` checks. Non-deposit, non-rial, and unrelated ForApp bank SMS payloads (with no matching active pending order) are rejected before any DB write.
- **Receipt Deduplication & Zero-Disk Uploads:** Receipts are fingerprinted via `file_unique_id` + content `SHA-256`, linked to `payment_order_id` under `FOR UPDATE` locks to prevent double-crediting, and support atomic voiding (`topup_void`). WebApp uploads validate magic bytes (`JPEG`/`PNG`/`WEBP`/`PDF`, `≤ 5 MiB`) and stream straight to Telegram without disk writes.
- **Mini App Auth, CSRF, Sealed `/open` & Access Guards:** `initData` (≤ 8 KiB / 32 keys) is `HMAC-SHA256` verified before minting HTTP-only `SameSite=None; Secure; Partitioned` `HS256` cookies scoped to the app's base path. State-changing cookie routes require `X-Requested-With: RebeccaWebApp` + valid `Origin`/`Referer`. `GET /open` requires HKDF-derived `AES-256-GCM` sealed tokens (no raw `?url=`) with per-request nonce CSP and `Referrer-Policy: no-referrer`. Centralized subpath-aware `userGuard` enforces ban, maintenance, registration mode, and forced channel join; P2P transfers require exact recipient match and positive real balance; bootstrap owner admins cannot be removed by other admins.
- **Constant-Time Webhooks & Defense-in-Depth HTTP Headers:** Telegram (`X-Telegram-Bot-Api-Secret-Token`), Rebecca (`x-webhook-secret`), ForApp (`X-API-Key`), and NOWPayments (`HMAC-SHA512` `x-nowpayments-sig`) webhooks use constant-time verification with strict path/size/rate limits. Fastify directly enforces Telegram-compatible `Content-Security-Policy` (`frame-ancestors`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`, conditional HTTPS `Strict-Transport-Security`, and `Cache-Control: no-store` on all `/api/*` responses alongside `deploy/caddy/Caddyfile`.

---

## Database & Operational Integrity

- **Payment & Referral Anti-Fraud:** Card-to-card / ForApp eligibility enforces `card_payment_min_account_days` and per-user `allow`/`block` policies atomically under `FOR UPDATE` locks (blocking card display and SMS auto-crediting without banning the user from crypto or the bot). Referral anti-fraud detects Burst and Idle abuse patterns, holds suspicious rewards, and requires admin resolution.
- **Safe-Integer Bounds & Deadlock-Free Locks:** PostgreSQL check constraints enforce 64-bit safe integers, `reserved_balance >= 0`, `credit_limit >= 0`, single default group uniqueness, and valid state transitions (`drizzle/0000_initial_schema.sql`, `drizzle/0001_v095_upgrade.sql`, `drizzle/0002_v100_hardening.sql`). Purchasing power is enforced under `FOR UPDATE` locks; fleet/package inventory locks use `FOR NO KEY UPDATE`; background workers use row-based `job_leases` without pinning pool connections.
- **Sanitized Public Telemetry & Hygiene:** Public endpoints (`/api/health`, `/api/auth/bot-info`) omit Git SHAs, build timestamps, and dirty flags. Keep `.env` (`chmod 0600`), backups, and subscription URLs (`sub_url`) strictly confidential.
