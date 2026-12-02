# @nestcorehq/js

The official **browser/JavaScript SDK** for the [NestCore](https://nestcore.io)
platform — auth, database, a Supabase-style query builder, storage, realtime,
and edge functions, for web apps (React, Vue, Svelte, vanilla, …).

This is the client-side counterpart to [`@nestcorehq/node`](https://github.com/Orbitnest/nestcore_node):
the same API surface, packaged for the browser (ESM, CJS, and a CDN/IIFE bundle),
with session persistence and no Node-only dependencies.

```bash
npm install @nestcorehq/js
```

Or drop it in over a CDN — the global is `NestCore` (the old `OrbitNest` global
still works as a deprecated alias):

```html
<script src="https://cdn.jsdelivr.net/npm/@nestcorehq/js"></script>
<script>
  const nestcore = NestCore.createClient({ apiKey: 'YOUR_ANON_KEY' });
</script>
```

> Use your project's **publishable anon key** in client-side code. Never ship a
> service-role key to the browser — it bypasses row-level security.

---

## Quick start

```ts
import { createClient, localStorageAdapter } from '@nestcorehq/js';

const nestcore = createClient({
  apiKey: import.meta.env.VITE_NESTCORE_ANON_KEY,
  storage: localStorageAdapter, // keep the user signed in across page reloads
});

// Query with the fluent builder
const { data, error } = await nestcore.db
  .from('posts')
  .eq('published', true)
  .order('created_at', { ascending: false })
  .limit(10)
  .select();

// Auth
await nestcore.auth.signIn({ email, password });
const user = nestcore.auth.getUser();

// Realtime
const channel = nestcore.channel('orders')
  .on('postgres_changes', { event: 'INSERT', table: 'orders' }, (e) => console.log('new order', e.new))
  .subscribe();
```

The project slug is read from the API key's JWT, and `baseUrl` defaults to
`https://api.nestcore.io` — so `apiKey` is usually all you need. Pass `baseUrl`
for local dev.

---

## What's included

`createClient()` returns a client with these namespaces:

| Namespace | What it does |
| --- | --- |
| `db` | Raw SQL (`db.query`), table CRUD, RLS policy management, and the fluent query builder via `db.from(table)`. |
| `auth` | Email/password, email OTP, password recovery, profile, and **passkeys/WebAuthn**. Sessions persist via the configured storage adapter. |
| `storage` | `storage.from(bucket)` → `upload` / `download` / `list` / `remove` / `getPublicUrl`. |
| `realtime` / `channel()` | Postgres change subscriptions, broadcast, and presence over WebSocket. |
| `functions` | `functions.invoke(name, { body })` to call edge functions. |
| `jobs`, `env`, `logs` | Deprecated: these need a NestCore console admin token, so with a project key every call returns an `ADMIN_ONLY` error. Use the console, the CLI or the MCP server. |
| `analytics` | `track` / `screen` / `identify` / `crash` with batched ingest, automatic app and session events, and campaign and install attribution, in browsers and React Native. See [Analytics](#analytics). |

### The query builder

`db.from(table)` returns a chainable, **parameterized** builder (every value is
bound, never interpolated) that mirrors `@nestcorehq/node` and Supabase:

```ts
nestcore.db.from('users')
  .eq('role', 'admin')          // also: neq, gt, gte, lt, lte, like, ilike, in, is
  .order('created_at', { ascending: false })
  .range(0, 19)                 // or .limit(n) / .page(n, size)
  .select('id, email, role');   // → { data: { rows, total }, error }

await nestcore.db.from('users').eq('id', id).single();      // exactly one row
await nestcore.db.from('users').eq('id', id).maybeSingle(); // one row or null

await nestcore.db.from('posts').insert({ title: 'Hi' });
await nestcore.db.from('posts').update(id, { title: 'Edited' });
await nestcore.db.from('posts').delete(id);
```

Every call returns `{ data, error }` — check `error` before using `data` (the
SDK never throws on API errors).

---

## Session persistence

By default the session lives only in that client instance (safe for SSR: one
client per request never sees another request's user). Pass a storage adapter
to persist it:

```ts
import { createClient, localStorageAdapter, createMemoryAdapter } from '@nestcorehq/js';

createClient({ apiKey, storage: localStorageAdapter }); // survives refresh
createClient({ apiKey, storage: createMemoryAdapter() }); // in-memory store you can share deliberately
```

`localStorageAdapter` persists nothing when `localStorage` is unavailable (SSR,
private mode), so it's always safe to pass — on a server each client keeps its
own session.
You can also supply your own adapter — any object with
`getItem` / `setItem` / `removeItem`:

```ts
import type { StorageAdapter } from '@nestcorehq/js';

const sessionStorageAdapter: StorageAdapter = {
  getItem: (k) => sessionStorage.getItem(k),
  setItem: (k, v) => sessionStorage.setItem(k, v),
  removeItem: (k) => sessionStorage.removeItem(k),
};
```

Persisted sessions are namespaced per project, so multiple clients on the same
origin don't collide.

---

### Calling auth from your server

Auth endpoints are throttled per client IP. When your server calls them for its users (a Next.js server action, an API route), every user would share your server's IP and its limit. Pass the user's IP with the **service-role key** and each user gets their own bucket; the same IP goes into the auth audit log:

```ts
const client = createClient({
  apiKey: process.env.NESTCORE_SERVICE_ROLE_KEY!, // never ship this key to a browser
  clientIp: userIp, // e.g. the first address of x-forwarded-for set by YOUR proxy
});
await client.auth.signIn({ email, password });
```

`clientIp` is sent as `X-NestCore-Client-IP` and must be a single IPv4 or IPv6 address. The API ignores it on requests made with the anon key or a user token, so a browser can't choose its own bucket. Create one client per request.

Project auth answers `429` with a `code` when a limit from the project's auth settings is reached: `OTP_RATE_LIMITED` (too many wrong codes), `OTP_REQUEST_LIMIT` (too many codes requested for one email in an hour), `ACCOUNT_LOCKED` (too many wrong passwords).

## AI

Chat, streaming, tool calls and embeddings through the project's own provider keys (Console → Project Settings → AI). Calls need a signed-in user or the service-role key.

```ts
const { data } = await client.ai.chat({ messages: [{ role: 'user', content: 'Summarise my last order' }] });

for await (const ev of client.ai.chatStream({ messages })) {
  if (ev.type === 'delta') process.stdout.write(ev.text);
  if (ev.type === 'error') console.error(ev.code, ev.message);
}

const { data: vectors } = await client.ai.embed(['first', 'second']); // 768 dimensions
```

Tools: pass `tools: [{ name, description, parameters }]`; run each of `data.toolCalls`, then send the reply back as `{ role: 'assistant', content: null, toolCalls }` plus one `{ role: 'tool', toolCallId, content }` per call. See https://nestcore.io/docs/ai-gateway.

### Memory, collections, threads, semantic search

```ts
// Memory: facts about the signed-in user (near-duplicates update the same memory)
await client.memory.add('Prefers vegetarian recipes', { kind: 'preference' });
const { data: mem } = await client.memory.search('what should I cook?'); // mem.degraded = keyword fallback

// Collections: documents chunked, embedded and searched (hybrid vector + keyword)
await admin.collections.create({ name: 'handbook' });                       // service-role key
await admin.collections.from('handbook').ingest({ url: 'https://example.com/guide.pdf' }, { wait: true });
const { data: hits } = await client.collections.from('handbook').search('How do refunds work?');

// Threads: saved conversations; replies stream and are stored as they arrive
const { data: thread } = await client.ai.threads.create({ title: 'Trip' });
for await (const ev of client.ai.threads.from(thread.id).run({ input: 'Plan a weekend', memory: true, collections: ['handbook'] })) {
  if (ev.type === 'delta') process.stdout.write(ev.text);
  if (ev.type === 'citation') console.log(`[${ev.index}]`, ev.title);
}

// Automatic embeddings (Console → AI → Embeddings), then search a table by meaning under RLS
const { data } = await client.db.from('articles').eq('published', true).semantic('body_embedding', 'reset my password', { k: 5 });
```

See https://nestcore.io/docs/memory-api, /docs/collections, /docs/threads and /docs/embeddings.

#### Your own embeddings, trust and batches

Memory and collections also take vectors from your own (e.g. local) embedding model; the server then calls no provider and charges nothing. Search compares only vectors of the same `model` and size.

```ts
const model = 'nomic-embed-text-v1.5';
await client.memory.add('Prefers tea', { embedding: vec, model, metadata: { trust: 'user' } });
await client.memory.search({ queryEmbedding: q, model, trust: ['user', 'tool'] }); // text query optional

// Batches: up to 100 adds, 20 searches, 500 ids / 20 subjects per call
await client.memory.addMany([{ content: 'a', embedding: va, model }, { content: 'b', embedding: vb, model }]);
const { data: batch } = await client.memory.searchMany([{ queryEmbedding: q1, model }, { query: 'tea' }]);
await client.memory.forgetMany({ ids: ['…'], subjects: ['owner:…'] });

// A collection document from chunks you embedded (ready at once; the first chunks fix the collection's model)
await client.collections.from('notes').addChunks([{ content: 'Refunds take 5 days', embedding: v }], { model, title: 'FAQ' });
await client.collections.from('notes').search({ queryEmbedding: q, model, trust: 'user' });
```

### AI credits and the OpenAI-compatible API

A project's own provider key always wins. Without one, the workspace's prepaid AI credit can pay (bought in Console → Settings → Billing).

```ts
const { data: credits } = await client.ai.credits();
// { available, active, balanceUsd, monthlyCapUsd, spentThisMonthUsd, ownKeys, creditProviders }

try {
  unwrap(await client.ai.chat({ messages }));
} catch (e) {
  if (e instanceof NestCoreError && e.isCreditsExhausted) {
    // e.reason: 'balance' | 'spend_cap'. Don't retry: offer e.buyUrl, or adding your own key.
  }
}

// Any OpenAI client works against the gateway (anon key as `apikey`, the user's token as the API key)
new OpenAI({ baseURL: client.ai.openaiBaseUrl, apiKey: accessToken, defaultHeaders: { apikey: anonKey } });
```

## Realtime

Browsers can't set WebSocket request headers, so the API key is sent via the
connection subprotocol (never in the URL — it would leak into logs/history). In
the browser the SDK uses the native `WebSocket`; for isomorphic/SSR use on
Node.js < 22, pass one:

```ts
import WebSocket from 'ws';
createClient({ apiKey, realtimeOptions: { WebSocket } });
```

```ts
const channel = nestcore.channel('room-1')
  .on('broadcast', { event: 'cursor' }, (msg) => render(msg.payload))
  .on('postgres_changes', { event: '*', table: 'messages' }, (e) => append(e.new))
  .subscribe((status) => console.log(status));

channel.send('cursor', { x, y });
channel.presence.track({ user: 'me' });
```

---

## Analytics

Analytics needs **only your project's anon key**. There is no URL to set
(`baseUrl` defaults to `https://api.nestcore.io`; set it only for self-hosting
or staging) and no separate analytics token.

| Where | Variable |
| --- | --- |
| Vite / plain web | `VITE_NESTCORE_ANON_KEY` (or `NESTCORE_ANON_KEY`) |
| Next.js | `NEXT_PUBLIC_NESTCORE_ANON_KEY` |
| Expo / React Native | `EXPO_PUBLIC_NESTCORE_ANON_KEY` |

The older `ORBITNEST_*`, `NEXT_PUBLIC_ORBITNEST_*` and `EXPO_PUBLIC_ORBITNEST_*`
names, and any API URL variable, aren't needed any more.

```ts
const nestcore = createClient({
  apiKey: process.env.NEXT_PUBLIC_NESTCORE_ANON_KEY!,
  analytics: { appVersion: '1.4.0' },
});

nestcore.analytics.track('core_action', { type: 'expense_added' });
nestcore.analytics.screen('Settings');            // screen_view { screen_name, screen }
nestcore.analytics.identify(user.id, { plan: 'pro' });
nestcore.analytics.crash(err);                   // crash { error_type, error_message, stack_trace }
await nestcore.analytics.flush();                // optional; batches go out every 5 s
```

Every event carries `anonymous_id` (one per browser or install, persisted),
`session_id`, `sdk_version` (`@nestcorehq/js/<version>`), your `app_version`
and a `device_info` block (OS, version, model where known, locale, timezone,
screen size). Analytics never throws into your app.

### Automatic events

On by default in browsers and React Native. Never on a server, so SSR pages and
API routes don't send app events for every request.

| Event | When |
| --- | --- |
| `first_open` | Once per install (in a browser: the first visit). Carries campaign properties and, in browsers, an external `referrer`. |
| `app_open` | On start (each page load in a browser) and on every return to the foreground. |
| `session_start` / `session_end` | A new session starts after more than 30 minutes in the background or idle. `session_end` has `duration_ms`; it is sent when the next session starts, stamped with the time the app went away. |
| `screen_view` | Browsers: the first page and each `pushState` / `replaceState` / `popstate` path change, with `screen_name` and `screen` set to the path (plus `path` and `title`). |
| `campaign_open` | When the page URL has `utm_*` / `gclid` parameters (see below). |
| `install_attribution` | Browsers: once per install, with `network: 'link'` when the first visit had UTM parameters, otherwise `'organic'`. |

Queued events are flushed when the page is hidden (with `fetch` `keepalive`,
which keeps the API key headers; `sendBeacon` can't send them) or when the app
goes to the background.

Turn things off with options:

```ts
createClient({
  apiKey,
  analytics: {
    autoTrack: false,       // no first_open / app_open / sessions / campaign capture
    trackPageViews: false,  // keep the rest, but call screen() yourself
    captureErrors: true,    // opt in: uncaught errors and unhandled rejections → crash events
    debug: true,            // log each batch (accepted / rejected / reasons) and transport failures
  },
});
```

Visitors who already had an anonymous id from an earlier SDK version are not
counted as new installs. Create one client per page or app: two clients send
two sets of automatic events.

### React Native and Expo

The SDK has no dependency on React Native. Pass the modules in:

```ts
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Platform, Dimensions } from 'react-native';
import Constants from 'expo-constants';
import { createClient } from '@nestcorehq/js';

export const nestcore = createClient({
  apiKey: process.env.EXPO_PUBLIC_NESTCORE_ANON_KEY!,
  analytics: {
    storage: AsyncStorage,   // keeps the anonymous id, session and install flags across launches
    appState: AppState,      // app_open on foreground, sessions, flush on background
    platform: Platform,      // platform 'ios' / 'android', plus OS, version and model in device_info
    dimensions: Dimensions,  // screen size in device_info
    appVersion: Constants.expoConfig?.version,
  },
});
```

- **`storage` is what makes the anonymous id survive a restart.** Without it
  every launch counts as a new user, and the SDK warns once. Any store with
  `getItem` / `setItem` / `removeItem` works, sync (MMKV) or async
  (AsyncStorage). If you already pass a sync `storage` adapter for auth,
  analytics uses it too.
- Without `platform: Platform`, events are sent with `platform: 'react-native'`.
- `captureErrors: true` installs an `ErrorUtils.setGlobalHandler` handler that
  records the crash and then calls the previous handler, so the red box and
  other crash reporters still work. A fatal crash is also saved and sent again
  on the next launch, in case the app died before the request went out (the
  server ignores the copy if both arrive).

**Screen views with React Navigation** (no react-navigation dependency):

```tsx
const navigationRef = useNavigationContainerRef();

<NavigationContainer
  ref={navigationRef}
  onReady={() => nestcore.analytics.trackNavigationState(navigationRef.getRootState())}
  onStateChange={(state) => nestcore.analytics.trackNavigationState(state)}
>
```

It sends a `screen_view` whenever the focused route changes, following nested
navigators. `getActiveRouteName(state)` is exported if you need the name
yourself.

### Campaigns and install attribution

```ts
// Any link that opened the app (Linking.getInitialURL(), a deep-link handler, …)
nestcore.analytics.setCampaignFromUrl(url);   // reads utm_* and gclid; returns false if there are none

// Or set it directly
nestcore.analytics.setCampaign({ source: 'reddit', medium: 'social', campaign: 'launch' });
```

Both send a `campaign_open` event and remember `utm_source`, `utm_medium`,
`utm_campaign`, `utm_content`, `utm_term` (and `gclid`) for 30 days; every
later event carries them in `properties`. In browsers the page URL is read
automatically on load, together with an external `document.referrer`.

**Android, Play Install Referrer** (with `react-native-play-install-referrer`):

```ts
import { PlayInstallReferrer } from 'react-native-play-install-referrer';

PlayInstallReferrer.getInstallReferrerInfo((info, error) => {
  if (!error) nestcore.analytics.setInstallReferrer(info.installReferrer);
});
```

This sends `install_attribution` once per install with `network:
'play_install_referrer'`, the parsed `source` / `medium` / `campaign` /
`content` / `term` / `gclid`, and `raw_referrer`. Later calls resolve `false`
without sending.

**iOS, Apple Search Ads** (AdServices `AAAttribution.attributionToken()`, iOS
14.3+, no ATT prompt needed):

```ts
const { data, error } = await nestcore.analytics.sendAppleAdsToken(token);
// data: { attributed, retry, attribution? }
```

The token goes to `POST /api/analytics/attribution/apple-ads` with your anon
key, and the server resolves it with Apple. Once the answer is `attributed` or
`retry: false`, later calls return `{ already_sent: true }` without a request,
so it is safe to call on every launch.

---

## TypeScript types from your schema

Generate row types from the live schema for end-to-end safety (typically run
server-side / in a build step, since it needs a service-role key):

```ts
import { generateTypes } from '@nestcorehq/js';
const ts = await generateTypes(serverClient.db); // → string of TS interfaces + a `Database` map
```

> Prefer the [`nestcore` CLI](https://github.com/Orbitnest/nestcore_cli)'s
> `nestcore gen types` for this in projects.

---

## Browser support

Targets ES2020 and any environment with `fetch`, `WebSocket`, `FormData`, and
`Blob` (all modern browsers; Node 22+ for isomorphic use). No polyfills needed.

`@nestcorehq/node` vs `@nestcorehq/js`: the Node SDK additionally ships a
filesystem-backed **migration runner**; the web SDK omits it (no filesystem in
the browser) and adds **session persistence adapters**. Everything else is the
same API.

---

## Development

```bash
npm install
npm run build      # → dist/ : ESM (.mjs), CJS (.js), IIFE (.global.js), + .d.ts
npm run typecheck
npm test           # runs against dist/, so build first
```

---

## Migrating from `@orbitneststudio/js`

The SDK was renamed from OrbitNest to NestCore. Switch the dependency to
`@nestcorehq/js` and update your imports; nothing else has to change at once:

- The old export names still work as deprecated aliases: `OrbitNestError`
  (same class as `NestCoreError`, so `instanceof` checks keep working),
  `OrbitNestClient` and `OrbitNestConfig`.
- The default `baseUrl` is now `https://api.nestcore.io`.
- `clientIp` is now sent as `X-NestCore-Client-IP`.
- Sessions saved under the old `orbitnest.session.*` storage key and the
  analytics ids under `orbitnest_*` are moved to the new `nestcore` keys on
  first read, so signed-in users stay signed in.
- The CDN global `OrbitNest` is kept as an alias of `NestCore`.

---

## License

MIT © NestCore
