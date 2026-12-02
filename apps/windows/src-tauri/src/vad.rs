//! Silero VAD 的薄封装，只用于给离线 Whisper 的 token 时间找说话区。
#![allow(dead_code)]
use std::ffi::{c_char, c_int, CString};

#[repr(C)]
#[derive(Clone, Copy)]
struct SileroVadModelConfig {
    model: *const c_char,
    threshold: f32,
    min_silence_duration: f32,
    min_speech_duration: f32,
    window_size: i32,
    max_speech_duration: f32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct TenVadModelConfig {
    model: *const c_char,
    threshold: f32,
    min_silence_duration: f32,
    min_speech_duration: f32,
    window_size: i32,
    max_speech_duration: f32,
}

#[repr(C)]
struct VadModelConfig {
    silero_vad: SileroVadModelConfig,
    sample_rate: i32,
    num_threads: i32,
    provider: *const c_char,
    debug: i32,
    ten_vad: TenVadModelConfig,
}

enum VoiceActivityDetector {}

#[link(name = "sherpa-onnx-c-api")]
extern "C" {
    fn SherpaOnnxCreateVoiceActivityDetector(
        config: *const VadModelConfig,
        buffer_size_in_seconds: f32,
    ) -> *const VoiceActivityDetector;
    fn SherpaOnnxDestroyVoiceActivityDetector(p: *const VoiceActivityDetector);
    fn SherpaOnnxVoiceActivityDetectorAcceptWaveform(
        p: *const VoiceActivityDetector,
        samples: *const f32,
        n: i32,
    );
    fn SherpaOnnxVoiceActivityDetectorDetected(p: *const VoiceActivityDetector) -> i32;
    fn SherpaOnnxVoiceActivityDetectorFlush(p: *const VoiceActivityDetector);
}

pub(crate) fn to_16k(samples: &[f32], rate: i32) -> Vec<f32> {
    if rate == 16000 || rate <= 0 {
        return samples.to_vec();
    }
    let n = ((samples.len() as f64) * 16000.0 / rate as f64).round() as usize;
    if n == 0 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(n);
    let last = samples.len().saturating_sub(1) as f64;
    for i in 0..n {
        let pos = i as f64 * (rate as f64) / 16000.0;
        let a = pos.floor().min(last) as usize;
        let b = (a + 1).min(samples.len().saturating_sub(1));
        let f = pos - a as f64;
        out.push(samples[a] * (1.0 - f as f32) + samples[b] * f as f32);
    }
    out
}

/// 返回相对这段音频起点的说话区（秒）；模型缺失或初始化失败返回空，让调用方回退到能量 VAD。
pub fn regions(model_path: &str, samples: &[f32], rate: i32) -> Vec<(f64, f64)> {
    let Ok(model) = CString::new(model_path) else {        return Vec::new();
    };
    let Ok(provider) = CString::new("cpu") else {
        return Vec::new();
    };
    let config = VadModelConfig {
        silero_vad: SileroVadModelConfig {
            model: model.as_ptr(),
            threshold: 0.25,
            min_silence_duration: 0.5,
            min_speech_duration: 0.15,
            window_size: 512,
            max_speech_duration: 30.0,
        },
        sample_rate: 16000,
        num_threads: 1,
        provider: provider.as_ptr(),
        debug: 0,
        ten_vad: TenVadModelConfig {
            model: std::ptr::null(),
            threshold: 0.0,
            min_silence_duration: 0.0,
            min_speech_duration: 0.0,
            window_size: 0,
            max_speech_duration: 0.0,
        },
    };
    let pcm = to_16k(samples, rate);
    unsafe {
        let vad = SherpaOnnxCreateVoiceActivityDetector(&config, 60.0);
        if vad.is_null() {
            return Vec::new();
        }
        let mut spans: Vec<(usize, usize)> = Vec::new();
        let mut open: Option<usize> = None;
        let mut at = 0usize;
        while at < pcm.len() {
            let n = (pcm.len() - at).min(512);
            SherpaOnnxVoiceActivityDetectorAcceptWaveform(vad, pcm[at..].as_ptr(), n as c_int);
            if SherpaOnnxVoiceActivityDetectorDetected(vad) != 0 {
                open.get_or_insert(at);
            } else if let Some(start) = open.take() {
                spans.push((start, at + n));
            }
            at += n;
        }
        SherpaOnnxVoiceActivityDetectorFlush(vad);
        if let Some(start) = open {
            spans.push((start, pcm.len()));
        }
        SherpaOnnxDestroyVoiceActivityDetector(vad);
        let min_gap = (0.20 * 16000.0) as usize;
        let min_speech = (0.15 * 16000.0) as usize;
        let mut merged: Vec<(usize, usize)> = Vec::new();
        for (start, end) in spans {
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
                // 随包 v1.12.15 的 Detected 比输入固定滞后 1 秒；这是实测偏移，
                // 不校正会把整集词时间整体后移，校正后再加 0.05 秒边界余量。
                let lag = 1.0;
                let total = pcm.len() as f64 / 16000.0;
                let s = (start as f64 / 16000.0 - lag - 0.05).clamp(0.0, total);
                let e = ((end as f64 / 16000.0) - lag + 0.05).clamp(0.0, total);
                (s, e)
            })
            .filter(|(s, e)| e > s)
            .collect()
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore]
    fn silero_vad_finds_a_tone_region() {
        let Ok(path) = std::env::var("MYT_SILERO_VAD") else { return };
        let rate = 16000usize;
        let mut samples = vec![0.0f32; rate * 3];
        for s in &mut samples[rate..rate * 2] {
            *s = 0.2;
        }
        let regions = regions(&path, &samples, rate as i32);
        assert!(!regions.is_empty(), "{regions:?}");
        assert!(regions[0].0 >= 0.8 && regions[0].0 <= 1.2, "{regions:?}");
        assert!(regions[0].1 >= 1.8 && regions[0].1 <= 2.2, "{regions:?}");
    }
}
