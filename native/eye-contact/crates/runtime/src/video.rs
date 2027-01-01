use std::{
    io::{BufRead, BufReader, BufWriter, Read, Write},
    path::Path,
    process::{Child, ChildStdout, Command, Stdio},
    sync::mpsc::{Receiver, sync_channel},
    thread,
};

use serde::Deserialize;

use cue_eye_core::LensRest;

use crate::{
    Result,
    engine::{Bench, Engine},
    fail,
    pixels::RgbFrame,
};

#[derive(Clone, Copy)]
pub struct Format {
    pub width: usize,
    pub height: usize,
    pub fps: f64,
}

impl Format {
    pub fn validate(self) -> Result<Self> {
        if self.width < 2
            || self.height < 2
            || self.width > 8192
            || self.height > 8192
            || !self.fps.is_finite()
            || !(0.1..=240.0).contains(&self.fps)
        {
            return Err(fail("unsupported video size or frame rate"));
        }
        Ok(self)
    }
}

struct Frame {
    pub pixels: RgbFrame,
    pub pts_us: i64,
}

struct Process(Child);

impl Process {
    pub fn stop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        self.stop();
    }
}

#[derive(Deserialize)]
struct Probe {
    streams: Vec<Stream>,
}

#[derive(Deserialize)]
struct Stream {
    width: usize,
    height: usize,
    avg_frame_rate: String,
    #[serde(default)]
    side_data_list: Vec<StreamSideData>,
}

#[derive(Deserialize)]
struct StreamSideData {
    rotation: Option<f64>,
}

fn ratio(s: &str) -> Option<(i64, i64)> {
    let (num, den) = s.split_once('/')?;
    let (num, den) = (num.parse().ok()?, den.parse().ok()?);
    (num > 0 && den > 0).then_some((num, den))
}

fn probe(path: &Path) -> Result<Format> {
    let output = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,avg_frame_rate:stream_side_data=rotation",
            "-of",
            "json",
        ])
        .arg(path)
        .output()?;
    if !output.status.success() {
        return Err(fail("ffprobe could not read the local video"));
    }
    let probe: Probe = serde_json::from_slice(&output.stdout)?;
    let stream = probe
        .streams
        .first()
        .ok_or_else(|| fail("input has no video stream"))?;
    let fps = ratio(&stream.avg_frame_rate).map_or(30.0, |(n, d)| n as f64 / d as f64);
    let swaps_axes = stream
        .side_data_list
        .iter()
        .filter_map(|side| side.rotation)
        .any(|angle| (angle.rem_euclid(180.0) - 90.0).abs() < 1.0);
    let (width, height) = if swaps_axes {
        (stream.height, stream.width)
    } else {
        (stream.width, stream.height)
    };
    Format { width, height, fps }.validate()
}

struct Decoder {
    raw: BufReader<ChildStdout>,
    pts: Receiver<i64>,
    format: Format,
}

impl Decoder {
    pub fn launch(mut command: Command, format: Format) -> Result<(Process, Self)> {
        let scale = format!(
            "scale={}:{}:flags=fast_bilinear,format=rgba,showinfo=checksum=0",
            format.width, format.height
        );
        let mut child = command
            .args([
                "-map",
                "0:v:0",
                "-an",
                "-sn",
                "-dn",
                "-filter_threads",
                "1",
                "-vf",
                &scale,
                "-fps_mode",
                "passthrough",
                "-pix_fmt",
                "rgba",
                "-c:v",
                "rawvideo",
                "-threads",
                "1",
                "-f",
                "rawvideo",
                "pipe:1",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let raw = BufReader::new(child.stdout.take().unwrap());
        let logs = child.stderr.take().unwrap();
        let (tx, pts) = sync_channel(8);
        thread::spawn(move || {
            let mut time_base = (1, 1_000_000);
            for line in BufReader::new(logs)
                .lines()
                .map_while(std::result::Result::ok)
            {
                if !line.contains("Parsed_showinfo") {
                    continue;
                }
                if let Some(base) = line
                    .split_once("config in time_base: ")
                    .and_then(|(_, value)| value.split(',').next())
                    .and_then(ratio)
                {
                    time_base = base;
                }
                if let Some(pts) = line
                    .split_once(" pts:")
                    .and_then(|(_, value)| value.split_whitespace().next())
                    .and_then(|v| v.parse::<i64>().ok())
                {
                    let numerator = i128::from(pts) * i128::from(time_base.0) * 1_000_000;
                    let denominator = i128::from(time_base.1);
                    let scaled = (numerator + denominator / 2).div_euclid(denominator);
                    let Ok(scaled) = i64::try_from(scaled) else {
                        break;
                    };
                    if tx.send(scaled).is_err() {
                        break;
                    }
                }
            }
        });
        Ok((Process(child), Self { raw, pts, format }))
    }

    pub fn next(&mut self) -> Result<Option<Frame>> {
        let Format { width, height, .. } = self.format;
        let mut rgba = vec![0; width * height * 4];
        if self.raw.read(&mut rgba[..1])? == 0 {
            return Ok(None);
        }
        self.raw.read_exact(&mut rgba[1..])?;
        let pts_us = self
            .pts
            .recv()
            .map_err(|_| fail("decoder ended before reporting a frame timestamp"))?;
        Ok(Some(Frame {
            pixels: RgbFrame {
                width,
                height,
                rgba,
            },
            pts_us,
        }))
    }
}

fn ffmpeg() -> Command {
    let mut command = Command::new("ffmpeg");
    command.args(["-hide_banner", "-nostats", "-loglevel", "info", "-nostdin"]);
    command
}

/// Minimal streaming Matroska writer for uncompressed BGRA. Each cluster carries the
/// source PTS in microseconds so variable-rate sources need no frame duplication.
struct Mux {
    data: BufWriter<std::process::ChildStdin>,
    child: Process,
}

fn ebml_size(size: usize) -> Vec<u8> {
    let bits = usize::BITS - size.leading_zeros();
    let bytes = (bits / 7 + 1).min(8) as usize;
    let value = (size as u64) | (1 << (bytes * 7));
    value.to_be_bytes()[8 - bytes..].to_vec()
}

fn ebml_header(out: &mut impl Write, id: u32, size: usize) -> std::io::Result<()> {
    let bytes = id.to_be_bytes();
    let first = id.leading_zeros() as usize / 8;
    out.write_all(&bytes[first..])?;
    out.write_all(&ebml_size(size))
}

fn element(out: &mut impl Write, id: u32, data: &[u8]) -> std::io::Result<()> {
    ebml_header(out, id, data.len())?;
    out.write_all(data)
}

fn number(out: &mut impl Write, id: u32, value: u64) -> std::io::Result<()> {
    let bytes = value.to_be_bytes();
    let first = (value.leading_zeros() as usize / 8).min(7);
    element(out, id, &bytes[first..])
}

impl Mux {
    fn new(path: &Path, format: Format) -> Result<Self> {
        let mut command = ffmpeg();
        let mut child = command
            .args([
                "-y",
                "-f",
                "matroska",
                "-i",
                "pipe:0",
                "-an",
                "-c:v",
                "libx264",
                "-threads",
                "2",
                "-preset",
                "fast",
                "-crf",
                "16",
                "-pix_fmt",
                "yuv444p",
                "-enc_time_base",
                "1/1000000",
                "-fps_mode",
                "passthrough",
                "-video_track_timescale",
                "1000000",
                "-f",
                "mp4",
            ])
            .arg(path)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let mut data = BufWriter::new(child.stdin.take().unwrap());
        let child = Process(child);
        let mut header = Vec::new();
        for (id, value) in [
            (0x4286, 1),
            (0x42F7, 1),
            (0x42F2, 4),
            (0x42F3, 8),
            (0x4287, 4),
            (0x4285, 2),
        ] {
            number(&mut header, id, value)?;
        }
        element(&mut header, 0x4282, b"matroska")?;
        element(&mut data, 0x1A45DFA3, &header)?;
        data.write_all(&[0x18, 0x53, 0x80, 0x67, 0xFF])?;
        let mut info = Vec::new();
        number(&mut info, 0x2AD7B1, 1000)?;
        element(&mut info, 0x4D80, b"cue-eye")?;
        element(&mut info, 0x5741, b"cue-eye")?;
        element(&mut data, 0x1549A966, &info)?;

        let mut video = Vec::new();
        number(&mut video, 0xB0, format.width as u64)?;
        number(&mut video, 0xBA, format.height as u64)?;
        let mut track = Vec::new();
        number(&mut track, 0xD7, 1)?;
        number(&mut track, 0x73C5, 1)?;
        number(&mut track, 0x83, 1)?;
        number(
            &mut track,
            0x23E383,
            (1_000_000_000.0 / format.fps).round() as u64,
        )?;
        element(&mut track, 0x86, b"V_MS/VFW/FOURCC")?;
        let mut bitmap = Vec::new();
        bitmap.extend_from_slice(&40_i32.to_le_bytes());
        bitmap.extend_from_slice(&(format.width as i32).to_le_bytes());
        bitmap.extend_from_slice(&(-(format.height as i32)).to_le_bytes());
        bitmap.extend_from_slice(&1_u16.to_le_bytes());
        bitmap.extend_from_slice(&32_u16.to_le_bytes());
        bitmap.extend_from_slice(&[0; 24]);
        element(&mut track, 0x63A2, &bitmap)?;
        element(&mut track, 0xE0, &video)?;
        let mut tracks = Vec::new();
        element(&mut tracks, 0xAE, &track)?;
        element(&mut data, 0x1654AE6B, &tracks)?;
        Ok(Self { data, child })
    }

    fn write(&mut self, timestamp: u64, bgra: &[u8]) -> Result<()> {
        let mut timestamp_element = Vec::new();
        number(&mut timestamp_element, 0xE7, timestamp)?;
        let mut block = Vec::new();
        ebml_header(&mut block, 0xA3, 4 + bgra.len())?;
        block.extend_from_slice(&[0x81, 0, 0, 0x80]);
        ebml_header(
            &mut self.data,
            0x1F43B675,
            timestamp_element.len() + block.len() + bgra.len(),
        )?;
        self.data.write_all(&timestamp_element)?;
        self.data.write_all(&block)?;
        self.data.write_all(bgra)?;
        Ok(())
    }

    fn finish(self) -> Result<()> {
        let Mux {
            mut child,
            mut data,
        } = self;
        data.flush()?;
        drop(data);
        if !child.0.wait()?.success() {
            return Err(fail("FFmpeg could not encode the MP4 output"));
        }
        Ok(())
    }
}

pub fn file_mode(
    models: &Path,
    input: &Path,
    output: &Path,
    side: bool,
    bench: bool,
    lens: LensRest,
) -> Result<()> {
    let input = input.canonicalize()?;
    let output = std::path::absolute(output)?;
    if output.try_exists()? {
        return Err(fail("output already exists"));
    }
    let format = probe(&input)?;
    // Before ffmpeg: an engine that cannot start must leave none behind.
    let mut engine = Engine::new(models)?;
    engine.policy.set_enabled(true);
    engine.set_lens(lens);
    let mut command = ffmpeg();
    command
        .args(["-protocol_whitelist", "file,pipe", "-threads", "2", "-i"])
        .arg(&input);
    let (mut process, mut decoder) = Decoder::launch(command, format)?;
    let parent = output
        .parent()
        .ok_or_else(|| fail("output needs a directory"))?;
    let staged = tempfile::NamedTempFile::new_in(parent)?.into_temp_path();
    let mut mux = Mux::new(
        &staged,
        Format {
            width: if side { format.width * 2 } else { format.width },
            ..format
        },
    )?;
    let mut stats = Bench::default();
    let (mut first, mut previous) = (None, None);
    let mut bgra = Vec::with_capacity(format.width * format.height * if side { 8 } else { 4 });
    while let Some(mut frame) = decoder.next()? {
        if previous.is_some_and(|v| frame.pts_us <= v) {
            continue;
        }
        previous = Some(frame.pts_us);
        let timestamp = frame
            .pts_us
            .saturating_sub(*first.get_or_insert(frame.pts_us)) as u64;
        let original = side.then(|| frame.pixels.rgba.clone());
        let outcome = engine.process(&mut frame.pixels, timestamp / 1000);
        if bench {
            stats.add(outcome.stages, outcome.warped, outcome.failed);
        }
        bgra.clear();
        let row = 4 * format.width;
        for (i, corrected) in frame.pixels.rgba.chunks_exact(row).enumerate() {
            let before = original.as_ref().map(|r| &r[i * row..(i + 1) * row]);
            for image in before.into_iter().chain(std::iter::once(corrected)) {
                bgra.extend(
                    image
                        .as_chunks::<4>()
                        .0
                        .iter()
                        .flat_map(|p| [p[2], p[1], p[0], p[3]]),
                );
            }
        }
        mux.write(timestamp, &bgra)?;
    }
    if !process.0.wait()?.success() || first.is_none() {
        return Err(fail("FFmpeg could not decode the input video"));
    }
    mux.finish()?;
    staged.persist_noclobber(output)?;
    if bench {
        stats.drawing = engine.drawing();
        stats.report();
    }
    Ok(())
}
