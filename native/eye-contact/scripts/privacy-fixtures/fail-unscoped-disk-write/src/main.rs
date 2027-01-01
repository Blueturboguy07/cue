use std::fs;

fn main() {
    let _ = fs::write("leaked_frame.raw", b"rgba");
}
