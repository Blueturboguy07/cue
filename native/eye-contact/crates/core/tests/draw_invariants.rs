//! Property tests for the drawing model rules of docs/INVARIANTS.md (EC-27 to EC-33, EC-35).
//! Written from the rule text and the public contract. Expected values are computed here.
//! Round 1: the gate memory of EC-30, EC-34 and EC-36 are not covered yet.

use cue_eye_core::*;
use proptest::prelude::*;
use proptest::test_runner::RngSeed;

mod draw_support;
use draw_support::*;

const SEED: u64 = 0xc0e_d2a7_2027;

fn config(cases: u32) -> ProptestConfig {
    ProptestConfig {
        cases,
        rng_seed: RngSeed::Fixed(SEED),
        failure_persistence: None,
        ..ProptestConfig::default()
    }
}

fn coord() -> impl Strategy<Value = f32> {
    -300.0f32..900.0
}

/// Corner distances from far below the 1e-3 limit to very large.
fn distance() -> impl Strategy<Value = f64> {
    prop_oneof![
        1 => Just(0.0),
        1 => 1e-5..9e-4,
        1 => 1.2e-3..1.0,
        4 => 4.0..200.0f64,
        1 => 500.0..3000.0f64,
    ]
}

fn close(a: f32, b: f64, tol: f64) -> bool {
    (f64::from(a) - b).abs() <= tol
}

proptest! {
    #![proptest_config(config(400))]

    #[test]
    fn ec_27_crop_frame_and_inverse(
        ix in coord(), iy in coord(), d in distance(), turn in -3.15f64..3.15, mirrored: bool,
        u in -50.0f32..250.0, v in -50.0f32..150.0,
    ) {
        let inner = [ix, iy];
        let outer = [(f64::from(ix) + d * turn.cos()) as f32, (f64::from(iy) + d * turn.sin()) as f32];
        let got = DrawCrop::new(inner, outer, mirrored).expect("finite corners");
        let real = (f64::from(outer[0]) - f64::from(ix)).hypot(f64::from(outer[1]) - f64::from(iy));
        // The limit itself is not decided by f32 and f64 alike, so stay clear of it here.
        prop_assume!((real - 1e-3).abs() > 1e-4);
        let want = Frame::new(inner, outer, mirrored);
        // Direction noise of a corner difference rounded in f32.
        let noise = 2e-6 + if real >= 1e-3 { 2e-4 / real } else { 0.0 };
        prop_assume!(noise < 0.01);
        // y.y near 0 (a vertical eye) does not choose a sign reliably.
        prop_assume!(want.y[1].abs() > 4.0 * noise || d == 0.0);
        for a in 0..2 {
            prop_assert!(close(got.x_axis[a], want.x[a], noise), "x {:?} {:?}", got.x_axis, want.x);
            prop_assert!(close(got.y_axis[a], want.y[a], noise), "y {:?} {:?}", got.y_axis, want.y);
            prop_assert!(close(got.center[a], want.c[a], 2e-3 + 0.05 * real * noise), "c {:?} {:?}", got.center, want.c);
        }
        prop_assert!(close(got.scale, want.s, 1e-6 * want.s + 2e-6), "s {} {}", got.scale, want.s);
        let dot = got.x_axis[0] * got.y_axis[0] + got.x_axis[1] * got.y_axis[1];
        prop_assert!(dot.abs() < 1e-5);
        prop_assert!((got.x_axis[0].hypot(got.x_axis[1]) - 1.0).abs() < 1e-5);
        prop_assert!((got.y_axis[0].hypot(got.y_axis[1]) - 1.0).abs() < 1e-5);
        prop_assert!(got.y_axis[1] >= 0.0);

        let p = got.to_picture([u, v]);
        let expect = got_frame(&got).to_picture([f64::from(u), f64::from(v)]);
        for a in 0..2 {
            prop_assert!(close(p[a], expect[a], 1e-2), "to_picture {p:?} {expect:?}");
        }
        let back = got.to_crop(p);
        // Rounding in f32 picture points, seen in crop pixels.
        let slack = 1e-3 + 4e-4 / f64::from(got.scale);
        prop_assert!(close(back[0], f64::from(u), slack) && close(back[1], f64::from(v), slack), "{back:?} {u} {v}");
    }

    #[test]
    fn ec_27_mirroring_law(
        ix in coord(), iy in coord(), d in 2.0f32..300.0, turn in -3.15f32..3.15, mirrored: bool,
        px in coord(), py in coord(),
    ) {
        let inner = [ix, iy];
        let outer = [ix + d * turn.cos(), iy + d * turn.sin()];
        let m = |p: [f32; 2]| [-p[0], p[1]];
        prop_assume!(turn.cos().abs() > 1e-2);
        let a = DrawCrop::new(inner, outer, mirrored).unwrap().to_crop([px, py]);
        let b = DrawCrop::new(m(inner), m(outer), !mirrored).unwrap().to_crop(m([px, py]));
        let tol = 1e-2 + 2e-3 * 90.0 / d;
        prop_assert!((a[0] - b[0]).abs() < tol && (a[1] - b[1]).abs() < tol, "{a:?} {b:?}");
    }

    #[test]
    fn ec_27_corner_not_finite_gives_none(which in 0usize..4, kind in 0usize..3, mirrored: bool) {
        let mut v = [100.0f32, 100.0, 160.0, 104.0];
        v[which] = [f32::NAN, f32::INFINITY, f32::NEG_INFINITY][kind];
        prop_assert!(DrawCrop::new([v[0], v[1]], [v[2], v[3]], mirrored).is_none());
    }
}

#[test]
fn ec_27_a_corner_distance_at_the_limit_is_used() {
    // 1e-3 as f32 is a little above 0.001, so it is not "below 1e-3".
    let c = DrawCrop::new([0.0, 0.0], [1e-3, 0.0], false).unwrap();
    assert!((c.scale - 2.2 * 1e-3 / 192.0).abs() < 1e-9, "{}", c.scale);
}

#[test]
fn ec_27_near_vertical_and_tiny_eyes() {
    // Exactly vertical: y.y is 0, so no flip. Below 1e-3 the eye counts as 1 pixel wide and level.
    for (mirrored, y) in [(false, [-1.0f32, 0.0]), (true, [1.0, 0.0])] {
        let c = DrawCrop::new([10.0, 10.0], [10.0, 50.0], mirrored).unwrap();
        assert_eq!([c.x_axis, c.y_axis], [[0.0, 1.0], y]);
    }
    for mirrored in [false, true] {
        for off in [[0.0f32, 0.0], [0.0, 9e-4], [-9e-4, 0.0]] {
            let c = DrawCrop::new([0.0, 0.0], off, mirrored).unwrap();
            assert_eq!(c.x_axis, [1.0, 0.0]);
            assert_eq!(c.y_axis, [0.0, 1.0]);
            assert!((c.scale - 2.2 / 192.0).abs() < 1e-7);
            assert!((c.center[1] - (off[1] / 2.0 - 0.05)).abs() < 1e-6);
            assert!((c.center[0] - off[0] / 2.0).abs() < 1e-6);
        }
        let c = DrawCrop::new([0.0, 0.0], [-2e-3, 0.0], mirrored).unwrap();
        assert!((c.x_axis[0] + 1.0).abs() < 1e-6 && c.y_axis[1] > 0.99);
        assert!((c.scale - 2.2 * 2e-3 / 192.0).abs() < 1e-9);
    }
}

fn input_crop() -> impl Strategy<Value = (f32, f32, f32, f32, bool)> {
    // inner x, inner y, corner distance, turn, mirrored. Distances span both sides of scale 1.
    (
        -20.0f32..80.0,
        -20.0f32..60.0,
        prop_oneof![0.01f32..2.0, 5.0..80.0f32, 88.0..400.0f32],
        -3.15f32..3.15,
        any::<bool>(),
    )
}

fn check_input(rgba: &[u8], w: usize, h: usize, crop: &DrawCrop) -> Result<(), String> {
    let got = draw_input(rgba, w, h, crop).ok_or("none")?;
    if got.len() != 3 * AREA {
        return Err(format!("length {}", got.len()));
    }
    let f = got_frame(crop);
    for v in 0..96 {
        for u in 0..192 {
            let p = f.to_picture([u as f64, v as f64]);
            for k in 0..3 {
                let raw = sample_picture(rgba, w, h, k, p, f.s < 1.0).clamp(0.0, 255.0);
                let value = got[k * AREA + v * 192 + u];
                let level = (f64::from(value) * 255.0).round();
                let ok = (f64::from(value) - level / 255.0).abs() < 1e-6
                    && level >= (raw - 0.08).round()
                    && level <= (raw + 0.08).round();
                if !ok {
                    return Err(format!("k {k} u {u} v {v}: got {level}, expected {raw}"));
                }
            }
        }
    }
    Ok(())
}

proptest! {
    #![proptest_config(config(48))]

    #[test]
    fn ec_28_input_is_the_sampled_picture(
        (ix, iy, d, turn, mirrored) in input_crop(), w in 1usize..70, h in 1usize..50, seed: u64,
    ) {
        let rgba = picture(w, h, seed);
        let crop = DrawCrop::new([ix, iy], [ix + d * turn.cos(), iy + d * turn.sin()], mirrored).unwrap();
        let r = check_input(&rgba, w, h, &crop);
        prop_assert!(r.is_ok(), "{}", r.unwrap_err());
    }

    #[test]
    fn ec_28_wrong_sizes_give_none(w in 0usize..20, h in 0usize..20, delta in -5i64..6) {
        let need = (w * h * 4) as i64;
        let len = (need + delta).max(0) as usize;
        let crop = DrawCrop::new([2.0, 2.0], [12.0, 2.0], false).unwrap();
        let got = draw_input(&vec![7u8; len], w, h, &crop);
        prop_assert_eq!(got.is_some(), w > 0 && h > 0 && len == w * h * 4);
    }
}

#[test]
fn ec_28_absurd_sizes_give_none_without_panic() {
    let crop = DrawCrop::new([2.0, 2.0], [12.0, 2.0], false).unwrap();
    for (w, h) in [
        (usize::MAX, 1),
        (1, usize::MAX),
        (usize::MAX / 2, 4),
        (1 << 62, 1),
        (usize::MAX, 0),
    ] {
        assert!(draw_input(&[], w, h, &crop).is_none(), "{w} {h}");
        assert!(draw_input(&[0; 16], w, h, &crop).is_none(), "{w} {h}");
    }
}

#[test]
fn ec_28_cubic_below_scale_one_bilinear_from_one_and_ties_round_away() {
    // Columns of 0, 0, 2, 2: halfway between columns 1 and 2 both filters give exactly 1.
    // Columns of 0, 0, 1, 1: exactly 0.5, which rounds to 1 (away from zero), not to 0.
    // Columns of 0, 200, 200, 0 style steps tell the two filters apart.
    let make = |cols: &[u8]| -> Vec<u8> {
        let w = cols.len();
        (0..w * 4)
            .flat_map(|i| [cols[i % w], cols[i % w], cols[i % w], 255])
            .collect()
    };
    let at = |scale: f32| DrawCrop {
        center: [1.5, 1.5],
        x_axis: [1.0, 0.0],
        y_axis: [0.0, 1.0],
        scale,
    };
    let middle = |rgba: &[u8], crop: &DrawCrop| {
        (draw_input(rgba, 4, 4, crop).unwrap()[48 * 192 + 96] * 255.0).round() as u8
    };
    for scale in [1.0f32, 0.999_999, 1.000_001] {
        assert_eq!(middle(&make(&[0, 0, 1, 1]), &at(scale)), 1, "{scale}");
        assert_eq!(middle(&make(&[0, 0, 3, 3]), &at(scale)), 2, "{scale}");
        // Two steps of 100 on the outer columns: cubic weights -0.09375, bilinear 0.
        let bumpy = make(&[0, 100, 100, 0]);
        let cubic = (100.0f64 * 2.0 * 0.59375).round() as u8;
        assert_eq!(
            middle(&bumpy, &at(scale)),
            if scale < 1.0 { cubic } else { 100 },
            "{scale}"
        );
    }
}

#[test]
fn ec_28_bilinear_clamps_the_point_to_the_picture() {
    let rgba = picture(5, 4, 3);
    for center in [
        [-500.0f32, -500.0],
        [900.0, 900.0],
        [-500.0, 900.0],
        [2.25, -3.0],
    ] {
        let crop = DrawCrop {
            center,
            x_axis: [1.0, 0.0],
            y_axis: [0.0, 1.0],
            scale: 1.5,
        };
        check_input(&rgba, 5, 4, &crop).unwrap();
    }
}

const POINTS: [f32; 6] = [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, 0.0, -1.0, 1.0];

proptest! {
    #![proptest_config(config(600))]

    #[test]
    fn ec_29_lid_opening(
        c in proptest::array::uniform4(-500.0f32..1500.0),
        p in proptest::array::uniform12(-500.0f32..1500.0),
        shrink in prop_oneof![Just(1.0f32), Just(1e-6), Just(1e-3)],
    ) {
        let inner = [c[0] * shrink, c[1] * shrink];
        let outer = [c[2] * shrink, c[3] * shrink];
        let pairs: [[[f32; 2]; 2]; 3] = std::array::from_fn(|j| {
            std::array::from_fn(|s| [p[j * 4 + s * 2] * shrink, p[j * 4 + s * 2 + 1] * shrink])
        });
        let got = eye_aspect_ratio(inner, outer, pairs);
        let len = |a: [f32; 2], b: [f32; 2]| (f64::from(a[0]) - f64::from(b[0])).hypot(f64::from(a[1]) - f64::from(b[1]));
        let mean = pairs.iter().map(|q| len(q[0], q[1])).sum::<f64>() / 3.0;
        let want = mean / (len(inner, outer).max(1e-3) * (1.0 + 1e-5 * 2.2 / 192.0));
        prop_assert!(close(got, want, 1e-5 * want + 1e-7), "{got} {want}");
    }

    #[test]
    fn ec_29_lid_opening_not_finite_is_zero(which in 0usize..16, kind in 0usize..3) {
        let mut v = [10.0f32, 10.0, 60.0, 10.0, 20.0, 5.0, 20.0, 15.0, 35.0, 4.0, 35.0, 16.0, 50.0, 6.0, 50.0, 14.0];
        v[which] = POINTS[kind];
        let pairs = std::array::from_fn(|j| {
            std::array::from_fn(|s| [v[4 + j * 4 + s * 2], v[5 + j * 4 + s * 2]])
        });
        let got = eye_aspect_ratio([v[0], v[1]], [v[2], v[3]], pairs);
        prop_assert_eq!(got, 0.0);
    }

    #[test]
    fn ec_29_a_lid_point_not_finite_is_zero(which in 4usize..16, kind in 0usize..3) {
        let mut v = [10.0f32, 10.0, 60.0, 10.0, 20.0, 5.0, 20.0, 15.0, 35.0, 4.0, 35.0, 16.0, 50.0, 6.0, 50.0, 14.0];
        v[which] = POINTS[kind];
        let pairs = std::array::from_fn(|j| {
            std::array::from_fn(|s| [v[4 + j * 4 + s * 2], v[5 + j * 4 + s * 2]])
        });
        prop_assert_eq!(eye_aspect_ratio([v[0], v[1]], [v[2], v[3]], pairs), 0.0);
    }

    #[test]
    fn ec_29_head_pose_per_eye(yaw in -90.0f32..90.0, pitch in -90.0f32..90.0) {
        prop_assert_eq!(draw_head_pose([yaw, pitch], false), [yaw, pitch]);
        prop_assert_eq!(draw_head_pose([yaw, pitch], true), [-yaw, pitch]);
    }

    #[test]
    fn ec_30_limit_of_a_usual_opening(v in prop_oneof![-1.0f32..2.0, 0.16..0.39f32, Just(f32::INFINITY), Just(f32::NEG_INFINITY), Just(0.0f32)]) {
        let want = (0.35 * f64::from(v)).clamp(0.06, 0.13);
        prop_assert!(close(closed_limit(v), want, 1e-7), "{v}: {}", closed_limit(v));
        prop_assert!((0.06f32..=0.13).contains(&closed_limit(v)));
    }

    #[test]
    fn ec_30_first_frame_gate_random(
        e0 in gate_ear(), e1 in gate_ear(), m0 in gate_mean(), m1 in gate_mean(),
    ) {
        let r = check_first_frame([e0, e1], [m0, m1]);
        prop_assert!(r.is_ok(), "{}", r.unwrap_err());
    }
}

fn gate_ear() -> impl Strategy<Value = f32> {
    prop_oneof![
        0.0f32..0.4,
        0.05..0.16f32,
        Just(f32::NAN),
        Just(f32::INFINITY),
        -1.0..0.0f32
    ]
}

fn gate_mean() -> impl Strategy<Value = f32> {
    prop_oneof![0.0f32..1.0, 0.0..0.2f32, 0.0..0.01f32, Just(0.0f32)]
}

fn check_first_frame(ear: [f32; 2], mean: [f32; 2]) -> Result<(), String> {
    // Skip cases where rounding decides, unless the numbers are exact in binary.
    let pair = (f64::from(mean[0]) + f64::from(mean[1])) / 2.0;
    let exact = mean[0] == mean[1] || mean[0] == 0.0 || mean[1] == 0.0;
    if !exact && (pair - f64::from(0.08f32)).abs() < 1e-6 {
        return Ok(());
    }
    if ear
        .iter()
        .any(|e| (e - 0.07).abs() < 2e-8 || (e - 0.14).abs() < 4e-8)
    {
        return Ok(());
    }
    let closed = closed_eyes(ear, None);
    if closed != oracle_closed(ear) {
        return Err(format!("closed {ear:?}: {closed:?}"));
    }
    let got = shared_gate(ear, mean, None).map(seen);
    let want = oracle_gate(ear, mean);
    for i in 0..2 {
        let same = match (got[i], want[i]) {
            (None, None) => true,
            (Some(a), Some(b)) => (f64::from(a) - b).abs() <= 1e-5 * b,
            _ => false,
        };
        if !same {
            return Err(format!(
                "ear {ear:?} mean {mean:?}: got {got:?}, want {want:?}"
            ));
        }
    }
    Ok(())
}

#[test]
fn ec_29_each_corner_number_not_finite() {
    let pairs = [
        [[20.0, 5.0], [20.0, 15.0]],
        [[35.0, 4.0], [35.0, 16.0]],
        [[50.0, 6.0], [50.0, 14.0]],
    ];
    let mut wrong = vec![];
    for which in 0..4 {
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let mut v = [10.0f32, 10.0, 60.0, 10.0];
            v[which] = bad;
            let got = eye_aspect_ratio([v[0], v[1]], [v[2], v[3]], pairs);
            if got != 0.0 {
                wrong.push(format!("corner number {which} = {bad}: {got}"));
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn ec_30_first_frame_gate_complete_over_the_limits() {
    let ears = [
        f32::NAN,
        f32::NEG_INFINITY,
        -0.1,
        0.0,
        0.059,
        0.069_999,
        0.070_001,
        0.1,
        0.139_999,
        0.140_001,
        0.3,
        f32::INFINITY,
    ];
    let means = [
        0.0f32, 0.004_999, 0.005, 0.005_001, 0.02, 0.029_999, 0.03, 0.030_001, 0.05, 0.059, 0.06,
        0.061, 0.079_999, 0.08, 0.080_001, 0.16, 0.179, 0.181, 0.35, 0.37, 1.0,
    ];
    for a in ears {
        for b in ears {
            for x in means {
                for y in means {
                    check_first_frame([a, b], [x, y]).unwrap();
                }
            }
        }
    }
}

#[test]
fn ec_30_exact_edges() {
    // Exact binary values, so ">=" and ">" differ.
    let limit = 0.35f32 * 0.2;
    assert_eq!(closed_eyes([limit, 0.5], None), [false, false]);
    assert_eq!(closed_eyes([limit.next_down(), 0.5], None), [true, false]);
    // The other eye below twice the limit closes too; at twice the limit it does not.
    assert_eq!(closed_eyes([0.0, 2.0 * limit], None), [true, false]);
    assert_eq!(closed_eyes([2.0 * limit, 0.0], None), [false, true]);
    assert_eq!(
        closed_eyes([0.0, (2.0 * limit).next_down()], None),
        [true, true]
    );
    assert_eq!(closed_eyes([f32::NAN, 0.2], None), [true, false]);
    assert_eq!(closed_eyes([f32::NAN, f32::NAN], None), [true, true]);
    assert_eq!(closed_eyes([f32::NAN, 0.1], None), [true, true]);
    // 0.03, 0.08 (as a mean of equals) and 0.005 are reached, not crossed.
    let open = [0.3, 0.3];
    let gate = |m| shared_gate(open, m, None).map(seen);
    assert_eq!(gate([0.08, 0.08]), [Some(1.0), Some(1.0)]);
    assert_eq!(gate([0.16, 0.0]), [None, None]); // pair, but the weak eye is empty
    assert_eq!(gate([0.03, 0.03]), [Some(1.0), Some(1.0)]);
    assert_eq!(gate([0.005, 0.029]), [Some(1.0), Some(1.0)]); // neither edits, neither empty
    assert_eq!(gate([0.004_999, 0.029]), [None, None]);
    assert_eq!(gate([0.004, 0.004]), [Some(1.0), Some(1.0)]); // both empty
    assert_eq!(gate([0.03, 0.02]), [None, None]); // one edits, no pair
    // mu_w == 0.5 mu_t is not faint.
    assert_eq!(gate([0.2, 0.1]), [Some(1.0), Some(1.0)]);
    assert_eq!(gate([0.1, 0.2]), [Some(1.0), Some(1.0)]);
    // Gain capped at 6, and on the right eye.
    let g = gate([0.9, 0.3]);
    assert!(
        (g[1].unwrap() - 3.0).abs() < 1e-5 && g[0] == Some(1.0),
        "{g:?}"
    );
    assert_eq!(gate([0.05, 0.9]), [Some(6.0), Some(1.0)]);
    // A closed eye keeps, the open one is edited whatever its mask says.
    assert_eq!(
        shared_gate([0.0, 0.3], [0.9, 0.0], None).map(seen),
        [None, Some(1.0)]
    );
    assert_eq!(
        shared_gate([0.3, 0.0], [0.0, 0.9], None).map(seen),
        [Some(1.0), None]
    );
}

fn check_compose(
    sigma: f32,
    a: EyePlan,
    b: EyePlan,
    [e0, e1]: [f32; 2],
    seed: u64,
    turn: f32,
    [d0, d1]: [f32; 2],
) -> Result<(), TestCaseError> {
    let (w, h) = (112usize, 56usize);
    let before = picture(w, h, seed);
    let corner = |x: f32, d: f32| {
        let half = [d / 2.0 * turn.cos(), d / 2.0 * turn.sin()];
        ([x - half[0], 28.0 - half[1]], [x + half[0], 28.0 + half[1]])
    };
    // 2.2 d plus one crop pixel stays under 82 wide, so the two rectangles do not meet.
    let (i0, o0) = corner(14.0, d0.min(24.0));
    let (i1, o1) = corner(84.0, d1);
    let crops = || {
        [
            DrawCrop::new(i0, o0, false).unwrap(),
            DrawCrop::new(i1, o1, true).unwrap(),
        ]
    };
    let eyes = [a.build(seed ^ 1), b.build(seed ^ 2)];
    let inputs: [Vec<f32>; 2] =
        std::array::from_fn(|i| draw_input(&before, w, h, &crops()[i]).unwrap());
    // EC-31: mu_i = mask_mean(mask_i) / min(sigma, 1). The public `mask_mean` sums in f32 and is up to
    // about 1e-4 off the exact mean, so the gain is taken from it, as the rule names it.
    let means: [f64; 2] =
        std::array::from_fn(|i| f64::from(mask_mean(&eyes[i].mask) / sigma.min(1.0)));
    for &m in &means {
        for t in [0.005, 0.03] {
            prop_assume!((m - t).abs() > 1e-4);
        }
    }
    prop_assume!(((means[0] + means[1]) / 2.0 - 0.08).abs() > 1e-4);
    prop_assume!(
        (means[0] - 0.5 * means[1]).abs() > 1e-4 && (means[1] - 0.5 * means[0]).abs() > 1e-4
    );
    let gates = oracle_gate([e0, e1], [means[0] as f32, means[1] as f32]);
    let mut want = Allowed::of(&before);
    for i in 0..2 {
        if let Some(g) = gates[i] {
            let mut rgb = eyes[i].rgb.clone();
            let mut mask: Vec<f32> = eyes[i].mask.iter().map(|m| m.clamp(0.0, 1.0)).collect();
            if (g - 1.0).abs() > 1e-9 {
                for n in 0..AREA {
                    mask[n] = (g * f64::from(mask[n])).clamp(0.0, 1.0) as f32;
                    if mask[n] == 0.0 {
                        for k in 0..3 {
                            rgb[k * AREA + n] = inputs[i][k * AREA + n];
                        }
                    }
                }
            }
            want.paste(w, h, &got_frame(&crops()[i]), &rgb, &mask, 1.0, 0.1);
        }
    }
    let mut after = before.clone();
    let changed = compose_drawn(
        &mut after,
        w,
        h,
        crops(),
        [&inputs[0], &inputs[1]],
        eyes,
        [e0, e1],
        sigma,
        None,
    )
    .expect("valid input");
    prop_assert_eq!(changed, after != before);
    let r = want.check(&after);
    prop_assert!(
        r.is_ok(),
        "gates {:?} means {:?}: {}",
        gates,
        means,
        r.unwrap_err()
    );
    Ok(())
}

proptest! {
    #![proptest_config(config(64))]

    #[test]
    fn ec_31_compose_is_gate_then_paste(
        a in eye_plan(), b in eye_plan(), e0 in compose_ear(), e1 in compose_ear(),
        seed: u64, turn in -0.4f32..0.4, d0 in 6.0f32..36.0, d1 in 6.0f32..36.0,
        sigma in prop_oneof![3 => Just(1.0f32), 3 => 0.05f32..1.0, 1 => 1.0f32..3.0],
    ) {
        check_compose(sigma, a, b, [e0, e1], seed, turn, [d0, d1])?;
    }

    #[test]
    fn ec_31_bad_input_is_an_error_and_changes_nothing(
        fault in 0usize..9, eye in 0usize..2, at in 0usize..AREA, kind in 0usize..3,
        step in prop_oneof![Just(-1i64), Just(1i64), Just(-18432i64)], closed: bool,
    ) {
        let (w, h) = (80usize, 40usize);
        let mut after = picture(w, h, 5);
        let crops = [
            DrawCrop::new([10.0, 20.0], [30.0, 20.0], false).unwrap(),
            DrawCrop::new([50.0, 20.0], [70.0, 20.0], true).unwrap(),
        ];
        let mut eyes = [solid([1.0, 0.0, 0.0], 1.0), solid([0.0, 1.0, 0.0], 1.0)];
        let mut inputs = [vec![0.5f32; 3 * AREA], vec![0.5f32; 3 * AREA]];
        let resize = |v: &mut Vec<f32>| v.resize((v.len() as i64 + step).max(0) as usize, 0.5);
        let bad = [f32::NAN, f32::INFINITY, f32::NEG_INFINITY][kind];
        match fault {
            0 => after.resize((after.len() as i64 + step).max(0) as usize, 0),
            1 => resize(&mut inputs[eye]),
            2 => resize(&mut eyes[eye].rgb),
            3 => resize(&mut eyes[eye].mask),
            4 => eyes[eye].rgb[at] = bad,
            5 => eyes[eye].rgb[2 * AREA + at] = bad,
            6 => eyes[eye].mask[at] = bad,
            7 => eyes[eye].mask[AREA - 1] = bad,
            _ => eyes[eye].rgb[3 * AREA - 1] = bad,
        }
        let mut ear = [0.3f32, 0.3];
        if closed {
            ear[eye] = 0.0; // a bad answer for an eye that would be kept is still an error
        }
        let before = after.clone();
        let mut memory = DrawGate::default();
        let got = compose_drawn(
            &mut after, w, h, crops, [&inputs[0], &inputs[1]], eyes, ear, 1.0, Some(&mut memory),
        );
        prop_assert!(got.is_err(), "fault {fault}");
        prop_assert_eq!(after, before);
        let first = DrawGate::default();
        prop_assert_eq!(
            (memory.closed, memory.edits, memory.pair, memory.level),
            (first.closed, first.edits, first.pair, first.level)
        );
    }
}

/// A 1 to 1 crop whose point (u, v) is picture point (u + x, v + y).
fn flat_crop(x: f32, y: f32) -> DrawCrop {
    DrawCrop {
        center: [x + 96.0, y + 48.0],
        x_axis: [1.0, 0.0],
        y_axis: [0.0, 1.0],
        scale: 1.0,
    }
}

fn gray(w: usize, h: usize, level: u8) -> Vec<u8> {
    (0..w * h)
        .flat_map(|_| [level, level, level, 200])
        .collect()
}

fn compose_flat(
    before: &[u8],
    w: usize,
    h: usize,
    crops: [DrawCrop; 2],
    eyes: [DrawnEye; 2],
    ear: [f32; 2],
) -> (Vec<u8>, bool) {
    let inputs = [vec![0.0f32; 3 * AREA], vec![0.0f32; 3 * AREA]];
    let mut after = before.to_vec();
    let changed = compose_drawn(
        &mut after,
        w,
        h,
        crops,
        [&inputs[0], &inputs[1]],
        eyes,
        ear,
        1.0,
        None,
    )
    .unwrap();
    (after, changed)
}

#[test]
fn ec_31_first_eye_first_and_gain_clamps() {
    let (w, h) = (192, 96);
    let before = gray(w, h, 0);
    let middle = 48 * w * 4 + 96 * 4;
    let both = || [flat_crop(0.0, 0.0), flat_crop(0.0, 0.0)];
    // Eye 0 first: 0 -> 100 (half of 200), then half of the way to 40 = 70. The other order gives 110.
    let (after, changed) = compose_flat(
        &before,
        w,
        h,
        both(),
        [
            solid([200.0 / 255.0; 3], 0.5),
            solid([40.0 / 255.0; 3], 0.5),
        ],
        [0.3, 0.3],
    );
    assert!(changed);
    assert_eq!(&after[middle..middle + 4], &[70, 70, 70, 200]);
    // Masks outside [0, 1] are cut first: 3 acts as 1, -2 as 0 (also in the mean).
    let (after, _) = compose_flat(
        &before,
        w,
        h,
        both(),
        [
            solid([200.0 / 255.0; 3], 3.0),
            solid([40.0 / 255.0; 3], -2.0),
        ],
        [0.3, 0.3],
    );
    assert_eq!(
        &after[middle..middle + 4],
        &[0, 0, 0, 200],
        "one eye is empty and its partner is 1.0: keep both"
    );
    // Weak eye gained by 2.5: mask 0.2 becomes 0.5.
    let apart = [flat_crop(0.0, 0.0), flat_crop(1000.0, 0.0)];
    let (after, _) = compose_flat(
        &before,
        w,
        h,
        apart,
        [
            solid([200.0 / 255.0; 3], 0.2),
            solid([200.0 / 255.0; 3], 0.5),
        ],
        [0.3, 0.3],
    );
    assert_eq!(after[middle], 100);
}

#[test]
fn ec_31_says_false_when_no_byte_changed() {
    let (w, h) = (192, 96);
    let before = gray(w, h, 90);
    let same = || [solid([90.0 / 255.0; 3], 1.0), solid([90.0 / 255.0; 3], 1.0)];
    let crops = || [flat_crop(0.0, 0.0), flat_crop(3.0, 3.0)];
    let (after, changed) = compose_flat(&before, w, h, crops(), same(), [0.3, 0.3]);
    assert!(!changed && after == before);
    let (after, changed) = compose_flat(
        &before,
        w,
        h,
        crops(),
        [solid([1.0; 3], 1.0), solid([1.0; 3], 1.0)],
        [0.0, 0.0],
    );
    assert!(!changed && after == before, "both closed");
}

fn check_paste(
    crop: DrawCrop,
    w: usize,
    h: usize,
    seed: u64,
    share: f32,
    plan: EyePlan,
) -> Result<(), TestCaseError> {
    let before = picture(w, h, seed);
    let eye = plan.build(seed ^ 9);
    let mut want = Allowed::of(&before);
    want.paste(
        w,
        h,
        &got_frame(&crop),
        &eye.rgb,
        &eye.mask,
        f64::from(share),
        0.1,
    );
    let mut after = before.clone();
    let changed = paste_drawn(&mut after, w, h, &crop, &eye, share);
    prop_assert_eq!(changed, after != before);
    let r = want.check(&after);
    prop_assert!(r.is_ok(), "{}", r.unwrap_err());
    Ok(())
}

proptest! {
    #![proptest_config(config(96))]

    #[test]
    fn ec_32_paste_matches_the_rule(
        (ix, iy, d, turn, mirrored) in input_crop(), w in 1usize..90, h in 1usize..60, seed: u64,
        share in prop_oneof![Just(1.0f32), Just(0.5), 0.0..1.0f32, 1.0..5.0f32],
        plan in eye_plan(),
    ) {
        let crop = DrawCrop::new([ix, iy], [ix + d * turn.cos(), iy + d * turn.sin()], mirrored).unwrap();
        check_paste(crop, w, h, seed, share, plan)?;
    }

    #[test]
    fn ec_32_no_share_bad_size_or_bad_value_changes_nothing(
        fault in 0usize..11, at in 0usize..AREA, kind in 0usize..3,
        step in prop_oneof![Just(-1i64), Just(1i64)],
    ) {
        let (w, h) = (200usize, 100usize);
        let mut after = gray(w, h, 10);
        let mut eye = solid([1.0; 3], 1.0);
        let mut share = 1.0f32;
        let bad = [f32::NAN, f32::INFINITY, f32::NEG_INFINITY][kind];
        let resize = |v: &mut Vec<f32>| v.resize((v.len() as i64 + step) as usize, 0.5);
        match fault {
            0 => share = 0.0,
            1 => share = -0.5,
            2 => share = f32::NAN,
            3 => share = f32::NEG_INFINITY,
            4 => after.resize((after.len() as i64 + step) as usize, 0),
            5 => resize(&mut eye.rgb),
            6 => resize(&mut eye.mask),
            7 => eye.rgb[at] = bad,
            8 => eye.rgb[3 * AREA - 1 - at] = bad,
            9 => eye.mask[at] = bad,
            _ => eye.mask[AREA - 1 - at] = bad,
        }
        let before = after.clone();
        let changed = paste_drawn(&mut after, w, h, &flat_crop(2.0, 2.0), &eye, share);
        prop_assert!(!changed, "fault {fault}");
        prop_assert_eq!(after, before);
    }

    #[test]
    fn ec_32_exact_blend_rounds_ties_to_even(
        old: u8, new: u8, weight in prop_oneof![Just(0.5f32), Just(0.25), Just(0.75), Just(1.0), Just(0.125)],
    ) {
        let (w, h) = (192, 96);
        let mut after = gray(w, h, old);
        let changed = paste_drawn(&mut after, w, h, &flat_crop(0.0, 0.0), &solid([f32::from(new) / 255.0; 3], weight), 1.0);
        let want = (f64::from(weight) * f64::from(new) + (1.0 - f64::from(weight)) * f64::from(old)).round_ties_even() as u8;
        let middle = 48 * w * 4 + 96 * 4;
        prop_assert_eq!(&after[middle..middle + 4], &[want, want, want, 200]);
        prop_assert_eq!(changed, want != old);
    }
}

/// The smallest case of the earlier dispute. 255 * 0.3f32 is 76.5000030 exactly, so the rule's level is
/// 77, but the f32 product is exactly 76.5, which rounds to the even 76. One level is allowed here only.
#[test]
fn ec_32_a_level_that_is_a_tie_only_in_f32() {
    assert_eq!(255.0f32 * 0.3, 76.5);
    assert!(255.0 * f64::from(0.3f32) > 76.500003);
    assert_eq!([level_exact(0.3), level_f32(0.3)], [77.0, 76.0]);
    let (w, h) = (192, 96);
    let mut after = gray(w, h, 0);
    paste_drawn(&mut after, w, h, &flat_crop(0.0, 0.0), &solid([0.3; 3], 1.0), 1.0);
    let got = after[48 * w * 4 + 96 * 4];
    assert!(got == 76 || got == 77, "{got}");
}

/// No sample position is rounded to a grid (EC-32): a one pixel picture walks across a step in 1/4096
/// crop pixels, and every byte is the cubic at that exact position.
#[test]
fn ec_32_positions_are_not_rounded_to_a_grid() {
    for axis in 0..2 {
        let mut eye = solid([0.0; 3], 1.0);
        for k in 0..3 {
            for v in 0..96 {
                for u in 0..192 {
                    if (axis == 0 && u >= 96) || (axis == 1 && v >= 48) {
                        eye.rgb[k * AREA + v * 192 + u] = 1.0;
                    }
                }
            }
        }
        for n in 0..4096 {
            let f = n as f32 / 4096.0;
            let q = if axis == 0 { [95.0 + f, 20.0] } else { [20.0, 47.0 + f] };
            let crop = DrawCrop {
                center: [96.0 - q[0], 48.0 - q[1]],
                x_axis: [1.0, 0.0],
                y_axis: [0.0, 1.0],
                scale: 1.0,
            };
            let mut px = vec![0u8, 0, 0, 255];
            paste_drawn(&mut px, 1, 1, &crop, &eye, 1.0);
            let at = got_frame(&crop).to_crop([0.0, 0.0]);
            let c = cubic(at, 192, 96, |u, v| {
                if (axis == 0 && u >= 96) || (axis == 1 && v >= 48) {
                    255.0
                } else {
                    0.0
                }
            });
            let c = c.clamp(0.0, 255.0);
            assert!(
                (f64::from(px[0]) - c).abs() <= 0.5 + 1e-3,
                "axis {axis} step {n}: got {}, the cubic is {c}",
                px[0]
            );
        }
    }
}

#[test]
fn ec_32_level_rounding_and_cubic_ties() {
    let (w, h) = (192, 96);
    let middle = 48 * w * 4 + 96 * 4;
    // 255 * 0.5 = 127.5 is a level of 128 (ties to even); 255 * rgb below 0 or above 255 is cut.
    for (value, level) in [(0.5f32, 128u8), (-3.0, 0), (7.0, 255)] {
        let mut after = gray(w, h, 9);
        paste_drawn(
            &mut after,
            w,
            h,
            &flat_crop(0.0, 0.0),
            &solid([value; 3], 1.0),
            1.0,
        );
        assert_eq!(after[middle], level, "{value}");
    }
    // Halfway over a step from 0 to 1 the cubic is exactly 0.5, which rounds away from zero.
    let mut eye = solid([0.0; 3], 1.0);
    for k in 0..3 {
        for v in 0..96 {
            for u in 96..192 {
                eye.rgb[k * AREA + v * 192 + u] = 1.0 / 255.0;
            }
        }
    }
    let mut after = gray(w, h, 0);
    paste_drawn(&mut after, w, h, &flat_crop(0.5, 0.0), &eye, 1.0);
    assert_eq!(after[48 * w * 4 + 96 * 4], 1, "picture x 96 is crop u 95.5");
}

#[test]
fn ec_32_mask_floor_edge_zeros_and_clamps() {
    let (w, h) = (200, 100);
    let paint = |mask: f32, share: f32| {
        let mut after = gray(w, h, 0);
        paste_drawn(
            &mut after,
            w,
            h,
            &flat_crop(2.0, 2.0),
            &solid([1.0; 3], mask),
            share,
        );
        after
    };
    let px = |v: &[u8], x: usize, y: usize| v[(y * w + x) * 4];
    assert_eq!(paint(0.000_9, 1.0), gray(w, h, 0));
    assert_eq!(paint(0.0, 1.0), gray(w, h, 0));
    assert_eq!(px(&paint(0.002, 1.0), 100, 50), 1); // 0.002 * 255 = 0.51
    assert_eq!(px(&paint(4.0, 0.5), 100, 50), 128); // m is cut to 1 before the share
    assert_eq!(px(&paint(1.0, 9.0), 100, 50), 255);
    // The crop covers picture x 2..=193 and y 2..=97; integer points outside are untouched.
    let full = paint(1.0, 1.0);
    for y in 0..h {
        for x in 0..w {
            let inside = (2..=193).contains(&x) && (2..=97).contains(&y);
            assert_eq!(px(&full, x, y), if inside { 255 } else { 0 }, "{x} {y}");
        }
    }
    // Half a pixel outside the grid the mask is half: a value outside the grid counts as 0.
    let mut after = gray(w, h, 0);
    paste_drawn(
        &mut after,
        w,
        h,
        &flat_crop(2.5, 2.5),
        &solid([1.0; 3], 1.0),
        1.0,
    );
    assert_eq!(px(&after, 2, 50), 128);
    assert_eq!(px(&after, 194, 50), 128);
    assert_eq!(px(&after, 100, 2), 128);
    assert_eq!(px(&after, 100, 98), 128);
    assert_eq!(px(&after, 2, 2), 64);
}

proptest! {
    #![proptest_config(config(64))]

    #[test]
    fn ec_31_mask_mean_cuts_each_value(seed: u64, base in -2.0f32..3.0) {
        let mut state = seed;
        let mask: Vec<f32> = (0..AREA).map(|_| base + (rand(&mut state) % 2000) as f32 / 1000.0 - 1.0).collect();
        let want = mask.iter().map(|v| f64::from(v.clamp(0.0, 1.0))).sum::<f64>() / AREA as f64;
        prop_assert!(close(mask_mean(&mask), want, 2e-4), "{} {want}", mask_mean(&mask));
    }
}

/// A large eye, where one crop pixel is 8 picture pixels: the mask reaches one crop pixel past the grid.
#[test]
fn ec_32_large_eye_is_painted_to_the_edge_of_its_mask() {
    let (w, h) = (1600usize, 800usize);
    let mut after = gray(w, h, 0);
    // Picture point (x, y) is crop point ((x - 16) / 8, (y - 16) / 8).
    let crop = DrawCrop {
        center: [784.0, 400.0],
        x_axis: [1.0, 0.0],
        y_axis: [0.0, 1.0],
        scale: 8.0,
    };
    paste_drawn(&mut after, w, h, &crop, &solid([1.0; 3], 1.0), 1.0);
    let px = |x: usize, y: usize| after[(y * w + x) * 4];
    let wrong: Vec<String> = [
        (12, 400, 128),   // u = -0.5
        (1548, 400, 128), // u = 191.5
        (400, 12, 128),   // v = -0.5
        (400, 780, 128),  // v = 95.5
        (10, 400, 64),    // u = -0.75
        (8, 400, 0),      // u = -1
    ]
    .into_iter()
    .filter(|&(x, y, want)| px(x, y) != want)
    .map(|(x, y, want)| {
        format!(
            "picture ({x}, {y}): got {}, the rule gives {want}",
            px(x, y)
        )
    })
    .collect();
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn ec_32_large_turned_eye_is_painted_over_its_whole_grid() {
    let (w, h) = (2800usize, 2800usize);
    for step in 0..24 {
        let a = step as f32 * std::f32::consts::TAU / 24.0;
        let crop = DrawCrop {
            center: [1400.0, 1400.0],
            x_axis: [a.cos(), a.sin()],
            y_axis: [-a.sin(), a.cos()],
            scale: 12.0,
        };
        let f = got_frame(&crop);
        let mut after = gray(w, h, 0);
        paste_drawn(&mut after, w, h, &crop, &solid([1.0; 3], 1.0), 1.0);
        // The pixels near the four corners of the grid, inside it.
        for u in [0.0, 191.0] {
            for v in [0.0, 95.0] {
                let at = f.to_picture([u, v]);
                for dy in -6..=6i64 {
                    for dx in -6..=6i64 {
                        let (x, y) = (at[0].round() as i64 + dx, at[1].round() as i64 + dy);
                        let q = f.to_crop([x as f64, y as f64]);
                        if q[0] > 0.01 && q[0] < 190.99 && q[1] > 0.01 && q[1] < 94.99 {
                            let got = after[(y as usize * w + x as usize) * 4];
                            assert_eq!(got, 255, "turn {step}: picture ({x}, {y}) is crop {q:?}");
                        }
                    }
                }
            }
        }
    }
}

fn follow(m: f64) -> f64 {
    if !(m < 1.0) {
        return 1.0;
    }
    let u = ((m - 0.25) / 0.75).clamp(0.0, 1.0);
    0.2 + 0.8 * u * u * (3.0 - 2.0 * u)
}

proptest! {
    #![proptest_config(config(400))]

    #[test]
    fn ec_33_follow_weight_value(m in prop_oneof![-2.0f32..3.0, 0.2..1.05f32, Just(f32::NAN), Just(f32::INFINITY), Just(f32::NEG_INFINITY)]) {
        prop_assert!(close(follow_weight(m), follow(f64::from(m)), 2e-6), "{m}: {}", follow_weight(m));
    }
}

/// Time steps around every limit: repeats, one step back, 200 and 201 ms.
fn time_step() -> impl Strategy<Value = i64> {
    prop_oneof![4 => 1i64..50, 1 => Just(0i64), 1 => Just(-1i64), 1 => Just(200i64), 1 => Just(201i64), 1 => -300..400i64]
}

fn frames() -> impl Strategy<Value = Vec<(i64, [f64; 4], u8, bool)>> {
    let shake = prop_oneof![3 => -1.5f64..1.5, 1 => -40.0..40.0f64, 1 => Just(0.0)];
    let fault = prop_oneof![12 => Just(0u8), 1 => 1u8..4];
    proptest::collection::vec(
        (
            time_step(),
            proptest::array::uniform4(shake),
            fault,
            proptest::bool::weighted(0.05),
        ),
        1..80,
    )
}

proptest! {
    #![proptest_config(config(200))]

    #[test]
    fn ec_33_corners_over_long_runs(steps in frames(), d in 8.0f64..120.0) {
        let mut steady = CornerSteady::default();
        let mut held: Option<(i64, [[f64; 2]; 2])> = None;
        let mut t = 1000i64;
        for (dt, shake, fault, reset) in steps {
            t = (t + dt).max(0);
            if reset {
                steady.reset();
                held = None;
            }
            // Shake is in hundredths of the corner distance, so both sides of 2% happen.
            let off = shake.map(|s| s * d / 100.0);
            let mut raw = [
                [(100.0 + off[0]) as f32, (80.0 + off[1]) as f32],
                [(100.0 + d + off[2]) as f32, (82.0 + off[3]) as f32],
            ];
            if fault > 0 {
                raw[usize::from(fault) % 2][usize::from(fault) / 2] = [f32::NAN, f32::INFINITY, f32::NEG_INFINITY][usize::from(fault) - 1];
            }
            let got = steady.step(t as u64, raw);
            if fault > 0 {
                prop_assert_eq!(got.map(|p| p.map(f32::to_bits)), raw.map(|p| p.map(f32::to_bits)));
                held = None;
                continue;
            }
            let r = raw.map(|p| p.map(f64::from));
            let width = (r[1][0] - r[0][0]).hypot(r[1][1] - r[0][1]);
            let (want, exact) = match held {
                Some((last, h)) if t > last && t - last <= 200 => {
                    let moved = (0..2).map(|c| (h[c][0] - r[c][0]).hypot(h[c][1] - r[c][1])).fold(0.0, f64::max);
                    let m = moved / (0.02 * width);
                    let k = follow(m);
                    (std::array::from_fn(|c| std::array::from_fn(|a| h[c][a] + k * (r[c][a] - h[c][a]))), m >= 1.0 + 1e-4)
                }
                _ => (r, true),
            };
            for c in 0..2 {
                for a in 0..2 {
                    if exact {
                        prop_assert_eq!(got[c][a], raw[c][a], "must show the raw corner, t {}", t);
                    }
                    prop_assert!(close(got[c][a], want[c][a], 5e-3), "t {t}: {got:?} {want:?}");
                }
                let lag = (f64::from(got[c][0]) - r[c][0]).hypot(f64::from(got[c][1]) - r[c][1]);
                prop_assert!(lag <= 0.02 * width + 1e-4, "lag {lag} of {width}");
            }
            // Follow the real value so that rounding does not build up.
            held = Some((t, got.map(|p| p.map(f64::from))));
        }
    }

    #[test]
    fn ec_33_pose_over_long_runs(steps in frames()) {
        let mut steady = PoseSteady::default();
        let mut held: Option<(i64, [f64; 2])> = None;
        let mut t = 1000i64;
        for (dt, shake, fault, reset) in steps {
            t = (t + dt).max(0);
            if reset {
                steady.reset();
                held = None;
            }
            let mut raw = [(5.0 + shake[0] * 3.0) as f32, (-3.0 + shake[1] * 3.0) as f32];
            if fault > 0 {
                raw[usize::from(fault) % 2] = [f32::NAN, f32::INFINITY, f32::NEG_INFINITY][usize::from(fault) - 1];
            }
            let got = steady.step(t as u64, raw);
            if fault > 0 {
                prop_assert_eq!(got, [0.0, 0.0]);
                held = None;
                continue;
            }
            let r = raw.map(f64::from);
            let want: [f64; 2] = match held {
                Some((last, h)) if t > last && t - last <= 200 => {
                    let k = follow((0..2).map(|c| (r[c] - h[c]).abs()).fold(0.0, f64::max) / 4.0);
                    std::array::from_fn(|c| h[c] + k * (r[c] - h[c]))
                }
                _ => r,
            };
            for c in 0..2 {
                prop_assert!(close(got[c], want[c], 1e-4), "t {t}: {got:?} {want:?} raw {raw:?}");
                prop_assert!((f64::from(got[c]) - r[c]).abs() <= 4.0 + 1e-4);
            }
            held = Some((t, got.map(f64::from)));
        }
    }
}

#[test]
fn ec_33_the_gap_of_200_ms() {
    let base = [[100.0f32, 100.0], [200.0, 100.0]];
    let near = [[100.5f32, 100.0], [200.0, 100.0]];
    for (gap, raw_again) in [
        (1u64, false),
        (200, false),
        (201, true),
        (10_000_000_000, true),
    ] {
        let mut c = CornerSteady::default();
        assert_eq!(c.step(50, base), base);
        let got = c.step(50 + gap, near);
        assert_eq!(got == near, raw_again, "gap {gap}: {got:?}");
        let mut p = PoseSteady::default();
        assert_eq!(p.step(50, [1.0, 2.0]), [1.0, 2.0]);
        let got = p.step(50 + gap, [2.0, 2.0]);
        assert_eq!(got == [2.0, 2.0], raw_again, "gap {gap}: {got:?}");
    }
    let mut c = CornerSteady::default();
    c.step(50, base);
    assert_eq!(c.step(50, near), near, "a repeated time returns raw");
    assert_eq!(c.step(49, base), base, "a step back returns raw");
    // A movement of 4 degrees or 2% of the width passes at once, in either axis or corner.
    for raw in [[5.0f32, 2.0], [1.0, -2.0], [-3.0, 2.0]] {
        let mut p = PoseSteady::default();
        p.step(0, [1.0, 2.0]);
        assert_eq!(p.step(33, raw), raw);
    }
}

fn pose_close(got: [f32; 2], want: [f64; 2], tol: f64) -> bool {
    close(got[0], want[0], tol) && close(got[1], want[1], tol)
}

proptest! {
    #![proptest_config(config(400))]

    #[test]
    fn ec_35_matches_the_two_step_fit(
        yaw in -40.0f64..40.0, pitch in -30.0f64..30.0, roll in -30.0f64..30.0,
        x in -6.0f64..6.0, y in -4.0f64..4.0, depth in 30.0f64..90.0,
        noise in proptest::collection::vec(-0.4f64..0.4, 99), size in 0usize..4,
    ) {
        let (w, h) = [(640usize, 480usize), (1280, 720), (480, 640), (1920, 1080)][size];
        let points = face([yaw, pitch, roll], [x, y, depth], w, h, &noise);
        let got = fitted_head_pose(&points, w, h);
        let want = oracle_pose(&points, w, h);
        prop_assert!(pose_close(got, want, 0.01), "{got:?} {want:?}");
    }

    #[test]
    fn ec_35_matches_the_two_step_fit_at_any_head_roll(
        yaw in -60.0f64..60.0, pitch in -45.0f64..45.0, roll in -180.0f64..180.0,
        noise in proptest::collection::vec(-0.4f64..0.4, 99),
    ) {
        let points = face([yaw, pitch, roll], [0.0, 0.0, 55.0], 640, 480, &noise);
        let got = fitted_head_pose(&points, 640, 480);
        let want = oracle_pose(&points, 640, 480);
        // Angles on a circle.
        let off = |a: f32, b: f64| ((f64::from(a) - b + 180.0).rem_euclid(360.0) - 180.0).abs();
        prop_assert!(off(got[0], want[0]) < 0.05 && off(got[1], want[1]) < 0.05, "roll {roll}: {got:?} {want:?}");
    }

    #[test]
    fn ec_35_recovers_a_turned_head(
        yaw in -30.0f64..30.0, pitch in -25.0f64..25.0, depth in 40.0f64..90.0,
    ) {
        let points = face([yaw, pitch, 0.0], [0.0, 0.0, depth], 1280, 720, &[0.0; 99]);
        let got = fitted_head_pose(&points, 1280, 720);
        prop_assert!(pose_close(got, [yaw, pitch], 2.5), "yaw {yaw} pitch {pitch}: {got:?}");
    }

    #[test]
    fn ec_35_depth_offset_and_mirroring(
        yaw in -35.0f64..35.0, pitch in -25.0f64..25.0, roll in -20.0f64..20.0, x in -5.0f64..5.0,
        noise in proptest::collection::vec(-0.3f64..0.3, 99), add in -500.0f32..500.0,
    ) {
        let (w, h) = (1280, 720);
        let points = face([yaw, pitch, roll], [x, 1.0, 55.0], w, h, &noise);
        let base = fitted_head_pose(&points, w, h);
        let shifted = points.map(|p| [p[0], p[1], p[2] + add]);
        let moved = fitted_head_pose(&shifted, w, h);
        prop_assert!(pose_close(moved, [base[0].into(), base[1].into()], 0.01), "{base:?} {moved:?}");
        let pair = mirror_order();
        let mirrored = std::array::from_fn(|i| {
            let p = points[pair[i]];
            [w as f32 - p[0], p[1], p[2]]
        });
        let got = fitted_head_pose(&mirrored, w, h);
        prop_assert!(pose_close(got, [(-base[0]).into(), base[1].into()], 0.01), "{base:?} {got:?}");
    }

    #[test]
    fn ec_35_bad_numbers_give_zero(i in 0usize..33, a in 0usize..3, kind in 0usize..3, zero in 0usize..3) {
        let good = face([20.0, 10.0, 0.0], [0.0, 0.0, 55.0], 1280, 720, &[0.0; 99]);
        prop_assert!(fitted_head_pose(&good, 1280, 720)[0] > 10.0);
        let mut bad = good;
        bad[i][a] = [f32::NAN, f32::INFINITY, f32::NEG_INFINITY][kind];
        prop_assert_eq!(fitted_head_pose(&bad, 1280, 720), [0.0, 0.0]);
        let (w, h) = [(0, 720), (1280, 0), (0, 0)][zero];
        prop_assert_eq!(fitted_head_pose(&good, w, h), [0.0, 0.0]);
    }
}

#[test]
fn ec_35_the_table_is_the_rule_table() {
    assert_eq!(
        HEAD_FIT_POINTS.to_vec(),
        BASIS.iter().map(|b| b.0).collect::<Vec<_>>()
    );
}

#[test]
fn ec_35_no_spread_and_the_size_floor() {
    for p in [[0.0f32; 3], [640.0, 360.0, 0.0], [-7.0, 900.0, 12.0]] {
        assert_eq!(fitted_head_pose(&[p; 33], 1280, 720), [0.0, 0.0], "{p:?}");
    }
    // A face of s pixels per standard unit at the picture's corner has k1 near s * 1.2256 / 720.
    let tiny = |s: f64| -> [[f32; 3]; 33] {
        std::array::from_fn(|i| {
            let c = BASIS[i].2;
            let (sin, cos) = 20f64.to_radians().sin_cos();
            let x = cos * c[0] + sin * c[2];
            let z = -sin * c[0] + cos * c[2];
            [(x * s) as f32, (-c[1] * s) as f32, (-z * s) as f32]
        })
    };
    let k1 = |s: f64| s * VIEW / 720.0;
    for target in [1e-7, 1e-8] {
        let s = target / k1(1.0);
        let got = fitted_head_pose(&tiny(s), 1280, 720);
        let want = oracle_pose(&tiny(s), 1280, 720);
        assert!(want != [0.0, 0.0], "oracle at {target}: {want:?}");
        assert!(pose_close(got, want, 0.05), "k {target}: {got:?} {want:?}");
    }
    for target in [1e-10, 1e-12] {
        let s = target / k1(1.0);
        assert_eq!(
            fitted_head_pose(&tiny(s), 1280, 720),
            [0.0, 0.0],
            "k {target}"
        );
    }
    // Just 5% each side of the floor, for whichever of k1 and k1 k2 is smaller.
    let probe = 1e-7 / k1(1.0);
    let smaller = size_factors(&tiny(probe), 1280, 720)
        .into_iter()
        .fold(f64::INFINITY, f64::min);
    let at = |target: f64| tiny(probe * target / smaller);
    let above = fitted_head_pose(&at(1.05e-9), 1280, 720);
    assert!(above != [0.0, 0.0], "5% above the floor: {above:?}");
    assert_eq!(
        fitted_head_pose(&at(0.95e-9), 1280, 720),
        [0.0, 0.0],
        "5% below the floor"
    );
}

#[test]
fn ec_35_a_picture_one_pixel_wide_or_high_is_not_zero_size() {
    let points = face([20.0, 10.0, 0.0], [0.0, 0.0, 55.0], 1280, 720, &[0.0; 99]);
    for (w, h) in [(1usize, 720usize), (1280, 1)] {
        let want = oracle_pose(&points, w, h);
        let got = fitted_head_pose(&points, w, h);
        assert!(
            want != [0.0, 0.0] && pose_close(got, want, 0.05),
            "{w}x{h}: {got:?} {want:?}"
        );
    }
}

// ---------------------------------------------------------------------------------------------------
// EC-30 with memory.

/// Lid openings around every limit a memory can have, and the values that are not numbers.
fn lid() -> impl Strategy<Value = f32> {
    prop_oneof![
        3 => 0.05f32..0.15,
        3 => 0.15f32..0.45,
        2 => 0.0f32..0.06,
        1 => Just(0.06f32),
        1 => Just(0.0f32),
        1 => Just(f32::NAN),
        1 => Just(f32::INFINITY),
        1 => Just(f32::NEG_INFINITY),
        1 => -0.2f32..0.0,
        1 => 0.45f32..1.5,
    ]
}

/// Mean masks, with every limit of the gate and of the second look exactly.
fn mu() -> impl Strategy<Value = f32> {
    prop_oneof![
        1 => Just(0.0f32),
        1 => Just(0.004_999f32),
        1 => Just(0.005f32),
        1 => Just(0.025f32),
        1 => Just(0.03f32),
        1 => Just(0.035f32),
        1 => Just(0.07f32),
        1 => Just(0.08f32),
        1 => Just(0.09f32),
        1 => Just(0.2f32),
        2 => 0.0f32..0.05,
        2 => 0.05f32..0.12,
        2 => 0.12f32..1.0,
    ]
}

/// One held state of the eyes, repeated for some frames: (lid openings, means, frames).
fn spans() -> impl Strategy<Value = Vec<([f32; 2], [f32; 2], usize)>> {
    let frames = prop_oneof![4 => 1usize..5, 2 => 25usize..36, 1 => 36usize..90, 1 => Just(300usize)];
    let pair = prop_oneof![
        1 => (lid(), lid()).prop_map(|(a, b)| [a, b]),
        1 => lid().prop_map(|a| [a, a]),
    ];
    let means = (mu(), mu()).prop_map(|(a, b)| [a, b]);
    proptest::collection::vec((pair, means, frames), 1..14)
}

fn same_gates(got: [Option<f32>; 2], want: [Option<f32>; 2]) -> bool {
    (0..2).all(|i| match (got[i], want[i]) {
        (None, None) => true,
        (Some(a), Some(b)) => (a - b).abs() <= 1e-5 * b.abs().max(1.0),
        _ => false,
    })
}

/// True where f32 rounding, not the rule, would decide whether an eye is closed.
fn on_a_limit(ear: [f32; 2], m: &Mem) -> bool {
    (0..2).any(|i| {
        let l = limit_of(m.level[i]);
        [l, l + 0.01, 2.0 * l]
            .iter()
            .any(|&edge| (ear[i] - edge).abs() < 2e-7 && ear[i] != edge)
    })
}

/// One frame of the gate with memory against the model. The level is then taken from the code, so that
/// each update is checked on its own.
fn check_frame(
    gate: &mut DrawGate,
    ear: [f32; 2],
    mean: [f32; 2],
) -> Result<[Option<f32>; 2], String> {
    let mut want = mem(gate);
    let skip = on_a_limit(ear, &want);
    let closed = closed_eyes(ear, Some(gate));
    let model = model_closed(ear, Some(&want));
    if !skip && closed != model {
        return Err(format!("closed {ear:?} with {want:?}: got {closed:?}"));
    }
    let gates = model_gate(ear, mean, &mut want);
    let got = shared_gate(ear, mean, Some(gate)).map(seen);
    let have = mem(gate);
    if skip {
        return Ok(got);
    }
    if !same_gates(got, gates) {
        return Err(format!("gates {ear:?} {mean:?}: got {got:?}, want {gates:?}"));
    }
    for i in 0..2 {
        if !((have.level[i] - want.level[i]).abs() <= 1e-6 * want.level[i].abs().max(1.0)) {
            return Err(format!("level {ear:?}: got {:?}, want {:?}", have.level, want.level));
        }
    }
    want.level = have.level;
    if have != want {
        return Err(format!("memory {ear:?} {mean:?}: got {have:?}, want {want:?}"));
    }
    Ok(got)
}

proptest! {
    #![proptest_config(config(400))]

    #[test]
    fn ec_30_memory_over_long_runs(steps in spans()) {
        let mut gate = DrawGate::default();
        for (ear, mean, frames) in steps {
            for _ in 0..frames {
                let r = check_frame(&mut gate, ear, mean);
                prop_assert!(r.is_ok(), "{}", r.unwrap_err());
                for i in 0..2 {
                    // A closing eye is kept in the same step, whatever the memory says.
                    let kept = r.as_ref().unwrap()[i].is_none();
                    if ear[i] < 0.06 {
                        prop_assert!(gate.closed[i] && kept, "eye {i} at {}", ear[i]);
                    }
                    if ear[i] >= 0.14 && !gate.closed[1 - i] {
                        prop_assert!(!gate.closed[i], "eye {i} at {} beside an open one", ear[i]);
                    }
                }
            }
        }
    }

    #[test]
    fn ec_30_memory_from_any_state(
        closed: [bool; 2], closed_for in proptest::array::uniform2(prop_oneof![Just(0u8), Just(29), Just(30), Just(31), Just(254), Just(255), any::<u8>()]),
        edits: [bool; 2], pair: bool, level in proptest::array::uniform2(prop_oneof![0.0f32..0.7, 0.15f32..0.4, -0.1f32..2.0]),
        ear in proptest::array::uniform2(lid()), over in proptest::array::uniform2(prop_oneof![Just(None), (-0.012f32..0.022).prop_map(Some)]),
        same: bool, mean in proptest::array::uniform2(mu()),
        over_from in proptest::array::uniform2(prop_oneof![Just(0u8), Just(12), Just(13), Just(14), Just(254), Just(255), any::<u8>()]),
    ) {
        // Openings near this memory's own limits, where the margin and its 30 frame end matter.
        let ear: [f32; 2] = std::array::from_fn(|i| over[i].map_or(ear[i], |d| limit_of(level[i]) + d));
        let ear = if same { [ear[0], ear[0]] } else { ear };
        let mut gate = gate_of(Mem { closed, closed_for, over: over_from, edits, pair, level, ..FIRST });
        let r = check_frame(&mut gate, ear, mean);
        prop_assert!(r.is_ok(), "{}", r.unwrap_err());
    }

    /// Long closures and openings around the limit the eyes have at that moment: the margin, the count of
    /// frames at or above the limit, its reset, and the level that follows meanwhile.
    #[test]
    fn ec_30_memory_around_its_own_limit(
        usual in 0.1f32..0.6,
        spans in proptest::collection::vec(
            (
                prop_oneof![3 => Just(None), 5 => (-0.003f32..0.0099).prop_map(Some), 2 => (0.0f32..0.022).prop_map(Some)],
                prop_oneof![1usize..5, 10usize..18, 28usize..50],
                any::<bool>(),
            ),
            2..30,
        ),
        jitter in proptest::collection::vec(0.0f32..0.0005, 8),
    ) {
        let mut gate = gate_of(Mem { level: [usual; 2], ..FIRST });
        let mut n = 0;
        for (above, frames, one_eye) in spans {
            for _ in 0..frames {
                n += 1;
                let ear: [f32; 2] = std::array::from_fn(|i| {
                    // None is shut lids. With one_eye the second eye stays wide open.
                    if one_eye && i == 1 {
                        return usual;
                    }
                    above.map_or(0.02, |d| limit_of(gate.level[i]) + d + jitter[(n + i) % 8])
                });
                let r = check_frame(&mut gate, ear, [0.3, 0.3]);
                prop_assert!(r.is_ok(), "frame {n}: {}", r.unwrap_err());
            }
        }
    }
}

#[test]
fn ec_30_the_margin_stays_while_an_eye_is_closed() {
    for level in [0.1f32, 0.2, 0.3, 0.6] {
        let ear = limit_of(level) + 0.005;
        for closed in [false, true] {
            for n in 0..=255u8 {
                let gate = gate_of(Mem { closed: [closed; 2], closed_for: [n; 2], level: [level; 2], ..FIRST });
                assert_eq!(closed_eyes([ear, ear], Some(&gate)), [closed; 2], "level {level}, closed {closed}, for {n}");
                let wide = limit_of(level) + 0.0101;
                assert_eq!(closed_eyes([wide, wide], Some(&gate)), [false; 2], "level {level}, closed {closed}, for {n}");
            }
        }
    }
}

/// The frame (from 1) at which eyes first open, from `n` closed frames in a row, with these openings above
/// the limit. The level is put back before every frame, so only the count can open them.
fn opens_at(n: [u8; 2], above: impl Fn(usize) -> f32) -> Option<usize> {
    let mut gate = gate_of(Mem { closed: [true; 2], closed_for: n, level: [0.3; 2], ..FIRST });
    (1..=200).find(|&k| {
        gate.level = [0.3; 2];
        let ear = limit_of(0.3) + above(k);
        let got = shared_gate([ear, ear], [0.3, 0.3], Some(&mut gate)).map(seen);
        assert!(got == [None, None] || got == [Some(1.0), Some(1.0)], "frame {k}: {got:?}");
        got != [None, None]
    })
}

#[test]
fn ec_30_after_a_long_closure_14_frames_at_the_limit_open_the_eyes() {
    // Counting starts once closed_for is 30 before the step.
    for n in [1u8, 10, 29, 30, 31, 100, 254, 255] {
        let want = 31usize.saturating_sub(usize::from(n)).max(1) + 13;
        assert_eq!(opens_at([n; 2], |_| 0.005), Some(want), "closed for {n}");
        assert_eq!(opens_at([n; 2], |_| 0.00001), Some(want), "closed for {n}, just above the limit");
    }
    // One frame under the limit starts the count again.
    for gap in 1usize..=14 {
        let got = opens_at([100; 2], |k| if k == gap { -0.002 } else { 0.005 });
        assert_eq!(got, Some(if gap == 14 { 28 } else { gap + 14 }), "gap at frame {gap}");
    }
    // Never 14 in a row: shut for good.
    assert_eq!(opens_at([100; 2], |k| if k % 14 == 0 { -0.002 } else { 0.005 }), None);
    // Each eye counts for itself, and under twice the limit both wait for the later one.
    assert_eq!(opens_at([100, 0], |_| 0.005), Some(44));
    assert_eq!(opens_at([0, 100], |_| 0.005), Some(44));
}

#[test]
fn ec_30_a_wrongly_judged_pair_is_open_again_within_two_seconds() {
    for learned in [0.06f32, 0.2, 0.3, 0.37, 0.45, 0.6] {
        for k in 0..=70 {
            let ear = (0.06 + 0.001 * k as f32).min(0.13);
            let mut gate = gate_of(Mem { level: [learned; 2], ..FIRST });
            let mut open_at = None;
            for n in 0..400 {
                let got = shared_gate([ear, ear], [0.3, 0.3], Some(&mut gate)).map(seen);
                if got != [None, None] && open_at.is_none() {
                    open_at = Some(n);
                }
                if open_at.is_some() {
                    assert_eq!(got, [Some(1.0), Some(1.0)], "learned {learned}, opening {ear}: shut again at {n}");
                }
            }
            let open_at = open_at.expect("judged open");
            assert!(open_at <= 60, "learned {learned}, opening {ear}: open at frame {open_at}");
        }
    }
}

#[test]
fn ec_30_below_the_floor_stays_closed_and_a_blink_never_moves_a_level() {
    for ear in [0.0f32, 0.03, 0.059_999] {
        let mut gate = gate_of(Mem { level: [0.31, 0.29], ..FIRST });
        for n in 0..2000 {
            assert_eq!(shared_gate([ear, ear], [0.5, 0.5], Some(&mut gate)).map(seen), [None, None], "{ear} frame {n}");
            assert_eq!(gate.level, [0.31, 0.29], "{ear} frame {n}");
        }
        assert_eq!(gate.closed_for, [255, 255]);
    }
    // Up to 30 closed frames in a row leave the level alone, whatever the opening; the 31st learns.
    for ear in [0.06f32, 0.07, 0.1] {
        let mut gate = gate_of(Mem { level: [0.4; 2], ..FIRST });
        for n in 0..30 {
            shared_gate([ear, ear], [0.5, 0.5], Some(&mut gate));
            assert_eq!((gate.level, gate.closed_for), ([0.4; 2], [n + 1; 2]), "{ear}");
        }
        shared_gate([ear, ear], [0.5, 0.5], Some(&mut gate));
        let want = 0.4 + (ear - 0.4) / 10.0;
        assert!((gate.level[0] - want).abs() < 1e-6 && (gate.level[1] - want).abs() < 1e-6, "{ear}: {:?}", gate.level);
    }
}

// ---------------------------------------------------------------------------------------------------
// EC-31 with memory: the gate, then the second look, then the paste.

fn memory() -> impl Strategy<Value = Mem> {
    (
        any::<[bool; 2]>(),
        proptest::array::uniform2(prop_oneof![Just(0u8), Just(3), Just(30), any::<u8>()]),
        any::<[bool; 2]>(),
        any::<bool>(),
        proptest::array::uniform2(0.1f32..0.45),
        proptest::array::uniform2(0usize..3),
        proptest::array::uniform2(prop_oneof![Just(0u8), Just(1), Just(2), 0u8..16]),
        proptest::array::uniform2(prop_oneof![0u8..6, Just(255u8)]),
        proptest::array::uniform2(prop_oneof![0u8..6, Just(255u8)]),
        prop_oneof![Just(None), (0usize..2, 0usize..3, mu()).prop_map(Some)],
    )
        .prop_map(
            |(closed, closed_for, edits, pair, level, nudge, wait, failed, faint, look)| Mem {
                closed,
                closed_for,
                over: [0; 2],
                edits,
                pair,
                level,
                nudge,
                wait,
                failed,
                faint,
                look,
            },
        )
}

proptest! {
    #![proptest_config(config(64))]

    #[test]
    fn ec_31_compose_with_memory_is_closed_then_gate_then_look_then_paste(
        start in memory(), a in eye_plan(), b in eye_plan(),
        ear in proptest::array::uniform2(compose_ear()), seed: u64,
        sigma in prop_oneof![3 => Just(1.0f32), 2 => 0.05f32..1.0, 1 => Just(f32::INFINITY)],
    ) {
        let (w, h) = (112usize, 56usize);
        let before = picture(w, h, seed);
        let crops = || [
            DrawCrop::new([8.0, 28.0], [20.0, 28.0], false).unwrap(),
            DrawCrop::new([92.0, 28.0], [68.0, 28.0], true).unwrap(),
        ];
        let inputs: [Vec<f32>; 2] = std::array::from_fn(|i| draw_input(&before, w, h, &crops()[i]).unwrap());
        let eyes = [a.build(seed ^ 1), b.build(seed ^ 2)];
        let mean: [f32; 2] = std::array::from_fn(|i| mask_mean(&eyes[i].mask) / sigma.min(1.0));
        prop_assume!(!on_a_limit(ear, &start));

        let mut want = start;
        let closed = model_closed(ear, Some(&start));
        let gates = model_gate(ear, mean, &mut want);
        model_look(&mut want, closed, mean, gates.map(|g| g.is_none()));
        let mut picture_want = Allowed::of(&before);
        for i in 0..2 {
            let Some(g) = gates[i] else { continue };
            let mut rgb = eyes[i].rgb.clone();
            let mut mask: Vec<f32> = eyes[i].mask.iter().map(|m| m.clamp(0.0, 1.0)).collect();
            if g != 1.0 {
                for n in 0..AREA {
                    mask[n] = (g * mask[n]).clamp(0.0, 1.0);
                    if mask[n] == 0.0 {
                        for k in 0..3 {
                            rgb[k * AREA + n] = inputs[i][k * AREA + n];
                        }
                    }
                }
            }
            picture_want.paste(w, h, &got_frame(&crops()[i]), &rgb, &mask, 1.0, 0.1);
        }

        let mut gate = gate_of(start);
        let mut after = before.clone();
        let changed = compose_drawn(
            &mut after, w, h, crops(), [&inputs[0], &inputs[1]], eyes, ear, sigma, Some(&mut gate),
        ).expect("valid input");
        prop_assert_eq!(changed, after != before);
        let r = picture_want.check(&after);
        prop_assert!(r.is_ok(), "gates {:?} mean {:?}: {}", gates, mean, r.unwrap_err());
        let have = mem(&gate);
        for i in 0..2 {
            prop_assert!((have.level[i] - want.level[i]).abs() <= 1e-6);
        }
        want.level = have.level;
        prop_assert_eq!(have, want, "ear {:?} mean {:?}", ear, mean);
    }

    #[test]
    fn ec_31_no_strength_changes_nothing_and_a_bad_answer_is_still_an_error(
        start in memory(), kind in 0usize..5, ear in proptest::array::uniform2(compose_ear()), bad: bool,
    ) {
        let sigma = [0.0f32, -0.0, -1.0, f32::NAN, f32::NEG_INFINITY][kind];
        let (w, h) = (80usize, 40usize);
        let mut after = picture(w, h, 8);
        let before = after.clone();
        let crops = [
            DrawCrop::new([10.0, 20.0], [30.0, 20.0], false).unwrap(),
            DrawCrop::new([70.0, 20.0], [50.0, 20.0], true).unwrap(),
        ];
        let input = vec![0.5f32; 3 * AREA];
        let mut eyes = [solid([1.0, 0.0, 0.0], 1.0), solid([0.0, 1.0, 0.0], 1.0)];
        if bad {
            eyes[1].mask[7] = f32::NAN;
        }
        let mut gate = gate_of(start);
        let got = compose_drawn(&mut after, w, h, crops, [&input, &input], eyes, ear, sigma, Some(&mut gate));
        match got {
            Ok(changed) => prop_assert!(!bad && !changed),
            Err(_) => prop_assert!(bad),
        }
        prop_assert_eq!(after, before);
        prop_assert_eq!(mem(&gate), start);
    }

    #[test]
    fn ec_34_a_forgotten_memory_is_a_first_frame(ear in proptest::array::uniform2(lid()), mean in proptest::array::uniform2(mu())) {
        let mut gate = DrawGate::default();
        prop_assert_eq!(mem(&gate), FIRST);
        prop_assert_eq!(gate.crop_nudges(), [0, 0]);
        // With the default memory the closed eyes are those of a frame without memory.
        prop_assert_eq!(closed_eyes(ear, Some(&gate)), closed_eyes(ear, None));
        let r = check_frame(&mut gate, ear, mean);
        prop_assert!(r.is_ok(), "{}", r.unwrap_err());
    }
}

#[test]
fn ec_34_no_face_gives_no_strength() {
    for two in [false, true] {
        let mut p = Policy::new();
        p.set_enabled(true);
        p.set_two_state(two);
        for t in 0..60u64 {
            let o = Observation { face: false, ..look_at_camera(t * 33, 1.0) };
            assert_eq!(p.step(&o).strength, 0.0, "two {two}");
        }
    }
}

// ---------------------------------------------------------------------------------------------------
// EC-36.

#[test]
fn ec_36_nudges_and_the_looks_the_memory_names() {
    assert_eq!(CROP_NUDGES, [0.0, 0.06, -0.06]);
    assert_eq!([other_nudges(0), other_nudges(1), other_nudges(2)], [[1, 2], [2, 0], [0, 1]]);
    for a in 0..3 {
        for b in 0..3 {
            let plain = gate_of(Mem { nudge: [a, b], ..FIRST });
            assert_eq!(plain.crop_nudges(), [a, b]);
            for n in 0..3 {
                assert_eq!(gate_of(Mem { nudge: [a, b], look: Some((0, n, 0.1)), ..FIRST }).crop_nudges(), [n, b]);
                assert_eq!(gate_of(Mem { nudge: [a, b], look: Some((1, n, 0.1)), ..FIRST }).crop_nudges(), [a, n]);
            }
        }
    }
}

proptest! {
    #![proptest_config(config(400))]

    #[test]
    fn ec_36_a_nudged_crop_moves_down_the_face_only(
        ix in coord(), iy in coord(), d in 2.0f32..400.0, turn in -3.15f32..3.15, mirrored: bool,
        by in prop_oneof![Just(0.0f32), Just(0.06), Just(-0.06), -0.5f32..0.5],
    ) {
        let outer = [ix + d * turn.cos(), iy + d * turn.sin()];
        let c = DrawCrop::new([ix, iy], outer, mirrored).unwrap();
        let (center, x, y, s) = (c.center, c.x_axis, c.y_axis, c.scale);
        let n = DrawCrop::new([ix, iy], outer, mirrored).unwrap().nudged(by);
        prop_assert_eq!((n.x_axis, n.y_axis, n.scale), (x, y, s));
        let real = (outer[0] - ix).hypot(outer[1] - iy);
        for a in 0..2 {
            let want = center[a] + by * real * y[a];
            prop_assert!((n.center[a] - want).abs() <= 2e-3, "{:?} {:?} {want}", n.center, center);
        }
    }

    #[test]
    fn ec_36_faint_eye(closed: [bool; 2], mean in proptest::array::uniform2(mu())) {
        prop_assert_eq!(faint_eye(closed, mean), model_faint(closed, mean));
    }

    #[test]
    fn ec_36_look_again_over_long_runs(
        start in memory(),
        steps in proptest::collection::vec(
            (prop_oneof![1 => Just([true, false]), 1 => Just([false, true]), 1 => Just([true, true]), 12 => Just([false, false])],
             proptest::array::uniform2(mu()), any::<[bool; 2]>(), 1usize..24),
            1..30,
        ),
    ) {
        let mut gate = gate_of(start);
        let mut want = start;
        for (closed, mean, keep, frames) in steps {
            for _ in 0..frames {
                let gates = keep.map(|k| if k { EyeGate::Keep } else { EyeGate::Edit(1.0) });
                gate.look_again(closed, mean, gates);
                model_look(&mut want, closed, mean, keep);
                prop_assert_eq!(mem(&gate), want, "closed {:?} mean {:?} keep {:?}", closed, mean, keep);
                prop_assert_eq!(gate.crop_nudges(), std::array::from_fn::<usize, 2, _>(|i| match want.look {
                    Some((k, n, _)) if k == i => n,
                    _ => want.nudge[i],
                }));
            }
        }
    }
}

#[test]
fn ec_36_faint_eye_complete_over_the_limits() {
    let values = [0.0f32, 0.005, 0.03, 0.099_999, 0.1, 0.100_001, 0.15, 0.199_999, 0.2, 0.200_001, 0.4, 0.400_001, 1.0, f32::NAN];
    for a in values {
        for b in values {
            for closed in [[false, false], [true, false], [false, true], [true, true]] {
                assert_eq!(faint_eye(closed, [a, b]), model_faint(closed, [a, b]), "{closed:?} {a} {b}");
            }
        }
    }
}

const CLOSED: [[bool; 2]; 4] = [[false, false], [true, false], [false, true], [true, true]];
const LOOK_MEANS: [f32; 9] = [0.0, 0.004_999, 0.005, 0.029_999, 0.03, 0.1, 0.199_999, 0.2, 0.4];

/// One call of `look_again` against the model. The other memory fields must not move.
fn check_look(start: Mem, closed: [bool; 2], mean: [f32; 2], keep: [bool; 2]) {
    let start = Mem {
        closed: [true, false],
        closed_for: [7, 9],
        over: [3, 200],
        edits: [false, true],
        pair: true,
        level: [0.31, 0.17],
        ..start
    };
    let mut gate = gate_of(start);
    gate.look_again(closed, mean, keep.map(|k| if k { EyeGate::Keep } else { EyeGate::Edit(1.0) }));
    let mut want = start;
    model_look(&mut want, closed, mean, keep);
    assert_eq!(mem(&gate), want, "from {start:?} closed {closed:?} mean {mean:?} keep {keep:?}");
}

/// Every state without a pending look: every wait, faint and failed count that behaves differently.
#[test]
fn ec_36_every_small_state_without_a_look() {
    let waits = [0u8, 1, 2, 15];
    let faints = [0u8, 2, 3, 255];
    let failed = [0u8, 1, 2, 5, 255];
    for closed in CLOSED {
        for a in LOOK_MEANS {
            for b in LOOK_MEANS {
                for keep in CLOSED {
                    for w in 0..16 {
                        for f in 0..16 {
                            for x in 0..25 {
                                // The nudge pair runs through all nine as the counters do.
                                let n = (w + f + x) % 9;
                                check_look(
                                    Mem {
                                        wait: [waits[w / 4], waits[w % 4]],
                                        faint: [faints[f / 4], faints[f % 4]],
                                        failed: [failed[x / 5], failed[x % 5]],
                                        nudge: [n / 3, n % 3],
                                        ..FIRST
                                    },
                                    closed,
                                    [a, b],
                                    keep,
                                );
                            }
                        }
                    }
                }
            }
        }
    }
}

/// Every pending look: eye, nudge and value before, against every failure count that behaves differently.
#[test]
fn ec_36_every_small_state_with_a_look() {
    let failed = [0u8, 1, 2, 3, 4, 5, 254, 255];
    let before = [0.0f32, 0.03, 0.1, 0.4];
    let waits = [0u8, 2];
    for closed in CLOSED {
        for a in LOOK_MEANS {
            for b in LOOK_MEANS {
                for x in 0..64 {
                    for look in 0..24 {
                        for w in 0..4 {
                            let n = (x + look + w) % 9;
                            check_look(
                                Mem {
                                    wait: [waits[w / 2], waits[w % 2]],
                                    failed: [failed[x / 8], failed[x % 8]],
                                    faint: [(x % 5) as u8, (look % 5) as u8],
                                    nudge: [n / 3, n % 3],
                                    look: Some((look / 12, look / 4 % 3, before[look % 4])),
                                    ..FIRST
                                },
                                closed,
                                [a, b],
                                CLOSED[(x + look) % 4],
                            );
                        }
                    }
                }
            }
        }
    }
}

#[test]
fn ec_36_failed_looks_are_spaced_further_apart() {
    // The right eye never answers: every frame would show nothing.
    let mut gate = DrawGate::default();
    let mut asked = vec![];
    for n in 0..200u32 {
        let had = gate.look.is_some();
        gate.look_again([false, false], [0.0, 0.0], [EyeGate::Keep, EyeGate::Keep]);
        if let Some(look) = &gate.look {
            assert!(!had, "two looks in a row at frame {n}");
            assert_eq!(look.eye, 1, "the weaker eye is eye 1 on a tie");
            asked.push((n, look.nudge));
        }
    }
    // Asked in frame F, judged in F + 1; after the f-th failure the next is 2^(f-1), at most 15, later.
    let gaps: Vec<u32> = asked.windows(2).map(|p| p[1].0 - (p[0].0 + 1)).collect();
    assert_eq!(&gaps[..7], &[1, 2, 4, 8, 15, 15, 15], "{asked:?}");
    let nudges: Vec<usize> = asked.iter().take(6).map(|a| a.1).collect();
    assert_eq!(nudges, [1, 2, 1, 2, 1, 2]);
}

// ---------------------------------------------------------------------------------------------------
// EC-37 with the policy rules it changes.

#[derive(Debug, Clone)]
enum Op {
    Enable(bool),
    Max(f32),
    Two(bool),
    Context(u8),
    Run { dt: i64, face: bool, quality: f32, gaze: f32, frames: usize },
}

fn op() -> impl Strategy<Value = Op> {
    let quality = prop_oneof![
        3 => Just(1.0f32),
        2 => Just(0.0f32),
        3 => 0.35f32..0.60,
        1 => Just(f32::NAN),
        // Around the targets 0.2 and 0.8.
        1 => 0.418f32..0.427,
        1 => 0.523f32..0.532,
    ];
    let dt = prop_oneof![
        6 => 1i64..50,
        2 => Just(33i64),
        1 => Just(50i64),
        1 => Just(99i64),
        1 => Just(100i64),
        1 => Just(101i64),
        1 => Just(0i64),
        1 => -200i64..0,
        1 => 100i64..3000,
        1 => Just(9000i64),
    ];
    prop_oneof![
        1 => prop_oneof![1 => Just(false), 3 => Just(true)].prop_map(Op::Enable),
        1 => prop_oneof![Just(0.0f32), Just(1.0), Just(0.4), Just(1e-6), Just(-1.0), Just(7.0), Just(f32::NAN), Just(f32::INFINITY)].prop_map(Op::Max),
        1 => prop_oneof![1 => Just(false), 3 => Just(true)].prop_map(Op::Two),
        2 => (0u8..4).prop_map(Op::Context),
        16 => (dt, prop_oneof![5 => Just(true), 1 => Just(false)], quality, prop_oneof![4 => Just(0.0f32), 1 => 14.0f32..26.0], 1usize..10)
            .prop_map(|(dt, face, quality, gaze, frames)| Op::Run { dt, face, quality, gaze, frames }),
    ]
}

fn run_policy(ops: Vec<Op>, two_at_start: bool) -> Result<(), TestCaseError> {
    let mut p = Policy::new();
    let mut m = PolicyModel::new();
    p.set_enabled(true);
    m.set_enabled(true);
    p.set_two_state(two_at_start);
    m.set_two(two_at_start);
    let mut t = 20_000u64;
    for op in ops {
        match op {
            Op::Enable(on) => {
                p.set_enabled(on);
                m.set_enabled(on);
            }
            Op::Max(v) => {
                p.set_max_strength(v);
                m.set_max(v);
            }
            Op::Two(two) => {
                p.set_two_state(two);
                m.set_two(two);
            }
            Op::Context(c) => {
                p.set_context(ctx_of(c), t);
                m.ctx = (c, t);
            }
            Op::Run { dt, face, quality, gaze, frames } => {
                for _ in 0..frames {
                    t = t.saturating_add_signed(dt);
                    let o = Observation {
                        face,
                        gaze_deg: [gaze, 0.0],
                        openness: [1.0, 0.3],
                        ..look_at_camera(t, quality)
                    };
                    let got = p.step(&o);
                    let want = m.step(&o);
                    prop_assert!(
                        (f64::from(got.strength) - want).abs() <= 1e-5,
                        "t {t} two {} q {quality} face {face}: got {}, want {want}; {m:?}", m.two, got.strength
                    );
                    if o.quality.is_finite() {
                        for i in 0..2 {
                            let u = ((f64::from(o.openness[i]) - 0.25) / 0.25).clamp(0.0, 1.0);
                            let eye = f64::from(got.strength) * u * u * (3.0 - 2.0 * u);
                            prop_assert!((f64::from(got.eye[i]) - eye).abs() <= 1e-6, "eye {i}");
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

proptest! {
    #![proptest_config(config(1500))]

    #[test]
    fn ec_37_two_state_policy_over_long_runs(ops in proptest::collection::vec(op(), 1..60)) {
        run_policy(ops, true)?;
    }

    #[test]
    fn ec_14_policy_without_two_state_follows_the_old_rules(ops in proptest::collection::vec(op(), 1..60)) {
        let ops = ops.into_iter().filter(|o| !matches!(o, Op::Two(true))).collect();
        run_policy(ops, false)?;
    }
}

proptest! {
    #![proptest_config(config(300))]

    #[test]
    fn ec_37_two_state_turned_off_or_never_set_is_the_same_policy(
        steps in proptest::collection::vec((0u64..120, any::<bool>(), 0.3f32..0.7), 1..80), cap in 0.0f32..1.0,
    ) {
        let (mut a, mut b) = (Policy::new(), Policy::new());
        for p in [&mut a, &mut b] {
            p.set_enabled(true);
            p.set_max_strength(cap);
        }
        b.set_two_state(true);
        b.set_two_state(false);
        b.set_two_state(false);
        let mut t = 0;
        for (dt, face, quality) in steps {
            t += dt;
            let o = Observation { face, ..look_at_camera(t, quality) };
            prop_assert_eq!(a.step(&o).strength.to_bits(), b.step(&o).strength.to_bits());
        }
    }
}

fn two_state() -> Policy {
    let mut p = Policy::new();
    p.set_enabled(true);
    p.set_two_state(true);
    p
}

/// Steps at these times with one quality, and the strengths.
fn feed(p: &mut Policy, times: &[u64], quality: f32) -> Vec<f32> {
    times.iter().map(|&t| p.step(&look_at_camera(t, quality)).strength).collect()
}

#[test]
fn ec_37_every_edge_of_0_8_0_2_and_100_ms() {
    let g = |q: f32| target_strength(&look_at_camera(0, q), Context::Idle);
    let [below_on, on] = quality_edge(|v| v >= 0.8);
    let [off, above_off] = quality_edge(|v| v > 0.2);
    assert!(g(below_on) < 0.8 && g(on) >= 0.8 && g(off) <= 0.2 && g(above_off) > 0.2);
    println!("targets at the edges: {:?}", [g(below_on), g(on), g(off), g(above_off)]);

    // On: 99 ms is not enough, 100 ms is, and the target just below 0.8 never turns it on.
    let mut p = two_state();
    assert_eq!(feed(&mut p, &[1000, 1099], on), [0.0, 0.0]);
    let got = feed(&mut p, &[1100], on);
    assert!((got[0] - 0.004).abs() < 1e-6, "flips at 100 ms: {got:?}");
    let mut p = two_state();
    assert!(feed(&mut p, &[1000, 1050, 1100, 1200, 1400, 2000], below_on).iter().all(|&s| s == 0.0));
    // A frame below the edge starts the 100 ms again.
    let mut p = two_state();
    feed(&mut p, &[1000, 1099], on);
    feed(&mut p, &[1099], below_on);
    assert_eq!(feed(&mut p, &[1100, 1199], on), [0.0, 0.0]);
    assert!(feed(&mut p, &[1200], on)[0] > 0.0);

    // Off: bring it fully on first.
    let full = |p: &mut Policy| {
        let times: Vec<u64> = (0..20).map(|k| 1000 + k * 50).collect();
        assert_eq!(*feed(p, &times, 1.0).last().unwrap(), 1.0);
    };
    let mut p = two_state();
    full(&mut p);
    assert!(feed(&mut p, &[2000, 2050, 2100, 2200, 2500], above_off).iter().all(|&s| s == 1.0));
    assert_eq!(feed(&mut p, &[2533, 2632], off), [1.0, 1.0]);
    assert!((feed(&mut p, &[2633], off)[0] - 0.992).abs() < 1e-6);
    let mut p = two_state();
    full(&mut p);
    feed(&mut p, &[2000, 2099], off);
    feed(&mut p, &[2099], above_off);
    assert_eq!(feed(&mut p, &[2100, 2199], off), [1.0, 1.0]);
    assert!(feed(&mut p, &[2200], off)[0] < 1.0);
}

#[test]
fn ec_37_times_that_stand_still_or_go_back() {
    // A repeated time does not count toward the 100 ms.
    let mut p = two_state();
    assert!(feed(&mut p, &[1000; 50], 1.0).iter().all(|&s| s == 0.0));
    assert!(feed(&mut p, &[1100], 1.0)[0] > 0.0);
    // A step back before since starts since again there.
    let mut p = two_state();
    feed(&mut p, &[1000, 1050], 1.0);
    assert_eq!(feed(&mut p, &[900, 999], 1.0), [0.0, 0.0]);
    assert!(feed(&mut p, &[1000], 1.0)[0] > 0.0);
    // A step back that is not before since keeps it.
    let mut p = two_state();
    feed(&mut p, &[1000, 1090, 1040], 1.0);
    assert!(feed(&mut p, &[1100], 1.0)[0] > 0.0);
    // A step back to exactly since keeps it.
    let mut p = two_state();
    feed(&mut p, &[1000, 1050, 1000], 1.0);
    assert!(feed(&mut p, &[1100], 1.0)[0] > 0.0);
}

#[test]
fn ec_37_every_reset_of_the_switch() {
    let gone = |t| Observation { face: false, ..look_at_camera(t, 1.0) };
    let on = || {
        let mut p = two_state();
        let times: Vec<u64> = (0..20).map(|k| 1000 + k * 50).collect();
        assert_eq!(*feed(&mut p, &times, 1.0).last().unwrap(), 1.0);
        p
    };
    // The face was last seen at 1950. Up to 100 ms later the switch stays on.
    let mut p = on();
    assert_eq!(p.step(&gone(2050)).strength, 1.0);
    let mid = |p: &mut Policy, t| feed(p, &[t], 0.475)[0];
    assert_eq!(mid(&mut p, 2060), 1.0, "a target of 0.5 after a short loss changes nothing");
    // 101 ms later it is off, and a middling target does not turn it on again.
    for lost_at in [2051u64, 1949] {
        let mut p = on();
        p.step(&gone(lost_at));
        assert!(mid(&mut p, 2100) < 1.0, "lost at {lost_at}");
        let s = feed(&mut p, &[2400, 2500, 2600, 2700], 0.475);
        assert_eq!(*s.last().unwrap(), 0.0, "lost at {lost_at}: {s:?}");
    }
    // Turning off resets it, and turning on starts from 0.
    let mut p = on();
    p.set_enabled(false);
    assert!(mid(&mut p, 1983) < 1.0);
    let mut p = on();
    p.set_enabled(false);
    p.set_enabled(true);
    assert_eq!(feed(&mut p, &[1983, 2083, 2183], 0.475), [0.0, 0.0, 0.0]);
    // Turned on while on: nothing changes.
    let mut p = on();
    p.set_enabled(true);
    p.set_two_state(true);
    assert_eq!(mid(&mut p, 1983), 1.0);
    // A change of the two state setting resets the switch; back on, a middling target leaves it off.
    let mut p = on();
    p.set_two_state(false);
    p.set_two_state(true);
    assert!((mid(&mut p, 1983) - (1.0 - 0.008 * 33.0)).abs() < 1e-5);
    // Setting it also forgets a since that was running.
    let mut p = two_state();
    feed(&mut p, &[1000, 1090], 1.0);
    p.set_two_state(false);
    p.set_two_state(true);
    // s is 0, so the next 100 ms are counted from the first step after the change.
    assert_eq!(feed(&mut p, &[1100, 1150, 1199], 1.0), [0.0, 0.0, 0.0]);
    assert!(feed(&mut p, &[1200], 1.0)[0] > 0.0);
}

#[test]
fn ec_37_full_is_full_whatever_the_cap() {
    for cap in [1e-6f32, 0.01, 0.5, 1.0, 9.0, f32::INFINITY, 0.0, -1.0, f32::NAN] {
        let mut p = two_state();
        p.set_max_strength(cap);
        let times: Vec<u64> = (0..30).map(|k| 1000 + k * 33).collect();
        let got = feed(&mut p, &times, 1.0);
        let want = if cap > 0.0 { 1.0 } else { 0.0 };
        assert_eq!(*got.last().unwrap(), want, "cap {cap}");
    }
}

/// Corner distances on both sides of 1e-3: below it the floor divides, above it the distance does.
#[test]
fn ec_29_the_floor_of_the_corner_distance() {
    for d in [0.0f32, 1e-6, 5e-4, 9.9e-4, 1.0e-3, 1.02e-3, 1.05e-3, 1.1e-3, 1.14e-3, 2e-3] {
        let pairs = [[[0.0f32, 0.0], [0.0, 0.01]]; 3];
        let got = eye_aspect_ratio([0.0, 0.0], [d, 0.0], pairs);
        let want = f64::from(0.01f32) / (f64::from(d).max(1e-3) * (1.0 + 1e-5 * 2.2 / 192.0));
        assert!(close(got, want, 2e-6 * want), "d {d}: {got} {want}");
    }
}

/// Constant masks, one value per eye, at the given strength, checked against EC-30 and EC-32.
fn check_flat_gates(sigma: f32, mu: [f32; 2], masks: [Vec<f32>; 2]) {
    let (w, h) = (80usize, 40usize);
    let before = picture(w, h, 11);
    let crops = || {
        [
            DrawCrop::new([10.0, 20.0], [30.0, 20.0], false).unwrap(),
            DrawCrop::new([50.0, 20.0], [70.0, 20.0], true).unwrap(),
        ]
    };
    let eyes: [DrawnEye; 2] = std::array::from_fn(|i| DrawnEye {
        rgb: vec![1.0; 3 * AREA],
        mask: masks[i].clone(),
    });
    let inputs = [vec![0.0f32; 3 * AREA], vec![0.0f32; 3 * AREA]];
    let gates = oracle_gate([0.3, 0.3], mu);
    let mut want = Allowed::of(&before);
    for i in 0..2 {
        if let Some(g) = gates[i] {
            let mut rgb = eyes[i].rgb.clone();
            let mut mask: Vec<f32> = eyes[i].mask.iter().map(|m| m.clamp(0.0, 1.0)).collect();
            if (g - 1.0).abs() > 1e-9 {
                for n in 0..AREA {
                    mask[n] = (g * f64::from(mask[n])).clamp(0.0, 1.0) as f32;
                    if mask[n] == 0.0 {
                        for k in 0..3 {
                            rgb[k * AREA + n] = inputs[i][k * AREA + n];
                        }
                    }
                }
            }
            want.paste(w, h, &got_frame(&crops()[i]), &rgb, &mask, 1.0, 0.1);
        }
    }
    let mut after = before.clone();
    let changed = compose_drawn(
        &mut after,
        w,
        h,
        crops(),
        [&inputs[0], &inputs[1]],
        eyes,
        [0.3, 0.3],
        sigma,
        None,
    )
    .expect("valid input");
    assert_eq!(changed, after != before, "sigma {sigma} mu {mu:?}");
    if let Err(e) = want.check(&after) {
        panic!("sigma {sigma} mu {mu:?} gates {gates:?}: {e}");
    }
}

/// The means are divided by min(sigma, 1): a strength above 1 divides by 1. Each pair of means sits just
/// past a threshold of EC-30, so that a different divisor gives a different picture.
#[test]
fn ec_31_means_are_divided_by_the_strength_cut_at_one() {
    let means = [
        [0.031f32, 0.029],
        [0.029, 0.031],
        [0.150, 0.011],
        [0.011, 0.150],
        [0.0052, 0.020],
        [0.0048, 0.020],
        [0.0305, 0.0049],
        [0.140, 0.019],
        [0.100, 0.052],
        [0.100, 0.048],
    ];
    for sigma in [0.05f32, 0.5, 0.87, 0.9, 0.95, 1.0, 1.02, 1.05, 1.1, 1.14, 3.0, f32::INFINITY] {
        for mu in means {
            let scale = sigma.min(1.0);
            check_flat_gates(sigma, mu, std::array::from_fn(|i| vec![mu[i] * scale; AREA]));
        }
    }
}

/// A raised eye takes the input's colour where its raised mask is 0, and only there; the other eye, at
/// gain 1, keeps the model's colour beside its empty cells. Masks outside [0, 1] are clamped first.
#[test]
fn ec_31_colour_beside_empty_cells_and_masks_outside_the_range() {
    let stripes = |on: f32, off: f32, block: usize| -> Vec<f32> {
        (0..AREA)
            .map(|n| if (n % 192 / block + n / 192 / block) % 2 == 0 { on } else { off })
            .collect()
    };
    let mean = |m: &[f32]| (m.iter().map(|v| f64::from(v.clamp(0.0, 1.0))).sum::<f64>() / AREA as f64) as f32;
    for block in [1usize, 2, 8] {
        for (a, b) in [
            (stripes(0.6, 0.0, block), stripes(0.04, 0.0, block)),
            (stripes(0.04, -2.0, block), stripes(0.9, 0.0, block)),
            (stripes(4.0, -4.0, block), vec![0.3; AREA]),
            (vec![0.3; AREA], stripes(7.0, -1.0, block)),
            (stripes(1.0, 0.0, block), stripes(0.0005, 0.0, block)),
            (stripes(0.9, 0.0, block), stripes(0.2, -0.5, block)),
        ] {
            let mu = [mean(&a), mean(&b)];
            check_flat_gates(1.0, mu, [a, b]);
        }
    }
}

/// Crops hanging over every side and corner of the picture, or wholly outside it, at several turns and
/// sizes: every byte is the rule's, and nothing panics.
#[test]
fn ec_32_crops_over_every_edge_of_the_picture() {
    let (w, h) = (48usize, 32usize);
    let plan = EyePlan { strength: 1.0, hole: (0, 0, 0, 0), block: 7 };
    let at = [-60.0f32, -12.0, -1.0, 0.0, 0.4, 16.0, 31.0, 47.0, 47.6, 60.0, 110.0];
    let mut n = 0u64;
    for &x in &at {
        for &y in &at {
            for (d, turn) in [(6.0f32, 0.0f32), (24.0, 0.7), (24.0, 2.4), (60.0, -1.9)] {
                n += 1;
                let crop = DrawCrop::new(
                    [x - d / 2.0 * turn.cos(), y - d / 2.0 * turn.sin()],
                    [x + d / 2.0 * turn.cos(), y + d / 2.0 * turn.sin()],
                    n % 2 == 0,
                )
                .unwrap();
                check_paste(crop, w, h, n, 1.0, plan.clone()).unwrap();
            }
        }
    }
}

/// A share above 1 is 1, seen where the blend has room to overshoot on both sides.
#[test]
fn ec_32_a_share_above_one_counts_as_one() {
    let (w, h) = (192, 96);
    for (old, new) in [(100u8, 150u8), (150, 100), (200, 0), (40, 255)] {
        for share in [1.0f32, 1.02, 1.1, 1.15, 2.0, 9.0, f32::INFINITY] {
            for mask in [1.0f32, 1.1, 3.0] {
                let mut after = gray(w, h, old);
                let eye = solid([f32::from(new) / 255.0; 3], mask);
                assert!(paste_drawn(&mut after, w, h, &flat_crop(0.0, 0.0), &eye, share));
                assert_eq!(after[48 * w * 4 + 96 * 4], new, "{old} {new} {share} {mask}");
            }
        }
    }
}

/// A crop with a number that is not finite changes nothing, as does one whose scale is 0.
#[test]
fn ec_32_a_crop_that_is_not_finite_changes_nothing() {
    let (w, h) = (200usize, 100usize);
    let good = flat_crop(2.0, 2.0);
    for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, 0.0] {
        for field in 0..7 {
            if bad == 0.0 && field != 6 {
                continue;
            }
            let mut crop = DrawCrop { ..good };
            match field {
                0 => crop.center[0] = bad,
                1 => crop.center[1] = bad,
                2 => crop.x_axis[0] = bad,
                3 => crop.x_axis[1] = bad,
                4 => crop.y_axis[0] = bad,
                5 => crop.y_axis[1] = bad,
                _ => crop.scale = bad,
            }
            let mut after = gray(w, h, 10);
            let changed = paste_drawn(&mut after, w, h, &crop, &solid([1.0; 3], 1.0), 1.0);
            assert!(!changed, "field {field} {bad}");
            assert_eq!(after, gray(w, h, 10), "field {field} {bad}");
        }
    }
}

#[test]
fn ec_33_follow_weight_at_its_edges() {
    for (m, want) in [
        (f32::NEG_INFINITY, 0.2f32),
        (-1.0, 0.2),
        (0.0, 0.2),
        (0.25, 0.2),
        (0.625, 0.6),
        (1.0, 1.0),
        (1.000_000_1, 1.0),
        (1.1, 1.0),
        (f32::INFINITY, 1.0),
        (f32::NAN, 1.0),
    ] {
        assert!((follow_weight(m) - want).abs() < 1e-6, "{m}: {}", follow_weight(m));
    }
    for k in 0..=4000 {
        let m = k as f32 / 2000.0;
        assert!(close(follow_weight(m), follow(f64::from(m)), 2e-6), "{m}");
    }
}

/// A frame without a face at the very time the face was last seen is neither before it nor 100 ms after.
#[test]
fn ec_37_no_face_at_the_same_time_keeps_the_switch_on() {
    let mut p = two_state();
    let times: Vec<u64> = (0..20).map(|k| 1000 + k * 50).collect();
    assert_eq!(*feed(&mut p, &times, 1.0).last().unwrap(), 1.0);
    p.step(&Observation { face: false, ..look_at_camera(1950, 1.0) });
    assert_eq!(feed(&mut p, &[1983, 2016], 0.475), [1.0, 1.0]);
}

/// EC-1 comes before EC-6: a value that is not finite asks for off even in a frame without a face, inside
/// the 100 ms in which a lost face otherwise keeps the last target.
#[test]
fn ec_1_a_value_that_is_not_finite_counts_before_a_lost_face() {
    // Without a face, 0, 50 and 100 ms after it was last seen. In two state the ask for off must hold
    // those 100 ms before the switch turns, so this is the whole window EC-6 covers.
    let run = |two: bool, bad: Option<(usize, f32)>| {
        let mut p = two_state();
        p.set_two_state(two);
        let times: Vec<u64> = (0..20).map(|k| 1000 + k * 50).collect();
        assert_eq!(*feed(&mut p, &times, 1.0).last().unwrap(), 1.0);
        let mut last = 0.0;
        for t in [1950, 2000, 2050] {
            let mut o = Observation { face: false, ..look_at_camera(t, 1.0) };
            if let Some((field, v)) = bad {
                match field {
                    0 => o.gaze_deg[0] = v,
                    1 => o.gaze_deg[1] = v,
                    2..=4 => o.head_deg[field - 2] = v,
                    5 | 6 => o.openness[field - 5] = v,
                    _ => o.quality = v,
                }
            }
            last = p.step(&o).strength;
        }
        last
    };
    for two in [false, true] {
        assert_eq!(run(two, None), 1.0, "two state {two}: a lost face keeps the last target");
        for field in 0..8 {
            for v in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
                let s = run(two, Some((field, v)));
                assert!(s < 1.0, "two state {two}, field {field} = {v}: {s}");
            }
        }
    }
}

/// Targets of exactly 0.8 and 0.2, where the arithmetic of the target reaches them, act as the limits.
#[test]
fn ec_37_exactly_0_8_asks_on_and_exactly_0_2_asks_off() {
    let exact = |want: f32| {
        let mid = if want > 0.5 { quality_edge(|v| v >= want)[1] } else { quality_edge(|v| v > want)[0] };
        (-2000i32..2000)
            .map(|k| f32::from_bits((mid.to_bits() as i32 + k) as u32))
            .find(|&q| target_strength(&look_at_camera(0, q), Context::Idle) == want)
    };
    println!("qualities with exact targets: on {:?}, off {:?}", exact(0.8), exact(0.2));
    if let Some(q) = exact(0.8) {
        let mut p = two_state();
        assert!(feed(&mut p, &[1000, 1100], q)[1] > 0.0, "0.8 asks for on");
    }
    if let Some(q) = exact(0.2) {
        let mut p = two_state();
        let times: Vec<u64> = (0..20).map(|k| 1000 + k * 50).collect();
        feed(&mut p, &times, 1.0);
        assert!(feed(&mut p, &[2000, 2100], q)[1] < 1.0, "0.2 asks for off");
    }
}

/// EC-35: the floor of 1e-9 holds for k1 and for k1 k2 alike. Faces of different depths make either of the
/// two the smaller one, and each is tried 5% on both sides.
#[test]
fn ec_35_the_floor_for_either_size_factor() {
    let tiny = |s: f64, deep: f64, turn: f64| -> [[f32; 3]; 33] {
        std::array::from_fn(|i| {
            let c = BASIS[i].2;
            let (sin, cos) = turn.to_radians().sin_cos();
            let x = cos * c[0] + sin * c[2];
            let z = -sin * c[0] + cos * c[2];
            [(x * s) as f32, (-c[1] * s) as f32, (-z * s * deep) as f32]
        })
    };
    let mut orders = [false; 2];
    for deep in [-6.0, -3.0, -1.0, 0.0, 0.3, 1.0, 2.0, 4.0, 8.0] {
        for turn in [0.0, 20.0, 45.0] {
            let probe = 1e-7 * 720.0 / VIEW;
            let [k1, k12] = size_factors(&tiny(probe, deep, turn), 1280, 720);
            let smaller = k1.min(k12);
            if !(smaller > 1e-9) || (k1 / k12 - 1.0).abs() < 0.08 {
                continue;
            }
            orders[usize::from(k1 < k12)] = true;
            let at = |target: f64| tiny(probe * target / smaller, deep, turn);
            let above = fitted_head_pose(&at(1.05e-9), 1280, 720);
            let want = oracle_pose(&at(1.05e-9), 1280, 720);
            assert!(want == [0.0, 0.0] || above != [0.0, 0.0], "above: {deep} {turn} {k1} {k12} {want:?}");
            assert_eq!(fitted_head_pose(&at(0.95e-9), 1280, 720), [0.0, 0.0], "below: {deep} {turn} {k1} {k12}");
        }
    }
    assert_eq!(orders, [true, true], "both orders of k1 and k1 k2 were tried");
}

/// EC-28 for crops hanging over every side and corner of a small picture, on both sides of scale 1.
#[test]
fn ec_28_crops_over_every_edge_of_the_picture() {
    let (w, h) = (23usize, 17usize);
    let rgba = picture(w, h, 77);
    let at = [-40.0f32, -2.0, -0.4, 0.0, 8.0, 16.0, 22.0, 22.6, 40.0];
    let mut n = 0;
    for &x in &at {
        for &y in &at {
            n += 1;
            for d in [0.0f32, 9.0, 87.0, 88.0, 300.0] {
                let turn = n as f32 * 0.77;
                let crop = DrawCrop::new(
                    [x - d / 2.0 * turn.cos(), y - d / 2.0 * turn.sin()],
                    [x + d / 2.0 * turn.cos(), y + d / 2.0 * turn.sin()],
                    n % 2 == 0,
                )
                .unwrap();
                if let Err(e) = check_input(&rgba, w, h, &crop) {
                    panic!("{x} {y} {d}: {e}");
                }
            }
        }
    }
}
