use std::time::Instant;

use cue_eye_core::{
    Advice, CROP_NUDGES, CornerSteady, DrawCrop, DrawGate, EyeRoi, Flow, HEAD_FIT_POINTS, Image,
    Lids, PoseSteady, SKIN_REACH, apply_warp, compose_drawn, distance_mm, draw_head_pose,
    draw_input, eye_aspect_ratio, fitted_head_pose, geometric_flow, limit_flow, trained_head_pose,
};

use crate::{
    Result,
    inference::{DrawModel, Face, MODEL_AREA, MODEL_H, MODEL_W, Prediction},
    pixels::{Point, RgbFrame, add, length, luma, midpoint, offset, rotate, smooth},
};

const RIGHT_LID: [usize; 16] = [
    33, 246, 161, 160, 159, 158, 157, 173, 133, 155, 154, 153, 145, 144, 163, 7,
];
const LEFT_LID: [usize; 16] = [
    362, 398, 384, 385, 386, 387, 388, 466, 263, 249, 390, 373, 374, 380, 381, 382,
];

#[derive(Clone, Copy)]
pub struct Eye {
    center: Point,
    iris: Point,
    lid: [Point; 16],
    width: f32,
    pub angle: f32,
    radius: f32,
    mirror: bool,
    pub openness: f32,
}

impl Eye {
    fn from_face(face: &Face, mirror: bool) -> Option<Self> {
        let pick = |i: usize| [face.points[i][0], face.points[i][1]];
        let indices = if mirror { RIGHT_LID } else { LEFT_LID };
        let lid = indices.map(pick);
        let line = offset(lid[8], lid[0]);
        let width = length(line);
        let center = midpoint(lid[0], lid[8]);
        let angle = line[1].atan2(line[0]);
        let first = if mirror { 468 } else { 473 };
        let iris = pick(first);
        let diameter_x = length(offset(pick(first + 1), pick(first + 3)));
        let diameter_y = length(offset(pick(first + 2), pick(first + 4)));
        let radius = (diameter_x + diameter_y) * 0.25;
        if width < 4.0 || radius < 0.5 || radius > width * 0.42 {
            return None;
        }
        let open = (length(offset(lid[3], lid[13]))
            + length(offset(lid[4], lid[12]))
            + length(offset(lid[5], lid[11])))
            / 3.0;
        Some(Self {
            center,
            iris,
            lid,
            width,
            angle,
            radius,
            mirror,
            openness: (open / (width * 0.31)).clamp(0.0, 1.0),
        })
    }

    /// [inner, outer] eye corners.
    fn corners(&self) -> [Point; 2] {
        let [first, second] = [self.lid[0], self.lid[8]];
        if self.mirror {
            [second, first]
        } else {
            [first, second]
        }
    }

    fn aspect_ratio(&self) -> f32 {
        let [inner, outer] = self.corners();
        let pairs = [(3, 13), (4, 12), (5, 11)].map(|(a, b)| [self.lid[a], self.lid[b]]);
        eye_aspect_ratio(inner, outer, pairs)
    }

    fn local_to_frame(&self, p: Point) -> Point {
        add(self.center, rotate(p, self.angle))
    }

    fn frame_to_local(&self, p: Point) -> Point {
        rotate(offset(p, self.center), -self.angle)
    }

    fn frame_to_tensor(&self, p: Point) -> Point {
        let [mut x, y] = self.frame_to_local(p);
        if self.mirror {
            x = -x;
        }
        let scale = MODEL_W as f32 / (self.width * 1.8);
        [
            x * scale + MODEL_W as f32 * 0.5 - 0.5,
            y * scale + MODEL_H as f32 * 0.5 - 0.5,
        ]
    }

    fn tensor_to_frame(&self, [x, y]: Point) -> Point {
        let scale = self.width * 1.8 / MODEL_W as f32;
        let x = (x + 0.5 - MODEL_W as f32 * 0.5) * scale;
        let y = (y + 0.5 - MODEL_H as f32 * 0.5) * scale;
        self.local_to_frame([if self.mirror { -x } else { x }, y])
    }

    fn neutral(&self, head: [f32; 3]) -> Point {
        // A turned head needs eye rotation in the opposite direction to meet the camera.
        let head_yaw = head[0].to_radians().sin();
        let head_pitch = head[1].to_radians().sin();
        self.local_to_frame([
            -head_yaw * self.radius * 1.65,
            -head_pitch * self.radius * 1.65 - self.width * 0.075,
        ])
    }

    pub fn gaze(&self, head: [f32; 3]) -> Point {
        let [dx, dy] = rotate(offset(self.iris, self.neutral(head)), -self.angle);
        let to_deg = |px: f32| {
            (px / (self.radius * 1.85))
                .clamp(-1.0, 1.0)
                .asin()
                .to_degrees()
        };
        rotate([to_deg(dx), to_deg(dy)], self.angle)
    }

    fn lid_mask(&self, p: Point) -> f32 {
        let mut inside = false;
        let mut distance = f32::INFINITY;
        for i in 0..16 {
            let a = self.lid[i];
            let b = self.lid[(i + 1) % 16];
            if (a[1] > p[1]) != (b[1] > p[1])
                && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]
            {
                inside = !inside;
            }
            let v = offset(b, a);
            let q = offset(p, a);
            let dot = |a: Point, b: Point| a[0] * b[0] + a[1] * b[1];
            let along = (dot(q, v) / dot(v, v).max(0.001)).clamp(0.0, 1.0);
            distance = distance.min(length([q[0] - along * v[0], q[1] - along * v[1]]));
        }
        if inside {
            smooth((distance - 0.7) / (self.width * 0.035).max(1.0))
        } else {
            0.0
        }
    }

    /// Brightness gap between the light and dark parts of the eye opening, on a 0 to 255 scale.
    fn contrast(&self, frame: &RgbFrame) -> f32 {
        let step = self.width / 32.0;
        let mut light = Vec::with_capacity(33 * 17);
        for y in -8..=8 {
            for x in -16..=16 {
                let p = self.local_to_frame([x as f32 * step, y as f32 * step]);
                if self.lid_mask(p) > 0.5 {
                    // Averaging neighbours keeps camera grain in a dark room from passing as detail.
                    light.push(
                        [[-1.0, -1.0], [1.0, -1.0], [-1.0, 1.0], [1.0, 1.0]]
                            .into_iter()
                            .map(|q| luma(frame.sample(add(p, q))))
                            .sum::<f32>()
                            * 0.25,
                    );
                }
            }
        }
        light.sort_by(f32::total_cmp);
        match light.len() {
            0..8 => 0.0,
            n => light[n * 9 / 10] - light[n / 10],
        }
    }

    fn roi(&self, frame: &RgbFrame, margin: f32) -> Option<EyeRoi> {
        let min = |axis| {
            self.lid
                .iter()
                .map(|&p| p[axis])
                .fold(f32::INFINITY, f32::min)
        };
        let max = |axis| {
            self.lid
                .iter()
                .map(|&p| p[axis])
                .fold(f32::NEG_INFINITY, f32::max)
        };
        let x = (min(0) - margin * 0.5)
            .floor()
            .clamp(0.0, frame.width as f32) as usize;
        let y = (min(1) - margin).floor().clamp(0.0, frame.height as f32) as usize;
        let w = ((max(0) + margin * 0.5)
            .ceil()
            .clamp(0.0, frame.width as f32) as usize)
            .saturating_sub(x);
        let h =
            ((max(1) + margin).ceil().clamp(0.0, frame.height as f32) as usize).saturating_sub(y);
        (w > 0 && h > 0).then_some(EyeRoi {
            x,
            y,
            w,
            h,
            iris_diameter_px: self.radius * 2.0,
        })
    }

    fn mask(&self, roi: &EyeRoi) -> Vec<f32> {
        (0..roi.w * roi.h)
            .map(|i| self.lid_mask([(roi.x + i % roi.w) as f32, (roi.y + i / roi.w) as f32]))
            .collect()
    }
}

pub struct Geometry {
    pub eyes: [Eye; 2],
    pub head: [f32; 3],
    pub distance: Option<f32>,
    pub advice: Advice,
    pub quality: f32,
}

impl Geometry {
    pub fn from_face(frame: &RgbFrame, face: &Face) -> Option<Self> {
        let eyes = [Eye::from_face(face, false)?, Eye::from_face(face, true)?];
        let points = &face.points;
        let face_dx = points[263][0] - points[33][0];
        let face_dy = points[263][1] - points[33][1];
        let yaw = (points[33][2] - points[263][2]).atan2(face_dx.hypot(face_dy));
        // Use the forehead-to-chin depth slope, with the MediaPipe canonical forehead/chin slope removed.
        let height = length(offset(
            [points[152][0], points[152][1]],
            [points[10][0], points[10][1]],
        ));
        let pitch = ((points[10][2] - points[152][2]).atan2(height) + 0.0123).clamp(-1.5, 1.5);
        let roll = face_dy.atan2(face_dx);
        let head = [yaw.to_degrees(), pitch.to_degrees(), roll.to_degrees()];
        // Approximate focal length for a 65 degree horizontal FOV webcam.
        let focal = frame.width as f32 * 0.785;
        let distance = distance_mm(eyes[0].radius + eyes[1].radius, focal);
        let face_light = [50, 101, 187, 205, 280, 330, 411, 425]
            .into_iter()
            .map(|i| luma(frame.sample([points[i][0], points[i][1]])))
            .sum::<f32>()
            / 8.0;
        let mut surround = 0.0;
        for y in [0.12, 0.5, 0.88] {
            for x in [0.05, 0.95] {
                surround += luma(frame.sample([frame.width as f32 * x, frame.height as f32 * y]));
            }
        }
        surround /= 6.0;
        let glare = eyes.iter().any(|eye| {
            let mut bright = 0;
            for y in -3..=3 {
                for x in -3..=3 {
                    let p = add(
                        eye.iris,
                        [eye.radius * x as f32 * 0.25, eye.radius * y as f32 * 0.25],
                    );
                    if eye.lid_mask(p) > 0.5 && frame.sample(p).into_iter().all(|v| v >= 239.0) {
                        bright += 1;
                    }
                }
            }
            bright >= 9
        });
        let turn = head[0].abs().max(head[1].abs());
        // Judge the light by how clearly the eyes stand out, never by how dark the skin is.
        // A blinking eye has nothing to judge, so it must not read as a dark room.
        let open: Vec<f32> = eyes
            .iter()
            .filter(|eye| eye.openness > 0.45)
            .map(|eye| eye.contrast(frame))
            .collect();
        let clear = if open.is_empty() {
            1.0
        } else {
            smooth((open.iter().sum::<f32>() / open.len() as f32 - 5.0) / 7.0)
        };
        let (advice, quality) = if clear < 0.35 {
            if surround > face_light + 60.0 {
                (Advice::Backlit, 0.25)
            } else {
                (Advice::TooDark, 0.25)
            }
        } else if glare {
            (Advice::GlassesGlare, 0.3)
        } else if distance.is_some_and(|d| d > 1050.0) || eyes.iter().any(|eye| eye.radius < 2.5) {
            (Advice::TooFar, 0.3)
        } else if turn > 24.0 {
            (Advice::FaceTurned, 0.55)
        } else {
            (Advice::Ok, 0.6 + 0.4 * clear)
        };
        Some(Self {
            eyes,
            head,
            distance,
            advice,
            quality,
        })
    }
}

/// One row per eye. A mirrored eye sees the head turned the other way.
pub fn model_head_pose(face: &Face, eyes: &[Eye; 2]) -> [Point; 2] {
    let head = trained_head_pose(
        [33, 133, 362, 263, 1, 234, 454].map(|i| [face.points[i][0], face.points[i][1]]),
    );
    eyes.map(|eye| [if eye.mirror { -head[0] } else { head[0] }, head[1]])
}

/// [yaw, pitch] of the head for the drawing model.
pub fn draw_model_head(face: &Face, frame: &RgbFrame) -> Point {
    fitted_head_pose(
        &HEAD_FIT_POINTS.map(|i| face.points[i]),
        frame.width,
        frame.height,
    )
}

/// What holds the drawing model's inputs still from frame to frame.
#[derive(Default)]
pub struct DrawSteady {
    corners: [CornerSteady; 2],
    head: PoseSteady,
    gate: DrawGate,
    /// The gate has memory only once it has seen a frame.
    seen: Option<u64>,
}

/// Draws both eyes at `strength`. Whether an eye is left alone, for a blink or otherwise, is the gate's
/// decision, so there is no partly drawn eye. Without `steady` every frame stands on its own.
/// Returns true if the picture changed. Model time, in milliseconds, is added to `model_ms`.
#[allow(clippy::too_many_arguments)]
pub fn draw_eyes(
    model: &mut DrawModel,
    frame: &mut RgbFrame,
    eyes: &[Eye; 2],
    head: Point,
    strength: f32,
    t_ms: u64,
    mut steady: Option<&mut DrawSteady>,
    model_ms: &mut f64,
) -> Result<bool> {
    let mut corners = eyes.map(|eye| eye.corners());
    let mut head = head;
    if let Some(steady) = &mut steady {
        for (held, corners) in steady.corners.iter_mut().zip(&mut corners) {
            *corners = held.step(t_ms, *corners);
        }
        head = steady.head.step(t_ms, head);
        // After a pause the old decisions say nothing about this frame.
        let fresh = !steady
            .seen
            .replace(t_ms)
            .is_some_and(|t| t_ms > t && t_ms - t <= 200);
        if fresh {
            steady.gate = DrawGate::default();
        }
    }
    let memory = steady.map(|steady| &mut steady.gate);
    let nudges = memory.as_deref().map_or([0; 2], DrawGate::crop_nudges);
    let [Some(left), Some(right)] = [0, 1].map(|i| {
        let [inner, outer] = corners[i];
        DrawCrop::new(inner, outer, eyes[i].mirror).map(|crop| crop.nudged(CROP_NUDGES[nudges[i]]))
    }) else {
        return Ok(false);
    };
    let crops = [left, right];
    let cut = |crop: &DrawCrop| draw_input(&frame.rgba, frame.width, frame.height, crop);
    let (left, right) = std::thread::scope(|scope| {
        let other = scope.spawn(|| cut(&crops[1]));
        (cut(&crops[0]), other.join().ok().flatten())
    });
    let (Some(left), Some(right)) = (left, right) else {
        return Ok(false);
    };
    let inputs = [left, right];
    let pose = eyes.map(|eye| draw_head_pose(head, eye.mirror));
    let ear = eyes.map(|eye| eye.aspect_ratio());
    let started = Instant::now();
    let drawn = model.predict([&inputs[0], &inputs[1]], pose, strength)?;
    *model_ms += started.elapsed().as_secs_f64() * 1000.0;
    Ok(compose_drawn(
        &mut frame.rgba,
        frame.width,
        frame.height,
        crops,
        [&inputs[0], &inputs[1]],
        drawn,
        ear,
        strength,
        memory,
    )?)
}

pub fn model_tensor(frame: &RgbFrame, eyes: &[Eye; 2]) -> Vec<f32> {
    let mut data = vec![0.0; 2 * 3 * MODEL_AREA];
    let inv = 1.0 / 255.0;
    for (eye_idx, eye) in eyes.iter().enumerate() {
        let scale = eye.width * 1.8 / MODEL_W as f32;
        let (sin, cos) = eye.angle.sin_cos();
        let dir = if eye.mirror { -scale } else { scale };
        let x_step = [cos * dir, sin * dir];
        let y_step = [-sin * scale, cos * scale];
        let origin = eye.tensor_to_frame([0.0, 0.0]);
        let r_base = (3 * eye_idx) * MODEL_AREA;
        let g_base = r_base + MODEL_AREA;
        let b_base = g_base + MODEL_AREA;
        for y in 0..MODEL_H {
            let yf = y as f32;
            let row_start = [origin[0] + yf * y_step[0], origin[1] + yf * y_step[1]];
            let row = y * MODEL_W;
            for x in 0..MODEL_W {
                let xf = x as f32;
                let rgb =
                    frame.sample([row_start[0] + xf * x_step[0], row_start[1] + xf * x_step[1]]);
                let i = row + x;
                data[r_base + i] = rgb[0] * inv;
                data[g_base + i] = rgb[1] * inv;
                data[b_base + i] = rgb[2] * inv;
            }
        }
    }
    data
}

pub fn model_gaze(prediction: &Prediction, eyes: &[Eye; 2]) -> Point {
    let mut gaze = prediction.gaze;
    for (gaze, eye) in gaze.iter_mut().zip(eyes) {
        if eye.mirror {
            gaze[0] = -gaze[0];
        }
        *gaze = rotate(*gaze, eye.angle);
    }
    midpoint(gaze[0], gaze[1])
}

fn at_tensor(eye: &Eye, data: &[f32], start: usize, p: Point) -> f32 {
    let [x, y] = eye.frame_to_tensor(p);
    let (x, y) = (
        x.clamp(0.0, (MODEL_W - 1) as f32),
        y.clamp(0.0, (MODEL_H - 1) as f32),
    );
    let (x0, y0) = (x.floor() as usize, y.floor() as usize);
    let (x1, y1) = ((x0 + 1).min(MODEL_W - 1), (y0 + 1).min(MODEL_H - 1));
    let sample = |x, y| data[start + y * MODEL_W + x];
    let upper = sample(x0, y0) * (1.0 - x.fract()) + sample(x1, y0) * x.fract();
    let lower = sample(x0, y1) * (1.0 - x.fract()) + sample(x1, y1) * x.fract();
    upper * (1.0 - y.fract()) + lower * y.fract()
}

/// The model's backward offset at the iris, in eye widths along the eye's own axes.
pub fn model_offset(eye: &Eye, prediction: &Prediction, eye_idx: usize) -> Point {
    let scale = eye.width * 1.8 / MODEL_W as f32;
    let mut iris = [0.0_f32; 2];
    for (axis, value) in iris.iter_mut().enumerate() {
        let start = (eye_idx * 2 + axis) * MODEL_AREA;
        for y in -1..=1 {
            for x in -1..=1 {
                let p = add(eye.iris, [x as f32 * scale, y as f32 * scale]);
                *value += at_tensor(eye, &prediction.flow, start, p) * 1.8 / MODEL_W as f32 / 9.0;
            }
        }
    }
    if eye.mirror {
        iris[0] = -iris[0];
    }
    iris
}

/// `offset` is the backward iris offset in eye widths.
pub fn warp_model(
    frame: &mut RgbFrame,
    eye: &Eye,
    strength: f32,
    offset: Point,
    prediction: &Prediction,
    eye_idx: usize,
) -> Result<()> {
    let Some(roi) = eye.roi(frame, eye.width * SKIN_REACH) else {
        return Ok(());
    };
    let (dx, dy) = limit_flow(
        offset[0] * eye.width,
        offset[1] * eye.width,
        roi.iris_diameter_px,
    );
    let lids = Lids::new(eye.lid.map(|p| eye.frame_to_local(p)));
    let mask = eye.mask(&roi);
    let mut skin = Vec::with_capacity(mask.len() * 2);
    let mut ball = Vec::with_capacity(mask.len() * 2);
    let mut share = Vec::with_capacity(mask.len());
    let mut gain = vec![1.0; mask.len()];
    for (i, &weight) in mask.iter().enumerate() {
        let p = [(roi.x + i % roi.w) as f32, (roi.y + i / roi.w) as f32];
        let layers = lids.layers(eye.frame_to_local(p), [dx, dy], eye.width);
        skin.extend(rotate(layers.skin, eye.angle));
        ball.extend(rotate(layers.eye, eye.angle));
        share.push(layers.share);
        if weight > 0.0 {
            gain[i] = 1.0
                + (at_tensor(eye, &prediction.gain, eye_idx * MODEL_AREA, p).clamp(0.5, 1.5) - 1.0)
                    * weight;
        }
    }
    // Mix the colours of skin and eyeball, not their offsets: an offset in between would pick up whatever lies between
    // the two places, such as white of the eye beside the lashes.
    let source = patch(frame, &roi);
    let mut layer = |flow: &[f32]| -> Result<Vec<u8>> {
        let mut image = Image {
            width: frame.width,
            height: frame.height,
            rgba: &mut frame.rgba,
        };
        apply_warp(
            &mut image,
            &roi,
            &Flow {
                w: roi.w,
                h: roi.h,
                dx_dy: flow,
                gain: &gain,
            },
            strength,
        )?;
        let result = patch(frame, &roi);
        put(frame, &roi, &source);
        Ok(result)
    };
    let skin = layer(&skin)?;
    let mut mixed = layer(&ball)?;
    for (i, &share) in share.iter().enumerate() {
        for k in i * 4..i * 4 + 3 {
            let (under, over) = (f32::from(skin[k]), f32::from(mixed[k]));
            mixed[k] = (under + (over - under) * share).round() as u8;
        }
    }
    put(frame, &roi, &mixed);
    Ok(())
}

fn rows(frame: &RgbFrame, roi: &EyeRoi) -> impl Iterator<Item = std::ops::Range<usize>> + use<> {
    let (stride, x, w) = (frame.width * 4, roi.x * 4, roi.w * 4);
    (roi.y..roi.y + roi.h).map(move |y| y * stride + x..y * stride + x + w)
}

fn patch(frame: &RgbFrame, roi: &EyeRoi) -> Vec<u8> {
    rows(frame, roi)
        .flat_map(|row| &frame.rgba[row])
        .copied()
        .collect()
}

fn put(frame: &mut RgbFrame, roi: &EyeRoi, pixels: &[u8]) {
    for (row, new) in rows(frame, roi).zip(pixels.chunks_exact(roi.w * 4)) {
        frame.rgba[row].copy_from_slice(new);
    }
}

pub fn warp_geometric(frame: &mut RgbFrame, eye: &Eye, strength: f32, head: [f32; 3]) -> bool {
    let Some(roi) = eye.roi(frame, 0.0) else {
        return false;
    };
    let origin = [roi.x as f32, roi.y as f32];
    let center = offset(eye.iris, origin);
    let neutral = offset(eye.neutral(head), origin);
    let mask = eye.mask(&roi);
    let flow = geometric_flow(&roi, center, neutral, &mask);
    // Sample the flow continuously to avoid quantizing the displacement as the eye moves
    // across pixels. Translate the iris separately from the sclera.
    let (dx, dy) = limit_flow(
        center[0] - neutral[0],
        center[1] - neutral[1],
        roi.iris_diameter_px,
    );
    let x = (center[0] - dx).clamp(0.0, (roi.w - 1) as f32);
    let y = (center[1] - dy).clamp(0.0, (roi.h - 1) as f32);
    let x0 = x.floor() as usize;
    let y0 = y.floor() as usize;
    let x1 = (x0 + 1).min(roi.w - 1);
    let y1 = (y0 + 1).min(roi.h - 1);
    let displacement: Point = std::array::from_fn(|axis| {
        let at = |x, y| flow[(y * roi.w + x) * 2 + axis];
        let top = at(x0, y0) * (1.0 - x.fract()) + at(x1, y0) * x.fract();
        let bottom = at(x0, y1) * (1.0 - x.fract()) + at(x1, y1) * x.fract();
        -(top * (1.0 - y.fract()) + bottom * y.fract()) * strength
    });
    // Vertical motion exposes more occluded iris than horizontal motion.
    let [horizontal, vertical] = rotate(displacement, -eye.angle);
    let displacement = rotate([horizontal, vertical * 0.72], eye.angle);
    let movement = smooth(length(displacement) / 0.55);
    if movement == 0.0 {
        return false;
    }
    let new_center = add(eye.iris, displacement);
    let iris_alpha = |d| 1.0 - smooth((d - (eye.radius - 0.55)) / 1.25);
    let iris_local = eye.frame_to_local(eye.iris);
    let sclera = |p: Point| -> Option<[f32; 3]> {
        let [x, y] = eye.frame_to_local(p);
        let mut color = [0.0; 3];
        let mut total = 0.0;
        for side in [-1.0, 1.0] {
            for y_blend in [0.0, 0.5, 1.0] {
                let sample_y = y + (iris_local[1] - y) * y_blend;
                let sample_x = iris_local[0] + side * (eye.radius + 1.5);
                let point = eye.local_to_frame([sample_x, sample_y]);
                let weight =
                    eye.lid_mask(point) / (1.0 + (sample_x - x).abs() + y_blend * eye.radius);
                if weight > 0.0 {
                    let sample = frame.sample(point);
                    for k in 0..3 {
                        color[k] += sample[k] * weight;
                    }
                    total += weight;
                }
            }
        }
        (total > 0.0).then(|| color.map(|v| v / total))
    };
    let mut patches = Vec::new();
    for (i, &weight) in mask.iter().enumerate() {
        if weight == 0.0 {
            continue;
        }
        let (x, y) = (roi.x + i % roi.w, roi.y + i / roi.w);
        let p = [x as f32, y as f32];
        let src = offset(p, displacement);
        let old = iris_alpha(length(offset(p, eye.iris)));
        let next = iris_alpha(length(offset(p, new_center)));
        if old == 0.0 && next == 0.0 {
            continue;
        }
        let index = (y * frame.width + x) * 4;
        let original: [f32; 3] = std::array::from_fn(|k| f32::from(frame.rgba[index + k]));
        let visible = eye.lid_mask(src);
        let moved = frame.sample(src);
        let mut extended = [0.0; 3];
        let mut remaining = 1.0 - visible;
        if remaining > 0.0 && next > 0.0 {
            // Continue the neighboring iris edge inward instead of copying the opposite
            // edge, which can duplicate the lid shadow or the eye's catchlight.
            let [sx, sy] = eye.frame_to_local(src);
            for fraction in [0.18, 0.36, 0.54] {
                let toward_center = sy + (iris_local[1] - sy) * fraction;
                let point = eye.local_to_frame([sx, toward_center]);
                let fill = remaining * eye.lid_mask(point);
                if fill > 0.0 {
                    let sample = frame.sample(point);
                    for (channel, value) in extended.iter_mut().zip(sample) {
                        *channel += value * fill;
                    }
                    remaining -= fill;
                }
            }
        }
        let new = next * (1.0 - remaining);
        let erase = (old - next).max(0.0);
        let white = if erase > 0.0 {
            sclera(p).unwrap_or(original)
        } else {
            original
        };
        let rgb: [u8; 3] = std::array::from_fn(|k| {
            let corrected = original[k] * (1.0 - new - erase)
                + next * (moved[k] * visible + extended[k])
                + white[k] * erase;
            let blend = weight * movement;
            (original[k] * (1.0 - blend) + corrected * blend)
                .round()
                .clamp(0.0, 255.0) as u8
        });
        if rgb != frame.rgba[index..index + 3] {
            patches.push((index, rgb));
        }
    }
    let changed = !patches.is_empty();
    for (index, rgb) in patches {
        frame.rgba[index..index + 3].copy_from_slice(&rgb);
    }
    changed
}

pub fn is_lid_landmark(index: usize) -> bool {
    RIGHT_LID.contains(&index) || LEFT_LID.contains(&index)
}
