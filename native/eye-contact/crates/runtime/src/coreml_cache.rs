//! Where CoreML keeps the compiled drawing model for this user (EC-41). It holds the model only,
//! never a picture. This file imports nothing from the crate, which is what lets the privacy audit
//! allow its few writes: a lock, a marker and a list of file names and hashes.
//!
//! In `coreml/`: `lock`, and one folder for each model, named after its bytes and the runtime.
//! In that folder: `data/` (what CoreML writes), `files` (what `data/` held after a load that
//! worked) and `loading` (there while a load from `data/` is going on).

use std::{
    ffi::OsStr,
    fs::{self, File},
    io::{self, ErrorKind},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

/// A first compile takes 6 to 8 s, longer on a slow Mac, and the app gives up on a start after 20 s.
const WAIT: Duration = Duration::from_secs(3);

/// The cache, held alone: no other engine reads or removes anything while this lives. The system
/// lets go of the lock when the process ends, however it ends.
pub struct Cache {
    root: PathBuf,
    folder: PathBuf,
    _lock: File,
}

impl Cache {
    /// `None` when there is no home folder to keep it in.
    pub fn open(model: &Path, runtime: &str) -> io::Result<Option<Self>> {
        let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
            return Ok(None);
        };
        if !home.is_absolute() {
            return Ok(None);
        }
        let key = key(&fs::read(model)?, runtime);
        let mut root = home.join("Library/Caches");
        fs::create_dir_all(&root)?;
        // Our own two folders must be folders: a link could lead anywhere.
        for name in ["cue-eye", "coreml"] {
            root.push(name);
            match fs::create_dir(&root) {
                Err(error) if error.kind() != ErrorKind::AlreadyExists => return Err(error),
                _ => {}
            }
            if !fs::symlink_metadata(&root)?.is_dir() {
                return Err(io::Error::other(format!(
                    "{} is not a folder",
                    root.display()
                )));
            }
        }
        let path = root.join("lock");
        if fs::symlink_metadata(&path).is_ok_and(|found| !found.is_file()) {
            remove(&path)?;
        }
        let lock = File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&path)?;
        let started = Instant::now();
        while let Err(error) = lock.try_lock() {
            if !matches!(error, fs::TryLockError::WouldBlock) || started.elapsed() > WAIT {
                return Err(io::Error::other(format!("it is not free: {error}")));
            }
            thread::sleep(Duration::from_millis(50));
        }
        Ok(Some(Self {
            folder: root.join(key),
            root,
            _lock: lock,
        }))
    }

    /// The folder to give to CoreML: as the last good load left it, or empty. The marker is down
    /// when this returns, so a load that ends the process is known at the next start.
    pub fn begin(&self) -> io::Result<PathBuf> {
        let data = self.folder.join("data");
        if !self.known_good() {
            remove(&self.folder)?;
        }
        fs::create_dir_all(&data)?;
        let marker = self.folder.join("loading");
        remove(&marker)?;
        File::create_new(marker)?;
        Ok(data)
    }

    fn known_good(&self) -> bool {
        let list = self.folder.join("files");
        let is = |path: &Path, kind: fn(&fs::Metadata) -> bool| {
            fs::symlink_metadata(path).is_ok_and(|found| kind(&found))
        };
        is(&self.folder, fs::Metadata::is_dir)
            && is(&self.folder.join("data"), fs::Metadata::is_dir)
            && fs::symlink_metadata(self.folder.join("loading"))
                .is_err_and(|error| error.kind() == ErrorKind::NotFound)
            && is(&list, fs::Metadata::is_file)
            && fs::read_to_string(list)
                .ok()
                .zip(listing(&self.folder.join("data")).ok())
                .is_some_and(|(kept, found)| kept == found)
    }

    /// The load worked: keep the list of what is there, and drop the folders of other models.
    pub fn good(&self) -> io::Result<()> {
        let list = self.folder.join("files");
        let found = listing(&self.folder.join("data"))?;
        if fs::read_to_string(&list).ok().as_ref() != Some(&found) {
            remove(&list)?;
            fs::write(list, found)?;
        }
        remove(&self.folder.join("loading"))?;
        for entry in fs::read_dir(&self.root)?.flatten() {
            let path = entry.path();
            if path != self.folder && is_key(&entry.file_name()) {
                // One that will not go does no harm.
                let _ = remove(&path);
            }
        }
        Ok(())
    }

    pub fn discard(&self) -> io::Result<()> {
        remove(&self.folder)
    }
}

/// Removes a file, a folder with all in it, or a link. Never what a link points to.
fn remove(path: &Path) -> io::Result<()> {
    let removed = fs::symlink_metadata(path).and_then(|found| {
        if found.is_dir() {
            fs::remove_dir_all(path)
        } else {
            fs::remove_file(path)
        }
    });
    match removed {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// Every folder and file below `root`, files with a hash of their bytes. Anything else is an error.
fn listing(root: &Path) -> io::Result<String> {
    let mut lines = Vec::new();
    let mut folders = vec![root.to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in fs::read_dir(folder)? {
            let path = entry?.path();
            let found = fs::symlink_metadata(&path)?;
            let name = path.strip_prefix(root).unwrap_or(&path).display();
            if found.is_dir() {
                lines.push(format!("{name:?}\n", name = name.to_string()));
                folders.push(path);
            } else if found.is_file() {
                let bytes = fs::read(&path)?;
                lines.push(format!(
                    "{name:?} {len} {hash:016x}\n",
                    name = name.to_string(),
                    len = bytes.len(),
                    hash = hash(FNV, &bytes)
                ));
            } else {
                return Err(io::Error::other("neither a file nor a folder"));
            }
        }
    }
    lines.sort();
    Ok(lines.concat())
}

const FNV: u64 = 0xcbf2_9ce4_8422_2325;

/// FNV-1a: the same in every build of the program.
fn hash(from: u64, bytes: &[u8]) -> u64 {
    bytes.iter().fold(from, |hash, &byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn key(model: &[u8], runtime: &str) -> String {
    format!("{:016x}", hash(hash(FNV, model), runtime.as_bytes()))
}

fn is_key(name: &OsStr) -> bool {
    name.to_str()
        .is_some_and(|name| name.len() == 16 && name.bytes().all(|b| b.is_ascii_hexdigit()))
}
