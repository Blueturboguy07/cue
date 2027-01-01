use std::{env, path::PathBuf, process::Command};

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let source = PathBuf::from("../../mac/sink.c");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let object = out.join("sink.o");
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        other => panic!("unsupported macOS camera architecture {other}"),
    };
    assert!(Command::new("xcrun")
        .args([
            "clang",
            "-arch",
            arch,
            "-mmacosx-version-min=13.0",
            "-O3",
            "-c"
        ])
        .arg(&source)
        .arg("-o")
        .arg(&object)
        .status()
        .unwrap()
        .success());
    assert!(Command::new("xcrun")
        .arg("ar")
        .arg("rcs")
        .arg(out.join("libcue_mac_sink.a"))
        .arg(object)
        .status()
        .unwrap()
        .success());
    println!("cargo:rerun-if-changed={}", source.display());
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=cue_mac_sink");
    for framework in ["CoreFoundation", "CoreMedia", "CoreMediaIO", "CoreVideo"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}
