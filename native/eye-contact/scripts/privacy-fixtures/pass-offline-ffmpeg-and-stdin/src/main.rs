mod video;

use std::env;
use std::path::PathBuf;

fn run_live() {
    let _cmd = "list_cameras";
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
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
    if let (Some(inp), Some(out)) = (input.as_deref(), output.as_deref()) {
        video::transcode(inp, out)?;
        return Ok(());
    }
    run_live();
    Ok(())
}
