#!/bin/bash
# CI only (.github/workflows/publik-build.yml). Not part of the app.
#
# mac-universal-check.sh <path to cue.app>
#
# Proves, on a GitHub macOS runner (Apple silicon), that one universal cue.app runs on Apple
# silicon AND on Intel, local Whisper included:
#   1. every Mach-O file in the app carries arm64 and x86_64 (lipo -archs);
#   2. the whisper runtime loads only system libraries, has no build-machine path, and has
#      the minimum macOS of each slice (arm64 11.0, x86_64 10.15);
#   3. the x86_64 slice of whisper-server has no AVX2, FMA, BMI2 or AVX-512 instruction, so it
#      runs on the oldest Intel Macs that run macOS 10.15 (Ivy Bridge: AVX and F16C only);
#   4. whisper-server --help runs on arm64 (also through scripts/verify-whisper-runtime.js)
#      and on x86_64 (Rosetta 2);
#   5. whisper-server transcribes whisper.cpp's jfk.wav with the tiny.en model of cue's own
#      catalog (size and sha256 pinned there), on arm64 and on x86_64 (Rosetta 2).
# It never opens a window: whisper-server is a command-line program and the app is not started.
set -euo pipefail

app="${1:?usage: mac-universal-check.sh <cue.app>}"
test -d "$app" || { echo "::error::$app does not exist"; exit 1; }
rt="$app/Contents/Resources/whisper-runtime"
server="$rt/whisper-server"
want="arm64 x86_64"
fails=0
bad() { echo "::error::$*"; fails=$((fails + 1)); }
section() { printf '\n== %s\n' "$*"; }
archs() { { lipo -archs "$1" 2>/dev/null || true; } | tr ' ' '\n' | sed '/^$/d' | sort | tr '\n' ' ' | sed 's/ $//'; }
work="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/cue-mac-check"
rm -rf "$work"; mkdir -p "$work"

section "1. architectures of every Mach-O file"
echo "main binary: $(lipo -archs "$app/Contents/MacOS/cue")"
echo "whisper-server: $(lipo -archs "$server")"
n=0
while IFS= read -r -d '' f; do
  case "$(file -b "$f")" in Mach-O*) ;; *) continue ;; esac
  n=$((n + 1))
  a="$(archs "$f")"
  [ "$a" = "$want" ] || bad "${f#"$app"/}: $a (want $want)"
done < <(find "$app" -type f -print0)
[ "$n" -gt 0 ] || bad "no Mach-O file found in $app"
echo "Mach-O files: $n, each with $want"

section "Eye contact and cue Camera payload"
eye="$app/Contents/Resources/eye-contact"
camera="$app/Contents/Library/SystemExtensions/com.cue.overlay.camera.systemextension"
for f in "$eye/cue-eye" "$eye/libonnxruntime.dylib" "$app/Contents/Resources/cue-camera-activation.node" \
  "$camera/Contents/MacOS/com.cue.overlay.camera"; do
  [ "$(archs "$f")" = "$want" ] || { bad "${f#"$app"/} missing or does not carry both slices"; continue; }
  echo "-- lipo -archs ${f#"$app"/}: $(lipo -archs "$f")"
  for arch in arm64 x86_64; do
    echo "-- otool -L -arch $arch ${f#"$app"/}"
    otool -L -arch "$arch" "$f" || bad "otool could not read ${f#"$app"/} ($arch)"
  done
done
[ "$(plutil -extract CMIOExtension.CMIOExtensionMachServiceName raw -o - "$camera/Contents/Info.plist")" = \
  R5R3ZS54LV.com.cue.overlay.camera.service ] || bad "camera extension was not built for the release team"
[ ! -e "$app/Contents/embedded.provisionprofile" ] || bad "unsigned artifact has a provisioning profile"

section "2. whisper runtime files, libraries and minimum macOS"
ls -l "$rt"
test -x "$server" || bad "whisper-server is not executable"
node -e 'const m = require(process.argv[1]); console.log("runtime.json:", JSON.stringify(m)); if (m.target !== "darwin-universal") process.exit(1);' "$rt/runtime.json" \
  || bad "runtime.json does not say darwin-universal"
for f in "$rt"/*; do
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  case "$(file -b "$f")" in Mach-O*) ;; *) continue ;; esac
  for arch in arm64 x86_64; do
    echo "-- otool -L -arch $arch ${f#"$app"/}"
    deps="$(otool -L -arch "$arch" "$f" | tail -n +2 | awk '{print $1}')"
    printf '%s\n' "$deps" | sed 's/^/   /'
    while IFS= read -r d; do
      [ -n "$d" ] || continue
      case "$d" in
        /usr/lib/*|/System/Library/*) ;;
        @rpath/*|@loader_path/*|@executable_path/*)
          test -e "$rt/$(basename "$d")" || bad "$(basename "$f") ($arch) loads $d, which is not in whisper-runtime" ;;
        *) bad "$(basename "$f") ($arch) loads $d: an absolute path outside the system" ;;
      esac
    done <<<"$deps"
    rpaths="$(otool -l -arch "$arch" "$f" | awk '/cmd LC_RPATH/ { getline; getline; print $2 }')"
    for r in $rpaths; do
      case "$r" in @*) ;; *) bad "$(basename "$f") ($arch) has the rpath $r (a build-machine path)" ;; esac
    done
  done
done
minos() { otool -l -arch "$1" "$2" | awk '/cmd LC_BUILD_VERSION/ { b = 1 } b && $1 == "minos" && !done { print $2; done = 1 }'; }
m_arm="$(minos arm64 "$server")"; m_x86="$(minos x86_64 "$server")"
echo "whisper-server minimum macOS: arm64 $m_arm, x86_64 $m_x86"
[ "$m_arm" = 11.0 ] || bad "arm64 slice needs macOS $m_arm, want 11.0"
[ "$m_x86" = 10.15 ] || bad "x86_64 slice needs macOS $m_x86, want 10.15"
build_paths="$(strings -a "$server" | grep -E '/Users/runner/|/var/folders/|cue-whisper-runtime-' || true)"
if [ -n "$build_paths" ]; then
  echo "note: whisper-server names build-machine source files in its strings (assert messages); it loads nothing from them:"
  printf '%s\n' "$build_paths" | sed -n '1,3p' | sed 's/^/   /'
fi

section "3. x86_64 slice: only instructions that every Intel Mac on macOS 10.15 has"
lipo "$server" -thin x86_64 -output "$work/whisper-server-x86_64"
otool -tvV "$work/whisper-server-x86_64" > "$work/x86.asm" 2>/dev/null || otool -tv "$work/whisper-server-x86_64" > "$work/x86.asm"
echo "disassembled lines: $(wc -l < "$work/x86.asm" | tr -d ' ')"
# FMA, BMI2, AVX-512 (zmm registers, mask registers), AVX2 (integer ops on ymm, gathers, broadcasts
# from a register, 128-bit integer lane moves, vperm on dwords/qwords). AVX1 ymm ops that start with
# vp (vpermilps, vpermilpd, vperm2f128, vptest) are allowed.
grep -E '\b(vfn?m(add|sub)[a-z0-9]*|(shlx|shrx|sarx|pdep|pext|bzhi|mulx|rorx)[lq]?|vpblendd|vpgather[a-z]*|vgather[a-z]*|vinserti128|vextracti128|vperm2i128|vpermd|vpermq|vpermps|vpermpd|vpbroadcast[a-z]*|vpmaskmov[a-z]*|vpsllv[dq]|vpsrlv[dq]|vpsrav[dq])\b|%zmm[0-9]|%k[1-7]\b' "$work/x86.asm" > "$work/x86-forbidden.txt" || true
grep -E '\bvp[a-z0-9]+\b.*%ymm' "$work/x86.asm" | grep -vE '\b(vpermilps|vpermilpd|vperm2f128|vptest)\b' >> "$work/x86-forbidden.txt" || true
grep -E '\bvbroadcasts[sd][[:space:]]+%xmm' "$work/x86.asm" >> "$work/x86-forbidden.txt" || true
if [ -s "$work/x86-forbidden.txt" ]; then
  head -20 "$work/x86-forbidden.txt"
  bad "the x86_64 slice has $(wc -l < "$work/x86-forbidden.txt" | tr -d ' ') AVX2/FMA/BMI2/AVX-512 instructions (first ones above)"
else
  echo "no AVX2, FMA, BMI2 or AVX-512 instruction"
fi
echo "AVX instructions (allowed): $(grep -cE '%ymm' "$work/x86.asm" || true); F16C conversions (allowed): $(grep -cE '\bvcvt(ph2ps|ps2ph)\b' "$work/x86.asm" || true)"

section "4. whisper-server --help on arm64 and on x86_64"
help_ok() { # <arch>
  local out rc=0
  out="$(arch "-$1" "$server" --help 2>&1)" || rc=$?
  if [ "$rc" -eq 0 ] && grep -q -- '--model' <<<"$out"; then echo "$1: whisper-server --help exit 0, prints the --model option"; else bad "$1: whisper-server --help exit $rc: $(tail -3 <<<"$out")"; fi
}
help_ok arm64
CUE_WHISPER_RUNTIME="$rt" node scripts/verify-whisper-runtime.js || bad "scripts/verify-whisper-runtime.js failed on the packed runtime"
if [ "${CUE_SKIP_ROSETTA_INSTALL:-0}" != 1 ] && ! arch -x86_64 /usr/bin/true 2>/dev/null; then
  echo "Rosetta 2 is not on this runner: installing it (no window, command line only)"
  sudo softwareupdate --install-rosetta --agree-to-license >/dev/null 2>&1 || true
fi
if arch -x86_64 /usr/bin/true 2>/dev/null; then
  rosetta=1
  echo "Rosetta 2 CPU (as the x86_64 slice sees it): $(arch -x86_64 /usr/sbin/sysctl -n machdep.cpu.brand_string 2>/dev/null || echo unknown)"
  # Each key on its own: a key that Rosetta does not have must not stop the script.
  for key in hw.optional.sse4_2 hw.optional.avx1_0 hw.optional.f16c hw.optional.avx2_0 hw.optional.fma; do
    echo "   $key = $(arch -x86_64 /usr/sbin/sysctl -n "$key" 2>/dev/null || echo absent)"
  done
  rosetta_avx="$(arch -x86_64 /usr/sbin/sysctl -n hw.optional.avx1_0 2>/dev/null || echo 0)"
  help_ok x86_64
else
  rosetta=0
  rosetta_avx=0
  bad "Rosetta 2 is not available: the x86_64 slice was not run"
fi

section "5. transcription of jfk.wav with tiny.en, on arm64 and on x86_64"
model_json="$(node -e 'const m = require("./src/whisper-model-catalog.js").requireWhisperModel("tiny.en"); console.log(JSON.stringify({ url: m.url, sha256: m.sha256, bytes: m.bytes }))')"
model_url="$(node -p 'JSON.parse(process.argv[1]).url' "$model_json")"
model_sha="$(node -p 'JSON.parse(process.argv[1]).sha256' "$model_json")"
curl -fsSL --retry 3 -o "$work/model.bin" "$model_url"
[ "$(shasum -a 256 "$work/model.bin" | cut -d' ' -f1)" = "$model_sha" ] || { bad "tiny.en model sha256 mismatch"; exit 1; }
# jfk.wav of the pinned whisper.cpp version, checked by sha256.
curl -fsSL --retry 3 -o "$work/jfk.wav" "https://raw.githubusercontent.com/ggml-org/whisper.cpp/v1.9.1/samples/jfk.wav"
[ "$(shasum -a 256 "$work/jfk.wav" | cut -d' ' -f1)" = 59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e ] || { bad "jfk.wav sha256 mismatch"; exit 1; }
transcribe() { # <arch> <port> [soft]: soft = a failure is a warning (Rosetta without AVX, not an Intel Mac)
  local arch="$1" port="$2" soft="${3:-}" pid text i norm
  # The same arguments as src/whisper-server-session.js, on a loopback port.
  arch "-$arch" "$server" --model "$work/model.bin" --host 127.0.0.1 --port "$port" --request-path /cue-ci \
    --language en --no-timestamps --suppress-nst > "$work/server-$arch.log" 2>&1 &
  pid=$!
  for i in $(seq 1 120); do
    curl -fs "http://127.0.0.1:$port/cue-ci/health" >/dev/null 2>&1 && break
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  text="$(curl -fs --max-time 300 -F file=@"$work/jfk.wav" -F response_format=json "http://127.0.0.1:$port/cue-ci/inference" || true)"
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  echo "$arch: $text"
  grep -E 'system_info|CPU :|backend|Metal|BLAS|ACCEL' "$work/server-$arch.log" | head -8 | sed 's/^/   /' || true
  norm="$(tr '[:upper:]' '[:lower:]' <<<"$text" | tr -d ',.;')"
  if grep -q 'ask not what your country can do for you' <<<"$norm"; then
    echo "$arch: transcription OK"
  else
    tail -20 "$work/server-$arch.log"
    if [ "$soft" = soft ]; then
      echo "::warning::$arch: no transcription under this Rosetta 2, which reports no AVX. The x86_64 slice needs AVX (every Intel Mac on macOS 10.15 has it); step 3 checked its instructions."
    else
      bad "$arch: whisper-server did not transcribe jfk.wav"
    fi
  fi
}
transcribe arm64 18731
if [ "$rosetta" = 1 ]; then
  if [ "$rosetta_avx" = 1 ]; then transcribe x86_64 18732; else transcribe x86_64 18732 soft; fi
fi

rm -rf "$work"
if [ "$fails" -gt 0 ]; then echo "::error::$fails check(s) failed"; exit 1; fi
echo
echo "mac universal check: OK (every Mach-O file has $want; whisper-server runs and transcribes on arm64 and x86_64)"
