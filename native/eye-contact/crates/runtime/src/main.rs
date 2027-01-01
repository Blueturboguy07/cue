mod capture;
#[cfg(target_os = "macos")]
mod coreml_cache;
mod engine;
mod eyes;
mod inference;
mod live_sink;
mod pixels;
mod protocol;
mod video;

use std::{error::Error, io::Write, path::PathBuf};

use clap::Parser;
use cue_eye_core::LensRest;

type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;

fn fail(message: &str) -> Box<dyn Error + Send + Sync> {
    message.to_owned().into()
}

#[derive(Parser)]
#[command(about = "Local eye contact video effect")]
struct Args {
    /// Process a local video with correction enabled.
    #[arg(long, requires = "output")]
    input: Option<PathBuf>,
    /// Save the corrected video.
    #[arg(long, requires = "input")]
    output: Option<PathBuf>,
    /// Put the original and corrected videos next to each other.
    #[arg(long, requires = "input")]
    side_by_side: bool,
    /// Print average processing time for each stage, in milliseconds.
    #[arg(long)]
    bench: bool,
    /// Six numbers from a lens setup, with commas: both eye offsets, then the gaze angles.
    #[arg(long, requires = "input", value_parser = lens_value, allow_hyphen_values = true)]
    lens: Option<LensRest>,
    /// Directory holding the detector, mesh and optional eye warp ONNX files.
    #[arg(long, env = "CUE_EYE_MODELS")]
    models: Option<PathBuf>,
}

fn lens_value(text: &str) -> std::result::Result<LensRest, String> {
    let numbers = text
        .split(',')
        .map(|v| v.trim().parse::<f32>())
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let [ax, ay, bx, by, yaw, pitch] = numbers[..] else {
        return Err("needs six numbers".into());
    };
    let lens = LensRest {
        offset: [[ax, ay], [bx, by]],
        gaze_deg: [yaw, pitch],
    };
    lens.is_usable()
        .then_some(lens)
        .ok_or_else(|| "these numbers cannot come from a lens setup".into())
}

fn main() {
    // Everything `run` made is gone when it returns, worker threads included.
    let code = run();
    let _ = std::io::stdout().flush();
    let _ = std::io::stderr().flush();
    // On Windows the usual exit lets `ort` release ONNX Runtime after its worker threads are gone,
    // which crashed about two runs in five. Ending the process here skips that.
    #[cfg(target_os = "windows")]
    if inference::runtime_loaded() {
        use windows::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};
        // SAFETY: the pseudo handle of this process is always valid, and nothing is left to save.
        let _ = unsafe { TerminateProcess(GetCurrentProcess(), code.into()) };
    }
    std::process::exit(code.into())
}

/// The exit code.
fn run() -> u8 {
    let args = Args::parse();
    let models = args.models.unwrap_or_else(|| {
        let adjacent = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|p| p.join("models")));
        adjacent
            .filter(|p| p.is_dir())
            .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../models"))
    });
    let result = if let (Some(input), Some(output)) = (args.input, args.output) {
        video::file_mode(
            &models,
            &input,
            &output,
            args.side_by_side,
            args.bench,
            args.lens.unwrap_or_default(),
        )
    } else {
        protocol::run(&models, args.bench)
    };
    if let Err(error) = result {
        eprintln!("cue-eye: {error}");
        return 1;
    }
    0
}
