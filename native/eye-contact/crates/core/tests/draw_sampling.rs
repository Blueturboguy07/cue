//! EC-28 and EC-32 against the plain reference of draw_support, with crops placed on purpose:
//! inside, across each border and corner, outside, tilted, tiny and large, and levels at the ends of the range.

use cue_eye_core::*;

mod draw_support;
use draw_support::*;

const W: usize = 320;
const H: usize = 240;

/// Corner distances: scale 0.034 (tiny), just below, at and above scale 1, and 7 (large).
const DISTANCES: [f32; 6] = [3.0, 30.0, 87.0, 96.0 * 192.0 / 2.2 / 96.0, 88.0, 600.0];
const TURNS: [f32; 7] = [0.0, 0.01, 17.0, 45.0, 90.0, 135.0, 180.0];

/// Centres of the corner pair: inside, on each border, on each corner, and far outside.
fn places(w: f32, h: f32) -> Vec<[f32; 2]> {
    let mut out = vec![[w / 2.0 + 0.37, h / 2.0 - 0.21], [-900.0, -900.0], [w + 900.0, h / 2.0]];
    for x in [0.0, w / 2.0, w - 1.0] {
        for y in [0.0, h / 2.0, h - 1.0] {
            out.push([x + 0.25, y - 0.4]);
        }
    }
    out
}

fn crop(at: [f32; 2], d: f32, turn: f32, mirrored: bool) -> DrawCrop {
    let (s, c) = turn.to_radians().sin_cos();
    let half = [c * d / 2.0, s * d / 2.0];
    DrawCrop::new(
        [at[0] - half[0], at[1] - half[1]],
        [at[0] + half[0], at[1] + half[1]],
        mirrored,
    )
    .unwrap()
}

/// Random bytes, a checkerboard of 0 and 255 (cubic overshoot at both ends), and the two flat ends.
fn pictures(w: usize, h: usize) -> Vec<(&'static str, Vec<u8>)> {
    let board = (0..w * h * 4)
        .map(|n| if (n / 4 % w + n / 4 / w) % 2 == 0 { 0 } else { 255 })
        .collect();
    vec![
        ("random", picture(w, h, 11)),
        ("board", board),
        ("black", vec![0; w * h * 4]),
        ("white", vec![255; w * h * 4]),
    ]
}

fn check_input(rgba: &[u8], w: usize, h: usize, crop: &DrawCrop, what: &str) {
    let got = draw_input(rgba, w, h, crop).unwrap_or_else(|| panic!("{what}: none"));
    assert_eq!(got.len(), 3 * AREA, "{what}");
    let f = got_frame(crop);
    for v in 0..96 {
        for u in 0..192 {
            let p = f.to_picture([u as f64, v as f64]);
            for k in 0..3 {
                let raw = sample_picture(rgba, w, h, k, p, f.s < 1.0).clamp(0.0, 255.0);
                let value = f64::from(got[k * AREA + v * 192 + u]);
                let level = (value * 255.0).round();
                assert!(
                    (value - level / 255.0).abs() < 1e-6
                        && level >= (raw - 0.08).round()
                        && level <= (raw + 0.08).round(),
                    "{what} k {k} u {u} v {v}: got {value}, expected {raw}"
                );
            }
        }
    }
}

#[test]
fn ec_28_every_placement_tilt_and_size() {
    let (name, rgba) = &pictures(W, H)[0];
    for at in places(W as f32, H as f32) {
        for d in DISTANCES {
            for turn in TURNS {
                let mirrored = turn > 40.0;
                let c = crop(at, d, turn, mirrored);
                check_input(rgba, W, H, &c, &format!("{name} at {at:?} d {d} turn {turn}"));
            }
        }
    }
}

#[test]
fn ec_28_levels_at_both_ends_of_the_range() {
    for (name, rgba) in pictures(W, H) {
        for at in [[160.3, 119.6], [0.2, 0.3], [318.8, 238.9]] {
            for d in DISTANCES {
                check_input(&rgba, W, H, &crop(at, d, 23.0, false), &format!("{name} at {at:?} d {d}"));
            }
        }
    }
}

#[test]
fn ec_28_pictures_narrower_than_the_filter() {
    for (w, h) in [(1, 1), (2, 2), (3, 3), (4, 4), (5, 2), (1, 50), (50, 1), (193, 97)] {
        let rgba = picture(w, h, 5);
        for d in [1.0, 40.0, 200.0] {
            for at in [[0.0, 0.0], [w as f32 / 2.0, h as f32 / 2.0], [w as f32, h as f32]] {
                check_input(&rgba, w, h, &crop(at, d, 10.0, false), &format!("{w}x{h} d {d} {at:?}"));
            }
        }
    }
}

/// Colours below, at and above the ends, and just beside the halves where the level rounds. Exact halves are
/// left to draw_invariants.rs: EC-32 allows either level for each value, which this reference cannot follow when
/// many such values meet in one pixel.
fn colours(kind: usize) -> DrawnEye {
    let pick = [-1.0f32, -0.0, 0.0, 0.49 / 255.0, 1.51 / 255.0, 254.49 / 255.0, 1.0, 1.0001, 7.0];
    let rgb = (0..3 * AREA)
        .map(|n| match kind {
            0 => pick[(n / 192 + n) % pick.len()],
            1 => ((n % 192 + n / 192) % 2) as f32,
            _ => (n * 7919 % 1009) as f32 / 1008.0,
        })
        .collect();
    let mask = (0..AREA)
        .map(|i| match (i / 192 / 8 + i % 192 / 8 + kind) % 4 {
            0 => 0.0,
            1 => 0.0009,
            2 => 0.37,
            _ => 1.0,
        })
        .collect();
    DrawnEye { rgb, mask }
}

fn check_paste(before: &[u8], w: usize, h: usize, crop: &DrawCrop, eye: &DrawnEye, share: f32, what: &str) {
    let mut want = Allowed::of(before);
    want.paste(w, h, &got_frame(crop), &eye.rgb, &eye.mask, f64::from(share), 0.1);
    let mut after = before.to_vec();
    let changed = paste_drawn(&mut after, w, h, crop, eye, share);
    assert_eq!(changed, after != before, "{what}: return value");
    want.check(&after).unwrap_or_else(|e| panic!("{what}: {e}"));
}

#[test]
fn ec_32_every_placement_tilt_and_size() {
    let before = picture(W, H, 21);
    let eyes: Vec<DrawnEye> = (0..3).map(colours).collect();
    let mut n = 0;
    for at in places(W as f32, H as f32) {
        for d in DISTANCES {
            for turn in TURNS {
                n += 1;
                let c = crop(at, d, turn, turn > 40.0);
                let share = [1.0, 0.41][n % 2];
                check_paste(&before, W, H, &c, &eyes[n % 3], share, &format!("at {at:?} d {d} turn {turn}"));
            }
        }
    }
}

#[test]
fn ec_32_over_black_white_and_board_and_small_pictures() {
    let eyes: Vec<DrawnEye> = (0..3).map(colours).collect();
    for (w, h) in [(1, 1), (2, 3), (5, 4), (193, 97)] {
        for (name, before) in pictures(w, h) {
            for (i, eye) in eyes.iter().enumerate() {
                for d in [1.0, 87.0, 300.0] {
                    let c = crop([w as f32 / 2.0, h as f32 / 2.0], d, 31.0, i == 1);
                    check_paste(&before, w, h, &c, eye, 1.0, &format!("{name} {w}x{h} d {d} eye {i}"));
                }
            }
        }
    }
}
