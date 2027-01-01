#!/bin/sh
# EC-10 static audit of the runtime crate and its normal/build dependencies.
# Optional argument: path to a runtime Cargo.toml.
# Rules enforced:
# - No network-capable dependencies, features, or APIs (except windows-sys
#   Win32_Networking_WinSock when activated solely via tempfile -> rustix
#   without rustix's net feature and without any direct WinSock use).
# - Only the offline command may start another program, and only ffmpeg or
#   ffprobe; live mode starts none.
# - No image, landmark, or gaze data in logs or stdout/stderr prints.
# - Generic serialisers into a Write value, bytes written into in-memory
#   buffers (including struct fields), and handing pixels to preview/virtual
#   camera sinks are allowed (not disk writes).
# - Disk writes are allowed only under an explicit --output path, either
#   directly to that path or via a temporary file in the same folder
#   (e.g. from output.parent()) persisted/renamed onto that path.
# - One exception (EC-41): coreml_cache.rs may write the compiled model cache's
#   lock, marker and file list, as long as its text is the reviewed one (by
#   hash), so no function in it can be made to write a picture.
set -eu

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
if [ "$#" -gt 1 ]; then
    echo "Usage: $0 [runtime/Cargo.toml]" >&2
    exit 2
fi
manifest=${1:-"$script_dir/../crates/runtime/Cargo.toml"}
if [ ! -f "$manifest" ]; then
    echo "EC-10: runtime manifest missing: $manifest" >&2
    exit 1
fi
if [ ! -d "$(dirname -- "$manifest")/src" ]; then
    echo "EC-10: runtime source directory missing beside $manifest" >&2
    exit 1
fi
tree=$(mktemp "${TMPDIR:-/tmp}/cue-eye-privacy.XXXXXX")
inv=$(mktemp "${TMPDIR:-/tmp}/cue-eye-privacy-inv.XXXXXX")
trap 'rm -f -- "$tree" "$inv"' EXIT
trap 'exit 1' HUP INT TERM

if [ -x "$HOME/.claude/api-runner/heavy.sh" ]; then
    set -- "$HOME/.claude/api-runner/heavy.sh" cargo
else
    set -- cargo
fi

if ! "$@" tree --offline --manifest-path "$manifest" --target all --all-features \
    --edges normal,build --prefix depth --format '{p} | {f}' > "$tree"; then
    echo "EC-10: could not inspect the offline runtime dependency tree" >&2
    exit 1
fi

ws_specs=$(awk '
    /^[0-9]+windows-sys v/ {
        sub(/^[0-9]+/, "", $1)
        ver = $2
        sub(/^v/, "", ver)
        spec = $1 "@" ver
        if (!seen[spec]++) print spec
    }
' "$tree")
for spec in $ws_specs; do
    "$@" tree --offline --manifest-path "$manifest" --target all --all-features \
        --edges normal,build,features --no-dedupe --invert "$spec" \
        --prefix depth --format '{p} | {f}' >> "$inv" 2>/dev/null || :
done

python3 - "$manifest" "$tree" "$inv" <<'PY'
import hashlib
import re
import sys
from pathlib import Path

manifest, tree_path, inv_path = map(Path, sys.argv[1:])
root = manifest.parent
manifest_text = manifest.read_text()

network_crate = re.compile(
    r"(?i)(?:^|[-_])(?:reqwest|ureq|curl|hyper|h2|tonic|quinn|socket2|mio|"
    r"tungstenite|websocket|trust-dns|hickory|isahc|surf|libp2p|openssl|"
    r"rustls|native-tls|aws-sdk|actix-web|axum)(?:$|[-_])"
)
network_feature = re.compile(
    r"(?i)(?:^|,)(?:net|network|download-binaries|http|https|client-http|"
    r"tokio-net|tls|native-tls|rustls|win32_networking_(?:winsock|winhttp|wininet|websocket))(?:,|$)"
)
strict_win_net_feature = re.compile(
    r"(?i)(?:^|,)(?:net|network|download-binaries|http|https|client-http|"
    r"tokio-net|tls|native-tls|rustls|win32_networking_(?:winhttp|wininet|websocket))(?:,|$)"
)


def parse_depth_line(line):
    m = re.match(r"^(\d+)(.+)$", line.strip())
    if not m:
        return None
    depth = int(m.group(1))
    rest = m.group(2).strip()
    feat_m = re.match(r'^([^\s]+)\s+feature\s+"([^"]+)"', rest)
    if feat_m:
        return depth, feat_m.group(1), feat_m.group(2), True
    pkg_part, _, feat_part = rest.partition(" | ")
    pkg = pkg_part.split()[0] if pkg_part.split() else ""
    feats = feat_part.removesuffix(" (*)").strip()
    return depth, pkg, feats, False


def winsock_only_from_tempfile_rustix(inv_text):
    if re.search(r"(?i)win32_networking_winsock", manifest_text):
        return False
    lines = [ln for ln in inv_text.splitlines() if ln.strip()]
    if not lines:
        return False
    parsed_lines = [p for p in (parse_depth_line(ln) for ln in lines) if p is not None]
    saw_winsock = False
    i = 0
    while i < len(parsed_lines):
        depth, pkg, info, is_feat = parsed_lines[i]
        if depth == 1 and pkg == "windows-sys" and is_feat and info.lower() == "win32_networking_winsock":
            saw_winsock = True
            sub = []
            j = i + 1
            while j < len(parsed_lines) and parsed_lines[j][0] > 1:
                sub.append(parsed_lines[j])
                j += 1
            if not sub:
                return False
            stack = []
            branches = []
            for idx, node in enumerate(sub):
                d, p, inf, isf = node
                while stack and stack[-1][0] >= d:
                    stack.pop()
                stack.append(node)
                is_leaf = idx + 1 == len(sub) or sub[idx + 1][0] <= d
                if is_leaf:
                    branches.append(list(stack))
            for branch in branches:
                k = 0
                while k < len(branch) and branch[k][1] == "windows-sys":
                    k += 1
                if k >= len(branch) or branch[k][1] != "rustix":
                    return False
                first_non_rustix = None
                for _, bp, binf, bisf in branch[k:]:
                    if bp == "rustix":
                        if network_feature.search(binf):
                            return False
                    else:
                        first_non_rustix = (bp, binf, bisf)
                        break
                if first_non_rustix is None or first_non_rustix[0] != "tempfile":
                    return False
            i = j
        else:
            i += 1
    return saw_winsock


failures = []
tree_lines = [ln for ln in tree_path.read_text().splitlines() if ln.strip()]
inv_text = inv_path.read_text() if inv_path.is_file() else ""
winsock_benign = winsock_only_from_tempfile_rustix(inv_text) if inv_text else False

if not tree_lines:
    failures.append("empty runtime dependency tree")
for raw_line in tree_lines:
    parsed = parse_depth_line(raw_line)
    if parsed is None:
        continue
    _, package, features, is_feat = parsed
    if is_feat:
        continue
    if network_crate.search(package):
        failures.append(f"network-capable runtime/build dependency: {package} | {features}")
        continue
    if network_feature.search(features):
        if (
            package == "windows-sys"
            and winsock_benign
            and not strict_win_net_feature.search(features)
        ):
            continue
        failures.append(f"network-capable runtime/build feature: {package} | {features}")

tokens = re.compile(
    r'(?P<line>//[^\n]*)|(?P<block>/\*)|(?P<raw>(?:b|c)?r(?P<h>\#*)".*?"(?P=h))'
    r'|(?P<string>(?:b|c)?"(?:\\.|[^"\\])*")'
    r"|(?P<char>b?'(?:\\.|[^'\\\n])')",
    re.S,
)
block_delimiter = re.compile(r"/\*|\*/")


def masked(source, mask_strings):
    chunks = []
    cursor = 0
    while (match := tokens.search(source, cursor)) is not None:
        start, end = match.span()
        chunks.append(source[cursor:start])
        hide = match.lastgroup in ("line", "block") or mask_strings
        if match.lastgroup == "block":
            depth = 1
            while depth and (delimiter := block_delimiter.search(source, end)) is not None:
                depth += 1 if delimiter[0] == "/*" else -1
                end = delimiter.end()
            if depth:
                end = len(source)
        value = source[start:end]
        chunks.append(re.sub(r"[^\n]", " ", value) if hide else value)
        cursor = end
    chunks.append(source[cursor:])
    return "".join(chunks)


def closing(code, start, opening, closing_char):
    depth = 1
    for match in re.finditer(f"[{re.escape(opening + closing_char)}]", code[start + 1:]):
        depth += 1 if match[0] == opening else -1
        if depth == 0:
            return start + 1 + match.start()
    return len(code)


def strip_trailing_accessor_calls(expr):
    accessors = {
        "lock", "as_mut", "as_ref", "as_file", "as_file_mut", "borrow_mut",
        "unwrap", "expect", "ok_or", "ok_or_else", "map_err", "take", "get_mut",
    }
    s = expr.rstrip()
    while True:
        prev = s
        if s.endswith("?"):
            s = s[:-1].rstrip()
        if s.endswith(")"):
            depth = 0
            open_idx = -1
            for i in range(len(s) - 1, -1, -1):
                if s[i] == ")":
                    depth += 1
                elif s[i] == "(":
                    depth -= 1
                    if depth == 0:
                        open_idx = i
                        break
            if open_idx != -1:
                before = s[:open_idx].rstrip()
                mm = re.search(r"\.\s*([A-Za-z_]\w*)$", before)
                if mm and mm.group(1) in accessors:
                    s = before[:mm.start()].rstrip()
                    continue
                inner = s[open_idx + 1:-1].strip()
                bm = re.match(r"^(?:&\s*(?:mut\s+)?|\*\s*)?(\w+(?:\s*\.\s*\w+)*)$", inner)
                if bm and (open_idx == 0 or before[-1] not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_:"):
                    s = before + bm.group(1)
                    continue
        if s.endswith("]"):
            lb = s.rfind("[")
            if lb != -1:
                s = s[:lb].rstrip()
                continue
        if s == prev:
            break
    return s


def blank_cfg_test_items(code, source):
    cfg_re = re.compile(r"#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]")
    spans = []
    pos = 0
    while (m := cfg_re.search(code, pos)) is not None:
        start = m.start()
        i = m.end()
        while i < len(code):
            while i < len(code) and code[i].isspace():
                i += 1
            if i < len(code) and code[i] == "#":
                lb = code.find("[", i)
                if lb == -1:
                    break
                i = closing(code, lb, "[", "]") + 1
                continue
            break
        brace = code.find("{", i)
        semi = code.find(";", i)
        if semi != -1 and (brace == -1 or semi < brace):
            end = semi + 1
        elif brace != -1:
            end = closing(code, brace, "{", "}") + 1
        else:
            end = len(code)
        spans.append((start, end))
        pos = end
    if not spans:
        return code, source
    def apply_spans(text):
        out = []
        cur = 0
        for s, e in spans:
            out.append(text[cur:s])
            out.append(re.sub(r"[^\n]", " ", text[s:e]))
            cur = e
        out.append(text[cur:])
        return "".join(out)
    return apply_spans(code), apply_spans(source)


def split_top_level(text, sep=","):
    parts = []
    depth = 0
    start = 0
    for i, ch in enumerate(text):
        if ch in "([{<":
            depth += 1
        elif ch in ")]}>":
            depth = max(0, depth - 1)
        elif ch == sep and depth == 0:
            parts.append(text[start:i])
            start = i + 1
    parts.append(text[start:])
    return parts


def strip_angle_generics(text):
    out = []
    depth = 0
    for ch in text:
        if ch == "<":
            depth += 1
        elif ch == ">":
            depth = max(0, depth - 1)
        elif depth == 0:
            out.append(ch)
    return "".join(out)


def iter_let_statements(text):
    pos = 0
    let_re = re.compile(r"\blet\s+(?:mut\s+)?(\w+)\s*(?::([^=;]+))?=\s*")
    while (m := let_re.search(text, pos)) is not None:
        var = m.group(1)
        ty = (m.group(2) or "").strip()
        i = m.end()
        depth = 0
        while i < len(text):
            ch = text[i]
            if ch in "([{":
                depth += 1
            elif ch in ")]}":
                depth = max(0, depth - 1)
            elif ch == ";" and depth == 0:
                yield var, ty, text[m.end():i].strip()
                pos = m.end()
                break
            i += 1
        else:
            pos = m.end()


network_source = re.compile(
    r"\b(?:std\s*::\s*(?:os\s*::\s*(?:unix|windows)\s*::\s*)?net|"
    r"(?:tokio|async_std|smol)\s*::\s*net|"
    r"TcpStream|TcpListener|UdpSocket|UnixStream|UnixListener|UnixDatagram|ToSocketAddrs|"
    r"WSAStartup|WinSock|WinHttp\w+|InternetOpen\w*|CFNetwork\w*|NSURLSession|"
    r"getaddrinfo|socket|connect|curl_easy_\w+)\b"
)
command_new_re = re.compile(r"\bCommand\s*::\s*new\s*\(")
raw_exec_re = re.compile(r"\b(?:execv[ep]?|system)\s*\(")
fs_write_api = re.compile(
    r"\b(?:fs\s*::\s*(?:write|copy|rename|hard_link)|"
    r"File\s*::\s*(?:create(?:_new)?|options)|"
    r"OpenOptions\s*::|NamedTempFile\s*::|"
    r"(?:tempfile\s*::\s*)?tempfile\s*\(|(?:tempfile\s*::\s*)?Builder\s*::|"
    r"imwrite|save_buffer|fopen|fwrite|pwrite|CreateFile[AW]|WriteFile|"
    r"FromRawFd|FromRawHandle)\b"
    r"|\.\s*(?:save|save_with_format|persist|persist_noclobber|tempfile_in)\s*\("
)
stream_write_api = re.compile(
    r"(?<![\w:])(?:write_all|write_vectored)\s*\("
    r"|\.\s*(?:write_all|write_vectored|write|write_fmt|write_frame)\s*\("
)
log_call = re.compile(
    r"\b(?P<macro>e?print(?:ln)?|dbg|trace|debug|info|warn|error|log|write(?:ln)?)\s*!\s*\("
)
sensitive = re.compile(
    r"(?i)\b(?:gaze(?:_deg|_yaw|_pitch)?|landmarks?\w*|rgba\w*|"
    r"image_(?:bytes|data)|frame(?:_bytes|_data|_pixels)?|pixels)\b"
)
arg_output = re.compile(
    r"#\[\s*(?:arg|clap)\s*\([^\]]*\blong\b[^\]]*\)\s*\]\s*"
    r"(?:pub\s+)?(\w*out\w*)\s*:\s*(?:Option\b|PathBuf\b|String\b)"
)

out_ident = r"(?:output(?:_path|_file|_video)?|out(?:_path|_file)?)"
in_ident = r"(?:input(?:_path|_file|_video)?|in(?:_path|_file)?)"

write_trait_bound = re.compile(r"\b(?:std\s*::\s*)?(?:io\s*::\s*)?Write\b")
base_mem_type_re = re.compile(
    r"\bVec\s*<\s*u8\s*>"
    r"|\bVecDeque\s*<\s*u8\s*>"
    r"|\b(?:BytesMut|String|Stdout|StdoutLock|Stderr|StderrLock|Sink)\b"
    r"|&\s*(?:mut\s+)?\[\s*u8\s*\]"
    r"|\[\s*u8\s*;\s*[^\]]+\]"
)
mem_init_re = re.compile(
    r"^\s*(?:(?:std\s*::\s*)?(?:vec\s*::\s*)?Vec\s*::\s*(?:new|with_capacity|from)\s*\("
    r"|vec\s*!\s*[\[\(]"
    r"|(?:std\s*::\s*)?(?:io\s*::\s*)?Cursor\s*::\s*new\s*\("
    r"|(?:std\s*::\s*)?(?:string\s*::\s*)?String\s*::\s*(?:new|with_capacity)\s*\("
    r"|(?:std\s*::\s*)?(?:io\s*::\s*)?(?:sink|stdout|stderr)\s*\("
    r"|&\s*mut\s+\[)"
)


def strip_type_wrappers(ty):
    s = ty.strip()
    while True:
        prev = s
        s = re.sub(r"^&\s*(?:'[A-Za-z_]\w*\s+)?(?:mut\s+)?", "", s).strip()
        m = re.match(
            r"^(?:(?:std|alloc|core)\s*::\s*)?(?:\w+\s*::\s*)*"
            r"(?:Option|Box|Arc|Rc|Mutex|RwLock|RefCell|Cell|BufWriter|Cursor|MutexGuard|RwLockWriteGuard|Result)\s*<(.+)>$",
            s,
            re.S,
        )
        if m:
            first_arg = split_top_level(m.group(1))[0].strip()
            s = first_arg
        if s == prev:
            break
    return s


def is_mem_type(ty, write_generics=()):
    if not ty:
        return False
    if re.search(r"\b(?:File|NamedTempFile)\b", ty):
        return False
    if re.search(r"\b(?:impl|dyn)\s+[^,>]*\bWrite\b", ty):
        return True
    if any(re.search(rf"\b{re.escape(g)}\b", ty) for g in write_generics):
        return True
    inner = strip_type_wrappers(ty)
    if base_mem_type_re.search(inner):
        return True
    if re.search(r"\bCursor\s*<", ty) and not re.search(r"\bFile\b", ty):
        return True
    return False


def is_child_stdin_type(ty):
    return bool(ty and re.search(r"\bChildStdin\b", ty))


def extract_write_generics(generics_text, where_text):
    names = set()
    for block in (generics_text, where_text):
        if not block:
            continue
        for item in split_top_level(block):
            m = re.match(r"\s*([A-Za-z_]\w*)\s*:(.*)", item, re.S)
            if m and write_trait_bound.search(m.group(2)):
                names.add(m.group(1))
    return names


def parse_structs(code):
    structs = {}
    struct_pub = {}
    struct_is_clap = {}
    for m in re.finditer(r"\bstruct\s+([A-Za-z_]\w*)\s*", code):
        name = m.group(1)
        prefix = code[max(0, m.start() - 600):m.start()]
        struct_pub[name] = bool(re.search(r"\bpub\b", code[max(0, m.start() - 32):m.start()]))
        struct_is_clap[name] = bool(re.search(r"\b(?:Parser|Args)\b", prefix))
        i = m.end()
        if i < len(code) and code[i] == "<":
            i = closing(code, i, "<", ">") + 1
        while i < len(code) and code[i].isspace():
            i += 1
        if i < len(code) and code[i:i + 5] == "where":
            brace = code.find("{", i)
            semi = code.find(";", i)
            if brace != -1 and (semi == -1 or brace < semi):
                i = brace
        if i < len(code) and code[i] == "{":
            body_end = closing(code, i, "{", "}")
            fields = {}
            for part in split_top_level(code[i + 1:body_end]):
                fm = re.match(r"\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?([A-Za-z_]\w*)\s*:\s*(.+)", part, re.S)
                if fm:
                    fields[fm.group(1)] = fm.group(2).strip()
            structs[name] = fields
        elif i < len(code) and code[i] == "(":
            p_end = closing(code, i, "(", ")")
            fields = {}
            for idx, part in enumerate(split_top_level(code[i + 1:p_end])):
                part = re.sub(r"^\s*(?:pub(?:\([^)]*\))?\s+)?", "", part).strip()
                if part:
                    fields[str(idx)] = part
            structs[name] = fields
    return structs, struct_pub, struct_is_clap


def parse_enums(code):
    variants = {}
    for m in re.finditer(r"\benum\s+([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*(?:where[^{;]*)?\{", code):
        body_start = m.end() - 1
        body_end = closing(code, body_start, "{", "}")
        for part in split_top_level(code[body_start + 1:body_end]):
            part = re.sub(r"^\s*(?:#\[[^\]]*\]\s*)*", "", part).strip()
            if not part:
                continue
            tm = re.match(r"^([A-Za-z_]\w*)\s*\((.+)\)$", part, re.S)
            if tm:
                vname = tm.group(1)
                vtypes = [x.strip() for x in split_top_level(tm.group(2)) if x.strip()]
                variants[vname] = vtypes
                continue
            sm = re.match(r"^([A-Za-z_]\w*)\s*\{(.+)\}$", part, re.S)
            if sm:
                vname = sm.group(1)
                vfields = {}
                for fp in split_top_level(sm.group(2)):
                    fm = re.match(r"\s*(?:#\[[^\]]*\]\s*)*([A-Za-z_]\w*)\s*:\s*(.+)", fp, re.S)
                    if fm:
                        vfields[fm.group(1)] = fm.group(2).strip()
                variants[vname] = vfields
    return variants


def parse_sink_traits(code):
    traits = set()
    for m in re.finditer(r"\btrait\s+([A-Za-z_]\w*)\s*(?:<[^>]*>)?[^{;]*\{", code):
        name = m.group(1)
        if name == "Write":
            continue
        b_start = m.end() - 1
        b_end = closing(code, b_start, "{", "}")
        body = code[b_start + 1:b_end]
        if re.search(r"\bfn\s+(?:write|write_frame)\s*\(", body):
            traits.add(name)
    return traits


def parse_impls(code):
    impls = []
    for m in re.finditer(r"\bimpl\b", code):
        before = code[:m.start()].rstrip()
        if before:
            if before.endswith("unsafe"):
                before2 = before[:-6].rstrip()
                if before2 and before2[-1] not in "{};]":
                    continue
            elif before[-1] not in "{};]":
                continue
        i = m.end()
        while i < len(code) and code[i].isspace():
            i += 1
        generics = ""
        if i < len(code) and code[i] == "<":
            g_end = closing(code, i, "<", ">")
            generics = code[i + 1:g_end]
            i = g_end + 1
        brace = code.find("{", i)
        semi = code.find(";", i)
        if brace == -1 or (semi != -1 and semi < brace):
            continue
        header = code[i:brace]
        where_split = re.split(r"\bwhere\b", header, maxsplit=1)
        target_part = where_split[0]
        where_part = where_split[1] if len(where_split) > 1 else ""
        for_split = re.split(r"\bfor\b", target_part, maxsplit=1)
        if len(for_split) == 2:
            trait_clean = strip_angle_generics(for_split[0])
            tr_ids = re.findall(r"\b([A-Za-z_]\w*)\b", trait_clean)
            trait_name = tr_ids[-1] if tr_ids else None
            tgt_clean = strip_angle_generics(for_split[1])
        else:
            trait_name = None
            tgt_clean = strip_angle_generics(target_part)
        t_match = re.findall(r"\b([A-Za-z_]\w*)\b", tgt_clean)
        target_name = t_match[-1] if t_match else ""
        end = closing(code, brace, "{", "}")
        impls.append((brace, end, target_name, trait_name, extract_write_generics(generics, where_part)))
    return impls


def parse_functions(path, code, impls):
    fns = []
    for m in re.finditer(r"\bfn\s+([A-Za-z_]\w*)\s*", code):
        fn_name = m.group(1)
        prefix = code[max(0, m.start() - 40):m.start()]
        is_pub = bool(re.search(r"\bpub\b", prefix))
        i = m.end()
        generics = ""
        if i < len(code) and code[i] == "<":
            g_end = closing(code, i, "<", ">")
            generics = code[i + 1:g_end]
            i = g_end + 1
        while i < len(code) and code[i].isspace():
            i += 1
        if i >= len(code) or code[i] != "(":
            continue
        p_end = closing(code, i, "(", ")")
        params_text = code[i + 1:p_end]
        j = p_end + 1
        brace = code.find("{", j)
        semi = code.find(";", j)
        if brace == -1 or (semi != -1 and semi < brace):
            continue
        after_params = code[j:brace]
        where_split = re.split(r"\bwhere\b", after_params, maxsplit=1)
        ret_part = where_split[0]
        where_part = where_split[1] if len(where_split) > 1 else ""
        ret_m = re.search(r"->\s*(.+)", ret_part, re.S)
        return_type = ret_m.group(1).strip() if ret_m else ""
        body_end = closing(code, brace, "{", "}")

        write_generics = extract_write_generics(generics, where_part)
        impl_target = None
        impl_trait = None
        for istart, iend, tname, trname, igens in impls:
            if istart < m.start() < iend:
                write_generics |= igens
                impl_target = tname
                impl_trait = trname

        params = []
        param_types = {}
        has_self = False
        for raw_param in split_top_level(params_text):
            raw_param = raw_param.strip()
            if not raw_param:
                continue
            if re.match(r"^(?:&\s*(?:'[A-Za-z_]\w*\s+)?)?(?:mut\s+)?self\b", raw_param):
                has_self = True
                continue
            pm = re.match(r"^(?:mut\s+)?([A-Za-z_]\w*)\s*:\s*(.+)$", raw_param, re.S)
            if not pm:
                continue
            pname, ptype = pm.group(1), pm.group(2).strip()
            params.append((pname, ptype))
            param_types[pname] = ptype

        fns.append({
            "id": (path, m.start()),
            "path": path,
            "name": fn_name,
            "is_pub": is_pub or (impl_trait is not None),
            "start": m.start(),
            "body_start": brace,
            "body_end": body_end,
            "params": params,
            "param_types": param_types,
            "return_type": return_type,
            "has_self": has_self,
            "write_generics": write_generics,
            "impl_target": impl_target,
            "impl_trait": impl_trait,
        })
    return fns


def enclosing_block_end(code, pos):
    depth = 0
    for i in range(pos, len(code)):
        ch = code[i]
        if ch == "{":
            depth += 1
        elif ch == "}":
            if depth == 0:
                return i
            depth -= 1
    return len(code)


def enclosing_arm_end(code, pos):
    depth = 0
    end = pos
    while end < len(code):
        ch = code[end]
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            if depth == 0:
                break
            depth -= 1
        elif ch == "," and depth == 0:
            break
        end += 1
    return end


def build_out_ident_regex(extra_names):
    parts = [out_ident] + [re.escape(n) for n in sorted(extra_names) if n]
    return "(?:" + "|".join(parts) + ")"


def tuple_output_binding(pat_text, expr_text, out_re_str):
    pats = [p.strip() for p in split_top_level(pat_text)]
    exprs = [e.strip() for e in split_top_level(expr_text)]
    if len(pats) != len(exprs):
        return None
    out_expr_re = re.compile(
        rf"^(?:&\s*)?(?:\w+\s*\.\s*)*{out_re_str}"
        r"(?:\s*\.\s*(?:as_ref|as_deref|take|clone)\s*\(\s*\))*$"
    )
    for pat, expr in zip(pats, exprs):
        if out_expr_re.match(expr):
            sm = re.match(r"^Some\s*\(\s*(?:(?:ref|mut)\s+)*(\w+)\s*\)$", pat)
            if sm:
                return sm.group(1)
    return None


def find_option_unwrap_scopes(code, var_re_str, region_start=0, region_end=None):
    if region_end is None:
        region_end = len(code)
    sub = code[region_start:region_end]
    scopes = []
    out_val = rf"{var_re_str}\b(?!\s*\()"
    if_let_out = re.compile(
        rf"\bif\s+let\s+Some\s*\(\s*(?:(?:ref|mut)\s+)*(\w+)\s*\)\s*=\s*"
        rf"(?:&\s*)?(?:\w+\s*\.\s*)*{out_val}"
        r"(?:\s*\.\s*(?:as_ref|as_deref|take|clone)\s*\(\s*\))*\s*\{"
    )
    let_else_out = re.compile(
        rf"\blet\s+Some\s*\(\s*(?:(?:ref|mut)\s+)*(\w+)\s*\)\s*=\s*"
        rf"(?:&\s*)?(?:\w+\s*\.\s*)*{out_val}"
        r"(?:\s*\.\s*(?:as_ref|as_deref|take|clone)\s*\(\s*\))*\s*else\s*\{"
    )
    let_ok_or = re.compile(
        rf"\blet\s+(?:mut\s+)?(\w+)\s*(?::[^=;]+)?=\s*"
        rf"(?:&\s*)?(?:\w+\s*\.\s*)*{out_val}"
        r"(?:\s*\.\s*(?:as_ref|as_deref|take|clone)\s*\(\s*\))*"
        r"\s*\.\s*(?:ok_or|ok_or_else|expect|unwrap)\s*\("
    )
    let_match = re.compile(
        rf"\blet\s+(?:mut\s+)?(\w+)\s*(?::[^=;]+)?=\s*(?:match|if\s+let\s+Some)\b[^{{]*\b{out_val}[^{{]*\{{"
    )
    match_out = re.compile(
        rf"\bmatch\s+(?:&\s*)?(?:\w+\s*\.\s*)*{out_val}"
        r"(?:\s*\.\s*(?:as_ref|as_deref|take|clone)\s*\(\s*\))*\s*\{"
    )
    map_out = re.compile(
        rf"\b(?:\w+\s*\.\s*)*{out_val}"
        r"(?:\s*\.\s*(?:as_ref|as_deref|take|clone)\s*\(\s*\))*"
        r"\s*\.\s*(?:map|and_then)\s*\(\s*(?:move\s+)?\|\s*(?:mut\s+)?(\w+)\s*\|"
    )

    for guard in if_let_out.finditer(sub):
        start = region_start + guard.end()
        end = closing(code, start - 1, "{", "}")
        scopes.append((start, end, guard.group(1), "output"))

    # Balanced tuple `if let (pat1, pat2) = (expr1, expr2) { ... }`
    for m in re.finditer(r"\bif\s+let\s*\(", sub):
        pat_open = region_start + m.end() - 1
        pat_close = closing(code, pat_open, "(", ")")
        rest = code[pat_close + 1:region_end]
        eq_m = re.match(r"\s*=\s*\(", rest)
        if not eq_m:
            continue
        expr_open = pat_close + 1 + eq_m.end() - 1
        expr_close = closing(code, expr_open, "(", ")")
        brace_m = re.match(r"\s*\{", code[expr_close + 1:region_end])
        if not brace_m:
            continue
        out_var = tuple_output_binding(code[pat_open + 1:pat_close], code[expr_open + 1:expr_close], var_re_str)
        if out_var:
            b_open = expr_close + 1 + brace_m.end() - 1
            b_end = closing(code, b_open, "{", "}")
            scopes.append((b_open + 1, b_end, out_var, "output"))

    for guard in let_else_out.finditer(sub):
        else_end = closing(code, region_start + guard.end() - 1, "{", "}")
        semi = code.find(";", else_end)
        if semi != -1:
            start = semi + 1
            end = enclosing_block_end(code, start)
            scopes.append((start, end, guard.group(1), "output"))

    # Balanced tuple `let (pat1, pat2) = (expr1, expr2) else { ... };`
    for m in re.finditer(r"\blet\s*\(", sub):
        pat_open = region_start + m.end() - 1
        pat_close = closing(code, pat_open, "(", ")")
        rest = code[pat_close + 1:region_end]
        eq_m = re.match(r"\s*=\s*\(", rest)
        if not eq_m:
            continue
        expr_open = pat_close + 1 + eq_m.end() - 1
        expr_close = closing(code, expr_open, "(", ")")
        else_m = re.match(r"\s*else\s*\{", code[expr_close + 1:region_end])
        if not else_m:
            continue
        out_var = tuple_output_binding(code[pat_open + 1:pat_close], code[expr_open + 1:expr_close], var_re_str)
        if out_var:
            else_open = expr_close + 1 + else_m.end() - 1
            else_end = closing(code, else_open, "{", "}")
            semi = code.find(";", else_end)
            if semi != -1:
                start = semi + 1
                end = enclosing_block_end(code, start)
                scopes.append((start, end, out_var, "output"))

    for guard in let_ok_or.finditer(sub):
        semi = code.find(";", region_start + guard.start())
        if semi != -1:
            start = semi + 1
            end = enclosing_block_end(code, start)
            scopes.append((start, end, guard.group(1), "output"))

    for guard in let_match.finditer(sub):
        brace_end = closing(code, region_start + guard.end() - 1, "{", "}")
        semi = code.find(";", brace_end)
        if semi != -1:
            start = semi + 1
            end = enclosing_block_end(code, start)
            scopes.append((start, end, guard.group(1), "output"))

    for guard in match_out.finditer(sub):
        m_start = region_start + guard.end() - 1
        m_end = closing(code, m_start, "{", "}")
        body = code[m_start + 1:m_end]
        for arm in re.finditer(r"\bSome\s*\(\s*(?:(?:ref|mut)\s+)*(\w+)\s*\)\s*=>\s*", body):
            arm_pos = m_start + 1 + arm.end()
            while arm_pos < m_end and code[arm_pos].isspace():
                arm_pos += 1
            if arm_pos < m_end and code[arm_pos] == "{":
                arm_end = closing(code, arm_pos, "{", "}")
                scopes.append((arm_pos + 1, arm_end, arm.group(1), "output"))
            else:
                arm_end = min(enclosing_arm_end(code, arm_pos), m_end)
                scopes.append((arm_pos, arm_end, arm.group(1), "output"))

    # Balanced tuple `match (expr1, expr2) { (Some(a), Some(b)) => ... }`
    for m in re.finditer(r"\bmatch\s*\(", sub):
        expr_open = region_start + m.end() - 1
        expr_close = closing(code, expr_open, "(", ")")
        expr_text = code[expr_open + 1:expr_close]
        if not re.search(rf"\b{out_val}", expr_text):
            continue
        brace_m = re.match(r"\s*\{", code[expr_close + 1:region_end])
        if not brace_m:
            continue
        m_start = expr_close + 1 + brace_m.end() - 1
        m_end = closing(code, m_start, "{", "}")
        # Walk top-level arms of this match
        depth = 0
        i = m_start + 1
        pat_start = i
        while i < m_end:
            ch = code[i]
            if ch in "([{":
                depth += 1
            elif ch in ")]}":
                depth = max(0, depth - 1)
            elif depth == 0 and code[i:i + 2] == "=>":
                pat_raw = code[pat_start:i].strip()
                pos = i + 2
                while pos < m_end and code[pos].isspace():
                    pos += 1
                if pos < m_end and code[pos] == "{":
                    arm_end = closing(code, pos, "{", "}")
                    span = (pos + 1, arm_end)
                    i = arm_end + 1
                else:
                    arm_end = min(enclosing_arm_end(code, pos), m_end)
                    span = (pos, arm_end)
                    i = arm_end + 1
                pm = re.match(r"^\((.+)\)(?:\s+if\s+.+)?$", pat_raw, re.S)
                if pm:
                    out_var = tuple_output_binding(pm.group(1), expr_text, var_re_str)
                    if out_var:
                        scopes.append((span[0], span[1], out_var, "output"))
                pat_start = i
                continue
            i += 1

    for guard in map_out.finditer(sub):
        paren_open = code.rfind("(", region_start + guard.start(), region_start + guard.end())
        if paren_open != -1:
            paren_end = closing(code, paren_open, "(", ")")
            scopes.append((region_start + guard.end(), paren_end, guard.group(1), "output"))
    return scopes


def find_direct_output_scopes(code, code_with_strings, enum_variants, structs, out_re_str):
    scopes = find_option_unwrap_scopes(code, out_re_str)
    let_flag_out = re.compile(
        r'\blet\s+(?:mut\s+)?(\w+)\s*(?::[^=;]+)?=\s*[^;"]*\([^;"]*"--output"[^;]*\)[^;]*;'
    )
    for guard in let_flag_out.finditer(code_with_strings):
        if re.search(r"\.\s*unwrap_or(?:_else|_default)?\s*\(", guard.group(0)):
            continue
        start = guard.end()
        end = enclosing_block_end(code, start)
        scopes.append((start, end, guard.group(1), "output"))

    for m in re.finditer(r"\bif\s+let\s+(?:[A-Za-z_]\w*\s*::\s*)*([A-Z][A-Za-z0-9_]*)\s*\{([^}]*)\}\s*=[^{;]*\{", code):
        vname, fields_pat = m.group(1), m.group(2)
        om = re.search(rf"\b({out_re_str})\s*(?::\s*(?:(?:ref|mut)\s+)*(\w+))?\b", fields_pat)
        if om:
            vinfo = enum_variants.get(vname) or structs.get(vname)
            if isinstance(vinfo, dict) and re.search(r"\bOption\b", vinfo.get(om.group(1), "")):
                continue
            out_var = om.group(2) or om.group(1)
            b_start = m.end() - 1
            b_end = closing(code, b_start, "{", "}")
            scopes.append((b_start + 1, b_end, out_var, "output"))

    for arm in re.finditer(r"\b([A-Z][A-Za-z0-9_]*)\s*\{([^}]*)\}\s*\)?(?:\s+if\s+[^=>]+)?\s*=>\s*", code_with_strings):
        vname = arm.group(1)
        fields_pat = arm.group(2)
        om = re.search(rf"\b({out_re_str})\s*(?::\s*(?:(?:ref|mut)\s+)*(\w+))?\b", fields_pat)
        if om:
            vinfo = enum_variants.get(vname) or structs.get(vname)
            if isinstance(vinfo, dict):
                ftype = vinfo.get(om.group(1), "")
                if re.search(r"\bOption\b", ftype):
                    continue
            out_var = om.group(2) or om.group(1)
            pos = arm.end()
            while pos < len(code) and code[pos].isspace():
                pos += 1
            if pos < len(code) and code[pos] == "{":
                end = closing(code, pos, "{", "}")
                scopes.append((pos + 1, end, out_var, "output"))
            else:
                end = enclosing_arm_end(code, pos)
                scopes.append((pos, end, out_var, "output"))

    for arm in re.finditer(r"\b([A-Z][A-Za-z0-9_]*)\s*\(([^()]+)\)\s*(?:\s+if\s+[^=>]+)?\s*=>\s*", code_with_strings):
        vname, pat_inner = arm.group(1), arm.group(2)
        if vname in ("Some", "Ok", "Err"):
            continue
        vinfo = enum_variants.get(vname)
        if isinstance(vinfo, list) and len(vinfo) >= 2:
            pvars = [x.strip() for x in split_top_level(pat_inner)]
            if len(pvars) == len(vinfo):
                for pv, vt in zip(pvars, vinfo):
                    pm = re.match(r"^(?:(?:ref|mut)\s+)*(\w+)$", pv)
                    if pm and re.fullmatch(out_re_str, pm.group(1)) and re.search(r"\b(?:PathBuf|Path|String)\b", vt) and "Option" not in vt:
                        pos = arm.end()
                        while pos < len(code) and code[pos].isspace():
                            pos += 1
                        if pos < len(code) and code[pos] == "{":
                            end = closing(code, pos, "{", "}")
                            scopes.append((pos + 1, end, pm.group(1), "output"))
                        else:
                            end = enclosing_arm_end(code, pos)
                            scopes.append((pos, end, pm.group(1), "output"))

    for arm in re.finditer(r"\b([A-Z][A-Za-z0-9_]*)\s*\(\s*(?:(?:ref|mut)\s+)*(\w+)\s*\)\s*(?:\s+if\s+[^=>]+)?\s*=>\s*", code_with_strings):
        vname, cfg_var = arm.group(1), arm.group(2)
        if vname in ("Some", "Ok", "Err"):
            continue
        vinfo = enum_variants.get(vname)
        if isinstance(vinfo, list) and len(vinfo) == 1:
            inner_t = strip_type_wrappers(vinfo[0])
            sm = re.match(r"^(?:[A-Za-z_]\w*\s*::\s*)*([A-Za-z_]\w*)", inner_t)
            sname = sm.group(1) if sm else ""
            sfields = structs.get(sname, {})
            out_field = next(
                (
                    k for k, ft in sfields.items()
                    if re.fullmatch(out_re_str, k) and re.search(r"\b(?:PathBuf|Path|String)\b", ft) and "Option" not in ft
                ),
                None,
            )
            if out_field:
                pos = arm.end()
                while pos < len(code) and code[pos].isspace():
                    pos += 1
                if pos < len(code) and code[pos] == "{":
                    end = closing(code, pos, "{", "}")
                    scopes.append((pos + 1, end, f"{cfg_var}.{out_field}", "output"))
                    scopes.append((pos + 1, end, cfg_var, f"output_cfg:{out_field}"))
                else:
                    end = enclosing_arm_end(code, pos)
                    scopes.append((pos, end, f"{cfg_var}.{out_field}", "output"))
                    scopes.append((pos, end, cfg_var, f"output_cfg:{out_field}"))
    return scopes


def find_offline_dispatch_scopes(code, code_with_strings, fns, live_fn_names):
    scopes = []
    arm_re = re.compile(
        r'(?:(?:Some\s*\(\s*)?"(?:--)?(?:offline|process|process-video|render|clip|file|video|bench|benchmark|check|run)"(?:\s*\))?'
        r'|\b(?:Offline|Process|ProcessVideo|Render|Clip|Bench|Benchmark)\b(?:\s*[\{\(][^=>]*[\}\)])?)\s*=>\s*'
    )
    for m in arm_re.finditer(code_with_strings):
        pos = m.end()
        while pos < len(code_with_strings) and code_with_strings[pos].isspace():
            pos += 1
        if pos < len(code_with_strings) and code_with_strings[pos] == "{":
            end = closing(code_with_strings, pos, "{", "}")
            scopes.append((pos + 1, end))
        else:
            scopes.append((pos, enclosing_arm_end(code_with_strings, pos)))
    if_re = re.compile(
        r'\bif\s+(?:let\s+[^\{]*\b(?:Offline|Process|ProcessVideo|Render|Clip|Bench|Benchmark)\b[^\{]*'
        r'|[^\{]*"(?:--)?(?:offline|process|process-video|render|clip)"[^\{]*)\{'
    )
    for m in if_re.finditer(code_with_strings):
        b_start = m.end() - 1
        b_end = closing(code_with_strings, b_start, "{", "}")
        scopes.append((b_start + 1, b_end))
    for m in re.finditer(
        rf"\bif\s+let\s+Some\s*\([^)]+\)\s*=\s*(?:&\s*)?(?:\w+\s*\.\s*)*{in_ident}\b(?!\s*\()[^{{]*\{{",
        code,
    ):
        b_start = m.end() - 1
        b_end = closing(code, b_start, "{", "}")
        scopes.append((b_start + 1, b_end))
    for m in re.finditer(
        rf"\blet\s+Some\s*\([^)]+\)\s*=\s*(?:&\s*)?(?:\w+\s*\.\s*)*{in_ident}\b(?!\s*\()[^{{]*\belse\s*\{{",
        code,
    ):
        else_end = closing(code, m.end() - 1, "{", "}")
        semi = code.find(";", else_end)
        if semi != -1:
            scopes.append((semi + 1, enclosing_block_end(code, semi + 1)))
    for m in re.finditer(rf"\bmatch\s+(?:&\s*)?(?:\w+\s*\.\s*)*{in_ident}\b(?!\s*\()[^{{]*\{{", code):
        m_start = m.end() - 1
        m_end = closing(code, m_start, "{", "}")
        body = code[m_start + 1:m_end]
        for arm in re.finditer(r"\bSome\s*\([^)]+\)\s*=>\s*", body):
            arm_pos = m_start + 1 + arm.end()
            while arm_pos < m_end and code[arm_pos].isspace():
                arm_pos += 1
            if arm_pos < m_end and code[arm_pos] == "{":
                arm_end = closing(code, arm_pos, "{", "}")
                scopes.append((arm_pos + 1, arm_end))
            else:
                scopes.append((arm_pos, min(enclosing_arm_end(code, arm_pos), m_end)))

    live_call_re = (
        re.compile(r"\b(?:" + "|".join(re.escape(n) for n in live_fn_names) + r")\s*\(")
        if live_fn_names
        else None
    )
    for fn in fns:
        if fn["name"] in live_fn_names:
            continue
        f_start, f_end = fn["body_start"] + 1, fn["body_end"]
        f_body = code[f_start:f_end]
        for mm in re.finditer(r"\bmatch\b[^{;]*\{", f_body):
            mb_start = f_start + mm.end() - 1
            mb_end = closing(code, mb_start, "{", "}")
            arms = []
            depth = 0
            i = mb_start + 1
            pat_start = i
            while i < mb_end:
                ch = code[i]
                if ch in "([{":
                    depth += 1
                elif ch in ")]}":
                    depth = max(0, depth - 1)
                elif depth == 0 and code[i:i + 2] == "=>":
                    pat_text = code_with_strings[pat_start:i].strip()
                    pos = i + 2
                    while pos < mb_end and code[pos].isspace():
                        pos += 1
                    if pos < mb_end and code[pos] == "{":
                        a_end = closing(code, pos, "{", "}")
                        a_span = (pos + 1, a_end)
                        i = a_end + 1
                    else:
                        a_end = min(enclosing_arm_end(code, pos), mb_end)
                        a_span = (pos, a_end)
                        i = a_end + 1
                    arms.append((pat_text, a_span))
                    pat_start = i
                    continue
                i += 1
            if len(arms) < 2:
                continue
            live_arm_idxs = set()
            for idx, (pat_text, (as_, ae_)) in enumerate(arms):
                arm_code = code[as_:ae_]
                if (
                    re.search(r'(?i)\b(?:Live|Stdio|Serve|Ipc|Worker)\b|"live"', pat_text)
                    or (live_call_re and live_call_re.search(arm_code))
                ):
                    live_arm_idxs.add(idx)
            if live_arm_idxs:
                for idx, (pat_text, (as_, ae_)) in enumerate(arms):
                    if idx not in live_arm_idxs:
                        scopes.append((as_, ae_))

        if live_call_re:
            for im in re.finditer(r"\bif\b[^{;]*\{", f_body):
                ib_start = f_start + im.end() - 1
                ib_end = closing(code, ib_start, "{", "}")
                ib_body = code[ib_start + 1:ib_end]
                rest = code[ib_end + 1:f_end]
                em = re.match(r"\s*else\s*\{", rest)
                if live_call_re.search(ib_body):
                    if re.search(r"\breturn\b", ib_body):
                        scopes.append((ib_end + 1, enclosing_block_end(code, ib_end + 1)))
                    if em:
                        eb_start = ib_end + 1 + em.end() - 1
                        eb_end = closing(code, eb_start, "{", "}")
                        if not live_call_re.search(code[eb_start + 1:eb_end]):
                            scopes.append((eb_start + 1, eb_end))
                else:
                    if em:
                        eb_start = ib_end + 1 + em.end() - 1
                        eb_end = closing(code, eb_start, "{", "}")
                        if live_call_re.search(code[eb_start + 1:eb_end]):
                            scopes.append((ib_start + 1, ib_end))
                    elif re.search(r"\breturn\b", ib_body) and live_call_re.search(rest):
                        scopes.append((ib_start + 1, ib_end))
    return scopes


def collect_scope_bindings(prior, guard_var, guard_kind="output", parent_helper_fns=(), abs_helper_fns=()):
    if guard_kind.startswith("output_cfg"):
        return set(), set(), set(), set(), {}

    parent_vars = {guard_var} if guard_kind == "parent" else set()
    out_vars = {guard_var} if guard_kind == "output" else set()
    temp_vars = set()
    file_handles = set()
    cfg_vars = {}

    for var, _ty, init in iter_let_statements(prior):
        is_temp_dir = bool(re.search(r"\btemp_dir\b", init))

        new_is_out = False
        new_is_parent = False
        new_is_temp = False
        new_is_handle = False
        new_cfg_field = None

        if not is_temp_dir:
            if any(
                re.match(
                    rf"^(?:(?:(?:std\s*::\s*)?(?:path\s*::\s*)?(?:Path(?:Buf)?\s*::\s*(?:new|from)|absolute)|(?:std\s*::\s*)?fs\s*::\s*canonicalize)\s*\(\s*)?"
                    rf"&?\s*\*?\s*{re.escape(ov)}"
                    r"(?:\s*\.\s*(?:as_path|as_ref|clone|to_path_buf|to_owned|canonicalize)\s*\(\s*\)\s*\??)*\s*\)?\s*\??$",
                    init,
                )
                for ov in out_vars
            ):
                new_is_out = True
            elif abs_helper_fns and any(
                re.search(rf"\b{re.escape(afn)}\s*\(\s*&?\s*{re.escape(ov)}\b", init)
                for afn in abs_helper_fns
                for ov in out_vars
            ):
                new_is_out = True
            elif any(
                re.search(rf"\b{re.escape(ov)}\s*\.\s*is_absolute\s*\(\s*\)", init)
                and re.search(rf"\bcurrent_dir\s*\(\s*\)[^;]*\.\s*join\s*\(\s*&?\s*{re.escape(ov)}\b", init)
                for ov in out_vars
            ):
                new_is_out = True
            elif re.match(r"^[A-Z][A-Za-z0-9_:]*\s*\{", init):
                for ov in out_vars:
                    fm = re.search(rf"\b([A-Za-z_]\w*)\s*:\s*[^,}}]*\b{re.escape(ov)}\b", init)
                    if fm:
                        new_cfg_field = fm.group(1)
                        break
                    if re.search(rf"[,{{\s]{re.escape(ov)}\s*[,}}]", init):
                        new_cfg_field = ov
                        break
            elif parent_helper_fns and any(
                re.search(rf"\b{re.escape(hfn)}\s*\(\s*&?\s*{re.escape(ov)}\b", init)
                for hfn in parent_helper_fns
                for ov in out_vars
            ):
                new_is_parent = True
            elif any(re.search(rf"\b{re.escape(ov)}\s*\.\s*parent\s*\(\s*\)", init) for ov in out_vars):
                if re.search(r"\.\s*join\s*\(", init):
                    new_is_temp = True
                elif re.search(r"\bNamedTempFile\s*::\s*(?:new_in|with_prefix_in|with_suffix_in)\s*\(|\.\s*tempfile_in\s*\(", init):
                    new_is_temp = True
                    new_is_handle = True
                else:
                    new_is_parent = True
            elif parent_vars and any(re.search(rf"\b{re.escape(pv)}\b", init) for pv in parent_vars):
                if re.search(r"\.\s*join\s*\(", init):
                    new_is_temp = True
                elif re.search(r"\bNamedTempFile\s*::\s*(?:new_in|with_prefix_in|with_suffix_in)\s*\(|\.\s*tempfile_in\s*\(", init):
                    new_is_temp = True
                    new_is_handle = True
                elif not re.search(r"\b(?:File|OpenOptions|fs\s*::)\b", init):
                    new_is_parent = True
            elif any(
                re.search(
                    rf"\b{re.escape(ov)}\s*\.\s*(?:with_extension|with_file_name|as_os_str|to_path_buf|display|to_string_lossy)\s*\(",
                    init,
                )
                for ov in out_vars
            ):
                new_is_temp = True

            if not (new_is_out or new_is_parent or new_is_temp or new_cfg_field):
                allowed_paths = out_vars | temp_vars
                if allowed_paths:
                    path_alt = "|".join(re.escape(p) for p in allowed_paths)
                    path_arg = rf"\(\s*&?\s*(?:{path_alt})(?:\s*\.\s*(?:path|as_path)\s*\(\s*\))?\s*\)"
                    if (
                        re.search(rf"\bFile\s*::\s*create(?:_new)?\s*{path_arg}", init)
                        or re.search(rf"\b(?:OpenOptions|File\s*::\s*options)\b[^;]*\.\s*open\s*{path_arg}", init)
                    ):
                        new_is_handle = True
                if not new_is_handle and any(
                    re.search(rf"\b{re.escape(h)}\s*\.\s*as_file(?:_mut)?\s*\(\s*\)", init) for h in file_handles
                ):
                    new_is_handle = True
                if not new_is_handle and re.search(r"\bBufWriter\s*::\s*(?:new|with_capacity)\s*\(", init):
                    if any(re.search(rf"\b{re.escape(h)}\b", init) for h in file_handles):
                        new_is_handle = True
                    elif allowed_paths:
                        path_alt = "|".join(re.escape(p) for p in allowed_paths)
                        path_arg = rf"\(\s*&?\s*(?:{path_alt})\s*\)"
                        if re.search(rf"\bFile\s*::\s*create(?:_new)?\s*{path_arg}", init):
                            new_is_handle = True

        out_vars.discard(var)
        parent_vars.discard(var)
        temp_vars.discard(var)
        file_handles.discard(var)
        cfg_vars.pop(var, None)

        if new_is_out:
            out_vars.add(var)
        if new_is_parent:
            parent_vars.add(var)
        if new_is_temp:
            temp_vars.add(var)
        if new_is_handle:
            file_handles.add(var)
        if new_cfg_field is not None:
            cfg_vars[var] = new_cfg_field

    for ov in list(out_vars):
        if "." in ov:
            base_v, field_v = ov.rsplit(".", 1)
            for dm in re.finditer(
                rf"\blet\s+(?:[A-Za-z_]\w*\s*::\s*)*[A-Z][A-Za-z0-9_]*\s*\{{([^}}]*)\}}\s*=\s*&?\s*{re.escape(base_v)}\b",
                prior,
            ):
                fm = re.search(rf"\b{re.escape(field_v)}\s*(?::\s*(?:(?:ref|mut)\s+)*(\w+))?\b", dm.group(1))
                if fm:
                    out_vars.add(fm.group(1) or field_v)
        for pm in re.finditer(
            rf"\b(?:if\s+)?let\s+Some\s*\(\s*(?:(?:ref|mut)\s+)*(\w+)\s*\)\s*=\s*{re.escape(ov)}\s*\.\s*parent\s*\(\s*\)",
            prior,
        ):
            parent_vars.add(pm.group(1))

    return out_vars, parent_vars, temp_vars, file_handles, cfg_vars


paths = sorted((root / "src").rglob("*.rs"))
if (root / "build.rs").is_file():
    paths.append(root / "build.rs")
if not paths:
    failures.append("no Rust source files to audit")

sources = {}
masked_codes = {}
unmasked_str_codes = {}
for path in paths:
    raw = path.read_text()
    m_code = masked(raw, True)
    u_code = masked(raw, False)
    m_prod, raw_prod = blank_cfg_test_items(m_code, raw)
    u_prod, _ = blank_cfg_test_items(u_code, raw)
    sources[path] = raw_prod
    masked_codes[path] = m_prod
    unmasked_str_codes[path] = u_prod

has_cli_flag = any(
    '"--output"' in code_s or arg_output.search(code_s)
    for code_s in unmasked_str_codes.values()
)

extra_out_names = set()
for code_s in unmasked_str_codes.values():
    for am in arg_output.finditer(code_s):
        extra_out_names.add(am.group(1))
    for mm in re.finditer(r'"--output=?"[^=>;\{]{0,60}(?:=>|\{)', code_s):
        pos = mm.end()
        if code_s[pos - 1] == "{":
            body_end = closing(code_s, pos - 1, "{", "}")
            chunk = code_s[pos:body_end]
        else:
            while pos < len(code_s) and code_s[pos].isspace():
                pos += 1
            if pos < len(code_s) and code_s[pos] == "{":
                body_end = closing(code_s, pos, "{", "}")
                chunk = code_s[pos + 1:body_end]
            else:
                chunk = code_s[pos:enclosing_arm_end(code_s, pos)]
        for assign in re.finditer(r"\b([A-Za-z_]\w*)\s*=\s*(?:Some\s*\(|[^;]*\.(?:next|into|to_path_buf)\s*\(|PathBuf\s*::\s*from)", chunk):
            extra_out_names.add(assign.group(1))
out_re_str = build_out_ident_regex(extra_out_names)

all_structs = {}
all_struct_pub = {}
all_struct_clap = {}
all_struct_file = {}
all_enum_variants = {}
all_sink_traits = set()
all_sink_types = set()
raw_parsed = {}
all_fns = []

for path, code in masked_codes.items():
    structs, spub, sclap = parse_structs(code)
    all_structs.update(structs)
    all_struct_pub.update(spub)
    all_struct_clap.update(sclap)
    for sname in structs:
        all_struct_file[sname] = path
    all_enum_variants.update(parse_enums(code))
    all_sink_traits |= parse_sink_traits(code)
    impls = parse_impls(code)
    fns = parse_functions(path, code, impls)
    for fn in fns:
        all_fns.append(fn)
        if fn["name"] in ("write", "write_frame") and fn["impl_target"]:
            if fn["impl_trait"] != "Write":
                all_sink_types.add(fn["impl_target"])
    raw_parsed[path] = (structs, impls, fns)

live_cmd_re = re.compile(r'"(?:list_cameras|start|stop|set|context)"|\bListCameras\b')
live_fn_name_re = re.compile(r"(?i)(?:^|_)(?:live|protocol|stdio|ipc|serve|server|worker|list_cameras|virtual_camera)(?:$|_)")

fn_is_live = {}
for fn in all_fns:
    if fn["name"] == "main":
        fn_is_live[fn["id"]] = False
        continue
    body_str = unmasked_str_codes[fn["path"]][fn["body_start"]:fn["body_end"]]
    fn_is_live[fn["id"]] = bool(live_cmd_re.search(body_str) or live_fn_name_re.search(fn["name"]))

changed_live = True
while changed_live:
    changed_live = False
    live_names_now = {fn["name"] for fn in all_fns if fn_is_live.get(fn["id"], False)}
    if not live_names_now:
        break
    live_pat = re.compile(r"\b(?:" + "|".join(re.escape(n) for n in live_names_now) + r")\s*\(")
    for fn in all_fns:
        if fn["name"] == "main" or fn_is_live.get(fn["id"], False):
            continue
        body = masked_codes[fn["path"]][fn["body_start"] + 1:fn["body_end"]]
        body_s = unmasked_str_codes[fn["path"]][fn["body_start"] + 1:fn["body_end"]]
        if '"--output"' in body_s or re.search(rf"\b{out_re_str}\b(?!\s*\()", body):
            continue
        if live_pat.search(body):
            fn_is_live[fn["id"]] = True
            changed_live = True

live_fn_names = {fn["name"] for fn in all_fns if fn_is_live.get(fn["id"], False)}

parent_helper_fns = set()
abs_helper_fns = set()
for fn in all_fns:
    if len(fn["params"]) == 1:
        p0 = fn["params"][0][0]
        body = masked_codes[fn["path"]][fn["body_start"] + 1:fn["body_end"]]
        body_s = unmasked_str_codes[fn["path"]][fn["body_start"] + 1:fn["body_end"]]
        if re.search(rf"\b{re.escape(p0)}\s*\.\s*parent\s*\(\s*\)", body) and "temp_dir" not in body:
            parent_helper_fns.add(fn["name"])
        if (
            "temp_dir" not in body
            and re.search(rf"\b{re.escape(p0)}\b", body)
            and re.search(r"\b(?:is_absolute|current_dir|absolute|canonicalize)\b", body)
            and not re.search(r"\b(?:home_dir|with_file_name|with_extension|parent)\b", body)
            and not any(s not in (".", "") for s in re.findall(r'"([^"]*)"', body_s))
        ):
            abs_helper_fns.add(fn["name"])

parsed = {}
for path, code in masked_codes.items():
    structs, impls, fns = raw_parsed[path]
    scopes = find_direct_output_scopes(code, unmasked_str_codes[path], all_enum_variants, all_structs, out_re_str)
    offline_scopes = find_offline_dispatch_scopes(code, unmasked_str_codes[path], fns, live_fn_names)
    parsed[path] = (structs, impls, fns, scopes, offline_scopes)

verified_output_structs = {}
if has_cli_flag:
    for sname, fields in all_structs.items():
        out_field = next(
            (
                k for k, ft in fields.items()
                if re.fullmatch(out_re_str, k) and re.search(r"\b(?:PathBuf|Path|String)\b", ft) and "Option" not in ft
            ),
            None,
        )
        if not out_field:
            continue
        if all_struct_clap.get(sname, False):
            verified_output_structs[sname] = out_field
            continue
        lit_re = re.compile(rf"\b(?:{re.escape(sname)}|Self)\s*\{{")
        constructions = []
        for path, code in masked_codes.items():
            _, impls, _, _, _ = parsed[path]
            for lm in lit_re.finditer(code):
                before = code[max(0, lm.start() - 16):lm.start()]
                if re.search(r"\bstruct\s+$", before):
                    continue
                if code[lm.start():lm.start() + 4] == "Self":
                    in_s_impl = any(ist < lm.start() < ien and tname == sname for ist, ien, tname, _, _ in impls)
                    if not in_s_impl:
                        continue
                b_end = closing(code, lm.end() - 1, "{", "}")
                constructions.append((path, lm.start(), code[lm.end():b_end]))
        if not constructions:
            continue
        all_verified = True
        for cpath, cpos, cbody in constructions:
            _, _, _, cscopes, _ = parsed[cpath]
            code = masked_codes[cpath]
            ok = False
            # Extract the initializer expression for `out_field` in the struct literal
            field_expr = None
            for fpart in split_top_level(cbody):
                fpart = fpart.strip()
                fm = re.match(rf"^{re.escape(out_field)}\s*:\s*(.+)$", fpart, re.S)
                if fm:
                    field_expr = fm.group(1).strip()
                    break
                if fpart == out_field:
                    field_expr = out_field
                    break
            if field_expr and re.search(r"\.\s*(?:ok_or|ok_or_else|unwrap|expect)\s*\(", field_expr):
                cleaned_f = strip_trailing_accessor_calls(field_expr)
                if re.search(rf"\b{out_re_str}\b", cleaned_f):
                    ok = True
            if not ok:
                for s_start, s_end, g_var, g_kind in cscopes:
                    if g_kind != "output" or not (s_start <= cpos < s_end):
                        continue
                    out_vars, _, _, _, _ = collect_scope_bindings(code[s_start:cpos], g_var, g_kind, parent_helper_fns, abs_helper_fns)
                    for ov in out_vars:
                        if re.search(rf"\b{re.escape(out_field)}\s*:\s*[^,}}]*\b{re.escape(ov)}\b", cbody):
                            ok = True
                            break
                        if out_field == ov and re.search(rf"(?:^|[,{{\s]){re.escape(ov)}\s*(?:,|$)", cbody):
                            ok = True
                            break
                    if ok:
                        break
            if not ok:
                all_verified = False
                break
        if all_verified:
            verified_output_structs[sname] = out_field

fn_returns_verified_struct = {}
for fn in all_fns:
    if fn["return_type"]:
        rt_inner = strip_type_wrappers(fn["return_type"])
        sm = re.match(r"^(?:[A-Za-z_]\w*\s*::\s*)*([A-Za-z_]\w*)", rt_inner)
        if sm and sm.group(1) in verified_output_structs:
            fn_returns_verified_struct[fn["name"]] = sm.group(1)

if has_cli_flag and verified_output_structs:
    for fn in all_fns:
        def_path = fn["path"]
        for pname, ptype in fn["params"]:
            pt_inner = strip_type_wrappers(ptype)
            sm = re.match(r"^(?:[A-Za-z_]\w*\s*::\s*)*([A-Za-z_]\w*)", pt_inner)
            if sm and sm.group(1) in verified_output_structs:
                ofield = verified_output_structs[sm.group(1)]
                parsed[def_path][3].append((fn["body_start"] + 1, fn["body_end"], f"{pname}.{ofield}", "output"))
                parsed[def_path][3].append((fn["body_start"] + 1, fn["body_end"], pname, f"output_cfg:{ofield}"))

    if fn_returns_verified_struct:
        ret_fn_alt = "|".join(re.escape(n) for n in fn_returns_verified_struct)
        for path, code in masked_codes.items():
            for m in re.finditer(
                rf"\bif\s+let\s+(?:Some|Ok)\s*\(\s*(?:(?:ref|mut)\s+)*(\w+)\s*\)\s*=\s*[^\{{;]*\b({ret_fn_alt})\s*\([^{{]*\{{",
                code,
            ):
                var, rfn = m.group(1), m.group(2)
                ofield = verified_output_structs[fn_returns_verified_struct[rfn]]
                b_start = m.end() - 1
                b_end = closing(code, b_start, "{", "}")
                parsed[path][3].append((b_start + 1, b_end, f"{var}.{ofield}", "output"))
                parsed[path][3].append((b_start + 1, b_end, var, f"output_cfg:{ofield}"))
            for m in re.finditer(
                rf"\blet\s+(?:mut\s+)?(\w+)\s*(?::[^=;]+)?=\s*[^;]*\b({ret_fn_alt})\s*\([^;]*;",
                code,
            ):
                var, rfn = m.group(1), m.group(2)
                stmt_s = m.group(0)
                if "?" in stmt_s or "unwrap" in stmt_s or "expect" in stmt_s or "Option" not in next(
                    (f["return_type"] for f in all_fns if f["name"] == rfn), ""
                ):
                    ofield = verified_output_structs[fn_returns_verified_struct[rfn]]
                    start = m.end()
                    end = enclosing_block_end(code, start)
                    parsed[path][3].append((start, end, f"{var}.{ofield}", "output"))
                    parsed[path][3].append((start, end, var, f"output_cfg:{ofield}"))
            for m in re.finditer(
                rf"\blet\s+(?:Some|Ok)\s*\(\s*(?:(?:ref|mut)\s+)*(\w+)\s*\)\s*=\s*[^\{{;]*\b({ret_fn_alt})\s*\([^\{{]*\belse\s*\{{",
                code,
            ):
                var, rfn = m.group(1), m.group(2)
                ofield = verified_output_structs[fn_returns_verified_struct[rfn]]
                else_end = closing(code, m.end() - 1, "{", "}")
                semi = code.find(";", else_end)
                if semi != -1:
                    start = semi + 1
                    end = enclosing_block_end(code, start)
                    parsed[path][3].append((start, end, f"{var}.{ofield}", "output"))
                    parsed[path][3].append((start, end, var, f"output_cfg:{ofield}"))
            for m in re.finditer(
                rf"\bmatch\s+[^\{{;]*\b({ret_fn_alt})\s*\([^\{{]*\{{",
                code,
            ):
                rfn = m.group(1)
                ofield = verified_output_structs[fn_returns_verified_struct[rfn]]
                m_start = m.end() - 1
                m_end = closing(code, m_start, "{", "}")
                body = code[m_start + 1:m_end]
                for arm in re.finditer(r"\b(?:Some|Ok)\s*\(\s*(?:(?:ref|mut)\s+)*(\w+)\s*\)\s*=>\s*", body):
                    var = arm.group(1)
                    arm_pos = m_start + 1 + arm.end()
                    while arm_pos < m_end and code[arm_pos].isspace():
                        arm_pos += 1
                    if arm_pos < m_end and code[arm_pos] == "{":
                        arm_end = closing(code, arm_pos, "{", "}")
                        parsed[path][3].append((arm_pos + 1, arm_end, f"{var}.{ofield}", "output"))
                        parsed[path][3].append((arm_pos + 1, arm_end, var, f"output_cfg:{ofield}"))
                    else:
                        arm_end = min(enclosing_arm_end(code, arm_pos), m_end)
                        parsed[path][3].append((arm_pos, arm_end, f"{var}.{ofield}", "output"))
                        parsed[path][3].append((arm_pos, arm_end, var, f"output_cfg:{ofield}"))

for path, (_, impls, _, _, _) in parsed.items():
    for _, _, tname, trname, _ in impls:
        if trname in all_sink_traits and tname:
            all_sink_types.add(tname)

all_sink_names = all_sink_traits | all_sink_types


def find_enclosing_fn(path, pos):
    _, _, fns, _, _ = parsed[path]
    inner = None
    for fn in fns:
        if fn["body_start"] < pos < fn["body_end"]:
            if inner is None or fn["body_start"] > inner["body_start"]:
                inner = fn
    return inner


def call_pattern_for_fn(fn):
    fn_name = re.escape(fn["name"])
    if fn["impl_target"] and not fn["has_self"]:
        tname = re.escape(fn["impl_target"])
        return re.compile(rf"\b(?:{tname}|Self)(?:\s*::\s*<[^>]*>)?\s*::\s*{fn_name}(?:\s*::\s*<[^>]*>)?\s*\(")
    if fn["impl_target"] and fn["has_self"]:
        return re.compile(rf"\.\s*{fn_name}(?:\s*::\s*<[^>]*>)?\s*\(")
    return re.compile(rf"(?<!\.)(?:\b[a-z_][a-z0-9_]*\s*::\s*|(?<![\w:.]))\b{fn_name}(?:\s*::\s*<[^>]*>)?\s*\(")


def fn_visible_from_file(fn, caller_path):
    if caller_path == fn["path"]:
        return True
    if not fn["is_pub"]:
        return False
    if fn["impl_target"] and not all_struct_pub.get(fn["impl_target"], True):
        return False
    return True


def resolve_field_type(base_type, field_chain):
    cur = strip_type_wrappers(base_type)
    for field in field_chain:
        sm = re.match(r"^(?:[A-Za-z_]\w*\s*::\s*)*([A-Za-z_]\w*)", cur)
        if not sm:
            return None
        sname = sm.group(1)
        if sname not in all_structs or field not in all_structs[sname]:
            return None
        cur = strip_type_wrappers(all_structs[sname][field])
    return cur


def resolve_expr_type(expr, types):
    parts = [p.strip() for p in expr.split(".") if p.strip()]
    if not parts:
        return None
    root_var = parts[0]
    if root_var not in types:
        return None
    base = types[root_var]
    if len(parts) == 1:
        return base
    return resolve_field_type(base, parts[1:])


def infer_local_types(fn_info, code, call_start):
    types = dict(fn_info["param_types"])
    if fn_info["impl_target"]:
        types["self"] = fn_info["impl_target"]
    prior = code[fn_info["body_start"] + 1:call_start]

    for _pass in range(2):
        for ilm in re.finditer(
            r"\bif\s+let\s+(?:Some|Ok)\s*\(\s*(?:(?:ref|mut)\s+)*(\w+)\s*\)\s*=\s*([^\{\n]+)\{",
            prior,
        ):
            b_start = fn_info["body_start"] + 1 + ilm.end() - 1
            b_end = closing(code, b_start, "{", "}")
            if b_start < call_start < b_end:
                expr = strip_trailing_accessor_calls(ilm.group(2).strip())
                if re.search(r"\.\s*stdin\b", expr):
                    types[ilm.group(1)] = "ChildStdin"
                else:
                    em = re.match(r"^(?:&\s*(?:mut\s+)?)?(\w+(?:\s*\.\s*\w+)*)", expr)
                    if em:
                        et = resolve_expr_type(em.group(1), types)
                        if et:
                            types[ilm.group(1)] = et

        for lem in re.finditer(
            r"\blet\s+(?:Some|Ok)\s*\(\s*(?:(?:ref|mut)\s+)*(\w+)\s*\)\s*=\s*([^\{\n]+)\belse\s*\{",
            prior,
        ):
            expr = strip_trailing_accessor_calls(lem.group(2).strip())
            if re.search(r"\.\s*stdin\b", expr):
                types[lem.group(1)] = "ChildStdin"
            else:
                em = re.match(r"^(?:&\s*(?:mut\s+)?)?(\w+(?:\s*\.\s*\w+)*)", expr)
                if em:
                    et = resolve_expr_type(em.group(1), types)
                    if et:
                        types[lem.group(1)] = et

        for am in re.finditer(r"(?:\b[A-Za-z_]\w*\s*::\s*)?([A-Za-z_]\w*)\s*\(([^)]*)\)\s*=>", prior):
            vname = am.group(1)
            if vname in all_enum_variants and isinstance(all_enum_variants[vname], list):
                arm_start = fn_info["body_start"] + 1 + am.end()
                while arm_start < len(code) and code[arm_start].isspace():
                    arm_start += 1
                if arm_start < len(code) and code[arm_start] == "{":
                    arm_end = closing(code, arm_start, "{", "}")
                else:
                    arm_end = enclosing_arm_end(code, arm_start)
                if arm_start <= call_start < arm_end:
                    pat_vars = [x.strip() for x in split_top_level(am.group(2))]
                    for pv, vt in zip(pat_vars, all_enum_variants[vname]):
                        pm = re.match(r"^(?:(?:ref|mut)\s+)*(\w+)$", pv)
                        if pm:
                            types[pm.group(1)] = vt

        for lv, ltype, linit in iter_let_statements(prior):
            if ltype:
                types[lv] = ltype
                continue
            if mem_init_re.search(linit):
                types[lv] = "Vec<u8>"
                continue
            bw = re.match(
                r"^(?:std\s*::\s*)?(?:io\s*::\s*)?(BufWriter|Cursor)\s*::\s*(?:new|with_capacity)\s*\((.+)\)$",
                linit,
                re.S,
            )
            if bw:
                args = [a.strip() for a in split_top_level(bw.group(2))]
                inner = args[-1] if args else ""
                if mem_init_re.search(inner):
                    types[lv] = f"{bw.group(1)}<Vec<u8>>"
                elif re.search(r"\.\s*stdin\b", inner):
                    types[lv] = f"{bw.group(1)}<ChildStdin>"
                else:
                    clean_in = strip_trailing_accessor_calls(inner)
                    im = re.match(r"^(?:&\s*(?:mut\s+)?)?(\w+(?:\s*\.\s*\w+)*)$", clean_in)
                    if im:
                        it = resolve_expr_type(im.group(1), types)
                        if it:
                            types[lv] = f"{bw.group(1)}<{it}>"
                continue
            st = re.match(r"^([A-Za-z_]\w*)\s*(?:::\s*[A-Za-z_]\w*\s*\(|\{)", linit)
            if st and st.group(1) in all_structs:
                types[lv] = st.group(1)
                continue
            if re.search(r"\.\s*stdin\b", linit):
                types[lv] = "ChildStdin"
                continue
            cleaned = strip_trailing_accessor_calls(linit)
            expr_m = re.match(r"^(?:&\s*(?:mut\s+)?)?(\w+(?:\s*\.\s*\w+)*)$", cleaned)
            if expr_m:
                et = resolve_expr_type(expr_m.group(1), types)
                if et:
                    types[lv] = et
                else:
                    types.pop(lv, None)
            else:
                types.pop(lv, None)

    return types


def method_call_matches_target(fn, path, code, call_pos):
    if not fn_visible_from_file(fn, path):
        return False
    if fn["impl_target"] and not fn["has_self"]:
        if re.match(r"^Self\b", code[call_pos:]):
            caller = find_enclosing_fn(path, call_pos)
            return bool(caller and caller["impl_target"] == fn["impl_target"])
        return True
    if fn["impl_target"] and fn["has_self"]:
        caller = find_enclosing_fn(path, call_pos)
        if caller:
            prefix_clean = strip_trailing_accessor_calls(code[:call_pos])
            rm = re.search(r"(\b\w+(?:\s*\.\s*\w+)*)$", prefix_clean)
            if rm:
                ty = resolve_expr_type(rm.group(1), infer_local_types(caller, code, call_pos))
                if ty:
                    inner = strip_type_wrappers(ty)
                    sm = re.match(r"^(?:[A-Za-z_]\w*\s*::\s*)*([A-Za-z_]\w*)", inner)
                    if sm and sm.group(1) != fn["impl_target"]:
                        return False
                elif path != fn["path"] and not re.search(rf"\b{re.escape(fn['impl_target'])}\b", code):
                    return False
    return True


def normalize_path_arg(arg):
    s = arg.strip()
    pm = re.match(r"^(?:std\s*::\s*path\s*::\s*)?Path(?:Buf)?\s*::\s*(?:new|from)\s*\((.+)\)$", s, re.S)
    if pm:
        s = pm.group(1).strip()
    am = re.match(
        r"^(?:&\s*\*?\s*)?(\w+(?:\s*\.\s*\w+)*)(?:\s*\.\s*(?:as_path|path|as_deref|as_ref|clone|to_path_buf)\s*\(\s*\))*$",
        s,
    )
    if not am:
        return None
    return re.sub(r"\s+", "", am.group(1))


def is_inline_unwrapped_output(raw_arg, out_re_str):
    cleaned = strip_trailing_accessor_calls(raw_arg.strip())
    if cleaned == raw_arg.strip():
        return False
    # Check that an unwrap/ok_or/expect was actually stripped and the base is an output field/var.
    if not re.search(r"\.\s*(?:ok_or|ok_or_else|unwrap|expect)\s*\(", raw_arg):
        return False
    norm = normalize_path_arg(cleaned)
    return bool(norm and re.search(rf"(?:^|\.){out_re_str}$", norm))


if has_cli_flag:
    propagated = set()
    changed = True
    while changed:
        changed = False
        for fn in all_fns:
            if not fn["params"]:
                continue
            def_path = fn["path"]
            call_re = call_pattern_for_fn(fn)
            calls = []
            for path, code in masked_codes.items():
                if not fn_visible_from_file(fn, path):
                    continue
                _, _, _, scopes, offline_scopes = parsed[path]
                for cm in call_re.finditer(code):
                    if path == def_path and fn["start"] <= cm.start() < fn["body_start"]:
                        continue
                    if not method_call_matches_target(fn, path, code, cm.start()):
                        continue
                    end_paren = closing(code, cm.end() - 1, "(", ")")
                    args = [a.strip() for a in split_top_level(code[cm.end():end_paren])]
                    calls.append((path, cm.start(), args, scopes, offline_scopes))
            if not calls:
                continue
            for param_idx, (param_name, param_type) in enumerate(fn["params"]):
                key = (fn["id"], param_name)
                if key in propagated:
                    continue
                kinds_seen = set()
                all_guarded = True
                for path, pos, args, scopes, offline_scopes in calls:
                    if param_idx >= len(args):
                        all_guarded = False
                        break
                    raw_arg = args[param_idx].strip()
                    arg_expr = normalize_path_arg(raw_arg)
                    code = masked_codes[path]
                    matched_kind = None
                    if is_inline_unwrapped_output(raw_arg, out_re_str):
                        matched_kind = "output"
                    elif arg_expr and re.search(rf"\.{out_re_str}$", arg_expr) and any(os <= pos < oe for os, oe in offline_scopes):
                        if re.search(r"\bOption\b", param_type):
                            matched_kind = "output_opt"
                        else:
                            matched_kind = "output"
                    elif arg_expr and re.fullmatch(out_re_str, arg_expr) and re.search(r"\bOption\b", param_type):
                        matched_kind = "output_opt"
                    if matched_kind is None:
                        for s_start, s_end, g_var, g_kind in scopes:
                            if not (s_start <= pos < s_end):
                                continue
                            if g_kind.startswith("output_cfg:"):
                                ofield = g_kind.split(":", 1)[1]
                                if arg_expr == g_var:
                                    matched_kind = g_kind
                                    break
                                if arg_expr == f"{g_var}.{ofield}":
                                    matched_kind = "output"
                                    break
                                continue
                            out_vars, parents, temps, _, cfg_vars = collect_scope_bindings(
                                code[s_start:pos], g_var, g_kind, parent_helper_fns, abs_helper_fns
                            )
                            if arg_expr:
                                if arg_expr in cfg_vars:
                                    matched_kind = f"output_cfg:{cfg_vars[arg_expr]}"
                                    break
                                if g_kind == "output" and (arg_expr in out_vars or arg_expr in temps):
                                    matched_kind = "output"
                                    break
                                if arg_expr in parents:
                                    matched_kind = "parent"
                                    break
                            elif g_kind == "output":
                                if "temp_dir" not in raw_arg and any(
                                    re.search(rf"\b{re.escape(ov)}\s*\.\s*parent\s*\(\s*\)", raw_arg)
                                    for ov in out_vars
                                ):
                                    matched_kind = "parent"
                                    break
                                if re.match(r"^(?:&\s*)?[A-Z][A-Za-z0-9_:]*\s*\{", raw_arg):
                                    for ov in out_vars:
                                        fm = re.search(rf"\b([A-Za-z_]\w*)\s*:\s*[^,}}]*\b{re.escape(ov)}\b", raw_arg)
                                        if fm:
                                            matched_kind = f"output_cfg:{fm.group(1)}"
                                            break
                                        if re.search(rf"[,{{\s]{re.escape(ov)}\s*[,}}]", raw_arg):
                                            matched_kind = f"output_cfg:{ov}"
                                            break
                                    if matched_kind:
                                        break
                    if not matched_kind:
                        all_guarded = False
                        break
                    kinds_seen.add(matched_kind)
                if all_guarded and len(kinds_seen) == 1:
                    g_kind = next(iter(kinds_seen))
                    if g_kind == "output_opt":
                        new_scopes = find_option_unwrap_scopes(
                            masked_codes[def_path], re.escape(param_name), fn["body_start"] + 1, fn["body_end"]
                        )
                        parsed[def_path][3].extend(new_scopes)
                    elif g_kind.startswith("output_cfg:"):
                        ofield = g_kind.split(":", 1)[1]
                        parsed[def_path][3].append((fn["body_start"] + 1, fn["body_end"], f"{param_name}.{ofield}", "output"))
                        parsed[def_path][3].append((fn["body_start"] + 1, fn["body_end"], param_name, g_kind))
                    else:
                        parsed[def_path][3].append((fn["body_start"] + 1, fn["body_end"], param_name, g_kind))
                    propagated.add(key)
                    changed = True

struct_output_fields = {}
if has_cli_flag:
    for fn in all_fns:
        if not fn["impl_target"]:
            continue
        tname = fn["impl_target"]
        body = masked_codes[fn["path"]][fn["body_start"] + 1:fn["body_end"]]
        guarded_params = set()
        for s_start, s_end, g_var, g_kind in parsed[fn["path"]][3]:
            if g_kind == "output" and s_start == fn["body_start"] + 1 and s_end == fn["body_end"]:
                guarded_params.add(g_var)
        if not guarded_params:
            continue
        for gp in guarded_params:
            for fm in re.finditer(rf"\b([A-Za-z_]\w*)\s*:\s*[^,}}]*\b{re.escape(gp)}\b", body):
                struct_output_fields.setdefault(tname, set()).add(fm.group(1))
            if re.search(rf"(?:^|[,{{\s]){re.escape(gp)}\s*[,}}]", body):
                struct_output_fields.setdefault(tname, set()).add(gp)


def pos_in_offline_gate(path, pos):
    _, _, _, scopes, offline_scopes = parsed[path]
    for s_start, s_end, _, _ in scopes:
        if s_start <= pos < s_end:
            return True
    for o_start, o_end in offline_scopes:
        if o_start <= pos < o_end:
            return True
    return False


incoming_calls = {fn["id"]: [] for fn in all_fns}
struct_instantiations = {name: [] for name in all_structs}

for path, code in masked_codes.items():
    for fn in all_fns:
        if fn["name"] == "main":
            continue
        if not fn_visible_from_file(fn, path):
            continue
        call_re = call_pattern_for_fn(fn)
        for cm in call_re.finditer(code):
            if path == fn["path"] and fn["start"] <= cm.start() < fn["body_start"]:
                continue
            if not method_call_matches_target(fn, path, code, cm.start()):
                continue
            caller = find_enclosing_fn(path, cm.start())
            if caller and caller["id"] == fn["id"]:
                continue
            incoming_calls[fn["id"]].append(
                (caller, path, cm.start(), pos_in_offline_gate(path, cm.start()))
            )
    for sname in all_structs:
        if path != all_struct_file.get(sname) and not all_struct_pub.get(sname, True):
            continue
        inst_re = re.compile(rf"\b{re.escape(sname)}\s*(?:::\s*[A-Za-z_]\w*\s*\(|\{{)")
        for im in inst_re.finditer(code):
            caller = find_enclosing_fn(path, im.start())
            if caller and caller["impl_target"] == sname:
                continue
            struct_instantiations[sname].append((caller, path, im.start(), pos_in_offline_gate(path, im.start())))


def is_offline_only_fn(fn_id, visited=None):
    if not has_cli_flag:
        return False
    if visited is None:
        visited = set()
    if fn_id in visited:
        return True
    visited = visited | {fn_id}
    if fn_is_live.get(fn_id, False):
        return False
    fn_obj = next(f for f in all_fns if f["id"] == fn_id)
    for s_start, s_end, _, _ in parsed[fn_obj["path"]][3]:
        if s_start == fn_obj["body_start"] + 1 and s_end == fn_obj["body_end"]:
            return True
    callers = incoming_calls.get(fn_id, [])
    if not callers:
        return False
    for caller, cpath, cpos, gated in callers:
        if gated:
            if caller and fn_is_live.get(caller["id"], False):
                return False
            continue
        if caller is None:
            return False
        if fn_is_live.get(caller["id"], False):
            return False
        if not is_offline_only_fn(caller["id"], visited):
            return False
    return True


def is_offline_only_struct(sname):
    if not has_cli_flag or sname not in struct_instantiations:
        return False
    insts = struct_instantiations[sname]
    if not insts:
        return False
    for caller, ipath, ipos, gated in insts:
        if gated:
            if caller and fn_is_live.get(caller["id"], False):
                return False
            continue
        if caller is None or not is_offline_only_fn(caller["id"]):
            return False
    return True


if has_cli_flag and struct_output_fields:
    for fn in all_fns:
        if fn["impl_target"] and fn["has_self"] and fn["impl_target"] in struct_output_fields:
            if is_offline_only_struct(fn["impl_target"]) and not fn_is_live.get(fn["id"], False):
                for ofield in struct_output_fields[fn["impl_target"]]:
                    parsed[fn["path"]][3].append((fn["body_start"] + 1, fn["body_end"], f"self.{ofield}", "output"))


def is_offline_only_pos(path, pos):
    if not has_cli_flag:
        return False
    if pos_in_offline_gate(path, pos):
        fn = find_enclosing_fn(path, pos)
        if fn and fn_is_live.get(fn["id"], False):
            return False
        return True
    fn = find_enclosing_fn(path, pos)
    if fn is None:
        return False
    if is_offline_only_fn(fn["id"]):
        return True
    if fn["impl_target"] and is_offline_only_struct(fn["impl_target"]) and not fn_is_live.get(fn["id"], False):
        return True
    return False


allowed_progs = {"ffmpeg", "ffprobe", "ffmpeg.exe", "ffprobe.exe"}
const_strings = {}
for path, code_s in unmasked_str_codes.items():
    for cm in re.finditer(r'\bconst\s+([A-Z_][A-Z0-9_]*)\s*:\s*&(?:static\s+)?str\s*=\s*"([^"]+)"\s*;', code_s):
        const_strings[cm.group(1)] = cm.group(2)


def is_allowed_command_program(path, call_start, call_end):
    code_s = unmasked_str_codes[path]
    arg = code_s[call_start:call_end].strip()
    m_lit = re.match(r'^"([^"]+)"$', arg)
    if m_lit:
        return m_lit.group(1) in allowed_progs
    if arg in const_strings:
        return const_strings[arg] in allowed_progs
    fn = find_enclosing_fn(path, call_start)
    if fn and re.match(r"^[A-Za-z_]\w*$", arg):
        prior_s = code_s[fn["body_start"] + 1:call_start]
        binds = list(re.finditer(rf"\blet\s+(?:mut\s+)?{re.escape(arg)}\s*(?::[^=;]+)?=\s*([^;]+);", prior_s))
        if binds:
            init = binds[-1].group(1).strip()
            lits = re.findall(r'"([^"]+)"', init)
            if lits and all(lit in allowed_progs for lit in lits) and "env" not in init:
                return True
    return False


def is_sink_type(ty):
    if not ty:
        return False
    inner = strip_type_wrappers(ty)
    inner = re.sub(r"^(?:dyn|impl)\s+", "", inner).strip()
    sm = re.match(r"^(?:[A-Za-z_]\w*\s*::\s*)*([A-Za-z_]\w*)", inner)
    return bool(sm and sm.group(1) in all_sink_names)


def is_rwlock_type(ty):
    return bool(ty and re.search(r"\bRwLock\b", ty))


for path, source in sources.items():
    code = masked_codes[path]
    structs, impls, fns, scopes, offline_scopes = parsed[path]

    def report(match, reason):
        line = code.count("\n", 0, match.start()) + 1
        failures.append(f"{path.relative_to(root)}:{line}: {reason}")

    # EC-41: the cache module keeps a lock, a marker and a list. Its writes were read and found free of
    # pictures in this exact text. After any change, read its writes again, then put the new hash here.
    cache_module = path.relative_to(root).as_posix() == "src/coreml_cache.rs" and (
        hashlib.sha256(source.replace("\r\n", "\n").encode()).hexdigest()
        == "1a434d5a3f981978b20579ea28becdb60f08e1911ab96db268ecdcbfd33100c8"
    )

    def allowed_fs_write(match):
        token = match.group(0)
        if cache_module and re.match(r"(?:fs\s*::\s*write|File\s*::\s*(?:create_new|options))\b", token):
            return True
        stmt_end = code.find(";", match.start())
        if stmt_end == -1:
            stmt_end = len(code)
        stmt = code[match.start():stmt_end]

        if re.match(r"^(?:OpenOptions|File\s*::\s*options)\b", token):
            if not re.search(r"\.\s*(?:write|append|create|create_new|truncate)\s*\(\s*true\s*\)", stmt):
                if re.search(r"\.\s*read\s*\(\s*true\s*\)", stmt):
                    return True

        if re.match(r"^Builder\s*::", token):
            if not re.search(r"\.\s*tempfile(?:_in)?\s*\(", stmt):
                return True

        if not has_cli_flag:
            return False

        if re.match(r"^\.\s*persist(?:_noclobber)?\s*\(", token):
            fn_info = find_enclosing_fn(path, match.start())
            if fn_info and fn_info["impl_target"] and is_offline_only_struct(fn_info["impl_target"]):
                a_end = closing(code, match.end() - 1, "(", ")")
                dst_arg = normalize_path_arg(code[match.end():a_end]) or ""
                guarded_fields = struct_output_fields.get(fn_info["impl_target"], set())
                field_alt = "|".join([out_re_str] + [re.escape(f) for f in guarded_fields])
                if re.fullmatch(rf"self\.(?:{field_alt})", dst_arg):
                    return True

        for start, end, g_var, g_kind in scopes:
            if not start <= match.start() < end or g_kind.startswith("output_cfg"):
                continue
            prior = code[start:match.start()]
            out_vars, parents, temps, handles, _ = collect_scope_bindings(
                prior, g_var, g_kind, parent_helper_fns, abs_helper_fns
            )
            allowed_paths = out_vars | temps
            path_alt = "|".join(re.escape(p) for p in allowed_paths)
            call = code[match.start():end]

            if allowed_paths:
                path_arg = rf"\s*\(\s*&?\s*(?:{path_alt})(?:\s*\.\s*(?:path|as_path)\s*\(\s*\))?\s*[,)]"
                if re.match(r"(?:fs\s*::\s*write|File\s*::\s*create(?:_new)?)" + path_arg, call):
                    return True
                if re.match(r"(?:OpenOptions|File\s*::\s*options)\b", token):
                    if re.search(rf"\.\s*open\s*\(\s*&?\s*(?:{path_alt})\s*\)", stmt):
                        return True

            if re.match(r"^(?:NamedTempFile\s*::|(?:tempfile\s*::\s*)?Builder\s*::|\.\s*tempfile_in\s*\()", token):
                in_m = re.search(r"(?:new_in|with_prefix_in|with_suffix_in|tempfile_in)\s*\(", stmt)
                if in_m:
                    a_start = in_m.end()
                    a_end = closing(stmt, a_start - 1, "(", ")")
                    arg_list = [a.strip() for a in split_top_level(stmt[a_start:a_end]) if a.strip()]
                    dir_arg = arg_list[-1] if arg_list else ""
                    if "temp_dir" not in dir_arg:
                        norm_dir = normalize_path_arg(dir_arg) or ""
                        if norm_dir and norm_dir in parents:
                            return True
                        if any(
                            re.search(rf"\b{re.escape(ov)}\s*\.\s*parent\s*\(\s*\)", dir_arg)
                            for ov in out_vars
                        ):
                            return True

            if re.match(r"^\.\s*persist(?:_noclobber)?\s*\(", token) and out_vars:
                a_end = closing(code, match.end() - 1, "(", ")")
                dst_arg = normalize_path_arg(code[match.end():a_end]) or ""
                if dst_arg in out_vars:
                    return True

            if re.match(r"fs\s*::\s*rename\b", token) and temps and out_vars:
                a_open = code.find("(", match.start())
                if a_open != -1:
                    a_end = closing(code, a_open, "(", ")")
                    r_args = [normalize_path_arg(a) or "" for a in split_top_level(code[a_open + 1:a_end])]
                    if len(r_args) == 2 and r_args[0] in temps and r_args[1] in out_vars:
                        return True
        return False

    def allowed_stream_write(match):
        token = match.group(0)
        if re.match(r"^\.\s*write\s*\(", token):
            arg_end = closing(code, match.end() - 1, "(", ")")
            arg_inner = code[match.end():arg_end].strip()
            if arg_inner == "":
                return True
            if len([a for a in split_top_level(arg_inner) if a.strip()]) >= 2:
                return True
            if arg_inner in ("true", "false"):
                line_start = code.rfind(";", 0, match.start()) + 1
                if re.search(r"\b(?:OpenOptions|File\s*::\s*options)\b", code[line_start:match.start()]):
                    return True

        fn_info = find_enclosing_fn(path, match.start())
        prefix_clean = strip_trailing_accessor_calls(code[:match.start()])

        if re.search(r"\b(?:stdout|stderr|sink)\s*\(\s*\)$", prefix_clean):
            return True

        recv_m = re.search(r"(\b\w+(?:\s*\.\s*\w+)*)$", prefix_clean)
        receiver = recv_m.group(1) if recv_m else ""

        if fn_info and receiver:
            types = infer_local_types(fn_info, code, match.start())
            ty = resolve_expr_type(receiver, types)
            if is_mem_type(ty, fn_info["write_generics"]):
                return True
            if re.match(r"^\.\s*(?:write|write_frame)\s*\(", token) and (is_sink_type(ty) or is_rwlock_type(ty)):
                return True
            if is_child_stdin_type(ty) and is_offline_only_pos(path, match.start()):
                return True
            if re.search(r"(?:^|\.)stdin$", receiver) and is_offline_only_pos(path, match.start()):
                return True
            if (
                receiver.startswith("self.")
                and ty
                and re.search(r"\b(?:File|NamedTempFile)\b", ty)
                and fn_info["impl_target"]
                and is_offline_only_struct(fn_info["impl_target"])
            ):
                return True

        if has_cli_flag and receiver:
            base_recv = receiver.split(".")[0].strip()
            for start, end, g_var, g_kind in scopes:
                if not start <= match.start() < end or g_kind.startswith("output_cfg"):
                    continue
                prior = code[start:match.start()]
                _, _, _, handles, _ = collect_scope_bindings(prior, g_var, g_kind, parent_helper_fns, abs_helper_fns)
                if receiver in handles or base_recv in handles:
                    return True
        return False

    for match in network_source.finditer(code):
        report(match, f"network API: {match[0]}")

    for match in raw_exec_re.finditer(code):
        report(match, f"external execution API forbidden: {match[0]}")

    for match in command_new_re.finditer(code):
        arg_end = closing(code, match.end() - 1, "(", ")")
        if not is_allowed_command_program(path, match.end(), arg_end):
            report(match, "external command is not ffmpeg or ffprobe")
        elif not is_offline_only_pos(path, match.start()):
            if not has_cli_flag:
                reason = "no --output CLI flag in crate"
            else:
                fn_i = find_enclosing_fn(path, match.start())
                if fn_i is None:
                    reason = "external command outside any function"
                elif fn_is_live.get(fn_i["id"], False):
                    reason = "external command inside live-mode function"
                elif not incoming_calls.get(fn_i["id"], []):
                    reason = "external command in function with no offline caller in crate"
                else:
                    reason = "external command reachable outside offline command (live mode starts none)"
            report(match, reason)

    for match in fs_write_api.finditer(code):
        if not allowed_fs_write(match):
            in_any_scope = any(s <= match.start() < e for s, e, _, k in scopes if not k.startswith("output_cfg"))
            if not has_cli_flag:
                reason = f"disk write outside verified explicit --output path: {match[0]} (no --output CLI flag in crate)"
            elif in_any_scope:
                reason = f"disk write inside --output scope with unverified path/parent: {match[0]}"
            else:
                reason = f"disk write outside verified explicit --output path: {match[0]}"
            report(match, reason)

    for match in stream_write_api.finditer(code):
        if not allowed_stream_write(match):
            report(match, f"stream write on non-memory, non-generic, unverified target: {match[0]}")

    for match in log_call.finditer(code):
        macro = match.group("macro")
        end = closing(code, match.end() - 1, "(", ")")
        arguments = code[match.end():end]
        if macro in ("write", "writeln"):
            first_arg = split_top_level(arguments)[0].strip()
            dst_m = re.match(r"^(?:&\s*(?:mut\s+)?)?(\w+(?:\s*\.\s*\w+)*)$", first_arg)
            if dst_m:
                dst = dst_m.group(1)
                fn_info = find_enclosing_fn(path, match.start())
                is_stdio = bool(re.search(r"\b(?:stdout|stderr)\b", dst, re.I))
                if fn_info and not is_stdio:
                    types = infer_local_types(fn_info, code, match.start())
                    ty = resolve_expr_type(dst, types)
                    if is_mem_type(ty, fn_info["write_generics"]):
                        continue
                if has_cli_flag and not is_stdio:
                    in_output_handle = False
                    for s_start, s_end, g_var, g_kind in scopes:
                        if s_start <= match.start() < s_end and not g_kind.startswith("output_cfg"):
                            _, _, _, handles, _ = collect_scope_bindings(
                                code[s_start:match.start()], g_var, g_kind, parent_helper_fns, abs_helper_fns
                            )
                            if dst in handles or dst.split(".")[0] in handles:
                                in_output_handle = True
                                break
                    if in_output_handle:
                        continue
        strings = masked(source[match.end():end], False)
        captures = " ".join(re.findall(r"(?<!\{)\{([A-Za-z_]\w*)[^}]*\}", strings))
        if sensitive.search(arguments + " " + captures):
            report(match, "possible image, landmark or gaze data in a log or raw print")

for failure in dict.fromkeys(failures):
    print(f"EC-10: {failure}", file=sys.stderr)
sys.exit(bool(failures))
PY
echo "EC-10: runtime dependency and source audit passed"
