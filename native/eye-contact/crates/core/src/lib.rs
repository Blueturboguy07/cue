use std::sync::Mutex;

mod draw;
mod face_pose;
mod head;
mod lens;
mod lids;
mod pair;
mod warp;
pub use draw::{
    CROP_NUDGES, CornerSteady, DRAW_AREA, DRAW_H, DRAW_W, DrawCrop, DrawError, DrawGate, DrawnEye,
    EyeGate, Look, PoseSteady, closed_eyes, closed_limit, compose_drawn, draw_head_pose,
    draw_input, eye_aspect_ratio, faint_eye, follow_weight, mask_mean, other_nudges, paste_drawn,
    shared_gate,
};
pub use face_pose::{HEAD_FIT_POINTS, fitted_head_pose};
pub use head::trained_head_pose;
pub use lens::{LensRest, LensSetup, SetupState, Steady};
pub use lids::{Layers, Lids, SKIN_REACH};
pub use pair::shared_offset;
pub use warp::{EyeRoi, Flow, Image, WarpError, apply_warp, geometric_flow, limit_flow};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Context {
    #[default]
    Idle,
    Listening,
    Asked,
    Speaking,
}

#[derive(Clone, Copy)]
pub struct Observation {
    pub t_ms: u64,
    pub face: bool,
    pub gaze_deg: [f32; 2],
    pub head_deg: [f32; 3],
    pub openness: [f32; 2],
    pub quality: f32,
}

#[derive(Clone, Copy)]
pub struct Decision {
    pub strength: f32,
    pub eye: [f32; 2],
}

pub(crate) fn smooth(x: f32) -> f32 {
    let x = x.clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

fn observation_is_finite(o: &Observation) -> bool {
    o.quality.is_finite()
        && o.gaze_deg
            .into_iter()
            .chain(o.head_deg)
            .chain(o.openness)
            .all(f32::is_finite)
}

pub fn target_strength(o: &Observation, ctx: Context) -> f32 {
    if !o.face || !observation_is_finite(o) {
        return 0.0;
    }
    let (start, end) = match ctx {
        Context::Asked | Context::Speaking => (18.0, 25.0),
        Context::Listening | Context::Idle => (15.0, 22.0),
    };
    let theta = o.gaze_deg[0].hypot(o.gaze_deg[1]);
    let eta = o.head_deg[0].abs().max(o.head_deg[1].abs());
    (1.0 - smooth((theta - start) / (end - start)))
        * (1.0 - smooth((eta - 15.0) / 15.0))
        * smooth((o.quality - 0.35) / 0.25)
}

pub struct Policy {
    enabled: bool,
    max_strength: f32,
    context: (Context, u64),
    strength: f32,
    previous_t: Option<u64>,
    last_face: Option<(u64, f32)>,
    /// Some when strength may only rest at off or full.
    switch: Option<Switch>,
}

/// The target from which a two state policy turns on, the one at which it turns off, and how long
/// the target must stay there.
const TURN_ON: f32 = 0.8;
const TURN_OFF: f32 = 0.2;
const TURN_AFTER_MS: u64 = 100;

#[derive(Clone, Copy, Default)]
struct Switch {
    on: bool,
    /// Since when the target has asked for the other state.
    since: Option<u64>,
}

impl Switch {
    fn step(&mut self, t_ms: u64, target: f32) {
        let other = if self.on {
            target <= TURN_OFF
        } else {
            target >= TURN_ON
        };
        if !other {
            self.since = None;
            return;
        }
        let since = self.since.filter(|&since| since <= t_ms).unwrap_or(t_ms);
        self.since = Some(since);
        if t_ms - since >= TURN_AFTER_MS {
            *self = Self {
                on: !self.on,
                since: None,
            };
        }
    }
}

impl Default for Policy {
    fn default() -> Self {
        Self::new()
    }
}

impl Policy {
    pub fn new() -> Self {
        Self {
            enabled: false,
            max_strength: 1.0,
            context: (Context::Idle, 0),
            strength: 0.0,
            previous_t: None,
            last_face: None,
            switch: None,
        }
    }

    /// For the drawing model, whose half strength shows both eyes at once: strength then heads only
    /// for off or full, and any max strength above 0 counts as full.
    pub fn set_two_state(&mut self, two_state: bool) {
        if two_state != self.switch.is_some() {
            self.switch = two_state.then(Switch::default);
        }
    }

    pub fn set_enabled(&mut self, on: bool) {
        if on && !self.enabled {
            self.strength = 0.0;
            self.previous_t = None;
            self.last_face = None;
            self.switch = self.switch.map(|_| Switch::default());
        }
        self.enabled = on;
    }

    pub fn set_max_strength(&mut self, v: f32) {
        self.max_strength = if v.is_nan() { 0.0 } else { v.clamp(0.0, 1.0) };
    }

    pub fn set_context(&mut self, ctx: Context, t_ms: u64) {
        self.context = (ctx, t_ms);
    }

    pub fn context_at(&self, t_ms: u64) -> Context {
        let (ctx, since) = self.context;
        let age = t_ms.saturating_sub(since);
        if age > 10_000 {
            Context::Idle
        } else if ctx == Context::Asked && age > 8_000 {
            Context::Listening
        } else {
            ctx
        }
    }

    pub fn step(&mut self, o: &Observation) -> Decision {
        let dt = self
            .previous_t
            .replace(o.t_ms)
            .map_or(0, |t| o.t_ms.saturating_sub(t).min(100)) as f32;
        let target = if o.face {
            let target = target_strength(o, self.context_at(o.t_ms));
            self.last_face = Some((o.t_ms, target));
            target
        } else if observation_is_finite(o) {
            self.last_face
                .filter(|(t, _)| o.t_ms >= *t && o.t_ms - t <= 100)
                .map_or(0.0, |(_, target)| target)
        } else {
            0.0
        };
        let mut target = if self.enabled { target } else { 0.0 };
        if let Some(switch) = &mut self.switch {
            // Turned off, or a face gone for longer than it is held: nothing to wait for.
            let gone = !o.face
                && self
                    .last_face
                    .is_none_or(|(t, _)| o.t_ms < t || o.t_ms - t > 100);
            if !self.enabled || gone {
                *switch = Switch::default();
            } else {
                switch.step(o.t_ms, target);
            }
            target = if switch.on { 1.0 } else { 0.0 };
        }
        if target >= self.strength {
            self.strength = (self.strength + 0.004 * dt).min(target);
        } else {
            self.strength = (self.strength - 0.008 * dt).max(target);
        }
        let strength = if self.switch.is_some() && self.max_strength > 0.0 {
            self.strength
        } else {
            self.strength.min(self.max_strength)
        };
        let eye = o.openness.map(|open| {
            if open.is_finite() {
                strength * smooth((open - 0.25) / 0.25)
            } else {
                0.0
            }
        });
        Decision { strength, eye }
    }
}

pub fn distance_mm(iris_diameter_px: f32, focal_px: f32) -> Option<f32> {
    if iris_diameter_px.is_finite()
        && iris_diameter_px > 0.0
        && focal_px.is_finite()
        && focal_px > 0.0
    {
        Some((11.7_f64 * f64::from(focal_px) / f64::from(iris_diameter_px)) as f32)
    } else {
        None
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Advice {
    #[default]
    Ok,
    TooDark,
    Backlit,
    GlassesGlare,
    TooFar,
    FaceTurned,
    NoFace,
}

#[derive(Default)]
pub struct AdviceTracker {
    shown: Advice,
    candidate: Option<(Advice, u64)>,
}

impl AdviceTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn step(&mut self, t_ms: u64, raw: Advice) -> Advice {
        if raw == self.shown {
            self.candidate = None;
        } else if let Some((pending, start)) = self.candidate
            && pending == raw
            && t_ms >= start
        {
            let hold = if raw == Advice::Ok { 1000 } else { 500 };
            if t_ms - start >= hold {
                self.shown = raw;
                self.candidate = None;
            }
        } else {
            self.candidate = Some((raw, t_ms));
        }
        self.shown
    }
}

pub struct Latest<T>(Mutex<Option<T>>);

impl<T> Default for Latest<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> Latest<T> {
    pub fn new() -> Self {
        Self(Mutex::new(None))
    }

    pub fn put(&self, v: T) -> bool {
        let previous = self.0.lock().unwrap_or_else(|e| e.into_inner()).replace(v);
        previous.is_some()
    }

    pub fn take(&self) -> Option<T> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).take()
    }
}
