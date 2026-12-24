#!/usr/bin/env bash
# ios-safari-tests.sh <iphone|ipad> <simulator model>: the screens in Safari on a new iOS simulator.
# safaridriver must be listening on port 4723.
set -euo pipefail

udid=$(xcrun simctl create device-tests "$2")
trap 'xcrun simctl shutdown "$udid" || true; xcrun simctl delete "$udid" || true' EXIT
xcrun simctl boot "$udid"
xcrun simctl bootstatus "$udid" -b
# Safari's first start is slow; do it before safaridriver's own time limit runs.
xcrun simctl launch "$udid" com.apple.mobilesafari
sleep 15
SAFARI_NAME="safari-$1" SAFARI_UDID="$udid" npx playwright test -c test/devices/playwright.safari.config.ts --output "test-results/safari-$1"
