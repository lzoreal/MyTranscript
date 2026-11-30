pub struct ModelSpec {
    pub kind: String,
    pub encoder: String,
    pub decoder: String,
    pub joiner: String,
}

pub struct Asr {
    _pin: std::marker::PhantomData<()>,
}

const NO_ASR: &str = "安卓版未内置本地 ASR 引擎";

impl Asr {
    pub fn new(_model_dir: &str, _threads: i32) -> Result<Asr, String> {
        Err(NO_ASR.into())
    }

    pub fn feed(&self, _samples: &[f32], _sample_rate: i32) {}

    pub fn result(&self) -> Result<String, String> {
        Err(NO_ASR.into())
    }

    pub fn reset(&self) {}

    pub fn ready(&self) -> bool {
        false
    }

    pub fn drain(&self) -> Result<String, String> {
        Err(NO_ASR.into())
    }
}
