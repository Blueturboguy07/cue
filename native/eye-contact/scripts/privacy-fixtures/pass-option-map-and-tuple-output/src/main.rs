use std::env;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

struct PacketWriter<W: Write> {
    inner: W,
}

impl<W: Write> PacketWriter<W> {
    fn write_packet(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.inner.write_all(bytes)
    }
}

fn save(out: &Path) -> io::Result<()> {
    let mut buf = Vec::new();
    let mut pw = PacketWriter { inner: &mut buf };
    pw.write_packet(b"ok")?;
    fs::write(out, &buf)
}

fn main() -> io::Result<()> {
    let mut args = env::args().skip(1);
    let mut input: Option<PathBuf> = None;
    let mut output: Option<PathBuf> = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--input" => input = args.next().map(PathBuf::from),
            "--output" => output = args.next().map(PathBuf::from),
            _ => {}
        }
    }
    match (input.as_deref(), output.as_deref()) {
        (Some(_inp), Some(out)) => save(out)?,
        _ => {
            let _ = output.as_deref().map(|p| save(p));
        }
    }
    Ok(())
}
