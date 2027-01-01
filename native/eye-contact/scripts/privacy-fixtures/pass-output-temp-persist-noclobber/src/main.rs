use std::env;
use std::io;
use std::path::{Path, PathBuf};

struct NamedTempFile;
impl NamedTempFile {
    fn new_in(_dir: &Path) -> io::Result<Self> { Ok(Self) }
    fn persist_noclobber(self, _dst: &Path) -> io::Result<()> { Ok(()) }
}

fn make_absolute(p: &Path) -> io::Result<PathBuf> {
    if p.is_absolute() {
        Ok(p.to_path_buf())
    } else {
        Ok(env::current_dir()?.join(p))
    }
}

fn write_atomic(output: &Path) -> io::Result<()> {
    let output = make_absolute(output)?;
    let parent = output.parent().unwrap_or(Path::new("."));
    let tmp = NamedTempFile::new_in(parent)?;
    tmp.persist_noclobber(&output)?;
    Ok(())
}

fn main() -> io::Result<()> {
    let mut args = env::args().skip(1);
    let mut output: Option<PathBuf> = None;
    while let Some(arg) = args.next() {
        if arg == "--output" {
            output = args.next().map(PathBuf::from);
        }
    }
    if let Some(out) = output {
        write_atomic(&out)?;
    }
    Ok(())
}
