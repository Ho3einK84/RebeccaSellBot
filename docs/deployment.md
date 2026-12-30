# RebeccaSellBot — Deployment & Operations Guide

> **Last synced with version:** `v1.0.0-rc.2`

Production setup, single/multi-instance lifecycle management via `rsbot`, reverse proxy integration, and disaster recovery.

---

## 1. Prerequisites

- **OS:** Ubuntu 22.04/24.04 LTS or Debian 12+
- **Runtime:** Docker Engine 24+ & Compose v2 (auto-installed by `install.sh` if missing)
- **Resources:** 1 GB RAM min (2 GB recommended), 10 GB disk
- **Network:** Long Polling needs zero open ports; Webhook / Mini App requires ports `80`/`443` behind Caddy or Nginx.

---

## 2. Installation

### Guided 1-Command Setup (Recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/Ho3einK84/RebeccaSellBot/main/install.sh | sudo bash
```

Prompts for `BOT_TOKEN`, `ADMIN_IDS`, `DEFAULT_LOCALE`, and optional `WEBAPP_URL`, generates DB/encryption secrets, deploys to `/opt/RebeccaSellBot/<instance>`, runs Drizzle migrations, and installs `/usr/local/bin/rsbot`.

### Unattended Provisioning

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

### `install.sh` Flags

| Flag                                          | Description                                                            | Default       |
| :-------------------------------------------- | :--------------------------------------------------------------------- | :------------ |
| `--instance <name>`                           | Instance ID (`[a-z0-9][a-z0-9_-]{0,31}`).                              | `main`        |
| `--env-file <path>`                           | Pre-populated `.env` file.                                             | —             |
| `--from-backup <path>`                        | Bootstrap directly from `.tar.gz` or `RSBOTENC1` `.tar.gz.enc`.        | —             |
| `--backup-passphrase <p>`                     | Passphrase to decrypt `RSBOTENC1` archive (or env/TTY prompt).         | —             |
| `--update` / `--uninstall`                    | Update or permanently remove an existing instance.                     | —             |
| `--repository <url>`                          | Custom Git repo URL (`--access-method public\|ssh\|pat`, `--ssh-key`). | Official repo |
| `--webhook`                                   | Enable Webhook delivery (`--webhook-url`, `--webhook-secret`).         | Polling       |
| `--webhook-port` / `-host-port`               | Container (`3000`) and host-published webhook ports.                   | `3000` / auto |
| `--webapp-url <url>`                          | Public HTTPS URL for Mini App (`--admin-session-secret`).              | —             |
| `--webapp-port` / `-host-port` / `-bind-host` | Container (`3002`), host port, and bind IP (`127.0.0.1`).              | `3002` / auto |
| `--non-interactive`, `-y`                     | Non-interactive mode / auto-confirm overwriting existing `.env`.       | `false`       |

---

## 3. Lifecycle & Multi-Instance CLI (`rsbot`)

Manages `/opt/RebeccaSellBot/<instance>`. Omit `[name]` to target `main` (or the sole instance), or use `all` for fleet-wide actions:

| Command                                                    | Action                                                                                                                |
| :--------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------- |
| `rsbot list` (`ls`)                                        | List instances, status, ports, delivery mode, and WebApp URL.                                                         |
| `rsbot [name] up` / `down` / `restart` / `status`          | Start (with Git build metadata & `/readyz` wait), stop (keeping volumes), restart, or inspect.                        |
| `rsbot [name] verify`                                      | Audit `.env` (`0600`), port conflicts, PostgreSQL, `/readyz`, and host-side `/api/health`.                            |
| `rsbot [name] env` / `logs [-f]`                           | Print sanitized config/version/ports or stream container logs.                                                        |
| `rsbot [name] update`                                      | Git pull, self-reexec `rsbot`, rebuild, auto-upgrade PG major if needed, migrate, verify.                             |
| `rsbot [name] backup` / `backups` / `prune-backups [N]`    | Create `0600` `.tar.gz` (or `.tar.gz.enc`), list archives, or prune keeping newest `N` (`14`).                        |
| `rsbot [name] restore <file> [-y] [--passphrase-file <p>]` | Decrypt (`RSBOTENC1`), validate, snapshot current state, restore in 1 tx, rollback on failure.                        |
| `rsbot [name] uninstall`                                   | Permanently delete instance directory, containers, and DB volume.                                                     |
| `rsbot all <cmd>`                                          | Run `status`, `verify`, `update`, `backup`, `backups`, `prune-backups`, `restart`, `up`, `down`, or `env` fleet-wide. |

### Release Channels & Health Probes

- **`main` (`stable`)** renders clean SemVer (`v1.0.0`); **`dev`** includes commits ahead (`v1.0.0-rc.1-dev.N+<sha>`).
- **Internal probes:** `http://127.0.0.1:3001/healthz` (`503` on `failed` state), `/readyz`, and `/metrics` (also loopback/mesh-only on Fastify `:3002/metrics`, blocked publicly in Caddy). Fastify also mounts `POST /api/rebecca-webhook`.
- **Public probe:** `GET /api/health` (5s cached DB ping → `200 ok` or `503 degraded`).

---

## 4. Reverse Proxy & External Apps

### Automated Caddy Mesh (On-Demand TLS + Multi-Instance HA)

Each instance writes its domain JSON to the shared `rsbot_registry` volume (`/app/data/registry/`). Caddy validates domains via `/api/caddy-check?domain=<host>`, blocks public `/api/caddy-check*` and `/metrics*`, and routes across health-checked upstreams:

```bash
cp /opt/RebeccaSellBot/main/deploy/caddy/Caddyfile /etc/caddy/Caddyfile
systemctl reload caddy
```

### Static Reverse Proxy

```caddy
app.example.com {
    reverse_proxy 127.0.0.1:3002   # Mini App + /api/webhooks/{forapp,nowpayments}
    encode zstd gzip
}
bot.example.com {
    reverse_proxy 127.0.0.1:3000   # Optional Telegram Webhook
    encode zstd gzip
}
```

### Rebecca External Apps

For single-port subpath hosting (`EXTERNAL_APP_MODE=rebecca`, pre-built runtime ZIP + `manifest.json`, Node `>=22`, PostgreSQL `>=15`), see [docs/rebecca-external-app.md](rebecca-external-app.md).

---

## 5. Backup, Restore & PostgreSQL Upgrades

- **Archive Contents (`0600` `.tar.gz` or `RSBOTENC1` `.tar.gz.enc`):** `database.dump` (`pg_dump -Fc`), `.env` (always included in `rsbot backup`; controlled by `backup_include_env` for scheduled Telegram backups), `docker-compose.yml`, and `manifest.txt`.
- **Transactional Restore:** Auto-detects `RSBOTENC1` header and decrypts via `scrypt` + `AES-256-GCM`, rejects symlinks/traversal, creates `pre_restore_<instance>_<ts>.tar.gz`, restores in a single transaction, runs Drizzle migrations, verifies `/readyz`, and rolls back automatically on any failure.
- **Automatic PostgreSQL Major Upgrades (`v16/17/18 → v19`):** During `rsbot up`/`update`, older `pgdata` volumes trigger an automatic write-freeze + permanent safety backup (`pre_pg<old>_to_<new>_*.tar.gz[.enc]`), volume stash & PG 19 re-init, transactional restore + `VACUUM ANALYZE`, and fail-closed rollback on error (downgrades are refused).
