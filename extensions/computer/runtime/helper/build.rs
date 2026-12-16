fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "macos" {
        return;
    }

    use std::env;
    use std::path::PathBuf;
    use std::process::Command;

    println!("cargo:rerun-if-changed=src/backend/macos_sck.m");

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR not set"));
    let obj_path = out_dir.join("macos_sck.o");
    let lib_path = out_dir.join("libmacos_sck.a");
    let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let clang_arch = match target_arch.as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        other => other,
    };

    let mut clang = Command::new("clang");
    clang.args([
        "-c",
        "-O2",
        "-fobjc-arc",
        "-mmacosx-version-min=12.3",
        "-x",
        "objective-c",
    ]);
    if !clang_arch.is_empty() {
        clang.args(["-arch", clang_arch]);
    }
    let status = clang
        .arg("src/backend/macos_sck.m")
        .arg("-o")
        .arg(&obj_path)
        .status()
        .expect("failed to invoke clang for macos_sck.m");
    assert!(
        status.success(),
        "clang failed to compile src/backend/macos_sck.m"
    );

    let ar_status = Command::new("ar")
        .args(["rcs"])
        .arg(&lib_path)
        .arg(&obj_path)
        .status()
        .expect("failed to invoke ar for libmacos_sck.a");
    assert!(ar_status.success(), "ar failed to archive libmacos_sck.a");

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=macos_sck");

    let resource_dir_output = Command::new("clang")
        .arg("--print-resource-dir")
        .output()
        .expect("failed to query clang resource dir");
    assert!(
        resource_dir_output.status.success(),
        "clang --print-resource-dir failed"
    );
    let resource_dir = String::from_utf8(resource_dir_output.stdout)
        .expect("clang --print-resource-dir returned non-UTF-8")
        .trim()
        .to_string();
    let darwin_rt_dir = PathBuf::from(resource_dir).join("lib").join("darwin");
    println!("cargo:rustc-link-search=native={}", darwin_rt_dir.display());
    println!("cargo:rustc-link-lib=static=clang_rt.osx");
    println!("cargo:rustc-link-lib=framework=ScreenCaptureKit");
    println!("cargo:rustc-link-lib=framework=CoreMedia");
    println!("cargo:rustc-link-lib=framework=CoreVideo");
    println!("cargo:rustc-link-lib=framework=CoreImage");
    println!("cargo:rustc-link-lib=framework=ImageIO");
    println!("cargo:rustc-link-lib=framework=Foundation");
}
