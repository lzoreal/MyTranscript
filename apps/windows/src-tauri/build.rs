use std::env;
use std::fs;
use std::path::PathBuf;

/// 链接预编译的 sherpa-onnx C API（不做 bindgen，所以不需要 libclang）。
/// 库文件放在 vendor/sherpa 下，DLL 运行时要和 exe 放在一起。
fn link_sherpa() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let vendor = manifest.join("vendor/sherpa");
    let lib_dir = vendor.join("lib");
    let bin_dir = vendor.join("bin");
    println!("cargo:rustc-link-search=native={}", lib_dir.display());
    println!("cargo:rustc-link-lib=dylib=sherpa-onnx-c-api");
    println!("cargo:rerun-if-changed=vendor/sherpa");

    // 把运行期 DLL 拷到 target/{debug,release} 旁边（cargo run 直接能找到）。
    // 升级 vendor 后必须覆盖旧副本；只判断“目标不存在”会继续用旧 DLL，
    // 新 C API 结构体和旧 DLL 混用会在 Create 时直接访问冲突。
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    let mut target = out.clone();
    while let Some(parent) = target.parent() {
        if parent.ends_with("debug") || parent.ends_with("release") {
            target = parent.to_path_buf();
            break;
        }
        target = parent.to_path_buf();
    }
    let mut dirs = vec![target.clone()];
    let deps = target.join("deps");
    if deps.is_dir() {
        dirs.push(deps);
    }
    for dll in ["sherpa-onnx-c-api.dll", "onnxruntime.dll", "onnxruntime_providers_shared.dll"] {
        let src = if bin_dir.join(dll).exists() { bin_dir.join(dll) } else { lib_dir.join(dll) };
        if !src.exists() {
            continue;
        }
        for dir in &dirs {
            let dst = dir.join(dll);
            let stale = match (fs::metadata(&src), fs::metadata(&dst)) {
                (Ok(s), Ok(d)) => s.len() != d.len() || s.modified().ok() > d.modified().ok(),
                _ => true,
            };
            if stale {
                let _ = fs::copy(&src, &dst);
            }
        }
    }
    let vad = vendor.join("silero_vad.onnx");
    if vad.exists() {
        let _ = fs::copy(&vad, target.join("silero_vad.onnx"));
    }
    let seg = vendor.join("diarization/segmentation.onnx");
    if seg.exists() {
        let dir = target.join("diarization");
        let _ = fs::create_dir_all(&dir);
        let _ = fs::copy(&seg, dir.join("segmentation.onnx"));
    }
}

/// Android 链接 sherpa-onnx 的 arm64/x86_64 .so。CI 在 `android init`
/// 之后把官方包解到 `vendor/sherpa-android/<abi>`，同一份再拷进 jniLibs。
/// 本地没有这层目录时给出明确报错，避免悄悄编出一个没有识别引擎的 APK。
fn link_sherpa_android() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let abi = match arch.as_str() {
        "aarch64" => "arm64-v8a",
        "x86_64" => "x86_64",
        other => panic!("Android 不支持的 ABI: {other}"),
    };
    let candidates = [
        manifest.join("vendor/sherpa-android").join(abi),
        manifest.join("gen/android/app/src/main/jniLibs").join(abi),
    ];
    let lib_dir = candidates
        .iter()
        .find(|dir| dir.join("libsherpa-onnx-c-api.so").is_file())
        .unwrap_or_else(|| {
            panic!(
                "Android 缺 sherpa-onnx .so（{abi}）。先下载 sherpa-onnx v1.13.8 android 包并解到 {}",
                candidates[0].display()
            )
        });
    println!("cargo:rustc-link-search=native={}", lib_dir.display());
    println!("cargo:rustc-link-lib=dylib=sherpa-onnx-c-api");
    // libsherpa-onnx-c-api.so 的 NEEDED 含 onnxruntime，显式链上避免
    // NDK 链接器把未解析符号留到运行期。
    if lib_dir.join("libonnxruntime.so").is_file() {
        println!("cargo:rustc-link-lib=dylib=onnxruntime");
    }
    println!("cargo:rerun-if-changed={}", lib_dir.display());
}

/// 把 builtin-plugins 下的文本文件编进二进制：安卓没有可写的安装目录，
/// 首次启动时由 plugins::deploy_embedded_plugins 落到 app_data_dir/plugins。
fn embed_plugins() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let dir = manifest.join("../builtin-plugins");
    if !dir.is_dir() {
        return;
    }
    let mut out = String::from("// 由 build.rs 生成：内置插件源码快照\npub static EMBEDDED_PLUGINS: &[(&str, &str)] = &[\n");
    let mut stack = vec![dir.clone()];
    while let Some(cur) = stack.pop() {
        let Ok(rd) = fs::read_dir(&cur) else { continue };
        for entry in rd.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            let rel = path
                .strip_prefix(&dir)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            if rel.is_empty() {
                continue;
            }
            out.push_str(&format!(
                "    ({:?}, include_str!({:?})),\n",
                rel,
                path.to_string_lossy()
            ));
        }
    }
    out.push_str("];\n");
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let _ = fs::write(out_dir.join("plugin_assets.rs"), out);
}

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        link_sherpa();
    }
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        link_sherpa_android();
    }
    // 内置插件与站点资源不是 Rust 源，Tauri 的资源嵌入不会自动跟随改动；
    // 必须显式声明，否则只改 kernel.js/view.css 时 cargo 会复用旧的打包资源。
    println!("cargo:rerun-if-changed=../builtin-plugins");
    println!("cargo:rerun-if-changed=../../../site");
    embed_plugins();
    tauri_build::build();
}
