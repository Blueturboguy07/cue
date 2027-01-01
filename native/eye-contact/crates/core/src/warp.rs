use crate::smooth;

pub struct Image<'a> {
    pub width: usize,
    pub height: usize,
    pub rgba: &'a mut [u8],
}

pub struct EyeRoi {
    pub x: usize,
    pub y: usize,
    pub w: usize,
    pub h: usize,
    pub iris_diameter_px: f32,
}

pub struct Flow<'a> {
    pub w: usize,
    pub h: usize,
    pub dx_dy: &'a [f32],
    pub gain: &'a [f32],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WarpError {
    ImageShape,
    RoiBounds,
    FlowShape,
}

impl std::fmt::Display for WarpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::ImageShape => "invalid RGBA image dimensions",
            Self::RoiBounds => "eye ROI is outside the image",
            Self::FlowShape => "flow dimensions do not match the eye ROI",
        })
    }
}

impl std::error::Error for WarpError {}

pub fn limit_flow(dx: f32, dy: f32, iris_diameter_px: f32) -> (f32, f32) {
    if !dx.is_finite()
        || !dy.is_finite()
        || !iris_diameter_px.is_finite()
        || iris_diameter_px <= 0.0
    {
        return (0.0, 0.0);
    }
    let length = f64::from(dx).hypot(f64::from(dy));
    let max_length = f64::from(iris_diameter_px) * 0.45;
    if length <= max_length {
        (dx, dy)
    } else {
        let scale = max_length / length;
        (
            (f64::from(dx) * scale) as f32,
            (f64::from(dy) * scale) as f32,
        )
    }
}

pub fn apply_warp(
    img: &mut Image<'_>,
    roi: &EyeRoi,
    flow: &Flow<'_>,
    strength: f32,
) -> Result<(), WarpError> {
    if img
        .width
        .checked_mul(img.height)
        .and_then(|p| p.checked_mul(4))
        != Some(img.rgba.len())
    {
        return Err(WarpError::ImageShape);
    }
    if roi.w == 0
        || roi.h == 0
        || roi.w > img.width.saturating_sub(roi.x)
        || roi.h > img.height.saturating_sub(roi.y)
    {
        return Err(WarpError::RoiBounds);
    }
    let count = roi.w * roi.h;
    if flow.w != roi.w
        || flow.h != roi.h
        || flow.dx_dy.len() != 2 * count
        || flow.gain.len() != count
    {
        return Err(WarpError::FlowShape);
    }
    if !strength.is_finite() || strength <= 0.0 {
        return Ok(());
    }
    let strength = strength.min(1.0);
    let stride = img.width * 4;
    let mut source = Vec::with_capacity(4 * count);
    for y in roi.y..roi.y + roi.h {
        let start = y * stride + roi.x * 4;
        source.extend_from_slice(&img.rgba[start..start + roi.w * 4]);
    }
    for y in 0..roi.h {
        for x in 0..roi.w {
            let i = y * roi.w + x;
            let (dx, dy) = limit_flow(
                flow.dx_dy[2 * i],
                flow.dx_dy[2 * i + 1],
                roi.iris_diameter_px,
            );
            let gain = flow.gain[i];
            let gain = if gain.is_finite() {
                gain.clamp(0.5, 1.5)
            } else {
                1.0
            };
            if dx == 0.0 && dy == 0.0 && gain == 1.0 {
                continue;
            }
            let sx = (x as f32 + dx * strength).clamp(0.0, (roi.w - 1) as f32);
            let sy = (y as f32 + dy * strength).clamp(0.0, (roi.h - 1) as f32);
            let left = sx.floor() as usize;
            let top = sy.floor() as usize;
            let right = (left + 1).min(roi.w - 1);
            let bottom = (top + 1).min(roi.h - 1);
            let fx = sx - left as f32;
            let fy = sy - top as f32;
            let dest = (roi.y + y) * stride + (roi.x + x) * 4;
            let multiplier = 1.0 + (gain - 1.0) * strength;
            for channel in 0..3 {
                let get = |px, py| f32::from(source[(py * roi.w + px) * 4 + channel]);
                let upper = get(left, top) * (1.0 - fx) + get(right, top) * fx;
                let lower = get(left, bottom) * (1.0 - fx) + get(right, bottom) * fx;
                img.rgba[dest + channel] = ((upper * (1.0 - fy) + lower * fy) * multiplier)
                    .round()
                    .clamp(0.0, 255.0) as u8;
            }
        }
    }
    Ok(())
}

/// Returns interleaved backward offsets. The zero-to-one lid mask is in ROI order.
pub fn geometric_flow(
    roi: &EyeRoi,
    iris_center: [f32; 2],
    iris_target: [f32; 2],
    lid_mask: &[f32],
) -> Vec<f32> {
    let Some(count) = roi.w.checked_mul(roi.h) else {
        return Vec::new();
    };
    if lid_mask.len() != count
        || !iris_center
            .into_iter()
            .chain(iris_target)
            .all(f32::is_finite)
    {
        return Vec::new();
    }
    let (dx, dy) = limit_flow(
        iris_center[0] - iris_target[0],
        iris_center[1] - iris_target[1],
        roi.iris_diameter_px,
    );
    if dx == 0.0 && dy == 0.0 {
        return vec![0.0; count * 2];
    }
    let radius = roi.iris_diameter_px * 0.5;
    let target = [iris_center[0] - dx, iris_center[1] - dy];
    let mut flow = Vec::with_capacity(count * 2);
    for (i, &mask) in lid_mask.iter().enumerate() {
        let x = (i % roi.w) as f32;
        let y = (i / roi.w) as f32;
        let r = (x - target[0]).hypot(y - target[1]);
        let feather = 1.0 - smooth((r / radius - 1.0) / 2.0);
        let weight = if mask.is_finite() {
            mask.clamp(0.0, 1.0) * feather
        } else {
            0.0
        };
        flow.extend_from_slice(&[dx * weight, dy * weight]);
    }
    flow
}
