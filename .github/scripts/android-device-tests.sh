#!/usr/bin/env bash
# Runs the device suites in the connected Android device's own Chrome (device-tests.yml).
set -euo pipefail

adb shell getprop ro.build.version.release
adb shell dumpsys package com.android.chrome | grep -m1 versionName
# The page stays on localhost, so it keeps a secure context and its cookies.
for port in 5192 5193 5194 5274; do adb reverse "tcp:$port" "tcp:$port"; done

status=0
(cd apps/vendor-portal && npx playwright test -c playwright.devices.config.ts --workers=1 screens keyboard) || status=1
(cd apps/shazlo-one && npx playwright test -c playwright.devices.config.ts --workers=1 screens) || status=1
exit "$status"
