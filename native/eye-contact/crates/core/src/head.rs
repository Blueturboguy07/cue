//! The head turn measure `eye_warp.onnx` was trained with.

/// How far the face is turned and tipped, in degrees. Positive yaw is toward the right of the picture,
/// positive pitch is chin down. The points, in picture pixels, are both corners of the eye at the left of
/// the picture, both corners of the other eye, the nose tip, then the left and right edges of the face.
/// The constants belong to the trained model: change them only together with it.
pub fn trained_head_pose(points: [[f32; 2]; 7]) -> [f32; 2] {
    if points.iter().flatten().any(|v| !v.is_finite()) {
        return [0.0; 2];
    }
    let [a, b, c, d, nose, edge_l, edge_r] = points.map(|p| p.map(f64::from));
    let middle = |p: [f64; 2], q: [f64; 2]| [(p[0] + q[0]) * 0.5, (p[1] + q[1]) * 0.5];
    let minus = |p: [f64; 2], q: [f64; 2]| [p[0] - q[0], p[1] - q[1]];
    let [dx, dy] = minus(middle(c, d), middle(a, b));
    let apart = dx.hypot(dy);
    if apart < 1e-3 {
        return [0.0; 2];
    }
    let (ux, uy) = (dx / apart, dy / apart);
    let along = |[x, y]: [f64; 2]| x * ux + y * uy;
    let down = |[x, y]: [f64; 2]| y * ux - x * uy;
    let to_left = along(minus(nose, edge_l));
    let to_right = along(minus(edge_r, nose));
    let turn = (to_left - to_right) / (to_left + to_right).max(1e-6);
    let drop = down(minus(nose, middle(edge_l, edge_r))) / apart;
    [
        (38.86 * turn).clamp(-45.0, 45.0) as f32,
        (33.20 * (drop - 0.4263)).clamp(-35.0, 35.0) as f32,
    ]
}
