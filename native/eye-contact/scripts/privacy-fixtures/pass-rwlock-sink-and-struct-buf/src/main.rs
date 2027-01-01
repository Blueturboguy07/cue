use std::io::Write;
use std::sync::{Arc, RwLock};

trait FrameSink {
    fn write_frame(&mut self, rgba: &[u8]);
    fn write(&mut self, rgba: &[u8]);
}

struct PreviewSink {
    latest: Arc<RwLock<Vec<u8>>>,
    scratch: Vec<u8>,
}

impl FrameSink for PreviewSink {
    fn write_frame(&mut self, rgba: &[u8]) {
        if let Ok(mut guard) = self.latest.write() {
            guard.clear();
            guard.extend_from_slice(rgba);
        }
    }

    fn write(&mut self, rgba: &[u8]) {
        let _ = self.scratch.write_all(rgba);
    }
}

fn push_to_sink(sink: &mut dyn FrameSink, rgba: &[u8]) {
    sink.write_frame(rgba);
    sink.write(rgba);
}

fn main() {
    let mut sink = PreviewSink {
        latest: Arc::new(RwLock::new(Vec::new())),
        scratch: Vec::new(),
    };
    push_to_sink(&mut sink, &[1, 2, 3, 4]);
}
