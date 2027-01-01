#!/bin/bash
# Sourced by publik-release.sh. Requires its release paths and identity variables.

CAMERA_ID=com.cue.overlay.camera
EYE_HELPER_ID=com.cue.overlay.eye-helper

prepare_camera_profile() {
  local source="$1" work="$2"
  mkdir -p "$work"
  cp "$source" "$work/embedded.provisionprofile" || die "cannot read camera profile: $source"
  # Limit trust to Apple system roots and to Apple's Mac profile signing certificate type.
  security find-certificate -a -p -c 'Apple Root CA' /System/Library/Keychains/SystemRootCertificates.keychain >"$work/apple-roots.pem" ||
    die "cannot read the Apple system trust roots"
  /usr/bin/openssl cms -verify -binary -inform DER -in "$work/embedded.provisionprofile" \
    -CAfile "$work/apple-roots.pem" -CApath "$work" -purpose any \
    -signer "$work/profile-signer.pem" -out "$work/profile.plist" >/dev/null 2>&1 ||
    die "cue Camera profile has an invalid or expired Apple signature (an old profile: download a new one): $source"
  local signer
  signer="$(/usr/bin/openssl x509 -in "$work/profile-signer.pem" -noout -text)" || die "cannot read the signer of the cue Camera profile"
  grep -qE '^ *1\.2\.840\.113635\.100\.4\.11:' <<<"$signer" ||
    die "cue Camera profile was not signed by Apple's Mac provisioning profile signer: $source"
  validate_camera_profile "$work/profile.plist" "$work/host.plist"
}

validate_camera_profile() {
  # SIGN_CERT is the exact identity fingerprint from security find-identity, also used to sign.
  python3 - "$1" "$2" "$TEAM" "$BUNDLE_ID" "$SIGN_CERT" "$ENT" "$ROOT/native/eye-contact/mac/host.entitlements.plist" <<'PY'
from datetime import datetime, timezone
from hashlib import sha1
from pathlib import Path
import plistlib
import sys

profile_path, output, team, bundle, fingerprint, base, camera = sys.argv[1:]

def stop(reason):
    sys.exit(f"STOP: cue Camera provisioning profile {reason}")

try:
    profile = plistlib.loads(Path(profile_path).read_bytes())
    claims = profile["Entitlements"]
    expiration = profile["ExpirationDate"].replace(tzinfo=timezone.utc)
except (ValueError, OSError, KeyError, AttributeError, TypeError):
    stop("has invalid metadata")
if expiration <= datetime.now(timezone.utc):
    stop("has expired")
if profile.get("TeamIdentifier") != [team] or claims.get("com.apple.developer.team-identifier") != team:
    stop(f"must be for team {team}")
app_id = claims.get("com.apple.application-identifier", "")
prefix, _, app = app_id.partition(".")
if app != bundle or prefix not in profile.get("ApplicationIdentifierPrefix", []):
    stop(f"must authorize the explicit App ID {bundle}")
if claims.get("com.apple.developer.system-extension.install") is not True:
    stop("must authorize System Extension")
if "OSX" not in profile.get("Platform", []) or profile.get("ProvisionsAllDevices") is not True:
    stop("must be a macOS Developer ID distribution profile")
if not any(isinstance(cert, bytes) and sha1(cert).hexdigest().upper() == fingerprint
           for cert in profile.get("DeveloperCertificates", [])):
    stop("does not authorize the selected Developer ID Application certificate")

entitlements = plistlib.loads(Path(base).read_bytes())
entitlements.update(plistlib.loads(Path(camera).read_bytes().replace(b"TEAMID", team.encode())))
entitlements["com.apple.application-identifier"] = app_id
entitlements["com.apple.developer.team-identifier"] = team
Path(output).write_bytes(plistlib.dumps(entitlements))
PY
}

sign_app() {
  # With ad hoc identity this function can be exercised on a copy using decoded profile fixtures.
  local app="$1" identity="$2" camera_work="${3:-}" f b n=0
  local info="$app/Contents/Info.plist" resources="$app/Contents/Resources"
  local extension="$app/Contents/Library/SystemExtensions/$CAMERA_ID.systemextension"
  local addon="$resources/cue-camera-activation.node"
  local host_ent="$ENT" extension_ent
  local -a timestamp=(--timestamp)
  if [ "$identity" = "-" ]; then timestamp=(--timestamp=none); fi
  sig() {
    local target="$1" out
    shift
    out="$(codesign --force --sign "$identity" --options runtime "${timestamp[@]}" "$@" "$target" 2>&1)" ||
      die "codesign failed on $target: $out"
  }
  if [ -n "$camera_work" ]; then
    [ -x "$extension/Contents/MacOS/$CAMERA_ID" ] && [ -f "$addon" ] ||
      die "the unsigned CI app is missing cue Camera"
    cp "$camera_work/embedded.provisionprofile" "$app/Contents/embedded.provisionprofile"
    host_ent="$camera_work/host.plist"
    extension_ent="$camera_work/extension.plist"
    sed "s/TEAMID/$TEAM/g" "$ROOT/native/eye-contact/mac/extension.entitlements.plist" >"$extension_ent"
    /usr/libexec/PlistBuddy -c 'Add :NSSystemExtensionUsageDescription string "cue Camera makes eye contact video available to video call apps."' "$info"
    sig "$addon" --identifier "$CAMERA_ID.activation"
    sig "$extension" --identifier "$CAMERA_ID" --entitlements "$extension_ent"
  else
    rm -rf "$extension"
    rmdir "$app/Contents/Library/SystemExtensions" 2>/dev/null || true
    rm -f "$addon" "$app/Contents/embedded.provisionprofile"
  fi
  local helper_ent
  helper_ent="$(mktemp "$WORK/eye-helper.XXXXXX")"
  plutil -create xml1 "$helper_ent"
  plutil -insert 'com\.apple\.security\.device\.camera' -bool YES "$helper_ent"
  while IFS= read -r f; do
    [ -L "$f" ] && continue
    case "$(file -b "$f")" in *Mach-O*) ;; *) continue ;; esac
    case "$f" in
      *.app/Contents/MacOS/*|"$extension"/*|"$addon") continue ;;
      "$resources/eye-contact/cue-eye")
        sig "$f" --identifier "$EYE_HELPER_ID" --entitlements "$helper_ent" ;;
      "$resources/eye-contact/"*)
        sig "$f" ;;
      *) case "$(dirname "$f")" in *.framework/Versions/[A-Z]) continue ;; esac
        sig "$f" --entitlements "$ENT" ;;
    esac
    n=$((n + 1))
  done < <(find "$app/Contents" -type f | awk -F/ '{ print NF "\t" $0 }' | sort -rn | cut -f2-)
  rm -f "$helper_ent"
  while IFS= read -r b; do
    [ "$b" = "$app" ] && continue
    sig "$b" --entitlements "$ENT"
  done < <(find "$app/Contents" -type d \( -name '*.framework' -o -name '*.app' \) | awk -F/ '{ print NF "\t" $0 }' | sort -rn | cut -f2-)
  sig "$app" --entitlements "$host_ent"
  say "signed $n loose Mach-O files, the nested bundles and the app"
}

check_camera_signature() {
  local binary="$1" id="${2:-}" details
  details="$(codesign -dvv "$binary" 2>&1)" &&
    codesign --verify --strict "$binary" &&
    grep -qxF "Authority=$SIGN_ID" <<<"$details" &&
    grep -qxF "TeamIdentifier=$TEAM" <<<"$details" &&
    grep -q 'flags=.*runtime' <<<"$details" &&
    grep -q '^Timestamp=' <<<"$details" &&
    { [ -z "$id" ] || grep -qxF "Identifier=$id" <<<"$details"; }
}

check_signed_camera() {
  local app="$1" arches="$2" work="${3:-}" host_part helper_part extension_part
  local resources="$app/Contents/Resources" profile="$app/Contents/embedded.provisionprofile"
  local extension="$app/Contents/Library/SystemExtensions/$CAMERA_ID.systemextension"
  local addon="$resources/cue-camera-activation.node"
  local helper="$resources/eye-contact/cue-eye" ort="$resources/eye-contact/libonnxruntime.dylib"
  local plist_key='com\.apple\.developer\.system-extension\.install'
  local f
  for f in "$helper" "$ort"; do
    [ "$(lipo_archs "$f")" = "$arches" ] || return 1
  done
  check_camera_signature "$helper" "$EYE_HELPER_ID" && check_camera_signature "$ort" || return 1
  helper_part="$(codesign -d --entitlements - --xml "$helper" 2>/dev/null)" || return 1
  [ "$(plutil -extract 'com\.apple\.security\.device\.camera' raw -o - - <<<"$helper_part")" = true ] || return 1
  host_part="$(codesign -d --entitlements - --xml "$app" 2>/dev/null)" || return 1
  if [ -z "$work" ]; then
    [ ! -e "$profile" ] && [ ! -e "$extension" ] && [ ! -e "$addon" ] &&
      ! plutil -extract "$plist_key" raw -o - - <<<"$host_part" >/dev/null 2>&1
    return
  fi
  cmp -s "$profile" "$work/embedded.provisionprofile" || return 1
  [ "$(plutil -extract "$plist_key" raw -o - - <<<"$host_part")" = true ] || return 1
  [ "$(plutil -extract 'com\.apple\.application-identifier' raw -o - - <<<"$host_part")" = \
    "$(plutil -extract 'com\.apple\.application-identifier' raw -o - "$work/host.plist")" ] || return 1
  [ "$(plutil -extract 'com\.apple\.developer\.team-identifier' raw -o - - <<<"$host_part")" = "$TEAM" ] || return 1
  [ "$(plutil -extract 'com\.apple\.security\.application-groups.0' raw -o - - <<<"$host_part")" = "$TEAM.$CAMERA_ID" ] || return 1
  plutil -extract NSSystemExtensionUsageDescription raw -o - "$app/Contents/Info.plist" >/dev/null || return 1
  [ "$(plutil -extract CFBundleIdentifier raw -o - "$extension/Contents/Info.plist")" = "$CAMERA_ID" ] || return 1
  [ "$(plutil -extract CMIOExtension.CMIOExtensionMachServiceName raw -o - "$extension/Contents/Info.plist")" = "$TEAM.$CAMERA_ID.service" ] || return 1
  [ "$(lipo_archs "$extension/Contents/MacOS/$CAMERA_ID")" = "$arches" ] &&
    [ "$(lipo_archs "$addon")" = "$arches" ] || return 1
  check_camera_signature "$extension" "$CAMERA_ID" && check_camera_signature "$addon" "$CAMERA_ID.activation" || return 1
  extension_part="$(codesign -d --entitlements - --xml "$extension" 2>/dev/null)" || return 1
  [ "$(plutil -extract 'com\.apple\.security\.app-sandbox' raw -o - - <<<"$extension_part")" = true ] &&
    [ "$(plutil -extract 'com\.apple\.security\.application-groups.0' raw -o - - <<<"$extension_part")" = "$TEAM.$CAMERA_ID" ]
}
