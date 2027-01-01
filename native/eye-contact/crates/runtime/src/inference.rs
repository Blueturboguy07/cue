use std::{
    error::Error as _,
    ffi::CStr,
    path::{Path, PathBuf},
    sync::OnceLock,
};

use cue_eye_core::{DRAW_H, DRAW_W, DrawnEye};
use ort::{
    environment::GlobalThreadPoolOptions,
    session::Session,
    value::{Tensor, TensorRef},
};

use crate::{
    Result, fail,
    pixels::{Point, RgbFrame, Square, length, midpoint, offset},
};

static INITIALIZED: OnceLock<std::result::Result<(), String>> = OnceLock::new();

/// True once ONNX Runtime is in use by this process.
#[cfg(target_os = "windows")]
pub fn runtime_loaded() -> bool {
    matches!(INITIALIZED.get(), Some(Ok(())))
}

#[cfg(target_os = "windows")]
fn windows_physical_cores() -> Option<usize> {
    use windows::Win32::System::SystemInformation::{
        GetLogicalProcessorInformationEx, RelationProcessorCore,
        SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX,
    };

    let mut len = 0u32;
    // First call queries the required buffer size in bytes.
    let _ = unsafe { GetLogicalProcessorInformationEx(RelationProcessorCore, None, &mut len) };
    if len == 0 {
        return None;
    }
    let mut buf = vec![0u8; len as usize];
    // SAFETY: `buf` is at least `len` bytes long and writable for the call.
    unsafe {
        GetLogicalProcessorInformationEx(
            RelationProcessorCore,
            Some(buf.as_mut_ptr().cast()),
            &mut len,
        )
        .ok()?;
    }
    let mut offset = 0usize;
    let mut cores = 0usize;
    let total = (len as usize).min(buf.len());
    while offset + std::mem::size_of::<SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX>() <= total {
        // SAFETY: `GetLogicalProcessorInformationEx` writes properly aligned records whose
        // `Size` field gives the byte stride to the next record.
        let info = unsafe {
            &*(buf.as_ptr().add(offset) as *const SYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX)
        };
        if info.Size == 0 {
            break;
        }
        cores += 1;
        offset += info.Size as usize;
    }
    (cores > 0).then_some(cores)
}

#[cfg(target_os = "macos")]
fn macos_physical_cores() -> Option<usize> {
    unsafe extern "C" {
        fn sysctlbyname(
            name: *const std::ffi::c_char,
            oldp: *mut std::ffi::c_void,
            oldlenp: *mut usize,
            newp: *const std::ffi::c_void,
            newlen: usize,
        ) -> std::ffi::c_int;
    }
    let mut cores: i32 = 0;
    let mut size = std::mem::size_of::<i32>();
    // SAFETY: `hw.physicalcpu` is a NUL-terminated sysctl name returning a C int.
    let rc = unsafe {
        sysctlbyname(
            c"hw.physicalcpu".as_ptr(),
            (&raw mut cores).cast(),
            &raw mut size,
            std::ptr::null(),
            0,
        )
    };
    (rc == 0 && cores > 0).then_some(cores as usize)
}

fn physical_cores() -> usize {
    static CORES: OnceLock<usize> = OnceLock::new();
    *CORES.get_or_init(|| {
        #[cfg(target_os = "windows")]
        if let Some(cores) = windows_physical_cores() {
            return cores;
        }
        #[cfg(target_os = "macos")]
        if let Some(cores) = macos_physical_cores() {
            return cores;
        }
        std::thread::available_parallelism()
            .map(std::num::NonZeroUsize::get)
            .unwrap_or(4)
    })
}

/// Intra-op thread count for the shared CPU pool: half the physical cores (rounded up), capped at 8.
/// Gives 3 on a 6-core CPU (avoiding SMT and cross-CCX contention) and 8 on a 15-core Mac.
fn draw_threads() -> usize {
    physical_cores().div_ceil(2).clamp(1, 8)
}

/// Few cores: the mesh and the drawing take turns on one small pool whose threads stay awake. With
/// more, staying awake won 1 ms a frame on a 15 core Mac and cost 60 % more processor time.
fn one_awake_pool() -> bool {
    draw_threads() <= 4
}

fn initialize() -> Result<()> {
    INITIALIZED
        .get_or_init(|| {
            #[cfg(target_os = "macos")]
            let default = "libonnxruntime.dylib";
            #[cfg(target_os = "windows")]
            let default = "onnxruntime.dll";
            let named = std::env::var_os("ORT_DYLIB_PATH")
                .filter(|value| !value.is_empty())
                .map_or_else(|| PathBuf::from(default), PathBuf::from);
            // The file beside the program comes before a bare name: Windows ships an old
            // onnxruntime.dll of its own in System32.
            let beside = std::env::current_exe()
                .ok()
                .and_then(|exe| Some(exe.parent()?.join(&named)));
            let path = match beside {
                Some(file) if file.is_file() => file,
                // `ort` would take a folder of that name too, and wait for good on it.
                Some(other) if named.is_relative() && other.exists() => {
                    return Err(format!(
                        "cannot use ONNX Runtime: `{}` is not a file",
                        other.display()
                    ));
                }
                _ => named,
            };
            check_library(&path).map_err(|error| error.to_string())?;
            let thread_pool = GlobalThreadPoolOptions::default()
                .with_intra_threads(draw_threads())
                .and_then(|o| o.with_spin_control(one_awake_pool()))
                .map_err(|error| error.to_string())?;
            ort::init_from(path)
                .map(|builder| {
                    builder
                        .with_telemetry(false)
                        .with_global_thread_pool(thread_pool)
                        .commit();
                })
                .map_err(|error| error.to_string())
        })
        .as_ref()
        .map_err(|reason| fail(reason))
        .copied()
}

/// `ort` waits for good on a library it cannot use, because making its error message calls into the
/// library it is still loading. So the same file is opened and checked here first.
fn check_library(path: &Path) -> Result<()> {
    let unusable = |reason: String| {
        fail(&format!(
            "cannot use ONNX Runtime at `{}` (set ORT_DYLIB_PATH to the library): {reason}",
            path.display()
        ))
    };
    // SAFETY: loading runs the library's initialisers, which `ort` would run next anyway, and
    // `OrtGetApiBase` and `GetVersionString` are the stable entry points of every ONNX Runtime.
    unsafe {
        let library = libloading::Library::new(path).map_err(|e| {
            // The system's own words, when there are some, are the cause of the error.
            unusable(
                e.source()
                    .map_or_else(|| e.to_string(), |why| format!("{e}: {why}")),
            )
        })?;
        let base = library
            .get::<unsafe extern "C" fn() -> *const ort::sys::OrtApiBase>(b"OrtGetApiBase")
            .map_err(|e| unusable(e.to_string()))?();
        if base.is_null() {
            return Err(unusable("it gives no API".into()));
        }
        let version = CStr::from_ptr(((*base).GetVersionString)()).to_string_lossy();
        let minor = version
            .split('.')
            .nth(1)
            .and_then(|v| v.parse::<u32>().ok());
        if minor.is_none_or(|minor| minor < ort::MINOR_VERSION) {
            return Err(unusable(format!(
                "it is version {version}, older than 1.{}",
                ort::MINOR_VERSION
            )));
        }
        // It stays loaded: `ort` opens it again.
        std::mem::forget(library);
    }
    Ok(())
}

fn provider_mode() -> Result<&'static str> {
    match std::env::var("CUE_EYE_PROVIDER").as_deref() {
        Ok("cpu") => Ok("cpu"),
        Ok("accelerated") => Ok("accelerated"),
        Ok("auto") | Err(_) => Ok("auto"),
        Ok(_) => Err(fail("CUE_EYE_PROVIDER must be auto, cpu, or accelerated")),
    }
}

struct FallbackSession {
    session: Session,
    /// Set while an accelerated session runs in `auto` mode: model path and CPU thread count
    /// for taking over on the processor after a mid-session failure.
    spare: Option<(PathBuf, usize)>,
}

impl FallbackSession {
    fn open(path: &Path) -> Result<Self> {
        let threads = match path.file_stem().and_then(|stem| stem.to_str()) {
            Some("face_landmarks_detector") => 3,
            // Detector and eye_warp run alongside mesh or draw: 1 thread avoids competing for cores.
            Some("face_detector") | Some("eye_warp") => 1,
            _ => 3,
        };
        let (session, accelerated) = session_with(path, threads)?;
        let spare =
            (accelerated && provider_mode()? == "auto").then(|| (path.to_path_buf(), threads));
        Ok(Self { session, spare })
    }

    fn cpu(path: &Path, threads: usize) -> Result<Self> {
        Ok(Self {
            session: cpu_session(path, threads)?,
            spare: None,
        })
    }

    fn run<T>(&mut self, mut f: impl FnMut(&mut Session, bool) -> Result<T>) -> Result<T> {
        let first = f(&mut self.session, self.spare.is_some());
        if first.is_ok() || self.spare.is_none() {
            return first;
        }
        let err = first.err().unwrap();
        let Some((path, threads)) = self.spare.take() else {
            return Err(err);
        };
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("model");
        eprintln!("cue-eye: running {name} on the processor from here: {err}");
        self.session = cpu_session(&path, threads)?;
        f(&mut self.session, false)
    }
}

/// Returns the opened session and whether it is running on an accelerator.
/// `threads` is what a session on the CPU uses.
fn session_with(path: &Path, threads: usize) -> Result<(Session, bool)> {
    // Before anything of `ort`: it would load the library by itself, and with its telemetry on.
    initialize()?;
    let mode = provider_mode()?;
    if mode == "cpu" || (cfg!(target_os = "macos") && mode == "auto") {
        return Ok((cpu_session(path, threads)?, false));
    }
    #[cfg(target_os = "macos")]
    let provider = ort::ep::CoreML::default();
    #[cfg(target_os = "windows")]
    let provider = ort::ep::DirectML::default();

    accelerated_session(path, provider, mode == "auto", threads)
}

fn accelerated_session(
    path: &Path,
    provider: impl ort::ep::ExecutionProvider + Into<ort::ep::ExecutionProviderDispatch>,
    fallback: bool,
    threads: usize,
) -> Result<(Session, bool)> {
    // Check before registering. A runtime without this EP may lack its native API.
    if !provider.supported_by_platform() || !provider.is_available()? {
        return if fallback {
            Ok((cpu_session(path, threads)?, false))
        } else {
            Err(fail(
                "the requested accelerator is unavailable in this ONNX Runtime",
            ))
        };
    }
    let accelerated = Session::builder()?
        .with_independent_thread_pool()
        .map_err(ort::Error::<()>::from)?
        .with_intra_threads(2)
        .map_err(ort::Error::<()>::from)?
        .with_memory_pattern(false)
        .map_err(ort::Error::<()>::from)?
        .with_execution_providers([provider.into().error_on_failure()]);
    let accelerated = accelerated
        .map_err(ort::Error::<()>::from)
        .and_then(|mut builder| builder.commit_from_file(path));
    match accelerated {
        Ok(session) => Ok((session, true)),
        Err(_) if fallback => Ok((cpu_session(path, threads)?, false)),
        Err(error) => Err(error.into()),
    }
}

fn cpu_session(path: &Path, threads: usize) -> Result<Session> {
    let stem = path.file_stem().and_then(|stem| stem.to_str());
    let is_mesh = stem == Some("face_landmarks_detector");
    let is_draw = matches!(stem, Some("eye_draw") | Some("eye_draw_light"));
    if is_draw || (is_mesh && one_awake_pool()) {
        return Ok(Session::builder()?.commit_from_file(path)?);
    }
    Ok(Session::builder()?
        .with_independent_thread_pool()
        .map_err(ort::Error::<()>::from)?
        .with_intra_threads(threads)
        .map_err(ort::Error::<()>::from)?
        // Idle threads that spin take cores from the other models of the same frame. The face mesh
        // runs alone, at the start of a frame, and gains from having its threads awake.
        .with_config_entry(
            "session.intra_op.allow_spinning",
            if is_mesh { "1" } else { "0" },
        )
        .map_err(ort::Error::<()>::from)?
        .commit_from_file(path)?)
}

pub struct Face {
    pub points: [[f32; 3]; 478],
}

impl Face {
    fn follow_crop(&self) -> Option<Square> {
        let mut min = [f32::INFINITY; 2];
        let mut max = [f32::NEG_INFINITY; 2];
        for point in &self.points[..468] {
            for axis in 0..2 {
                min[axis] = min[axis].min(point[axis]);
                max[axis] = max[axis].max(point[axis]);
            }
        }
        let side = (max[0] - min[0]).max(max[1] - min[1]) * 1.5;
        let corners = [
            self.points[263][0] - self.points[33][0],
            self.points[263][1] - self.points[33][1],
        ];
        (side >= 12.0 && side.is_finite()).then_some(Square {
            center: midpoint(min, max),
            side,
            angle: corners[1].atan2(corners[0]),
        })
    }
}

#[derive(Clone, Copy)]
struct Anchor {
    x: f32,
    y: f32,
}

fn anchors() -> Vec<Anchor> {
    let mut anchors = Vec::with_capacity(896);
    // MediaPipe short-range preset groups three equal-stride layers together.
    for (grid, repeats) in [(16, 2), (8, 6)] {
        for y in 0..grid {
            for x in 0..grid {
                let anchor = Anchor {
                    x: (x as f32 + 0.5) * 128.0 / grid as f32,
                    y: (y as f32 + 0.5) * 128.0 / grid as f32,
                };
                anchors.extend(std::iter::repeat_n(anchor, repeats));
            }
        }
    }
    anchors
}

struct DetectState {
    session: FallbackSession,
    anchors: Vec<Anchor>,
    buf: Vec<f32>,
}

impl DetectState {
    fn run(&mut self, frame: &RgbFrame) -> Result<Option<Square>> {
        let input = Square {
            center: [frame.width as f32 * 0.5, frame.height as f32 * 0.5],
            side: frame.width.max(frame.height) as f32,
            angle: 0.0,
        };
        input.fill_tensor(frame, 128, 2.0, -1.0, &mut self.buf);
        let buf = self.buf.as_slice();
        let anchors = self.anchors.as_slice();
        self.session.run(|session, can_fallback| {
            let outputs = session.run(ort::inputs![TensorRef::from_array_view((
                [1, 128, 128, 3],
                buf
            ))?])?;
            let scores = outputs
                .get("classificators")
                .ok_or_else(|| fail("face detector is missing scores"))?;
            let boxes = outputs
                .get("regressors")
                .ok_or_else(|| fail("face detector is missing boxes"))?;
            let (_, scores) = scores.try_extract_tensor::<f32>()?;
            let (_, boxes) = boxes.try_extract_tensor::<f32>()?;
            if scores.len() != 896 || boxes.len() != 14_336 {
                return Err(fail("unexpected face detector output shape"));
            }
            if can_fallback
                && (scores.iter().any(|v| !v.is_finite()) || boxes.iter().any(|v| !v.is_finite()))
            {
                return Err(fail("face detector output is not finite"));
            }
            let Some((best, _)) = scores
                .iter()
                .copied()
                .enumerate()
                .filter(|(_, score)| score.is_finite() && *score >= 0.0)
                .max_by(|(_, a), (_, b)| a.total_cmp(b))
            else {
                return Ok(None);
            };
            let box_center = |i: usize| {
                let anchor = anchors[i];
                let b = &boxes[i * 16..][..16];
                [b[0] + anchor.x, b[1] + anchor.y]
            };
            let b = &boxes[best * 16..][..16];
            let center = input.project(box_center(best), 128.0);
            let box_side = b[2].max(b[3]);
            // Use a lower threshold for an independent second face so ambiguity suppresses the effect.
            if scores.iter().copied().enumerate().any(|(i, score)| {
                let candidate = &boxes[i * 16..][..16];
                let other_side = candidate[2].max(candidate[3]);
                score > -0.5
                    && other_side > 8.0
                    && length(offset(box_center(i), box_center(best)))
                        > 0.72 * box_side.max(other_side)
            }) {
                return Ok(None);
            }
            let side = box_side * input.side / 128.0 * 1.5;
            let angle = (b[7] - b[5]).atan2(b[6] - b[4]);
            if !center.into_iter().all(f32::is_finite)
                || !angle.is_finite()
                || !side.is_finite()
                || side < 12.0
                || side > input.side * 2.0
            {
                return Ok(None);
            }
            Ok(Some(Square {
                center,
                side,
                angle,
            }))
        })
    }
}

struct MeshState {
    session: FallbackSession,
    buf: Vec<f32>,
}

impl MeshState {
    fn run(&mut self, frame: &RgbFrame, crop: &Square) -> Result<Option<Face>> {
        crop.fill_tensor(frame, 256, 1.0, 0.0, &mut self.buf);
        let buf = self.buf.as_slice();
        self.session.run(|session, can_fallback| {
            let outputs = session.run(ort::inputs![TensorRef::from_array_view((
                [1, 256, 256, 3],
                buf
            ))?])?;
            let landmarks = outputs
                .get("Identity")
                .ok_or_else(|| fail("face mesh is missing landmarks"))?;
            let (_, landmarks) = landmarks.try_extract_tensor::<f32>()?;
            if landmarks.len() != 478 * 3 {
                return Err(fail("unexpected face mesh landmark shape"));
            }
            let (_, presence) = outputs
                .get("presence")
                .ok_or_else(|| fail("face mesh is missing presence output"))?
                .try_extract_tensor::<f32>()?;
            if can_fallback
                && (!presence.first().is_some_and(|score| score.is_finite())
                    || landmarks.iter().any(|v| !v.is_finite()))
            {
                return Err(fail("face mesh output is not finite"));
            }
            if !presence
                .first()
                .is_some_and(|score| score.is_finite() && *score >= 0.0)
                || landmarks.iter().any(|v| !v.is_finite())
            {
                return Ok(None);
            }
            let points = std::array::from_fn(|i| {
                let [x, y, z] = [landmarks[3 * i], landmarks[3 * i + 1], landmarks[3 * i + 2]];
                let [px, py] = crop.project([x, y], 256.0);
                [px, py, z * crop.side / 256.0]
            });
            Ok(Some(Face { points }))
        })
    }
}

pub struct Tracker {
    detector: DetectState,
    mesh: MeshState,
    follow: Option<(Square, u64, u64)>,
}

impl Tracker {
    pub fn new(models: &Path) -> Result<Self> {
        initialize()?;
        let detector = FallbackSession::open(&models.join("face_detector.onnx"))?;
        let mesh_path = models.join("face_landmarks_detector.onnx");
        // On this small graph, CPU avoids CoreML's per-frame partition and transfer overhead.
        let mesh = if cfg!(target_os = "macos") {
            FallbackSession::cpu(&mesh_path, 3)?
        } else {
            FallbackSession::open(&mesh_path)?
        };
        Ok(Self {
            detector: DetectState {
                session: detector,
                anchors: anchors(),
                buf: vec![0.0; 128 * 128 * 3],
            },
            mesh: MeshState {
                session: mesh,
                buf: vec![0.0; 256 * 256 * 3],
            },
            follow: None,
        })
    }

    pub fn track(&mut self, frame: &RgbFrame, t_ms: u64) -> Result<Option<Face>> {
        let previous = self
            .follow
            .take()
            .filter(|(_, _, last)| t_ms.saturating_sub(*last) <= 80);
        // The mesh reads the current frame. Periodic detection checks for entrants outside its crop.
        if let Some((prior, checked, _)) = previous {
            if t_ms.saturating_sub(checked) < 200 {
                if let Some(face) = self.mesh.run(frame, &prior)?
                    && let Some(next) = face.follow_crop()
                    && length(offset(next.center, prior.center)) < prior.side * 0.22
                    && (0.72..=1.38).contains(&(next.side / prior.side))
                {
                    self.follow = Some((next, checked, t_ms));
                    return Ok(Some(face));
                }
            } else if physical_cores() >= 4 {
                // Run the periodic detector alongside the mesh on the previous crop so its cost
                // hides behind the mesh in the common single-face case, with identical outputs.
                let (detected, prior_face) = std::thread::scope(|scope| {
                    let det = scope.spawn(|| self.detector.run(frame));
                    let mesh = self.mesh.run(frame, &prior);
                    let det = det
                        .join()
                        .unwrap_or_else(|_| Err(fail("face detector thread panicked")));
                    (det, mesh)
                });
                let Some(detected) = detected? else {
                    return Ok(None);
                };
                let face = if length(offset(prior.center, detected.center)) < detected.side * 0.16
                    && (0.72..=1.38).contains(&(prior.side / detected.side))
                {
                    match prior_face? {
                        Some(face) => Some(face),
                        None if prior.center != detected.center
                            || prior.side != detected.side
                            || prior.angle != detected.angle =>
                        {
                            self.mesh.run(frame, &detected)?
                        }
                        None => None,
                    }
                } else {
                    self.mesh.run(frame, &detected)?
                };
                if let Some(next) = face.as_ref().and_then(Face::follow_crop) {
                    self.follow = Some((next, t_ms, t_ms));
                }
                return Ok(face);
            }
        }
        let Some(detected) = self.detector.run(frame)? else {
            return Ok(None);
        };
        let crop = match previous {
            Some((prior, _, _))
                if length(offset(prior.center, detected.center)) < detected.side * 0.16
                    && (0.72..=1.38).contains(&(prior.side / detected.side)) =>
            {
                prior
            }
            _ => detected,
        };
        let face = match self.mesh.run(frame, &crop)? {
            Some(face) => Some(face),
            None if crop.center != detected.center
                || crop.side != detected.side
                || crop.angle != detected.angle =>
            {
                self.mesh.run(frame, &detected)?
            }
            None => None,
        };
        if let Some(next) = face.as_ref().and_then(Face::follow_crop) {
            self.follow = Some((next, t_ms, t_ms));
        }
        Ok(face)
    }
}

pub const MODEL_W: usize = 96;
pub const MODEL_H: usize = 48;
pub const MODEL_AREA: usize = MODEL_W * MODEL_H;

pub struct EyeModel {
    session: FallbackSession,
    head_pose: bool,
}

pub struct Prediction {
    pub flow: Vec<f32>,
    pub gain: Vec<f32>,
    pub gaze: [Point; 2],
}

impl EyeModel {
    pub fn new(models: &Path) -> Result<Option<Self>> {
        let path = models.join("eye_warp.onnx");
        if !path.try_exists()? {
            return Ok(None);
        }
        if path.metadata()?.len() >= 4_000_000 {
            return Err(fail("eye_warp.onnx must be under 4 MB"));
        }
        let session = FallbackSession::open(&path)?;
        let inputs: Vec<_> = session.session.inputs().iter().map(|i| i.name()).collect();
        let head_pose = inputs.contains(&"head_pose");
        if !inputs.contains(&"eye")
            || inputs.len() != 1 + usize::from(head_pose)
            || ["flow", "gain", "gaze"]
                .iter()
                .any(|name| !session.session.outputs().iter().any(|o| o.name() == *name))
        {
            return Err(fail("eye_warp.onnx must expose eye, flow, gain and gaze"));
        }
        Ok(Some(Self { session, head_pose }))
    }

    pub fn predict(&mut self, values: Vec<f32>, head: [Point; 2]) -> Result<Prediction> {
        let head_pose = self.head_pose;
        let head = [head[0][0], head[0][1], head[1][0], head[1][1]];
        self.session.run(|session, _| {
            let eye = TensorRef::from_array_view(([2, 3, MODEL_H, MODEL_W], values.as_slice()))?;
            let outputs = if head_pose {
                let head = TensorRef::from_array_view(([2, 2], head.as_slice()))?;
                session.run(ort::inputs!["eye" => eye, "head_pose" => head])?
            } else {
                session.run(ort::inputs!["eye" => eye])?
            };
            let (f, flow) = outputs["flow"].try_extract_tensor::<f32>()?;
            let (m, gain) = outputs["gain"].try_extract_tensor::<f32>()?;
            let (g, gaze) = outputs["gaze"].try_extract_tensor::<f32>()?;
            if **f != [2, 2, MODEL_H as i64, MODEL_W as i64]
                || **m != [2, 1, MODEL_H as i64, MODEL_W as i64]
                || **g != [2, 2]
                || flow.iter().chain(gain).chain(gaze).any(|v| !v.is_finite())
            {
                return Err(fail("invalid eye_warp.onnx output"));
            }
            Ok(Prediction {
                flow: flow.to_vec(),
                gain: gain.to_vec(),
                gaze: [[gaze[0], gaze[1]], [gaze[2], gaze[3]]],
            })
        })
    }
}

/// The model that draws the eye. It takes the place of the warp when its file is in the models folder.
/// The two eyes of a face go through it in one call (N = 2), because the network mixes them.
/// EC-40 says which of the two files draws.
pub struct DrawModel {
    session: Session,
    /// The file that draws, and what runs it.
    pub file: &'static str,
    pub provider: &'static str,
    /// Set while the accelerator draws in `auto` mode: the models folder, for the processor to take over from.
    spare: Option<PathBuf>,
}

const DRAW: &str = "eye_draw.onnx";
const LIGHT_DRAW: &str = "eye_draw_light.onnx";

impl DrawModel {
    pub fn new(models: &Path) -> Result<Option<Self>> {
        initialize()?;
        let mode = provider_mode()?;
        let path = models.join(DRAW);
        if mode == "accelerated" {
            if !path.try_exists()? {
                if models.join(LIGHT_DRAW).try_exists()? {
                    return Err(fail("CUE_EYE_PROVIDER=accelerated requires eye_draw.onnx"));
                }
                return Ok(None);
            }
            let model = Self::on_graphics(models)?;
            model.announce();
            return Ok(Some(model));
        }
        let mut graphics = None;
        // The graphics chip first, so that the processor's model is loaded only if it draws.
        if mode != "cpu" && path.try_exists()? {
            match Self::on_graphics(models) {
                Ok(model) => graphics = Some(model),
                Err(error) => {
                    eprintln!("cue-eye: drawing on the processor: {error}");
                }
            }
        }
        let model = match graphics {
            Some(model) => Some(model),
            None => Self::on_processor(models)?,
        };
        if let Some(model) = &model {
            model.announce();
        }
        Ok(model)
    }

    fn announce(&self) {
        eprintln!("cue-eye: drawing with {} on {}", self.file, self.provider);
    }

    #[cfg(target_os = "macos")]
    fn on_graphics(models: &Path) -> Result<Self> {
        let path = models.join(DRAW);
        // Loaded only to be asked for the names of the batch axes, and dropped again.
        let batch = coreml::batch_names(&cpu_session(&path, 1)?);
        let mut session = coreml::session(&path, &batch)?;
        check_drawing_model(&mut session, DRAW)?;
        // Asked for by name: no processor behind it.
        let spare = (provider_mode()? == "auto").then(|| models.to_path_buf());
        Ok(Self {
            session,
            file: DRAW,
            provider: "coreml",
            spare,
        })
    }

    #[cfg(target_os = "windows")]
    fn on_graphics(models: &Path) -> Result<Self> {
        let (mut session, _) = accelerated_session(
            &models.join(DRAW),
            ort::ep::DirectML::default(),
            false,
            draw_threads(),
        )?;
        check_drawing_model(&mut session, DRAW)?;
        // Asked for by name: no processor behind it.
        let spare = (provider_mode()? == "auto").then(|| models.to_path_buf());
        Ok(Self {
            session,
            file: DRAW,
            provider: "directml",
            spare,
        })
    }

    /// The light model if it is there and loads, else eye_draw.onnx. `None` if neither can be had
    /// and there is no eye_draw.onnx to complain about.
    fn on_processor(models: &Path) -> Result<Option<Self>> {
        let light = models.join(LIGHT_DRAW);
        let why = match light.try_exists() {
            Ok(true) => match processor_session(&light, LIGHT_DRAW) {
                Ok(session) => return Ok(Some(Self::processor(session, LIGHT_DRAW))),
                Err(error) => error.to_string(),
            },
            Ok(false) => "it is not there".into(),
            Err(error) => error.to_string(),
        };
        let path = models.join(DRAW);
        if !path.try_exists()? {
            return Ok(None);
        }
        let session = processor_session(&path, DRAW)?;
        eprintln!("cue-eye: not using {LIGHT_DRAW}: {why}");
        Ok(Some(Self::processor(session, DRAW)))
    }

    fn processor(session: Session, file: &'static str) -> Self {
        Self {
            session,
            file,
            provider: "cpu",
            spare: None,
        }
    }

    pub fn predict(
        &mut self,
        inputs: [&[f32]; 2],
        head: [[f32; 2]; 2],
        strength: f32,
    ) -> Result<[DrawnEye; 2]> {
        let drawn = draw_both(&mut self.session, inputs, head, strength);
        if self.spare.is_none() || drawn.as_ref().is_ok_and(all_finite) {
            return drawn;
        }
        // The accelerator could not draw this frame: the processor draws it and all the ones after it.
        let Some(models) = self.spare.take() else {
            return drawn;
        };
        let why = drawn.err().map_or_else(
            || "its answer is not finite".into(),
            |error| error.to_string(),
        );
        eprintln!("cue-eye: drawing on the processor from here: {why}");
        *self = Self::on_processor(&models)?.ok_or_else(|| fail("no drawing model is left"))?;
        self.announce();
        draw_both(&mut self.session, inputs, head, strength)
    }
}

fn processor_session(path: &Path, file: &str) -> Result<Session> {
    let mut session = cpu_session(path, draw_threads())?;
    check_drawing_model(&mut session, file)?;
    Ok(session)
}

/// A model that cannot draw, or cannot take both eyes, must fail here, not on every frame.
fn check_drawing_model(session: &mut Session, file: &str) -> Result<()> {
    let inputs: Vec<_> = session.inputs().iter().map(|i| i.name()).collect();
    if inputs.len() != 3
        || ["eye_rgb", "head_pose", "strength"]
            .iter()
            .any(|name| !inputs.contains(name))
        || ["out_rgb", "edit_mask"]
            .iter()
            .any(|name| !session.outputs().iter().any(|o| o.name() == *name))
    {
        return Err(fail(&format!(
            "{file} must take eye_rgb, head_pose and strength and give out_rgb and edit_mask"
        )));
    }
    try_blank(session).map_err(|error| {
        fail(&format!(
            "{file} must take both eyes in one call (N = 2): {error}"
        ))
    })
}

fn all_finite(drawn: &[DrawnEye; 2]) -> bool {
    drawn
        .iter()
        .flat_map(|eye| eye.rgb.iter().chain(&eye.mask))
        .all(|value| value.is_finite())
}

/// One run on two black eyes, to learn at load whether a session can draw.
fn try_blank(session: &mut Session) -> Result<()> {
    let blank = vec![0.0; 3 * DRAW_H * DRAW_W];
    let drawn = draw_both(session, [&blank, &blank], [[0.0; 2]; 2], 0.0)?;
    if !all_finite(&drawn) {
        return Err(fail("its answer is not finite"));
    }
    Ok(())
}

/// The drawing model on CoreML. `auto` keeps the face models on the processor: they are small, and
/// the mesh loses more to the transfers than it gains.
#[cfg(target_os = "macos")]
mod coreml {
    use std::path::Path;

    use ort::{
        ep::coreml::{ComputeUnits, CoreML, ModelFormat},
        session::Session,
        value::ValueType,
    };

    use crate::{Result, coreml_cache::Cache};

    /// The names of the batch axes. CoreML wants fixed shapes, and both eyes are always given.
    pub fn batch_names(session: &Session) -> Vec<String> {
        session
            .inputs()
            .iter()
            .filter_map(|input| match input.dtype() {
                ValueType::Tensor {
                    dimension_symbols, ..
                } => dimension_symbols.first().filter(|name| !name.is_empty()),
                _ => None,
            })
            .cloned()
            .collect()
    }

    /// With the kept compiled model when that is known good, else a fresh one, else none (EC-41).
    pub fn session(model: &Path, batch: &[String]) -> Result<Session> {
        match Cache::open(model, ort::info()) {
            Ok(Some(cache)) => {
                // Twice: what is kept may pass for good and still not load.
                for _ in 0..2 {
                    let folder = match cache.begin() {
                        Ok(folder) => folder,
                        Err(error) => {
                            without_cache(&error);
                            break;
                        }
                    };
                    match load(model, batch, Some(&folder)) {
                        Ok(session) => {
                            if let Err(error) = cache.good() {
                                eprintln!("cue-eye: CoreML cache not kept: {error}");
                            }
                            return Ok(session);
                        }
                        Err(error) => without_cache(&error),
                    }
                    if cache.discard().is_err() {
                        break;
                    }
                }
                load(model, batch, None)
            }
            Ok(None) => load(model, batch, None),
            Err(error) => {
                without_cache(&error);
                load(model, batch, None)
            }
        }
    }

    fn without_cache(why: &dyn std::fmt::Display) {
        eprintln!("cue-eye: CoreML cache not used: {why}");
    }

    fn load(model: &Path, batch: &[String], cache: Option<&Path>) -> Result<Session> {
        let mut provider = CoreML::default()
            .with_model_format(ModelFormat::MLProgram)
            .with_compute_units(ComputeUnits::All)
            .with_static_input_shapes(true);
        if let Some(folder) = cache {
            provider = provider.with_model_cache_dir(folder.display());
        }
        let mut builder = Session::builder()?
            .with_independent_thread_pool()
            .map_err(ort::Error::<()>::from)?
            .with_intra_threads(3)
            .map_err(ort::Error::<()>::from)?
            .with_config_entry("session.intra_op.allow_spinning", "0")
            .map_err(ort::Error::<()>::from)?
            .with_execution_providers([provider.build().error_on_failure()])
            .map_err(ort::Error::<()>::from)?;
        for name in batch {
            builder = builder
                .with_dimension_override(name, 2)
                .map_err(ort::Error::<()>::from)?;
        }
        let mut session = builder.commit_from_file(model)?;
        super::try_blank(&mut session)?;
        Ok(session)
    }
}

fn draw_both(
    session: &mut Session,
    inputs: [&[f32]; 2],
    head: [[f32; 2]; 2],
    strength: f32,
) -> Result<[DrawnEye; 2]> {
    let head = [head[0][0], head[0][1], head[1][0], head[1][1]];
    let strength = [strength; 2];
    let outputs = session.run(ort::inputs![
        "eye_rgb" => Tensor::from_array(([2, 3, DRAW_H, DRAW_W], inputs.concat()))?,
        "head_pose" => TensorRef::from_array_view(([2, 2], head.as_slice()))?,
        "strength" => TensorRef::from_array_view(([2, 1], strength.as_slice()))?,
    ])?;
    let (c, rgb) = outputs["out_rgb"].try_extract_tensor::<f32>()?;
    let (m, mask) = outputs["edit_mask"].try_extract_tensor::<f32>()?;
    if **c != [2, 3, DRAW_H as i64, DRAW_W as i64] || **m != [2, 1, DRAW_H as i64, DRAW_W as i64] {
        return Err(fail("unexpected eye_draw.onnx output shape"));
    }
    let (first_rgb, second_rgb) = rgb.split_at(rgb.len() / 2);
    let (first_mask, second_mask) = mask.split_at(mask.len() / 2);
    Ok(
        [(first_rgb, first_mask), (second_rgb, second_mask)].map(|(rgb, mask)| DrawnEye {
            rgb: rgb.to_vec(),
            mask: mask.to_vec(),
        }),
    )
}
