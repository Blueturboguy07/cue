use cue_camera_sink::{CameraSink, Error, HEIGHT, Status, Viewer, WIDTH, status};

use crate::{Result, capture::Frame, fail, pixels::RgbFrame, video::Format};

pub fn virtual_reason(error: &Error) -> &'static str {
    match error {
        Error::Unavailable(Status::NotInstalled) => "not_installed",
        Error::Unavailable(Status::NeedsApproval) => "needs_approval",
        Error::Busy => "busy",
        _ => "transport",
    }
}

pub enum OutputSink {
    Preview(Box<Preview>),
    Virtual(Virtual),
}

impl OutputSink {
    pub fn preview(format: Format) -> Result<Self> {
        Preview::new(format).map(|preview| Self::Preview(Box::new(preview)))
    }

    pub fn virtual_camera() -> std::result::Result<Self, Error> {
        match status() {
            Status::Ready => CameraSink::open().map(|camera| {
                Self::Virtual(Virtual {
                    camera,
                    letterbox: Vec::new(),
                })
            }),
            status => Err(Error::Unavailable(status)),
        }
    }

    pub fn viewer(&self) -> std::result::Result<Viewer, Error> {
        match self {
            Self::Preview(_) => Ok(Viewer::Attached),
            Self::Virtual(sink) => sink.camera.viewer(),
        }
    }

    pub fn idle(&mut self) {
        if let Self::Virtual(sink) = self {
            sink.letterbox = Vec::new();
        }
    }

    pub fn open(&self) -> bool {
        match self {
            Self::Preview(preview) => preview.window.is_open(),
            Self::Virtual(_) => true,
        }
    }

    pub fn dispatch_events(&mut self) {
        if let Self::Preview(preview) = self {
            preview.window.update();
        }
    }

    pub fn write(&mut self, frame: &Frame) -> Result<bool> {
        match self {
            Self::Preview(preview) => {
                preview.write(&frame.pixels)?;
                Ok(true)
            }
            Self::Virtual(sink) => {
                let pixels = &frame.pixels;
                let rgba = if (pixels.width, pixels.height) == (WIDTH, HEIGHT) {
                    &pixels.rgba
                } else {
                    letterbox(pixels, &mut sink.letterbox);
                    &sink.letterbox
                };
                Ok(sink.camera.send(rgba, frame.capture_ns)?)
            }
        }
    }
}

pub struct Preview {
    window: minifb::Window,
    pixels: Vec<u32>,
}

impl Preview {
    fn new(format: Format) -> Result<Self> {
        let mut window = minifb::Window::new(
            "cue Eye contact",
            format.width,
            format.height,
            minifb::WindowOptions {
                resize: true,
                ..Default::default()
            },
        )
        .map_err(|e| fail(&e.to_string()))?;
        window.set_target_fps(0);
        Ok(Self {
            window,
            pixels: Vec::new(),
        })
    }

    fn write(&mut self, frame: &RgbFrame) -> Result<()> {
        self.pixels.clear();
        self.pixels.extend(
            frame
                .rgba
                .as_chunks::<4>()
                .0
                .iter()
                .map(|p| u32::from_be_bytes([0, p[0], p[1], p[2]])),
        );
        self.window
            .update_with_buffer(&self.pixels, frame.width, frame.height)
            .map_err(|e| fail(&e.to_string()))
    }
}

pub struct Virtual {
    camera: CameraSink,
    letterbox: Vec<u8>,
}

fn letterbox(input: &RgbFrame, output: &mut Vec<u8>) {
    let scale = (WIDTH as f64 / input.width as f64).min(HEIGHT as f64 / input.height as f64);
    let width = ((input.width as f64 * scale).round() as usize).clamp(1, WIDTH);
    let height = ((input.height as f64 * scale).round() as usize).clamp(1, HEIGHT);
    let left = (WIDTH - width) / 2;
    let top = (HEIGHT - height) / 2;
    output.resize(WIDTH * HEIGHT * 4, 0);
    let output = output.as_chunks_mut::<4>().0;
    let input_pixels = input.rgba.as_chunks::<4>().0;
    for (y, row) in output.as_chunks_mut::<WIDTH>().0.iter_mut().enumerate() {
        if !(top..top + height).contains(&y) {
            row.fill([0, 0, 0, 255]);
            continue;
        }
        row[..left].fill([0, 0, 0, 255]);
        row[left + width..].fill([0, 0, 0, 255]);
        let source_y = (2 * (y - top) + 1) * input.height / (2 * height);
        let source = &input_pixels[source_y * input.width..][..input.width];
        for (x, target) in row[left..left + width].iter_mut().enumerate() {
            let source_x = (2 * x + 1) * input.width / (2 * width);
            *target = source[source_x];
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn letterbox_centers_a_four_by_three_camera_in_the_sink() {
        let mut output = Vec::new();
        let input = RgbFrame {
            width: 4,
            height: 3,
            rgba: [1, 2, 3, 255].repeat(12),
        };
        letterbox(&input, &mut output);
        assert_eq!(output.len(), cue_camera_sink::FRAME_BYTES);
        for y in [0, HEIGHT - 1] {
            let row = &output[y * WIDTH * 4..][..WIDTH * 4];
            for (x, pixel) in row.as_chunks::<4>().0.iter().enumerate() {
                assert_eq!(
                    *pixel,
                    if (160..1120).contains(&x) {
                        [1, 2, 3, 255]
                    } else {
                        [0, 0, 0, 255]
                    }
                );
            }
        }
    }
}
