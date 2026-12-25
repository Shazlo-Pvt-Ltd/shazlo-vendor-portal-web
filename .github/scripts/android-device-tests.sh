#!/usr/bin/env bash
# Runs the device suites in the connected Android device's own Chrome (device-tests.yml).
set -euo pipefail

adb shell getprop ro.build.version.release
adb shell dumpsys package com.android.chrome | grep -m1 versionName
# The page stays on localhost, so it keeps a secure context and its cookies.
for port in 5192 5193 5194 5274; do adb reverse "tcp:$port" "tcp:$port"; done

status=0
(cd apps/vendor-portal && npx playwright test -c playwright.devices.config.ts --workers=1 screens) || status=1
# Its own question about notifications would lie over the page and take the presses.
adb shell pm grant com.android.chrome android.permission.POST_NOTIFICATIONS || true
# Nor may "Launcher isn't responding", which a slow emulator shows now and then.
adb shell settings put global hide_error_dialogs 1
# The emulator has a hardware keyboard, so Android keeps its own hidden unless it is asked for.
adb shell settings put secure show_ime_with_hard_keyboard 1
(cd apps/vendor-portal && npx playwright test -c playwright.devices.config.ts --workers=1 keyboard) || status=1
adb shell dumpsys window | grep -E "mCurrentFocus|mFocusedApp" || true
adb shell dumpsys input_method | grep -E "mInputShown|mShowImeWithHardKeyboard" || true
adb shell settings put secure show_ime_with_hard_keyboard 0
(cd apps/shazlo-one && npx playwright test -c playwright.devices.config.ts --workers=1 screens) || status=1
exit "$status"
