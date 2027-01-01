use std::io::{self, Write};

struct Y4mEncoder<W: Write> {
    out: W,
}

impl<W: Write> Y4mEncoder<W> {
    fn write_header(&mut self, w: usize, h: usize) -> io::Result<()> {
        write!(self.out, "YUV4MPEG2 W{} H{}\n", w, h)
    }

    fn write_frame(&mut self, frame: &[u8]) -> io::Result<()> {
        self.out.write_all(b"FRAME\n")?;
        self.out.write_all(frame)
    }
}

fn encode_generic<W: Write>(w: &mut W, payload: &[u8]) -> io::Result<()> {
    w.write_all(payload)
}

fn encode_impl(w: &mut impl Write, payload: &[u8]) -> io::Result<()> {
    w.write(payload)?;
    Ok(())
}

fn encode_dyn(w: &mut dyn Write, payload: &[u8]) -> io::Result<()> {
    w.write_all(payload)
}

fn encode_where<W>(w: &mut W, payload: &[u8]) -> io::Result<()>
where
    W: Write,
{
    w.write_all(payload)
}

fn main() {
    let mut enc = Y4mEncoder { out: Vec::new() };
    let _ = enc.write_header(64, 48);
    let _ = enc.write_frame(&[1, 2, 3]);
    let mut sink = Vec::new();
    let _ = encode_generic(&mut sink, b"abc");
    let _ = encode_impl(&mut sink, b"def");
    let _ = encode_dyn(&mut sink, b"ghi");
    let _ = encode_where(&mut sink, b"jkl");
}
