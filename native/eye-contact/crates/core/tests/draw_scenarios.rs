//! The drawing as a viewer meets it, frame by frame through the public functions.
//! The first scenarios draw single frames; those in `Call` keep the memory, the steadiness and the
//! policy from frame to frame, as the engine does (EC-34, EC-36, EC-37).

use cue_eye_core::*;

mod draw_support;
use draw_support::*;

const W: usize = 640;
const H: usize = 360;

/// A face in front of the camera: where the eyes are and how wide they look.
#[derive(Clone, Copy)]
struct Face {
    at: [f32; 2],
    width: f32,
}

impl Face {
    /// [inner, outer] of the person's left and right eye.
    fn corners(self) -> [[[f32; 2]; 2]; 2] {
        let [x, y] = self.at;
        let w = self.width;
        [
            [[x + 0.75 * w, y], [x + 1.75 * w, y]],
            [[x - 0.75 * w, y], [x - 1.75 * w, y]],
        ]
    }
}

/// Lid points whose opening, over the corner distance, is `opening`.
fn lids(c: [[f32; 2]; 2], opening: f32) -> [[[f32; 2]; 2]; 3] {
    let d = c[1][0] - c[0][0];
    std::array::from_fn(|j| {
        let x = c[0][0] + d * (j + 1) as f32 / 4.0;
        let half = d.abs() * opening / 2.0;
        [[x, c[0][1] - half], [x, c[0][1] + half]]
    })
}

struct Shot {
    before: Vec<u8>,
    after: Vec<u8>,
    crops: [DrawCrop; 2],
}

impl Shot {
    /// The share of the pixels within a third of an eye width of an eye's middle that changed.
    fn painted(&self, i: usize) -> f64 {
        let c = &self.crops[i];
        let r = c.scale * 96.0 / 2.2 * 0.33;
        let (mut hit, mut all) = (0.0, 0.0);
        for y in 0..H {
            for x in 0..W {
                if (x as f32 - c.center[0]).hypot(y as f32 - c.center[1]) <= r {
                    let n = (y * W + x) * 4;
                    all += 1.0;
                    if self.before[n..n + 3] != self.after[n..n + 3] {
                        hit += 1.0;
                    }
                }
            }
        }
        hit / all
    }

    /// Every byte outside both crops' rectangles, grown by one crop pixel, and every alpha, is as before.
    fn outside_untouched(&self) {
        let frames = [got_frame(&self.crops[0]), got_frame(&self.crops[1])];
        for y in 0..H {
            for x in 0..W {
                let n = (y * W + x) * 4;
                assert_eq!(self.before[n + 3], self.after[n + 3], "alpha at {x} {y}");
                if self.before[n..n + 3] == self.after[n..n + 3] {
                    continue;
                }
                let inside = frames.iter().any(|f| {
                    let q = f.to_crop([x as f64, y as f64]);
                    (-1.001..=192.001).contains(&q[0]) && (-1.001..=96.001).contains(&q[1])
                });
                assert!(inside, "pixel {x} {y} changed outside both eyes");
            }
        }
    }
}

/// An oval in the middle of the crop, where the iris goes, drawn bright green.
fn answer(strength: f32) -> DrawnEye {
    let mut eye = solid([0.0, 1.0, 0.0], 0.0);
    for v in 0..96 {
        for u in 0..192 {
            let r = ((u as f32 - 96.0) / 60.0).hypot((v as f32 - 52.0) / 30.0);
            if r < 1.0 {
                eye.mask[v * 192 + u] = strength;
            }
        }
    }
    eye
}

/// One frame as the app would run it, without gate memory.
fn frame(face: Face, opening: [f32; 2], strength: [f32; 2], seed: u64) -> Shot {
    let mut before = vec![0u8; W * H * 4];
    let mut s = seed;
    for p in before.chunks_mut(4) {
        let n = (rand(&mut s) % 40) as u8;
        p.copy_from_slice(&[150 + n, 110 + n, 90 + n, 255]);
    }
    let corners = face.corners();
    let ear: [f32; 2] = std::array::from_fn(|i| {
        eye_aspect_ratio(corners[i][0], corners[i][1], lids(corners[i], opening[i]))
    });
    let crop = |i: usize| DrawCrop::new(corners[i][0], corners[i][1], i == 1).unwrap();
    let inputs: [Vec<f32>; 2] =
        std::array::from_fn(|i| draw_input(&before, W, H, &crop(i)).unwrap());
    let mut after = before.clone();
    let changed = compose_drawn(
        &mut after,
        W,
        H,
        [crop(0), crop(1)],
        [&inputs[0], &inputs[1]],
        [answer(strength[0]), answer(strength[1])],
        ear,
        1.0,
        None,
    )
    .unwrap();
    assert_eq!(changed, before != after);
    let shot = Shot {
        before,
        after,
        crops: [crop(0), crop(1)],
    };
    shot.outside_untouched();
    shot
}

const FACE: Face = Face {
    at: [320.0, 160.0],
    width: 60.0,
};

#[test]
fn a_blink_is_never_painted_open() {
    // Normal blink (4 frames down), slow blink (40 frames down and a second shut).
    for (down, shut) in [(4usize, 2usize), (40, 30)] {
        let mut openings = vec![0.28f32; 5];
        openings.extend((1..=down).map(|k| 0.28 - 0.27 * k as f32 / down as f32));
        openings.extend(std::iter::repeat_n(0.01, shut));
        openings.extend((1..=down).map(|k| 0.01 + 0.27 * k as f32 / down as f32));
        openings.extend([0.28; 5]);
        for (n, &o) in openings.iter().enumerate() {
            let shot = frame(FACE, [o, o], [0.9, 0.9], n as u64);
            for i in 0..2 {
                if o < 0.06 {
                    assert_eq!(
                        shot.painted(i),
                        0.0,
                        "frame {n}: a shut eye was painted (opening {o})"
                    );
                } else if o > 0.15 {
                    assert!(
                        shot.painted(i) > 0.9,
                        "frame {n}: an open eye was not drawn (opening {o})"
                    );
                }
            }
            if o < 0.06 {
                assert_eq!(
                    shot.before, shot.after,
                    "frame {n}: shut eyes change nothing"
                );
            }
        }
    }
}

#[test]
fn a_wink_leaves_the_shut_eye_alone_and_draws_the_other() {
    for shut in 0..2 {
        for (n, o) in [0.28f32, 0.18, 0.05, 0.0, 0.05, 0.28]
            .into_iter()
            .enumerate()
        {
            let mut opening = [0.28f32; 2];
            opening[shut] = o;
            let shot = frame(FACE, opening, [0.9, 0.9], n as u64);
            assert!(
                shot.painted(1 - shut) > 0.9,
                "the open eye of a wink, frame {n}"
            );
            if o < 0.06 {
                assert_eq!(shot.painted(shut), 0.0, "the shut eye of a wink, frame {n}");
            } else if o > 0.15 {
                assert!(shot.painted(shut) > 0.9);
            }
        }
    }
}

#[test]
fn one_eye_in_shadow_is_drawn_as_strongly_as_the_other() {
    // The model is faint on the right eye: its mask is raised toward the other eye's.
    for faint in 0..2 {
        let mut strength = [0.9f32; 2];
        strength[faint] = 0.3;
        let shot = frame(FACE, [0.25, 0.25], strength, 11);
        let n = |i: usize| {
            let c = shot.crops[i].to_picture([96.0, 52.0]);
            (c[1].round() as usize * W + c[0].round() as usize) * 4 + 1
        };
        let (a, b) = (
            f64::from(shot.after[n(faint)]),
            f64::from(shot.after[n(1 - faint)]),
        );
        assert!((a - b).abs() <= 3.0, "faint eye {a}, other {b}");
        // With almost nothing for one eye neither is drawn, so the gaze stays a pair.
        strength[faint] = 0.0;
        let shot = frame(FACE, [0.25, 0.25], strength, 12);
        assert_eq!(shot.before, shot.after);
    }
}

#[test]
fn moving_closer_to_the_camera_keeps_both_eyes_drawn() {
    let mut corners = [CornerSteady::default(), CornerSteady::default()];
    for n in 0..24u64 {
        // From a small face (crop sampled cubically) to a large one (bilinear).
        let width = 16.0 + n as f32 * 4.5;
        let face = Face {
            at: [320.0, 170.0],
            width,
        };
        for (i, hold) in corners.iter_mut().enumerate() {
            let raw = face.corners()[i];
            let held = hold.step(n * 33, raw);
            for c in 0..2 {
                let lag = (held[c][0] - raw[c][0]).hypot(held[c][1] - raw[c][1]);
                assert!(
                    lag <= 0.02 * width + 1e-3,
                    "frame {n}: the crop trails by {lag} px"
                );
            }
        }
        let shot = frame(face, [0.25, 0.25], [0.9, 0.9], n);
        for i in 0..2 {
            assert!(shot.painted(i) > 0.9, "frame {n} width {width}");
        }
    }
}

#[test]
fn a_face_at_the_edge_of_the_picture_is_drawn_where_it_is_seen() {
    for at in [
        [40.0f32, 20.0],
        [630.0, 350.0],
        [-30.0, 160.0],
        [2000.0, 2000.0],
    ] {
        let shot = frame(Face { at, width: 60.0 }, [0.25, 0.25], [0.9, 0.9], 4);
        if at == [2000.0, 2000.0] {
            assert_eq!(shot.before, shot.after);
        }
    }
}

#[test]
fn landmark_noise_on_a_still_face_is_held_and_a_found_face_starts_fresh() {
    let mut corner = CornerSteady::default();
    let mut pose = PoseSteady::default();
    let raw_corners = FACE.corners()[0];
    let mut s = 77u64;
    let mut noise = move || (rand(&mut s) % 1001) as f32 / 1000.0 - 0.5;
    let (mut raw_path, mut held_path) = (0.0f32, 0.0f32);
    let mut last: Option<[f32; 2]> = None;
    let mut last_raw = raw_corners[0];
    for n in 0..900u64 {
        // Under 0.3 px of shake on a 60 px eye, a quarter of the 1.2 px that counts as movement.
        let raw = raw_corners.map(|p| [p[0] + noise() * 0.4, p[1] + noise() * 0.4]);
        let held = corner.step(n * 33, raw);
        let head = pose.step(n * 33, [3.0 + noise(), -2.0 + noise()]);
        assert!((head[0] - 3.0).abs() <= 0.5001 && (head[1] + 2.0).abs() <= 0.5001);
        if let Some(prev) = last {
            held_path += (held[0][0] - prev[0]).hypot(held[0][1] - prev[1]);
            raw_path += (raw[0][0] - last_raw[0]).hypot(raw[0][1] - last_raw[1]);
        }
        last = Some(held[0]);
        last_raw = raw[0];
    }
    assert!(
        held_path < 0.5 * raw_path,
        "shake {held_path} px held against {raw_path} px raw"
    );
    // The face is lost for a second and comes back slightly elsewhere: no trace of the old place.
    let back = raw_corners.map(|p| [p[0] + 0.3, p[1]]);
    assert_eq!(corner.step(900 * 33 + 1000, back), back);
    assert_eq!(pose.step(900 * 33 + 1000, [3.4, -2.0]), [3.4, -2.0]);
    corner.reset();
    pose.reset();
    assert_eq!(corner.step(900 * 33 + 1033, raw_corners), raw_corners);
    assert_eq!(pose.step(900 * 33 + 1033, [3.0, -2.0]), [3.0, -2.0]);
}

#[test]
fn a_nodding_and_turning_head_is_followed() {
    let mut pose = PoseSteady::default();
    for n in 0..120u64 {
        let yaw = 25.0 * (n as f64 / 19.0).sin();
        let pitch = 15.0 * (n as f64 / 31.0).sin();
        let points = face([yaw, pitch, 0.0], [0.0, 0.0, 55.0], W, H, &[0.0; 99]);
        let raw = fitted_head_pose(&points, W, H);
        let held = pose.step(n * 33, raw);
        assert!(
            (f64::from(held[0]) - yaw).abs() < 6.0,
            "frame {n}: yaw {yaw} seen as {held:?}"
        );
        assert!(
            (f64::from(held[1]) - pitch).abs() < 6.0,
            "frame {n}: pitch {pitch} seen as {held:?}"
        );
        let mirrored = draw_head_pose(held, true);
        assert_eq!(mirrored, [-held[0], held[1]]);
    }
}

// ---------------------------------------------------------------------------------------------------
// A call, frame by frame, with everything that is remembered.

const CW: usize = 320;
const CH: usize = 180;
const EYE: f32 = 30.0;

const PERSON: Face = Face {
    at: [160.0, 90.0],
    width: EYE,
};

#[derive(Debug, Clone, Copy, PartialEq)]
enum Seen {
    /// The eye shows the drawn eye.
    Drawn,
    /// The eye is the camera's own, byte for byte.
    Own,
    /// Anything between: a mix of both.
    Mixed,
}

struct Call {
    policy: Policy,
    gate: DrawGate,
    corners: [CornerSteady; 2],
    t: u64,
    noise: u64,
    /// The strength the policy gave the last frame.
    sigma: f32,
    /// How strongly the model answers, by eye and nudge.
    model: fn(usize, usize) -> f32,
}

impl Call {
    fn new(model: fn(usize, usize) -> f32) -> Self {
        let mut policy = Policy::new();
        policy.set_enabled(true);
        policy.set_two_state(true);
        Call {
            policy,
            gate: DrawGate::default(),
            corners: Default::default(),
            t: 1000,
            noise: 99,
            sigma: 0.0,
            model,
        }
    }

    /// A call that has run for a second with these lids, so that the correction is fully on.
    fn settled(opening: f32) -> Self {
        let mut call = Call::new(|_, _| 1.0);
        for _ in 0..30 {
            call.frame([opening; 2], 0.0);
        }
        assert_eq!(call.sigma, 1.0);
        call
    }

    /// A number in [-1, 1].
    fn jitter(&mut self) -> f32 {
        (rand(&mut self.noise) % 2001) as f32 / 1000.0 - 1.0
    }

    /// One camera frame: these lid openings, looking this far to the side. What each eye shows.
    fn frame(&mut self, opening: [f32; 2], gaze: f32) -> [Seen; 2] {
        self.t += 33;
        let mut before = vec![0u8; CW * CH * 4];
        for p in before.chunks_mut(4) {
            p.copy_from_slice(&[150, 110, 90, 255]);
        }
        let real = PERSON.corners();
        let decision = self.policy.step(&Observation {
            t_ms: self.t,
            face: true,
            gaze_deg: [gaze, 0.0],
            head_deg: [0.0; 3],
            openness: [1.0; 2],
            quality: 1.0,
        });
        self.sigma = decision.strength;
        if !(self.sigma > 0.0) {
            // EC-34: the model is not run and everything is forgotten.
            self.gate = DrawGate::default();
            self.corners = Default::default();
            return [Seen::Own; 2];
        }
        let held: [[[f32; 2]; 2]; 2] =
            std::array::from_fn(|i| self.corners[i].step(self.t, real[i]));
        let ear: [f32; 2] = std::array::from_fn(|i| {
            eye_aspect_ratio(held[i][0], held[i][1], lids(held[i], opening[i]))
        });
        let nudges = self.gate.crop_nudges();
        let crop = |i: usize| {
            DrawCrop::new(held[i][0], held[i][1], i == 1)
                .unwrap()
                .nudged(CROP_NUDGES[nudges[i]])
        };
        let inputs: [Vec<f32>; 2] =
            std::array::from_fn(|i| draw_input(&before, CW, CH, &crop(i)).unwrap());
        let strength = self.sigma.min(1.0);
        let eyes: [DrawnEye; 2] =
            std::array::from_fn(|i| answer((self.model)(i, nudges[i]) * strength));
        let mut after = before.clone();
        compose_drawn(
            &mut after,
            CW,
            CH,
            [crop(0), crop(1)],
            [&inputs[0], &inputs[1]],
            eyes,
            ear,
            self.sigma,
            Some(&mut self.gate),
        )
        .unwrap();
        std::array::from_fn(|i| {
            let mid = [(real[i][0][0] + real[i][1][0]) / 2.0, real[i][0][1]];
            let (mut full, mut own, mut all) = (0, 0, 0);
            for y in 0..CH {
                for x in 0..CW {
                    if (x as f32 - mid[0]).hypot(y as f32 - mid[1]) <= 0.2 * EYE {
                        let n = (y * CW + x) * 4;
                        all += 1;
                        own += usize::from(before[n..n + 4] == after[n..n + 4]);
                        full += usize::from(after[n..n + 3] == [0, 255, 0]);
                    }
                }
            }
            if own == all {
                Seen::Own
            } else if full == all {
                Seen::Drawn
            } else {
                Seen::Mixed
            }
        })
    }
}

const BOTH: [Seen; 2] = [Seen::Drawn; 2];
const NEITHER: [Seen; 2] = [Seen::Own; 2];

/// Lid openings of one blink from `open`: `down` frames closing, `shut` frames at 0.01, `down` back.
fn blink(open: f32, down: usize, shut: usize) -> Vec<f32> {
    let lid = |k: usize| open - (open - 0.01) * k as f32 / down as f32;
    (1..=down)
        .map(lid)
        .chain(std::iter::repeat_n(0.01, shut))
        .chain((0..down).rev().map(lid))
        .collect()
}

#[test]
fn a_minute_of_reading_with_narrow_lids_is_drawn_in_every_open_frame() {
    for usual in [0.085f32, 0.11, 0.13] {
        let mut call = Call::settled(usual);
        let mut lids_now: Vec<f32> = vec![];
        for n in 0..1800 {
            if n % 120 == 100 {
                lids_now = blink(usual, 3, 2);
                lids_now.reverse();
            }
            let blinking = lids_now.pop();
            let open = blinking.unwrap_or(usual + 0.006 * call.jitter());
            // The eyes move along the lines of a page.
            let gaze = 6.0 * ((n % 90) as f32 / 45.0 - 1.0);
            let seen = call.frame([open; 2], gaze);
            if open < 0.059 {
                assert_eq!(seen, NEITHER, "usual {usual}, frame {n}, lids {open}");
            } else if blinking.is_none() {
                assert_eq!(seen, BOTH, "usual {usual}, frame {n}, lids {open}");
            }
        }
    }
}

#[test]
fn wide_eyes_are_left_alone_when_half_shut_and_drawn_again_at_once() {
    let mut call = Call::settled(0.4);
    for n in 0..600 {
        assert_eq!(call.frame([0.4; 2], 0.0), BOTH, "frame {n}");
    }
    // Half shut for these eyes, though a narrow eye would be open here.
    for n in 0..10 {
        assert_eq!(call.frame([0.11; 2], 0.0), NEITHER, "frame {n}");
    }
    assert_eq!(call.frame([0.4; 2], 0.0), BOTH);
    for n in 0..30 {
        assert_eq!(call.frame([0.2; 2], 0.0), BOTH, "frame {n}");
    }
}

#[test]
fn lids_lowering_slowly_switch_the_drawing_off_once_and_on_once() {
    for usual in [0.2f32, 0.3, 0.4] {
        let mut call = Call::settled(usual);
        for _ in 0..300 {
            call.frame([usual; 2], 0.0);
        }
        let down = (0..=300).map(|k| usual - (usual - 0.02) * k as f32 / 300.0);
        let path: Vec<f32> = down
            .clone()
            .chain(down.rev())
            .collect();
        let mut was = BOTH;
        let mut switches = vec![];
        for (n, &o) in path.iter().enumerate() {
            let seen = call.frame([o; 2], 0.0);
            assert!(!seen.contains(&Seen::Mixed), "frame {n}: {seen:?}");
            assert_eq!(seen[0], seen[1], "frame {n}: the eyes part");
            if o < 0.06 {
                assert_eq!(seen, NEITHER, "frame {n}: lids {o}");
            }
            if seen != was {
                switches.push((n, o, seen));
                was = seen;
            }
        }
        assert_eq!(switches.len(), 2, "usual {usual}: {switches:?}");
        assert!(switches[0].1 >= 0.055 && switches[0].1 <= 0.13, "{switches:?}");
        assert!(switches[1].1 >= 0.06 && switches[1].1 <= 0.141, "{switches:?}");
    }
}

#[test]
fn normal_slow_and_one_sided_blinks_show_the_shut_eye_as_it_is() {
    // (frames to close, frames shut): a normal blink and a slow one, under a second in all.
    for (down, shut) in [(3usize, 2usize), (10, 8)] {
        for which in [[true, true], [true, false], [false, true]] {
            let mut call = Call::settled(0.28);
            for round in 0..5 {
                for (n, &o) in blink(0.28, down, shut).iter().enumerate() {
                    let opening = which.map(|w| if w { o } else { 0.28 });
                    let level = call.gate.level;
                    let seen = call.frame(opening, 0.0);
                    for i in 0..2 {
                        // EC-30: a frame in which a blink's eye is judged closed teaches nothing.
                        if call.gate.closed[i] {
                            assert_eq!(call.gate.level[i], level[i], "frame {n}: a shut lid was learned");
                        }
                        let at = format!("{down}/{shut} {which:?} round {round} frame {n} lids {o}");
                        if opening[i] < 0.06 {
                            assert_eq!(seen[i], Seen::Own, "{at}");
                        } else if opening[i] > 0.15 {
                            assert_eq!(seen[i], Seen::Drawn, "{at}");
                        }
                        assert_ne!(seen[i], Seen::Mixed, "{at}");
                    }
                }
                for n in 0..20 {
                    assert_eq!(call.frame([0.28; 2], 0.0), BOTH, "after round {round}, frame {n}");
                }
                // The half open frames of a blink are open frames and move the level a little (1/60
                // each). It must not run away.
                for level in call.gate.level {
                    assert!((0.2..=0.281).contains(&level), "after round {round}: level {level}");
                }
            }
        }
    }
}

#[test]
fn a_slow_wink_of_three_seconds_never_paints_the_shut_eye() {
    let mut call = Call::settled(0.28);
    for n in 0..90 {
        assert_eq!(call.frame([0.01, 0.28], 0.0), [Seen::Own, Seen::Drawn], "frame {n}");
    }
    assert_eq!(call.frame([0.28; 2], 0.0), BOTH);
}

/// EC-30's noise promise: of 200 seeded runs of 600 frames at `x` plus uniform noise of 0.004, each eye and
/// frame on its own, at most 10 may switch more than twice. The eyes have first settled at `usual`.
fn flickering_runs(usual: f32, x: impl Fn(f32) -> f32) -> usize {
    let mut settled = DrawGate::default();
    for _ in 0..1800 {
        shared_gate([usual; 2], [0.3, 0.3], Some(&mut settled));
    }
    assert!((settled.level[0] - usual).abs() < 1e-3 && !settled.closed[0], "not settled at {usual}");
    let x = x(settled.level[0]);
    (0..200u64)
        .filter(|seed| {
            let mut gate = DrawGate::default();
            gate.level = settled.level;
            gate.edits = settled.edits;
            gate.pair = settled.pair;
            let mut noise = 0x9e37_79b9_7f4a_7c15u64.wrapping_mul(seed + 1) | 1;
            let (mut shut, mut switches) = (false, 0);
            for n in 0..600 {
                let ear: [f32; 2] = std::array::from_fn(|_| {
                    x + 0.004 * ((rand(&mut noise) % 2_000_001) as f32 / 1_000_000.0 - 1.0)
                });
                let got = shared_gate(ear, [0.3, 0.3], Some(&mut gate));
                let now = gate.closed[0] || gate.closed[1];
                if ear.iter().any(|&e| e < 0.06) {
                    assert!(now, "seed {seed} frame {n}: lids {ear:?} are drawn: {:?}", got.map(seen));
                }
                switches += usize::from(now != shut);
                shut = now;
            }
            switches > 2
        })
        .count()
}

const USUAL: [f32; 6] = [0.1, 0.2, 0.25, 0.3, 0.4, 0.6];

#[test]
fn ec_30_landmark_noise_around_the_closed_limit_does_not_flicker() {
    let runs = USUAL.map(|u| (u, flickering_runs(u, closed_limit)));
    assert!(runs.iter().all(|&(_, n)| n <= 10), "(usual opening, runs of 200 with over 2 switches): {runs:?}");
}

#[test]
fn ec_30_landmark_noise_around_the_floor_does_not_flicker() {
    let runs = USUAL.map(|u| (u, flickering_runs(u, |_| 0.06)));
    assert!(runs.iter().all(|&(_, n)| n <= 10), "(usual opening, runs of 200 with over 2 switches): {runs:?}");
}

#[test]
fn a_narrower_eyed_person_takes_the_seat_and_is_drawn_within_two_seconds() {
    for narrow in [0.065f32, 0.09, 0.11, 0.128] {
        let mut call = Call::settled(0.4);
        for _ in 0..600 {
            call.frame([0.4; 2], 0.0);
        }
        let mut drawn_from = None;
        for n in 0..300 {
            let seen = call.frame([narrow; 2], 0.0);
            assert!(!seen.contains(&Seen::Mixed), "frame {n}");
            if seen == BOTH {
                drawn_from.get_or_insert(n);
            } else {
                assert_eq!(seen, NEITHER, "frame {n}");
                assert_eq!(drawn_from, None, "narrow {narrow}: lost again at frame {n}");
            }
        }
        assert!(drawn_from.is_some_and(|n| n <= 60), "narrow {narrow}: {drawn_from:?}");
    }
}

#[test]
fn eyes_resting_shut_for_ten_seconds_stay_as_they_are() {
    for shut in [0.0f32, 0.02, 0.055] {
        let mut call = Call::settled(0.28);
        let level = call.gate.level;
        for n in 0..300 {
            assert_eq!(call.frame([shut; 2], 0.0), NEITHER, "lids {shut} frame {n}");
        }
        assert_eq!(call.gate.level, level, "shut eyes teach nothing");
        assert_eq!(call.frame([0.28; 2], 0.0), BOTH, "drawn in the first open frame");
    }
}

#[test]
fn looking_slowly_away_and_back_switches_once_each_way_and_never_rests_half_on() {
    for seed in [5u64, 6, 7, 8] {
        let mut call = Call::settled(0.28);
        call.noise = seed;
        // Out to 30 degrees over eight seconds, a rest, and back, with 1.5 degrees of noise.
        let path = (0..240)
            .map(|k| 30.0 * k as f32 / 240.0)
            .chain(std::iter::repeat_n(30.0, 60))
            .chain((0..240).rev().map(|k| 30.0 * k as f32 / 240.0))
            .chain(std::iter::repeat_n(0.0, 60));
        let mut strengths = vec![call.sigma];
        for gaze in path {
            let gaze = gaze + 1.5 * call.jitter();
            let seen = call.frame([0.28; 2], gaze);
            strengths.push(call.sigma);
            if call.sigma == 1.0 {
                assert_eq!(seen, BOTH);
            } else if call.sigma == 0.0 {
                assert_eq!(seen, NEITHER);
            }
        }
        // Runs of frames between off and full.
        let mut runs = vec![];
        let mut run = 0;
        for pair in strengths.windows(2) {
            if pair[1] > 0.0 && pair[1] < 1.0 {
                run += 1;
                assert_ne!(pair[0], pair[1], "seed {seed}: rests half on at {}", pair[1]);
            } else if run > 0 {
                runs.push((run, pair[1]));
                run = 0;
            }
        }
        assert_eq!(run, 0);
        // One fade to off (4 frames at 30 a second) and one to full (8 frames).
        assert_eq!(runs.iter().map(|r| r.1).collect::<Vec<_>>(), [0.0, 1.0], "seed {seed}: {runs:?}");
        assert!(runs[0].0 <= 3 && runs[1].0 <= 7, "seed {seed}: {runs:?}");
        assert_eq!(*strengths.last().unwrap(), 1.0);
    }
}

#[test]
fn an_eye_the_model_misses_is_found_at_another_crop_and_stays() {
    // The right eye gets nothing from the plain crop or the lower one, but works from the higher one.
    let mut call = Call::new(|eye, nudge| if eye == 1 && nudge != 2 { 0.0 } else { 1.0 });
    let seen: Vec<_> = (0..60).map(|_| call.frame([0.28; 2], 0.0)).collect();
    let first = seen.iter().position(|&s| s == BOTH).expect("drawn in the end");
    // 100 ms before the policy turns on, 8 frames of fading in, then one look and its retry.
    assert!(first < 20, "drawn only from frame {first}");
    assert!(seen[first..].iter().all(|&s| s == BOTH), "{:?}", &seen[first..]);
    assert!(seen.iter().all(|s| s[0] == s[1]), "never one eye alone: {seen:?}");
    assert_eq!(call.gate.nudge, [0, 2]);
}

#[test]
fn an_eye_that_is_faint_for_four_frames_gets_a_second_look() {
    // Faint from the plain crop, full from the lower one.
    let mut call = Call::new(|eye, nudge| if eye == 0 && nudge == 0 { 0.3 } else { 1.0 });
    let mut used = vec![];
    for _ in 0..30 {
        used.push(call.gate.crop_nudges());
        let seen = call.frame([0.28; 2], 0.0);
        // The weak answer is raised to the other one's, so both eyes show together.
        assert_eq!(seen[0] == Seen::Own, seen[1] == Seen::Own, "{seen:?}");
    }
    assert_eq!(call.gate.nudge, [1, 0]);
    let first = used.iter().position(|&n| n != [0, 0]).expect("a second look");
    assert!(used[first..].iter().all(|&n| n == [1, 0]), "{used:?}");
}

#[test]
fn an_eye_the_model_never_answers_is_never_drawn_alone() {
    let mut call = Call::new(|eye, _| if eye == 1 { 0.0 } else { 1.0 });
    let mut looks = 0;
    for n in 0..600 {
        let seen = call.frame([0.28; 2], 0.0);
        assert_eq!(seen, NEITHER, "frame {n}");
        looks += usize::from(call.gate.look.is_some());
    }
    // One in 16 frames once the looks have backed off, not one in every frame.
    assert!((20..=60).contains(&looks), "{looks} looks in 600 frames");
}
