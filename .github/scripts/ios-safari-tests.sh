#!/usr/bin/env bash
# ios-safari-tests.sh <iphone|ipad> <simulator model>...: the screens in Safari on a new iOS simulator,
# of the first model this Mac has.
# safaridriver must be listening on port 4723.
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
xcrun simctl bootstatus "$udid" -b
# safaridriver asks macOS where Simulator.app is, and macOS knows only the one that was opened last.
open "$(xcode-select -p)/Applications/Simulator.app" --args -CurrentDeviceUDID "$udid"
# Safari's first start is slow; do it before safaridriver's own time limit runs.
xcrun simctl launch "$udid" com.apple.mobilesafari
sleep 15
SAFARI_NAME="safari-$kind" SAFARI_UDID="$udid" npx playwright test -c test/devices/playwright.safari.config.ts --output "test-results/safari-$kind"
