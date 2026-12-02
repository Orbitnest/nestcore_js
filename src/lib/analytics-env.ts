/**
 * Environment helpers for analytics: runtime detection, device info, campaign
 * (UTM) parsing and React Navigation route names. Nothing here imports
 * react-native or any storage package. React Native modules are passed in by
 * the app and only described structurally.
 */

/** `platform` values the ingestion API accepts. */
export type AnalyticsPlatform = 'web' | 'react-native' | 'ios' | 'android' | 'node' | 'flutter' | 'unknown';

/**
 * Key/value storage for analytics state (anonymous id, session, install
 * flags, campaign). Sync (`localStorage`, a `StorageAdapter`, MMKV) or async
 * (`@react-native-async-storage/async-storage`): pass `AsyncStorage` as is.
 */
export interface AnalyticsStorage {
  getItem(key: string): string | null | undefined | Promise<string | null | undefined>;
  setItem(key: string, value: string): unknown;
  removeItem?(key: string): unknown;
}

/** The parts of React Native's `AppState` the SDK uses. */
export interface AppStateLike {
  currentState?: string | null;
  addEventListener(type: 'change', listener: (state: string) => void): { remove(): void } | void;
  removeEventListener?(type: 'change', listener: (state: string) => void): void;
}

/** The parts of React Native's `Platform` the SDK uses. */
export interface PlatformModuleLike {
  OS: string;
  Version?: string | number;
  isPad?: boolean;
  constants?: Record<string, unknown>;
}

/** The parts of React Native's `Dimensions` the SDK uses. */
export interface DimensionsLike {
  get(dim: 'screen' | 'window'): { width: number; height: number };
}

/** React Native's global `ErrorUtils`. */
export interface ErrorUtilsLike {
  getGlobalHandler(): ((error: unknown, isFatal?: boolean) => void) | undefined | null;
  setGlobalHandler(handler: (error: unknown, isFatal?: boolean) => void): void;
}

export interface DeviceInfo {
  model?: string;
  os?: string;
  os_version?: string;
  brand?: string;
  is_tablet?: boolean;
  locale?: string;
  timezone?: string;
  screen_width?: number;
  screen_height?: number;
}

/** Campaign fields, as passed to `setCampaign`. */
export interface CampaignParams {
  source?: string;
  medium?: string;
  campaign?: string;
  content?: string;
  term?: string;
  gclid?: string;
}

type AnyGlobal = Record<string, any>;
const g = (): AnyGlobal => globalThis as AnyGlobal;

/** True inside React Native (and Expo native, not Expo web). */
export function isReactNative(): boolean {
  try {
    return g().navigator?.product === 'ReactNative';
  } catch {
    return false;
  }
}

/** True in a browser page (not React Native, not a server). */
export function isBrowser(): boolean {
  try {
    return typeof g().window !== 'undefined' && typeof g().document !== 'undefined' && !isReactNative();
  } catch {
    return false;
  }
}

/** Event `platform`: an explicit string wins, then the RN `Platform` module, then detection. */
export function resolvePlatform(
  explicit: AnalyticsPlatform | undefined,
  platformModule: PlatformModuleLike | undefined,
  reactNative: boolean,
): AnalyticsPlatform {
  if (explicit) return explicit;
  const os = platformModule?.OS;
  if (os === 'ios' || os === 'android') return os;
  if (os === 'web') return 'web';
  if (reactNative || platformModule) return 'react-native';
  if (isBrowser()) return 'web';
  return typeof g().process?.versions?.node === 'string' ? 'node' : 'unknown';
}

// Server-side limits (DeviceInfoDto). A longer value would reject the whole
// event, so oversized strings are left out instead of sent.
const DEVICE_LIMITS: Record<string, number> = {
  model: 100, os: 50, os_version: 30, brand: 50, locale: 20, timezone: 20,
};

function str(v: unknown): string | undefined {
  if (typeof v === 'string' && v) return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}

function intlInfo(): { locale?: string; timezone?: string } {
  try {
    const o = Intl.DateTimeFormat().resolvedOptions();
    return { locale: o.locale, timezone: o.timeZone };
  } catch {
    return {};
  }
}

function browserOs(nav: AnyGlobal): string | undefined {
  const hint = str(nav.userAgentData?.platform);
  if (hint) return hint;
  const ua: string = typeof nav.userAgent === 'string' ? nav.userAgent : '';
  if (/Android/i.test(ua)) return 'Android';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Mac OS X|Macintosh/i.test(ua)) return 'macOS';
  if (/CrOS/i.test(ua)) return 'Chrome OS';
  if (/Linux/i.test(ua)) return 'Linux';
  return undefined;
}

/** Whatever device details are cheap to read here. Never throws. */
export function collectDeviceInfo(opts: {
  platformModule?: PlatformModuleLike;
  dimensions?: DimensionsLike;
  browser: boolean;
}): DeviceInfo | undefined {
  try {
    const info: DeviceInfo = {};
    const { locale, timezone } = intlInfo();
    const nav: AnyGlobal = g().navigator ?? {};
    const pm = opts.platformModule;

    if (pm) {
      const c = (pm.constants ?? {}) as AnyGlobal;
      info.os = pm.OS === 'ios' ? 'iOS' : pm.OS === 'android' ? 'Android' : str(pm.OS);
      info.os_version = str(c.Release) ?? str(c.osVersion) ?? str(pm.Version);
      info.model = str(c.Model) ?? str(c.model);
      info.brand = str(c.Brand) ?? str(c.Manufacturer) ?? (pm.OS === 'ios' ? 'Apple' : undefined);
      if (pm.isPad === true || c.interfaceIdiom === 'pad') info.is_tablet = true;
    } else if (opts.browser) {
      info.os = browserOs(nav);
    }

    info.locale = (opts.browser ? str(nav.language) : undefined) ?? locale;
    info.timezone = timezone;

    let size: { width: number; height: number } | undefined;
    if (opts.dimensions) {
      try { size = opts.dimensions.get('screen'); } catch { /* ignore */ }
    } else if (opts.browser && g().screen) {
      size = { width: g().screen.width, height: g().screen.height };
    }
    if (size && Number.isFinite(size.width) && Number.isFinite(size.height)) {
      info.screen_width = Math.round(size.width);
      info.screen_height = Math.round(size.height);
      // Android has no cheap tablet flag: 600dp on the short side is the usual line.
      if (pm?.OS === 'android' && info.is_tablet === undefined) {
        info.is_tablet = Math.min(size.width, size.height) >= 600;
      }
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(info)) {
      if (v === undefined) continue;
      if (typeof v === 'string' && v.length > (DEVICE_LIMITS[k] ?? 100)) continue;
      out[k] = v;
    }
    return Object.keys(out).length ? (out as DeviceInfo) : undefined;
  } catch {
    return undefined;
  }
}

/** Query-string parser that works in React Native (whose `URL` lacks `searchParams` in older versions). */
export function parseQuery(input: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  let q = input;
  const qi = q.indexOf('?');
  if (qi >= 0) q = q.slice(qi + 1);
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(q)) return out; // a URL without a query
  const hi = q.indexOf('#');
  if (hi >= 0) q = q.slice(0, hi);
  for (const part of q.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rawKey = eq >= 0 ? part.slice(0, eq) : part;
    const rawVal = eq >= 0 ? part.slice(eq + 1) : '';
    const key = safeDecode(rawKey).trim().toLowerCase();
    if (key && !(key in out)) out[key] = safeDecode(rawVal).trim();
  }
  return out;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

const CAMPAIGN_KEYS: Array<[keyof CampaignParams, string]> = [
  ['source', 'utm_source'],
  ['medium', 'utm_medium'],
  ['campaign', 'utm_campaign'],
  ['content', 'utm_content'],
  ['term', 'utm_term'],
  ['gclid', 'gclid'],
];

/** Campaign fields from a URL or a raw query/referrer string (`utm_*` and `gclid`). */
export function parseCampaign(input: string, depth = 0): CampaignParams {
  const q = parseQuery(input);
  // A Play install referrer is a bare query string, sometimes URL-encoded once more.
  if (depth < 2 && !CAMPAIGN_KEYS.some(([, key]) => key in q) && /%3D/i.test(input)) {
    const decoded = safeDecode(input);
    if (decoded !== input) return parseCampaign(decoded, depth + 1);
  }
  const out: CampaignParams = {};
  for (const [field, key] of CAMPAIGN_KEYS) {
    const v = q[key];
    if (v) out[field] = v.slice(0, 200);
  }
  return out;
}

/** Campaign → the `utm_*` / `gclid` super-properties added to events. */
export function campaignToProps(c: CampaignParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [field, key] of CAMPAIGN_KEYS) {
    const v = c[field];
    if (typeof v === 'string' && v) out[key] = v.slice(0, 200);
  }
  return out;
}

/** True when a campaign has a source, medium, campaign name or click id. */
export function hasCampaign(c: CampaignParams): boolean {
  return CAMPAIGN_KEYS.some(([field]) => typeof c[field] === 'string' && !!c[field]);
}

/**
 * Name of the focused route in a React Navigation state (`onStateChange`'s
 * argument or `navigationRef.getRootState()`), following nested navigators.
 */
export function getActiveRouteName(state: unknown): string | undefined {
  let s = state as { index?: number; routes?: Array<{ name?: string; state?: unknown }> } | undefined;
  let name: string | undefined;
  for (let depth = 0; s && Array.isArray(s.routes) && s.routes.length && depth < 20; depth++) {
    const route = s.routes[typeof s.index === 'number' ? s.index : s.routes.length - 1];
    if (!route) break;
    if (typeof route.name === 'string') name = route.name;
    s = route.state as typeof s;
  }
  return name;
}
