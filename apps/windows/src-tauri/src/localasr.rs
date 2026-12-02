
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::DecoderOptions;
use symphonia::core::errors::Error as SymError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use tauri::{AppHandle, Emitter, Manager};

use crate::asr::Asr;
use crate::offline_asr::{is_offline_model, OfflineAsr};
use crate::punct::Punct;

#[derive(Clone, Default)]
struct JobState {
    running: bool,
    phase: String,
    pct: f32,
    seconds: f64,
    total: f64,
    error: Option<String>,
    doc: Option<String>,
    path: String,
    engine: String,
    model: String,
    provider: String,
    threads: usize,
    chunks: usize,
    load_ms: u64,
    decode_ms: u64,
    asr_ms: u64,
    punct_ms: u64,
    diarize_ms: u64,
    total_ms: u64,
    started: Option<std::time::Instant>,
    phase_started: Option<std::time::Instant>,
}

/// 30 秒窗口是 Whisper 的原生窗口；20 秒会不必要地切碎上下文。
const OFFLINE_CHUNK_SECS: f64 = 30.0;
/// 硬切处保留 1 秒重叠，下一块只收 prev_end 之后开始的 token，避免重复。
const OFFLINE_OVERLAP_SECS: f64 = 1.0;

#[derive(Clone, Default, Serialize, Deserialize)]
struct Checkpoint {
    model: String,
    chunks: usize,
    last_end: f64,
    tokens: Vec<String>,
    timestamps: Vec<f64>,
}

fn state() -> &'static Mutex<JobState> {
    static S: OnceLock<Mutex<JobState>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(JobState::default()))
}

fn cancel_flag() -> &'static AtomicBool {
    static C: OnceLock<AtomicBool> = OnceLock::new();
    C.get_or_init(|| AtomicBool::new(false))
}

fn trace(msg: &str) {
    if std::env::var("MT_TRACE").is_err() {
        return;
    }
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open("C:\\tmp\\localasr-decode.log")
    {
        let _ = writeln!(f, "{msg}");
    }
}

fn emit(app: &AppHandle, st: &JobState) {    let _ = app.emit(
        "myt://localasr",
        json!({
            "path": st.path,
            "running": st.running,
            "phase": st.phase,
            "pct": st.pct,
            "seconds": st.seconds,
            "total": st.total,
            "error": st.error,
            "doc": st.doc,
        }),
    );
}

fn set(app: &AppHandle, f: impl FnOnce(&mut JobState)) {
    let mut guard = state().lock().unwrap_or_else(|e| e.into_inner());
    f(&mut guard);
    let snapshot = guard.clone();
    drop(guard);
    emit(app, &snapshot);
}

/// 切换阶段时把上一阶段耗时记到对应字段；只统计粗粒度阶段，够定位瓶颈。
fn enter_phase(app: &AppHandle, phase: &str) {
    set(app, |s| {
        let now = std::time::Instant::now();
        if let Some(t) = s.phase_started {
            let ms = t.elapsed().as_millis() as u64;
            match s.phase.as_str() {
                "load" => s.load_ms += ms,
                "decode" => s.decode_ms += ms,
                "asr" => s.asr_ms += ms,
                "punct" => s.punct_ms += ms,
                "diarize" => s.diarize_ms += ms,
                _ => {}
            }
        }
        s.phase = phase.into();
        s.phase_started = Some(now);
    });
}

pub fn doc_path(audio: &str) -> PathBuf {
    PathBuf::from(format!("{audio}.transcript.json"))
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = PathBuf::from(format!("{}.tmp", path.to_string_lossy()));
    std::fs::write(&tmp, bytes).map_err(|e| format!("写临时文件失败：{e}"))?;
    // Windows 的 rename 不会覆盖已存在文件；先删旧稿再替换。
    if path.exists() {
        std::fs::remove_file(path).map_err(|e| format!("替换旧文件失败：{e}"))?;
    }
    std::fs::rename(&tmp, path).map_err(|e| format!("替换文件失败：{e}"))
}

fn checkpoint_path(app: &AppHandle, audio: &str, model_dir: &str) -> Option<PathBuf> {
    use std::hash::{Hash, Hasher};
    let root = app.path().app_data_dir().ok()?.join("asr-checkpoints");
    std::fs::create_dir_all(&root).ok()?;
    let mut h = std::collections::hash_map::DefaultHasher::new();
    audio.hash(&mut h);
    std::fs::metadata(audio).map(|m| m.len()).unwrap_or(0).hash(&mut h);
    Path::new(model_dir)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default()
        .hash(&mut h);
    Some(root.join(format!("{:016x}.json", h.finish())))
}

fn load_checkpoint(path: Option<&Path>, model: &str) -> Checkpoint {
    let Some(path) = path else {
        return Checkpoint::default();
    };
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Checkpoint::default();
    };
    let Ok(cp) = serde_json::from_str::<Checkpoint>(&raw) else {
        return Checkpoint::default();
    };
    if cp.model != model {
        return Checkpoint::default();
    }
    cp
}

fn save_checkpoint(path: Option<&Path>, cp: &Checkpoint) {
    let Some(path) = path else { return };
    if let Ok(bytes) = serde_json::to_vec(cp) {
        let _ = write_atomic(path, &bytes);
    }
}

fn cleanup_checkpoint(app: &AppHandle, audio: &str, model_dir: &str) {
    if let Some(path) = checkpoint_path(app, audio, model_dir) {
        let _ = std::fs::remove_file(path);
    }
}

fn model_id(model_dir: &str) -> String {
    Path::new(model_dir)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default()
}


pub fn start(
    app: AppHandle,
    audio_path: String,
    model_dir: String,
    diarize: bool,
    diarize_speakers: i32,
    force: bool,
) -> Result<(), String> {
    {
        let guard = state().lock().unwrap_or_else(|e| e.into_inner());
        if guard.running {
            return Err("已经有一个整集转写在跑".into());
        }
    }
    // 开跑前看电量/机身温度：低电没充电、或已经烤到 SEVERE，先别开整集。
    // force 只越过电量一道闸（用户确认「仍然继续」），过热一律不让开。
    if !force {
        let snap = crate::device_guard::snapshot(None);
        if let Some(reason) = crate::device_guard::start_block(&snap) {
            return Err(format!("已拦下：{reason}"));
        }
    }
    let p = PathBuf::from(&audio_path);
    if !p.is_file() {
        return Err(format!("找不到音频文件：{audio_path}"));
    }
    cancel_flag().store(false, Ordering::SeqCst);
    let model_name = model_id(&model_dir);
    let started = std::time::Instant::now();
    set(&app, |s| {
        *s = JobState {
            running: true,
            phase: "load".into(),
            pct: 0.0,
            seconds: 0.0,
            total: 0.0,
            error: None,
            doc: None,
            path: audio_path.clone(),
            engine: String::new(),
            model: model_name,
            provider: String::new(),
            threads: 0,
            chunks: 0,
            load_ms: 0,
            decode_ms: 0,
            asr_ms: 0,
            punct_ms: 0,
            diarize_ms: 0,
            total_ms: 0,
            started: Some(started),
            phase_started: Some(started),
        };
    });

    std::thread::spawn(move || {
        // 安卓熄屏后 CPU 会入睡，转写只能挂着等亮屏；跑整集时持一把唤醒锁。
        #[cfg(target_os = "android")]
        crate::wake_lock::acquire();
        // 唤醒锁只防 CPU 入睡，防不住系统按内存压力回收进程；再起一个前台服务把优先级拉高，
        // 顺便让通知栏能看到进度、能停。
        #[cfg(target_os = "android")]
        crate::android_bridge::start_service("整集转写准备中…");
        let offline = is_offline_model(&model_dir);
        let engine = if offline { "offline-whisper" } else { "streaming-zipformer" };
        set(&app, |s| s.engine = engine.into());
        let result = run(&app, &audio_path, &model_dir, diarize, diarize_speakers);
        match result {
            Ok((mut doc, secs)) => {
                doc["schema_version"] = json!(1);
                doc["engine"] = json!(if offline { "offline-whisper" } else { "streaming-zipformer" });
                if let Some(name) = Path::new(&model_dir).file_name() {
                    doc["model"] = json!(name.to_string_lossy());
                }
                let doc_path = doc_path(&audio_path);
                let write = serde_json::to_vec(&doc)
                    .map_err(|e| e.to_string())
                    .and_then(|bytes| write_atomic(&doc_path, &bytes));
                match write {
                    Ok(()) => {
                        cleanup_checkpoint(&app, &audio_path, &model_dir);
                        enter_phase(&app, "done");
                        set(&app, |s| {
                            s.running = false;
                            s.phase = "done".into();
                            s.pct = 100.0;
                            s.seconds = secs;
                            s.total_ms = s.started.map(|t| t.elapsed().as_millis() as u64).unwrap_or(0);
                            s.doc = Some(doc_path.to_string_lossy().to_string());
                        })
                    }
                    Err(e) => {
                        enter_phase(&app, "error");
                        set(&app, |s| {
                            s.running = false;
                            s.phase = "error".into();
                            s.error = Some(format!("写文字稿失败：{e}"));
                            s.total_ms = s.started.map(|t| t.elapsed().as_millis() as u64).unwrap_or(0);
                        })
                    }
                }
            }
            Err(e) => {
                enter_phase(&app, "error");
                set(&app, |s| {
                    s.running = false;
                    s.phase = "error".into();
                    s.error = Some(e);
                    s.total_ms = s.started.map(|t| t.elapsed().as_millis() as u64).unwrap_or(0);
                })
            }
        }
        #[cfg(target_os = "android")]
        crate::android_bridge::stop_service();
        #[cfg(target_os = "android")]
        crate::wake_lock::release();
    });
    Ok(())
}

/// 当前整集转写占着的模型 id；没在跑返回 None（删除模型前用来拦一下）。
pub fn running_model() -> Option<String> {
    let s = state().lock().unwrap_or_else(|e| e.into_inner());
    if s.running {
        Some(s.model.clone())
    } else {
        None
    }
}

pub fn status() -> Value {
    let s = state().lock().unwrap_or_else(|e| e.into_inner()).clone();
    json!({
        "path": s.path,
        "running": s.running,
        "phase": s.phase,
        "pct": s.pct,
        "seconds": s.seconds,
        "total": s.total,
        "error": s.error,
        "doc": s.doc,
        "engine": s.engine,
        "model": s.model,
        "provider": s.provider,
        "threads": s.threads,
        "chunks": s.chunks,
        "loadMs": s.load_ms,
        "decodeMs": s.decode_ms,
        "asrMs": s.asr_ms,
        "punctMs": s.punct_ms,
        "diarizeMs": s.diarize_ms,
        "totalMs": s.total_ms,
    })
}

pub fn stop() {
    cancel_flag().store(true, Ordering::SeqCst);
}

/// 导出定位用诊断 JSON：只含引擎/模型/阶段耗时/块数/进度，不含原文、音频路径或文档路径。
fn diagnostic_value(s: &JobState) -> Value {
    json!({
        "schema_version": 1,
        "app_version": env!("CARGO_PKG_VERSION"),
        "engine": s.engine,
        "model": s.model,
        "provider": s.provider,
        "threads": s.threads,
        "chunks": s.chunks,
        "phase": s.phase,
        "pct": s.pct,
        "processed_seconds": s.seconds,
        "audio_seconds": s.total,
        "load_ms": s.load_ms,
        "decode_ms": s.decode_ms,
        "asr_ms": s.asr_ms,
        "punct_ms": s.punct_ms,
        "diarize_ms": s.diarize_ms,
        "total_ms": s.total_ms,
        "failed": s.error.is_some(),
    })
}

pub fn diagnostic(app: &AppHandle) -> Result<String, String> {
    let s = state().lock().unwrap_or_else(|e| e.into_inner()).clone();
    let value = diagnostic_value(&s);
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("拿不到应用数据目录：{e}"))?
        .join("diagnostics");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建诊断目录失败：{e}"))?;
    let path = dir.join("local-asr.json");
    let bytes = serde_json::to_vec_pretty(&value).map_err(|e| e.to_string())?;
    write_atomic(&path, &bytes)?;
    Ok(path.to_string_lossy().to_string())
}

pub fn load(audio_path: &str) -> Result<String, String> {
    let p = doc_path(audio_path);
    std::fs::read_to_string(&p).map_err(|e| format!("读取文字稿失败：{e}"))
}

fn run(
    app: &AppHandle,
    audio_path: &str,
    model_dir: &str,
    diarize: bool,
    diarize_speakers: i32,
) -> Result<(Value, f64), String> {
    if is_offline_model(model_dir) {
        return run_offline(app, audio_path, model_dir, diarize, diarize_speakers);
    }
    enter_phase(app, "load");
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(if cfg!(target_os = "android") { 4 } else { 8 }) as i32;
    set(app, |s| {
        s.provider = "cpu".into();
        s.threads = threads as usize;
    });
    let asr = Asr::new(model_dir, threads)?;
    let mut format = open_format(audio_path)?;
    let track = format
        .default_track()
        .ok_or_else(|| "音频里没有可解码的音轨".to_string())?
        .clone();
    let track_id = track.id;
    let src_rate = track.codec_params.sample_rate.unwrap_or(0);
    let total_frames = track.codec_params.n_frames.unwrap_or(0);
    let total_secs = if total_frames > 0 && src_rate > 0 {
        total_frames as f64 / src_rate as f64
    } else {
        0.0
    };
    set(app, |s| s.total = total_secs);
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("解码器初始化失败：{e}"))?;

    let mut decoded_frames: u64 = 0;
    let mut packets: u64 = 0;
    let mut pending: Vec<f32> = Vec::new();
    let mut last_report = std::time::Instant::now();
    // 电量/温度也按 15 秒节流看一次：JNI 取一次够便宜，但没必要每个秒级回报都问。
    let mut last_guard = std::time::Instant::now();

    loop {
        if cancel_flag().load(Ordering::SeqCst) {
            return Err("已取消".into());
        }
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymError::IoError(e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                trace(&format!("eof packets={packets} frames={decoded_frames}"));
                break
            }
            Err(SymError::ResetRequired) => {
                trace(&format!("reset packets={packets} frames={decoded_frames}"));
                break
            }
            Err(e) => return Err(format!("读音频失败：{e}")),
        };
        packets += 1;
        if packet.track_id() != track_id {
            continue;
        }
        let buf = decoder
            .decode(&packet)
            .map_err(|e| format!("解码失败：{e}"))?;
        let spec = *buf.spec();
        let frames = buf.capacity() as u64;
        let mut sbuf = SampleBuffer::<f32>::new(frames, spec);
        sbuf.copy_interleaved_ref(buf);
        let samples = sbuf.samples();
        let channels = spec.channels.count().max(1);
        let mut mono = Vec::with_capacity((frames as usize).min(samples.len()));
        if channels == 1 {
            mono.extend_from_slice(samples);
        } else {
            mono.resize(frames as usize, 0.0);
            for i in 0..frames as usize {
                let base = i * channels;
                let mut sum = 0.0f32;
                for c in 0..channels {
                    sum += samples.get(base + c).copied().unwrap_or(0.0);
                }
                mono[i] = sum / channels as f32;
            }
        }
        let feed_rate = if src_rate > 0 { src_rate as i32 } else { spec.rate as i32 };
        pending.extend_from_slice(&mono);
        decoded_frames += frames;
        let chunk = (feed_rate.max(8000) as usize / 2).max(4000);
        if pending.len() >= chunk {
            asr.feed(&pending, feed_rate);
            pending.clear();
            asr.drain()?;
            if last_report.elapsed().as_secs() >= 1 {
                last_report = std::time::Instant::now();
                let pct = if total_frames > 0 {
                    (decoded_frames as f32 / total_frames as f32 * 100.0).min(99.0)
                } else {
                    30.0
                };
                let secs = if src_rate > 0 {
                    decoded_frames as f64 / src_rate as f64
                } else {
                    0.0
                };
                enter_phase(app, "asr");
                set(app, |s| {
                    s.pct = pct;
                    s.seconds = secs;
                });
                #[cfg(target_os = "android")]
                crate::android_bridge::progress(
                    secs,
                    if src_rate > 0 {
                        total_frames as f64 / src_rate as f64
                    } else {
                        0.0
                    },
                    pct,
                );
                if last_guard.elapsed().as_secs() >= 15 {
                    last_guard = std::time::Instant::now();
                    if let Some(reason) = crate::device_guard::runtime_stop(
                        &crate::device_guard::snapshot(None),
                    ) {
                        return Err(format!("已暂停：{reason}"));
                    }
                }
            }
        }
    }
    if !pending.is_empty() {
        asr.feed(&pending, if src_rate > 0 { src_rate as i32 } else { 16000 });
    }
    let raw = asr.drain()?;
    trace(&format!("done packets={packets} frames={decoded_frames}"));
    enter_phase(app, "punct");
    set(app, |s| s.pct = 99.0);
    if std::env::var("MT_TRACE").is_ok() {
        let _ = std::fs::write("C:\\tmp\\localasr-raw.json", raw.as_bytes());
    }
    let doc = build_doc(&raw, punct_model().as_ref())?;
    let secs = doc
        .get("audio_seconds")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    Ok((doc, secs))
}

fn run_offline(
    app: &AppHandle,
    audio_path: &str,
    model_dir: &str,
    diarize: bool,
    diarize_speakers: i32,
) -> Result<(Value, f64), String> {
    enter_phase(app, "load");
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(if cfg!(target_os = "android") { 4 } else { 8 }) as i32;
    set(app, |s| {
        s.provider = "cpu".into();
        s.threads = threads as usize;
    });
    let asr = OfflineAsr::new(model_dir, threads, "en")?;
    // Silero 在随包 sherpa-onnx v1.12.15 下 Detected 比输入滞后约 1s，
    // 直接把区间当作时间戳会整体偏移，先保留能量 VAD 作为稳定实现。
    let vad = vad_model_path(app);
    let diar = diarize_paths(app, diarize);
    let mut diar_samples: Vec<f32> = Vec::new();
    enter_phase(app, "decode");
    set(app, |s| s.pct = 0.0);
    let mid = model_id(model_dir);
    let cp_path = checkpoint_path(app, audio_path, model_dir);
    let mut cp = load_checkpoint(cp_path.as_deref(), &mid);
    cp.model = mid.clone();
    let resumed_chunks = cp.chunks;
    let resumed_end = cp.last_end;
    let mut tokens = std::mem::take(&mut cp.tokens);
    let mut timestamps = std::mem::take(&mut cp.timestamps);
    let mut prev_end = cp.last_end;
    let mut chunk_index = 0usize;

    let mut format = open_format(audio_path)?;
    let track = format
        .default_track()
        .ok_or_else(|| "音频里没有可解码的音轨".to_string())?
        .clone();
    let track_id = track.id;
    let src_rate = track.codec_params.sample_rate.unwrap_or(0);
    let total_frames = track.codec_params.n_frames.unwrap_or(0);
    let total_secs = if total_frames > 0 && src_rate > 0 {
        total_frames as f64 / src_rate as f64
    } else {
        0.0
    };
    set(app, |s| {
        s.total = total_secs;
        if resumed_end > 0.0 && total_secs > 0.0 {
            s.seconds = resumed_end;
            s.pct = ((resumed_end / total_secs * 100.0) as f32).min(99.0);
        }
    });
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("解码器初始化失败：{e}"))?;

    let mut decoded_frames: u64 = 0;
    let mut packets: u64 = 0;
    let mut buf: Vec<f32> = Vec::new();
    let mut buf_start = 0.0f64;
    let mut last_report = std::time::Instant::now();
    let mut last_guard = std::time::Instant::now();

    loop {
        if cancel_flag().load(Ordering::SeqCst) {
            cleanup_checkpoint(app, audio_path, model_dir);
            return Err("已取消".into());
        }
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(SymError::ResetRequired) => break,
            Err(e) => return Err(format!("读音频失败：{e}")),
        };
        packets += 1;
        if packet.track_id() != track_id {
            continue;
        }
        let frame_buf = decoder
            .decode(&packet)
            .map_err(|e| format!("解码失败：{e}"))?;
        let spec = *frame_buf.spec();
        let frames = frame_buf.capacity() as u64;
        let mut sbuf = SampleBuffer::<f32>::new(frames, spec);
        sbuf.copy_interleaved_ref(frame_buf);
        let samples = sbuf.samples();
        let channels = spec.channels.count().max(1);
        let mut mono = Vec::with_capacity((frames as usize).min(samples.len()));
        if channels == 1 {
            mono.extend_from_slice(samples);
        } else {
            mono.resize(frames as usize, 0.0);
            for i in 0..frames as usize {
                let base = i * channels;
                let mut sum = 0.0f32;
                for c in 0..channels {
                    sum += samples.get(base + c).copied().unwrap_or(0.0);
                }
                mono[i] = sum / channels as f32;
            }
        }
        let feed_rate = if src_rate > 0 { src_rate as i32 } else { spec.rate as i32 };
        if diar.is_some() {
            diar_samples.extend(crate::vad::to_16k(&mono, feed_rate));
        }
        let rate = feed_rate.max(8000) as usize;
        buf.extend_from_slice(&mono);
        decoded_frames += frames;

        while buf.len() >= (OFFLINE_CHUNK_SECS * rate as f64) as usize {
            let cut = pick_cut(&buf, rate);
            let abs_start = buf_start;
            let end = abs_start + cut as f64 / rate as f64;
            if cancel_flag().load(Ordering::SeqCst) {
                cleanup_checkpoint(app, audio_path, model_dir);
                return Err("已取消".into());
            }
            if chunk_index >= resumed_chunks {
                enter_phase(app, "asr");
                recognize_chunk(
                    &asr,
                    &buf[..cut],
                    feed_rate,
                    abs_start,
                    prev_end,
                    vad.as_deref(),
                    &mut tokens,
                    &mut timestamps,
                )?;
                enter_phase(app, "decode");
            }
            prev_end = end;
            chunk_index += 1;
            let keep = cut.saturating_sub((OFFLINE_OVERLAP_SECS * rate as f64) as usize);
            buf.drain(..keep);
            buf_start += keep as f64 / rate as f64;
            if chunk_index > resumed_chunks {
                cp.chunks = chunk_index;
                cp.last_end = prev_end;
                cp.tokens = tokens.clone();
                cp.timestamps = timestamps.clone();
                save_checkpoint(cp_path.as_deref(), &cp);
            }
        }

        if last_report.elapsed().as_secs() >= 1 {
            last_report = std::time::Instant::now();
            let pct = if total_frames > 0 {
                (decoded_frames as f32 / total_frames as f32 * 100.0).min(99.0)
            } else {
                30.0
            };
            let secs = if src_rate > 0 {
                decoded_frames as f64 / src_rate as f64
            } else {
                0.0
            };
            set(app, |s| {
                s.pct = pct;
                s.seconds = secs;
            });
            #[cfg(target_os = "android")]
            crate::android_bridge::progress(
                secs,
                if src_rate > 0 {
                    total_frames as f64 / src_rate as f64
                } else {
                    0.0
                },
                pct,
            );
            if last_guard.elapsed().as_secs() >= 15 {
                last_guard = std::time::Instant::now();
                if let Some(reason) =
                    crate::device_guard::runtime_stop(&crate::device_guard::snapshot(None))
                {
                    // 暂停不是取消：断点已经按块存好，别 cleanup，等用户充电/降温后续跑。
                    return Err(format!("已暂停：{reason}"));
                }
            }
        }
    }

    let rate = if src_rate > 0 { src_rate as usize } else { 16000 };
    if !buf.is_empty() {
        let secs = buf.len() as f64 / rate as f64;
        if chunk_index == 0 || secs >= 1.2 {
            if cancel_flag().load(Ordering::SeqCst) {
                cleanup_checkpoint(app, audio_path, model_dir);
                return Err("已取消".into());
            }
            enter_phase(app, "asr");
            let abs_start = buf_start;
            if chunk_index >= resumed_chunks {
                recognize_chunk(
                    &asr,
                    &buf,
                    rate as i32,
                    abs_start,
                    prev_end,
                    vad.as_deref(),
                    &mut tokens,
                    &mut timestamps,
                )?;
            }
            prev_end = abs_start + secs;
            chunk_index += 1;
            set(app, |s| s.chunks = chunk_index);
        }
    }
    if chunk_index > resumed_chunks {
        cp.chunks = chunk_index;
        cp.last_end = prev_end;
        cp.tokens = tokens.clone();
        cp.timestamps = timestamps.clone();
        save_checkpoint(cp_path.as_deref(), &cp);
    }

    trace(&format!(
        "offline done packets={packets} frames={decoded_frames} chunks={chunk_index} resumed={resumed_chunks}"
    ));
    if tokens.is_empty() {
        cleanup_checkpoint(app, audio_path, model_dir);
        return Err("这一集没有识别出可用文字".into());
    }
    let raw = json!({ "tokens": tokens, "timestamps": timestamps });
    enter_phase(app, "punct");
    set(app, |s| s.pct = 99.0);
    if std::env::var("MT_TRACE").is_ok() {
        let _ = std::fs::write("C:\\tmp\\localasr-offline-raw.json", raw.to_string().as_bytes());
    }
    let pm = if mid.to_ascii_lowercase().contains("whisper") {
        None
    } else {
        punct_model()
    };
    let mut doc = build_doc(&raw.to_string(), pm.as_ref())?;
    if let Some((seg_model, emb_model)) = diar {
        if !diar_samples.is_empty() {
            enter_phase(app, "diarize");
            set(app, |s| s.pct = 99.0);
            #[cfg(any(target_os = "windows", target_os = "android"))]
            let result = {
                let kmeans_mode = std::env::var("MYT_DIARIZE_KMEANS").ok();
                let use_kmeans = match kmeans_mode.as_deref() {
                    Some("0") => false,
                    Some("1") => true,
                    _ => diarize_speakers == 4,
                };
                if diarize_speakers >= 2 && use_kmeans {
                    match crate::diarize_gmm::diarize_kmeans(
                        &seg_model,
                        &emb_model,
                        &diar_samples,
                        16000,
                        diarize_speakers.clamp(2, 8) as usize,
                    ) {
                        Ok((spans, report)) => {
                            trace(&format!(
                                "diarize kmeans k={} embedded={}/{} segments={}",
                                report.k, report.embedded_segments, report.total_segments, spans.len()
                            ));
                            Ok(spans)
                        }
                        Err(e) => {
                            trace(&format!("diarize kmeans failed: {e}; fallback"));
                            crate::diarize::diarize(
                                &seg_model,
                                &emb_model,
                                &diar_samples,
                                16000,
                                diarize_speakers,
                            )
                        }
                    }
                } else if diarize_speakers == 0
                    && std::env::var("MYT_DIARIZE_GMM_BIC").as_deref() == Ok("1")
                {
                    crate::diarize_gmm::diarize_gmm_bic(&seg_model, &emb_model, &diar_samples, 16000)
                        .map(|(spans, report)| {
                            trace(&format!(
                                "diarize gmm-bic k={} windows={} segments={}",
                                report.chosen_k, report.embedded_windows, spans.len()
                            ));
                            spans
                        })
                } else {
                    crate::diarize::diarize(&seg_model, &emb_model, &diar_samples, 16000, diarize_speakers)
                }
            };
            #[cfg(not(any(target_os = "windows", target_os = "android")))]
            let result = crate::diarize::diarize(
                &seg_model,
                &emb_model,
                &diar_samples,
                16000,
                diarize_speakers,
            );
            match result {
                Ok(spans) => {
                    trace(&format!("diarize segments={}", spans.len()));
                    apply_speakers(&mut doc, &spans);
                }
                Err(e) => trace(&format!("diarize failed: {e}")),
            }
        }
    }
    let secs = doc
        .get("audio_seconds")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    Ok((doc, secs))
}

fn recognize_chunk(
    asr: &OfflineAsr,
    samples: &[f32],
    sample_rate: i32,
    abs_start: f64,
    skip_before: f64,
    vad_model: Option<&str>,
    tokens: &mut Vec<String>,
    timestamps: &mut Vec<f64>,
) -> Result<(), String> {
    let raw = asr.recognize(samples, sample_rate)?;
    let v: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
    let toks = v.get("tokens").and_then(Value::as_array);
    let Some(toks) = toks else {
        return Ok(());
    };
    if toks.is_empty() {
        return Ok(());
    }
    let raw_times = v.get("timestamps").and_then(Value::as_array);
    let timed = raw_times
        .map(|times| times.len() == toks.len())
        .unwrap_or(false);
    let times: Vec<f64> = if timed {
        raw_times
            .unwrap()
            .iter()
            .map(|x| x.as_f64().unwrap_or(0.0))
            .collect()
    } else {
        /* sherpa 的 Whisper 离线结果目前只有 tokens/text，没有 token 级时间。
           先用 50 ms 能量 VAD 找出这段音频里的说话区，再把 token 只摊到说话区里，
           避免把整块时长平均铺到首尾静音上；同一段音频重复跑结果稳定。 */
        fallback_token_times(toks, samples, sample_rate.max(1) as usize, vad_model)
    };
    let n = toks.len().min(times.len());
    for i in 0..n {
        let Some(text) = toks[i].as_str() else { continue };
        if text.is_empty() || text.starts_with("<|") {
            continue;
        }
        let abs = abs_start + times[i];
        if abs + 0.05 < skip_before {
            continue;
        }
        tokens.push(text.to_string());
        timestamps.push(abs);
    }
    Ok(())
}

/// 50 ms 能量 VAD：返回这段音频里的说话区（秒，相对块起点）。
/// 只用于给没有 token 时间的 Whisper 结果兜底，不做切块决策。
fn speech_regions(samples: &[f32], rate: usize) -> Vec<(f64, f64)> {
    let frame = ((0.05 * rate as f64) as usize).max(1);
    if samples.len() < frame {
        return Vec::new();
    }
    let mut rms = Vec::new();
    let mut i = 0usize;
    while i + frame <= samples.len() {
        let mut sum = 0.0f64;
        for s in &samples[i..i + frame] {
            sum += (*s as f64) * (*s as f64);
        }
        rms.push((sum / frame as f64).sqrt() as f32);
        i += frame;
    }
    if rms.is_empty() {
        return Vec::new();
    }
    let mean = rms.iter().map(|x| *x as f64).sum::<f64>() / rms.len() as f64;
    let threshold = (mean * 0.5).max(0.0025) as f32;

    let mut runs: Vec<(usize, usize)> = Vec::new();
    let mut open: Option<usize> = None;
    for (idx, value) in rms.iter().enumerate() {
        if *value >= threshold {
            open.get_or_insert(idx);
        } else if let Some(start) = open.take() {
            runs.push((start, idx));
        }
    }
    if let Some(start) = open {
        runs.push((start, rms.len()));
    }

    // 合并小于 0.2 秒的空隙，丢掉小于 0.15 秒的碎片。
    let min_gap = (0.20f64 / 0.05).round() as usize;
    let min_speech = (0.15f64 / 0.05).round() as usize;
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (start, end) in runs {
        if end <= start {
            continue;
        }
        if let Some(last) = merged.last_mut() {
            if start.saturating_sub(last.1) <= min_gap {
                last.1 = end;
                continue;
            }
        }
        merged.push((start, end));
    }
    merged
        .into_iter()
        .filter(|(start, end)| end - start >= min_speech)
        .map(|(start, end)| {
            let s = (start as f64 * 0.05 - 0.05).max(0.0);
            let e = (end as f64 * 0.05 + 0.05).min(samples.len() as f64 / rate as f64);
            (s, e)
        })
        .collect()
}

/// 把 token 按字符权重摊到说话区，跳过静音；没有可靠说话区时退回整块均摊。
fn fallback_token_times(
    toks: &[Value],
    samples: &[f32],
    rate: usize,
    vad_model: Option<&str>,
) -> Vec<f64> {
    let dur = samples.len() as f64 / rate.max(1) as f64;
    let weights: Vec<f64> = toks
        .iter()
        .map(|t| {
            let text = t.as_str().unwrap_or("");
            (text.trim().chars().count() as f64).max(0.5)
        })
        .collect();
    let total: f64 = weights.iter().sum::<f64>().max(0.5);
    let regions = vad_model
        .map(|p| crate::vad::regions(p, samples, rate as i32))
        .filter(|r| !r.is_empty())
        .unwrap_or_else(|| speech_regions(samples, rate));
    let speech_total: f64 = regions.iter().map(|(s, e)| (e - s).max(0.0)).sum();
    if speech_total < 0.25 {
        let mut acc = 0.0f64;
        return weights
            .iter()
            .map(|w| {
                let at = dur * acc / total;
                acc += *w;
                at
            })
            .collect();
    }

    let map_pos = |pos: f64| -> f64 {
        let mut left = pos.max(0.0);
        for (s, e) in &regions {
            let len = (e - s).max(0.0);
            if left <= len {
                return s + left;
            }
            left -= len;
        }
        regions.last().map(|(_, e)| *e).unwrap_or(dur)
    };

    let mut acc = 0.0f64;
    weights
        .iter()
        .map(|w| {
            let at = map_pos(speech_total * acc / total);
            acc += *w;
            at
        })
        .collect()
}

/// 在 24～30 秒之间找最安静的一帧，尽量不切在词中间；没有停顿就在 30 秒硬切。
fn pick_cut(samples: &[f32], rate: usize) -> usize {
    let max = (OFFLINE_CHUNK_SECS * rate as f64) as usize;
    let min = (24.0 * rate as f64) as usize;
    let frame = (0.05 * rate as f64).max(1.0) as usize;
    let end = samples.len().min(max);
    let start = min.min(end.saturating_sub(frame));
    let mut best = end;
    let mut best_rms = f32::MAX;
    let mut i = start;
    while i + frame <= end {
        let mut sum = 0.0f64;
        for s in &samples[i..i + frame] {
            sum += (*s as f64) * (*s as f64);
        }
        let rms = (sum / frame as f64).sqrt() as f32;
        if rms < best_rms {
            best_rms = rms;
            best = i + frame / 2;
        }
        i += frame;
    }
    best
}

fn open_format(path: &str) -> Result<Box<dyn symphonia::core::formats::FormatReader>, String> {
    let file = File::open(Path::new(path)).map_err(|e| format!("打开音频失败：{e}"))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = Path::new(path).extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map(|p| p.format)
        .map_err(|e| format!("无法识别这个音频格式：{e}"))
}

#[derive(Clone)]
struct Word {
    text: String,
    start: f64,
    end: f64,
}

/* 标点模型和 ASR 模型分开装：有 punct-en 就用它补逗号/句号，没有就退回
   停顿切句。模型只负责插标点，不改词，所以能把标点原样贴回词级时间轴。 */
fn punct_model() -> Option<Punct> {
    let dir = if let Ok(dir) = std::env::var("MYT_PUNCT") {
        PathBuf::from(dir)
    } else {
        crate::models::models_root()
            .ok()?
            .join("punct-en")
            .join("sherpa-onnx-online-punct-en-2024-08-06")
    };
    if !dir.is_dir() {
        return None;
    }
    Punct::new(&dir.to_string_lossy())
}

/// Silero VAD 随包放在 exe 旁边 / Tauri resource；找不到时调用方回退能量 VAD。
#[allow(dead_code)]
fn vad_model_path(app: &AppHandle) -> Option<String> {
    if let Ok(p) = std::env::var("MYT_SILERO_VAD") {
        if Path::new(&p).is_file() {
            return Some(p);
        }
    }
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()));
    if let Some(dir) = exe_dir {
        let p = dir.join("silero_vad.onnx");
        if p.is_file() {
            return Some(p.to_string_lossy().to_string());
        }
    }
    for rel in ["silero_vad.onnx", "vendor/sherpa/silero_vad.onnx"] {
        if let Ok(p) = app.path().resolve(rel, tauri::path::BaseDirectory::Resource) {
            if p.is_file() {
                return Some(p.to_string_lossy().to_string());
            }
        }
    }
    None
}

#[cfg(any(target_os = "windows", target_os = "android"))]
fn diarize_paths(app: &AppHandle, enabled: bool) -> Option<(String, String)> {
    if enabled {
        crate::diarization::paths(app)
    } else {
        None
    }
}

#[cfg(not(any(target_os = "windows", target_os = "android")))]
fn diarize_paths(_app: &AppHandle, _enabled: bool) -> Option<(String, String)> {
    None
}

/// 分人默认不开启；设置 `MYT_DIARIZE=1` 且能定位两个模型时才跑。
/// 模型路径优先环境变量，其次 exe 同目录。分人模型体积大，暂不随包。
#[allow(dead_code)]
/// 给句级 segment 按最大重叠分配说话人；时间单位是毫秒。
#[allow(dead_code)]
fn apply_speakers(doc: &mut Value, spans: &[crate::diarize::SpeakerSpan]) {
    if spans.is_empty() {
        return;
    }
    let Some(segments) = doc.get_mut("segments").and_then(Value::as_array_mut) else {
        return;
    };
    for seg in segments {
        let start = seg.get("start").and_then(Value::as_f64).unwrap_or(0.0) / 1000.0;
        let end = seg.get("end").and_then(Value::as_f64).unwrap_or(0.0) / 1000.0;
        let mut best = None;
        let mut best_overlap = 0.0f64;
        for sp in spans {
            let overlap = end.min(sp.end) - start.max(sp.start);
            if overlap > best_overlap {
                best_overlap = overlap;
                best = Some(sp.speaker);
            }
        }
        if let Some(sp) = best {
            if best_overlap > 0.0 {
                seg["speaker"] = json!(format!("S{}", sp + 1));
            }
        }
    }
}

fn punct_rank(ch: char) -> u8 {
    match ch {
        ',' => 1,
        ';' => 2,
        ':' => 3,
        '.' => 4,
        '!' => 5,
        '?' => 6,
        _ => 0,
    }
}

fn normalize_punct_text(text: &str) -> String {
    let mut out = String::new();
    let mut pending_space = false;
    for ch in text.replace(['\u{2018}', '\u{2019}'], "'").chars() {
        if ch.is_whitespace() {
            pending_space = !out.is_empty();
            continue;
        }
        if matches!(ch, ',' | '.' | '!' | '?' | ';' | ':') {
            while out.ends_with(' ') {
                out.pop();
            }
            if let Some(last) = out.chars().last().filter(|c| punct_rank(*c) > 0) {
                if punct_rank(ch) >= punct_rank(last) {
                    out.pop();
                    out.push(ch);
                }
            } else {
                out.push(ch);
            }
            pending_space = false;
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(ch);
    }
    out.trim().to_string()
}


fn upper_first_alpha(text: &str) -> String {
    let mut out = text.to_string();
    if let Some((at, ch)) = text.char_indices().find(|(_, c)| c.is_ascii_alphabetic()) {
        out.replace_range(at..at + 1, &ch.to_ascii_uppercase().to_string());
    }
    out
}

fn ends_sentence(text: &str) -> bool {
    text.trim_end_matches(['"', '\'', ')', '”'])
        .ends_with(['.', '!', '?'])
}

fn fix_word_case(text: &str) -> String {
    let letters: Vec<char> = text.chars().filter(|c| c.is_ascii_alphabetic()).collect();
    let mut out = if letters.len() > 1 && letters.iter().all(|c| c.is_ascii_uppercase()) {
        text.to_lowercase()
    } else {
        text.to_string()
    };
    let bare = out.trim_matches(['"', '\'', '(', '[']).to_string();
    if bare == "i" || bare.starts_with("i'") {
        if let Some(at) = out.find('i') {
            out.replace_range(at..at + 1, "I");
        }
    }
    out
}

fn base_word(text: &str) -> String {
    text.trim_end_matches([',', '.', '!', '?', ';', ':', '"', '\''])
        .to_ascii_lowercase()
}

fn strip_tail(text: &mut String, marks: &[char]) {
    while marks.iter().any(|mark| text.ends_with(*mark)) {
        text.pop();
    }
}

fn is_stop_end(word: &str) -> bool {
    matches!(
        word,
        "a" | "an" | "the" | "and" | "or" | "but" | "to" | "of" | "in" | "on" | "at"
            | "for" | "with" | "from" | "by" | "as" | "that" | "which" | "who" | "whether"
            | "if" | "because" | "like" | "than" | "is" | "are" | "was" | "were" | "be"
            | "been" | "being" | "will" | "would" | "can" | "could" | "should" | "might"
            | "must" | "have" | "has" | "had" | "do" | "does" | "did" | "not"
    )
}

fn is_connector_start(word: &str) -> bool {
    matches!(
        word,
        "and" | "or" | "but" | "to" | "of" | "in" | "on" | "at" | "for" | "with" | "from"
            | "by" | "as" | "that" | "which" | "who" | "whether" | "if" | "because" | "than"
    )
}

fn is_transitive_verb(word: &str) -> bool {
    matches!(
        word,
        "fund" | "make" | "get" | "put" | "take" | "give" | "have" | "do" | "see"
            | "know" | "think" | "want" | "need" | "try" | "use" | "find" | "keep"
            | "let" | "bring" | "buy" | "build" | "call" | "change" | "leave" | "move"
            | "play" | "run" | "say" | "show" | "start" | "work"
    )
}

fn is_article(word: &str) -> bool {
    matches!(word, "a" | "an" | "the")
}

/* 标点模型偶尔在冠词、介词后硬断句，会得到「fund. A big trip」这种碎片。
   这里只做低风险修补：虚词后不落句号，后一个词是连接词时也不落句号。 */
fn repair_punctuation(tokens: &mut [String]) {
    for i in 0..tokens.len() {
        let base = base_word(&tokens[i]);
        if ends_sentence(&tokens[i]) && is_stop_end(&base) {
            strip_tail(&mut tokens[i], &['.', '!', '?']);
            tokens[i].push(',');
        } else if i + 1 < tokens.len() && ends_sentence(&tokens[i]) {
            let next = base_word(&tokens[i + 1]);
            if is_connector_start(&next) || (is_article(&next) && is_transitive_verb(&base)) {
                strip_tail(&mut tokens[i], &['.', '!', '?']);
                tokens[i].push(',');
            }
        }
        if is_article(&base) {
            strip_tail(&mut tokens[i], &[',', ';', ':']);
        }
    }
}

fn lower_first_alpha(text: &str) -> String {
    let mut out = text.to_string();
    if let Some((at, ch)) = text.char_indices().find(|(_, c)| c.is_ascii_alphabetic()) {
        out.replace_range(at..at + 1, &ch.to_ascii_lowercase().to_string());
    }
    out
}

fn polish_tokens(tokens: &mut [String]) {
    let mut capitalize = true;
    for token in tokens.iter_mut() {
        if token.is_empty() {
            continue;
        }
        *token = fix_word_case(token);
        *token = if capitalize { upper_first_alpha(token) } else { lower_first_alpha(token) };
        *token = fix_word_case(token);
        capitalize = ends_sentence(token);
    }
}

fn build_doc(raw: &str, punct: Option<&Punct>) -> Result<Value, String> {
    let v: Value = serde_json::from_str(raw).map_err(|e| format!("识别结果解析失败：{e}"))?;
    let tokens = v
        .get("tokens")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let times = v
        .get("timestamps")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut words: Vec<Word> = Vec::new();
    let mut pending_boundary = false;
    for (i, tok) in tokens.iter().enumerate() {
        let piece = tok.as_str().unwrap_or("");
        let ts = times.get(i).and_then(Value::as_f64).unwrap_or(0.0);
        let next_ts = times
            .get(i + 1)
            .and_then(Value::as_f64)
            .unwrap_or(ts + 0.08);
        let boundary = piece.starts_with('▁') || piece.starts_with(' ') || piece.starts_with('|') || piece.starts_with('Ġ');
        let text = piece.trim_start_matches(['▁', ' ', '|', 'Ġ']).to_string();
        if text.is_empty() {
            if boundary {
                pending_boundary = true;
            }
            continue;
        }
        if text.chars().all(|c| matches!(c, '-' | '–' | '—')) {
            continue;
        }
        let new_word = boundary || pending_boundary || words.is_empty();
        pending_boundary = false;
        if new_word {
            words.push(Word {
                text,
                start: ts,
                end: next_ts.max(ts + 0.02),
            });
        } else if let Some(last) = words.last_mut() {
            last.text.push_str(&text);
            last.end = next_ts.max(last.end);
        }
    }
    if words.is_empty() {
        return Err("这一集没有识别出可用文字".into());
    }
    for w in &mut words {
        w.text = normalize_punct_text(&fix_word_case(&w.text));
    }

    /* 先按自然停顿切成 10 秒内的粗块，再交给标点模型补 , . ? !；
       最后按句末标点重新断句。这样一段不会再从 0.3 秒横跨到 12.5 秒。 */
    let mut chunks: Vec<(usize, usize)> = Vec::new();
    let mut start_idx = 0usize;
    for i in 1..=words.len() {
        let cut = i == words.len()
            || words[i].start - words[i - 1].end > 0.85
            || words[i].start - words[start_idx].start > 10.0
            || i - start_idx >= 30;
        if cut {
            chunks.push((start_idx, i));
            start_idx = i;
        }
    }

    let mut marked: Vec<(String, usize)> = Vec::new();
    for (from, to) in chunks {
        let chunk = &words[from..to];
        let raw_text = chunk.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ");
        let mut tokens: Vec<String> = chunk.iter().map(|w| w.text.clone()).collect();
        if let Some(p) = punct {
            let marked_text = normalize_punct_text(&p.add(&raw_text));
            let parts: Vec<String> = marked_text.split_whitespace().map(str::to_string).collect();
            if parts.len() == tokens.len() {
                tokens = parts;
            }
        }
        for token in tokens.iter_mut() {
            *token = fix_word_case(token);
        }
        for (k, token) in tokens.into_iter().enumerate() {
            marked.push((token, from + k));
        }
    }

    let mut tokens: Vec<String> = marked.iter().map(|(t, _)| t.clone()).collect();
    repair_punctuation(&mut tokens);

    let mut segments: Vec<Value> = Vec::new();
    let mut seg_start = 0usize;
    for j in 1..=tokens.len() {
        let cur_word = &words[marked[j - 1].1];
        let span = cur_word.end - words[marked[seg_start].1].start;
        let count = j - seg_start;
        let sentence_end = ends_sentence(&tokens[j - 1]);
        let clause_end = tokens[j - 1].ends_with([',', ';', ':']);
        let gap = if j < tokens.len() {
            words[marked[j].1].start - cur_word.end
        } else {
            0.0
        };
        let hard = span > 11.0 || count >= 38;
        let cut = j == tokens.len()
            || sentence_end
            || (gap > 0.85 && !clause_end)
            || (clause_end && (span > 7.0 || count >= 24))
            || hard;
        if !cut {
            continue;
        }
        if hard && !sentence_end && j < tokens.len() {
            let look = (j + 3).min(tokens.len());
            if tokens[j..look].iter().any(|t| ends_sentence(t)) {
                continue;
            }
            if tokens.len() - j <= 2 {
                continue;
            }
        }
        let mut piece = tokens[seg_start..j].to_vec();
        if !ends_sentence(piece.last().map(String::as_str).unwrap_or("")) {
            if piece.len() == 1 && piece[0].is_empty() {
                continue;
            }
            if let Some(last) = piece.last_mut() {
                if sentence_end || j == tokens.len() || gap > 0.85 {
                    last.push('.');
                } else if !last.trim_end_matches(['"', '\'']).ends_with([',', ';', ':']) {
                    last.push('…');
                }
            }
        }
        polish_tokens(&mut piece);
        let start = words[marked[seg_start].1].start;
        let end = cur_word.end;
        let text = piece.join(" ");
        let ws: Vec<Value> = piece
            .iter()
            .enumerate()
            .map(|(k, token)| {
                let w = &words[marked[seg_start + k].1];
                json!([
                    token,
                    (w.start * 1000.0).round() as i64,
                    ((w.end - w.start).max(0.02) * 1000.0).round() as i64
                ])
            })
            .collect();
        segments.push(json!({
            "start": (start * 1000.0).round() as i64,
            "end": (end * 1000.0).round() as i64,
            "text": text,
            "words": ws,
        }));
        seg_start = j;
    }

    let audio_seconds = words.last().map(|w| w.end).unwrap_or(0.0);
    Ok(json!({
        "audio_seconds": audio_seconds,
        "complete": true,
        "native": true,
        "source": "local-asr",
        "segments": segments,
    }))
}


fn offline_clip_raw(asr: &OfflineAsr, samples: &[f32], rate: i32) -> Result<String, String> {
    if samples.is_empty() {
        return Ok("{}".into());
    }
    let rate = rate.max(8000) as usize;
    let chunk = (OFFLINE_CHUNK_SECS * rate as f64) as usize;
    let overlap = (OFFLINE_OVERLAP_SECS * rate as f64) as usize;
    let mut begin = 0usize;
    let mut prev_end = 0.0f64;
    let mut tokens = Vec::new();
    let mut timestamps = Vec::new();
    while begin < samples.len() {
        let max_end = (begin + chunk).min(samples.len());
        let end = if max_end < samples.len() {
            begin + pick_cut(&samples[begin..max_end], rate)
        } else {
            max_end
        };
        if end <= begin {
            break;
        }
        recognize_chunk(
            asr,
            &samples[begin..end],
            rate as i32,
            begin as f64 / rate as f64,
            prev_end,
            None,
            &mut tokens,
            &mut timestamps,
        )?;
        prev_end = end as f64 / rate as f64;
        let next = end.saturating_sub(overlap);
        begin = if next <= begin { end } else { next };
    }
    Ok(json!({ "tokens": tokens, "timestamps": timestamps }).to_string())
}

pub fn transcribe_clip(
    audio_path: &str,
    start_s: f64,
    end_s: f64,
    model_dir: &str,
) -> Result<Value, String> {
    if !start_s.is_finite() || !end_s.is_finite() || end_s <= start_s {
        return Err("时间范围不合法".into());
    }
    if end_s - start_s > 90.0 {
        return Err("一次最多精听 90 秒".into());
    }
    let p = PathBuf::from(audio_path);
    if !p.is_file() {
        return Err(format!("找不到音频文件：{audio_path}"));
    }
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .min(4) as i32;
    let offline = is_offline_model(model_dir);
    let stream_asr = if offline {
        None
    } else {
        Some(Asr::new(model_dir, threads)?)
    };

    let mut format = open_format(audio_path)?;
    let track = format
        .default_track()
        .ok_or_else(|| "音频里没有可解码的音轨".to_string())?
        .clone();
    let track_id = track.id;
    let rate = track.codec_params.sample_rate.unwrap_or(16000).max(8000) as u64;
    let start_frame = (start_s * rate as f64).round() as u64;
    let end_frame = (end_s * rate as f64).round() as u64;

    let roof = (start_s - 0.6).max(0.0);
    let _ = format.seek(
        symphonia::core::formats::SeekMode::Accurate,
        symphonia::core::formats::SeekTo::Time {
            time: symphonia::core::units::Time::new(
                roof.floor() as u64,
                (roof - roof.floor()) as f64,
            ),
            track_id: Some(track_id),
        },
    );

    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("解码器初始化失败：{e}"))?;
    let time_base = track.codec_params.time_base;
    let mut pending: Vec<f32> = Vec::new();

    loop {
        let packet = match format.next_packet() {
            Ok(v) => v,
            Err(SymError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(SymError::ResetRequired) => break,
            Err(e) => return Err(format!("读音频失败：{e}")),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let frame_at = time_base
            .map(|tb| {
                let t = tb.calc_time(packet.ts());
                t.seconds as f64 + t.frac
            })
            .map(|secs| (secs * rate as f64).round() as u64)
            .unwrap_or(packet.ts());
        let buf = decoder
            .decode(&packet)
            .map_err(|e| format!("解码失败：{e}"))?;
        let frames = buf.frames() as u64;
        if frame_at + frames <= start_frame {
            continue;
        }
        if frame_at >= end_frame {
            break;
        }
        let spec = *buf.spec();
        let channels = spec.channels.count().max(1);
        let mut sbuf = SampleBuffer::<f32>::new(frames, spec);
        sbuf.copy_interleaved_ref(buf);
        let samples = sbuf.samples();
        let from = start_frame.saturating_sub(frame_at) as usize;
        let to = (end_frame - frame_at).min(frames) as usize;
        if from >= to {
            continue;
        }
        if channels == 1 {
            pending.extend_from_slice(&samples[from..to]);
        } else {
            for i in from..to {
                let base = i * channels;
                let mut sum = 0.0f32;
                for c in 0..channels {
                    sum += samples.get(base + c).copied().unwrap_or(0.0);
                }
                pending.push(sum / channels as f32);
            }
        }
        let chunk = (rate as usize / 2).max(4000);
        if pending.len() >= chunk {
            if let Some(asr) = &stream_asr {
                asr.feed(&pending, rate as i32);
                pending.clear();
                asr.drain()?;
            }
        }
    }
    if let Some(asr) = &stream_asr {
        if !pending.is_empty() {
            asr.feed(&pending, rate as i32);
        }
    }
    let raw = if offline {
        let asr = OfflineAsr::new(model_dir, threads, "en")?;
        offline_clip_raw(&asr, &pending, rate as i32)?
    } else {
        stream_asr
            .as_ref()
            .ok_or_else(|| "流式识别器未初始化".to_string())?
            .drain()?
    };
    if std::env::var("MT_TRACE").is_ok() {
        let _ = std::fs::write("C:\\tmp\\localasr-clip-raw.json", raw.as_bytes());
    }
    let mut doc = build_doc(&raw, None)?;
    let offset_ms = (start_s * 1000.0).round() as i64;
    if let Some(segs) = doc.get_mut("segments").and_then(Value::as_array_mut) {
        for seg in segs.iter_mut() {
            for key in ["start", "end"] {
                if let Some(v) = seg.get(key).and_then(|x| x.as_i64()) {
                    seg[key] = json!(v + offset_ms);
                }
            }
            if let Some(words) = seg.get_mut("words").and_then(Value::as_array_mut) {
                for w in words.iter_mut() {
                    if let Some(v) = w.get(1).and_then(|x| x.as_i64()) {
                        w[1] = json!(v + offset_ms);
                    }
                }
            }
        }
    }
    if let Some(name) = Path::new(model_dir).file_name() {
        doc["model"] = json!(name.to_string_lossy());
    }
    doc["clip"] = json!({ "start_ms": offset_ms, "end_ms": (end_s * 1000.0).round() as i64 });
    doc["schema_version"] = json!(1);
    doc["engine"] = json!(if offline { "offline-whisper" } else { "streaming-zipformer" });
    Ok(doc)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn polish_keeps_sentence_case_but_not_mid_sentence_caps() {
        let mut tokens = vec![
            "UD,".to_string(),
            "HOW".to_string(),
            "OTHER".to_string(),
            "PEOPLE".to_string(),
            "MANAGE".to_string(),
            "THEIR".to_string(),
            "MONEY.".to_string(),
            "A".to_string(),
            "NEW".to_string(),
            "CAR.".to_string(),
        ];
        polish_tokens(&mut tokens);
        assert_eq!(tokens[0], "Ud,");
        assert_eq!(tokens[1], "how");
        assert_eq!(tokens[6], "money.");
        assert_eq!(tokens[7], "A");
        assert_eq!(tokens[8], "new");
        assert_eq!(tokens[9], "car.");
    }

    #[test]
    fn repair_demotes_period_after_transitive_verb_before_article() {
        let mut tokens = vec![
            "TRYING".to_string(),
            "TO".to_string(),
            "FUND.".to_string(),
            "A".to_string(),
            "BIG".to_string(),
            "TRIP.".to_string(),
        ];
        repair_punctuation(&mut tokens);
        polish_tokens(&mut tokens);
        assert_eq!(tokens[2], "fund,");
        assert_eq!(tokens[3], "a");
        assert_eq!(tokens[5], "trip.");
    }

    #[test]
    fn normalize_collapses_duplicate_punctuation() {
        assert_eq!(normalize_punct_text("Hey sean,, my name's jason."), "Hey sean, my name's jason.");
        assert_eq!(normalize_punct_text("Almonds,."), "Almonds.");
        assert_eq!(normalize_punct_text("You want to know what??"), "You want to know what?");
        assert_eq!(normalize_punct_text("today., hey listen,."), "today. hey listen.");
    }

    #[test]
    fn build_doc_without_punct_dedupes_whisper_tokens() {
        let raw = r#"{"tokens":["▁Hey","▁sean,,","▁my","▁name's","▁jason.","▁Almonds,."],"timestamps":[0.0,0.2,0.4,0.6,0.8,1.2]}"#;
        let doc = build_doc(raw, None).expect("doc");
        let segs = doc["segments"].as_array().expect("segments");
        assert_eq!(segs[0]["text"].as_str().unwrap(), "Hey sean, my name's jason.");
        assert_eq!(segs[1]["text"].as_str().unwrap(), "Almonds.");
    }

    #[test]
    fn build_doc_without_punct_still_splits_and_cases() {
        let raw = r#"{"tokens":["▁IT","▁IS","▁OK."],"timestamps":[0.0,0.2,0.4]}"#;
        let doc = build_doc(raw, None).expect("doc");
        let segs = doc["segments"].as_array().expect("segments");
        let text = segs[0]["text"].as_str().expect("text");
        assert_eq!(text, "It is ok.");
    }

    #[test]
    fn build_doc_understands_whisper_byte_bpe_space() {
        let raw = r#"{"tokens":["ĠHello","Ġworld","."],"timestamps":[0.0,0.3,0.6]}"#;
        let doc = build_doc(raw, None).expect("doc");
        let words = doc["segments"][0]["words"].as_array().expect("words");
        assert_eq!(words.len(), 2);
        assert_eq!(words[0][0].as_str().unwrap(), "Hello");
        assert_eq!(words[1][0].as_str().unwrap(), "world.");
    }

    #[test]
    fn pick_cut_prefers_a_quiet_gap_before_the_hard_limit() {
        let rate = 16000usize;
        let mut samples = vec![0.4f32; 30 * rate];
        for i in (24 * rate)..(24 * rate + rate / 2) {
            samples[i] = 0.001;
        }
        let cut = pick_cut(&samples, rate);
        assert!(cut >= 24 * rate);
        assert!(cut <= 30 * rate);
        assert!(cut < 29 * rate, "quiet gap should win, got {cut}");
    }

    #[test]
    fn apply_speakers_uses_the_largest_overlap() {
        let mut doc = json!({
            "segments": [
                {"start": 0, "end": 1200, "text": "a"},
                {"start": 1200, "end": 2600, "text": "b"},
                {"start": 2600, "end": 3000, "text": "c"},
            ]
        });
        let spans = vec![
            crate::diarize::SpeakerSpan { start: 0.0, end: 1.4, speaker: 0, confidence: 1.0 },
            crate::diarize::SpeakerSpan { start: 1.4, end: 3.2, speaker: 1, confidence: 1.0 },
        ];
        apply_speakers(&mut doc, &spans);
        assert_eq!(doc["segments"][0]["speaker"], "S1");
        assert_eq!(doc["segments"][1]["speaker"], "S2");
        assert_eq!(doc["segments"][2]["speaker"], "S2");
    }

    #[test]
    fn write_atomic_replaces_existing_file() {
        let dir = std::env::temp_dir().join(format!("myt-write-atomic-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("doc.json");
        std::fs::write(&path, b"old").unwrap();
        write_atomic(&path, b"new").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn checkpoint_ignores_a_different_model() {
        let dir = std::env::temp_dir().join(format!("myt-checkpoint-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("cp.json");
        let mut cp = Checkpoint::default();
        cp.model = "whisper-base-en".into();
        cp.chunks = 3;
        save_checkpoint(Some(&path), &cp);
        let same = load_checkpoint(Some(&path), "whisper-base-en");
        assert_eq!(same.chunks, 3);
        let other = load_checkpoint(Some(&path), "whisper-small-en");
        assert_eq!(other.chunks, 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn speech_regions_skip_edges_and_fallback_stays_inside() {
        let rate = 16000usize;
        let mut samples = vec![0.0f32; rate * 3];
        for s in &mut samples[rate..rate * 2] {
            *s = 0.2;
        }
        let regions = speech_regions(&samples, rate);
        assert_eq!(regions.len(), 1, "{regions:?}");
        assert!(regions[0].0 > 0.90 && regions[0].0 < 1.00, "{regions:?}");
        assert!(regions[0].1 > 1.95 && regions[0].1 <= 2.06, "{regions:?}");
        let toks = vec![json!(" hello"), json!(" world")];
        let times = fallback_token_times(&toks, &samples, rate, None);
        assert_eq!(times.len(), 2);
        assert!(times[0] >= 0.90 && times[0] <= 1.10, "{times:?}");
        assert!(times[1] >= 1.40 && times[1] <= 1.60, "{times:?}");
    }

    #[test]
    fn fallback_spreads_over_the_whole_chunk_when_silent() {
        let rate = 16000usize;
        let samples = vec![0.0f32; rate * 2];
        let toks = vec![json!(" a"), json!(" b")];
        let times = fallback_token_times(&toks, &samples, rate, None);
        assert_eq!(times, vec![0.0, 1.0]);
    }

    #[test]
    fn diagnostic_omits_sensitive_text() {
        let mut s = JobState::default();
        s.path = "C:\\Users\\private\\episode.mp3".into();
        s.doc = Some("C:\\Users\\private\\episode.transcript.json".into());
        s.error = Some("找不到音频文件：C:\\Users\\private\\episode.mp3".into());
        s.model = "whisper-base-en".into();
        let v = diagnostic_value(&s);
        assert_eq!(v["schema_version"], 1);
        assert_eq!(v["failed"], true);
        assert!(v.get("path").is_none());
        assert!(v.get("doc").is_none());
        assert!(v.get("error").is_none());
        let raw = v.to_string();
        assert!(!raw.contains("private"), "{raw}");
    }

    fn wav_i16_mono(path: &str) -> (Vec<f32>, i32) {
        let bytes = std::fs::read(path).expect("wav");
        let mut at = 12usize;
        let mut rate = 16000i32;
        while at + 8 <= bytes.len() {
            let id = &bytes[at..at + 4];
            let size = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().unwrap()) as usize;
            if id == b"fmt " {
                rate = i32::from_le_bytes(bytes[at + 12..at + 16].try_into().unwrap());
            } else if id == b"data" {
                let end = (at + 8 + size).min(bytes.len());
                return (
                    bytes[at + 8..end]
                        .chunks_exact(2)
                        .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
                        .collect(),
                    rate,
                );
            }
            at += 8 + size;
        }
        panic!("wav data chunk not found");
    }

    /// 手动验证：`MYT_WHISPER_DIR=... MYT_WHISPER_WAV=... cargo test --lib offline_clip_builds_words -- --ignored`
    #[test]
    #[ignore]
    fn offline_clip_builds_words_from_real_model() {
        let dir = std::env::var("MYT_WHISPER_DIR").expect("MYT_WHISPER_DIR");
        let wav = std::env::var("MYT_WHISPER_WAV").expect("MYT_WHISPER_WAV");
        let (samples, rate) = wav_i16_mono(&wav);
        let asr = OfflineAsr::new(&dir, 4, "en").expect("asr");
        let raw = offline_clip_raw(&asr, &samples, rate).expect("raw");
        let doc = build_doc(&raw, None).expect("doc");
        let words = doc["segments"][0]["words"].as_array().expect("words");
        assert!(!words.is_empty());
        assert!(words.len() >= 5, "got {}", words.len());
        assert!(words[0][1].as_i64().unwrap() >= 0);
    }

    /// 手动验证长音频跨块：`MYT_WHISPER_DIR=... MYT_WHISPER_WAV=long66.wav cargo test --lib offline_clip_multi_chunk -- --ignored`
    #[test]
    #[ignore]
    fn offline_clip_multi_chunk_keeps_monotonic_words() {
        let dir = std::env::var("MYT_WHISPER_DIR").expect("MYT_WHISPER_DIR");
        let wav = std::env::var("MYT_WHISPER_WAV").expect("MYT_WHISPER_WAV");
        let (samples, rate) = wav_i16_mono(&wav);
        let asr = OfflineAsr::new(&dir, 4, "en").expect("asr");
        let raw = offline_clip_raw(&asr, &samples, rate).expect("raw");
        let doc = build_doc(&raw, None).expect("doc");
        let words: Vec<&Value> = doc["segments"]
            .as_array()
            .expect("segments")
            .iter()
            .flat_map(|s| s["words"].as_array().into_iter().flatten())
            .collect();
        let mut last = -1i64;
        for w in &words {
            let at = w[1].as_i64().unwrap();
            assert!(at >= last, "timestamps must be monotonic: {at} < {last}");
            last = at;
        }
        let duration_ms = (samples.len() as f64 / rate as f64 * 1000.0) as i64;
        assert!(last <= duration_ms + 1000, "last={last} duration={duration_ms}");
        assert!(last > 40_000, "expected words past the first 30s chunk, last={last}");
    }
}



#[cfg(test)]
mod ab_tests {
    use super::*;

    fn wav_i16_mono(path: &str) -> (Vec<f32>, i32) {
        let bytes = std::fs::read(path).expect("wav");
        let mut at = 12usize;
        let mut rate = 16000i32;
        while at + 8 <= bytes.len() {
            let id = &bytes[at..at + 4];
            let size = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().unwrap()) as usize;
            if id == b"fmt " {
                rate = i32::from_le_bytes(bytes[at + 12..at + 16].try_into().unwrap());
            } else if id == b"data" {
                let end = (at + 8 + size).min(bytes.len());
                return (
                    bytes[at + 8..end]
                        .chunks_exact(2)
                        .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
                        .collect(),
                    rate,
                );
            }
            at += 8 + size;
        }
        panic!("wav data chunk not found");
    }

    /// 90 分钟真实播客 A/B：`MYT_AB_MODEL=... MYT_AB_WAV=... cargo test --lib offline_ab_90min -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn offline_ab_90min() {
        let dir = std::env::var("MYT_AB_MODEL").expect("MYT_AB_MODEL");
        let wav = std::env::var("MYT_AB_WAV").expect("MYT_AB_WAV");
        let (samples, rate) = wav_i16_mono(&wav);
        let secs = samples.len() as f64 / rate as f64;
        let threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .min(8) as i32;
        let load = std::time::Instant::now();
        let asr = OfflineAsr::new(&dir, threads, "en").expect("asr");
        let load_ms = load.elapsed().as_millis();
        let chunk = (OFFLINE_CHUNK_SECS * rate as f64) as usize;
        let mut text = String::new();
        let mut chunks = 0usize;
        let run = std::time::Instant::now();
        let mut begin = 0usize;
        while begin < samples.len() {
            let end = (begin + chunk).min(samples.len());
            let raw = asr.recognize(&samples[begin..end], rate as i32).expect("recognize");
            let v: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
            if let Some(t) = v.get("text").and_then(Value::as_str) {
                text.push_str(t);
                text.push(' ');
            }
            chunks += 1;
            begin = end;
        }
        let asr_ms = run.elapsed().as_millis();
        println!(
            "{{\"model\":\"{}\",\"audio_seconds\":{:.1},\"chunks\":{},\"load_ms\":{},\"asr_ms\":{},\"rtf\":{:.3},\"chars\":{}}}",
            dir, secs, chunks, load_ms, asr_ms,
            (asr_ms as f64 / 1000.0) / secs, text.chars().count()
        );
        std::fs::write(format!("{wav}.ab.txt"), text).expect("write ab text");
    }
}
