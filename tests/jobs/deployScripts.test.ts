import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  decryptBackupArchive,
  encryptBackupArchive,
} from '../../src/domain/services/BackupService.js';
import { loadConfig, resetConfigForTesting } from '../../src/infra/config.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = process.cwd();
const RSBOT_PATH = path.join(REPO_ROOT, 'scripts/rsbot');
const INSTALL_SH_PATH = path.join(REPO_ROOT, 'install.sh');
const CHECK_ARCH_PATH = path.join(REPO_ROOT, 'scripts/check-architecture.mjs');

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Extract pure helper functions from install.sh and execute a bash test body under `set -Eeuo pipefail`. */
async function runInstallFunctions(body: string, extraEnv: Record<string, string> = {}) {
  const raw = await fs.readFile(INSTALL_SH_PATH, 'utf8');
  const lines = raw.split('\n');
  const sliceBetween = (startPattern: RegExp, endPattern: RegExp) => {
    const startIdx = lines.findIndex((l) => startPattern.test(l));
    const endIdx = lines.findIndex((l, idx) => idx > startIdx && endPattern.test(l));
    if (startIdx === -1 || endIdx === -1) {
      throw new Error(`Could not locate section for ${startPattern}`);
    }
    return lines.slice(startIdx, endIdx).join('\n');
  };

  const fns = [
    "RED='' GREEN='' YELLOW='' CYAN='' PURPLE='' BOLD='' DIM='' RESET=''",
    'die() { printf "Error: %s\\n" "$*" >&2; exit 1; }',
    'warn() { printf "Warn: %s\\n" "$*" >&2; }',
    'validate_instance() { [[ "$1" =~ ^[a-z0-9][a-z0-9_-]{0,31}$ ]]; }',
    'prompt_default() { printf "%s" "$2"; }',
    sliceBetween(/^is_port_in_use\(\)/, /^cleanup_workspaces\(\)/),
    sliceBetween(/^load_config_file\(\)/, /^if \[\[ -n "\$BACKUP_INPUT"/),
    sliceBetween(/^resolve_instance_name\(\)/, /^configure_environment\(\)/),
  ].join('\n\n');

  const script = `#!/usr/bin/env bash\nset -Eeuo pipefail\n${fns}\n${body}`;
  return execFileAsync('bash', ['-c', script], {
    env: { ...process.env, ...extraEnv },
  });
}

/** Build a sandboxed PATH containing a deterministic `docker` CLI stub for full rsbot CLI runs. */
async function createDockerStubBin(
  options: {
    runningServices?: string[];
    composeValid?: boolean;
    dbStatus?: string;
    botStatus?: string;
    pgReady?: boolean;
    healthCode?: string;
    expectedHealthUrlFile?: string;
  } = {}
): Promise<string> {
  const binDir = await makeTempDir('rsbot-bin-');
  const {
    runningServices = ['bot', 'db'],
    composeValid = true,
    dbStatus = 'Up 5 minutes (healthy)',
    botStatus = 'Up 5 minutes (healthy)',
    pgReady = true,
    healthCode = '200',
    expectedHealthUrlFile = '',
  } = options;

  const dockerScript = `#!/usr/bin/env bash
set -euo pipefail
cmd="\${1:-}"
if [[ "$cmd" == "info" ]]; then
  exit 0
fi
if [[ "$cmd" == "network" || "$cmd" == "volume" ]]; then
  exit 0
fi
if [[ "$cmd" == "compose" ]]; then
  # Skip compose global options (--env-file X -p Y -f Z)
  shift
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --env-file|-p|-f) shift 2 ;;
      *) break ;;
    esac
  done
  sub="\${1:-}"
  shift || true
  case "$sub" in
    config)
      [[ "${composeValid ? '1' : '0'}" == "1" ]]
      exit $?
      ;;
    ps)
      if [[ "$*" == *"--status running --quiet"* ]]; then
        for s in ${runningServices.map((s) => `"${s}"`).join(' ')}; do
          printf '%s\\n' "$s"
        done
        exit 0
      fi
      if [[ "$*" == *" db" ]]; then
        printf '%s\\n' "${dbStatus}"
        exit 0
      fi
      if [[ "$*" == *" bot" ]]; then
        printf '%s\\n' "${botStatus}"
        exit 0
      fi
      ;;
    exec)
      shift || true # -T
      svc="\${1:-}"
      shift || true
      if [[ "$svc" == "db" && "\${1:-}" == "pg_isready" ]]; then
        [[ "${pgReady ? '1' : '0'}" == "1" ]]
        exit $?
      fi
      if [[ "$svc" == "db" && "\${1:-}" == "psql" ]]; then
        printf '23\\n'
        exit 0
      fi
      if [[ "$svc" == "bot" && "\${1:-}" == "node" ]]; then
        if [[ -n "${expectedHealthUrlFile}" ]]; then
          printf '%s' "$*" > "${expectedHealthUrlFile}"
        fi
        printf '%s\\n' "${healthCode}"
        exit 0
      fi
      ;;
  esac
fi
exit 0
`;
  const dockerPath = path.join(binDir, 'docker');
  await fs.writeFile(dockerPath, dockerScript, { mode: 0o755 });
  return binDir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => {}))
  );
});

describe('scripts/rsbot — full CLI execution under set -Eeuo pipefail', () => {
  it('prints help even when Docker is unavailable', async () => {
    const emptyBin = await makeTempDir('empty-bin-');
    const { stdout } = await execFileAsync('/usr/bin/env', ['bash', RSBOT_PATH, '--help'], {
      env: { PATH: `${emptyBin}:/bin:/usr/bin` },
    });
    expect(stdout).toContain('rsbot — RebeccaSellBot multi-instance manager');
  });

  it('runs `rsbot list` end-to-end with RSBOT_BASE_PATH without failing on env_value_from_file ordering', async () => {
    const baseDir = await makeTempDir('rsbot-base-');
    const instA = path.join(baseDir, 'alpha');
    const instB = path.join(baseDir, 'beta');
    await fs.mkdir(instA, { recursive: true });
    await fs.mkdir(instB, { recursive: true });

    await fs.writeFile(
      path.join(instA, '.env'),
      'WEBAPP_HOST_PORT=4002\nWEBHOOK_HOST_PORT=4000\nBOT_DELIVERY_MODE=webhook\nWEBAPP_URL="https://alpha.example.com"\r\n'
    );
    await fs.writeFile(path.join(instA, 'docker-compose.yml'), 'services: {}\n');

    await fs.writeFile(path.join(instB, '.env'), 'BOT_DELIVERY_MODE=polling\n');
    await fs.writeFile(path.join(instB, 'docker-compose.yml'), 'services: {}\n');

    const binDir = await createDockerStubBin({ runningServices: ['bot', 'db'] });
    const { stdout } = await execFileAsync('bash', [RSBOT_PATH, 'list'], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        RSBOT_BASE_PATH: baseDir,
      },
    });

    expect(stdout).toContain(
      'alpha (running) — webapp:4002 webhook:4000 [webhook] (https://alpha.example.com)'
    );
    expect(stdout).toContain('beta (running) — webapp:3002 webhook:3000 [polling]');

    // Verify default instance shorthand (`rsbot env` auto-selects sole/main instance) and `rsbot all env`
    const allEnv = await execFileAsync('bash', [RSBOT_PATH, 'all', 'env'], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        RSBOT_BASE_PATH: baseDir,
      },
    });
    expect(allEnv.stdout).toContain("Configuration Summary for 'alpha'");
    expect(allEnv.stdout).toContain("Configuration Summary for 'beta'");
  });

  it('auto-resolves default instance (`main` or sole installed instance) when <instance> is omitted', async () => {
    const baseDir = await makeTempDir('rsbot-shorthand-');
    const instMain = path.join(baseDir, 'main');
    await fs.mkdir(instMain, { recursive: true });
    await fs.writeFile(
      path.join(instMain, '.env'),
      'BOT_TOKEN=123456789:ABCDEF_secret_token_1234567890\nDB_USER=rsbot_main\nDB_NAME=rsbot_main\nWEBAPP_HOST_PORT=3002\n',
      { mode: 0o600 }
    );
    await fs.writeFile(path.join(instMain, 'docker-compose.yml'), 'services: {}\n');

    const binDir = await createDockerStubBin();
    const { stdout } = await execFileAsync('bash', [RSBOT_PATH, 'env'], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        RSBOT_BASE_PATH: baseDir,
      },
    });
    expect(stdout).toContain("Configuration Summary for 'main'");
    expect(stdout).toContain('1234...7890');
  });

  it('runs `rsbot <instance> verify` end-to-end for healthy instance (custom HEALTH_CHECK_PORT) and cleanly reports non-zero errors without early set -e crash', async () => {
    const baseDir = await makeTempDir('rsbot-verify-');
    const instOk = path.join(baseDir, 'prod');
    await fs.mkdir(instOk, { recursive: true });
    const envOk = path.join(instOk, '.env');
    await fs.writeFile(
      envOk,
      'DB_USER=rsbot\nDB_NAME=rsbot\nHEALTH_CHECK_PORT=4001\nWEBAPP_HOST_PORT=3102\nWEBHOOK_HOST_PORT=3100\n',
      { mode: 0o600 }
    );
    await fs.writeFile(path.join(instOk, 'docker-compose.yml'), 'services: {}\n');

    const probedCmdFile = path.join(baseDir, 'probed-node-args.txt');
    const okBin = await createDockerStubBin({ expectedHealthUrlFile: probedCmdFile });
    const okRes = await execFileAsync('bash', [RSBOT_PATH, 'prod', 'verify'], {
      env: {
        ...process.env,
        PATH: `${okBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        RSBOT_BASE_PATH: baseDir,
      },
    });
    expect(okRes.stdout).toContain('Verification Result: 0 error(s), 0 warning(s).');
    expect(await fs.readFile(probedCmdFile, 'utf8')).toContain('http://127.0.0.1:4001/readyz');

    // Regression: colliding peer instance + 0644 .env + stopped bot increments from 0 cleanly
    await fs.chmod(envOk, 0o644);
    const peerDir = path.join(baseDir, 'peer');
    await fs.mkdir(peerDir, { recursive: true });
    await fs.writeFile(
      path.join(peerDir, '.env'),
      'WEBAPP_HOST_PORT=3102\nWEBHOOK_HOST_PORT=3100\n'
    );
    await fs.writeFile(path.join(peerDir, 'docker-compose.yml'), 'services: {}\n');

    const badBin = await createDockerStubBin({ botStatus: 'Exited (1)', healthCode: 'err' });
    let exitCode = 0;
    let combinedOut = '';
    let combinedErr = '';
    try {
      await execFileAsync('bash', [RSBOT_PATH, 'prod', 'verify'], {
        env: {
          ...process.env,
          PATH: `${badBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          RSBOT_BASE_PATH: baseDir,
        },
      });
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      exitCode = e.code ?? 0;
      combinedOut = e.stdout ?? '';
      combinedErr = e.stderr ?? '';
    }

    expect(exitCode).toBe(1);
    expect(combinedErr).toContain('Port collision');
    expect(combinedOut).toContain('Verification Result: 3 error(s), 2 warning(s).');
  });

  it('automatically passes docker-compose.override.yml to docker compose when present', async () => {
    const baseDir = await makeTempDir('rsbot-override-');
    const inst = path.join(baseDir, 'main');
    await fs.mkdir(inst, { recursive: true });
    await fs.writeFile(
      path.join(inst, '.env'),
      'DB_USER=rsbot\nDB_NAME=rsbot\nWEBAPP_HOST_PORT=3002\nWEBHOOK_HOST_PORT=3000\n',
      { mode: 0o600 }
    );
    await fs.writeFile(path.join(inst, 'docker-compose.yml'), 'services: {}\n');
    await fs.writeFile(path.join(inst, 'docker-compose.override.yml'), 'services: {}\n');

    const capturedArgsFile = path.join(baseDir, 'docker-args.txt');
    const binDir = await makeTempDir('rsbot-override-bin-');
    await fs.writeFile(
      path.join(binDir, 'docker'),
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "info" ]]; then exit 0; fi
if [[ "\${1:-}" == "compose" ]]; then
  printf '%s\\n' "$*" >> "${capturedArgsFile}"
fi
exit 0
`,
      { mode: 0o755 }
    );

    await execFileAsync('bash', [RSBOT_PATH, 'main', 'status'], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        RSBOT_BASE_PATH: baseDir,
      },
    });
    const recorded = await fs.readFile(capturedArgsFile, 'utf8');
    expect(recorded).toContain(`-f ${path.join(inst, 'docker-compose.yml')}`);
    expect(recorded).toContain(`-f ${path.join(inst, 'docker-compose.override.yml')}`);
  });

  it('hardens multi-instance compose external resources, Dockerfile label, scoped prune, flock, SQL validation, and targeted registry uninstall', async () => {
    // 1. docker-compose.yml declares shared rsbot_registry and rsbot_mesh as external: true
    const composeContent = await fs.readFile(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
    expect(composeContent).toMatch(/name:\s*rsbot_registry\s*\n\s*external:\s*true/u);
    expect(composeContent).toMatch(/name:\s*rsbot_mesh\s*\n\s*external:\s*true/u);

    // 2. Dockerfile carries project label and rsbot scopes docker image prune to that label
    const dockerfileContent = await fs.readFile(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
    expect(dockerfileContent).toContain('LABEL com.rebeccasellbot.managed="true"');
    const rsbotContent = await fs.readFile(RSBOT_PATH, 'utf8');
    expect(rsbotContent).toContain(
      'image prune -f --filter "label=com.rebeccasellbot.managed=true"'
    );
    expect(rsbotContent).not.toMatch(/image prune -f\s*>/u);
    expect(rsbotContent).toContain('rm -f -- "/app/data/registry/${INSTANCE}.json"');
    expect(rsbotContent).toContain('-v "target_db=$db_name"');
    expect(rsbotContent).toContain("WHERE datname = :'target_db'");

    // 3. Per-instance flock blocks overlapping mutating commands on the same instance
    const baseDir = await makeTempDir('rsbot-flock-');
    const inst = path.join(baseDir, 'main');
    await fs.mkdir(inst, { recursive: true });
    await fs.writeFile(path.join(inst, '.env'), 'DB_USER=rsbot\nDB_NAME=rsbot\n');
    await fs.writeFile(path.join(inst, 'docker-compose.yml'), 'services: {}\n');
    const lockDir = path.join(baseDir, '.locks');
    await fs.mkdir(lockDir, { recursive: true });
    const lockFile = path.join(lockDir, 'rsbot-main.lock');
    const binDir = await createDockerStubBin();

    // Hold lock via subshell while running `rsbot main down`
    let flockStderr = '';
    let flockExit = 0;
    try {
      await execFileAsync(
        'bash',
        ['-c', `exec 8>"${lockFile}"; flock -x 8; bash "${RSBOT_PATH}" main down`],
        {
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
            RSBOT_BASE_PATH: baseDir,
          },
        }
      );
    } catch (err) {
      const e = err as { code?: number; stderr?: string };
      flockExit = e.code ?? 0;
      flockStderr = e.stderr ?? '';
    }
    expect(flockExit).toBe(1);
    expect(flockStderr).toContain("Another rsbot operation is already running for instance 'main'");
  });
});

describe('install.sh — backup validation, config loading, and port discovery under set -Eeuo pipefail', () => {
  it('parses /etc/os-release metadata without clobbering SUPPORT_URL or other user env vars', async () => {
    const tmp = await makeTempDir('os-release-check-');
    const fakeOsRelease = path.join(tmp, 'os-release');
    await fs.writeFile(
      fakeOsRelease,
      [
        'PRETTY_NAME="Ubuntu 24.04.5 LTS"',
        'ID=ubuntu',
        'VERSION_CODENAME=noble',
        'UBUNTU_CODENAME=noble',
        'HOME_URL="https://www.ubuntu.com/"',
        'SUPPORT_URL="https://help.ubuntu.com/"',
      ].join('\n')
    );

    const { stdout } = await runInstallFunctions(`
      SUPPORT_URL=""
      load_os_release "${fakeOsRelease}"
      printf 'EMPTY=%s|ID=%s|PRETTY=%s|CODE=%s\\n' "\${SUPPORT_URL}" "$OS_ID" "$OS_PRETTY_NAME" "$OS_VERSION_CODENAME"

      SUPPORT_URL="https://t.me/my_support"
      load_os_release "${fakeOsRelease}"
      printf 'PRESET=%s\\n' "$SUPPORT_URL"
    `);

    expect(stdout).toContain('EMPTY=|ID=ubuntu|PRETTY=Ubuntu 24.04.5 LTS|CODE=noble');
    expect(stdout).toContain('PRESET=https://t.me/my_support');
  });
  it('validates complete backup bundles and rejects symlinks and path traversal', async () => {
    const tmp = await makeTempDir('bundle-check-');
    const validBundle = path.join(tmp, 'valid.tar.gz');
    const srcValid = path.join(tmp, 'src-valid');
    await fs.mkdir(srcValid);
    await fs.writeFile(path.join(srcValid, 'manifest.txt'), 'format_version=1\ninstance=main\n');
    await fs.writeFile(path.join(srcValid, 'database.dump'), 'PGDMP');
    await execFileAsync('tar', [
      '-czf',
      validBundle,
      '-C',
      srcValid,
      'manifest.txt',
      'database.dump',
    ]);

    const symBundle = path.join(tmp, 'sym.tar.gz');
    const srcSym = path.join(tmp, 'src-sym');
    await fs.mkdir(srcSym);
    await fs.writeFile(path.join(srcSym, 'manifest.txt'), 'format_version=1\n');
    await fs.symlink('/etc/passwd', path.join(srcSym, 'database.dump'));
    await execFileAsync('tar', ['-czf', symBundle, '-C', srcSym, 'manifest.txt', 'database.dump']);

    const { stdout } = await runInstallFunctions(`
      is_complete_backup_bundle "${validBundle}" && printf 'valid:yes\\n' || printf 'valid:no\\n'
      is_complete_backup_bundle "${symBundle}" && printf 'sym:yes\\n' || printf 'sym:no\\n'
    `);
    expect(stdout).toContain('valid:yes');
    expect(stdout).toContain('sym:no');

    // Hard-links (h), whitespace filenames, and unexpected non-allowlisted files must be rejected
    const hardlinkBundle = path.join(tmp, 'hardlink.tar.gz');
    const srcHard = path.join(tmp, 'src-hard');
    await fs.mkdir(srcHard);
    await fs.writeFile(path.join(srcHard, 'manifest.txt'), 'format_version=1\n');
    await fs.link(path.join(srcHard, 'manifest.txt'), path.join(srcHard, 'database.dump'));
    await execFileAsync('tar', [
      '-czf',
      hardlinkBundle,
      '-C',
      srcHard,
      'manifest.txt',
      'database.dump',
    ]);

    const spaceBundle = path.join(tmp, 'space.tar.gz');
    const srcSpace = path.join(tmp, 'src-space');
    await fs.mkdir(srcSpace);
    await fs.writeFile(path.join(srcSpace, 'manifest.txt'), 'format_version=1\n');
    await fs.writeFile(path.join(srcSpace, 'database.dump'), 'PGDMP');
    await fs.writeFile(path.join(srcSpace, 'evil file.txt'), 'boom');
    await execFileAsync('tar', [
      '-czf',
      spaceBundle,
      '-C',
      srcSpace,
      'manifest.txt',
      'database.dump',
      'evil file.txt',
    ]);

    const extraBundle = path.join(tmp, 'extra.tar.gz');
    const srcExtra = path.join(tmp, 'src-extra');
    await fs.mkdir(srcExtra);
    await fs.writeFile(path.join(srcExtra, 'manifest.txt'), 'format_version=1\n');
    await fs.writeFile(path.join(srcExtra, 'database.dump'), 'PGDMP');
    await fs.writeFile(path.join(srcExtra, 'backdoor.sh'), 'echo pwned');
    await execFileAsync('tar', [
      '-czf',
      extraBundle,
      '-C',
      srcExtra,
      'manifest.txt',
      'database.dump',
      'backdoor.sh',
    ]);

    const { stdout: hardenedOut } = await runInstallFunctions(`
      is_complete_backup_bundle "${hardlinkBundle}" && printf 'hard:yes\\n' || printf 'hard:no\\n'
      is_complete_backup_bundle "${spaceBundle}" && printf 'space:yes\\n' || printf 'space:no\\n'
      is_complete_backup_bundle "${extraBundle}" && printf 'extra:yes\\n' || printf 'extra:no\\n'
    `);
    expect(hardenedOut).toContain('hard:no');
    expect(hardenedOut).toContain('space:no');
    expect(hardenedOut).toContain('extra:no');
  });

  it('loads and sanitizes install config files, preserves backup identity, and resolves free ports', async () => {
    const tmp = await makeTempDir('install-cfg-');
    const cfgFile = path.join(tmp, 'install.env');
    await fs.writeFile(
      cfgFile,
      [
        '# comment',
        'NODE_ENV=production',
        'INSTANCE_NAME=custom_inst',
        '  BOT_TOKEN = "12345678:abcDEF_12345678901234567890"  ',
        "ADMIN_IDS='1001, 2002'",
        'DATABASE_URL=postgres://pg_custom:secret_pass_1234@localhost:5432/db_custom',
        'PANEL_CREDENTIALS_KEY=replace_with_a_random_64_character_hex_value',
        'HEALTH_CHECK_PORT=3001',
        'WEBAPP_PORT=3002',
        'WEBAPP_HOST_PORT=13002\r',
      ].join('\n')
    );

    // Bind an ephemeral port to verify find_next_safe_port skips live listeners
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const occupiedPort = (blocker.address() as net.AddressInfo).port;

    try {
      const { stdout } = await runInstallFunctions(`
        NON_INTERACTIVE=true
        INSTANCE_INPUT=""
        MANIFEST_INSTANCE="legacy_prod"
        load_config_file "${cfgFile}"
        printf 'BOT=%s|ADMINS=%s|WHOST=%s|INST=%s|DBU=%s|DBN=%s|PCK=%s|FREE=%s\\n' \
          "$BOT_TOKEN" "$ADMIN_IDS" "$WEBAPP_HOST_PORT" "$(resolve_instance_name)" "$DB_USER" "$DB_NAME" "\${PANEL_CREDENTIALS_KEY:-empty}" "$(find_next_safe_port ${occupiedPort} 1)"
      `);
      const match = stdout
        .trim()
        .match(
          /^BOT=(.*)\|ADMINS=(.*)\|WHOST=(.*)\|INST=(.*)\|DBU=(.*)\|DBN=(.*)\|PCK=(.*)\|FREE=(\d+)$/
        );
      expect(match).not.toBeNull();
      expect(match![1]).toBe('12345678:abcDEF_12345678901234567890');
      expect(match![2]).toBe('1001, 2002');
      expect(match![3]).toBe('13002');
      expect(match![4]).toBe('custom_inst');
      expect(match![5]).toBe('pg_custom');
      expect(match![6]).toBe('db_custom');
      expect(match![7]).toBe('empty');
      expect(Number(match![8])).toBeGreaterThan(occupiedPort);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

describe('scripts/check-architecture.mjs — architectural dependency guardrails', () => {
  it('passes against the current repository layout', async () => {
    const { stdout } = await execFileAsync('node', [CHECK_ARCH_PATH], { cwd: REPO_ROOT });
    expect(stdout).toContain('Architecture check passed');
  });
});

describe('v0.5.1 encrypted backups (RSBOTENC1), host /api/health verify, env parity, and Caddy headers', () => {
  it('supports full RSBOTENC1 .tar.gz.enc lifecycle across BackupService, rsbot backups/prune-backups/restore, and install.sh', async () => {
    const baseDir = await makeTempDir('rsbot-enc-roundtrip-');
    const inst = path.join(baseDir, 'main');
    const backupDir = path.join(baseDir, 'backups', 'main');
    await fs.mkdir(inst, { recursive: true });
    await fs.mkdir(backupDir, { recursive: true });

    const passphrase = 'v051-Test$Passphrase!#99';
    const instEnv = [
      'INSTANCE_NAME=main',
      'DB_USER=rsbot_main',
      'DB_PASSWORD=super_safe_password_1234',
      'DB_NAME=rsbot_main',
      'BOT_TOKEN=123456789:ABCDEF_secret_token_1234567890',
      'PANEL_CREDENTIALS_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      'ADMIN_SESSION_SECRET=fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
      `BACKUP_ENCRYPTION_PASSPHRASE=${passphrase}`,
    ].join('\n');
    await fs.writeFile(path.join(inst, '.env'), `${instEnv}\n`, { mode: 0o600 });
    await fs.writeFile(path.join(inst, 'docker-compose.yml'), 'services: {}\n');

    // Create a real tar.gz backup bundle and encrypt it with BackupService's encryptBackupArchive
    const stageDir = await makeTempDir('rsbot-enc-src-');
    await fs.writeFile(
      path.join(stageDir, 'manifest.txt'),
      'format_version=1\ninstance=main\ncreated_at_utc=2026-12-01T00:00:00Z\ngit_commit=abcdef12\ncontents=database.dump,.env,docker-compose.yml,manifest.txt\nencrypted=aes-256-gcm\n'
    );
    await fs.writeFile(path.join(stageDir, 'database.dump'), 'PGDMP-TEST-PAYLOAD-V051\n');
    await fs.writeFile(path.join(stageDir, '.env'), `${instEnv}\nRESTORED_MARKER=ok\n`);
    await fs.writeFile(path.join(stageDir, 'docker-compose.yml'), 'services: {}\n');

    const plainArchive = path.join(stageDir, 'backup_main_20261201_010000.tar.gz');
    await execFileAsync('tar', [
      '-C',
      stageDir,
      '-czf',
      plainArchive,
      'manifest.txt',
      'database.dump',
      '.env',
      'docker-compose.yml',
    ]);

    const encArchive = path.join(backupDir, 'backup_main_20261201_020000.tar.gz.enc');
    await encryptBackupArchive(plainArchive, encArchive, passphrase);

    // Also add an older .tar.gz and oldest .tar.gz.enc to verify list + prune-backups handle both
    const olderPlain = path.join(backupDir, 'backup_main_20261129_010000.tar.gz');
    const oldestEnc = path.join(backupDir, 'backup_main_20261128_010000.tar.gz.enc');
    await fs.copyFile(plainArchive, olderPlain);
    await fs.copyFile(encArchive, oldestEnc);
    await fs.utimes(oldestEnc, new Date('2026-11-28T01:00:00Z'), new Date('2026-11-28T01:00:00Z'));
    await fs.utimes(olderPlain, new Date('2026-11-29T01:00:00Z'), new Date('2026-11-29T01:00:00Z'));
    await fs.utimes(encArchive, new Date('2026-12-01T02:00:00Z'), new Date('2026-12-01T02:00:00Z'));

    // Docker stub supporting pg_dump / pg_restore / psql / stop / up / run for restore round-trip
    const restoredDumpCapture = path.join(baseDir, 'restored-dump.txt');
    const dockerBin = await makeTempDir('rsbot-restore-bin-');
    await fs.writeFile(
      path.join(dockerBin, 'docker'),
      `#!/usr/bin/env bash
set -euo pipefail
cmd="\${1:-}"
if [[ "$cmd" == "info" || "$cmd" == "network" || "$cmd" == "volume" || "$cmd" == "ps" ]]; then
  exit 0
fi
if [[ "$cmd" == "compose" ]]; then
  shift
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --env-file|-p|-f) shift 2 ;;
      *) break ;;
    esac
  done
  sub="\${1:-}"
  shift || true
  case "$sub" in
    exec)
      shift || true # -T
      svc="\${1:-}"
      shift || true
      if [[ "$svc" == "db" && "\${1:-}" == "pg_dump" ]]; then
        printf 'PGDMP-SAFETY-SNAPSHOT\\n'
        exit 0
      fi
      if [[ "$svc" == "db" && "\${1:-}" == "pg_restore" ]]; then
        if [[ "$*" == *"--list"* ]]; then
          grep -q "PGDMP-"
          exit $?
        fi
        cat > "${restoredDumpCapture}"
        exit 0
      fi
      exit 0
      ;;
    up|stop|run)
      exit 0
      ;;
  esac
fi
exit 0
`,
      { mode: 0o755 }
    );

    const cliEnv = {
      ...process.env,
      PATH: `${dockerBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      RSBOT_BASE_PATH: baseDir,
    };

    // 1. `rsbot main backups` lists both .tar.gz and .tar.gz.enc with RSBOTENC1 label
    const listOut = await execFileAsync('bash', [RSBOT_PATH, 'main', 'backups'], { env: cliEnv });
    expect(listOut.stdout).toContain('backup_main_20261201_020000.tar.gz.enc');
    expect(listOut.stdout).toContain('Encrypted Bundle (RSBOTENC1 AES-256-GCM)');
    expect(listOut.stdout).toContain('backup_main_20261129_010000.tar.gz');

    // 2. `rsbot main prune-backups 2` removes oldest .tar.gz.enc while keeping newest 2
    await execFileAsync('bash', [RSBOT_PATH, 'main', 'prune-backups', '2'], { env: cliEnv });
    const remainingFiles = (await fs.readdir(backupDir)).sort();
    expect(remainingFiles).toEqual([
      'backup_main_20261129_010000.tar.gz',
      'backup_main_20261201_020000.tar.gz.enc',
    ]);

    // 3. `rsbot main restore <enc> -y --passphrase wrong` fails cleanly
    let wrongExit = 0;
    try {
      await execFileAsync(
        'bash',
        [RSBOT_PATH, 'main', 'restore', encArchive, '-y', '--passphrase', 'wrong-pass'],
        { env: cliEnv }
      );
    } catch (err) {
      wrongExit = (err as { code?: number }).code ?? 1;
    }
    expect(wrongExit).not.toBe(0);

    // 4. `rsbot main restore <enc> -y` reads BACKUP_ENCRYPTION_PASSPHRASE from .env, decrypts, restores DB & .env
    const restoreOut = await execFileAsync(
      'bash',
      [RSBOT_PATH, 'main', 'restore', encArchive, '-y'],
      { env: cliEnv }
    );
    expect(restoreOut.stdout).toContain('Decrypting RSBOTENC1 backup archive');
    expect(restoreOut.stdout).toContain("Restore completed for 'main'");
    expect(await fs.readFile(restoredDumpCapture, 'utf8')).toContain('PGDMP-TEST-PAYLOAD-V051');
    expect(await fs.readFile(path.join(inst, '.env'), 'utf8')).toContain('RESTORED_MARKER=ok');

    // 5. install.sh helpers decrypt the same BackupService RSBOTENC1 archive byte-for-byte
    const installDecOut = path.join(baseDir, 'install-decrypted.tar.gz');
    const installExtractDir = path.join(baseDir, 'install-extracted');
    const { stdout: instHelperOut } = await runInstallFunctions(
      `
      is_encrypted_backup_archive "${encArchive}" && printf 'enc:yes\\n' || printf 'enc:no\\n'
      is_encrypted_backup_archive "${plainArchive}" && printf 'plain_enc:yes\\n' || printf 'plain_enc:no\\n'
      decrypt_backup_archive "${encArchive}" "${installDecOut}" "$TEST_PASSPHRASE"
      extract_complete_backup_bundle "${installDecOut}" "${installExtractDir}"
      cat "${installExtractDir}/database.dump"
      `,
      { TEST_PASSPHRASE: passphrase }
    );
    expect(instHelperOut).toContain('enc:yes');
    expect(instHelperOut).toContain('plain_enc:no');
    expect(instHelperOut).toContain('PGDMP-TEST-PAYLOAD-V051');

    // Double-check round-trip decrypt with TS decryptBackupArchive matches too
    const tsDecOut = path.join(baseDir, 'ts-decrypted.tar.gz');
    await decryptBackupArchive(encArchive, tsDecOut, passphrase);
    expect(await fs.readFile(tsDecOut)).toEqual(await fs.readFile(plainArchive));
  }, 15_000);

  it('probes host-side /api/health in `rsbot verify` on the published WEBAPP_HOST_PORT', async () => {
    let statusToReturn = 200;
    const server = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(statusToReturn, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: statusToReturn === 200 ? 'ok' : 'error' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as net.AddressInfo).port;

    try {
      const baseDir = await makeTempDir('rsbot-host-health-');
      const inst = path.join(baseDir, 'shop');
      await fs.mkdir(inst, { recursive: true });
      await fs.writeFile(
        path.join(inst, '.env'),
        `DB_USER=rsbot\nDB_NAME=rsbot\nWEBAPP_URL=https://shop.example.com\nWEBAPP_BIND_HOST=127.0.0.1\nWEBAPP_HOST_PORT=${port}\nWEBHOOK_HOST_PORT=3190\n`,
        { mode: 0o600 }
      );
      await fs.writeFile(path.join(inst, 'docker-compose.yml'), 'services: {}\n');

      const okBin = await createDockerStubBin();
      const env = {
        ...process.env,
        PATH: `${okBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        RSBOT_BASE_PATH: baseDir,
      };

      const healthy = await execFileAsync('bash', [RSBOT_PATH, 'shop', 'verify'], { env });
      expect(healthy.stdout).toContain(
        `Host Mini App health endpoint responded HTTP 200 (http://127.0.0.1:${port}/api/health)`
      );
      expect(healthy.stdout).toContain('Verification Result: 0 error(s), 0 warning(s).');

      statusToReturn = 503;
      const degraded = await execFileAsync('bash', [RSBOT_PATH, 'shop', 'verify'], { env });
      expect(degraded.stdout).toContain(
        `Host Mini App health endpoint responded: 503 (http://127.0.0.1:${port}/api/health)`
      );
      expect(degraded.stdout).toContain('Verification Result: 0 error(s), 1 warning(s).');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('maintains env-var parity across config.ts, docker-compose.yml, install.sh, and Caddyfile security headers', async () => {
    const requiredOperationalVars = [
      'BACKUP_ENCRYPTION_PASSPHRASE',
      'TRUST_PROXY',
      'CORS_ALLOW_ALL',
      'ADMIN_ALERT_COOLDOWN_MINUTES',
      'PRUNE_AUDIT_LOGS_DAYS',
      'PRUNE_SESSIONS_DAYS',
      'PRUNE_CHECKOUTS_DAYS',
      'PRUNE_FORAPP_DEPOSITS_DAYS',
      'PRUNE_BROADCASTS_DAYS',
      'PRUNE_BULK_GIFTS_DAYS',
      'PRUNE_SCHEDULED_DELETIONS_DAYS',
      'PRUNE_TERMINAL_PAYMENT_ORDERS_DAYS',
      'PRUNE_NOTIFICATION_DELIVERIES_DAYS',
    ] as const;

    // 1. docker-compose.yml forwards every operational env var to the bot container
    const composeContent = await fs.readFile(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
    for (const key of requiredOperationalVars) {
      expect(composeContent, `docker-compose.yml missing ${key}`).toContain(`${key}: \${${key}-}`);
    }

    // 2. install.sh accepts every operational env var in load_config_file without rejecting
    const tmp = await makeTempDir('env-parity-');
    const envFile = path.join(tmp, 'parity.env');
    await fs.writeFile(
      envFile,
      [
        'BOT_TOKEN=12345678:abcDEF_12345678901234567890',
        'ADMIN_IDS=1001',
        'BACKUP_ENCRYPTION_PASSPHRASE=my-backup-secret',
        'TRUST_PROXY=127.0.0.1,10.0.0.0/8',
        'CORS_ALLOW_ALL=false',
        'ADMIN_ALERT_COOLDOWN_MINUTES=30',
        'PRUNE_AUDIT_LOGS_DAYS=120',
        'PRUNE_SESSIONS_DAYS=45',
        'PRUNE_CHECKOUTS_DAYS=10',
        'PRUNE_FORAPP_DEPOSITS_DAYS=95',
        'PRUNE_BROADCASTS_DAYS=45',
        'PRUNE_BULK_GIFTS_DAYS=45',
        'PRUNE_SCHEDULED_DELETIONS_DAYS=14',
        'PRUNE_TERMINAL_PAYMENT_ORDERS_DAYS=100',
        'PRUNE_NOTIFICATION_DELIVERIES_DAYS=100',
      ].join('\n')
    );
    const { stdout: loadedOut } = await runInstallFunctions(`
      load_config_file "${envFile}"
      printf 'PASS=%s|TP=%s|CORS=%s|COOL=%s|PAUD=%s|PFOR=%s|PNOT=%s\\n' \
        "$BACKUP_ENCRYPTION_PASSPHRASE" "$TRUST_PROXY" "$CORS_ALLOW_ALL" "$ADMIN_ALERT_COOLDOWN_MINUTES" \
        "$PRUNE_AUDIT_LOGS_DAYS" "$PRUNE_FORAPP_DEPOSITS_DAYS" "$PRUNE_NOTIFICATION_DELIVERIES_DAYS"
    `);
    expect(loadedOut.trim()).toBe(
      'PASS=my-backup-secret|TP=127.0.0.1,10.0.0.0/8|CORS=false|COOL=30|PAUD=120|PFOR=95|PNOT=100'
    );

    const installContent = await fs.readFile(INSTALL_SH_PATH, 'utf8');
    for (const key of requiredOperationalVars) {
      expect(installContent, `install.sh write_env_file missing ${key}`).toContain(
        `printf '${key}=%s\\n' "$${key}"`
      );
    }

    // 3. src/infra/config.ts parses all 13 vars (both populated and empty-string from Docker Compose)
    const prevEnv: Record<string, string | undefined> = {};
    const keysToRestore = [
      'NODE_ENV',
      'BOT_TOKEN',
      'ADMIN_IDS',
      'DATABASE_URL',
      'PANEL_CREDENTIALS_KEY',
      ...requiredOperationalVars,
    ];
    for (const k of keysToRestore) prevEnv[k] = process.env[k];
    try {
      process.env.NODE_ENV = 'production';
      process.env.BOT_TOKEN = '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11';
      process.env.ADMIN_IDS = '1001';
      process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/rsbot';
      process.env.PANEL_CREDENTIALS_KEY = 'test-panel-credentials-key-0123456789';
      process.env.BACKUP_ENCRYPTION_PASSPHRASE = 'enc-pass-123';
      process.env.TRUST_PROXY = 'true';
      process.env.CORS_ALLOW_ALL = 'true';
      process.env.ADMIN_ALERT_COOLDOWN_MINUTES = '25';
      process.env.PRUNE_AUDIT_LOGS_DAYS = '120';
      process.env.PRUNE_SESSIONS_DAYS = '45';
      process.env.PRUNE_CHECKOUTS_DAYS = '10';
      process.env.PRUNE_FORAPP_DEPOSITS_DAYS = '95';
      process.env.PRUNE_BROADCASTS_DAYS = '45';
      process.env.PRUNE_BULK_GIFTS_DAYS = '45';
      process.env.PRUNE_SCHEDULED_DELETIONS_DAYS = '14';
      process.env.PRUNE_TERMINAL_PAYMENT_ORDERS_DAYS = '100';
      process.env.PRUNE_NOTIFICATION_DELIVERIES_DAYS = '100';
      resetConfigForTesting();

      const populated = loadConfig();
      expect(populated.BACKUP_ENCRYPTION_PASSPHRASE).toBe('enc-pass-123');
      expect(populated.TRUST_PROXY).toBe(true);
      expect(populated.CORS_ALLOW_ALL).toBe(true);
      expect(populated.ADMIN_ALERT_COOLDOWN_MINUTES).toBe(25);
      expect(populated.PRUNE_AUDIT_LOGS_DAYS).toBe(120);
      expect(populated.PRUNE_FORAPP_DEPOSITS_DAYS).toBe(95);
      expect(populated.PRUNE_NOTIFICATION_DELIVERIES_DAYS).toBe(100);

      // Empty strings (as emitted by Docker Compose `${VAR-}`) resolve to safe defaults
      for (const key of requiredOperationalVars) process.env[key] = '';
      resetConfigForTesting();
      const defaults = loadConfig();
      expect(defaults.BACKUP_ENCRYPTION_PASSPHRASE).toBeUndefined();
      expect(defaults.TRUST_PROXY).toBeUndefined();
      expect(defaults.CORS_ALLOW_ALL).toBe(false);
      expect(defaults.ADMIN_ALERT_COOLDOWN_MINUTES).toBe(15);
      expect(defaults.PRUNE_AUDIT_LOGS_DAYS).toBe(180);
      expect(defaults.PRUNE_FORAPP_DEPOSITS_DAYS).toBe(90);
    } finally {
      for (const k of keysToRestore) {
        if (prevEnv[k] === undefined) delete process.env[k];
        else process.env[k] = prevEnv[k];
      }
      resetConfigForTesting();
    }

    // 4. deploy/caddy/Caddyfile enforces HSTS, Permissions-Policy, and Telegram-compatible CSP frame-ancestors
    const caddyfile = await fs.readFile(path.join(REPO_ROOT, 'deploy/caddy/Caddyfile'), 'utf8');
    expect(caddyfile).toContain('Strict-Transport-Security');
    expect(caddyfile).toContain('Permissions-Policy');
    expect(caddyfile).toContain(
      `Content-Security-Policy "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org;"`
    );
    expect(caddyfile).not.toMatch(/X-Frame-Options/i);
  });
});

/** Extract pure helper functions from scripts/rsbot and execute a bash test body under `set -Eeuo pipefail`. */
async function runRsbotFunctions(body: string, extraEnv: Record<string, string> = {}) {
  const raw = await fs.readFile(RSBOT_PATH, 'utf8');
  const lines = raw.split('\n');
  const extractFn = (name: string) => {
    const startIdx = lines.findIndex((l) => l.startsWith(`${name}()`));
    if (startIdx === -1) throw new Error(`Could not locate function ${name} in scripts/rsbot`);
    const openChar =
      lines[startIdx].includes('(') && lines[startIdx].trimEnd().endsWith('(') ? '(' : '{';
    const closeChar = openChar === '(' ? ')' : '}';
    let endIdx = -1;
    for (let i = startIdx + 1; i < lines.length; i++) {
      if (lines[i] === closeChar) {
        endIdx = i;
        break;
      }
    }
    if (endIdx === -1) throw new Error(`Could not locate end of function ${name} in scripts/rsbot`);
    return lines.slice(startIdx, endIdx + 1).join('\n');
  };

  const fns = [
    'die() { printf "Error: %s\\n" "$*" >&2; exit 1; }',
    extractFn('validate_tcp_port'),
    extractFn('validate_probe_host'),
    extractFn('env_value_from_file'),
    extractFn('set_env_value_in_file'),
    extractFn('ensure_env_defaults'),
    extractFn('filter_pg_restore_sql'),
    extractFn('is_encrypted_backup_archive'),
    extractFn('encrypt_backup_archive'),
    extractFn('decrypt_backup_archive'),
  ].join('\n\n');

  const script = `#!/usr/bin/env bash\nset -Eeuo pipefail\n${fns}\n${body}`;
  return execFileAsync('bash', ['-c', script], {
    env: { ...process.env, ...extraEnv },
  });
}

describe('v0.6.1 Wave 5a hardening — rsbot CLI, Docker, Build, and Caddy', () => {
  it('passes bash -n syntax validation for scripts/rsbot and install.sh', async () => {
    await expect(execFileAsync('bash', ['-n', RSBOT_PATH, INSTALL_SH_PATH])).resolves.toBeDefined();
  });

  it('C2: reads last-wins env values and replaces empty secrets in-place without rotating or duplicating keys', async () => {
    const tmp = await makeTempDir('rsbot-c2-');

    // 1. env_value_from_file follows Docker Compose last-wins semantics and treats empty/CR-only/empty-quoted as unset
    const dupEnv = path.join(tmp, 'dup.env');
    await fs.writeFile(
      dupEnv,
      [
        'PANEL_CREDENTIALS_KEY=',
        'PANEL_CREDENTIALS_KEY=first_key_value',
        'PANEL_CREDENTIALS_KEY="final_key_value"\r',
        'EMPTY_OVERRIDE=nonempty',
        'EMPTY_OVERRIDE=',
        'EMPTY_QUOTED=""',
        'EMPTY_CR=\r',
      ].join('\n') + '\n',
      { mode: 0o600 }
    );

    const { stdout: readOut } = await runRsbotFunctions(`
      printf 'PCK=%s\\n' "$(env_value_from_file "${dupEnv}" PANEL_CREDENTIALS_KEY)"
      env_value_from_file "${dupEnv}" EMPTY_OVERRIDE && printf 'EO=set\\n' || printf 'EO=unset\\n'
      env_value_from_file "${dupEnv}" EMPTY_QUOTED && printf 'EQ=set\\n' || printf 'EQ=unset\\n'
      env_value_from_file "${dupEnv}" EMPTY_CR && printf 'EC=set\\n' || printf 'EC=unset\\n'
    `);
    expect(readOut).toContain('PCK=final_key_value');
    expect(readOut).toContain('EO=unset');
    expect(readOut).toContain('EQ=unset');
    expect(readOut).toContain('EC=unset');

    // 2. ensure_env_defaults replaces empty PANEL_CREDENTIALS_KEY= & ADMIN_SESSION_SECRET=\r in-place and is idempotent
    const inplaceEnv = path.join(tmp, 'inplace.env');
    await fs.writeFile(
      inplaceEnv,
      'BOT_TOKEN=123:abc\nPANEL_CREDENTIALS_KEY=\nADMIN_SESSION_SECRET=\r\nDB_NAME=rsbot\n',
      { mode: 0o644 }
    );

    await runRsbotFunctions(`
      ENV_FILE="${inplaceEnv}"
      ensure_env_defaults
    `);

    const afterFirst = await fs.readFile(inplaceEnv, 'utf8');
    const firstStat = await fs.stat(inplaceEnv);
    expect(firstStat.mode & 0o777).toBe(0o600);
    const pMatches = afterFirst.match(/^PANEL_CREDENTIALS_KEY=[0-9a-f]{64}$/gmu) ?? [];
    const aMatches = afterFirst.match(/^ADMIN_SESSION_SECRET=[0-9a-f]{64}$/gmu) ?? [];
    expect(pMatches).toHaveLength(1);
    expect(aMatches).toHaveLength(1);
    expect(afterFirst.match(/^PANEL_CREDENTIALS_KEY=/gmu)).toHaveLength(1);
    expect(afterFirst.match(/^ADMIN_SESSION_SECRET=/gmu)).toHaveLength(1);

    // Running ensure_env_defaults a second time must NOT rotate or duplicate keys
    await runRsbotFunctions(`
      ENV_FILE="${inplaceEnv}"
      ensure_env_defaults
    `);
    const afterSecond = await fs.readFile(inplaceEnv, 'utf8');
    expect(afterSecond).toBe(afterFirst);

    // 3. Appending to an .env without a trailing newline inserts a newline first
    const noTrailingNlEnv = path.join(tmp, 'notrail.env');
    await fs.writeFile(noTrailingNlEnv, 'BOT_TOKEN=123:abc', { mode: 0o600 });
    await runRsbotFunctions(`
      ENV_FILE="${noTrailingNlEnv}"
      ensure_env_defaults
    `);
    const appendedLines = (await fs.readFile(noTrailingNlEnv, 'utf8')).trim().split('\n');
    expect(appendedLines[0]).toBe('BOT_TOKEN=123:abc');
    expect(appendedLines[1]).toMatch(/^PANEL_CREDENTIALS_KEY=[0-9a-f]{64}$/u);
    expect(appendedLines[2]).toMatch(/^ADMIN_SESSION_SECRET=[0-9a-f]{64}$/u);
  });

  it('H25: passes probe URLs via process.argv[1] without JS interpolation and rejects malformed ports/hosts in verify', async () => {
    const rsbotSource = await fs.readFile(RSBOT_PATH, 'utf8');
    expect(rsbotSource).not.toMatch(/node -e "fetch\('http:\/\/[^"]*\$\{/u);
    expect(rsbotSource).toContain('fetch(process.argv[1])');

    const baseDir = await makeTempDir('rsbot-h25-');
    const inst = path.join(baseDir, 'badcfg');
    await fs.mkdir(inst, { recursive: true });
    await fs.writeFile(
      path.join(inst, '.env'),
      [
        'DB_USER=rsbot',
        'DB_NAME=rsbot',
        `HEALTH_CHECK_PORT="3001');process.exit(99);//"`,
        `WEBAPP_BIND_HOST="127.0.0.1');console.log('pwned');//"`,
        'WEBAPP_HOST_PORT=99999',
      ].join('\n') + '\n',
      { mode: 0o600 }
    );
    await fs.writeFile(path.join(inst, 'docker-compose.yml'), 'services: {}\n');

    const probedCmdFile = path.join(baseDir, 'should-not-exist.txt');
    const binDir = await createDockerStubBin({ expectedHealthUrlFile: probedCmdFile });

    let exitCode = 0;
    let stderr = '';
    try {
      await execFileAsync('bash', [RSBOT_PATH, 'badcfg', 'verify'], {
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          RSBOT_BASE_PATH: baseDir,
        },
      });
    } catch (err) {
      const e = err as { code?: number; stderr?: string };
      exitCode = e.code ?? 0;
      stderr = e.stderr ?? '';
    }

    expect(exitCode).toBe(1);
    expect(stderr).toContain('Invalid HEALTH_CHECK_PORT');
    expect(stderr).toContain('Invalid WEBAPP_BIND_HOST');
    // Malformed HEALTH_CHECK_PORT must never reach docker exec bot node
    await expect(fs.access(probedCmdFile)).rejects.toThrow();
  });

  it(
    'H26 & M16: encrypts pre-restore safety backups, supports --passphrase-file, warns on --passphrase, and streams RSBOTENC1 byte-compatibly',
    { timeout: 15_000 },
    async () => {
      const baseDir = await makeTempDir('rsbot-h26-');
      const inst = path.join(baseDir, 'main');
      const backupDir = path.join(baseDir, 'backups', 'main');
      await fs.mkdir(inst, { recursive: true });
      await fs.mkdir(backupDir, { recursive: true });

      const passphrase = 'h26-Passphrase!#StreamTest';
      // Intentionally omit BACKUP_ENCRYPTION_PASSPHRASE from .env so passphrase comes ONLY from --passphrase-file
      const instEnv = [
        'INSTANCE_NAME=main',
        'DB_USER=rsbot_main',
        'DB_PASSWORD=super_safe_password_1234',
        'DB_NAME=rsbot_main',
        'BOT_TOKEN=123456789:ABCDEF_secret_token_1234567890',
      ].join('\n');
      await fs.writeFile(path.join(inst, '.env'), `${instEnv}\n`, { mode: 0o600 });
      await fs.writeFile(path.join(inst, 'docker-compose.yml'), 'services: {}\n');

      const passFile = path.join(baseDir, 'backup.pass');
      await fs.writeFile(passFile, passphrase, { mode: 0o600 }); // no trailing newline on purpose

      // Build an encrypted backup archive using BackupService
      const stageDir = await makeTempDir('rsbot-h26-src-');
      await fs.writeFile(
        path.join(stageDir, 'manifest.txt'),
        'format_version=1\ninstance=main\ncreated_at_utc=2026-12-08T00:00:00Z\ngit_commit=abcdef12\ncontents=database.dump,.env,docker-compose.yml,manifest.txt\nencrypted=aes-256-gcm\n'
      );
      await fs.writeFile(path.join(stageDir, 'database.dump'), 'PGDMP-H26-PAYLOAD\n');
      await fs.writeFile(path.join(stageDir, '.env'), `${instEnv}\nRESTORED_H26=yes\n`);
      await fs.writeFile(path.join(stageDir, 'docker-compose.yml'), 'services: {}\n');

      const plainArchive = path.join(stageDir, 'backup_main_20261208_010000.tar.gz');
      await execFileAsync('tar', [
        '-C',
        stageDir,
        '-czf',
        plainArchive,
        'manifest.txt',
        'database.dump',
        '.env',
        'docker-compose.yml',
      ]);
      const encArchive = path.join(backupDir, 'backup_main_20261208_010000.tar.gz.enc');
      await encryptBackupArchive(plainArchive, encArchive, passphrase);

      const dockerBin = await makeTempDir('rsbot-h26-bin-');
      await fs.writeFile(
        path.join(dockerBin, 'docker'),
        `#!/usr/bin/env bash
set -euo pipefail
cmd="\${1:-}"
if [[ "$cmd" == "info" || "$cmd" == "network" || "$cmd" == "volume" || "$cmd" == "ps" ]]; then exit 0; fi
if [[ "$cmd" == "compose" ]]; then
  shift
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --env-file|-p|-f) shift 2 ;;
      *) break ;;
    esac
  done
  sub="\${1:-}"
  shift || true
  case "$sub" in
    exec)
      shift || true
      svc="\${1:-}"
      shift || true
      if [[ "$svc" == "db" && "\${1:-}" == "pg_dump" ]]; then
        printf 'PGDMP-PRE-RESTORE-SNAPSHOT\\n'
        exit 0
      fi
      if [[ "$svc" == "db" && "\${1:-}" == "pg_restore" ]]; then
        if [[ "$*" == *"--list"* ]]; then grep -q "PGDMP-"; exit $?; fi
        cat >/dev/null
        exit 0
      fi
      exit 0
      ;;
    up|stop|run) exit 0 ;;
  esac
fi
exit 0
`,
        { mode: 0o755 }
      );

      const cliEnv = {
        ...process.env,
        PATH: `${dockerBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        RSBOT_BASE_PATH: baseDir,
      };

      // 1. Restore with --passphrase-file succeeds and leaves ONLY encrypted pre_restore_*.tar.gz.enc
      const { stdout, stderr } = await execFileAsync(
        'bash',
        [RSBOT_PATH, 'main', 'restore', encArchive, '-y', '--passphrase-file', passFile],
        { env: cliEnv }
      );
      expect(stdout).toContain("Restore completed for 'main'");
      expect(stderr).not.toContain('Warning: --passphrase exposes secrets');

      const backupFiles = await fs.readdir(backupDir);
      const plainSafety = backupFiles.filter(
        (f) => f.startsWith('pre_restore_') && f.endsWith('.tar.gz')
      );
      const encSafety = backupFiles.filter(
        (f) => f.startsWith('pre_restore_') && f.endsWith('.tar.gz.enc')
      );
      expect(plainSafety).toEqual([]);
      expect(encSafety).toHaveLength(1);

      // Verify encrypted pre-restore safety backup decrypts with BackupService (exact RSBOTENC1 compatibility)
      const decryptedSafety = path.join(baseDir, 'safety-dec.tar.gz');
      await decryptBackupArchive(path.join(backupDir, encSafety[0]), decryptedSafety, passphrase);
      const { stdout: safetyList } = await execFileAsync('tar', ['-tzf', decryptedSafety]);
      expect(safetyList).toContain('database.dump');
      expect(safetyList).toContain('.env');

      // 2. Passing --passphrase on CLI still works but emits a warning to stderr
      const legacyRes = await execFileAsync(
        'bash',
        [RSBOT_PATH, 'main', 'restore', encArchive, '-y', '--passphrase', passphrase],
        { env: cliEnv }
      );
      expect(legacyRes.stderr).toContain('Warning: --passphrase exposes secrets');

      // 3. Multi-chunk (>150KB) streaming encrypt/decrypt compatibility between rsbot and BackupService
      const largePlain = path.join(baseDir, 'large-payload.bin');
      const largeBuf = Buffer.alloc(170 * 1024);
      for (let i = 0; i < largeBuf.length; i++) largeBuf[i] = (i * 31 + 17) & 0xff;
      await fs.writeFile(largePlain, largeBuf);

      const rsbotEnc = path.join(baseDir, 'large.rsbot.enc');
      const tsDec = path.join(baseDir, 'large.ts.dec');
      const rsbotDec = path.join(baseDir, 'large.rsbot.dec');
      const failedDec = path.join(baseDir, 'large.failed.dec');

      await runRsbotFunctions(
        `
      encrypt_backup_archive "${largePlain}" "${rsbotEnc}" "$TEST_PASS"
      decrypt_backup_archive "${rsbotEnc}" "${rsbotDec}" "$TEST_PASS"
      `,
        { TEST_PASS: passphrase }
      );
      await decryptBackupArchive(rsbotEnc, tsDec, passphrase);
      expect(await fs.readFile(tsDec)).toEqual(largeBuf);
      expect(await fs.readFile(rsbotDec)).toEqual(largeBuf);

      // Wrong passphrase must fail cleanly and NOT leave unauthenticated output behind
      await expect(
        runRsbotFunctions(`decrypt_backup_archive "${rsbotEnc}" "${failedDec}" "wrong-passphrase"`)
      ).rejects.toThrow();
      await expect(fs.access(failedDec)).rejects.toThrow();
    }
  );

  it('M16: filters PG17+ SET timeouts only outside COPY ... FROM stdin blocks and never falls back to /tmp lock path', async () => {
    const sqlInput = [
      'SET statement_timeout = 0;',
      'SET transaction_timeout = 0;',
      'SET idle_session_timeout = 0;',
      'COPY public.notes (body) FROM stdin;',
      'SET transaction_timeout = 0;',
      'SET idle_session_timeout = 15000;',
      '\\.',
      'SET transaction_timeout = 0;',
      'SELECT 1;',
    ].join('\n');

    const { stdout } = await runRsbotFunctions(
      `printf '%s\\n' "$TEST_SQL" | filter_pg_restore_sql`,
      { TEST_SQL: sqlInput }
    );
    const outLines = stdout.trimEnd().split('\n');
    expect(outLines).toEqual([
      'SET statement_timeout = 0;',
      'COPY public.notes (body) FROM stdin;',
      'SET transaction_timeout = 0;',
      'SET idle_session_timeout = 15000;',
      '\\.',
      'SELECT 1;',
    ]);

    // Never fall back to world-writable /tmp directly for lock files
    const rsbotSource = await fs.readFile(RSBOT_PATH, 'utf8');
    expect(rsbotSource).not.toContain('lock_dir="/tmp"');
    expect(rsbotSource).toContain('rsbot-locks');
  });

  it('M14, M15, L3: hardens Caddyfile default headers, docker-compose.yml, Dockerfile, and scripts/build.mjs sourcemaps', async () => {
    // 1. Caddyfile and Caddyfile.multi-instance.example preserve upstream CSP & Referrer-Policy via `?`
    for (const relPath of [
      'deploy/caddy/Caddyfile',
      'deploy/caddy/Caddyfile.multi-instance.example',
    ]) {
      const content = await fs.readFile(path.join(REPO_ROOT, relPath), 'utf8');
      expect(content, `${relPath} missing HSTS`).toContain(
        'Strict-Transport-Security "max-age=31536000; includeSubDomains"'
      );
      expect(content, `${relPath} missing Permissions-Policy`).toContain('Permissions-Policy');
      expect(content, `${relPath} must use ?Referrer-Policy`).toContain(
        '?Referrer-Policy strict-origin-when-cross-origin'
      );
      expect(content, `${relPath} must use ?Content-Security-Policy`).toContain(
        `?Content-Security-Policy "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org;"`
      );
      // Ensure no bare (non-`?`) Referrer-Policy or Content-Security-Policy overwrites upstream headers
      expect(content, `${relPath} has bare Referrer-Policy`).not.toMatch(
        /^\s+Referrer-Policy\s+/mu
      );
      expect(content, `${relPath} has bare Content-Security-Policy`).not.toMatch(
        /^\s+Content-Security-Policy\s+/mu
      );
    }

    // 2. docker-compose.yml enforces required DB_PASSWORD and hardens bot capabilities/privileges
    const composeContent = await fs.readFile(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
    expect(composeContent).not.toContain('rsbot_pass');
    expect(composeContent).toContain('${DB_PASSWORD:?DB_PASSWORD must be set}');
    expect(composeContent).toContain('no-new-privileges:true');
    const [dbSection, botSection] = composeContent.split(/\n {2}bot:\n/u);
    expect(dbSection).not.toContain('cap_drop');
    expect(botSection).toMatch(/cap_drop:\s*\n\s*-\s*ALL/u);

    // 3. Dockerfile omits docker-compose.yml from runner, builds with NODE_ENV=production, and uses root:node ownership
    const dockerfileContent = await fs.readFile(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
    expect(dockerfileContent).not.toContain('docker-compose.yml');
    expect(dockerfileContent).toContain('NODE_ENV=production npm run build');
    expect(dockerfileContent).toContain(
      'COPY --from=prod-deps --chown=root:node /app/node_modules ./node_modules'
    );
    expect(dockerfileContent).toContain('COPY --from=builder --chown=root:node /app/dist ./dist');
    expect(dockerfileContent).toContain('/app/data/registry');

    // 4. scripts/build.mjs gates sourcemaps off in production unless explicitly requested
    const buildScript = await fs.readFile(path.join(REPO_ROOT, 'scripts/build.mjs'), 'utf8');
    expect(buildScript).toContain("process.env.NODE_ENV !== 'production'");
    expect(buildScript).toContain('RSBOT_SOURCEMAP');
  });

  it('keeps PostgreSQL 19 & Node 26 LTS parity and runs safe automatic PG major upgrades with downgrade guard and rollback in rsbot', async () => {
    // 1. Verify Dockerfile, docker-compose.yml, and BackupService.ts stay aligned on PG 19 & Node 26.15.0
    const composeContent = await fs.readFile(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
    const dockerfileContent = await fs.readFile(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
    const backupServiceSource = await fs.readFile(
      path.join(REPO_ROOT, 'src/domain/services/BackupService.ts'),
      'utf8'
    );
    expect(composeContent).toContain('image: postgres:19-alpine');
    expect(composeContent).toContain('- pgdata:/var/lib/postgresql');
    expect(composeContent).not.toContain('/var/lib/postgresql/data');
    expect(dockerfileContent).toContain('FROM node:26.15.0-alpine AS base');
    expect(dockerfileContent).toContain('postgresql19-client');
    expect(dockerfileContent).not.toContain('postgresql16-client');
    expect(backupServiceSource).toContain('image: postgres:19-alpine');
    expect(backupServiceSource).toContain('- pgdata:/var/lib/postgresql');

    // 2. Verify downgrade refusal when volume holds a newer PG major (e.g. v20 -> v19)
    const setupPgUpgradeFixture = async (
      volState: string,
      opts: { failRestore?: boolean } = {}
    ) => {
      const baseDir = await makeTempDir('rsbot-pg-upg-');
      const instDir = path.join(baseDir, 'main');
      await fs.mkdir(instDir, { recursive: true });
      await fs.writeFile(
        path.join(instDir, '.env'),
        'INSTANCE_NAME=main\nDB_USER=rsbot_user\nDB_PASSWORD=secret_pass\nDB_NAME=rsbot_db\n',
        { mode: 0o600 }
      );
      await fs.writeFile(
        path.join(instDir, 'docker-compose.yml'),
        'services:\n  db:\n    image: postgres:19-alpine\n    volumes:\n      - pgdata:/var/lib/postgresql\n'
      );
      const traceFile = path.join(baseDir, 'docker-trace.log');
      const stateFile = path.join(baseDir, 'db-major.txt');
      await fs.writeFile(stateFile, '16', 'utf8');
      const binDir = await makeTempDir('rsbot-pg-bin-');
      const dockerStub = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${traceFile}"
cmd="\${1:-}"
case "$cmd" in
  info|network|volume|pull) exit 0 ;;
  image) exit 0 ;;
  inspect)
    if [[ "$*" == *"State.Running"* ]]; then
      printf 'true\\n'
    fi
    exit 0
    ;;
  run)
    if [[ "$*" == *"/pgvol:ro"* ]]; then
      printf '%s\\n' "${volState}"
      exit 0
    fi
    exit 0
    ;;
  exec)
    if [[ "$*" == *"SHOW server_version_num"* ]]; then
      maj="$(cat "${stateFile}")"
      printf '%s0000\\n' "$maj"
      exit 0
    fi
    if [[ "$*" == *"SELECT 1"* ]]; then
      printf '1\\n'
      exit 0
    fi
    if [[ "$*" == *"information_schema.tables"* ]]; then
      printf '37\\n'
      exit 0
    fi
    if [[ "$*" == *"__drizzle_migrations"* ]]; then
      printf '26\\n'
      exit 0
    fi
    if [[ "$*" == *"pg_dump"* ]]; then
      printf 'PGDMP_TEST_STREAM\\n'
      exit 0
    fi
    if [[ "$*" == *"pg_restore --list"* ]]; then
      cat >/dev/null
      exit 0
    fi
    exit 0
    ;;
  compose)
    shift
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --env-file|-p|-f) shift 2 ;;
        *) break ;;
      esac
    done
    sub="\${1:-}"
    shift || true
    case "$sub" in
      up)
        printf '19' > "${stateFile}"
        exit 0
        ;;
      exec)
        shift || true # -T
        svc="\${1:-}"
        shift || true
        if [[ "$svc" == "db" && "\${1:-}" == "pg_restore" ]]; then
          cat >/dev/null
          if [[ "${opts.failRestore ? '1' : '0'}" == "1" ]]; then
            printf 'simulated restore failure\\n' >&2
            exit 1
          fi
          exit 0
        fi
        if [[ "$svc" == "db" && "\${1:-}" == "psql" ]]; then
          if [[ "$*" == *"information_schema.tables"* ]]; then
            printf '37\\n'
          elif [[ "$*" == *"__drizzle_migrations"* ]]; then
            printf '26\\n'
          fi
          exit 0
        fi
        exit 0
        ;;
    esac
    exit 0
    ;;
esac
exit 0
`;
      await fs.writeFile(path.join(binDir, 'docker'), dockerStub, { mode: 0o755 });
      return { baseDir, binDir, traceFile };
    };

    // Downgrade guard
    const downgrade = await setupPgUpgradeFixture('root:20');
    await expect(
      execFileAsync('bash', [RSBOT_PATH, 'main', 'up'], {
        env: {
          ...process.env,
          PATH: `${downgrade.binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          RSBOT_BASE_PATH: downgrade.baseDir,
          RSBOT_DISPATCHED: '1',
        },
      })
    ).rejects.toMatchObject({
      stderr: expect.stringContaining('refusing automatic downgrade'),
    });

    // Happy-path v16 -> v19 upgrade
    const happy = await setupPgUpgradeFixture('root:16');
    const happyRes = await execFileAsync('bash', [RSBOT_PATH, 'main', 'up'], {
      env: {
        ...process.env,
        PATH: `${happy.binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
        RSBOT_BASE_PATH: happy.baseDir,
        RSBOT_DISPATCHED: '1',
      },
    });
    expect(happyRes.stdout).toContain('PostgreSQL major upgrade required');
    expect(happyRes.stdout).toContain('PostgreSQL upgraded cleanly from v16 to v19');
    const backups = await fs.readdir(path.join(happy.baseDir, 'backups/main'));
    expect(backups.some((f) => f.startsWith('pre_pg16_to_19_main_'))).toBe(true);
    const happyTrace = await fs.readFile(happy.traceFile, 'utf8');
    expect(happyTrace).toContain('VACUUM ANALYZE;');

    // Rollback path when pg_restore fails
    const fail = await setupPgUpgradeFixture('root:16', { failRestore: true });
    let failErr = '';
    try {
      await execFileAsync('bash', [RSBOT_PATH, 'main', 'up'], {
        env: {
          ...process.env,
          PATH: `${fail.binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          RSBOT_BASE_PATH: fail.baseDir,
          RSBOT_DISPATCHED: '1',
        },
      });
    } catch (err) {
      failErr = (err as { stderr?: string }).stderr ?? '';
    }
    expect(failErr).toContain('Rolling back volume');
    expect(failErr).toContain('rolled back to PostgreSQL v16 layout');
    expect(failErr).toContain('Pre-upgrade safety backup preserved at:');
  });
});
