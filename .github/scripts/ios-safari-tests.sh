#!/usr/bin/env bash
# ios-safari-tests.sh <iphone|ipad> <simulator model>...: the screens in Safari on a new iOS simulator,
# of the first model this Mac has.
# Starts its own safaridriver on port 4723.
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
# safaridriver asks macOS where Simulator.app is. A runner has several Xcodes, and macOS may know none of theirs.
simulator="$(xcode-select -p)/Applications/Simulator.app"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$simulator"
open "$simulator" --args -CurrentDeviceUDID "$udid"
open -b com.apple.iphonesimulator || echo "macOS still finds no Simulator.app"
# One that was already running keeps what it knew before.
pkill -x safaridriver || true
DEVELOPER_DIR="$(xcode-select -p)" nohup safaridriver -p 4723 --diagnose >> safaridriver.log 2>&1 &
# Safari's first start is slow; do it before safaridriver's own time limit runs.
xcrun simctl launch "$udid" com.apple.mobilesafari
sleep 15
SAFARI_NAME="safari-$kind" SAFARI_UDID="$udid" npx playwright test -c test/devices/playwright.safari.config.ts --output "test-results/safari-$kind"
