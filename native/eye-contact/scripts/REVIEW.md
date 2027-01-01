# Offline review

Build from `native/eye-contact` with `cargo build --release`. The binary
uses local FFmpeg and ffprobe from PATH and an ONNX Runtime 1.22 or later
shared library. Set `ORT_DYLIB_PATH` to the absolute library path or place
`libonnxruntime.dylib` / `onnxruntime.dll` beside `cue-eye`. Use a library
built with CoreML on macOS or DirectML on Windows for acceleration. The helper
also runs with a CPU-only build. Set `CUE_EYE_PROVIDER=cpu` to force CPU
or `CUE_EYE_PROVIDER=accelerated` to require the platform accelerator.
On macOS accelerated mode uses CoreML for detection and the optional learned eye
warp, and CPU for the face mesh. The default `auto` uses CPU throughout on macOS.
On Windows `auto` tries DirectML and falls back to CPU when unavailable.
Use `--models` or `CUE_EYE_MODELS` when the model directory is elsewhere.

The offline output is a silent video. The left half is the original input when
`--side-by-side` is set. The helper emits video only for an explicit
`--input ... --output ...` command. It refuses to overwrite an existing file.

```sh
target/release/cue-eye --input local.mp4 --output comparison.mp4 --side-by-side --bench
```

`--bench` reports mean and p95 milliseconds per processing stage, including
the combined tracking and warp time. The p95 values are upper bounds rounded
up to a tenth of a millisecond. The histogram's last bucket reports tests with
p95 above 199.9 ms as a lower bound.

The primary offline review clip is [Raw Video.webm](https://commons.wikimedia.org/wiki/File:Raw_Video.webm)
by [Msahique](https://commons.wikimedia.org/wiki/User:Msahique), under
[CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).
The review input is the first 12 seconds transcoded to MP4 with its audio removed.
The profile clip is [Chris Pyak.webm](https://commons.wikimedia.org/wiki/File:Chris_Pyak.webm)
by [C.Suthorn](https://commons.wikimedia.org/wiki/User:C.Suthorn), under
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
The profile review input is the first 12 seconds of the 720p transcode, with its
audio removed.
