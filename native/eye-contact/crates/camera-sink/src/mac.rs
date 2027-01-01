use std::{ffi::c_void, ptr::NonNull};

use crate::{Error, Status, Viewer};

unsafe extern "C" {
    fn cue_mac_ready() -> i32;
    fn cue_mac_time() -> i64;
    fn cue_mac_open(busy: *mut i32) -> *mut c_void;
    fn cue_mac_viewer(handle: *mut c_void) -> i32;
    fn cue_mac_send(handle: *mut c_void, rgba: *const u8, timestamp_ns: i64) -> i32;
    fn cue_mac_close(handle: *mut c_void);
}

pub fn status() -> Status {
    if unsafe { cue_mac_ready() } != 0 {
        return Status::Ready;
    }
    let bundled = std::env::current_exe().ok().is_some_and(|exe| {
        exe.ancestors()
            .filter(|path| path.extension().is_some_and(|ext| ext == "app"))
            .any(|app| {
                app.join("Contents/Library/SystemExtensions/com.cue.overlay.camera.systemextension")
                    .is_dir()
            })
    });
    if bundled {
        Status::NeedsApproval
    } else {
        Status::NotInstalled
    }
}

pub fn host_time_ns() -> i64 {
    unsafe { cue_mac_time() }
}

pub struct Sender(NonNull<c_void>);

impl Sender {
    pub fn open() -> Result<Self, Error> {
        let mut busy = 0;
        if let Some(handle) = NonNull::new(unsafe { cue_mac_open(&mut busy) }) {
            return Ok(Self(handle));
        }
        if busy != 0 {
            return Err(Error::Busy);
        }
        Err(match status() {
            Status::Ready => Error::Transport,
            status => Error::Unavailable(status),
        })
    }

    pub fn viewer(&self) -> Result<Viewer, Error> {
        match unsafe { cue_mac_viewer(self.0.as_ptr()) } {
            0 => Ok(Viewer::Waiting),
            1 => Ok(Viewer::Attached),
            2 => Ok(Viewer::Unknown),
            _ => Err(Error::Transport),
        }
    }

    pub fn send(&mut self, rgba: &[u8], timestamp_ns: i64) -> Result<bool, Error> {
        match unsafe { cue_mac_send(self.0.as_ptr(), rgba.as_ptr(), timestamp_ns) } {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(Error::Transport),
        }
    }
}

impl Drop for Sender {
    fn drop(&mut self) {
        unsafe { cue_mac_close(self.0.as_ptr()) }
    }
}
