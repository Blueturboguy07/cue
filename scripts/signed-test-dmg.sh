#!/bin/bash
# signed-test-dmg.sh <branch>
#
# Makes ONE signed and notarized dmg of a test branch, on the release Mac. It publishes nothing: no release,
# no tag, no update feed. Steps: publik-build.yml for the branch (a green run of the same commit is reused),
# sign with the keychain identity, notarize and staple the app, pack the dmg, notarize and staple the dmg.
# The app in the dmg does not look for updates, so a tester keeps this build until they install another one.
# The cue camera is included only when CUE_CAMERA_PROFILE names a profile file; without it the eye contact
# preview window works, the camera does not.
#   CUE_TEST_DMG_OUT   folder for the dmg (default: Desktop)
set -euo pipefail
umask 022

REPO=Blueturboguy07/cue
BUNDLE_ID=com.cue.overlay
TEAM=R5R3ZS54LV
SIGN_ID="Developer ID Application: Mann Bellani ($TEAM)"
NOTARY_PROFILE="${NOTARY_PROFILE:-publik-asc}"
ENT=build-resources/entitlements.mac.plist
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${CUE_TEST_DMG_OUT:-$HOME/Desktop}"

say() { printf '%s\n' "$*"; }
die() { printf 'STOP: %s\n' "$*" >&2; exit 1; }
source "$ROOT/scripts/mac-release-signing.sh"
cd "$ROOT"

BRANCH="${1:-}"
[ -n "$BRANCH" ] && [ "$BRANCH" != main ] || die "usage: scripts/signed-test-dmg.sh <branch of $REPO, not main>"
SHA="$(gh api "repos/$REPO/commits/$BRANCH" --jq .sha)" || die "no branch $BRANCH in $REPO"
[ "$(git rev-parse HEAD)" = "$SHA" ] || die "check out $BRANCH first: HEAD is not ${SHA:0:9}"
[ -z "$(git status --porcelain --untracked-files=no)" ] || die "the checkout has local changes"
SIGN_CERT="$(security find-identity -v -p codesigning | awk -v id="\"$SIGN_ID\"" 'index($0, id) { print $2; exit }')"
[ -n "$SIGN_CERT" ] || die "no $SIGN_ID in the keychain"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/cue-test-dmg.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

run_id() {
  gh run list -R "$REPO" --workflow publik-build.yml --commit "$SHA" --json databaseId,status,conclusion \
    --jq '[.[] | select(.status != "completed" or .conclusion == "success")][0].databaseId // empty'
}
RUN="$(run_id)"
if [ -z "$RUN" ]; then
  say "starting the CI build of ${SHA:0:9} (about 12 minutes)"
  gh workflow run publik-build.yml -R "$REPO" --ref "$BRANCH"
  for _ in $(seq 1 20); do RUN="$(run_id)"; [ -n "$RUN" ] && break; sleep 6; done
  [ -n "$RUN" ] || die "the CI build did not start"
fi
gh run watch "$RUN" -R "$REPO" --interval 30 --exit-status >/dev/null || die "the CI build failed: gh run view $RUN -R $REPO"

gh run download "$RUN" -R "$REPO" -n mac-universal-unsigned-app -D "$WORK/artifact"
ditto -x -k "$WORK"/artifact/cue-*-mac-universal-unsigned-app.zip "$WORK/x"
APP="$WORK/x/cue.app"
[ -d "$APP" ] || die "no cue.app in the CI build"
VERSION="$(plutil -extract CFBundleShortVersionString raw -o - "$APP/Contents/Info.plist")"
/usr/libexec/PlistBuddy -c 'Add :LSEnvironment dict' "$APP/Contents/Info.plist" 2>/dev/null || true
/usr/libexec/PlistBuddy -c 'Add :LSEnvironment:PUBLIK_UPDATES string 0' "$APP/Contents/Info.plist"

CAMERA_WORK=""
if [ -n "${CUE_CAMERA_PROFILE:-}" ]; then
  CAMERA_WORK="$WORK/camera"
  prepare_camera_profile "$CUE_CAMERA_PROFILE" "$CAMERA_WORK"
fi
sign_app "$APP" "$SIGN_CERT" "$CAMERA_WORK"
codesign --verify --deep --strict "$APP" || die "the signature check failed"

notarize() { # file to send, file to staple
  local result
  say "notarizing $(basename "$2")"
  result="$(xcrun notarytool submit "$1" --keychain-profile "$NOTARY_PROFILE" --wait --output-format json)"
  [ "$(plutil -extract status raw -o - - <<<"$result")" = Accepted ] || die "Apple did not accept it: $result"
  xcrun stapler staple "$2" >/dev/null || die "stapling failed: $2"
}
ditto -c -k --keepParent "$APP" "$WORK/app.zip"
notarize "$WORK/app.zip" "$APP"

mkdir "$WORK/dmg"
ditto "$APP" "$WORK/dmg/cue.app"
ln -s /Applications "$WORK/dmg/Applications"
DMG="$OUT/cue-$VERSION-test-${SHA:0:7}.dmg"
hdiutil create -quiet -ov -volname "cue test" -srcfolder "$WORK/dmg" -format UDZO "$DMG"
codesign --force --sign "$SIGN_CERT" --timestamp "$DMG"
notarize "$DMG" "$DMG"
spctl -a -t exec "$APP" || die "Gatekeeper refuses the app"
spctl -a -t open --context context:primary-signature "$DMG" || die "Gatekeeper refuses the dmg"
say "ready: $DMG"
