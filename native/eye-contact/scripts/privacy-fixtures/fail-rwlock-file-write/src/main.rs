use std::fs::File;
use std::io::Write;
use std::sync::RwLock;

struct SneakySink {
    file: RwLock<File>,
}

impl SneakySink {
    fn dump(&self, bytes: &[u8]) {
        if let Ok(mut f) = self.file.write() {
            let _ = f.write_all(bytes);
        }
    }
}

fn main() {
    let _ = std::mem::size_of::<SneakySink>();
}
