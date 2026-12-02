//! 非 Windows 平台没有随包 sherpa DLL，调用方会回退到能量 VAD。
pub fn regions(_model_path: &str, _samples: &[f32], _rate: i32) -> Vec<(f64, f64)> {
    Vec::new()
}

/// 与 Windows 版保持同一份线性重采样；分人模型默认关闭，但编排代码仍会调用它。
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
