use cue_eye_core::{
    Advice, AdviceTracker, Context, Decision, EyeRoi, Flow, Image, LensRest, LensSetup,
    Observation, Policy, SetupState, Steady, apply_warp, geometric_flow, limit_flow, shared_offset,
    trained_head_pose,
};

const EPS: f32 = 2e-6;
const RATES: [u64; 3] = [24, 30, 60];

struct Call {
    policy: Policy,
    fps: u64,
    frame: u64,
    last: Option<(Observation, Decision)>,
}

impl Call {
    fn new(fps: u64) -> Self {
        Self {
            policy: Policy::new(),
            fps,
            frame: 0,
            last: None,
        }
    }

    fn now(&self) -> u64 {
        self.last.map_or(0, |(o, _)| o.t_ms)
    }

    fn next_time(&self) -> u64 {
        let jitter = [0, 2, -1, 1, -2, 0, 1][self.frame as usize % 7];
        ((self.frame * 1_000 / self.fps) as i64 + jitter) as u64
    }

    fn frame(&mut self, mut o: Observation) -> Decision {
        o.t_ms = self.next_time();
        self.frame += 1;
        let next = self.policy.step(&o);
        if let Some((last, previous)) = self.last {
            let dt = (o.t_ms - last.t_ms) as f32;
            let change = next.strength - previous.strength;
            assert!(
                (-0.008 * dt - EPS..=0.004 * dt + EPS).contains(&change),
                "{} fps, {} ms: strength changed by {change}",
                self.fps,
                o.t_ms
            );
            // With stable, open lids the viewer sees the same ramp in each eye.
            for eye in 0..2 {
                if last.openness[eye] >= 0.5 && o.openness[eye] >= 0.5 {
                    assert!((next.eye[eye] - previous.eye[eye] - change).abs() <= EPS);
                }
            }
        }
        for (openness, eye) in o.openness.into_iter().zip(next.eye) {
            assert!((0.0..=next.strength + EPS).contains(&eye));
            if openness <= 0.25 {
                assert_eq!(
                    eye, 0.0,
                    "{} fps, {} ms: closed eye corrected",
                    self.fps, o.t_ms
                );
            }
        }
        self.last = Some((o, next));
        next
    }

    fn hold(&mut self, ms: u64, o: Observation) -> Decision {
        let end = self.now() + ms;
        while self.now() < end {
            self.frame(o);
        }
        self.last.expect("hold requires at least one frame").1
    }

    fn context(&mut self, context: Context) {
        self.policy.set_context(context, self.now());
    }

    fn warm(&mut self, o: Observation) {
        self.policy.set_enabled(true);
        let d = self.hold(1_000, o);
        assert!((d.strength - 1.0).abs() <= EPS);
    }
}

fn reading() -> Observation {
    Observation {
        t_ms: 0,
        face: true,
        gaze_deg: [5.0, -10.0],
        head_deg: [1.0, -2.0, 3.0],
        openness: [1.0, 1.0],
        quality: 0.95,
    }
}

#[test]
fn reading_a_line_stays_corrected_across_reading_saccades() {
    for fps in RATES {
        let mut call = Call::new(fps);
        call.warm(reading());
        for _ in 0..3 {
            for yaw in [-10.0, -7.0, -2.0, 2.0, 6.0, 10.0] {
                let d = call.hold(
                    110,
                    Observation {
                        gaze_deg: [yaw, -10.0],
                        ..reading()
                    },
                );
                assert!((d.eye[0] - 1.0).abs() <= EPS && (d.eye[1] - 1.0).abs() <= EPS);
            }
        }
    }
}

#[test]
fn blink_while_reading_shows_real_lids_then_recovers() {
    for fps in RATES {
        let mut call = Call::new(fps);
        call.warm(reading());
        let down = call.frame(Observation {
            openness: [0.38, 0.4],
            ..reading()
        });
        assert!(down.eye[0] > 0.0 && down.eye[0] < down.eye[1] && down.eye[1] < 1.0);
        let shut = call.hold(
            85,
            Observation {
                openness: [0.1, 0.15],
                ..reading()
            },
        );
        assert_eq!(shut.eye, [0.0; 2]);
        let up = call.frame(reading());
        assert!((up.eye[0] - 1.0).abs() <= EPS && (up.eye[1] - 1.0).abs() <= EPS);
    }
}

#[test]
fn hand_crossing_for_80_and_600_ms() {
    for fps in RATES {
        for duration in [80, 600] {
            let mut call = Call::new(fps);
            call.warm(reading());
            let absent = Observation {
                face: false,
                quality: 0.0,
                ..reading()
            };
            let last_seen = call.now();
            let mut previous = 1.0 + EPS;
            let mut last_positive = 0;
            // Visibility switches at the first capture at or after physical removal.
            loop {
                let age = call.next_time() - last_seen;
                if age >= duration {
                    break;
                }
                let d = call.frame(absent);
                if age <= 100 {
                    assert!((d.strength - 1.0).abs() <= EPS);
                }
                if d.strength > EPS {
                    last_positive = age;
                }
                assert!(d.strength <= previous);
                previous = d.strength;
                // At the lower rates some capture gaps exceed EC-6's 34 ms
                // condition. At 60 fps the 260 ms deadline applies.
                if fps == 60 && age >= 260 {
                    assert_eq!(d.eye, [0.0; 2]);
                }
            }
            if duration == 600 {
                assert!(last_positive >= 1);
                assert_eq!(
                    previous, 0.0,
                    "{fps} fps: still correcting at the end of the occlusion"
                );
            }
            let first_visible = call.frame(reading());
            if duration == 80 {
                assert!((first_visible.strength - 1.0).abs() <= EPS);
            } else {
                assert!(first_visible.strength > 0.0 && first_visible.strength < 1.0);
            }
            assert!((call.hold(1_000, reading()).strength - 1.0).abs() <= EPS);
        }
    }
}

#[test]
fn second_monitor_shows_real_eyes_then_ramps_back() {
    for fps in RATES {
        let mut call = Call::new(fps);
        call.warm(reading());
        let away = Observation {
            gaze_deg: [32.0, -6.0],
            head_deg: [34.0, 6.0, 1.0],
            ..reading()
        };
        let first = call.frame(away);
        assert!(first.strength > 0.0 && first.strength < 1.0);
        assert_eq!(call.hold(900, away).eye, [0.0; 2]);
        let first_back = call.frame(reading());
        assert!(first_back.strength > 0.0 && first_back.strength < 1.0);
        assert!((call.hold(900, reading()).strength - 1.0).abs() <= EPS);
    }
}

#[test]
fn asked_then_answering_holds_the_wider_range() {
    for fps in RATES {
        let mut call = Call::new(fps);
        let o = Observation {
            gaze_deg: [0.0, -18.0],
            ..reading()
        };
        call.policy.set_enabled(true);
        call.context(Context::Listening);
        let listening = call.hold(1_000, o).strength;
        assert!(listening > 0.0 && listening < 0.75);
        call.context(Context::Asked);
        assert!((call.hold(1_000, o).strength - 1.0).abs() <= EPS);
        call.context(Context::Speaking);
        for _ in 0..fps {
            assert!((call.frame(o).strength - 1.0).abs() <= EPS);
        }
    }
}

#[test]
fn context_without_followup_lets_more_real_gaze_through() {
    for fps in RATES {
        let mut call = Call::new(fps);
        let o = Observation {
            gaze_deg: [0.0, -18.0],
            ..reading()
        };
        call.context(Context::Asked);
        call.warm(o);
        assert!((call.hold(7_000 - call.now(), o).strength - 1.0).abs() <= EPS);
        assert!(call.hold(2_000, o).strength < 0.75);
        assert!(matches!(
            call.policy.context_at(call.now()),
            Context::Listening
        ));
        let after = call.hold(2_000, o);
        assert!(after.strength < 0.75);
        assert!(matches!(call.policy.context_at(call.now()), Context::Idle));
    }
}

#[test]
fn speaking_refreshes_keep_full_correction_for_a_30_second_answer() {
    for fps in RATES {
        let mut call = Call::new(fps);
        let mut o = Observation {
            gaze_deg: [0.0, -17.0],
            ..reading()
        };
        call.context(Context::Asked);
        call.warm(o);
        let start = call.now();
        let mut refresh = 0;
        let mut blink_frames = 0;
        while call.now() < start + 30_000 {
            let elapsed = call.now() - start;
            if elapsed >= refresh {
                call.context(Context::Speaking);
                refresh += 2_000;
            }
            let blink = (1_500..1_615).contains(&(elapsed % 3_000));
            o.openness = if blink { [0.10, 0.15] } else { [1.0; 2] };
            let d = call.frame(o);
            assert!((d.strength - 1.0).abs() <= EPS, "{fps} fps, {elapsed} ms");
            if blink {
                blink_frames += 1;
                assert_eq!(d.eye, [0.0; 2]);
            } else {
                assert!((d.eye[0] - 1.0).abs() <= EPS && (d.eye[1] - 1.0).abs() <= EPS);
            }
        }
        assert!(blink_frames >= 10);
    }
}

#[test]
fn flickering_glare_advice_waits_for_a_persistent_change() {
    for fps in RATES {
        let mut call = Call::new(fps);
        let mut tracker = AdviceTracker::new();
        for frame in 0..fps * 5 {
            call.frame(reading());
            let t = call.now();
            // The public API receives a classified signal. Flicker is modeled
            // by alternating raw classifications near the upstream threshold.
            let (raw, expected) = match t {
                0..1_100 => (Advice::Ok, Some(false)),
                1_100..2_100 => (
                    if frame % 2 == 0 {
                        Advice::GlassesGlare
                    } else {
                        Advice::Ok
                    },
                    Some(false),
                ),
                2_100..2_570 => (Advice::GlassesGlare, Some(false)),
                2_570..2_670 => (Advice::GlassesGlare, None),
                2_670..3_000 => (Advice::GlassesGlare, Some(true)),
                3_000..3_970 => (Advice::Ok, Some(true)),
                3_970..4_070 => (Advice::Ok, None),
                _ => (Advice::Ok, Some(false)),
            };
            let shown = tracker.step(t, raw);
            if let Some(glare) = expected {
                assert!(
                    if glare {
                        matches!(shown, Advice::GlassesGlare)
                    } else {
                        matches!(shown, Advice::Ok)
                    },
                    "{fps} fps, {t} ms: unwanted advice transition"
                );
            }
        }
    }
}

#[test]
fn toggling_mid_call_returns_real_eyes_and_ramps_up_again() {
    for fps in RATES {
        let mut call = Call::new(fps);
        assert_eq!(call.hold(300, reading()).eye, [0.0; 2]);
        call.warm(reading());
        call.policy.set_enabled(false);
        let first_off = call.frame(reading());
        assert!(first_off.strength > 0.0 && first_off.strength < 1.0);
        assert_eq!(call.hold(850, reading()).eye, [0.0; 2]);
        call.policy.set_enabled(true);
        let first_on = call.frame(reading());
        assert_eq!(first_on.strength, 0.0);
        assert!((call.hold(850, reading()).strength - 1.0).abs() <= EPS);
    }
}

struct EyeScene {
    width: usize,
    height: usize,
    roi: EyeRoi,
    lid_mask: Vec<f32>,
    rgba: Vec<u8>,
}

fn draw_eye_scene(iris_center: [f32; 2]) -> EyeScene {
    let width = 160;
    let height = 96;
    let roi = EyeRoi {
        x: 32,
        y: 24,
        w: 96,
        h: 48,
        iris_diameter_px: 16.0,
    };
    let r = roi.iris_diameter_px * 0.5;
    let mut lid_mask = vec![0.0f32; roi.w * roi.h];
    let mut rgba = vec![0u8; width * height * 4];

    for py in 0..height {
        for px in 0..width {
            let idx = (py * width + px) * 4;
            let in_roi =
                (roi.x..roi.x + roi.w).contains(&px) && (roi.y..roi.y + roi.h).contains(&py);
            if !in_roi {
                // Textured face skin outside ROI with a dark eyebrow bar above.
                let eyebrow = (10..=16).contains(&py) && (36..=124).contains(&px);
                let tex = ((px * 5 + py * 3) % 11) as u8;
                let px_rgba = if eyebrow {
                    [72 + tex, 54 + tex, 44 + tex, 255]
                } else {
                    [202 + tex, 160 + tex, 132 + tex, 255]
                };
                rgba[idx..idx + 4].copy_from_slice(&px_rgba);
                continue;
            }

            let rx = px - roi.x;
            let ry = py - roi.y;
            let ex = (rx as f32 - 48.0) / 34.0;
            let ey = (ry as f32 - 24.0) / 13.0;
            let open = ex * ex + ey * ey <= 1.0;
            lid_mask[ry * roi.w + rx] = if open { 1.0 } else { 0.0 };

            let px_rgba = if !open {
                // Upper lid crease and surrounding eyelid skin inside ROI.
                let crease = (5..=8).contains(&ry) && (18..=78).contains(&rx);
                let tex = ((rx * 3 + ry * 7) % 9) as u8;
                if crease {
                    [146 + tex, 108 + tex, 88 + tex, 255]
                } else {
                    [206 + tex, 164 + tex, 136 + tex, 255]
                }
            } else {
                let d = (rx as f32 - iris_center[0]).hypot(ry as f32 - iris_center[1]);
                if d <= 3.0 {
                    // Pupil
                    [18, 20, 24, 255]
                } else if d <= r {
                    // Iris
                    [44, 72, 114, 255]
                } else {
                    // Sclera
                    [236, 234, 230, 255]
                }
            };
            rgba[idx..idx + 4].copy_from_slice(&px_rgba);
        }
    }

    EyeScene {
        width,
        height,
        roi,
        lid_mask,
        rgba,
    }
}

fn measure_iris_centroid(scene: &EyeScene, rgba: &[u8]) -> [f64; 2] {
    let mut sum_w = 0.0;
    let mut sum_x = 0.0;
    let mut sum_y = 0.0;
    for ry in 0..scene.roi.h {
        for rx in 0..scene.roi.w {
            if scene.lid_mask[ry * scene.roi.w + rx] < 0.5 {
                continue;
            }
            let idx = ((scene.roi.y + ry) * scene.width + (scene.roi.x + rx)) * 4;
            let luma =
                (f64::from(rgba[idx]) + f64::from(rgba[idx + 1]) + f64::from(rgba[idx + 2])) / 3.0;
            // Isolate dark iris/pupil pixels (luma <= 80) from sclera (~233) and lid skin (~169).
            let darkness = (125.0 - luma).max(0.0);
            if darkness > 0.0 {
                sum_w += darkness;
                sum_x += darkness * rx as f64;
                sum_y += darkness * ry as f64;
            }
        }
    }
    assert!(sum_w > 0.0, "iris disappeared from open eye aperture");
    [sum_x / sum_w, sum_y / sum_w]
}

fn pixel_at_roi(scene: &EyeScene, rgba: &[u8], rx: usize, ry: usize) -> [u8; 4] {
    let idx = ((scene.roi.y + ry) * scene.width + (scene.roi.x + rx)) * 4;
    [rgba[idx], rgba[idx + 1], rgba[idx + 2], rgba[idx + 3]]
}

#[test]
fn drawn_iris_moves_toward_target_and_halfway_at_half_strength() {
    let start = [42.0f32, 26.0];
    let target = [48.0f32, 24.0];
    let scene = draw_eye_scene(start);
    let flow_vec = geometric_flow(&scene.roi, start, target, &scene.lid_mask);
    let gain = vec![1.0f32; scene.roi.w * scene.roi.h];
    let flow = Flow {
        w: scene.roi.w,
        h: scene.roi.h,
        dx_dy: &flow_vec,
        gain: &gain,
    };

    let c0 = measure_iris_centroid(&scene, &scene.rgba);
    assert!((c0[0] - f64::from(start[0])).hypot(c0[1] - f64::from(start[1])) < 0.25);

    // Full strength puts the drawn iris right at the target, not away from it.
    let mut full = scene.rgba.clone();
    apply_warp(
        &mut Image {
            width: scene.width,
            height: scene.height,
            rgba: &mut full,
        },
        &scene.roi,
        &flow,
        1.0,
    )
    .unwrap_or_else(|_| panic!("full strength eye warp failed"));
    let c_full = measure_iris_centroid(&scene, &full);
    let full_err = (c_full[0] - f64::from(target[0])).hypot(c_full[1] - f64::from(target[1]));
    assert!(
        full_err < 0.5,
        "full-strength iris ended at ({:.2}, {:.2}), expected near ({}, {})",
        c_full[0],
        c_full[1],
        target[0],
        target[1]
    );
    // Pupil is now at target, and the vacated back edge of the old iris is bright sclera.
    let at_target = pixel_at_roi(&scene, &full, target[0] as usize, target[1] as usize);
    assert!(at_target[0] < 30 && at_target[1] < 30 && at_target[2] < 35);
    let vacated = pixel_at_roi(&scene, &full, 36, 26);
    assert!(vacated[0] > 220 && vacated[1] > 220 && vacated[2] > 220);

    // Half strength moves the iris roughly halfway from start toward target.
    let mut half = scene.rgba.clone();
    apply_warp(
        &mut Image {
            width: scene.width,
            height: scene.height,
            rgba: &mut half,
        },
        &scene.roi,
        &flow,
        0.5,
    )
    .unwrap_or_else(|_| panic!("half strength eye warp failed"));
    let c_half = measure_iris_centroid(&scene, &half);
    let mid = [
        0.5 * f64::from(start[0] + target[0]),
        0.5 * f64::from(start[1] + target[1]),
    ];
    let half_err = (c_half[0] - mid[0]).hypot(c_half[1] - mid[1]);
    assert!(
        half_err < 0.75,
        "half-strength iris ended at ({:.2}, {:.2}), expected near midpoint ({:.2}, {:.2})",
        c_half[0],
        c_half[1],
        mid[0],
        mid[1]
    );
    let dir = [
        f64::from(target[0] - start[0]),
        f64::from(target[1] - start[1]),
    ];
    let dir_len2 = dir[0] * dir[0] + dir[1] * dir[1];
    let progress = ((c_half[0] - c0[0]) * dir[0] + (c_half[1] - c0[1]) * dir[1]) / dir_len2;
    assert!(
        (0.35..=0.65).contains(&progress),
        "half-strength progress along target vector was {progress:.3}"
    );

    // A target beyond the 0.45 * iris_diameter limit moves toward target and stops at t'.
    let far_target = [62.0f32, 26.0];
    let (ldx, ldy) = limit_flow(
        start[0] - far_target[0],
        start[1] - far_target[1],
        scene.roi.iris_diameter_px,
    );
    let capped_target = [start[0] - ldx, start[1] - ldy];
    let far_flow_vec = geometric_flow(&scene.roi, start, far_target, &scene.lid_mask);
    let mut capped = scene.rgba.clone();
    apply_warp(
        &mut Image {
            width: scene.width,
            height: scene.height,
            rgba: &mut capped,
        },
        &scene.roi,
        &Flow {
            w: scene.roi.w,
            h: scene.roi.h,
            dx_dy: &far_flow_vec,
            gain: &gain,
        },
        1.0,
    )
    .unwrap_or_else(|_| panic!("capped eye warp failed"));
    let c_capped = measure_iris_centroid(&scene, &capped);
    let cap_err = (c_capped[0] - f64::from(capped_target[0]))
        .hypot(c_capped[1] - f64::from(capped_target[1]));
    assert!(
        cap_err < 0.6,
        "capped iris ended at ({:.2}, {:.2}), expected near ({:.2}, {:.2})",
        c_capped[0],
        c_capped[1],
        capped_target[0],
        capped_target[1]
    );
}

#[test]
fn lid_and_surrounding_skin_stay_put_during_eye_warp() {
    let start = [42.0f32, 26.0];
    let target = [48.0f32, 24.0];
    let scene = draw_eye_scene(start);
    let flow_vec = geometric_flow(&scene.roi, start, target, &scene.lid_mask);
    let gain = vec![1.0f32; scene.roi.w * scene.roi.h];
    let mut warped = scene.rgba.clone();
    apply_warp(
        &mut Image {
            width: scene.width,
            height: scene.height,
            rgba: &mut warped,
        },
        &scene.roi,
        &Flow {
            w: scene.roi.w,
            h: scene.roi.h,
            dx_dy: &flow_vec,
            gain: &gain,
        },
        1.0,
    )
    .unwrap_or_else(|_| panic!("eye warp failed"));

    let r = f64::from(scene.roi.iris_diameter_px) * 0.5;
    let mut lid_pixels = 0usize;
    let mut far_open_pixels = 0usize;
    let mut outside_pixels = 0usize;

    for py in 0..scene.height {
        for px in 0..scene.width {
            let idx = (py * scene.width + px) * 4;
            let before = &scene.rgba[idx..idx + 4];
            let after = &warped[idx..idx + 4];
            assert_eq!(after[3], before[3], "alpha changed at ({px},{py})");

            let in_roi = (scene.roi.x..scene.roi.x + scene.roi.w).contains(&px)
                && (scene.roi.y..scene.roi.y + scene.roi.h).contains(&py);
            if !in_roi {
                outside_pixels += 1;
                assert_eq!(after, before, "skin outside ROI moved at ({px},{py})");
                continue;
            }
            let rx = px - scene.roi.x;
            let ry = py - scene.roi.y;
            if scene.lid_mask[ry * scene.roi.w + rx] == 0.0 {
                lid_pixels += 1;
                assert_eq!(
                    after, before,
                    "eyelid or inner skin moved at ROI ({rx},{ry})"
                );
            } else {
                let dist =
                    (rx as f64 - f64::from(target[0])).hypot(ry as f64 - f64::from(target[1]));
                if dist >= 3.0 * r {
                    far_open_pixels += 1;
                    assert_eq!(after, before, "outer eye corner moved at ROI ({rx},{ry})");
                }
            }
        }
    }

    assert!(outside_pixels > 5_000);
    assert!(lid_pixels > 2_000);
    assert!(far_open_pixels > 200);
    // Confirm the iris itself actually moved inside the same warp.
    let c_after = measure_iris_centroid(&scene, &warped);
    assert!((c_after[0] - f64::from(target[0])).hypot(c_after[1] - f64::from(target[1])) < 0.5);
}

#[test]
fn brightness_follows_gain_and_interpolates_with_strength() {
    let start = [48.0f32, 24.0];
    let mut scene = draw_eye_scene(start);
    // Set open sclera to a mid-tone (140, 130, 120) so both 0.5x and 1.5x stay unsaturated.
    for ry in 0..scene.roi.h {
        for rx in 0..scene.roi.w {
            if scene.lid_mask[ry * scene.roi.w + rx] > 0.5 {
                let d = (rx as f32 - start[0]).hypot(ry as f32 - start[1]);
                if d > scene.roi.iris_diameter_px * 0.5 {
                    let idx = ((scene.roi.y + ry) * scene.width + (scene.roi.x + rx)) * 4;
                    scene.rgba[idx..idx + 4].copy_from_slice(&[140, 130, 120, 255]);
                }
            }
        }
    }

    let zero_flow = vec![0.0f32; scene.roi.w * scene.roi.h * 2];
    let probe = (64usize, 24usize); // open sclera pixel inside ROI

    for (raw_gain, clamped_gain) in [
        (1.3f32, 1.3f64),
        (0.7f32, 0.7f64),
        (2.4f32, 1.5f64),
        (0.1f32, 0.5f64),
        (f32::NAN, 1.0f64),
    ] {
        // Apply gain only to open eye pixels; eyelids keep neutral gain 1.0.
        let gain: Vec<f32> = scene
            .lid_mask
            .iter()
            .map(|&m| if m > 0.5 { raw_gain } else { 1.0 })
            .collect();
        let flow = Flow {
            w: scene.roi.w,
            h: scene.roi.h,
            dx_dy: &zero_flow,
            gain: &gain,
        };

        let mut at_half = scene.rgba.clone();
        apply_warp(
            &mut Image {
                width: scene.width,
                height: scene.height,
                rgba: &mut at_half,
            },
            &scene.roi,
            &flow,
            0.5,
        )
        .unwrap_or_else(|_| panic!("half-strength gain warp failed"));

        let mut at_full = scene.rgba.clone();
        apply_warp(
            &mut Image {
                width: scene.width,
                height: scene.height,
                rgba: &mut at_full,
            },
            &scene.roi,
            &flow,
            1.0,
        )
        .unwrap_or_else(|_| panic!("full-strength gain warp failed"));

        let orig_px = pixel_at_roi(&scene, &scene.rgba, probe.0, probe.1);
        let half_px = pixel_at_roi(&scene, &at_half, probe.0, probe.1);
        let full_px = pixel_at_roi(&scene, &at_full, probe.0, probe.1);

        for c in 0..3 {
            let exp_half = (f64::from(orig_px[c]) * (1.0 + (clamped_gain - 1.0) * 0.5))
                .clamp(0.0, 255.0)
                .round() as u8;
            let exp_full = (f64::from(orig_px[c]) * clamped_gain)
                .clamp(0.0, 255.0)
                .round() as u8;
            assert!(
                half_px[c].abs_diff(exp_half) <= 1,
                "gain {raw_gain} at s=0.5 ch {c}: got {}, expected {exp_half}",
                half_px[c]
            );
            assert!(
                full_px[c].abs_diff(exp_full) <= 1,
                "gain {raw_gain} at s=1.0 ch {c}: got {}, expected {exp_full}",
                full_px[c]
            );
            if clamped_gain > 1.05 {
                assert!(orig_px[c] < half_px[c] && half_px[c] < full_px[c]);
            } else if clamped_gain < 0.95 {
                assert!(orig_px[c] > half_px[c] && half_px[c] > full_px[c]);
            }
        }
        // Eyelid with neutral gain 1.0 stays untouched.
        assert_eq!(
            pixel_at_roi(&scene, &at_full, 48, 4),
            pixel_at_roi(&scene, &scene.rgba, 48, 4)
        );
    }
}

// --- EC-21 (Steady offset) and EC-22 (Lens setup) human scenarios ---

fn rest_sample(lx: f32, ly: f32, rx: f32, ry: f32, gx: f32, gy: f32) -> LensRest {
    LensRest {
        offset: [[lx, ly], [rx, ry]],
        gaze_deg: [gx, gy],
    }
}

#[test]
fn lens_setup_person_blinks_a_few_times() {
    // 30 fps over 3 seconds (91 frames), person blinks 3 times (5 frames of None each).
    let mut setup = LensSetup::new();
    let t0 = 5_000u64;
    let blink_frames =
        |i: usize| (15..20).contains(&i) || (45..50).contains(&i) || (72..77).contains(&i);
    let mut last_state = SetupState::Looking;

    for i in 0..=90usize {
        let t = t0 + (i as u64) * 33;
        let sample = if blink_frames(i) {
            None
        } else {
            let jitter = ((i % 5) as f32 - 2.0) * 0.002;
            Some(rest_sample(
                0.020 + jitter,
                -0.015 + jitter,
                0.018 - jitter,
                -0.012 + jitter,
                1.5 + jitter * 100.0,
                -0.8,
            ))
        };
        let st = setup.step(t, sample);
        if t - t0 < LensSetup::LENGTH_MS {
            assert_eq!(
                st,
                SetupState::Looking,
                "frame {i} at dt={} must stay Looking",
                t - t0
            );
        }
        last_state = st;
    }
    // 90 * 33 = 2970 ms (still Looking), next frame at 3003 ms ends setup.
    assert_eq!(last_state, SetupState::Looking);
    let done = setup.step(
        t0 + 3003,
        Some(rest_sample(0.020, -0.015, 0.018, -0.012, 1.5, -0.8)),
    );
    match done {
        SetupState::Done(r) => {
            assert!((r.offset[0][0] - 0.020).abs() <= 0.004);
            assert!((r.offset[0][1] - (-0.015)).abs() <= 0.004);
            assert!((r.offset[1][0] - 0.018).abs() <= 0.004);
            assert!((r.offset[1][1] - (-0.012)).abs() <= 0.004);
            assert!((r.gaze_deg[0] - 1.5).abs() <= 0.3);
            assert!((r.gaze_deg[1] - (-0.8)).abs() <= 0.01);
        }
        other => panic!("person blinking a few times should finish Done, got {other:?}"),
    }
}

#[test]
fn lens_setup_glances_away_once_for_half_a_second() {
    // Case A: wide glance away (gaze > 15 deg, unusable) for 500 ms (~15 frames at 30 fps).
    {
        let mut setup = LensSetup::new();
        let t0 = 10_000u64;
        let steady_rest = rest_sample(0.01, -0.02, 0.015, -0.018, 1.0, -1.0);
        let wide_glance = rest_sample(0.11, 0.0, 0.11, 0.0, 22.0, 0.0);
        assert!(!wide_glance.is_usable());

        for i in 0..90usize {
            let t = t0 + (i as u64) * 33;
            let sample = if (30..45).contains(&i) {
                Some(wide_glance)
            } else {
                Some(steady_rest)
            };
            assert_eq!(setup.step(t, sample), SetupState::Looking);
        }
        assert_eq!(setup.step(t0 + 3000, None), SetupState::Done(steady_rest));
    }

    // Case B: usable off-center glance (offset 0.11, gaze 13 deg) for 500 ms (15 of 90 frames, < half).
    {
        let mut setup = LensSetup::new();
        let t0 = 20_000u64;
        let steady_rest = rest_sample(-0.01, 0.01, -0.008, 0.012, -0.5, 0.5);
        let usable_glance = rest_sample(0.11, 0.0, 0.11, 0.0, 13.0, 0.0);
        assert!(usable_glance.is_usable());

        for i in 0..90usize {
            let t = t0 + (i as u64) * 33;
            let sample = if (30..45).contains(&i) {
                Some(usable_glance)
            } else {
                Some(steady_rest)
            };
            assert_eq!(setup.step(t, sample), SetupState::Looking);
        }
        // Fewer than half wrong samples cannot push the median away from steady_rest.
        assert_eq!(setup.step(t0 + 3000, None), SetupState::Done(steady_rest));
    }
}

#[test]
fn lens_setup_looks_around_the_whole_time() {
    // 30 fps over 3 s, every frame is usable, but the person darts eyes left/right/up/down (> 0.03 spread).
    let mut setup = LensSetup::new();
    let t0 = 1_000u64;
    let poses = [
        rest_sample(-0.07, 0.0, -0.07, 0.0, -8.0, 0.0),
        rest_sample(0.07, 0.0, 0.07, 0.0, 8.0, 0.0),
        rest_sample(0.0, -0.07, 0.0, -0.07, 0.0, -6.0),
        rest_sample(0.0, 0.07, 0.0, 0.07, 0.0, 6.0),
    ];
    for p in poses {
        assert!(p.is_usable());
    }
    for i in 0..90usize {
        assert_eq!(
            setup.step(t0 + (i as u64) * 33, Some(poses[i % 4])),
            SetupState::Looking
        );
    }
    assert_eq!(setup.step(t0 + 3000, None), SetupState::Failed);

    // Either eye having median distance > 0.03 alone must fail (test left bad then right bad).
    for bad_eye in [0usize, 1usize] {
        let mut s = LensSetup::new();
        for i in 0..30usize {
            let sign = if i % 2 == 0 { 0.06f32 } else { -0.06f32 };
            let sample = if bad_eye == 0 {
                rest_sample(sign, 0.0, 0.0, 0.0, 0.0, 0.0)
            } else {
                rest_sample(0.0, 0.0, sign, 0.0, 0.0, 0.0)
            };
            assert_eq!(
                s.step(t0 + (i as u64) * 90, Some(sample)),
                SetupState::Looking
            );
        }
        assert_eq!(
            s.step(t0 + 3000, None),
            SetupState::Failed,
            "excessive spread on eye {bad_eye} alone must fail"
        );
    }
}

#[test]
fn lens_setup_dark_room_too_few_frames_and_exact_24_threshold() {
    // Dark room: 30 fps over 3 seconds, only 18 frames clear enough to count.
    let t0 = 3_000u64;
    let good = rest_sample(0.01, 0.01, 0.01, 0.01, 0.5, 0.5);
    {
        let mut setup = LensSetup::new();
        for i in 0..90usize {
            let sample = if i % 5 == 0 { Some(good) } else { None }; // 18 usable frames
            assert_eq!(
                setup.step(t0 + (i as u64) * 33, sample),
                SetupState::Looking
            );
        }
        assert_eq!(setup.step(t0 + 3000, None), SetupState::Failed);
    }

    // Exact boundary: 23 usable samples fails, 24 usable samples succeeds.
    {
        let mut s23 = LensSetup::new();
        for i in 0..23u64 {
            assert_eq!(s23.step(t0 + i * 100, Some(good)), SetupState::Looking);
        }
        assert_eq!(s23.step(t0 + 3000, None), SetupState::Failed);

        let mut s24 = LensSetup::new();
        for i in 0..24u64 {
            assert_eq!(s24.step(t0 + i * 100, Some(good)), SetupState::Looking);
        }
        assert_eq!(s24.step(t0 + 3000, None), SetupState::Done(good));
    }
}

#[test]
fn lens_setup_15_fps_and_60_fps_cameras_and_even_upper_median() {
    let t0 = 8_000u64;
    // 15 fps (~67 ms/frame -> 45 frames in [0, 2948], ending at 3015 ms).
    {
        let mut setup = LensSetup::new();
        let target = rest_sample(0.025, -0.01, 0.022, -0.009, 2.0, -1.5);
        for i in 0..45u64 {
            assert_eq!(setup.step(t0 + i * 67, Some(target)), SetupState::Looking);
        }
        assert_eq!(
            setup.step(t0 + 45 * 67, Some(target)),
            SetupState::Done(target)
        );
    }

    // 60 fps (~17 ms/frame -> 177 frames in [0, 2992], ending at 3009 ms).
    {
        let mut setup = LensSetup::new();
        let target = rest_sample(-0.018, 0.007, -0.015, 0.005, -1.2, 0.9);
        for i in 0..177u64 {
            assert_eq!(setup.step(t0 + i * 17, Some(target)), SetupState::Looking);
        }
        assert_eq!(
            setup.step(t0 + 177 * 17, Some(target)),
            SetupState::Done(target)
        );
    }

    // Even count (24 samples): upper middle value (index 12) must be picked for each of the 6 numbers.
    {
        let mut setup = LensSetup::default();
        let low = rest_sample(0.010, -0.010, 0.020, -0.020, 1.0, -1.0);
        let high = rest_sample(0.020, 0.000, 0.030, -0.010, 3.0, 1.0);
        for i in 0..24u64 {
            let s = if i < 12 { low } else { high };
            assert_eq!(setup.step(t0 + i * 100, Some(s)), SetupState::Looking);
        }
        // Sorted list has 12 copies of `low` (indices 0..=11) and 12 copies of `high` (indices 12..=23).
        // Upper middle (index 12) is `high`.
        assert_eq!(setup.step(t0 + 3000, None), SetupState::Done(high));
    }
}

#[test]
fn lens_setup_hand_over_face() {
    // Hand covers the face from the very first frame through the entire 3 seconds.
    let mut setup = LensSetup::new();
    let t0 = 50_000u64;
    for i in 0..90u64 {
        assert_eq!(setup.step(t0 + i * 33, None), SetupState::Looking);
    }
    assert_eq!(setup.step(t0 + 2999, None), SetupState::Looking);
    assert_eq!(setup.step(t0 + 3000, None), SetupState::Failed);
}

#[test]
fn steady_small_shake_while_reading() {
    // Reader holds steady on a line while landmark jitter oscillates +/-0.015 eye widths at 30 fps.
    let mut steady = Steady::default();
    let base = [0.04f32, -0.02f32];
    let t0 = 1_000u64;
    assert_eq!(steady.step(t0, base), base);

    let s_expected = 1.0 - (-33.0f64 / 150.0).exp(); // ~0.1975
    let mut max_dev = 0.0f64;
    for i in 1..=30u64 {
        let sign = if i % 2 == 0 { 1.0f32 } else { -1.0f32 };
        let raw = [base[0] + sign * 0.015, base[1] - sign * 0.010];
        let out = steady.step(t0 + i * 33, raw);
        let dev =
            (f64::from(out[0]) - f64::from(base[0])).hypot(f64::from(out[1]) - f64::from(base[1]));
        max_dev = max_dev.max(dev);
        if i == 1 {
            // First jitter step from base must match tau = 150 ms exactly.
            let exp_x = f64::from(base[0]) + (f64::from(raw[0]) - f64::from(base[0])) * s_expected;
            let exp_y = f64::from(base[1]) + (f64::from(raw[1]) - f64::from(base[1])) * s_expected;
            assert!((f64::from(out[0]) - exp_x).abs() <= 1e-5);
            assert!((f64::from(out[1]) - exp_y).abs() <= 1e-5);
        }
    }
    let raw_amp = 0.015f64.hypot(0.010);
    assert!(
        max_dev < raw_amp * 0.30,
        "EC-21: small reading tremor should be heavily damped (max_dev={max_dev}, raw_amp={raw_amp})"
    );
}

#[test]
fn steady_real_jump_of_the_eyes_passes_within_34_ms() {
    // Person is reading steadily, then saccades by 0.10 eye widths (horizontal and diagonal cases).
    for jump in [[0.10f32, 0.0], [0.06f32, 0.08f32]] {
        let mut steady = Steady::default();
        let start = [-0.02f32, 0.01f32];
        let target = [start[0] + jump[0], start[1] + jump[1]];
        assert_eq!(steady.step(1_000, start), start);

        let after_34 = steady.step(1_034, target);
        let moved = (f64::from(after_34[0]) - f64::from(start[0]))
            .hypot(f64::from(after_34[1]) - f64::from(start[1]));
        let total = f64::from(jump[0]).hypot(f64::from(jump[1]));
        let fraction = moved / total;
        assert!(
            fraction >= 0.90,
            "EC-21: after 0.10 eye-width jump, >=90% must pass within 34 ms (got {fraction})"
        );
        // Exact tau = 12 ms check for |r - o'| = 0.10 >= 0.07.
        let expected_frac = 1.0 - (-34.0f64 / 12.0).exp();
        assert!(
            (fraction - expected_frac).abs() <= 1e-4,
            "EC-21: expected 34ms fast-tau fraction {expected_frac}, got {fraction}"
        );
    }
}

#[test]
fn steady_dropped_frame_stall_reset_time_edge_and_nonfinite() {
    let mut steady = Steady::default();
    assert_eq!(steady.step(1_000, [0.0, 0.0]), [0.0, 0.0]);

    // Single dropped frame (dt = 66 ms <= 200 ms): still smooths with tau = 150 ms for 0.02 jump.
    let at_66 = steady.step(1_066, [0.02, 0.0]);
    let exp_66 = 0.02 * (1.0 - (-66.0f64 / 150.0).exp());
    assert!((f64::from(at_66[0]) - exp_66).abs() <= 1e-5);

    // Repeated timestamp (dt = 0): returns o' unchanged.
    assert_eq!(steady.step(1_066, [0.5, -0.5]), at_66);

    // Exact 200 ms gap (NOT more than 200 ms late): still smooths, does NOT snap to raw.
    let target_200 = [at_66[0] + 0.02, 0.0];
    let at_200 = steady.step(1_266, target_200);
    let exp_200 = f64::from(at_66[0]) + 0.02 * (1.0 - (-200.0f64 / 150.0).exp());
    assert!((f64::from(at_200[0]) - exp_200).abs() <= 1e-5);
    assert!((f64::from(at_200[0]) - f64::from(target_200[0])).abs() > 0.003);

    // Long dropped-frame stall (dt = 201 ms > 200 ms): snaps directly to raw.
    let after_stall = steady.step(1_467, [0.05, -0.03]);
    assert_eq!(after_stall, [0.05, -0.03]);

    // Step back in time (t < t'): returns raw directly.
    assert_eq!(steady.step(1_400, [-0.04, 0.02]), [-0.04, 0.02]);

    // Reset clears history: next step returns raw even with small dt and small delta.
    steady.reset();
    assert_eq!(steady.step(1_410, [-0.03, 0.02]), [-0.03, 0.02]);

    // Corrupted non-finite frame returns [0, 0] and makes the next frame a first step.
    for bad in [
        [f32::NAN, 0.0],
        [0.0, f32::INFINITY],
        [f32::NEG_INFINITY, 0.0],
    ] {
        assert!(steady.step(1_440, [0.01, 0.01])[0].is_finite());
        assert_eq!(steady.step(1_470, bad), [0.0, 0.0]);
        assert_eq!(steady.step(1_480, [0.02, -0.01]), [0.02, -0.01]);
    }
}

// --- EC-24 (Head turn) human-recognizable webcam scenarios ---

// Scenario tolerance for hand-worked f32 inputs: inputs like 531.156 and 905.3064
// round in f32 by ~1e-4 px, causing < 1e-4 deg drift at D >= 100 px; 1e-3 deg
// accommodates f32 arithmetic while catching any sign, axis, or constant bug.
const EC24_SCENARIO_TOL: f32 = 1e-3;

#[test]
fn ec24_face_straight_on() {
    // Person looking straight into a 1920x1080 webcam, eye distance D = 120 px.
    // mid(a, b) = [900, 440], mid(c, d) = [1020, 440], E = [120, 0], u = [1, 0], v = [0, 1].
    // mid(l, r) = [960, 480], face width A + B = 280 px.
    // Nose centered at x = 960 (A = B = 140 => yaw = 0) and 0.4263 * 120 = 51.156 px
    // below mid(l, r) at y = 531.156 ((n - mid(l, r)).v / D = 0.4263 => pitch = 0).
    let upright = [
        [880.0, 440.0],   // a: left eye outer corner
        [920.0, 440.0],   // b: left eye inner corner
        [1000.0, 440.0],  // c: right eye inner corner
        [1040.0, 440.0],  // d: right eye outer corner
        [960.0, 531.156], // n: nose tip
        [820.0, 480.0],   // l: left face edge
        [1100.0, 480.0],  // r: right face edge
    ];
    let pose = trained_head_pose(upright);
    assert!(
        pose[0].abs() <= EC24_SCENARIO_TOL,
        "EC-24 straight-on upright yaw should be 0, got {}",
        pose[0]
    );
    assert!(
        pose[1].abs() <= EC24_SCENARIO_TOL,
        "EC-24 straight-on upright pitch should be 0, got {}",
        pose[1]
    );

    // Same straight-on face with head tilted clockwise by atan(3/4) (~36.87 deg)
    // around (960, 440) so u = [0.8, 0.6], v = [-0.6, 0.8], D = 120 px.
    // Using image axes instead of face axes would produce yaw ~ -10.65 deg and pitch ~ -2.83 deg.
    let tilted = [
        [896.0, 392.0],       // a: du = -80, dv = 0
        [928.0, 416.0],       // b: du = -40, dv = 0  -> mid(a, b) = [912, 404]
        [992.0, 464.0],       // c: du = +40, dv = 0
        [1024.0, 488.0],      // d: du = +80, dv = 0  -> mid(c, d) = [1008, 476], E = [96, 72]
        [905.3064, 512.9248], // n: du = 0, dv = 91.156
        [824.0, 388.0],       // l: du = -140, dv = 40
        [1048.0, 556.0],      // r: du = +140, dv = 40 -> mid(l, r) = [936, 472]
    ];
    let tilted_pose = trained_head_pose(tilted);
    assert!(
        tilted_pose[0].abs() <= EC24_SCENARIO_TOL,
        "EC-24 straight-on tilted yaw should stay 0, got {}",
        tilted_pose[0]
    );
    assert!(
        tilted_pose[1].abs() <= EC24_SCENARIO_TOL,
        "EC-24 straight-on tilted pitch should stay 0, got {}",
        tilted_pose[1]
    );
}

#[test]
fn ec24_face_turned_right_of_picture() {
    // Person turns toward the right side of the picture (nose moves toward right face edge r).
    // mid(a, b) = [550, 400], mid(c, d) = [650, 400], D = 100 px, u = [1, 0], v = [0, 1].
    // l = [500, 440], r = [700, 440] => mid(l, r) = [600, 440], A + B = 200 px.
    // n = [650, 482.63]: A = 150, B = 50, A - B = 100 => yaw = 38.86 * (100 / 200) = +19.43 deg,
    // and (n - mid(l, r)).v / D = 42.63 / 100 = 0.4263 => pitch = 0 deg.
    let turned_right = [
        [535.0, 400.0],
        [565.0, 400.0],
        [635.0, 400.0],
        [665.0, 400.0],
        [650.0, 482.63],
        [500.0, 440.0],
        [700.0, 440.0],
    ];
    let pose = trained_head_pose(turned_right);
    assert!(
        (pose[0] - 19.43).abs() <= EC24_SCENARIO_TOL,
        "EC-24 right-turned face should have yaw +19.43 deg, got {}",
        pose[0]
    );
    assert!(
        pose[1].abs() <= EC24_SCENARIO_TOL,
        "EC-24 right-turned level face should have pitch 0 deg, got {}",
        pose[1]
    );

    // Hard profile turn to the right: nose protrudes past r to x = 730.
    // A = 230, B = -30, A - B = 260, A + B = 200 => raw yaw = 38.86 * 1.3 = 50.518 -> clamps to +45.
    let mut hard_right = turned_right;
    hard_right[4] = [730.0, 482.63];
    let clamped = trained_head_pose(hard_right);
    assert_eq!(
        clamped[0], 45.0,
        "EC-24 hard right turn (raw 50.518 deg) must clamp to +45"
    );
    assert!(
        clamped[1].abs() <= EC24_SCENARIO_TOL,
        "EC-24 hard right turn level pitch should stay 0, got {}",
        clamped[1]
    );
}

#[test]
fn ec24_chin_dropped() {
    // Person drops their chin to look down toward a desk/keyboard.
    // Asymmetric eye corners: mid(a, b) = [850, 500], mid(c, d) = [950, 500], D = 100 px
    // (outer corner span d.x - a.x = 140 px and inner span c.x - b.x = 60 px differ from D).
    // Uneven edge heights: l = [790, 535], r = [1010, 545] => mid(l, r) = [900, 540].
    // Nose dropped to [900, 632.63]: A = B = 110 => yaw = 0 deg,
    // (n - mid(l, r)).v / D = 92.63 / 100 = 0.9263 => pitch = 33.20 * (0.9263 - 0.4263) = +16.60 deg.
    let chin_down = [
        [830.0, 498.0],
        [870.0, 502.0],
        [930.0, 502.0],
        [970.0, 498.0],
        [900.0, 632.63],
        [790.0, 535.0],
        [1010.0, 545.0],
    ];
    let pose = trained_head_pose(chin_down);
    assert!(
        pose[0].abs() <= EC24_SCENARIO_TOL,
        "EC-24 centered chin drop should have yaw 0 deg, got {}",
        pose[0]
    );
    assert!(
        (pose[1] - 16.60).abs() <= EC24_SCENARIO_TOL,
        "EC-24 chin drop should have pitch +16.60 deg, got {}",
        pose[1]
    );

    // Steep chin drop: nose at y = 702.63 (162.63 px below mid(l, r)).
    // Raw pitch = 33.20 * (1.6263 - 0.4263) = 33.20 * 1.2 = 39.84 deg -> clamps to +35.
    let mut steep_down = chin_down;
    steep_down[4] = [900.0, 702.63];
    let clamped = trained_head_pose(steep_down);
    assert!(
        clamped[0].abs() <= EC24_SCENARIO_TOL,
        "EC-24 steep centered chin drop should have yaw 0 deg, got {}",
        clamped[0]
    );
    assert_eq!(
        clamped[1], 35.0,
        "EC-24 steep chin drop (raw 39.84 deg) must clamp to +35"
    );
}

// --- EC-25 (One correction for both eyes) human-recognizable webcam scenarios ---

// Hand-worked scenario tolerance for f32 rotation and averaging (offsets <= 0.3,
// angles <= 0.8 rad): f32 sin/cos drift is < 1e-7, so 2e-6 absorbs rounding while
// catching unrotated averaging, wrong rotation sign, halving, or single-eye output.
const EC25_SCENARIO_TOL: f32 = 2e-6;

#[test]
fn ec25_opposite_reading_error_cancels_for_level_and_tilted_eyes() {
    // 1. Level eyes (a = [0, 0]): true correction is [0.10, -0.04], but the left eye is read
    // 0.08 too far outward ([0.02, -0.04]) and the right eye 0.08 too far the opposite way
    // ([0.18, -0.04]). Both errors cancel to [0.10, -0.04] on both eyes.
    let level = shared_offset([[0.02, -0.04], [0.18, -0.04]], [0.0, 0.0], [true, true]);
    for (eye, got) in level.iter().enumerate() {
        assert!(
            (got[0] - 0.10).abs() <= EC25_SCENARIO_TOL
                && (got[1] - (-0.04)).abs() <= EC25_SCENARIO_TOL,
            "EC-25 level cancellation eye {eye}: expected [0.10, -0.04], got {:?}",
            got
        );
    }

    // 2. Different eye angles: eye 0 is level (a0 = 0), eye 1 is tilted by atan(3/4)
    // (~0.6435011 rad, cos = 0.8, sin = 0.6). True picture shift is [0.10, -0.05].
    // Eye 0 has -0.08 picture error -> picture [0.02, -0.05] -> o[0] = [0.02, -0.05].
    // Eye 1 has +0.08 picture error -> picture [0.18, -0.05] -> R(-a1)[0.18, -0.05] = [0.114, -0.148].
    // Picture mean m = [0.10, -0.05], so:
    //   out[0] = R(0) m = [0.10, -0.05]
    //   out[1] = R(-a1) m = [0.8 * 0.10 + 0.6 * (-0.05), -0.6 * 0.10 + 0.8 * (-0.05)] = [0.05, -0.10].
    let tilt = (3.0f32).atan2(4.0);
    let tilted = shared_offset([[0.02, -0.05], [0.114, -0.148]], [0.0, tilt], [true, true]);
    assert!(
        (tilted[0][0] - 0.10).abs() <= EC25_SCENARIO_TOL
            && (tilted[0][1] - (-0.05)).abs() <= EC25_SCENARIO_TOL,
        "EC-25 tilted cancellation eye 0: expected [0.10, -0.05], got {:?}",
        tilted[0]
    );
    assert!(
        (tilted[1][0] - 0.05).abs() <= EC25_SCENARIO_TOL
            && (tilted[1][1] - (-0.10)).abs() <= EC25_SCENARIO_TOL,
        "EC-25 tilted cancellation eye 1: expected [0.05, -0.10], got {:?}",
        tilted[1]
    );
}

#[test]
fn ec25_wink_ignores_closed_eye_and_shares_open_eye_correction() {
    let tilt = (3.0f32).atan2(4.0); // cos = 0.8, sin = 0.6

    // 1. Right eye winks shut (open = [true, false]) with a wild closed-lid reading [-0.25, 0.15].
    // Open eye 0 alone sets m = [0.10, -0.05] (NOT halved to [0.05, -0.025]).
    // Eye 0 gets [0.10, -0.05]; closed eye 1 gets R(-tilt) m = [0.05, -0.10].
    let right_wink = shared_offset([[0.10, -0.05], [-0.25, 0.15]], [0.0, tilt], [true, false]);
    assert!(
        (right_wink[0][0] - 0.10).abs() <= EC25_SCENARIO_TOL
            && (right_wink[0][1] - (-0.05)).abs() <= EC25_SCENARIO_TOL,
        "EC-25 right wink eye 0: expected [0.10, -0.05], got {:?}",
        right_wink[0]
    );
    assert!(
        (right_wink[1][0] - 0.05).abs() <= EC25_SCENARIO_TOL
            && (right_wink[1][1] - (-0.10)).abs() <= EC25_SCENARIO_TOL,
        "EC-25 right wink eye 1: expected [0.05, -0.10], got {:?}",
        right_wink[1]
    );

    // 2. Left eye winks shut (open = [false, true]) with bogus or NaN reading while tilted
    // right eye 1 stays open at [0.05, -0.10].
    // m = R(tilt) [0.05, -0.10] = [0.8 * 0.05 - 0.6 * (-0.10), 0.6 * 0.05 + 0.8 * (-0.10)] = [0.10, -0.05].
    for closed_left in [[0.28, 0.08], [f32::NAN, 0.0]] {
        let left_wink = shared_offset([closed_left, [0.05, -0.10]], [0.0, tilt], [false, true]);
        assert!(
            (left_wink[0][0] - 0.10).abs() <= EC25_SCENARIO_TOL
                && (left_wink[0][1] - (-0.05)).abs() <= EC25_SCENARIO_TOL,
            "EC-25 left wink ({closed_left:?}) eye 0: expected [0.10, -0.05], got {:?}",
            left_wink[0]
        );
        assert!(
            (left_wink[1][0] - 0.05).abs() <= EC25_SCENARIO_TOL
                && (left_wink[1][1] - (-0.10)).abs() <= EC25_SCENARIO_TOL,
            "EC-25 left wink ({closed_left:?}) eye 1: expected [0.05, -0.10], got {:?}",
            left_wink[1]
        );
    }

    // 3. Full blink (both eyes closed): S is empty, so finite readings come back verbatim.
    let blink = shared_offset([[0.10, -0.05], [-0.25, 0.15]], [0.0, tilt], [false, false]);
    assert_eq!(blink, [[0.10, -0.05], [-0.25, 0.15]]);
}
