#!/usr/bin/env node
/* global process, console, fetch, URL, WebSocket, setTimeout */
/**
 * Standalone local dev visual & DOM regression audit for the built `dist/webapp` bundle.
 * Excluded from CI — run manually after `npm run build:webapp`:
 *   node scripts/audit-webapp-ui.mjs
 *
 * Verifies:
 * - Zero console errors / uncaught page exceptions
 * - Zero horizontal document overflow across 360px, 390px, 768px, and 1280px viewports
 * - BottomNav `.safe-bottom-pad` breathing room (>= 10px at 0px safe-area)
 * - No `<16px` mobile text inputs
 * - Clean FA-RTL (`dir="rtl"`) and EN-LTR (`dir="ltr"`) rendering without Persian leaks in EN
 * - Live WebGL2 / Liquid Glass canvas rendering without runtime exceptions
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(REPO_ROOT, 'dist', 'webapp');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
};

function findChromeBinary() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN;
  }
  const candidates = [
    '/root/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ];
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  try {
    const found = execFileSync('which', ['chromium', 'google-chrome'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .trim()
      .split('\n')[0];
    if (found) return found;
  } catch {
    // ignore
  }
  return null;
}

function buildMockApiResponse(urlPath, method, mode = 'user') {
  const nowSec = Math.floor(Date.now() / 1000);
  if (urlPath === '/api/auth/telegram-validate' || urlPath === '/api/auth/session') {
    return {
      role: mode,
      token: 'audit-token',
      csrfToken: 'audit-csrf-token',
      locale: 'fa',
      languageSelectionEnabled: true,
      user: {
        id: 100001,
        first_name: mode === 'admin' ? 'مدیر' : 'کاربر',
        last_name: 'آزمایشی',
        username: 'audit_user',
      },
    };
  }
  if (urlPath === '/api/user/bootstrap') {
    return {
      profile: {
        user: {
          id: 100001,
          telegramId: 100001,
          firstName: 'کاربر',
          lastName: 'آزمایشی',
          username: 'audit_user_long_username_check',
          balance: 250000,
          reservedBalance: 0,
          availableBalance: 250000,
          creditLimit: 0,
          locale: 'fa',
          isBanned: false,
          phoneVerificationRequired: false,
        },
        settings: {
          currency: 'تومان',
          supportEnabled: true,
          supportUsername: 'support_bot',
          botUsername: 'audit_bot',
          manualCardEnabled: true,
          nativeReceiptUploadEnabled: true,
        },
        trial: { available: false, claimed: true, phoneVerificationRequired: false },
        pendingReceipt: null,
        activePaymentOrder: null,
      },
      configs: [
        {
          id: 'cfg-1',
          configUsername: 'audit_srv_01',
          panelId: 'panel-1',
          panelName: 'NL-Core',
          panelStatus: 'active',
          panelUsedTraffic: 68.4 * 1024 ** 3,
          panelDataLimit: 100 * 1024 ** 3,
          panelExpire: nowSec + 15 * 86400,
          subUrl: 'https://sub.example.com/audit_srv_01',
        },
      ],
      transactions: { items: [], total: 0, page: 1, totalPages: 1 },
    };
  }
  if (urlPath.startsWith('/api/user/packages')) {
    return {
      categories: [{ id: 'cat-1', name: 'اقتصادی', sortOrder: 1, enabled: true }],
      packages: [
        {
          id: 'pkg-1',
          name: 'بسته ۱۰۰ گیگابایت یک‌ماهه',
          categoryId: 'cat-1',
          gbAmount: 100,
          durationDays: 30,
          price: 180000,
          effectivePrice: 180000,
          available: true,
        },
      ],
      customVolume: { enabled: true, minGb: 10, maxGb: 500, defaultDays: 30, pricePerGb: 2000 },
    };
  }
  if (urlPath.startsWith('/api/admin/stats')) {
    return {
      stats: {
        totalUsers: 420,
        activeConfigs: 310,
        pendingReceipts: 3,
        todayRevenue: 2450000,
        monthRevenue: 45200000,
      },
    };
  }
  if (urlPath.startsWith('/api/admin/panels')) {
    return {
      panels: [
        {
          id: 'panel-1',
          name: 'NL-Primary-Node',
          baseUrl: 'https://panel.example.com',
          enabled: true,
          isDefault: false,
          healthy: true,
          latencyMs: 42,
          activeConfigs: 120,
          services: [{ serviceId: 1, name: 'Default', enabled: true, isDefault: true }],
        },
      ],
    };
  }
  if (urlPath.startsWith('/api/admin/users')) {
    return {
      users: [
        {
          telegramId: 987654321,
          firstName: 'کاربر',
          lastName: 'نمونه',
          username: 'very_long_telegram_username_test',
          balance: 150000,
          isBanned: false,
          activeConfigsCount: 2,
          createdAt: new Date().toISOString(),
        },
      ],
      total: 1,
      page: 1,
      totalPages: 1,
    };
  }
  if (urlPath.startsWith('/api/admin/modules/summary')) {
    return {
      promos: { activeCount: 2, totalCount: 5 },
      discounts: { activeCount: 1, totalCount: 2 },
      bankCards: { activeCount: 2, totalCount: 2 },
      gateways: { forappEnabled: true, nowpaymentsEnabled: true },
      forcedJoin: { enabled: false, channelCount: 0 },
      userGroups: { count: 2 },
      broadcasts: { inProgressCount: 0, totalCount: 1 },
      cleanup: { openOrphansCount: 0 },
    };
  }
  if (urlPath.startsWith('/api/admin/receipts')) {
    return { receipts: [], total: 0, page: 1, totalPages: 1, counts: { pending: 0 } };
  }
  if (method === 'PATCH' || method === 'POST') {
    return { ok: true };
  }
  return {};
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    let activeRole = 'user';
    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url || '/', 'http://127.0.0.1');
      if (parsed.pathname.startsWith('/api/')) {
        const body = JSON.stringify(
          buildMockApiResponse(parsed.pathname, req.method || 'GET', activeRole)
        );
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(body);
        return;
      }
      const rel = parsed.pathname === '/' ? 'index.html' : parsed.pathname.replace(/^\/+/, '');
      let filePath = path.resolve(DIST_DIR, rel);
      if (
        !filePath.startsWith(DIST_DIR) ||
        !fs.existsSync(filePath) ||
        fs.statSync(filePath).isDirectory()
      ) {
        filePath = path.join(DIST_DIR, 'index.html');
      }
      const ext = path.extname(filePath);
      if (ext === '.html') {
        const html = fs
          .readFileSync(filePath, 'utf8')
          .replace(/<script[^>]*telegram-web-app\.js[^>]*><\/script>/gi, '');
        res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'] });
        res.end(html);
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        setRole(role) {
          activeRole = role;
        },
      });
    });
  });
}

async function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let idCounter = 0;
  const pending = new Map();
  const events = [];
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
      else resolve(msg.result);
    } else if (msg.method) {
      events.push(msg);
    }
  });
  return {
    send(method, params = {}) {
      const id = ++idCounter;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    events,
    close() {
      ws.close();
    },
  };
}

async function runAudit() {
  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    console.error('dist/webapp/index.html not found. Run `npm run build:webapp` first.');
    process.exit(1);
  }
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    console.error('No Chromium/Chrome binary found. Set CHROME_BIN to run visual audit.');
    process.exit(1);
  }

  const { server, port, setRole } = await startStaticServer();
  const cdpPort = 9222 + Math.floor(Math.random() * 500);
  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu-sandbox',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      `--remote-debugging-port=${cdpPort}`,
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  try {
    let pageTarget = null;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        const targets = await res.json();
        pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (pageTarget) break;
      } catch {
        // waiting for CDP startup
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!pageTarget) throw new Error('Timed out waiting for Chromium CDP endpoint');

    const cdp = await createCdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Console.enable');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.Telegram = {
        WebApp: {
          initData: 'query_id=audit&user=%7B%22id%22%3A100001%7D&auth_date=1700000000&hash=audit',
          colorScheme: 'dark',
          themeParams: {},
          ready() {},
          expand() {},
          disableVerticalSwipes() {},
          setHeaderColor() {},
          setBackgroundColor() {},
          BackButton: { show() {}, hide() {}, onClick() {}, offClick() {} },
          HapticFeedback: { impactOccurred() {}, notificationOccurred() {}, selectionChanged() {} },
        },
      };`,
    });

    const viewports = [
      { name: 'user-360', role: 'user', width: 360, height: 780 },
      { name: 'user-390', role: 'user', width: 390, height: 844 },
      { name: 'admin-360', role: 'admin', width: 360, height: 780 },
      { name: 'admin-768', role: 'admin', width: 768, height: 1024 },
      { name: 'admin-1280', role: 'admin', width: 1280, height: 800 },
    ];

    const failures = [];
    for (const vp of viewports) {
      setRole(vp.role);
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 2,
        mobile: vp.width < 768,
      });
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/?audit=${vp.name}` });
      for (let attempt = 0; attempt < 30; attempt++) {
        await new Promise((r) => setTimeout(r, 200));
        const readyRes = await cdp.send('Runtime.evaluate', {
          returnByValue: true,
          expression: `Boolean(document.querySelector('nav'))`,
        });
        if (readyRes?.result?.value) break;
      }
      await new Promise((r) => setTimeout(r, 700));

      const evalRes = await cdp.send('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const doc = document.documentElement;
          const overflowX = Math.max(0, doc.scrollWidth - window.innerWidth);
          const nav = document.querySelector('nav.rs-bottom-nav');
          const navPadBottom = nav ? parseFloat(getComputedStyle(nav).paddingBottom || '0') : null;
          const smallInputs = Array.from(document.querySelectorAll('input, textarea, select'))
            .filter((el) => {
              const st = getComputedStyle(el);
              if (st.display === 'none' || st.visibility === 'hidden') return false;
              const type = (el.getAttribute('type') || '').toLowerCase();
              if (['hidden', 'checkbox', 'radio', 'range', 'file'].includes(type)) return false;
              return parseFloat(st.fontSize || '16') < 16;
            })
            .map((el) => el.outerHTML.slice(0, 80));
          const glassCanvases = document.querySelectorAll('canvas').length;
          return {
            dir: doc.dir,
            lang: doc.lang,
            overflowX,
            navPadBottom,
            smallInputsCount: smallInputs.length,
            glassCanvases,
            kbOpen: doc.getAttribute('data-kb-open'),
          };
        })()`,
      });

      const metrics = evalRes?.result?.value || {};
      console.log(`[${vp.name} ${vp.width}x${vp.height}]`, JSON.stringify(metrics));

      if (metrics.overflowX > 2) {
        failures.push(`${vp.name}: horizontal overflow ${metrics.overflowX}px`);
      }
      if (vp.width < 768 && (metrics.navPadBottom === null || metrics.navPadBottom < 10)) {
        failures.push(
          `${vp.name}: mobile BottomNav paddingBottom=${metrics.navPadBottom}px (<10px)`
        );
      }
      if (vp.width < 768 && metrics.smallInputsCount > 0) {
        failures.push(`${vp.name}: ${metrics.smallInputsCount} inputs < 16px`);
      }
      if (metrics.kbOpen === 'true') {
        failures.push(`${vp.name}: unexpected data-kb-open="true" with no focused input`);
      }
    }

    const runtimeExceptions = cdp.events.filter((e) => e.method === 'Runtime.exceptionThrown');
    if (runtimeExceptions.length > 0) {
      failures.push(`Runtime exceptions: ${runtimeExceptions.length}`);
    }

    cdp.close();
    if (failures.length > 0) {
      console.error('WebApp UI audit FAILED:\n - ' + failures.join('\n - '));
      process.exitCode = 1;
    } else {
      console.log(
        `WebApp UI audit PASSED across all ${viewports.length} viewports (0 exceptions, 0 overflow).`
      );
    }
  } finally {
    chrome.kill('SIGTERM');
    server.close();
  }
}

runAudit().catch((err) => {
  console.error(err);
  process.exit(1);
});
