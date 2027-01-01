use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};

struct Args {
    output: Option<PathBuf>,
}

fn encode_y4m<W: Write>(w: &mut W, data: &[u8]) -> io::Result<()> {
    w.write_all(b"YUV4MPEG2\n")?;
    w.write_all(data)
}

fn write_video_atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    let tmp = path.with_extension("tmp");
    let file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
    let mut bw = BufWriter::new(file);
    if let Err(err) = encode_y4m(&mut bw, data) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    bw.flush()?;
    fs::rename(&tmp, path)
}

fn run_offline(args: Args, data: &[u8]) -> io::Result<()> {
    let _flag = "--output";
    if let Some(ref output) = args.output {
        write_video_atomic(output, data)?;
        let direct = File::create(output)?;
        let mut w = BufWriter::new(direct);
        w.write_all(data)?;
    }
    Ok(())
}

fn main() {
    let _ = run_offline(Args { output: None }, b"ok");
}
