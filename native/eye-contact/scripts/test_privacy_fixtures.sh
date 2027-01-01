#!/bin/sh
# Runs check_privacy.sh against all EC-10 pass-* and fail-* fixtures to verify
# both directions: generic Write / in-memory / explicit --output pass, and
# out-of-band disk writes, wrong temp folders, network, and logs fail.
set -eu

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
checker="$script_dir/check_privacy.sh"
fixtures="$script_dir/privacy-fixtures"

pass_count=0
fail_count=0
errors=0

for dir in "$fixtures"/pass-*; do
    [ -d "$dir" ] || continue
    name=$(basename "$dir")
    if "$checker" "$dir/Cargo.toml" >/dev/null 2>&1; then
        echo "OK (expected pass): $name"
        pass_count=$((pass_count + 1))
    else
        echo "UNEXPECTED FAIL on $name:" >&2
        "$checker" "$dir/Cargo.toml" >&2 || true
        errors=$((errors + 1))
    fi
done

for dir in "$fixtures"/fail-*; do
    [ -d "$dir" ] || continue
    name=$(basename "$dir")
    if "$checker" "$dir/Cargo.toml" >/dev/null 2>&1; then
        echo "UNEXPECTED PASS on $name (should have been caught)" >&2
        errors=$((errors + 1))
    else
        echo "OK (expected fail caught): $name"
        fail_count=$((fail_count + 1))
    fi
done

if [ "$pass_count" -eq 0 ] || [ "$fail_count" -eq 0 ]; then
    echo "Missing pass or fail fixtures" >&2
    exit 1
fi
if [ "$errors" -ne 0 ]; then
    echo "EC-10 fixture suite failed with $errors error(s)" >&2
    exit 1
fi
echo "EC-10 fixture suite passed ($pass_count pass fixtures, $fail_count fail fixtures)"
