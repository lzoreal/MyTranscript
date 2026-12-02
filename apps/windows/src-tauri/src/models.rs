
use std::io::Read;
use std::time::Duration;

use sha2::{Digest, Sha256};
use tauri::{Manager, State};

use tauri::Emitter;

use crate::{asr, http_long, AppState};

struct ModelSpec {
    id: &'static str,
    name: &'static str,
    lang: &'static str,
    desc: &'static str,
    repo: &'static str,
    kind: &'static str,
    files: &'static [(&'static str, &'static str)],
}

const MODELS: [ModelSpec; 7] = [
    ModelSpec {
        id: "en-mini",
        name: "英文 · 迷你",
        lang: "en",
        desc: "约 41 MB · 最快，英文播客日常够用",
        repo: "csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17",
        kind: "transducer",
        files: &[
            ("encoder-epoch-99-avg-1.int8.onnx", "encoder.onnx"),
            ("decoder-epoch-99-avg-1.int8.onnx", "decoder.onnx"),
            ("joiner-epoch-99-avg-1.int8.onnx", "joiner.onnx"),
            ("tokens.txt", "tokens.txt"),
        ],
    },
    ModelSpec {
        id: "en-standard",
        name: "英文 · 标准",
        lang: "en",
        desc: "约 69 MB · 比迷你准，口音和背景噪声更稳",
        repo: "csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26",
        kind: "transducer",
        files: &[
            (
                "encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
                "encoder.onnx",
            ),
            (
                "decoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
                "decoder.onnx",
            ),
            (
                "joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx",
                "joiner.onnx",
            ),
            ("tokens.txt", "tokens.txt"),
        ],
    },
    ModelSpec {
        id: "en-large",
        name: "英文 · 大",
        lang: "en",
        desc: "约 253 MB · 精度最高，机器较慢时会跟不上实时",
        repo: "csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26",
        kind: "transducer",
        files: &[
            (
                "encoder-epoch-99-avg-1-chunk-16-left-128.onnx",
                "encoder.onnx",
            ),
            (
                "decoder-epoch-99-avg-1-chunk-16-left-128.onnx",
                "decoder.onnx",
            ),
            (
                "joiner-epoch-99-avg-1-chunk-16-left-128.onnx",
                "joiner.onnx",
            ),
            ("tokens.txt", "tokens.txt"),
        ],
    },
    ModelSpec {
        id: "zh-en",
        name: "中英 · 双语",
        lang: "zh-en",
        desc: "约 189 MB · 中文播客或中英混说时用",
        repo: "csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20",
        kind: "transducer",
        files: &[
            ("encoder-epoch-99-avg-1.int8.onnx", "encoder.onnx"),
            ("decoder-epoch-99-avg-1.int8.onnx", "decoder.onnx"),
            ("joiner-epoch-99-avg-1.int8.onnx", "joiner.onnx"),
            ("tokens.txt", "tokens.txt"),
        ],
    },
    ModelSpec {
        id: "whisper-tiny-en",
        name: "英文 · Whisper Tiny（离线）",
        lang: "en",
        desc: "约 99 MB · 整集离线，弱机/快速档",
        repo: "csukuangfj/sherpa-onnx-whisper-tiny.en",
        kind: "whisper",
        files: &[
            ("tiny.en-encoder.int8.onnx", "encoder.onnx"),
            ("tiny.en-decoder.int8.onnx", "decoder.onnx"),
            ("tiny.en-tokens.txt", "tokens.txt"),
        ],
    },
    ModelSpec {
        id: "whisper-base-en",
        name: "英文 · Whisper Base（离线）",
        lang: "en",
        desc: "约 153 MB · 整集离线默认，精度与速度平衡",
        repo: "csukuangfj/sherpa-onnx-whisper-base.en",
        kind: "whisper",
        files: &[
            ("base.en-encoder.int8.onnx", "encoder.onnx"),
            ("base.en-decoder.int8.onnx", "decoder.onnx"),
            ("base.en-tokens.txt", "tokens.txt"),
        ],
    },
    ModelSpec {
        id: "whisper-small-en",
        name: "英文 · Whisper Small（离线）",
        lang: "en",
        desc: "约 358 MB · 整集离线高精度，较慢",
        repo: "csukuangfj/sherpa-onnx-whisper-small.en",
        kind: "whisper",
        files: &[
            ("small.en-encoder.int8.onnx", "encoder.onnx"),
            ("small.en-decoder.int8.onnx", "decoder.onnx"),
            ("small.en-tokens.txt", "tokens.txt"),
        ],
    },
];

const MODEL_MIRRORS: [&str; 2] = ["https://hf-mirror.com/", "https://huggingface.co/"];

// 安卓没有 ProgramData，且安装目录只读；启动时由 setup 把模型根指到
// app_data_dir/models。Windows 不设置，继续沿用 ProgramData。
static ROOT_OVERRIDE: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

pub fn set_root(path: std::path::PathBuf) {
    let _ = ROOT_OVERRIDE.set(path);
}

#[cfg(target_os = "windows")]
fn default_models_root() -> Option<std::path::PathBuf> {
    let program_data = std::env::var("ProgramData")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| std::path::PathBuf::from("C:\\ProgramData"));
    Some(program_data.join("MyTranscript").join("models"))
}

#[cfg(not(target_os = "windows"))]
fn default_models_root() -> Option<std::path::PathBuf> {
    None
}

pub fn models_root() -> Result<std::path::PathBuf, String> {
    let root = if let Some(root) = ROOT_OVERRIDE.get() {
        root.clone()
    } else if let Some(root) = default_models_root() {
        root
    } else {
        return Err("模型目录尚未初始化（缺少 app_data_dir）".into());
    };
    if !root.to_string_lossy().is_ascii() {
        return Err(format!("模型目录路径含非 ASCII 字符：{}", root.display()));
    }
    std::fs::create_dir_all(&root).map_err(|e| format!("创建模型目录失败：{e}"))?;
    Ok(root)
}

fn spec_by_id(id: &str) -> Option<&'static ModelSpec> {
    MODELS.iter().find(|spec| spec.id == id)
}

pub(crate) fn model_dir_for(id: &str) -> Result<std::path::PathBuf, String> {
    let root = models_root()?;
    let dir = root.join(id);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建模型目录失败：{e}"))?;
    Ok(dir)
}

pub fn dir_bytes(dir: &std::path::Path) -> u64 {
    std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|entry| entry.metadata().ok())
                .filter(|meta| meta.is_file())
                .map(|meta| meta.len())
                .sum()
        })
        .unwrap_or(0)
}

pub fn installed(dir: &std::path::Path) -> bool {
    let nonempty = |name: &str| {
        std::fs::metadata(dir.join(name))
            .map(|meta| meta.len() > 0)
            .unwrap_or(false)
    };
    nonempty("encoder.onnx") && nonempty("decoder.onnx") && nonempty("tokens.txt")
}

fn legacy_sources(app: &tauri::AppHandle) -> Vec<std::path::PathBuf> {
    let mut sources = Vec::new();
    if let Ok(program_data) = std::env::var("ProgramData") {
        sources.push(
            std::path::PathBuf::from(program_data)
                .join("MyTranscript")
                .join("sherpa-en-20M"),
        );
    }
    if let Ok(old) = app.path().app_data_dir() {
        sources.push(old.join("sherpa-en-20M"));
    }
    sources
}

fn legacy_marker(root: &std::path::Path) -> std::path::PathBuf {
    root.join(".legacy-en-mini-migrated")
}

pub fn migrate_legacy(app: &tauri::AppHandle) {
    let Ok(root) = models_root() else { return };
    let marker = legacy_marker(&root);
    if marker.exists() {
        return;
    }
    let dir = root.join("en-mini");
    let _ = std::fs::create_dir_all(&dir);
    if !installed(&dir) {
        for src in legacy_sources(app) {
            for (remote, local) in spec_by_id("en-mini").map(|s| s.files).unwrap_or(&[]) {
                let dst = dir.join(local);
                let from = src.join(remote);
                if !dst.exists() && from.exists() {
                    let _ = std::fs::copy(&from, &dst);
                }
            }
        }
    }
    if installed(&dir) {
        let _ = write_model_json(&dir, "en-mini", "英文 · 迷你", "transducer");
        let _ = std::fs::write(&marker, b"1");
    }
}

fn expected_sha256(id: &str, local: &str) -> Option<&'static str> {
    match (id, local) {
        ("whisper-tiny-en", "encoder.onnx") => {
            Some("0ce578b827c94a961aacb8fa14b02f096504b337e5c94be37c36238cbe3e8bc6")
        }
        ("whisper-tiny-en", "decoder.onnx") => {
            Some("06c0e6ff6348d427e51839219d1c886c18cfdf411e629e33f5e1679bff9c1527")
        }
        ("whisper-tiny-en", "tokens.txt") => {
            Some("306cd27f03c1a714eca7108e03d66b7dc042abe8c258b44c199a7ed9838dd930")
        }
        ("whisper-base-en", "encoder.onnx") => {
            Some("ef6b936f4c9b1d90a3b68634b60c4ed8576b26172b33c2535ec0e933c9edb823")
        }
        ("whisper-base-en", "decoder.onnx") => {
            Some("f7162ad6db2dbef16cfaeaa7f945b9d7dd9c1b8d472f6aca82f2273d185e4d41")
        }
        ("whisper-base-en", "tokens.txt") => {
            Some("306cd27f03c1a714eca7108e03d66b7dc042abe8c258b44c199a7ed9838dd930")
        }
        ("whisper-small-en", "encoder.onnx") => {
            Some("8bdac288f369aa94ee2194059238c465ed82ea9d47ee8fa4a8c0a891873e462f")
        }
        ("whisper-small-en", "decoder.onnx") => {
            Some("710ccf890e10f3faa15f51ec346081a2723c9f3adb6e4da81c6573a5a6f877fb")
        }
        ("whisper-small-en", "tokens.txt") => {
            Some("306cd27f03c1a714eca7108e03d66b7dc042abe8c258b44c199a7ed9838dd930")
        }
        _ => None,
    }
}

pub(crate) fn sha256_of(path: &std::path::Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path).map_err(|e| format!("读取文件失败：{e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("读取文件失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn verify_model_file(id: &str, local: &str, path: &std::path::Path) -> Result<(), String> {
    let Some(expected) = expected_sha256(id, local) else {
        return Ok(());
    };
    let got = sha256_of(path)?;
    if got != expected {
        let _ = std::fs::remove_file(path);
        return Err(format!(
            "模型文件校验失败：{}（期望 {expected}，实际 {got}，已删除，重试会重新下载）",
            path.display()
        ));
    }
    Ok(())
}

pub fn write_model_json(
    dir: &std::path::Path,
    id: &str,
    name: &str,
    kind: &str,
) -> Result<(), String> {
    let joiner = if kind == "transducer" {
        serde_json::json!("joiner.onnx")
    } else {
        serde_json::Value::Null
    };
    let manifest = serde_json::json!({
        "id": id,
        "name": name,
        "type": kind,
        "files": {
            "encoder": "encoder.onnx",
            "decoder": "decoder.onnx",
            "joiner": joiner,
            "tokens": "tokens.txt"
        },
    });
    std::fs::write(dir.join("model.json"), manifest.to_string())
        .map_err(|e| format!("写模型清单失败：{e}"))
}

async fn download_model_file(
    app: &tauri::AppHandle,
    state: &AppState,
    client: &reqwest::Client,
    spec: &ModelSpec,
    remote: &str,
    local: &str,
    dest: &std::path::Path,
) -> Result<(), String> {
    use std::io::Write;
    let tmp = dest.with_file_name(format!("{local}.part"));
    let cancelled = |state: &AppState| {
        state
            .asr_cancel
            .lock()
            .map(|set| set.contains(spec.id))
            .unwrap_or(false)
    };
    let mut last = String::from("未知错误");
    for mirror in MODEL_MIRRORS {
        if cancelled(state) {
            let _ = app.emit(
                "myt://asr-model",
                serde_json::json!({ "id": spec.id, "name": spec.name, "cancelled": true }),
            );
            return Err("已取消下载".to_string());
        }
        let url = format!("{mirror}{}/resolve/main/{remote}", spec.repo);
        let resume = std::fs::metadata(&tmp).map(|m| m.len()).unwrap_or(0);
        let mut req = client.get(&url);
        if resume > 0 {
            req = req.header(reqwest::header::RANGE, format!("bytes={resume}-"));
        }
        let res = match tokio::time::timeout(Duration::from_secs(60), req.send()).await {
            Err(_) => {
                last = "响应超时".to_string();
                continue;
            }
            Ok(Ok(res)) if res.status().is_success() => res,
            Ok(Ok(res)) => {
                last = format!("HTTP {}", res.status());
                continue;
            }
            Ok(Err(e)) => {
                last = format!("连接失败：{e}");
                continue;
            }
        };
        let resuming = resume > 0 && res.status() == reqwest::StatusCode::PARTIAL_CONTENT;
        let start_at = if resuming { resume } else { 0 };
        let total = res.content_length().map(|len| len + start_at);
        let mut file = match if resuming {
            std::fs::OpenOptions::new().append(true).open(&tmp)
        } else {
            std::fs::File::create(&tmp)
        } {
            Ok(f) => f,
            Err(e) => return Err(format!("写模型文件失败：{e}")),
        };
        let mut res = res;
        let mut got: u64 = start_at;
        let mut last_pct: u64 = u64::MAX;
        let mut failed: Option<String> = None;
        loop {
            if cancelled(state) {
                drop(file);
                let _ = app.emit(
                    "myt://asr-model",
                    serde_json::json!({
                        "id": spec.id, "name": spec.name, "file": local,
                        "cancelled": true, "got": got, "total": total,
                    }),
                );
                return Err("已取消下载".to_string());
            }
            match tokio::time::timeout(Duration::from_secs(180), res.chunk()).await {
                Err(_) => {
                    failed = Some("读取超时（断点已保留）".to_string());
                    break;
                }
                Ok(Ok(Some(chunk))) => {
                    if let Err(e) = file.write_all(&chunk) {
                        let _ = std::fs::remove_file(&tmp);
                        return Err(format!("写模型文件失败：{e}"));
                    }
                    got += chunk.len() as u64;
                    if let Some(total) = total.filter(|t| *t > 0) {
                        let pct = (got.saturating_mul(100) / total).min(100);
                        if pct != last_pct {
                            last_pct = pct;
                            let _ = app.emit(
                                "myt://asr-model",
                                serde_json::json!({
                                    "id": spec.id, "name": spec.name, "file": local,
                                    "pct": pct, "got": got, "total": total, "resumed": resuming,
                                }),
                            );
                        }
                    }
                }
                Ok(Ok(None)) => break,
                Ok(Err(e)) => {
                    failed = Some(format!("读取失败：{e}"));
                    break;
                }
            }
        }
        drop(file);
        if let Some(reason) = failed {
            last = reason;
            continue;
        }
        if got > 0 && tmp.exists() {
            let meta = std::fs::metadata(&tmp).map_err(|e| format!("校验模型文件失败：{e}"))?;
            let complete = match total {
                Some(total) => meta.len() == total,
                None => meta.len() == got,
            };
            if !complete {
                last = "模型文件下载不完整（保留断点，可重试）".to_string();
                continue;
            }
            std::fs::rename(&tmp, dest).map_err(|e| format!("保存模型文件失败：{e}"))?;
            return Ok(());
        }
        let _ = std::fs::remove_file(&tmp);
        last = "下载到空文件".to_string();
    }
    Err(format!("下载模型 {remote} 失败（{last}）"))
}

#[tauri::command]
pub async fn asr_models(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || list_models(&app))
        .await
        .map_err(|e| format!("读取模型列表失败：{e}"))?
}

pub fn list_models(app: &tauri::AppHandle) -> Result<serde_json::Value, String> {
    migrate_legacy(app);
    let root = models_root()?;
    let mut items: Vec<serde_json::Value> = Vec::new();
    for spec in MODELS.iter() {
        let dir = root.join(spec.id);
        items.push(serde_json::json!({
            "id": spec.id, "name": spec.name, "lang": spec.lang, "desc": spec.desc,
            "kind": spec.kind,
            "custom": false, "installed": installed(&dir),
            "bytes": dir_bytes(&dir), "part": part_bytes(&dir),
        }));
    }
    let known: Vec<&str> = MODELS.iter().map(|spec| spec.id).collect();
    if let Ok(entries) = std::fs::read_dir(&root) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let id = entry.file_name().to_string_lossy().to_string();
            if known.contains(&id.as_str()) {
                continue;
            }
            let manifest = std::fs::read_to_string(dir.join("model.json")).unwrap_or_default();
            let parsed: serde_json::Value =
                serde_json::from_str(&manifest).unwrap_or(serde_json::Value::Null);
            if parsed.is_null() {
                continue;
            }
            let name = parsed
                .get("name")
                .and_then(|x| x.as_str())
                .unwrap_or(&id)
                .to_string();
            items.push(serde_json::json!({
                "id": id, "name": name, "lang": "custom",
                "desc": "本地导入", "custom": true,
                "kind": parsed.get("type").and_then(|x| x.as_str()).unwrap_or("transducer"),
                "installed": installed(&dir),
                "bytes": dir_bytes(&dir), "part": part_bytes(&dir),
            }));
        }
    }
    Ok(serde_json::Value::Array(items))
}

pub fn part_bytes(dir: &std::path::Path) -> u64 {
    let mut total = 0u64;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if name.ends_with(".part") {
                total += entry.metadata().map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    total
}

#[tauri::command]
pub async fn asr_prepare(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    model: Option<String>,
) -> Result<String, String> {
    let id = model.unwrap_or_else(|| "en-mini".to_string());
    let spec = spec_by_id(&id).ok_or_else(|| format!("未知模型：{id}"))?;
    if let Ok(mut set) = state.asr_cancel.lock() {
        set.remove(spec.id);
    }
    {
        let app = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || migrate_legacy(&app)).await;
    }
    let dir = model_dir_for(spec.id)?;
    let client = http_long();
    for (remote, local) in spec.files {
        let path = dir.join(local);
        let ok = std::fs::metadata(&path).map(|m| m.len() > 0).unwrap_or(false);
        if ok {
            verify_model_file(spec.id, local, &path)?;
            continue;
        }
        download_model_file(&app, &state, &client, spec, remote, local, &path).await?;
        verify_model_file(spec.id, local, &path)?;
    }
    write_model_json(&dir, spec.id, spec.name, spec.kind)?;
    let _ = app.emit(
        "myt://asr-model",
        serde_json::json!({ "id": spec.id, "name": spec.name, "done": true }),
    );
    Ok(dir.to_string_lossy().to_string())
}

#[tauri::command]
pub fn asr_cancel(state: State<'_, AppState>, model: String) -> Result<(), String> {
    if model.is_empty() {
        return Err("缺少模型标识".to_string());
    }
    state
        .asr_cancel
        .lock()
        .map_err(|_| "锁失败".to_string())?
        .insert(model);
    Ok(())
}

#[tauri::command]
pub fn asr_open_dir(model: String) -> Result<(), String> {
    if model.is_empty()
        || !model
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(format!("非法的模型标识：{model}"));
    }
    let root = models_root()?;
    let dir = root.join(&model);
    if !dir.starts_with(&root) || !dir.is_dir() {
        return Err(format!("模型不存在：{model}"));
    }
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("打开目录失败：{e}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = dir;
        Err("打开目录只在桌面版可用".to_string())
    }
}

#[tauri::command]
pub fn asr_remove(app: tauri::AppHandle, model: String) -> Result<(), String> {
    if model.is_empty()
        || !model
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(format!("非法的模型标识：{model}"));
    }
    let root = models_root()?;
    let dir = root.join(&model);
    if !dir.starts_with(&root) || !dir.is_dir() {
        return Err(format!("模型不存在：{model}"));
    }
    if model == "en-mini" {
        let _ = std::fs::write(legacy_marker(&root), b"1");
    }
    std::fs::remove_dir_all(&dir).map_err(|e| format!("删除模型失败：{e}"))?;
    if model == "en-mini" {
        for src in legacy_sources(&app) {
            let _ = std::fs::remove_dir_all(src);
        }
    }
    let _ = app.emit(
        "myt://asr-model",
        serde_json::json!({ "id": model, "removed": true }),
    );
    Ok(())
}

pub fn slugify(name: &str) -> String {
    let mut out = String::new();
    for ch in name.chars().take(24) {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "imported".to_string()
    } else {
        trimmed
    }
}

#[tauri::command]
pub fn asr_import(app: tauri::AppHandle, path: String) -> Result<serde_json::Value, String> {
    use std::path::Path;
    let src = Path::new(&path);
    if !src.is_dir() {
        return Err(format!("不是文件夹：{path}"));
    }
    let tokens = src.join("tokens.txt");
    if !tokens.is_file() {
        return Err("文件夹里没有 tokens.txt，这不像 sherpa-onnx 模型".to_string());
    }
    let mut found: Vec<(String, String)> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(src) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.to_ascii_lowercase().ends_with(".onnx") {
                continue;
            }
            let lower = name.to_ascii_lowercase();
            let slot = if lower.contains("encoder") {
                "encoder"
            } else if lower.contains("decoder") {
                "decoder"
            } else if lower.contains("joiner") {
                "joiner"
            } else {
                continue;
            };
            let int8 = lower.contains(".int8.");
            match found.iter().position(|(existing, _)| existing == slot) {
                Some(index) => {
                    let current_int8 = found[index].1.to_ascii_lowercase().contains(".int8.");
                    if int8 && !current_int8 {
                        found[index] = (slot.to_string(), name);
                    }
                }
                None => found.push((slot.to_string(), name)),
            }
        }
    }
    let encoder = found
        .iter()
        .find(|(slot, _)| slot == "encoder")
        .map(|(_, name)| name.clone())
        .ok_or("文件夹里没有 encoder*.onnx")?;
    let decoder = found
        .iter()
        .find(|(slot, _)| slot == "decoder")
        .map(|(_, name)| name.clone())
        .ok_or("文件夹里没有 decoder*.onnx")?;
    let joiner = found
        .iter()
        .find(|(slot, _)| slot == "joiner")
        .map(|(_, name)| name.clone());
    let folder = src
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "imported".to_string());
    let root = models_root()?;
    let base = slugify(&folder);
    let mut id = base.clone();
    let mut n = 2;
    while root.join(&id).exists() {
        id = format!("{base}-{n}");
        n += 1;
    }
    let dest = root.join(&id);
    std::fs::create_dir_all(&dest).map_err(|e| format!("创建模型目录失败：{e}"))?;
    let total: u64 = [Some(encoder.clone()), Some(decoder.clone()), joiner.clone(), Some("tokens.txt".to_string())]
        .iter()
        .flatten()
        .filter_map(|name| std::fs::metadata(src.join(name)).ok())
        .map(|meta| meta.len())
        .sum();
    let _ = app.emit(
        "myt://asr-model",
        serde_json::json!({ "id": id, "name": folder, "importing": true, "total": total }),
    );
    let copy = |from: &str, to: &str| -> Result<(), String> {
        std::fs::copy(src.join(from), dest.join(to))
            .map(|_| ())
            .map_err(|e| format!("复制 {from} 失败：{e}"))
    };
    copy(&encoder, "encoder.onnx")?;
    copy(&decoder, "decoder.onnx")?;
    if let Some(joiner) = &joiner {
        copy(joiner, "joiner.onnx")?;
    }
    copy("tokens.txt", "tokens.txt")?;
    let kind = if joiner.is_some() {
        "transducer"
    } else {
        "paraformer"
    };
    write_model_json(&dest, &id, &folder, kind)?;
    let _ = app.emit(
        "myt://asr-model",
        serde_json::json!({ "id": id, "name": folder, "done": true }),
    );
    Ok(serde_json::json!({ "id": id, "name": folder, "kind": kind }))
}

#[tauri::command]
pub fn asr_open(state: State<AppState>, model_dir: String, threads: u32) -> Result<u32, String> {
    if crate::offline_asr::is_offline_model(&model_dir) {
        return Err("这是离线整集模型，不能用于实时字幕；请选择流式模型。".to_string());
    }
    let engine = asr::Asr::new(&model_dir, threads as i32)?;
    let mut next = state.next_id.lock().map_err(|_| "锁失败")?;
    *next += 1;
    let id = *next;
    state.engines.lock().map_err(|_| "锁失败")?.insert(id, engine);
    Ok(id)
}

#[tauri::command]
pub fn asr_feed(
    state: State<AppState>,
    id: u32,
    samples: Vec<f32>,
    sample_rate: Option<u32>,
) -> Result<(), String> {
    let engines = state.engines.lock().map_err(|_| "锁失败")?;
    let engine = engines.get(&id).ok_or("识别器已关闭")?;
    engine.feed(&samples, sample_rate.unwrap_or(16000) as i32);
    Ok(())
}

#[tauri::command]
pub fn asr_result(state: State<AppState>, id: u32) -> Result<String, String> {
    let engines = state.engines.lock().map_err(|_| "锁失败")?;
    let engine = engines.get(&id).ok_or("识别器已关闭")?;
    engine.result()
}

#[tauri::command]
pub fn asr_reset(state: State<AppState>, id: u32) -> Result<(), String> {
    let engines = state.engines.lock().map_err(|_| "锁失败")?;
    if let Some(engine) = engines.get(&id) {
        engine.reset();
    }
    Ok(())
}

#[tauri::command]
pub fn asr_close(state: State<AppState>, id: u32) -> Result<(), String> {
    state.engines.lock().map_err(|_| "锁失败")?.remove(&id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_of_matches_known_digest() {
        let path = std::env::temp_dir().join(format!("myt-sha-{}.txt", std::process::id()));
        std::fs::write(&path, b"abc").unwrap();
        let got = sha256_of(&path).unwrap();
        assert_eq!(
            got,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn only_known_whisper_files_are_pinned() {
        assert!(expected_sha256("whisper-base-en", "encoder.onnx").is_some());
        assert!(expected_sha256("whisper-small-en", "tokens.txt").is_some());
        assert!(expected_sha256("en-mini", "encoder.onnx").is_none());
    }

    #[test]
    fn verify_model_file_deletes_a_bad_file() {
        let path = std::env::temp_dir().join(format!("myt-bad-model-{}.onnx", std::process::id()));
        std::fs::write(&path, b"not the real model").unwrap();
        let err = verify_model_file("whisper-base-en", "encoder.onnx", &path).unwrap_err();
        assert!(err.contains("校验失败"), "{err}");
        assert!(!path.exists());
    }
}
