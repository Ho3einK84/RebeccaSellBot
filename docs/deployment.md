# RebeccaSellBot — Deployment & Operations Guide

> **Last synced with version:** `v0.7.3`

This guide covers production installation, single and multi-instance lifecycle management with `rsbot`, SemVer release-channel telemetry, reverse proxy integration (Caddy On-Demand TLS mesh and static proxies), and transactional disaster recovery.

---

## 1. Prerequisites

- **OS:** Ubuntu 22.04 LTS, Ubuntu 24.04 LTS (recommended), or Debian 12+
- **Runtime:** Docker Engine 24+ and Docker Compose v2 (installed automatically by `install.sh` if absent)
- **Resources:** 1 GB RAM minimum (2 GB recommended), 10 GB free disk
- **Network:**
  - **Long Polling (Default):** Zero inbound ports or domains required.
  - **Webhook / Mini App:** Ports `80` and `443` open for HTTPS reverse proxy (Caddy or Nginx).

---

## 2. Installation

### Option A: Guided 1-Command Setup (Recommended)

Run directly via `curl` (interactive prompts automatically attach to `/dev/tty`):

```bash
curl -fsSL https://raw.githubusercontent.com/Ho3einK84/RebeccaSellBot/main/install.sh | sudo bash
```

Or clone and run locally:

```bash
git clone https://github.com/Ho3einK84/RebeccaSellBot.git
cd RebeccaSellBot
./install.sh
```

The installer verifies dependencies, prompts only for essential inputs (`BOT_TOKEN`, `ADMIN_IDS`, `DEFAULT_LOCALE`, and optional `WEBAPP_URL`), auto-generates database credentials and cryptographic secrets (`PANEL_CREDENTIALS_KEY`, `ADMIN_SESSION_SECRET`), provisions the instance under `/opt/RebeccaSellBot/<instance>`, runs Drizzle migrations, and installs `/usr/local/bin/rsbot`.

### Option B: Unattended Provisioning

```bash
cat << 'EOF' > /root/rsbot.env
BOT_TOKEN=123456789:AAExampleTelegramBotTokenHere
ADMIN_IDS=123456789
DEFAULT_LOCALE=fa
BOT_DELIVERY_MODE=polling
EOF
chmod 0600 /root/rsbot.env

curl -fsSL https://raw.githubusercontent.com/Ho3einK84/RebeccaSellBot/main/install.sh \
  | sudo bash -s -- --instance main --env-file /root/rsbot.env --non-interactive --yes
```

#### `install.sh` Options

| Flag                      | Description                                                                          | Default                 |
| :------------------------ | :----------------------------------------------------------------------------------- | :---------------------- |
| `--instance <name>`       | Instance identifier (`[a-z0-9][a-z0-9_-]{0,31}`).                                    | `main`                  |
| `--env-file <path>`       | Pre-populated `KEY=value` environment file.                                          | —                       |
| `--from-backup <path>`    | Bootstrap and restore directly from a `.tar.gz` or `RSBOTENC1` `.tar.gz.enc` bundle. | —                       |
| `--backup-passphrase <p>` | Passphrase used to decrypt an `RSBOTENC1` encrypted archive (or env/TTY prompt).     | —                       |
| `--update`                | Update an existing instance (delegates to `rsbot <instance> update`).                | —                       |
| `--uninstall`             | Uninstall an existing instance and its volumes.                                      | —                       |
| `--repository <url>`      | Git repository URL (HTTPS or SSH).                                                   | Official repo           |
| `--access-method <m>`     | Repository auth mode: `public`, `ssh`, or `pat`.                                     | Auto-detected           |
| `--ssh-key <path>`        | Private SSH deploy key path (when `--access-method ssh`).                            | —                       |
| `--webhook`               | Enable Telegram Webhook delivery mode.                                               | Polling                 |
| `--webhook-url <url>`     | Public HTTPS URL for Telegram webhook updates.                                       | —                       |
| `--webhook-secret <tok>`  | `X-Telegram-Bot-Api-Secret-Token` value.                                             | Auto-generated          |
| `--webhook-port <port>`   | Internal container webhook port.                                                     | `3000`                  |
| `--webhook-host-port <p>` | Host published webhook port for reverse proxy.                                       | Auto-resolved (`3000`+) |
| `--webapp-url <url>`      | Public HTTPS URL for the Telegram Mini App.                                          | —                       |
| `--webapp-port <port>`    | Internal container Fastify port.                                                     | `3002`                  |
| `--webapp-host-port <p>`  | Host published Mini App port.                                                        | Auto-resolved (`3002`+) |
| `--webapp-bind-host <ip>` | Host IP bound by published Mini App port.                                            | `127.0.0.1`             |
| `--admin-session-secret`  | 32+ char secret for Mini App admin JWT cookies.                                      | Auto-generated          |
| `--non-interactive`       | Never prompt; exit non-zero if required inputs are missing.                          | `false`                 |
| `--yes`, `-y`             | Overwrite existing instance `.env` without interactive confirmation.                 | `false`                 |

---

## 3. Lifecycle & Multi-Instance Management (`rsbot`)

All instances under `/opt/RebeccaSellBot/<instance>` are managed through `/usr/local/bin/rsbot`.
When `<instance>` is omitted (e.g. `rsbot update`), `rsbot` automatically targets `main` (or the sole installed instance). Pass `all` as the instance name (e.g. `rsbot all update`) to run a command across every installed instance.

| Command                                               | Action                                                                                                                                                               |
| :---------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rsbot list` (or `rsbot ls`)                          | List all instances, running state, published ports, delivery mode, and WebApp URL.                                                                                   |
| `rsbot [name] up`                                     | Ensure `.env` defaults & mesh resources, bake Git build metadata, build/start containers, and wait for `/readyz`.                                                    |
| `rsbot [name] down`                                   | Stop containers while preserving PostgreSQL volumes and `.env`.                                                                                                      |
| `rsbot [name] restart`                                | Restart instance containers and verify readiness.                                                                                                                    |
| `rsbot [name] status`                                 | Display container states and health status.                                                                                                                          |
| `rsbot [name] verify`                                 | Deep diagnostics: `.env` permissions (`0600`), port collisions, PostgreSQL readiness, internal `/readyz`, and host-side `/api/health` on `WEBAPP_HOST_PORT`.         |
| `rsbot [name] env`                                    | Display sanitized instance configuration, SemVer version & release channel (`main`/`dev`), commit SHA, and ports.                                                    |
| `rsbot [name] logs [-f]`                              | View or follow (`-f`) container logs.                                                                                                                                |
| `rsbot [name] update`                                 | Fetch tags, pull latest Git commits, self-reexec updated `rsbot`, rebuild image, auto-upgrade PostgreSQL major version if needed, migrate SQL, and verify `/readyz`. |
| `rsbot [name] backup`                                 | Create a compressed `0600` `.tar.gz` (or `RSBOTENC1` `.tar.gz.enc` when `BACKUP_ENCRYPTION_PASSPHRASE` is set) bundle in `/opt/RebeccaSellBot/backups/<name>/`.      |
| `rsbot [name] backups`                                | List available `.tar.gz`, `.tar.gz.enc` (`RSBOTENC1`), and `.dump` archives with timestamps, git commits, and sizes.                                                 |
| `rsbot [name] prune-backups [N]`                      | Retain the newest `N` backups (`.tar.gz`, `.tar.gz.enc`, `.dump`; default: `14`) and remove older archives.                                                          |
| `rsbot [name] restore <file> [-y] [--passphrase <p>]` | Validate, decrypt (`RSBOTENC1`), and restore a `.tar.gz` / `.tar.gz.enc` bundle (or legacy `.dump`) with automatic pre-restore rollback protection.                  |
| `rsbot [name] uninstall`                              | Permanently remove the instance directory, containers, and database volume.                                                                                          |
| `rsbot all <cmd>`                                     | Run `status`, `verify`, `update`, `backup`, `restart`, `up`, `down`, or `env` across all installed instances.                                                        |

### Release Channels & Health Telemetry

During `rsbot up` and `rsbot update`, Git build metadata (`APP_GIT_BRANCH`, `APP_GIT_SHA`, `APP_GIT_TAG`, `APP_GIT_COMMITS_AHEAD`) is baked into `dist/build-info.json` and Vite (`__APP_VERSION_INFO__`):

- **`main` (`stable` channel):** Displays clean SemVer (`v0.5.2`, `fullVersion: "v0.5.2+<sha>"`).
- **`dev` (`dev` channel):** Displays commits ahead of the latest release tag (`v0.5.2-dev.N`, `fullVersion: "v0.5.2-dev.N+<sha>"`).
- **Health & Prometheus Probes:** Internal container probes serve `GET http://127.0.0.1:3001/readyz` and Prometheus exposition at `GET http://127.0.0.1:3001/metrics` (also exposed loopback/mesh-only on Fastify `:3002/metrics`, blocked externally in Caddy, with `scope="api"|"probe"|"static"` separating Caddy health/check probes from API requests). Fastify also mounts `POST /api/rebecca-webhook` for panel webhooks behind Caddy in polling mode. The public WebApp readiness probe `GET /api/health` caches DB pings for 5s and returns `200 { status: "ok", database: "ok", ... }` or `503 { status: "degraded", database: "unavailable", ... }`.

---

## 4. Reverse Proxy & Multi-Instance Mesh

### Automated Caddy Mesh (HA Failover & On-Demand TLS)

RebeccaSellBot includes a zero-touch domain mesh for single or multi-instance Mini App deployments with zero single point of failure:

1. Each instance writes its domain registration JSON into the shared Docker volume `rsbot_registry` (`/app/data/registry/`).
2. Caddy queries `/api/caddy-check?domain=<domain>` before issuing certificates (`RSBOT_CADDY_CHECK_URL`) and blocks public access to `/api/caddy-check*` and `/metrics*`.
3. Incoming HTTPS traffic is routed across health-checked upstreams (`RSBOT_CADDY_UPSTREAMS`, or direct per-domain blocks in `deploy/caddy/Caddyfile.multi-instance.example`) so taking down any single instance never interrupts peer instances.

```bash
cp /opt/RebeccaSellBot/main/deploy/caddy/Caddyfile /etc/caddy/Caddyfile
systemctl reload caddy
```

### Static Reverse Proxy (Manual Alternative)

If you prefer static host-port routing without mesh proxying:

```caddy
# Mini App & Automated Payment Webhooks (WEBAPP_HOST_PORT=3002)
# Serves the Mini App, /api/webhooks/forapp, and /api/webhooks/nowpayments
app.example.com {
    reverse_proxy 127.0.0.1:3002
    encode zstd gzip
}

# Optional Telegram Webhook (WEBHOOK_HOST_PORT=3000)
bot.example.com {
    reverse_proxy 127.0.0.1:3000
    encode zstd gzip
}
```

---

## 5. Backup & Disaster Recovery

### Backup Bundle Layout (`.tar.gz` or encrypted `.tar.gz.enc`, mode `0600`)

Every archive created by `rsbot backup` (or the automated in-bot backup job, which passes DB passwords via `PGPASSWORD` env and supports optional `AES-256-GCM` encryption via `BACKUP_ENCRYPTION_PASSPHRASE`) contains:

- `database.dump` — PostgreSQL custom-format dump (`pg_dump -Fc --no-owner --no-privileges`)
- `.env` — Instance environment configuration (when `backup_include_env = true`)
- `docker-compose.yml` — Instance Compose definition
- `manifest.txt` — Format version (`format_version=1`), instance name, UTC timestamp, and Git commit SHA

### Transactional Restore Flow

Running `rsbot [instance] restore <bundle.tar.gz|bundle.tar.gz.enc> -y [--passphrase <secret>]`:

1. **Encrypted Archive Detection (`RSBOTENC1`):** Detects the 9-byte `RSBOTENC1` header automatically, resolves the passphrase (`--passphrase`, `BACKUP_ENCRYPTION_PASSPHRASE` env, `.env`, or interactive TTY prompt), and decrypts (`scrypt` + `AES-256-GCM`) into a `0600` trap-cleaned temporary workspace without passing secrets on command-line argv.
2. **Archive Security Check:** Rejects archives containing symlinks, hard-links, special device nodes, absolute paths, or `..` traversal, and verifies `manifest.txt` + `database.dump`.
3. **Pre-Restore Safety Snapshot:** Automatically creates a `pre_restore_<instance>_<timestamp>.tar.gz` bundle before modifying any state.
4. **Single-Transaction Restore:** Restores `database.dump` inside a single PostgreSQL transaction (with automatic GUC compatibility fallback across PG versions), applies pending Drizzle migrations, and verifies `/readyz`.
5. **Automatic Rollback:** If migration or health verification fails, the pre-restore snapshot is automatically restored.

### Automatic PostgreSQL Major-Version Upgrades (`v16/17/18 -> v19`)

When `rsbot update` or `rsbot up` detects an existing `pgdata` volume initialized by an older PostgreSQL major release (e.g., PostgreSQL 16 at `/var/lib/postgresql/data`) while `docker-compose.yml` targets **PostgreSQL 19** (`postgres:19-alpine`, `/var/lib/postgresql/19/docker`):

1. **Write Freeze & Safety Snapshot:** Stops the `bot` container, exports a validated custom-format dump (`pg_dump -Fc`) from the existing PostgreSQL major version, and saves a permanent safety backup bundle (`pre_pg<old>_to_<new>_<instance>_<ts>.tar.gz[.enc]`) under `/opt/RebeccaSellBot/backups/<instance>/`.
2. **Atomic Volume Stash & Re-Init:** Stashes legacy cluster files inside the volume, initializes a fresh PostgreSQL 19 cluster, restores the dump inside a single transaction, runs `VACUUM ANALYZE`, and verifies public table and Drizzle migration counts.
3. **Fail-Closed Rollback:** Refuses automatic downgrades (`old > target`) and automatically restores the stashed cluster layout if initialization, restore, or verification fails.
