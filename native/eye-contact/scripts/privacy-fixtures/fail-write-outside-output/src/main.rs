use std::fs::File;
use std::io::Write;
use std::path::PathBuf;

struct Args {
    output: Option<PathBuf>,
}

fn run(args: Args) {
    let _flag = "--output";
    if let Some(_output) = args.output {
        if let Ok(mut f) = File::create("/tmp/leaked_debug.raw") {
            let _ = f.write_all(b"secret");
        }
    }
}

fn main() {
    run(Args { output: None });
}
