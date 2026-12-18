# Rebecca External Apps Integration Contract (`RebeccaSellBot`)

> **Last synced with version:** `v0.8.0`

Runtime contract for hosting **RebeccaSellBot** (`v0.7.5+`) under **Rebecca Panel's External Apps** engine (`EXTERNAL_APP_MODE=rebecca`).

---

## 1. Runtime Architecture & Guarantees

Under `EXTERNAL_APP_MODE=rebecca`, RebeccaSellBot runs as a single-port, subpath-aware, webhook-only **Fastify 5 + Node.js (`>=22`)** service inside Rebecca's `systemd` sandbox (`ProtectSystem=strict`):

```text
HTTPS :443  https://<panel-domain>/bot<12hex>/...
  └─ Rebecca Gateway Reverse Proxy → HTTP 127.0.0.1:<PORT> (single Fastify server)
       ├─ GET  /health, /healthz, /ready, /readyz, /metrics  (loopback probes)
       ├─ GET  /bot<12hex>                  → 301 /bot<12hex>/ (preserves query)
       ├─ GET  /bot<12hex>/ & /assets/*     → Vite relative SPA + <meta name="rsbot-base-path">
       ├─ POST /bot<12hex>/webhook          → grammY Telegram webhook (secret token)
       ├─ POST /bot<12hex>/api/rebecca-webhook
       ├─ POST /bot<12hex>/api/webhooks/{forapp,nowpayments}
       ├─ GET  /bot<12hex>/open             → Sealed SmartConnect redirect
       └─ *    /bot<12hex>/api/*            → Mini App User & Admin REST APIs
```

- **Single-Port Multiplexing (`UNIFIED_HTTP_SERVER=true`):** Binds only `HOST:PORT` (e.g., `127.0.0.1:29123`); separate health/webhook ports are not opened.
- **Webhook-Only:** `BOT_DELIVERY_MODE` defaults to `webhook` and rejects `polling` on boot.
- **Auto-Derived Paths:** `APP_BASE_PATH` is derived from `WEBAPP_URL` (`""` at root or `/bot<12hex>`), and `WEBHOOK_URL` defaults to `${WEBAPP_URL}${WEBHOOK_PATH}`. Set `WEBHOOK_AUTO_REGISTER=false` if Rebecca calls `setWebhook` itself.
- **Subpath-Agnostic Bundle, Guards & Cookie Isolation:** One pre-built `dist/webapp` (`base: './'`) works at `/` or any subpath without rebuilding; Fastify serves Brotli/Gzip-compressed assets (`@fastify/compress`), injects `<meta name="rsbot-base-path">` once at boot, normalizes subpath routes inside `userGuard` (including `/api/user/forced-join/check`), and scopes session cookies to `Path=${basePath}/`.
- **Sandbox-Safe (`ProtectSystem=strict`):** Disables Caddy mesh registration/proxying, never writes `/app/data/registry`, and streams receipt uploads directly to Telegram (zero local disk writes).
- **Fast Cold Boot (< 20s readiness):** `initDatabase` + `autoMigrate` → `setupBot` + `initializeBot` → bind `127.0.0.1:PORT` → `registerWebhook` (if enabled) → `markHealthReady()`.

---

## 2. Minimal `.env` Contract

Rebecca's `systemd` unit injects `HOST=127.0.0.1` and `PORT=<assigned>`. The app `.env` only requires 10 lines:

```dotenv
NODE_ENV=production
EXTERNAL_APP_MODE=rebecca
BOT_TOKEN=123456789:AAExampleTelegramBotTokenHere
ADMIN_IDS=123456789
DATABASE_URL=postgres://rsbot_app:generated_secret@127.0.0.1:5432/rsbot_app
WEBAPP_URL=https://panel.example.com/bot1a2b3c4d5e6f
WEBHOOK_SECRET_TOKEN=<64-char-alphanumeric-random>
PANEL_CREDENTIALS_KEY=<64-char-hex-random>
REBECCA_API_URL=https://panel.example.com
REBECCA_API_KEY=rk_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

### Optional Overrides

| Variable                  | Default           | Purpose                                                                          |
| :------------------------ | :---------------- | :------------------------------------------------------------------------------- |
| `ADMIN_SESSION_SECRET`    | Auto-persisted    | Optional `32+` char JWT secret (auto-generated and stored encrypted if omitted). |
| `APP_BASE_PATH`           | From `WEBAPP_URL` | Explicit subpath override (`/bot<12hex>` or empty for root `/`).                 |
| `WEBHOOK_URL`             | Auto-derived      | Override for Telegram webhook URL (`${WEBAPP_URL}${WEBHOOK_PATH}`).              |
| `WEBHOOK_PATH`            | `/webhook`        | Webhook route suffix mounted under `APP_BASE_PATH`.                              |
| `WEBHOOK_AUTO_REGISTER`   | `true`            | Set `false` if Rebecca handles Telegram `setWebhook` externally.                 |
| `REBECCA_WEBHOOK_SECRET`  | —                 | Shared secret for Rebecca → Bot push events (`/api/rebecca-webhook`).            |
| `ALLOW_LOCAL_REBECCA_API` | `false`           | Set `true` only when `REBECCA_API_URL` uses local loopback on the same host.     |
| `DEFAULT_LOCALE`          | `fa`              | Initial language (`fa` or `en`).                                                 |

---

## 3. Release Artifacts & Host Install Sequence

GitHub Releases (`v0.7.5+`) publish pre-built runtime assets via `npm run package:runtime` so low-RAM (1 GB) VPS hosts install in seconds without `vite`, `esbuild`, or `tsc`:

- **`rebeccasellbot-<version>.zip`** — Pre-built `dist/`, `dist/webapp/`, `drizzle/`, runtime-only `package.json` & `package-lock.json`, `LICENSE`, `README.md`, `.env.example` (`< 32 MiB`, typically `< 2 MiB`).
- **`manifest.json`** — Version, filename, byte size, `sha256`, `node_minimum` (`"22"`), `postgres_minimum` (`"15"`).
- **`manifest.json.sig`** _(optional)_ — Base64 Ed25519 signature over raw `manifest.json` bytes (produced when `RELEASE_SIGNING_PRIVATE_KEY` is configured).

```json
{
  "version": "0.7.5",
  "file": "rebeccasellbot-0.7.5.zip",
  "size": 1234567,
  "sha256": "<lowercase-64-hex-sha256>",
  "node_minimum": "22",
  "postgres_minimum": "15"
}
```

### Install / Upgrade Steps (Host)

1. Download `manifest.json` (and `manifest.json.sig` when signature verification is enabled) from `https://github.com/Ho3einK84/RebeccaSellBot/releases/latest/download/` and verify the Ed25519 signature against the pinned public key.
2. Download `manifest.file`, verify `size <= 32 MiB` and `sha256`, and extract with zip-slip validation.
3. Run `npm ci --omit=dev --no-audit --no-fund`.
4. Run `npm run db:migrate`.
5. Launch via `externalAppNodeUnit` (`ExecStart=<node-bin>/npm run start`, `EnvironmentFile=-<root>/.env`, `HOST=127.0.0.1`, `PORT=<assigned>`), wait for TCP readiness within 20s, and verify `GET http://127.0.0.1:<PORT>/readyz` (`200`).

<!-- TEMPORARY_REBECCA_PR_PLAN:START -->

---

## 4. Planned Upstream PR (`rebeccapanel/Rebecca`) — Deferred Until Post-`v0.8.0`

> [!IMPORTANT]
> **Status:** Not started yet — deferred until **after `RebeccaSellBot v0.8.0` is released**.
>
> **Auto-Cleanup Rule (AI Agents & Maintainers):** Immediately after the upstream PR to `rebeccapanel/Rebecca` is implemented/submitted, **automatically delete this entire `TEMPORARY_REBECCA_PR_PLAN` block (from its opening `START` HTML comment through its closing `END` HTML comment, inclusive)** from `docs/rebecca-external-app.md` so only the permanent runtime contract (Sections 1–3) remains, then run `npm run verify`.

### Pre-PR Steps (in `RebeccaSellBot`)

1. Generate an Ed25519 keypair, store the private key in GitHub Actions secret `RELEASE_SIGNING_PRIVATE_KEY`, and save the Base64 public key to pin in `rebeccasellbot.go`.
2. Release **`RebeccaSellBot v0.8.0`** so GitHub Releases publishes `rebeccasellbot-0.8.0.zip`, `manifest.json`, and `manifest.json.sig`.
3. Verify the published archive's `sha256` and `manifest.json.sig` signature before opening the Rebecca PR.

### Required Changes in `rebeccapanel/Rebecca`

1. **PostgreSQL Host Helper — `scripts/rebecca/rebecca-binary.sh` & `internal/app/externalapps/system.go`:**
   - Add `prepare_external_app_postgres_hosting()` plus the `prepare-external-app-postgres-hosting)` CLI case alongside `prepare-external-app-node-hosting` to ensure PostgreSQL `>= 15` is installed/running and provision an isolated role + database (`DATABASE_URL`) per instance.
   - Add a `prepareExternalAppPostgresHost(ctx)` wrapper in `internal/app/externalapps/system.go`.
2. **Installer & Template Registration — `internal/app/externalapps/rebeccasellbot.go` & `manager.go`:**
   - Follow `amobot.go`'s signed-release pattern, fetching **`manifest.json` + `manifest.json.sig`** (note: not AmoBot's `release.json`) from `https://github.com/Ho3einK84/RebeccaSellBot/releases/latest/download/` and verifying Ed25519 signature, `<= 32 MiB`, `sha256`, and zip-slip safe extraction.
   - Provision PostgreSQL (independent of whether Rebecca itself runs SQLite or MySQL — do not gate behind MySQL-only `mirzaSupported`), write the 10-line `.env` from Section 2 (`EXTERNAL_APP_MODE=rebecca`, generated `WEBHOOK_SECRET_TOKEN` & `PANEL_CREDENTIALS_KEY`, `DATABASE_URL`, `WEBAPP_URL`, `REBECCA_API_URL`, `REBECCA_API_KEY`).
   - Run `npm ci --omit=dev --no-audit --no-fund` and `runExternalAppNodeCommand(..., "run", "db:migrate")`, then write `externalAppNodeUnit(record)`, call `startExternalAppNode`, and verify `GET /readyz` (`200`).
   - Wire `RebeccaSellBotTemplate = "rebeccasellbot"` into `internal/app/externalapps/manager.go` (`templates` API list, install switch, `isHostedBot`, enable/disable/delete/backup lifecycle) and add unit tests mirroring `amobot_test.go`.
3. **Mini App Framing Headers — `internal/app/api/external_apps_host.go`:**
   - Inside `serveExternalApp` for `record.Runtime == "node"` when `record.Template == externalapps.RebeccaSellBotTemplate`, delete `X-Frame-Options` and set `Content-Security-Policy: frame-ancestors 'self' https://web.telegram.org https://*.telegram.org;` before `proxy.ServeHTTP(w, r)` (mirroring `serveAmoBot`).
4. **Dashboard Template Card — `dashboard/src/pages/ExternalAppsPage.tsx`:**
   - Register the `RebeccaSellBot` template card (inputs: Bot Token, Admin Telegram IDs, optional Rebecca API key and default locale).

### Post-PR Verification & Mandatory Auto-Cleanup

- [ ] End-to-end test on a Rebecca test node: fresh install, upgrade, Mini App under `/bot<12hex>/`, Telegram webhook delivery, and `/readyz` health probe.
- [ ] **Auto-cleanup (mandatory):** Delete this entire `TEMPORARY_REBECCA_PR_PLAN` block (opening `START` comment through closing `END` comment, inclusive) from `docs/rebecca-external-app.md` and run `npm run verify`.

<!-- TEMPORARY_REBECCA_PR_PLAN:END -->
