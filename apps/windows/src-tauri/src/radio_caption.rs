//! 电台实时字幕的「流内解码」采集：Rust 自己再拉一路直播流，解码成 16 kHz PCM 喂流式识别。
//!
//! 为什么不是系统内录：Android 的 `AudioPlaybackCapture` **捕获不到本应用自己播的音频**
//! （官方口径是「捕获其他应用的音频」），而电台声恰恰由本应用的 WebView 播出来；
//! 桌面端有 WASAPI loopback（`captions.rs`），安卓端没有对等能力，只能从流本身取。
//!
//! 代价写在这里免得后面又被当成 bug：第二次拉流会多一份流量，并且解码端与 `<audio>`
//! 的缓冲不共享，字幕可能比听到的声音提前或滞后若干秒（取决于台方的缓冲）。

use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError};
use std::sync::Mutex;
use std::sync::Arc;
use std::time::{Duration, Instant};

use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::DecoderOptions;
use symphonia::core::errors::Error as SymError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

use crate::captions::{cap_first_alpha, emit, parse_text, tail_cap};
use crate::asr;

const TARGET_RATE: usize = 16000;
const CHUNK: usize = 800; // 50 ms
const SILENT_RMS: f32 = 0.0005;

pub struct Session {
    stop: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}

impl Session {
    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(handle) = self.join.take() {
            let _ = handle.join();
        }
    }
}

pub fn start(app: tauri::AppHandle, url: String, model_dir: String) -> Session {
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    let join = std::thread::spawn(move || run(app, &url, &model_dir, flag));
    Session {
        stop,
        join: Some(join),
    }
}

/// HTTP 响应体包成 symphonia 的 MediaSource：读不到数据就阻塞等下一个网络分片，
/// 不可 seek、长度未知（直播流本来就没有总长）。
struct BodySource {
    rx: Mutex<Receiver<Vec<u8>>>,
    buf: Vec<u8>,
    pos: usize,
    eof: bool,
    stop: Arc<AtomicBool>,
}

impl Read for BodySource {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        loop {
            if self.pos < self.buf.len() {
                let n = out.len().min(self.buf.len() - self.pos);
                out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
                self.pos += n;
                return Ok(n);
            }
            if self.eof {
                return Ok(0);
            }
            if self.stop.load(Ordering::Relaxed) {
                return Ok(0);
            }
            let recv = self
                .rx
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .recv_timeout(Duration::from_millis(500));
            match recv {
                Ok(chunk) => {
                    self.buf = chunk;
                    self.pos = 0;
                }
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => {
                    self.eof = true;
                    return Ok(0);
                }
            }
        }
    }
}

impl Seek for BodySource {
    fn seek(&mut self, _pos: SeekFrom) -> std::io::Result<u64> {
        Err(std::io::Error::new(ErrorKind::Unsupported, "直播流不可 seek"))
    }
}

impl MediaSource for BodySource {
    fn is_seekable(&self) -> bool {
        false
    }
    fn byte_len(&self) -> Option<u64> {
        None
    }
}

fn run(app: tauri::AppHandle, url: &str, model_dir: &str, stop: Arc<AtomicBool>) {
    let engine = match asr::Asr::new(model_dir, 1) {
        Ok(a) => a,
        Err(e) => {
            emit(&app, "", false, true, false, Some(&e));
            return;
        }
    };
    let client = match reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .user_agent("MyTranscript/0.1")
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            emit(&app, "", false, true, false, Some(&format!("拉流客户端创建失败：{e}")));
            return;
        }
    };
    let resp = match tauri::async_runtime::block_on(async { client.get(url).send().await }) {
        Ok(r) => r,
        Err(e) => {
            emit(&app, "", false, true, false, Some(&format!("电台流打不开：{e}")));
            return;
        }
    };

    let (tx, rx) = channel::<Vec<u8>>();
    let net_stop = stop.clone();
    let reader = tauri::async_runtime::spawn(async move {
        let mut resp = resp;
        while !net_stop.load(Ordering::Relaxed) {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    if tx.send(chunk.to_vec()).is_err() {
                        break;
                    }
                }
                Ok(None) => break,
                Err(_) => break,
            }
        }
    });

    let src = BodySource { rx: Mutex::new(rx), buf: Vec::new(), pos: 0, eof: false, stop: stop.clone() };
    let mss = MediaSourceStream::new(Box::new(src), Default::default());
    let mut hint = Hint::new();
    hint.with_extension(if url.to_ascii_lowercase().contains(".aac") { "aac" } else { "mp3" });
    let probed = symphonia::default::get_probe().format(
        &hint,
        mss,
        &FormatOptions { enable_gapless: false, ..Default::default() },
        &MetadataOptions::default(),
    );
    let mut format = match probed {
        Ok(p) => p.format,
        Err(e) => {
            emit(&app, "", false, true, false, Some(&format!("这路电台解不开（只支持 MP3）：{e}")));
            stop.store(true, Ordering::Relaxed);
            return;
        }
    };
    let track = match format.default_track() {
        Some(t) => t.id,
        None => {
            emit(&app, "", false, true, false, Some("电台流里没有音轨".into()));
            stop.store(true, Ordering::Relaxed);
            return;
        }
    };
    let mut decoder = match symphonia::default::get_codecs()
        .make(&format.default_track().unwrap().codec_params, &DecoderOptions::default())
    {
        Ok(d) => d,
        Err(e) => {
            emit(&app, "", false, true, false, Some(&format!("解不开这个编码：{e}")));
            stop.store(true, Ordering::Relaxed);
            return;
        }
    };

    emit(&app, "", true, false, true, None);
    let mut pending: Vec<f32> = Vec::with_capacity(CHUNK * 4);
    let mut last_text = String::new();
    let mut quiet_since: Option<Instant> = None;
    let mut last_packet = Instant::now();
    let mut emitted_key = String::from("\u{0}");
    let mut last_emit = Instant::now();

    while !stop.load(Ordering::Relaxed) {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymError::IoError(e)) if e.kind() == ErrorKind::UnexpectedEof => break,
            Err(SymError::ResetRequired) => break,
            Err(SymError::DecodeError(_)) => continue, // 直播流拼接处的坏帧，丢掉继续
            Err(e) => {
                emit(&app, "", false, true, false, Some(&format!("电台流中断：{e}")));
                break;
            }
        };
        if packet.track_id() != track {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SymError::DecodeError(_)) => continue,
            Err(e) => {
                emit(&app, "", false, true, false, Some(&format!("解码失败：{e}")));
                break;
            }
        };
        // make_equivalent 只按「capacitiy + spec」造一只空 buffer，不搬样本（见 symphonia-core 源码），
        // 要真正拿到 PCM 必须 copy_interleaved_ref。
        let spec = *decoded.spec();
        let frames = decoded.frames();
        let rate = spec.rate as usize;
        let chans = spec.channels.count().max(1);
        let mut buf = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
        buf.copy_interleaved_ref(decoded);
        let sm = buf.samples();
        let mut mono = Vec::with_capacity(frames);
        for i in 0..frames {
            let mut acc = 0f32;
            for c in 0..chans {
                acc += sm[i * chans + c];
            }
            mono.push(acc / chans as f32);
        }
        pending.extend(resample(&mono, rate, TARGET_RATE));
        last_packet = Instant::now();
        let mut rms_sum = 0.0f64;
        for &s in &pending {
            rms_sum += (s as f64) * (s as f64);
        }
        if !pending.is_empty() {
            let rms = (rms_sum / pending.len() as f64).sqrt() as f32;
            if rms < SILENT_RMS {
                quiet_since.get_or_insert_with(Instant::now);
            } else {
                quiet_since = None;
            }
        }

        while pending.len() >= CHUNK && !stop.load(Ordering::Relaxed) {
            engine.feed(&pending[..CHUNK], TARGET_RATE as i32);
            pending.drain(..CHUNK);
            let _ = engine.result();
        }
        if last_emit.elapsed() > Duration::from_millis(1000) {
            let json = engine.result().unwrap_or_default();
            let text = cap_first_alpha(&tail_cap(&parse_text(&json), 600));
            if text != last_text && !text.trim().is_empty() {
                last_text = text;
                crate::dbg_log(&format!("radio-caption: {last_text}"));
                emit(&app, &last_text, false, false, true, None);
                last_emit = Instant::now();
            }
        }

        let silent = quiet_since.map(|t| t.elapsed() > Duration::from_secs(2)).unwrap_or(false)
            || last_packet.elapsed() > Duration::from_secs(3);
        let listening = last_text.is_empty();
        let key = format!("{}|{}|{}", last_text, listening, silent);
        if key != emitted_key && last_emit.elapsed() > Duration::from_millis(400) {
            emitted_key = key;
            emit(&app, &last_text, listening, silent, true, None);
            last_emit = Instant::now();
        }
    }

    stop.store(true, Ordering::Relaxed);
    reader.abort();
    emit(&app, "", false, false, false, None);
}

/// 线性插值重采样：电台是 44.1k/48k，识别器要 16k。
/// 只做降采样，比例固定，够逐字稿用；不做滤波器是因为 16k 抽取自带低通就够糊了。
fn resample(src: &[f32], from: usize, to: usize) -> Vec<f32> {
    if from == 0 || src.is_empty() {
        return Vec::new();
    }
    if from == to {
        return src.to_vec();
    }
    let ratio = from as f64 / to as f64;
    let out_len = ((src.len() as f64) / ratio) as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = i as f64 * ratio;
        let idx = pos as usize;
        let frac = (pos - idx as f64) as f32;
        let a = src[idx.min(src.len() - 1)];
        let b = src[(idx + 1).min(src.len() - 1)];
        out.push(a + (b - a) * frac);
    }
    out
}