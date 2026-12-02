// Windows / Android 离线 Whisper（sherpa-onnx C API）。
//
// 只负责“一段 30 秒 PCM → 一份 tokens/timestamps JSON”；分块、断点、句级组装
// 留在 localasr.rs，避免把文件级编排和模型调用搅在一起。

use std::ffi::{c_char, c_int, CStr, CString};
use std::path::Path;

#[repr(C)]
#[derive(Default)]
struct OfflineTransducerModelConfig {
    encoder: *const c_char,
    decoder: *const c_char,
    joiner: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineParaformerModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineNemoEncDecCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineWhisperModelConfig {
    encoder: *const c_char,
    decoder: *const c_char,
    language: *const c_char,
    task: *const c_char,
    tail_paddings: c_int,
    enable_token_timestamps: c_int,
    enable_segment_timestamps: c_int,
}

#[repr(C)]
#[derive(Default)]
struct OfflineTdnnModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineSenseVoiceModelConfig {
    model: *const c_char,
    language: *const c_char,
    use_itn: c_int,
}

#[repr(C)]
#[derive(Default)]
struct OfflineMoonshineModelConfig {
    preprocessor: *const c_char,
    encoder: *const c_char,
    uncached_decoder: *const c_char,
    cached_decoder: *const c_char,
    merged_decoder: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineFireRedAsrModelConfig {
    encoder: *const c_char,
    decoder: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineDolphinModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineZipformerCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineCanaryModelConfig {
    encoder: *const c_char,
    decoder: *const c_char,
    src_lang: *const c_char,
    tgt_lang: *const c_char,
    use_pnc: c_int,
}

#[repr(C)]
#[derive(Default)]
struct OfflineWenetCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineOmnilingualAsrCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineMedAsrCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineFunASRNanoModelConfig {
    encoder_adaptor: *const c_char,
    llm: *const c_char,
    embedding: *const c_char,
    tokenizer: *const c_char,
    system_prompt: *const c_char,
    user_prompt: *const c_char,
    max_new_tokens: c_int,
    temperature: f32,
    top_p: f32,
    seed: c_int,
    language: *const c_char,
    itn: c_int,
    hotwords: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineFireRedAsrCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineQwen3AsrModelConfig {
    conv_frontend: *const c_char,
    encoder: *const c_char,
    decoder: *const c_char,
    tokenizer: *const c_char,
    max_total_len: c_int,
    max_new_tokens: c_int,
    temperature: f32,
    top_p: f32,
    seed: c_int,
    hotwords: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineCohereTranscribeModelConfig {
    encoder: *const c_char,
    decoder: *const c_char,
    language: *const c_char,
    use_punct: c_int,
    use_itn: c_int,
}

#[repr(C)]
#[derive(Default)]
struct OfflineModelConfig {
    transducer: OfflineTransducerModelConfig,
    paraformer: OfflineParaformerModelConfig,
    nemo_ctc: OfflineNemoEncDecCtcModelConfig,
    whisper: OfflineWhisperModelConfig,
    tdnn: OfflineTdnnModelConfig,
    tokens: *const c_char,
    num_threads: c_int,
    debug: c_int,
    provider: *const c_char,
    model_type: *const c_char,
    modeling_unit: *const c_char,
    bpe_vocab: *const c_char,
    telespeech_ctc: *const c_char,
    sense_voice: OfflineSenseVoiceModelConfig,
    moonshine: OfflineMoonshineModelConfig,
    fire_red_asr: OfflineFireRedAsrModelConfig,
    dolphin: OfflineDolphinModelConfig,
    zipformer_ctc: OfflineZipformerCtcModelConfig,
    canary: OfflineCanaryModelConfig,
    wenet_ctc: OfflineWenetCtcModelConfig,
    omnilingual: OfflineOmnilingualAsrCtcModelConfig,
    medasr: OfflineMedAsrCtcModelConfig,
    funasr_nano: OfflineFunASRNanoModelConfig,
    fire_red_asr_ctc: OfflineFireRedAsrCtcModelConfig,
    qwen3_asr: OfflineQwen3AsrModelConfig,
    cohere_transcribe: OfflineCohereTranscribeModelConfig,
}

#[repr(C)]
#[derive(Default)]
struct OfflineLmConfig {
    model: *const c_char,
    scale: f32,
}

#[repr(C)]
#[derive(Default)]
struct FeatureConfig {
    sample_rate: c_int,
    feature_dim: c_int,
}

#[repr(C)]
#[derive(Default)]
struct HomophoneReplacerConfig {
    dict_dir: *const c_char,
    lexicon: *const c_char,
    rule_fsts: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineRecognizerConfig {
    feat_config: FeatureConfig,
    model_config: OfflineModelConfig,
    lm_config: OfflineLmConfig,
    decoding_method: *const c_char,
    max_active_paths: c_int,
    hotwords_file: *const c_char,
    hotwords_score: f32,
    rule_fsts: *const c_char,
    rule_fars: *const c_char,
    blank_penalty: f32,
    hr: HomophoneReplacerConfig,
}

enum Recognizer {}
enum Stream {}

extern "C" {
    fn SherpaOnnxCreateOfflineRecognizer(
        config: *const OfflineRecognizerConfig,
    ) -> *const Recognizer;
    fn SherpaOnnxDestroyOfflineRecognizer(r: *const Recognizer);
    fn SherpaOnnxCreateOfflineStream(r: *const Recognizer) -> *const Stream;
    fn SherpaOnnxDestroyOfflineStream(s: *const Stream);
    fn SherpaOnnxAcceptWaveformOffline(
        s: *const Stream,
        sample_rate: c_int,
        samples: *const f32,
        n: c_int,
    );
    fn SherpaOnnxDecodeOfflineStream(r: *const Recognizer, s: *const Stream);
    fn SherpaOnnxGetOfflineStreamResultAsJson(s: *const Stream) -> *const c_char;
    fn SherpaOnnxDestroyOfflineStreamResultJson(p: *const c_char);
}

pub struct OfflineAsr {
    rec: *const Recognizer,
}

unsafe impl Send for OfflineAsr {}

impl OfflineAsr {
    pub fn new(model_dir: &str, threads: i32, language: &str) -> Result<OfflineAsr, String> {
        Self::new_with_provider(model_dir, threads, language, "cpu")
    }

    pub fn new_with_provider(
        model_dir: &str,
        threads: i32,
        language: &str,
        provider_name: &str,
    ) -> Result<OfflineAsr, String> {
        let model = Path::new(model_dir);
        for name in ["encoder.onnx", "decoder.onnx", "tokens.txt"] {
            if !model.join(name).is_file() {
                return Err(format!(
                    "离线模型缺文件：{}（目录 {}）",
                    name,
                    model.display()
                ));
            }
        }
        let encoder = cstr(&model.join("encoder.onnx"))?;
        let decoder = cstr(&model.join("decoder.onnx"))?;
        let tokens = cstr(&model.join("tokens.txt"))?;
        let lang = CString::new(language).map_err(|e| e.to_string())?;
        let task = CString::new("transcribe").map_err(|e| e.to_string())?;
        let provider = CString::new(provider_name).map_err(|e| e.to_string())?;
        let decoding = CString::new("greedy_search").map_err(|e| e.to_string())?;
        let empty = CString::new("").map_err(|e| e.to_string())?;

        let mut cfg: OfflineRecognizerConfig = Default::default();
        cfg.feat_config.sample_rate = 16000;
        cfg.feat_config.feature_dim = 80;
        cfg.model_config.whisper = OfflineWhisperModelConfig {
            encoder: encoder.as_ptr(),
            decoder: decoder.as_ptr(),
            language: lang.as_ptr(),
            task: task.as_ptr(),
            tail_paddings: -1,
            enable_token_timestamps: 0,
            enable_segment_timestamps: 0,
        };
        cfg.model_config.tokens = tokens.as_ptr();
        cfg.model_config.num_threads = threads.max(1);
        cfg.model_config.debug = 0;
        cfg.model_config.provider = provider.as_ptr();
        cfg.model_config.model_type = empty.as_ptr();
        cfg.decoding_method = decoding.as_ptr();
        cfg.max_active_paths = 4;
        cfg.hotwords_score = 1.5;
        cfg.blank_penalty = 0.0;

        let rec = unsafe { SherpaOnnxCreateOfflineRecognizer(&cfg) };
        if rec.is_null() {
            return Err(format!("离线识别器创建失败（目录 {}）", model.display()));
        }
        Ok(OfflineAsr { rec })
    }

    /// 一次只接受一段音频（sherpa 的 offline stream 只允许 accept 一次）。
    pub fn recognize(&self, samples: &[f32], sample_rate: i32) -> Result<String, String> {
        if samples.is_empty() {
            return Ok("{}".into());
        }
        unsafe {
            let st = SherpaOnnxCreateOfflineStream(self.rec);
            if st.is_null() {
                return Err("离线识别流创建失败".into());
            }
            SherpaOnnxAcceptWaveformOffline(st, sample_rate, samples.as_ptr(), samples.len() as c_int);
            SherpaOnnxDecodeOfflineStream(self.rec, st);
            let p = SherpaOnnxGetOfflineStreamResultAsJson(st);
            let json = if p.is_null() {
                "{}".to_string()
            } else {
                CStr::from_ptr(p).to_string_lossy().into_owned()
            };
            if !p.is_null() {
                SherpaOnnxDestroyOfflineStreamResultJson(p);
            }
            SherpaOnnxDestroyOfflineStream(st);
            Ok(json)
        }
    }
}

impl Drop for OfflineAsr {
    fn drop(&mut self) {
        unsafe { SherpaOnnxDestroyOfflineRecognizer(self.rec) }
    }
}

fn cstr(path: &Path) -> Result<CString, String> {
    CString::new(path.to_string_lossy().to_string())
        .map_err(|e| format!("模型路径非法：{e}"))
}

/// 看 model.json 的 type；旧模型没有 model.json，一律按流式处理。
pub fn is_offline_model(model_dir: &str) -> bool {
    let raw = std::fs::read_to_string(Path::new(model_dir).join("model.json")).unwrap_or_default();
    let v: serde_json::Value = serde_json::from_str(&raw).unwrap_or(serde_json::Value::Null);
    matches!(
        v.get("type").and_then(|x| x.as_str()),
        Some("whisper") | Some("sense-voice") | Some("offline-whisper")
    )
}

#[cfg(test)]
mod tests {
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
                let samples = bytes[at + 8..end]
                    .chunks_exact(2)
                    .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
                    .collect();
                return (samples, rate);
            }
            at += 8 + size;
        }
        panic!("wav data chunk not found");
    }

    #[test]
    #[ignore]
    fn whisper_with_env_provider() {
        let dir = std::env::var("MYT_WHISPER_DIR").expect("MYT_WHISPER_DIR");
        let wav = std::env::var("MYT_WHISPER_WAV").expect("MYT_WHISPER_WAV");
        let provider = std::env::var("MYT_ONNX_PROVIDER").unwrap_or_else(|_| "cpu".into());
        let (samples, rate) = wav_i16_mono(&wav);
        let asr = OfflineAsr::new_with_provider(&dir, 4, "en", &provider).expect("offline asr");
        let raw = asr.recognize(&samples, rate).expect("recognize");
        eprintln!("provider={provider} {raw}");
        assert!(raw.contains("\"tokens\""));
    }

    /// 手动验证：`MYT_WHISPER_DIR=... MYT_WHISPER_WAV=... cargo test --lib whisper_base_en -- --ignored`
    #[test]
    #[ignore]
    fn whisper_base_en_recognizes_sherpa_test_wav() {
        let dir = std::env::var("MYT_WHISPER_DIR").expect("MYT_WHISPER_DIR");
        let wav = std::env::var("MYT_WHISPER_WAV").expect("MYT_WHISPER_WAV");
        let (samples, rate) = wav_i16_mono(&wav);
        let asr = OfflineAsr::new(&dir, 4, "en").expect("offline asr");
        let raw = asr.recognize(&samples, rate).expect("recognize");
        eprintln!("{raw}");
        assert!(raw.contains("\"tokens\""));
    }
}
