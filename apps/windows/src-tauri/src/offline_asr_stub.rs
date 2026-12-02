// 非 Windows 端的占位：Android/iOS 还没有离线 sherpa 链接，先保证代码可编译。
// 真正的 Android 实现见 docs/android-本地转写改造清单.md。

pub struct OfflineAsr;

impl OfflineAsr {
    pub fn new(_model_dir: &str, _threads: i32, _language: &str) -> Result<OfflineAsr, String> {
        Err("当前平台还没有离线 ASR 引擎".into())
    }

    pub fn recognize(&self, _samples: &[f32], _sample_rate: i32) -> Result<String, String> {
        Err("当前平台还没有离线 ASR 引擎".into())
    }
}

pub fn is_offline_model(_model_dir: &str) -> bool {
    false
}
