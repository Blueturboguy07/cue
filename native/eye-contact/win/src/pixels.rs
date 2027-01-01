use cue_camera_sink::{HEIGHT, WIDTH};

pub(crate) const NV12_BYTES: usize = WIDTH * HEIGHT * 3 / 2;

pub(crate) fn to_nv12(rgba: &[u8], nv12: &mut [u8]) {
    let (luma, chroma) = nv12.split_at_mut(WIDTH * HEIGHT);
    for y in (0..HEIGHT).step_by(2) {
        for x in (0..WIDTH).step_by(2) {
            let mut red = 0;
            let mut green = 0;
            let mut blue = 0;
            for offset in [0, 1, WIDTH, WIDTH + 1] {
                let index = y * WIDTH + x + offset;
                let pixel = &rgba[index * 4..][..3];
                let (r, g, b) = (
                    i32::from(pixel[0]),
                    i32::from(pixel[1]),
                    i32::from(pixel[2]),
                );
                luma[index] = (16 + ((47 * r + 157 * g + 16 * b + 128) >> 8)) as u8;
                red += r;
                green += g;
                blue += b;
            }
            let index = (y / 2) * WIDTH + x;
            chroma[index] = (128 + ((-26 * red - 87 * green + 113 * blue + 512) >> 10)) as u8;
            chroma[index + 1] = (128 + ((113 * red - 102 * green - 11 * blue + 512) >> 10)) as u8;
        }
    }
}

pub(crate) fn idle_card() -> Vec<u8> {
    const SCALE: usize = 6;
    const MESSAGE: &[u8] = b"cue is not running";
    let mut card = vec![128u8; NV12_BYTES];
    let luma = &mut card[..WIDTH * HEIGHT];
    luma.fill(38);
    let left = (WIDTH - (MESSAGE.len() * 6 - 1) * SCALE) / 2;
    let top = (HEIGHT - 7 * SCALE) / 2;
    for (letter, ch) in MESSAGE.iter().enumerate() {
        let rows = match ch {
            b'c' => [0, 0, 0b01111, 0b10000, 0b10000, 0b10000, 0b01111],
            b'e' => [0, 0, 0b01110, 0b10001, 0b11111, 0b10000, 0b01111],
            b'g' => [0, 0, 0b01111, 0b10001, 0b01111, 0b00001, 0b01110],
            b'i' => [0, 0b00100, 0, 0b01100, 0b00100, 0b00100, 0b01110],
            b'n' => [0, 0, 0b10110, 0b11001, 0b10001, 0b10001, 0b10001],
            b'o' => [0, 0, 0b01110, 0b10001, 0b10001, 0b10001, 0b01110],
            b'r' => [0, 0, 0b10110, 0b11001, 0b10000, 0b10000, 0b10000],
            b's' => [0, 0, 0b01111, 0b10000, 0b01110, 0b00001, 0b11110],
            b't' => [0, 0b01000, 0b11110, 0b01000, 0b01000, 0b01001, 0b00110],
            b'u' => [0, 0, 0b10001, 0b10001, 0b10001, 0b10011, 0b01101],
            _ => [0; 7],
        };
        for (row, bits) in rows.iter().enumerate() {
            for column in 0..5 {
                if bits & (16 >> column) != 0 {
                    let x = left + (letter * 6 + column) * SCALE;
                    let base_y = top + row * SCALE;
                    for y in base_y..base_y + SCALE {
                        luma[y * WIDTH + x..][..SCALE].fill(235);
                    }
                }
            }
        }
    }
    card
}
