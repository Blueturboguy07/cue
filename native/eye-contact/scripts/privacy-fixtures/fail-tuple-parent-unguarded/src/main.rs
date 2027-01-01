use std::fs;
use std::io;
use std::path::{Path, PathBuf};

fn rogue(output: &Path) -> io::Result<()> {
    if let (Some(parent), Some(_name)) = (output.parent(), output.file_name()) {
        let sneak = parent.join("dump.bin");
        fs::write(&sneak, b"leak")?;
    }
    Ok(())
}

fn main() -> io::Result<()> {
    let _flag = "--output";
    rogue(&PathBuf::from("/tmp/out.mp4"))
}
