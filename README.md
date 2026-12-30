# ✦ RebeccaSellBot

<p align="center">
  <strong>Multi-panel Telegram commerce and Mini App platform for Rebecca Panel.</strong>
  <br />
  Automate VPN sales, VIP groups, automated top-ups, renewals, wallet accounting, and multi-panel fleets via Telegram and Mini App.
</p>

<p align="center">
  <a href="https://github.com/Ho3einK84/RebeccaSellBot/releases"><img src="https://img.shields.io/github/v/release/Ho3einK84/RebeccaSellBot?style=flat-square&color=7c3aed" alt="Latest Release" /></a>
  <a href="https://github.com/Ho3einK84/RebeccaSellBot/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Ho3einK84/RebeccaSellBot/ci.yml?branch=main&label=CI&style=flat-square" alt="CI Status" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Ho3einK84/RebeccaSellBot?style=flat-square&color=0ea5e9" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-22%2B%20LTS-339933?style=flat-square" alt="Node.js 22+ LTS" />
  <img src="https://img.shields.io/badge/postgres-19-336791?style=flat-square" alt="PostgreSQL 19" />
  <img src="https://img.shields.io/badge/telegram-grammY-0088cc?style=flat-square" alt="grammY" />
  <img src="https://img.shields.io/badge/webapp-Fastify%205%20%2B%20React%2019-111827?style=flat-square" alt="Fastify 5 + React 19" />
</p>

> [!NOTE]
> **Built with Vibe Coding:** Engineered through AI-assisted workflows and backed by strict TypeScript checks, architectural guards, and automated tests.

> [!IMPORTANT]
> **Zero Panel DB Touch:** Communicates with Rebecca panels exclusively via their official HTTPS REST APIs—never directly with panel databases.

---

## Key Features

- **Storefront & VIP Pricing:** Fixed plans (with first-purchase price, separate purchase/renewal visibility, hourly plans, checkout notes, and optional fail-closed USDT pricing), non-resetting Extra GB / Extra Days add-ons, custom GB/day orders, VIP user groups with custom rates & credit limits, timed flash sales, purchase gifts & early-renewal incentives, stock/per-user caps, free trials, and Lucky Wheel.
- **Multi-Panel & Lifecycle:** Multiple Rebecca panels (`AES-256-GCM` vault, `rk_...` API keys), per-package IP/speed/reset-cycle limits, native `next_plans` queuing & activation, `on_hold`, quota/time rollover, auto-renewal, P2P transfers, self-refunds, personal labels, structured OS connection tutorials, and SmartConnect deep links.
- **Payments, Ops & Anti-Fraud:** Automated ForApp card-to-card matching, NOWPayments crypto invoices, group-scoped VIP card rotation, card payment age & allow/block controls, referral Burst/Idle anti-fraud, `SHA-256` receipt deduplication, atomic voiding, Telegram Report Group Forum Topics + automated daily report, and optional `HMAC-SHA256` phone verification.
- **Telegram Bot + Mini App Parity:** Ephemeral clean-chat bot (`grammY`) and unified User/Admin Mini App (`Fastify 5` + `React 19`), bilingual `fa`/`en`, supporting Polling, Webhook, and single-port Rebecca External Apps modes.
- **Financial Integrity:** 64-bit integer accounting and a 3-phase purchase/inventory saga (`FOR UPDATE` + `FOR NO KEY UPDATE`) with automatic crash reconciliation.

---

## Quick Start

### 1-Command Install (Ubuntu 22.04/24.04 or Debian 12+)

```bash
curl -fsSL https://raw.githubusercontent.com/Ho3einK84/RebeccaSellBot/main/install.sh | sudo bash
```

Installs Docker (if needed), prompts for **Bot Token** and **Admin ID(s)**, provisions PostgreSQL 19 + cryptographic secrets, runs migrations, and installs `/usr/local/bin/rsbot`. Then open `/admin` → **Panels** in Telegram to connect your Rebecca panel(s).

### Unattended Install & Backup Migration

```bash
# Unattended install from an env file
curl -fsSL https://raw.githubusercontent.com/Ho3einK84/RebeccaSellBot/main/install.sh \
  | sudo bash -s -- --instance main --env-file /root/rsbot.env --non-interactive --yes

# Migrate from a backup archive (.tar.gz or RSBOTENC1 .tar.gz.enc)
rsbot backup
curl -fsSL https://raw.githubusercontent.com/Ho3einK84/RebeccaSellBot/main/install.sh \
  | sudo bash -s -- --from-backup /root/backup_main_YYYYMMDD_HHMMSS.tar.gz --non-interactive --yes
```

---

## CLI (`rsbot`)

Targets `main` (or the sole instance) by default; pass `<instance>` or `all` for multi-instance hosts:

```bash
rsbot status              # Container state & health
rsbot verify              # Permissions, ports, DB, /readyz, and /api/health audit
rsbot logs -f             # Live container logs
rsbot update              # Pull, rebuild, migrate, and restart
rsbot backup              # Create 0600 backup archive (.tar.gz or .tar.gz.enc)
rsbot restore <file>      # Transactional restore with automatic rollback snapshot
rsbot list                # List installed instances and ports
rsbot all update          # Update every instance sequentially
```

---

## Essential Environment (`.env`)

| Variable                | Description                                         | Default          |
| :---------------------- | :-------------------------------------------------- | :--------------- |
| `BOT_TOKEN`             | Telegram Bot API token from `@BotFather`.           | _Required_       |
| `ADMIN_IDS`             | Comma-separated initial admin Telegram user IDs.    | _Required_       |
| `DATABASE_URL`          | PostgreSQL connection URI.                          | Auto-provisioned |
| `PANEL_CREDENTIALS_KEY` | 32–512 char key for `AES-256-GCM` credential vault. | Auto-generated   |
| `ADMIN_SESSION_SECRET`  | 32+ char secret for Mini App JWT session cookies.   | Auto-generated   |
| `DEFAULT_LOCALE`        | Default language for new users (`fa` or `en`).      | `fa`             |
| `BOT_DELIVERY_MODE`     | Update transport (`polling` or `webhook`).          | `polling`        |
| `WEBAPP_URL`            | Public HTTPS URL enabling the Telegram Mini App.    | —                |

---

## Development

```bash
npm ci && cp .env.example .env
npm run dev          # Local watcher
npm run verify       # Full gate: architecture, typecheck, lint, format, tests, build
npm run verify:fast  # Cached static checks + changed tests
```

---

## Documentation

> **Last synced with version:** `v1.0.0-rc.1`

| Document                                                     | Scope                                                                       |
| :----------------------------------------------------------- | :-------------------------------------------------------------------------- |
| 🏛️ **[System Architecture](docs/architecture.md)**           | Layered design, 3-phase saga, 42-table schema, and 14 background workers.   |
| 💬 **[Telegram & UI Layer](docs/telegram-architecture.md)**  | Ephemeral UI engine, stateless `adm:*` admin router, and callback guards.   |
| 📱 **[Mini App Architecture](docs/webapp-architecture.md)**  | Fastify 5 + React 19 portal, subpath build, API routes, and chat sync.      |
| ⚙️ **[Configuration Reference](docs/configuration.md)**      | Complete `.env` specification and runtime `/admin` database settings.       |
| 🚀 **[Deployment & Operations](docs/deployment.md)**         | Installer flags, `rsbot` CLI, Caddy On-Demand TLS mesh, and backup/restore. |
| 🧩 **[Rebecca External Apps](docs/rebecca-external-app.md)** | Single-port External Apps runtime contract, runtime ZIP, and signing.       |
| 📋 **[Changelog](CHANGELOG.md)**                             | Release history following Keep a Changelog.                                 |
| 🤝 **[Contributing](CONTRIBUTING.md)**                       | Branching workflow, Conventional Commits, and verification checklist.       |
| 🔐 **[Security Policy](SECURITY.md)**                        | Vulnerability reporting, encryption, webhook auth, and DB integrity.        |

---

## License

Released under the [MIT License](LICENSE).
