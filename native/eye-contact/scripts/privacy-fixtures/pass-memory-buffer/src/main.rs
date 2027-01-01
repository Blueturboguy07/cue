use std::io::{self, BufWriter, Cursor, Write};

fn serialize_in_memory(raw: &[u8]) -> io::Result<Vec<u8>> {
    let mut buf = Vec::with_capacity(raw.len() + 16);
    buf.write_all(b"YUV4MPEG2\n")?;
    buf.write_all(raw)?;

    let mut cur = Cursor::new(Vec::new());
    cur.write_all(&buf)?;

    let mut bw = BufWriter::new(Vec::new());
    bw.write_all(cur.get_ref())?;
    let mut out = io::stdout().lock();
    out.write_all(b"{\"ev\":\"status\"}\n")?;
    Ok(bw.into_inner().unwrap_or_default())
}

fn main() {
    let _ = serialize_in_memory(b"bytes");
}
