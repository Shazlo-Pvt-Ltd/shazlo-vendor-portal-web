#!/usr/bin/env bash
# Runs the device suites in the connected Android device's own Chrome (device-tests.yml).
set -euo pipefail

adb shell getprop ro.build.version.release
adb shell dumpsys package com.android.chrome | grep -m1 versionName
# The page stays on localhost, so it keeps a secure context and its cookies.
for port in 5192 5193 5194 5274; do adb reverse "tcp:$port" "tcp:$port"; done

status=0
(cd apps/vendor-portal && npx playwright test -c playwright.devices.config.ts --workers=1 screens) || status=1
(cd apps/shazlo-one && npx playwright test -c playwright.devices.config.ts --workers=1 screens) || status=1

# The on-screen keyboard comes last: Android 16 keeps it on for whatever follows, and Playwright's own
# presses miss while it is open. The emulator has a hardware keyboard, so it has to be asked for.
adb shell settings put secure show_ime_with_hard_keyboard 1
# This test touches the glass itself, so nothing may lie over the page: not Chrome's question about
# notifications, and not "Launcher isn't responding", which a slow emulator shows now and then.
adb shell pm grant com.android.chrome android.permission.POST_NOTIFICATIONS || true
adb shell settings put global hide_error_dialogs 1
# Android reads that setting only when its configuration changes, so change it and change it back.
adb shell cmd uimode night yes
adb shell cmd uimode night no
(cd apps/vendor-portal && npx playwright test -c playwright.devices.config.ts --workers=1 keyboard) || status=1
adb shell dumpsys window | grep -E "mCurrentFocus|mFocusedApp" || true
adb shell dumpsys input_method | grep -E "mInputShown|mShowImeWithHardKeyboard" || true
exit "$status"
