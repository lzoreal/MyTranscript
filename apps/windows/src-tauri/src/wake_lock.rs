//! 安卓熄屏续转：整集预转写期间持一把 PARTIAL_WAKE_LOCK。
//!
//! 实测（MuMu / Android 15）不持锁时熄屏约 7 秒后 CPU 入睡，转写停在原地，
//! 亮屏才继续——断点不丢但整集白等。这里只做一件事：进出各一次 acquire/release，
//! 失败不阻断转写（拿不到锁最多退回旧行为）。

use std::sync::Mutex;

use jni::objects::{GlobalRef, JObject, JValue};
use jni::JavaVM;

/// PowerManager.PARTIAL_WAKE_LOCK
const PARTIAL_WAKE_LOCK: i32 = 1;

static LOCK: Mutex<Option<GlobalRef>> = Mutex::new(None);

/// 借一次 JNI 环境干活：JavaVM 只在这一层存在，不往外返回借用。
fn with_env<R>(f: impl FnOnce(&mut jni::JNIEnv) -> Result<R, String>) -> Result<R, String> {
    let ctx = ndk_context::android_context();
    // SAFETY: Tauri 的安卓运行时启动时初始化了 JavaVM 与 Activity 全局引用。
    let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) }.map_err(|e| format!("拿不到 JavaVM：{e}"))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|e| format!("挂载 JNI 线程失败：{e}"))?;
    f(&mut env)
}

fn try_acquire() -> Result<(), String> {
    let ctx = ndk_context::android_context();
    let global = with_env(|env| {
        // SAFETY: 同上，context 是 Activity 的全局引用，生命周期长于本次调用。
        let context = unsafe { JObject::from_raw(ctx.context().cast()) };
        let service = env.new_string("power").map_err(|e| e.to_string())?;
        let pm = env
            .call_method(
                &context,
                "getSystemService",
                "(Ljava/lang/String;)Ljava/lang/Object;",
                &[JValue::Object(&service)],
            )
            .and_then(|v| v.l())
            .map_err(|e| format!("getSystemService 失败：{e}"))?;
        let tag = env.new_string("MyTranscript:asr").map_err(|e| e.to_string())?;
        let lock = env
            .call_method(
                &pm,
                "newWakeLock",
                "(ILjava/lang/String;)Landroid/os/PowerManager$WakeLock;",
                &[JValue::Int(PARTIAL_WAKE_LOCK), JValue::Object(&tag)],
            )
            .and_then(|v| v.l())
            .map_err(|e| format!("newWakeLock 失败：{e}"))?;
        env.call_method(&lock, "setReferenceCounted", "(Z)V", &[JValue::Bool(0)])
            .map_err(|e| format!("setReferenceCounted 失败：{e}"))?;
        env.call_method(&lock, "acquire", "()V", &[])
            .map_err(|e| format!("acquire 失败：{e}"))?;
        env.new_global_ref(&lock).map_err(|e| e.to_string())
    })?;
    let mut slot = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    *slot = Some(global);
    Ok(())
}

pub fn acquire() {
    if let Err(e) = try_acquire() {
        eprintln!("[wake] {e}");
    }
}

pub fn release() {
    let global = {
        let mut slot = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        slot.take()
    };
    let Some(global) = global else { return };
    let _ = with_env(|env| {
        env.call_method(&global, "release", "()V", &[])
            .map_err(|e| e.to_string())?;
        Ok(())
    });
}
