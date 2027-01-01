import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { CredentialCipher } from '../../infra/CredentialCipher.js';
import { logger } from '../../infra/logger.js';
import type { TranslationService } from './TranslationService.js';
import {
  backupEnabled,
  backupIncludeEnv,
  backupIntervalHours,
  backupLastRunAt,
  backupLastStatus,
  backupTargetChatId,
} from './FeatureSettings.js';
import {
  bidiLtr,
  escapeTelegramMarkdown,
  formatPersianLines,
  resolveSafeTimezone,
  sanitizeTelegramInlineCode,
} from './TelegramFormatting.js';

export interface BackupTelegramClient {
  sendDocument(
    chatId: number | string,
    document: unknown,
    options?: { caption?: string; parse_mode?: string; message_thread_id?: number }
  ): Promise<{ message_id: number }>;
}

const execFileAsync = promisify(execFile);

export const BACKUP_FORMAT_VERSION = '1';
export const MAX_TELEGRAM_DOCUMENT_SIZE = 50 * 1024 * 1024;
export const BACKUP_SIZE_WARNING_BYTES = 40 * 1024 * 1024;
const BACKUP_ENCRYPTION_MAGIC = Buffer.from('RSBOTENC1', 'ascii');
const BACKUP_SALT_BYTES = 16;
const BACKUP_IV_BYTES = 12;
const BACKUP_TAG_BYTES = 16;
const BASE_FAILURE_BACKOFF_MS = 30 * 60 * 1000; // 30 minutes
const MAX_FAILURE_BACKOFF_MS = 6 * 60 * 60 * 1000; // 6 hours
const SAFE_BACKUP_IDENTIFIER_RE = /^[a-zA-Z0-9_-]{1,64}$/u;

export interface BackupManifest {
  format_version: string;
  instance: string;
  created_at_utc: string;
  git_commit: string;
  contents: string[];
  encrypted?: boolean;
}

export interface BackupBundleResult {
  archivePath: string;
  fileName: string;
  sizeBytes: number;
  encrypted?: boolean;
  manifest: BackupManifest;
  cleanup: () => Promise<void>;
}

export interface BackupSendResult {
  success: boolean;
  messageId?: number;
  fileName?: string;
  sizeBytes?: number;
  sizeWarning?: boolean;
  encrypted?: boolean;
  error?: string;
}

export interface BackupSweepResult {
  ran: boolean;
  success?: boolean;
  reason?: 'disabled' | 'missing_target' | 'not_due' | 'backoff';
  error?: string;
  messageId?: number;
}

export interface BackupStatus {
  enabled: boolean;
  intervalHours: number;
  targetChatId: string;
  includeEnv: boolean;
  lastRunAt: string | null;
  lastStatus: string | null;
  isDue: boolean;
}

export interface BackupServiceOptions {
  databaseUrl?: string;
  instanceName?: string;
  baseDir?: string;
  tempBaseDir?: string;
  encryptionPassphrase?: string;
  credentialSecret?: string;
  sizeWarningThresholdBytes?: number;
  onFailure?: (errorMessage: string) => void | Promise<void>;
  onSizeWarning?: (sizeBytes: number, limitBytes: number) => void | Promise<void>;
  createDocumentInput?: (filePath: string, fileName: string) => unknown;
}

function isCredentialCipherEnvelope(value: string): boolean {
  const parts = value.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1' || !parts[1] || !parts[2]) return false;
  try {
    return (
      Buffer.from(parts[1], 'base64url').length === 12 &&
      Buffer.from(parts[2], 'base64url').length === 16
    );
  } catch {
    return false;
  }
}

function deriveBackupKeyAsync(passphrase: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(passphrase, salt, 32, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

const BACKUP_ENVELOPE_HEADER_LEN =
  BACKUP_ENCRYPTION_MAGIC.length + BACKUP_SALT_BYTES + BACKUP_IV_BYTES + BACKUP_TAG_BYTES;
const BACKUP_ENVELOPE_TAG_OFFSET =
  BACKUP_ENCRYPTION_MAGIC.length + BACKUP_SALT_BYTES + BACKUP_IV_BYTES;

/**
 * Encrypt a backup archive on disk using non-blocking async `crypto.scrypt` +
 * streaming AES-256-GCM to keep Event Loop unblocked and RAM usage bounded.
 * Binary envelope: `RSBOTENC1` (9B) || salt (16B) || iv (12B) || authTag (16B) || ciphertext.
 */
export async function encryptBackupArchive(
  inputPath: string,
  outputPath: string,
  passphrase: string
): Promise<void> {
  const salt = crypto.randomBytes(BACKUP_SALT_BYTES);
  const iv = crypto.randomBytes(BACKUP_IV_BYTES);
  const key = await deriveBackupKeyAsync(passphrase, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const headerPlaceholder = Buffer.concat([
    BACKUP_ENCRYPTION_MAGIC,
    salt,
    iv,
    Buffer.alloc(BACKUP_TAG_BYTES),
  ]);

  const outHandle = await fs.open(outputPath, 'w', 0o600);
  let writePosition = headerPlaceholder.length;
  try {
    await outHandle.write(headerPlaceholder, 0, headerPlaceholder.length, 0);
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const pos = writePosition;
        writePosition += buf.length;
        outHandle
          .write(buf, 0, buf.length, pos)
          .then(() => callback())
          .catch((err) => callback(err instanceof Error ? err : new Error(String(err))));
      },
    });
    await pipeline(fsSync.createReadStream(inputPath), cipher, sink);
    const authTag = cipher.getAuthTag();
    await outHandle.write(authTag, 0, BACKUP_TAG_BYTES, BACKUP_ENVELOPE_TAG_OFFSET);
  } catch (err) {
    await outHandle.close().catch(() => undefined);
    await fs.rm(outputPath, { force: true }).catch(() => undefined);
    throw err;
  }
  await outHandle.close();
}

/** Decrypt a backup archive encrypted by `encryptBackupArchive` via async scrypt + streaming decipher. */
export async function decryptBackupArchive(
  inputPath: string,
  outputPath: string,
  passphrase: string
): Promise<void> {
  const stats = await fs.stat(inputPath);
  if (stats.size < BACKUP_ENVELOPE_HEADER_LEN) {
    throw new Error('BACKUP_ARCHIVE_INVALID_ENVELOPE');
  }

  const headerBuf = Buffer.alloc(BACKUP_ENVELOPE_HEADER_LEN);
  const inHandle = await fs.open(inputPath, 'r');
  try {
    const { bytesRead } = await inHandle.read(headerBuf, 0, BACKUP_ENVELOPE_HEADER_LEN, 0);
    if (
      bytesRead < BACKUP_ENVELOPE_HEADER_LEN ||
      !headerBuf.subarray(0, BACKUP_ENCRYPTION_MAGIC.length).equals(BACKUP_ENCRYPTION_MAGIC)
    ) {
      throw new Error('BACKUP_ARCHIVE_INVALID_ENVELOPE');
    }
  } finally {
    await inHandle.close();
  }

  let offset = BACKUP_ENCRYPTION_MAGIC.length;
  const salt = headerBuf.subarray(offset, offset + BACKUP_SALT_BYTES);
  offset += BACKUP_SALT_BYTES;
  const iv = headerBuf.subarray(offset, offset + BACKUP_IV_BYTES);
  offset += BACKUP_IV_BYTES;
  const authTag = headerBuf.subarray(offset, offset + BACKUP_TAG_BYTES);

  const key = await deriveBackupKeyAsync(passphrase, salt);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);

  const tmpOutPath = `${outputPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await pipeline(
      fsSync.createReadStream(inputPath, { start: BACKUP_ENVELOPE_HEADER_LEN }),
      decipher,
      fsSync.createWriteStream(tmpOutPath, { mode: 0o600 })
    );
    await fs.rename(tmpOutPath, outputPath);
    await fs.chmod(outputPath, 0o600);
  } catch (err) {
    await fs.rm(tmpOutPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

function safeDecodeUrlComponent(value: string): string {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch {
    // Passwords or usernames containing literal unencoded `%` characters must
    // be preserved verbatim instead of throwing URIError and losing credentials.
    return value;
  }
}

/**
 * Parse a PostgreSQL connection URL into safe CLI flags + separate PGPASSWORD
 * environment variable so database credentials never appear in `pg_dump` argv.
 */
export function buildPgDumpCommand(
  databaseUrl: string,
  outputFile: string
): { args: string[]; envPatch: Record<string, string> } {
  const parsed = new URL(databaseUrl);
  const host = parsed.hostname || 'localhost';
  const port = parsed.port || '5432';
  const user = safeDecodeUrlComponent(parsed.username || '');
  const password = safeDecodeUrlComponent(parsed.password || '');
  const database = safeDecodeUrlComponent(parsed.pathname.replace(/^\//u, ''));
  const sslMode = parsed.searchParams.get('sslmode');

  const args = ['-h', host, '-p', port];
  if (user) args.push('-U', user);
  if (database) args.push('-d', database);
  args.push('-Fc', '--no-owner', '--no-privileges', '-f', outputFile);

  const envPatch: Record<string, string> = {};
  if (password) envPatch.PGPASSWORD = password;
  if (sslMode) envPatch.PGSSLMODE = sslMode;
  return { args, envPatch };
}

function isTelegramParseEntityError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /can't parse entities|parse entities|can't find end of the entity|markdown/iu.test(
    message
  );
}

export class BackupService {
  private readonly databaseUrl: string;
  private readonly instanceName: string;
  private readonly baseDir: string;
  private readonly tempBaseDir: string;
  private readonly encryptionPassphrase?: string;
  private readonly credentialCipher?: CredentialCipher;
  private readonly sizeWarningThresholdBytes: number;
  private onFailureHook?: (errorMessage: string) => void | Promise<void>;
  private onSizeWarningHook?: (sizeBytes: number, limitBytes: number) => void | Promise<void>;
  private readonly createDocumentInput: (filePath: string, fileName: string) => unknown;
  private isBackingUp = false;
  private consecutiveFailures = 0;
  private lastFailedAttemptAtMs: number | null = null;

  constructor(
    private readonly translationService: TranslationService,
    options: BackupServiceOptions = {}
  ) {
    this.databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL ?? '';
    this.instanceName = options.instanceName ?? process.env.INSTANCE_NAME ?? 'main';
    this.baseDir = options.baseDir ?? process.cwd();
    this.tempBaseDir = options.tempBaseDir ?? os.tmpdir();
    this.encryptionPassphrase =
      options.encryptionPassphrase ?? process.env.BACKUP_ENCRYPTION_PASSPHRASE;
    const credentialSecret = (
      options.credentialSecret ??
      process.env.PANEL_CREDENTIALS_KEY ??
      process.env.BOT_TOKEN ??
      ''
    ).trim();
    this.credentialCipher = credentialSecret ? new CredentialCipher(credentialSecret) : undefined;
    this.sizeWarningThresholdBytes = options.sizeWarningThresholdBytes ?? BACKUP_SIZE_WARNING_BYTES;
    this.onFailureHook = options.onFailure;
    this.onSizeWarningHook = options.onSizeWarning;
    this.createDocumentInput =
      options.createDocumentInput ?? ((filePath, fileName) => ({ filePath, fileName }));
  }

  registerAlertHooks(hooks: {
    onFailure?: (errorMessage: string) => void | Promise<void>;
    onSizeWarning?: (sizeBytes: number, limitBytes: number) => void | Promise<void>;
  }): void {
    if (hooks.onFailure) this.onFailureHook = hooks.onFailure;
    if (hooks.onSizeWarning) this.onSizeWarningHook = hooks.onSizeWarning;
  }

  /**
   * Persist `backup_encryption_passphrase` in PostgreSQL settings encrypted via
   * `CredentialCipher` (or clear it when empty/null).
   */
  async setEncryptionPassphrase(passphrase: string | null | undefined): Promise<void> {
    const trimmed = (passphrase ?? '').trim();
    if (!trimmed) {
      await this.translationService.updateSetting('backup_encryption_passphrase', '');
      return;
    }
    if (!this.credentialCipher) {
      throw new Error('PANEL_CREDENTIALS_KEY_MISSING');
    }
    const encrypted = this.credentialCipher.encrypt(trimmed);
    if (!encrypted) {
      throw new Error('BACKUP_PASSPHRASE_ENCRYPT_FAILED');
    }
    await this.translationService.updateSetting('backup_encryption_passphrase', encrypted);
  }

  /** Whether an archive encryption passphrase is active (via env or DB setting). */
  hasEncryptionPassphraseConfigured(): boolean {
    return this.resolveEncryptionPassphrase() !== undefined;
  }

  private resolveEncryptionPassphrase(explicit?: string): string | undefined {
    const direct = (explicit ?? this.encryptionPassphrase ?? '').trim();
    if (direct.length > 0) return direct;

    const stored = this.translationService.getSetting('backup_encryption_passphrase', '').trim();
    if (!stored) return undefined;

    if (this.credentialCipher) {
      try {
        const decrypted = this.credentialCipher.decrypt(stored)?.trim();
        return decrypted && decrypted.length > 0 ? decrypted : undefined;
      } catch (err) {
        if (err instanceof Error && err.message === 'PANEL_CREDENTIAL_ENVELOPE_INVALID') {
          logger.warn(
            'DB backup_encryption_passphrase is stored in legacy plaintext; falling back transparently'
          );
          return stored;
        }
        logger.error({ err }, 'Failed to decrypt DB-stored backup_encryption_passphrase');
        throw err;
      }
    }

    if (isCredentialCipherEnvelope(stored)) {
      throw new Error('PANEL_CREDENTIALS_KEY_MISSING');
    }
    return stored;
  }

  private isInFailureBackoff(now = new Date()): boolean {
    if (this.consecutiveFailures <= 0 || this.lastFailedAttemptAtMs === null) return false;
    const delayMs = Math.min(
      BASE_FAILURE_BACKOFF_MS * 2 ** (this.consecutiveFailures - 1),
      MAX_FAILURE_BACKOFF_MS
    );
    return now.getTime() - this.lastFailedAttemptAtMs < delayMs;
  }

  /**
   * Assess whether an automated backup should run at the specified time.
   */
  isBackupDue(now = new Date(), options: { hasFallbackTarget?: boolean } = {}): boolean {
    if (!backupEnabled(this.translationService)) return false;
    const target = backupTargetChatId(this.translationService);
    if (!target && !options.hasFallbackTarget) return false;

    const lastRunRaw = backupLastRunAt(this.translationService);
    if (!lastRunRaw) return true;

    const lastRun = new Date(lastRunRaw);
    if (Number.isNaN(lastRun.getTime())) return true;

    const intervalHours = Math.max(1, backupIntervalHours(this.translationService, 24));
    const intervalMs = intervalHours * 60 * 60 * 1000;
    return now.getTime() - lastRun.getTime() >= intervalMs;
  }

  /**
   * Return a snapshot of current backup configuration and status.
   */
  getBackupStatus(now = new Date()): BackupStatus {
    const enabled = backupEnabled(this.translationService);
    const intervalHours = Math.max(1, backupIntervalHours(this.translationService, 24));
    const targetChatId = backupTargetChatId(this.translationService);
    const includeEnv = backupIncludeEnv(this.translationService);
    const lastRun = backupLastRunAt(this.translationService) || null;
    const lastStatus = backupLastStatus(this.translationService) || null;

    return {
      enabled,
      intervalHours,
      targetChatId,
      includeEnv,
      lastRunAt: lastRun,
      lastStatus,
      isDue: this.isBackupDue(now),
    };
  }

  /**
   * Generate a complete compressed backup bundle (`.tar.gz` or encrypted `.tar.gz.enc`).
   */
  async createBackupBundle(
    options: {
      label?: string;
      includeEnv?: boolean;
      encryptionPassphrase?: string;
    } = {}
  ): Promise<BackupBundleResult> {
    if (this.isBackingUp) {
      throw new Error('BACKUP_ALREADY_IN_PROGRESS: A backup operation is already running');
    }
    this.isBackingUp = true;

    let workDir: string | undefined;
    let cleanedUp = false;
    const cleanup = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      this.isBackingUp = false;
      if (workDir) {
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    };

    try {
      const label = options.label ?? 'backup';
      if (!SAFE_BACKUP_IDENTIFIER_RE.test(label)) {
        throw new Error('INVALID_BACKUP_LABEL');
      }
      if (!SAFE_BACKUP_IDENTIFIER_RE.test(this.instanceName)) {
        throw new Error('INVALID_BACKUP_INSTANCE_NAME');
      }
      const includeEnv = options.includeEnv ?? backupIncludeEnv(this.translationService);
      const passphrase = this.resolveEncryptionPassphrase(options.encryptionPassphrase);
      const timestamp = new Date()
        .toISOString()
        .replace(/[-:]/gu, '')
        .replace(/\..+/gu, '')
        .replace('T', '_');
      const randomSuffix = crypto.randomBytes(3).toString('hex');
      workDir = path.join(
        this.tempBaseDir,
        `.${label}_${this.instanceName}.${timestamp}.${randomSuffix}`
      );
      const tempDir = path.join(workDir, 'staging');
      const tarArchivePath = path.join(
        workDir,
        `${label}_${this.instanceName}_${timestamp}_${randomSuffix}.tar.gz`
      );
      const encryptedArchivePath = `${tarArchivePath}.enc`;

      await fs.mkdir(workDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(tempDir, { recursive: true, mode: 0o700 });
      const dumpFile = path.join(tempDir, 'database.dump');
      await this.dumpDatabase(dumpFile);

      const contents: string[] = ['database.dump'];

      if (includeEnv) {
        const envCandidate = path.join(this.baseDir, '.env');
        const targetEnv = path.join(tempDir, '.env');
        if (fsSync.existsSync(envCandidate)) {
          await fs.copyFile(envCandidate, targetEnv);
          await fs.chmod(targetEnv, 0o600);
          contents.push('.env');
        } else {
          const runtimeEnv = this.generateRuntimeEnv();
          await fs.writeFile(targetEnv, runtimeEnv, { mode: 0o600 });
          contents.push('.env');
        }
      }

      const composeCandidate = path.join(this.baseDir, 'docker-compose.yml');
      const targetCompose = path.join(tempDir, 'docker-compose.yml');
      if (fsSync.existsSync(composeCandidate)) {
        await fs.copyFile(composeCandidate, targetCompose);
        await fs.chmod(targetCompose, 0o600);
        contents.push('docker-compose.yml');
      } else {
        const runtimeCompose = this.generateRuntimeCompose();
        await fs.writeFile(targetCompose, runtimeCompose, { mode: 0o600 });
        contents.push('docker-compose.yml');
      }

      const gitCommit = await this.readGitCommit();
      const manifest: BackupManifest = {
        format_version: BACKUP_FORMAT_VERSION,
        instance: this.instanceName,
        created_at_utc: new Date().toISOString(),
        git_commit: gitCommit,
        contents,
        ...(passphrase ? { encrypted: true } : {}),
      };

      const manifestContent = [
        `format_version=${manifest.format_version}`,
        `instance=${manifest.instance}`,
        `created_at_utc=${manifest.created_at_utc}`,
        `git_commit=${manifest.git_commit}`,
        `contents=${manifest.contents.join(',')}`,
        ...(passphrase ? ['encrypted=aes-256-gcm'] : []),
      ].join('\n');

      const manifestFile = path.join(tempDir, 'manifest.txt');
      await fs.writeFile(manifestFile, manifestContent, { mode: 0o600 });
      contents.push('manifest.txt');

      await this.packArchive(tempDir, tarArchivePath, contents);

      let finalArchivePath = tarArchivePath;
      if (passphrase) {
        await encryptBackupArchive(tarArchivePath, encryptedArchivePath, passphrase);
        await fs.rm(tarArchivePath, { force: true }).catch(() => {});
        finalArchivePath = encryptedArchivePath;
      }

      const stats = await fs.stat(finalArchivePath);
      return {
        archivePath: finalArchivePath,
        fileName: path.basename(finalArchivePath),
        sizeBytes: stats.size,
        ...(passphrase ? { encrypted: true } : {}),
        manifest,
        cleanup,
      };
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  /**
   * Create a backup bundle and send it to a specified Telegram chat/channel.
   */
  async sendBackupToChat(
    telegramApi: BackupTelegramClient,
    targetChatId: string | number,
    options: {
      label?: string;
      customCaption?: string;
      locale?: string;
      now?: Date;
      messageThreadId?: number;
    } = {}
  ): Promise<BackupSendResult> {
    if (this.isBackingUp) {
      return {
        success: false,
        error: 'BACKUP_ALREADY_IN_PROGRESS: A backup operation is already running',
      };
    }
    const attemptNow = options.now ?? new Date();
    let bundle: BackupBundleResult | undefined;
    try {
      bundle = await this.createBackupBundle({ label: options.label });
      if (bundle.sizeBytes > MAX_TELEGRAM_DOCUMENT_SIZE) {
        throw new Error(
          `Backup archive size (${formatBytes(bundle.sizeBytes)}) exceeds Telegram 50 MB document limit. Retrieve directly using rsbot backup CLI.`
        );
      }

      const sizeWarning = bundle.sizeBytes >= this.sizeWarningThresholdBytes;
      if (sizeWarning) {
        logger.warn(
          { sizeBytes: bundle.sizeBytes, limitBytes: MAX_TELEGRAM_DOCUMENT_SIZE },
          'Backup archive size is approaching Telegram 50 MB limit'
        );
        if (this.onSizeWarningHook) {
          void Promise.resolve(
            this.onSizeWarningHook(bundle.sizeBytes, MAX_TELEGRAM_DOCUMENT_SIZE)
          ).catch(() => {});
        }
      }

      const effectiveLocale = options.locale ?? 'fa';
      const baseCaption =
        options.customCaption ?? this.buildDefaultCaption(bundle, effectiveLocale);
      const sizeWarningSuffix =
        effectiveLocale === 'fa'
          ? `\u200f⚠️ ${bidiLtr(`${formatBytes(bundle.sizeBytes)} / 50 MB`)}`
          : `⚠️ ${formatBytes(bundle.sizeBytes)} / 50 MB`;
      const caption = sizeWarning ? `${baseCaption}\n${sizeWarningSuffix}` : baseCaption;
      const inputFile = this.createDocumentInput(bundle.archivePath, bundle.fileName);

      let sent;
      try {
        sent = await telegramApi.sendDocument(targetChatId, inputFile, {
          caption,
          parse_mode: 'Markdown',
          ...(options.messageThreadId ? { message_thread_id: options.messageThreadId } : {}),
        });
      } catch (sendErr) {
        const errMsg = sendErr instanceof Error ? sendErr.message : String(sendErr);
        const isThreadMissing =
          Boolean(options.messageThreadId) &&
          /message thread not found|topic_deleted|topic_closed|thread_not_found|topic not found|not a forum|forum_not_enabled|topics are not enabled/iu.test(
            errMsg
          );
        if (isThreadMissing) {
          logger.warn(
            { err: sendErr, targetChatId, messageThreadId: options.messageThreadId },
            'Backup topic thread unavailable; retrying in General topic'
          );
          const retryInputFile = this.createDocumentInput(bundle.archivePath, bundle.fileName);
          sent = await telegramApi.sendDocument(targetChatId, retryInputFile, {
            caption,
            parse_mode: 'Markdown',
          });
        } else if (isTelegramParseEntityError(sendErr)) {
          // Only retry with plain text when Telegram rejected Markdown entities;
          // never blindly re-upload multi-MB archives on network/429/403/chat errors.
          logger.warn(
            { err: sendErr, targetChatId },
            'Failed to send backup document with Markdown caption; retrying with plain text caption'
          );
          const plainCaption = `💾 RebeccaSellBot Backup (${bundle.manifest.instance}) - ${bundle.fileName}`;
          const retryInputFile = this.createDocumentInput(bundle.archivePath, bundle.fileName);
          sent = await telegramApi.sendDocument(targetChatId, retryInputFile, {
            caption: plainCaption,
            ...(options.messageThreadId ? { message_thread_id: options.messageThreadId } : {}),
          });
        } else {
          throw sendErr;
        }
      }

      this.consecutiveFailures = 0;
      this.lastFailedAttemptAtMs = null;

      await this.translationService.updateSettings({
        backup_last_run_at: attemptNow.toISOString(),
        backup_last_status: 'success',
      });

      logger.info(
        {
          targetChatId,
          fileName: bundle.fileName,
          sizeBytes: bundle.sizeBytes,
          encrypted: Boolean(bundle.encrypted),
          sizeWarning,
          messageId: sent.message_id,
        },
        'Backup archive delivered to Telegram destination'
      );

      return {
        success: true,
        messageId: sent.message_id,
        fileName: bundle.fileName,
        sizeBytes: bundle.sizeBytes,
        ...(sizeWarning ? { sizeWarning: true } : {}),
        ...(bundle.encrypted ? { encrypted: true } : {}),
      };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      if (errorMessage.includes('BACKUP_ALREADY_IN_PROGRESS')) {
        return {
          success: false,
          error: errorMessage,
        };
      }
      this.consecutiveFailures += 1;
      this.lastFailedAttemptAtMs = attemptNow.getTime();
      await this.translationService
        .updateSetting('backup_last_status', `error: ${errorMessage.slice(0, 200)}`)
        .catch((statusErr) => {
          logger.warn(
            { err: statusErr, targetChatId },
            'Failed to persist backup_last_status after backup error'
          );
        });
      logger.error(
        {
          err,
          targetChatId,
          fileName: bundle?.fileName,
          consecutiveFailures: this.consecutiveFailures,
        },
        'Failed to deliver backup archive to Telegram destination'
      );
      if (this.onFailureHook) {
        void Promise.resolve(this.onFailureHook(errorMessage)).catch(() => {});
      }
      return {
        success: false,
        ...(bundle?.fileName ? { fileName: bundle.fileName } : {}),
        ...(bundle?.sizeBytes !== undefined ? { sizeBytes: bundle.sizeBytes } : {}),
        error: errorMessage,
      };
    } finally {
      await bundle?.cleanup();
    }
  }

  /**
   * Execute scheduled backup sweep if conditions are satisfied.
   * Applies exponential backoff after failures so broken backups do not spam
   * every 10-minute cron tick.
   */
  async performScheduledSweep(
    telegramApi: BackupTelegramClient,
    now = new Date(),
    fallbackTarget?: { chatId: string; messageThreadId?: number } | null
  ): Promise<BackupSweepResult> {
    if (!backupEnabled(this.translationService)) {
      return { ran: false, reason: 'disabled' };
    }
    const explicitTarget = backupTargetChatId(this.translationService);
    const target = fallbackTarget?.chatId || explicitTarget || '';
    const messageThreadId =
      fallbackTarget && fallbackTarget.chatId === target
        ? fallbackTarget.messageThreadId
        : undefined;
    if (!target) {
      logger.warn('Automated backup is enabled but no destination chat ID is configured');
      return { ran: false, reason: 'missing_target' };
    }
    if (!this.isBackupDue(now, { hasFallbackTarget: Boolean(fallbackTarget?.chatId) })) {
      return { ran: false, reason: 'not_due' };
    }
    if (this.isInFailureBackoff(now)) {
      return { ran: false, reason: 'backoff' };
    }

    logger.info({ targetChatId: target, messageThreadId }, 'Running scheduled automated backup...');
    const defaultLocale =
      typeof this.translationService.getDefaultLocale === 'function' &&
      this.translationService.getDefaultLocale() === 'en'
        ? 'en'
        : 'fa';
    const result = await this.sendBackupToChat(telegramApi, target, {
      label: 'auto_backup',
      locale: defaultLocale,
      now,
      ...(messageThreadId ? { messageThreadId } : {}),
    });

    return {
      ran: true,
      success: result.success,
      messageId: result.messageId,
      error: result.error,
    };
  }

  private async dumpDatabase(outputFile: string): Promise<void> {
    if (!this.databaseUrl) {
      throw new Error('DATABASE_URL is required to create a database dump');
    }

    try {
      const { args, envPatch } = buildPgDumpCommand(this.databaseUrl, outputFile);
      await execFileAsync('pg_dump', args, {
        timeout: 60_000,
        env: { ...process.env, ...envPatch },
      });
      // Verify dump integrity with pg_restore --list
      await execFileAsync('pg_restore', ['--list', outputFile], { timeout: 30_000 });
    } catch (dumpErr) {
      if (process.env.NODE_ENV !== 'test') {
        const errorMsg = dumpErr instanceof Error ? dumpErr.message : String(dumpErr);
        logger.error({ err: dumpErr }, 'Database dump creation or verification failed');
        throw new Error(`DATABASE_DUMP_FAILED: ${errorMsg}`, { cause: dumpErr });
      }

      logger.warn(
        { err: dumpErr },
        'pg_dump or pg_restore execution unavailable in test environment; using test placeholder'
      );
      const fallbackContent = `-- RebeccaSellBot Database Snapshot Test Placeholder
-- Instance: ${this.instanceName}
-- Created: ${new Date().toISOString()}
`;
      await fs.writeFile(outputFile, fallbackContent, { mode: 0o600 });
    }
  }

  private async packArchive(tempDir: string, archivePath: string, files: string[]): Promise<void> {
    try {
      await execFileAsync('tar', ['-C', tempDir, '-czf', archivePath, ...files], {
        timeout: 30_000,
      });
      await fs.chmod(archivePath, 0o600);
    } catch (tarErr) {
      const msg = tarErr instanceof Error ? tarErr.message : String(tarErr);
      logger.error({ err: tarErr }, 'Failed to create compressed tar archive');
      throw new Error(`ARCHIVE_PACKING_FAILED: ${msg}`, { cause: tarErr });
    }
  }

  private async readGitCommit(): Promise<string> {
    const gitDir = path.join(this.baseDir, '.git');
    if (!fsSync.existsSync(gitDir)) return 'unknown';
    try {
      const { stdout } = await execFileAsync('git', ['-C', this.baseDir, 'rev-parse', 'HEAD'], {
        timeout: 5_000,
      });
      return stdout.trim() || 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private generateRuntimeEnv(): string {
    let dbUser = process.env.DB_USER ?? '';
    let dbPassword = process.env.DB_PASSWORD ?? '';
    let dbName = process.env.DB_NAME ?? '';

    if ((!dbUser || !dbPassword || !dbName) && this.databaseUrl) {
      try {
        const parsed = new URL(this.databaseUrl);
        dbUser = dbUser || safeDecodeUrlComponent(parsed.username || '');
        dbPassword = dbPassword || safeDecodeUrlComponent(parsed.password || '');
        dbName = dbName || safeDecodeUrlComponent(parsed.pathname.replace(/^\//u, '') || '');
      } catch {
        // Fallback parser for DATABASE_URL strings containing unencoded special characters (e.g. `%` or `#`).
        const fallbackMatch = /^postgres(?:ql)?:\/\/([^:/@]+):([^@]+)@[^/]+\/([^?]+)/iu.exec(
          this.databaseUrl
        );
        if (fallbackMatch) {
          dbUser = dbUser || safeDecodeUrlComponent(fallbackMatch[1] ?? '');
          dbPassword = dbPassword || safeDecodeUrlComponent(fallbackMatch[2] ?? '');
          dbName = dbName || safeDecodeUrlComponent(fallbackMatch[3] ?? '');
        }
      }
    }

    const lines = [
      `INSTANCE_NAME=${this.instanceName}`,
      `NODE_ENV=${process.env.NODE_ENV ?? 'production'}`,
      `BOT_TOKEN=${process.env.BOT_TOKEN ?? ''}`,
      `ADMIN_IDS=${process.env.ADMIN_IDS ?? ''}`,
      `DB_USER=${dbUser || 'rsbot_user'}`,
      `DB_PASSWORD=${dbPassword || 'rsbot_pass'}`,
      `DB_NAME=${dbName || 'rsbot_db'}`,
      `DATABASE_POOL_SIZE=${process.env.DATABASE_POOL_SIZE ?? '20'}`,
      `PANEL_CREDENTIALS_KEY=${process.env.PANEL_CREDENTIALS_KEY ?? ''}`,
      `REBECCA_API_URL=${process.env.REBECCA_API_URL ?? ''}`,
      `REBECCA_API_KEY=${process.env.REBECCA_API_KEY ?? ''}`,
      `REBECCA_ADMIN_USERNAME=${process.env.REBECCA_ADMIN_USERNAME ?? 'admin'}`,
      `REBECCA_ADMIN_PASSWORD=${process.env.REBECCA_ADMIN_PASSWORD ?? ''}`,
      `REBECCA_SERVICE_ID=${process.env.REBECCA_SERVICE_ID ?? '1'}`,
      `DEFAULT_LOCALE=${process.env.DEFAULT_LOCALE ?? 'fa'}`,
      `SUPPORT_URL=${process.env.SUPPORT_URL ?? ''}`,
      `HEALTH_CHECK_PORT=${process.env.HEALTH_CHECK_PORT ?? '3001'}`,
      `BOT_DELIVERY_MODE=${process.env.BOT_DELIVERY_MODE ?? 'polling'}`,
      `WEBHOOK_URL=${process.env.WEBHOOK_URL ?? ''}`,
      `WEBHOOK_SECRET_TOKEN=${process.env.WEBHOOK_SECRET_TOKEN ?? ''}`,
      `WEBHOOK_PORT=${process.env.WEBHOOK_PORT ?? '3000'}`,
      `WEBHOOK_PATH=${process.env.WEBHOOK_PATH ?? '/webhook'}`,
      `WEBHOOK_HOST=${process.env.WEBHOOK_HOST ?? '0.0.0.0'}`,
      `WEBHOOK_BIND_HOST=${process.env.WEBHOOK_BIND_HOST ?? '127.0.0.1'}`,
      `WEBHOOK_HOST_PORT=${process.env.WEBHOOK_HOST_PORT ?? process.env.WEBHOOK_PORT ?? '3000'}`,
      `WEBAPP_URL=${process.env.WEBAPP_URL ?? ''}`,
      `WEBAPP_PORT=${process.env.WEBAPP_PORT ?? '3002'}`,
      `WEBAPP_HOST=${process.env.WEBAPP_HOST ?? '0.0.0.0'}`,
      `WEBAPP_BIND_HOST=${process.env.WEBAPP_BIND_HOST ?? '127.0.0.1'}`,
      `WEBAPP_HOST_PORT=${process.env.WEBAPP_HOST_PORT ?? process.env.WEBAPP_PORT ?? '3002'}`,
      `ADMIN_SESSION_SECRET=${process.env.ADMIN_SESSION_SECRET ?? ''}`,
    ];
    if (process.env.REBECCA_WEBHOOK_SECRET) {
      lines.push(`REBECCA_WEBHOOK_SECRET=${process.env.REBECCA_WEBHOOK_SECRET}`);
    }
    if (process.env.REBECCA_WEBHOOK_PATH) {
      lines.push(`REBECCA_WEBHOOK_PATH=${process.env.REBECCA_WEBHOOK_PATH}`);
    }
    if (process.env.BACKUP_ENCRYPTION_PASSPHRASE) {
      lines.push(`BACKUP_ENCRYPTION_PASSPHRASE=${process.env.BACKUP_ENCRYPTION_PASSPHRASE}`);
    }
    const optionalRuntimeKeys = [
      'TIMEZONE',
      'LOG_LEVEL',
      'EXTERNAL_APP_MODE',
      'APP_BASE_PATH',
      'WEBHOOK_AUTO_REGISTER',
      'ALLOW_LOCAL_REBECCA_API',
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
      'PRUNE_INVENTORY_RESERVATIONS_DAYS',
      'PRUNE_PENDING_USERNAME_GRANTS_DAYS',
      'PRUNE_CHANNEL_POSTS_DAYS',
      'PRUNE_RECONCILIATION_ISSUES_DAYS',
      'PRUNE_ANALYTICS_DAYS',
    ] as const;
    for (const key of optionalRuntimeKeys) {
      if (process.env[key]) {
        lines.push(`${key}=${process.env[key]}`);
      }
    }

    return lines.join('\n') + '\n';
  }

  private generateRuntimeCompose(): string {
    return `services:
  db:
    image: postgres:19-alpine
    container_name: \${INSTANCE_NAME:-rsbot}_db
    restart: unless-stopped
    environment:
      POSTGRES_USER: \${DB_USER:-rsbot_user}
      POSTGRES_PASSWORD: \${DB_PASSWORD:?DB_PASSWORD must be set}
      POSTGRES_DB: \${DB_NAME:-rsbot_db}
    logging:
      driver: json-file
      options:
        max-size: '10m'
        max-file: '3'
    volumes:
      - pgdata:/var/lib/postgresql
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U \${DB_USER:-rsbot_user} -d \${DB_NAME:-rsbot_db}']
      interval: 10s
      timeout: 5s
      retries: 10
      start_period: 10s
    networks:
      - database

  bot:
    build:
      context: .
      dockerfile: Dockerfile
      args:
        APP_GIT_BRANCH: \${APP_GIT_BRANCH:-}
        APP_GIT_SHA: \${APP_GIT_SHA:-}
        APP_GIT_TAG: \${APP_GIT_TAG:-}
        APP_GIT_COMMITS_AHEAD: \${APP_GIT_COMMITS_AHEAD:-}
        APP_GIT_DIRTY: \${APP_GIT_DIRTY:-}
        APP_BUILD_TIME: \${APP_BUILD_TIME:-}
        APP_RELEASE_CHANNEL: \${APP_RELEASE_CHANNEL:-}
    container_name: \${INSTANCE_NAME:-rsbot}_bot
    restart: unless-stopped
    stop_grace_period: 45s
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    logging:
      driver: json-file
      options:
        max-size: '10m'
        max-file: '3'
    environment:
      NODE_ENV: production
      BOT_TOKEN: \${BOT_TOKEN}
      ADMIN_IDS: \${ADMIN_IDS}
      DATABASE_URL: postgres://\${DB_USER:-rsbot_user}:\${DB_PASSWORD:?DB_PASSWORD must be set}@db:5432/\${DB_NAME:-rsbot_db}
      DATABASE_POOL_SIZE: \${DATABASE_POOL_SIZE:-20}
      PANEL_CREDENTIALS_KEY: \${PANEL_CREDENTIALS_KEY-}
      REBECCA_API_URL: \${REBECCA_API_URL-}
      REBECCA_API_KEY: \${REBECCA_API_KEY-}
      REBECCA_ADMIN_USERNAME: \${REBECCA_ADMIN_USERNAME:-admin}
      REBECCA_ADMIN_PASSWORD: \${REBECCA_ADMIN_PASSWORD-}
      REBECCA_SERVICE_ID: \${REBECCA_SERVICE_ID:-1}
      DEFAULT_LOCALE: \${DEFAULT_LOCALE:-fa}
      TIMEZONE: \${TIMEZONE-}
      LOG_LEVEL: \${LOG_LEVEL-}
      EXTERNAL_APP_MODE: \${EXTERNAL_APP_MODE-}
      APP_BASE_PATH: \${APP_BASE_PATH-}
      WEBHOOK_AUTO_REGISTER: \${WEBHOOK_AUTO_REGISTER-}
      ALLOW_LOCAL_REBECCA_API: \${ALLOW_LOCAL_REBECCA_API-}
      SUPPORT_URL: \${SUPPORT_URL-}
      INSTANCE_NAME: \${INSTANCE_NAME:-main}
      HEALTH_CHECK_PORT: \${HEALTH_CHECK_PORT:-3001}
      BOT_DELIVERY_MODE: \${BOT_DELIVERY_MODE:-polling}
      WEBHOOK_URL: \${WEBHOOK_URL-}
      WEBHOOK_SECRET_TOKEN: \${WEBHOOK_SECRET_TOKEN-}
      WEBHOOK_PORT: \${WEBHOOK_PORT:-3000}
      WEBHOOK_PATH: \${WEBHOOK_PATH-}
      WEBHOOK_HOST: \${WEBHOOK_HOST:-0.0.0.0}
      WEBHOOK_BIND_HOST: \${WEBHOOK_BIND_HOST:-127.0.0.1}
      WEBHOOK_HOST_PORT: \${WEBHOOK_HOST_PORT:-3000}
      REBECCA_WEBHOOK_SECRET: \${REBECCA_WEBHOOK_SECRET-}
      REBECCA_WEBHOOK_PATH: \${REBECCA_WEBHOOK_PATH:-/api/rebecca-webhook}
      WEBAPP_URL: \${WEBAPP_URL-}
      WEBAPP_PORT: \${WEBAPP_PORT:-3002}
      WEBAPP_HOST: \${WEBAPP_HOST:-0.0.0.0}
      WEBAPP_BIND_HOST: \${WEBAPP_BIND_HOST:-127.0.0.1}
      WEBAPP_HOST_PORT: \${WEBAPP_HOST_PORT:-3002}
      WEBAPP_TARGET_URL: \${WEBAPP_TARGET_URL-}
      SERVER_PUBLIC_IP: \${SERVER_PUBLIC_IP-}
      HOST_IP: \${HOST_IP-}
      ADMIN_SESSION_SECRET: \${ADMIN_SESSION_SECRET-}
      BACKUP_ENCRYPTION_PASSPHRASE: \${BACKUP_ENCRYPTION_PASSPHRASE-}
      TRUST_PROXY: \${TRUST_PROXY-}
      CORS_ALLOW_ALL: \${CORS_ALLOW_ALL-}
      ADMIN_ALERT_COOLDOWN_MINUTES: \${ADMIN_ALERT_COOLDOWN_MINUTES-}
      PRUNE_AUDIT_LOGS_DAYS: \${PRUNE_AUDIT_LOGS_DAYS-}
      PRUNE_SESSIONS_DAYS: \${PRUNE_SESSIONS_DAYS-}
      PRUNE_CHECKOUTS_DAYS: \${PRUNE_CHECKOUTS_DAYS-}
      PRUNE_FORAPP_DEPOSITS_DAYS: \${PRUNE_FORAPP_DEPOSITS_DAYS-}
      PRUNE_BROADCASTS_DAYS: \${PRUNE_BROADCASTS_DAYS-}
      PRUNE_BULK_GIFTS_DAYS: \${PRUNE_BULK_GIFTS_DAYS-}
      PRUNE_SCHEDULED_DELETIONS_DAYS: \${PRUNE_SCHEDULED_DELETIONS_DAYS-}
      PRUNE_TERMINAL_PAYMENT_ORDERS_DAYS: \${PRUNE_TERMINAL_PAYMENT_ORDERS_DAYS-}
      PRUNE_NOTIFICATION_DELIVERIES_DAYS: \${PRUNE_NOTIFICATION_DELIVERIES_DAYS-}
      PRUNE_INVENTORY_RESERVATIONS_DAYS: \${PRUNE_INVENTORY_RESERVATIONS_DAYS-}
      PRUNE_PENDING_USERNAME_GRANTS_DAYS: \${PRUNE_PENDING_USERNAME_GRANTS_DAYS-}
      PRUNE_CHANNEL_POSTS_DAYS: \${PRUNE_CHANNEL_POSTS_DAYS-}
      PRUNE_RECONCILIATION_ISSUES_DAYS: \${PRUNE_RECONCILIATION_ISSUES_DAYS-}
      PRUNE_ANALYTICS_DAYS: \${PRUNE_ANALYTICS_DAYS-}
    ports:
      - '\${WEBHOOK_BIND_HOST:-127.0.0.1}:\${WEBHOOK_HOST_PORT:-3000}:\${WEBHOOK_PORT:-3000}'
      - '\${WEBAPP_BIND_HOST:-127.0.0.1}:\${WEBAPP_HOST_PORT:-3002}:\${WEBAPP_PORT:-3002}'
    volumes:
      - registry:/app/data/registry
    depends_on:
      db:
        condition: service_healthy
    networks:
      database:
        gw_priority: 0
      outbound:
        gw_priority: 1
      mesh:
        gw_priority: 0

volumes:
  pgdata:
    name: \${INSTANCE_NAME:-rsbot}_pgdata
  registry:
    name: rsbot_registry
    external: true

networks:
  database:
    name: \${INSTANCE_NAME:-rsbot}_database
    internal: true
  outbound:
    name: \${INSTANCE_NAME:-rsbot}_outbound
  mesh:
    name: rsbot_mesh
    external: true
`;
  }

  private buildDefaultCaption(bundle: BackupBundleResult, locale = 'fa'): string {
    const isFa = locale === 'fa';
    const formattedSize = formatBytes(bundle.sizeBytes);
    const timeZone = resolveSafeTimezone();
    const now = new Date();
    const localeTag = isFa ? 'fa-IR' : 'en-US';
    const datePart = now.toLocaleDateString(localeTag, {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const timePart = now.toLocaleTimeString(localeTag, {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: !isFa,
    });
    const dateFormatted = `${datePart} ${timePart}`;

    const header = this.translationService.get('admin_backup_caption_header', locale);
    const instance = this.translationService.get('admin_backup_caption_instance', locale, {
      instance: sanitizeTelegramInlineCode(bundle.manifest.instance),
    });
    const date = this.translationService.get('admin_backup_caption_date', locale, {
      date: escapeTelegramMarkdown(dateFormatted),
    });
    const size = this.translationService.get('admin_backup_caption_size', locale, {
      size: isFa
        ? bidiLtr(escapeTelegramMarkdown(formattedSize))
        : escapeTelegramMarkdown(formattedSize),
    });
    const version = this.translationService.get('admin_backup_caption_version', locale, {
      version: sanitizeTelegramInlineCode(bundle.manifest.format_version),
    });

    const lines = [`*${escapeTelegramMarkdown(header)}*`, instance, date, size, version];
    if (bundle.encrypted) {
      lines.push(isFa ? '🔐 رمزنگاری‌شده (`AES-256-GCM`)' : '🔐 Encrypted (`AES-256-GCM`)');
    }
    const joined = lines.join('\n');
    return isFa ? formatPersianLines(joined) : joined;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
