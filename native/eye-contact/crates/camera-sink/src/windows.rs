use std::{
    fmt::Write,
    mem::{size_of, size_of_val},
    ptr, slice,
    sync::{
        atomic::{compiler_fence, Ordering},
        OnceLock,
    },
};
use windows::{
    core::{w, Result as WinResult, PCWSTR, PWSTR},
    Win32::{
        Foundation::{
            CloseHandle, GetLastError, LocalFree, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND,
            E_ACCESSDENIED, E_INVALIDARG, HANDLE, HLOCAL, INVALID_HANDLE_VALUE, RPC_E_CHANGED_MODE,
            WAIT_ABANDONED, WAIT_OBJECT_0,
        },
        Media::MediaFoundation::*,
        Security::{
            Authorization::{
                ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            },
            Cryptography::{BCryptHash, BCRYPT_SHA256_ALG_HANDLE},
            GetTokenInformation, TokenUser, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY,
            TOKEN_USER,
        },
        System::{
            Com::{CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_MULTITHREADED},
            Memory::{
                CreateFileMappingW, MapViewOfFile, OpenFileMappingW, UnmapViewOfFile, FILE_MAP,
                FILE_MAP_READ, FILE_MAP_WRITE, MEMORY_MAPPED_VIEW_ADDRESS, PAGE_READWRITE,
            },
            Performance::{QueryPerformanceCounter, QueryPerformanceFrequency},
            Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RRF_SUBKEY_WOW6464KEY},
            Threading::{
                CreateMutexW, GetCurrentProcess, OpenMutexW, OpenProcessToken, ReleaseMutex,
                WaitForSingleObject, MUTEX_MODIFY_STATE, SYNCHRONIZATION_SYNCHRONIZE,
            },
        },
    },
};

use crate::{Error, Status, Viewer, FRAME_BYTES, STALE_NS};

const SOURCE_ID: PCWSTR = w!("{5FD5F1DE-B436-43A0-A7E2-C1B993322DC7}");
const CONFIG: PCWSTR = w!("SOFTWARE\\Publik\\cue Camera");
const MAPPING_BYTES: usize = size_of::<i64>() + FRAME_BYTES;

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0]).collect()
}

pub fn owner_sid() -> Option<String> {
    let mut buffer = [0u16; 192];
    let mut bytes = size_of_val(&buffer) as u32;
    unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            CONFIG,
            w!("OwnerSid"),
            RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY,
            None,
            Some(buffer.as_mut_ptr().cast()),
            Some(&mut bytes),
        )
        .ok()
        .ok()?;
    }
    let sid = String::from_utf16(buffer.split(|value| *value == 0).next()?).ok()?;
    let fields = sid.strip_prefix("S-1-")?;
    if fields
        .split('-')
        .all(|field| !field.is_empty() && field.bytes().all(|byte| byte.is_ascii_digit()))
    {
        Some(sid)
    } else {
        None
    }
}

pub fn current_sid() -> Option<String> {
    unsafe {
        let mut handle = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut handle).ok()?;
        let token = Handle(handle);
        let mut bytes = 0;
        let _ = GetTokenInformation(token.0, TokenUser, None, 0, &mut bytes);
        if bytes < size_of::<TOKEN_USER>() as u32 || bytes > 65536 {
            return None;
        }
        let mut buffer = vec![0usize; (bytes as usize).div_ceil(size_of::<usize>())];
        GetTokenInformation(
            token.0,
            TokenUser,
            Some(buffer.as_mut_ptr().cast()),
            bytes,
            &mut bytes,
        )
        .ok()?;
        let user = &*buffer.as_ptr().cast::<TOKEN_USER>();
        let mut sid = PWSTR::null();
        ConvertSidToStringSidW(user.User.Sid, &mut sid).ok()?;
        let text = sid.to_string().ok();
        LocalFree(Some(HLOCAL(sid.0.cast())));
        text
    }
}

pub fn status() -> Status {
    match owner_sid() {
        Some(owner) if current_sid().as_deref() == Some(owner.as_str()) => Status::Ready,
        Some(_) => Status::NeedsApproval,
        None => Status::NotInstalled,
    }
}

/// Fingerprint the OS-assigned device link. A different current-user
/// camera registration of this class must use a different frame slot.
pub fn camera_instance(attributes: &IMFAttributes) -> WinResult<String> {
    let mut link = PWSTR::null();
    let mut length = 0;
    let name = unsafe {
        attributes.GetAllocatedString(
            &MF_DEVSOURCE_ATTRIBUTE_SOURCE_TYPE_VIDCAP_SYMBOLIC_LINK,
            &mut link,
            &mut length,
        )?;
        let text = if !link.is_null() && (1..=1024).contains(&length) {
            String::from_utf16(slice::from_raw_parts(link.0, length as usize)).ok()
        } else {
            None
        };
        CoTaskMemFree(Some(link.0.cast()));
        text
    }
    .ok_or(E_INVALIDARG)?;

    let mut bytes = [0u8; 32];
    unsafe {
        BCryptHash(
            BCRYPT_SHA256_ALG_HANDLE,
            None,
            name.to_ascii_lowercase().as_bytes(),
            &mut bytes,
        )
    }
    .ok()?;
    let mut fingerprint = String::with_capacity(64);
    for byte in bytes {
        write!(fingerprint, "{byte:02x}").expect("write to String");
    }
    Ok(fingerprint)
}

/// Run Media Foundation registration under the current interactive owner's token.
pub fn configure_camera(enable: bool) -> WinResult<Option<String>> {
    let owner = owner_sid();
    if owner.is_none() || owner != current_sid() {
        return Err(E_ACCESSDENIED.into());
    }
    unsafe {
        let initialized = CoInitializeEx(None, COINIT_MULTITHREADED);
        if initialized != RPC_E_CHANGED_MODE {
            initialized.ok()?;
        }
        let result = (|| {
            MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET)?;
            let result = (|| {
                let camera = MFCreateVirtualCamera(
                    MFVirtualCameraType_SoftwareCameraSource,
                    MFVirtualCameraLifetime_System,
                    MFVirtualCameraAccess_CurrentUser,
                    w!("cue Camera"),
                    SOURCE_ID,
                    None,
                )?;
                if enable {
                    camera.Start(None)?;
                    camera_instance(&camera).map(Some)
                } else {
                    camera.Remove()?;
                    Ok(None)
                }
            })();
            let shutdown = MFShutdown();
            result.and_then(|value| shutdown.map(|()| value))
        })();
        if initialized.is_ok() {
            CoUninitialize();
        }
        result
    }
}

pub fn host_time_ns() -> i64 {
    static FREQUENCY: OnceLock<i64> = OnceLock::new();
    let frequency = *FREQUENCY.get_or_init(|| {
        let mut value = 0;
        unsafe { QueryPerformanceFrequency(&mut value) }
            .expect("Windows performance counter frequency");
        value
    });
    let mut count = 0;
    unsafe { QueryPerformanceCounter(&mut count) }.expect("Windows performance counter");
    (i128::from(count) * 1_000_000_000 / i128::from(frequency)) as i64
}

struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

struct Descriptor(PSECURITY_DESCRIPTOR);
impl Descriptor {
    fn new(sddl: &str) -> Option<Self> {
        let mut sd = PSECURITY_DESCRIPTOR::default();
        let sddl = wide(sddl);
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                PCWSTR(sddl.as_ptr()),
                1,
                &mut sd,
                None,
            )
            .ok()?;
        }
        Some(Self(sd))
    }

    fn attributes(&self) -> SECURITY_ATTRIBUTES {
        SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: self.0 .0,
            bInheritHandle: false.into(),
        }
    }
}

impl Drop for Descriptor {
    fn drop(&mut self) {
        unsafe { LocalFree(Some(HLOCAL(self.0 .0))) };
    }
}

fn object_name(sid: &str, kind: &str) -> Vec<u16> {
    wide(&format!("Global\\Publik.cue.Camera.v1.{sid}.{kind}"))
}

struct Lock<'a>(&'a Handle);

impl<'a> Lock<'a> {
    fn try_new(handle: &'a Handle) -> Option<(Self, bool)> {
        match unsafe { WaitForSingleObject(handle.0, 0) } {
            WAIT_OBJECT_0 => Some((Self(handle), false)),
            WAIT_ABANDONED => Some((Self(handle), true)),
            _ => None,
        }
    }
}

impl Drop for Lock<'_> {
    fn drop(&mut self) {
        let _ = unsafe { ReleaseMutex(self.0 .0) };
    }
}

struct Mapping {
    view: MEMORY_MAPPED_VIEW_ADDRESS,
    _section: Handle,
    mutex: Handle,
}

impl Mapping {
    fn open(sid: &str, instance: &str, write: bool, create: bool) -> Option<Self> {
        let section_name = object_name(instance, "Frame");
        let mutex_name = object_name(instance, "Lock");
        let section_name = PCWSTR(section_name.as_ptr());
        let mutex_name = PCWSTR(mutex_name.as_ptr());
        let access = if write { FILE_MAP_WRITE } else { FILE_MAP_READ };
        unsafe {
            let mutex_access = SYNCHRONIZATION_SYNCHRONIZE | MUTEX_MODIFY_STATE;
            let mutex = OpenMutexW(mutex_access, false, mutex_name)
                .ok()
                .or_else(|| {
                    if !create {
                        return None;
                    }
                    let descriptor = Descriptor::new(&format!(
                        "D:P(A;;GA;;;SY)(A;;GA;;;LS)(A;;0x100001;;;{sid})"
                    ))?;
                    CreateMutexW(Some(&descriptor.attributes()), false, mutex_name).ok()
                })?;
            let mutex = Handle(mutex);
            let section = OpenFileMappingW(access.0, false, section_name)
                .ok()
                .or_else(|| {
                    if !create {
                        return None;
                    }
                    let descriptor = Descriptor::new(&format!(
                        "D:P(A;;GA;;;SY)(A;;0x0004;;;LS)(A;;0x0006;;;{sid})"
                    ))?;
                    CreateFileMappingW(
                        INVALID_HANDLE_VALUE,
                        Some(&descriptor.attributes()),
                        PAGE_READWRITE,
                        0,
                        MAPPING_BYTES as u32,
                        section_name,
                    )
                    .ok()
                    .or_else(|| {
                        // CreateFileMapping requests full access if another reader won the race.
                        OpenFileMappingW(access.0, false, section_name).ok()
                    })
                })?;
            let section = Handle(section);
            let view = MapViewOfFile(section.0, FILE_MAP(access.0), 0, 0, MAPPING_BYTES);
            if view.Value.is_null() {
                return None;
            }
            Some(Self {
                view,
                _section: section,
                mutex,
            })
        }
    }
}

impl Drop for Mapping {
    fn drop(&mut self) {
        let _ = unsafe { UnmapViewOfFile(self.view) };
    }
}

pub struct Sender {
    sid: String,
    instance: String,
    published: bool,
    // The named object disappears on process exit. Only one helper may publish.
    _writer: Handle,
}

impl Sender {
    pub fn open() -> Result<Self, Error> {
        let sid = owner_sid().ok_or(Error::Unavailable(Status::NotInstalled))?;
        if current_sid().as_deref() != Some(sid.as_str()) {
            return Err(Error::Unavailable(Status::NeedsApproval));
        }
        let name = object_name(&sid, "Writer");
        let descriptor =
            Descriptor::new(&format!("D:P(A;;GA;;;SY)(A;;GA;;;{sid})")).ok_or(Error::Transport)?;
        let writer =
            unsafe { CreateMutexW(Some(&descriptor.attributes()), false, PCWSTR(name.as_ptr())) }
                .map_err(|_| Error::Transport)?;
        let exists = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
        let writer = Handle(writer);
        if exists {
            return Err(Error::Busy);
        }
        let instance = configure_camera(true)
            .map_err(|error| {
                if error.code() == E_ACCESSDENIED {
                    Error::Unavailable(Status::NeedsApproval)
                } else {
                    Error::Transport
                }
            })?
            .ok_or(Error::Transport)?;
        Ok(Self {
            sid,
            instance,
            published: false,
            _writer: writer,
        })
    }

    pub fn viewer(&self) -> Result<Viewer, Error> {
        let name = object_name(&self.instance, "Frame");
        match unsafe { OpenFileMappingW(FILE_MAP_WRITE.0, false, PCWSTR(name.as_ptr())) } {
            Ok(handle) => {
                drop(Handle(handle));
                Ok(Viewer::Attached)
            }
            Err(error) if error.code() == ERROR_FILE_NOT_FOUND.to_hresult() => Ok(Viewer::Waiting),
            Err(_) => Err(Error::Transport),
        }
    }

    pub fn send(&mut self, rgba: &[u8], timestamp_ns: i64) -> Result<bool, Error> {
        // A retained producer mapping would keep the reader's presence signal alive.
        let Some(mapping) = Mapping::open(&self.sid, &self.instance, true, false) else {
            return Ok(false);
        };
        let Some((_lock, _)) = Lock::try_new(&mapping.mutex) else {
            return Ok(false);
        };
        unsafe {
            let stamp = mapping.view.Value.cast::<i64>();
            // An abandoned producer must leave the slot invalid even if a
            // reader already recovered the abandoned mutex before our read.
            stamp.write_volatile(0);
            compiler_fence(Ordering::SeqCst);
            ptr::copy_nonoverlapping(rgba.as_ptr(), stamp.add(1).cast(), FRAME_BYTES);
            compiler_fence(Ordering::SeqCst);
            stamp.write_volatile(timestamp_ns);
        }
        self.published = true;
        Ok(true)
    }
}

impl Drop for Sender {
    fn drop(&mut self) {
        if !self.published {
            return;
        }
        let Some(mapping) = Mapping::open(&self.sid, &self.instance, true, false) else {
            return;
        };
        // The reader holds this lock only for the memory copy.
        let wait = unsafe { WaitForSingleObject(mapping.mutex.0, 20) };
        if matches!(wait, WAIT_OBJECT_0 | WAIT_ABANDONED) {
            let _lock = Lock(&mapping.mutex);
            unsafe { ptr::write_bytes(mapping.view.Value.cast::<u8>(), 0, MAPPING_BYTES) };
        }
    }
}

/// Frame Server's read-only side. Construct and use on its stream worker.
pub struct Reader(Mapping);

impl Reader {
    pub fn open(sid: &str, instance: &str) -> Option<Self> {
        let create = current_sid().as_deref() == Some("S-1-5-19");
        Mapping::open(sid, instance, false, create).map(Self)
    }

    /// Copy a fresh frame and its capture time. stamp is advanced by the caller on delivery.
    pub fn read(&self, after: i64, out: &mut [u8]) -> Option<i64> {
        let (_lock, abandoned) = Lock::try_new(&self.0.mutex)?;
        if abandoned {
            return None;
        }
        let timestamp = unsafe { self.0.view.Value.cast::<i64>().read() };
        let now = host_time_ns();
        if timestamp / 100 <= after / 100 || timestamp > now || now - timestamp >= STALE_NS {
            return None;
        }
        let pixels = unsafe {
            slice::from_raw_parts(self.0.view.Value.cast::<i64>().add(1).cast(), FRAME_BYTES)
        };
        out.copy_from_slice(pixels);
        Some(timestamp)
    }
}
