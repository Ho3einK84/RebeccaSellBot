import type { TranslationService } from './TranslationService.js';
import { deviceTutorialsDisabledOs, deviceTutorialsEnabled } from './FeatureSettings.js';

export type TutorialOs = 'android' | 'ios' | 'windows' | 'macos';
export type SmartConnectAppId =
  'happ' | 'v2rayng' | 'hiddify' | 'karing' | 'streisand' | 'v2box' | null;

export const TUTORIAL_OS_LIST: readonly TutorialOs[] = ['android', 'ios', 'windows', 'macos'];

export interface DeviceTutorialApp {
  id: string;
  os: TutorialOs;
  appName: string;
  smartConnectAppId: SmartConnectAppId;
  installUrl: string;
  stepsFa: string[];
  stepsEn: string[];
  recommended: boolean;
  enabled: boolean;
}

export const DEVICE_TUTORIALS_SETTING_KEY = 'device_tutorials_json';
export const MAX_DEVICE_TUTORIALS = 40;

const VALID_SMART_CONNECT_IDS = new Set([
  'happ',
  'v2rayng',
  'hiddify',
  'karing',
  'streisand',
  'v2box',
]);

/**
 * Verified Aurora-aligned recommended VPN clients & direct download links.
 * NOTE: Happ is NOT available on Google Play (`com.happproxy` is 404); Android uses the
 * official GitHub universal APK, and desktop platforms use official GitHub releases.
 */
export const DEFAULT_DEVICE_TUTORIALS: readonly DeviceTutorialApp[] = [
  // Android
  {
    id: 'android_happ',
    os: 'android',
    appName: 'Happ',
    smartConnectAppId: 'happ',
    installUrl: 'https://github.com/Happ-proxy/happ-android/releases/latest/download/Happ.apk',
    stepsFa: [
      'فایل نصب رسمی Happ (نسخهٔ APK از گیت‌هاب) را دانلود و نصب کنید (در صورت نمایش پیام مرورگر، مجوز نصب برنامه از منبع ناشناس را تأیید کنید).',
      'دکمهٔ «اتصال مستقیم» را بزنید یا لینک اشتراک را از بخش سرویس‌های من کپی کنید.',
      'در Happ آیکون + بالا را زده و «Paste from Clipboard» را انتخاب کنید، سپس دکمهٔ اتصال را بزنید.',
    ],
    stepsEn: [
      'Download and install the official Happ APK from GitHub (allow installing apps from unknown sources if prompted).',
      'Tap Smart Connect below or copy your subscription link from My Services.',
      'In Happ, tap + and choose Paste from Clipboard, then press Connect.',
    ],
    recommended: true,
    enabled: true,
  },
  {
    id: 'android_hiddify',
    os: 'android',
    appName: 'Hiddify',
    smartConnectAppId: 'hiddify',
    installUrl:
      'https://github.com/hiddify/hiddify-app/releases/latest/download/Hiddify-Android-universal.apk',
    stepsFa: [
      'فایل نصب Hiddify (نسخهٔ Universal APK) را دانلود، نصب و باز کنید.',
      'دکمهٔ «پروفایل جدید» (+) را زده و «افزودن از کلیپ‌بورد» را انتخاب کنید (یا از اتصال مستقیم استفاده کنید).',
      'دکمهٔ بزرگ اتصال در صفحهٔ اصلی را لمس کنید.',
    ],
    stepsEn: [
      'Download, install, and open the universal Hiddify Android APK.',
      'Tap New Profile (+) and select Add from Clipboard (or use Smart Connect).',
      'Tap the large Connect button on the home screen.',
    ],
    recommended: true,
    enabled: true,
  },
  {
    id: 'android_v2rayng',
    os: 'android',
    appName: 'v2rayNG',
    smartConnectAppId: 'v2rayng',
    installUrl: 'https://github.com/2dust/v2rayNG/releases/latest',
    stepsFa: [
      'آخرین نسخهٔ رسمی v2rayNG (فایل arm64-v8a یا universal) را از گیت‌هاب دانلود و نصب کنید.',
      'لینک اشتراک سرویس خود را کپی کنید یا از دکمهٔ اتصال مستقیم استفاده کنید.',
      'از منوی برنامه وارد «Subscription group setting» شوید، لینک را ثبت کرده، از منوی سه‌نقطه «Update subscription» بزنید و متصل شوید.',
    ],
    stepsEn: [
      'Download and install the latest v2rayNG APK (arm64-v8a or universal) from GitHub.',
      'Copy your subscription link or tap Smart Connect.',
      'Open Subscription group setting, add the URL, tap Update subscription from the menu, and connect.',
    ],
    recommended: true,
    enabled: true,
  },
  {
    id: 'android_karing',
    os: 'android',
    appName: 'Karing',
    smartConnectAppId: 'karing',
    installUrl: 'https://github.com/KaringX/karing/releases/latest',
    stepsFa: [
      'آخرین فایل APK برنامهٔ Karing را از صفحهٔ رسمی گیت‌هاب دانلود و نصب کنید.',
      'لینک اشتراک را کپی کنید یا دکمهٔ اتصال مستقیم را بزنید.',
      'در Karing وارد بخش «Add Profile» شده و لینک اشتراک را ثبت کنید، سپس کلید اتصال را فعال نمایید.',
    ],
    stepsEn: [
      'Download and install the latest Karing Android APK from GitHub.',
      'Copy your subscription link or tap Smart Connect.',
      'Open Add Profile in Karing, import your subscription link, and toggle Connect.',
    ],
    recommended: true,
    enabled: true,
  },
  // iOS
  {
    id: 'ios_happ',
    os: 'ios',
    appName: 'Happ',
    smartConnectAppId: 'happ',
    installUrl: 'https://apps.apple.com/app/happ-proxy-utility/id6504287215',
    stepsFa: [
      'اپلیکیشن Happ Proxy Utility را از App Store نصب کنید.',
      'لینک اشتراک را کپی کنید یا دکمهٔ «اتصال مستقیم» را بزنید.',
      'اجازهٔ افزودن VPN Configuration در iOS را تأیید کرده و متصل شوید.',
    ],
    stepsEn: [
      'Install Happ Proxy Utility from the App Store.',
      'Copy your subscription URL or use the Smart Connect button.',
      'Allow the iOS VPN configuration prompt and tap Connect.',
    ],
    recommended: true,
    enabled: true,
  },
  {
    id: 'ios_streisand',
    os: 'ios',
    appName: 'Streisand',
    smartConnectAppId: 'streisand',
    installUrl: 'https://apps.apple.com/app/streisand/id6450534064',
    stepsFa: [
      'برنامهٔ Streisand را از App Store دریافت کنید.',
      'لینک اشتراک را کپی کنید، در Streisand علامت + و «Import from Clipboard» را بزنید.',
      'یکی از سرورها را انتخاب کرده و کلید اتصال را فعال کنید.',
    ],
    stepsEn: [
      'Install Streisand from the App Store.',
      'Copy your subscription link, tap + in Streisand and choose Import from Clipboard.',
      'Select a server and toggle Connect.',
    ],
    recommended: true,
    enabled: true,
  },
  {
    id: 'ios_hiddify',
    os: 'ios',
    appName: 'Hiddify',
    smartConnectAppId: 'hiddify',
    installUrl: 'https://apps.apple.com/app/hiddify-proxy-vpn/id6596777532',
    stepsFa: [
      'برنامهٔ Hiddify را از App Store نصب کنید.',
      'گزینهٔ + و «Add from Clipboard» را انتخاب کنید تا لینک اشتراک وارد شود.',
      'دکمهٔ اتصال را بزنید و مجوز VPN را تأیید کنید.',
    ],
    stepsEn: [
      'Install Hiddify from the App Store.',
      'Tap + and choose Add from Clipboard to import your subscription.',
      'Press Connect and confirm the iOS VPN prompt.',
    ],
    recommended: true,
    enabled: true,
  },
  {
    id: 'ios_karing',
    os: 'ios',
    appName: 'Karing',
    smartConnectAppId: 'karing',
    installUrl: 'https://apps.apple.com/app/karing/id6472431552',
    stepsFa: [
      'برنامهٔ Karing را از App Store نصب کنید.',
      'لینک اشتراک را کپی کنید یا از دکمهٔ اتصال مستقیم استفاده کنید.',
      'در Karing گزینهٔ «Add Profile» را انتخاب کرده، مجوز VPN را تأیید و متصل شوید.',
    ],
    stepsEn: [
      'Install Karing from the App Store.',
      'Copy your subscription link or use Smart Connect.',
      'Choose Add Profile in Karing, allow the VPN configuration, and connect.',
    ],
    recommended: true,
    enabled: true,
  },
  {
    id: 'ios_v2box',
    os: 'ios',
    appName: 'V2Box',
    smartConnectAppId: 'v2box',
    installUrl: 'https://apps.apple.com/app/v2box-v2ray-client/id6446814690',
    stepsFa: [
      'برنامهٔ V2Box را از App Store نصب کنید.',
      'در تب Configs علامت + بالا را بزنید و «Add Subscription» یا «Import v2ray uri from clipboard» را انتخاب کنید.',
      'یکی از سرورها را لمس کرده و کلید اتصال را در صفحهٔ اصلی فعال کنید.',
    ],
    stepsEn: [
      'Install V2Box from the App Store.',
      'In the Configs tab tap + and select Add Subscription (or use Smart Connect).',
      'Select a server and slide to connect on the home screen.',
    ],
    recommended: false,
    enabled: true,
  },
  // Windows
  {
    id: 'windows_happ',
    os: 'windows',
    appName: 'Happ Desktop',
    smartConnectAppId: 'happ',
    installUrl:
      'https://github.com/Happ-proxy/happ-desktop/releases/latest/download/setup-Happ.x64.exe',
    stepsFa: [
      'فایل نصب رسمی Happ Desktop برای ویندوز (x64) را دانلود و اجرا کنید.',
      'لینک اشتراک را کپی کرده و در برنامه با گزینهٔ Import Subscription اضافه کنید.',
      'حالت System Proxy یا TUN را فعال کرده و دکمهٔ Connect را بزنید.',
    ],
    stepsEn: [
      'Download and install the official Happ Desktop (x64) installer for Windows.',
      'Copy your subscription link and import it into Happ Desktop.',
      'Enable System Proxy or TUN mode and click Connect.',
    ],
    recommended: true,
    enabled: true,
  },
  {
    id: 'windows_hiddify',
    os: 'windows',
    appName: 'Hiddify',
    smartConnectAppId: 'hiddify',
    installUrl:
      'https://github.com/hiddify/hiddify-app/releases/latest/download/Hiddify-Windows-Setup-x64.exe',
    stepsFa: [
      'فایل نصب Hiddify برای ویندوز (x64) را دانلود و نصب کنید.',
      'روی «New Profile» کلیک کرده و «Add from Clipboard» را بزنید.',
      'دکمهٔ اتصال را بزنید تا پروکسی سیستم خودکار تنظیم شود.',
    ],
    stepsEn: [
      'Download and install Hiddify (x64) for Windows.',
      'Click New Profile and select Add from Clipboard.',
      'Click Connect to configure your proxy automatically.',
    ],
    recommended: true,
    enabled: true,
  },
  {
    id: 'windows_v2rayn',
    os: 'windows',
    appName: 'v2rayN',
    smartConnectAppId: null,
    installUrl: 'https://github.com/2dust/v2rayN/releases/latest/download/v2rayN-windows-64.zip',
    stepsFa: [
      'فایل v2rayN-windows-64.zip را دانلود و در یک پوشه استخراج کنید، سپس v2rayN.exe را اجرا نمایید.',
      'از منوی Subscription group لینک اشتراک را ثبت کرده و «Update subscription without proxy» را بزنید.',
      'سرور دلخواه را انتخاب و پایین پنجره گزینهٔ «Set system proxy» (یا Enable Tun) را فعال کنید.',
    ],
    stepsEn: [
      'Download and extract v2rayN-windows-64.zip, then launch v2rayN.exe.',
      'Add your subscription link under Subscription group and click Update subscription without proxy.',
      'Select a server and enable Set system proxy (or Enable Tun) at the bottom bar.',
    ],
    recommended: true,
    enabled: true,
  },
  {
    id: 'windows_karing',
    os: 'windows',
    appName: 'Karing',
    smartConnectAppId: 'karing',
    installUrl: 'https://github.com/KaringX/karing/releases/latest',
    stepsFa: [
      'نسخهٔ ویندوز (windows_x64.exe) برنامهٔ Karing را از گیت‌هاب دانلود و نصب کنید.',
      'لینک اشتراک را کپی کنید و در Karing از بخش Add Profile اضافه کنید.',
      'حالت TUN یا System Proxy را روشن کرده و متصل شوید.',
    ],
    stepsEn: [
      'Download and install Karing for Windows (windows_x64.exe) from GitHub.',
      'Copy your subscription link and import it via Add Profile in Karing.',
      'Enable System Proxy or TUN mode and click Connect.',
    ],
    recommended: true,
    enabled: true,
  },
  // macOS
  {
    id: 'macos_happ',
    os: 'macos',
    appName: 'Happ',
    smartConnectAppId: 'happ',
    installUrl:
      'https://github.com/Happ-proxy/happ-desktop/releases/latest/download/Happ.macOS.universal.dmg',
    stepsFa: [
      'فایل DMG یونیورسال Happ را دانلود و به پوشهٔ Applications منتقل کنید (برای مک‌های Apple Silicon از App Store نیز در دسترس است).',
      'لینک اشتراک خود را کپی کرده یا از دکمهٔ اتصال مستقیم استفاده کنید.',
      'پروفایل را وارد کرده و کلید اتصال را فعال کنید.',
    ],
    stepsEn: [
      'Download the universal Happ macOS DMG and move it to Applications (also available on the App Store for Apple Silicon).',
      'Copy your subscription link or click Smart Connect.',
      'Import the profile and press Connect.',
    ],
    recommended: true,
    enabled: true,
  },
  {
    id: 'macos_hiddify',
    os: 'macos',
    appName: 'Hiddify',
    smartConnectAppId: 'hiddify',
    installUrl: 'https://github.com/hiddify/hiddify-app/releases/latest/download/Hiddify-MacOS.dmg',
    stepsFa: [
      'فایل DMG برنامهٔ Hiddify را دانلود و در پوشه Applications کپی کنید.',
      'با گزینهٔ + لینک اشتراک را از کلیپ‌بورد اضافه کنید.',
      'دکمهٔ اتصال را بزنید تا اتصال برقرار شود.',
    ],
    stepsEn: [
      'Download the Hiddify DMG and move it to Applications.',
      'Click + to import your subscription link from clipboard.',
      'Click Connect to start the tunnel.',
    ],
    recommended: true,
    enabled: true,
  },
  {
    id: 'macos_streisand',
    os: 'macos',
    appName: 'Streisand',
    smartConnectAppId: 'streisand',
    installUrl: 'https://apps.apple.com/app/streisand/id6450534064',
    stepsFa: [
      'برنامهٔ Streisand را از App Store روی مک (Apple Silicon) نصب کنید.',
      'لینک اشتراک را کپی و از گزینهٔ Import from Clipboard وارد کنید.',
      'سرور مورد نظر را انتخاب کرده و متصل شوید.',
    ],
    stepsEn: [
      'Install Streisand from the Mac App Store (Apple Silicon).',
      'Copy your subscription link and choose Import from Clipboard.',
      'Select a server and toggle Connect.',
    ],
    recommended: true,
    enabled: true,
  },
  {
    id: 'macos_karing',
    os: 'macos',
    appName: 'Karing',
    smartConnectAppId: 'karing',
    installUrl: 'https://github.com/KaringX/karing/releases/latest',
    stepsFa: [
      'فایل DMG یونیورسال Karing را از گیت‌هاب دانلود و نصب کنید (یا از App Store دریافت نمایید).',
      'لینک اشتراک را کپی کرده و در بخش Add Profile وارد کنید.',
      'سرور را انتخاب و کلید اتصال را فعال کنید.',
    ],
    stepsEn: [
      'Download and install the universal Karing macOS DMG from GitHub (or install from the App Store).',
      'Copy your subscription link and import it under Add Profile.',
      'Select a server and toggle Connect.',
    ],
    recommended: true,
    enabled: true,
  },
  {
    id: 'macos_v2rayn',
    os: 'macos',
    appName: 'v2rayN',
    smartConnectAppId: null,
    installUrl: 'https://github.com/2dust/v2rayN/releases/latest/download/v2rayN-macos-arm64.dmg',
    stepsFa: [
      'فایل DMG برنامهٔ v2rayN (Apple Silicon) را دانلود و نصب کنید.',
      'از منوی Subscription group لینک اشتراک را اضافه کرده و Update subscription بزنید.',
      'سرور را انتخاب کرده و گزینهٔ Set system proxy را فعال نمایید.',
    ],
    stepsEn: [
      'Download and install the v2rayN macOS DMG (Apple Silicon).',
      'Add your subscription link under Subscription group and update subscriptions.',
      'Select a server and enable Set system proxy.',
    ],
    recommended: false,
    enabled: true,
  },
];

const DEAD_TUTORIAL_URL_REPLACEMENTS: ReadonlyArray<{
  match: RegExp;
  replacement: string;
}> = [
  {
    // Happ was removed from Google Play (returns HTTP 404)
    match: /^https?:\/\/play\.google\.com\/store\/apps\/details\?id=com\.happproxy\b/iu,
    replacement: 'https://github.com/Happ-proxy/happ-android/releases/latest/download/Happ.apk',
  },
  {
    // happ.su/main/download returns HTTP 404
    match: /^https?:\/\/(?:www\.)?happ\.su\/main\/download\/?$/iu,
    replacement: 'https://github.com/Happ-proxy/happ-desktop/releases/latest',
  },
];

function sanitizeTutorialUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  for (const rule of DEAD_TUTORIAL_URL_REPLACEMENTS) {
    if (rule.match.test(trimmed)) {
      return rule.replacement;
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    // reject invalid URL
  }
  return '';
}

function sanitizeSteps(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .map((s) => s.trim().slice(0, 400))
    .slice(0, 12);
}

export function normalizeDeviceTutorialItem(raw: unknown): DeviceTutorialApp | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id =
    typeof r.id === 'string'
      ? r.id
          .trim()
          .replace(/[^a-zA-Z0-9_-]/gu, '')
          .slice(0, 40)
      : '';
  const os = typeof r.os === 'string' ? (r.os.trim().toLowerCase() as TutorialOs) : null;
  const appName = typeof r.appName === 'string' ? r.appName.trim().slice(0, 60) : '';
  if (!id || !os || !TUTORIAL_OS_LIST.includes(os) || !appName) return null;

  const rawSmartId =
    typeof r.smartConnectAppId === 'string' ? r.smartConnectAppId.trim().toLowerCase() : null;
  const smartConnectAppId: SmartConnectAppId =
    rawSmartId && VALID_SMART_CONNECT_IDS.has(rawSmartId)
      ? (rawSmartId as SmartConnectAppId)
      : null;

  const installUrl = sanitizeTutorialUrl(r.installUrl);
  const stepsFa = sanitizeSteps(r.stepsFa);
  const stepsEn = sanitizeSteps(r.stepsEn);
  if (stepsFa.length === 0 && stepsEn.length === 0) return null;

  return {
    id,
    os,
    appName,
    smartConnectAppId,
    installUrl,
    stepsFa: stepsFa.length > 0 ? stepsFa : stepsEn,
    stepsEn: stepsEn.length > 0 ? stepsEn : stepsFa,
    recommended: Boolean(r.recommended),
    enabled: r.enabled !== false,
  };
}

export function parseDeviceTutorialsJson(raw: string | undefined): DeviceTutorialApp[] {
  if (!raw || !raw.trim()) {
    return DEFAULT_DEVICE_TUTORIALS.map((item) => ({
      ...item,
      stepsFa: [...item.stepsFa],
      stepsEn: [...item.stepsEn],
    }));
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return DEFAULT_DEVICE_TUTORIALS.map((item) => ({
        ...item,
        stepsFa: [...item.stepsFa],
        stepsEn: [...item.stepsEn],
      }));
    }
    const seen = new Set<string>();
    const normalized: DeviceTutorialApp[] = [];
    for (const entry of parsed) {
      const item = normalizeDeviceTutorialItem(entry);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      normalized.push(item);
      if (normalized.length >= MAX_DEVICE_TUTORIALS) break;
    }
    return normalized;
  } catch {
    return DEFAULT_DEVICE_TUTORIALS.map((item) => ({
      ...item,
      stepsFa: [...item.stepsFa],
      stepsEn: [...item.stepsEn],
    }));
  }
}

export class TutorialService {
  constructor(private readonly translationService: TranslationService) {}

  isEnabled(): boolean {
    return deviceTutorialsEnabled(this.translationService);
  }

  getDisabledOs(): TutorialOs[] {
    return deviceTutorialsDisabledOs(this.translationService);
  }

  hasActiveTutorials(): boolean {
    if (!this.isEnabled()) return false;
    return this.listTutorials({ includeDisabled: false }).length > 0;
  }

  listActiveOs(): TutorialOs[] {
    if (!this.isEnabled()) return [];
    const active = this.listTutorials({ includeDisabled: false });
    const present = new Set(active.map((item) => item.os));
    return TUTORIAL_OS_LIST.filter((os) => present.has(os));
  }

  listTutorials(options: { os?: TutorialOs; includeDisabled?: boolean } = {}): DeviceTutorialApp[] {
    if (!options.includeDisabled && !this.isEnabled()) {
      return [];
    }
    const disabledOsSet = options.includeDisabled ? null : new Set(this.getDisabledOs());
    const raw = this.translationService.getSetting(DEVICE_TUTORIALS_SETTING_KEY, '');
    const all = parseDeviceTutorialsJson(raw);
    return all.filter((item) => {
      if (!options.includeDisabled) {
        if (!item.enabled) return false;
        if (disabledOsSet?.has(item.os)) return false;
      }
      if (options.os && item.os !== options.os) return false;
      return true;
    });
  }

  getTutorialById(id: string): DeviceTutorialApp | undefined {
    return this.listTutorials({ includeDisabled: true }).find((t) => t.id === id);
  }

  async updateSettings(patch: {
    enabled?: boolean;
    disabledOs?: readonly string[];
  }): Promise<{ enabled: boolean; disabledOs: TutorialOs[] }> {
    const updates: Record<string, string> = {};
    if (typeof patch.enabled === 'boolean') {
      updates.device_tutorials_enabled = patch.enabled ? 'true' : 'false';
    }
    if (Array.isArray(patch.disabledOs)) {
      const cleaned = Array.from(
        new Set(
          patch.disabledOs
            .map((os) => String(os).trim().toLowerCase())
            .filter((os): os is TutorialOs => TUTORIAL_OS_LIST.includes(os as TutorialOs))
        )
      );
      updates.device_tutorials_disabled_os = cleaned.join(',');
    }
    if (Object.keys(updates).length > 0) {
      await this.translationService.updateSettings(updates);
    }
    return {
      enabled: this.isEnabled(),
      disabledOs: this.getDisabledOs(),
    };
  }

  async saveTutorials(items: unknown[]): Promise<DeviceTutorialApp[]> {
    if (!Array.isArray(items) || items.length > MAX_DEVICE_TUTORIALS) {
      throw new Error('INVALID_TUTORIALS_LIST');
    }
    const seen = new Set<string>();
    const validated: DeviceTutorialApp[] = [];
    for (const entry of items) {
      const item = normalizeDeviceTutorialItem(entry);
      if (!item) {
        throw new Error('INVALID_TUTORIAL_ITEM');
      }
      if (seen.has(item.id)) {
        throw new Error('DUPLICATE_TUTORIAL_ID');
      }
      seen.add(item.id);
      validated.push(item);
    }
    await this.translationService.updateSettings({
      [DEVICE_TUTORIALS_SETTING_KEY]: JSON.stringify(validated),
    });
    return validated;
  }

  async resetToDefaults(): Promise<DeviceTutorialApp[]> {
    await this.translationService.updateSettings({
      [DEVICE_TUTORIALS_SETTING_KEY]: '',
    });
    return this.listTutorials({ includeDisabled: true });
  }
}
