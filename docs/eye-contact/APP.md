# Eye contact in Cue

Settings has an Eye contact tab. The switch is off for a fresh profile and starts the selected camera immediately when enabled. The switch controls correction: on is full correction, off passes the picture through. A profile saved with the older strength slider reads as off if its strength was 0 and otherwise as its switch says. The app saves the switch, camera selection, camera display, and answer width in the same local profile as the window position. Video, gaze, distance, advice history, and helper diagnostics are never written by the app. The renderer sees the current advice and whether to show the move button. It never sees gaze angles or video bytes.

The move button appears after at least 1.5 seconds of status samples above 12 degrees while an answer is displayed and call context is `asked` or `speaking`. The button narrows the answer area and moves it beneath the top center of the selected display. Automatic placement uses the internal display (or the primary display if none is reported) for a camera with a built-in, integrated, or FaceTime name and the display containing Cue's main column for other cameras. The native list provides no camera-to-display metadata. Choose a display explicitly for a camera on another screen.

## Pure call context module

`src/eye-contact-context.js` exports these CommonJS functions and one constant. The caller supplies monotonic times in milliseconds.

- `createContext()` returns a fresh, idle state.
- `isQuestion(text)` returns true for a question mark or an English question opening when the transcript omits punctuation: a question word (who, what, where, when, why, how, which), or a helper verb (can, could, would, will, should, do, does, did, are, is, was, were, have, has) followed by one of: you, your, it, its, there, this, that, these, those, the, we, our, they, I, he, she, any, anyone. Case does not matter. The question mark may be anywhere in the text, but an opening counts only at the start. Anything that is not text is not a question.
- `updateContext(previous, event, now)` returns the next state without mutating the previous state. Events are `{ type: 'vad', channel: 'you' | 'them', speaking: boolean }`, `{ type: 'transcript', channel: 'you' | 'them', text: string }`, and `{ type: 'reset' }`. It retains timestamps and speaking flags only. A transcript from `them` can start an 8 second question window. A transcript from `you` does not change state. Any other event type or channel does not change state. `speaking` and the timestamps in the state are always real booleans and numbers.
- `contextAt(state, now)` returns `speaking` while your VAD is active and for 1,500 ms after it ends, so a breath does not interrupt an answer. That holdover does not apply while the other person is speaking, and it is cancelled for good when their VAD starts. Otherwise it returns `asked` during the question window, otherwise `listening` while the other person speaks or for up to 10 seconds after the last activity, then `idle`. Every window includes its first millisecond and excludes its last: a question at t counts for t <= now < t + 8000, and the same applies to the 1,500 ms and 10,000 ms windows. Any transcript from `them` counts as activity.
- `CONTEXT_HEARTBEAT_MS` is 2000. The process controller sends context on its first connection, on each change, and every two seconds while a helper is connected.

## Helper lifecycle

Cue talks newline JSON over stdio. It tries the virtual sink first and opens the separate local preview window on `virtual_unavailable`. The helper adds a `reason` field to that event with `not_installed`, `needs_approval`, `busy`, or `transport`.

When the virtual sink is ready on macOS or Windows but no calling app has opened cue Camera, the helper keeps the physical camera closed and does not load the inference models. It reports `{"ev":"status","state":"waiting"}` immediately and repeats it every second as a liveness heartbeat. Cue treats `waiting` as healthy, never restarts for it, clears any move-answer suggestion, and shows "Ready. Choose cue Camera in your call app." in Settings. If the heartbeat stops, Cue's status watchdog still restarts the helper.

When a calling app opens cue Camera, the helper reports `{"ev":"status","state":"starting"}` so Cue switches back to its startup timeout while the helper loads the models and opens the physical camera, then streams live frames and regular frame `status` events. When the calling app closes cue Camera, the helper closes the physical camera, unloads the models, and returns to `waiting`. If an installed older macOS camera extension does not report viewer demand, the helper stays idle and repeats `{"ev":"status","state":"viewer_unknown"}`, and Settings tells the user to update cue Camera. See CAMERA.md for installation and signing.

Live camera discovery and capture use AVFoundation on macOS and Media Foundation on Windows. The IDs are OS device identifiers. For a saved ID from an earlier helper, Cue selects the first available camera if the saved ID no longer appears. Capture prefers 1280 × 720 at 30 fps and can use another mode the device offers. The virtual sink fits that image inside a 1280 × 720 frame.

Cue clears resolved advice and only updates the visible notice when it changes. The helper supplies the advice debounce. A helper exit or a stall during startup or virtual output gets two automatic restart attempts per enable or camera change. The Rust preview stops sending status when its window closes. Cue stops the session when preview status goes quiet, so closing that window leaves it closed. Switching eye contact off while frames are being corrected sends `set` with `enabled: false` and, 250 ms later, `stop` followed by EOF, so the picture fades back instead of jumping. Switching it on again within that time cancels the stop and sends `set` with `enabled: true`. An engine error during the fade stops it at once. Switching off before frames flow, closing the Cue window, and quitting send `stop` followed by EOF right away. Cue terminates the process tree if it does not stop in time.

## Packaging and local runs

Running `npm start` requires no Eye contact assets. From source the app looks for `native/eye-contact/target/release/cue-eye` (or the debug equivalent, with `.exe` on Windows). Set `CUE_EYE_HELPER` to an absolute path to a fake helper for offline UI checks. The native review docs cover `ORT_DYLIB_PATH`, local FFmpeg, and model overrides for development.

For packaging, stage the helper and ONNX Runtime 1.22+ under `build-resources/eye-contact` or set `CUE_EYE_STAGE` to another staging root:

| Target | Staging folder | Required files |
| --- | --- | --- |
| Intel Mac | `darwin-x64` | `cue-eye`, `libonnxruntime.dylib` |
| Apple silicon Mac | `darwin-arm64` | `cue-eye`, `libonnxruntime.dylib` |
| Windows 11 x64 | `win32-x64` | `cue-eye.exe`, `onnxruntime.dll` |

Release CI uses `node scripts/stage-eye-contact.js` to build the helpers with Cargo's locked
dependencies and stage the official ONNX Runtime 1.22.0 archives, verified by SHA-256. The Windows
release uses the DirectML distribution and ships the matching DirectML redistributable. Stage both
Mac slices for a universal build. The hook verifies the native slices and that Electron's merged app contains both. ONNX models and their license and source notes are copied from the tracked models folder, including `eye_draw.onnx` (the eye drawing model, which takes both eyes in one call) and `eye_draw_light.onnx` (the lighter one used when drawing runs on the processor). The offline developer command uses local FFmpeg and ffprobe from PATH. Live capture uses the OS frameworks. On Windows the stage can also carry `DirectML.dll` and `onnxruntime_providers_shared.dll` when the chosen ONNX build uses them. Linux packages leave Eye contact unavailable.

The package hook fails on missing required assets for a macOS or Windows package. Real macOS capture permissions, standalone capture executable signing, native camera activation, and delivery into a video meeting need a signed build and OS-level verification. See [cue Camera](CAMERA.md) for setup.
