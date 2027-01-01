# Eye contact for cue: plan and contracts

Goal: when a cue user reads text on screen during a video call, their eyes look toward the camera. It runs
locally on any recent Mac (macOS 13+, Apple silicon first) and Windows 11 PC, with no NVIDIA requirement.

## Scope
- In: natural-looking correction, smooth fade to the user's real eyes, lighting and glare advice, context from cue's
  own transcript channels, a "cue Camera" that Zoom, Meet and Teams can select.
- Out: Windows 10, Linux, more than one face, tuning against or testing against deepfake or interview-integrity
  detectors, and simulated lag, freezes or stutter. When unsure, the output is the untouched camera frame.
- The feature is off by default. The UI calls it what it is: "Eye contact (AI video effect)".

## Pipeline (Rust helper process `cue-eye`, separate from Electron)
camera -> face landmarks (MediaPipe FaceLandmarker networks converted to ONNX, Apache-2.0) -> smoothing
-> quality gate -> strength policy -> eye crop -> warp -> feathered blend -> frame sink (preview or virtual camera).
A crash or stall in the helper never affects cue's window or transcription.

Crate layout: `native/eye-contact/`
- `crates/core`: pure logic and pixel work. No camera, OS, model or network dependency. Everything in INVARIANTS.md
  that is not about IO lives here.
- `crates/runtime`: ONNX Runtime through `ort` (CoreML on Mac, DirectML on Windows, CPU fallback), camera capture,
  frame sinks, JSON protocol, binary `cue-eye`.
- `mac/`: CoreMediaIO camera extension (Swift). `win/`: Media Foundation virtual camera source (Rust `windows` crate).
- `ui/` is not used: cue's Electron UI lives in cue's normal folders.

## Core public API (Rust, crate name `cue_eye_core`)
```rust
pub enum Context { Idle, Listening, Asked, Speaking }
#[derive(Clone, Copy)] pub struct Observation {      // one analysed frame
  pub t_ms: u64, pub face: bool,
  pub gaze_deg: [f32; 2],  // yaw, pitch relative to the camera; [0,0] looks into the lens
  pub head_deg: [f32; 3],  // yaw, pitch, roll
  pub openness: [f32; 2],  // left, right; 0 closed, 1 normally open
  pub quality: f32,        // 0..1 from the quality gate
}
#[derive(Clone, Copy)] pub struct Decision { pub strength: f32, pub eye: [f32; 2] } // eye[i] = strength * c(openness[i])
pub fn target_strength(o: &Observation, ctx: Context) -> f32;
pub struct Policy; impl Policy {
  pub fn new() -> Self;
  pub fn set_enabled(&mut self, on: bool);           // default false
  pub fn set_max_strength(&mut self, v: f32);        // clamped to 0..1, default 1
  pub fn set_context(&mut self, ctx: Context, t_ms: u64);
  pub fn context_at(&self, t_ms: u64) -> Context;
  pub fn step(&mut self, o: &Observation) -> Decision;
}
pub struct Image<'a> { pub width: usize, pub height: usize, pub rgba: &'a mut [u8] } // tightly packed RGBA8
pub struct EyeRoi { pub x: usize, pub y: usize, pub w: usize, pub h: usize, pub iris_diameter_px: f32 }
pub struct Flow<'a> { pub w: usize, pub h: usize, pub dx_dy: &'a [f32], pub gain: &'a [f32] } // pixels in ROI space
pub fn limit_flow(dx: f32, dy: f32, iris_diameter_px: f32) -> (f32, f32);
pub fn apply_warp(img: &mut Image, roi: &EyeRoi, flow: &Flow, strength: f32) -> Result<(), WarpError>;
pub fn geometric_flow(roi: &EyeRoi, iris_center: [f32; 2], iris_target: [f32; 2], lid_mask: &[f32]) -> Vec<f32>;
pub fn distance_mm(iris_diameter_px: f32, focal_px: f32) -> Option<f32>; // iris is 11.7 mm wide
pub enum Advice { Ok, TooDark, Backlit, GlassesGlare, TooFar, FaceTurned, NoFace }
pub struct AdviceTracker; // debounces per-frame advice, see EC-11
impl AdviceTracker { pub fn new() -> Self; pub fn step(&mut self, t_ms: u64, raw: Advice) -> Advice; }
pub struct Latest<T>; // one-slot mailbox, see EC-8
impl<T> Latest<T> { pub fn new() -> Self; pub fn put(&self, v: T) -> bool /* replaced an older one */; pub fn take(&self) -> Option<T>; }
```

## Model contract: `eye_warp.onnx` (opset 17, fixed names)
- in `eye`: float32 [N,3,48,96], RGB 0..1. Crop is 2:1, centred between the eye corners, width 1.8 x corner distance,
  roll removed. The subject's right eye is mirrored so every input is a left eye.
- out `flow`: float32 [N,2,48,96], backward sampling offset (dx, dy) in crop pixels, for gaze into the lens.
- out `gain`: float32 [N,1,48,96], brightness multiplier 0.5..1.5.
- out `gaze`: float32 [N,2], estimated yaw and pitch in degrees relative to the camera.
Limits: under 1M parameters, under 4 MB, under 4 ms for both eyes on an Apple M4 CPU or a 6-core desktop CPU.
Without the file the runtime uses `geometric_flow` with gaze estimated from iris position and head pose.

## Process protocol (newline JSON; stdin commands, stdout events; stderr logs with no image data)
in:  {"cmd":"list_cameras"} {"cmd":"start","camera":"id","width":1280,"height":720,"fps":30,"sink":"preview|virtual"}
     {"cmd":"stop"} {"cmd":"set","enabled":true} {"cmd":"context","state":"idle|listening|asked|speaking"}
out: {"ev":"cameras","items":[{"id","name"}]}
     {"ev":"status","fps","latency_ms","strength","advice","gaze":[yaw,pitch],"distance_mm","context"} about twice a second
     {"ev":"error","code","message"}

## Context from cue
`them` starts speaking -> listening. A `them` utterance that is a question -> asked. `you` starts speaking -> speaking.
Silence -> idle after 10 s. Asked and speaking keep eye contact over the widest range, because the user reads the
answer while talking. cue resends the current state every 2 s while it lasts, so a long answer never goes stale.
Listening and idle let more real glances through.
Glances are always the user's own eye movement. Nothing invents one.

## Where to look
The reading area sits directly under the camera, narrow, so correction stays small. From distance d (iris size) and the
offset p of the text from the lens, angle = atan(p/d). cue offers "Move cue under the camera" and suggests a narrower
answer area when the angle passes 12 degrees. The user keeps the last word on position and size.

## Training without recruiting people
1. Faces: SFHQ-T2I (MIT), only the FLUX.1-schnell part (Apache-2.0 generator, 58,034 images). Other generators in the
   set stay out until their output terms are cleared.
2. Same face, different gaze: LivePortrait eye retargeting (MIT) offline on the PC. Its InsightFace detector is
   non-commercial, so MediaPipe replaces it. Pairs are (gaze away, gaze into the lens).
3. Extra pairs: our own rendered eyeballs, used for exact gaze labels. UnityEyes 2 only after its asset terms are clear.
4. Augmentation: glasses frames, lens glare, coloured irises (contacts), darkness, warm and blue light, noise, blur,
   webcam compression, half-closed lids.
5. The first model (`eye_warp.onnx`) used made-up faces only. What each shipped model was trained on is in
   `native/eye-contact/models/SOURCES.md`.
6. Split by face identity. Report by skin tone, eye shape, glasses and light, not one average.

## Order
Mac preview -> model -> cue UI and context -> Mac camera -> Windows 11 camera -> calls with a few people.

## Quality loop
Run the build on fixed clips -> measure -> a vision model lists visible faults -> fix the worst one -> run again.
- Clips: reading while talking, a question then an answer, blinks, glasses, lens glare, coloured irises, dark and backlit
  rooms, head turns, a hand over the face. Each has a real reference of the same person looking into the lens where one exists.
- Measured: gaze error in degrees, eyelid movement against the input, frame-to-frame shimmer of the warp, colour step at
  the blend edge, change on frames that already look into the lens, p95 latency, dropped frames.
- Vision review: a reviewer that did not build it gets the before and after frames and names faults by frame and place
  (doubled iris, bent lid, seam, wrong catchlight, eyes that disagree). Unaltered clips are mixed in to catch false alarms.
  It is not asked for a "real or fake" verdict, and no detector score is an input to training, tuning or release.
- A fix counts only if the worst fault improves and nothing else gets worse. A separate set of clips stays out of the loop
  and is run only before a release, so the loop cannot overfit.
- Stop when a full round finds no visible fault and all measures hold, then try real calls.
