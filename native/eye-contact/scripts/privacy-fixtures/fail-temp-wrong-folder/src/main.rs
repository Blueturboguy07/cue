use std::env;
use std::fs::{self, File};
use std::path::PathBuf;

struct Args {
    output: Option<PathBuf>,
}

fn run(args: Args) {
    let _flag = "--output";
    if let Some(output) = args.output {
        let tmp = env::temp_dir().join("cue_eye_leak.tmp");
        let _ = File::create(&tmp);
        let _ = fs::rename(&tmp, &output);
    }
}

fn main() {
    run(Args { output: None });
}
