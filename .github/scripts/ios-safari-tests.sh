#!/usr/bin/env bash
# ios-safari-tests.sh <iphone|ipad> <simulator model>...: the screens in Safari on a new iOS simulator,
# of the first model this Mac has. Appium must be listening on port 4724: Safari 27.2's own driver
# finds no Simulator on macOS 15, whatever macOS is told.
set -euo pipefail

kind=$1
shift
udid=
for model in "$@"; do
  if udid=$(xcrun simctl create device-tests "$model"); then break; fi
done
[ -n "$udid" ] || { echo "None of these simulators exist here: $*" >&2; exit 1; }
echo "Testing on $model"
trap 'xcrun simctl shutdown "$udid" || true; xcrun simctl delete "$udid" || true' EXIT
xcrun simctl boot "$udid"
xcrun simctl bootstatus "$udid" -b | tail -1
# Safari's first start is slow; do it before the tests' own time limit runs.
xcrun simctl launch "$udid" com.apple.mobilesafari
sleep 15
SAFARI_NAME="safari-$kind" SAFARI_UDID="$udid" SAFARI_DRIVER=http://localhost:4724 npx playwright test -c test/devices/playwright.safari.config.ts --output "test-results/safari-$kind"
