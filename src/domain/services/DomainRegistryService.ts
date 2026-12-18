import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../../infra/logger.js';

const INSTANCE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface DomainRegistryRecord {
  instance: string;
  domain: string;
  url: string;
  target: string;
  hostPort?: number;
  updatedAt: string;
}

const DEFAULT_REGISTRY_CACHE_TTL_MS = 3_000;

export interface DomainRegistryOptions {
  enabled?: boolean;
}

export class DomainRegistryService {
  private readonly registryDir: string;
  private readonly cacheTtlMs: number;
  private readonly enabled: boolean;
  private cachedRecords: DomainRegistryRecord[] | null = null;
  private cachedDirMtimeMs: number | null = null;
  private cacheExpiresAt = 0;

  constructor(
    registryDir = '/app/data/registry',
    cacheTtlMs = DEFAULT_REGISTRY_CACHE_TTL_MS,
    options?: DomainRegistryOptions
  ) {
    this.registryDir = registryDir;
    this.cacheTtlMs = Math.max(0, cacheTtlMs);
    this.enabled = options?.enabled !== false;
    if (this.enabled) {
      this.ensureDirectory();
    }
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public invalidateCache(): void {
    this.cachedRecords = null;
    this.cachedDirMtimeMs = null;
    this.cacheExpiresAt = 0;
  }

  public getRegistryDir(): string {
    return this.registryDir;
  }

  private ensureDirectory(): void {
    try {
      if (!fs.existsSync(this.registryDir)) {
        fs.mkdirSync(this.registryDir, { recursive: true });
      }
    } catch (err) {
      logger.warn({ err, dir: this.registryDir }, 'Could not create domain registry directory');
    }
  }

  public register(record: Omit<DomainRegistryRecord, 'updatedAt'>): boolean {
    if (!this.enabled) return false;
    this.ensureDirectory();
    const normalizedDomain = record.domain.toLowerCase().trim();
    const filePath = this.resolveInstanceFilePath(record.instance);
    const fullRecord: DomainRegistryRecord = {
      ...record,
      domain: normalizedDomain,
      updatedAt: new Date().toISOString(),
    };

    const tempPath = `${filePath}.tmp.${crypto.randomUUID()}`;
    try {
      fs.writeFileSync(tempPath, JSON.stringify(fullRecord, null, 2), 'utf8');
      fs.renameSync(tempPath, filePath);
      this.invalidateCache();
      logger.info(
        { instance: fullRecord.instance, domain: fullRecord.domain, target: fullRecord.target },
        'Registered domain in multi-instance registry'
      );
      return true;
    } catch (err) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {
        // Best-effort temp cleanup
      }
      logger.error({ err, filePath }, 'Failed to write domain registry file');
      return false;
    }
  }

  public unregister(instance: string): void {
    if (!this.enabled) return;
    const filePath = this.resolveInstanceFilePath(instance);
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        this.invalidateCache();
        logger.info({ instance }, 'Unregistered domain from multi-instance registry');
      }
    } catch (err) {
      logger.error({ err, filePath }, 'Failed to delete domain registry file');
    }
  }

  private resolveInstanceFilePath(instance: string): string {
    if (!INSTANCE_NAME_RE.test(instance) || instance.includes('..')) {
      throw new Error('INVALID_REGISTRY_INSTANCE');
    }
    const baseDir = path.resolve(this.registryDir);
    const resolved = path.resolve(baseDir, `${instance}.json`);
    if (!resolved.startsWith(`${baseDir}${path.sep}`)) {
      throw new Error('INVALID_REGISTRY_INSTANCE');
    }
    return resolved;
  }

  public getAll(): DomainRegistryRecord[] {
    if (!this.enabled) return [];
    this.ensureDirectory();
    try {
      if (!fs.existsSync(this.registryDir)) {
        this.invalidateCache();
        return [];
      }
      const now = Date.now();
      let dirMtimeMs: number | null = null;
      try {
        dirMtimeMs = fs.statSync(this.registryDir).mtimeMs;
      } catch {
        dirMtimeMs = null;
      }
      if (
        this.cacheTtlMs > 0 &&
        this.cachedRecords !== null &&
        now < this.cacheExpiresAt &&
        dirMtimeMs !== null &&
        this.cachedDirMtimeMs === dirMtimeMs
      ) {
        return this.cachedRecords;
      }

      const files = fs.readdirSync(this.registryDir);
      const records: DomainRegistryRecord[] = [];
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        try {
          const content = fs.readFileSync(path.join(this.registryDir, file), 'utf8');
          const data = JSON.parse(content) as DomainRegistryRecord;
          if (data && data.instance && data.domain && data.target) {
            records.push({
              instance: data.instance,
              domain: data.domain.toLowerCase().trim(),
              url: data.url,
              target: data.target,
              hostPort: data.hostPort,
              updatedAt: data.updatedAt,
            });
          }
        } catch {
          // Ignore corrupt or incomplete JSON files
        }
      }
      this.cachedRecords = records;
      this.cachedDirMtimeMs = dirMtimeMs;
      this.cacheExpiresAt = now + this.cacheTtlMs;
      return records;
    } catch (err) {
      logger.warn({ err, dir: this.registryDir }, 'Could not read domain registry directory');
      return [];
    }
  }

  public findByDomain(domain: string): DomainRegistryRecord | null {
    const normalized = domain.toLowerCase().trim();
    const all = this.getAll();
    return all.find((r) => r.domain === normalized) ?? null;
  }

  public isDomainAllowed(domain: string): boolean {
    return this.findByDomain(domain) !== null;
  }
}
