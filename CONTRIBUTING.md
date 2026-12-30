# Contributing to RebeccaSellBot

> **Last synced with version:** `v1.0.0-rc.2`

Keep changes focused, tested, and aligned with the project's layered architecture.

## Branching & Releases

| Branch     | Purpose                                                      |
| :--------- | :----------------------------------------------------------- |
| `main`     | Production releases only (`install.sh` and `rsbot` default). |
| `dev`      | Integration branch for upcoming changes (PR target).         |
| `<type>/*` | Short-lived feature/fix branches off `dev`.                  |
| `hotfix/*` | Urgent fixes off `main`, merged back into `dev`.             |

When cutting a release (`vX.Y.Z`) from `dev` to `main`:

1. Update affected docs (`README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `docs/*.md`).
2. Bump `version` in `package.json` & `package-lock.json`, add `## [X.Y.Z]` to [CHANGELOG.md](CHANGELOG.md), and sync `> **Last synced with version:** \`vX.Y.Z\`` across tracked docs.
3. Run `npm run verify` (enforces doc version sync and `CHANGELOG.md` headings).
4. Merge `dev` into `main` and push an annotated tag `vX.Y.Z`.

## Commit Convention

Use [Conventional Commits](https://www.conventionalcommits.org/): `<type>(optional-scope): concise imperative summary` (`feat`, `fix`, `refactor`, `perf`, `docs`, `test`, `style`, `chore`, `ci`).

## Local Setup & Verification

Requires **Node.js 22+ LTS** (`22`/`24`/`26`, `npm 10–11`) and **PostgreSQL 19** (`>= 15` for external hosting).

```bash
npm ci && cp .env.example .env
npm run verify:fast                # Fast local check (cached static + changed tests)
npm run verify                     # Full CI gate: architecture, typecheck, lint, format, tests, build
bash -n install.sh scripts/rsbot   # Required when editing shell scripts
```

For schema, wallet, saga, or payment changes, also run integration tests:

```bash
TEST_DATABASE_URL=postgres://rsbot_test:rsbot_test@127.0.0.1:5432/rsbot_test \
  REQUIRE_INTEGRATION_DB=1 npm run test:integration
```

## Engineering Guidelines

- **Zero Direct Panel DB Touch:** Always access Rebecca panels via `RebeccaService` (enforced by `npm run architecture:check`).
- **Layer Isolation:** Keep `src/telegram` and `src/webapp` free of direct DB queries; put business rules in `src/domain`.
- **Localization Parity:** Keep `fa` and `en` catalogs synchronized and preserve Persian digit (`۰–۹`) normalization.
- **No Secrets:** Never commit tokens, API keys, subscription URLs, or database dumps.

## Security

Report vulnerabilities privately via GitHub Security Advisories per [SECURITY.md](SECURITY.md).
