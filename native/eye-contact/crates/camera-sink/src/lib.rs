//! Frame transport to the installed cue Camera. Keep a single sink per helper.

#[cfg(target_os = "macos")]
#[path = "mac.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows.rs"]
#[doc(hidden)]
pub mod platform;

pub const WIDTH: usize = 1280;
pub const HEIGHT: usize = 720;
pub const FRAME_BYTES: usize = WIDTH * HEIGHT * 4;
pub const STALE_NS: i64 = 150_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    NotInstalled,
    NeedsApproval,
    Ready,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Viewer {
    Waiting,
    Attached,
    Unknown,
}

#[derive(Debug)]
pub enum Error {
    Unavailable(Status),
    InvalidFrame,
    InvalidTimestamp,
    Busy,
    Transport,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unavailable(status) => write!(f, "cue Camera unavailable ({status:?})"),
            Self::InvalidFrame => f.write_str("expected 1280x720 packed RGBA8"),
            Self::InvalidTimestamp => {
                f.write_str("expected increasing capture time on the host clock")
            }
            Self::Busy => f.write_str("cue Camera already has a writer"),
            Self::Transport => f.write_str("cue Camera transport failed"),
        }
    }
}

impl std::error::Error for Error {}

/// Status of the installed components. Opening a sink can still fail if busy.
pub fn status() -> Status {
    platform::status()
}

/// Shared monotonic host clock, in nanoseconds. Use the capture instant.
pub fn host_time_ns() -> i64 {
    platform::host_time_ns()
}

pub struct CameraSink {
    sender: platform::Sender,
    last_timestamp: i64,
}

impl CameraSink {
    pub fn open() -> Result<Self, Error> {
        Ok(Self {
            sender: platform::Sender::open()?,
            last_timestamp: 0,
        })
    }

    /// Current demand from the virtual camera's capture side.
    pub fn viewer(&self) -> Result<Viewer, Error> {
        self.sender.viewer()
    }

    /// Submit tightly packed 1280x720 RGBA8, top row first. Returns false if dropped.
    /// Submit each capture once even when a previous submission was dropped.
    pub fn send(&mut self, rgba: &[u8], timestamp_ns: i64) -> Result<bool, Error> {
        if rgba.len() != FRAME_BYTES {
            return Err(Error::InvalidFrame);
        }
        let now = host_time_ns();
        if timestamp_ns <= self.last_timestamp || timestamp_ns > now {
            return Err(Error::InvalidTimestamp);
        }
        self.last_timestamp = timestamp_ns;
        if now - timestamp_ns >= STALE_NS {
            return Ok(false);
        }
        self.sender.send(rgba, timestamp_ns)
    }

    pub fn close(self) {
        drop(self);
    }
}
