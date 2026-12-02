#[derive(Clone, Debug)]
pub struct SpeakerSpan {
    pub start: f64,
    pub end: f64,
    pub speaker: i32,
    pub confidence: f32,
}

pub fn diarize(
    _seg_model: &str,
    _embedding: &str,
    _samples: &[f32],
    _sample_rate: i32,
    _num_clusters: i32,
) -> Result<Vec<SpeakerSpan>, String> {
    Err("当前平台不支持离线分人".into())
}
