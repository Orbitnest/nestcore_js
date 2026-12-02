# Changelog

## [0.11.0]

### Added — automatic analytics (browsers and React Native)
- **Automatic events, on by default:** `first_open` (once per install), `app_open` (on start and every return to the foreground), `session_start` / `session_end` (`duration_ms`; a new session after more than 30 minutes in the background or idle) and, in browsers, a `screen_view` for the first page and each client-side route change (`pushState` / `replaceState` / `popstate`). They run only in browsers and React Native, never on a server. Turn them off with `analytics: { autoTrack: false }`, or only page views with `trackPageViews: false`.
- **Options on `createClient`:** `analytics: { autoTrack, trackPageViews, captureErrors, debug, appVersion, storage, appState, platform, dimensions, errorUtils, flushInterval, maxBatchSize }`.
- **Every event** carries `sdk_version` (`@nestcorehq/js/0.11.0`), `app_version` (from `appVersion`) and a `device_info` block (OS, OS version, model and brand where known, locale, timezone, screen size). `platform` is `web` in browsers, `ios` / `android` when you pass React Native's `Platform`, otherwise `react-native`.
- **`captureErrors: true`** (off by default) sends `crash` events (`error_type`, `error_message`, `stack_trace`) for `window` `error` and `unhandledrejection` in browsers, and through `ErrorUtils.setGlobalHandler` in React Native, still calling the previous handler. A fatal React Native crash is kept in storage and sent again on the next launch.
- **`debug: true`** logs each batch result (accepted, rejected, per-event reasons) and transport failures. Without it analytics is silent.
- `screen(name)` now sends both `screen_name` and `screen`. New `trackNavigationState(state)` for React Navigation's `onStateChange` (no react-navigation dependency) and an exported `getActiveRouteName(state)`.
- `getAnonymousId()`, `getSessionId()`, `whenReady()` and `shutdown()` on `client.analytics`; `SDK_VERSION` export.

### Added — campaigns and install attribution
- `analytics.setCampaign({ source, medium, campaign, content, term })` and `analytics.setCampaignFromUrl(url)` (`utm_*` and `gclid`): send a `campaign_open` event and add `utm_source` / `utm_medium` / `utm_campaign` / `utm_content` / `utm_term` / `gclid` to every event for 30 days. Browsers read the page URL and an external `document.referrer` automatically.
- Browsers send `install_attribution` once per install: `network: 'link'` when the first visit had UTM parameters, otherwise `'organic'`, plus `source`, `medium`, `campaign`, `content`, `term`, `gclid` and `referrer`.
- `analytics.setInstallReferrer(raw)` for Android apps using `react-native-play-install-referrer`: sends `install_attribution` once with `network: 'play_install_referrer'` and the parsed fields.
- `analytics.sendAppleAdsToken(token)`: posts `{ anonymous_id, token, user_id? }` to `POST /api/analytics/attribution/apple-ads` with the anon key and stops after the server answers `attributed` or `retry: false`.

### Fixed
- **React Native kept no anonymous id between launches**, so every launch counted as a new user, and its events were labelled `platform: 'node'`. Pass `analytics: { storage: AsyncStorage }` (any sync or async store works; a sync auth `storage` adapter is reused) and the id, session and install flags persist. React Native is detected (`navigator.product`) and labelled `react-native`.
- A flush never sends more than 500 events per request (the server's limit). Before, a queue that grew past 500 while offline was rejected as a whole.
- `await analytics.flush()` now also waits for an automatic flush already in flight.
- Rejected batches are no longer logged with `console.warn` unless `debug` is on.

### Notes
- Only the project anon key is needed for analytics; `baseUrl` stays optional (default `https://api.nestcore.io`).
- Visitors who already had an anonymous id from 0.10 or earlier are not counted as new installs. React Native apps that upgrade send one `first_open` per device, since earlier versions stored no id there.

Earlier releases are described in the git history.
