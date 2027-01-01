//! The head pose the drawing model was trained with: MediaPipe's fit of its standard face to the mesh.
//! Rule EC-35 in docs/INVARIANTS.md. The table is the Procrustes basis of MediaPipe's face geometry metadata
//! (`geometry_pipeline_metadata_landmarks` in face_landmarker.task, Apache-2.0): mesh index, weight, and the
//! point on the standard face, x to the picture's right, y up, z toward the camera.

const BASIS: [(usize, f32, [f32; 3]); 33] = [
    (4, 0.07090994, [0.0, -0.46317, 7.58658]),
    (6, 0.032100145, [0.0, 2.473255, 5.788627]),
    (10, 0.008446551, [0.0, 8.261778, 4.481535]),
    (33, 0.05872417, [-4.445859, 2.663991, 3.173422]),
    (54, 0.00766708, [-6.279331, 6.615427, 1.42585]),
    (67, 0.009078059, [-3.523964, 8.005976, 3.729163]),
    (117, 0.009791938, [-5.258659, 0.945811, 2.974312]),
    (119, 0.014565368, [-3.300681, 0.861641, 3.872784]),
    (121, 0.018591361, [-1.820731, 1.467954, 4.224124]),
    (127, 0.0051979944, [-7.743095, 2.364999, -2.005167]),
    (129, 0.120625205, [-1.785794, -0.978284, 4.85047]),
    (132, 0.0055600186, [-7.270895, -2.890917, -2.252455]),
    (133, 0.053286184, [-1.856432, 2.585245, 3.757904]),
    (136, 0.066890456, [-5.085276, -7.17859, 0.714711]),
    (143, 0.014816548, [-6.407571, 2.236021, 1.560843]),
    (147, 0.014262834, [-6.234883, -1.94443, 1.663542]),
    (198, 0.025462192, [-1.246815, 0.230297, 5.681036]),
    (205, 0.04725228, [-3.832928, -1.537326, 4.137731]),
    (263, 0.05872417, [4.445859, 2.663991, 3.173422]),
    (284, 0.00766708, [6.279331, 6.615427, 1.42585]),
    (297, 0.009078059, [3.523964, 8.005976, 3.729163]),
    (346, 0.009791938, [5.258659, 0.945811, 2.974312]),
    (348, 0.014565368, [3.300681, 0.861641, 3.872784]),
    (350, 0.018591361, [1.820731, 1.467954, 4.224124]),
    (356, 0.0051979944, [7.743095, 2.364999, -2.005167]),
    (358, 0.120625205, [1.785794, -0.978284, 4.85047]),
    (361, 0.0055600186, [7.270895, -2.890917, -2.252455]),
    (362, 0.053286184, [1.856432, 2.585245, 3.757904]),
    (365, 0.066890456, [5.085276, -7.17859, 0.714711]),
    (372, 0.014816548, [6.407571, 2.236021, 1.560843]),
    (376, 0.014262834, [6.234883, -1.94443, 1.663542]),
    (420, 0.025462192, [1.246815, 0.230297, 5.681036]),
    (425, 0.04725228, [3.832928, -1.537326, 4.137731]),
];

/// The mesh points [`fitted_head_pose`] takes, in its order.
pub const HEAD_FIT_POINTS: [usize; 33] = {
    let mut ids = [0; 33];
    let mut i = 0;
    while i < 33 {
        ids[i] = BASIS[i].0;
        i += 1;
    }
    ids
};

/// Height of the assumed camera view one unit in front of it: a vertical field of view of 63 degrees.
const VIEW_HEIGHT: f64 = 1.225_600_856_915_398_4;

type Vector = [f64; 3];

/// [yaw, pitch] of the head in degrees, positive yaw toward the right of the picture, positive pitch chin down.
/// `points` are the mesh points [`HEAD_FIT_POINTS`] names: x and y in picture pixels, z in the same unit,
/// negative toward the camera. A picture without size, points without spread or depth that make no sense,
/// or a number that is not finite give [0, 0].
#[allow(clippy::neg_cmp_op_on_partial_ord)] // `!(a > b)` is also true for NaN.
pub fn fitted_head_pose(points: &[[f32; 3]; 33], width: usize, height: usize) -> [f32; 2] {
    if width == 0 || height == 0 || points.iter().flatten().any(|v| !v.is_finite()) {
        return [0.0; 2];
    }
    let view_width = VIEW_HEIGHT * width as f64 / height as f64;
    let flat: [Vector; 33] = points.map(|[x, y, z]| {
        [
            (f64::from(x) / width as f64 - 0.5) * view_width,
            (0.5 - f64::from(y) / height as f64) * VIEW_HEIGHT,
            f64::from(z) / width as f64 * view_width,
        ]
    });
    let depth: f64 = (0..33).map(|i| flat[i][2] * weight(i)).sum::<f64>() / total_weight();
    // Perspective needs the distance, and the distance needs the face's size: two rounds settle it.
    let placed = |scale: f64| -> [Vector; 33] {
        flat.map(|[x, y, z]| {
            let z = (z - depth + 1.0) / scale;
            [x * z, y * z, -z]
        })
    };
    let (first, _) = fit(&flat.map(|[x, y, z]| [x, y, -z]));
    if !(first > 1e-9) {
        return [0.0; 2];
    }
    let (second, _) = fit(&placed(first));
    if !(first * second > 1e-9) {
        return [0.0; 2];
    }
    let (_, r) = fit(&placed(first * second));
    let pitch = r[2][1].atan2(r[2][2]).to_degrees();
    let yaw = (-r[2][0]).atan2(r[0][0].hypot(r[1][0])).to_degrees();
    if yaw.is_finite() && pitch.is_finite() {
        [yaw as f32, pitch as f32]
    } else {
        [0.0; 2]
    }
}

fn weight(i: usize) -> f64 {
    f64::from(BASIS[i].1)
}

fn total_weight() -> f64 {
    (0..33).map(weight).sum()
}

/// The weighted best fit of the standard face onto `target`: its size factor and rotation (row, column).
fn fit(target: &[Vector; 33]) -> (f64, [Vector; 3]) {
    let total = total_weight();
    let source = BASIS.map(|(_, _, p)| p.map(f64::from));
    let middle = |points: &[Vector; 33]| -> Vector {
        std::array::from_fn(|k| (0..33).map(|i| weight(i) * points[i][k]).sum::<f64>() / total)
    };
    let (from, to) = (middle(&source), middle(target));
    let mut h = [[0.0; 3]; 3];
    let mut spread = 0.0;
    for i in 0..33 {
        for a in 0..3 {
            spread += weight(i) * (source[i][a] - from[a]).powi(2);
            for b in 0..3 {
                h[a][b] += weight(i) * (source[i][a] - from[a]) * (target[i][b] - to[b]);
            }
        }
    }
    // Horn's method: the best rotation is the top eigenvector of this matrix, as a quaternion.
    let [[xx, xy, xz], [yx, yy, yz], [zx, zy, zz]] = h;
    let (value, [w, x, y, z]) = top_eigenvector([
        [xx + yy + zz, yz - zy, zx - xz, xy - yx],
        [yz - zy, xx - yy - zz, xy + yx, zx + xz],
        [zx - xz, xy + yx, yy - xx - zz, yz + zy],
        [xy - yx, zx + xz, yz + zy, zz - xx - yy],
    ]);
    let rotation = [
        [
            1.0 - 2.0 * (y * y + z * z),
            2.0 * (x * y - w * z),
            2.0 * (x * z + w * y),
        ],
        [
            2.0 * (x * y + w * z),
            1.0 - 2.0 * (x * x + z * z),
            2.0 * (y * z - w * x),
        ],
        [
            2.0 * (x * z - w * y),
            2.0 * (y * z + w * x),
            1.0 - 2.0 * (x * x + y * y),
        ],
    ];
    (value / spread, rotation)
}

/// The largest eigenvalue of a symmetric 4 by 4 matrix and its unit eigenvector, by Jacobi rotations.
fn top_eigenvector(mut m: [[f64; 4]; 4]) -> (f64, [f64; 4]) {
    let mut v = [[0.0; 4]; 4];
    for (i, row) in v.iter_mut().enumerate() {
        row[i] = 1.0;
    }
    for _ in 0..12 {
        for p in 0..3 {
            for q in p + 1..4 {
                if m[p][q].abs() < 1e-300 {
                    continue;
                }
                let theta = (m[q][q] - m[p][p]) / (2.0 * m[p][q]);
                let t = theta.signum() / (theta.abs() + theta.hypot(1.0));
                let c = 1.0 / t.hypot(1.0);
                let s = t * c;
                for row in m.iter_mut().chain(v.iter_mut()) {
                    let (a, b) = (row[p], row[q]);
                    row[p] = c * a - s * b;
                    row[q] = s * a + c * b;
                }
                let (first, second) = (m[p], m[q]);
                m[p] = std::array::from_fn(|k| c * first[k] - s * second[k]);
                m[q] = std::array::from_fn(|k| s * first[k] + c * second[k]);
            }
        }
    }
    let best = (1..4).fold(0, |best, i| if m[i][i] > m[best][best] { i } else { best });
    (m[best][best], std::array::from_fn(|k| v[k][best]))
}
