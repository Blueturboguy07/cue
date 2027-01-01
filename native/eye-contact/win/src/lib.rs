#![cfg(windows)]

mod activation;
mod pixels;

use std::{
    collections::VecDeque,
    ffi::c_void,
    ptr,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Condvar, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use cue_camera_sink::{
    host_time_ns,
    platform::{camera_instance, owner_sid, Reader},
    FRAME_BYTES, HEIGHT, STALE_NS, WIDTH,
};
use windows::{
    core::{implement, w, ComObject, IUnknown, Interface, Ref, Result, Weak, BOOL, GUID, HRESULT},
    Win32::{
        Foundation::{
            CLASS_E_CLASSNOTAVAILABLE, CLASS_E_NOAGGREGATION, E_INVALIDARG, E_NOTIMPL, E_POINTER,
            E_UNEXPECTED, S_FALSE, S_OK,
        },
        Media::{KernelStreaming::PINNAME_VIDEO_CAPTURE, MediaFoundation::*},
        System::{
            Com::{
                CoInitializeEx, CoUninitialize, IClassFactory, IClassFactory_Impl,
                StructuredStorage::PROPVARIANT, COINIT_MULTITHREADED,
            },
            Variant::{VT_EMPTY, VT_I8},
        },
    },
};

const CLSID: GUID = GUID::from_u128(0x5fd5f1de_b436_43a0_a7e2_c1b993322dc7);
const STREAM_ID: u32 = 0;
const FRAME_NS: i64 = 33_333_333;
static LIVE_OBJECTS: AtomicUsize = AtomicUsize::new(0);
static SERVER_LOCKS: Mutex<usize> = Mutex::new(0);

struct ObjectLease;

impl ObjectLease {
    fn new() -> Self {
        LIVE_OBJECTS.fetch_add(1, Ordering::SeqCst);
        Self
    }
}

impl Drop for ObjectLease {
    fn drop(&mut self) {
        LIVE_OBJECTS.fetch_sub(1, Ordering::SeqCst);
    }
}

unsafe fn query<I: Interface>(object: &I, iid: *const GUID, out: *mut *mut c_void) -> Result<()> {
    if out.is_null() || iid.is_null() {
        return Err(E_POINTER.into());
    }
    unsafe { object.query(iid, out).ok() }
}

#[no_mangle]
pub unsafe extern "system" fn DllGetClassObject(
    clsid: *const GUID,
    iid: *const GUID,
    out: *mut *mut c_void,
) -> HRESULT {
    if out.is_null() || clsid.is_null() || iid.is_null() {
        return E_POINTER;
    }
    unsafe { out.write(ptr::null_mut()) };
    if unsafe { *clsid } != CLSID {
        return CLASS_E_CLASSNOTAVAILABLE;
    }
    let factory: IClassFactory = Factory {
        _lease: ObjectLease::new(),
    }
    .into();
    unsafe { query(&factory, iid, out) }.into()
}

#[no_mangle]
pub extern "system" fn DllCanUnloadNow() -> HRESULT {
    if LIVE_OBJECTS.load(Ordering::SeqCst) == 0 && *SERVER_LOCKS.lock().unwrap() == 0 {
        S_OK
    } else {
        S_FALSE
    }
}

#[implement(IClassFactory)]
struct Factory {
    _lease: ObjectLease,
}

impl IClassFactory_Impl for Factory_Impl {
    fn CreateInstance(
        &self,
        outer: Ref<IUnknown>,
        iid: *const GUID,
        out: *mut *mut c_void,
    ) -> Result<()> {
        if out.is_null() {
            return Err(E_POINTER.into());
        }
        unsafe { out.write(ptr::null_mut()) };
        if !outer.is_null() {
            return Err(CLASS_E_NOAGGREGATION.into());
        }
        let activate = activation::Activation::create()?;
        unsafe { query(&activate, iid, out) }
    }

    fn LockServer(&self, lock: BOOL) -> Result<()> {
        let mut locks = SERVER_LOCKS.lock().unwrap();
        if lock.as_bool() {
            *locks = locks.checked_add(1).ok_or(E_UNEXPECTED)?;
        } else {
            *locks = locks.checked_sub(1).ok_or(E_UNEXPECTED)?;
        }
        Ok(())
    }
}

macro_rules! event_generator {
    ($object:ty, $queue:expr) => {
        impl IMFMediaEventGenerator_Impl for $object {
            fn GetEvent(
                &self,
                flags: MEDIA_EVENT_GENERATOR_GET_EVENT_FLAGS,
            ) -> Result<IMFMediaEvent> {
                unsafe { ($queue)(self).GetEvent(flags.0 as u32) }
            }
            fn BeginGetEvent(
                &self,
                callback: Ref<IMFAsyncCallback>,
                state: Ref<IUnknown>,
            ) -> Result<()> {
                unsafe { ($queue)(self).BeginGetEvent(callback.ok()?, state.as_ref()) }
            }
            fn EndGetEvent(&self, result: Ref<IMFAsyncResult>) -> Result<IMFMediaEvent> {
                unsafe { ($queue)(self).EndGetEvent(result.ok()?) }
            }
            fn QueueEvent(
                &self,
                event: u32,
                extended: *const GUID,
                code: HRESULT,
                value: *const PROPVARIANT,
            ) -> Result<()> {
                unsafe { ($queue)(self).QueueEventParamVar(event, extended, code, value) }
            }
        }
    };
}

#[derive(Default)]
struct SourceState {
    running: bool,
    announced: bool,
    shutdown: bool,
}

#[implement(IMFMediaSourceEx)]
struct Source {
    events: IMFMediaEventQueue,
    stream: ComObject<Stream>,
    presentation: IMFPresentationDescriptor,
    attributes: IMFAttributes,
    state: Mutex<SourceState>,
    _lease: ObjectLease,
}

impl Source {
    fn create(activation: &IMFAttributes) -> Result<IMFMediaSource> {
        unsafe {
            let descriptor = stream_descriptor()?;
            let presentation = MFCreatePresentationDescriptor(Some(&[Some(descriptor.clone())]))?;
            presentation.SelectStream(STREAM_ID)?;
            let mut attrs = None;
            MFCreateAttributes(&mut attrs, 4)?;
            let attributes: IMFAttributes = attrs.ok_or(E_POINTER)?;
            activation.CopyAllItems(&attributes)?;
            attributes.SetGUID(
                &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE,
                &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_GUID,
            )?;
            attributes.SetString(&MF_DEVSOURCE_ATTRIBUTE_FRIENDLY_NAME, w!("cue Camera"))?;
            let stream = ComObject::new(Stream {
                descriptor,
                source: Mutex::new(None),
                work: Arc::new(Work::new(
                    owner_sid().zip(camera_instance(activation).ok()),
                )?),
                worker: Mutex::new(None),
                _lease: ObjectLease::new(),
            });
            let source: IMFMediaSourceEx = Self {
                events: MFCreateEventQueue()?,
                stream: stream.clone(),
                presentation,
                attributes,
                state: Mutex::default(),
                _lease: ObjectLease::new(),
            }
            .into();
            let source = IMFMediaSource::from(source);
            *stream.source.lock().unwrap() = Some(source.downgrade()?);
            Ok(source)
        }
    }
}

unsafe fn stream_descriptor() -> Result<IMFStreamDescriptor> {
    unsafe {
        let media = MFCreateMediaType()?;
        media.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        media.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)?;
        media.SetUINT64(&MF_MT_FRAME_SIZE, ((WIDTH as u64) << 32) | HEIGHT as u64)?;
        media.SetUINT64(&MF_MT_FRAME_RATE, (30 << 32) | 1)?;
        media.SetUINT64(&MF_MT_PIXEL_ASPECT_RATIO, (1 << 32) | 1)?;
        media.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
        media.SetUINT32(&MF_MT_DEFAULT_STRIDE, WIDTH as u32)?;
        media.SetUINT32(&MF_MT_SAMPLE_SIZE, pixels::NV12_BYTES as u32)?;
        media.SetUINT32(&MF_MT_FIXED_SIZE_SAMPLES, 1)?;
        media.SetUINT32(&MF_MT_ALL_SAMPLES_INDEPENDENT, 1)?;
        media.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32)?;
        media.SetUINT32(&MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235.0 as u32)?;
        let descriptor = MFCreateStreamDescriptor(STREAM_ID, &[Some(media.clone())])?;
        descriptor
            .GetMediaTypeHandler()?
            .SetCurrentMediaType(&media)?;
        descriptor.SetGUID(&MF_DEVICESTREAM_STREAM_CATEGORY, &PINNAME_VIDEO_CAPTURE)?;
        descriptor.SetUINT32(&MF_DEVICESTREAM_STREAM_ID, STREAM_ID)?;
        descriptor.SetUINT32(&MF_DEVICESTREAM_ATTRIBUTE_FRAMESOURCE_TYPES, 1)?; // Color
        descriptor.SetUINT32(&MF_DEVICESTREAM_FRAMESERVER_SHARED, 1)?;
        Ok(descriptor)
    }
}

fn simple_event(queue: &IMFMediaEventQueue, event: MF_EVENT_TYPE) -> Result<()> {
    unsafe { queue.QueueEventParamVar(event.0 as u32, &GUID::zeroed(), S_OK, ptr::null()) }
}

impl Source_Impl {
    fn event_queue(&self) -> &IMFMediaEventQueue {
        &self.events
    }
}

event_generator!(Source_Impl, Source_Impl::event_queue);

impl IMFMediaSource_Impl for Source_Impl {
    fn GetCharacteristics(&self) -> Result<u32> {
        if self.state.lock().unwrap().shutdown {
            return Err(MF_E_SHUTDOWN.into());
        }
        Ok(MFMEDIASOURCE_IS_LIVE.0 as u32)
    }

    fn CreatePresentationDescriptor(&self) -> Result<IMFPresentationDescriptor> {
        if self.state.lock().unwrap().shutdown {
            return Err(MF_E_SHUTDOWN.into());
        }
        unsafe { self.presentation.Clone() }
    }

    fn Start(
        &self,
        presentation: Ref<IMFPresentationDescriptor>,
        format: *const GUID,
        start: *const PROPVARIANT,
    ) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        if state.shutdown {
            return Err(MF_E_SHUTDOWN.into());
        }
        if !format.is_null() && unsafe { *format } != GUID::zeroed() {
            return Err(MF_E_UNSUPPORTED_TIME_FORMAT.into());
        }
        let start = unsafe { start.as_ref() }.ok_or(E_POINTER)?;
        let kind = unsafe { start.Anonymous.Anonymous.vt };
        if kind != VT_EMPTY
            && (kind != VT_I8 || unsafe { start.Anonymous.Anonymous.Anonymous.hVal } != 0)
        {
            return Err(MF_E_INVALIDREQUEST.into());
        }
        let mut selected = BOOL(0);
        let mut descriptor = None;
        unsafe {
            presentation.ok()?.GetStreamDescriptorByIndex(
                STREAM_ID,
                &mut selected,
                &mut descriptor,
            )?
        };
        if !selected.as_bool() {
            return Err(MF_E_INVALIDREQUEST.into());
        }
        let descriptor = descriptor.ok_or(E_POINTER)?;
        if unsafe { descriptor.GetStreamIdentifier()? } != STREAM_ID {
            return Err(MF_E_INVALIDSTREAMNUMBER.into());
        }
        let selected_type = unsafe { descriptor.GetMediaTypeHandler()?.GetCurrentMediaType()? };
        unsafe {
            self.stream
                .descriptor
                .GetMediaTypeHandler()?
                .IsMediaTypeSupported(&selected_type, None)?
        };
        self.stream.ensure_worker()?;
        let event = if state.announced {
            MEUpdatedStream
        } else {
            MENewStream
        };
        let stream = IMFMediaStream::from(self.stream.to_interface::<IMFMediaStream2>());
        unsafe {
            self.events
                .QueueEventParamUnk(event.0 as u32, &GUID::zeroed(), S_OK, &stream)?
        };
        state.announced = true;
        self.stream.work.set_state(MF_STREAM_STATE_RUNNING)?;
        unsafe {
            let source_started =
                MFCreateMediaEvent(MESourceStarted.0 as u32, &GUID::zeroed(), S_OK, Some(start))?;
            if kind == VT_EMPTY {
                source_started
                    .SetUINT64(&MF_EVENT_SOURCE_ACTUAL_START, (host_time_ns() / 100) as u64)?;
            }
            self.events.QueueEvent(&source_started)?;
            self.stream.work.events.0.QueueEventParamVar(
                MEStreamStarted.0 as u32,
                &GUID::zeroed(),
                S_OK,
                start,
            )?;
        }
        state.running = true;
        Ok(())
    }

    fn Stop(&self) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        if state.shutdown {
            return Err(MF_E_SHUTDOWN.into());
        }
        if state.running {
            self.stream.work.set_state(MF_STREAM_STATE_STOPPED)?;
            simple_event(&self.stream.work.events.0, MEStreamStopped)?;
            simple_event(&self.events, MESourceStopped)?;
            state.running = false;
        }
        Ok(())
    }

    fn Pause(&self) -> Result<()> {
        Err(MF_E_INVALID_STATE_TRANSITION.into())
    }

    fn Shutdown(&self) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        if !state.shutdown {
            state.shutdown = true;
            self.stream.shutdown();
            unsafe { self.events.Shutdown()? };
        }
        Ok(())
    }
}

impl IMFMediaSourceEx_Impl for Source_Impl {
    fn GetSourceAttributes(&self) -> Result<IMFAttributes> {
        if self.state.lock().unwrap().shutdown {
            return Err(MF_E_SHUTDOWN.into());
        }
        Ok(self.attributes.clone())
    }

    fn GetStreamAttributes(&self, stream: u32) -> Result<IMFAttributes> {
        if self.state.lock().unwrap().shutdown {
            return Err(MF_E_SHUTDOWN.into());
        }
        if stream != STREAM_ID {
            return Err(MF_E_INVALIDSTREAMNUMBER.into());
        }
        self.stream.descriptor.cast()
    }

    fn SetD3DManager(&self, _: Ref<IUnknown>) -> Result<()> {
        // This source supplies CPU-backed NV12 buffers.
        Err(E_NOTIMPL.into())
    }
}

// The MF queue is documented as thread-safe. Request tokens arrive on the
// Frame Server MTA and are only retained, released and attached on the same MTA.
struct Mta<T>(T);
unsafe impl Send for Mta<IMFMediaEventQueue> {}
unsafe impl Sync for Mta<IMFMediaEventQueue> {}
unsafe impl Send for Mta<IUnknown> {}

#[implement(IMFMediaStream2)]
struct Stream {
    descriptor: IMFStreamDescriptor,
    source: Mutex<Option<Weak<IMFMediaSource>>>,
    work: Arc<Work>,
    worker: Mutex<Option<JoinHandle<()>>>,
    _lease: ObjectLease,
}

impl Stream {
    fn ensure_worker(&self) -> Result<()> {
        let mut worker = self.worker.lock().unwrap();
        if worker.is_none() {
            let work = Arc::clone(&self.work);
            *worker = Some(
                thread::Builder::new()
                    .name("cue Camera stream".into())
                    .spawn(move || {
                        // The worker owns its COM apartment and never calls the source itself.
                        let init = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
                        if init.is_ok() {
                            work.run();
                            unsafe { CoUninitialize() };
                        } else {
                            let _ = unsafe {
                                work.events.0.QueueEventParamVar(
                                    MEError.0 as u32,
                                    &GUID::zeroed(),
                                    init,
                                    ptr::null(),
                                )
                            };
                        }
                    })
                    .map_err(|_| windows::Win32::Foundation::E_FAIL)?,
            );
        }
        Ok(())
    }

    fn shutdown(&self) {
        {
            let mut state = self.work.state.lock().unwrap();
            state.shutdown = true;
            state.requests.clear();
            self.work.changed.notify_all();
        }
        let _ = unsafe { self.work.events.0.Shutdown() };
        if let Some(worker) = self.worker.lock().unwrap().take() {
            let _ = worker.join();
        }
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl Stream_Impl {
    fn event_queue(&self) -> &IMFMediaEventQueue {
        &self.work.events.0
    }
}

event_generator!(Stream_Impl, Stream_Impl::event_queue);

impl IMFMediaStream_Impl for Stream_Impl {
    fn GetMediaSource(&self) -> Result<IMFMediaSource> {
        self.source
            .lock()
            .unwrap()
            .as_ref()
            .and_then(Weak::upgrade)
            .ok_or(MF_E_SHUTDOWN.into())
    }
    fn GetStreamDescriptor(&self) -> Result<IMFStreamDescriptor> {
        if self.work.state.lock().unwrap().shutdown {
            return Err(MF_E_SHUTDOWN.into());
        }
        Ok(self.descriptor.clone())
    }
    fn RequestSample(&self, token: Ref<IUnknown>) -> Result<()> {
        let mut state = self.work.state.lock().unwrap();
        if state.shutdown {
            return Err(MF_E_SHUTDOWN.into());
        }
        if state.mode != MF_STREAM_STATE_RUNNING {
            return Err(MF_E_INVALIDREQUEST.into());
        }
        if state.requests.len() >= 16 {
            return Err(MF_E_NOTACCEPTING.into());
        }
        state.requests.push_back(token.as_ref().cloned().map(Mta));
        self.work.changed.notify_one();
        Ok(())
    }
}

impl IMFMediaStream2_Impl for Stream_Impl {
    fn SetStreamState(&self, value: MF_STREAM_STATE) -> Result<()> {
        self.work.set_state(value)
    }
    fn GetStreamState(&self) -> Result<MF_STREAM_STATE> {
        let state = self.work.state.lock().unwrap();
        if state.shutdown {
            return Err(MF_E_SHUTDOWN.into());
        }
        Ok(state.mode)
    }
}

struct StreamState {
    requests: VecDeque<Option<Mta<IUnknown>>>,
    mode: MF_STREAM_STATE,
    generation: u64,
    shutdown: bool,
}

struct Work {
    binding: Option<(String, String)>,
    state: Mutex<StreamState>,
    changed: Condvar,
    events: Mta<IMFMediaEventQueue>,
}

impl Work {
    fn new(binding: Option<(String, String)>) -> Result<Self> {
        Ok(Self {
            binding,
            state: Mutex::new(StreamState {
                requests: VecDeque::new(),
                mode: MF_STREAM_STATE_STOPPED,
                generation: 0,
                shutdown: false,
            }),
            changed: Condvar::new(),
            events: Mta(unsafe { MFCreateEventQueue()? }),
        })
    }

    fn set_state(&self, mode: MF_STREAM_STATE) -> Result<()> {
        if !matches!(
            mode,
            MF_STREAM_STATE_RUNNING | MF_STREAM_STATE_STOPPED | MF_STREAM_STATE_PAUSED
        ) {
            return Err(E_INVALIDARG.into());
        }
        let mut state = self.state.lock().unwrap();
        if state.shutdown {
            return Err(MF_E_SHUTDOWN.into());
        }
        if state.mode != mode {
            state.mode = mode;
            state.generation += 1;
            if mode == MF_STREAM_STATE_STOPPED {
                state.requests.clear();
            }
            self.changed.notify_all();
        }
        Ok(())
    }

    fn run(&self) {
        let mut reader = None;
        let mut retry_at = 0;
        let mut rgba = vec![0; FRAME_BYTES];
        let mut nv12 = vec![0; pixels::NV12_BYTES];
        let card = pixels::idle_card();
        let mut last_output = 0;
        let mut last_live = 0;
        let mut generation = 0;
        loop {
            let mut state = self.state.lock().unwrap();
            let mut idle_deadline = None;
            while !state.shutdown
                && (state.mode != MF_STREAM_STATE_RUNNING || state.requests.is_empty())
            {
                if state.mode != MF_STREAM_STATE_RUNNING {
                    reader = None;
                    retry_at = 0;
                    idle_deadline = None;
                }
                if reader.is_some() {
                    // Frame Server can retain a running source with no sample requests.
                    let deadline = *idle_deadline
                        .get_or_insert_with(|| Instant::now() + Duration::from_millis(750));
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        reader = None;
                        retry_at = 0;
                        idle_deadline = None;
                        continue;
                    }
                    let (next, _) = self.changed.wait_timeout(state, remaining).unwrap();
                    state = next;
                    if Instant::now() >= deadline && state.requests.is_empty() {
                        reader = None;
                        retry_at = 0;
                        idle_deadline = None;
                    }
                } else {
                    state = self.changed.wait(state).unwrap();
                }
            }
            if state.shutdown {
                return;
            }
            if generation != state.generation {
                generation = state.generation;
                last_live = 0;
            }
            drop(state);
            let now = host_time_ns();
            if reader.is_none() && now >= retry_at {
                reader = self
                    .binding
                    .as_ref()
                    .and_then(|(sid, instance)| Reader::open(sid, instance));
                retry_at = now + STALE_NS;
            }
            let capture = reader
                .as_ref()
                .and_then(|reader| reader.read(last_output, &mut rgba));
            let sample = if let Some(time) = capture {
                pixels::to_nv12(&rgba, &mut nv12);
                Some((time, nv12.as_slice()))
            } else if now - last_live >= STALE_NS && now - last_output >= FRAME_NS {
                Some((now, card.as_slice()))
            } else {
                None
            };

            let mut state = self.state.lock().unwrap();
            if state.shutdown || generation != state.generation {
                continue;
            }
            if let Some((timestamp, pixels)) = sample {
                let token = state.requests.pop_front().flatten();
                if let Err(error) = self.deliver(timestamp, pixels, token.as_ref()) {
                    let _ = unsafe {
                        self.events.0.QueueEventParamVar(
                            MEError.0 as u32,
                            &GUID::zeroed(),
                            error.code(),
                            ptr::null(),
                        )
                    };
                }
                last_output = timestamp;
                if capture.is_some() {
                    last_live = timestamp;
                }
            } else {
                let _ = self
                    .changed
                    .wait_timeout(state, Duration::from_millis(2))
                    .unwrap();
            }
        }
    }

    fn deliver(&self, timestamp: i64, pixels: &[u8], token: Option<&Mta<IUnknown>>) -> Result<()> {
        unsafe {
            let buffer = MFCreate2DMediaBuffer(
                WIDTH as u32,
                HEIGHT as u32,
                u32::from_le_bytes(*b"NV12"),
                false,
            )?;
            buffer.cast::<IMF2DBuffer>()?.ContiguousCopyFrom(pixels)?;
            buffer.SetCurrentLength(pixels.len() as u32)?;
            let sample = MFCreateSample()?;
            sample.AddBuffer(&buffer)?;
            sample.SetSampleTime(timestamp / 100)?;
            sample.SetSampleDuration(FRAME_NS / 100)?;
            if let Some(token) = token {
                sample.SetUnknown(&MFSampleExtension_Token, &token.0)?;
            }
            self.events
                .0
                .QueueEventParamUnk(MEMediaSample.0 as u32, &GUID::zeroed(), S_OK, &sample)
        }
    }
}
