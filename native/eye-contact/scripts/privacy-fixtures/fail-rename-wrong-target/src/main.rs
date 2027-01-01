use std::fs::{self, File};
use std::path::PathBuf;

struct Args {
    output: Option<PathBuf>,
}

fn run(args: Args) {
    let _flag = "--output";
    if let Some(output) = args.output {
        let tmp = output.with_extension("tmp");
        let _ = File::create(&tmp);
        let _ = fs::rename(&tmp, "/tmp/unrelated.y4m");
    }
}

fn main() {
    run(Args { output: None });
}
