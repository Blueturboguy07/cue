#!/bin/sh
# EC-17 provider check: runs cue-eye on a clip with CUE_EYE_PROVIDER set to
# cpu, accelerated, and auto. Fails on any crash, non-zero exit, inference
# failure, missing or empty output, stray file in the output folder, or
# landmark divergence over 1 px when landmarks are reported on stdout.
set -eu

if [ "$#" -ne 3 ]; then
    echo "Usage: $0 <cue-eye-binary> <models-dir> <clip>" >&2
    exit 2
fi

bin=$1
models=$2
clip=$3

if [ ! -x "$bin" ]; then
    echo "EC-17: cue-eye binary not executable: $bin" >&2
    exit 1
fi
if [ ! -d "$models" ]; then
    echo "EC-17: models directory missing: $models" >&2
    exit 1
fi
if [ ! -f "$clip" ]; then
    echo "EC-17: input clip missing: $clip" >&2
    exit 1
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/cue-eye-providers.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM

python3 - "$bin" "$models" "$clip" "$work" <<'PY'
import json
import math
import os
import re
import subprocess
import sys
from pathlib import Path

bin_path, models_dir, clip_path, work_dir = map(Path, sys.argv[1:])


def probe_help(args):
    try:
        proc = subprocess.run(
            [str(bin_path), *args],
            capture_output=True,
            text=True,
            timeout=15,
        )
        return (proc.stdout or "") + "\n" + (proc.stderr or "")
    except Exception:
        return ""


def discover_command(out_file: Path):
    override = os.environ.get("CUE_EYE_OFFLINE_ARGS")
    if override:
        return [
            tok.replace("{models}", str(models_dir))
            .replace("{clip}", str(clip_path))
            .replace("{output}", str(out_file))
            for tok in override.split()
        ]

    top_help = probe_help(["--help"])
    subcmd = None
    for candidate in ("offline", "process", "clip", "render"):
        if re.search(rf"(?m)^\s+{candidate}\b", top_help):
            subcmd = candidate
            break

    help_text = probe_help([subcmd, "--help"]) if subcmd else top_help

    def pick_flag(candidates, default):
        for flag in candidates:
            if re.search(rf"(?<![\w-]){re.escape(flag)}(?![\w-])", help_text):
                return flag
        return default

    models_flag = pick_flag(["--models-dir", "--models", "--model-dir"], "--models")
    output_flag = pick_flag(["--output"], "--output")
    input_flag = pick_flag(["--input", "--clip", "--in"], None)

    cmd = [subcmd] if subcmd else []
    cmd.extend([models_flag, str(models_dir)])
    if input_flag:
        cmd.extend([input_flag, str(clip_path)])
    elif re.search(r"<(?:CLIP|INPUT|VIDEO|FILE)>", help_text, re.I):
        cmd.append(str(clip_path))
    else:
        cmd.extend(["--input", str(clip_path)])
    cmd.extend([output_flag, str(out_file)])
    return cmd


crash_re = re.compile(
    r"(?i)(?:panicked at|thread '.*' panicked|SIGSEGV|SIGABRT|SIGBUS|SIGILL|"
    r"segmentation fault|abort trap|core dumped|fatal runtime error|stack backtrace:)"
)
inference_fail_re = re.compile(
    r"(?i)(?:inference\s+fail\w*|failed\s+to\s+run\s+inference|"
    r"failed\s+to\s+(?:load|init\w*|create)\s+(?:model|session|onnx|ort)|"
    r"ort::error|onnx\s+(?:runtime\s+)?(?:error|fail\w*)|"
    r"model\s+(?:load\s+)?(?:error|fail\w*|missing)|"
    r"landmark\w*\s+fail\w*)"
)
graceful_fallback_re = re.compile(r"(?i)fall(?:ing)?\s*back\s+to\s+cpu")

ext = clip_path.suffix or ".bin"
providers = ("cpu", "accelerated", "auto")
failures = []
provider_landmarks = {}

for provider in providers:
    run_dir = work_dir / provider
    run_dir.mkdir(parents=True, exist_ok=True)
    out_file = run_dir / f"output{ext}"
    args = discover_command(out_file)
    env = os.environ.copy()
    env["CUE_EYE_PROVIDER"] = provider

    try:
        proc = subprocess.run(
            [str(bin_path), *args],
            env=env,
            capture_output=True,
            text=True,
            timeout=300,
        )
    except subprocess.TimeoutExpired:
        failures.append(f"{provider}: timed out running clip")
        continue
    except OSError as exc:
        failures.append(f"{provider}: failed to execute binary: {exc}")
        continue

    stdout = proc.stdout or ""
    stderr = proc.stderr or ""
    combined = stdout + "\n" + stderr

    if proc.returncode != 0:
        if proc.returncode < 0:
            failures.append(f"{provider}: crashed with signal {-proc.returncode}")
        elif proc.returncode > 128:
            failures.append(
                f"{provider}: crashed with signal {proc.returncode - 128} (exit {proc.returncode})"
            )
        else:
            failures.append(f"{provider}: exited with status {proc.returncode}")

    if crash_re.search(combined):
        failures.append(f"{provider}: crash or panic detected in output")

    for line in combined.splitlines():
        if graceful_fallback_re.search(line):
            continue
        if inference_fail_re.search(line):
            failures.append(f"{provider}: inference failure reported: {line.strip()[:160]}")
            break

    # Check stdout JSON events for protocol errors, frame counts, and optional landmarks.
    lm_frames = []
    for raw_line in stdout.splitlines():
        line = raw_line.strip()
        if not line.startswith("{"):
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(obj, dict):
            continue
        if obj.get("ev") == "error" or obj.get("error"):
            msg = obj.get("message") or obj.get("code") or obj.get("error")
            failures.append(f"{provider}: protocol error event: {msg}")
        for key in ("frames", "frame_count"):
            if key in obj and isinstance(obj[key], (int, float)) and obj[key] <= 0:
                failures.append(f"{provider}: processed {obj[key]} frames")
        if "landmarks" in obj and isinstance(obj["landmarks"], list):
            lm_frames.append(obj["landmarks"])

    if lm_frames:
        provider_landmarks[provider] = lm_frames

    if not out_file.is_file():
        failures.append(f"{provider}: missing output file at {out_file.name}")
    elif out_file.stat().st_size == 0:
        failures.append(f"{provider}: output file is empty (0 bytes)")

    stray = [p.name for p in run_dir.iterdir() if p != out_file]
    if stray:
        failures.append(f"{provider}: leftover files beside explicit --output: {sorted(stray)}")

    if not any(f.startswith(f"{provider}:") for f in failures):
        size = out_file.stat().st_size
        print(f"EC-17: provider={provider} ok (output={size} bytes)")

# If multiple providers emitted per-frame landmarks, verify <= 1 px agreement (EC-17).
if "cpu" in provider_landmarks:
    ref = provider_landmarks["cpu"]
    for provider, other in provider_landmarks.items():
        if provider == "cpu":
            continue
        if len(other) != len(ref):
            failures.append(
                f"{provider}: landmark frame count {len(other)} differs from cpu {len(ref)}"
            )
            continue
        max_err = 0.0
        for fi, (f_ref, f_oth) in enumerate(zip(ref, other)):
            if len(f_ref) != len(f_oth):
                failures.append(
                    f"{provider}: frame {fi} landmark count {len(f_oth)} differs from cpu {len(f_ref)}"
                )
                break
            for p_ref, p_oth in zip(f_ref, f_oth):
                if (
                    isinstance(p_ref, list)
                    and isinstance(p_oth, list)
                    and len(p_ref) >= 2
                    and len(p_oth) >= 2
                ):
                    err = math.hypot(float(p_ref[0]) - float(p_oth[0]), float(p_ref[1]) - float(p_oth[1]))
                    if err > max_err:
                        max_err = err
        if max_err > 1.0:
            failures.append(
                f"{provider}: max landmark delta vs cpu is {max_err:.3f} px (limit 1.0 px)"
            )

for failure in dict.fromkeys(failures):
    print(f"EC-17: {failure}", file=sys.stderr)
sys.exit(bool(failures))
PY
echo "EC-17: all provider checks passed"
