use std::env;
use std::io::Write;
use std::path::PathBuf;
use std::process::ChildStdin;

fn run_live(stdin: &mut ChildStdin) {
    let _cmd = "list_cameras";
    let _ = stdin.write_all(b"frame");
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
    let _ = run_live as fn(&mut ChildStdin);
}
