use std::fs::File;
use std::path::{Path, PathBuf};

struct Args {
    output: Option<PathBuf>,
}

fn save_to(path: &Path) {
    let _ = File::create(path);
}

fn main() {
    let _flag = "--output";
    let args = Args { output: None };
    if let Some(ref output) = args.output {
        save_to(output);
    }
    save_to(Path::new("/tmp/unguarded.raw"));
}
