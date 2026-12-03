
#[cfg(any(target_os = "windows", target_os = "android"))]
mod asr;
#[cfg(not(any(target_os = "windows", target_os = "android")))]
#[path = "asr_stub.rs"]
mod asr;
mod captions;
// 电量/温度/内存守门：整集转写前后看设备状态，桌面回落为不限制。
mod device_guard;
#[cfg(any(target_os = "windows", target_os = "android"))]
mod diarization;
#[cfg(any(target_os = "windows", target_os = "android"))]
mod diarize;
#[cfg(any(target_os = "windows", target_os = "android"))]
mod diarize_gmm;
#[cfg(not(any(target_os = "windows", target_os = "android")))]
#[path = "diarize_stub.rs"]
mod diarize;
mod localasr;
mod media;
mod media_proxy;
mod models;
mod offline;
#[cfg(any(target_os = "windows", target_os = "android"))]
mod offline_asr;
#[cfg(not(any(target_os = "windows", target_os = "android")))]
#[path = "offline_asr_stub.rs"]
mod offline_asr;
#[cfg(target_os = "windows")]
mod vad;
#[cfg(not(target_os = "windows"))]
#[path = "vad_stub.rs"]
mod vad;
mod platform;
mod plugins;
#[cfg(target_os = "windows")]
mod punct;
#[cfg(not(target_os = "windows"))]
#[path = "punct_stub.rs"]
mod punct;
mod translate;
mod video_asr;
mod radio;
mod radio_caption;
#[cfg(target_os = "android")]
mod android_bridge;
#[cfg(target_os = "android")]
mod wake_lock;
#[cfg(target_os = "windows")]
mod wasapi;
#[cfg(not(target_os = "windows"))]
#[path = "wasapi_stub.rs"]
mod wasapi;

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

pub(crate) struct AppState {
    engines: Mutex<HashMap<u32, asr::Asr>>,
    next_id: Mutex<u32>,
    asr_cancel: Mutex<HashSet<String>>,
    pub(crate) captions: Mutex<Option<captions::Session>>,
    radio_captions: Mutex<Option<radio_caption::Session>>,
    captions_drag: Mutex<bool>,
    captions_alpha: Mutex<f64>,
    captions_lookup: Mutex<bool>,
    captions_zh: Mutex<bool>,
    captions_commit: Mutex<bool>,
    word_last: Mutex<Option<serde_json::Value>>,
}

use crate::models::{model_dir_for, models_root};
#[cfg(desktop)]
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
#[cfg(desktop)]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};

pub(crate) fn dbg_log(line: &str) {
    if std::env::var("MYT_DEBUG").is_err() {
        return;
    }
    use std::io::Write;
    if let Ok(dir) = std::env::var("TEMP") {
        let path = std::path::Path::new(&dir).join("myt-mini.log");
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
            let _ = writeln!(f, "{line}");
        }
    }
}

fn http() -> &'static reqwest::Client {
    static HTTP: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    HTTP.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(90))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn http_long() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(1800))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

#[tauri::command]
async fn read_range(
    url: String,
    from: Option<u64>,
    to: Option<u64>,
) -> Result<tauri::ipc::Response, String> {
    let mut req = http().get(&url);
    if let Some(from) = from {
        let to = to.unwrap_or(from.saturating_add(1 << 20));
        req = req.header("Range", format!("bytes={from}-{to}"));
    }
    let res = req.send().await.map_err(|e| format!("请求失败：{e}"))?;
    if !res.status().is_success() {
        return Err(format!("音频源返回 HTTP {}", res.status()));
    }
    let bytes = res.bytes().await.map_err(|e| format!("读取响应失败：{e}"))?;
    Ok(tauri::ipc::Response::new(bytes.to_vec()))
}

#[tauri::command]
async fn http_text(url: String) -> Result<String, String> {
    let res = http()
        .get(&url)
        .header(
            reqwest::header::USER_AGENT,
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36",
        )
        .send()
        .await
        .map_err(|e| format!("请求失败：{e}"))?;
    if !res.status().is_success() {
        return Err(format!("远端返回 HTTP {}", res.status()));
    }
    res.text().await.map_err(|e| format!("读取响应失败：{e}"))
}

#[tauri::command]
fn dbg_note(msg: String) {
    dbg_log(&format!("boot {msg}"));
}

#[tauri::command]
fn local_diarize_status(app: tauri::AppHandle) -> serde_json::Value {
    #[cfg(any(target_os = "windows", target_os = "android"))]
    {
        diarization::status(&app)
    }
    #[cfg(not(any(target_os = "windows", target_os = "android")))]
    {
        let _ = app;
        serde_json::json!({"installed": false})
    }
}

#[tauri::command]
async fn local_diarize_prepare(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(any(target_os = "windows", target_os = "android"))]
    {
        diarization::prepare(&app).await
    }
    #[cfg(not(any(target_os = "windows", target_os = "android")))]
    {
        let _ = app;
        Err("当前平台不支持分人".into())
    }
}

#[tauri::command]
fn local_transcribe_start(
    app: tauri::AppHandle,
    path: String,
    model: Option<String>,
    diarize: Option<bool>,
    diarize_speakers: Option<i32>,
    force: Option<bool>,
) -> Result<(), String> {
    let id = model.unwrap_or_else(|| "whisper-base-en".to_string());
    let dir = model_dir_for(&id)?;
    if !dir.join("tokens.txt").exists() {
        return Err(format!("模型「{id}」还没下载，请先在设置 → 模型管理里下载。"));
    }
    // 0 = 自动估人数；2..=8 = 显式人数。默认 4，UI 可覆盖。
    let speakers = diarize_speakers.unwrap_or(4);
    localasr::start(
        app,
        path,
        dir.to_string_lossy().to_string(),
        diarize.unwrap_or(false),
        speakers,
        force.unwrap_or(false),
    )
}

/// 设备现状（电量/充电/温度/内存/网络/剩余空间）：整集页和模型页拿它做提示与默认档位。
#[tauri::command]
fn device_status() -> serde_json::Value {
    let dir = models_root().ok();
    let snap = crate::device_guard::snapshot(dir.as_deref());
    let mut value = snap.to_json();
    // 4 GB 机型默认给 Tiny：加载 Small 在手机上大概率 OOM，先给能跑起来的一档。
    value["recommend_offline"] = serde_json::json!(if snap.low_mem() {
        "whisper-tiny-en"
    } else {
        "whisper-base-en"
    });
    value
}

#[tauri::command]
fn local_transcribe_status() -> serde_json::Value {
    localasr::status()
}

#[tauri::command]
fn local_transcribe_diagnostic(app: tauri::AppHandle) -> Result<String, String> {
    localasr::diagnostic(&app)
}

#[tauri::command]
async fn local_clip_transcribe(
    path: String,
    start_ms: i64,
    end_ms: i64,
    model: Option<String>,
) -> Result<serde_json::Value, String> {
    let id = model.unwrap_or_else(|| "whisper-base-en".to_string());
    let dir = model_dir_for(&id)?;
    if !dir.join("tokens.txt").exists() {
        return Err(format!("模型「{id}」还没下载，请先在设置 → 模型管理里下载。"));
    }
    let dir = dir.to_string_lossy().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        localasr::transcribe_clip(
            &path,
            start_ms as f64 / 1000.0,
            end_ms as f64 / 1000.0,
            &dir,
        )
    })
    .await
    .map_err(|e| format!("精听失败：{e}"))?
}

#[tauri::command]
fn local_transcribe_stop() {
    localasr::stop();
}

#[tauri::command]
fn local_transcript_load(path: String) -> Result<String, String> {
    localasr::load(&path)
}

fn toggle_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let visible = w.is_visible().unwrap_or(false);
        let focused = w.is_focused().unwrap_or(false);
        if visible && focused {
            let _ = w.hide();
        } else {
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
}

#[cfg(desktop)]
fn open_mini_from(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("mini") {
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }
    tauri::WebviewWindowBuilder::new(app, "mini", tauri::WebviewUrl::App("mini.html".into()))
        .title("MyTranscript")
        .inner_size(344.0, 132.0)
        .decorations(false)
        .always_on_top(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .skip_taskbar(true)
        .shadow(true)
        .visible(false)
        .background_color(tauri::utils::config::Color(22, 24, 29, 255))
        .on_page_load(|_webview, payload| {
            dbg_log(&format!(
                "mini page_load {:?} {}",
                payload.event(),
                payload.url()
            ));
        })
        .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
        .build()
        .map_err(|e| format!("迷你窗打开失败：{e}"))?;
    if let Some(w) = app.get_webview_window("mini") {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(600));
            let _ = w.show();
        });
    }
    Ok(())
}

#[tauri::command]
async fn open_mini(app: tauri::AppHandle) -> Result<(), String> {
    open_mini_from(&app)
}

#[tauri::command]
async fn close_mini(app: tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("mini") {
        let _ = w.close();
    }
}

// 迷你窗无边框，窗口底色要跟当前主题的 --bg 一致；页面侧把 computed color 传过来。
#[tauri::command]
async fn mini_tint(app: tauri::AppHandle, color: String) -> Result<(), String> {
    let hex = color.trim().trim_start_matches('#');
    if hex.len() != 6 {
        return Err(format!("颜色格式不对：{color}"));
    }
    let channel = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).map_err(|e| e.to_string());
    let rgb = (channel(0)?, channel(2)?, channel(4)?);
    if let Some(w) = app.get_webview_window("mini") {
        w.set_background_color(Some(tauri::utils::config::Color(rgb.0, rgb.1, rgb.2, 255)))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn mini_fit(window: tauri::WebviewWindow, height: f64) -> Result<(), String> {
    let h = height.clamp(120.0, 360.0);
    let scale = window.scale_factor().unwrap_or(1.0);
    let size = window.inner_size().map_err(|e| e.to_string())?;
    let w = (size.width as f64 / scale).round().max(200.0);
    window
        .set_size(tauri::LogicalSize::new(w, h))
        .map_err(|e| e.to_string())
}

#[cfg(desktop)]
fn open_captions_from(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("captions") {
        let _ = w.show();
        return Ok(());
    }
    let state = app.state::<AppState>();
    let drag = *state.captions_drag.lock().unwrap_or_else(|e| e.into_inner());
    let alpha = *state.captions_alpha.lock().unwrap_or_else(|e| e.into_inner());
    let lookup = *state
        .captions_lookup
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let zh = *state.captions_zh.lock().unwrap_or_else(|e| e.into_inner());
    let commit = *state
        .captions_commit
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let url = format!(
        "overlay.html?drag={}&alpha={:.2}&lookup={}&zh={}&commit={}&v={}",
        if drag { 1 } else { 0 },
        alpha,
        if lookup { 1 } else { 0 },
        if zh { 1 } else { 0 },
        if commit { 1 } else { 0 },
        stamp
    );
    let w = tauri::WebviewWindowBuilder::new(
        app,
        "captions",
        tauri::WebviewUrl::App(url.into()),
    )
    .title("MyTranscript Captions")
    .inner_size(900.0, 132.0)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .resizable(true)
    .maximizable(false)
    .minimizable(false)
    .skip_taskbar(true)
    .shadow(false)
    .visible(false)
    .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
    .build()
    .map_err(|e| format!("字幕窗打开失败：{e}"))?;

    let win_w = 900i32;
    let win_h = 132i32;
    let _ = w.set_size(tauri::PhysicalSize::new(win_w as u32, win_h as u32));

    if let Ok(Some(mon)) = w.current_monitor() {
        let size = mon.size();
        let pos = mon.position();
        let scale = w.scale_factor().unwrap_or(1.0);
        let phys = w
            .outer_size()
            .unwrap_or(tauri::PhysicalSize::new(win_w as u32, win_h as u32));
        let x = pos.x + (size.width as i32 - phys.width as i32) / 2;
        let y = pos.y + size.height as i32 - phys.height as i32 - (90.0 * scale) as i32;
        let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
    }
    let _ = w.set_ignore_cursor_events(!(drag || lookup));
    let _ = w.show();
    Ok(())
}

fn captions_model_dir() -> Result<String, String> {
    let dir = models_root()?.join("en-mini");
    if !dir.join("tokens.txt").exists() {
        return Err("还没有英文识别模型：设置 → 语音识别 → 下载「英文 · 迷你」".into());
    }
    Ok(dir.to_string_lossy().to_string())
}

#[cfg(desktop)]
fn open_picker_from(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("picker") {
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    tauri::WebviewWindowBuilder::new(
        app,
        "picker",
        tauri::WebviewUrl::App(format!("picker.html?v={stamp}").into()),
    )
        .title("选择要加字幕的应用")
        .inner_size(420.0, 430.0)
        .resizable(false)
        .center()
        .build()
        .map(|_| ())
        .map_err(|e| format!("打开应用选择窗失败：{e}"))
}

fn start_captions_session(app: &tauri::AppHandle, pid: Option<u32>) -> Result<(), String> {
    if !plugins::subtitles_plugin_enabled() {
        return Err("字幕插件未启用：请到 设置 → 插件 打开 subtitles".into());
    }
    open_captions_from(app)?;
    let model = captions_model_dir()?;
    let session = captions::start(app.clone(), model, 1, pid);
    let state = app.state::<AppState>();
    *state
        .captions
        .lock()
        .map_err(|_| "锁失败".to_string())? = Some(session);
    Ok(())
}

fn toggle_captions(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    {
        let mut slot = state.captions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut session) = slot.take() {
            session.stop();
            if let Some(w) = app.get_webview_window("captions") {
                let _ = w.close();
            }
            return;
        }
    }

    if let Err(e) = start_captions_session(app, None) {
        let _ = app.emit(
            "myt://caption",
            serde_json::json!({ "text": "", "listening": false, "silent": false, "active": false, "error": e }),
        );
    }
}

#[cfg(desktop)]
fn toggle_process_captions(app: &tauri::AppHandle) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId,
    };

    let state = app.state::<AppState>();
    {
        let mut slot = state.captions.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut session) = slot.take() {
            session.stop();
            if let Some(w) = app.get_webview_window("captions") {
                let _ = w.close();
            }
            return;
        }
    }

    let mut pid = 0u32;
    unsafe {
        let hwnd = GetForegroundWindow();
        if !hwnd.is_null() {
            GetWindowThreadProcessId(hwnd, &mut pid);
        }
    }
    if pid == 0 || pid == std::process::id() {
        let _ = app.emit(
            "myt://caption",
            serde_json::json!({
                "text": "", "listening": false, "silent": true, "active": false,
                "error": "没有拿到前台应用：先把要翻译的应用切到前台，再用命令或热键启动"
            }),
        );
        return;
    }

    if let Err(e) = start_captions_session(app, Some(pid)) {
        let _ = app.emit(
            "myt://caption",
            serde_json::json!({ "text": "", "listening": false, "silent": false, "active": false, "error": e }),
        );
    }
}

#[tauri::command]
async fn captions_start(app: tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    if state
        .captions
        .lock()
        .map(|s| s.is_some())
        .unwrap_or(false)
    {
        return Ok(());
    }
    start_captions_session(&app, None)
}

#[cfg(desktop)]
#[tauri::command]
async fn captions_start_process(app: tauri::AppHandle, pid: Option<u32>) -> Result<(), String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId,
    };

    let state = app.state::<AppState>();
    if let Some(mut old) = state
        .captions
        .lock()
        .map_err(|_| "锁失败".to_string())?
        .take()
    {
        old.stop();
    }

    let pid = match pid {
        Some(p) if p != 0 => p,
        _ => {
            let mut p = 0u32;
            unsafe {
                let hwnd = GetForegroundWindow();
                if !hwnd.is_null() {
                    GetWindowThreadProcessId(hwnd, &mut p);
                }
            }
            if p == 0 {
                return Err("没有拿到前台应用".into());
            }
            p
        }
    };
    if pid == std::process::id() {
        return Err("不能抓自己：请先切到目标应用".into());
    }
    start_captions_session(&app, Some(pid))
}

#[tauri::command]
fn captions_list_sessions() -> Result<Vec<serde_json::Value>, String> {
    let list = wasapi::audio_sessions()?;
    Ok(list
        .into_iter()
        .map(|s| serde_json::json!({ "pid": s.pid, "name": s.name, "active": s.active }))
        .collect())
}

#[tauri::command]
async fn captions_open_picker(app: tauri::AppHandle) -> Result<(), String> {
    open_picker_from(&app)
}

#[cfg(desktop)]
fn open_wordcard(app: &tauri::AppHandle, payload: &serde_json::Value) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("wordcard") {
        let _ = w.show();
        let _ = w.set_focus();
        let _ = app.emit_to("wordcard", "myt://word", payload.clone());
        return Ok(());
    }

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let win = tauri::WebviewWindowBuilder::new(
        app,
        "wordcard",
        tauri::WebviewUrl::App(format!("wordcard.html?v={stamp}").into()),
    )
    .title("查词")
    .inner_size(620.0, 260.0)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .visible(false)
    .build()
    .map_err(|e| format!("打开词卡失败：{e}"))?;

    if let Some(c) = app.get_webview_window("captions") {
        if let (Ok(pos), Ok(csize), Ok(wsize)) =
            (c.outer_position(), c.outer_size(), win.outer_size())
        {
            let x = pos.x + (csize.width as i32 - wsize.width as i32) / 2;
            let y = pos.y - wsize.height as i32 - 8;
            let _ = win.set_position(tauri::PhysicalPosition::new(x.max(0), y.max(0)));
        }
    }
    let _ = win.show();
    let _ = app.emit_to("wordcard", "myt://word", payload.clone());
    Ok(())
}

#[tauri::command]
fn captions_word_current(app: tauri::AppHandle) -> Option<serde_json::Value> {
    app.state::<AppState>()
        .word_last
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

#[tauri::command]
async fn captions_lookup_word(app: tauri::AppHandle, word: String) -> Result<(), String> {
    let clean: String = word
        .chars()
        .filter(|c| c.is_ascii_alphabetic() || *c == '\'' || *c == '-')
        .collect();
    if clean.is_empty() {
        return Err("没有选中有效的英文单词".into());
    }
    let url = format!(
        "https://api.dictionaryapi.dev/api/v2/entries/en/{}",
        clean.to_lowercase()
    );
    let resp = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
        .get(url)
        .send()
        .await
        .map_err(|e| format!("查词请求失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("没查到「{clean}」，可能是专有名词或拼写变体"));
    }
    let v: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("解析词典结果失败：{e}"))?;
    let first = v.get(0).cloned().unwrap_or(serde_json::Value::Null);
    let phonetic = first["phonetic"]
        .as_str()
        .map(|s| s.to_string())
        .or_else(|| {
            first["phonetics"]
                .as_array()
                .and_then(|a| a.iter().find_map(|p| p["text"].as_str().map(|s| s.to_string())))
        })
        .unwrap_or_default();

    let mut meanings = Vec::new();
    if let Some(arr) = first["meanings"].as_array() {
        for m in arr.iter().take(2) {
            let pos = m["partOfSpeech"].as_str().unwrap_or("");
            let mut defs = Vec::new();
            if let Some(d) = m["definitions"].as_array() {
                for def in d.iter().take(2) {
                    if let Some(text) = def["definition"].as_str() {
                        defs.push(text.to_string());
                    }
                }
            }
            if !defs.is_empty() {
                meanings.push(serde_json::json!({ "pos": pos, "defs": defs }));
            }
        }
    }

    let payload = serde_json::json!({
        "word": clean,
        "phonetic": phonetic,
        "meanings": meanings,
    });
    *app
        .state::<AppState>()
        .word_last
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(payload.clone());
    open_wordcard(&app, &payload)
}

#[tauri::command]
fn captions_add_vocab(
    app: tauri::AppHandle,
    word: String,
    meaning: String,
) -> Result<usize, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("取数据目录失败：{e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("建目录失败：{e}"))?;
    let file = dir.join("vocab.json");
    let mut arr: Vec<serde_json::Value> = std::fs::read_to_string(&file)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if arr.iter().any(|v| v["word"].as_str() == Some(word.as_str())) {
        return Ok(arr.len());
    }
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    arr.push(serde_json::json!({ "word": word, "meaning": meaning, "at": at }));
    std::fs::write(
        &file,
        serde_json::to_string_pretty(&arr).unwrap_or_default(),
    )
    .map_err(|e| format!("写生词本失败：{e}"))?;
    Ok(arr.len())
}

#[cfg(desktop)]
#[tauri::command]
fn captions_export_vocab(app: tauri::AppHandle) -> Result<String, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("取数据目录失败：{e}"))?;
    let file = dir.join("vocab.json");
    let arr: Vec<serde_json::Value> = std::fs::read_to_string(&file)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if arr.is_empty() {
        return Err("生词本还是空的：先在字幕里点几个词收藏".into());
    }
    let desktop = app
        .path()
        .desktop_dir()
        .unwrap_or_else(|_| dir.clone());
    let out = desktop.join("MyTranscript-生词本.csv");
    let mut csv = String::from("\u{feff}单词,释义,收藏时间\n");
    for v in &arr {
        let word = v["word"].as_str().unwrap_or("");
        let meaning = v["meaning"].as_str().unwrap_or("");
        let at = v["at"].as_u64().unwrap_or(0);
        csv.push_str(&format!(
            "\"{}\",\"{}\",{}\n",
            word.replace('"', "\"\""),
            meaning.replace('"', "\"\""),
            at
        ));
    }
    std::fs::write(&out, csv).map_err(|e| format!("写 CSV 失败：{e}"))?;
    Ok(out.to_string_lossy().to_string())
}

#[tauri::command]
fn captions_open_vocab(app: tauri::AppHandle) -> Result<String, String> {    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("取数据目录失败：{e}"))?;
    let file = dir.join("vocab.json");
    if !file.exists() {
        return Err("生词本还是空的：先在字幕里点几个词收藏".into());
    }
    std::process::Command::new("notepad")
        .arg(&file)
        .spawn()
        .map_err(|e| format!("打开生词本失败：{e}"))?;
    Ok(file.to_string_lossy().to_string())
}

#[tauri::command]
async fn captions_stop(app: tauri::AppHandle) {
    let state = app.state::<AppState>();
    let session = state.captions.lock().ok().and_then(|mut s| s.take());
    if let Some(mut s) = session {
        s.stop();
    }
    if let Some(w) = app.get_webview_window("captions") {
        let _ = w.close();
    }
}

#[tauri::command]
fn captions_active(app: tauri::AppHandle) -> bool {
    app.state::<AppState>()
        .captions
        .lock()
        .map(|s| s.is_some())
        .unwrap_or(false)
}

/// 电台字幕（流内解码）：安卓/网页没有系统内录，改成 Rust 自己再拉一路流解码识别。
#[tauri::command]
async fn radio_captions_start(
    app: tauri::AppHandle,
    url: String,
    lang: Option<String>,
) -> Result<(), String> {
    if url.trim().is_empty() {
        return Err("这路电台没有流地址".into());
    }
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("电台地址不合法".into());
    }
    let model = captions_model_dir()?;
    let _ = lang;
    let state = app.state::<AppState>();
    if let Ok(mut slot) = state.radio_captions.lock() {
        if let Some(mut old) = slot.take() {
            old.stop();
        }
    }
    let session = radio_caption::start(app.clone(), url, model);
    *state
        .radio_captions
        .lock()
        .map_err(|_| "锁失败".to_string())? = Some(session);
    Ok(())
}

#[tauri::command]
async fn radio_captions_stop(app: tauri::AppHandle) {
    let state = app.state::<AppState>();
    let session = state.radio_captions.lock().ok().and_then(|mut s| s.take());
    if let Some(mut s) = session {
        s.stop();
    }
}

#[cfg(desktop)]
fn apply_caption_ui(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    let drag = *state
        .captions_drag
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let lookup = *state
        .captions_lookup
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let zh = *state
        .captions_zh
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let commit = *state
        .captions_commit
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let alpha = *state
        .captions_alpha
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(w) = app.get_webview_window("captions") {
        let _ = w.set_ignore_cursor_events(!(drag || lookup));
        let _ = w.emit(
            "myt://caption-ui",
            serde_json::json!({ "drag": drag, "alpha": alpha, "lookup": lookup, "zh": zh, "commit": commit }),
        );
    }
}

fn set_caption_drag(app: &tauri::AppHandle, on: bool) {
    let state = app.state::<AppState>();
    *state
        .captions_drag
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = on;
    apply_caption_ui(app);
}

fn set_caption_zh(app: &tauri::AppHandle, on: bool) {
    let state = app.state::<AppState>();
    *state
        .captions_zh
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = on;
    crate::dbg_log(&format!("captions: zh={on}"));
    apply_caption_ui(app);
}

fn set_caption_commit(app: &tauri::AppHandle, on: bool) {
    let state = app.state::<AppState>();
    *state
        .captions_commit
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = on;
    crate::dbg_log(&format!("captions: commit={on}"));
    apply_caption_ui(app);
}

#[tauri::command]
async fn captions_set_commit(app: tauri::AppHandle, on: bool) {
    set_caption_commit(&app, on);
}

#[tauri::command]
async fn captions_translate(text: String, config: Option<translate::TrConfig>) -> Result<String, String> {
    let q = text.trim();
    if q.is_empty() {
        return Ok(String::new());
    }
    // 「设置 → 翻译」里选过引擎就照那个走（DeepL / OpenAI / Libre…），
    // 没选才落到 MyMemory 的免费接口。
    if let Some(cfg) = config.filter(|c| !c.engine.trim().is_empty()) {
        let out = translate::translate(translate::TrRequest {
            config: cfg,
            texts: vec![q.to_string()],
        })
        .await?;
        return Ok(out.into_iter().next().unwrap_or_default());
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .user_agent("MyTranscript/0.1")
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get("https://api.mymemory.translated.net/get")
        .query(&[("q", q), ("langpair", "en|zh-CN")])
        .send()
        .await
        .map_err(|e| format!("翻译请求失败：{e}"))?;
    let body: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("翻译响应解析失败：{e}"))?;
    mymemory_zh(&body)
}

// MyMemory 免费额度用完时，会把一句英文警告塞在 translatedText 里（HTTP 429）。
// 直接当译文画到字幕上就是灾难，这里统一判定成失败。
fn mymemory_zh(body: &serde_json::Value) -> Result<String, String> {
    let zh = body["responseData"]["translatedText"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_string();
    if zh.is_empty() {
        return Err("翻译没有返回内容".into());
    }
    if zh.to_ascii_uppercase().contains("MYMEMORY WARNING") {
        return Err("免费翻译额度用完了，去设置里换一个翻译引擎".into());
    }
    Ok(zh)
}

#[cfg(test)]
mod captions_translate_tests {
    use super::mymemory_zh;

    #[test]
    fn keeps_a_real_translation() {
        let body: serde_json::Value = serde_json::from_str(
            r#"{"responseData":{"translatedText":"晚上好，欢迎收听本节目。"},"responseStatus":200}"#,
        )
        .unwrap();
        assert_eq!(mymemory_zh(&body).unwrap(), "晚上好，欢迎收听本节目。");
    }

    #[test]
    fn rejects_the_quota_warning_instead_of_showing_it() {
        let body: serde_json::Value = serde_json::from_str(
            r#"{"responseData":{"translatedText":"MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS FOR TODAY."}}"#,
        )
        .unwrap();
        let err = mymemory_zh(&body).unwrap_err();
        assert!(err.contains("额度"), "额度用尽的提示不对：{err}");
    }

    #[test]
    fn rejects_an_empty_translation() {
        let body: serde_json::Value = serde_json::from_str(r#"{"responseData":{}}"#).unwrap();
        assert!(mymemory_zh(&body).is_err());
    }
}

fn set_caption_lookup(app: &tauri::AppHandle, on: bool) {
    let state = app.state::<AppState>();
    *state
        .captions_lookup
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = on;
    crate::dbg_log(&format!("captions: lookup={on}"));
    apply_caption_ui(app);
}

fn cycle_caption_alpha(app: &tauri::AppHandle) {
    const STEPS: [f64; 4] = [0.88, 0.72, 0.55, 1.0];
    let state = app.state::<AppState>();
    let mut cur = state
        .captions_alpha
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let idx = STEPS.iter().position(|v| (v - *cur).abs() < 0.01).unwrap_or(0);
    *cur = STEPS[(idx + 1) % STEPS.len()];
    drop(cur);
    apply_caption_ui(app);
}

#[tauri::command]
async fn captions_set_drag(app: tauri::AppHandle, on: bool) {
    set_caption_drag(&app, on);
}

#[tauri::command]
async fn captions_set_lookup(app: tauri::AppHandle, on: bool) {
    set_caption_lookup(&app, on);
}

#[tauri::command]
async fn captions_set_zh(app: tauri::AppHandle, on: bool) {
    set_caption_zh(&app, on);
}

// 电台字幕会临时打开中文翻译；关掉时要还原用户原来在字幕插件里选的开关，
// 所以得能读当前值，不能只写不读。
#[tauri::command]
fn captions_zh_state(app: tauri::AppHandle) -> bool {
    let state = app.state::<AppState>();
    let zh = *state
        .captions_zh
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    zh
}

#[tauri::command]
async fn captions_set_opacity(app: tauri::AppHandle, alpha: f64) {
    let state = app.state::<AppState>();
    *state
        .captions_alpha
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = alpha.clamp(0.3, 1.0);
    apply_caption_ui(&app);
}

#[tauri::command]
async fn tr_translate(req: translate::TrRequest) -> Result<Vec<String>, String> {
    translate::translate(req).await
}

#[tauri::command]
async fn llm_chat(req: translate::LlmRequest) -> Result<String, String> {
    translate::llm_chat(req).await
}

#[tauri::command]
async fn llm_models(config: translate::TrConfig) -> Result<Vec<translate::LlmModel>, String> {
    translate::llm_models(config).await
}

#[cfg(target_os = "windows")]
fn spawn_media_keys(app: tauri::AppHandle) {
    std::thread::spawn(move || unsafe {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            RegisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetMessageW, MSG, WM_HOTKEY};
        let keys: [(i32, u32, u32, &str); 4] = [
            (1, 0xB3, MOD_NOREPEAT, "playpause"),
            (2, 0xB0, MOD_NOREPEAT, "next"),
            (3, 0xB1, MOD_NOREPEAT, "prev"),
            (4, 0x4C, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, "captions"),
        ];
        let mut registered = 0;
        for (id, vk, mods, _cmd) in keys {
            if RegisterHotKey(std::ptr::null_mut(), id, mods, vk) != 0 {
                registered += 1;
            }
        }
        if registered == 0 {
            return;
        }
        let mut msg: MSG = std::mem::zeroed();
        loop {
            let ret = GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0);
            if ret == 0 || ret == -1 {
                break;
            }
            if msg.message == WM_HOTKEY {
                let cmd = match msg.wParam as i32 {
                    1 => "playpause",
                    2 => "next",
                    3 => "prev",
                    4 => {
                        let app2 = app.clone();
                        std::thread::spawn(move || toggle_captions(&app2));
                        continue;
                    }
                    _ => continue,
                };
                let _ = app.emit("myt://media", cmd);
            }
        }
    });
}

#[derive(serde::Serialize)]
struct LocalAudioFile {
    path: String,
    name: String,
    size: u64,
    modified: u64,
}

#[tauri::command]
fn local_scan(path: String) -> Result<Vec<LocalAudioFile>, String> {
    use std::path::Path;
    use std::time::UNIX_EPOCH;
    const AUDIO_EXT: [&str; 13] = ["mp3", "m4a", "aac", "ogg", "opus", "wav", "flac", "wma", "mp4", "m4v", "webm", "mov", "mkv"];
    fn walk(dir: &Path, depth: usize, out: &mut Vec<LocalAudioFile>) {
        if depth > 3 || out.len() >= 500 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else { return; };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue; };
            if meta.is_dir() {
                walk(&path, depth + 1, out);
                continue;
            }
            let ext = path.extension().and_then(|v| v.to_str()).unwrap_or("").to_ascii_lowercase();
            if !AUDIO_EXT.contains(&ext.as_str()) {
                continue;
            }
            let modified = meta.modified().ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            out.push(LocalAudioFile {
                path: path.to_string_lossy().to_string(),
                name: path.file_name().and_then(|v| v.to_str()).unwrap_or("audio").to_string(),
                size: meta.len(),
                modified,
            });
        }
    }
    let root = Path::new(&path);
    if !root.is_dir() {
        return Err("选择的不是文件夹".into());
    }
    let mut files = Vec::new();
    walk(root, 0, &mut files);
    files.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(files)
}

#[tauri::command]
fn local_import_dir() -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        let dir = std::path::PathBuf::from(
            "/storage/emulated/0/Android/data/com.myt.transcript.desktop/files/Import",
        );
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建导入目录失败：{e}"))?;
        Ok(dir.to_string_lossy().to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("仅 Android 使用专用导入目录".into())
    }
}

/// 安卓：弹系统文件选择器（SAF）。选中的音频由 Kotlin 侧拷进 files/Import，
/// 前端轮询 local_import_dir 拿到新文件后走既有的 local_scan 建索引。
#[tauri::command]
fn local_import_pick() -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        crate::android_bridge::pick_audio()
    }
    #[cfg(not(target_os = "android"))]
    {
        Err("桌面端请用系统文件夹选择器".into())
    }
}

/// 偏好镜像：WebView 的 localStorage 在 `am force-stop` 时可能丢掉最后一次写，
/// 安卓上再往 app_data/prefs.json 落一份原子副本，启动时按 saved_at 比新旧补回去。
#[tauri::command]
fn prefs_save(app: tauri::AppHandle, json_text: String) -> Result<(), String> {
    let value: serde_json::Value =
        serde_json::from_str(&json_text).map_err(|e| format!("偏好不是合法 JSON：{e}"))?;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let saved_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let payload = serde_json::json!({
        "schema_version": 1,
        "saved_at": saved_at,
        "prefs": value,
    });
    let path = dir.join("prefs.json");
    let tmp = dir.join("prefs.json.tmp");
    std::fs::write(&tmp, payload.to_string()).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn prefs_load(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let path = dir.join("prefs.json");
    match std::fs::read_to_string(&path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn notify(app: tauri::AppHandle, title: String, body: String) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| e.to_string())
}

#[cfg(desktop)]
fn build_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    let toggle = MenuItem::with_id(app, "toggle", "显示 / 隐藏窗口", true, None::<&str>)?;
    let play = MenuItem::with_id(app, "play", "播放 / 暂停", true, None::<&str>)?;
    let prev = MenuItem::with_id(app, "prev", "上一集", true, None::<&str>)?;
    let next = MenuItem::with_id(app, "next", "下一集", true, None::<&str>)?;
    let mini = MenuItem::with_id(app, "mini", "迷你窗", true, None::<&str>)?;
    let captions = MenuItem::with_id(app, "captions", "全局字幕（实验）", true, None::<&str>)?;
    let captions_proc = MenuItem::with_id(app, "captions_proc", "全局字幕：只抓前台应用（实验）", true, None::<&str>)?;
    let captions_pick = MenuItem::with_id(app, "captions_pick", "全局字幕：选择应用…", true, None::<&str>)?;
    let captions_lookup = MenuItem::with_id(app, "captions_lookup", "字幕查词（点词看释义）", true, None::<&str>)?;
    let captions_zh = MenuItem::with_id(app, "captions_zh", "中文字幕（实验）", true, None::<&str>)?;
    let captions_commit = MenuItem::with_id(app, "captions_commit", "成句显示（少回改）", true, None::<&str>)?;
    let captions_vocab = MenuItem::with_id(app, "captions_vocab", "打开生词本", true, None::<&str>)?;
    let captions_export = MenuItem::with_id(app, "captions_export", "生词本导出 CSV", true, None::<&str>)?;
    let captions_terms = MenuItem::with_id(app, "captions_terms", "术语表（识别纠错）", true, None::<&str>)?;
    let captions_drag = MenuItem::with_id(app, "captions_drag", "字幕窗可拖动", true, None::<&str>)?;
    let captions_alpha = MenuItem::with_id(app, "captions_alpha", "字幕透明度", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let s1 = PredefinedMenuItem::separator(app)?;
    let s2 = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(
        app,
        &[
            &toggle,
            &s1,
            &play,
            &prev,
            &next,
            &s2,
            &mini,
            &captions,
            &captions_proc,
            &captions_pick,
            &captions_lookup,
            &captions_zh,
            &captions_commit,
            &captions_vocab,
            &captions_export,
            &captions_terms,
            &captions_drag,
            &captions_alpha,
            &quit,
        ],
    )?;
    let mut tray = TrayIconBuilder::with_id("main")
        .menu(&menu)
        .tooltip("MyTranscript")
        .show_menu_on_left_click(false);
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.on_menu_event(|app, event| {
        match event.id().as_ref() {
            "toggle" => toggle_main(app),
            "quit" => app.exit(0),
            "mini" => {
                let app2 = app.clone();
                std::thread::spawn(move || {
                    if open_mini_from(&app2).is_err() {
                        let _ = app2.emit_to("main", "myt://tray", "mini");
                    }
                });
            }
            "captions" => {
                let app2 = app.clone();
                std::thread::spawn(move || toggle_captions(&app2));
            }
            "captions_proc" => {
                let app2 = app.clone();
                std::thread::spawn(move || toggle_process_captions(&app2));
            }
            "captions_pick" => {
                let app2 = app.clone();
                std::thread::spawn(move || {
                    if let Err(e) = open_picker_from(&app2) {
                        let _ = app2.emit("myt://caption", serde_json::json!({
                            "text": "", "listening": false, "silent": true, "active": false, "error": e
                        }));
                    }
                });
            }
            "captions_lookup" => {
                let app2 = app.clone();
                std::thread::spawn(move || {
                    let state = app2.state::<AppState>();
                    let cur = *state
                        .captions_lookup
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    set_caption_lookup(&app2, !cur);
                });
            }
            "captions_vocab" => {
                let app2 = app.clone();
                std::thread::spawn(move || {
                    if let Err(e) = captions_open_vocab(app2.clone()) {
                        let _ = app2.emit("myt://caption", serde_json::json!({
                            "text": "", "listening": false, "silent": true, "active": false, "error": e
                        }));
                    }
                });
            }
            "captions_zh" => {
                let app2 = app.clone();
                std::thread::spawn(move || {
                    let state = app2.state::<AppState>();
                    let cur = *state.captions_zh.lock().unwrap_or_else(|e| e.into_inner());
                    set_caption_zh(&app2, !cur);
                });
            }
            "captions_commit" => {
                let app2 = app.clone();
                std::thread::spawn(move || {
                    let state = app2.state::<AppState>();
                    let cur = *state
                        .captions_commit
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    set_caption_commit(&app2, !cur);
                });
            }
            "captions_export" => {
                let app2 = app.clone();
                std::thread::spawn(move || match captions_export_vocab(app2.clone()) {
                    Ok(path) => {
                        let _ = std::process::Command::new("explorer")
                            .arg(format!("/select,{path}"))
                            .spawn();
                    }
                    Err(e) => {
                        let _ = app2.emit("myt://caption", serde_json::json!({
                            "text": "", "listening": false, "silent": true, "active": false, "error": e
                        }));
                    }
                });
            }
            "captions_terms" => {
                let app2 = app.clone();
                std::thread::spawn(move || {
                    if let Ok(dir) = app2.path().app_data_dir() {
                        let file = dir.join("terms.txt");
                        let _ = std::process::Command::new("notepad").arg(file).spawn();
                    }
                });
            }
            "captions_drag" => {
                let app2 = app.clone();
                std::thread::spawn(move || {
                    let state = app2.state::<AppState>();
                    let cur = *state.captions_drag.lock().unwrap_or_else(|e| e.into_inner());
                    set_caption_drag(&app2, !cur);
                });
            }
            "captions_alpha" => {
                let app2 = app.clone();
                std::thread::spawn(move || cycle_caption_alpha(&app2));
            }
            id => {
                let _ = app.emit_to("main", "myt://tray", id);
            }
        }
    })
    .on_tray_icon_event(|tray, event| {
        if let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } = event
        {
            toggle_main(tray.app_handle());
        }
    })
    .build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .register_asynchronous_uri_scheme_protocol("mytmedia", |ctx, req, responder| {
            media_proxy::handle(ctx, req, responder)
        })
        .setup(|app| {
            // 安卓导入桥要把「已拷进 Import」的事件推给 WebView，先把句柄存起来。
            #[cfg(target_os = "android")]
            crate::android_bridge::install(app.handle().clone());
            // 安卓没有 ProgramData：插件目录回落到 C:\ProgramData 会 Read-only（os error 30），
            // 整条字幕/插件链就起不来（播放页只剩「仅音频」）。这里给非 Windows 平台换到可写目录。
            if std::env::var("ProgramData").is_err() {
                if let Ok(dir) = app.path().app_data_dir() {
                    plugins::set_root(dir.join("plugins"));
                    models::set_root(dir.join("models"));
                    // 安卓没有可写的安装目录，内置插件是编进二进制的，首次启动写出来
                    if let Ok(n) = plugins::deploy_embedded_plugins() {
                        if n > 0 {
                            eprintln!("内置插件写入 {n} 个文件");
                        }
                    }
                    if let Err(e) = plugins::ensure_default_enabled() {
                        eprintln!("插件默认状态写入失败：{e}");
                    }
                }
            }
            if let Ok(dir) = app.path().app_data_dir() {
                let _ = std::fs::create_dir_all(&dir);
                let terms = dir.join("terms.txt");
                if !terms.exists() {
                    let template = "# 术语纠正：识别错的写法 => 想要的写法（一行一条，保存后约 2 秒生效）\n\
# 例：ENTHROPIC => Anthropic\n\
# 例：COULD BEAR NETS => Kubernetes\n\
# 例：POST GRASS => Postgres\n";
                    let _ = std::fs::write(&terms, template);
                }
                std::env::set_var("MYT_TERMS", &terms);
            }
            let punct = std::path::PathBuf::from(
                std::env::var("ProgramData").unwrap_or_else(|_| "C:\\ProgramData".into()),
            )
            .join("MyTranscript\\models\\punct-en\\sherpa-onnx-online-punct-en-2024-08-06");
            if punct.join("model.int8.onnx").exists() || punct.join("model.onnx").exists() {
                std::env::set_var("MYT_PUNCT", &punct);
            }
            #[cfg(desktop)]
            if let Err(e) = build_tray(app.handle()) {
                eprintln!("托盘创建失败：{e}");
            }
            #[cfg(target_os = "windows")]
            spawn_media_keys(app.handle().clone());
            if std::env::var("MYT_MINI_AUTO").is_ok() {
                let app2 = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(300));
                    let _ = open_mini_from(&app2);
                });
            }
            if std::env::var("MYT_CAPTIONS_AUTO").is_ok() {
                let app2 = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(1200));
                    toggle_captions(&app2);
                });
            }
            if let Ok(js) = std::env::var("MYT_EVAL") {
                if let Some(w) = app.get_webview_window("main") {
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_millis(2500));
                        let _ = w.eval(&js);
                    });
                }
            }
            Ok(())
        })
        .manage(AppState {
            engines: Mutex::new(HashMap::new()),
            next_id: Mutex::new(0),
            asr_cancel: Mutex::new(HashSet::new()),
            captions: Mutex::new(None),
            radio_captions: Mutex::new(None),
            captions_drag: Mutex::new(false),
            captions_alpha: Mutex::new(0.88),
            captions_lookup: Mutex::new(false),
            captions_zh: Mutex::new(false),
            captions_commit: Mutex::new(false),
            word_last: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            read_range,
            http_text,
            platform::platform_caps,
            offline::offline_save,
            offline::clip_audio_cache,
            offline::remote_clip_transcribe,
            offline::offline_save_transcript,
            offline::offline_transcript_load,
            offline::offline_save_skip,
            offline::offline_skip_load,
            offline::offline_list,
            offline::offline_remove,
            plugins::plugin_list,
            plugins::plugin_set_enabled,
            plugins::plugin_open_dir,
            plugins::plugin_import,
            plugins::plugin_example,
            models::asr_prepare,
        device_status,
            models::asr_models,
            models::asr_remove,
            models::asr_import,
            models::asr_cancel,
            models::asr_open_dir,
            models::asr_open,
            models::asr_feed,
            models::asr_result,
            models::asr_reset,
            models::asr_close,
            open_mini,
            close_mini,
            radio::radio_icy_now,
        radio_captions_start,
        radio_captions_stop,
            mini_tint,
            mini_fit,
            captions_start,
        captions_start_process,
        captions_list_sessions,
        captions_open_picker,
        captions_set_lookup,
        captions_lookup_word,
        captions_word_current,
        captions_add_vocab,
        captions_open_vocab,
            captions_export_vocab,
            captions_translate,
            captions_set_zh,
            captions_zh_state,
            captions_set_commit,
            captions_stop,
            captions_active,
            captions_set_drag,
            captions_set_opacity,
            tr_translate,
            llm_chat,
            llm_models,
            notify,
            local_scan,
            local_import_dir,
            local_import_pick,
            prefs_save,
            prefs_load,
            local_transcribe_start,
            local_diarize_status,
            local_diarize_prepare,
            local_transcribe_status,
            local_transcribe_diagnostic,
            local_clip_transcribe,
            local_transcribe_stop,
            local_transcript_load,
            media::media_probe,
            media::media_cut,
            media::media_extract_audio,
            video_asr::video_asr_start,
            video_asr::video_asr_poll,
            video_asr::video_asr_cancel,
            video_asr::video_asr_close,
            dbg_note
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(not(desktop))]
fn open_mini_from(_app: &tauri::AppHandle) -> Result<(), String> {
    Err("安卓版暂不支持迷你条".into())
}

#[cfg(not(desktop))]
fn open_captions_from(_app: &tauri::AppHandle) -> Result<(), String> {
    Err("安卓版暂不支持字幕浮窗".into())
}

#[cfg(not(desktop))]
fn open_picker_from(_app: &tauri::AppHandle) -> Result<(), String> {
    Err("安卓版暂不支持应用选择窗".into())
}

#[cfg(not(desktop))]
fn open_wordcard(_app: &tauri::AppHandle, _payload: &serde_json::Value) -> Result<(), String> {
    Err("安卓版暂不支持查词浮窗".into())
}

#[cfg(not(desktop))]
fn apply_caption_ui(_app: &tauri::AppHandle) {}

#[cfg(not(desktop))]
fn build_tray(_app: &tauri::AppHandle) -> tauri::Result<()> {
    Ok(())
}

#[cfg(not(desktop))]
fn toggle_process_captions(_app: &tauri::AppHandle) {}

#[cfg(not(desktop))]
#[tauri::command]
async fn captions_start_process(_app: tauri::AppHandle, _pid: Option<u32>) -> Result<(), String> {
    Err("安卓版没有系统内录".into())
}

#[cfg(not(desktop))]
#[tauri::command]
fn captions_export_vocab(_app: tauri::AppHandle) -> Result<String, String> {
    Err("安卓版暂不支持导出到桌面".into())
}
