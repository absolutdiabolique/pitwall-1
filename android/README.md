# Pitwall for Android

A native Android shell around the Pitwall viewer, plus the things a phone does better than a browser tab.

## Why a native shell around the site

The viewer in `static/` is already a full broadcast: WebGL 3D with the NOVA car, AudioWorklet engine sound,
a binary WebSocket feed, timing tower, practice, markets, schedule, standings, rules. Rewriting that in
Compose would mean two front ends drifting apart forever. Instead the app loads the live site in a tuned
WebView, so **every site deploy reaches the app instantly with no app update**, and the native layer adds:

| Native feature | What it does |
| --- | --- |
| Bottom bar | Live · Markets · Schedule · Standings · More (Practice, Rules, API docs, Share, Settings). Navigates through the viewer's own router, so the live feed never reconnects. |
| Session alerts | "Qualifying in 5 min" and "Lights out" notifications. No push service or credentials: a WorkManager job reads `/api/schedule` every 15 min and arms local alarms, corrected for clock skew. |
| Home-screen widget | Live phase and a ticking countdown to the next qualifying session. |
| Landscape = immersive | Turn the phone sideways on the live page: system bars and the bottom bar disappear. |
| Screen stays on | During live sessions only. |
| Uploads and downloads | Bot `.py` upload and livery images through the system picker; the livery template (a `data:` URL the WebView would drop) saves to Downloads/Pitwall. |
| Built-in copy of the site | `static/` ships inside the APK. If the site is down, one tap switches to it (or pick it permanently in Settings). |
| Deep links + shortcuts | `pitwall://markets`, links to pitwalls.vercel.app, and long-press launcher shortcuts. |
| JS bridge | `window.PitwallAndroid` (`vibrate`, `share`, `openSettings`, `version`) and `window.PITWALL_NATIVE` so the site can light up app-only touches later. |

## Where the server is

Nothing about the race server is hard-wired. By default the app reads the site's own `/config.js`
(`window.PITWALL_API` or `window.PITWALL_API_SOURCE`), so when the server moves (Eric's PC today,
Railway tomorrow) the app follows the next site deploy. **Settings → Race server** overrides it on the phone,
and `-Ppitwall.api=https://...` / `-Ppitwall.site=https://...` bake a different default into a build.

## Build

```sh
cd android
./gradlew assembleDebug          # app/build/outputs/apk/debug/app-debug.apk
./gradlew testDebugUnitTest
```

Needs JDK 17+ and the Android SDK (platform 35). CI builds the debug APK on every change to `android/` or
`static/` (`.github/workflows/android.yml`); download it from the run's **pitwall-debug-apk** artifact.

The debug build installs as `app.pitwall.android.debug` next to a future release build. Release builds
have no signing config on purpose: signing keys never go in this repo.
