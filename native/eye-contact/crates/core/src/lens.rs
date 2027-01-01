use crate::smooth;

/// What the model still asks for while the person really looks into the lens. Offsets are in eye widths.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct LensRest {
    pub offset: [[f32; 2]; 2],
    pub gaze_deg: [f32; 2],
}

impl LensRest {
    pub fn is_usable(&self) -> bool {
        self.offset
            .iter()
            .all(|o| o.iter().all(|v| v.is_finite()) && o[0].hypot(o[1]) <= 0.12)
            && self.gaze_deg.iter().all(|v| v.is_finite())
            && self.gaze_deg[0].hypot(self.gaze_deg[1]) <= 15.0
    }
}

/// Learns a [`LensRest`] while the person looks into the lens.
pub struct LensSetup {
    started: Option<u64>,
    samples: Vec<[f32; 6]>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SetupState {
    Looking,
    Done(LensRest),
    /// Too few clear frames, or the eyes moved around.
    Failed,
}

impl Default for LensSetup {
    fn default() -> Self {
        Self::new()
    }
}

impl LensSetup {
    pub const LENGTH_MS: u64 = 3000;
    const MIN_SAMPLES: usize = 24;
    const MAX_SPREAD: f32 = 0.03;

    pub fn new() -> Self {
        Self {
            started: None,
            samples: Vec::new(),
        }
    }

    /// `sample` is `None` when this frame has no clear, open, forward-facing pair of eyes.
    pub fn step(&mut self, t_ms: u64, sample: Option<LensRest>) -> SetupState {
        let started = *self.started.get_or_insert(t_ms);
        if let Some(s) = sample
            && s.is_usable()
        {
            let [a, b] = s.offset;
            self.samples
                .push([a[0], a[1], b[0], b[1], s.gaze_deg[0], s.gaze_deg[1]]);
        }
        if t_ms.saturating_sub(started) < Self::LENGTH_MS {
            return SetupState::Looking;
        }
        if self.samples.len() < Self::MIN_SAMPLES {
            return SetupState::Failed;
        }
        let mid: [f32; 6] =
            std::array::from_fn(|i| median(self.samples.iter().map(|s| s[i]).collect()));
        let steady = (0..2).all(|eye| {
            median(
                self.samples
                    .iter()
                    .map(|s| (s[eye * 2] - mid[eye * 2]).hypot(s[eye * 2 + 1] - mid[eye * 2 + 1]))
                    .collect(),
            ) <= Self::MAX_SPREAD
        });
        if steady {
            SetupState::Done(LensRest {
                offset: [[mid[0], mid[1]], [mid[2], mid[3]]],
                gaze_deg: [mid[4], mid[5]],
            })
        } else {
            SetupState::Failed
        }
    }
}

fn median(mut values: Vec<f32>) -> f32 {
    values.sort_by(f32::total_cmp);
    values[values.len() / 2]
}

/// Calms the small shake in the model's offset without holding back a real eye movement.
#[derive(Clone, Copy, Default)]
pub struct Steady {
    last: Option<(u64, [f32; 2])>,
}

impl Steady {
    const CALM_MS: f32 = 150.0;
    const QUICK_MS: f32 = 12.0;

    pub fn reset(&mut self) {
        self.last = None;
    }

    /// `raw` is the iris offset in eye widths.
    pub fn step(&mut self, t_ms: u64, raw: [f32; 2]) -> [f32; 2] {
        if !raw.iter().all(|v| v.is_finite()) {
            self.reset();
            return [0.0; 2];
        }
        let next = match self.last {
            Some((t, before)) if t_ms > t && t_ms - t <= 200 => {
                let move_by = [raw[0] - before[0], raw[1] - before[1]];
                let quick = smooth((move_by[0].hypot(move_by[1]) - 0.03) / 0.04);
                let tau = Self::CALM_MS + (Self::QUICK_MS - Self::CALM_MS) * quick;
                let share = 1.0 - (-((t_ms - t) as f32) / tau).exp();
                [
                    before[0] + move_by[0] * share,
                    before[1] + move_by[1] * share,
                ]
            }
            Some((t, before)) if t_ms == t => before,
            _ => raw,
        };
        self.last = Some((t_ms, next));
        next
    }
}
