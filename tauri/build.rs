use std::{
    env,
    fs::{self, File},
    io::Read,
    path::PathBuf,
    process::Command,
};

fn output(command: &mut Command, label: &str) -> String {
    let result = command
        .output()
        .unwrap_or_else(|error| panic!("Could not run {label}: {error}"));
    assert!(
        result.status.success(),
        "{label} failed:\n{}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8(result.stdout).unwrap_or_else(|_| panic!("{label} output was not UTF-8"))
}

fn is_universal_archive(path: &PathBuf) -> bool {
    let mut magic = [0u8; 4];
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    if file.read_exact(&mut magic).is_err() {
        return false;
    }
    matches!(
        magic,
        [0xca, 0xfe, 0xba, 0xbe]
            | [0xbe, 0xba, 0xfe, 0xca]
            | [0xca, 0xfe, 0xba, 0xbf]
            | [0xbf, 0xba, 0xfe, 0xca]
    )
}

fn build_apple_swift() {
    let os = env::var("CARGO_CFG_TARGET_OS").unwrap();
    if os != "ios" {
        return;
    }

    let manifest_dir = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap());
    let sources = vec![manifest_dir.join("../scripts/apple/AppleNative.swift")];
    for source in &sources {
        println!("cargo:rerun-if-changed={}", source.display());
    }
    println!("cargo:rerun-if-env-changed=IPHONEOS_DEPLOYMENT_TARGET");
    println!("cargo:rerun-if-env-changed=DEVELOPER_DIR");
    println!("cargo:rerun-if-env-changed=GITHUB_WORKSPACE");
    println!("cargo:rerun-if-env-changed=HOME");

    let rust_target = env::var("TARGET").unwrap();
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        other => panic!("Unsupported Apple architecture: {other}"),
    };
    let simulator = rust_target.ends_with("-sim") || arch == "x86_64";
    let sdk_name = if simulator {
        "iphonesimulator"
    } else {
        "iphoneos"
    };
    let version = env::var("IPHONEOS_DEPLOYMENT_TARGET")
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "16.0".to_owned());
    let swift_target = format!(
        "{arch}-apple-ios{version}{}",
        if simulator { "-simulator" } else { "" }
    );
    let sdk = output(
        Command::new("/usr/bin/xcrun").args(["--sdk", sdk_name, "--show-sdk-path"]),
        "xcrun --show-sdk-path",
    );
    let sdk = sdk.trim();

    let destination = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let archive = destination.join("librmt_apple.a");
    let module_cache = destination.join("swift-module-cache");
    let profile = env::var("PROFILE").unwrap_or_default();
    let is_release = profile == "release";

    let mut compile = Command::new("/usr/bin/xcrun");
    compile
        .args([
            "--sdk",
            sdk_name,
            "swiftc",
            "-emit-library",
            "-static",
            "-parse-as-library",
            "-module-name",
            "RMTApple",
            "-target",
            &swift_target,
            "-sdk",
            sdk,
        ])
        .arg("-module-cache-path")
        .arg(&module_cache)
        .arg(if is_release { "-O" } else { "-Onone" });
    for source in &sources {
        compile.arg(source);
    }
    compile.arg("-o").arg(&archive).env("SDKROOT", sdk);

    let workspace = env::var("GITHUB_WORKSPACE").ok().filter(|v| !v.is_empty());
    if is_release || workspace.is_some() {
        if let Some(workspace) = workspace {
            compile.args(["-file-prefix-map", &format!("{workspace}=/src")]);
        }
        if let Ok(home) = env::var("HOME") {
            if !home.is_empty() {
                compile.args(["-file-prefix-map", &format!("{home}=/toolchain")]);
            }
        }
    }
    output(&mut compile, "Apple Swift compiler");

    let info = output(
        Command::new("/usr/bin/xcrun").args([
            "--sdk",
            sdk_name,
            "swiftc",
            "-print-target-info",
            "-target",
            &swift_target,
            "-sdk",
            sdk,
        ]),
        "swiftc -print-target-info",
    );
    let info: serde_json::Value =
        serde_json::from_str(&info).expect("Invalid Swift target information");
    let runtime_paths: Vec<PathBuf> = info["paths"]["runtimeLibraryPaths"]
        .as_array()
        .unwrap()
        .iter()
        .map(|directory| PathBuf::from(directory.as_str().unwrap()))
        .collect();
    for directory in &runtime_paths {
        println!("cargo:rustc-link-search=native={}", directory.display());
    }
    println!("cargo:rustc-link-search=native={sdk}/usr/lib/swift");
    println!("cargo:rustc-link-search=native={}", destination.display());
    println!("cargo:rustc-link-lib=static=rmt_apple");
    for framework in ["Foundation", "WebKit", "UIKit", "CoreText", "SafariServices"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }

    if let Some(libraries) = info["target"]["compatibilityLibraries"].as_array() {
        for library in libraries {
            if let Some(name) = library["libraryName"].as_str() {
                let source = runtime_paths
                    .iter()
                    .map(|directory| directory.join(format!("lib{name}.a")))
                    .find(|path| path.is_file())
                    .unwrap_or_else(|| panic!("Missing Swift compatibility library: {name}"));
                println!("cargo:rerun-if-changed={}", source.display());
                let alias = format!("rmt_{name}");
                let target_archive = destination.join(format!("lib{alias}.a"));
                if is_universal_archive(&source) {
                    output(
                        Command::new("/usr/bin/xcrun")
                            .args(["lipo", "-thin", arch])
                            .arg(&source)
                            .arg("-output")
                            .arg(&target_archive),
                        "xcrun lipo -thin",
                    );
                } else {
                    fs::copy(&source, &target_archive)
                        .expect("Could not stage Swift compatibility library");
                }
                println!("cargo:rustc-link-lib=static={alias}");
            }
        }
    }
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
}

fn main() {
    tauri_build::build();
    build_apple_swift();
}
