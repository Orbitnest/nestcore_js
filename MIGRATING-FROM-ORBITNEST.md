# Migrating from OrbitNest to NestCore

The same guide is online at [nestcore.io/docs/migrating-from-orbitnest](https://nestcore.io/docs/migrating-from-orbitnest).

The backend product called OrbitNest is now **NestCore**. OrbitNest stays the name of the company. Nothing on the server was removed, so an app that still uses the old names keeps working. This guide moves it to the new names in one pass.

The short version: install the new package, keep **only** the anon key, and delete everything else.

## 1. Swap the packages

| Old package | New package | Notes |
|---|---|---|
| `orbitnest_studio_flutter` (pub.dev) | `nestcore_flutter` | Renamed in 1.9.0 |
| `@orbitneststudio/js` | `@nestcorehq/js` | Browser, React Native and Expo |
| `@orbitneststudio/node` | `@nestcorehq/node` | Servers and scripts |
| `@orbitneststudio/cli` | `@nestcorehq/cli` | Command `nestcore`; `orbitnest` still works as an alias |
| `@orbitneststudio/mcp-server` | `@nestcorehq/mcp-server` | Command `nestcore-mcp`; `orbitnest-mcp` still works as an alias |

Very old projects may use the earlier `@orbitnest/*` names. They move to the same `@nestcorehq/*` packages. The old packages are deprecated and get no new releases.

```bash
# Flutter
flutter pub remove orbitnest_studio_flutter
flutter pub add nestcore_flutter

# JavaScript, React Native, Expo
npm uninstall @orbitneststudio/js && npm install @nestcorehq/js

# Node.js
npm uninstall @orbitneststudio/node && npm install @nestcorehq/node

# CLI
npm uninstall -g @orbitneststudio/cli && npm install -g @nestcorehq/cli

# MCP server (Claude Code)
claude mcp remove orbitnest
claude mcp add nestcore -- npx -y @nestcorehq/mcp-server
```

Then update the imports:

```diff
- import 'package:orbitnest_studio_flutter/orbitnest_studio_flutter.dart';
+ import 'package:nestcore_flutter/nestcore_flutter.dart';

- import { createClient } from '@orbitneststudio/js';
+ import { createClient } from '@nestcorehq/js';
```

## 2. Rename the environment variables

| Old | New | Where |
|---|---|---|
| `ORBITNEST_ANON_KEY` | `NESTCORE_ANON_KEY` | Apps. The only setting a client app needs |
| `ORBITNEST_URL`, `ORBITNEST_API_URL` | Remove | See [Remove the API URL](#3-remove-the-api-url) |
| `ORBITNEST_ANALYTICS_TOKEN` | Remove from apps | Analytics work with the anon key. Keep a token (as `NESTCORE_ANALYTICS_TOKEN`) only for servers and game engines without an SDK |
| `ORBITNEST_SERVICE_ROLE_KEY` | `NESTCORE_SERVICE_ROLE_KEY` | Servers only. Never ship it in an app |
| `ORBITNEST_PROJECT_SLUG` | Remove | The SDKs read the slug from the key. Keep a `NESTCORE_PROJECT_SLUG` only if you pass `projectSlug` to override it |
| `EXPO_PUBLIC_ORBITNEST_ANON_KEY` | `EXPO_PUBLIC_NESTCORE_ANON_KEY` | Expo |
| `EXPO_PUBLIC_ORBITNEST_URL`, `EXPO_PUBLIC_ORBITNEST_API_URL` | Remove | Expo |
| `NEXT_PUBLIC_ORBITNEST_ANON_KEY` | `NEXT_PUBLIC_NESTCORE_ANON_KEY` | Next.js. Drop any `NEXT_PUBLIC_ORBITNEST_*URL` |
| `ORBITNEST_DEBUG`, `ORBITNEST_API_TIMEOUT` | `NESTCORE_DEBUG`, `NESTCORE_API_TIMEOUT` | Flutter `.env` |
| `ORBITNEST_EMAIL`, `ORBITNEST_PASSWORD`, `ORBITNEST_MFA_CODE` | `NESTCORE_EMAIL`, `NESTCORE_PASSWORD`, `NESTCORE_MFA_CODE` | CLI in CI |
| `ORBITNEST_MCP_*`, `ORBITNEST_ENV_FILE`, `ORBITNEST_MIGRATIONS_DIR` | `NESTCORE_MCP_*`, `NESTCORE_ENV_FILE`, `NESTCORE_MIGRATIONS_DIR` | MCP client config |

Rename them everywhere they live: `.env` files, CI secrets, EAS and Vercel environment settings, and MCP client configs.

What still reads the old names:

- **Flutter** reads `ORBITNEST_*` keys in `.env` when the `NESTCORE_*` key is not set.
- **CLI** (0.12.0+) and **MCP server** (2.3.0+) read `ORBITNEST_*` variables and print a one-time notice on stderr that names the new variable.
- **Edge functions and jobs** get both `NESTCORE_ANON_KEY` and `ORBITNEST_ANON_KEY`.
- **The JavaScript and Node.js SDKs** don't read environment variables. Your code passes the key in, so rename the variable in your code and your env files together. `EXPO_PUBLIC_`, `NEXT_PUBLIC_` and `VITE_` variables are read by your bundler, not by NestCore.

## 3. Remove the API URL

Apps never need an API URL. Every SDK defaults to `https://api.nestcore.io`, and the project slug is inside the anon key. A client app needs one value: the anon key.

```diff
  # .env (Flutter)
- ORBITNEST_URL=https://api.orbitnest.io
- ORBITNEST_ANON_KEY=eyJhbGciOi...
- ORBITNEST_ANALYTICS_TOKEN=...
+ NESTCORE_ANON_KEY=eyJhbGciOi...
```

```dart
await EnvConfig.initialize();
final nestcore = NestCoreClient.create();
```

```diff
  // Expo / React Native
- const client = createClient({
-   apiKey: process.env.EXPO_PUBLIC_ORBITNEST_ANON_KEY!,
-   baseUrl: process.env.EXPO_PUBLIC_ORBITNEST_API_URL,
- });
+ const client = createClient({ apiKey: process.env.EXPO_PUBLIC_NESTCORE_ANON_KEY! });
```

```ts
// Node.js server
import { createClient } from '@nestcorehq/node';

const admin = createClient({ apiKey: process.env.NESTCORE_SERVICE_ROLE_KEY! });
```

The CLI and the MCP server also need no URL. Remove `NESTCORE_API_URL` (or `ORBITNEST_API_URL`) from your MCP client config and CI.

### Self-hosting or staging only

Set a URL only when your API does not run at `https://api.nestcore.io`:

| Tool | Setting |
|---|---|
| JavaScript and Node.js SDKs | `createClient({ apiKey, baseUrl: 'https://api.example.com' })` |
| Flutter SDK | `NESTCORE_API_URL=https://api.example.com` in `.env` |
| CLI | `NESTCORE_API_URL`, or `nestcore login --url https://api.example.com` |
| MCP server | `"NESTCORE_API_URL": "https://api.example.com"` in the client's `env` block |

## 4. Move to the api.nestcore.io host

The API host is now `api.nestcore.io`. The old `api.orbitnest.io` is a permanent alias. It serves the same projects, keys, users and data, so nothing breaks if you miss a spot.

Replace `api.orbitnest.io` with `api.nestcore.io` in any URL you wrote by hand, such as REST calls, webhook tools or Postman collections. Most apps can delete the URL instead (see the previous step). Leave other `orbitnest.io` addresses alone: the company website and app pages keep that domain.

The CLI (0.12.0+) and the MCP server (2.3.0+) print a one-time notice when they are pointed at `api.orbitnest.io`.

## 5. Rename OrbitNest types and classes

The old names are deprecated aliases of the new ones, so code keeps compiling with warnings. Rename them to clear the warnings. The aliases will be removed in a future major version.

| SDK | Old | New |
|---|---|---|
| Flutter | `OrbitNestClient`, `OrbitNestAuth`, `OrbitNestDatabase`, `OrbitNestStorage`, `OrbitNestRealtime`, `OrbitNestFunctions` | `NestCoreClient`, `NestCoreAuth`, `NestCoreDatabase`, `NestCoreStorage`, `NestCoreRealtime`, `NestCoreFunctions` |
| Flutter | `OrbitNestAi`, `OrbitNestMemory`, `OrbitNestCollections`, `OrbitNestException`, `OrbitNestConstants`, `OrbitNestLogger` | `NestCoreAi`, `NestCoreMemory`, `NestCoreCollections`, `NestCoreException`, `NestCoreConstants`, `NestCoreLogger` |
| JavaScript, Node.js | `OrbitNestClient`, `OrbitNestConfig`, `OrbitNestError` | `NestCoreClient`, `NestCoreConfig`, `NestCoreError` |
| JavaScript CDN build | global `OrbitNest` | global `NestCore` |

`OrbitNestError` is the same class as `NestCoreError`, so `instanceof` checks keep working during the switch. In Flutter, `on OrbitNestException catch` keeps working the same way.

## 6. Let the SDK send your analytics

Many apps carried a hand-written analytics sender that posted events with an `x-analytics-token` header and needed the API URL. Delete it and use the SDK:

```dart
nestcore.analytics.identify(user.id);
nestcore.analytics.screen('home');
nestcore.analytics.track('expense_added', properties: {'amount': 12.5});
```

```ts
nestcore.analytics.identify(user.id);
nestcore.analytics.screen('home');
nestcore.analytics.track('expense_added', { amount: 12.5 });
```

- **Only the anon key.** No analytics token and no URL in the app.
- **Anonymous users count.** The SDK keeps a persisted anonymous id, so events sent before sign-in belong to the same person across launches (Flutter from 1.12.0, browsers via `localStorage`, React Native from `@nestcorehq/js` 0.11.0). Call `identify()` after sign-in.
- **Automatic events.** App opens, sessions, first opens and screen views are tracked automatically from `nestcore_flutter` 1.13.0 and `@nestcorehq/js` 0.11.0. Until you upgrade, call `screen()` yourself.
- **Keep a token only where there is no SDK,** for example a server-to-server sender or a game engine. See [Analytics](https://nestcore.io/docs/analytics).

## What keeps working

You don't have to migrate everything at once. These keep working:

- Project slugs, keys, data and users. Nothing is renamed on the server.
- Signed-in users stay signed in. The SDKs move sessions and analytics ids saved under the old `orbitnest*` storage keys to the new ones.
- The CLI reads `~/.orbitnest/credentials.json` and `.orbitnest/config.json` when the `.nestcore` files don't exist.
- The MCP server still runs calls to the old `orbitnest_*` tool names.
- Webhooks still send the `X-Orbitnest-*` headers next to `X-Nestcore-*`, and realtime still accepts the `orbitnest.*` subprotocols.
- App bundle ids such as `io.orbitnest.*` are yours, not NestCore's. Leave them as they are.

## Checklist

1. Swap the package and the imports.
2. Rename `ORBITNEST_*` variables to `NESTCORE_*` in `.env` files, CI secrets and hosting settings.
3. Delete every API URL variable and every `baseUrl`, unless you self-host.
4. Delete the analytics token and any hand-written analytics sender from client apps. Use `nestcore.analytics`.
5. Replace `api.orbitnest.io` with `api.nestcore.io` anywhere a URL is still written out.
6. Rename `OrbitNest*` types to `NestCore*` until the deprecation warnings are gone.
7. Update the CLI and MCP server, and remove `NESTCORE_API_URL` from their config. Run a command and check that no deprecation notice is printed.
8. Run the app, then check that events arrive in Studio under Analytics.
