//! sherpa-onnx 离线分人的薄封装：pyannote segmentation + 3D-Speaker embedding
//! + FastClustering。只做整集离线，不参与实时字幕。

use std::ffi::{c_char, c_int, CString};

#[derive(Clone, Debug)]
pub struct SpeakerSpan {
    pub start: f64,
    pub end: f64,
    pub speaker: i32,
    #[allow(dead_code)] // 当前只用于诊断/实验；选簇逻辑仍走 num_clusters。
    pub confidence: f32,
}

#[repr(C)]
struct PyannoteConfig {
    model: *const c_char,
    window_shift_ratio: f32,
}

#[repr(C)]
struct SegmentationConfig {
    pyannote: PyannoteConfig,
    num_threads: c_int,
    debug: c_int,
    provider: *const c_char,
}

#[repr(C)]
struct EmbeddingConfig {
    model: *const c_char,
    num_threads: c_int,
    debug: c_int,
    provider: *const c_char,
}

#[repr(C)]
struct ClusteringConfig {
    num_clusters: c_int,
    threshold: f32,
    compute_confidence: c_int,
}

#[repr(C)]
struct DiarizationConfig {
    segmentation: SegmentationConfig,
    embedding: EmbeddingConfig,
    clustering: ClusteringConfig,
    min_duration_on: f32,
    min_duration_off: f32,
}

#[repr(C)]
struct DiarizationSegment {
    start: f32,
    end: f32,
    speaker: i32,
    confidence: f32,
}

enum Diarization {}
enum DiarizationResult {}

#[link(name = "sherpa-onnx-c-api")]
extern "C" {
    fn SherpaOnnxCreateOfflineSpeakerDiarization(
        config: *const DiarizationConfig,
    ) -> *const Diarization;
    fn SherpaOnnxDestroyOfflineSpeakerDiarization(p: *const Diarization);
    fn SherpaOnnxOfflineSpeakerDiarizationProcess(
        p: *const Diarization,
        samples: *const f32,
        n: c_int,
    ) -> *const DiarizationResult;
    fn SherpaOnnxOfflineSpeakerDiarizationDestroyResult(p: *const DiarizationResult);
    fn SherpaOnnxOfflineSpeakerDiarizationResultGetNumSpeakers(
        p: *const DiarizationResult,
    ) -> c_int;
    fn SherpaOnnxOfflineSpeakerDiarizationResultGetNumSegments(
        p: *const DiarizationResult,
    ) -> c_int;
    fn SherpaOnnxOfflineSpeakerDiarizationResultSortByStartTime(
        p: *const DiarizationResult,
    ) -> *const DiarizationSegment;
    fn SherpaOnnxOfflineSpeakerDiarizationDestroySegment(p: *const DiarizationSegment);
}

/// 自动人数使用接近 1.0 的余弦距离阈值。阈值越低越容易把长播客切碎：
/// 同一 90 分钟样本 0.7 会出 452 个 speaker，0.99 仍出 13 个；
/// 阈值-only 只能作实验，生产默认仍由调用方显式给人数。
const AUTO_THRESHOLD: f32 = 0.99;

/// `num_clusters` <= 0 表示自动估人数；2..=8 表示显式人数；
/// 其他值回退 2。sherpa C API 用 -1 表示自动。
fn cluster_count_arg(num_clusters: i32) -> i32 {
    if num_clusters <= 0 {
        -1
    } else if (2..=8).contains(&num_clusters) {
        num_clusters
    } else {
        2
    }
}

/// `seg_model` 是 pyannote segmentation 的 onnx；`embedding` 是说话人向量模型。
/// `num_clusters` <= 0 时自动估人数，否则按 2..=8 显式聚类。说话人编号从 0 开始。
pub fn diarize(
    seg_model: &str,
    embedding: &str,
    samples: &[f32],
    sample_rate: i32,
    num_clusters: i32,
) -> Result<Vec<SpeakerSpan>, String> {
    if samples.is_empty() {
        return Ok(Vec::new());
    }
    if sample_rate != 16000 {
        return Err(format!("分人模型只接受 16k 音频，实际 {sample_rate}"));
    }
    let seg_model = CString::new(seg_model).map_err(|e| e.to_string())?;
    let embedding = CString::new(embedding).map_err(|e| e.to_string())?;
    let provider = CString::new("cpu").unwrap();
    let num_clusters = cluster_count_arg(num_clusters);
    let config = DiarizationConfig {
        segmentation: SegmentationConfig {
            pyannote: PyannoteConfig {
                model: seg_model.as_ptr(),
                window_shift_ratio: 0.1,
            },
            num_threads: 2,
            debug: 0,
            provider: provider.as_ptr(),
        },
        embedding: EmbeddingConfig {
            model: embedding.as_ptr(),
            num_threads: 2,
            debug: 0,
            provider: provider.as_ptr(),
        },
        clustering: ClusteringConfig {
            num_clusters,
            threshold: AUTO_THRESHOLD,
            compute_confidence: 1,
        },
        min_duration_on: 0.3,
        min_duration_off: 0.5,
    };
    unsafe {
        if std::env::var("MT_TRACE").is_ok() {
            eprintln!("[diarize] create");
        }
        let sd = SherpaOnnxCreateOfflineSpeakerDiarization(&config);
        if sd.is_null() {
            return Err("分人模型加载失败".into());
        }
        if std::env::var("MT_TRACE").is_ok() {
            eprintln!("[diarize] process");
        }
        let result =
            SherpaOnnxOfflineSpeakerDiarizationProcess(sd, samples.as_ptr(), samples.len() as c_int);
        if result.is_null() {
            SherpaOnnxDestroyOfflineSpeakerDiarization(sd);
            return Err("分人处理失败".into());
        }
        if std::env::var("MT_TRACE").is_ok() {
            eprintln!("[diarize] result");
        }
        let n = SherpaOnnxOfflineSpeakerDiarizationResultGetNumSegments(result);
        let speakers = SherpaOnnxOfflineSpeakerDiarizationResultGetNumSpeakers(result);
        if n <= 0 {
            SherpaOnnxOfflineSpeakerDiarizationDestroyResult(result);
            SherpaOnnxDestroyOfflineSpeakerDiarization(sd);
            return Ok(Vec::new());
        }
        let first = SherpaOnnxOfflineSpeakerDiarizationResultSortByStartTime(result);
        if std::env::var("MT_TRACE").is_ok() {
            eprintln!("[diarize] sort n={n} speakers={speakers} first={first:p}");
        }
        let mut out = Vec::with_capacity(n as usize);
        if !first.is_null() {
            for i in 0..n as usize {
                let s = first.add(i);
                let start = (*s).start as f64;
                let end = (*s).end as f64;
                let confidence = (*s).confidence;
                if end > start && (*s).speaker >= 0 {
                    out.push(SpeakerSpan {
                        start,
                        end,
                        speaker: (*s).speaker,
                        confidence,
                    });
                }
            }
            SherpaOnnxOfflineSpeakerDiarizationDestroySegment(first);
        }
        let _ = speakers;
        SherpaOnnxOfflineSpeakerDiarizationDestroyResult(result);
        SherpaOnnxDestroyOfflineSpeakerDiarization(sd);
        if std::env::var("MYT_DIARIZE_RESOLVE_OVERLAPS").as_deref() == Ok("1") {
            Ok(resolve_overlaps(&out))
        } else {
            Ok(out)
        }
    }
}

/// pyannote 会返回互相重叠的语音段（包括被长段完整包住的短段）。直接按 start
/// 排序交给上层，会把“嵌套短段”算成一次额外说话人切换。这里按所有起止边界
/// 切成不重叠区间，每段取覆盖时长最大的 speaker；相邻同 speaker 再合并。
fn resolve_overlaps(spans: &[SpeakerSpan]) -> Vec<SpeakerSpan> {
    if spans.len() < 2 {
        return spans.to_vec();
    }
    let mut times: Vec<f64> = Vec::with_capacity(spans.len() * 2);
    for s in spans {
        times.push(s.start);
        times.push(s.end);
    }
    times.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    times.dedup_by(|a, b| (*a - *b).abs() < 1e-6);

    let mut out: Vec<SpeakerSpan> = Vec::with_capacity(spans.len());
    for w in times.windows(2) {
        let a = w[0];
        let b = w[1];
        if b - a < 1e-6 {
            continue;
        }
        let mut best: Option<&SpeakerSpan> = None;
        let mut best_overlap = 0.0f64;
        for s in spans {
            let overlap = s.end.min(b) - s.start.max(a);
            let tie = (overlap - best_overlap).abs() < 1e-9;
            let shorter = best
                .map(|cur| s.end - s.start < cur.end - cur.start)
                .unwrap_or(true);
            if overlap > best_overlap + 1e-9 || (tie && shorter) {
                best_overlap = overlap;
                best = Some(s);
            }
        }
        let Some(s) = best else { continue };
        if let Some(last) = out.last_mut() {
            if last.speaker == s.speaker && (last.end - a).abs() < 1e-6 {
                last.end = b;
                continue;
            }
        }
        out.push(SpeakerSpan {
            start: a,
            end: b,
            speaker: s.speaker,
            confidence: s.confidence,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn resolve_overlaps_trims_nested_segments() {
        let spans = vec![
            super::SpeakerSpan { start: 0.0, end: 10.0, speaker: 0, confidence: 0.5 },
            super::SpeakerSpan { start: 2.0, end: 4.0, speaker: 1, confidence: 0.2 },
            super::SpeakerSpan { start: 6.0, end: 8.0, speaker: 1, confidence: 0.3 },
        ];
        let out = super::resolve_overlaps(&spans);
        assert_eq!(out.len(), 5, "嵌套段应切成 5 个不重叠区间：{out:?}");
        assert_eq!(
            out.iter().map(|s| (s.start, s.end, s.speaker)).collect::<Vec<_>>(),
            vec![(0.0, 2.0, 0), (2.0, 4.0, 1), (4.0, 6.0, 0), (6.0, 8.0, 1), (8.0, 10.0, 0)]
        );
    }

    #[test]
    fn cluster_count_mapping() {
        assert_eq!(super::cluster_count_arg(0), -1);
        assert_eq!(super::cluster_count_arg(-1), -1);
        assert_eq!(super::cluster_count_arg(2), 2);
        assert_eq!(super::cluster_count_arg(8), 8);
        assert_eq!(super::cluster_count_arg(9), 2);
        assert_eq!(super::cluster_count_arg(1), 2);
    }

    #[test]
    #[ignore]
    fn two_tone_speakers_smoke() {
        let seg = std::env::var("MYT_DIARIZE_SEG").expect("MYT_DIARIZE_SEG");
        let emb = std::env::var("MYT_DIARIZE_EMB").expect("MYT_DIARIZE_EMB");
        let rate = 16000usize;
        let mut samples = vec![0.0f32; rate * 12];
        for (i, s) in samples.iter_mut().enumerate() {
            let t = i as f32 / rate as f32;
            let hz = if (i / (rate * 2)) % 2 == 0 { 120.0 } else { 220.0 };
            *s = 0.15 * (2.0 * std::f32::consts::PI * hz * t).sin();
        }
        let spans = super::diarize(&seg, &emb, &samples, 16000, 2).expect("diarize");
        eprintln!("spans={spans:?}");
        assert!(!spans.is_empty());
        assert!(
            spans.iter().all(|s| s.confidence.is_finite()),
            "compute_confidence 应返回有限值，实际 {spans:?}"
        );
    }

    /// 90 分钟整集验收：读 16k/单声道/16bit WAV，跑完整分人，输出说话人数、
    /// 覆盖时长、切换次数和耗时。用 `MYT_DIARIZE_WAV` 指向样本；
    /// `MYT_DIARIZE_CLUSTERS=0` 测自动人数。
    #[test]
    #[ignore]
    fn diarize_90min_episode_profile() {
        let wav = std::env::var("MYT_DIARIZE_WAV").expect("MYT_DIARIZE_WAV");
        let seg = std::env::var("MYT_DIARIZE_SEG").expect("MYT_DIARIZE_SEG");
        let emb = std::env::var("MYT_DIARIZE_EMB").expect("MYT_DIARIZE_EMB");
        let rate = 16000i32;
        let bytes = std::fs::read(&wav).expect("read wav");
        let mut pos = 12usize;
        let mut data = None;
        let mut fmt_ok = false;
        while pos + 8 <= bytes.len() {
            let id = &bytes[pos..pos + 4];
            let size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().unwrap()) as usize;
            let body = pos + 8;
            if body + size > bytes.len() {
                break;
            }
            if id == b"fmt " {
                let channels = u16::from_le_bytes(bytes[body + 2..body + 4].try_into().unwrap());
                let sr = u32::from_le_bytes(bytes[body + 4..body + 8].try_into().unwrap());
                let bits = u16::from_le_bytes(bytes[body + 14..body + 16].try_into().unwrap());
                fmt_ok = channels == 1 && sr == rate as u32 && bits == 16;
            } else if id == b"data" {
                data = Some((body, size));
                break;
            }
            pos = body + size + (size & 1);
        }
        assert!(fmt_ok, "只接受 16k 单声道 16bit WAV");
        let (body, size) = data.expect("data chunk");
        let mut samples = Vec::with_capacity(size / 2);
        for i in (body..body + size).step_by(2) {
            samples.push(i16::from_le_bytes([bytes[i], bytes[i + 1]]) as f32 / 32768.0);
        }
        drop(bytes);
        let dur = samples.len() as f64 / rate as f64;
        if let Ok(v) = std::env::var("MYT_DIARIZE_EXPECT_SECS") {
            let expect: f64 = v.parse().expect("MYT_DIARIZE_EXPECT_SECS");
            assert!((dur - expect).abs() < 1.0, "音频应约 {expect} 秒，实际 {dur}");
        }
        eprintln!("loaded {} samples / {dur:.1}s", samples.len());

        let clusters: i32 = std::env::var("MYT_DIARIZE_CLUSTERS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(2);
        let t0 = std::time::Instant::now();
        let use_kmeans = clusters == 4
            && std::env::var("MYT_DIARIZE_KMEANS").as_deref() != Ok("0");
        let spans = if use_kmeans {
            crate::diarize_gmm::diarize_kmeans(&seg, &emb, &samples, rate, 4)
                .map(|(spans, _)| spans)
                .expect("diarize_kmeans")
        } else {
            super::diarize(&seg, &emb, &samples, rate, clusters).expect("diarize")
        };
        let elapsed = t0.elapsed();
        let speakers = spans.iter().map(|s| s.speaker).max().map(|m| m + 1).unwrap_or(0);
        let speech: f64 = spans.iter().map(|s| (s.end - s.start).max(0.0)).sum();
        let switches = spans.windows(2).filter(|w| w[0].speaker != w[1].speaker).count();
        let mut counts = std::collections::BTreeMap::new();
        let mut confs: std::collections::BTreeMap<i32, Vec<f32>> =
            std::collections::BTreeMap::new();
        for s in &spans {
            *counts.entry(s.speaker).or_insert(0usize) += 1;
            confs.entry(s.speaker).or_default().push(s.confidence);
        }
        let longest = spans.iter().map(|s| s.end - s.start).fold(0.0f64, f64::max);
        eprintln!(
            "spans={} speakers={speakers} speech={speech:.1}s switches={switches} longest={longest:.1}s elapsed={elapsed:?}",
            spans.len()
        );
        eprintln!("segments by speaker: {counts:?}");
        if std::env::var("MYT_DIARIZE_DUMP").is_ok() {
            for s in &spans {
                eprintln!(
                    "SEG {:.2}-{:.2} dur={:.2} S{} conf={:.3}",
                    s.start,
                    s.end,
                    s.end - s.start,
                    s.speaker,
                    s.confidence
                );
            }
        }
        for (spk, vals) in &confs {
            let mut sorted = vals.clone();
            sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
            let mean = vals.iter().sum::<f32>() / vals.len() as f32;
            let median = sorted[sorted.len() / 2];
            let low = vals.iter().filter(|v| **v < -0.5).count();
            eprintln!(
                "speaker {spk}: n={} mean={mean:.3} median={median:.3} min={:.3} max={:.3} low<-0.5={low}",
                vals.len(),
                sorted.first().copied().unwrap_or(0.0),
                sorted.last().copied().unwrap_or(0.0)
            );
        }
        assert!(!spans.is_empty(), "90 分钟样本不应没有分人结果");
        assert!(speakers >= 2, "样本应至少分出 2 人，实际 {speakers}");
        if clusters == 4 {
            assert_eq!(speakers, 4, "固定 4 人应恰好返回 4 个 speaker，实际 {speakers}");
            if use_kmeans {
                let min_count = counts.values().copied().min().unwrap_or(0);
                assert!(
                    min_count * 10 >= spans.len(),
                    "最小簇应至少占 10% 段数，实际 {counts:?}"
                );
                assert!(
                    switches * 4 <= spans.len() * 3,
                    "切换数应不超过段数的 75%，实际 {switches}/{}",
                    spans.len()
                );
            }
        }
    }
}
