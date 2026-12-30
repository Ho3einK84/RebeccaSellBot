import esbuild from 'esbuild';
import { readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { collectBuildVersionInfo } from './version-info.mjs';

const PRESERVED_DIST_ENTRIES = new Set(['webapp', 'release']);

async function cleanStaleBackendDist(distDir) {
  try {
    const entries = await readdir(distDir, { withFileTypes: true });
    await Promise.all(
      entries
        .filter((entry) => !PRESERVED_DIST_ENTRIES.has(entry.name))
        .map((entry) => rm(path.join(distDir, entry.name), { recursive: true, force: true }))
    );
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return;
    }
    throw err;
  }
}

async function listTypeScriptFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) return listTypeScriptFiles(entryPath);
      return entry.isFile() && entry.name.endsWith('.ts') ? [entryPath] : [];
    })
  );
  return files.flat();
}

await cleanStaleBackendDist('dist');
const entryPoints = await listTypeScriptFiles('src');

const enableSourcemap =
  process.env.RSBOT_SOURCEMAP !== undefined
    ? process.env.RSBOT_SOURCEMAP === '1' || process.env.RSBOT_SOURCEMAP === 'true'
    : process.env.NODE_ENV !== 'production';

await esbuild.build({
  entryPoints,
  outdir: 'dist',
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: enableSourcemap,
  logLevel: 'warning',
});

const buildVersionInfo = collectBuildVersionInfo();
await writeFile(
  path.resolve('dist', 'build-info.json'),
  `${JSON.stringify(buildVersionInfo, null, 2)}\n`,
  'utf8'
);
