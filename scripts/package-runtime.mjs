import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const { Buffer, Uint32Array, console, process } = globalThis;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const releaseDir = path.join(repoRoot, 'dist', 'release');
const MAX_ZIP_BYTES = 32 * 1024 * 1024; // Rebecca External Apps 32 MiB artifact ceiling
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

// Standard IEEE 802.3 CRC-32 table for ZIP local headers & central directory
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let bit = 0; bit < 8; bit += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Deterministic, zero-dependency ZIP archive creator (DEFLATE level 9).
 * Uses normalized forward-slash paths, POSIX 0644 permissions, and a fixed DOS
 * timestamp so repeated runs produce reproducible archives and SHA-256 digests.
 */
function buildZipArchive(entries) {
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  // Fixed DOS timestamp: 2026-01-01 00:00:00
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawData = entry.data;
    const checksum = crc32(rawData);
    const deflated = zlib.deflateRawSync(rawData, { level: 9 });
    const useDeflate = deflated.length < rawData.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : rawData;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Version made by: UNIX + 2.0
    centralHeader.writeUInt16LE(20, 6); // Version needed to extract
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra length
    centralHeader.writeUInt16LE(0, 32); // Comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number start
    centralHeader.writeUInt16LE(0, 36); // Internal file attributes
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // External POSIX attributes
    centralHeader.writeUInt32LE(offset, 42); // Relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4); // Number of this disk
  eocd.writeUInt16LE(0, 6); // Disk where central directory starts
  eocd.writeUInt16LE(sorted.length, 8); // Total entries on this disk
  eocd.writeUInt16LE(sorted.length, 10); // Total entries
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // Comment length

  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

function collectFilesRecursive(baseDir, zipPrefix, options = {}) {
  const entries = [];
  const skipDirs = new Set(options.skipDirs ?? []);
  const skipExt = new Set(options.skipExtensions ?? []);

  function walk(currentDir, relativePrefix) {
    const dirEntries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const item of dirEntries) {
      if (item.name.startsWith('.DS_Store')) continue;
      const absPath = path.join(currentDir, item.name);
      const relPath = relativePrefix ? `${relativePrefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        if (skipDirs.has(relPath) || skipDirs.has(item.name)) continue;
        walk(absPath, relPath);
      } else if (item.isFile()) {
        const ext = path.extname(item.name).toLowerCase();
        if (skipExt.has(ext)) continue;
        entries.push({
          name: `${zipPrefix}/${relPath}`.replace(/\\/gu, '/'),
          data: fs.readFileSync(absPath),
        });
      }
    }
  }

  walk(baseDir, '');
  return entries;
}

/**
 * Produce a clean runtime-only package.json with production dependencies and
 * runtime scripts (`start`, `db:migrate`), stripping build/dev tooling.
 */
function buildRuntimePackageJson(rootPkg) {
  return {
    name: rootPkg.name,
    version: rootPkg.version,
    private: true,
    description: rootPkg.description,
    type: rootPkg.type ?? 'module',
    license: rootPkg.license,
    homepage: rootPkg.homepage,
    repository: rootPkg.repository,
    engines: rootPkg.engines,
    scripts: {
      start: 'node dist/index.js',
      'db:migrate': 'node dist/infra/migrate.js',
    },
    dependencies: rootPkg.dependencies ?? {},
  };
}

/**
 * Produce a matching runtime-only package-lock.json so `npm ci --omit=dev`
 * succeeds cleanly against the sanitized runtime package.json without any
 * lockfile sync errors or devDependencies bloat.
 */
function buildRuntimePackageLock(rootLock, runtimePkg) {
  const filteredPackages = {};
  const sourcePackages = rootLock.packages ?? {};

  for (const [pkgPath, meta] of Object.entries(sourcePackages)) {
    if (pkgPath === '') {
      filteredPackages[''] = {
        name: runtimePkg.name,
        version: runtimePkg.version,
        license: runtimePkg.license,
        dependencies: runtimePkg.dependencies,
        ...(runtimePkg.engines ? { engines: runtimePkg.engines } : {}),
      };
      continue;
    }
    if (meta && (meta.dev === true || meta.devOptional === true)) {
      continue;
    }
    filteredPackages[pkgPath] = meta;
  }

  return {
    name: runtimePkg.name,
    version: runtimePkg.version,
    lockfileVersion: rootLock.lockfileVersion ?? 3,
    requires: rootLock.requires ?? true,
    packages: filteredPackages,
  };
}

/**
 * Load an Ed25519 private key from `RELEASE_SIGNING_PRIVATE_KEY`.
 * Accepts PEM, base64-encoded PEM, base64 PKCS#8 DER, or raw 32-byte seed (hex/base64).
 */
function parseEd25519PrivateKey(rawKey) {
  const trimmed = rawKey.trim().replace(/\\n/gu, '\n');
  if (trimmed.includes('BEGIN PRIVATE KEY')) {
    return crypto.createPrivateKey({ key: trimmed, format: 'pem' });
  }

  if (/^[0-9a-f]{64}$/iu.test(trimmed)) {
    const der = Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(trimmed, 'hex')]);
    return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  }

  const decoded = Buffer.from(trimmed, 'base64');
  const decodedUtf8 = decoded.toString('utf8');
  if (decodedUtf8.includes('BEGIN PRIVATE KEY')) {
    return crypto.createPrivateKey({ key: decodedUtf8, format: 'pem' });
  }
  if (decoded.length === 32) {
    const der = Buffer.concat([ED25519_PKCS8_PREFIX, decoded]);
    return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  }
  if (decoded.length === 64) {
    const der = Buffer.concat([ED25519_PKCS8_PREFIX, decoded.subarray(0, 32)]);
    return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  }

  return crypto.createPrivateKey({ key: decoded, format: 'der', type: 'pkcs8' });
}

function main() {
  const requiredPaths = [
    'package.json',
    'package-lock.json',
    'dist/index.js',
    'dist/infra/migrate.js',
    'dist/webapp/index.html',
    'drizzle/0000_initial_schema.sql',
    'drizzle/meta/_journal.json',
  ];
  for (const rel of requiredPaths) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(
        `Missing required build artifact: ${rel}. Run "npm run build" before "npm run package:runtime".`
      );
    }
  }

  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const rootLock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
  const version = String(rootPkg.version ?? '').trim();
  if (!version) {
    throw new Error('package.json is missing a valid version');
  }

  const runtimePkg = buildRuntimePackageJson(rootPkg);
  const runtimeLock = buildRuntimePackageLock(rootLock, runtimePkg);

  const zipEntries = [
    ...collectFilesRecursive(path.join(repoRoot, 'dist'), 'dist', {
      skipDirs: ['release'],
      skipExtensions: ['.map'],
    }),
    ...collectFilesRecursive(path.join(repoRoot, 'drizzle'), 'drizzle'),
    {
      name: 'package.json',
      data: Buffer.from(`${JSON.stringify(runtimePkg, null, 2)}\n`, 'utf8'),
    },
    {
      name: 'package-lock.json',
      data: Buffer.from(`${JSON.stringify(runtimeLock, null, 2)}\n`, 'utf8'),
    },
  ];

  for (const extraFile of ['LICENSE', 'README.md', '.env.example']) {
    const abs = path.join(repoRoot, extraFile);
    if (fs.existsSync(abs)) {
      zipEntries.push({
        name: extraFile,
        data: fs.readFileSync(abs),
      });
    }
  }

  fs.mkdirSync(releaseDir, { recursive: true });
  for (const existing of fs.readdirSync(releaseDir)) {
    fs.rmSync(path.join(releaseDir, existing), { recursive: true, force: true });
  }

  const zipFileName = `rebeccasellbot-${version}.zip`;
  const zipPath = path.join(releaseDir, zipFileName);
  const zipBuffer = buildZipArchive(zipEntries);

  if (zipBuffer.length > MAX_ZIP_BYTES) {
    throw new Error(
      `Runtime bundle ${zipFileName} (${zipBuffer.length} bytes) exceeds Rebecca 32 MiB limit (${MAX_ZIP_BYTES} bytes).`
    );
  }

  fs.writeFileSync(zipPath, zipBuffer);
  const sha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');

  const manifest = {
    version,
    file: zipFileName,
    size: zipBuffer.length,
    sha256,
    node_minimum: '22',
    postgres_minimum: '15',
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const manifestPath = path.join(releaseDir, 'manifest.json');
  fs.writeFileSync(manifestPath, manifestBytes);

  const rawSigningKey = process.env.RELEASE_SIGNING_PRIVATE_KEY?.trim();
  const isPrerelease = version.includes('-');
  const requireSignature =
    process.env.REQUIRE_RELEASE_SIGNATURE === '1' ||
    (process.env.CI === 'true' && !isPrerelease && process.env.REQUIRE_RELEASE_SIGNATURE !== '0');
  let signed = false;
  if (rawSigningKey) {
    const privateKey = parseEd25519PrivateKey(rawSigningKey);
    const signature = crypto.sign(null, manifestBytes, privateKey).toString('base64');
    fs.writeFileSync(path.join(releaseDir, 'manifest.json.sig'), `${signature}\n`, 'utf8');
    signed = true;
  } else if (requireSignature) {
    throw new Error(
      `RELEASE_SIGNING_PRIVATE_KEY is required to sign stable release v${version} (set REQUIRE_RELEASE_SIGNATURE=0 only for local unsigned dry-runs).`
    );
  }

  const sizeKiB = (zipBuffer.length / 1024).toFixed(1);
  console.log(
    `Packaged runtime release: ${zipFileName} (${sizeKiB} KiB, ${zipEntries.length} files, sha256=${sha256.slice(0, 12)}..., signed=${signed})`
  );
  if (!signed) {
    console.log(
      'Note: RELEASE_SIGNING_PRIVATE_KEY is unset; skipped manifest.json.sig generation.'
    );
  }
}

main();
