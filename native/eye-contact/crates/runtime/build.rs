fn main() {
    println!("cargo:rerun-if-changed=src/capture/mac.m");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let plist = std::env::current_dir()
            .unwrap()
            .join("src/capture/Info.plist");
        println!("cargo:rerun-if-changed={}", plist.display());
        for argument in [
            "-sectcreate",
            "__TEXT",
            "__info_plist",
            plist.to_str().unwrap(),
        ] {
            println!("cargo:rustc-link-arg-bin=cue-eye=-Xlinker");
            println!("cargo:rustc-link-arg-bin=cue-eye={argument}");
        }

        cc::Build::new()
            .file("src/capture/mac.m")
            .flag("-fobjc-arc")
            .flag("-mmacosx-version-min=13.0")
            .compile("cue_capture");
        for framework in ["AVFoundation", "Foundation", "CoreMedia", "CoreVideo"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
}
