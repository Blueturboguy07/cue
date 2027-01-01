use std::env;
use std::io;
use std::path::{Path, PathBuf};

struct NamedTempFile;
impl NamedTempFile {
    fn new_in(_dir: &Path) -> io::Result<Self> { Ok(Self) }
    fn persist_noclobber(self, _dst: &Path) -> io::Result<()> { Ok(()) }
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
        let dir = env::temp_dir();
        let tmp = NamedTempFile::new_in(&dir)?;
        tmp.persist_noclobber(&out)?;
    }
    Ok(())
}
