//! Both eyes look at one place, so they get one correction.

/// Turns what the model saw in each eye into one shared offset, given back per eye.
///
/// `offsets` are iris offsets in eye widths, each in its own eye's axes, which are turned by `angles` radians
/// in the picture. An eye that is not `open`, or has a number that is not finite, has no say and gets
/// what the other eye shows. With no eye left to ask, both come back as they are, or as zero if not finite.
pub fn shared_offset(offsets: [[f32; 2]; 2], angles: [f32; 2], open: [bool; 2]) -> [[f32; 2]; 2] {
    let turn = |[x, y]: [f32; 2], angle: f32| {
        let (sin, cos) = angle.sin_cos();
        [x * cos - y * sin, x * sin + y * cos]
    };
    let finite = |i: usize| offsets[i].iter().all(|v| v.is_finite());
    let angle = |i: usize| {
        if angles[i].is_finite() {
            angles[i]
        } else {
            0.0
        }
    };
    let mut sum = [0.0; 2];
    let mut count = 0.0;
    for i in 0..2 {
        if open[i] && finite(i) {
            let [x, y] = turn(offsets[i], angle(i));
            sum = [sum[0] + x, sum[1] + y];
            count += 1.0;
        }
    }
    std::array::from_fn(|i| {
        if count > 0.0 {
            turn(sum.map(|v| v / count), -angle(i))
        } else if finite(i) {
            offsets[i]
        } else {
            [0.0; 2]
        }
    })
}
