use std::{
    io::{BufRead, Write},
    path::Path,
    sync::{
        Arc, Mutex,
        mpsc::{self, Sender},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use cue_camera_sink::{Error as SinkError, Viewer, host_time_ns};
use cue_eye_core::{Advice, Context, Latest, LensRest, SetupState};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    Result,
    capture::{self, Capture, Frame, NativeSource},
    engine::{Bench, Engine, Outcome},
    live_sink::{OutputSink, virtual_reason},
    video::Format,
};

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum Command {
    ListCameras,
    Start {
        camera: String,
        width: usize,
        height: usize,
        fps: f64,
        sink: Sink,
    },
    Stop,
    Set {
        enabled: bool,
    },
    Context {
        state: State,
    },
    /// Restores what an earlier `learn_lens` reported. Without `offset` it goes back to no adjustment.
    SetLens {
        #[serde(default)]
        offset: [[f32; 2]; 2],
        #[serde(default)]
        gaze: [f32; 2],
    },
    /// Learns from the next three seconds, while the person looks into the lens.
    LearnLens,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Sink {
    Preview,
    Virtual,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Idle,
    Listening,
    Asked,
    Speaking,
}

impl From<State> for Context {
    fn from(state: State) -> Self {
        match state {
            State::Idle => Self::Idle,
            State::Listening => Self::Listening,
            State::Asked => Self::Asked,
            State::Speaking => Self::Speaking,
        }
    }
}

#[derive(Clone, Copy)]
struct Settings {
    enabled: bool,
    toggle: u64,
    context: Context,
    since: u64,
    lens: LensRest,
    learn: u64,
}

struct Output {
    frame: Frame,
    stats: Outcome,
}

const VIEWER_INTERVAL: Duration = Duration::from_millis(200);
const WAITING_HEARTBEAT: Duration = Duration::from_secs(1);

struct Session {
    sink: OutputSink,
    live: Option<Live>,
    camera: String,
    format: Format,
    viewer: Option<Viewer>,
    next_probe: Instant,
    last_wait: Instant,
}

struct Live {
    // Close capture before joining the processor so a blocked receiver wakes up.
    capture: Capture,
    _processor: Processor,
    newest: Arc<Latest<Output>>,
    capture_timeout: Duration,
}

struct Processor(Option<JoinHandle<()>>);

impl Drop for Processor {
    fn drop(&mut self) {
        if let Some(thread) = self.0.take() {
            let _ = thread.join();
        }
    }
}

fn t_ms(epoch_ns: i64, timestamp_ns: i64) -> u64 {
    (timestamp_ns.saturating_sub(epoch_ns).max(0) as u64) / 1_000_000
}

impl Live {
    fn start(
        mut engine: Engine,
        source: NativeSource<'_>,
        epoch_ns: i64,
        settings: Arc<Mutex<Settings>>,
        learned: Sender<SetupState>,
        bench: bool,
    ) -> Result<Self> {
        let frame_period = Duration::from_secs_f64(1.0 / source.format.fps);
        let capture = Capture::start(source)?;
        let newest = Arc::new(Latest::<Output>::new());
        let output = Arc::clone(&newest);
        let frames = capture.frames.clone();
        let processor = thread::Builder::new()
            .name("cue eye processing".into())
            .spawn(move || {
                let mut stats = Bench::default();
                let mut applied_toggle = 0;
                let mut lens = None;
                let mut learn = settings.lock().unwrap_or_else(|e| e.into_inner()).learn;
                while let Some(mut frame) = frames.next() {
                    let snapshot = *settings.lock().unwrap_or_else(|e| e.into_inner());
                    if snapshot.toggle != applied_toggle {
                        engine.policy.set_enabled(false);
                        applied_toggle = snapshot.toggle;
                    }
                    engine.policy.set_enabled(snapshot.enabled);
                    engine.policy.set_context(snapshot.context, snapshot.since);
                    if lens != Some(snapshot.lens) {
                        engine.set_lens(snapshot.lens);
                        lens = Some(snapshot.lens);
                    }
                    if learn != snapshot.learn {
                        engine.start_lens_setup();
                        learn = snapshot.learn;
                    }
                    let original = frame.pixels.rgba.clone();
                    let capture_t = t_ms(epoch_ns, frame.capture_ns);
                    let mut outcome = engine.process(&mut frame.pixels, capture_t);
                    if bench {
                        stats.add(outcome.stages, outcome.warped, outcome.failed);
                    }
                    // A late frame still goes out corrected: swapping in the real eyes for one frame would show as a flick.
                    if outcome.failed {
                        frame.pixels.rgba = original;
                        outcome.strength = 0.0;
                    }
                    if let Some(state) = outcome.setup {
                        if let SetupState::Done(found) = state {
                            settings.lock().unwrap_or_else(|e| e.into_inner()).lens = found;
                            lens = Some(found);
                        }
                        let _ = learned.send(state);
                    }
                    output.put(Output {
                        frame,
                        stats: outcome,
                    });
                }
                if bench {
                    stats.drawing = engine.drawing();
                    stats.report();
                }
            })?;
        Ok(Self {
            capture,
            _processor: Processor(Some(processor)),
            newest,
            capture_timeout: Duration::from_secs(3).max(frame_period * 3),
        })
    }
}

fn report(output: &mut impl Write, event: Value) -> Result<()> {
    serde_json::to_writer(&mut *output, &event)?;
    writeln!(output)?;
    output.flush()?;
    Ok(())
}

fn error(out: &mut impl Write, code: &str, message: &str) -> Result<()> {
    report(
        out,
        json!({"ev": "error", "code": code, "message": message}),
    )
}

fn virtual_error(out: &mut impl Write, error: &SinkError) -> Result<()> {
    report(
        out,
        json!({
            "ev": "error", "code": "virtual_unavailable", "reason": virtual_reason(error),
            "message": error.to_string()
        }),
    )
}

fn read_commands(tx: Sender<std::io::Result<String>>) {
    for line in std::io::stdin().lock().lines() {
        let failed = line.is_err();
        if tx.send(line).is_err() || failed {
            break;
        }
    }
}

fn advice_str(advice: Advice) -> &'static str {
    match advice {
        Advice::Ok => "ok",
        Advice::TooDark => "too_dark",
        Advice::Backlit => "backlit",
        Advice::GlassesGlare => "glasses_glare",
        Advice::TooFar => "too_far",
        Advice::FaceTurned => "face_turned",
        Advice::NoFace => "no_face",
    }
}

fn context_str(context: Context) -> &'static str {
    match context {
        Context::Idle => "idle",
        Context::Listening => "listening",
        Context::Asked => "asked",
        Context::Speaking => "speaking",
    }
}

pub fn run(models: &Path, bench: bool) -> Result<()> {
    let epoch_ns = host_time_ns();
    let settings = Arc::new(Mutex::new(Settings {
        enabled: false,
        toggle: 0,
        context: Context::Idle,
        since: 0,
        lens: LensRest::default(),
        learn: 0,
    }));
    let (learned, lens_results) = mpsc::channel();
    let (tx, rx) = mpsc::channel();
    thread::spawn(|| read_commands(tx));
    let mut out = std::io::stdout().lock();
    let mut session: Option<Session> = None;
    let mut count = 0;
    let mut since = Instant::now();
    loop {
        let command = if let Some(active) = &session {
            let timeout = if active.live.is_some() {
                Duration::from_millis(4)
            } else {
                active.next_probe.saturating_duration_since(Instant::now())
            };
            match rx.recv_timeout(timeout) {
                Ok(line) => Some(line),
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        } else {
            match rx.recv() {
                Ok(line) => Some(line),
                Err(_) => break,
            }
        };
        if let Some(line) = command {
            let line = line?;
            let command = match serde_json::from_str::<Command>(&line) {
                Ok(c) => c,
                Err(_) => {
                    error(&mut out, "invalid_command", "Invalid eye contact command")?;
                    continue;
                }
            };
            match command {
                Command::ListCameras => match capture::cameras() {
                    Ok(items) => report(&mut out, json!({"ev": "cameras", "items": items}))?,
                    Err(e) => error(&mut out, "camera_list", &e.to_string())?,
                },
                Command::Start {
                    camera,
                    width,
                    height,
                    fps,
                    sink,
                } => {
                    drop(session.take());
                    let format = match (Format { width, height, fps }).validate() {
                        Ok(format) => format,
                        Err(e) => {
                            error(&mut out, "start_failed", &e.to_string())?;
                            continue;
                        }
                    };
                    if let Err(e) = Engine::check_models(models) {
                        error(&mut out, "start_failed", &e.to_string())?;
                        continue;
                    }
                    let sink = match sink {
                        Sink::Preview => OutputSink::preview(format),
                        Sink::Virtual => match OutputSink::virtual_camera() {
                            Ok(sink) => Ok(sink),
                            Err(e) => {
                                virtual_error(&mut out, &e)?;
                                continue;
                            }
                        },
                    };
                    match sink {
                        Ok(sink) => {
                            let now = Instant::now();
                            session = Some(Session {
                                sink,
                                live: None,
                                camera,
                                format,
                                viewer: None,
                                next_probe: now,
                                last_wait: now,
                            });
                        }
                        Err(e) => error(&mut out, "start_failed", &e.to_string())?,
                    }
                }
                Command::Stop => drop(session.take()),
                Command::Set { enabled } => {
                    let mut settings = settings.lock().unwrap_or_else(|e| e.into_inner());
                    if settings.enabled != enabled {
                        settings.enabled = enabled;
                        settings.toggle = settings.toggle.wrapping_add(1);
                    }
                }
                Command::Context { state } => {
                    let mut settings = settings.lock().unwrap_or_else(|e| e.into_inner());
                    settings.context = state.into();
                    settings.since = t_ms(epoch_ns, host_time_ns());
                }
                Command::SetLens { offset, gaze } => {
                    settings.lock().unwrap_or_else(|e| e.into_inner()).lens = LensRest {
                        offset,
                        gaze_deg: gaze,
                    };
                }
                Command::LearnLens => {
                    if session.as_ref().is_some_and(|s| s.live.is_some()) {
                        let mut settings = settings.lock().unwrap_or_else(|e| e.into_inner());
                        settings.learn = settings.learn.wrapping_add(1);
                    } else {
                        report(
                            &mut out,
                            json!({"ev": "lens", "ok": false, "reason": "camera_closed"}),
                        )?;
                    }
                }
            }
        }
        while let Ok(state) = lens_results.try_recv() {
            let event = match state {
                SetupState::Done(lens) => {
                    json!({"ev": "lens", "ok": true, "offset": lens.offset, "gaze": lens.gaze_deg})
                }
                _ => json!({"ev": "lens", "ok": false, "reason": "unclear"}),
            };
            report(&mut out, event)?;
        }
        let Some(active) = &mut session else { continue };
        let now = Instant::now();
        if now >= active.next_probe {
            active.next_probe = now + VIEWER_INTERVAL;
            let viewer = match active.sink.viewer() {
                Ok(viewer) => viewer,
                Err(e) => {
                    drop(session.take());
                    virtual_error(&mut out, &e)?;
                    continue;
                }
            };
            let changed = active.viewer.replace(viewer) != Some(viewer);
            match viewer {
                Viewer::Waiting | Viewer::Unknown => {
                    drop(active.live.take());
                    if changed {
                        active.sink.idle();
                    }
                    if changed || active.last_wait.elapsed() >= WAITING_HEARTBEAT {
                        let state = if viewer == Viewer::Waiting {
                            "waiting"
                        } else {
                            "viewer_unknown"
                        };
                        report(&mut out, json!({"ev": "status", "state": state}))?;
                        active.last_wait = Instant::now();
                    }
                }
                Viewer::Attached if active.live.is_none() => {
                    if changed && matches!(active.sink, OutputSink::Virtual(_)) {
                        report(&mut out, json!({"ev": "status", "state": "starting"}))?;
                    }
                    let result = (|| {
                        let engine = Engine::new(models)?;
                        // A viewer can close while the models are loading.
                        if active.sink.viewer()? != Viewer::Attached {
                            return Ok(None);
                        }
                        let source = NativeSource {
                            id: &active.camera,
                            format: active.format,
                        };
                        Live::start(
                            engine,
                            source,
                            epoch_ns,
                            Arc::clone(&settings),
                            learned.clone(),
                            bench,
                        )
                        .map(Some)
                    })();
                    match result {
                        Ok(started) => {
                            let attached = started.is_some();
                            active.live = started;
                            active.next_probe = if attached {
                                Instant::now() + VIEWER_INTERVAL
                            } else {
                                Instant::now()
                            };
                            count = 0;
                            since = Instant::now();
                        }
                        Err(e) => {
                            drop(session.take());
                            if let Some(e) = e.downcast_ref::<SinkError>() {
                                virtual_error(&mut out, e)?;
                            } else {
                                error(&mut out, "start_failed", &e.to_string())?;
                            }
                            continue;
                        }
                    }
                }
                Viewer::Attached => {}
            }
        }
        let Some(live) = &active.live else { continue };
        if let Err(e) = live.capture.frames.check(live.capture_timeout) {
            drop(session.take());
            error(&mut out, "capture_ended", &e.to_string())?;
            continue;
        }
        if !active.sink.open() {
            drop(session.take());
            continue;
        }
        if let Some(Output { frame, stats }) = live.newest.take() {
            match active.sink.write(&frame) {
                Ok(false) => continue,
                Ok(true) => count += 1,
                Err(e) => {
                    drop(session.take());
                    if let Some(e) = e.downcast_ref::<SinkError>() {
                        virtual_error(&mut out, e)?;
                    } else {
                        error(&mut out, "capture_ended", &e.to_string())?;
                    }
                    continue;
                }
            }
            let elapsed = since.elapsed();
            if elapsed >= Duration::from_millis(500) {
                report(
                    &mut out,
                    json!({
                        "ev": "status", "fps": f64::from(count) / elapsed.as_secs_f64(),
                        "latency_ms": frame.age().as_secs_f64() * 1_000.0,
                        "strength": stats.strength, "advice": advice_str(stats.advice), "gaze": stats.gaze,
                        "distance_mm": stats.distance, "context": context_str(stats.context)
                    }),
                )?;
                count = 0;
                since = Instant::now();
            }
        } else {
            active.sink.dispatch_events();
        }
    }
    Ok(())
}
