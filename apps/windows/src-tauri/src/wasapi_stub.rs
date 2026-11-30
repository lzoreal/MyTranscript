use std::vec::Vec;

pub struct AudioSessionInfo {
    pub pid: u32,
    pub name: String,
    pub active: bool,
}

pub struct Capture {
    pub device_id: String,
    pub pid: u32,
}

pub fn trace_on() -> bool {
    false
}

pub fn audio_sessions() -> Result<Vec<AudioSessionInfo>, String> {
    Err("当前平台不支持系统内录".into())
}

pub fn default_render_id() -> Result<String, String> {
    Err("当前平台没有默认渲染设备".into())
}

impl Capture {
    pub fn open() -> Result<Capture, String> {
        Err("当前平台不支持系统内录".into())
    }

    pub fn open_process(_pid: u32) -> Result<Capture, String> {
        Err("当前平台不支持系统内录".into())
    }

    pub fn pump(&mut self, _out: &mut Vec<f32>) -> Result<usize, String> {
        Err("当前平台不支持系统内录".into())
    }

    pub fn stop(&self) {}
}
