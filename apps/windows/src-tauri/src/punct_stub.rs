pub struct Punct {
    _pin: std::marker::PhantomData<()>,
}

impl Punct {
    pub fn new(_model_dir: &str) -> Option<Punct> {
        None
    }

    pub fn add(&self, text: &str) -> String {
        text.to_string()
    }
}
