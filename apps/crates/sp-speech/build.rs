// SPDX-License-Identifier: Apache-2.0
use std::path::PathBuf;
use std::process::Command;

#[cfg(feature = "plugin")]
const COMMANDS: &[&str] = &["status", "start", "stop", "abort"];

fn main() {
    println!("cargo::rerun-if-changed=swift/Speech.swift");
    println!("cargo::rustc-check-cfg=cfg(spspeech_swift)");

    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let arch = std::env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    match target_os.as_str() {
        "macos" => {
            let swift_arch = if arch == "aarch64" { "arm64" } else { &arch };
            let target = format!("{swift_arch}-apple-macosx11.0");
            build_swift("macosx", &target);
        }
        "ios" => {
            let swift_arch = if arch == "aarch64" { "arm64" } else { &arch };
            if target_env == "sim" {
                let target = format!("{swift_arch}-apple-ios17.0-simulator");
                build_swift("iphonesimulator", &target);
            } else {
                let target = format!("{swift_arch}-apple-ios17.0");
                build_swift("iphoneos", &target);
            }
        }
        _ => {}
    }

    #[cfg(feature = "plugin")]
    tauri_plugin::Builder::new(COMMANDS).build();
}

fn build_swift(sdk: &str, target: &str) {
    let out = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let sdk_output = Command::new("xcrun")
        .args(["--sdk", sdk, "--show-sdk-path"])
        .output()
        .expect("xcrun --show-sdk-path (set DEVELOPER_DIR to Xcode)");
    assert!(
        sdk_output.status.success(),
        "xcrun --sdk {sdk} --show-sdk-path failed: {}",
        String::from_utf8_lossy(&sdk_output.stderr)
    );
    let sdk_path = String::from_utf8_lossy(&sdk_output.stdout)
        .trim()
        .to_string();

    let lib = out.join("libspspeech.a");
    let status = Command::new("xcrun")
        .args([
            "swiftc",
            "-emit-library",
            "-static",
            "-module-name",
            "spspeech",
            "-parse-as-library",
            "-O",
            "-sdk",
            &sdk_path,
            "-target",
            target,
            "swift/Speech.swift",
            "-o",
        ])
        .arg(&lib)
        .status()
        .expect("xcrun swiftc (set DEVELOPER_DIR to Xcode)");
    assert!(status.success(), "swiftc failed for {target}");

    println!("cargo::rustc-link-search=native={}", out.display());
    println!("cargo::rustc-link-lib=static=spspeech");
    for fw in ["Speech", "AVFoundation", "Foundation"] {
        println!("cargo::rustc-link-lib=framework={fw}");
    }

    if sdk == "macosx" {
        println!("cargo::rustc-link-search=native=/usr/lib/swift");
    }
    if let Ok(o) = Command::new("xcrun")
        .args(["--toolchain", "default", "--find", "swiftc"])
        .output()
    {
        let swiftc = PathBuf::from(String::from_utf8_lossy(&o.stdout).trim());
        if let Some(usr) = swiftc.parent().and_then(|b| b.parent()) {
            println!(
                "cargo::rustc-link-search=native={}",
                usr.join("lib/swift").join(sdk).display()
            );
        }
    }
    println!("cargo::rustc-link-search=native={sdk_path}/usr/lib/swift");
    println!("cargo::rustc-cfg=spspeech_swift");
}
