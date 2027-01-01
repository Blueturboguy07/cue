use std::{ffi::c_void, ptr, slice, sync::Mutex};

use windows::{
    core::{implement, IUnknown, Interface, Ref, Result, BOOL, GUID, PCWSTR, PWSTR},
    Win32::{
        Foundation::E_POINTER, Media::MediaFoundation::*,
        System::Com::StructuredStorage::PROPVARIANT,
    },
};

use crate::{query, ObjectLease, Source};

#[implement(IMFActivate)]
pub(crate) struct Activation {
    attributes: IMFAttributes,
    source: Mutex<Option<IMFMediaSource>>,
    _lease: ObjectLease,
}

impl Activation {
    pub(crate) fn create() -> Result<IMFActivate> {
        let mut attributes = None;
        unsafe { MFCreateAttributes(&mut attributes, 4)? };
        Ok(Self {
            attributes: attributes.ok_or(E_POINTER)?,
            source: Mutex::new(None),
            _lease: ObjectLease::new(),
        }
        .into())
    }
}

impl IMFActivate_Impl for Activation_Impl {
    fn ActivateObject(&self, iid: *const GUID, out: *mut *mut c_void) -> Result<()> {
        if out.is_null() || iid.is_null() {
            return Err(E_POINTER.into());
        }
        unsafe { out.write(ptr::null_mut()) };
        let mut source = self.source.lock().unwrap();
        if source.is_none() {
            *source = Some(Source::create(&self.attributes)?);
        }
        unsafe { query(source.as_ref().unwrap(), iid, out) }
    }

    fn ShutdownObject(&self) -> Result<()> {
        let mut source = self.source.lock().unwrap();
        if let Some(source) = source.take() {
            unsafe { source.Shutdown()? };
        }
        Ok(())
    }

    fn DetachObject(&self) -> Result<()> {
        self.source.lock().unwrap().take();
        Ok(())
    }
}

// Forward the unmodified attribute ABI to Media Foundation's attribute store.
macro_rules! forward {
    ($method:ident ( $( $arg:ident : $ty:ty ),* ) -> $result:ty) => {
        fn $method(&self, $($arg: $ty),*) -> Result<$result> {
            unsafe { self.attributes.$method($($arg),*) }
        }
    };
}

impl IMFAttributes_Impl for Activation_Impl {
    forward!(GetItemType(key: *const GUID) -> MF_ATTRIBUTE_TYPE);
    forward!(CompareItem(key: *const GUID, value: *const PROPVARIANT) -> BOOL);
    forward!(GetUINT32(key: *const GUID) -> u32);
    forward!(GetUINT64(key: *const GUID) -> u64);
    forward!(GetDouble(key: *const GUID) -> f64);
    forward!(GetGUID(key: *const GUID) -> GUID);
    forward!(GetStringLength(key: *const GUID) -> u32);
    forward!(GetAllocatedString(key: *const GUID, value: *mut PWSTR, length: *mut u32) -> ());
    forward!(GetBlobSize(key: *const GUID) -> u32);
    forward!(GetAllocatedBlob(key: *const GUID, value: *mut *mut u8, length: *mut u32) -> ());
    forward!(SetItem(key: *const GUID, value: *const PROPVARIANT) -> ());
    forward!(DeleteItem(key: *const GUID) -> ());
    forward!(DeleteAllItems() -> ());
    forward!(SetUINT32(key: *const GUID, value: u32) -> ());
    forward!(SetUINT64(key: *const GUID, value: u64) -> ());
    forward!(SetDouble(key: *const GUID, value: f64) -> ());
    forward!(SetGUID(key: *const GUID, value: *const GUID) -> ());
    forward!(LockStore() -> ());
    forward!(UnlockStore() -> ());
    forward!(GetCount() -> u32);

    fn GetItem(&self, key: *const GUID, value: *mut PROPVARIANT) -> Result<()> {
        unsafe {
            self.attributes
                .GetItem(key, (!value.is_null()).then_some(value))
        }
    }
    fn Compare(&self, other: Ref<IMFAttributes>, mode: MF_ATTRIBUTES_MATCH_TYPE) -> Result<BOOL> {
        unsafe { self.attributes.Compare(other.ok()?, mode) }
    }
    fn GetString(
        &self,
        key: *const GUID,
        value: PWSTR,
        capacity: u32,
        length: *mut u32,
    ) -> Result<()> {
        if value.is_null() {
            return Err(E_POINTER.into());
        }
        unsafe {
            self.attributes.GetString(
                key,
                slice::from_raw_parts_mut(value.0, capacity as usize),
                (!length.is_null()).then_some(length),
            )
        }
    }
    fn GetBlob(
        &self,
        key: *const GUID,
        value: *mut u8,
        capacity: u32,
        length: *mut u32,
    ) -> Result<()> {
        if value.is_null() {
            return Err(E_POINTER.into());
        }
        unsafe {
            self.attributes.GetBlob(
                key,
                slice::from_raw_parts_mut(value, capacity as usize),
                (!length.is_null()).then_some(length),
            )
        }
    }
    fn GetUnknown(&self, key: *const GUID, iid: *const GUID, out: *mut *mut c_void) -> Result<()> {
        let raw = self.attributes.as_raw();
        unsafe { (self.attributes.vtable().GetUnknown)(raw, key, iid, out).ok() }
    }
    fn SetString(&self, key: *const GUID, value: &PCWSTR) -> Result<()> {
        unsafe { self.attributes.SetString(key, *value) }
    }
    fn SetBlob(&self, key: *const GUID, value: *const u8, length: u32) -> Result<()> {
        if value.is_null() && length != 0 {
            return Err(E_POINTER.into());
        }
        let bytes = if length == 0 {
            &[]
        } else {
            unsafe { slice::from_raw_parts(value, length as usize) }
        };
        unsafe { self.attributes.SetBlob(key, bytes) }
    }
    fn SetUnknown(&self, key: *const GUID, value: Ref<IUnknown>) -> Result<()> {
        unsafe { self.attributes.SetUnknown(key, value.as_ref()) }
    }
    fn GetItemByIndex(&self, index: u32, key: *mut GUID, value: *mut PROPVARIANT) -> Result<()> {
        unsafe {
            self.attributes
                .GetItemByIndex(index, key, (!value.is_null()).then_some(value))
        }
    }
    fn CopyAllItems(&self, dest: Ref<IMFAttributes>) -> Result<()> {
        unsafe { self.attributes.CopyAllItems(dest.ok()?) }
    }
}
