use cue_eye_core::*;
use proptest::prelude::*;
use proptest::test_runner::RngSeed;
use std::sync::Barrier;
use std::thread;

// Absolute error for normalized f32 outputs. Pixel flow and distance use a
// combined absolute and relative tolerance of 4e-6 * max(1, |expected|).
const EPS: f64 = 2e-6;
const SEED: u64 = 0xc0e_e1ec_2026;

fn smooth(x: f64) -> f64 {
    let u = x.clamp(0.0, 1.0);
    3.0 * u.powi(2) - 2.0 * u.powi(3)
}

fn fall(x: f64, a: f64, b: f64) -> f64 {
    1.0 - smooth((x - a) / (b - a))
}

fn expected_target(o: &Observation, mode: u8) -> f64 {
    if !o.face {
        return 0.0;
    }
    let [yaw, pitch] = o.gaze_deg.map(f64::from);
    let [head_yaw, head_pitch, _] = o.head_deg.map(f64::from);
    let (a, b) = if mode >= 2 {
        (18.0, 25.0)
    } else {
        (15.0, 22.0)
    };
    fall(yaw.hypot(pitch), a, b)
        * fall(head_yaw.abs().max(head_pitch.abs()), 15.0, 30.0)
        * smooth((f64::from(o.quality) - 0.35) / 0.25)
}

fn context(mode: u8) -> Context {
    match mode {
        0 => Context::Idle,
        1 => Context::Listening,
        2 => Context::Asked,
        _ => Context::Speaking,
    }
}

fn ctx_id(ctx: Context) -> u8 {
    match ctx {
        Context::Idle => 0,
        Context::Listening => 1,
        Context::Asked => 2,
        Context::Speaking => 3,
    }
}

fn advice_id(advice: Advice) -> u8 {
    match advice {
        Advice::Ok => 0,
        Advice::TooDark => 1,
        Advice::Backlit => 2,
        Advice::GlassesGlare => 3,
        Advice::TooFar => 4,
        Advice::FaceTurned => 5,
        Advice::NoFace => 6,
    }
}

fn advice(id: u8) -> Advice {
    match id {
        0 => Advice::Ok,
        1 => Advice::TooDark,
        2 => Advice::Backlit,
        3 => Advice::GlassesGlare,
        4 => Advice::TooFar,
        5 => Advice::FaceTurned,
        _ => Advice::NoFace,
    }
}

fn reading(t_ms: u64) -> Observation {
    Observation {
        t_ms,
        face: true,
        gaze_deg: [8.0, -8.0],
        head_deg: [0.0; 3],
        openness: [1.0; 2],
        quality: 1.0,
    }
}

// Proptest needs Debug on generated values. The public Observation need only
// implement the Clone and Copy traits declared in the contract.
#[derive(Debug)]
struct GeneratedObservation {
    face: bool,
    gaze: [f32; 2],
    head: [f32; 3],
    openness: [f32; 2],
    quality: f32,
}

impl GeneratedObservation {
    fn at(&self, t_ms: u64) -> Observation {
        Observation {
            t_ms,
            face: self.face,
            gaze_deg: self.gaze,
            head_deg: self.head,
            openness: self.openness,
            quality: self.quality,
        }
    }
}

fn observations() -> impl Strategy<Value = GeneratedObservation> {
    (
        prop_oneof![8 => Just(true), 1 => Just(false)],
        (0.0f32..35.0, -3.15f32..3.15),
        (-34.0f32..34.0, -34.0f32..34.0, -180.0f32..180.0),
        (-0.2f32..1.2, -0.2f32..1.2),
        prop_oneof![2 => 0.35f32..0.60, 1 => -0.2f32..1.2, 2 => Just(0.9)],
    )
        .prop_map(
            |(face, (radius, angle), (yaw, pitch, roll), (left, right), quality)| {
                GeneratedObservation {
                    face,
                    gaze: [radius * angle.cos(), radius * angle.sin()],
                    head: [yaw, pitch, roll],
                    openness: [left, right],
                    quality,
                }
            },
        )
}

fn active() -> Policy {
    let mut policy = Policy::new();
    policy.set_enabled(true);
    policy
}

fn prime(policy: &mut Policy, start: u64) -> Decision {
    let mut decision = policy.step(&reading(start));
    for i in 1..=60 {
        decision = policy.step(&reading(start + i * 20));
    }
    decision
}

fn case_dimensions() -> impl Strategy<Value = (usize, usize, usize, usize, usize, usize)> {
    (1usize..=19, 1usize..=17, any::<bool>(), any::<bool>())
        .prop_flat_map(|(width, height, right, bottom)| {
            (
                Just(width),
                Just(height),
                1..=width,
                1..=height,
                Just(right),
                Just(bottom),
            )
        })
        .prop_map(|(width, height, w, h, right, bottom)| {
            (
                width,
                height,
                if right { width - w } else { 0 },
                if bottom { height - h } else { 0 },
                w,
                h,
            )
        })
}

fn pixels(width: usize, height: usize, salt: u8) -> Vec<u8> {
    (0..width * height * 4)
        .map(|i| salt.wrapping_add((i * 73 + i / 7 * 11) as u8))
        .collect()
}

fn limit_flow_f64(dx: f32, dy: f32, iris_diameter_px: f32) -> (f64, f64) {
    if !dx.is_finite() || !dy.is_finite() || !iris_diameter_px.is_finite() {
        return (0.0, 0.0);
    }
    let dx = f64::from(dx);
    let dy = f64::from(dy);
    let ceiling = (0.45 * f64::from(iris_diameter_px)).max(0.0);
    let len = dx.hypot(dy);
    if len <= ceiling {
        (dx, dy)
    } else if len == 0.0 {
        (0.0, 0.0)
    } else {
        let scale = ceiling / len;
        (dx * scale, dy * scale)
    }
}

fn expected_warp_pixel(
    original: &[u8],
    width: usize,
    roi: &EyeRoi,
    [rx, ry]: [usize; 2],
    [dx, dy]: [f32; 2],
    gain: f32,
    strength: f32,
) -> [u8; 4] {
    let dst_idx = ((roi.y + ry) * width + (roi.x + rx)) * 4;
    if !strength.is_finite() {
        return [
            original[dst_idx],
            original[dst_idx + 1],
            original[dst_idx + 2],
            original[dst_idx + 3],
        ];
    }
    let s = f64::from(strength).clamp(0.0, 1.0);
    let (ldx, ldy) = limit_flow_f64(dx, dy, roi.iris_diameter_px);
    let g = if gain.is_finite() {
        f64::from(gain).clamp(0.5, 1.5)
    } else {
        1.0
    };
    let sx = (rx as f64 + s * ldx).clamp(0.0, (roi.w - 1) as f64);
    let sy = (ry as f64 + s * ldy).clamp(0.0, (roi.h - 1) as f64);
    let x0 = sx.floor() as usize;
    let y0 = sy.floor() as usize;
    let x1 = (x0 + 1).min(roi.w - 1);
    let y1 = (y0 + 1).min(roi.h - 1);
    let fx = sx - x0 as f64;
    let fy = sy - y0 as f64;
    let sample = |px: usize, py: usize, c: usize| -> f64 {
        f64::from(original[((roi.y + py) * width + (roi.x + px)) * 4 + c])
    };
    let gain_scale = 1.0 + (g - 1.0) * s;
    let mut out = [0u8; 4];
    for (c, slot) in out.iter_mut().take(3).enumerate() {
        let top = sample(x0, y0, c) * (1.0 - fx) + sample(x1, y0, c) * fx;
        let bot = sample(x0, y1, c) * (1.0 - fx) + sample(x1, y1, c) * fx;
        let val = (top * (1.0 - fy) + bot * fy) * gain_scale;
        *slot = val.clamp(0.0, 255.0).round() as u8;
    }
    out[3] = original[dst_idx + 3];
    out
}

fn inset_roi_dimensions() -> impl Strategy<Value = (usize, usize, usize, usize, usize, usize)> {
    (10usize..=22, 8usize..=18).prop_flat_map(|(width, height)| {
        (Just(width), Just(height), 1usize..=2, 1usize..=2).prop_flat_map(
            |(width, height, x, y)| {
                let max_w = width - x - 1;
                let max_h = height - y - 1;
                (
                    Just(width),
                    Just(height),
                    Just(x),
                    Just(y),
                    4usize..=max_w,
                    4usize..=max_h,
                )
            },
        )
    })
}

#[derive(Debug)]
enum PolicyOp {
    SetEnabled(bool),
    SetMaxStrength(f32),
    SetContext(u8),
    Step {
        dt: i64,
        obs: GeneratedObservation,
        corrupt_field: Option<(u8, u8)>, // (field 0..8, bad kind 0..3)
    },
}

fn bad_f32(kind: u8) -> f32 {
    match kind {
        0 => f32::NAN,
        1 => f32::INFINITY,
        _ => f32::NEG_INFINITY,
    }
}

fn policy_ops() -> impl Strategy<Value = Vec<PolicyOp>> {
    let op = prop_oneof![
        3 => any::<bool>().prop_map(PolicyOp::SetEnabled),
        3 => prop_oneof![
            5 => 0.0f32..=1.0,
            1 => -2.0f32..0.0,
            1 => 1.01f32..3.0,
            1 => Just(f32::NAN),
            1 => Just(f32::INFINITY),
            1 => Just(f32::NEG_INFINITY),
        ].prop_map(PolicyOp::SetMaxStrength),
        3 => (0u8..4).prop_map(PolicyOp::SetContext),
        14 => (
            prop_oneof![
                6 => 1i64..=45,
                2 => 46i64..=250,
                1 => Just(0i64),
                1 => -180i64..=-1,
                1 => 250i64..=4_500,
            ],
            observations(),
            prop_oneof![
                9 => Just(None),
                1 => (0u8..8, 0u8..3).prop_map(Some),
            ],
        ).prop_map(|(dt, obs, corrupt_field)| PolicyOp::Step { dt, obs, corrupt_field }),
    ];
    prop::collection::vec(op, 40..90)
}

struct PolicyRef {
    enabled: bool,
    max_strength: f64,
    ctx_mode: u8,
    ctx_t_ms: u64,
    last_t_ms: Option<u64>,
    // Last seen face since turning on (EC-6, EC-14): every face=true step replaces it,
    // whatever its timestamp, with target 0 when any field is non-finite (EC-1).
    last_face: Option<(u64, f64)>,
    // Valid interval [s_lo, s_hi] for internal uncapped s under EC-5/EC-6/EC-14.
    // Pinned to a single value (s_lo == s_hi) whenever not hidden by max_strength.
    s_lo: f64,
    s_hi: f64,
    // Max forward gap between consecutive face=false steps since last seen face,
    // and whether absence timestamps stayed non-decreasing (for EC-6 260 ms check).
    absent_max_gap: u64,
    absent_monotonic: bool,
    last_output: Option<f32>,
    cap_changed_since_step: bool,
}

impl PolicyRef {
    fn new() -> Self {
        Self {
            enabled: false,
            max_strength: 1.0,
            ctx_mode: 0,
            ctx_t_ms: 0,
            last_t_ms: None,
            last_face: None,
            s_lo: 0.0,
            s_hi: 0.0,
            absent_max_gap: 0,
            absent_monotonic: true,
            last_output: None,
            cap_changed_since_step: false,
        }
    }

    fn set_enabled(&mut self, on: bool) {
        if on && !self.enabled {
            self.s_lo = 0.0;
            self.s_hi = 0.0;
            self.last_t_ms = None;
            self.last_face = None;
            self.absent_max_gap = 0;
            self.absent_monotonic = true;
            self.cap_changed_since_step = true;
        }
        self.enabled = on;
    }

    fn set_max_strength(&mut self, v: f32) {
        let next = if v.is_nan() {
            0.0
        } else {
            f64::from(v).clamp(0.0, 1.0)
        };
        if (next - self.max_strength).abs() > 0.0 {
            self.cap_changed_since_step = true;
        }
        self.max_strength = next;
    }

    fn set_context(&mut self, mode: u8, t_ms: u64) {
        self.ctx_mode = mode;
        self.ctx_t_ms = t_ms;
    }

    fn context_at(&self, t_ms: u64) -> u8 {
        let age = t_ms.saturating_sub(self.ctx_t_ms);
        if age > 10_000 {
            0
        } else if self.ctx_mode == 2 && age > 8_000 {
            1
        } else {
            self.ctx_mode
        }
    }

    fn obs_finite(o: &Observation) -> bool {
        o.gaze_deg.iter().all(|v| v.is_finite())
            && o.head_deg.iter().all(|v| v.is_finite())
            && o.openness.iter().all(|v| v.is_finite())
            && o.quality.is_finite()
    }
}

#[derive(Debug, Clone)]
enum SteadyOp {
    Reset,
    Step {
        dt: i64,
        mode: u8,
        dx: f32,
        dy: f32,
        corrupt: Option<(bool, u8)>,
    },
}

fn steady_op_strategy() -> impl Strategy<Value = SteadyOp> {
    prop_oneof![
        1 => Just(SteadyOp::Reset),
        11 => (
            prop_oneof![
                1 => -80i64..=-1,
                1 => Just(0i64),
                5 => 1i64..=199,
                1 => Just(200i64),
                2 => 201i64..=350,
            ],
            0u8..=3,
            -1.0f32..=1.0,
            -1.0f32..=1.0,
            prop_oneof![
                10 => Just(None),
                1 => (any::<bool>(), 0u8..=2).prop_map(Some),
            ],
        ).prop_map(|(dt, mode, dx, dy, corrupt)| SteadyOp::Step { dt, mode, dx, dy, corrupt }),
    ]
}

fn upper_median_f32(vals: &mut [f32]) -> f32 {
    vals.sort_by(|a, b| a.total_cmp(b));
    vals[vals.len() / 2]
}

fn ref_lens_usable(r: &LensRest) -> bool {
    let all_finite = r.offset[0][0].is_finite()
        && r.offset[0][1].is_finite()
        && r.offset[1][0].is_finite()
        && r.offset[1][1].is_finite()
        && r.gaze_deg[0].is_finite()
        && r.gaze_deg[1].is_finite();
    if !all_finite {
        return false;
    }
    let l0 = f64::from(r.offset[0][0]).hypot(f64::from(r.offset[0][1]));
    let l1 = f64::from(r.offset[1][0]).hypot(f64::from(r.offset[1][1]));
    let g = f64::from(r.gaze_deg[0]).hypot(f64::from(r.gaze_deg[1]));
    l0 <= 0.12 && l1 <= 0.12 && g <= 15.0
}

// --- EC-24 Head turn helpers and independent f64 reference ---

// Direct f64 reference vs f32 implementation on identical f32 points:
// for coordinates up to 1920 px (1 ULP ~ 2.44e-4 px) and eye distance D >= 30 px,
// worst-case f32 subtraction and projection rounding stays below ~5e-4 deg;
// 2e-3 deg leaves safety margin without masking sign, axis, or constant bugs.
const EC24_FORMULA_TOL: f64 = 2e-3;

// Move, scale, and roll invariance across f32-quantized transformed points:
// re-quantizing shifted/scaled/rotated coordinates around ~2000 px adds up to
// ~1e-3 deg of input quantization drift at D >= 30 px; 5e-3 deg absorbs f32
// rounding while failing loudly on image-axis, scale, or translation bugs.
const EC24_TRANSFORM_TOL: f64 = 5e-3;

// Exact x -> -x mirroring only flips the IEEE-754 sign bit and reorders points,
// so pure f32 arithmetic is nearly bit-exact; 1e-4 deg allows minor FMA or
// operand-ordering ULP differences.
const EC24_MIRROR_TOL: f64 = 1e-4;

#[derive(Debug, Clone, Copy)]
struct Ec24Face {
    points: [[f32; 2]; 7],
    center: [f64; 2],
    eye_dist: f64,
}

type Ec24BaseGeom = (
    (f64, f64, f64, f64),
    (f64, f64, f64, f64),
    (f64, f64, f64, f64),
);

fn ec24_expected_pose_f64(points: [[f32; 2]; 7]) -> [f64; 2] {
    if points
        .iter()
        .any(|p| !p[0].is_finite() || !p[1].is_finite())
    {
        return [0.0, 0.0];
    }
    let p: [[f64; 2]; 7] = points.map(|pt| [f64::from(pt[0]), f64::from(pt[1])]);
    let [a, b, c, d, n, l, r] = p;
    let mid_ab = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
    let mid_cd = [(c[0] + d[0]) * 0.5, (c[1] + d[1]) * 0.5];
    let ex = mid_cd[0] - mid_ab[0];
    let ey = mid_cd[1] - mid_ab[1];
    let eye_dist = ex.hypot(ey);
    if !eye_dist.is_finite() || eye_dist < 1e-3 {
        return [0.0, 0.0];
    }
    let ux = ex / eye_dist;
    let uy = ey / eye_dist;
    let vx = -uy;
    let vy = ux;
    let a_proj = (n[0] - l[0]) * ux + (n[1] - l[1]) * uy;
    let b_proj = (r[0] - n[0]) * ux + (r[1] - n[1]) * uy;
    let denom = (a_proj + b_proj).max(1e-6);
    let yaw = (38.86 * (a_proj - b_proj) / denom).clamp(-45.0, 45.0);
    let mid_lr = [(l[0] + r[0]) * 0.5, (l[1] + r[1]) * 0.5];
    let nv = (n[0] - mid_lr[0]) * vx + (n[1] - mid_lr[1]) * vy;
    let pitch = (33.20 * (nv / eye_dist - 0.4263)).clamp(-35.0, 35.0);
    [yaw, pitch]
}

fn ec24_build_face(geom: Ec24BaseGeom, frac_u: f64, rel_v: f64) -> Ec24Face {
    let ((cx, cy, eye_dist, roll_deg), (ew_l, ey_l, ew_r, ey_r), (lu, ru, lv, rv)) = geom;
    let rad = roll_deg.to_radians();
    let ux = rad.cos();
    let uy = rad.sin();
    let vx = -uy;
    let vy = ux;
    let to_img = |fu: f64, fv: f64| -> [f32; 2] {
        [
            (cx + (fu * ux + fv * vx) * eye_dist) as f32,
            (cy + (fu * uy + fv * vy) * eye_dist) as f32,
        ]
    };
    let a = to_img(-0.5 - ew_l, -ey_l);
    let b = to_img(-0.5 + ew_l, ey_l);
    let c = to_img(0.5 - ew_r, -ey_r);
    let d = to_img(0.5 + ew_r, ey_r);
    let mid_u = 0.5 * (lu + ru);
    let width_u = ru - lu;
    let mid_v = 0.5 * (lv + rv);
    let n = to_img(mid_u + frac_u * width_u, mid_v + rel_v);
    let l = to_img(lu, lv);
    let r = to_img(ru, rv);
    Ec24Face {
        points: [a, b, c, d, n, l, r],
        center: [cx, cy],
        eye_dist,
    }
}

fn ec24_base_geometry() -> impl Strategy<Value = Ec24BaseGeom> {
    (
        (
            0.0f64..=1920.0,
            0.0f64..=1080.0,
            30.0f64..=400.0,
            -40.0f64..=40.0,
        ),
        (
            0.12f64..=0.35,
            -0.06f64..=0.06,
            0.12f64..=0.35,
            -0.06f64..=0.06,
        ),
        (
            -1.4f64..=-0.6,
            0.6f64..=1.4,
            -0.25f64..=0.55,
            -0.25f64..=0.55,
        ),
    )
}

fn ec24_realistic_face() -> impl Strategy<Value = Ec24Face> {
    // frac_u in [-0.85, 0.85] yields raw yaw in [-66.1, +66.1] deg (covers full range and both clamps).
    // rel_v in [-1.1, 1.95] yields raw pitch in [-50.7, +50.6] deg (covers full range and both clamps).
    (ec24_base_geometry(), -0.85f64..=0.85, -1.1f64..=1.95)
        .prop_map(|(geom, frac_u, rel_v)| ec24_build_face(geom, frac_u, rel_v))
}

fn ec24_transform_points(
    points: [[f32; 2]; 7],
    pivot: [f64; 2],
    shift: [f64; 2],
    scale: f64,
    roll_deg: f64,
) -> [[f32; 2]; 7] {
    let rad = roll_deg.to_radians();
    let c = rad.cos();
    let s = rad.sin();
    points.map(|pt| {
        let dx = f64::from(pt[0]) - pivot[0];
        let dy = f64::from(pt[1]) - pivot[1];
        let rx = dx * c - dy * s;
        let ry = dx * s + dy * c;
        [
            (pivot[0] + shift[0] + scale * rx) as f32,
            (pivot[1] + shift[1] + scale * ry) as f32,
        ]
    })
}

fn ec24_mirror_points(points: [[f32; 2]; 7]) -> [[f32; 2]; 7] {
    let [a, b, c, d, n, l, r] = points;
    let flip = |pt: [f32; 2]| [-pt[0], pt[1]];
    [
        flip(d),
        flip(c),
        flip(b),
        flip(a),
        flip(n),
        flip(r),
        flip(l),
    ]
}

// --- EC-25 One correction for both eyes helpers and independent f64 reference ---

// Offsets have length <= 0.3 and angles lie in [-0.8, 0.8] rad; f32 sin/cos and
// two 2D rotations differ from f64 by < 1e-7 eye widths. 2e-6 absorbs any f32
// trig rounding while failing on angle-sign, unrotated-average, or halving bugs.
const EC25_TOL: f64 = 2e-6;

fn ec25_rot_f64(angle: f64, v: [f64; 2]) -> [f64; 2] {
    let (s, c) = angle.sin_cos();
    [v[0] * c - v[1] * s, v[0] * s + v[1] * c]
}

fn ec25_vec_finite(v: [f32; 2]) -> bool {
    v[0].is_finite() && v[1].is_finite()
}

fn ec25_clean_angle(angle: f32) -> f64 {
    if angle.is_finite() {
        f64::from(angle)
    } else {
        0.0
    }
}

fn ec25_expected_f64(offsets: [[f32; 2]; 2], angles: [f32; 2], open: [bool; 2]) -> [[f64; 2]; 2] {
    let a = [ec25_clean_angle(angles[0]), ec25_clean_angle(angles[1])];
    let mut sum = [0.0f64; 2];
    let mut count = 0usize;
    for i in 0..2 {
        if open[i] && ec25_vec_finite(offsets[i]) {
            let p = ec25_rot_f64(a[i], [f64::from(offsets[i][0]), f64::from(offsets[i][1])]);
            sum[0] += p[0];
            sum[1] += p[1];
            count += 1;
        }
    }
    if count == 0 {
        return [
            if ec25_vec_finite(offsets[0]) {
                [f64::from(offsets[0][0]), f64::from(offsets[0][1])]
            } else {
                [0.0, 0.0]
            },
            if ec25_vec_finite(offsets[1]) {
                [f64::from(offsets[1][0]), f64::from(offsets[1][1])]
            } else {
                [0.0, 0.0]
            },
        ];
    }
    let m = [sum[0] / count as f64, sum[1] / count as f64];
    [ec25_rot_f64(-a[0], m), ec25_rot_f64(-a[1], m)]
}

fn ec25_offset_disk(min_r: f64, max_r: f64) -> impl Strategy<Value = [f32; 2]> {
    (min_r..=max_r, -std::f64::consts::PI..=std::f64::consts::PI)
        .prop_map(|(r, theta)| [(r * theta.cos()) as f32, (r * theta.sin()) as f32])
}

fn ec25_angle() -> impl Strategy<Value = f32> {
    (-0.8f64..=0.8).prop_map(|a| a as f32)
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 96,
        rng_seed: RngSeed::Fixed(SEED),
        failure_persistence: None,
        ..ProptestConfig::default()
    })]

    #[test]
    fn ec_1_finite_range_and_nonfinite_observations(
        observation in observations(),
        start in 0u64..100_000,
        cap in prop_oneof![(-3.0f32..3.0), Just(f32::NAN), Just(f32::INFINITY), Just(f32::NEG_INFINITY)],
        mode in 0u8..4,
    ) {
        let mut policy = active();
        policy.set_context(context(mode), start);
        policy.set_max_strength(cap);
        for (i, bad) in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY].into_iter().enumerate() {
            for field in 0..8 {
                let mut o = reading(start + (i * 8 + field) as u64 * 25);
                match field {
                    0..=1 => o.gaze_deg[field] = bad,
                    2..=4 => o.head_deg[field - 2] = bad,
                    5..=6 => o.openness[field - 5] = bad,
                    _ => o.quality = bad,
                }
                prop_assert_eq!(target_strength(&o, context(mode)), 0.0, "nonfinite field {}", field);
                let d = policy.step(&o);
                for value in [d.strength, d.eye[0], d.eye[1]] {
                    prop_assert!((0.0..=1.0).contains(&value));
                }
            }
        }
        // Also visit a healthy frame with the same cap and policy history.
        let d = policy.step(&observation.at(start + 700));
        for value in [d.strength, d.eye[0], d.eye[1]] {
            prop_assert!((0.0..=1.0).contains(&value));
        }
    }

    #[test]
    fn ec_2_target_matches_equation_and_monotonicity(
        o in observations(), extra in 0.01f32..12.0, mode in 0u8..4,
    ) {
        let o = o.at(0);
        let actual = f64::from(target_strength(&o, context(mode)));
        prop_assert!((actual - expected_target(&o, mode)).abs() <= EPS);
        let gaze = Observation { gaze_deg: o.gaze_deg.map(|v| v * (1.0 + extra)), ..o };
        let head = Observation { head_deg: o.head_deg.map(|v| v * (1.0 + extra)), ..o };
        let quality = Observation { quality: o.quality + extra, ..o };
        prop_assert!(f64::from(target_strength(&gaze, context(mode))) <= actual + EPS);
        prop_assert!(f64::from(target_strength(&head, context(mode))) <= actual + EPS);
        prop_assert!(f64::from(target_strength(&quality, context(mode))) >= actual - EPS);
        prop_assert_eq!(target_strength(&Observation { face: false, ..o }, context(mode)), 0.0);
    }

    #[test]
    fn ec_3_zero_strength_preserves_every_byte(
        (width, height, x, y, w, h) in case_dimensions(), salt in any::<u8>(),
        offset in -10.0f32..10.0, gain in 0.5f32..1.5,
    ) {
        let original = pixels(width, height, salt);
        let mut bytes = original.clone();
        let roi = EyeRoi { x, y, w, h, iris_diameter_px: 7.0 };
        let dx_dy = vec![offset; w*h*2];
        let gain = vec![gain; w*h];
        apply_warp(&mut Image { width, height, rgba: &mut bytes }, &roi,
            &Flow { w, h, dx_dy: &dx_dy, gain: &gain }, 0.0)
            .unwrap_or_else(|_| panic!("valid zero-strength warp failed for {width}x{height}, ROI {x},{y},{w},{h}"));
        prop_assert_eq!(bytes, original);
    }

    #[test]
    fn ec_4_warp_preserves_alpha_and_pixels_outside_edge_roi(
        (width, height, x, y, w, h) in case_dimensions(), salt in any::<u8>(),
        strength in 0.05f32..=1.0, offset in 0.5f32..12.0,
    ) {
        let original = pixels(width, height, salt);
        let mut bytes = original.clone();
        let roi = EyeRoi { x, y, w, h, iris_diameter_px: 5.0 };
        let dx_dy: Vec<_> = (0..w*h).flat_map(|_| [-offset, offset]).collect();
        let gain = vec![1.5; w*h];
        apply_warp(&mut Image { width, height, rgba: &mut bytes }, &roi,
            &Flow { w, h, dx_dy: &dx_dy, gain: &gain }, strength)
            .unwrap_or_else(|_| panic!("valid warp failed for {width}x{height}, ROI {x},{y},{w},{h}"));
        for (i, (before, after)) in original.as_chunks::<4>().0.iter().zip(bytes.as_chunks::<4>().0.iter()).enumerate() {
            let (px, py) = (i % width, i / width);
            prop_assert_eq!(after[3], before[3], "alpha at {},{}", px, py);
            if !(x..x+w).contains(&px) || !(y..y+h).contains(&py) {
                prop_assert_eq!(before, after, "outside ROI at {},{}", px, py);
            }
        }
    }

    #[test]
    fn ec_5_rate_bounds_direction_no_overshoot_and_stale_time(
        start in 500u64..5_000,
        steps in prop::collection::vec((1u64..=300, 0.36f32..=0.65), 12..32),
        backwards in 1u64..=200,
    ) {
        let mut policy = active();
        let mut t = start;
        let mut previous = f64::from(policy.step(&reading(t)).strength);
        for (dt, quality) in steps {
            t += dt;
            let o = Observation { quality, ..reading(t) };
            let goal = expected_target(&o, 0);
            let next = f64::from(policy.step(&o).strength);
            let effective_dt = dt.min(100) as f64;
            prop_assert!(next - previous <= 0.004 * effective_dt + EPS);
            prop_assert!(previous - next <= 0.008 * effective_dt + EPS);
            prop_assert!(next >= previous.min(goal) - EPS && next <= previous.max(goal) + EPS);
            if (previous - goal).abs() > EPS {
                prop_assert!((next - goal).abs() < (previous - goal).abs());
            }
            previous = next;
        }
        let opposing_gaze = if previous > 0.5 { [40.0, 0.0] } else { [0.0, 0.0] };
        for stale in [t, t - backwards] {
            let o = Observation { gaze_deg: opposing_gaze, ..reading(stale) };
            prop_assert_eq!(f64::from(policy.step(&o).strength), previous);
        }
        // EC-5 literal consecutive step: after going back to (t - backwards),
        // stepping to (t - backwards + 1) has dt = 1 > 0 even when <= t.
        let after_back = Observation { gaze_deg: opposing_gaze, ..reading(t - backwards + 1) };
        let goal_after = expected_target(&after_back, 0);
        let moved = f64::from(policy.step(&after_back).strength);
        prop_assert!(moved - previous <= 0.004 + EPS);
        prop_assert!(previous - moved <= 0.008 + EPS);
        prop_assert!((moved - goal_after).abs() < (previous - goal_after).abs());
    }

    #[test]
    fn ec_6_lost_tracking_holds_then_releases(
        start in 0u64..10_000, spacing in 13u64..=34, quality in 0.48f32..=0.57,
    ) {
        let mut policy = active();
        let mut previous = prime(&mut policy, start).strength;
        let last_seen = start + 1_200 + 1;
        // One millisecond leaves the output high while making the last seen target
        // lower. Missing samples must follow that target through the 100 ms boundary.
        let o = Observation { quality, ..reading(last_seen) };
        let remembered = expected_target(&o, 0);
        let first = policy.step(&o).strength;
        prop_assert!(f64::from(first) > remembered + EPS);
        prop_assert!(first <= previous);
        previous = first;
        for age in (1..100).step_by(spacing as usize).chain([100]) {
            let absent = Observation { face: false, quality: 0.0, ..reading(last_seen + age) };
            let next = policy.step(&absent).strength;
            prop_assert!(f64::from(next) >= remembered - EPS && next <= previous);
            if f64::from(previous) > remembered + EPS {
                prop_assert!(next < previous);
            }
            previous = next;
        }
        for age in (101..260).step_by(spacing as usize).chain([260]) {
            let absent = Observation { face: false, ..reading(last_seen + age) };
            let next = policy.step(&absent).strength;
            prop_assert!(next <= previous);
            if age == 260 {
                prop_assert_eq!(next, 0.0);
            }
            previous = next;
        }
    }

    #[test]
    fn ec_7_circular_displacement_limit(
        dx in -100.0f32..100.0, dy in -100.0f32..100.0, iris in 0.0f32..=300.0,
    ) {
        let length = f64::from(dx).hypot(f64::from(dy));
        let ceiling = 0.45 * f64::from(iris);
        let factor = if length <= ceiling { 1.0 } else { ceiling / length };
        let (x, y) = limit_flow(dx, dy, iris);
        for (actual, expected) in [(x, f64::from(dx)*factor), (y, f64::from(dy)*factor)] {
            prop_assert!((f64::from(actual) - expected).abs() <= 4e-6 * expected.abs().max(1.0));
        }
        if length <= ceiling {
            prop_assert_eq!((x, y), (dx, dy));
        }
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            for (x, y, d) in [(bad, dy, iris), (dx, bad, iris), (dx, dy, bad)] {
                prop_assert_eq!(limit_flow(x, y, d), (0.0, 0.0));
            }
        }
    }

    #[test]
    fn ec_8_latest_mailbox_replaces_consumes_and_linearizes(
        base in 0u64..1_000_000,
        gaps in prop::collection::vec(1u64..90, 3..16),
        payload in any::<u16>(),
    ) {
        let frames: Vec<_> = gaps.into_iter().scan(base, |ts, gap| {
            *ts += gap;
            Some((*ts, payload ^ *ts as u16))
        }).collect();
        let mailbox = Latest::new();
        prop_assert_eq!(mailbox.take(), None);
        for (i, frame) in frames.iter().copied().enumerate() {
            prop_assert_eq!(mailbox.put(frame), i > 0);
        }
        prop_assert_eq!(mailbox.take(), frames.last().copied());
        prop_assert_eq!(mailbox.take(), None);

        for pair in frames.windows(2).take(4) {
            let (older, newer) = (pair[0], pair[1]);
            prop_assert!(!mailbox.put(older));
            let gate = Barrier::new(2);
            let (replaced, taken) = thread::scope(|scope| {
                let put = scope.spawn(|| {
                    gate.wait();
                    mailbox.put(newer)
                });
                gate.wait();
                let taken = mailbox.take();
                (put.join().expect("producer panicked"), taken)
            });
            let remaining = mailbox.take();
            prop_assert_eq!(mailbox.take(), None);
            if replaced {
                prop_assert_eq!((taken, remaining), (Some(newer), None));
            } else {
                prop_assert_eq!((taken, remaining), (Some(older), Some(newer)));
            }
        }
    }

    #[test]
    fn ec_9_context_order_and_expiry(
        o in observations(), start in 0u64..100_000, later in 10_001u64..40_000,
    ) {
        let o = o.at(start);
        let [idle, listening, asked, speaking] =
            [0,1,2,3].map(|mode| target_strength(&o, context(mode)));
        prop_assert!((idle - listening).abs() <= EPS as f32);
        prop_assert!((asked - speaking).abs() <= EPS as f32);
        prop_assert!(asked + EPS as f32 >= listening);
        let mut policy = Policy::new();
        for mode in 0..4 {
            policy.set_context(context(mode), start);
            prop_assert_eq!(ctx_id(policy.context_at(start)), mode);
            prop_assert_eq!(ctx_id(policy.context_at(start + 8_000)), mode);
            for age in [8_001, 10_000] {
                prop_assert_eq!(ctx_id(policy.context_at(start + age)), if mode == 2 { 1 } else { mode });
            }
            for age in [10_001, later] {
                prop_assert_eq!(ctx_id(policy.context_at(start + age)), 0);
            }
        }
    }

    #[test]
    fn ec_11_advice_requires_uninterrupted_candidate_and_longer_ok(
        start in 1_000u64..90_000, candidate in 1u8..=6, interruption in 1u64..499,
        extra in 1u64..=60,
    ) {
        let mut tracker = AdviceTracker::new();
        tracker.step(0, Advice::Ok);
        prop_assert_eq!(advice_id(tracker.step(1_000, Advice::Ok)), 0);
        prop_assert_eq!(advice_id(tracker.step(start, advice(candidate))), 0);
        prop_assert_eq!(advice_id(tracker.step(start + interruption, Advice::Ok)), 0);
        let retry = start + interruption + extra;
        prop_assert_eq!(advice_id(tracker.step(retry, advice(candidate))), 0);
        prop_assert_eq!(advice_id(tracker.step(retry + 499, advice(candidate))), 0);
        prop_assert_eq!(advice_id(tracker.step(retry + 500 + extra, advice(candidate))), candidate);
        let clear = retry + 501 + extra;
        prop_assert_eq!(advice_id(tracker.step(clear, Advice::Ok)), candidate);
        prop_assert_eq!(advice_id(tracker.step(clear + 999, Advice::Ok)), candidate);
        prop_assert_eq!(advice_id(tracker.step(clear + 1_000 + extra, Advice::Ok)), 0);
    }

    #[test]
    fn ec_12_distance_equation_monotonicity_and_invalid_inputs(
        iris in 0.1f32..1_000.0, focal in 0.1f32..5_000.0, increment in 0.01f32..250.0,
    ) {
        let query = |diameter| distance_mm(diameter, focal).expect("positive finite inputs");
        for diameter in [iris, iris + increment] {
            let expected = 11.7 * f64::from(focal) / f64::from(diameter);
            prop_assert!((f64::from(query(diameter)) - expected).abs() <= 4e-6 * expected.max(1.0));
        }
        prop_assert!(query(iris + increment) < query(iris));
        for bad in [0.0, -iris, f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            prop_assert!(distance_mm(bad, focal).is_none());
            prop_assert!(distance_mm(iris, bad).is_none());
        }
    }

    #[test]
    fn ec_13_each_eye_follows_blink_equation_immediately(
        start in 0u64..20_000, closed in -0.5f32..=0.25,
        halfway in 0.251f32..0.499, reopen in 0.5f32..=1.0, left_first in any::<bool>(),
    ) {
        let mut policy = active();
        prop_assert!(prime(&mut policy, start).strength > 0.5);
        let mut phase = [[closed, halfway], [halfway, closed], [reopen, reopen]];
        if !left_first {
            phase.swap(0, 1);
        }
        for (i, openness) in phase.into_iter().enumerate() {
            let decision = policy.step(&Observation { openness, ..reading(start + 1_220 + i as u64 * 20) });
            for (eye, lid) in decision.eye.into_iter().zip(openness) {
                let expected = f64::from(decision.strength) * smooth((f64::from(lid) - 0.25) / 0.25);
                prop_assert!((f64::from(eye) - expected).abs() <= EPS);
                if lid <= 0.25 {
                    prop_assert_eq!(eye, 0.0);
                }
            }
        }
    }

    #[test]
    fn ec_14_default_off_enable_reset_and_clamped_output(
        start in 0u64..100_000, limit in 0.05f32..=0.45, extreme in 1.1f32..3.0,
    ) {
        let mut policy = Policy::new();
        prop_assert_eq!(prime(&mut policy, start).strength, 0.0);
        let first_on = start + 1_233;
        policy.set_enabled(true);
        // EC-5 + EC-14: turning on forgets the previous timestamp, so dt = 0 even at a later time.
        prop_assert_eq!(policy.step(&reading(first_on)).strength, 0.0);
        let uncapped = prime(&mut policy, first_on).strength;
        prop_assert!(uncapped > limit);
        let t = first_on + 1_200;
        for (cap, expected) in [(limit, limit), (-extreme, 0.0), (extreme, uncapped)] {
            policy.set_max_strength(cap);
            prop_assert!((policy.step(&reading(t)).strength - expected).abs() <= EPS as f32);
        }
        policy.set_enabled(false);
        let faded = policy.step(&reading(t + 33)).strength;
        prop_assert!(faded < uncapped);
        policy.set_enabled(true);
        prop_assert_eq!(policy.step(&reading(t + 66)).strength, 0.0);
    }

    #[test]
    fn ec_11_alternating_non_ok_advice_never_commits(
        start in 1_000u64..80_000,
        first in 1u8..=6,
        offset_b in 1u8..=5,
        offset_c in 1u8..=4,
        dwell_a in 120u64..=480,
        dwell_b in 120u64..=480,
        cycles in 3u64..=6,
    ) {
        let second = 1 + (first - 1 + offset_b) % 6;
        let third_candidate = 1 + (first - 1 + offset_c) % 6;
        let third = if third_candidate == second {
            1 + (second % 6)
        } else {
            third_candidate
        };
        let third = if third == first {
            1 + (third % 6)
        } else {
            third
        };

        let mut tracker = AdviceTracker::new();
        prop_assert_eq!(advice_id(tracker.step(0, Advice::Ok)), 0);
        prop_assert_eq!(advice_id(tracker.step(start, Advice::Ok)), 0);

        // Alternating two distinct non-Ok conditions, each shorter than 500 ms,
        // must keep showing Ok even when total non-Ok time exceeds several seconds.
        let mut t = start + 10;
        for _ in 0..cycles {
            for (cand, dwell) in [(first, dwell_a), (second, dwell_b)] {
                prop_assert_eq!(advice_id(tracker.step(t, advice(cand))), 0);
                prop_assert_eq!(advice_id(tracker.step(t + dwell / 2, advice(cand))), 0);
                prop_assert_eq!(advice_id(tracker.step(t + dwell, advice(cand))), 0);
                t += dwell + 1;
            }
        }

        // The loop ended on second; switching to first starts a fresh timer,
        // and once first holds uninterrupted for 500 ms it commits.
        prop_assert_eq!(advice_id(tracker.step(t, advice(first))), 0);
        prop_assert_eq!(advice_id(tracker.step(t + 499, advice(first))), 0);
        prop_assert_eq!(advice_id(tracker.step(t + 500, advice(first))), first);
        t += 520;

        // While showing a non-Ok advice, alternating two other non-Ok conditions
        // must keep showing the committed advice.
        for _ in 0..cycles {
            for (cand, dwell) in [(second, dwell_a), (third, dwell_b)] {
                prop_assert_eq!(advice_id(tracker.step(t, advice(cand))), first);
                prop_assert_eq!(advice_id(tracker.step(t + dwell, advice(cand))), first);
                t += dwell + 1;
            }
        }

        // Alternating short Ok bursts (< 1000 ms) and another non-Ok (< 500 ms)
        // must also keep the committed advice.
        for _ in 0..3 {
            prop_assert_eq!(advice_id(tracker.step(t, Advice::Ok)), first);
            prop_assert_eq!(advice_id(tracker.step(t + 700, Advice::Ok)), first);
            t += 701;
            prop_assert_eq!(advice_id(tracker.step(t, advice(second))), first);
            prop_assert_eq!(advice_id(tracker.step(t + 350, advice(second))), first);
            t += 351;
        }
    }

    #[test]
    fn ec_14_reenable_is_noop_and_nan_cap_is_zero(
        start in 0u64..100_000,
        ramp_steps in 5u64..=25,
        dt in 15u64..=34,
        cap in 0.2f32..=0.85,
    ) {
        let mut policy = Policy::new();
        policy.set_enabled(true);
        let mut t = start;
        let mut s = policy.step(&reading(t)).strength;
        prop_assert_eq!(s, 0.0);
        for _ in 0..ramp_steps {
            t += dt;
            s = policy.step(&reading(t)).strength;
        }
        prop_assert!(s > 0.05);

        // Turning on while already on changes nothing (mid-ramp).
        policy.set_enabled(true);
        prop_assert!((policy.step(&reading(t)).strength - s).abs() <= EPS as f32);
        let next = policy.step(&reading(t + dt)).strength;
        prop_assert!(next >= s - EPS as f32);
        prop_assert!(f64::from(next - s) <= 0.004 * dt as f64 + EPS);

        // Also when fully ramped, calling set_enabled(true) again changes nothing.
        let full = prime(&mut policy, t + dt).strength;
        let t_full = t + dt + 1_200;
        prop_assert!(full > 0.9);
        policy.set_enabled(true);
        prop_assert!((policy.step(&reading(t_full)).strength - full).abs() <= EPS as f32);

        // A NaN max_strength counts as 0, and restoring a finite cap applies to internal s.
        policy.set_max_strength(f32::NAN);
        let capped_now = policy.step(&reading(t_full));
        prop_assert_eq!(capped_now.strength, 0.0);
        prop_assert_eq!(capped_now.eye, [0.0; 2]);
        let capped_later = policy.step(&reading(t_full + dt));
        prop_assert_eq!(capped_later.strength, 0.0);
        prop_assert_eq!(capped_later.eye, [0.0; 2]);

        policy.set_max_strength(cap);
        let restored = policy.step(&reading(t_full + dt));
        prop_assert!((restored.strength - cap).abs() <= EPS as f32);
    }

    #[test]
    fn ec_15_warp_content_bilinear_backward_gain_and_nonfinite(
        (width, height, x, y, w, h) in inset_roi_dimensions(),
        salt in any::<u8>(),
        iris in 4.0f32..=18.0,
        strength in prop_oneof![5 => 0.05f32..=1.0, 1 => -0.5f32..=0.0, 1 => 1.05f32..=2.5],
        base_dx in -12.0f32..=12.0,
        base_dy in -12.0f32..=12.0,
        base_gain in prop_oneof![4 => 0.5f32..=1.5, 1 => -0.4f32..0.49, 1 => 1.51f32..3.0],
    ) {
        // Fill image outside ROI with a stark border so ROI-edge clamping is verified.
        let mut original = vec![0u8; width * height * 4];
        for py in 0..height {
            for px in 0..width {
                let idx = (py * width + px) * 4;
                if (x..x + w).contains(&px) && (y..y + h).contains(&py) {
                    let rx = px - x;
                    let ry = py - y;
                    original[idx] = salt.wrapping_add((rx * 37 + ry * 19) as u8);
                    original[idx + 1] = salt.wrapping_add((rx * 13 + ry * 41 + 60) as u8);
                    original[idx + 2] = salt.wrapping_add((rx * 29 + ry * 23 + 120) as u8);
                    original[idx + 3] = salt.wrapping_add((px * 7 + py * 11) as u8);
                } else {
                    original[idx] = 0;
                    original[idx + 1] = 255;
                    original[idx + 2] = 0;
                    original[idx + 3] = 200;
                }
            }
        }

        let roi = EyeRoi { x, y, w, h, iris_diameter_px: iris };
        let mut dx_dy = Vec::with_capacity(w * h * 2);
        let mut gain = Vec::with_capacity(w * h);
        for ry in 0..h {
            for rx in 0..w {
                let i = ry * w + rx;
                let (dx, dy) = match i {
                    1 => (f32::NAN, base_dy),
                    2 => (base_dx, f32::INFINITY),
                    3 => (f32::NEG_INFINITY, 0.5),
                    _ => (
                        base_dx + (rx as f32 - w as f32 * 0.5) * 0.35,
                        base_dy + (ry as f32 - h as f32 * 0.5) * 0.35,
                    ),
                };
                let g = match i {
                    4 => f32::NAN,
                    5 => f32::INFINITY,
                    6 => f32::NEG_INFINITY,
                    _ => base_gain + ((rx + ry) % 3) as f32 * 0.1 - 0.1,
                };
                dx_dy.push(dx);
                dx_dy.push(dy);
                gain.push(g);
            }
        }
        let flow = Flow { w, h, dx_dy: &dx_dy, gain: &gain };

        // Non-finite strength must leave every byte unchanged.
        for bad_s in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut bytes = original.clone();
            apply_warp(&mut Image { width, height, rgba: &mut bytes }, &roi, &flow, bad_s)
                .unwrap_or_else(|_| panic!("warp with non-finite strength {bad_s} failed"));
            prop_assert_eq!(&bytes, &original, "non-finite strength {} mutated image", bad_s);
        }

        let mut bytes = original.clone();
        apply_warp(&mut Image { width, height, rgba: &mut bytes }, &roi, &flow, strength)
            .unwrap_or_else(|_| panic!("valid warp failed for strength {strength}"));

        if strength <= 0.0 {
            prop_assert_eq!(bytes, original);
        } else {
            for py in 0..height {
                for px in 0..width {
                    let idx = (py * width + px) * 4;
                    if !(x..x + w).contains(&px) || !(y..y + h).contains(&py) {
                        prop_assert_eq!(&bytes[idx..idx + 4], &original[idx..idx + 4]);
                    } else {
                        let rx = px - x;
                        let ry = py - y;
                        let fi = ry * w + rx;
                        let expected = expected_warp_pixel(
                            &original,
                            width,
                            &roi,
                            [rx, ry],
                            [dx_dy[fi * 2], dx_dy[fi * 2 + 1]],
                            gain[fi],
                            strength,
                        );
                        for c in 0..3 {
                            let diff = bytes[idx + c].abs_diff(expected[c]);
                            prop_assert!(
                                diff <= 1,
                                "ROI ({},{}) ch {}: actual {} expected {}",
                                rx, ry, c, bytes[idx + c], expected[c]
                            );
                        }
                        prop_assert_eq!(bytes[idx + 3], expected[3]);
                    }
                }
            }
        }
    }

    #[test]
    fn ec_16_geometric_flow_equation_mask_errors_and_disc(
        roi_x in 3usize..=25,
        roi_y in 3usize..=21,
        w in 32usize..=46,
        h in 28usize..=38,
        iris in 6.0f32..=12.0,
        shift_mag in prop_oneof![3 => 0.5f32..=2.5, 2 => 3.5f32..=11.0],
        shift_angle in -std::f32::consts::PI..=std::f32::consts::PI,
        cx_frac in 0.35f32..=0.65,
        cy_frac in 0.38f32..=0.62,
    ) {
        // Non-zero (x, y) verifies all points are ROI-local from the ROI's top-left corner.
        let roi = EyeRoi { x: roi_x, y: roi_y, w, h, iris_diameter_px: iris };
        let c = [cx_frac * w as f32, cy_frac * h as f32];
        let t = [c[0] + shift_mag * shift_angle.cos(), c[1] + shift_mag * shift_angle.sin()];

        // Build mask exercising 0, 1, fractional, out-of-range, and non-finite entries.
        let mut mask = vec![1.0f32; w * h];
        mask[0] = 0.0;
        mask[1] = -0.4;
        mask[2] = 1.8;
        mask[3] = 0.45;
        mask[4] = f32::NAN;
        mask[5] = f32::INFINITY;
        mask[6] = f32::NEG_INFINITY;
        let center_idx = (c[1] as usize) * w + (c[0] as usize);
        if center_idx > 6 && center_idx + 1 < w * h {
            mask[center_idx + 1] = 0.5;
        }

        let flow = geometric_flow(&roi, c, t, &mask);
        prop_assert_eq!(flow.len(), w * h * 2);

        let r = 0.5 * f64::from(iris);
        let (dx, dy) = limit_flow_f64(c[0] - t[0], c[1] - t[1], iris);
        let tp = [f64::from(c[0]) - dx, f64::from(c[1]) - dy];

        for ry in 0..h {
            for rx in 0..w {
                let i = ry * w + rx;
                let m = if mask[i].is_finite() {
                    f64::from(mask[i]).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let dist = (rx as f64 - tp[0]).hypot(ry as f64 - tp[1]);
                let weight = 1.0 - smooth((dist / r - 1.0) / 2.0);
                let exp_x = dx * m * weight;
                let exp_y = dy * m * weight;
                let act_x = f64::from(flow[i * 2]);
                let act_y = f64::from(flow[i * 2 + 1]);
                prop_assert!(
                    (act_x - exp_x).abs() <= 4e-6 * exp_x.abs().max(1.0),
                    "dx at ({},{}): actual {} expected {}", rx, ry, act_x, exp_x
                );
                prop_assert!(
                    (act_y - exp_y).abs() <= 4e-6 * exp_y.abs().max(1.0),
                    "dy at ({},{}): actual {} expected {}", rx, ry, act_y, exp_y
                );
                if !mask[i].is_finite() || mask[i] <= 0.0 || dist >= 3.0 * r {
                    prop_assert_eq!((flow[i * 2], flow[i * 2 + 1]), (0.0, 0.0));
                }
            }
        }

        // Wrong mask sizes must yield an empty vector.
        prop_assert!(geometric_flow(&roi, c, t, &[]).is_empty());
        prop_assert!(geometric_flow(&roi, c, t, &mask[..w * h - 1]).is_empty());
        let mut too_long = mask.clone();
        too_long.push(1.0);
        prop_assert!(geometric_flow(&roi, c, t, &too_long).is_empty());

        // Non-finite points must yield an empty vector.
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            prop_assert!(geometric_flow(&roi, [bad, c[1]], t, &mask).is_empty());
            prop_assert!(geometric_flow(&roi, [c[0], bad], t, &mask).is_empty());
            prop_assert!(geometric_flow(&roi, c, [bad, t[1]], &mask).is_empty());
            prop_assert!(geometric_flow(&roi, c, [t[0], bad], &mask).is_empty());
        }

        // Non-finite or <= 0 iris diameter gives all zeros at the normal length.
        for bad_iris in [0.0f32, -0.0, -iris, f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let bad_roi = EyeRoi { iris_diameter_px: bad_iris, ..roi };
            let z = geometric_flow(&bad_roi, c, t, &mask);
            prop_assert_eq!(z.len(), w * h * 2, "bad iris {} wrong length", bad_iris);
            prop_assert!(
                z.iter().all(|&v| v == 0.0),
                "bad iris {} produced non-zero or non-finite flow",
                bad_iris
            );
        }

        // Applying geometric_flow at strength 1 on an inset ROI puts a disc drawn at c at t'.
        let img_w = roi_x + w + 2;
        let img_h = roi_y + h + 2;
        let full_mask = vec![1.0f32; w * h];
        let disc_flow = geometric_flow(&roi, c, t, &full_mask);
        let gain = vec![1.0f32; w * h];
        let mut bytes = vec![90u8; img_w * img_h * 4];
        for ry in 0..h {
            for rx in 0..w {
                let idx = ((roi_y + ry) * img_w + (roi_x + rx)) * 4;
                let inside = (rx as f64 - f64::from(c[0])).hypot(ry as f64 - f64::from(c[1])) <= r;
                let v = if inside { 240u8 } else { 20u8 };
                bytes[idx] = v;
                bytes[idx + 1] = v;
                bytes[idx + 2] = v;
                bytes[idx + 3] = 255;
            }
        }
        apply_warp(
            &mut Image { width: img_w, height: img_h, rgba: &mut bytes },
            &roi,
            &Flow { w, h, dx_dy: &disc_flow, gain: &gain },
            1.0,
        )
        .unwrap_or_else(|_| panic!("disc warp failed"));

        let mut checked_inside = 0usize;
        for ry in 0..h {
            for rx in 0..w {
                let idx = ((roi_y + ry) * img_w + (roi_x + rx)) * 4;
                let dist_tp = (rx as f64 - tp[0]).hypot(ry as f64 - tp[1]);
                if dist_tp <= r - 1.5 {
                    checked_inside += 1;
                    prop_assert!(
                        bytes[idx] >= 235,
                        "expected moved disc at ({},{}), got {}", rx, ry, bytes[idx]
                    );
                } else if dist_tp >= r + 2.5 {
                    prop_assert!(
                        bytes[idx] <= 25,
                        "unexpected disc residue at ({},{}), got {}", rx, ry, bytes[idx]
                    );
                }
            }
        }
        prop_assert!(checked_inside >= 4);
    }

    #[test]
    fn ec_14_turning_on_forgets_earlier_faces(
        start in 1_000u64..80_000,
        gap_before_off in 10u64..=30,
        gap_after_on in 10u64..=30,
        while_off_only in any::<bool>(),
    ) {
        let mut policy = Policy::new();
        let face_t;
        if while_off_only {
            // See a healthy face while disabled, then turn on and immediately lose the face.
            face_t = start + 100;
            prop_assert_eq!(policy.step(&reading(face_t)).strength, 0.0);
            policy.set_enabled(true);
        } else {
            // Prime while enabled so last_face is active and s is high, turn off, then turn back on.
            policy.set_enabled(true);
            let primed = prime(&mut policy, start);
            prop_assert!(primed.strength > 0.9);
            face_t = start + 1_200;
            policy.set_enabled(false);
            let _ = policy.step(&reading(face_t + gap_before_off));
            policy.set_enabled(true);
        }

        // Within 100 ms of face_t (well inside EC-6's old hold window), face=false must keep s=0.
        let mut t = face_t + if while_off_only { gap_after_on } else { gap_before_off + gap_after_on };
        for _ in 0..4 {
            let absent = Observation { face: false, quality: 0.0, ..reading(t) };
            let d = policy.step(&absent);
            prop_assert_eq!(d.strength, 0.0, "EC-14: held pre-enable face at t={}", t);
            prop_assert_eq!(d.eye, [0.0; 2]);
            t += 20;
        }

        // Once a fresh face arrives after enabling, strength ramps up normally.
        let _ = policy.step(&reading(t));
        let d2 = policy.step(&reading(t + 30));
        prop_assert!(d2.strength > 0.0);
    }

    #[test]
    fn ec_1_to_6_13_14_mixed_policy_sequences(
        start in 2_000u64..40_000,
        ops in policy_ops(),
    ) {
        let mut policy = Policy::new();
        let mut model = PolicyRef::new();
        let mut clock = start;
        // Small frame for end-to-end EC-3 (identity at strength 0) and EC-4 (locality/alpha) checks.
        let (img_w, img_h) = (8usize, 6usize);
        let roi = EyeRoi { x: 2, y: 1, w: 4, h: 4, iris_diameter_px: 4.0 };
        let base_img = pixels(img_w, img_h, (start & 0xff) as u8);
        let dx_dy: Vec<f32> = (0..roi.w * roi.h).flat_map(|_| [1.5f32, -1.0f32]).collect();
        let gain = vec![1.25f32; roi.w * roi.h];
        let flow = Flow { w: roi.w, h: roi.h, dx_dy: &dx_dy, gain: &gain };

        for (step_idx, op) in ops.into_iter().enumerate() {
            match op {
                PolicyOp::SetEnabled(on) => {
                    policy.set_enabled(on);
                    model.set_enabled(on);
                }
                PolicyOp::SetMaxStrength(cap) => {
                    policy.set_max_strength(cap);
                    model.set_max_strength(cap);
                }
                PolicyOp::SetContext(mode) => {
                    policy.set_context(context(mode), clock);
                    model.set_context(mode, clock);
                    prop_assert_eq!(
                        ctx_id(policy.context_at(clock)),
                        model.context_at(clock),
                        "step {}: context_at mismatch immediately after set_context",
                        step_idx
                    );
                }
                PolicyOp::Step { dt, obs, corrupt_field } => {
                    let t_ms = if dt < 0 {
                        clock.saturating_sub((-dt) as u64)
                    } else {
                        clock.saturating_add(dt as u64)
                    };
                    if t_ms > clock {
                        clock = t_ms;
                    }
                    let mut o = obs.at(t_ms);
                    if let Some((field, kind)) = corrupt_field {
                        let bad = bad_f32(kind);
                        match field {
                            0..=1 => o.gaze_deg[field as usize] = bad,
                            2..=4 => o.head_deg[(field - 2) as usize] = bad,
                            5..=6 => o.openness[(field - 5) as usize] = bad,
                            _ => o.quality = bad,
                        }
                    }

                    // Check EC-9 context_at at o.t_ms.
                    let ctx_mode = model.context_at(o.t_ms);
                    let actual_ctx = ctx_id(policy.context_at(o.t_ms));
                    if o.t_ms >= model.ctx_t_ms {
                        prop_assert_eq!(
                            actual_ctx,
                            ctx_mode,
                            "step {}: context_at mismatch at t={}",
                            step_idx,
                            o.t_ms
                        );
                    } else {
                        prop_assert!(
                            actual_ctx == ctx_mode || actual_ctx == 0,
                            "step {}: unexpected context_at {} before ctx_t_ms",
                            step_idx,
                            actual_ctx
                        );
                    }

                    // Check EC-1 / EC-2 target_strength directly.
                    let finite = PolicyRef::obs_finite(&o);
                    let direct_target = target_strength(&o, context(ctx_mode));
                    if !finite || !o.face {
                        prop_assert_eq!(direct_target, 0.0);
                    } else {
                        prop_assert!(
                            (f64::from(direct_target) - expected_target(&o, ctx_mode)).abs() <= EPS
                        );
                    }

                    let prev_last_t = model.last_t_ms;
                    let is_stale = prev_last_t.is_some_and(|pt| o.t_ms <= pt);

                    // Compute the exact target under EC-1, EC-2, EC-6, EC-14.
                    // Every step with face = true is a seen face (whatever its timestamp and even
                    // if non-finite, in which case its target is 0 and 0 is what is held).
                    let target = if !model.enabled {
                        0.0
                    } else if o.face {
                        let tgt = if finite {
                            expected_target(&o, actual_ctx)
                        } else {
                            0.0
                        };
                        model.last_face = Some((o.t_ms, tgt));
                        model.absent_max_gap = 0;
                        model.absent_monotonic = true;
                        tgt
                    } else if !finite {
                        0.0
                    } else if let Some((ft, ftgt)) = model.last_face {
                        if o.t_ms >= ft && o.t_ms - ft <= 100 {
                            ftgt
                        } else {
                            0.0
                        }
                    } else {
                        0.0
                    };

                    if !o.face
                        && let Some(pt) = prev_last_t
                    {
                        if o.t_ms < pt {
                            model.absent_monotonic = false;
                        } else {
                            model.absent_max_gap = model.absent_max_gap.max(o.t_ms - pt);
                        }
                    }

                    // Advance internal uncapped interval [s_lo, s_hi] per literal EC-5.
                    // t1 is always the timestamp of the immediately preceding step (none right after off -> on).
                    let (next_lo, next_hi, dt_positive) = match prev_last_t {
                        None => {
                            model.last_t_ms = Some(o.t_ms);
                            (model.s_lo, model.s_hi, false)
                        }
                        Some(pt) if o.t_ms <= pt => {
                            model.last_t_ms = Some(o.t_ms);
                            (model.s_lo, model.s_hi, false)
                        }
                        Some(pt) => {
                            let eff_dt = (o.t_ms - pt).min(100) as f64;
                            model.last_t_ms = Some(o.t_ms);
                            let adv_lo = |s: f64| -> f64 {
                                if target < s {
                                    (s - 0.008 * eff_dt).max(target)
                                } else {
                                    s
                                }
                            };
                            let adv_hi = |s: f64| -> f64 {
                                if target > s {
                                    (s + 0.004 * eff_dt).min(target)
                                } else {
                                    s
                                }
                            };
                            let lo = adv_lo(model.s_lo).min(adv_lo(model.s_hi));
                            let hi = adv_hi(model.s_lo).max(adv_hi(model.s_hi));
                            (lo.clamp(0.0, 1.0), hi.clamp(0.0, 1.0), true)
                        }
                    };

                    let prev_pinned_s = if (model.s_hi - model.s_lo).abs() <= EPS {
                        Some(0.5 * (model.s_lo + model.s_hi))
                    } else {
                        None
                    };

                    let d = policy.step(&o);

                    // EC-1: finite and in [0, 1].
                    for val in [d.strength, d.eye[0], d.eye[1]] {
                        prop_assert!(
                            val.is_finite() && (0.0..=1.0).contains(&val),
                            "step {}: EC-1 out of range {}",
                            step_idx,
                            val
                        );
                    }

                    // EC-14: output strength <= max_strength and within model interval.
                    let out = f64::from(d.strength);
                    prop_assert!(
                        out <= model.max_strength + EPS,
                        "step {}: EC-14 output {} exceeded cap {}",
                        step_idx,
                        out,
                        model.max_strength
                    );
                    let exp_out_lo = next_lo.min(model.max_strength);
                    let exp_out_hi = next_hi.min(model.max_strength);
                    prop_assert!(
                        out >= exp_out_lo - EPS && out <= exp_out_hi + EPS,
                        "step {}: EC-5/EC-14 output {} outside [{}, {}] (cap {}, target {})",
                        step_idx,
                        out,
                        exp_out_lo,
                        exp_out_hi,
                        model.max_strength,
                        target
                    );

                    // EC-14: with no face since turning on, s = 0.
                    if model.enabled && model.last_face.is_none() {
                        prop_assert_eq!(
                            d.strength,
                            0.0,
                            "step {}: EC-14 non-zero strength without face since enable",
                            step_idx
                        );
                    }

                    // EC-5: first step after turning on has dt = 0 and s = 0.
                    if prev_last_t.is_none() {
                        prop_assert_eq!(
                            d.strength,
                            0.0,
                            "step {}: EC-5 first step after enable did not stay at 0",
                            step_idx
                        );
                    }

                    // EC-5: dt <= 0 leaves s unchanged (and output unchanged if cap unchanged).
                    if is_stale
                        && !model.cap_changed_since_step
                        && let Some(prev_out) = model.last_output
                    {
                        prop_assert!(
                            (d.strength - prev_out).abs() <= EPS as f32,
                            "step {}: EC-5 stale timestamp changed output {} -> {}",
                            step_idx,
                            prev_out,
                            d.strength
                        );
                    }

                    // EC-5: when dt > 0 and uncapped s is strictly away from target, s moves toward target.
                    if dt_positive
                        && let Some(ps) = prev_pinned_s
                        && (ps - target).abs() > 1e-4
                        && ps < model.max_strength - EPS
                    {
                        if target > ps && out < model.max_strength - EPS {
                            prop_assert!(
                                out > ps,
                                "step {}: EC-5 failed to ramp up from {} toward {}",
                                step_idx,
                                ps,
                                target
                            );
                        } else if target < ps {
                            prop_assert!(
                                out < ps,
                                "step {}: EC-5 failed to ramp down from {} toward {}",
                                step_idx,
                                ps,
                                target
                            );
                        }
                    }

                    // EC-6: lost tracking deadline when face absent >= 260 ms with <= 34 ms monotonic spacing.
                    if model.enabled
                        && !o.face
                        && model.absent_monotonic
                        && model.absent_max_gap <= 34
                        && let Some((ft, _)) = model.last_face
                        && o.t_ms >= ft + 260
                    {
                        prop_assert_eq!(
                            d.strength,
                            0.0,
                            "step {}: EC-6 still > 0 at age {}",
                            step_idx,
                            o.t_ms - ft
                        );
                    }

                    // EC-13: per-eye blink scaling and immediate zero for closed eyes.
                    for i in 0..2 {
                        let lid = o.openness[i];
                        if lid.is_finite() {
                            let exp_eye = out * smooth((f64::from(lid) - 0.25) / 0.25);
                            prop_assert!(
                                (f64::from(d.eye[i]) - exp_eye).abs() <= EPS,
                                "step {}: EC-13 eye[{}] {} != {}",
                                step_idx,
                                i,
                                d.eye[i],
                                exp_eye
                            );
                            if lid <= 0.25 {
                                prop_assert_eq!(
                                    d.eye[i],
                                    0.0,
                                    "step {}: EC-13 closed eye not 0",
                                    step_idx
                                );
                            }
                        }
                    }

                    // EC-3 (identity at strength 0) & EC-4 (locality & alpha) driven by policy output.
                    let mut frame = base_img.clone();
                    apply_warp(
                        &mut Image { width: img_w, height: img_h, rgba: &mut frame },
                        &roi,
                        &flow,
                        d.eye[0],
                    )
                    .unwrap_or_else(|_| panic!("step {step_idx}: valid apply_warp failed"));
                    if d.eye[0] == 0.0 {
                        prop_assert_eq!(&frame, &base_img, "step {}: EC-3 zero strength altered pixels", step_idx);
                    }
                    for (pi, (before, after)) in base_img.as_chunks::<4>().0.iter().zip(frame.as_chunks::<4>().0.iter()).enumerate() {
                        let (px, py) = (pi % img_w, pi / img_w);
                        prop_assert_eq!(after[3], before[3], "step {}: EC-4 alpha changed", step_idx);
                        if !(roi.x..roi.x + roi.w).contains(&px) || !(roi.y..roi.y + roi.h).contains(&py) {
                            prop_assert_eq!(after, before, "step {}: EC-4 outside ROI changed", step_idx);
                        }
                    }

                    // Anchor model state using observed output whenever strictly below the cap.
                    if out < model.max_strength - EPS {
                        model.s_lo = out;
                        model.s_hi = out;
                    } else {
                        model.s_lo = next_lo.max(out - EPS).min(next_hi);
                        model.s_hi = next_hi;
                    }
                    model.last_output = Some(d.strength);
                    model.cap_changed_since_step = false;
                }
            }
        }
    }

    #[test]
    fn ec_21_steady_offset_segment_tau_timing_and_nonfinite(
        start_t in 100u64..=100_000,
        ops in proptest::collection::vec(steady_op_strategy(), 12..=45),
        base_x in -0.5f32..=0.5,
        base_y in -0.5f32..=0.5,
        angle in 0.0f32..=std::f32::consts::TAU,
        mono_dt in 1u64..=200,
        d1 in 0.03f32..=0.068,
        d_extra in 0.0005f32..=0.04,
    ) {
        // Part A: monotonicity of tau ("in between it only falls") on [0.03, 0.07].
        let d2 = (d1 + d_extra).min(0.07);
        let dir = [f64::from(angle).cos(), f64::from(angle).sin()];
        let mut s_base = Steady::default();
        let seeded = s_base.step(start_t, [base_x, base_y]);
        prop_assert_eq!(seeded, [base_x, base_y]);

        let mut copy1 = s_base;
        let mut copy2 = s_base;
        let r1 = [(f64::from(base_x) + dir[0] * f64::from(d1)) as f32, (f64::from(base_y) + dir[1] * f64::from(d1)) as f32];
        let r2 = [(f64::from(base_x) + dir[0] * f64::from(d2)) as f32, (f64::from(base_y) + dir[1] * f64::from(d2)) as f32];
        let out1 = copy1.step(start_t + mono_dt, r1);
        let out2 = copy2.step(start_t + mono_dt, r2);

        let s_slow = 1.0 - (-(mono_dt as f64) / 150.0).exp();
        let s_fast = 1.0 - (-(mono_dt as f64) / 12.0).exp();

        let measure_s = |out: [f32; 2], r: [f32; 2]| -> Result<f64, TestCaseError> {
            let rx = f64::from(r[0]) - f64::from(base_x);
            let ry = f64::from(r[1]) - f64::from(base_y);
            let ox = f64::from(out[0]) - f64::from(base_x);
            let oy = f64::from(out[1]) - f64::from(base_y);
            let len = rx.hypot(ry);
            prop_assert!(out[0].is_finite() && out[1].is_finite());
            let perp = (ox * ry - oy * rx).abs() / len;
            prop_assert!(perp <= 2e-5, "EC-21: output left segment by perp={perp}");
            let s = (ox * rx + oy * ry) / (len * len);
            prop_assert!(
                s >= s_slow - 3e-5 && s <= s_fast + 3e-5,
                "EC-21: s={s} outside [{s_slow}, {s_fast}] for dt={mono_dt}"
            );
            Ok(s)
        };
        let frac1 = measure_s(out1, r1)?;
        let frac2 = measure_s(out2, r2)?;
        prop_assert!(
            frac2 + 3e-5 >= frac1,
            "EC-21: tau did not fall monotonically between d1={d1} (s={frac1}) and d2={d2} (s={frac2}) at dt={mono_dt}"
        );

        // Part B: stateful mixed sequence of timing, jump bands, reset, and non-finite inputs.
        let mut steady = Steady::default();
        let mut t = start_t;
        let mut last_t: Option<u64> = None;
        let mut last_o: Option<[f64; 2]> = None;

        for op in ops {
            match op {
                SteadyOp::Reset => {
                    steady.reset();
                    last_t = None;
                    last_o = None;
                }
                SteadyOp::Step { dt, mode, dx, dy, corrupt } => {
                    t = if dt >= 0 {
                        t.saturating_add(dt as u64)
                    } else {
                        t.saturating_sub((-dt) as u64)
                    };

                    let prev = last_o.unwrap_or([0.0, 0.0]);
                    let mut raw = match mode {
                        // Small shake: |r - o'| <= 0.025 (strictly inside <= 0.03 band)
                        0 => [
                            (prev[0] + f64::from(dx) * 0.017) as f32,
                            (prev[1] + f64::from(dy) * 0.017) as f32,
                        ],
                        // Transition band: |r - o'| in (0.03, 0.07)
                        1 => {
                            let a = f64::from(dx) * std::f64::consts::PI;
                            let mag = 0.035 + 0.03 * (f64::from(dy) * 0.5 + 0.5);
                            [(prev[0] + a.cos() * mag) as f32, (prev[1] + a.sin() * mag) as f32]
                        }
                        // Real jump: |r - o'| >= 0.08 (strictly inside >= 0.07 band)
                        2 => {
                            let a = f64::from(dx) * std::f64::consts::PI;
                            let mag = 0.08 + 0.25 * (f64::from(dy) * 0.5 + 0.5);
                            [(prev[0] + a.cos() * mag) as f32, (prev[1] + a.sin() * mag) as f32]
                        }
                        // Arbitrary finite offset
                        _ => [dx * 0.5, dy * 0.5],
                    };
                    if let Some((second, kind)) = corrupt {
                        raw[usize::from(second)] = bad_f32(kind);
                    }

                    let out = steady.step(t, raw);
                    prop_assert!(out[0].is_finite() && out[1].is_finite(), "EC-21: non-finite output {:?}", out);

                    if !raw[0].is_finite() || !raw[1].is_finite() {
                        prop_assert_eq!(out, [0.0, 0.0], "EC-21: non-finite raw must yield [0, 0]");
                        last_t = None;
                        last_o = None;
                        continue;
                    }

                    let Some(pt) = last_t else {
                        prop_assert_eq!(out, raw, "EC-21: first step must return raw");
                        last_t = Some(t);
                        last_o = Some([f64::from(raw[0]), f64::from(raw[1])]);
                        continue;
                    };
                    let o_prev = last_o.unwrap();

                    if t < pt || t - pt > 200 {
                        prop_assert_eq!(out, raw, "EC-21: backward or >200ms step must return raw");
                        last_t = Some(t);
                        last_o = Some([f64::from(raw[0]), f64::from(raw[1])]);
                    } else if t == pt {
                        prop_assert!(
                            (f64::from(out[0]) - o_prev[0]).abs() <= 1e-6
                                && (f64::from(out[1]) - o_prev[1]).abs() <= 1e-6,
                            "EC-21: repeated time must return o'={:?}, got {:?}",
                            o_prev,
                            out
                        );
                    } else {
                        let step_dt = (t - pt) as f64;
                        let vx = f64::from(raw[0]) - o_prev[0];
                        let vy = f64::from(raw[1]) - o_prev[1];
                        let dist = vx.hypot(vy);
                        let ox = f64::from(out[0]) - o_prev[0];
                        let oy = f64::from(out[1]) - o_prev[1];

                        let exp_slow = 1.0 - (-step_dt / 150.0).exp();
                        let exp_fast = 1.0 - (-step_dt / 12.0).exp();

                        if dist <= 1e-7 {
                            prop_assert!((ox).abs() <= 1e-5 && (oy).abs() <= 1e-5);
                        } else {
                            let perp = (ox * vy - oy * vx).abs() / dist;
                            let frac = (ox * vx + oy * vy) / (dist * dist);
                            prop_assert!(perp <= 2e-5 * (1.0 + dist), "EC-21: off-segment perp={perp}");
                            prop_assert!(
                                frac >= exp_slow - 3e-5 && frac <= exp_fast + 3e-5,
                                "EC-21: frac={frac} outside [{exp_slow}, {exp_fast}] for dt={step_dt}, dist={dist}"
                            );
                            if dist <= 0.03 - 1e-5 {
                                prop_assert!(
                                    (frac - exp_slow).abs() <= 3e-5,
                                    "EC-21: small shake dist={dist} dt={step_dt} expected s={exp_slow}, got {frac}"
                                );
                            } else if dist >= 0.07 + 1e-5 {
                                prop_assert!(
                                    (frac - exp_fast).abs() <= 3e-5,
                                    "EC-21: big jump dist={dist} dt={step_dt} expected s={exp_fast}, got {frac}"
                                );
                            }
                        }
                        last_t = Some(t);
                        last_o = Some([f64::from(out[0]), f64::from(out[1])]);
                    }
                }
            }
        }
    }

    #[test]
    fn ec_22_lens_setup_usability_timing_median_and_outlier_rejection(
        t0 in 0u64..=50_000,
        use_default in any::<bool>(),
        center_lx in -0.04f32..=0.04,
        center_ly in -0.04f32..=0.04,
        center_rx in -0.04f32..=0.04,
        center_ry in -0.04f32..=0.04,
        center_gx in -6.0f32..=6.0,
        center_gy in -6.0f32..=6.0,
        n_good in prop_oneof![2 => 0usize..=23, 5 => 24usize..=42],
        n_outlier in 0usize..=14,
        n_unusable in 0usize..=8,
        n_none in 0usize..=8,
        mode in 0u8..=3, // 0: tight good + usable outliers, 1: wide eye 0, 2: wide eye 1, 3: both wide
        end_extra in 0u64..=150,
        jitter_seed in any::<u64>(),
    ) {
        prop_assert_eq!(LensSetup::LENGTH_MS, 3000);

        // Sub-check A: LensRest::is_usable() on boundary, radial-vs-box, and non-finite cases.
        prop_assert!(LensRest::default().is_usable());
        let edge_ok = LensRest { offset: [[0.12, 0.0], [0.0, -0.12]], gaze_deg: [15.0, 0.0] };
        let bad_left_diag = LensRest { offset: [[0.09, 0.09], [0.0, 0.0]], gaze_deg: [0.0, 0.0] };
        let bad_right_diag = LensRest { offset: [[0.0, 0.0], [0.09, 0.09]], gaze_deg: [0.0, 0.0] };
        let bad_gaze_diag = LensRest { offset: [[0.0, 0.0], [0.0, 0.0]], gaze_deg: [11.0, 11.0] };
        prop_assert!(edge_ok.is_usable());
        prop_assert!(!bad_left_diag.is_usable());
        prop_assert!(!bad_right_diag.is_usable());
        prop_assert!(!bad_gaze_diag.is_usable());
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            for sample in [
                LensRest { offset: [[bad, 0.0], [0.0, 0.0]], gaze_deg: [0.0, 0.0] },
                LensRest { offset: [[0.0, bad], [0.0, 0.0]], gaze_deg: [0.0, 0.0] },
                LensRest { offset: [[0.0, 0.0], [bad, 0.0]], gaze_deg: [0.0, 0.0] },
                LensRest { offset: [[0.0, 0.0], [0.0, bad]], gaze_deg: [0.0, 0.0] },
                LensRest { offset: [[0.0, 0.0], [0.0, 0.0]], gaze_deg: [bad, 0.0] },
                LensRest { offset: [[0.0, 0.0], [0.0, 0.0]], gaze_deg: [0.0, bad] },
            ] {
                prop_assert!(!sample.is_usable());
            }
        }

        // Sub-check B: deterministic LCG to build good, outlier, unusable, and None frames.
        let mut rng = jitter_seed ^ 0x9e37_79b9_7f4a_7c15;
        let mut next_u = || -> f32 {
            rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((rng >> 40) as f32) / ((1u32 << 24) as f32) * 2.0 - 1.0 // in [-1, 1]
        };

        let mut good_samples: Vec<LensRest> = Vec::new();
        let mut all_frames: Vec<Option<LensRest>> = Vec::new();

        for i in 0..n_good {
            let sign = if i % 2 == 0 { 1.0f32 } else { -1.0f32 };
            let (dlx, dly, drx, dry) = match mode {
                0 => (next_u() * 0.008, next_u() * 0.008, next_u() * 0.008, next_u() * 0.008),
                1 => (sign * 0.055, next_u() * 0.005, next_u() * 0.005, next_u() * 0.005),
                2 => (next_u() * 0.005, next_u() * 0.005, sign * 0.055, next_u() * 0.005),
                _ => (sign * 0.055, next_u() * 0.005, sign * 0.055, next_u() * 0.005),
            };
            let s = LensRest {
                offset: [
                    [(center_lx + dlx).clamp(-0.11, 0.11), (center_ly + dly).clamp(-0.11, 0.11)],
                    [(center_rx + drx).clamp(-0.11, 0.11), (center_ry + dry).clamp(-0.11, 0.11)],
                ],
                gaze_deg: [center_gx + next_u() * 1.5, center_gy + next_u() * 1.5],
            };
            if ref_lens_usable(&s) {
                good_samples.push(s);
                all_frames.push(Some(s));
            }
        }

        // Usable outliers (far from center, still <= 0.12 offset and <= 15 deg gaze).
        let mut outlier_count = 0usize;
        for _ in 0..n_outlier {
            let s = LensRest {
                offset: [[0.115, 0.0], [-0.115, 0.0]],
                gaze_deg: [14.0, 0.0],
            };
            prop_assert!(s.is_usable());
            outlier_count += 1;
            all_frames.push(Some(s));
        }

        // Unusable samples (must be ignored completely).
        for k in 0..n_unusable {
            let bad = match k % 4 {
                0 => LensRest { offset: [[0.15, 0.0], [0.0, 0.0]], gaze_deg: [0.0, 0.0] },
                1 => LensRest { offset: [[0.0, 0.0], [0.0, 0.14]], gaze_deg: [0.0, 0.0] },
                2 => LensRest { offset: [[0.0, 0.0], [0.0, 0.0]], gaze_deg: [16.5, 0.0] },
                _ => LensRest { offset: [[f32::NAN, 0.0], [0.0, 0.0]], gaze_deg: [0.0, 0.0] },
            };
            prop_assert!(!bad.is_usable());
            all_frames.push(Some(bad));
        }

        for _ in 0..n_none {
            all_frames.push(None);
        }

        // Deterministically shuffle all_frames using our LCG.
        for i in (1..all_frames.len()).rev() {
            rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let j = (rng as usize) % (i + 1);
            all_frames.swap(i, j);
        }

        let mut setup = if use_default { LensSetup::default() } else { LensSetup::new() };
        let total = all_frames.len();
        let mut usable: Vec<LensRest> = Vec::new();

        if total == 0 {
            prop_assert_eq!(setup.step(t0, None), SetupState::Looking);
            prop_assert_eq!(setup.step(t0 + 2999, None), SetupState::Looking);
            prop_assert_eq!(setup.step(t0 + 3000 + end_extra, None), SetupState::Failed);
            return Ok(());
        }

        // Feed every frame strictly before t0 + 3000: every single step MUST return Looking.
        for (idx, frame) in all_frames.into_iter().enumerate() {
            let t = if total == 1 {
                t0
            } else {
                t0 + ((idx as u64) * 2999) / ((total - 1) as u64)
            };
            if let Some(s) = frame
                && ref_lens_usable(&s)
            {
                usable.push(s);
            }
            prop_assert_eq!(
                setup.step(t, frame),
                SetupState::Looking,
                "EC-22: step at t={} (< t0+3000={}) must return Looking",
                t,
                t0 + 3000
            );
        }

        // Explicitly probe t0 + 2999 as Looking before ending at t0 + 3000 + end_extra.
        prop_assert_eq!(setup.step(t0 + 2999, None), SetupState::Looking);
        let outcome = setup.step(t0 + 3000 + end_extra, None);

        if usable.len() < 24 {
            prop_assert_eq!(outcome, SetupState::Failed, "EC-22: <24 usable samples must fail");
        } else {
            let mut lxs: Vec<f32> = usable.iter().map(|s| s.offset[0][0]).collect();
            let mut lys: Vec<f32> = usable.iter().map(|s| s.offset[0][1]).collect();
            let mut rxs: Vec<f32> = usable.iter().map(|s| s.offset[1][0]).collect();
            let mut rys: Vec<f32> = usable.iter().map(|s| s.offset[1][1]).collect();
            let mut gxs: Vec<f32> = usable.iter().map(|s| s.gaze_deg[0]).collect();
            let mut gys: Vec<f32> = usable.iter().map(|s| s.gaze_deg[1]).collect();

            let expected = LensRest {
                offset: [
                    [upper_median_f32(&mut lxs), upper_median_f32(&mut lys)],
                    [upper_median_f32(&mut rxs), upper_median_f32(&mut rys)],
                ],
                gaze_deg: [upper_median_f32(&mut gxs), upper_median_f32(&mut gys)],
            };

            let med_dist = |eye: usize| -> f64 {
                let mx = f64::from(expected.offset[eye][0]);
                let my = f64::from(expected.offset[eye][1]);
                let mut dists: Vec<f64> = usable
                    .iter()
                    .map(|s| (f64::from(s.offset[eye][0]) - mx).hypot(f64::from(s.offset[eye][1]) - my))
                    .collect();
                dists.sort_by(|a, b| a.total_cmp(b));
                dists[dists.len() / 2]
            };
            let d_left = med_dist(0);
            let d_right = med_dist(1);

            if d_left > 0.03 + 1e-5 || d_right > 0.03 + 1e-5 {
                prop_assert_eq!(
                    outcome,
                    SetupState::Failed,
                    "EC-22: median distance ({}, {}) > 0.03 must fail", d_left, d_right
                );
            } else if d_left < 0.03 - 1e-5 && d_right < 0.03 - 1e-5 {
                prop_assert_eq!(
                    outcome,
                    SetupState::Done(expected),
                    "EC-22: Done median mismatch (d_left={}, d_right={})", d_left, d_right
                );

                // Range property: result lies within range of usable samples.
                prop_assert!(expected.offset[0][0] >= lxs[0] && expected.offset[0][0] <= lxs[lxs.len() - 1]);
                prop_assert!(expected.offset[0][1] >= lys[0] && expected.offset[0][1] <= lys[lys.len() - 1]);
                prop_assert!(expected.offset[1][0] >= rxs[0] && expected.offset[1][0] <= rxs[rxs.len() - 1]);
                prop_assert!(expected.offset[1][1] >= rys[0] && expected.offset[1][1] <= rys[rys.len() - 1]);
                prop_assert!(expected.gaze_deg[0] >= gxs[0] && expected.gaze_deg[0] <= gxs[gxs.len() - 1]);
                prop_assert!(expected.gaze_deg[1] >= gys[0] && expected.gaze_deg[1] <= gys[gys.len() - 1]);

                // Outlier immunity: fewer than half wrong samples cannot push result out of good range.
                if outlier_count < good_samples.len() && !good_samples.is_empty() {
                    let check_in_good = |val: f32, f: fn(&LensRest) -> f32| -> Result<(), TestCaseError> {
                        let lo = good_samples.iter().map(f).fold(f32::INFINITY, f32::min);
                        let hi = good_samples.iter().map(f).fold(f32::NEG_INFINITY, f32::max);
                        prop_assert!(
                            val >= lo && val <= hi,
                            "EC-22: <50% outliers pushed median {val} outside good range [{lo}, {hi}]"
                        );
                        Ok(())
                    };
                    check_in_good(expected.offset[0][0], |s| s.offset[0][0])?;
                    check_in_good(expected.offset[0][1], |s| s.offset[0][1])?;
                    check_in_good(expected.offset[1][0], |s| s.offset[1][0])?;
                    check_in_good(expected.offset[1][1], |s| s.offset[1][1])?;
                    check_in_good(expected.gaze_deg[0], |s| s.gaze_deg[0])?;
                    check_in_good(expected.gaze_deg[1], |s| s.gaze_deg[1])?;
                }
            }
        }
    }

    #[test]
    fn ec24_matches_independent_f64_formula(face in ec24_realistic_face()) {
        let out = trained_head_pose(face.points);
        let expected = ec24_expected_pose_f64(face.points);
        prop_assert!(
            out[0].is_finite() && out[1].is_finite(),
            "EC-24: output must be finite for valid face, got {out:?}"
        );
        prop_assert!(
            (f64::from(out[0]) - expected[0]).abs() <= EC24_FORMULA_TOL,
            "EC-24: yaw mismatch: got {}, expected {} (diff {})",
            out[0],
            expected[0],
            (f64::from(out[0]) - expected[0]).abs()
        );
        prop_assert!(
            (f64::from(out[1]) - expected[1]).abs() <= EC24_FORMULA_TOL,
            "EC-24: pitch mismatch: got {}, expected {} (diff {})",
            out[1],
            expected[1],
            (f64::from(out[1]) - expected[1]).abs()
        );
    }

    #[test]
    fn ec24_invariant_under_move_scale_and_roll(
        face in ec24_realistic_face(),
        tx in -600.0f64..=600.0,
        ty in -400.0f64..=400.0,
        target_d in 30.0f64..=400.0,
        origin_scale in 0.5f64..=2.5,
        roll_delta in -180.0f64..=180.0,
    ) {
        let base = trained_head_pose(face.points);
        let center_scale = target_d / face.eye_dist;

        let moved = ec24_transform_points(face.points, face.center, [tx, ty], 1.0, 0.0);
        let scaled_origin =
            ec24_transform_points(face.points, [0.0, 0.0], [0.0, 0.0], origin_scale, 0.0);
        let scaled_center =
            ec24_transform_points(face.points, face.center, [0.0, 0.0], center_scale, 0.0);
        let rolled = ec24_transform_points(face.points, face.center, [0.0, 0.0], 1.0, roll_delta);
        let combined =
            ec24_transform_points(face.points, face.center, [tx, ty], center_scale, roll_delta);

        for (label, pts) in [
            ("move", moved),
            ("scale_origin", scaled_origin),
            ("scale_center", scaled_center),
            ("roll", rolled),
            ("move+scale+roll", combined),
        ] {
            let out = trained_head_pose(pts);
            prop_assert!(
                (f64::from(out[0]) - f64::from(base[0])).abs() <= EC24_TRANSFORM_TOL,
                "EC-24: {label} changed yaw from {} to {}",
                base[0],
                out[0]
            );
            prop_assert!(
                (f64::from(out[1]) - f64::from(base[1])).abs() <= EC24_TRANSFORM_TOL,
                "EC-24: {label} changed pitch from {} to {}",
                base[1],
                out[1]
            );
        }
    }

    #[test]
    fn ec24_mirror_negates_yaw_and_keeps_pitch(
        geom in ec24_base_geometry(),
        frac_u in -0.85f64..=0.85,
        rel_v in -1.1f64..=1.95,
    ) {
        let face = ec24_build_face(geom, frac_u, rel_v);
        let orig = trained_head_pose(face.points);
        let mirrored_pts = ec24_mirror_points(face.points);
        let mirrored = trained_head_pose(mirrored_pts);

        prop_assert!(
            (f64::from(mirrored[0]) + f64::from(orig[0])).abs() <= EC24_MIRROR_TOL,
            "EC-24: mirror must negate yaw: orig={}, mirrored={}",
            orig[0],
            mirrored[0]
        );
        prop_assert!(
            (f64::from(mirrored[1]) - f64::from(orig[1])).abs() <= EC24_MIRROR_TOL,
            "EC-24: mirror must keep pitch: orig={}, mirrored={}",
            orig[1],
            mirrored[1]
        );

        // Non-degeneracy check so a constant-zero implementation cannot trivially pass mirror symmetry.
        if frac_u.abs() >= 0.15 {
            prop_assert!(
                orig[0].abs() > 5.0 && orig[0] * mirrored[0] < 0.0,
                "EC-24: clearly turned face (frac_u={frac_u}) must have opposite nonzero yaws: orig={}, mirrored={}",
                orig[0],
                mirrored[0]
            );
        }

        // Double mirror recovers original pose.
        let restored = trained_head_pose(ec24_mirror_points(mirrored_pts));
        prop_assert!((f64::from(restored[0]) - f64::from(orig[0])).abs() <= EC24_MIRROR_TOL);
        prop_assert!((f64::from(restored[1]) - f64::from(orig[1])).abs() <= EC24_MIRROR_TOL);
    }

    #[test]
    fn ec24_clamps_yaw_and_pitch_to_limits(
        geom in ec24_base_geometry(),
        any_face in ec24_realistic_face(),
        excess_yaw in 0.65f64..=1.5,
        excess_pitch in 1.2f64..=2.5,
        mid_frac_u in -0.35f64..=0.35,
        mid_rel_v in -0.2f64..=1.0,
    ) {
        // Any realistic face stays inside [-45, 45] x [-35, 35].
        let general = trained_head_pose(any_face.points);
        prop_assert!(
            (-45.0..=45.0).contains(&general[0]) && (-35.0..=35.0).contains(&general[1]),
            "EC-24: pose out of limits: {general:?}"
        );

        // Positive yaw clamp (+45) with unclamped pitch.
        let pos_yaw = trained_head_pose(ec24_build_face(geom, excess_yaw, mid_rel_v).points);
        prop_assert_eq!(pos_yaw[0], 45.0, "EC-24: positive yaw must clamp to +45");
        prop_assert!(
            pos_yaw[1].abs() < 35.0,
            "EC-24: clamping yaw must not clamp moderate pitch: got {}",
            pos_yaw[1]
        );

        // Negative yaw clamp (-45) with unclamped pitch.
        let neg_yaw = trained_head_pose(ec24_build_face(geom, -excess_yaw, mid_rel_v).points);
        prop_assert_eq!(neg_yaw[0], -45.0, "EC-24: negative yaw must clamp to -45");
        prop_assert!(
            neg_yaw[1].abs() < 35.0,
            "EC-24: clamping yaw must not clamp moderate pitch: got {}",
            neg_yaw[1]
        );

        // Positive pitch clamp (+35) with unclamped yaw.
        let pos_pitch =
            trained_head_pose(ec24_build_face(geom, mid_frac_u, 0.4263 + excess_pitch).points);
        prop_assert_eq!(pos_pitch[1], 35.0, "EC-24: positive pitch must clamp to +35");
        prop_assert!(
            pos_pitch[0].abs() < 45.0,
            "EC-24: clamping pitch must not clamp moderate yaw: got {}",
            pos_pitch[0]
        );

        // Negative pitch clamp (-35) with unclamped yaw.
        let neg_pitch =
            trained_head_pose(ec24_build_face(geom, mid_frac_u, 0.4263 - excess_pitch).points);
        prop_assert_eq!(neg_pitch[1], -35.0, "EC-24: negative pitch must clamp to -35");
        prop_assert!(
            neg_pitch[0].abs() < 45.0,
            "EC-24: clamping pitch must not clamp moderate yaw: got {}",
            neg_pitch[0]
        );
    }

    #[test]
    fn ec24_bad_inputs_return_zero(
        geom in ec24_base_geometry(),
        sign_u in prop_oneof![Just(-1.0f64), Just(1.0f64)],
        mag_u in 0.25f64..=0.45,
        rel_v in 0.9f64..=1.2,
        small_d in prop_oneof![Just(0.0f64), 1e-7f64..=9.5e-4],
        small_cx in -10.0f64..=10.0,
        small_cy in -10.0f64..=10.0,
        small_roll in -180.0f64..=180.0,
    ) {
        // Confirm the uncorrupted face produces clearly nonzero yaw and pitch.
        let face = ec24_build_face(geom, sign_u * mag_u, rel_v);
        let base = trained_head_pose(face.points);
        prop_assert!(
            base[0].abs() > 5.0 && base[1].abs() > 5.0,
            "EC-24: baseline face should have nonzero pose, got {base:?}"
        );

        // Every one of the 14 input numbers being NaN, +inf, or -inf must yield [0, 0].
        for idx in 0..7 {
            for axis in 0..2 {
                for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
                    let mut pts = face.points;
                    pts[idx][axis] = bad;
                    let out = trained_head_pose(pts);
                    prop_assert_eq!(
                        out,
                        [0.0, 0.0],
                        "EC-24: non-finite point[{}][{}]={} must return [0, 0], got {:?}",
                        idx,
                        axis,
                        bad,
                        out
                    );
                }
            }
        }

        // Eye distance D < 1e-3 must return [0, 0], even when nose and face edges are asymmetric.
        let rad = small_roll.to_radians();
        let half_ex = 0.5 * small_d * rad.cos();
        let half_ey = 0.5 * small_d * rad.sin();
        let mut small_pts = face.points;
        let mab_x = (small_cx - half_ex) as f32;
        let mab_y = (small_cy - half_ey) as f32;
        let mcd_x = (small_cx + half_ex) as f32;
        let mcd_y = (small_cy + half_ey) as f32;
        small_pts[0] = [mab_x, mab_y];
        small_pts[1] = [mab_x, mab_y];
        small_pts[2] = [mcd_x, mcd_y];
        small_pts[3] = [mcd_x, mcd_y];
        let actual_d = (f64::from(mcd_x) - f64::from(mab_x))
            .hypot(f64::from(mcd_y) - f64::from(mab_y));
        if actual_d < 9.9e-4 {
            prop_assert_eq!(
                trained_head_pose(small_pts),
                [0.0, 0.0],
                "EC-24: D={} < 1e-3 must return [0, 0]",
                actual_d
            );
        }

        // Distinct eye corners whose midpoints coincide (D == 0) anywhere in 1920x1080 must return [0, 0].
        let ((cx, cy, _, _), _, _) = geom;
        let cx_f = cx.round() as f32;
        let cy_f = cy.round() as f32;
        let mut coincident_mid = face.points;
        coincident_mid[0] = [cx_f - 12.0, cy_f - 3.0];
        coincident_mid[1] = [cx_f + 12.0, cy_f + 3.0];
        coincident_mid[2] = [cx_f - 8.0, cy_f + 5.0];
        coincident_mid[3] = [cx_f + 8.0, cy_f - 5.0];
        prop_assert_eq!(
            trained_head_pose(coincident_mid),
            [0.0, 0.0],
            "EC-24: coincident eye midpoints (D == 0) must return [0, 0]"
        );

        // Eye distance just above 1e-3 (D = 2e-3 at origin) must NOT trigger the D < 1e-3 guard.
        let just_above_geom = ((0.0, 0.0, 2e-3, small_roll), geom.1, geom.2);
        let just_above = ec24_build_face(just_above_geom, sign_u * mag_u, rel_v);
        let out_above = trained_head_pose(just_above.points);
        let exp_above = ec24_expected_pose_f64(just_above.points);
        prop_assert!(
            out_above[0].abs() > 5.0 && out_above[1].abs() > 5.0,
            "EC-24: D = 2e-3 > 1e-3 must remain active, got {out_above:?}"
        );
        prop_assert!((f64::from(out_above[0]) - exp_above[0]).abs() <= EC24_FORMULA_TOL);
        prop_assert!((f64::from(out_above[1]) - exp_above[1]).abs() <= EC24_FORMULA_TOL);
    }

    #[test]
    fn ec24_degenerate_face_width_uses_denominator_floor(
        geom in ec24_base_geometry(),
        delta in 0.5f64..=5.0,
    ) {
        let ((cx, cy, eye_dist, roll_deg), _, _) = geom;
        let face = ec24_build_face(geom, 0.0, 0.4263);
        let rad = roll_deg.to_radians();
        let ux = rad.cos();
        let uy = rad.sin();

        // 1. l == r == n => A = 0, B = 0, max(A + B, 1e-6) = 1e-6 => yaw = 0 (never NaN).
        let mut collapsed = face.points;
        let center_pt = [cx as f32, cy as f32];
        collapsed[4] = center_pt;
        collapsed[5] = center_pt;
        collapsed[6] = center_pt;
        let out_collapsed = trained_head_pose(collapsed);
        prop_assert!(
            out_collapsed[0].is_finite() && out_collapsed[0].abs() <= EC24_FORMULA_TOL as f32,
            "EC-24: l == r == n must yield finite yaw 0, got {out_collapsed:?}"
        );

        // 2. Inverted edges (r to the left of l along u so A + B < 0) with small positive (A - B):
        // max(A + B, 1e-6) = 1e-6 forces yaw to clamp to +45, catching missing max or abs(A + B).
        let mut inverted = face.points;
        let half_w = 0.8 * eye_dist;
        inverted[5] = [(cx + half_w * ux) as f32, (cy + half_w * uy) as f32]; // l on right
        inverted[6] = [(cx - half_w * ux) as f32, (cy - half_w * uy) as f32]; // r on left
        inverted[4] = [(cx + delta * ux) as f32, (cy + delta * uy) as f32]; // A - B = +2*delta > 0
        let out_inverted = trained_head_pose(inverted);
        prop_assert_eq!(
            out_inverted[0],
            45.0,
            "EC-24: A + B < 0 with A - B > 0 must use 1e-6 floor and clamp to +45, got {:?}",
            out_inverted
        );
    }

    #[test]
    fn ec25_matches_independent_f64_formula(
        o0 in ec25_offset_disk(0.0, 0.3),
        o1 in ec25_offset_disk(0.0, 0.3),
        a0 in ec25_angle(),
        a1 in ec25_angle(),
        open0 in any::<bool>(),
        open1 in any::<bool>(),
    ) {
        let offsets = [o0, o1];
        let angles = [a0, a1];
        let open = [open0, open1];
        let out = shared_offset(offsets, angles, open);
        let expected = ec25_expected_f64(offsets, angles, open);

        for i in 0..2 {
            for k in 0..2 {
                prop_assert!(
                    out[i][k].is_finite(),
                    "EC-25: output[{i}][{k}] must be finite, got {out:?}"
                );
                prop_assert!(
                    (f64::from(out[i][k]) - expected[i][k]).abs() <= EC25_TOL,
                    "EC-25: out[{i}][{k}] = {}, expected {} (diff {})",
                    out[i][k],
                    expected[i][k],
                    (f64::from(out[i][k]) - expected[i][k]).abs()
                );
            }
        }
    }

    #[test]
    fn ec25_same_picture_motion_equal_unchanged_and_opposite_error_cancels(
        true_pic in ec25_offset_disk(0.04, 0.15),
        err_pic in ec25_offset_disk(0.04, 0.15),
        v_eq in ec25_offset_disk(0.0, 0.3),
        a_eq in ec25_angle(),
        a0 in ec25_angle(),
        a1 in ec25_angle(),
    ) {
        // 1. Equal offsets with equal angles come back unchanged.
        let same = shared_offset([v_eq, v_eq], [a_eq, a_eq], [true, true]);
        for i in 0..2 {
            for k in 0..2 {
                prop_assert!(
                    (f64::from(same[i][k]) - f64::from(v_eq[k])).abs() <= EC25_TOL,
                    "EC-25: equal offsets/angles must come back unchanged: got {:?}, expected {:?}",
                    same,
                    v_eq
                );
            }
        }

        // 2. Opposite picture-space errors cancel even when the two eyes have different angles.
        let tp = [f64::from(true_pic[0]), f64::from(true_pic[1])];
        let ep = [f64::from(err_pic[0]), f64::from(err_pic[1])];
        let p0 = [tp[0] + ep[0], tp[1] + ep[1]];
        let p1 = [tp[0] - ep[0], tp[1] - ep[1]];
        let o0_f64 = ec25_rot_f64(-f64::from(a0), p0);
        let o1_f64 = ec25_rot_f64(-f64::from(a1), p1);
        let offsets = [
            [o0_f64[0] as f32, o0_f64[1] as f32],
            [o1_f64[0] as f32, o1_f64[1] as f32],
        ];
        let angles = [a0, a1];
        let out = shared_offset(offsets, angles, [true, true]);

        // Both eyes move by the exact same vector in picture space, equal to true_pic.
        let out_p0 = ec25_rot_f64(f64::from(a0), [f64::from(out[0][0]), f64::from(out[0][1])]);
        let out_p1 = ec25_rot_f64(f64::from(a1), [f64::from(out[1][0]), f64::from(out[1][1])]);
        for k in 0..2 {
            prop_assert!(
                (out_p0[k] - out_p1[k]).abs() <= EC25_TOL,
                "EC-25: eyes must match in picture space: p0={out_p0:?}, p1={out_p1:?}"
            );
            prop_assert!(
                (out_p0[k] - tp[k]).abs() <= EC25_TOL,
                "EC-25: opposite errors must cancel to true_pic={tp:?}, got {out_p0:?}"
            );
        }

        // 3. Idempotence: applying shared_offset again to an already-shared result leaves it unchanged.
        let again = shared_offset(out, angles, [true, true]);
        for i in 0..2 {
            for k in 0..2 {
                prop_assert!(
                    (f64::from(again[i][k]) - f64::from(out[i][k])).abs() <= EC25_TOL,
                    "EC-25: shared_offset must be idempotent: first={out:?}, second={again:?}"
                );
            }
        }
    }

    #[test]
    fn ec25_closed_eye_never_votes_and_receives_open_eye_motion(
        open_off in ec25_offset_disk(0.05, 0.3),
        closed_off in ec25_offset_disk(0.05, 0.3),
        a0 in ec25_angle(),
        a1 in ec25_angle(),
    ) {
        let angles = [a0, a1];
        let closed_variants = [
            closed_off,
            [-closed_off[0], -closed_off[1]],
            [0.0, 0.0],
            [f32::NAN, 0.0],
            [0.0, f32::INFINITY],
            [f32::NEG_INFINITY, f32::NAN],
        ];

        for open_idx in 0..2usize {
            let closed_idx = 1 - open_idx;
            let open = if open_idx == 0 {
                [true, false]
            } else {
                [false, true]
            };
            let m = ec25_rot_f64(
                f64::from(angles[open_idx]),
                [f64::from(open_off[0]), f64::from(open_off[1])],
            );
            let exp_open = [f64::from(open_off[0]), f64::from(open_off[1])];
            let exp_closed = ec25_rot_f64(-f64::from(angles[closed_idx]), m);

            for bad_closed in closed_variants {
                let mut offsets = [[0.0f32; 2]; 2];
                offsets[open_idx] = open_off;
                offsets[closed_idx] = bad_closed;
                let out = shared_offset(offsets, angles, open);

                for k in 0..2 {
                    prop_assert!(
                        (f64::from(out[open_idx][k]) - exp_open[k]).abs() <= EC25_TOL,
                        "EC-25: open eye {open_idx} must keep its full offset (not halved or pulled by closed eye {bad_closed:?}): got {:?}, expected {:?}",
                        out[open_idx],
                        exp_open
                    );
                    prop_assert!(
                        (f64::from(out[closed_idx][k]) - exp_closed[k]).abs() <= EC25_TOL,
                        "EC-25: closed eye {closed_idx} must get R(-a[closed]) m regardless of closed offset {bad_closed:?}: got {:?}, expected {:?}",
                        out[closed_idx],
                        exp_closed
                    );
                }
            }
        }
    }

    #[test]
    fn ec25_empty_s_returns_finite_verbatim_and_nonfinite_zero(
        o0 in ec25_offset_disk(0.05, 0.3),
        o1 in ec25_offset_disk(0.05, 0.3),
        a0 in ec25_angle(),
        a1 in ec25_angle(),
    ) {
        let angles = [a0, a1];

        // 1. Both closed, both finite -> exact original offsets (unrotated).
        prop_assert_eq!(shared_offset([o0, o1], angles, [false, false]), [o0, o1]);

        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            for bad_vec in [[bad, o0[1]], [o0[0], bad], [bad, bad]] {
                // 2. Both closed, one non-finite -> finite verbatim, non-finite [0, 0].
                prop_assert_eq!(
                    shared_offset([bad_vec, o1], angles, [false, false]),
                    [[0.0, 0.0], o1]
                );
                prop_assert_eq!(
                    shared_offset([o0, bad_vec], angles, [false, false]),
                    [o0, [0.0, 0.0]]
                );

                // 3. Mixed empty S: open eye is non-finite, closed eye is finite.
                prop_assert_eq!(
                    shared_offset([bad_vec, o1], angles, [true, false]),
                    [[0.0, 0.0], o1]
                );
                prop_assert_eq!(
                    shared_offset([o0, bad_vec], angles, [false, true]),
                    [o0, [0.0, 0.0]]
                );

                // 4. Both open, both non-finite -> S is empty, both [0, 0].
                prop_assert_eq!(
                    shared_offset([bad_vec, bad_vec], angles, [true, true]),
                    [[0.0, 0.0], [0.0, 0.0]]
                );

                // 5. Both open, only one finite -> S has 1 eye, not divided by 2 and not poisoned.
                let out_left_good = shared_offset([o0, bad_vec], angles, [true, true]);
                let exp_left_good = ec25_expected_f64([o0, bad_vec], angles, [true, true]);
                let out_right_good = shared_offset([bad_vec, o1], angles, [true, true]);
                let exp_right_good = ec25_expected_f64([bad_vec, o1], angles, [true, true]);
                for i in 0..2 {
                    for k in 0..2 {
                        prop_assert!(
                            (f64::from(out_left_good[i][k]) - exp_left_good[i][k]).abs()
                                <= EC25_TOL,
                            "EC-25: open eye 0 finite with eye 1={bad_vec:?}: got {out_left_good:?}, expected {exp_left_good:?}"
                        );
                        prop_assert!(
                            (f64::from(out_right_good[i][k]) - exp_right_good[i][k]).abs()
                                <= EC25_TOL,
                            "EC-25: open eye 1 finite with eye 0={bad_vec:?}: got {out_right_good:?}, expected {exp_right_good:?}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn ec25_nonfinite_angle_counts_as_zero(
        o0 in ec25_offset_disk(0.05, 0.3),
        o1 in ec25_offset_disk(0.05, 0.3),
        a0 in ec25_angle(),
        a1 in ec25_angle(),
    ) {
        let offsets = [o0, o1];
        for open in [[true, true], [true, false], [false, true]] {
            let exp_a0_zero = ec25_expected_f64(offsets, [0.0, a1], open);
            let exp_a1_zero = ec25_expected_f64(offsets, [a0, 0.0], open);
            let exp_both_zero = ec25_expected_f64(offsets, [0.0, 0.0], open);

            for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
                let out0 = shared_offset(offsets, [bad, a1], open);
                let out1 = shared_offset(offsets, [a0, bad], open);
                let out_both = shared_offset(offsets, [bad, bad], open);

                for i in 0..2 {
                    for k in 0..2 {
                        prop_assert!(
                            (f64::from(out0[i][k]) - exp_a0_zero[i][k]).abs() <= EC25_TOL,
                            "EC-25: non-finite a[0]={bad} must count as 0 (open={open:?}): got {out0:?}, expected {exp_a0_zero:?}"
                        );
                        prop_assert!(
                            (f64::from(out1[i][k]) - exp_a1_zero[i][k]).abs() <= EC25_TOL,
                            "EC-25: non-finite a[1]={bad} must count as 0 (open={open:?}): got {out1:?}, expected {exp_a1_zero:?}"
                        );
                        prop_assert!(
                            (f64::from(out_both[i][k]) - exp_both_zero[i][k]).abs() <= EC25_TOL,
                            "EC-25: non-finite angles={bad} must count as 0 (open={open:?}): got {out_both:?}, expected {exp_both_zero:?}"
                        );
                    }
                }
            }
        }
    }
}

#[test]
fn ec_5_literal_consecutive_dt_and_enable_resets_time() {
    // Sequence 1: exact EC-5 example (2064, 2062, 2065 -> dt = 3 on the last step).
    let mut policy = active();
    assert_eq!(policy.step(&reading(2064)).strength, 0.0);
    assert_eq!(policy.step(&reading(2062)).strength, 0.0);
    let at_2065 = f64::from(policy.step(&reading(2065)).strength);
    assert!(
        at_2065 > 0.0 && at_2065 <= 0.004 * 3.0 + EPS,
        "EC-5 (2064, 2062, 2065): expected 0 < s <= 0.012, got {at_2065}"
    );

    // Sequence 2: 2064, 2062, 2063 -> dt = 1 > 0 even though 2063 < 2064.
    // Keeping the older, later timestamp (2064) would give dt <= 0 and leave s stuck at 0.
    let mut policy2 = active();
    assert_eq!(policy2.step(&reading(2064)).strength, 0.0);
    assert_eq!(policy2.step(&reading(2062)).strength, 0.0);
    let at_2063 = f64::from(policy2.step(&reading(2063)).strength);
    assert!(
        at_2063 > 0.0 && at_2063 <= 0.004 * 1.0 + EPS,
        "EC-5 (2064, 2062, 2063): expected 0 < s <= 0.004, got {at_2063}"
    );

    // Sequence 3: off -> on forgets the previous timestamp, so the first step has dt = 0
    // even when its timestamp is strictly greater than the last step before turning on.
    let mut policy3 = active();
    let primed = prime(&mut policy3, 1_000).strength;
    assert!(primed > 0.9);
    policy3.set_enabled(false);
    let faded = policy3.step(&reading(2_230)).strength;
    assert!(faded < primed);
    policy3.set_enabled(true);
    assert_eq!(
        policy3.step(&reading(2_280)).strength,
        0.0,
        "EC-5: first step after off -> on must have dt = 0 and strength = 0"
    );
    let ramped = f64::from(policy3.step(&reading(2_305)).strength);
    assert!(
        ramped > 0.0 && ramped <= 0.004 * 25.0 + EPS,
        "EC-5: second step after enable should ramp from 0 with dt = 25, got {ramped}"
    );
}

#[test]
fn ec_6_repeated_and_nonfinite_face_replaces_held_target() {
    // Sequence 1: exact EC-6 example: good face at 2001 with target ~0.717,
    // face = true at 2001 with non-finite gaze (target 0), then face = false at 2002.
    let good = Observation {
        quality: 0.51225,
        ..reading(2001)
    };
    assert!((expected_target(&good, 0) - 0.717).abs() < 0.001);

    let mut policy = active();
    assert_eq!(policy.step(&good).strength, 0.0);
    let bad_gaze = Observation {
        gaze_deg: [f32::NAN, 0.0],
        ..reading(2001)
    };
    assert_eq!(policy.step(&bad_gaze).strength, 0.0);
    let no_face_2002 = Observation {
        face: false,
        quality: 0.0,
        ..reading(2002)
    };
    assert_eq!(
        policy.step(&no_face_2002).strength,
        0.0,
        "EC-6: non-finite face at 2001 must replace held target with 0"
    );
    let no_face_2020 = Observation {
        face: false,
        quality: 0.0,
        ..reading(2020)
    };
    assert_eq!(policy.step(&no_face_2020).strength, 0.0);

    // Sequence 2: from high strength, a repeated-time non-finite face replaces the held target
    // with 0, so a subsequent face = false frame ramps down instead of holding the older target.
    let mut policy2 = active();
    let high = f64::from(prime(&mut policy2, 801).strength);
    assert!(high > 0.9);
    // prime(801) ended at 801 + 1200 = 2001.
    assert_eq!(
        f64::from(policy2.step(&bad_gaze).strength),
        high,
        "EC-5: repeated timestamp leaves strength unchanged"
    );
    let after_drop = f64::from(
        policy2
            .step(&Observation {
                face: false,
                quality: 0.0,
                ..reading(2021)
            })
            .strength,
    );
    assert!(
        after_drop < high && high - after_drop <= 0.008 * 20.0 + EPS,
        "EC-6: expected ramp down toward held 0 after non-finite face, got {after_drop} from {high}"
    );

    // Sequence 3: a repeated-time finite face also counts and replaces the held target.
    let mut policy3 = active();
    let away = Observation {
        gaze_deg: [40.0, 0.0],
        ..reading(2001)
    };
    assert_eq!(policy3.step(&away).strength, 0.0);
    assert_eq!(policy3.step(&reading(2001)).strength, 0.0);
    let held = f64::from(
        policy3
            .step(&Observation {
                face: false,
                quality: 0.0,
                ..reading(2011)
            })
            .strength,
    );
    assert!(
        held > 0.0 && held <= 0.004 * 10.0 + EPS,
        "EC-6: repeated-time valid face at 2001 must replace earlier target 0, got {held}"
    );

    // Sequence 4: a backward-time face (finite or non-finite) also replaces the held target.
    let mut policy4 = active();
    assert_eq!(policy4.step(&reading(2005)).strength, 0.0);
    let back_bad = Observation {
        gaze_deg: [f32::NAN, 0.0],
        ..reading(2000)
    };
    assert_eq!(policy4.step(&back_bad).strength, 0.0);
    assert_eq!(
        policy4
            .step(&Observation {
                face: false,
                quality: 0.0,
                ..reading(2002)
            })
            .strength,
        0.0,
        "EC-6: backward-time non-finite face at 2000 must replace held target with 0"
    );
}

#[test]
fn ec_15_pure_vertical_and_horizontal_flows() {
    let (width, height) = (12usize, 10usize);
    let roi = EyeRoi {
        x: 2,
        y: 2,
        w: 8,
        h: 6,
        iris_diameter_px: 20.0,
    };
    let mut original = vec![0u8; width * height * 4];
    for py in 0..height {
        for px in 0..width {
            let idx = (py * width + px) * 4;
            if (roi.x..roi.x + roi.w).contains(&px) && (roi.y..roi.y + roi.h).contains(&py) {
                let rx = px - roi.x;
                let ry = py - roi.y;
                // R varies strictly with x, G strictly with y, B with both.
                original[idx] = (20 + rx * 28) as u8;
                original[idx + 1] = (25 + ry * 38) as u8;
                original[idx + 2] = (15 + rx * 14 + ry * 20) as u8;
                original[idx + 3] = (200 + rx + ry) as u8;
            } else {
                original[idx] = 10;
                original[idx + 1] = 240;
                original[idx + 2] = 30;
                original[idx + 3] = 180;
            }
        }
    }

    let n = roi.w * roi.h;
    let unit_gain = vec![1.0f32; n];

    // Purely vertical flow (dx = 0 everywhere, gain = 1) at whole and fractional offsets.
    for dy in [1.0f32, -2.0, 0.5, -1.25] {
        for strength in [1.0f32, 0.5] {
            let dx_dy: Vec<f32> = (0..n).flat_map(|_| [0.0f32, dy]).collect();
            let flow = Flow {
                w: roi.w,
                h: roi.h,
                dx_dy: &dx_dy,
                gain: &unit_gain,
            };
            let mut bytes = original.clone();
            apply_warp(
                &mut Image {
                    width,
                    height,
                    rgba: &mut bytes,
                },
                &roi,
                &flow,
                strength,
            )
            .unwrap_or_else(|e| panic!("vertical flow dy={dy} s={strength} failed: {e}"));

            assert_ne!(
                bytes, original,
                "EC-15: pure vertical flow dy={dy} s={strength} left image unchanged"
            );

            for py in 0..height {
                for px in 0..width {
                    let idx = (py * width + px) * 4;
                    if !(roi.x..roi.x + roi.w).contains(&px)
                        || !(roi.y..roi.y + roi.h).contains(&py)
                    {
                        assert_eq!(
                            &bytes[idx..idx + 4],
                            &original[idx..idx + 4],
                            "vertical flow dy={dy} s={strength} changed pixel outside ROI ({px},{py})"
                        );
                    } else {
                        let rx = px - roi.x;
                        let ry = py - roi.y;
                        let exp = expected_warp_pixel(
                            &original,
                            width,
                            &roi,
                            [rx, ry],
                            [0.0, dy],
                            1.0,
                            strength,
                        );
                        for c in 0..3 {
                            assert!(
                                bytes[idx + c].abs_diff(exp[c]) <= 1,
                                "vertical dy={dy} s={strength} ROI ({rx},{ry}) ch {c}: got {}, expected {}",
                                bytes[idx + c],
                                exp[c]
                            );
                        }
                        assert_eq!(bytes[idx + 3], exp[3]);
                    }
                }
            }
        }
    }

    // Purely horizontal flow (dy = 0 everywhere, gain = 1) at whole and fractional offsets.
    for dx in [1.0f32, -2.0, 0.5, -1.25] {
        for strength in [1.0f32, 0.5] {
            let dx_dy: Vec<f32> = (0..n).flat_map(|_| [dx, 0.0f32]).collect();
            let flow = Flow {
                w: roi.w,
                h: roi.h,
                dx_dy: &dx_dy,
                gain: &unit_gain,
            };
            let mut bytes = original.clone();
            apply_warp(
                &mut Image {
                    width,
                    height,
                    rgba: &mut bytes,
                },
                &roi,
                &flow,
                strength,
            )
            .unwrap_or_else(|e| panic!("horizontal flow dx={dx} s={strength} failed: {e}"));

            assert_ne!(
                bytes, original,
                "EC-15: pure horizontal flow dx={dx} s={strength} left image unchanged"
            );

            for py in 0..height {
                for px in 0..width {
                    let idx = (py * width + px) * 4;
                    if !(roi.x..roi.x + roi.w).contains(&px)
                        || !(roi.y..roi.y + roi.h).contains(&py)
                    {
                        assert_eq!(
                            &bytes[idx..idx + 4],
                            &original[idx..idx + 4],
                            "horizontal flow dx={dx} s={strength} changed pixel outside ROI ({px},{py})"
                        );
                    } else {
                        let rx = px - roi.x;
                        let ry = py - roi.y;
                        let exp = expected_warp_pixel(
                            &original,
                            width,
                            &roi,
                            [rx, ry],
                            [dx, 0.0],
                            1.0,
                            strength,
                        );
                        for c in 0..3 {
                            assert!(
                                bytes[idx + c].abs_diff(exp[c]) <= 1,
                                "horizontal dx={dx} s={strength} ROI ({rx},{ry}) ch {c}: got {}, expected {}",
                                bytes[idx + c],
                                exp[c]
                            );
                        }
                        assert_eq!(bytes[idx + 3], exp[3]);
                    }
                }
            }
        }
    }
}

#[test]
fn ec_15_wrong_sizes_return_nonempty_error_and_leave_image_unchanged() {
    let (base_w, base_h) = (10usize, 8usize);
    let base_roi = EyeRoi {
        x: 2,
        y: 2,
        w: 4,
        h: 3,
        iris_diameter_px: 10.0,
    };
    let base_img = pixels(base_w, base_h, 37);
    let base_dx_dy: Vec<f32> = (0..base_roi.w * base_roi.h)
        .flat_map(|_| [1.5f32, -1.0f32])
        .collect();
    let base_gain = vec![1.2f32; base_roi.w * base_roi.h];

    let check_err = |label: &str,
                     width: usize,
                     height: usize,
                     rgba_init: Vec<u8>,
                     roi: &EyeRoi,
                     fw: usize,
                     fh: usize,
                     dx_dy: &[f32],
                     gain: &[f32]| {
        let mut bytes = rgba_init.clone();
        let res = apply_warp(
            &mut Image {
                width,
                height,
                rgba: &mut bytes,
            },
            roi,
            &Flow {
                w: fw,
                h: fh,
                dx_dy,
                gain,
            },
            0.75,
        );
        let err = res.expect_err(&format!("{label}: expected Err, got Ok"));
        let msg = err.to_string();
        assert!(
            !msg.trim().is_empty(),
            "{label}: WarpError Display text must not be empty"
        );
        assert_eq!(bytes, rgba_init, "{label}: image was modified on error");
    };

    // Baseline succeeds so every check below really changes a single thing from valid.
    {
        let mut ok_bytes = base_img.clone();
        apply_warp(
            &mut Image {
                width: base_w,
                height: base_h,
                rgba: &mut ok_bytes,
            },
            &base_roi,
            &Flow {
                w: base_roi.w,
                h: base_roi.h,
                dx_dy: &base_dx_dy,
                gain: &base_gain,
            },
            0.75,
        )
        .expect("baseline valid warp must succeed");
    }

    // 1. Wrong picture buffer size (only picture size is wrong).
    check_err(
        "picture rgba 1 byte short",
        base_w,
        base_h,
        base_img[..base_img.len() - 1].to_vec(),
        &base_roi,
        base_roi.w,
        base_roi.h,
        &base_dx_dy,
        &base_gain,
    );
    check_err(
        "picture rgba 1 pixel short",
        base_w,
        base_h,
        base_img[..base_img.len() - 4].to_vec(),
        &base_roi,
        base_roi.w,
        base_roi.h,
        &base_dx_dy,
        &base_gain,
    );
    let mut too_long = base_img.clone();
    too_long.extend_from_slice(&[9, 8, 7, 6]);
    check_err(
        "picture rgba 1 pixel long",
        base_w,
        base_h,
        too_long,
        &base_roi,
        base_roi.w,
        base_roi.h,
        &base_dx_dy,
        &base_gain,
    );
    check_err(
        "picture rgba empty",
        base_w,
        base_h,
        Vec::new(),
        &base_roi,
        base_roi.w,
        base_roi.h,
        &base_dx_dy,
        &base_gain,
    );
    check_err(
        "picture width*height overflow",
        usize::MAX,
        2,
        base_img.clone(),
        &EyeRoi {
            x: 2,
            y: 0,
            w: 4,
            h: 2,
            iris_diameter_px: 10.0,
        },
        4,
        2,
        &[1.0f32; 4 * 2 * 2],
        &[1.0f32; 4 * 2],
    );

    // 2. ROI outside the picture on each side (right overhang, past right, x+w overflow,
    //    bottom overhang, past bottom, y+h overflow), with flow sized to match ROI.
    check_err(
        "ROI overhangs right edge",
        base_w,
        base_h,
        base_img.clone(),
        &EyeRoi {
            x: 7,
            y: 2,
            w: 4,
            h: 3,
            iris_diameter_px: 10.0,
        },
        4,
        3,
        &base_dx_dy,
        &base_gain,
    );
    check_err(
        "ROI starts at right edge",
        base_w,
        base_h,
        base_img.clone(),
        &EyeRoi {
            x: base_w,
            y: 2,
            w: 1,
            h: 3,
            iris_diameter_px: 10.0,
        },
        1,
        3,
        &[1.0f32; 6],
        &[1.0f32; 3],
    );
    check_err(
        "ROI x+w overflow",
        base_w,
        base_h,
        base_img.clone(),
        &EyeRoi {
            x: usize::MAX - 1,
            y: 2,
            w: 4,
            h: 3,
            iris_diameter_px: 10.0,
        },
        4,
        3,
        &base_dx_dy,
        &base_gain,
    );
    check_err(
        "ROI overhangs bottom edge",
        base_w,
        base_h,
        base_img.clone(),
        &EyeRoi {
            x: 2,
            y: 6,
            w: 4,
            h: 3,
            iris_diameter_px: 10.0,
        },
        4,
        3,
        &base_dx_dy,
        &base_gain,
    );
    check_err(
        "ROI starts at bottom edge",
        base_w,
        base_h,
        base_img.clone(),
        &EyeRoi {
            x: 2,
            y: base_h,
            w: 4,
            h: 1,
            iris_diameter_px: 10.0,
        },
        4,
        1,
        &[1.0f32; 8],
        &[1.0f32; 4],
    );
    check_err(
        "ROI y+h overflow",
        base_w,
        base_h,
        base_img.clone(),
        &EyeRoi {
            x: 2,
            y: usize::MAX - 1,
            w: 4,
            h: 3,
            iris_diameter_px: 10.0,
        },
        4,
        3,
        &base_dx_dy,
        &base_gain,
    );

    // 3. ROI with zero width, zero height, or both (flow matches ROI so only zero size is wrong).
    check_err(
        "ROI zero width",
        base_w,
        base_h,
        base_img.clone(),
        &EyeRoi {
            x: 2,
            y: 2,
            w: 0,
            h: 3,
            iris_diameter_px: 10.0,
        },
        0,
        3,
        &[],
        &[],
    );
    check_err(
        "ROI zero height",
        base_w,
        base_h,
        base_img.clone(),
        &EyeRoi {
            x: 2,
            y: 2,
            w: 4,
            h: 0,
            iris_diameter_px: 10.0,
        },
        4,
        0,
        &[],
        &[],
    );
    check_err(
        "ROI zero width and height",
        base_w,
        base_h,
        base_img.clone(),
        &EyeRoi {
            x: 2,
            y: 2,
            w: 0,
            h: 0,
            iris_diameter_px: 10.0,
        },
        0,
        0,
        &[],
        &[],
    );

    // 4. Wrong flow width (both with buffers matching flow.w*flow.h and with buffers matching roi).
    check_err(
        "flow width mismatch (consistent flow buffers)",
        base_w,
        base_h,
        base_img.clone(),
        &base_roi,
        5,
        base_roi.h,
        &[1.0f32; 5 * 3 * 2],
        &[1.0f32; 5 * 3],
    );
    check_err(
        "flow width mismatch (only flow.w changed)",
        base_w,
        base_h,
        base_img.clone(),
        &base_roi,
        3,
        base_roi.h,
        &base_dx_dy,
        &base_gain,
    );

    // 5. Wrong flow height (both with buffers matching flow.w*flow.h and with buffers matching roi).
    check_err(
        "flow height mismatch (consistent flow buffers)",
        base_w,
        base_h,
        base_img.clone(),
        &base_roi,
        base_roi.w,
        4,
        &[1.0f32; 4 * 4 * 2],
        &[1.0f32; 4 * 4],
    );
    check_err(
        "flow height mismatch (only flow.h changed)",
        base_w,
        base_h,
        base_img.clone(),
        &base_roi,
        base_roi.w,
        2,
        &base_dx_dy,
        &base_gain,
    );
    // Transposed flow dimensions keep same area (3*4 == 4*3) so buffer lengths match both.
    check_err(
        "flow transposed dimensions (same area)",
        base_w,
        base_h,
        base_img.clone(),
        &base_roi,
        base_roi.h,
        base_roi.w,
        &base_dx_dy,
        &base_gain,
    );

    // 6. Wrong offset list length (only dx_dy is wrong).
    check_err(
        "offset list too short by 2",
        base_w,
        base_h,
        base_img.clone(),
        &base_roi,
        base_roi.w,
        base_roi.h,
        &base_dx_dy[..base_dx_dy.len() - 2],
        &base_gain,
    );
    check_err(
        "offset list odd length (short by 1)",
        base_w,
        base_h,
        base_img.clone(),
        &base_roi,
        base_roi.w,
        base_roi.h,
        &base_dx_dy[..base_dx_dy.len() - 1],
        &base_gain,
    );
    let mut long_dx_dy = base_dx_dy.clone();
    long_dx_dy.extend_from_slice(&[0.5, 0.5]);
    check_err(
        "offset list too long by 2",
        base_w,
        base_h,
        base_img.clone(),
        &base_roi,
        base_roi.w,
        base_roi.h,
        &long_dx_dy,
        &base_gain,
    );
    check_err(
        "offset list empty",
        base_w,
        base_h,
        base_img.clone(),
        &base_roi,
        base_roi.w,
        base_roi.h,
        &[],
        &base_gain,
    );

    // 7. Wrong gain list length (only gain is wrong).
    check_err(
        "gain list too short by 1",
        base_w,
        base_h,
        base_img.clone(),
        &base_roi,
        base_roi.w,
        base_roi.h,
        &base_dx_dy,
        &base_gain[..base_gain.len() - 1],
    );
    let mut long_gain = base_gain.clone();
    long_gain.push(1.0);
    check_err(
        "gain list too long by 1",
        base_w,
        base_h,
        base_img.clone(),
        &base_roi,
        base_roi.w,
        base_roi.h,
        &base_dx_dy,
        &long_gain,
    );
    check_err(
        "gain list empty",
        base_w,
        base_h,
        base_img.clone(),
        &base_roi,
        base_roi.w,
        base_roi.h,
        &base_dx_dy,
        &[],
    );
}

#[test]
fn ec_6_no_face_before_last_seen_face_has_target_zero() {
    // Direction 1: starting from s = 0, a seen face at 2064 followed by face = false at 2014
    // then face = false at 2044 (dt = 30 > 0, but 2044 < 2064) must have target 0, not held 1.
    let mut policy = active();
    assert_eq!(policy.step(&reading(2064)).strength, 0.0);
    assert_eq!(
        policy
            .step(&Observation {
                face: false,
                quality: 0.0,
                ..reading(2014)
            })
            .strength,
        0.0
    );
    assert_eq!(
        policy
            .step(&Observation {
                face: false,
                quality: 0.0,
                ..reading(2044)
            })
            .strength,
        0.0,
        "EC-6: face=false at t=2044 < last_face.t=2064 must have target 0, not hold earlier face"
    );

    // Direction 2: starting from high strength (prime(1000) ends with seen face at 2200),
    // stepping face = false at 2150 (dt <= 0, updates last_t to 2150) then face = false at 2170
    // (dt = 20 > 0, still earlier than last seen face at 2200) must ramp down toward target 0.
    let mut policy2 = active();
    let high = f64::from(prime(&mut policy2, 1_000).strength);
    assert!(high > 0.9);
    let at_2150 = f64::from(
        policy2
            .step(&Observation {
                face: false,
                quality: 0.0,
                ..reading(2_150)
            })
            .strength,
    );
    assert_eq!(at_2150, high, "EC-5: backward step leaves s unchanged");
    let at_2170 = f64::from(
        policy2
            .step(&Observation {
                face: false,
                quality: 0.0,
                ..reading(2_170)
            })
            .strength,
    );
    assert!(
        at_2170 < high && high - at_2170 <= 0.008 * 20.0 + EPS,
        "EC-6: face=false at 2170 < last_face.t=2200 must ramp down toward 0, got {at_2170} from {high}"
    );
}

// --- EC-26 The iris keeps its shape: helpers, outline generator, example, and fixed-seed property test ---

const EC26_SEED: u64 = 0xec26_2026_0001;

#[derive(Debug, Clone)]
struct Ec26Case {
    width: f32,
    shape_kind: u8,
    outline_order: usize,
    upper: [[f32; 2]; 9],
    lower: [[f32; 2]; 9],
    ix_frac: f32,
    iy_frac: f32,
}

fn ec26_build_outline(
    upper: &[[f32; 2]; 9],
    lower: &[[f32; 2]; 9],
    order: usize,
) -> [[f32; 2]; 16] {
    let mut out = [[0.0f32; 2]; 16];
    match order % 4 {
        0 => {
            // Upper left->right (0..=8), then lower inner points right->left (7..=1).
            out[..9].copy_from_slice(upper);
            for (k, slot) in out[9..].iter_mut().enumerate() {
                *slot = lower[7 - k];
            }
        }
        1 => {
            // Upper right->left (8..=0), then lower inner points left->right (1..=7).
            for (k, slot) in out[..9].iter_mut().enumerate() {
                *slot = upper[8 - k];
            }
            out[9..].copy_from_slice(&lower[1..8]);
        }
        2 => {
            // Lower left->right (0..=8), then upper inner points right->left (7..=1).
            out[..9].copy_from_slice(lower);
            for (k, slot) in out[9..].iter_mut().enumerate() {
                *slot = upper[7 - k];
            }
        }
        _ => {
            // Lower right->left (8..=0), then upper inner points left->right (1..=7).
            for (k, slot) in out[..9].iter_mut().enumerate() {
                *slot = lower[8 - k];
            }
            out[9..].copy_from_slice(&upper[1..8]);
        }
    }
    out
}

fn ec26_eval_lid(pts: &[[f32; 2]; 9], x: f64) -> f64 {
    if x <= f64::from(pts[0][0]) {
        return f64::from(pts[0][1]);
    }
    if x >= f64::from(pts[8][0]) {
        return f64::from(pts[8][1]);
    }
    for seg in pts.windows(2) {
        let x0 = f64::from(seg[0][0]);
        let x1 = f64::from(seg[1][0]);
        if x <= x1 {
            let span = x1 - x0;
            if span <= 0.0 {
                return f64::from(seg[0][1]);
            }
            let t = (x - x0) / span;
            return f64::from(seg[0][1]) * (1.0 - t) + f64::from(seg[1][1]) * t;
        }
    }
    f64::from(pts[8][1])
}

fn ec26_find_py_for_qy(lids: &Lids, px: f32, target_qy: f64, iris: [f32; 2], w: f32) -> f32 {
    let wf = f64::from(w);
    let span = 1.3 * f64::from(iris[1].abs()) + 0.15 * wf;
    let mut lo = target_qy - span;
    let mut hi = target_qy + span;
    for _ in 0..24 {
        let mid = 0.5 * (lo + hi);
        let lay = lids.layers([px, mid as f32], iris, w);
        let qy = mid + f64::from(lay.eye[1]);
        if qy < target_qy {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    (0.5 * (lo + hi)) as f32
}

fn ec26_corner_safe_x_bounds(ix: f64, w: f64) -> (f64, f64) {
    // q = p + [x, y], so ix > 0 moves the rendered iris left (towards -w/2, leaving +w/2),
    // and ix < 0 moves the rendered iris right (towards +w/2, leaving -w/2).
    let towards = 0.175 * w;
    let leaves = (0.5 * w).min((0.175 * w).max(2.0 * ix.abs()));
    if ix > 0.0 {
        (-0.5 * w + towards, 0.5 * w - leaves)
    } else if ix < 0.0 {
        (-0.5 * w + leaves, 0.5 * w - towards)
    } else {
        (-0.5 * w + towards, 0.5 * w - towards)
    }
}

fn ec26_case_strategy() -> impl Strategy<Value = Ec26Case> {
    let width_strat = prop_oneof![
        1 => 0.5f32..=5.0,
        2 => 20.0f32..=120.0,
        1 => 200.0f32..=800.0,
    ];
    // Include 0, small sideways offsets (< 0.03 w), medium offsets, and exact +/-0.25 w limits.
    let ix_strat = prop_oneof![
        1 => Just(0.0f32),
        2 => -0.028f32..=-0.002,
        2 => 0.002f32..=0.028,
        2 => Just(-0.25f32),
        2 => Just(0.25f32),
        3 => -0.25f32..=-0.032,
        3 => 0.032f32..=0.25,
    ];
    let iy_strat = prop_oneof![
        3 => Just(0.0f32),
        2 => -0.18f32..=-0.01,
        2 => 0.01f32..=0.18,
    ];
    (
        (
            width_strat,
            0u8..5u8,
            0usize..4usize,
            0.25f32..=0.75,
            0.25f32..=0.75,
            0.0f32..=1.0,
            0.0f32..=1.0,
        ),
        (
            proptest::array::uniform7(-0.30f32..=0.30),
            proptest::array::uniform7(-0.30f32..=0.30),
            proptest::array::uniform7(0.70f32..=1.30),
            proptest::array::uniform7(0.70f32..=1.30),
            ix_strat,
            iy_strat,
        ),
    )
        .prop_map(
            |(
                (width, shape_kind, outline_order, raw_up_peak, raw_lo_peak, h_u_mix, h_l_mix),
                (up_x_jit, lo_x_jit, up_y_jit, lo_y_jit, ix_frac, iy_frac),
            )| {
                // Five eye shapes: wide open (0), normal (1), squinting (2),
                // strongly slanted/asymmetric (3), and uneven/bumpy (4).
                let (up_h, lo_h, up_peak_u, lo_peak_u) = match shape_kind {
                    0 => (
                        0.18 + 0.17 * h_u_mix,
                        0.12 + 0.16 * h_l_mix,
                        raw_up_peak,
                        raw_lo_peak,
                    ),
                    1 => (
                        0.10 + 0.12 * h_u_mix,
                        0.06 + 0.10 * h_l_mix,
                        raw_up_peak,
                        raw_lo_peak,
                    ),
                    2 => (
                        0.048 + 0.037 * h_u_mix,
                        0.018 + 0.037 * h_l_mix,
                        raw_up_peak,
                        raw_lo_peak,
                    ),
                    3 => {
                        let left_up = raw_up_peak < 0.5;
                        let p_u = if left_up {
                            0.14 + 0.10 * h_u_mix
                        } else {
                            0.76 + 0.10 * h_u_mix
                        };
                        let p_l = if left_up {
                            0.74 + 0.12 * h_l_mix
                        } else {
                            0.14 + 0.12 * h_l_mix
                        };
                        (0.14 + 0.18 * h_u_mix, 0.08 + 0.16 * h_l_mix, p_u, p_l)
                    }
                    _ => (
                        0.07 + 0.25 * h_u_mix,
                        0.03 + 0.22 * h_l_mix,
                        raw_up_peak,
                        raw_lo_peak,
                    ),
                };

                let skew_arch = |u: f32, peak_u: f32| -> f32 {
                    let s = if u <= peak_u {
                        u / peak_u.max(0.05)
                    } else {
                        (1.0 - u) / (1.0 - peak_u).max(0.05)
                    };
                    (s * std::f32::consts::FRAC_PI_2).sin().powf(0.85)
                };

                let mut upper = [[0.0f32; 2]; 9];
                let mut lower = [[0.0f32; 2]; 9];
                upper[0] = [-0.5 * width, 0.0];
                upper[8] = [0.5 * width, 0.0];
                lower[0] = [-0.5 * width, 0.0];
                lower[8] = [0.5 * width, 0.0];

                let step = 1.0f32 / 8.0;
                for k in 1..8 {
                    let base_u = (k as f32) * step;
                    let u_up = (base_u + up_x_jit[k - 1] * step).clamp(0.03, 0.97);
                    let u_lo = (base_u + lo_x_jit[k - 1] * step).clamp(0.03, 0.97);
                    let y_up = -up_h * skew_arch(u_up, up_peak_u) * up_y_jit[k - 1] * width;
                    let y_lo = lo_h * skew_arch(u_lo, lo_peak_u) * lo_y_jit[k - 1] * width;
                    upper[k] = [(u_up - 0.5) * width, y_up.min(-0.004 * width)];
                    lower[k] = [(u_lo - 0.5) * width, y_lo.max(0.004 * width)];
                }

                upper[1..8].sort_by(|a, b| a[0].total_cmp(&b[0]));
                lower[1..8].sort_by(|a, b| a[0].total_cmp(&b[0]));
                for k in 1..8 {
                    let min_x = upper[k - 1][0] + 0.01 * width;
                    if upper[k][0] < min_x {
                        upper[k][0] = min_x;
                    }
                    let min_xl = lower[k - 1][0] + 0.01 * width;
                    if lower[k][0] < min_xl {
                        lower[k][0] = min_xl;
                    }
                }

                Ec26Case {
                    width,
                    shape_kind,
                    outline_order,
                    upper,
                    lower,
                    ix_frac,
                    iy_frac,
                }
            },
        )
}

#[test]
fn ec_26_slanted_upper_lid_column_example() {
    // Shrunk slanted-lid example verifying the two-layer EC-26 contract across clear interior,
    // both 0.03 w lid strips, skin beyond both lids, and zero iris offset.
    let w = 0.5f32;
    let wf = f64::from(w);
    // 32 ULPs of f32 at eye-width scale w (~3.8e-6 * w) to absorb lid interpolation and blend rounding.
    let tol = 32.0 * f32::EPSILON * w;
    let s_tol = 32.0 * f32::EPSILON;
    let upper = [
        [-0.25, 0.0],
        [-0.1875, -0.046_924_84],
        [-0.125, -0.063],
        [-0.0625, -0.061_170_604],
        [0.0, -0.055_749_58],
        [0.0625, -0.046_924_84],
        [0.125, -0.034_951_437],
        [0.1875, -0.019_970_426],
        [0.25, 0.0],
    ];
    let lower = [
        [-0.25, 0.0],
        [-0.1875, 0.031_283_226],
        [-0.125, 0.042],
        [-0.0625, 0.040_780_4],
        [0.0, 0.037_166_387],
        [0.0625, 0.031_283_226],
        [0.125, 0.023_300_957],
        [0.1875, 0.013_313_617],
        [0.25, 0.0],
    ];
    let lids = Lids::new(ec26_build_outline(&upper, &lower, 0));
    let iris = [-0.125f32, 0.0f32];
    let px = 0.121_85f32;
    let u_p = ec26_eval_lid(&upper, f64::from(px));
    let l_p = ec26_eval_lid(&lower, f64::from(px));

    // At p.y = -0.021404967, q.y - U(p.x) = 0.0283 w (inside the upper 0.03 w strip):
    // eye layer still has x = i.x (colours are mixed, never offsets), skin layer stays at
    // p.y + k = U(p.x) because |i.x| = 0.25 w >= 0.03 w, and 0 < s < 1.
    let p_up_strip = [px, -0.021_404_967f32];
    let lay_up = lids.layers(p_up_strip, iris, w);
    assert!(lay_up.share > 0.0 && lay_up.share < 1.0);
    assert!(lay_up.skin[0].abs() <= tol);
    assert!((lay_up.eye[0] - iris[0]).abs() <= tol);
    let skin_y_up = f64::from(p_up_strip[1]) + f64::from(lay_up.skin[1]);
    assert!(
        (skin_y_up - u_p).abs() <= f64::from(tol),
        "EC-26 upper strip skin y={skin_y_up} != U(p.x)={u_p}"
    );

    // Lower 0.03 w strip in the same column: skin layer snaps to L(p.x) + 0.03 w for |i.x| >= 0.03 w.
    let p_lo_strip = [px, (l_p + 0.015 * wf) as f32];
    let lay_lo = lids.layers(p_lo_strip, iris, w);
    assert!(lay_lo.share > 0.0 && lay_lo.share < 1.0);
    assert!(lay_lo.skin[0].abs() <= tol);
    assert!((lay_lo.eye[0] - iris[0]).abs() <= tol);
    let skin_y_lo = f64::from(p_lo_strip[1]) + f64::from(lay_lo.skin[1]);
    assert!(
        (skin_y_lo - (l_p + 0.03 * wf)).abs() <= f64::from(tol),
        "EC-26 lower strip skin y={skin_y_lo} != L(p.x)+0.03w={}",
        l_p + 0.03 * wf
    );

    // Clear part in the same column: s = 1, k = y, x = i.x, skin[0] = 0.
    let p_clear = [px, (u_p + 0.031 * wf) as f32];
    let lay_cl = lids.layers(p_clear, iris, w);
    assert!((lay_cl.share - 1.0).abs() <= s_tol);
    assert!(lay_cl.skin[0].abs() <= tol);
    assert!((lay_cl.skin[1] - lay_cl.eye[1]).abs() <= tol);
    assert!((lay_cl.eye[0] - iris[0]).abs() <= tol);

    // Skin above U(p.x) and below L(p.x) + 0.03 w: s = 0, skin[0] = 0, k = y.
    let lay_abv = lids.layers([px, (u_p - 0.002 * wf) as f32], iris, w);
    assert!(lay_abv.share.abs() <= s_tol);
    assert!(lay_abv.skin[0].abs() <= tol);
    assert!((lay_abv.skin[1] - lay_abv.eye[1]).abs() <= tol);

    let lay_blw = lids.layers([px, (l_p + 0.035 * wf) as f32], iris, w);
    assert!(lay_blw.share.abs() <= s_tol);
    assert!(lay_blw.skin[0].abs() <= tol);
    assert!((lay_blw.skin[1] - lay_blw.eye[1]).abs() <= tol);

    // Zero iris offset moves nothing: x = y = k = 0.
    let lay_zero = lids.layers(p_up_strip, [0.0, 0.0], w);
    assert!(lay_zero.eye[0].abs() <= tol && lay_zero.eye[1].abs() <= tol);
    assert!(lay_zero.skin[0].abs() <= tol && lay_zero.skin[1].abs() <= tol);
}

#[test]
fn ec_26_the_iris_keeps_its_shape() {
    use proptest::test_runner::{Config, TestRunner};
    use std::sync::atomic::{AtomicUsize, Ordering};

    assert!(
        SKIN_REACH.is_finite() && SKIN_REACH > 0.0,
        "EC-26/EC-20: SKIN_REACH must be finite and positive, got {SKIN_REACH}"
    );

    let zone_clear_iy0 = AtomicUsize::new(0);
    let zone_clear_iy_nz = AtomicUsize::new(0);
    let zone_clear_squint = AtomicUsize::new(0);
    let zone_clear_slanted = AtomicUsize::new(0);
    let zone_clear_max_ix = AtomicUsize::new(0);
    let zone_upper_strip_small_ix = AtomicUsize::new(0);
    let zone_upper_strip_large_ix = AtomicUsize::new(0);
    let zone_lower_strip_small_ix = AtomicUsize::new(0);
    let zone_lower_strip_large_ix = AtomicUsize::new(0);
    let zone_skin_above = AtomicUsize::new(0);
    let zone_skin_below = AtomicUsize::new(0);
    let zone_skin_corners = AtomicUsize::new(0);
    let zone_zero_iris = AtomicUsize::new(0);
    let zone_nonfold_pairs = AtomicUsize::new(0);
    let zone_nonfold_strip_pairs = AtomicUsize::new(0);
    let zone_nonfold_squint = AtomicUsize::new(0);
    let zone_nonfold_slanted = AtomicUsize::new(0);
    let zone_nonfold_max_ix = AtomicUsize::new(0);
    let zone_order_checks = AtomicUsize::new(0);

    let mut runner = TestRunner::new(Config {
        rng_seed: RngSeed::Fixed(EC26_SEED),
        cases: 320,
        failure_persistence: None,
        ..Config::default()
    });

    runner
        .run(&ec26_case_strategy(), |case| {
            let w = case.width;
            let wf = f64::from(w);
            let ix = case.ix_frac * w;
            let iy = case.iy_frac * w;
            let iris = [ix, iy];
            let iris_horiz = [ix, 0.0f32];
            let is_squint = case.shape_kind == 2;
            let is_slanted = case.shape_kind == 3;
            let is_max_ix = case.ix_frac.abs() >= 0.249;
            let large_ix = f64::from(ix.abs()) >= 0.03 * wf;

            // 32 ULPs of f32 at eye-width scale w (~3.8e-6 * w) to absorb lid interpolation and blend rounding.
            let tol = 32.0 * f32::EPSILON * w;
            let tol_f64 = f64::from(tol);
            let s_tol = 32.0 * f32::EPSILON;
            let boundary_eps = 1e-4 * wf;

            let outline = ec26_build_outline(&case.upper, &case.lower, case.outline_order);
            let alt_outline =
                ec26_build_outline(&case.upper, &case.lower, (case.outline_order + 1) % 4);
            let lids = Lids::new(outline);
            let lids_alt = Lids::new(alt_outline);

            let (p_min_x, p_max_x) = ec26_corner_safe_x_bounds(f64::from(ix), wf);
            let x_lo = p_min_x + boundary_eps;
            let x_hi = p_max_x - boundary_eps;
            prop_assert!(
                x_hi > x_lo,
                "EC-26 generator produced empty corner-safe x interval [{x_lo}, {x_hi}] for ix={ix}, w={w}"
            );

            // Helper checks that hold at every single point p.
            let check_common = |p: [f32; 2], lay: &Layers| -> Result<(), TestCaseError> {
                prop_assert!(
                    lay.skin[0].is_finite()
                        && lay.skin[1].is_finite()
                        && lay.eye[0].is_finite()
                        && lay.eye[1].is_finite()
                        && lay.share.is_finite(),
                    "EC-26: non-finite Layers {:?} at p={:?}, iris={:?}, w={w}",
                    lay,
                    p,
                    iris
                );
                prop_assert!(
                    (0.0..=1.0).contains(&lay.share),
                    "EC-26: share {} outside [0, 1] at p={:?}, iris={:?}, w={w}",
                    lay.share,
                    p,
                    iris
                );
                prop_assert!(
                    lay.skin[0].abs() <= tol,
                    "EC-26: skin layer moved sideways: skin[0]={} (tol={}) at p={:?}, iris={:?}, w={w}",
                    lay.skin[0],
                    tol,
                    p,
                    iris
                );
                let px_f = f64::from(p[0]);
                if px_f >= x_lo && px_f <= x_hi {
                    prop_assert!(
                        (lay.eye[0] - ix).abs() <= tol,
                        "EC-26: eye.x != i.x inside corner bounds: got x={} expected ix={} (diff={} > tol={}) at p={:?}, iris={:?}, w={}, order={}, shape={}",
                        lay.eye[0],
                        ix,
                        (lay.eye[0] - ix).abs(),
                        tol,
                        p,
                        iris,
                        w,
                        case.outline_order,
                        case.shape_kind
                    );
                }
                Ok(())
            };

            // 1. Clear interior (s = 1, k = y, x = i.x) + upper & lower 0.03 w strips (0 <= s <= 1,
            //    k clamped between lid edge and q.y, and exact lid edge when |i.x| >= 0.03 w, x = i.x).
            let mut case_clear_hits = 0usize;
            let mut case_up_strip_hits = 0usize;
            let mut case_lo_strip_hits = 0usize;

            for xi in 0..=8usize {
                let frac_x = (xi as f64) / 8.0;
                let px = x_lo + frac_x * (x_hi - x_lo);
                let u_p = ec26_eval_lid(&case.upper, px);
                let l_p = ec26_eval_lid(&case.lower, px);

                // (a) Clear opening: U(p.x) + 0.03 w <= q.y <= L(p.x).
                let y_lo_q = u_p + 0.03 * wf + boundary_eps;
                let y_hi_q = l_p - boundary_eps;
                if y_hi_q > y_lo_q {
                    for yi in 0..=3usize {
                        let qy_goal = y_lo_q + ((yi as f64) / 3.0) * (y_hi_q - y_lo_q);
                        let py_bisect = ec26_find_py_for_qy(&lids, px as f32, qy_goal, iris, w);
                        {
let p = [px as f32, py_bisect];
                            let lay = lids.layers(p, iris, w);
                            check_common(p, &lay)?;
                            let qy = f64::from(p[1]) + f64::from(lay.eye[1]);
                            if qy >= u_p + 0.03 * wf + boundary_eps && qy <= l_p - boundary_eps {
                                prop_assert!(
                                    (lay.share - 1.0).abs() <= s_tol,
                                    "EC-26 clear opening share != 1: s={} at p={:?}, qy={}, U={}, L={}, iris={:?}, w={}",
                                    lay.share,
                                    p,
                                    qy,
                                    u_p,
                                    l_p,
                                    iris,
                                    w
                                );
                                prop_assert!(
                                    (lay.skin[1] - lay.eye[1]).abs() <= tol,
                                    "EC-26 clear opening (s=1) k != y: k={}, y={} at p={:?}, iris={:?}, w={}",
                                    lay.skin[1],
                                    lay.eye[1],
                                    p,
                                    iris,
                                    w
                                );
                                case_clear_hits += 1;
                                if iy == 0.0 {
                                    zone_clear_iy0.fetch_add(1, Ordering::Relaxed);
                                } else {
                                    zone_clear_iy_nz.fetch_add(1, Ordering::Relaxed);
                                }
                                if is_squint {
                                    zone_clear_squint.fetch_add(1, Ordering::Relaxed);
                                }
                                if is_slanted {
                                    zone_clear_slanted.fetch_add(1, Ordering::Relaxed);
                                }
                                if is_max_ix {
                                    zone_clear_max_ix.fetch_add(1, Ordering::Relaxed);
                                }

                                let lay_alt = lids_alt.layers(p, iris, w);
                                prop_assert!(
                                    (lay.skin[0] - lay_alt.skin[0]).abs() <= tol
                                        && (lay.skin[1] - lay_alt.skin[1]).abs() <= tol
                                        && (lay.eye[0] - lay_alt.eye[0]).abs() <= tol
                                        && (lay.eye[1] - lay_alt.eye[1]).abs() <= tol
                                        && (lay.share - lay_alt.share).abs() <= s_tol,
                                    "EC-26 outline order mismatch: {:?} vs {:?} at p={:?}, iris={:?}, w={}",
                                    lay,
                                    lay_alt,
                                    p,
                                    iris,
                                    w
                                );
                                zone_order_checks.fetch_add(1, Ordering::Relaxed);
                            }
                        }
                    }
                }

                // (b) Upper 0.03 w strip: U(p.x) < q.y < U(p.x) + 0.03 w.
                for frac in [0.15f64, 0.50, 0.85] {
                    let qy_goal = u_p + frac * 0.03 * wf;
                    let py_bisect = ec26_find_py_for_qy(&lids, px as f32, qy_goal, iris, w);
                    {
let p = [px as f32, py_bisect];
                        let lay = lids.layers(p, iris, w);
                        check_common(p, &lay)?;
                        let qy = f64::from(p[1]) + f64::from(lay.eye[1]);
                        if qy > u_p + boundary_eps && qy < u_p + 0.03 * wf - boundary_eps {
                            let skin_y = f64::from(p[1]) + f64::from(lay.skin[1]);
                            prop_assert!(
                                skin_y >= u_p - tol_f64 && skin_y <= qy + tol_f64,
                                "EC-26 upper strip p.y+k={} not in [U={}, q.y={}] at p={:?}, iris={:?}, w={}",
                                skin_y,
                                u_p,
                                qy,
                                p,
                                iris,
                                w
                            );
                            if large_ix {
                                prop_assert!(
                                    (skin_y - u_p).abs() <= tol_f64,
                                    "EC-26 upper strip (|ix|>=0.03w) p.y+k={} != U={} (diff={} > tol={}) at p={:?}, iris={:?}, w={}",
                                    skin_y,
                                    u_p,
                                    (skin_y - u_p).abs(),
                                    tol_f64,
                                    p,
                                    iris,
                                    w
                                );
                                zone_upper_strip_large_ix.fetch_add(1, Ordering::Relaxed);
                            } else {
                                zone_upper_strip_small_ix.fetch_add(1, Ordering::Relaxed);
                            }
                            case_up_strip_hits += 1;
                        }
                    }
                }

                // (c) Lower 0.03 w strip: L(p.x) < q.y < L(p.x) + 0.03 w.
                for frac in [0.15f64, 0.50, 0.85] {
                    let qy_goal = l_p + frac * 0.03 * wf;
                    let py_bisect = ec26_find_py_for_qy(&lids, px as f32, qy_goal, iris, w);
                    {
let p = [px as f32, py_bisect];
                        let lay = lids.layers(p, iris, w);
                        check_common(p, &lay)?;
                        let qy = f64::from(p[1]) + f64::from(lay.eye[1]);
                        let lo_edge = l_p + 0.03 * wf;
                        if qy > l_p + boundary_eps && qy < lo_edge - boundary_eps {
                            let skin_y = f64::from(p[1]) + f64::from(lay.skin[1]);
                            prop_assert!(
                                skin_y >= qy - tol_f64 && skin_y <= lo_edge + tol_f64,
                                "EC-26 lower strip p.y+k={} not in [q.y={}, L+0.03w={}] at p={:?}, iris={:?}, w={}",
                                skin_y,
                                qy,
                                lo_edge,
                                p,
                                iris,
                                w
                            );
                            if large_ix {
                                prop_assert!(
                                    (skin_y - lo_edge).abs() <= tol_f64,
                                    "EC-26 lower strip (|ix|>=0.03w) p.y+k={} != L+0.03w={} (diff={} > tol={}) at p={:?}, iris={:?}, w={}",
                                    skin_y,
                                    lo_edge,
                                    (skin_y - lo_edge).abs(),
                                    tol_f64,
                                    p,
                                    iris,
                                    w
                                );
                                zone_lower_strip_large_ix.fetch_add(1, Ordering::Relaxed);
                            } else {
                                zone_lower_strip_small_ix.fetch_add(1, Ordering::Relaxed);
                            }
                            case_lo_strip_hits += 1;
                        }
                    }
                }
            }
            prop_assert!(
                case_clear_hits >= 1 && case_up_strip_hits >= 1 && case_lo_strip_hits >= 1,
                "EC-26: missing interior/strip hits (clear={}, up_strip={}, lo_strip={}) for w={}, shape={}, ix_frac={}, iy_frac={}",
                case_clear_hits,
                case_up_strip_hits,
                case_lo_strip_hits,
                w,
                case.shape_kind,
                case.ix_frac,
                case.iy_frac
            );

            // 2. Skin beyond the lid lines: q.y <= U(p.x) or q.y >= L(p.x) + 0.03 w => s = 0,
            //    skin[0] = 0, k = y; beyond corners |p.x| > 0.5 w => skin[0] = 0, s = 0, k = y.
            let mut case_skin_above_hits = 0usize;
            let mut case_skin_below_hits = 0usize;
            let mut case_skin_corner_hits = 0usize;
            let skin_reach_f = f64::from(SKIN_REACH);

            for xi in 0..=8usize {
                let px = (-0.46 + 0.92 * (xi as f64) / 8.0) * wf;
                let u_p = ec26_eval_lid(&case.upper, px);
                let l_p = ec26_eval_lid(&case.lower, px);

                for above_off in [
                    0.005 * wf,
                    0.02 * wf,
                    0.06 * wf,
                    0.5 * skin_reach_f * wf,
                    (skin_reach_f + 0.08) * wf,
                ] {
                    for py_cand in [u_p - above_off, u_p - above_off - f64::from(iy)] {
                        let p = [px as f32, py_cand as f32];
                        let lay = lids.layers(p, iris, w);
                        check_common(p, &lay)?;
                        let qy = f64::from(p[1]) + f64::from(lay.eye[1]);
                        if qy <= u_p - boundary_eps {
                            prop_assert!(
                                lay.share.abs() <= s_tol,
                                "EC-26 skin above upper lid share != 0: s={} at p={:?}, qy={}, U={}, iris={:?}, w={}",
                                lay.share,
                                p,
                                qy,
                                u_p,
                                iris,
                                w
                            );
                            prop_assert!(
                                (lay.skin[1] - lay.eye[1]).abs() <= tol,
                                "EC-26 skin above upper lid (s=0) k != y: k={}, y={} at p={:?}, iris={:?}, w={}",
                                lay.skin[1],
                                lay.eye[1],
                                p,
                                iris,
                                w
                            );
                            case_skin_above_hits += 1;
                            zone_skin_above.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }

                for below_off in [
                    0.035 * wf,
                    0.06 * wf,
                    0.12 * wf,
                    0.5 * skin_reach_f * wf + 0.04 * wf,
                    (skin_reach_f + 0.08) * wf,
                ] {
                    for py_cand in [l_p + below_off, l_p + below_off - f64::from(iy)] {
                        let p = [px as f32, py_cand as f32];
                        let lay = lids.layers(p, iris, w);
                        check_common(p, &lay)?;
                        let qy = f64::from(p[1]) + f64::from(lay.eye[1]);
                        if qy >= l_p + 0.03 * wf + boundary_eps {
                            prop_assert!(
                                lay.share.abs() <= s_tol,
                                "EC-26 skin below lower lid share != 0: s={} at p={:?}, qy={}, L={}, iris={:?}, w={}",
                                lay.share,
                                p,
                                qy,
                                l_p,
                                iris,
                                w
                            );
                            prop_assert!(
                                (lay.skin[1] - lay.eye[1]).abs() <= tol,
                                "EC-26 skin below lower lid (s=0) k != y: k={}, y={} at p={:?}, iris={:?}, w={}",
                                lay.skin[1],
                                lay.eye[1],
                                p,
                                iris,
                                w
                            );
                            case_skin_below_hits += 1;
                            zone_skin_below.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }
            }

            for side_x in [-0.52 * wf, -0.60 * wf, -0.80 * wf, 0.52 * wf, 0.60 * wf, 0.80 * wf] {
                for py in [-0.10 * wf, 0.0, 0.10 * wf] {
                    let p = [side_x as f32, py as f32];
                    let lay = lids.layers(p, iris, w);
                    check_common(p, &lay)?;
                    prop_assert!(
                        lay.share.abs() <= s_tol,
                        "EC-26 beyond-corner share != 0: s={} at p={:?}, iris={:?}, w={}",
                        lay.share,
                        p,
                        iris,
                        w
                    );
                    prop_assert!(
                        (lay.skin[1] - lay.eye[1]).abs() <= tol,
                        "EC-26 beyond-corner (s=0) k != y: k={}, y={} at p={:?}, iris={:?}, w={}",
                        lay.skin[1],
                        lay.eye[1],
                        p,
                        iris,
                        w
                    );
                    case_skin_corner_hits += 1;
                    zone_skin_corners.fetch_add(1, Ordering::Relaxed);
                }
            }

            prop_assert!(
                case_skin_above_hits >= 5 && case_skin_below_hits >= 5 && case_skin_corner_hits >= 6,
                "EC-26: too few skin points checked (above={}, below={}, corners={})",
                case_skin_above_hits,
                case_skin_below_hits,
                case_skin_corner_hits
            );

            // 3. Zero iris offset: i = [0, 0] moves nothing (x = y = k = 0) across interior,
            //    both strips, skin above/below, and beyond corners.
            let u0 = ec26_eval_lid(&case.upper, 0.0);
            let l0 = ec26_eval_lid(&case.lower, 0.0);
            for p_zero in [
                [0.0, (0.5 * (u0 + l0)) as f32],
                [0.0, (u0 + 0.015 * wf) as f32],
                [0.0, (l0 + 0.015 * wf) as f32],
                [0.0, (u0 - 0.05 * wf) as f32],
                [0.0, (l0 + 0.08 * wf) as f32],
                [(-0.35 * wf) as f32, 0.0],
                [(0.35 * wf) as f32, 0.0],
                [(0.60 * wf) as f32, 0.0],
            ] {
                let lay0 = lids.layers(p_zero, [0.0, 0.0], w);
                prop_assert!(
                    lay0.eye[0].abs() <= tol
                        && lay0.eye[1].abs() <= tol
                        && lay0.skin[0].abs() <= tol
                        && lay0.skin[1].abs() <= tol,
                    "EC-26 i=[0,0] moved point p={:?}: got {:?} (tol={})",
                    p_zero,
                    lay0,
                    tol
                );
                zone_zero_iris.fetch_add(1, Ordering::Relaxed);
            }

            // 4. Nothing folds: along any row with i.y = 0 and |i.x| <= 0.25 w, for p between
            //    the two corners (-0.5 w < p.x < 0.5 w), p further right means q further right,
            //    the strips included, so neither corner shows twice.
            let min_u = case
                .upper
                .iter()
                .map(|pt| f64::from(pt[1]))
                .fold(f64::INFINITY, f64::min);
            let max_l = case
                .lower
                .iter()
                .map(|pt| f64::from(pt[1]))
                .fold(f64::NEG_INFINITY, f64::max);

            let mut row_xs: Vec<f64> = Vec::with_capacity(260);
            for k in 1..80usize {
                row_xs.push((-0.5 + 0.0025 * (k as f64)) * wf);
            }
            for k in 0..=60usize {
                row_xs.push((-0.30 + 0.60 * (k as f64) / 60.0) * wf);
            }
            for k in 1..80usize {
                row_xs.push((0.30 + 0.0025 * (k as f64)) * wf);
            }
            row_xs.sort_by(f64::total_cmp);
            row_xs.dedup_by(|a, b| (*a - *b).abs() < 1e-6 * wf);

            let mut case_nonfold_pairs = 0usize;
            for ri in 0..=8usize {
                let row_y = if ri == 4 {
                    0.0
                } else {
                    let frac = (ri as f64 + 0.5) / 9.0;
                    min_u + frac * ((max_l + 0.03 * wf) - min_u)
                };
                let mut prev: Option<(f32, f32, bool)> = None;
                for &x in &row_xs {
                    let px = x as f32;
                    let lay = lids.layers([px, row_y as f32], iris_horiz, w);
                    prop_assert!(
                        lay.eye[0].is_finite() && lay.eye[1].is_finite(),
                        "EC-26 non-fold: non-finite eye offset {:?} at p=[{}, {}]",
                        lay.eye,
                        px,
                        row_y
                    );
                    let qx = px + lay.eye[0];
                    let qy = row_y + f64::from(lay.eye[1]);
                    let u_x = ec26_eval_lid(&case.upper, x);
                    let l_x = ec26_eval_lid(&case.lower, x);
                    let in_strip = (qy > u_x && qy < u_x + 0.03 * wf)
                        || (qy > l_x && qy < l_x + 0.03 * wf);

                    if let Some((prev_px, prev_qx, prev_strip)) = prev {
                        prop_assert!(
                            qx > prev_qx,
                            "EC-26 sideways fold on row y={}: p1.x={} -> q1.x={}, p2.x={} -> q2.x={} (q2.x <= q1.x), iris={:?}, w={}, order={}, shape={}",
                            row_y,
                            prev_px,
                            prev_qx,
                            px,
                            qx,
                            iris_horiz,
                            w,
                            case.outline_order,
                            case.shape_kind
                        );
                        case_nonfold_pairs += 1;
                        zone_nonfold_pairs.fetch_add(1, Ordering::Relaxed);
                        if in_strip || prev_strip {
                            zone_nonfold_strip_pairs.fetch_add(1, Ordering::Relaxed);
                        }
                        if is_squint {
                            zone_nonfold_squint.fetch_add(1, Ordering::Relaxed);
                        }
                        if is_slanted {
                            zone_nonfold_slanted.fetch_add(1, Ordering::Relaxed);
                        }
                        if is_max_ix {
                            zone_nonfold_max_ix.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    prev = Some((px, qx, in_strip));
                }
            }
            prop_assert!(
                case_nonfold_pairs >= 100,
                "EC-26: too few row pairs checked ({case_nonfold_pairs}) for w={w}, shape={}",
                case.shape_kind
            );

            Ok(())
        })
        .unwrap_or_else(|e| panic!("EC-26 property failed: {e}"));

    let c_cl0 = zone_clear_iy0.load(Ordering::Relaxed);
    let c_clnz = zone_clear_iy_nz.load(Ordering::Relaxed);
    let c_cl_sq = zone_clear_squint.load(Ordering::Relaxed);
    let c_cl_sl = zone_clear_slanted.load(Ordering::Relaxed);
    let c_cl_mx = zone_clear_max_ix.load(Ordering::Relaxed);
    let c_us_sm = zone_upper_strip_small_ix.load(Ordering::Relaxed);
    let c_us_lg = zone_upper_strip_large_ix.load(Ordering::Relaxed);
    let c_ls_sm = zone_lower_strip_small_ix.load(Ordering::Relaxed);
    let c_ls_lg = zone_lower_strip_large_ix.load(Ordering::Relaxed);
    let c_abv = zone_skin_above.load(Ordering::Relaxed);
    let c_blw = zone_skin_below.load(Ordering::Relaxed);
    let c_crn = zone_skin_corners.load(Ordering::Relaxed);
    let c_z0 = zone_zero_iris.load(Ordering::Relaxed);
    let c_nf = zone_nonfold_pairs.load(Ordering::Relaxed);
    let c_nf_st = zone_nonfold_strip_pairs.load(Ordering::Relaxed);
    let c_nf_sq = zone_nonfold_squint.load(Ordering::Relaxed);
    let c_nf_sl = zone_nonfold_slanted.load(Ordering::Relaxed);
    let c_nf_mx = zone_nonfold_max_ix.load(Ordering::Relaxed);
    let c_ord = zone_order_checks.load(Ordering::Relaxed);

    eprintln!(
        "[EC-26 zone counts] clear(iy=0)={c_cl0}, clear(iy!=0)={c_clnz}, clear(squint)={c_cl_sq}, clear(slanted)={c_cl_sl}, clear(|ix|=0.25w)={c_cl_mx}, upper_strip(|ix|<0.03w)={c_us_sm}, upper_strip(|ix|>=0.03w)={c_us_lg}, lower_strip(|ix|<0.03w)={c_ls_sm}, lower_strip(|ix|>=0.03w)={c_ls_lg}, skin_above={c_abv}, skin_below={c_blw}, skin_corners={c_crn}, zero_iris={c_z0}, nonfold_pairs={c_nf} (strips={c_nf_st}, squint={c_nf_sq}, slanted={c_nf_sl}, |ix|=0.25w={c_nf_mx}), order_invariance={c_ord}"
    );
    assert!(c_cl0 >= 1500, "EC-26: too few clear(iy=0) points: {c_cl0}");
    assert!(
        c_clnz >= 1500,
        "EC-26: too few clear(iy!=0) points: {c_clnz}"
    );
    assert!(
        c_cl_sq >= 500,
        "EC-26: too few squinting clear points: {c_cl_sq}"
    );
    assert!(
        c_cl_sl >= 500,
        "EC-26: too few slanted-lid clear points: {c_cl_sl}"
    );
    assert!(
        c_cl_mx >= 1000,
        "EC-26: too few |ix|=0.25w clear points: {c_cl_mx}"
    );
    assert!(
        c_us_sm >= 500,
        "EC-26: too few upper-strip(|ix|<0.03w) points: {c_us_sm}"
    );
    assert!(
        c_us_lg >= 2000,
        "EC-26: too few upper-strip(|ix|>=0.03w) points: {c_us_lg}"
    );
    assert!(
        c_ls_sm >= 500,
        "EC-26: too few lower-strip(|ix|<0.03w) points: {c_ls_sm}"
    );
    assert!(
        c_ls_lg >= 2000,
        "EC-26: too few lower-strip(|ix|>=0.03w) points: {c_ls_lg}"
    );
    assert!(c_abv >= 8000, "EC-26: too few skin_above points: {c_abv}");
    assert!(c_blw >= 8000, "EC-26: too few skin_below points: {c_blw}");
    assert!(c_crn >= 5000, "EC-26: too few skin_corners points: {c_crn}");
    assert!(c_z0 >= 2000, "EC-26: too few i=[0,0] points: {c_z0}");
    assert!(c_nf >= 100000, "EC-26: too few nonfold_pairs: {c_nf}");
    assert!(
        c_nf_st >= 10000,
        "EC-26: too few strip nonfold_pairs: {c_nf_st}"
    );
    assert!(
        c_nf_sq >= 15000,
        "EC-26: too few squinting nonfold_pairs: {c_nf_sq}"
    );
    assert!(
        c_nf_sl >= 15000,
        "EC-26: too few slanted nonfold_pairs: {c_nf_sl}"
    );
    assert!(
        c_nf_mx >= 25000,
        "EC-26: too few |ix|=0.25w nonfold_pairs: {c_nf_mx}"
    );
    assert!(
        c_ord >= 3000,
        "EC-26: too few outline-order invariance checks: {c_ord}"
    );
}
