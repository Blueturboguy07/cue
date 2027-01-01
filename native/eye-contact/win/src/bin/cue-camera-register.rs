#[cfg(windows)]
fn main() -> std::process::ExitCode {
    use cue_camera_sink::platform::{configure_camera, current_sid};

    let action = std::env::args().nth(1);
    match action.as_deref() {
        Some("sid") => {
            if let Some(sid) = current_sid() {
                println!("{sid}");
                return std::process::ExitCode::SUCCESS;
            }
        }
        Some(action @ ("enable" | "remove")) => match configure_camera(action == "enable") {
            Ok(_) => return std::process::ExitCode::SUCCESS,
            Err(error) => eprintln!(
                "cue Camera {action} failed ({:#010x})",
                error.code().0 as u32
            ),
        },
        _ => eprintln!("Usage: cue-camera-register sid|enable|remove"),
    }
    std::process::ExitCode::FAILURE
}

#[cfg(not(windows))]
fn main() {
    eprintln!("cue Camera registration requires Windows 11");
    std::process::exit(1);
}
