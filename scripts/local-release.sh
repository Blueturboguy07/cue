#!/bin/bash
# Build cue and sign it with the stable local certificate (scripts/sign-local.sh), so
# macOS keeps the Screen Recording / Microphone grants, then:
#   install  (npm run update:local)   replace /Applications/cue.app and relaunch it
#   publish  (npm run release:local)  upload it as the latest GitHub release; installed
#                                     copies download it and install it when they quit
set -euo pipefail
cd "$(dirname "$0")/.."
WHAT="${1:-}"
case "$WHAT" in install|publish) ;; *) echo "usage: $0 install|publish" >&2; exit 2 ;; esac
REPO=lukeli170/cueedit # keep in step with UPDATE_FEED in main.js

# A numeric build suffix makes every build compare newer than the last;
# a version bump from upstream (0.2.12-...) still sorts above it.
VERSION="$(node -p "require('./package.json').version")-cueedit.$(date +%s)"
ARCH="$(node -p process.arch)"
APP="dist/mac$([ "$ARCH" = arm64 ] && echo -arm64)/cue.app"

npx electron-builder --dir -c.extraMetadata.version="$VERSION"
scripts/sign-local.sh "$APP"

if [ "$WHAT" = install ]; then
  osascript -e 'tell application id "com.cue.overlay" to quit' 2>/dev/null || true
  for _ in $(seq 20); do pgrep -f /Applications/cue.app/Contents/MacOS/ >/dev/null || break; sleep 0.5; done
  pkill -f /Applications/cue.app/Contents/MacOS/ || true
  # Copy first, then swap, so a failed copy never leaves you without an app.
  rm -rf /Applications/cue.app.new
  ditto "$APP" /Applications/cue.app.new
  rm -rf /Applications/cue.app
  mv /Applications/cue.app.new /Applications/cue.app
  open /Applications/cue.app
  echo "[cue] installed $VERSION"
  exit 0
fi

ZIP="dist/cue-$VERSION-mac-$ARCH.zip"
ditto -c -k --sequesterRsrc --keepParent "$APP" "$ZIP"
# electron-updater's feed file. JSON is valid YAML, so no YAML writer is needed.
node -e '
  const fs = require("fs"), path = require("path"), crypto = require("crypto");
  const [zip, version] = process.argv.slice(1);
  const bytes = fs.readFileSync(zip);
  const sha512 = crypto.createHash("sha512").update(bytes).digest("base64");
  const url = path.basename(zip);
  fs.writeFileSync("dist/latest-mac.yml", JSON.stringify({ version, files: [{ url, sha512, size: bytes.length }], path: url, sha512, releaseDate: new Date().toISOString() }, null, 2));
' "$ZIP" "$VERSION"
gh release create "v$VERSION" "$ZIP" dist/latest-mac.yml --repo "$REPO" --latest \
  --title "cue $VERSION" \
  --notes "Built from $(git rev-parse --short HEAD) and signed with the local certificate. Installed copies update themselves; a first install still needs the zip from here."
echo "[cue] published $VERSION"
