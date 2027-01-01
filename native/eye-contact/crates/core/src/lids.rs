use crate::smooth;

type Point = [f32; 2];

/// How far the upper lid, and the lower one, travel with the iris.
const UPPER_FOLLOW: f32 = 0.95;
const LOWER_FOLLOW: f32 = 0.45;
/// The skin above and below the lids settles over this share of the eye width.
pub const SKIN_REACH: f32 = 0.26;
/// Height of the blend between a still lid and the turning eyeball, in eye widths: about one pixel on a webcam.
const LID_EDGE: f32 = 0.03;
/// Corner blend length per eye width of sideways move. Above 3, the steepest slope of the blend cannot fold the picture.
const CORNER_STRETCH: f32 = 4.0;

/// The two lids in the eye's own axes: x along the line between the corners, y down, zero in the middle between them.
/// Each lid is a line from corner to corner, left to right.
pub struct Lids {
    upper: [Point; 9],
    lower: [Point; 9],
}

/// Where the output at one point is taken from, as backward offsets for the two things that can be seen there.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Layers {
    /// The lid skin. It never moves sideways.
    pub skin: Point,
    /// The eyeball, which turns behind the lids.
    pub eye: Point,
    /// How much of the point is eyeball: 0 on the skin, 1 inside the opening.
    pub share: f32,
}

impl Lids {
    /// `outline` runs once around the opening: 9 points along one lid with both corners, then the 7 inner points of the
    /// other lid on the way back.
    pub fn new(outline: [Point; 16]) -> Self {
        let side = |start: usize| {
            let mut line: [Point; 9] = std::array::from_fn(|i| outline[(start + i) % 16]);
            line.sort_by(|a, b| a[0].total_cmp(&b[0]));
            line
        };
        let (a, b) = (side(0), side(8));
        let height = |line: &[Point; 9]| line.iter().map(|p| p[1]).sum::<f32>();
        if height(&a) <= height(&b) {
            Self { upper: a, lower: b }
        } else {
            Self { upper: b, lower: a }
        }
    }

    fn height_at(line: &[Point; 9], x: f32) -> f32 {
        if x <= line[0][0] {
            return line[0][1];
        }
        for pair in line.windows(2) {
            if x <= pair[1][0] {
                let along = (x - pair[0][0]) / (pair[1][0] - pair[0][0]).max(0.001);
                return pair[0][1] + (pair[1][1] - pair[0][1]) * along;
            }
        }
        line[8][1]
    }

    /// The layers at output point `p` when the iris itself is offset by `iris`, all in one unit, with `width` from
    /// corner to corner. The lids follow the eye up and down, as real ones do. Without that a reader's lowered lids
    /// still say "reading" however far the iris moves.
    pub fn layers(&self, p: Point, iris: Point, width: f32) -> Layers {
        let from_corner = 1.0 - (2.0 * p[0] / width).abs();
        let lid = smooth(from_corner / 0.55);
        let ball = smooth(from_corner / 0.35);
        let top = UPPER_FOLLOW * iris[1] * lid;
        let bottom = LOWER_FOLLOW * iris[1] * lid;
        let (upper, lower) = (
            Self::height_at(&self.upper, p[0]),
            Self::height_at(&self.lower, p[0]),
        );
        let settle = |distance: f32| 1.0 - smooth(distance / (SKIN_REACH * width));
        let y = if p[1] < upper {
            top * settle(upper - p[1])
        } else if p[1] > lower {
            bottom * settle(p[1] - lower)
        } else {
            let t = smooth((p[1] - upper) / (0.10 * width));
            let u = smooth((lower - p[1]) / (0.13 * width));
            (1.0 - t) * top + t * ((1.0 - u) * bottom + u * iris[1] * ball)
        };
        // Sideways the lids stay put and the whole eyeball turns behind them. What counts is where the picture comes
        // from, because the lids have moved by now. A wide blend here would bend the iris.
        // The iris often touches the lower lid line, so the blend lies outside the opening there.
        let from = p[1] + y;
        let edge = LID_EDGE * width;
        let share = smooth((from - upper) / edge) * smooth((lower - from) / edge + 1.0);
        // The old picture has white of the eye, or the old iris, right at the lid. Next to a moved iris that shows as
        // light or dark specks, so there the skin layer repeats the lid's own edge.
        let moved = (iris[0].abs() / edge).min(1.0);
        let skin = if share == 0.0 || share == 1.0 {
            y
        } else if from < upper + edge {
            y + (upper - from) * moved
        } else {
            y + (lower + edge - from) * moved
        };
        // On the side the iris leaves, a short blend would run backwards and show the corner twice. The iris is far
        // from there, so that blend can grow with the move.
        let reach = if p[0] * iris[0] > 0.0 {
            (CORNER_STRETCH * (iris[0] / width).abs()).clamp(0.35, 1.0)
        } else {
            0.35
        };
        Layers {
            skin: [0.0, skin],
            eye: [iris[0] * smooth(from_corner / reach), y],
            share,
        }
    }
}
