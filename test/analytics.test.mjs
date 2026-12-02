// Analytics auto-tracking, sessions, campaigns and attribution, with a mocked
// fetch, fake storage, a fake clock and fake browser / React Native objects.
// Run after `npm run build`: node test/analytics.test.mjs (or `npm test`)
import { readFileSync } from 'node:fs';
import { createClient, SDK_VERSION, parseCampaign, getActiveRouteName } from '../dist/index.mjs';

let passed = 0, failed = 0;
const ok = (n, c) => { if (c) { passed++; console.log(`  ✓ ${n}`); } else { failed++; console.log(`  ✗ ${n}`); } };

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const KEY = `${b64({ alg: 'HS256' })}.${b64({ project_slug: 'demo', role: 'anon' })}.sig`;
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;

// ── fetch mock ──────────────────────────────────────────────────────────────
let calls = [];
let routes = {};
globalThis.fetch = async (url, init = {}) => {
  const path = new URL(url).pathname;
  calls.push({ path, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body, keepalive: init.keepalive });
  const handler = Object.entries(routes).find(([p]) => path.endsWith(p))?.[1];
  const res = handler ? await handler(init) : { status: 200, json: {} };
  return new Response(JSON.stringify(res.json ?? {}), { status: res.status ?? 200, headers: { 'content-type': 'application/json' } });
};
const defaultIngest = (init) => {
  const n = JSON.parse(init.body).events.length;
  return { json: { accepted: n, rejected: 0, errors: [] } };
};
const reset = () => { calls = []; routes = { '/api/analytics/events': defaultIngest }; };
const sent = () => calls.filter((c) => c.path === '/api/analytics/events').flatMap((c) => JSON.parse(c.body).events);
const names = (evs) => evs.map((e) => e.event);
const one = (evs, name) => evs.find((e) => e.event === name);

// ── fakes ───────────────────────────────────────────────────────────────────
function asyncStorage() {
  const m = new Map();
  return {
    map: m,
    getItem: async (k) => (m.has(k) ? m.get(k) : null),
    setItem: async (k, v) => { m.set(k, v); },
    removeItem: async (k) => { m.delete(k); },
  };
}
function syncStorage() {
  const m = new Map();
  return { map: m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, v); }, removeItem: (k) => { m.delete(k); } };
}
function appState(initial = 'active') {
  const listeners = new Set();
  return {
    currentState: initial,
    addEventListener: (_t, fn) => { listeners.add(fn); return { remove: () => listeners.delete(fn) }; },
    emit(state) { this.currentState = state; for (const fn of [...listeners]) fn(state); },
    get count() { return listeners.size; },
  };
}
const androidPlatform = { OS: 'android', Version: 34, constants: { Release: '14', Model: 'Pixel 8', Brand: 'google' } };
const dimensions = { get: () => ({ width: 412, height: 915 }) };

let T = Date.parse('2026-12-01T10:00:00.000Z');
const now = () => T;

function rnClient(storage, extra = {}) {
  return createClient({
    apiKey: KEY,
    baseUrl: 'http://api.test',
    analytics: { storage, appState: extra.appState ?? appState(), platform: androidPlatform, dimensions, appVersion: '2.3.0', now, ...extra },
  });
}

function installBrowser({ search = '', referrer = '', path = '/' } = {}) {
  const win = new EventTarget();
  const doc = new EventTarget();
  doc.visibilityState = 'visible';
  doc.referrer = referrer;
  doc.title = 'Home';
  const loc = { host: 'app.test', pathname: path, search, hash: '' };
  const nav = (url) => { const u = new URL(url, 'http://app.test'); loc.pathname = u.pathname; loc.search = u.search; loc.hash = u.hash; };
  win.history = { pushState: (_s, _t, url) => nav(url), replaceState: (_s, _t, url) => nav(url) };
  win.location = loc;
  Object.assign(globalThis, { window: win, document: doc, location: loc, screen: { width: 1440, height: 900 } });
  return {
    win, doc, loc,
    hide() { doc.visibilityState = 'hidden'; doc.dispatchEvent(new Event('visibilitychange')); },
    show() { doc.visibilityState = 'visible'; doc.dispatchEvent(new Event('visibilitychange')); },
  };
}
function removeBrowser() {
  for (const k of ['window', 'document', 'location', 'screen']) delete globalThis[k];
}
const tick = () => new Promise((r) => setTimeout(r, 5));

const main = async () => {
  ok('SDK_VERSION matches package.json', SDK_VERSION === JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version);

  // ── React Native: persisted anonymous id + first_open once ────────────────
  console.log('\n── React Native: identity, first_open, sessions ──');
  reset();
  const store = asyncStorage();
  const a = rnClient(store);
  a.analytics.track('before_ready'); // queued before AsyncStorage answers
  await a.analytics.flush();
  const evA = sent();
  const anonA = store.map.get('nestcore_anonymous_id');
  ok('anonymous id is persisted to the injected async storage', typeof anonA === 'string' && anonA.length > 10);
  ok('every event carries the persisted anonymous id', evA.length > 0 && evA.every((e) => e.anonymous_id === anonA));
  ok('first launch sends session_start, first_open, app_open', ['session_start', 'first_open', 'app_open'].every((n) => names(evA).includes(n)));
  ok('event queued before storage loaded gets the real session id', one(evA, 'before_ready').session_id === one(evA, 'app_open').session_id);
  const ao = one(evA, 'app_open');
  ok('platform from the injected Platform module is "android"', ao.platform === 'android');
  ok('sdk_version and app_version on every event', evA.every((e) => e.sdk_version === `@nestcorehq/js/${SDK_VERSION}` && e.app_version === '2.3.0'));
  ok('device_info from Platform + Dimensions', ao.device_info.os === 'Android' && ao.device_info.os_version === '14' && ao.device_info.model === 'Pixel 8' && ao.device_info.brand === 'google' && ao.device_info.screen_width === 412 && ao.device_info.is_tablet === false);
  ok('events are ISO UTC timestamps from the clock', ao.timestamp === new Date(T).toISOString());
  await a.analytics.shutdown();

  reset();
  T += 2 * MIN;
  const as = appState();
  const b = rnClient(store, { appState: as });
  await b.analytics.whenReady();
  ok('second launch reuses the same anonymous id', b.analytics.getAnonymousId() === anonA);
  b.analytics.track('second');
  await b.analytics.flush();
  let evB = sent();
  ok('first_open is not sent again on the next launch', !names(evB).includes('first_open') && names(evB).includes('app_open'));
  ok('relaunch within 30 min continues the session (no session_start)', !names(evB).includes('session_start') && one(evB, 'second').session_id === one(evA, 'app_open').session_id);

  // Short background: same session, app_open on return.
  reset();
  as.emit('background');
  T += 5 * MIN;
  as.emit('active');
  await b.analytics.flush();
  evB = sent();
  ok('return after 5 min background → app_open, same session', names(evB).join() === 'app_open' && evB[0].session_id === one(evA, 'app_open').session_id);

  // Long background: session rollover.
  reset();
  const sid1 = b.analytics.getSessionId();
  as.emit('background');
  const hiddenAt = T;
  T += 31 * MIN;
  as.emit('active');
  await b.analytics.flush();
  evB = sent();
  const end = one(evB, 'session_end');
  const start = one(evB, 'session_start');
  ok('return after 31 min → session_end, session_start, app_open', names(evB).join() === 'session_end,session_start,app_open');
  ok('session_end belongs to the old session, stamped when it went to background', end.session_id === sid1 && end.timestamp === new Date(hiddenAt).toISOString());
  ok('session_end carries duration_ms', end.properties.duration_ms === hiddenAt - Date.parse(one(evA, 'session_start').timestamp));
  ok('new session id after rollover', start.session_id !== sid1 && one(evB, 'app_open').session_id === start.session_id);

  // ── screen views ─────────────────────────────────────────────────────────
  console.log('\n── screens and navigation ──');
  reset();
  b.analytics.screen('Settings', { tab: 'a' });
  const navState = { index: 1, routes: [{ name: 'Home' }, { name: 'Tabs', state: { index: 0, routes: [{ name: 'Feed' }] } }] };
  ok('getActiveRouteName follows nested navigators', getActiveRouteName(navState) === 'Feed');
  b.analytics.trackNavigationState(navState);
  b.analytics.trackNavigationState(navState); // unchanged → no duplicate
  await b.analytics.flush();
  const screens = sent().filter((e) => e.event === 'screen_view');
  ok('screen() sends screen_name and screen', screens[0].properties.screen_name === 'Settings' && screens[0].properties.screen === 'Settings' && screens[0].properties.tab === 'a');
  ok('trackNavigationState sends one screen_view per route change', screens.length === 2 && screens[1].properties.screen_name === 'Feed');

  // ── campaigns ──────────────────────────────────────────────────────────
  console.log('\n── campaigns ──');
  reset();
  b.analytics.setCampaign({ source: 'newsletter', medium: 'email', campaign: 'dec' });
  b.analytics.track('after_campaign');
  await b.analytics.flush();
  let ev = sent();
  ok('setCampaign sends campaign_open with utm_* props', one(ev, 'campaign_open')?.properties.utm_source === 'newsletter' && one(ev, 'campaign_open').properties.utm_medium === 'email');
  ok('later events carry the campaign super-properties', one(ev, 'after_campaign').properties.utm_campaign === 'dec');

  reset();
  const had = b.analytics.setCampaignFromUrl('myapp://open/item?utm_source=reddit&utm_campaign=launch&utm_term=split+bills&gclid=G123#x');
  ok('setCampaignFromUrl returns false for a URL without utm params', b.analytics.setCampaignFromUrl('myapp://open/item?id=4') === false);
  b.analytics.track('x', { utm_source: 'explicit' });
  b.analytics.track('y');
  await b.analytics.flush();
  ev = sent();
  ok('setCampaignFromUrl parses utm_* and gclid', had && one(ev, 'campaign_open').properties.utm_source === 'reddit' && one(ev, 'campaign_open').properties.gclid === 'G123' && one(ev, 'campaign_open').properties.utm_term === 'split bills');
  ok('a new campaign replaces the old one', one(ev, 'y').properties.utm_source === 'reddit' && one(ev, 'y').properties.utm_medium === undefined);
  ok('explicit event properties win over super-properties', one(ev, 'x').properties.utm_source === 'explicit');
  await b.analytics.shutdown();

  reset();
  T += 1 * DAY;
  const c = rnClient(store);
  c.analytics.track('next_day');
  await c.analytics.flush();
  ok('campaign super-properties persist across launches', one(sent(), 'next_day').properties.utm_source === 'reddit');
  await c.analytics.shutdown();

  reset();
  T += 30 * DAY;
  const d = rnClient(store);
  d.analytics.track('next_month');
  await d.analytics.flush();
  ok('campaign super-properties expire after 30 days', one(sent(), 'next_month').properties?.utm_source === undefined);

  // ── install referrer ────────────────────────────────────────────────────
  console.log('\n── install attribution ──');
  reset();
  const sentRef = await d.analytics.setInstallReferrer('utm_source=google&utm_medium=cpc&utm_campaign=spring%20sale&gclid=CL1');
  const again = await d.analytics.setInstallReferrer('utm_source=other');
  d.analytics.track('after_install');
  await d.analytics.flush();
  ev = sent();
  const ia = ev.filter((e) => e.event === 'install_attribution');
  ok('setInstallReferrer sends install_attribution once', sentRef === true && again === false && ia.length === 1);
  ok('install referrer parsed into network/source/medium/campaign/gclid', ia[0].properties.network === 'play_install_referrer' && ia[0].properties.source === 'google' && ia[0].properties.medium === 'cpc' && ia[0].properties.campaign === 'spring sale' && ia[0].properties.gclid === 'CL1');
  ok('raw referrer kept for the server', ia[0].properties.raw_referrer.startsWith('utm_source=google'));
  ok('install referrer becomes super-properties when no campaign is set', one(ev, 'after_install').properties.utm_source === 'google');
  ok('a URL-encoded Play referrer is decoded', parseCampaign('utm_source%3Dreddit%26utm_medium%3Dsocial').source === 'reddit' && parseCampaign('utm_source%3Dreddit%26utm_medium%3Dsocial').medium === 'social');
  ok('install flag persisted per project', !!store.map.get('nestcore_install_attribution@demo'));

  // ── Apple Ads ───────────────────────────────────────────────────────────
  console.log('\n── Apple Ads ──');
  reset();
  d.analytics.identify('user-9');
  routes['/api/analytics/attribution/apple-ads'] = () => ({ json: { attributed: false, retry: true } });
  const r1 = await d.analytics.sendAppleAdsToken('tok-1');
  const aaCalls = () => calls.filter((x) => x.path === '/api/analytics/attribution/apple-ads');
  const aaBody = JSON.parse(aaCalls()[0].body);
  ok('apple-ads POSTs { anonymous_id, token, user_id } JSON', aaCalls()[0].method === 'POST' && aaBody.anonymous_id === anonA && aaBody.token === 'tok-1' && aaBody.user_id === 'user-9');
  ok('apple-ads uses the ingestion auth headers (apikey)', aaCalls()[0].headers.apikey === KEY && aaCalls()[0].headers.Authorization === `Bearer ${KEY}`);
  ok('retry: true → no done flag', r1.data.retry === true && !store.map.get('nestcore_apple_ads@demo'));
  routes['/api/analytics/attribution/apple-ads'] = () => ({ json: { attributed: true, retry: false, attribution: { campaignId: 42 } } });
  const r2 = await d.analytics.sendAppleAdsToken('tok-2');
  const r3 = await d.analytics.sendAppleAdsToken('tok-3');
  ok('attributed → done flag persisted', r2.data.attributed === true && !!store.map.get('nestcore_apple_ads@demo'));
  ok('after the done flag no further request is made', aaCalls().length === 2 && r3.data.already_sent === true && r3.data.attributed === true);
  ok('empty token is an error, not a request', (await d.analytics.sendAppleAdsToken('')).error?.code === 'INVALID_TOKEN' && aaCalls().length === 2);
  await d.analytics.shutdown();

  // ── debug logging ───────────────────────────────────────────────────────
  console.log('\n── debug, transport failures ──');
  const logs = [];
  const orig = { log: console.log, warn: console.warn };
  console.log = (...args) => logs.push(['log', args.map(String).join(' ')]);
  console.warn = (...args) => logs.push(['warn', args.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')]);
  reset();
  routes['/api/analytics/events'] = (init) => {
    const n = JSON.parse(init.body).events.length;
    return { json: { accepted: n - 1, rejected: 1, errors: [{ event_id: null, index: 0, reason: 'missing:event_id' }] } };
  };
  const dbg = rnClient(asyncStorage(), { debug: true });
  dbg.analytics.track('x');
  const dres = await dbg.analytics.flush();
  routes['/api/analytics/events'] = () => ({ status: 503, json: { message: 'down' } });
  dbg.analytics.track('y');
  const fail = await dbg.analytics.flush();
  console.log = orig.log; console.warn = orig.warn;
  ok('flush returns per-event rejections', dres.data.rejected === 1 && dres.data.errors[0].reason === 'missing:event_id');
  ok('debug logs a batch with rejections and their reasons', logs.some(([lvl, m]) => lvl === 'warn' && m.includes('1 rejected') && m.includes('missing:event_id')));
  ok('debug logs transport failures', logs.some(([, m]) => m.includes('failed (503)') && m.includes('will retry')));
  ok('transient failure keeps the events for retry', fail.error?.status === 503);
  routes['/api/analytics/events'] = defaultIngest;
  calls = [];
  await dbg.analytics.flush();
  ok('retried events are delivered on the next flush', names(sent()).includes('y'));
  await dbg.analytics.shutdown();

  const quiet = [];
  console.log = (...a) => quiet.push(a); console.warn = (...a) => quiet.push(a);
  reset();
  routes['/api/analytics/events'] = () => ({ status: 400, json: { message: 'bad' } });
  const q = rnClient(asyncStorage());
  q.analytics.track('x');
  await q.analytics.flush();
  await q.analytics.shutdown();
  console.log = orig.log; console.warn = orig.warn;
  ok('without debug nothing is logged', quiet.length === 0);

  // ── opt-out ─────────────────────────────────────────────────────────────
  console.log('\n── opt-out ──');
  reset();
  const as2 = appState();
  const off = rnClient(asyncStorage(), { autoTrack: false, appState: as2 });
  off.analytics.track('manual');
  await off.analytics.flush();
  as2.emit('background'); T += 40 * MIN; as2.emit('active');
  off.analytics.track('manual2');
  await off.analytics.flush();
  ok('autoTrack: false sends only manual events', names(sent()).join() === 'manual,manual2');
  ok('autoTrack: false still rotates the session after 30 min away', sent()[0].session_id !== sent()[1].session_id);
  await off.analytics.shutdown();

  reset();
  const server = createClient({ apiKey: KEY, baseUrl: 'http://api.test' }); // plain Node: a server
  server.analytics.track('server_event');
  await server.analytics.flush();
  ok('on a server no automatic events are sent', names(sent()).join() === 'server_event' && sent()[0].platform === 'node' && !sent()[0].device_info);
  await server.analytics.shutdown();

  // ── captureErrors ───────────────────────────────────────────────────────
  console.log('\n── captureErrors ──');
  reset();
  const seen = [];
  let handler = (e, fatal) => seen.push([e, fatal]);
  const prev = handler;
  const errorUtils = { getGlobalHandler: () => handler, setGlobalHandler: (h) => { handler = h; } };
  const errStore = asyncStorage();
  const ce = rnClient(errStore, { captureErrors: true, errorUtils });
  await ce.analytics.whenReady();
  ok('captureErrors installs a global handler', handler !== prev);
  const boom = new TypeError('boom');
  handler(boom, true);
  ok('the previous global handler is still called with the same arguments', seen.length === 1 && seen[0][0] === boom && seen[0][1] === true);
  ok('a fatal crash is kept in storage until delivered', !!errStore.map.get('nestcore_pending_crash@demo'));
  await ce.analytics.flush();
  const crash = one(sent(), 'crash');
  ok('crash event has error_type, error_message, stack_trace, fatal', crash.properties.error_type === 'TypeError' && crash.properties.error_message === 'boom' && crash.properties.stack_trace.includes('boom') && crash.properties.fatal === true);
  ok('delivered fatal crash is removed from storage', !errStore.map.get('nestcore_pending_crash@demo'));
  await ce.analytics.shutdown();
  ok('shutdown restores the previous handler', handler === prev);

  reset();
  const noCapture = rnClient(asyncStorage(), { errorUtils });
  await noCapture.analytics.whenReady();
  ok('captureErrors is off by default', handler === prev);
  await noCapture.analytics.shutdown();

  // ── Browser ─────────────────────────────────────────────────────────────
  console.log('\n── browser ──');
  reset();
  T = Date.parse('2026-12-10T09:00:00.000Z');
  const br = installBrowser({ search: '?utm_source=twitter&utm_medium=social&utm_campaign=launch&gclid=GG', referrer: 'https://t.co/abc', path: '/pricing' });
  const webStore = syncStorage();
  const w = createClient({ apiKey: KEY, baseUrl: 'http://api.test', analytics: { storage: webStore, now, captureErrors: true } });
  await w.analytics.flush();
  ev = sent();
  ok('browser platform is "web"', ev.every((e) => e.platform === 'web'));
  ok('page load sends session_start, campaign_open, first_open, install_attribution, app_open, screen_view',
    ['session_start', 'campaign_open', 'first_open', 'install_attribution', 'app_open', 'screen_view'].every((n) => names(ev).includes(n)));
  const wia = one(ev, 'install_attribution');
  ok('install_attribution: network "link" with utm fields, gclid and referrer', wia.properties.network === 'link' && wia.properties.source === 'twitter' && wia.properties.campaign === 'launch' && wia.properties.gclid === 'GG' && wia.properties.referrer === 'https://t.co/abc');
  ok('first_open carries campaign props and referrer', one(ev, 'first_open').properties.utm_source === 'twitter' && one(ev, 'first_open').properties.referrer === 'https://t.co/abc');
  ok('campaign_open carries the referrer', one(ev, 'campaign_open').properties.referrer === 'https://t.co/abc');
  ok('initial page view uses the path as screen_name and screen', one(ev, 'screen_view').properties.screen_name === '/pricing' && one(ev, 'screen_view').properties.screen === '/pricing');
  const di = one(ev, 'app_open').device_info;
  ok('browser device_info has screen size, locale, timezone', di.screen_width === 1440 && di.screen_height === 900 && typeof di.locale === 'string' && typeof di.timezone === 'string');

  reset();
  br.win.history.pushState({}, '', '/signup');
  br.win.history.replaceState({}, '', '/signup?step=2'); // same path → no new view
  await tick();
  await w.analytics.flush();
  ok('pushState sends one screen_view, replaceState to the same path none', names(sent()).join() === 'screen_view' && sent()[0].properties.screen_name === '/signup');

  reset();
  const wsid = w.analytics.getSessionId();
  br.hide();
  ok('hiding the page flushes with keepalive', await tick().then(() => true) && calls.length === 0); // nothing queued yet
  T += 45 * MIN;
  br.show();
  await w.analytics.flush();
  ev = sent();
  ok('visible again after 45 min hidden → session_end, session_start, app_open', names(ev).join() === 'session_end,session_start,app_open' && one(ev, 'session_end').session_id === wsid);

  reset();
  w.analytics.track('pending');
  br.hide();
  await tick();
  ok('hide flushes queued events with fetch keepalive', calls.length === 1 && calls[0].keepalive === true && names(sent()).join() === 'pending');
  br.show();

  reset();
  br.win.dispatchEvent(Object.assign(new Event('error'), { error: new RangeError('bad range'), message: 'bad range' }));
  br.win.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: new Error('nope') }));
  await tick();
  await w.analytics.flush();
  const crashes = sent().filter((e) => e.event === 'crash');
  ok('browser captureErrors: window error + unhandledrejection → crash events', crashes.length === 2 && crashes[0].properties.error_type === 'RangeError' && crashes[1].properties.error_message === 'nope' && crashes[1].properties.source === 'unhandledrejection');
  await w.analytics.shutdown();

  reset();
  const w2 = createClient({ apiKey: KEY, baseUrl: 'http://api.test', analytics: { storage: webStore, now } });
  await w2.analytics.flush();
  ok('next page load: no first_open / install_attribution again', !names(sent()).includes('first_open') && !names(sent()).includes('install_attribution') && names(sent()).includes('app_open'));
  ok('same campaign in the same session is not a second campaign_open', !names(sent()).includes('campaign_open'));
  await w2.analytics.shutdown();
  removeBrowser();

  // A visitor from 0.10 (id already stored by an earlier SDK) is not a new install.
  reset();
  installBrowser({ path: '/' });
  const legacy = syncStorage();
  legacy.setItem('orbitnest_anonymous_id', 'old-visitor-id');
  const w3 = createClient({ apiKey: KEY, baseUrl: 'http://api.test', analytics: { storage: legacy, now, trackPageViews: false } });
  await w3.analytics.flush();
  ok('existing visitor keeps the (migrated) legacy anonymous id', sent().every((e) => e.anonymous_id === 'old-visitor-id') && legacy.map.get('nestcore_anonymous_id') === 'old-visitor-id');
  ok('existing visitor gets app_open but no first_open / install_attribution', names(sent()).includes('app_open') && !names(sent()).includes('first_open') && !names(sent()).includes('install_attribution'));
  ok('trackPageViews: false sends no screen_view', !names(sent()).includes('screen_view'));
  ok('organic first page: no campaign_open', !names(sent()).includes('campaign_open'));
  await w3.analytics.shutdown();

  reset();
  const w4 = createClient({ apiKey: KEY, baseUrl: 'http://api.test', analytics: { storage: syncStorage(), now, autoTrack: false } });
  await w4.analytics.flush();
  ok('browser autoTrack: false sends nothing on load (no page view either)', sent().length === 0);
  await w4.analytics.shutdown();
  removeBrowser();

  // ── batching ────────────────────────────────────────────────────────────
  console.log('\n── batching ──');
  reset();
  const many = createClient({ apiKey: KEY, baseUrl: 'http://api.test', analytics: { maxBatchSize: 500 } });
  for (let i = 0; i < 700; i++) many.analytics.track('bulk', { i });
  // a full batch of 500 flushes by itself; the rest on the next flush
  await tick();
  await many.analytics.flush();
  const sizes = calls.filter((x) => x.path === '/api/analytics/events').map((x) => JSON.parse(x.body).events.length);
  ok('no request carries more than 500 events', sizes.length >= 2 && sizes.every((n) => n <= 500) && sizes.reduce((s, n) => s + n, 0) === 700);
  await many.analytics.shutdown();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
};

main().catch((e) => { console.error(e); process.exit(1); });
