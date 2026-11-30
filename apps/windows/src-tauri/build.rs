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
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    let mut target = out.clone();
    while let Some(parent) = target.parent() {
        if parent.ends_with("debug") || parent.ends_with("release") {
            target = parent.to_path_buf();
            break;
        }
        target = parent.to_path_buf();
    }
    for dll in ["sherpa-onnx-c-api.dll", "onnxruntime.dll", "onnxruntime_providers_shared.dll"] {
        let src = if bin_dir.join(dll).exists() { bin_dir.join(dll) } else { lib_dir.join(dll) };
        let dst = target.join(dll);
        if src.exists() && !dst.exists() {
            let _ = fs::copy(&src, &dst);
        }
    }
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
    // 内置插件与站点资源不是 Rust 源，Tauri 的资源嵌入不会自动跟随改动；
    // 必须显式声明，否则只改 kernel.js/view.css 时 cargo 会复用旧的打包资源。
    println!("cargo:rerun-if-changed=../builtin-plugins");
    println!("cargo:rerun-if-changed=../../../site");
    embed_plugins();
    tauri_build::build();
}
