//! Independent reference maths for the drawing rules, from docs/INVARIANTS.md only.
#![allow(dead_code)]

use cue_eye_core::*;
use proptest::prelude::*;

pub const AREA: usize = 192 * 96;

pub fn rand(state: &mut u64) -> u64 {
    *state = state
        .wrapping_mul(0x5851_f42d_4c95_7f2d)
        .wrapping_add(0x1405_7b7e_f767_814f);
    *state >> 33
}

pub fn picture(w: usize, h: usize, seed: u64) -> Vec<u8> {
    let mut s = seed;
    (0..w * h * 4).map(|_| rand(&mut s) as u8).collect()
}

/// A crop in f64.
pub struct Frame {
    pub c: [f64; 2],
    pub x: [f64; 2],
    pub y: [f64; 2],
    pub s: f64,
}

impl Frame {
    /// EC-27.
    pub fn new(inner: [f32; 2], outer: [f32; 2], mirrored: bool) -> Self {
        let i = inner.map(f64::from);
        let o = outer.map(f64::from);
        let mut d = (o[0] - i[0]).hypot(o[1] - i[1]);
        let x = if d < 1e-3 {
            d = 1.0;
            [1.0, 0.0]
        } else {
            [(o[0] - i[0]) / d, (o[1] - i[1]) / d]
        };
        let mut y = if mirrored {
            [x[1], -x[0]]
        } else {
            [-x[1], x[0]]
        };
        if y[1] < 0.0 {
            y = [-y[0], -y[1]];
        }
        let c = std::array::from_fn(|a| (i[a] + o[a]) / 2.0 - 0.05 * d * y[a]);
        Frame {
            c,
            x,
            y,
            s: 2.2 * d / 192.0,
        }
    }

    pub fn to_picture(&self, [u, v]: [f64; 2]) -> [f64; 2] {
        std::array::from_fn(|a| {
            self.c[a] + self.s * ((u - 96.0) * self.x[a] + (v - 48.0) * self.y[a])
        })
    }

    pub fn to_crop(&self, p: [f64; 2]) -> [f64; 2] {
        let d = [p[0] - self.c[0], p[1] - self.c[1]];
        [
            (d[0] * self.x[0] + d[1] * self.x[1]) / self.s + 96.0,
            (d[0] * self.y[0] + d[1] * self.y[1]) / self.s + 48.0,
        ]
    }
}

/// The frame a crop's public fields describe.
pub fn got_frame(c: &DrawCrop) -> Frame {
    Frame {
        c: c.center.map(f64::from),
        x: c.x_axis.map(f64::from),
        y: c.y_axis.map(f64::from),
        s: f64::from(c.scale),
    }
}

/// Cubic convolution weight with a = -0.75.
pub fn kernel(t: f64) -> f64 {
    let a = -0.75;
    let t = t.abs();
    if t <= 1.0 {
        (a + 2.0) * t * t * t - (a + 3.0) * t * t + 1.0
    } else if t < 2.0 {
        a * t * t * t - 5.0 * a * t * t + 8.0 * a * t - 4.0 * a
    } else {
        0.0
    }
}

pub fn cubic(p: [f64; 2], w: usize, h: usize, value: impl Fn(usize, usize) -> f64) -> f64 {
    let base = p.map(f64::floor);
    let mut sum = 0.0;
    for j in -1..=2i64 {
        for i in -1..=2i64 {
            let x = base[0] + i as f64;
            let y = base[1] + j as f64;
            let xi = x.clamp(0.0, (w - 1) as f64) as usize;
            let yi = y.clamp(0.0, (h - 1) as f64) as usize;
            sum += kernel(p[0] - x) * kernel(p[1] - y) * value(xi, yi);
        }
    }
    sum
}

/// EC-28.
pub fn sample_picture(
    rgba: &[u8],
    w: usize,
    h: usize,
    k: usize,
    p: [f64; 2],
    cubic_filter: bool,
) -> f64 {
    let value = |x: usize, y: usize| f64::from(rgba[(y * w + x) * 4 + k]);
    if cubic_filter {
        return cubic(p, w, h, value);
    }
    let x = p[0].clamp(0.0, (w - 1) as f64);
    let y = p[1].clamp(0.0, (h - 1) as f64);
    let (x0, y0) = (x as usize, y as usize);
    let (x1, y1) = ((x0 + 1).min(w - 1), (y0 + 1).min(h - 1));
    let (fx, fy) = (x - x0 as f64, y - y0 as f64);
    (1.0 - fy) * ((1.0 - fx) * value(x0, y0) + fx * value(x1, y0))
        + fy * ((1.0 - fx) * value(x0, y1) + fx * value(x1, y1))
}

/// EC-32: L = rhe(clamp(255 rgb, 0, 255)), in f64 (exact for an f32 colour).
pub fn level_exact(c: f32) -> f64 {
    (255.0 * f64::from(c)).clamp(0.0, 255.0).round_ties_even()
}

/// The other level EC-32 allows: within one single precision step of a half, either neighbour is right.
/// Elsewhere the same as `level_exact`.
pub fn level_f32(c: f32) -> f64 {
    let exact = level_exact(c);
    let product = 255.0 * f64::from(c);
    if !(0.0..255.0).contains(&product) {
        return exact;
    }
    let half = product.floor() + 0.5;
    let p = (255.0f32 * c).abs();
    let step = f64::from(f32::from_bits(p.to_bits() + 1) - p);
    if (product - half).abs() > step {
        return exact;
    }
    if exact == half.floor() { half.ceil() } else { half.floor() }
}

/// The range each byte may have after pasting; rounding in f32 may go either way near a tie.
pub struct Allowed {
    pub lo: Vec<u8>,
    pub hi: Vec<u8>,
    /// Set only at a proven f32 tie: the other result, with the tied levels as f32 rounds them.
    pub tie: Vec<Option<(u8, u8)>>,
}

impl Allowed {
    pub fn of(before: &[u8]) -> Self {
        Allowed {
            lo: before.to_vec(),
            hi: before.to_vec(),
            tie: vec![None; before.len()],
        }
    }

    /// EC-32, with `eps` levels of slack.
    #[allow(clippy::too_many_arguments)]
    pub fn paste(
        &mut self,
        w: usize,
        h: usize,
        f: &Frame,
        rgb: &[f32],
        mask: &[f32],
        share: f64,
        eps: f64,
    ) {
        if !(share > 0.0) {
            return;
        }
        let share = share.min(1.0);
        let level: Vec<f64> = rgb.iter().map(|&c| level_exact(c)).collect();
        // The same step with 255 * rgb taken in f32. It differs only where that product is exactly a
        // tie in f32 and not in exact arithmetic (checked in `level_f32`).
        let single: Vec<f64> = rgb.iter().map(|&c| level_f32(c)).collect();
        for y in 0..h {
            for x in 0..w {
                let q = f.to_crop([x as f64, y as f64]);
                if !(q[0] > -1.0 && q[0] < 192.0 && q[1] > -1.0 && q[1] < 96.0) {
                    continue;
                }
                let mask_at = |q: [f64; 2]| {
                    let base = q.map(f64::floor);
                    let mut m = 0.0;
                    for j in 0..2 {
                        for i in 0..2 {
                            let (u, v) = (base[0] + i as f64, base[1] + j as f64);
                            if (0.0..192.0).contains(&u) && (0.0..96.0).contains(&v) {
                                let wx = 1.0 - (q[0] - u).abs();
                                let wy = 1.0 - (q[1] - v).abs();
                                m += wx * wy * f64::from(mask[v as usize * 192 + u as usize]);
                            }
                        }
                    }
                    m
                };
                let masks = [mask_at(q)];
                let m_lo = masks.iter().copied().fold(f64::INFINITY, f64::min);
                let m_hi = masks.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                if m_hi < 1e-3 - 2e-5 {
                    continue;
                }
                let unsure = m_lo < 1e-3 + 2e-5;
                let weights = [m_lo.clamp(0.0, 1.0) * share, m_hi.min(1.0) * share];
                for k in 0..3 {
                    let n = (y * w + x) * 4 + k;
                    let slack = if eps > 0.0 { 0.02 } else { 0.0 };
                    let range = |level: &[f64], old_lo: u8, old_hi: u8| -> (u8, u8) {
                        let c = cubic(q, 192, 96, |u, v| level[k * AREA + v * 192 + u]);
                        let t_lo = (c - eps).clamp(0.0, 255.0).round();
                        let t_hi = (c + eps).clamp(0.0, 255.0).round();
                        let blend = |s: f64, t: f64, old: u8, add: f64| {
                            (s * t + (1.0 - s) * f64::from(old) + add).round_ties_even() as u8
                        };
                        (
                            weights.iter().map(|&s| blend(s, t_lo, old_lo, -slack)).min().unwrap(),
                            weights.iter().map(|&s| blend(s, t_hi, old_hi, slack)).max().unwrap(),
                        )
                    };
                    let (lo, hi) = range(&level, self.lo[n], self.hi[n]);
                    let base = q.map(f64::floor);
                    let tied = (-1..=2i64).any(|j| {
                        (-1..=2i64).any(|i| {
                            let u = (base[0] + i as f64).clamp(0.0, 191.0) as usize;
                            let v = (base[1] + j as f64).clamp(0.0, 95.0) as usize;
                            let at = k * AREA + v * 192 + u;
                            level[at] != single[at]
                        })
                    });
                    if tied {
                        let (mut a, mut b) = range(&single, self.lo[n], self.hi[n]);
                        if unsure {
                            (a, b) = (a.min(self.lo[n]), b.max(self.hi[n]));
                        }
                        self.tie[n] = Some((a, b));
                    }
                    if unsure {
                        self.lo[n] = self.lo[n].min(lo);
                        self.hi[n] = self.hi[n].max(hi);
                    } else {
                        self.lo[n] = lo;
                        self.hi[n] = hi;
                    }
                }
            }
        }
    }

    pub fn check(&self, got: &[u8]) -> Result<(), String> {
        for (n, &b) in got.iter().enumerate() {
            let tie = self.tie[n].is_some_and(|(lo, hi)| (lo..=hi).contains(&b));
            if !tie && (b < self.lo[n] || b > self.hi[n]) {
                return Err(format!(
                    "byte {n} (pixel {}, channel {}): got {b}, allowed {}..={}",
                    n / 4,
                    n % 4,
                    self.lo[n],
                    self.hi[n]
                ));
            }
        }
        Ok(())
    }
}

pub fn solid(colour: [f32; 3], mask: f32) -> DrawnEye {
    DrawnEye {
        rgb: colour
            .iter()
            .flat_map(|&c| std::iter::repeat_n(c, AREA))
            .collect(),
        mask: vec![mask; AREA],
    }
}

/// A random answer: blocks of colour, a mask of one strength with a hole and soft stripes.
#[derive(Debug, Clone)]
pub struct EyePlan {
    pub strength: f32,
    pub hole: (usize, usize, usize, usize),
    pub block: usize,
}

impl EyePlan {
    pub fn build(&self, seed: u64) -> DrawnEye {
        let mut s = seed;
        let block = self.block;
        let cells: Vec<f32> = (0..3 * AREA)
            .map(|_| (rand(&mut s) % 1200) as f32 / 1000.0 - 0.1)
            .collect();
        let rgb = (0..3 * AREA)
            .map(|n| {
                let (k, i) = (n / AREA, n % AREA);
                cells[k * AREA + (i / 192 / block) * block * 192 + (i % 192 / block) * block]
            })
            .collect();
        let (hu, hv, hw, hh) = self.hole;
        let mask = (0..AREA)
            .map(|i| {
                let (u, v) = (i % 192, i / 192);
                if (hu..hu + hw).contains(&u) && (hv..hv + hh).contains(&v) {
                    0.0
                } else if u % 23 == 0 {
                    self.strength * 0.5
                } else {
                    self.strength
                }
            })
            .collect();
        DrawnEye { rgb, mask }
    }
}

pub fn eye_plan() -> impl Strategy<Value = EyePlan> {
    (
        prop_oneof![
            Just(0.0f32),
            Just(0.003),
            Just(0.012),
            Just(0.045),
            Just(0.07),
            Just(0.13),
            Just(0.4),
            Just(0.9),
            Just(1.0),
            0.0..1.0f32
        ],
        (0usize..192, 0usize..96, 0usize..60, 0usize..40),
        prop_oneof![Just(1usize), Just(4), Just(16)],
    )
        .prop_map(|(strength, hole, block)| EyePlan {
            strength,
            hole,
            block,
        })
}

pub fn compose_ear() -> impl Strategy<Value = f32> {
    prop_oneof![4 => 0.15f32..0.4, 1 => 0.0..0.06f32, 1 => 0.08..0.13f32]
}

/// EC-30 on a first frame.
pub fn oracle_closed(ear: [f32; 2]) -> [bool; 2] {
    let limit = (0.35f32 * 0.2).clamp(0.06, 0.13);
    let c = ear.map(|e| !(e >= limit));
    if c[0] != c[1] && ear.iter().all(|&e| e.is_nan() || e < 2.0 * limit) {
        return [true, true];
    }
    c
}

/// None is Keep, Some(g) is Edit(g).
pub fn oracle_gate(ear: [f32; 2], mean: [f32; 2]) -> [Option<f64>; 2] {
    let closed = oracle_closed(ear);
    if closed[0] || closed[1] {
        return closed.map(|c| if c { None } else { Some(1.0) });
    }
    let edits = mean.map(|m| m >= 0.03);
    let pair = (mean[0] + mean[1]) / 2.0 >= 0.08;
    let empty = mean.map(|m| !(m >= 0.005));
    let w = usize::from(mean[1] <= mean[0]);
    let t = 1 - w;
    if !edits[0] && !edits[1] {
        return if empty[0] != empty[1] {
            [None, None]
        } else {
            [Some(1.0), Some(1.0)]
        };
    }
    if edits[0] != edits[1] && !pair {
        return [None, None];
    }
    if f64::from(mean[w]) < 0.5 * f64::from(mean[t]) {
        if empty[w] {
            return [None, None];
        }
        let mut out = [Some(1.0), Some(1.0)];
        out[w] = Some((f64::from(mean[t]) / f64::from(mean[w])).min(6.0));
        return out;
    }
    [Some(1.0), Some(1.0)]
}

pub fn seen(g: EyeGate) -> Option<f32> {
    match g {
        EyeGate::Keep => None,
        EyeGate::Edit(x) => Some(x),
    }
}

// EC-35: the table of face_pose.rs: mesh index, weight, point on the standard face.
pub const BASIS: [(usize, f64, [f64; 3]); 33] = [
    (4, 0.07090994, [0.0, -0.46317, 7.58658]),
    (6, 0.032100145, [0.0, 2.473255, 5.788627]),
    (10, 0.008446551, [0.0, 8.261778, 4.481535]),
    (33, 0.05872417, [-4.445859, 2.663991, 3.173422]),
    (54, 0.00766708, [-6.279331, 6.615427, 1.42585]),
    (67, 0.009078059, [-3.523964, 8.005976, 3.729163]),
    (117, 0.009791938, [-5.258659, 0.945811, 2.974312]),
    (119, 0.014565368, [-3.300681, 0.861641, 3.872784]),
    (121, 0.018591361, [-1.820731, 1.467954, 4.224124]),
    (127, 0.0051979944, [-7.743095, 2.364999, -2.005167]),
    (129, 0.120625205, [-1.785794, -0.978284, 4.85047]),
    (132, 0.0055600186, [-7.270895, -2.890917, -2.252455]),
    (133, 0.053286184, [-1.856432, 2.585245, 3.757904]),
    (136, 0.066890456, [-5.085276, -7.17859, 0.714711]),
    (143, 0.014816548, [-6.407571, 2.236021, 1.560843]),
    (147, 0.014262834, [-6.234883, -1.94443, 1.663542]),
    (198, 0.025462192, [-1.246815, 0.230297, 5.681036]),
    (205, 0.04725228, [-3.832928, -1.537326, 4.137731]),
    (263, 0.05872417, [4.445859, 2.663991, 3.173422]),
    (284, 0.00766708, [6.279331, 6.615427, 1.42585]),
    (297, 0.009078059, [3.523964, 8.005976, 3.729163]),
    (346, 0.009791938, [5.258659, 0.945811, 2.974312]),
    (348, 0.014565368, [3.300681, 0.861641, 3.872784]),
    (350, 0.018591361, [1.820731, 1.467954, 4.224124]),
    (356, 0.0051979944, [7.743095, 2.364999, -2.005167]),
    (358, 0.120625205, [1.785794, -0.978284, 4.85047]),
    (361, 0.0055600186, [7.270895, -2.890917, -2.252455]),
    (362, 0.053286184, [1.856432, 2.585245, 3.757904]),
    (365, 0.066890456, [5.085276, -7.17859, 0.714711]),
    (372, 0.014816548, [6.407571, 2.236021, 1.560843]),
    (376, 0.014262834, [6.234883, -1.94443, 1.663542]),
    (420, 0.025462192, [1.246815, 0.230297, 5.681036]),
    (425, 0.04725228, [3.832928, -1.537326, 4.137731]),
];

/// For each table row, the row of its left/right partner.
pub fn mirror_order() -> [usize; 33] {
    std::array::from_fn(|i| {
        let c = BASIS[i].2;
        BASIS
            .iter()
            .position(|b| b.2 == [-c[0], c[1], c[2]])
            .expect("symmetric table")
    })
}

/// h = 2 tan(31.5 degrees).
pub const VIEW: f64 = 1.225_600_856_915_398_4;

type M3 = [[f64; 3]; 3];

fn mul(a: M3, b: M3) -> M3 {
    std::array::from_fn(|r| std::array::from_fn(|c| (0..3).map(|k| a[r][k] * b[k][c]).sum()))
}

/// A face seen by the camera of EC-35: standard face turned by [yaw, pitch, roll], at
/// [right, up, distance], with `noise` in standard units. Depth is in pixels, negative toward the camera.
pub fn face(turn: [f64; 3], at: [f64; 3], w: usize, h: usize, noise: &[f64]) -> [[f32; 3]; 33] {
    let [yaw, pitch, roll] = turn.map(f64::to_radians);
    let ry = [
        [yaw.cos(), 0.0, yaw.sin()],
        [0.0, 1.0, 0.0],
        [-yaw.sin(), 0.0, yaw.cos()],
    ];
    let rx = [
        [1.0, 0.0, 0.0],
        [0.0, pitch.cos(), -pitch.sin()],
        [0.0, pitch.sin(), pitch.cos()],
    ];
    let rz = [
        [roll.cos(), -roll.sin(), 0.0],
        [roll.sin(), roll.cos(), 0.0],
        [0.0, 0.0, 1.0],
    ];
    let r = mul(rz, mul(ry, rx));
    let placed: [[f64; 3]; 33] = std::array::from_fn(|i| {
        let c: [f64; 3] = std::array::from_fn(|a| BASIS[i].2[a] + noise[i * 3 + a]);
        let p: [f64; 3] = std::array::from_fn(|a| (0..3).map(|k| r[a][k] * c[k]).sum());
        [p[0] + at[0], p[1] + at[1], at[2] - p[2]]
    });
    let focal = h as f64 / VIEW;
    let mean = placed.iter().map(|p| p[2]).sum::<f64>() / 33.0;
    placed.map(|p| {
        [
            (w as f64 / 2.0 + focal * p[0] / p[2]) as f32,
            (h as f64 / 2.0 - focal * p[1] / p[2]) as f32,
            ((p[2] - mean) * focal / at[2]) as f32,
        ]
    })
}

fn jacobi(mut a: [[f64; 4]; 4]) -> [f64; 4] {
    let mut v = [[0.0; 4]; 4];
    for i in 0..4 {
        v[i][i] = 1.0;
    }
    for _ in 0..60 {
        for p in 0..4 {
            for q in p + 1..4 {
                if a[p][q] == 0.0 {
                    continue;
                }
                let th = (a[q][q] - a[p][p]) / (2.0 * a[p][q]);
                let t = th.signum() / (th.abs() + (th * th + 1.0).sqrt());
                let c = 1.0 / (t * t + 1.0).sqrt();
                let s = t * c;
                for k in 0..4 {
                    let (x, y) = (a[k][p], a[k][q]);
                    a[k][p] = c * x - s * y;
                    a[k][q] = s * x + c * y;
                }
                for k in 0..4 {
                    let (x, y) = (a[p][k], a[q][k]);
                    a[p][k] = c * x - s * y;
                    a[q][k] = s * x + c * y;
                    let (x, y) = (v[k][p], v[k][q]);
                    v[k][p] = c * x - s * y;
                    v[k][q] = s * x + c * y;
                }
            }
        }
    }
    let best = (0..4).max_by(|&i, &j| a[i][i].total_cmp(&a[j][j])).unwrap();
    std::array::from_fn(|k| v[k][best])
}

/// Weighted least squares similarity taking the standard face onto `q`: (size factor, rotation).
fn fit(q: &[[f64; 3]; 33]) -> (f64, M3) {
    let total: f64 = BASIS.iter().map(|b| b.1).sum();
    let mean = |p: &dyn Fn(usize) -> [f64; 3]| -> [f64; 3] {
        std::array::from_fn(|a| (0..33).map(|i| BASIS[i].1 * p(i)[a]).sum::<f64>() / total)
    };
    let cm = mean(&|i| BASIS[i].2);
    let qm = mean(&|i| q[i]);
    let mut s = [[0.0; 3]; 3];
    let mut var = 0.0;
    for i in 0..33 {
        let c: [f64; 3] = std::array::from_fn(|a| BASIS[i].2[a] - cm[a]);
        let d: [f64; 3] = std::array::from_fn(|a| q[i][a] - qm[a]);
        for a in 0..3 {
            var += BASIS[i].1 * c[a] * c[a];
            for b in 0..3 {
                s[a][b] += BASIS[i].1 * c[a] * d[b];
            }
        }
    }
    // Horn's quaternion matrix.
    let n = [
        [
            s[0][0] + s[1][1] + s[2][2],
            s[1][2] - s[2][1],
            s[2][0] - s[0][2],
            s[0][1] - s[1][0],
        ],
        [
            s[1][2] - s[2][1],
            s[0][0] - s[1][1] - s[2][2],
            s[0][1] + s[1][0],
            s[2][0] + s[0][2],
        ],
        [
            s[2][0] - s[0][2],
            s[0][1] + s[1][0],
            -s[0][0] + s[1][1] - s[2][2],
            s[1][2] + s[2][1],
        ],
        [
            s[0][1] - s[1][0],
            s[2][0] + s[0][2],
            s[1][2] + s[2][1],
            -s[0][0] - s[1][1] + s[2][2],
        ],
    ];
    let scale = n.iter().flatten().fold(0.0f64, |m, v| m.max(v.abs()));
    if scale == 0.0 {
        return (0.0, [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]);
    }
    let [w, x, y, z] = jacobi(n.map(|r| r.map(|v| v / scale)));
    let r = [
        [
            w * w + x * x - y * y - z * z,
            2.0 * (x * y - w * z),
            2.0 * (x * z + w * y),
        ],
        [
            2.0 * (x * y + w * z),
            w * w - x * x + y * y - z * z,
            2.0 * (y * z - w * x),
        ],
        [
            2.0 * (x * z - w * y),
            2.0 * (y * z + w * x),
            w * w - x * x - y * y + z * z,
        ],
    ];
    let mut dot = 0.0;
    for a in 0..3 {
        for b in 0..3 {
            dot += r[b][a] * s[a][b];
        }
    }
    (dot / var, r)
}

/// EC-35: the two size factors the floor of 1e-9 applies to, k1 and k1 k2.
pub fn size_factors(points: &[[f32; 3]; 33], w: usize, h: usize) -> [f64; 2] {
    let a = VIEW * w as f64 / h as f64;
    let f: [[f64; 3]; 33] = std::array::from_fn(|i| {
        let p = points[i].map(f64::from);
        [
            (p[0] / w as f64 - 0.5) * a,
            (0.5 - p[1] / h as f64) * VIEW,
            p[2] * a / w as f64,
        ]
    });
    let total: f64 = BASIS.iter().map(|b| b.1).sum();
    let z0 = (0..33).map(|i| BASIS[i].1 * f[i][2]).sum::<f64>() / total;
    let k1 = fit(&f.map(|p| [p[0], p[1], -p[2]])).0;
    let k2 = fit(&f.map(|p| {
        let z = (p[2] - z0 + 1.0) / k1;
        [p[0] * z, p[1] * z, -z]
    }))
    .0;
    [k1, k1 * k2]
}

/// EC-35.
pub fn oracle_pose(points: &[[f32; 3]; 33], w: usize, h: usize) -> [f64; 2] {
    if w == 0 || h == 0 || points.iter().flatten().any(|v| !v.is_finite()) {
        return [0.0, 0.0];
    }
    let a = VIEW * w as f64 / h as f64;
    let f: [[f64; 3]; 33] = std::array::from_fn(|i| {
        let p = points[i].map(f64::from);
        [
            (p[0] / w as f64 - 0.5) * a,
            (0.5 - p[1] / h as f64) * VIEW,
            p[2] * a / w as f64,
        ]
    });
    let total: f64 = BASIS.iter().map(|b| b.1).sum();
    let z0 = (0..33).map(|i| BASIS[i].1 * f[i][2]).sum::<f64>() / total;
    let k1 = fit(&f.map(|p| [p[0], p[1], -p[2]])).0;
    if !(k1 > 1e-9) {
        return [0.0, 0.0];
    }
    let placed = |k: f64| {
        f.map(|p| {
            let z = (p[2] - z0 + 1.0) / k;
            [p[0] * z, p[1] * z, -z]
        })
    };
    let k2 = fit(&placed(k1)).0;
    if !(k1 * k2 > 1e-9) {
        return [0.0, 0.0];
    }
    let r = fit(&placed(k1 * k2)).1;
    [
        (-r[2][0]).atan2(r[0][0].hypot(r[1][0])).to_degrees(),
        r[2][1].atan2(r[2][2]).to_degrees(),
    ]
}

// ---------------------------------------------------------------------------------------------------
// EC-30 and EC-36: an independent model of the gate memory, from the rule text.

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Mem {
    pub closed: [bool; 2],
    pub closed_for: [u8; 2],
    pub over: [u8; 2],
    pub edits: [bool; 2],
    pub pair: bool,
    pub level: [f32; 2],
    pub nudge: [usize; 2],
    pub wait: [u8; 2],
    pub failed: [u8; 2],
    pub faint: [u8; 2],
    /// (eye, nudge, value before)
    pub look: Option<(usize, usize, f32)>,
}

pub const FIRST: Mem = Mem {
    closed: [false; 2],
    closed_for: [0; 2],
    over: [0; 2],
    edits: [false; 2],
    pair: false,
    level: [0.2; 2],
    nudge: [0; 2],
    wait: [0; 2],
    failed: [0; 2],
    faint: [0; 2],
    look: None,
};

pub fn mem(g: &DrawGate) -> Mem {
    Mem {
        closed: g.closed,
        closed_for: g.closed_for,
        over: g.over,
        edits: g.edits,
        pair: g.pair,
        level: g.level,
        nudge: g.nudge,
        wait: g.wait,
        failed: g.failed,
        faint: g.faint,
        look: g.look.as_ref().map(|l| (l.eye, l.nudge, l.before)),
    }
}

pub fn gate_of(m: Mem) -> DrawGate {
    DrawGate {
        closed: m.closed,
        closed_for: m.closed_for,
        over: m.over,
        edits: m.edits,
        pair: m.pair,
        level: m.level,
        nudge: m.nudge,
        wait: m.wait,
        failed: m.failed,
        faint: m.faint,
        look: m.look.map(|(eye, nudge, before)| Look { eye, nudge, before }),
    }
}

/// EC-30: l(v).
pub fn limit_of(v: f32) -> f32 {
    (0.35 * v).clamp(0.06, 0.13)
}

/// EC-30: over_i of this frame.
pub fn model_over(ear: [f32; 2], m: &Mem) -> [u8; 2] {
    std::array::from_fn(|i| {
        if m.closed[i] && m.closed_for[i] >= 30 && ear[i] >= limit_of(m.level[i]) {
            m.over[i].saturating_add(1)
        } else {
            0
        }
    })
}

/// EC-30: closed_i with memory.
pub fn model_closed(ear: [f32; 2], m: Option<&Mem>) -> [bool; 2] {
    let limit: [f32; 2] = std::array::from_fn(|i| limit_of(m.map_or(0.2, |m| m.level[i])));
    let c: [bool; 2] = std::array::from_fn(|i| match m {
        Some(m) if m.closed[i] => !(ear[i] >= limit[i] + 0.01) && model_over(ear, m)[i] < 14,
        _ => !(ear[i] >= limit[i]),
    });
    if c[0] != c[1] && (0..2).all(|k| ear[k].is_nan() || ear[k] < 2.0 * limit[k]) {
        return [true, true];
    }
    c
}

/// EC-30 with memory: the gates (None is Keep) and the memory afterwards.
pub fn model_gate(ear: [f32; 2], mean: [f32; 2], m: &mut Mem) -> [Option<f32>; 2] {
    let closed = model_closed(ear, Some(m));
    m.over = model_over(ear, m);
    let edits: [bool; 2] =
        std::array::from_fn(|i| mean[i] >= if m.edits[i] { 0.025 } else { 0.035 });
    let pair = (mean[0] + mean[1]) / 2.0 >= if m.pair { 0.07 } else { 0.09 };
    m.closed = closed;
    m.edits = edits;
    m.pair = pair;
    for i in 0..2 {
        if ear[i].is_finite() {
            let k: f32 = if !closed[i] {
                1.0 / 60.0
            } else if m.closed_for[i] >= 30 && ear[i] >= 0.06 {
                1.0 / 10.0
            } else {
                0.0
            };
            m.level[i] += (ear[i] - m.level[i]) * k;
        }
        m.closed_for[i] = if closed[i] {
            m.closed_for[i].saturating_add(1)
        } else {
            0
        };
    }
    let empty: [bool; 2] = std::array::from_fn(|i| !(mean[i] >= 0.005));
    let w = usize::from(mean[1] <= mean[0]);
    let t = 1 - w;
    if closed[0] || closed[1] {
        return closed.map(|c| if c { None } else { Some(1.0) });
    }
    if !edits[0] && !edits[1] {
        return if empty[0] != empty[1] {
            [None, None]
        } else {
            [Some(1.0), Some(1.0)]
        };
    }
    if edits[0] != edits[1] && !pair {
        return [None, None];
    }
    if mean[w] < 0.5 * mean[t] {
        if empty[w] {
            return [None, None];
        }
        let mut out = [Some(1.0), Some(1.0)];
        out[w] = Some((mean[t] / mean[w]).min(6.0));
        return out;
    }
    [Some(1.0), Some(1.0)]
}

/// EC-36: the faint eye.
pub fn model_faint(closed: [bool; 2], mean: [f32; 2]) -> Option<usize> {
    let w = usize::from(mean[1] <= mean[0]);
    let t = 1 - w;
    (!closed[0] && !closed[1] && mean[t] >= 0.2 && mean[w] < 0.5 * mean[t]).then_some(w)
}

/// EC-36: look_again. `keep` says which gates are Keep.
pub fn model_look(m: &mut Mem, closed: [bool; 2], mean: [f32; 2], keep: [bool; 2]) {
    let pending = m.look.take();
    if closed[0] || closed[1] {
        m.wait = [0; 2];
        m.failed = [0; 2];
        return;
    }
    for i in 0..2 {
        m.wait[i] = m.wait[i].saturating_sub(1);
        if mean[i] >= 0.03 && mean[i] >= 0.5 * mean[1 - i] {
            m.failed[i] = 0;
            m.wait[i] = 0;
        }
    }
    if let Some((k, n, v)) = pending {
        if mean[k] > v && mean[k] >= 0.03 {
            m.nudge[k] = n;
            m.failed[k] = 0;
        } else {
            m.failed[k] = m.failed[k].saturating_add(1);
            let back = 2u32.saturating_pow(u32::from(m.failed[k]) - 1).min(15);
            m.wait[k] = back as u8;
        }
        return;
    }
    let w = usize::from(mean[1] <= mean[0]);
    m.faint[w] = if model_faint(closed, mean) == Some(w) {
        m.faint[w].saturating_add(1)
    } else {
        0
    };
    m.faint[1 - w] = 0;
    let untouched = (0..2).all(|i| keep[i] || !(mean[i] >= 0.005));
    if m.wait[w] == 0 && (untouched || m.faint[w] >= 4) {
        let others = [(m.nudge[w] + 1) % 3, (m.nudge[w] + 2) % 3];
        m.look = Some((w, others[usize::from(m.failed[w] % 2)], mean[w]));
    }
}

// ---------------------------------------------------------------------------------------------------
// EC-37 with EC-5, EC-6, EC-9 and EC-14: an independent model of the policy.

#[derive(Debug, Clone)]
pub struct PolicyModel {
    pub enabled: bool,
    pub max: f32,
    pub ctx: (u8, u64),
    pub two: bool,
    pub s: f64,
    pub previous: Option<u64>,
    pub face: Option<(u64, f32)>,
    pub on: bool,
    pub since: Option<u64>,
}

pub fn ctx_of(id: u8) -> Context {
    match id {
        0 => Context::Idle,
        1 => Context::Listening,
        2 => Context::Asked,
        _ => Context::Speaking,
    }
}

impl PolicyModel {
    pub fn new() -> Self {
        PolicyModel {
            enabled: false,
            max: 1.0,
            ctx: (0, 0),
            two: false,
            s: 0.0,
            previous: None,
            face: None,
            on: false,
            since: None,
        }
    }

    pub fn set_enabled(&mut self, on: bool) {
        if on && !self.enabled {
            self.s = 0.0;
            self.previous = None;
            self.face = None;
            self.on = false;
            self.since = None;
        }
        self.enabled = on;
    }

    pub fn set_max(&mut self, v: f32) {
        self.max = if v.is_nan() { 0.0 } else { v.clamp(0.0, 1.0) };
    }

    pub fn set_two(&mut self, two: bool) {
        if two != self.two {
            self.on = false;
            self.since = None;
        }
        self.two = two;
    }

    pub fn context_at(&self, t: u64) -> u8 {
        let age = t.saturating_sub(self.ctx.1);
        if age > 10_000 {
            0
        } else if self.ctx.0 == 2 && age > 8_000 {
            1
        } else {
            self.ctx.0
        }
    }

    /// The output strength of this step. The target of one observation is EC-2 (`target_strength`,
    /// checked by its own test); what is kept of it is modelled here.
    pub fn step(&mut self, o: &Observation) -> f64 {
        let t = o.t_ms;
        // EC-1: any field that is not finite makes the target of this observation 0, face or no face.
        let finite = o.gaze_deg.iter().chain(&o.head_deg).chain(&o.openness).all(|v| v.is_finite())
            && o.quality.is_finite();
        let held = if o.face {
            let v = target_strength(o, ctx_of(self.context_at(t)));
            self.face = Some((t, v));
            v
        } else {
            match self.face {
                Some((at, v)) if t >= at && t - at <= 100 => v,
                _ => 0.0,
            }
        };
        let g = if self.enabled && finite { held } else { 0.0 };
        let lost = !o.face && !matches!(self.face, Some((at, _)) if t >= at && t - at <= 100);
        if !self.enabled || lost {
            self.on = false;
            self.since = None;
        } else if self.two {
            let asks = if self.on { g <= 0.2 } else { g >= 0.8 };
            if !asks {
                self.since = None;
            } else {
                let since = match self.since {
                    Some(s) if s <= t => s,
                    _ => t,
                };
                self.since = Some(since);
                if t - since >= 100 {
                    self.on = !self.on;
                    self.since = None;
                }
            }
        }
        let goal = if !self.two {
            f64::from(g)
        } else if self.on {
            1.0
        } else {
            0.0
        };
        let dt = self.previous.map_or(0, |p| t.saturating_sub(p)).min(100) as f64;
        self.s = if goal > self.s {
            (self.s + 0.004 * dt).min(goal)
        } else {
            (self.s - 0.008 * dt).max(goal)
        };
        self.previous = Some(t);
        if !self.two {
            self.s.min(f64::from(self.max))
        } else if self.max > 0.0 {
            self.s
        } else {
            0.0
        }
    }
}

/// An observation whose EC-2 target is S((quality - 0.35) / 0.25).
pub fn look_at_camera(t_ms: u64, quality: f32) -> Observation {
    Observation {
        t_ms,
        face: true,
        gaze_deg: [0.0, 0.0],
        head_deg: [0.0; 3],
        openness: [1.0; 2],
        quality,
    }
}

/// The smallest quality whose target passes `ok` (monotone in quality), and the one just below it.
pub fn quality_edge(ok: impl Fn(f32) -> bool) -> [f32; 2] {
    let (mut lo, mut hi) = (0.35f32.to_bits(), 0.60f32.to_bits());
    while hi - lo > 1 {
        let mid = (lo + hi) / 2;
        if ok(target_strength(
            &look_at_camera(0, f32::from_bits(mid)),
            Context::Idle,
        )) {
            hi = mid;
        } else {
            lo = mid;
        }
    }
    [f32::from_bits(lo), f32::from_bits(hi)]
}
