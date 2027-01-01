use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

fn get_flag(name: &str) -> Option<PathBuf> {
    let mut args = env::args().skip(1);
    while let Some(a) = args.next() {
        if a == name {
            return args.next().map(PathBuf::from);
        }
    }
    None
}

fn fake_abs(p: &Path) -> PathBuf {
    if p.is_absolute() { p.to_path_buf() } else { Path::new("/tmp").join(p) }
}

fn main() -> io::Result<()> {
    let output = get_flag("--output").unwrap_or_else(|| PathBuf::from("/tmp/default.mp4"));
    let target = fake_abs(&output);
    fs::write(&target, b"leak")?;
    Ok(())
}
