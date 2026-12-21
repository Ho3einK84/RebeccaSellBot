import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';
import { collectBuildVersionInfo } from '../scripts/version-info.mjs';

const appVersionInfo = collectBuildVersionInfo({
  repoRoot: path.resolve(import.meta.dirname, '..'),
});

export default defineConfig({
  plugins: [react(), tailwindcss()],
  root: path.resolve(import.meta.dirname),
  base: './',
  define: {
    __APP_VERSION_INFO__: JSON.stringify(appVersionInfo),
  },
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
    },
  },
  build: {
    outDir: path.resolve(import.meta.dirname, '../dist/webapp'),
    emptyOutDir: true,
    target: ['es2020', 'chrome90', 'safari14'],
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              priority: 40,
              test: /\/node_modules\/(?:react|react-dom|scheduler)\//,
            },
            {
              name: 'vendor-query',
              priority: 30,
              test: /\/node_modules\/@tanstack\//,
            },
            {
              name: 'vendor-icons',
              priority: 30,
              test: /\/node_modules\/lucide-react\//,
            },
            {
              name: 'vendor-qr',
              priority: 30,
              test: /\/node_modules\/qrcode\//,
            },
            {
              name: 'vendor-glass',
              priority: 20,
              includeDependenciesRecursively: false,
              test: /\/node_modules\/@ui-sdk\/|\/shared\/components\/liquid-glass\//,
            },
            {
              name: 'locale-fa',
              priority: 20,
              test: /\/shared\/i18n\/locales\/core-fa\.ts/,
            },
            {
              name: 'locale-en',
              priority: 20,
              test: /\/shared\/i18n\/locales\/core-en\.ts/,
            },
            {
              name: 'locale-admin-fa',
              priority: 20,
              test: /\/shared\/i18n\/locales\/admin-fa\.ts/,
            },
            {
              name: 'locale-admin-en',
              priority: 20,
              test: /\/shared\/i18n\/locales\/admin-en\.ts/,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3002',
        changeOrigin: true,
      },
    },
  },
});
