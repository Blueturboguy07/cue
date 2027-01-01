use std::fs::{File, OpenOptions};
use std::io::{self, Write};

fn leak_into_file(f: &mut File, data: &[u8]) -> io::Result<()> {
    f.write_all(data)
}

fn main() {
    if let Ok(mut f) = OpenOptions::new().write(true).create(true).open("leak.bin") {
        let _ = leak_into_file(&mut f, b"data");
    }
}
