#!/bin/bash
set -euo pipefail
if [[ $# != 2 || ! -f "$2/node_api.h" ]]; then
    echo "Usage: $0 OUTPUT_NODE_FILE NODE_HEADERS_DIR" >&2
    exit 2
fi
here="$(cd "$(dirname "$0")" && pwd)"
xcrun clang -O2 -fobjc-arc -arch arm64 -arch x86_64 -mmacosx-version-min=13.0 \
    -bundle -undefined dynamic_lookup -I "$2" -framework Foundation -framework SystemExtensions \
    -framework CoreMediaIO -framework CoreMedia -framework CoreVideo \
    "$here/activation.m" "$here/sink.c" -o "$1"
archs=" $(xcrun lipo -archs "$1") "
[[ $archs == *" arm64 "* && $archs == *" x86_64 "* ]]
