use std::{path::Path, time::Instant};

use cue_eye_core::{
    Advice, AdviceTracker, Context, LensRest, LensSetup, Observation, Policy, SetupState, Steady,
    shared_offset,
};

use crate::{
    Result,
    eyes::{
        DrawSteady, Geometry, draw_eyes, draw_model_head, model_gaze, model_head_pose,
        model_offset, model_tensor, warp_geometric, warp_model,
    },
    inference::{DrawModel, EyeModel, Face, Prediction, Tracker},
    pixels::{RgbFrame, luma, midpoint, offset},
};

pub struct Engine {
    tracker: Tracker,
    model: Option<EyeModel>,
    /// Replaces the warp when present. The warp model, if also there, still tells where the person looks.
    draw: Option<DrawModel>,
    draw_steady: DrawSteady,
    /// The warp model's answer for the frame before and that frame's time, when it runs beside the
    /// drawing model.
    earlier: Option<(u64, LensRest)>,
    previous: Option<(u64, Face)>,
    pub policy: Policy,
    advice: AdviceTracker,
    steady: [Steady; 2],
    lens: LensRest,
    setup: Option<LensSetup>,
}

#[derive(Default)]
pub struct Bench {
    frames: u64,
    pub failures: u64,
    pub warped: u64,
    sums: [f64; 7],
    histogram: Vec<[u64; 7]>,
    /// The drawing model's file and provider, if a drawing model is in use.
    pub drawing: Option<(&'static str, &'static str)>,
}

impl Bench {
    pub fn add(&mut self, stages: [f64; 5], warped: bool, failed: bool) {
        self.frames += 1;
        self.warped += u64::from(warped);
        self.failures += u64::from(failed);
        if self.histogram.is_empty() {
            self.histogram.resize(2_001, [0; 7]);
        }
        let [track, geometry, model, policy, warp] = stages;
        let times = [
            track,
            geometry,
            model,
            policy,
            warp,
            track + warp,
            stages.iter().sum(),
        ];
        for (stage, time) in times.into_iter().enumerate() {
            self.sums[stage] += time;
            let bucket = ((time * 10.0).ceil() as usize).min(2_000);
            self.histogram[bucket][stage] += 1;
        }
    }

    pub fn report(&self) {
        let rank = (u128::from(self.frames) * 95).div_ceil(100) as u64;
        let names = [
            "track",
            "geometry",
            "eye_model",
            "policy",
            "warp",
            "track_warp",
            "total",
        ];
        let means = names
            .iter()
            .zip(self.sums)
            .map(|(name, sum)| format!("{name}={:.3}", sum / self.frames.max(1) as f64))
            .collect::<Vec<_>>()
            .join(" ");
        let percentiles = names
            .iter()
            .enumerate()
            .map(|(stage, name)| {
                let mut seen = 0;
                let bucket = self
                    .histogram
                    .iter()
                    .position(|counts| {
                        seen += counts[stage];
                        seen >= rank
                    })
                    .unwrap_or(0);
                if bucket == 2_000 {
                    format!("{name}>=199.9")
                } else {
                    format!("{name}={:.1}", bucket as f64 / 10.0)
                }
            })
            .collect::<Vec<_>>()
            .join(" ");
        eprintln!(
            "bench frames={} warped={} inference_failures={} avg_ms {means} p95_ms {percentiles}",
            self.frames, self.warped, self.failures
        );
        if let Some((file, provider)) = self.drawing {
            eprintln!("bench drawing_model={file} provider={provider}");
        }
    }
}

pub struct Outcome {
    pub advice: Advice,
    pub strength: f32,
    pub gaze: [f32; 2],
    pub distance: Option<f32>,
    pub context: Context,
    pub stages: [f64; 5],
    pub warped: bool,
    pub failed: bool,
    /// Set on the one frame where a lens setup ends.
    pub setup: Option<SetupState>,
}

impl Engine {
    pub fn check_models(models: &Path) -> Result<()> {
        for name in ["face_detector.onnx", "face_landmarks_detector.onnx"] {
            if !models.join(name).is_file() {
                return Err(crate::fail(&format!("missing model file: {name}")));
            }
        }
        let warp = models.join("eye_warp.onnx");
        if warp.try_exists()? && warp.metadata()?.len() >= 4_000_000 {
            return Err(crate::fail("eye_warp.onnx must be under 4 MB"));
        }
        Ok(())
    }

    pub fn new(models: &Path) -> Result<Self> {
        let draw = DrawModel::new(models)?;
        let mut policy = Policy::new();
        policy.set_two_state(draw.is_some());
        Ok(Self {
            tracker: Tracker::new(models)?,
            model: EyeModel::new(models)?,
            draw,
            draw_steady: DrawSteady::default(),
            earlier: None,
            previous: None,
            policy,
            advice: AdviceTracker::new(),
            steady: Default::default(),
            lens: LensRest::default(),
            setup: None,
        })
    }

    /// The drawing model's file and what runs it, as of now.
    pub fn drawing(&self) -> Option<(&'static str, &'static str)> {
        self.draw.as_ref().map(|draw| (draw.file, draw.provider))
    }

    /// Uses what [`Engine::start_lens_setup`] learned about this person. An unusable value means no adjustment.
    pub fn set_lens(&mut self, lens: LensRest) {
        self.lens = if lens.is_usable() {
            lens
        } else {
            LensRest::default()
        };
    }

    pub fn start_lens_setup(&mut self) {
        self.setup = Some(LensSetup::new());
    }

    fn smooth_face(&mut self, t_ms: u64, mut found: Face) -> Face {
        if let Some((t, prior)) = &self.previous {
            let dt = t_ms.saturating_sub(*t);
            if (1..=80).contains(&dt) {
                let alpha = 1.0 - (-((dt as f32) / 26.0)).exp();
                for (i, (point, before)) in found.points.iter_mut().zip(&prior.points).enumerate() {
                    // Lid and iris landmarks follow the current frame, including blinks.
                    if i < 468 && !crate::eyes::is_lid_landmark(i) {
                        for j in 0..3 {
                            point[j] = before[j] + (point[j] - before[j]) * alpha;
                        }
                    }
                }
            }
        }
        self.previous = Some((
            t_ms,
            Face {
                points: found.points,
            },
        ));
        found
    }

    pub fn process(&mut self, frame: &mut RgbFrame, t_ms: u64) -> Outcome {
        let mut stages = [0.0; 5];
        let stage = Instant::now();
        let tracking = self.tracker.track(frame, t_ms);
        let mut failed = tracking.is_err();
        stages[0] = millis(stage);
        let stage = Instant::now();
        let mut pose = [[0.0; 2]; 2];
        let mut draw_head = [0.0; 2];
        let geometry = tracking.ok().flatten().and_then(|face| {
            let face = self.smooth_face(t_ms, face);
            let geometry = Geometry::from_face(frame, &face)?;
            pose = model_head_pose(&face, &geometry.eyes);
            if self.draw.is_some() {
                draw_head = draw_model_head(&face, frame);
            }
            Some(geometry)
        });
        if geometry.is_none() {
            self.previous = None;
        }
        stages[1] = millis(stage);
        let stage = Instant::now();
        // With the drawing model the warp model only says where the person looks. It then runs beside
        // the drawing model, after the policy, and the policy takes what it said about the frame before.
        let beside = self.draw.is_some();
        let tensor = match (&self.model, &geometry) {
            (Some(_), Some(g)) => Some(model_tensor(frame, &g.eyes)),
            _ => None,
        };
        let mut later = None;
        let prediction = if beside {
            later = tensor;
            None
        } else if let (Some(model), Some(tensor)) = (&mut self.model, tensor) {
            match model.predict(tensor, pose) {
                Ok(prediction) => Some(prediction),
                Err(_) => {
                    failed = true;
                    None
                }
            }
        } else {
            None
        };
        stages[2] = millis(stage);
        let stage = Instant::now();
        let mut obs = Observation {
            t_ms,
            face: false,
            gaze_deg: [0.0; 2],
            head_deg: [0.0; 3],
            openness: [0.0; 2],
            quality: 0.0,
        };
        let mut raw = if geometry.is_none() && frame_is_dark(frame) {
            Advice::TooDark
        } else {
            Advice::NoFace
        };
        let mut distance = None;
        let mut offsets = None;
        if let (Some(g), Some(p)) = (&geometry, &prediction) {
            offsets = Some(looked_at(g, p));
        }
        if geometry.is_none() {
            self.earlier = None;
        } else if beside {
            // As with all memory of the drawing path, not across a pause or a step back.
            offsets = self
                .earlier
                .take()
                .filter(|&(t, _)| t_ms > t && t_ms - t <= 200)
                .map(|(_, found)| found);
        }
        let setup = self.step_setup(t_ms, offsets, geometry.as_ref());
        if let Some(g) = &geometry {
            obs.face = true;
            obs.gaze_deg = match &offsets {
                Some(found) => offset(found.gaze_deg, self.lens.gaze_deg),
                None => midpoint(g.eyes[0].gaze(g.head), g.eyes[1].gaze(g.head)),
            };
            obs.head_deg = g.head;
            obs.openness = g.eyes.map(|eye| eye.openness);
            obs.quality = if failed { 0.0 } else { g.quality };
            raw = g.advice;
            distance = g.distance;
        }
        let advice = self.advice.step(t_ms, raw);
        let decision = self.policy.step(&obs);
        let context = self.policy.context_at(t_ms);
        stages[3] = millis(stage);
        let stage = Instant::now();
        let mut warped = false;
        let mut draw_model_ms = 0.0;
        if let Some(model) = &mut self.draw {
            let (warp_model, steady) = (&mut self.model, &mut self.draw_steady);
            let (drawn, gaze) = std::thread::scope(|scope| {
                let gaze = warp_model.as_mut().zip(later).map(|(warp_model, tensor)| {
                    scope.spawn(move || warp_model.predict(tensor, pose))
                });
                let drawn = match &geometry {
                    Some(g) if !failed && decision.strength > 0.0 => Some(draw_eyes(
                        model,
                        frame,
                        &g.eyes,
                        draw_head,
                        decision.strength,
                        t_ms,
                        Some(steady),
                        &mut draw_model_ms,
                    )),
                    _ => {
                        *steady = DrawSteady::default();
                        None
                    }
                };
                (drawn, gaze.map(|gaze| gaze.join()))
            });
            match drawn {
                Some(Ok(changed)) => warped = changed,
                Some(Err(_)) => failed = true,
                None => {}
            }
            // A gaze that failed is left out: the next frame takes it from the landmarks.
            if let (Some(g), Some(Ok(Ok(p)))) = (&geometry, &gaze) {
                self.earlier = Some((t_ms, looked_at(g, p)));
            }
        } else if let Some(g) = &geometry
            && !failed
        {
            let shared = offsets.map(|o| {
                shared_offset(
                    std::array::from_fn(|i| offset(o.offset[i], self.lens.offset[i])),
                    g.eyes.map(|eye| eye.angle),
                    g.eyes.map(|eye| eye.openness >= 0.25),
                )
            });
            for (i, eye) in g.eyes.iter().enumerate() {
                let wanted = shared.map(|o| {
                    let raw = o[i];
                    if eye.openness < 0.25 {
                        // A closing eye says nothing about where the person looks.
                        self.steady[i].reset();
                        raw
                    } else {
                        self.steady[i].step(t_ms, raw)
                    }
                });
                if decision.eye[i] <= 0.0 {
                    continue;
                }
                if let (Some(prediction), Some(wanted)) = (&prediction, wanted) {
                    // Geometry and model shapes are already validated before either eye is written.
                    if warp_model(frame, eye, decision.eye[i], wanted, prediction, i).is_err() {
                        failed = true;
                        break;
                    }
                    warped = true;
                } else {
                    warped |= warp_geometric(frame, eye, decision.eye[i], g.head);
                }
            }
        } else {
            self.steady = Default::default();
        }
        stages[4] = millis(stage) - draw_model_ms;
        stages[2] += draw_model_ms;
        Outcome {
            advice,
            strength: if warped { decision.strength } else { 0.0 },
            gaze: obs.gaze_deg,
            distance,
            context,
            stages,
            warped,
            failed,
            setup,
        }
    }

    fn step_setup(
        &mut self,
        t_ms: u64,
        found: Option<LensRest>,
        geometry: Option<&Geometry>,
    ) -> Option<SetupState> {
        let clear = geometry.is_some_and(|g| {
            g.quality >= 0.6
                && g.eyes.iter().all(|eye| eye.openness > 0.45)
                && g.head[0].abs().max(g.head[1].abs()) <= 20.0
        });
        let state = self.setup.as_mut()?.step(t_ms, found.filter(|_| clear));
        if state == SetupState::Looking {
            return None;
        }
        self.setup = None;
        if let SetupState::Done(lens) = state {
            self.set_lens(lens);
        }
        Some(state)
    }
}

/// What the warp model says about where the eyes look.
fn looked_at(g: &Geometry, p: &Prediction) -> LensRest {
    LensRest {
        offset: std::array::from_fn(|i| model_offset(&g.eyes[i], p, i)),
        gaze_deg: model_gaze(p, &g.eyes),
    }
}

fn millis(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1000.0
}

fn frame_is_dark(frame: &RgbFrame) -> bool {
    let mut count = 0;
    for y in 1..=5 {
        for x in 1..=5 {
            let p = [
                frame.width as f32 * x as f32 / 6.0,
                frame.height as f32 * y as f32 / 6.0,
            ];
            if luma(frame.sample(p)) < 32.0 {
                count += 1;
            }
        }
    }
    count >= 22
}
