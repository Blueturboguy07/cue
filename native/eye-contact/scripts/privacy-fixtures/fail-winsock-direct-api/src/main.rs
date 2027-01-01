fn call_winsock() {
    let _ = WSAStartup(0);
}
fn WSAStartup(_: u16) -> i32 { 0 }
fn main() { tempfile::stub(); call_winsock(); }
