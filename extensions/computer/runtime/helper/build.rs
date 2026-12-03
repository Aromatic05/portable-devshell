fn main() {
    #[cfg(target_os = "macos")]
    {
        use std::env;
        use std::path::PathBuf;
        use std::process::Command;

        println!("cargo:rerun-if-changed=src/backend/macos_sck.m");

        let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR not set"));
        let obj_path = out_dir.join("macos_sck.o");
        let lib_path = out_dir.join("libmacos_sck.a");

        let status = Command::new("clang")
            .args([
                "-c",
                "-O2",
                "-fobjc-arc",
                "-mmacosx-version-min=12.3",
                "-x",
                "objective-c",
                "src/backend/macos_sck.m",
                "-o",
            ])
            .arg(&obj_path)
            .status()
            .expect("failed to invoke clang for macos_sck.m");
        assert!(status.success(), "clang failed to compile src/backend/macos_sck.m");

        let ar_status = Command::new("ar")
            .args(["rcs"])
            .arg(&lib_path)
            .arg(&obj_path)
            .status()
            .expect("failed to invoke ar for libmacos_sck.a");
        assert!(ar_status.success(), "ar failed to archive libmacos_sck.a");

        println!("cargo:rustc-link-search=native={}", out_dir.display());
        println!("cargo:rustc-link-lib=static=macos_sck");
        println!("cargo:rustc-link-lib=framework=ScreenCaptureKit");
        println!("cargo:rustc-link-lib=framework=CoreMedia");
        println!("cargo:rustc-link-lib=framework=CoreVideo");
        println!("cargo:rustc-link-lib=framework=CoreImage");
        println!("cargo:rustc-link-lib=framework=ImageIO");
        println!("cargo:rustc-link-lib=framework=Foundation");
    }
}
