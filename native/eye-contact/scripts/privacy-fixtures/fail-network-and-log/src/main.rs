use std::net::TcpStream;

fn main() {
    let gaze_deg = [1.0f32, -2.0];
    eprintln!("gaze_deg={:?}", gaze_deg);
    let _ = TcpStream::connect("127.0.0.1:9");
}
