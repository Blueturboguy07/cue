use std::env;
use std::path::PathBuf;
use std::process::Command;

fn run_live() {
    let _cmd = "list_cameras";
    let _ = Command::new("ffmpeg").arg("-version").status();
}

fn main() {
    let mut args = env::args().skip(1);
    let mut output: Option<PathBuf> = None;
    while let Some(arg) = args.next() {
        if arg == "--output" {
            output = args.next().map(PathBuf::from);
        }
    }
    if let Some(_out) = output {
        return;
    }
    run_live();
}
