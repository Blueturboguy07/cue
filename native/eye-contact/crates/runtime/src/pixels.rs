pub type Point = [f32; 2];

pub struct RgbFrame {
    pub width: usize,
    pub height: usize,
    pub rgba: Vec<u8>,
}

pub fn offset(p: Point, base: Point) -> Point {
    [p[0] - base[0], p[1] - base[1]]
}

pub fn add(a: Point, b: Point) -> Point {
    [a[0] + b[0], a[1] + b[1]]
}

pub fn midpoint(a: Point, b: Point) -> Point {
    [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5]
}

pub fn length(p: Point) -> f32 {
    p[0].hypot(p[1])
}

pub fn rotate([x, y]: Point, angle: f32) -> Point {
    let (sin, cos) = angle.sin_cos();
    [cos * x - sin * y, sin * x + cos * y]
}

pub fn smooth(x: f32) -> f32 {
    let x = x.clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

/// Returns a bilinearly sampled RGB value. Coordinates address pixel centers.
pub fn sample<const CHANNELS: usize>(
    data: &[u8],
    width: usize,
    height: usize,
    p: Point,
) -> [f32; 3] {
    let x = p[0].clamp(0.0, (width - 1) as f32);
    let y = p[1].clamp(0.0, (height - 1) as f32);
    let x0 = x.floor() as usize;
    let y0 = y.floor() as usize;
    let x1 = (x0 + 1).min(width - 1);
    let y1 = (y0 + 1).min(height - 1);
    let fx = x.fract();
    let fy = y.fract();
    std::array::from_fn(|ch| {
        let pixel = |x, y| f32::from(data[(y * width + x) * CHANNELS + ch]);
        let top = pixel(x0, y0) * (1.0 - fx) + pixel(x1, y0) * fx;
        let bottom = pixel(x0, y1) * (1.0 - fx) + pixel(x1, y1) * fx;
        top * (1.0 - fy) + bottom * fy
    })
}

impl RgbFrame {
    pub fn sample(&self, p: Point) -> [f32; 3] {
        sample::<4>(&self.rgba, self.width, self.height, p)
    }
}

pub fn luma(rgb: [f32; 3]) -> f32 {
    0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
}

#[derive(Clone, Copy)]
pub struct Square {
    pub center: Point,
    pub side: f32,
    pub angle: f32,
}

impl Square {
    pub fn project(&self, [x, y]: Point, n: f32) -> Point {
        let px = self.side / n;
        add(
            self.center,
            rotate([(x - n * 0.5) * px, (y - n * 0.5) * px], self.angle),
        )
    }

    pub fn fill_tensor(
        &self,
        frame: &RgbFrame,
        n: usize,
        scale: f32,
        bias: f32,
        values: &mut [f32],
    ) {
        if frame.width == 0 || frame.height == 0 {
            values.fill(bias);
            return;
        }
        let step = self.side / n as f32;
        let (sin, cos) = self.angle.sin_cos();
        let x_step = [cos * step, sin * step];
        let y_step = [-sin * step, cos * step];
        let k = scale / 255.0;
        let (wf, hf) = (frame.width as f32, frame.height as f32);
        let (max_x, max_y) = ((frame.width - 1) as f32, (frame.height - 1) as f32);
        let stride = frame.width * 4;
        let rgba = frame.rgba.as_slice();
        let origin = self.project([0.5, 0.5], n as f32);
        let fill_rows = |start_y: usize, slice: &mut [f32]| {
            for (dy, row) in slice.chunks_exact_mut(n * 3).enumerate() {
                let yf = (start_y + dy) as f32;
                let row_start = [origin[0] + yf * y_step[0], origin[1] + yf * y_step[1]];
                for (x, dst) in row.as_chunks_mut::<3>().0.iter_mut().enumerate() {
                    let xf = x as f32;
                    let p = [row_start[0] + xf * x_step[0], row_start[1] + xf * x_step[1]];
                    if p[0] >= 0.0 && p[1] >= 0.0 && p[0] < max_x && p[1] < max_y {
                        let x0 = p[0] as usize;
                        let y0 = p[1] as usize;
                        let fx = p[0] - x0 as f32;
                        let fy = p[1] - y0 as f32;
                        let w00 = (1.0 - fx) * (1.0 - fy);
                        let w10 = fx * (1.0 - fy);
                        let w01 = (1.0 - fx) * fy;
                        let w11 = fx * fy;
                        let i00 = y0 * stride + x0 * 4;
                        let i01 = i00 + stride;
                        let r0 = &rgba[i00..i00 + 7];
                        let r1 = &rgba[i01..i01 + 7];
                        dst[0] = (f32::from(r0[0]) * w00
                            + f32::from(r0[4]) * w10
                            + f32::from(r1[0]) * w01
                            + f32::from(r1[4]) * w11)
                            * k
                            + bias;
                        dst[1] = (f32::from(r0[1]) * w00
                            + f32::from(r0[5]) * w10
                            + f32::from(r1[1]) * w01
                            + f32::from(r1[5]) * w11)
                            * k
                            + bias;
                        dst[2] = (f32::from(r0[2]) * w00
                            + f32::from(r0[6]) * w10
                            + f32::from(r1[2]) * w01
                            + f32::from(r1[6]) * w11)
                            * k
                            + bias;
                    } else if p[0] >= 0.0 && p[1] >= 0.0 && p[0] < wf && p[1] < hf {
                        let rgb = frame.sample(p);
                        dst[0] = rgb[0] * k + bias;
                        dst[1] = rgb[1] * k + bias;
                        dst[2] = rgb[2] * k + bias;
                    } else {
                        dst[0] = bias;
                        dst[1] = bias;
                        dst[2] = bias;
                    }
                }
            }
        };
        if n >= 256 {
            let mid = n / 2;
            let (top, bottom) = values.split_at_mut(mid * n * 3);
            std::thread::scope(|scope| {
                scope.spawn(|| fill_rows(mid, bottom));
                fill_rows(0, top);
            });
        } else {
            fill_rows(0, values);
        }
    }
}
