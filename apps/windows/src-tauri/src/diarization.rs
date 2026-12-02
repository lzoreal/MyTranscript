//! 分人模型的分发与路径：分割模型随包，说话人向量模型首次按需下载。

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const EMB_URL: &str = "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx";
const EMB_SHA: &str = "f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498";
const EMB_BYTES: u64 = 39_593_762;
const SEG_SHA: &str = "d582f4b4c6b48205de7e0643c57df0df5615a3c176189be3fc461e9d18827b5d";
/// 分割模型只有 1.5 MB，直接编译进二进制：移动端读不到 APK 里的资源路径，
/// 首次用到时从这里落盘一份，行为与桌面"随包"一致。
/// 放 `assets/`（入库）而不是 `vendor/sherpa/`（被 .gitignore 排除），
/// 否则干净克隆和 CI 都没有这个文件，`include_bytes!` 直接编译失败。
const SEG_BYTES: &[u8] = include_bytes!("../assets/diarization/segmentation.onnx");

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|d| d.join("diarization"))
        .map_err(|e| format!("拿不到应用数据目录：{e}"))
}

fn resource_candidates(app: &AppHandle) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        out.push(dir.join("vendor/sherpa/diarization/segmentation.onnx"));
        out.push(dir.join("diarization/segmentation.onnx"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            out.push(parent.join("diarization/segmentation.onnx"));
            out.push(parent.join("vendor/sherpa/diarization/segmentation.onnx"));
        }
    }
    out
}

fn segmentation_path(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(dir) = data_dir(app) {
        let p = dir.join("segmentation.onnx");
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(p) = resource_candidates(app).into_iter().find(|p| p.is_file()) {
        return Some(p);
    }
    // 资源目录不可用（Android 的 APK 资源读不到文件路径）：用编译进二进制的副本落盘。
    let dir = data_dir(app).ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    let p = dir.join("segmentation.onnx");
    write_atomic(&p, SEG_BYTES).ok()?;
    Some(p)
}

fn embedding_path(app: &AppHandle) -> Option<PathBuf> {
    let dir = data_dir(app).ok()?;
    let p = dir.join("embedding.onnx");
    if p.is_file() {
        Some(p)
    } else {
        None
    }
}

/// 返回两个模型的绝对路径；任一缺失返回 None。
pub fn paths(app: &AppHandle) -> Option<(String, String)> {
    let seg = segmentation_path(app)?;
    let emb = embedding_path(app)?;
    Some((
        seg.to_string_lossy().to_string(),
        emb.to_string_lossy().to_string(),
    ))
}

pub fn status(app: &AppHandle) -> Value {
    let seg = segmentation_path(app);
    let emb = embedding_path(app);
    let bytes = emb
        .as_ref()
        .and_then(|p| std::fs::metadata(p).ok())
        .map(|m| m.len())
        .unwrap_or(0);
    json!({
        "installed": seg.is_some() && emb.is_some(),
        "segmentation": seg.map(|p| p.to_string_lossy().to_string()),
        "embedding": emb.map(|p| p.to_string_lossy().to_string()),
        "bytes": bytes,
    })
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建模型目录失败：{e}"))?;
    }
    let tmp = path.with_extension("part");
    std::fs::write(&tmp, bytes).map_err(|e| format!("写临时文件失败：{e}"))?;
    if path.exists() {
        std::fs::remove_file(path).map_err(|e| format!("替换旧模型失败：{e}"))?;
    }
    std::fs::rename(&tmp, path).map_err(|e| format!("落盘模型失败：{e}"))
}

/// 首次调用下载 3D-Speaker 向量模型；分割模型随包，不重复下载。
pub async fn prepare(app: &AppHandle) -> Result<Value, String> {
    let seg = segmentation_path(app)
        .ok_or_else(|| "随包缺少分人分割模型，请重装应用或检查资源目录。".to_string())?;
    let got = crate::models::sha256_of(&seg)?;
    if got.to_lowercase() != SEG_SHA {
        return Err(format!("随包分人分割模型校验失败：{got}"));
    }
    if embedding_path(app).is_some() {
        return Ok(status(app));
    }
    let dir = data_dir(app)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建模型目录失败：{e}"))?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(600))
        .build()
        .map_err(|e| format!("创建下载器失败：{e}"))?;
    let mut last_err = String::new();
    let urls = [
        EMB_URL.to_string(),
        format!("https://gh-proxy.com/{EMB_URL}"),
    ];
    for url in urls {
        match client.get(&url).send().await {
            Ok(res) if res.status().is_success() => {
                let bytes = res.bytes().await.map_err(|e| format!("下载失败：{e}"))?;
                if bytes.len() as u64 != EMB_BYTES {
                    last_err = format!("大小不对：{} != {EMB_BYTES}", bytes.len());
                    continue;
                }
                let path = dir.join("embedding.onnx");
                write_atomic(&path, &bytes)?;
                let got = crate::models::sha256_of(&path)?;
                if got.to_lowercase() != EMB_SHA {
                    let _ = std::fs::remove_file(&path);
                    return Err(format!("说话人模型校验失败：{got}"));
                }
                return Ok(status(app));
            }
            Ok(res) => last_err = format!("HTTP {}", res.status()),
            Err(e) => last_err = e.to_string(),
        }
    }
    Err(format!("说话人模型下载失败：{last_err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_segmentation_hash_matches() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("vendor/sherpa/diarization/segmentation.onnx");
        if !path.is_file() {
            return;
        }
        let got = crate::models::sha256_of(&path).unwrap();
        assert_eq!(got.to_lowercase(), SEG_SHA);
    }
}
