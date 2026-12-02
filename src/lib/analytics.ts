import type { HttpClient } from './client';
import type { ApiResult, ApiError } from '../types';
import { memoryAdapter } from './storage-adapters';
import { SDK_VERSION_TAG } from './version';
import {
  type AnalyticsPlatform,
  type AnalyticsStorage,
  type AppStateLike,
  type CampaignParams,
  type DeviceInfo,
  type DimensionsLike,
  type ErrorUtilsLike,
  type PlatformModuleLike,
  campaignToProps,
  collectDeviceInfo,
  getActiveRouteName,
  hasCampaign,
  isBrowser,
  isReactNative,
  parseCampaign,
  resolvePlatform,
} from './analytics-env';

export type {
  AnalyticsPlatform,
  AnalyticsStorage,
  AppStateLike,
  CampaignParams,
  DeviceInfo,
  DimensionsLike,
  ErrorUtilsLike,
  PlatformModuleLike,
} from './analytics-env';
export { getActiveRouteName, parseCampaign } from './analytics-env';

export interface AnalyticsEvent {
  event_id: string;
  event: string;
  anonymous_id: string;
  platform: AnalyticsPlatform;
  timestamp: string;
  session_id?: string;
  user_id?: string;
  app_id?: string;
  sdk_version?: string;
  app_version?: string;
  properties?: Record<string, unknown>;
  device_info?: DeviceInfo;
}

/** One rejected event in an ingestion response. */
export interface IngestionError {
  /** The event's `event_id`, or null when it had no usable one. */
  event_id: string | null;
  /** Position of the event in the flushed batch. */
  index?: number;
  /** Machine-readable reason, e.g. `missing:event_id`, `too_long:event`, `duplicate`. */
  reason: string;
}

export interface IngestionResult {
  accepted: number;
  rejected: number;
  errors: IngestionError[];
}

/** Response of `POST /api/analytics/attribution/apple-ads`. */
export interface AppleAdsAttributionResult {
  attributed: boolean;
  /** True when Apple has no answer yet: call `sendAppleAdsToken` again on a later launch. */
  retry: boolean;
  attribution?: Record<string, unknown>;
  /** Set by the SDK when the token was already sent on this install (no request made). */
  already_sent?: boolean;
}

export interface AnalyticsOptions {
  /**
   * Automatic events, on by default in browsers and React Native (never on a
   * server): `first_open` (once per install), `app_open` (start and each
   * return to the foreground), `session_start` / `session_end`, campaign
   * capture from the page URL and, in browsers, `install_attribution`.
   */
  autoTrack?: boolean;
  /**
   * Browsers: send `screen_view` for the first page and each client-side
   * route change (`history.pushState` / `replaceState` / `popstate`). Defaults
   * to `autoTrack`. Turn it off if you call `screen()` yourself.
   */
  trackPageViews?: boolean;
  /** Send uncaught errors and unhandled rejections as `crash` events. Off by default. */
  captureErrors?: boolean;
  /** Log every batch result (accepted / rejected / reasons) and transport failures to the console. */
  debug?: boolean;
  /** Your app's version, sent as `app_version` on every event (max 30 chars). */
  appVersion?: string;
  /**
   * Where the anonymous id, session and install flags are kept. Browsers use
   * `localStorage` by default. In React Native pass `AsyncStorage` (from
   * `@react-native-async-storage/async-storage`) or any sync/async store with
   * `getItem` / `setItem` / `removeItem`.
   */
  storage?: AnalyticsStorage;
  /** React Native `AppState`: foreground/background drive `app_open`, sessions and flushing. */
  appState?: AppStateLike;
  /**
   * The event `platform`. Pass React Native's `Platform` module to send
   * `ios` / `android` plus OS, version and model in `device_info`, or a string
   * to force a value. Default: `web` in browsers, `react-native` in React Native.
   */
  platform?: AnalyticsPlatform | PlatformModuleLike;
  /** React Native `Dimensions`, for `device_info.screen_width` / `screen_height`. */
  dimensions?: DimensionsLike;
  /** React Native `ErrorUtils` for `captureErrors`. Default: the global `ErrorUtils`. */
  errorUtils?: ErrorUtilsLike;
  /** Milliseconds between automatic flushes. Default 5000. */
  flushInterval?: number;
  /** Events per request (max 500). Default 50. */
  maxBatchSize?: number;
  /** @internal Clock override for tests. */
  now?: () => number;
}

const MAX_BATCH_SIZE_CAP = 500;
const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_FLUSH_INTERVAL = 5000;
/** Cap on events kept for retry while the API is unreachable. */
const MAX_QUEUE = 1000;
/** Browsers cap keepalive request bodies at 64 KB. */
const KEEPALIVE_BYTES = 60_000;
/** 30 min of inactivity or background ends a session (analytics_projects.session_timeout_mins). */
const SESSION_TIMEOUT_MS = 30 * 60 * 1000;
/** Campaign super-properties last this long. */
const CAMPAIGN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** The API rejects timestamps more than 30 days old; stay inside that. */
const MAX_BACKDATE_MS = 29 * 24 * 60 * 60 * 1000;
/** How long to wait for an async store before running without it. */
const STORAGE_TIMEOUT_MS = 5000;
/** Async stores: write the session's last activity at most this often (always on background). */
const ACTIVITY_WRITE_MS = 5000;
/** Automatically captured errors per client, so an error loop can't flood the queue. */
const MAX_CAPTURED_ERRORS = 25;

// Device-wide keys (shared with 0.10 and earlier, so returning visitors keep their id).
const ANON_KEY = 'nestcore_anonymous_id';
const SESSION_ID_KEY = 'nestcore_session_id';
const SESSION_TS_KEY = 'nestcore_session_last_activity';
const SESSION_START_KEY = 'nestcore_session_started_at';
/** Keys written before the OrbitNest → NestCore rename, migrated on first read. */
const LEGACY_KEYS: Record<string, string> = {
  [ANON_KEY]: 'orbitnest_anonymous_id',
  [SESSION_ID_KEY]: 'orbitnest_session_id',
  [SESSION_TS_KEY]: 'orbitnest_session_last_activity',
};

/** Anonymous ids created by this JS runtime (not loaded from an earlier launch). */
const createdAnonIds = new Set<string>();

function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Web Crypto without randomUUID (older Safari, some RN polyfills): RFC 4122 v4
  // from 16 strong random bytes rather than the predictable Math.random().
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  // Last resort (React Native without a crypto polyfill).
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** `localStorage`, only if it's actually usable (SSR and private mode expose-or-throw). */
function usableLocalStorage(): AnalyticsStorage | null {
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (!ls) return null;
    const probe = '__nestcore_ls_probe__';
    ls.setItem(probe, '1');
    ls.removeItem(probe);
    return ls;
  } catch {
    return null;
  }
}

function isPromiseLike(v: unknown): v is PromiseLike<unknown> {
  return !!v && typeof (v as { then?: unknown }).then === 'function';
}

function toInt(v: string | null | undefined): number {
  const n = parseInt(v ?? '', 10);
  return Number.isFinite(n) ? n : 0;
}

function errorProps(error: unknown): Record<string, unknown> {
  if (error instanceof Error || (error && typeof (error as Error).message === 'string')) {
    const e = error as Error;
    return {
      error_type: typeof e.name === 'string' && e.name ? e.name : 'Error',
      error_message: e.message,
      ...(typeof e.stack === 'string' && e.stack ? { stack_trace: e.stack } : {}),
    };
  }
  let message: string;
  try {
    message = typeof error === 'string' ? error : JSON.stringify(error) ?? String(error);
  } catch {
    message = String(error);
  }
  return { error_type: 'Error', error_message: message };
}

interface SessionState {
  id: string;
  startedAt: number;
  lastActivity: number;
}

interface CampaignRecord {
  props: Record<string, string>;
  expiresAt: number;
  sessionId?: string;
}

type Stored = Record<string, string | null>;

/**
 * Product analytics: batched events to `POST /api/analytics/events` with the
 * project anon key. Never throws into the app: failures come back as
 * `{ error }` from `flush()` / `sendAppleAdsToken()` and are logged only with
 * `debug: true`.
 */
export class AnalyticsClient {
  private readonly storage: AnalyticsStorage | null;
  private readonly platform: AnalyticsPlatform;
  private readonly appVersion: string | undefined;
  private readonly flushInterval: number;
  private readonly maxBatchSize: number;
  private readonly debug: boolean;
  private readonly autoTrack: boolean;
  private readonly trackPageViews: boolean;
  private readonly browser: boolean;
  private readonly reactNative: boolean;
  private readonly deviceInfo: DeviceInfo | undefined;
  private readonly now: () => number;
  private readonly keys: { firstOpen: string; install: string; appleAds: string; campaign: string; pendingCrash: string };

  private anonymousId: string;
  private readonly provisionalAnonId: string;
  private readonly pendingSessionId = generateUuid();
  private anonExisted = false;
  private syncStorage = true;
  private ready = false;
  private readonly readyPromise: Promise<void>;
  private readonly afterReady: Array<() => void> = [];

  private session: SessionState | null = null;
  private lastActivityWrite = 0;
  private campaign: CampaignRecord | null = null;
  private superProps: Record<string, string> = {};
  private firstOpenDone = false;
  private installAttributionDone = false;
  private appleAdsDone: string | null = null;

  private inBackground = false;
  private lastPagePath: string | undefined;
  private lastRouteName: string | undefined;
  private capturedErrors = 0;
  /** event_id of a fatal crash kept in storage until a flush delivers it. */
  private pendingCrashId: string | null = null;
  private readonly cleanups: Array<() => void> = [];

  private userId: string | undefined;
  private queue: AnalyticsEvent[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private batchFlushQueued = false;
  private inflight: Promise<ApiResult<IngestionResult>> | null = null;

  constructor(
    private readonly client: HttpClient,
    options: AnalyticsOptions = {},
    internal: { fallbackStorage?: AnalyticsStorage } = {},
  ) {
    const platformModule = typeof options.platform === 'object' && options.platform ? options.platform : undefined;
    const explicitPlatform = typeof options.platform === 'string' ? options.platform : undefined;

    this.now = options.now ?? (() => Date.now());
    this.browser = isBrowser();
    this.reactNative = !this.browser && (isReactNative() || !!options.appState || !!platformModule);
    this.platform = resolvePlatform(explicitPlatform, platformModule, this.reactNative);
    this.appVersion = options.appVersion ? options.appVersion.slice(0, 30) : undefined;
    this.flushInterval = options.flushInterval ?? DEFAULT_FLUSH_INTERVAL;
    this.maxBatchSize = Math.max(1, Math.min(options.maxBatchSize ?? DEFAULT_BATCH_SIZE, MAX_BATCH_SIZE_CAP));
    this.debug = options.debug === true;
    // Lifecycle events only make sense in an app or a page, never per server request.
    this.autoTrack = options.autoTrack !== false && (this.browser || this.reactNative);
    this.trackPageViews = this.browser && (options.trackPageViews ?? this.autoTrack);
    // A server's locale and timezone say nothing about the visitor.
    this.deviceInfo = this.browser || this.reactNative
      ? collectDeviceInfo({ platformModule, dimensions: options.dimensions, browser: this.browser })
      : undefined;

    // The auth storage adapter is reused in apps only: on a server it may be
    // shared by every request, which would merge all visitors into one.
    const fallback = (this.browser || this.reactNative) && internal.fallbackStorage && internal.fallbackStorage !== memoryAdapter
      ? internal.fallbackStorage
      : null;
    this.storage = options.storage ?? usableLocalStorage() ?? fallback;
    if (this.reactNative && !this.storage) {
      // A setup mistake that silently counts every launch as a new user, so say it once.
      console.warn('[nestcore] analytics: pass `analytics: { storage: AsyncStorage }` so the anonymous id survives app restarts.');
    }

    const slug = client.getProjectSlug();
    this.keys = {
      firstOpen: `nestcore_first_open@${slug}`,
      install: `nestcore_install_attribution@${slug}`,
      appleAds: `nestcore_apple_ads@${slug}`,
      campaign: `nestcore_campaign@${slug}`,
      pendingCrash: `nestcore_pending_crash@${slug}`,
    };

    this.provisionalAnonId = generateUuid();
    this.anonymousId = this.provisionalAnonId;

    try {
      this.attachListeners(options);
      if (options.captureErrors) this.attachErrorHandlers(options.errorUtils);
    } catch (e) {
      this.log('could not attach listeners', e);
    }

    let loaded: void | Promise<void>;
    try {
      loaded = this.load();
    } catch {
      loaded = undefined;
      this.onLoaded({});
    }
    this.readyPromise = loaded ? loaded.then(undefined, () => this.onLoaded({})) : Promise.resolve();
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /** The persisted anonymous id (a provisional one until storage has loaded). */
  getAnonymousId(): string {
    return this.anonymousId;
  }

  /** The current session id, or undefined before the first event. */
  getSessionId(): string | undefined {
    return this.session?.id;
  }

  /** Resolves once persisted state (anonymous id, session, flags) has loaded. */
  whenReady(): Promise<void> {
    return this.readyPromise;
  }

  identify(userId: string, traits?: Record<string, unknown>): void {
    this.userId = userId;
    this.enqueue('identify', traits);
  }

  track(event: string, properties?: Record<string, unknown>): void {
    this.enqueue(event, properties);
  }

  /** A `screen_view` with both `screen_name` and `screen` set to `screenName`. */
  screen(screenName: string, properties?: Record<string, unknown>): void {
    this.enqueue('screen_view', { ...properties, screen_name: screenName, screen: screenName });
  }

  /**
   * React Navigation: pass the navigation state from `onStateChange` (and
   * `navigationRef.getRootState()` in `onReady`). Sends a `screen_view` when
   * the focused route changes and returns its name.
   */
  trackNavigationState(state: unknown, properties?: Record<string, unknown>): string | undefined {
    try {
      const name = getActiveRouteName(state);
      if (name && name !== this.lastRouteName) {
        this.lastRouteName = name;
        this.screen(name, properties);
      }
      return name;
    } catch {
      return undefined;
    }
  }

  crash(error: Error | string, properties?: Record<string, unknown>): void {
    // Field names the crash grouper reads (error_type / error_message / stack_trace).
    const props = errorProps(error);
    if (typeof error === 'string') delete props.error_type;
    this.enqueue('crash', { ...props, ...properties });
  }

  /**
   * Remember campaign parameters for 30 days: every later event carries them
   * as `utm_source` / `utm_medium` / `utm_campaign` / `utm_content` /
   * `utm_term` (and `gclid`). Also sends a `campaign_open` event.
   */
  setCampaign(campaign: CampaignParams, properties?: Record<string, unknown>): void {
    this.whenLoaded(() => this.applyCampaign(campaign, properties, true));
  }

  /**
   * `setCampaign` from a URL's `utm_*` / `gclid` query parameters (a deep
   * link, `Linking.getInitialURL()`, …). Returns whether the URL had any.
   */
  setCampaignFromUrl(url: string, properties?: Record<string, unknown>): boolean {
    try {
      const c = parseCampaign(url || '');
      if (!hasCampaign(c)) return false;
      this.setCampaign(c, properties);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Android: pass the raw Play install referrer (from
   * `react-native-play-install-referrer`). Sends `install_attribution` once
   * per install with `network: 'play_install_referrer'` and the parsed UTM
   * fields. Resolves true when it was sent, false when already sent.
   */
  async setInstallReferrer(rawReferrer: string | null | undefined): Promise<boolean> {
    try {
      await this.readyPromise;
      if (this.installAttributionDone) return false;
      this.installAttributionDone = true;
      this.write(this.keys.install, new Date(this.now()).toISOString());
      const raw = typeof rawReferrer === 'string' ? rawReferrer : '';
      const c = parseCampaign(raw);
      // Keep a newer deep-link campaign if there is one.
      if (hasCampaign(c) && !this.campaign) this.applyCampaign(c, undefined, false);
      this.enqueue('install_attribution', {
        network: 'play_install_referrer',
        ...c,
        ...(raw ? { raw_referrer: raw.slice(0, 500) } : {}),
      });
      return true;
    } catch (e) {
      this.log('setInstallReferrer failed', e);
      return false;
    }
  }

  /**
   * iOS: send an Apple Search Ads attribution token (`AAAttribution.attributionToken()`)
   * for the server to resolve. Once the server answers `attributed` or
   * `retry: false`, later calls on this install return without a request.
   */
  async sendAppleAdsToken(token: string): Promise<ApiResult<AppleAdsAttributionResult>> {
    try {
      if (typeof token !== 'string' || !token.trim()) {
        return { data: null, error: { message: 'An Apple Ads attribution token is required', code: 'INVALID_TOKEN' } };
      }
      await this.readyPromise;
      if (this.appleAdsDone) {
        let attributed = false;
        try { attributed = !!JSON.parse(this.appleAdsDone).attributed; } catch { /* old value */ }
        return { data: { attributed, retry: false, already_sent: true }, error: null };
      }
      const res = await this.client.requestForAnalytics<AppleAdsAttributionResult>('/api/analytics/attribution/apple-ads', {
        method: 'POST',
        body: { anonymous_id: this.anonymousId, token, ...(this.userId ? { user_id: this.userId } : {}) },
      });
      if (res.error) {
        this.log(`apple-ads attribution failed (${res.error.status ?? res.error.code}): ${res.error.message}`);
        return res;
      }
      const d = res.data ?? ({} as AppleAdsAttributionResult);
      this.log('apple-ads attribution', d);
      if (d.attributed || d.retry === false) {
        this.appleAdsDone = JSON.stringify({ attributed: !!d.attributed, at: new Date(this.now()).toISOString() });
        this.write(this.keys.appleAds, this.appleAdsDone);
      }
      return res;
    } catch (e) {
      return { data: null, error: { message: e instanceof Error ? e.message : 'Unknown error', code: 'NETWORK_ERROR' } };
    }
  }

  /**
   * Send everything queued. Resolves after delivery, including any automatic
   * flush already in flight. `keepalive` lets the request outlive the page.
   */
  async flush(keepalive = false): Promise<ApiResult<IngestionResult>> {
    // A keepalive flush runs at once (the page is going away); others queue
    // behind an automatic flush in flight so `await flush()` means delivered.
    const previous = keepalive ? null : this.inflight;
    const run = (previous ? previous.then(() => this.send(keepalive)) : this.send(keepalive));
    if (!keepalive) {
      this.inflight = run;
      void run.then(() => { if (this.inflight === run) this.inflight = null; });
    }
    return run;
  }

  private async send(keepalive: boolean): Promise<ApiResult<IngestionResult>> {
    try {
      this.clearFlushTimer();
      await this.readyPromise;

      if (this.queue.length === 0) {
        return { data: { accepted: 0, rejected: 0, errors: [] }, error: null };
      }

      const batch = this.queue.splice(0, this.queue.length);
      const result: IngestionResult = { accepted: 0, rejected: 0, errors: [] };
      const retry: AnalyticsEvent[] = [];
      let failure: ApiError | null = null;
      let offset = 0;

      for (const chunk of this.chunk(batch, keepalive)) {
        const r = await this.client.requestForAnalytics<IngestionResult>('/api/analytics/events', {
          method: 'POST',
          body: { events: chunk },
          keepalive,
        });
        if (r.error) {
          failure = failure ?? r;
          // Network errors, timeouts, 429 and 5xx are transient: keep the events.
          const status = r.error.status;
          const transient = status === undefined || status === 429 || status >= 500;
          if (transient) retry.push(...chunk);
          this.log(
            `analytics batch of ${chunk.length} failed (${status ?? r.error.code}): ${r.error.message}` +
              (transient ? ' — will retry' : ' — dropped'),
          );
        } else {
          if (this.pendingCrashId && chunk.some((e) => e.event_id === this.pendingCrashId)) {
            this.pendingCrashId = null;
            this.write(this.keys.pendingCrash, null);
          }
          const d = r.data ?? ({} as IngestionResult);
          result.accepted += Number(d.accepted) || 0;
          result.rejected += Number(d.rejected) || 0;
          for (const err of Array.isArray(d.errors) ? d.errors : []) {
            result.errors.push(typeof err.index === 'number' ? { ...err, index: err.index + offset } : err);
          }
          if (this.debug) {
            const line = `[nestcore] analytics batch: ${d.accepted ?? 0} accepted, ${d.rejected ?? 0} rejected`;
            if (d.rejected) console.warn(line, d.errors);
            else console.log(line);
          }
        }
        offset += chunk.length;
      }

      if (retry.length) {
        this.queue = [...retry, ...this.queue].slice(-MAX_QUEUE);
        if (!keepalive) this.scheduleFlush();
      }
      return failure ?? { data: result, error: null };
    } catch (e) {
      this.log('analytics flush failed', e);
      return { data: null, error: { message: e instanceof Error ? e.message : 'Unknown error', code: 'ANALYTICS_ERROR' } };
    }
  }

  /** Stop automatic tracking: detach listeners and handlers, then flush what's queued. */
  async shutdown(): Promise<void> {
    for (const fn of this.cleanups.splice(0)) {
      try { fn(); } catch { /* ignore */ }
    }
    await this.flush();
    this.clearFlushTimer();
  }

  // ── Persisted state ─────────────────────────────────────────────────────────

  private storedKeys(): string[] {
    const base = [ANON_KEY, SESSION_ID_KEY, SESSION_TS_KEY, SESSION_START_KEY];
    return [
      ...base,
      ...base.map((k) => LEGACY_KEYS[k]).filter(Boolean),
      this.keys.firstOpen,
      this.keys.install,
      this.keys.appleAds,
      this.keys.campaign,
      this.keys.pendingCrash,
    ];
  }

  /** Read everything at once; synchronously when the store is sync (localStorage). */
  private load(): void | Promise<void> {
    const store = this.storage;
    if (!store) {
      this.onLoaded({});
      return;
    }
    const keys = this.storedKeys();
    const values = keys.map((k) => {
      try {
        return store.getItem(k);
      } catch {
        return null;
      }
    });
    const toMap = (vals: unknown[]): Stored =>
      Object.fromEntries(keys.map((k, i) => [k, typeof vals[i] === 'string' ? (vals[i] as string) : null]));

    if (!values.some(isPromiseLike)) {
      this.onLoaded(toMap(values));
      return;
    }

    this.syncStorage = false;
    const all = Promise.all(values.map((v) => Promise.resolve(v).catch(() => null)));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), STORAGE_TIMEOUT_MS);
    });
    return Promise.race([all, timeout]).then((vals) => {
      if (timer) clearTimeout(timer);
      if (vals === null) this.log('analytics storage did not answer in time; continuing without it');
      this.onLoaded(vals ? toMap(vals) : {});
    });
  }

  private onLoaded(stored: Stored): void {
    if (this.ready) return;
    try {
      this.restore(stored);
    } catch (e) {
      this.log('could not restore analytics state', e);
    }
    this.ready = true;

    const early = this.queue.splice(0, this.queue.length);
    try {
      this.touchSession(this.now());
      for (const fn of this.afterReady.splice(0)) {
        try { fn(); } catch { /* never into the app */ }
      }
      if (this.autoTrack) this.startLifecycle();
      if (this.trackPageViews) this.trackPage();
      this.replayPendingCrash(stored[this.keys.pendingCrash]);
    } catch (e) {
      this.log('analytics start failed', e);
    }

    // Events tracked before storage answered get the real ids and super-properties.
    const sid = this.session?.id;
    for (const e of early) {
      if (e.anonymous_id === this.provisionalAnonId) e.anonymous_id = this.anonymousId;
      if (e.session_id === this.pendingSessionId && sid) e.session_id = sid;
      if (Object.keys(this.superProps).length) e.properties = { ...this.superProps, ...e.properties };
      this.queue.push(e);
    }
    if (this.queue.length) this.scheduleFlush();
  }

  private restore(stored: Stored): void {
    const read = (key: string): string | null => {
      const v = stored[key];
      if (v) return v;
      const legacy = LEGACY_KEYS[key];
      const old = legacy ? stored[legacy] : null;
      if (!old || !legacy) return null;
      this.write(key, old);
      this.write(legacy, null);
      return old;
    };

    const anon = read(ANON_KEY);
    if (anon) {
      this.anonymousId = anon;
      this.anonExisted = !createdAnonIds.has(anon);
    } else {
      createdAnonIds.add(this.anonymousId);
      this.write(ANON_KEY, this.anonymousId);
    }

    const sid = read(SESSION_ID_KEY);
    const last = toInt(read(SESSION_TS_KEY));
    if (sid && last) {
      this.session = { id: sid, lastActivity: last, startedAt: toInt(stored[SESSION_START_KEY]) || last };
    }

    this.firstOpenDone = !!stored[this.keys.firstOpen];
    this.installAttributionDone = !!stored[this.keys.install];
    this.appleAdsDone = stored[this.keys.appleAds] ?? null;

    const rawCampaign = stored[this.keys.campaign];
    if (rawCampaign) {
      try {
        const c = JSON.parse(rawCampaign) as CampaignRecord;
        if (c && typeof c.expiresAt === 'number' && c.expiresAt > this.now() && c.props && typeof c.props === 'object') {
          this.campaign = c;
          this.superProps = { ...c.props };
        } else {
          this.write(this.keys.campaign, null);
        }
      } catch {
        this.write(this.keys.campaign, null);
      }
    }
  }

  private write(key: string, value: string | null): void {
    const store = this.storage;
    if (!store) return;
    try {
      const r = value === null ? store.removeItem?.(key) : store.setItem(key, value);
      if (isPromiseLike(r)) (r as Promise<unknown>).then(undefined, () => undefined);
    } catch {
      /* storage is best-effort */
    }
  }

  private writeSession(force: boolean): void {
    const s = this.session;
    if (!s) return;
    const now = this.now();
    if (!force && !this.syncStorage && now - this.lastActivityWrite < ACTIVITY_WRITE_MS) return;
    this.lastActivityWrite = now;
    this.write(SESSION_TS_KEY, String(s.lastActivity));
    if (force) {
      this.write(SESSION_ID_KEY, s.id);
      this.write(SESSION_START_KEY, String(s.startedAt));
    }
  }

  /** Sync stores are shared by tabs: adopt another tab's newer session instead of starting a rival one. */
  private adoptStoredSession(): void {
    const store = this.storage;
    if (!store || !this.syncStorage) return;
    try {
      const sid = store.getItem(SESSION_ID_KEY);
      const last = toInt(store.getItem(SESSION_TS_KEY) as string | null);
      if (typeof sid !== 'string' || !sid || !last) return;
      if (!this.session || last > this.session.lastActivity) {
        const startedAt = sid === this.session?.id
          ? this.session.startedAt
          : toInt(store.getItem(SESSION_START_KEY) as string | null) || last;
        this.session = { id: sid, lastActivity: last, startedAt };
      }
    } catch {
      /* ignore */
    }
  }

  // ── Sessions and lifecycle ──────────────────────────────────────────────────

  /** Slide the session, or end it and start a new one after 30 min away. */
  private touchSession(now: number): void {
    this.adoptStoredSession();
    const s = this.session;
    if (s && now - s.lastActivity <= SESSION_TIMEOUT_MS) {
      if (now > s.lastActivity) s.lastActivity = now;
      this.writeSession(false);
      return;
    }
    if (s && this.autoTrack && now - s.lastActivity < MAX_BACKDATE_MS) {
      this.push('session_end', { duration_ms: Math.max(0, s.lastActivity - s.startedAt) }, {
        session_id: s.id,
        at: s.lastActivity,
      });
    }
    this.session = { id: generateUuid(), startedAt: now, lastActivity: now };
    this.writeSession(true);
    if (this.autoTrack) this.push('session_start', undefined, { session_id: this.session.id, at: now });
  }

  private startLifecycle(): void {
    let referrer: string | undefined;
    let urlCampaign: CampaignParams = {};
    if (this.browser) {
      referrer = externalReferrer();
      urlCampaign = parseCampaign(String((globalThis as { location?: Location }).location?.search ?? ''));
      if (hasCampaign(urlCampaign)) this.applyCampaign(urlCampaign, referrer ? { referrer } : undefined, true);
    }

    // An id from an earlier launch means the app was installed before this SDK
    // tracked installs: mark it done without claiming a new install.
    const newInstall = !this.anonExisted;
    if (!this.firstOpenDone) {
      this.firstOpenDone = true;
      this.write(this.keys.firstOpen, new Date(this.now()).toISOString());
      if (newInstall) this.enqueue('first_open', referrer ? { referrer } : undefined);
    }
    if (this.browser && !this.installAttributionDone) {
      this.installAttributionDone = true;
      this.write(this.keys.install, new Date(this.now()).toISOString());
      if (newInstall) {
        this.enqueue('install_attribution', {
          network: hasCampaign(urlCampaign) ? 'link' : 'organic',
          ...urlCampaign,
          ...(referrer ? { referrer } : {}),
        });
      }
    }

    if (!this.inBackground) this.enqueue('app_open');
  }

  private onBackground(keepalive: boolean): void {
    this.inBackground = true;
    if (this.ready && this.session) {
      const now = this.now();
      if (now > this.session.lastActivity) this.session.lastActivity = now;
      this.writeSession(true);
    }
    this.flushInBackground(keepalive);
  }

  private onForeground(): void {
    this.inBackground = false;
    if (!this.ready) return; // start-up sends app_open once storage loads
    this.touchSession(this.now());
    if (this.autoTrack) this.enqueue('app_open');
  }

  private attachListeners(options: AnalyticsOptions): void {
    const w = (globalThis as { window?: Window }).window;
    const d = (globalThis as { document?: Document }).document;

    if (this.browser && w && d && typeof w.addEventListener === 'function') {
      const onVisibility = () => {
        if (d.visibilityState === 'hidden') this.onBackground(true);
        else if (d.visibilityState === 'visible' && this.inBackground) this.onForeground();
      };
      const onPageHide = () => this.flushInBackground(true);
      d.addEventListener('visibilitychange', onVisibility);
      w.addEventListener('pagehide', onPageHide);
      this.cleanups.push(() => {
        d.removeEventListener('visibilitychange', onVisibility);
        w.removeEventListener('pagehide', onPageHide);
      });

      if (this.trackPageViews) this.patchHistory(w);
    }

    const appState = options.appState;
    if (appState && typeof appState.addEventListener === 'function') {
      this.inBackground = appState.currentState === 'background';
      const onChange = (state: string) => {
        if (state === 'background') {
          if (!this.inBackground) this.onBackground(false);
        } else if (state === 'active' && this.inBackground) {
          this.onForeground();
        }
      };
      const sub = appState.addEventListener('change', onChange);
      this.cleanups.push(() => {
        if (sub && typeof sub.remove === 'function') sub.remove();
        else appState.removeEventListener?.('change', onChange);
      });
    }
  }

  // ── Page views (browser) ────────────────────────────────────────────────────

  private patchHistory(w: Window): void {
    const h = w.history;
    if (!h || typeof h.pushState !== 'function') return;
    const onRoute = () => setTimeout(() => this.trackPage(), 0);
    const origPush = h.pushState;
    const origReplace = h.replaceState;
    const push: History['pushState'] = function (this: History, ...args) {
      const r = origPush.apply(this, args);
      onRoute();
      return r;
    };
    const replace: History['replaceState'] = function (this: History, ...args) {
      const r = origReplace.apply(this, args);
      onRoute();
      return r;
    };
    h.pushState = push;
    h.replaceState = replace;
    w.addEventListener('popstate', onRoute);
    this.cleanups.push(() => {
      if (h.pushState === push) h.pushState = origPush;
      if (h.replaceState === replace) h.replaceState = origReplace;
      w.removeEventListener('popstate', onRoute);
    });
  }

  private trackPage(): void {
    try {
      const loc = (globalThis as { location?: Location }).location;
      if (!loc) return;
      const hash = typeof loc.hash === 'string' && loc.hash.startsWith('#/') ? loc.hash : '';
      const path = `${loc.pathname || '/'}${hash}`;
      if (path === this.lastPagePath) return;
      this.lastPagePath = path;
      const title = (globalThis as { document?: Document }).document?.title;
      this.screen(path, { path, ...(title ? { title } : {}) });
    } catch {
      /* ignore */
    }
  }

  // ── Errors ──────────────────────────────────────────────────────────────────

  private attachErrorHandlers(errorUtilsOption?: ErrorUtilsLike): void {
    const w = (globalThis as { window?: Window }).window;
    if (this.browser && w && typeof w.addEventListener === 'function') {
      const onError = (ev: ErrorEvent) => this.captureError(ev?.error ?? ev?.message, { source: 'window.onerror' });
      const onRejection = (ev: PromiseRejectionEvent) => this.captureError(ev?.reason, { source: 'unhandledrejection' });
      w.addEventListener('error', onError);
      w.addEventListener('unhandledrejection', onRejection);
      this.cleanups.push(() => {
        w.removeEventListener('error', onError);
        w.removeEventListener('unhandledrejection', onRejection);
      });
    }

    const eu = errorUtilsOption ?? (globalThis as { ErrorUtils?: ErrorUtilsLike }).ErrorUtils;
    if (eu && typeof eu.setGlobalHandler === 'function' && (this.reactNative || errorUtilsOption)) {
      const previous = typeof eu.getGlobalHandler === 'function' ? eu.getGlobalHandler() : null;
      const handler = (error: unknown, isFatal?: boolean) => {
        try {
          this.captureError(error, { fatal: !!isFatal });
        } catch {
          /* never break the app's own handler */
        }
        if (typeof previous === 'function') previous(error, isFatal);
      };
      eu.setGlobalHandler(handler);
      this.cleanups.push(() => {
        if (eu.getGlobalHandler?.() === handler && typeof previous === 'function') eu.setGlobalHandler(previous);
      });
    }
  }

  private captureError(error: unknown, extra: Record<string, unknown>): void {
    if (this.capturedErrors >= MAX_CAPTURED_ERRORS) return;
    this.capturedErrors++;
    const event = this.enqueue('crash', { ...errorProps(error), ...extra });
    // A fatal error usually kills the app before the request leaves: keep the
    // event to send on the next launch (the server drops it if both arrive).
    if (extra.fatal && event) {
      this.pendingCrashId = event.event_id;
      this.write(this.keys.pendingCrash, JSON.stringify(event));
    }
    this.flushInBackground(this.browser);
  }

  private replayPendingCrash(raw: string | null | undefined): void {
    if (!raw) return;
    this.write(this.keys.pendingCrash, null);
    try {
      const e = JSON.parse(raw) as AnalyticsEvent;
      const at = Date.parse(e.timestamp);
      if (!e.event_id || !e.event || !Number.isFinite(at) || this.now() - at > MAX_BACKDATE_MS) return;
      this.queue.push({ ...e, anonymous_id: this.anonymousId });
    } catch {
      /* ignore */
    }
  }

  // ── Campaigns ───────────────────────────────────────────────────────────────

  private whenLoaded(fn: () => void): void {
    if (this.ready) {
      try { fn(); } catch (e) { this.log('analytics call failed', e); }
    } else {
      this.afterReady.push(fn);
    }
  }

  private applyCampaign(c: CampaignParams, extra: Record<string, unknown> | undefined, sendEvent: boolean): void {
    const props = campaignToProps(c ?? {});
    if (!Object.keys(props).length) return;
    const sid = this.session?.id;
    const same =
      !!this.campaign &&
      this.campaign.sessionId === sid &&
      JSON.stringify(this.campaign.props) === JSON.stringify(props);
    this.campaign = { props, expiresAt: this.now() + CAMPAIGN_TTL_MS, sessionId: sid };
    this.superProps = { ...props };
    this.write(this.keys.campaign, JSON.stringify(this.campaign));
    // The same link reloaded in one session is one campaign open, not several.
    if (sendEvent && !same) this.enqueue('campaign_open', extra);
  }

  // ── Queue ───────────────────────────────────────────────────────────────────

  private enqueue(event: string, properties?: Record<string, unknown>): AnalyticsEvent | null {
    try {
      if (this.ready) this.touchSession(this.now());
      return this.push(event, properties);
    } catch (e) {
      this.log('could not queue event', e);
      return null;
    }
  }

  private push(
    event: string,
    properties?: Record<string, unknown>,
    over: { session_id?: string; at?: number } = {},
  ): AnalyticsEvent {
    const props = this.ready ? { ...this.superProps, ...properties } : properties ? { ...properties } : undefined;
    const entry: AnalyticsEvent = {
      event_id: generateUuid(),
      event: String(event).slice(0, 100),
      anonymous_id: this.anonymousId,
      platform: this.platform,
      timestamp: new Date(over.at ?? this.now()).toISOString(),
      session_id: over.session_id ?? (this.ready ? this.session?.id : undefined) ?? this.pendingSessionId,
      sdk_version: SDK_VERSION_TAG,
      ...(this.userId ? { user_id: this.userId } : {}),
      ...(this.appVersion ? { app_version: this.appVersion } : {}),
      ...(props && Object.keys(props).length ? { properties: props } : {}),
      ...(this.deviceInfo ? { device_info: this.deviceInfo } : {}),
    };

    this.queue.push(entry);
    if (this.queue.length > MAX_QUEUE) this.queue.splice(0, this.queue.length - MAX_QUEUE);

    if (this.ready && this.queue.length >= this.maxBatchSize) {
      // One flush takes the whole queue; don't start another per extra event.
      if (!this.batchFlushQueued) {
        this.batchFlushQueued = true;
        void this.flush().then(
          () => { this.batchFlushQueued = false; },
          () => { this.batchFlushQueued = false; },
        );
      }
    } else {
      this.scheduleFlush();
    }
    return entry;
  }

  /** Split a batch into requests: at most maxBatchSize events, and under 60 KB for keepalive. */
  private chunk(batch: AnalyticsEvent[], keepalive: boolean): AnalyticsEvent[][] {
    const out: AnalyticsEvent[][] = [];
    let cur: AnalyticsEvent[] = [];
    let bytes = 0;
    for (const e of batch) {
      const size = keepalive ? JSON.stringify(e).length + 1 : 0;
      if (cur.length && (cur.length >= this.maxBatchSize || (keepalive && bytes + size > KEEPALIVE_BYTES))) {
        out.push(cur);
        cur = [];
        bytes = 0;
      }
      cur.push(e);
      bytes += size;
    }
    if (cur.length) out.push(cur);
    return out;
  }

  /** Flush from a timer, lifecycle change or error. Never throws. */
  private flushInBackground(keepalive = false): void {
    void this.flush(keepalive).catch(() => undefined);
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushInBackground();
    }, this.flushInterval);
  }

  private clearFlushTimer(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private log(message: string, detail?: unknown): void {
    if (!this.debug) return;
    try {
      if (detail === undefined) console.warn(`[nestcore] ${message}`);
      else console.warn(`[nestcore] ${message}`, detail);
    } catch {
      /* ignore */
    }
  }
}

/** `document.referrer` when it's another site (own-site navigation isn't acquisition). */
function externalReferrer(): string | undefined {
  try {
    const ref = (globalThis as { document?: Document }).document?.referrer;
    if (!ref) return undefined;
    const host = (globalThis as { location?: Location }).location?.host;
    const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(ref);
    if (host && m && m[1].toLowerCase() === host.toLowerCase()) return undefined;
    return ref.slice(0, 500);
  } catch {
    return undefined;
  }
}
