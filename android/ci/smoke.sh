#!/usr/bin/env bash
# Emulator smoke test: install the debug APK, open the live page, a deep link, landscape and Settings,
# save screenshots + UI dumps, and fail on any crash. Run by .github/workflows/android.yml.
set -u
PKG=app.pitwall.android.debug
OUT=${1:-shots}
mkdir -p "$OUT"
texts() { adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1; adb pull /sdcard/ui.xml "$OUT/$1.xml" >/dev/null 2>&1
  echo "== $1: visible text"; grep -o 'text="[^"]\+"' "$OUT/$1.xml" | sed 's/text=//' | head -40 | tr '\n' ' '; echo; }
shot() { adb exec-out screencap -p > "$OUT/$1.png"; texts "$1"; }

adb install -r app/build/outputs/apk/debug/app-debug.apk
adb shell pm grant $PKG android.permission.POST_NOTIFICATIONS || true
adb logcat -c
adb shell am start -W -n $PKG/app.pitwall.android.MainActivity
sleep 30; shot 1-live
adb shell am start -W -a android.intent.action.VIEW -d "pitwall://schedule" $PKG
sleep 10; shot 2-schedule
adb shell am start -W -a android.intent.action.VIEW -d "pitwall://markets" $PKG
sleep 10; shot 3-markets
adb shell am start -W -a android.intent.action.VIEW -d "pitwall://" $PKG
adb shell settings put system accelerometer_rotation 0
adb shell settings put system user_rotation 1
sleep 12; shot 4-live-landscape
adb shell settings put system user_rotation 0
sleep 12; shot 5-live-portrait
# portrait: the site's own nav pills give way to the native bottom bar
if grep -q 'text="Practice"' "$OUT/5-live-portrait.xml"; then echo "WARN: site nav pills still showing in portrait"; fi
adb shell dumpsys jobscheduler | grep -c "$PKG" | sed 's/^/scheduled jobs for app: /'
adb logcat -d > "$OUT/logcat.txt"
echo "== WebView console / app log"
grep -E "chromium|Pitwall|Console" "$OUT/logcat.txt" | grep -v "^$" | tail -40
if grep -E "FATAL EXCEPTION|ANR in $PKG" "$OUT/logcat.txt"; then
  echo "app crashed"; grep -A30 "FATAL EXCEPTION" "$OUT/logcat.txt" | head -60; exit 1
fi
echo "== app lifecycle"
grep -E "$PKG|AndroidRuntime|renderer|RenderProcessGone|Process .* died" "$OUT/logcat.txt" | grep -v "RENDER WARNING" | tail -40
adb shell pidof $PKG >/dev/null || { echo "app is not running at the end"; exit 1; }
echo "smoke test passed"
