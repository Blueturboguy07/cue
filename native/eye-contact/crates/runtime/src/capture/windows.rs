use std::{
    ptr, slice,
    sync::{Arc, Mutex, OnceLock, mpsc},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use cue_camera_sink::host_time_ns;
use windows::{
    Win32::{
        Media::MediaFoundation::*,
        System::Com::{COINIT_MULTITHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize},
    },
    core::{GUID, HRESULT, Interface, PWSTR, Ref, implement},
};

use super::{
    Camera, Format, Frame, Publisher, RgbFrame, Session, clock::SampleClock, is_cue_camera,
    mode_score, rgba_row,
};
use crate::{Result, fail};

const VIDEO: u32 = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;

struct Foundation;
impl Foundation {
    fn start() -> Result<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
            if let Err(error) = MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET) {
                CoUninitialize();
                return Err(error.into());
            }
        }
        Ok(Self)
    }
}

impl Drop for Foundation {
    fn drop(&mut self) {
        unsafe {
            let _ = MFShutdown();
            CoUninitialize();
        }
    }
}

fn attributes() -> Result<IMFAttributes> {
    let mut result = None;
    unsafe { MFCreateAttributes(&mut result, 4)? };
    result.ok_or_else(|| fail("Could not allocate Media Foundation attributes."))
}

fn string(item: &IMFAttributes, key: &GUID) -> windows::core::Result<String> {
    let mut raw = PWSTR::null();
    let mut len = 0;
    unsafe {
        item.GetAllocatedString(key, &mut raw, &mut len)?;
        let value = if raw.is_null() {
            String::new()
        } else {
            String::from_utf16_lossy(slice::from_raw_parts(raw.0, len as usize))
        };
        CoTaskMemFree(Some(raw.0.cast()));
        Ok(value)
    }
}

fn devices() -> Result<Vec<(Camera, IMFActivate)>> {
    let attributes = attributes()?;
    let mut list = ptr::null_mut();
    let mut count = 0;
    unsafe {
        attributes.SetGUID(
            &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE,
            &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID,
        )?;
        MFEnumDeviceSources(&attributes, &mut list, &mut count)?;
    }
    let mut available = Vec::new();
    if !list.is_null() {
        for entry in unsafe { slice::from_raw_parts_mut(list, count as usize) } {
            let Some(device) = entry.take() else { continue };
            let Ok(name) = string(&device, &MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME) else {
                continue;
            };
            let Ok(id) = string(
                &device,
                &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK,
            ) else {
                continue;
            };
            if !id.is_empty()
                && !is_cue_camera(&name)
                && !id
                    .to_ascii_lowercase()
                    .contains("5fd5f1de-b436-43a0-a7e2-c1b993322dc7")
            {
                available.push((Camera { id, name }, device));
            }
        }
    }
    unsafe { CoTaskMemFree(Some(list.cast())) };
    Ok(available)
}

pub fn cameras() -> Result<Vec<Camera>> {
    let _foundation = Foundation::start()?;
    Ok(devices()?.into_iter().map(|(camera, _)| camera).collect())
}

struct MediaSource(IMFMediaSource);
impl Drop for MediaSource {
    fn drop(&mut self) {
        let _ = unsafe { self.0.Shutdown() };
    }
}

struct Layout {
    width: usize,
    height: usize,
    stride: i32,
}

fn dimensions(media_type: &IMFMediaType) -> windows::core::Result<(usize, usize)> {
    let size = unsafe { media_type.GetUINT64(&MF_MT_FRAME_SIZE)? };
    Ok(((size >> 32) as usize, size as u32 as usize))
}

fn supported_size(width: usize, height: usize) -> bool {
    (2..=8192).contains(&width) && (2..=8192).contains(&height)
}

fn select_mode(reader: &IMFSourceReader, format: Format) -> Result<Layout> {
    unsafe {
        reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)?;
        reader.SetStreamSelection(VIDEO, true)?;
        let mut modes = Vec::new();
        for index in 0.. {
            let native = match reader.GetNativeMediaType(VIDEO, index) {
                Ok(native) => native,
                Err(error) if error.code() == MF_E_NO_MORE_TYPES => break,
                Err(error) => return Err(error.into()),
            };
            let Ok((width, height)) = dimensions(&native) else {
                continue;
            };
            if !supported_size(width, height) {
                continue;
            }
            let Ok(rate) = native.GetUINT64(&MF_MT_FRAME_RATE) else {
                continue;
            };
            let fps = (rate >> 32) as f64 / f64::from(rate as u32);
            if fps.is_finite() && fps > 0.0 {
                modes.push((mode_score(format, width, height, fps), native));
            }
        }
        modes.sort_by(|a, b| a.0.total_cmp(&b.0));
        let rgb = MFCreateMediaType()?;
        rgb.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        rgb.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32)?;

        for (_, native) in modes {
            if reader.SetCurrentMediaType(VIDEO, None, &native).is_err()
                || reader.SetCurrentMediaType(VIDEO, None, &rgb).is_err()
            {
                continue;
            }
            let current = reader.GetCurrentMediaType(VIDEO)?;
            let (width, height) = dimensions(&current)?;
            if supported_size(width, height) {
                // An IMF2DBuffer2 supplies its actual pitch. For a linear buffer,
                // MF's default RGB32 stride describes the contiguous layout.
                let stride = current
                    .GetUINT32(&MF_MT_DEFAULT_STRIDE)
                    .map(|n| n as i32)
                    .or_else(|_| {
                        MFGetStrideForBitmapInfoHeader(MFVideoFormat_RGB32.data1, width as u32)
                    })?;
                return Ok(Layout {
                    width,
                    height,
                    stride,
                });
            }
        }
        Err(fail(
            "Camera has no video mode Media Foundation can convert to RGB32.",
        ))
    }
}

fn copy_rows(base: &[u8], first: usize, stride: i32, layout: &Layout) -> Result<RgbFrame> {
    let row_bytes = layout.width * 4;
    if (stride.unsigned_abs() as usize) < row_bytes {
        return Err(fail("Invalid camera row stride."));
    }
    let mut rgba = vec![0; row_bytes * layout.height];
    for (y, target) in rgba.chunks_exact_mut(row_bytes).enumerate() {
        let offset = first
            .checked_add_signed(y as isize * stride as isize)
            .and_then(|start| start.checked_add(row_bytes).map(|end| start..end))
            .and_then(|range| base.get(range))
            .ok_or_else(|| fail("Incomplete camera frame."))?;
        rgba_row(offset, target);
    }
    Ok(RgbFrame {
        width: layout.width,
        height: layout.height,
        rgba,
    })
}

fn pixels(sample: &IMFSample, layout: &Layout) -> Result<RgbFrame> {
    unsafe {
        let buffer = sample.ConvertToContiguousBuffer()?;
        let mut base = ptr::null_mut();
        let mut len = 0;
        if let Ok(buffer) = buffer.cast::<IMF2DBuffer2>() {
            let (mut first, mut stride) = (ptr::null_mut(), 0);
            buffer.Lock2DSize(
                MF2DBuffer_LockFlags_Read,
                &mut first,
                &mut stride,
                &mut base,
                &mut len,
            )?;
            let result = if base.is_null() || first.is_null() {
                Err(fail("Empty camera buffer."))
            } else {
                (first as usize)
                    .checked_sub(base as usize)
                    .ok_or_else(|| fail("Invalid camera buffer start."))
                    .and_then(|first| {
                        copy_rows(
                            slice::from_raw_parts(base, len as usize),
                            first,
                            stride,
                            layout,
                        )
                    })
            };
            let unlock = buffer.Unlock2D();
            return result.and_then(|frame| {
                unlock?;
                Ok(frame)
            });
        }
        buffer.Lock(&mut base, None, Some(&mut len))?;
        let first = if layout.stride < 0 {
            (layout.height - 1) * layout.stride.unsigned_abs() as usize
        } else {
            0
        };
        let result = if base.is_null() {
            Err(fail("Empty camera buffer."))
        } else {
            copy_rows(
                slice::from_raw_parts(base, len as usize),
                first,
                layout.stride,
                layout,
            )
        };
        let unlock = buffer.Unlock();
        result.and_then(|frame| {
            unlock?;
            Ok(frame)
        })
    }
}

enum Signal {
    Read,
    Failed,
    Flushed,
    Stop,
}

#[implement(IMFSourceReaderCallback)]
struct Callback {
    publisher: Publisher,
    signal: mpsc::Sender<Signal>,
    layout: Arc<OnceLock<Layout>>,
    clock: Mutex<SampleClock>,
}

impl Callback {
    fn read(
        &self,
        status: HRESULT,
        flags: u32,
        pts: i64,
        sample: Option<&IMFSample>,
    ) -> Result<()> {
        status.ok()?;
        if flags
            & (MF_SOURCE_READERF_ERROR.0
                | MF_SOURCE_READERF_ENDOFSTREAM.0
                | MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0
                | MF_SOURCE_READERF_NATIVEMEDIATYPECHANGED.0) as u32
            != 0
        {
            return Err(fail("Camera stopped or changed format."));
        }
        if let Some(sample) = sample {
            let now = host_time_ns();
            let device_ns = unsafe { sample.GetUINT64(&MFSampleExtension_DeviceTimestamp) }
                .ok()
                .and_then(|stamp| i64::try_from(stamp).ok()?.checked_mul(100));
            let capture_ns = self
                .clock
                .lock()
                .unwrap()
                .host_timestamp(pts, device_ns, now);
            if let (Some(capture_ns), Some(layout)) = (capture_ns, self.layout.get()) {
                self.publisher.frame(Frame {
                    pixels: pixels(sample, layout)?,
                    capture_ns,
                });
            }
        }
        Ok(())
    }
}

impl IMFSourceReaderCallback_Impl for Callback_Impl {
    fn OnReadSample(
        &self,
        status: HRESULT,
        _: u32,
        flags: u32,
        pts: i64,
        sample: Ref<IMFSample>,
    ) -> windows::core::Result<()> {
        let signal = match self.read(status, flags, pts, sample.as_ref()) {
            Ok(()) => Signal::Read,
            Err(error) => {
                self.publisher
                    .fail(format!("Camera capture failed: {error}"));
                Signal::Failed
            }
        };
        let _ = self.signal.send(signal);
        Ok(())
    }

    fn OnFlush(&self, _: u32) -> windows::core::Result<()> {
        let _ = self.signal.send(Signal::Flushed);
        Ok(())
    }

    fn OnEvent(&self, _: u32, event: Ref<IMFMediaEvent>) -> windows::core::Result<()> {
        if let Some(event) = event.as_ref() {
            let kind = unsafe { event.GetType()? } as i32;
            let message = match kind {
                k if k == MEVideoCaptureDeviceRemoved.0 => Some("Camera disconnected."),
                k if k == MEVideoCaptureDevicePreempted.0 => {
                    Some("Camera was taken by another app.")
                }
                k if k == MEError.0 => Some("Camera reported a capture error."),
                _ => None,
            };
            if let Some(message) = message {
                self.publisher.fail(message);
                let _ = self.signal.send(Signal::Failed);
            }
        }
        Ok(())
    }
}

fn worker(
    id: &str,
    format: Format,
    callback: Callback,
    signals: mpsc::Receiver<Signal>,
    opened: &mpsc::SyncSender<Result<()>>,
) -> Result<()> {
    let _foundation = Foundation::start()?;
    let device = devices()?
        .into_iter()
        .find(|(camera, _)| camera.id.eq_ignore_ascii_case(id))
        .map(|(_, device)| device)
        .ok_or_else(|| fail("Selected camera is unavailable. Refresh the camera list."))?;
    let source = MediaSource(unsafe { device.ActivateObject()? });
    let layout = callback.layout.clone();
    let publisher = callback.publisher.clone();
    let callback: IMFSourceReaderCallback = callback.into();
    let attributes = attributes()?;
    let reader = unsafe {
        attributes.SetUnknown(&MF_SOURCE_READER_ASYNC_CALLBACK, &callback)?;
        attributes.SetUINT32(&MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, 1)?;
        attributes.SetUINT32(&MF_SOURCE_READER_DISCONNECT_MEDIASOURCE_ON_SHUTDOWN, 1)?;
        MFCreateSourceReaderFromMediaSource(&source.0, &attributes)?
    };
    let _ = layout.set(select_mode(&reader, format)?);
    let read = || unsafe { reader.ReadSample(VIDEO, 0, None, None, None, None) };
    read()?;
    if opened.send(Ok(())).is_err() {
        return Ok(());
    }
    while let Ok(Signal::Read) = signals.recv() {
        if let Err(error) = read() {
            publisher.fail(format!("Camera capture failed: {error}"));
            break;
        }
    }
    if unsafe { reader.Flush(VIDEO) }.is_ok() {
        let deadline = Instant::now() + Duration::from_secs(1);
        while let Ok(signal) =
            signals.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        {
            if matches!(signal, Signal::Flushed) {
                break;
            }
        }
    }
    Ok(())
}

struct NativeSession {
    signal: mpsc::Sender<Signal>,
    worker: Option<JoinHandle<()>>,
}
impl Session for NativeSession {}
impl Drop for NativeSession {
    fn drop(&mut self) {
        let _ = self.signal.send(Signal::Stop);
        if let Some(thread) = self.worker.take() {
            let _ = thread.join();
        }
    }
}

pub fn start(id: &str, format: Format, publisher: Publisher) -> Result<Box<dyn Session>> {
    let (signal, signals) = mpsc::channel();
    let (opened, opening) = mpsc::sync_channel(1);
    let id = id.to_owned();
    let callback = Callback {
        publisher,
        signal: signal.clone(),
        layout: Arc::new(OnceLock::new()),
        clock: Mutex::default(),
    };
    let worker = thread::Builder::new()
        .name("cue camera capture".into())
        .spawn(move || {
            if let Err(error) = worker(&id, format, callback, signals, &opened) {
                let _ = opened.send(Err(error));
            }
        })?;
    let session = NativeSession {
        signal,
        worker: Some(worker),
    };
    opening.recv()??;
    Ok(Box::new(session))
}
