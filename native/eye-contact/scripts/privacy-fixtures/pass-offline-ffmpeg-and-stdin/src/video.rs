use std::io::{BufWriter, Write};
use std::path::Path;
use std::process::{Command, Stdio};

pub fn transcode(input: &Path, output: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let _probe = Command::new("ffprobe")
        .arg(input)
        .output()?;
    let mut child = Command::new("ffmpeg")
        .arg("-i")
        .arg("pipe:0")
        .arg(output)
        .stdin(Stdio::piped())
        .spawn()?;
    if let Some(stdin) = child.stdin.take() {
        let mut writer = BufWriter::new(stdin);
        writer.write_all(&[16u8; 4])?;
        writer.write_all(&[128u8; 2])?;
        writer.write_all(&[128u8; 2])?;
    }
    let _ = child.wait()?;
    Ok(())
}
