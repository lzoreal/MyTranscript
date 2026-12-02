//! 实验分支：对现有分人片段重新提取 embedding，用 GMM + BIC 选人数。
//!
//! 这个模块不改变默认路径。`diarize()` 仍按调用方人数/阈值走；
//! 只有显式调用 `diarize_gmm_bic()` 才会多跑一遍 embedding 和 GMM。

use std::collections::BTreeMap;
use std::ffi::{c_char, c_int, CString};

use crate::diarize::{diarize, SpeakerSpan};

#[repr(C)]
struct EmbeddingConfig {
    model: *const c_char,
    num_threads: c_int,
    debug: c_int,
    provider: *const c_char,
}

enum EmbeddingExtractor {}
enum OnlineStream {}

#[link(name = "sherpa-onnx-c-api")]
#[allow(clashing_extern_declarations)]
extern "C" {
    fn SherpaOnnxCreateSpeakerEmbeddingExtractor(
        config: *const EmbeddingConfig,
    ) -> *const EmbeddingExtractor;
    fn SherpaOnnxDestroySpeakerEmbeddingExtractor(p: *const EmbeddingExtractor);
    fn SherpaOnnxSpeakerEmbeddingExtractorDim(p: *const EmbeddingExtractor) -> c_int;
    fn SherpaOnnxSpeakerEmbeddingExtractorCreateStream(
        p: *const EmbeddingExtractor,
    ) -> *const OnlineStream;
    fn SherpaOnnxOnlineStreamAcceptWaveform(
        stream: *const OnlineStream,
        sample_rate: c_int,
        samples: *const f32,
        n: c_int,
    );
    fn SherpaOnnxOnlineStreamInputFinished(stream: *const OnlineStream);
    fn SherpaOnnxSpeakerEmbeddingExtractorIsReady(
        p: *const EmbeddingExtractor,
        s: *const OnlineStream,
    ) -> c_int;
    fn SherpaOnnxSpeakerEmbeddingExtractorComputeEmbedding(
        p: *const EmbeddingExtractor,
        s: *const OnlineStream,
    ) -> *const f32;
    fn SherpaOnnxSpeakerEmbeddingExtractorDestroyEmbedding(v: *const f32);
    fn SherpaOnnxDestroyOnlineStream(stream: *const OnlineStream);
}

/// GMM-BIC 选人报告，给测试/实验日志用。
#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct GmmBicReport {
    pub chosen_k: usize,
    pub bic: Vec<(usize, f64)>,
    pub embedded_segments: usize,
    pub embedded_windows: usize,
    pub total_segments: usize,
}

/// 固定 K 的 embedding 级 KMeans 报告。
#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct KmeansReport {
    pub k: usize,
    pub embedded_segments: usize,
    pub total_segments: usize,
}

/// 先按现有自动结果拿片段边界，再对每个片段提取 embedding 求均值，
/// L2 归一化后直接跑固定 K 的 KMeans。用于验证固定 4 人时 sherpa
/// FastClustering 的簇不平衡是否来自聚类算法本身。
pub fn diarize_kmeans(
    seg_model: &str,
    embedding_model: &str,
    samples: &[f32],
    sample_rate: i32,
    k: usize,
) -> Result<(Vec<SpeakerSpan>, KmeansReport), String> {
    if samples.is_empty() || k < 2 {
        return Ok((Vec::new(), KmeansReport {
            k,
            embedded_segments: 0,
            total_segments: 0,
        }));
    }
    // 用固定 K 的原始分段边界（而不是自动结果），避免自动过分裂带来的额外短段。
    let base = diarize(seg_model, embedding_model, samples, sample_rate, k as i32)?;
    let total_segments = base.len();
    if total_segments < k * 2 {
        return Ok((base, KmeansReport {
            k,
            embedded_segments: 0,
            total_segments,
        }));
    }
    let embeddings = if std::env::var("MYT_KMEANS_MULTI").as_deref() == Ok("1") {
        segment_embeddings(embedding_model, samples, &base)?
    } else {
        segment_embeddings_single(embedding_model, samples, &base)?
    };
    let mut data = Vec::new();
    let mut span_of = Vec::new();
    for (i, windows) in embeddings.iter().enumerate() {
        if windows.is_empty() {
            continue;
        }
        let dim = windows[0].len();
        let mut mean = vec![0.0f32; dim];
        for w in windows {
            for d in 0..dim {
                mean[d] += w[d];
            }
        }
        for v in &mut mean {
            *v /= windows.len() as f32;
        }
        data.push(normalize_f32(&mean));
        span_of.push(i);
    }
    let embedded_segments = data.len();
    if data.len() < k * 2 {
        return Ok((base, KmeansReport {
            k,
            embedded_segments,
            total_segments,
        }));
    }

    let labels = kmeans_labels(&data, k, 50);
    let mut seg_labels: Vec<Option<usize>> = vec![None; base.len()];
    for (wi, seg) in span_of.iter().enumerate() {
        seg_labels[*seg] = Some(labels[wi]);
    }
    for i in 0..seg_labels.len() {
        if seg_labels[i].is_some() {
            continue;
        }
        let mid = (base[i].start + base[i].end) * 0.5;
        let mut best_j = None;
        let mut best_d = f64::INFINITY;
        for j in 0..seg_labels.len() {
            if seg_labels[j].is_none() {
                continue;
            }
            let d = (mid - (base[j].start + base[j].end) * 0.5).abs();
            if d < best_d {
                best_d = d;
                best_j = Some(j);
            }
        }
        if let Some(j) = best_j {
            seg_labels[i] = seg_labels[j];
        }
    }

    let mut rename = BTreeMap::new();
    let mut out = Vec::with_capacity(base.len());
    for (i, span) in base.iter().enumerate() {
        let Some(raw) = seg_labels[i] else { continue };
        let next = rename.len();
        let id = *rename.entry(raw).or_insert(next);
        out.push(SpeakerSpan {
            start: span.start,
            end: span.end,
            speaker: id as i32,
            confidence: span.confidence,
        });
    }
    let out = drop_nested_without_confidence(out);
    Ok((out, KmeansReport {
        k,
        embedded_segments,
        total_segments,
    }))
}

/// 无置信度的段通常是重叠区域里的重复碎片；如果它还被更长的段完整包住，
/// 保留它只会制造一次假切换。只丢掉“无置信度 + 完全嵌套”的段。
fn drop_nested_without_confidence(spans: Vec<SpeakerSpan>) -> Vec<SpeakerSpan> {
    let mut keep = vec![true; spans.len()];
    for i in 0..spans.len() {
        if spans[i].confidence > -1.9 {
            continue;
        }
        for j in 0..spans.len() {
            if i == j {
                continue;
            }
            let longer = (spans[j].end - spans[j].start) > (spans[i].end - spans[i].start) + 1e-6;
            let contains =
                spans[j].start <= spans[i].start + 1e-6 && spans[j].end >= spans[i].end - 1e-6;
            if longer && contains {
                keep[i] = false;
                break;
            }
        }
    }
    spans
        .into_iter()
        .enumerate()
        .filter_map(|(i, s)| keep[i].then_some(s))
        .collect()
}

fn kmeans_labels(data: &[Vec<f32>], k: usize, iters: usize) -> Vec<usize> {
    let n = data.len();
    let seeds = [0usize, n / 4, n / 2, (3 * n) / 4, n - 1];
    let mut best: Option<(f32, Vec<usize>)> = None;
    for seed in seeds {
        let (labels, inertia) = kmeans_once(data, k, iters, seed);
        if best.as_ref().map(|b| inertia < b.0).unwrap_or(true) {
            best = Some((inertia, labels));
        }
    }
    best.map(|b| b.1).unwrap_or_else(|| vec![0; n])
}

fn kmeans_once(data: &[Vec<f32>], k: usize, iters: usize, seed_index: usize) -> (Vec<usize>, f32) {
    let n = data.len();
    let d = data[0].len();
    let mut centers = Vec::with_capacity(k);
    centers.push(data[seed_index.min(n - 1)].clone());
    while centers.len() < k {
        let mut best = 0usize;
        let mut best_d = -1.0f32;
        for (i, x) in data.iter().enumerate() {
            let dmin = centers
                .iter()
                .map(|c| cosine_dist2(x, c))
                .fold(f32::INFINITY, f32::min);
            if dmin > best_d {
                best_d = dmin;
                best = i;
            }
        }
        centers.push(data[best].clone());
    }
    let mut labels = vec![0usize; n];
    for _ in 0..iters {
        let mut changed = false;
        for (i, x) in data.iter().enumerate() {
            let mut best = 0usize;
            let mut best_d = f32::INFINITY;
            for (j, c) in centers.iter().enumerate() {
                let dist = cosine_dist2(x, c);
                if dist < best_d {
                    best_d = dist;
                    best = j;
                }
            }
            if labels[i] != best {
                labels[i] = best;
                changed = true;
            }
        }
        let mut sums = vec![vec![0.0f32; d]; k];
        let mut counts = vec![0usize; k];
        for (i, x) in data.iter().enumerate() {
            let j = labels[i];
            counts[j] += 1;
            for e in 0..d {
                sums[j][e] += x[e];
            }
        }
        for j in 0..k {
            if counts[j] == 0 {
                let far = data
                    .iter()
                    .enumerate()
                    .max_by(|(_, a), (_, b)| {
                        cosine_dist2(a, &centers[j]).total_cmp(&cosine_dist2(b, &centers[j]))
                    })
                    .map(|(i, _)| i)
                    .unwrap_or(0);
                centers[j] = data[far].clone();
                changed = true;
            } else {
                let inv = 1.0 / counts[j] as f32;
                for e in 0..d {
                    centers[j][e] = sums[j][e] * inv;
                }
            }
            centers[j] = normalize_f32(&centers[j]);
        }
        if !changed {
            break;
        }
    }
    let inertia = data
        .iter()
        .enumerate()
        .map(|(i, x)| cosine_dist2(x, &centers[labels[i]]).max(0.0))
        .sum::<f32>();
    (labels, inertia)
}

fn normalize_f32(v: &[f32]) -> Vec<f32> {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm > 1e-9 {
        v.iter().map(|x| x / norm).collect()
    } else {
        v.to_vec()
    }
}

fn cosine_dist2(a: &[f32], b: &[f32]) -> f32 {
    let dot: f32 = a.iter().zip(b.iter()).map(|(x, y)| x * y).sum();
    2.0 - 2.0 * dot
}

/// 先按现有自动阈值拿片段，再对每段重提 embedding，最后用 GMM BIC 重聚类。
/// 返回的 speaker 编号从 0 开始，按第一次出现顺序稳定重排。
pub fn diarize_gmm_bic(
    seg_model: &str,
    embedding_model: &str,
    samples: &[f32],
    sample_rate: i32,
) -> Result<(Vec<SpeakerSpan>, GmmBicReport), String> {
    if samples.is_empty() {
        return Ok((Vec::new(), GmmBicReport {
            chosen_k: 0,
            bic: Vec::new(),
            embedded_segments: 0,
            embedded_windows: 0,
            total_segments: 0,
        }));
    }
    // 先用现有自动结果拿“语音片段边界”；聚类标签会被下面的 GMM 覆盖。
    let base = diarize(seg_model, embedding_model, samples, sample_rate, 0)?;
    let total_segments = base.len();
    if total_segments < 6 {
        return Ok((base, GmmBicReport {
            chosen_k: 0,
            bic: Vec::new(),
            embedded_segments: 0,
            embedded_windows: 0,
            total_segments,
        }));
    }

    let embeddings = segment_embeddings(embedding_model, samples, &base)?;
    let embedded_segments = embeddings.iter().filter(|w| !w.is_empty()).count();
    let embedded_windows: usize = embeddings.iter().map(Vec::len).sum();
    if embedded_windows < 8 {
        return Ok((base, GmmBicReport {
            chosen_k: 0,
            bic: Vec::new(),
            embedded_segments,
            embedded_windows,
            total_segments,
        }));
    }
    let mut data = Vec::with_capacity(embedded_windows);
    let mut span_of_window = Vec::with_capacity(embedded_windows);
    for (i, windows) in embeddings.iter().enumerate() {
        for w in windows {
            data.push(normalize_embedding(w));
            span_of_window.push(i);
        }
    }
    let dim = data[0].len();
    let pca_dim = 8usize.min(dim).min(data.len().saturating_sub(1).max(1));
    let projected = pca_project(&data, pca_dim);
    let gmm_dim = projected.first().map(Vec::len).unwrap_or(dim);

    let min_k = 2usize;
    let max_k = 8usize.min(projected.len() / 4).max(min_k);
    let alpha = std::env::var("MYT_GMM_BIC_ALPHA")
        .ok()
        .and_then(|v| v.parse::<f64>().ok())
        .unwrap_or(0.85);
    let mut bic = Vec::new();
    let mut best: Option<(usize, Gmm, f64)> = None;
    for k in min_k..=max_k {
        if projected.len() < k * 2 {
            continue;
        }
        let gmm = Gmm::fit(&projected, k, gmm_dim, 50);
        let score = gmm.bic(&projected, alpha);
        bic.push((k, score));
        if best.as_ref().map(|b| score < b.2).unwrap_or(true) {
            best = Some((k, gmm, score));
        }
    }
    let Some((chosen_k, gmm, _)) = best else {
        return Ok((base, GmmBicReport {
            chosen_k: 0,
            bic,
            embedded_segments,
            embedded_windows,
            total_segments,
        }));
    };

    // 每个片段可能有多个滑动窗口；按窗口投票决定片段标签。
    let mut votes: Vec<BTreeMap<usize, usize>> = vec![BTreeMap::new(); base.len()];
    for (wi, x) in projected.iter().enumerate() {
        let spk = gmm.predict(x);
        *votes[span_of_window[wi]].entry(spk).or_insert(0) += 1;
    }
    let mut labels: Vec<Option<usize>> = votes
        .iter()
        .map(|v| v.iter().max_by_key(|(_, n)| **n).map(|(k, _)| *k))
        .collect();
    for i in 0..labels.len() {
        if labels[i].is_some() {
            continue;
        }
        let mid = (base[i].start + base[i].end) * 0.5;
        let mut best_j = None;
        let mut best_d = f64::INFINITY;
        for j in 0..labels.len() {
            let Some(_) = labels[j] else { continue };
            let d = (mid - (base[j].start + base[j].end) * 0.5).abs();
            if d < best_d {
                best_d = d;
                best_j = Some(j);
            }
        }
        if let Some(j) = best_j {
            labels[i] = labels[j];
        }
    }

    // 把 GMM 原始簇号按第一次出现重排，保证 S1/S2 稳定。
    let mut rename = BTreeMap::new();
    let mut out = Vec::with_capacity(base.len());
    for (i, span) in base.iter().enumerate() {
        let Some(raw) = labels[i] else { continue };
        let next = rename.len();
        let id = *rename.entry(raw).or_insert(next);
        out.push(SpeakerSpan {
            start: span.start,
            end: span.end,
            speaker: id as i32,
            confidence: span.confidence,
        });
    }
    Ok((out, GmmBicReport {
        chosen_k,
        bic,
        embedded_segments,
        embedded_windows,
        total_segments: base.len(),
    }))
}

/// 用幂迭代取前 k 个主成分；k 很小（8），比引入完整线性代数依赖轻。
fn pca_project(data: &[Vec<f64>], k: usize) -> Vec<Vec<f64>> {
    let n = data.len();
    let d = data[0].len();
    if k >= d || n < 2 {
        return data.to_vec();
    }
    let mean: Vec<f64> = (0..d)
        .map(|i| data.iter().map(|x| x[i]).sum::<f64>() / n as f64)
        .collect();
    let mut cov = vec![vec![0.0f64; d]; d];
    for x in data {
        for i in 0..d {
            let xi = x[i] - mean[i];
            for j in i..d {
                let v = xi * (x[j] - mean[j]);
                cov[i][j] += v;
                if i != j {
                    cov[j][i] += v;
                }
            }
        }
    }
    for i in 0..d {
        for j in 0..d {
            cov[i][j] /= n as f64;
        }
    }

    let mut comps: Vec<Vec<f64>> = Vec::with_capacity(k);
    for c in 0..k {
        let mut v: Vec<f64> = (0..d)
            .map(|i| 1.0 + (i as f64 + c as f64 * 3.0) * 0.001)
            .collect();
        for prev in &comps {
            let dot: f64 = v.iter().zip(prev.iter()).map(|(a, b)| a * b).sum();
            for i in 0..d {
                v[i] -= dot * prev[i];
            }
        }
        let mut norm = v.iter().map(|x| x * x).sum::<f64>().sqrt();
        if norm < 1e-12 {
            break;
        }
        for i in 0..d {
            v[i] /= norm;
        }
        for _ in 0..80 {
            let mut w = vec![0.0f64; d];
            for i in 0..d {
                let mut s = 0.0;
                for j in 0..d {
                    s += cov[i][j] * v[j];
                }
                w[i] = s;
            }
            for prev in &comps {
                let dot: f64 = w.iter().zip(prev.iter()).map(|(a, b)| a * b).sum();
                for i in 0..d {
                    w[i] -= dot * prev[i];
                }
            }
            norm = w.iter().map(|x| x * x).sum::<f64>().sqrt();
            if norm < 1e-12 {
                break;
            }
            for i in 0..d {
                v[i] = w[i] / norm;
            }
        }
        comps.push(v);
    }
    let mut out = Vec::with_capacity(n);
    for x in data {
        let mut p = Vec::with_capacity(comps.len());
        for comp in &comps {
            let dot: f64 = comp
                .iter()
                .enumerate()
                .map(|(i, v)| (x[i] - mean[i]) * v)
                .sum();
            p.push(dot);
        }
        out.push(p);
    }
    out
}

/// 只为每个片段取一个中心窗；用于固定 K 的低成本对比。
fn segment_embeddings_single(
    model: &str,
    samples: &[f32],
    spans: &[SpeakerSpan],
) -> Result<Vec<Vec<Vec<f32>>>, String> {
    let model = CString::new(model).map_err(|e| e.to_string())?;
    let provider = CString::new("cpu").unwrap();
    let config = EmbeddingConfig {
        model: model.as_ptr(),
        num_threads: 2,
        debug: 0,
        provider: provider.as_ptr(),
    };
    let mut out = Vec::with_capacity(spans.len());
    unsafe {
        let ex = SherpaOnnxCreateSpeakerEmbeddingExtractor(&config);
        if ex.is_null() {
            return Err("说话人 embedding 模型加载失败".into());
        }
        let dim = SherpaOnnxSpeakerEmbeddingExtractorDim(ex);
        if dim <= 0 {
            SherpaOnnxDestroySpeakerEmbeddingExtractor(ex);
            return Err("说话人 embedding 维度无效".into());
        }
        for span in spans {
            let dur = span.end - span.start;
            let mut windows = Vec::new();
            if dur >= 0.4 {
                let (a, b) = if dur <= 1.8 {
                    (span.start, span.end)
                } else {
                    let mid = (span.start + span.end) * 0.5;
                    ((mid - 0.6).max(span.start), (mid + 0.6).min(span.end))
                };
                if let Some(v) = embedding_window(ex, samples, a, b, dim) {
                    windows.push(v);
                }
            }
            out.push(windows);
        }
        SherpaOnnxDestroySpeakerEmbeddingExtractor(ex);
    }
    Ok(out)
}

/// 对每个片段按 1.2 秒窗 / 0.6 秒步长重提 embedding；太短或 extractor 未 ready 的窗跳过。
fn segment_embeddings(
    model: &str,
    samples: &[f32],
    spans: &[SpeakerSpan],
) -> Result<Vec<Vec<Vec<f32>>>, String> {
    let model = CString::new(model).map_err(|e| e.to_string())?;
    let provider = CString::new("cpu").unwrap();
    let config = EmbeddingConfig {
        model: model.as_ptr(),
        num_threads: 2,
        debug: 0,
        provider: provider.as_ptr(),
    };
    let mut out = Vec::with_capacity(spans.len());
    unsafe {
        let ex = SherpaOnnxCreateSpeakerEmbeddingExtractor(&config);
        if ex.is_null() {
            return Err("说话人 embedding 模型加载失败".into());
        }
        let dim = SherpaOnnxSpeakerEmbeddingExtractorDim(ex);
        if dim <= 0 {
            SherpaOnnxDestroySpeakerEmbeddingExtractor(ex);
            return Err("说话人 embedding 维度无效".into());
        }
        for span in spans {
            let mut windows = Vec::new();
            let dur = span.end - span.start;
            if dur >= 0.4 {
                if dur <= 1.8 {
                    if let Some(v) = embedding_window(ex, samples, span.start, span.end, dim) {
                        windows.push(v);
                    }
                } else {
                    let mut a = span.start;
                    while a + 0.4 < span.end {
                        let b = (a + 1.2).min(span.end);
                        if b - a >= 0.4 {
                            if let Some(v) = embedding_window(ex, samples, a, b, dim) {
                                windows.push(v);
                            }
                        }
                        a += 0.6;
                    }
                }
            }
            out.push(windows);
        }
        SherpaOnnxDestroySpeakerEmbeddingExtractor(ex);
    }
    Ok(out)
}

unsafe fn embedding_window(
    ex: *const EmbeddingExtractor,
    samples: &[f32],
    start: f64,
    end: f64,
    dim: i32,
) -> Option<Vec<f32>> {
    let start = (start * 16000.0).floor().max(0.0) as usize;
    let end = (end * 16000.0).ceil().max(0.0) as usize;
    let start = start.min(samples.len());
    let end = end.min(samples.len());
    if end <= start + 6400 {
        return None;
    }
    let stream = SherpaOnnxSpeakerEmbeddingExtractorCreateStream(ex);
    if stream.is_null() {
        return None;
    }
    SherpaOnnxOnlineStreamAcceptWaveform(
        stream,
        16000,
        samples[start..end].as_ptr(),
        (end - start) as c_int,
    );
    SherpaOnnxOnlineStreamInputFinished(stream);
    if SherpaOnnxSpeakerEmbeddingExtractorIsReady(ex, stream) == 0 {
        SherpaOnnxDestroyOnlineStream(stream);
        return None;
    }
    let v = SherpaOnnxSpeakerEmbeddingExtractorComputeEmbedding(ex, stream);
    if v.is_null() {
        SherpaOnnxDestroyOnlineStream(stream);
        return None;
    }
    let mut emb = Vec::with_capacity(dim as usize);
    for i in 0..dim as usize {
        emb.push(*v.add(i));
    }
    SherpaOnnxSpeakerEmbeddingExtractorDestroyEmbedding(v);
    SherpaOnnxDestroyOnlineStream(stream);
    Some(emb)
}

#[derive(Clone, Debug)]
struct Gmm {
    weights: Vec<f64>,
    means: Vec<Vec<f64>>,
    /// 8 维 PCA 空间里用满协方差；这样 BIC 的参数惩罚和 sklearn 的
    /// `covariance_type="full"` 一致，避免对角协方差在低维空间过度分裂。
    chols: Vec<Vec<Vec<f64>>>,
    logdets: Vec<f64>,
}

impl Gmm {
    fn fit(data: &[Vec<f64>], k: usize, dim: usize, max_iter: usize) -> Self {
        let n = data.len();
        let mut means = kmeans(data, k, 20);
        let global_mean: Vec<f64> = (0..dim)
            .map(|d| data.iter().map(|x| x[d]).sum::<f64>() / n as f64)
            .collect();
        let mut global_cov = vec![vec![0.0f64; dim]; dim];
        for x in data {
            for i in 0..dim {
                let xi = x[i] - global_mean[i];
                for j in i..dim {
                    let v = xi * (x[j] - global_mean[j]);
                    global_cov[i][j] += v;
                    if i != j {
                        global_cov[j][i] += v;
                    }
                }
            }
        }
        for i in 0..dim {
            for j in 0..dim {
                global_cov[i][j] /= n as f64;
                if i == j {
                    global_cov[i][j] += 1e-4;
                }
            }
        }
        let mut covs = vec![global_cov.clone(); k];
        let mut chols = Vec::with_capacity(k);
        let mut logdets = Vec::with_capacity(k);
        for cov in &covs {
            let (chol, logdet) = cholesky_with_jitter(cov, 1e-6).expect("global covariance");
            chols.push(chol);
            logdets.push(logdet);
        }
        let mut weights = vec![1.0 / k as f64; k];
        let mut prev_ll = f64::NEG_INFINITY;
        for _ in 0..max_iter {
            let mut gamma = vec![vec![0.0f64; k]; n];
            let mut ll = 0.0f64;
            for (i, x) in data.iter().enumerate() {
                let mut logs = Vec::with_capacity(k);
                for j in 0..k {
                    logs.push(component_log_prob(
                        weights[j],
                        &means[j],
                        &chols[j],
                        logdets[j],
                        x,
                        dim,
                    ));
                }
                let m = logs.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                let sum = logs.iter().map(|v| (v - m).exp()).sum::<f64>();
                let lse = m + sum.ln();
                ll += lse;
                for j in 0..k {
                    gamma[i][j] = (logs[j] - lse).exp();
                }
            }
            for j in 0..k {
                let nk: f64 = gamma.iter().map(|g| g[j]).sum();
                if nk < 1e-6 {
                    let mut far = 0usize;
                    let mut far_d = -1.0;
                    for (i, x) in data.iter().enumerate() {
                        let d = means
                            .iter()
                            .map(|m| dist2(x, m))
                            .fold(f64::INFINITY, f64::min);
                        if d > far_d {
                            far_d = d;
                            far = i;
                        }
                    }
                    means[j] = data[far].clone();
                    covs[j] = global_cov.clone();
                    let (chol, logdet) =
                        cholesky_with_jitter(&covs[j], 1e-6).expect("reseed covariance");
                    chols[j] = chol;
                    logdets[j] = logdet;
                    weights[j] = 1.0 / k as f64;
                    continue;
                }
                weights[j] = nk / n as f64;
                let mut mean = vec![0.0; dim];
                for i in 0..n {
                    for d in 0..dim {
                        mean[d] += gamma[i][j] * data[i][d];
                    }
                }
                for d in 0..dim {
                    mean[d] /= nk;
                }
                let mut cov = vec![vec![0.0f64; dim]; dim];
                for i in 0..n {
                    for a in 0..dim {
                        let da = data[i][a] - mean[a];
                        for b in a..dim {
                            let v = gamma[i][j] * da * (data[i][b] - mean[b]);
                            cov[a][b] += v;
                            if a != b {
                                cov[b][a] += v;
                            }
                        }
                    }
                }
                for a in 0..dim {
                    for b in 0..dim {
                        cov[a][b] /= nk;
                        if a == b {
                            cov[a][b] += 1e-4;
                        }
                    }
                }
                means[j] = mean;
                covs[j] = cov;
                let (chol, logdet) =
                    cholesky_with_jitter(&covs[j], 1e-6).expect("component covariance");
                chols[j] = chol;
                logdets[j] = logdet;
            }
            if (ll - prev_ll).abs() < 1e-8 {
                break;
            }
            prev_ll = ll;
        }
        Self {
            weights,
            means,
            chols,
            logdets,
        }
    }

    fn log_likelihood(&self, x: &[f64]) -> f64 {
        let mut logs = Vec::with_capacity(self.weights.len());
        for j in 0..self.weights.len() {
            logs.push(component_log_prob(
                self.weights[j],
                &self.means[j],
                &self.chols[j],
                self.logdets[j],
                x,
                x.len(),
            ));
        }
        let m = logs.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        m + logs.iter().map(|v| (v - m).exp()).sum::<f64>().ln()
    }

    fn predict(&self, x: &[f64]) -> usize {
        let mut best = 0usize;
        let mut best_v = f64::NEG_INFINITY;
        for j in 0..self.weights.len() {
            let v = component_log_prob(
                self.weights[j],
                &self.means[j],
                &self.chols[j],
                self.logdets[j],
                x,
                x.len(),
            );
            if v > best_v {
                best_v = v;
                best = j;
            }
        }
        best
    }

    fn bic(&self, data: &[Vec<f64>], alpha: f64) -> f64 {
        let dim = data[0].len();
        let ll: f64 = data.iter().map(|x| self.log_likelihood(x)).sum();
        let p = (self.weights.len() * (dim + dim * (dim + 1) / 2 + 1)) as f64 - 1.0;
        -2.0 * ll + alpha * p * (data.len() as f64).ln()
    }
}

fn component_log_prob(
    weight: f64,
    mean: &[f64],
    chol: &[Vec<f64>],
    logdet: f64,
    x: &[f64],
    dim: usize,
) -> f64 {
    let mut diff = vec![0.0f64; dim];
    for i in 0..dim {
        diff[i] = x[i] - mean[i];
    }
    let mut y = vec![0.0f64; dim];
    let mut mahal = 0.0f64;
    for i in 0..dim {
        let mut s = diff[i];
        for k in 0..i {
            s -= chol[i][k] * y[k];
        }
        y[i] = s / chol[i][i];
        mahal += y[i] * y[i];
    }
    weight.max(1e-12).ln()
        - 0.5 * (dim as f64 * (2.0 * std::f64::consts::PI).ln() + logdet + mahal)
}

fn cholesky_with_jitter(a: &[Vec<f64>], mut jitter: f64) -> Option<(Vec<Vec<f64>>, f64)> {
    for _ in 0..8 {
        let mut m = a.to_vec();
        for i in 0..m.len() {
            m[i][i] += jitter;
        }
        let d = m.len();
        let mut l = vec![vec![0.0f64; d]; d];
        let mut ok = true;
        for i in 0..d {
            for j in 0..=i {
                let mut s = m[i][j];
                for k in 0..j {
                    s -= l[i][k] * l[j][k];
                }
                if i == j {
                    if s <= 1e-12 {
                        ok = false;
                        break;
                    }
                    l[i][j] = s.sqrt();
                } else {
                    l[i][j] = s / l[j][j];
                }
            }
            if !ok {
                break;
            }
        }
        if ok {
            let logdet = 2.0 * (0..d).map(|i| l[i][i].ln()).sum::<f64>();
            return Some((l, logdet));
        }
        jitter *= 10.0;
    }
    None
}

fn kmeans(data: &[Vec<f64>], k: usize, iters: usize) -> Vec<Vec<f64>> {
    let d = data[0].len();
    let mut centers = Vec::with_capacity(k);
    centers.push(data[0].clone());
    while centers.len() < k {
        let mut best = 0usize;
        let mut best_d = -1.0;
        for (i, x) in data.iter().enumerate() {
            let dmin = centers.iter().map(|c| dist2(x, c)).fold(f64::INFINITY, f64::min);
            if dmin > best_d {
                best_d = dmin;
                best = i;
            }
        }
        centers.push(data[best].clone());
    }
    for _ in 0..iters {
        let mut sums = vec![vec![0.0; d]; k];
        let mut counts = vec![0usize; k];
        for x in data {
            let mut best = 0usize;
            let mut best_d = f64::INFINITY;
            for (j, c) in centers.iter().enumerate() {
                let dd = dist2(x, c);
                if dd < best_d {
                    best_d = dd;
                    best = j;
                }
            }
            counts[best] += 1;
            for i in 0..d {
                sums[best][i] += x[i];
            }
        }
        for j in 0..k {
            if counts[j] > 0 {
                for i in 0..d {
                    centers[j][i] = sums[j][i] / counts[j] as f64;
                }
            } else {
                let mut far = 0usize;
                let mut far_d = -1.0;
                for (i, x) in data.iter().enumerate() {
                    let dd = centers.iter().map(|c| dist2(x, c)).fold(f64::INFINITY, f64::min);
                    if dd > far_d {
                        far_d = dd;
                        far = i;
                    }
                }
                centers[j] = data[far].clone();
            }
        }
    }
    centers
}

fn normalize_embedding(v: &[f32]) -> Vec<f64> {
    let mut x: Vec<f64> = v.iter().map(|&f| f as f64).collect();
    let norm = x.iter().map(|v| v * v).sum::<f64>().sqrt();
    if norm > 1e-9 {
        for v in &mut x {
            *v /= norm;
        }
    }
    x
}

fn dist2(a: &[f64], b: &[f64]) -> f64 {
    a.iter()
        .zip(b.iter())
        .map(|(x, y)| (x - y) * (x - y))
        .sum()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_wav_16k(path: &str) -> Vec<f32> {
        let bytes = std::fs::read(path).expect("read wav");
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
                fmt_ok = channels == 1 && sr == 16000 && bits == 16;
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
        samples
    }

    #[test]
    fn gmm_bic_prefers_three_well_separated_blobs() {
        let mut data = Vec::new();
        for c in 0..3 {
            for i in 0..30 {
                let t = i as f64 / 30.0;
                data.push(vec![
                    c as f64 * 5.0 + t * 0.1,
                    c as f64 * 5.0 - t * 0.1,
                    c as f64 * 5.0 + 0.2,
                ]);
            }
        }
        let mut best = (0usize, f64::INFINITY);
        for k in 2..=5 {
            let g = Gmm::fit(&data, k, 3, 40);
            let b = g.bic(&data, 1.0);
            if b < best.1 {
                best = (k, b);
            }
        }
        assert_eq!(best.0, 3, "BIC 应选 3 簇，实际 {:?}", best);
    }

    #[test]
    fn drop_nested_without_confidence_keeps_confident_short_segment() {
        let spans = vec![
            crate::diarize::SpeakerSpan { start: 0.0, end: 10.0, speaker: 3, confidence: 0.2 },
            crate::diarize::SpeakerSpan { start: 2.0, end: 4.0, speaker: 1, confidence: -2.0 },
            crate::diarize::SpeakerSpan { start: 6.0, end: 8.0, speaker: 2, confidence: 0.1 },
        ];
        let out = super::drop_nested_without_confidence(spans);
        assert_eq!(out.len(), 2, "只应丢掉无置信度的嵌套段：{out:?}");
        assert!(out.iter().any(|s| s.speaker == 2), "有置信度的短段应保留");
    }

    #[test]
    fn kmeans_separates_four_blobs() {
        let mut data = Vec::new();
        for c in 0..4 {
            for i in 0..20 {
                let t = i as f32 / 20.0;
                let mut v = vec![0.0f32; 8];
                v[c] = 1.0;
                v[(c + 1) % 8] = t;
                v[(c + 2) % 8] = 0.1;
                data.push(super::normalize_f32(&v));
            }
        }
        let labels = super::kmeans_labels(&data, 4, 30);
        let mut counts = [0usize; 4];
        for l in labels {
            counts[l] += 1;
        }
        assert!(counts.iter().all(|c| *c == 20), "四簇应各 20 段，实际 {counts:?}");
    }

    #[test]
    #[ignore]
    fn kmeans_profile() {
        let wav = std::env::var("MYT_DIARIZE_WAV").expect("MYT_DIARIZE_WAV");
        let seg = std::env::var("MYT_DIARIZE_SEG").expect("MYT_DIARIZE_SEG");
        let emb = std::env::var("MYT_DIARIZE_EMB").expect("MYT_DIARIZE_EMB");
        let k = std::env::var("MYT_KMEANS_CLUSTERS")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(4);
        let samples = read_wav_16k(&wav);
        let t0 = std::time::Instant::now();
        let (spans, report) =
            super::diarize_kmeans(&seg, &emb, &samples, 16000, k).expect("diarize_kmeans");
        let elapsed = t0.elapsed();
        let speakers = spans.iter().map(|s| s.speaker).max().map(|m| m + 1).unwrap_or(0);
        let switches = spans.windows(2).filter(|w| w[0].speaker != w[1].speaker).count();
        let speech: f64 = spans.iter().map(|s| (s.end - s.start).max(0.0)).sum();
        let mut counts = BTreeMap::new();
        for s in &spans {
            *counts.entry(s.speaker).or_insert(0usize) += 1;
        }
        eprintln!(
            "kmeans chosen_k={} embedded={}/{} spans={} speakers={} switches={} speech={speech:.1}s elapsed={elapsed:?}",
            report.k,
            report.embedded_segments,
            report.total_segments,
            spans.len(),
            speakers,
            switches
        );
        eprintln!("segments by speaker: {counts:?}");
        assert_eq!(speakers as usize, k, "固定 K 应返回 K 个 speaker");
    }

    #[test]
    #[ignore]
    fn gmm_bic_profile() {
        let wav = std::env::var("MYT_DIARIZE_WAV").expect("MYT_DIARIZE_WAV");
        let seg = std::env::var("MYT_DIARIZE_SEG").expect("MYT_DIARIZE_SEG");
        let emb = std::env::var("MYT_DIARIZE_EMB").expect("MYT_DIARIZE_EMB");
        let samples = read_wav_16k(&wav);
        let dur = samples.len() as f64 / 16000.0;
        if let Ok(v) = std::env::var("MYT_DIARIZE_EXPECT_SECS") {
            let expect: f64 = v.parse().expect("MYT_DIARIZE_EXPECT_SECS");
            assert!((dur - expect).abs() < 1.0, "音频应约 {expect} 秒，实际 {dur}");
        }
        eprintln!("loaded {} samples / {dur:.1}s", samples.len());
        let t0 = std::time::Instant::now();
        let (spans, report) = diarize_gmm_bic(&seg, &emb, &samples, 16000).expect("diarize_gmm_bic");
        let elapsed = t0.elapsed();
        let speakers = spans.iter().map(|s| s.speaker).max().map(|m| m + 1).unwrap_or(0);
        let mut counts = BTreeMap::new();
        for s in &spans {
            *counts.entry(s.speaker).or_insert(0usize) += 1;
        }
        eprintln!(
            "gmm-bic chosen_k={} embedded={}/{} windows={} spans={} speakers={} elapsed={elapsed:?}",
            report.chosen_k,
            report.embedded_segments,
            report.total_segments,
            report.embedded_windows,
            spans.len(),
            speakers
        );
        for (k, b) in &report.bic {
            eprintln!("  K={k} BIC={b:.2}");
        }
        eprintln!("segments by speaker: {counts:?}");
        assert!(!spans.is_empty(), "GMM-BIC 不应返回空结果");
    }
}
