use std::{
    ffi::{CStr, CString, c_char, c_void},
    ptr::NonNull,
    slice,
};

use super::{Camera, Format, Frame, Publisher, RgbFrame, Session, mode_score, rgba_row};
use crate::{Result, fail};

unsafe extern "C" {
    fn cue_capture_cameras(
        context: *mut c_void,
        add: extern "C" fn(*mut c_void, *const c_char, *const c_char),
    );
    fn cue_capture_open(
        id: *const c_char,
        width: usize,
        height: usize,
        fps: f64,
        context: *mut c_void,
    ) -> *mut c_void;
    fn cue_capture_close(handle: *mut c_void);
}

pub fn cameras() -> Result<Vec<Camera>> {
    extern "C" fn add(context: *mut c_void, id: *const c_char, name: *const c_char) {
        let cameras = unsafe { &mut *context.cast::<Vec<Camera>>() };
        let (id, name) = unsafe { (CStr::from_ptr(id), CStr::from_ptr(name)) };
        cameras.push(Camera {
            id: id.to_string_lossy().into_owned(),
            name: name.to_string_lossy().into_owned(),
        });
    }

    let mut cameras = Vec::new();
    unsafe { cue_capture_cameras((&mut cameras as *mut Vec<Camera>).cast(), add) };
    Ok(cameras)
}

struct NativeSession {
    handle: NonNull<c_void>,
    // The native callback queue is drained before this allocation is freed.
    _publisher: Box<Publisher>,
}

impl Session for NativeSession {}
impl Drop for NativeSession {
    fn drop(&mut self) {
        unsafe { cue_capture_close(self.handle.as_ptr()) }
    }
}

pub fn start(id: &str, format: Format, publisher: Publisher) -> Result<Box<dyn Session>> {
    let id = CString::new(id)?;
    let publisher = Box::new(publisher);
    let handle = unsafe {
        cue_capture_open(
            id.as_ptr(),
            format.width,
            format.height,
            format.fps,
            (&*publisher as *const Publisher).cast_mut().cast(),
        )
    };
    let handle = NonNull::new(handle).ok_or_else(|| {
        publisher
            .failure()
            .unwrap_or_else(|| fail("Could not start AVFoundation capture."))
    })?;
    Ok(Box::new(NativeSession {
        handle,
        _publisher: publisher,
    }))
}

#[unsafe(no_mangle)]
extern "C" fn cue_capture_error(context: *mut c_void, message: *const c_char) {
    let publisher = unsafe { &*context.cast::<Publisher>() };
    let message = unsafe { CStr::from_ptr(message) };
    publisher.fail(message.to_string_lossy());
}

#[unsafe(no_mangle)]
extern "C" fn cue_capture_mode_score(
    desired_width: usize,
    desired_height: usize,
    desired_fps: f64,
    width: usize,
    height: usize,
    fps: f64,
) -> f64 {
    mode_score(
        Format {
            width: desired_width,
            height: desired_height,
            fps: desired_fps,
        },
        width,
        height,
        fps,
    )
}

#[unsafe(no_mangle)]
extern "C" fn cue_capture_frame(
    context: *mut c_void,
    base: *const u8,
    width: usize,
    height: usize,
    stride: usize,
    capture_ns: i64,
) {
    if base.is_null()
        || !(2..=8192).contains(&width)
        || !(2..=8192).contains(&height)
        || stride < width * 4
        || stride
            .checked_mul(height)
            .is_none_or(|n| n > isize::MAX as usize)
    {
        return;
    }
    let publisher = unsafe { &*context.cast::<Publisher>() };
    let mut rgba = vec![0; width * height * 4];
    for (y, row) in rgba.chunks_exact_mut(width * 4).enumerate() {
        let source = unsafe { slice::from_raw_parts(base.add(y * stride), row.len()) };
        rgba_row(source, row);
    }
    publisher.frame(Frame {
        pixels: RgbFrame {
            width,
            height,
            rgba,
        },
        capture_ns,
    });
}
