#!/bin/bash
set -euo pipefail
if [[ $# != 2 || ! $2 =~ ^[A-Z0-9]{10}$ ]]; then
    echo "Usage: $0 OUTPUT_DIR APPLE_TEAM_ID" >&2
    exit 2
fi
here="$(cd "$(dirname "$0")" && pwd)"
out="$1"
mkdir -p "$out"
bundle="$out/com.cue.overlay.camera.systemextension"
binary="$bundle/Contents/MacOS/com.cue.overlay.camera"
mkdir -p "$(dirname "$binary")"

sed "s/TEAMID/$2/g" "$here/Info.plist" > "$bundle/Contents/Info.plist"
for target in extension host; do
    sed "s/TEAMID/$2/g" "$here/$target.entitlements.plist" > "$out/$target.entitlements.plist"
done
for arch in arm64 x86_64; do
    xcrun swiftc -O -target "$arch-apple-macos13.0" -sdk "$(xcrun --show-sdk-path)" \
        "$here/main.swift" -o "$binary.$arch"
done
xcrun lipo -create "$binary.arm64" "$binary.x86_64" -output "$binary"
rm "$binary.arm64" "$binary.x86_64"
plutil -lint "$bundle/Contents/Info.plist" "$out/"*.entitlements.plist
archs=" $(xcrun lipo -archs "$binary") "
[[ $archs == *" arm64 "* && $archs == *" x86_64 "* ]]
