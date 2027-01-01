//! The drawing eye model: what it sees, what of its answer is used, and how that goes back into the picture.
//! Rules EC-27 to EC-34 in docs/INVARIANTS.md.

// `!(a > b)` is used on purpose: it is also true for NaN.
#![allow(clippy::neg_cmp_op_on_partial_ord)]

use crate::smooth;

pub const DRAW_W: usize = 192;
pub const DRAW_H: usize = 96;
pub const DRAW_AREA: usize = DRAW_W * DRAW_H;

const WIDTH_RATIO: f32 = 2.2;
const UP_SHIFT_RATIO: f32 = 0.05;

/// An eye is closed below this part of its own usual open lid opening (eye aspect ratio), because lids
/// differ too much between people, and between landmark sources, for one number to fit everyone.
const CLOSED_PART: f32 = 0.35;
/// However narrow a person's eyes are, an opening below this is closed.
const CLOSED_AT_LEAST: f32 = 0.06;
/// However wide they are, an opening from this on is not closed.
const CLOSED_AT_MOST: f32 = 0.13;
/// How much above its limit a closed eye must open to count as open again.
const REOPEN: f32 = 0.01;
/// When one eye closes and the other is below this many times its own limit, both are closing.
const CLOSING_TOGETHER: f32 = 2.0;
/// The usual opening assumed before anything has been seen.
const START_LEVEL: f32 = 0.2;
/// How far the usual opening moves toward each open frame: about two seconds at 30 frames a second.
const LEVEL_STEP: f32 = 1.0 / 60.0;
/// An eye judged closed for more frames in a row than this is no blink: one second at 30 frames a second, over
/// twice a normal blink (0.1 to 0.4 s). From then on its usual opening may follow what is there.
const CLOSED_LONG: u8 = 30;
/// A long closed eye also opens again after this many frames in a row at or above its limit, without the margin.
const OPEN_AGAIN: u8 = 14;
/// How far the usual opening then moves toward each frame, so that a narrow open eye is soon seen as open.
const FOLLOW_STEP: f32 = 1.0 / 10.0;
/// An eye whose mean edit mask reaches this wants to be edited.
const EDITS_MEAN: f32 = 0.03;
/// When only one eye wants to be edited, both are edited if their average mask reaches this.
const PAIR_MEAN: f32 = 0.08;
const MAX_LIFT: f32 = 6.0;
/// An eye whose mean mask is below this part of the other's is faint: it would be drawn visibly less.
const BALANCED: f32 = 0.5;
/// A second look shows one frame at another crop, which may be worse. After the k-th failure in a row the
/// same eye is left alone for the next min(2^(k - 1), this) - 1 frames.
const LONGEST_WAIT: u8 = 15;
/// An eye that is drawn, but faintly, for this many frames in a row is worth a second look.
const FAINT_FRAMES: u8 = 4;
/// An eye at this mean mask is drawn in full. Only beside such an eye is a faint one worth a try.
const FULL_MEAN: f32 = 0.2;
/// Below this mean mask an eye's answer is empty: even the largest lift would not make it an edit.
const EMPTY_MEAN: f32 = EDITS_MEAN / MAX_LIFT;

/// Where to try the crop when the model gives an open eye nothing: moved down the face by this part of
/// the corner distance. 0 is the crop itself.
pub const CROP_NUDGES: [f32; 3] = [0.0, 0.06, -0.06];

type Point = [f32; 2];

/// Where one eye's crop lies in the picture. Picture points address pixel centres, as do crop points.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DrawCrop {
    /// Picture point shown at crop point (96, 48).
    pub center: Point,
    /// Unit vector of the crop's x axis in the picture, from the inner to the outer corner.
    pub x_axis: Point,
    /// Unit vector of the crop's y axis in the picture, pointing down the face.
    pub y_axis: Point,
    /// Picture pixels for each crop pixel.
    pub scale: f32,
}

impl DrawCrop {
    /// The crop for an eye with these corners. `mirrored` is true for the person's right eye.
    /// None if a corner is not finite.
    pub fn new(inner: Point, outer: Point, mirrored: bool) -> Option<Self> {
        if !inner.iter().chain(&outer).all(|v| v.is_finite()) {
            return None;
        }
        let line = [outer[0] - inner[0], outer[1] - inner[1]];
        let mut apart = line[0].hypot(line[1]);
        let x_axis = if apart < 1e-3 {
            apart = 1.0;
            [1.0, 0.0]
        } else {
            [line[0] / apart, line[1] / apart]
        };
        let mut y_axis = if mirrored {
            [x_axis[1], -x_axis[0]]
        } else {
            [-x_axis[1], x_axis[0]]
        };
        if y_axis[1] < 0.0 {
            y_axis = [-y_axis[0], -y_axis[1]];
        }
        let center = std::array::from_fn(|i| {
            0.5 * (inner[i] + outer[i]) - UP_SHIFT_RATIO * apart * y_axis[i]
        });
        let scale = WIDTH_RATIO * apart / DRAW_W as f32;
        (scale.is_finite() && center.iter().all(|v: &f32| v.is_finite())).then_some(Self {
            center,
            x_axis,
            y_axis,
            scale,
        })
    }

    /// The same crop moved down the face by this part of the corner distance.
    pub fn nudged(self, by: f32) -> Self {
        let down = by * self.scale * DRAW_W as f32 / WIDTH_RATIO;
        Self {
            center: std::array::from_fn(|i| self.center[i] + self.y_axis[i] * down),
            ..self
        }
    }

    pub fn to_picture(&self, [u, v]: Point) -> Point {
        let a = (u - DRAW_W as f32 * 0.5) * self.scale;
        let b = (v - DRAW_H as f32 * 0.5) * self.scale;
        std::array::from_fn(|i| self.center[i] + a * self.x_axis[i] + b * self.y_axis[i])
    }

    pub fn to_crop(&self, p: Point) -> Point {
        let d = [p[0] - self.center[0], p[1] - self.center[1]];
        let along = |axis: Point| (d[0] * axis[0] + d[1] * axis[1]) / self.scale;
        [
            along(self.x_axis) + DRAW_W as f32 * 0.5,
            along(self.y_axis) + DRAW_H as f32 * 0.5,
        ]
    }
}

/// Weights of the four pixels around a point `t` past the second of them (cubic, a = -0.75).
fn cubic(t: f32) -> [f32; 4] {
    const A: f32 = -0.75;
    let first = ((A * (t + 1.0) - 5.0 * A) * (t + 1.0) + 8.0 * A) * (t + 1.0) - 4.0 * A;
    let second = ((A + 2.0) * t - (A + 3.0)) * t * t + 1.0;
    let third = ((A + 2.0) * (1.0 - t) - (A + 3.0)) * (1.0 - t) * (1.0 - t) + 1.0;
    [first, second, third, 1.0 - first - second - third]
}

/// Cubic sample of three planes at `p`, the edge pixels repeated outward.
fn bicubic(width: usize, height: usize, p: Point, pixel: impl Fn(usize) -> [f32; 3]) -> [f32; 3] {
    let x = p[0].clamp(-2.0, width as f32 + 1.0);
    let y = p[1].clamp(-2.0, height as f32 + 1.0);
    let (x0, y0) = (x.floor(), y.floor());
    let (wx, wy) = (cubic(x - x0), cubic(y - y0));
    let at = |base: f32, k: usize, n: usize| {
        (base as i64 + k as i64 - 1).clamp(0, n as i64 - 1) as usize
    };
    let cols = [
        at(x0, 0, width),
        at(x0, 1, width),
        at(x0, 2, width),
        at(x0, 3, width),
    ];
    let mut sum = [0.0; 3];
    for (j, wy) in wy.into_iter().enumerate() {
        let row = at(y0, j, height) * width;
        let p0 = pixel(row + cols[0]);
        let p1 = pixel(row + cols[1]);
        let p2 = pixel(row + cols[2]);
        let p3 = pixel(row + cols[3]);
        for k in 0..3 {
            sum[k] += (p0[k] * wx[0] + p1[k] * wx[1] + p2[k] * wx[2] + p3[k] * wx[3]) * wy;
        }
    }
    sum
}

/// Fast interior cubic sample of an RGBA8 buffer when `1.0 <= p[0] < width - 2` and `1.0 <= p[1] < height - 2`.
#[inline]
fn bicubic_rgba_interior(rgba: &[u8], stride: usize, p: Point) -> [f32; 3] {
    let x0 = p[0] as usize;
    let y0 = p[1] as usize;
    let wx = cubic(p[0] - x0 as f32);
    let wy = cubic(p[1] - y0 as f32);
    let mut sum = [0.0; 3];
    let mut row_off = (y0 - 1) * stride + (x0 - 1) * 4;
    for wy in wy {
        let r = &rgba[row_off..row_off + 15];
        sum[0] += (f32::from(r[0]) * wx[0]
            + f32::from(r[4]) * wx[1]
            + f32::from(r[8]) * wx[2]
            + f32::from(r[12]) * wx[3])
            * wy;
        sum[1] += (f32::from(r[1]) * wx[0]
            + f32::from(r[5]) * wx[1]
            + f32::from(r[9]) * wx[2]
            + f32::from(r[13]) * wx[3])
            * wy;
        sum[2] += (f32::from(r[2]) * wx[0]
            + f32::from(r[6]) * wx[1]
            + f32::from(r[10]) * wx[2]
            + f32::from(r[14]) * wx[3])
            * wy;
        row_off += stride;
    }
    sum
}

/// Fast interior cubic sample of interleaved RGB f32 levels when `1.0 <= p[0] < width - 2` and `1.0 <= p[1] < height - 2`.
#[inline]
fn bicubic_rgb_interior(levels: &[[f32; 3]], width: usize, p: Point) -> [f32; 3] {
    let x0 = p[0] as usize;
    let y0 = p[1] as usize;
    let wx = cubic(p[0] - x0 as f32);
    let wy = cubic(p[1] - y0 as f32);
    let mut sum = [0.0; 3];
    let mut row_off = (y0 - 1) * width + (x0 - 1);
    for wy in wy {
        let r = &levels[row_off..row_off + 4];
        for k in 0..3 {
            sum[k] += (r[0][k] * wx[0] + r[1][k] * wx[1] + r[2][k] * wx[2] + r[3][k] * wx[3]) * wy;
        }
        row_off += width;
    }
    sum
}

/// Exact round-half-away-from-zero clamped to [0, 255] without calling libm `roundf`.
#[inline]
fn round_clamped_255(v: f32) -> f32 {
    if v.is_nan() {
        return 0.0;
    }
    ((v.clamp(0.0, 255.0) as f64) + 0.5) as u8 as f32
}

/// Exact round-ties-to-even clamped to [0, 255] without calling libm `nearbyintf`.
#[inline]
fn round_ties_even_clamped_255(v: f32) -> f32 {
    const MAGIC: f32 = 8_388_608.0; // 2^23
    if v.is_nan() {
        return 0.0;
    }
    let c = v.clamp(0.0, 255.0);
    (c + MAGIC) - MAGIC
}

/// The model's picture of one eye: 3 planes (red, green, blue) of 96 rows of 192, whole levels divided by 255.
/// A crop narrower in the picture than 192 pixels is sampled cubically, a wider one bilinearly.
/// None if `rgba` does not hold `width` by `height` pixels.
pub fn draw_input(rgba: &[u8], width: usize, height: usize, crop: &DrawCrop) -> Option<Vec<f32>> {
    if width == 0 || height == 0 || width.checked_mul(height)?.checked_mul(4)? != rgba.len() {
        return None;
    }
    let pixel = |i: usize| {
        let p = &rgba[i * 4..i * 4 + 3];
        [f32::from(p[0]), f32::from(p[1]), f32::from(p[2])]
    };
    let enlarge = crop.scale * (DRAW_W as f32) < DRAW_W as f32;
    let mut planes = vec![0.0; 3 * DRAW_AREA];
    let stride = width * 4;
    let has_interior = width >= 4 && height >= 4;
    let (max_ix, max_iy) = (
        width.saturating_sub(2) as f32,
        height.saturating_sub(2) as f32,
    );
    let x_step = [crop.x_axis[0] * crop.scale, crop.x_axis[1] * crop.scale];
    let inv = 1.0 / 255.0;
    for v in 0..DRAW_H {
        let row_start = crop.to_picture([0.0, v as f32]);
        let row = v * DRAW_W;
        for u in 0..DRAW_W {
            let uf = u as f32;
            let p = [row_start[0] + uf * x_step[0], row_start[1] + uf * x_step[1]];
            let rgb = if enlarge {
                if has_interior && p[0] >= 1.0 && p[1] >= 1.0 && p[0] < max_ix && p[1] < max_iy {
                    bicubic_rgba_interior(rgba, stride, p)
                } else {
                    bicubic(width, height, p, pixel)
                }
            } else {
                let x = p[0].clamp(0.0, (width - 1) as f32);
                let y = p[1].clamp(0.0, (height - 1) as f32);
                let (x0, y0) = (x as usize, y as usize);
                let (x1, y1) = ((x0 + 1).min(width - 1), (y0 + 1).min(height - 1));
                let (fx, fy) = (x - x0 as f32, y - y0 as f32);
                let [a, b, c, d] =
                    [(x0, y0), (x1, y0), (x0, y1), (x1, y1)].map(|(x, y)| pixel(y * width + x));
                std::array::from_fn(|k| {
                    let top = a[k] + (b[k] - a[k]) * fx;
                    let bottom = c[k] + (d[k] - c[k]) * fx;
                    top + (bottom - top) * fy
                })
            };
            let i = row + u;
            planes[i] = round_clamped_255(rgb[0]) * inv;
            planes[DRAW_AREA + i] = round_clamped_255(rgb[1]) * inv;
            planes[2 * DRAW_AREA + i] = round_clamped_255(rgb[2]) * inv;
        }
    }
    Some(planes)
}

/// The head pose the model gets for one eye: `head` is [yaw, pitch] in degrees, positive yaw toward the
/// right of the picture and positive pitch chin down. A mirrored eye sees the head turned the other way.
pub fn draw_head_pose([yaw, pitch]: [f32; 2], mirrored: bool) -> [f32; 2] {
    [if mirrored { -yaw } else { yaw }, pitch]
}

/// How open an eye is: the mean length of three upper to lower lid pairs over the corner distance.
/// The 1e-5 is in crop pixels, where the corners are 192 / 2.2 apart. A number that is not finite gives 0.
pub fn eye_aspect_ratio(inner: Point, outer: Point, pairs: [[Point; 2]; 3]) -> f32 {
    let length = |a: Point, b: Point| (a[0] - b[0]).hypot(a[1] - b[1]);
    let apart = length(inner, outer);
    // `max` would drop a NaN.
    if !apart.is_finite() {
        return 0.0;
    }
    let corners = apart.max(1e-3);
    let lids = pairs.iter().map(|&[a, b]| length(a, b)).sum::<f32>() / 3.0;
    let ear = lids / (corners * (1.0 + 1e-5 * WIDTH_RATIO / DRAW_W as f32));
    if ear.is_finite() { ear } else { 0.0 }
}

/// The model's answer for one eye: 3 planes of colour and one edit mask, in the crop's layout.
#[derive(Clone, Debug, PartialEq)]
pub struct DrawnEye {
    pub rgb: Vec<f32>,
    pub mask: Vec<f32>,
}

impl DrawnEye {
    fn fits(&self) -> bool {
        self.rgb.len() == 3 * DRAW_AREA
            && self.mask.len() == DRAW_AREA
            && self.rgb.iter().chain(&self.mask).all(|v| v.is_finite())
    }
}

/// What the shared gate remembers from the frames before. The default is a first frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DrawGate {
    pub closed: [bool; 2],
    /// Frames in a row each eye has been judged closed.
    pub closed_for: [u8; 2],
    /// Frames in a row each long closed eye has been at or above its limit.
    pub over: [u8; 2],
    pub edits: [bool; 2],
    pub pair: bool,
    /// Each eye's usual lid opening while open.
    pub level: [f32; 2],
    /// Which of `CROP_NUDGES` each eye's crop is at.
    pub nudge: [usize; 2],
    /// Frames still to pass before each eye may be tried at another nudge.
    pub wait: [u8; 2],
    /// Second looks of each eye that failed in a row.
    pub failed: [u8; 2],
    /// Frames in a row each eye has been faint.
    pub faint: [u8; 2],
    /// The second look this frame is taking, if any.
    pub look: Option<Look>,
}

/// One eye cropped at another nudge for one frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Look {
    pub eye: usize,
    pub nudge: usize,
    /// The eye's mean mask in the frame that asked for the look.
    pub before: f32,
}

impl Default for DrawGate {
    fn default() -> Self {
        Self {
            closed: [false; 2],
            closed_for: [0; 2],
            over: [0; 2],
            edits: [false; 2],
            pair: false,
            level: [START_LEVEL; 2],
            nudge: [0; 2],
            wait: [0; 2],
            failed: [0; 2],
            faint: [0; 2],
            look: None,
        }
    }
}

/// The lid opening below which an eye with this usual opening is closed.
pub fn closed_limit(level: f32) -> f32 {
    (CLOSED_PART * level).clamp(CLOSED_AT_LEAST, CLOSED_AT_MOST)
}

/// `DrawGate::over` with this frame counted.
fn frames_over_limit(ear: [f32; 2], before: &DrawGate) -> [u8; 2] {
    std::array::from_fn(|i| {
        let long = before.closed[i] && before.closed_for[i] >= CLOSED_LONG;
        if long && ear[i] >= closed_limit(before.level[i]) {
            before.over[i].saturating_add(1)
        } else {
            0
        }
    })
}

/// Which eyes are closed in this frame, from their lid openings. Uses this frame and the past only.
pub fn closed_eyes(ear: [f32; 2], memory: Option<&DrawGate>) -> [bool; 2] {
    let before = memory.copied().unwrap_or_default();
    let limit = before.level.map(closed_limit);
    let over = frames_over_limit(ear, &before);
    let closed: [bool; 2] = std::array::from_fn(|i| {
        // A closed eye needs a margin to open again, or noise at the limit would flicker. After a long closure,
        // holding at the limit is enough: an eye at the floor might never cross the margin.
        let margin = if before.closed[i] { REOPEN } else { 0.0 };
        over[i] < OPEN_AGAIN && !(ear[i] >= limit[i] + margin)
    });
    // A blink seen a little earlier on one eye than on the other is still a blink of both.
    if closed[0] != closed[1] && (0..2).all(|i| !(ear[i] >= CLOSING_TOGETHER * limit[i])) {
        return [true; 2];
    }
    closed
}

/// The open eye whose answer is faint while the other eye is drawn in full. The model sometimes
/// gives an open eye little or nothing where a slightly moved crop works.
pub fn faint_eye(closed: [bool; 2], mean: [f32; 2]) -> Option<usize> {
    let weak = usize::from(mean[1] <= mean[0]);
    (closed == [false; 2] && mean[1 - weak] >= FULL_MEAN && mean[weak] < BALANCED * mean[1 - weak])
        .then_some(weak)
}

/// The mean of a mask, each value cut to [0, 1].
pub fn mask_mean(mask: &[f32]) -> f32 {
    // Summed in f64: in single precision the error of 18432 additions can pass 2e-4.
    let sum: f64 = mask.iter().map(|v| f64::from(v.clamp(0.0, 1.0))).sum();
    (sum / DRAW_AREA as f64) as f32
}

/// The two nudges other than this one.
pub fn other_nudges(nudge: usize) -> [usize; 2] {
    [1, 2].map(|step| (nudge + step) % CROP_NUDGES.len())
}

impl DrawGate {
    /// Which of `CROP_NUDGES` to crop each eye at in this frame.
    pub fn crop_nudges(&self) -> [usize; 2] {
        let mut nudges = self.nudge;
        if let Some(look) = self.look {
            nudges[look.eye] = look.nudge;
        }
        nudges
    }

    /// Called once a frame, after the gate: judges the second look this frame took, and asks for one in
    /// the next frame if an eye needs it. `mean` and `gates` are this frame's.
    pub fn look_again(&mut self, closed: [bool; 2], mean: [f32; 2], gates: [EyeGate; 2]) {
        let taken = self.look.take();
        // A blink changes what the model sees, so waiting starts over after it.
        if closed != [false; 2] {
            self.wait = [0; 2];
            self.failed = [0; 2];
            return;
        }
        // An eye that draws well on its own again starts over. Two empty answers say nothing of either.
        for eye in 0..2 {
            self.wait[eye] = self.wait[eye].saturating_sub(1);
            if mean[eye] >= EDITS_MEAN && mean[eye] >= BALANCED * mean[1 - eye] {
                self.failed[eye] = 0;
                self.wait[eye] = 0;
            }
        }
        if let Some(Look { eye, nudge, before }) = taken {
            if mean[eye] > before && mean[eye] >= EDITS_MEAN {
                self.nudge[eye] = nudge;
                self.failed[eye] = 0;
            } else {
                self.failed[eye] = self.failed[eye].saturating_add(1);
                let doubled = 1_u8.checked_shl(u32::from(self.failed[eye] - 1));
                // One more than the frames to skip, since the next call takes one off before looking.
                self.wait[eye] = doubled.map_or(LONGEST_WAIT, |d| d.min(LONGEST_WAIT));
            }
            return;
        }
        let weak = usize::from(mean[1] <= mean[0]);
        let faint = faint_eye(closed, mean) == Some(weak);
        self.faint[1 - weak] = 0;
        self.faint[weak] = if faint {
            self.faint[weak].saturating_add(1)
        } else {
            0
        };
        let untouched = (0..2).all(|i| gates[i] == EyeGate::Keep || !(mean[i] >= EMPTY_MEAN));
        if self.wait[weak] == 0 && (untouched || self.faint[weak] >= FAINT_FRAMES) {
            let others = other_nudges(self.nudge[weak]);
            self.look = Some(Look {
                eye: weak,
                nudge: others[usize::from(self.failed[weak]) % others.len()],
                before: mean[weak],
            });
        }
    }
}

/// What the gate does with one eye.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum EyeGate {
    /// Left exactly as it was.
    Keep,
    /// Its mask is multiplied by this, then cut to at most 1.
    Edit(f32),
}

/// One decision for both eyes from their lid openings and mean edit masks.
/// With `memory` each limit needs to be crossed by a small margin to flip back, so noise at a limit
/// does not make an eye flicker. A closing eye is always seen at once. Without `memory` it is a first
/// frame and the limits are exact.
pub fn shared_gate(ear: [f32; 2], mean: [f32; 2], memory: Option<&mut DrawGate>) -> [EyeGate; 2] {
    let before = memory.as_deref().copied();
    let closed = closed_eyes(ear, before.as_ref());
    let edits: [bool; 2] = std::array::from_fn(|i| match before {
        Some(b) if b.edits[i] => mean[i] >= 0.025,
        Some(_) => mean[i] >= 0.035,
        None => mean[i] >= EDITS_MEAN,
    });
    let average = 0.5 * (mean[0] + mean[1]);
    let pair = average
        >= match before {
            Some(b) if b.pair => 0.07,
            Some(_) => 0.09,
            None => PAIR_MEAN,
        };
    if let Some(memory) = memory {
        memory.over = frames_over_limit(ear, memory);
        memory.closed = closed;
        memory.edits = edits;
        memory.pair = pair;
        for i in 0..2 {
            // A closed eye teaches nothing, unless it has been so for too long to be a blink and is not
            // below the opening that is closed for anyone.
            let step = if !closed[i] {
                LEVEL_STEP
            } else if memory.closed_for[i] >= CLOSED_LONG && ear[i] >= CLOSED_AT_LEAST {
                FOLLOW_STEP
            } else {
                0.0
            };
            if ear[i].is_finite() {
                memory.level[i] += (ear[i] - memory.level[i]) * step;
            }
            memory.closed_for[i] = if closed[i] {
                memory.closed_for[i].saturating_add(1)
            } else {
                0
            };
        }
    }
    if closed != [false; 2] {
        return closed.map(|closed| {
            if closed {
                EyeGate::Keep
            } else {
                EyeGate::Edit(1.0)
            }
        });
    }
    let weak = usize::from(mean[1] <= mean[0]);
    let empty = mean.map(|m| !(m >= EMPTY_MEAN));
    if edits == [false; 2] {
        // Two faint answers are pasted as they are, but never one alone.
        return if empty[0] != empty[1] {
            [EyeGate::Keep; 2]
        } else {
            [EyeGate::Edit(1.0); 2]
        };
    }
    if edits[0] != edits[1] && !pair {
        return [EyeGate::Keep; 2];
    }
    let mut gates = [EyeGate::Edit(1.0); 2];
    if mean[weak] < BALANCED * mean[1 - weak] {
        if empty[weak] {
            return [EyeGate::Keep; 2];
        }
        gates[weak] = EyeGate::Edit((mean[1 - weak] / mean[weak]).min(MAX_LIFT));
    }
    gates
}

/// Puts one drawn eye into the picture. `share` in [0, 1] scales how much of the mask is used.
/// Only pixels whose weight is above 0 are written, never alpha. Returns true if a pixel changed.
/// A picture or an answer of the wrong size, or with a number that is not finite, changes nothing.
pub fn paste_drawn(
    rgba: &mut [u8],
    width: usize,
    height: usize,
    crop: &DrawCrop,
    eye: &DrawnEye,
    share: f32,
) -> bool {
    if width.checked_mul(height).and_then(|n| n.checked_mul(4)) != Some(rgba.len())
        || !eye.fits()
        || !(share > 0.0)
        || !(crop.scale > 0.0)
    {
        return false;
    }
    let share = share.min(1.0);
    // The mask reaches one crop pixel past the grid, which is `scale` picture pixels.
    let corners = [
        [-1.0, -1.0],
        [DRAW_W as f32, -1.0],
        [DRAW_W as f32, DRAW_H as f32],
        [-1.0, DRAW_H as f32],
    ]
    .map(|p| crop.to_picture(p));
    let bound = |axis: usize, limit: usize| {
        let low = corners
            .iter()
            .map(|p| p[axis])
            .fold(f32::INFINITY, f32::min);
        let high = corners
            .iter()
            .map(|p| p[axis])
            .fold(f32::NEG_INFINITY, f32::max);
        let clamp = |v: f32| v.clamp(0.0, limit as f32) as usize;
        clamp(low.floor() - 1.0)..clamp(high.ceil() + 2.0)
    };
    // The answer as whole levels, interleaved per pixel for cache-local cubic reads.
    let (r_plane, rest) = eye.rgb.split_at(DRAW_AREA);
    let (g_plane, b_plane) = rest.split_at(DRAW_AREA);
    let levels: Vec<[f32; 3]> = (0..DRAW_AREA)
        .map(|i| {
            [
                round_ties_even_clamped_255(r_plane[i] * 255.0),
                round_ties_even_clamped_255(g_plane[i] * 255.0),
                round_ties_even_clamped_255(b_plane[i] * 255.0),
            ]
        })
        .collect();
    let mask = |x: i64, y: i64| {
        if x < 0 || y < 0 || x >= DRAW_W as i64 || y >= DRAW_H as i64 {
            0.0
        } else {
            eye.mask[y as usize * DRAW_W + x as usize]
        }
    };
    let y_range = bound(1, height);
    let x_range = bound(0, width);
    let inv_scale = 1.0 / crop.scale;
    let x_step = [crop.x_axis[0] * inv_scale, crop.y_axis[0] * inv_scale];
    let mut changed = false;
    for y in y_range {
        let p0 = crop.to_crop([x_range.start as f32, y as f32]);
        for (dx, x) in x_range.clone().enumerate() {
            let dxf = dx as f32;
            let u = p0[0] + dxf * x_step[0];
            let v = p0[1] + dxf * x_step[1];
            if !(u > -1.0 && v > -1.0 && u < DRAW_W as f32 && v < DRAW_H as f32) {
                continue;
            }
            let weight =
                if u >= 0.0 && v >= 0.0 && u < (DRAW_W - 1) as f32 && v < (DRAW_H - 1) as f32 {
                    let (u0, v0) = (u as usize, v as usize);
                    let (fu, fv) = (u - u0 as f32, v - v0 as f32);
                    let i = v0 * DRAW_W + u0;
                    let top = eye.mask[i] + (eye.mask[i + 1] - eye.mask[i]) * fu;
                    let bottom = eye.mask[i + DRAW_W]
                        + (eye.mask[i + DRAW_W + 1] - eye.mask[i + DRAW_W]) * fu;
                    top + (bottom - top) * fv
                } else {
                    let (u0, v0) = (u.floor(), v.floor());
                    let (fu, fv) = (u - u0, v - v0);
                    let (u0, v0) = (u0 as i64, v0 as i64);
                    let top = mask(u0, v0) + (mask(u0 + 1, v0) - mask(u0, v0)) * fu;
                    let bottom = mask(u0, v0 + 1) + (mask(u0 + 1, v0 + 1) - mask(u0, v0 + 1)) * fu;
                    top + (bottom - top) * fv
                };
            if !(weight >= 1e-3) {
                continue;
            }
            let weight = weight.min(1.0) * share;
            let drawn =
                if u >= 1.0 && v >= 1.0 && u < (DRAW_W - 2) as f32 && v < (DRAW_H - 2) as f32 {
                    bicubic_rgb_interior(&levels, DRAW_W, [u, v])
                } else {
                    bicubic(DRAW_W, DRAW_H, [u, v], |i| levels[i])
                };
            let at = (y * width + x) * 4;
            for k in 0..3 {
                let new = round_clamped_255(drawn[k]);
                let old = rgba[at + k];
                let value =
                    round_ties_even_clamped_255(weight * new + (1.0 - weight) * f32::from(old))
                        as u8;
                changed |= value != old;
                rgba[at + k] = value;
            }
        }
    }
    changed
}

/// Why a drawn pair was not used. The picture is then unchanged.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DrawError;

impl std::fmt::Display for DrawError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the drawing model gave an unusable answer")
    }
}

impl std::error::Error for DrawError {}

/// Gates both answers together and pastes them into the picture, the first eye first.
/// `inputs` are what the model was given, `ear` the lid openings and `strength` the strength it was given.
/// The mask grows in step with the strength, so the gate reads each mean mask divided by it. An eye the gate edits gets the whole
/// mask: a drawn eye blended halfway would show two irises, so blinks are left to the gate.
/// Both answers and the picture are checked before anything is written.
#[allow(clippy::too_many_arguments)]
pub fn compose_drawn(
    rgba: &mut [u8],
    width: usize,
    height: usize,
    crops: [DrawCrop; 2],
    inputs: [&[f32]; 2],
    mut eyes: [DrawnEye; 2],
    ear: [f32; 2],
    strength: f32,
    mut memory: Option<&mut DrawGate>,
) -> Result<bool, DrawError> {
    if width.checked_mul(height).and_then(|n| n.checked_mul(4)) != Some(rgba.len())
        || !eyes.iter().all(DrawnEye::fits)
        || inputs.iter().any(|input| input.len() != 3 * DRAW_AREA)
    {
        return Err(DrawError);
    }
    for eye in &mut eyes {
        for v in &mut eye.mask {
            *v = v.clamp(0.0, 1.0);
        }
    }
    if !(strength > 0.0) {
        return Ok(false);
    }
    let mean = [0, 1].map(|i| mask_mean(&eyes[i].mask) / strength.min(1.0));
    let closed = closed_eyes(ear, memory.as_deref());
    let gates = shared_gate(ear, mean, memory.as_deref_mut());
    if let Some(memory) = memory {
        memory.look_again(closed, mean, gates);
    }
    let mut changed = false;
    for (i, gate) in gates.into_iter().enumerate() {
        let EyeGate::Edit(lift) = gate else { continue };
        let eye = &mut eyes[i];
        if lift != 1.0 {
            for (at, v) in eye.mask.iter_mut().enumerate() {
                *v = (*v * lift).clamp(0.0, 1.0);
                if *v == 0.0 {
                    for k in 0..3 {
                        eye.rgb[k * DRAW_AREA + at] = inputs[i][k * DRAW_AREA + at];
                    }
                }
            }
        }
        changed |= paste_drawn(rgba, width, height, &crops[i], eye, 1.0);
    }
    Ok(changed)
}

/// How far a held input moves toward its new value, given how much it changed as a part of the change that
/// counts as a real movement. From 1 on it takes the new value at once; small shake moves only a little.
pub fn follow_weight(motion: f32) -> f32 {
    if !(motion < 1.0) {
        return 1.0;
    }
    0.2 + 0.8 * smooth((motion - 0.25) / 0.75)
}

const HOLD_MS: u64 = 200;

/// Calms the shake of one eye's corners, so that its crop holds still on a still face.
#[derive(Clone, Copy, Debug, Default)]
pub struct CornerSteady(Option<(u64, [Point; 2])>);

impl CornerSteady {
    /// Takes and returns [inner, outer] in picture pixels. A movement of a corner by 2% of the corner
    /// distance or more passes in the same frame, so the result is never further than that from the input.
    pub fn step(&mut self, t_ms: u64, raw: [Point; 2]) -> [Point; 2] {
        if !raw.iter().flatten().all(|v| v.is_finite()) {
            self.0 = None;
            return raw;
        }
        let out = match self.0 {
            Some((t, held)) if t_ms > t && t_ms - t <= HOLD_MS => {
                let length = |a: Point, b: Point| (a[0] - b[0]).hypot(a[1] - b[1]);
                let moved = length(held[0], raw[0]).max(length(held[1], raw[1]));
                let real = 0.02 * length(raw[0], raw[1]);
                let k = follow_weight(moved / real);
                if k >= 1.0 {
                    raw
                } else {
                    std::array::from_fn(|i| {
                        std::array::from_fn(|j| held[i][j] + (raw[i][j] - held[i][j]) * k)
                    })
                }
            }
            _ => raw,
        };
        self.0 = Some((t_ms, out));
        out
    }

    pub fn reset(&mut self) {
        self.0 = None;
    }
}

/// Calms the shake of the head pose.
#[derive(Clone, Copy, Debug, Default)]
pub struct PoseSteady(Option<(u64, [f32; 2])>);

impl PoseSteady {
    /// Takes and returns [yaw, pitch] in degrees. A change of 4 degrees or more passes in the same frame.
    pub fn step(&mut self, t_ms: u64, raw: [f32; 2]) -> [f32; 2] {
        if !raw.iter().all(|v| v.is_finite()) {
            self.0 = None;
            return [0.0; 2];
        }
        let out = match self.0 {
            Some((t, held)) if t_ms > t && t_ms - t <= HOLD_MS => {
                let moved = (raw[0] - held[0]).abs().max((raw[1] - held[1]).abs());
                let k = follow_weight(moved / 4.0);
                if k >= 1.0 {
                    raw
                } else {
                    std::array::from_fn(|i| held[i] + (raw[i] - held[i]) * k)
                }
            }
            _ => raw,
        };
        self.0 = Some((t_ms, out));
        out
    }

    pub fn reset(&mut self) {
        self.0 = None;
    }
}
