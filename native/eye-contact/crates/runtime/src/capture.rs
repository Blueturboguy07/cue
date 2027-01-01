use std::{
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

use cue_camera_sink::host_time_ns;

use crate::{Result, fail, pixels::RgbFrame, video::Format};

#[cfg(target_os = "macos")]
#[path = "capture/mac.rs"]
mod platform;
#[cfg(target_os = "windows")]
#[path = "capture/windows.rs"]
mod platform;

pub use platform::cameras;

#[derive(serde::Serialize)]
pub struct Camera {
    id: String,
    name: String,
}

#[cfg(target_os = "windows")]
fn is_cue_camera(name: &str) -> bool {
    name.trim().to_ascii_lowercase().starts_with("cue camera")
}

// Favor a useful frame rate and sizes close to the request. Larger formats
// carry a small penalty because the sink cannot use their extra resolution.
fn mode_score(request: Format, width: usize, height: usize, fps: f64) -> f64 {
    let size_error = |actual: usize, desired: usize| {
        let scale = actual as f64 / desired as f64;
        scale.ln().abs() * if scale > 1.0 { 1.4 } else { 1.0 }
    };
    size_error(width, request.width)
        + size_error(height, request.height)
        + 2.0 * (fps / request.fps).ln().abs()
}

pub struct Frame {
    pub pixels: RgbFrame,
    pub capture_ns: i64,
}

impl Frame {
    pub fn age(&self) -> Duration {
        Duration::from_nanos(host_time_ns().saturating_sub(self.capture_ns).max(0) as u64)
    }
}

pub trait Source {
    fn start(self, publisher: Publisher) -> Result<Box<dyn Session>>;
}

// Dropping a session stops and drains callbacks before returning.
pub trait Session {}

pub struct NativeSource<'a> {
    pub id: &'a str,
    pub format: Format,
}

impl Source for NativeSource<'_> {
    fn start(self, publisher: Publisher) -> Result<Box<dyn Session>> {
        platform::start(self.id, self.format, publisher)
    }
}

struct State {
    latest: Option<Frame>,
    timestamp: i64,
    last_frame: Instant,
    failure: Option<String>,
    stopped: bool,
}

struct Shared {
    state: Mutex<State>,
    ready: Condvar,
}

#[derive(Clone)]
pub struct Publisher(Arc<Shared>);

impl Publisher {
    #[cfg(target_os = "macos")]
    fn failure(&self) -> Option<Box<dyn std::error::Error + Send + Sync>> {
        self.0.state.lock().unwrap().failure.as_deref().map(fail)
    }

    pub fn frame(&self, frame: Frame) {
        let Shared { state, ready } = &*self.0;
        let mut state = state.lock().unwrap();
        if !state.stopped
            && state.failure.is_none()
            && frame.capture_ns > state.timestamp
            && frame.capture_ns <= host_time_ns()
        {
            state.timestamp = frame.capture_ns;
            state.last_frame = Instant::now();
            state.latest = Some(frame);
            ready.notify_one();
        }
    }

    pub fn fail(&self, message: impl Into<String>) {
        let Shared { state, ready } = &*self.0;
        let mut state = state.lock().unwrap();
        if !state.stopped && state.failure.is_none() {
            state.failure = Some(message.into());
            state.latest = None;
            ready.notify_all();
        }
    }
}

pub struct Capture {
    session: Option<Box<dyn Session>>,
    pub frames: Frames,
}

#[derive(Clone)]
pub struct Frames(Arc<Shared>);

impl Capture {
    pub fn start(source: impl Source) -> Result<Self> {
        let publisher = Publisher(Arc::new(Shared {
            state: Mutex::new(State {
                latest: None,
                timestamp: 0,
                last_frame: Instant::now(),
                failure: None,
                stopped: false,
            }),
            ready: Condvar::new(),
        }));
        let session = source.start(publisher.clone())?;
        // Give devices a full warm-up window after native configuration.
        let mut state = publisher.0.state.lock().unwrap();
        state.last_frame = Instant::now();
        drop(state);
        Ok(Self {
            session: Some(session),
            frames: Frames(publisher.0),
        })
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        let Shared { state, ready } = &*self.frames.0;
        {
            let mut state = state.lock().unwrap();
            state.stopped = true;
            state.latest = None;
            ready.notify_all();
        }
        drop(self.session.take());
    }
}

impl Frames {
    pub fn next(&self) -> Option<Frame> {
        let Shared { state, ready } = &*self.0;
        ready
            .wait_while(state.lock().unwrap(), |s| {
                s.latest.is_none() && s.failure.is_none() && !s.stopped
            })
            .unwrap()
            .latest
            .take()
    }

    #[cfg(test)]
    pub fn newest(&self) -> Option<Frame> {
        self.0.state.lock().unwrap().latest.take()
    }

    pub fn check(&self, timeout: Duration) -> Result<()> {
        let state = self.0.state.lock().unwrap();
        if let Some(message) = &state.failure {
            return Err(fail(message));
        }
        let timeout = if state.timestamp == 0 {
            timeout.max(Duration::from_secs(15))
        } else {
            timeout
        };
        if state.last_frame.elapsed() >= timeout {
            return Err(fail(
                "Camera stopped delivering frames. Check its connection and whether another app is using it.",
            ));
        }
        Ok(())
    }
}

// Both platforms supply BGRA/BGRX with a potentially padded row stride.
fn rgba_row(source: &[u8], target: &mut [u8]) {
    for (src, dst) in source
        .as_chunks::<4>()
        .0
        .iter()
        .zip(target.as_chunks_mut::<4>().0)
    {
        *dst = [src[2], src[1], src[0], 255];
    }
}

#[cfg(any(test, target_os = "windows"))]
mod clock {
    #[derive(Default)]
    pub struct SampleClock {
        anchor: Option<(i64, i64)>,
    }

    impl SampleClock {
        pub fn host_timestamp(
            &mut self,
            pts: i64,
            device_ns: Option<i64>,
            now: i64,
        ) -> Option<i64> {
            if let Some(stamp) = device_ns.filter(|n| *n > 0 && *n <= now) {
                self.anchor = Some((pts, stamp));
                return Some(stamp);
            }
            // Some drivers or transforms omit DeviceTimestamp. Anchor stream PTS
            // once to QPC and use the actual sample intervals thereafter.
            let (origin, host) = *self.anchor.get_or_insert((pts, now));
            let stamp = host.checked_add(pts.checked_sub(origin)?.checked_mul(100)?)?;
            (stamp > 0 && stamp <= now).then_some(stamp)
        }
    }

    #[cfg(test)]
    mod tests {
        use super::SampleClock;

        #[test]
        fn device_time_and_relative_sample_intervals_use_qpc_units() {
            let mut clock = SampleClock::default();
            assert_eq!(
                clock.host_timestamp(0, Some(1_000_000), 1_100_000),
                Some(1_000_000)
            );
            assert_eq!(clock.host_timestamp(500, None, 1_200_000), Some(1_050_000));
            let mut clock = SampleClock::default();
            assert_eq!(
                clock.host_timestamp(8_000, None, 1_100_000),
                Some(1_100_000)
            );
            assert_eq!(
                clock.host_timestamp(8_500, None, 1_400_000),
                Some(1_150_000)
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use super::*;

    struct Synthetic {
        released: Arc<AtomicBool>,
        callbacks: std::sync::mpsc::Sender<Publisher>,
    }

    struct SyntheticSession(Arc<AtomicBool>);
    impl Session for SyntheticSession {}
    impl Drop for SyntheticSession {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    impl Source for Synthetic {
        fn start(self, publisher: Publisher) -> Result<Box<dyn Session>> {
            self.callbacks.send(publisher)?;
            Ok(Box::new(SyntheticSession(self.released)))
        }
    }

    #[test]
    fn mode_selection_prefers_the_requested_mode_and_a_smaller_fallback() {
        let request = Format {
            width: 1280,
            height: 720,
            fps: 30.0,
        };
        let ideal = mode_score(request, 1280, 720, 30.0);
        let smaller = mode_score(request, 640, 480, 30.0);
        assert!(ideal < smaller);
        assert!(smaller < mode_score(request, 1920, 1080, 30.0));
        assert!(smaller < mode_score(request, 1280, 720, 15.0));
    }

    #[test]
    fn synthetic_capture_preserves_timestamps_and_releases_on_loss_or_stop() {
        for unplugged in [false, true] {
            let released = Arc::new(AtomicBool::new(false));
            let (callbacks, events) = std::sync::mpsc::channel();
            let capture = Capture::start(Synthetic {
                released: released.clone(),
                callbacks,
            })
            .unwrap();
            let publisher = events.recv().unwrap();
            let timestamp = host_time_ns() - 2_000_000;
            for offset in [0, 200, 100, 200] {
                publisher.frame(Frame {
                    pixels: RgbFrame {
                        width: 1,
                        height: 1,
                        rgba: vec![(offset / 100) as u8; 4],
                    },
                    capture_ns: timestamp + offset,
                });
            }
            let frame = capture.frames.next().unwrap();
            assert_eq!(frame.capture_ns, timestamp + 200);
            assert_eq!(frame.pixels.rgba, [2; 4]);
            assert!(capture.frames.newest().is_none());

            if unplugged {
                publisher.fail("Camera disconnected");
                assert_eq!(
                    capture
                        .frames
                        .check(Duration::from_secs(1))
                        .unwrap_err()
                        .to_string(),
                    "Camera disconnected"
                );
                assert!(capture.frames.next().is_none());
            }

            let frames = capture.frames.clone();
            let processing = std::thread::spawn(move || frames.next().is_none());
            drop(capture);
            assert!(processing.join().unwrap());
            assert!(released.load(Ordering::SeqCst));

            publisher.frame(frame);
            assert!(publisher.0.state.lock().unwrap().latest.is_none());
        }
    }
}
