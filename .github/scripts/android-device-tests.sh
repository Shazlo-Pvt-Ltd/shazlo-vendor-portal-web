#!/usr/bin/env bash
# Runs the device suites in the connected Android device's own Chrome (device-tests.yml).
set -euo pipefail

adb shell getprop ro.build.version.release
adb shell dumpsys package com.android.chrome | grep -m1 versionName
# The page stays on localhost, so it keeps a secure context and its cookies.
for port in 5192 5193 5194 5274; do adb reverse "tcp:$port" "tcp:$port"; done

# Now and then Android opens its on-screen keyboard for every field, whatever its settings say. The page
# then moves, and Playwright presses where things were. So the keyboard apps are off until the last test:
# the apps themselves, because Android turns a keyboard that is only switched off back on.
keyboards=$(adb shell ime list -s | tr -d '\r' | cut -d/ -f1 | sort -u)
for app in $keyboards; do adb shell pm disable-user --user 0 "$app" < /dev/null; done

status=0
(cd apps/vendor-portal && npx playwright test -c playwright.devices.config.ts --workers=1 screens) || status=1
(cd apps/shazlo-one && npx playwright test -c playwright.devices.config.ts --workers=1 screens) || status=1

# The on-screen keyboard's own test comes last, with the keyboard apps back on. Android takes a moment to
# find them again, and until then a reset chooses none.
for app in $keyboards; do adb shell pm enable "$app" < /dev/null; done
for _ in $(seq 30); do
  adb shell ime reset | grep "Selected: [a-z]" && break
  sleep 1
done
# The emulator has a hardware keyboard, so the one on the screen has to be asked for.
adb shell settings put secure show_ime_with_hard_keyboard 1
# This test touches the glass itself, so nothing may lie over the page: not Chrome's question about
# notifications, and not "Launcher isn't responding", which a slow emulator shows now and then.
adb shell pm grant com.android.chrome android.permission.POST_NOTIFICATIONS || true
adb shell settings put global hide_error_dialogs 1
# Android reads that setting only when its configuration changes, so change it and change it back.
adb shell cmd uimode night yes
adb shell cmd uimode night no
# A box that is there already goes with the launcher. Not during the test: the launcher draws the bar at the
# bottom of the screen, and the page changes height when that comes back, between a touch and its click.
adb shell am force-stop com.google.android.apps.nexuslauncher
(cd apps/vendor-portal && npx playwright test -c playwright.devices.config.ts --workers=1 keyboard) || status=1
adb shell dumpsys window | grep -E "mCurrentFocus|mFocusedApp" || true
adb shell dumpsys input_method | grep -E "mInputShown|mShowImeWithHardKeyboard" || true
exit "$status"
