//! 安卓侧的两条桥：整集转写的前台服务、以及「把音频弄进来」的导入入口。
//!
//! 这两件事都需要 Kotlin 侧的 Activity / Service，所以模板放在
//! `apps/windows/android-overlay/kotlin/`，由 `scripts/patch_android.py` 打进 gen/android。
//!
//! 失败一律只打印，不影响转写本身（和 wake_lock 同一原则）。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use jni::objects::JObject;
use jni::objects::JValue;
use jni::JavaVM;

/// `Intent.setClassName` 要的是 Java 点号写法，不是 JNI 用的斜杠写法。
const SERVICE_CLASS: &str = "com.myt.transcript.desktop.TranscribeService";
const IMPORT_BRIDGE: &str = "com/myt/transcript/desktop/ImportBridge";

/// 与 TranscribeService.kt 里的常量逐字一致。
const ACTION_START: &str = "com.myt.transcript.desktop.FG_START";
const ACTION_PROGRESS: &str = "com.myt.transcript.desktop.FG_PROGRESS";
const ACTION_STOP: &str = "com.myt.transcript.desktop.FG_STOP";
const EXTRA_TEXT: &str = "com.myt.transcript.desktop.FG_TEXT";

/// 服务是否在跑：只在跑的时候才推进度，避免通知被后到的进度重新拉起来。
static SERVICE_ON: AtomicBool = AtomicBool::new(false);
static LAST_NOTIFY: Mutex<Option<(String, Instant)>> = Mutex::new(None);
/// 通知一秒刷一次太吵，压到 6 秒；进度本身仍由 UI 侧实时读状态。
const NOTIFY_EVERY: Duration = Duration::from_secs(6);

fn with_env<R>(f: impl FnOnce(&mut jni::JNIEnv) -> Result<R, String>) -> Result<R, String> {
    let ctx = ndk_context::android_context();
    // SAFETY: Tauri 的安卓运行时启动时初始化了 JavaVM 与 Activity 全局引用。
    let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) }
        .map_err(|e| format!("拿不到 JavaVM：{e}"))?;
    let mut env = vm
        .attach_current_thread()
        .map_err(|e| format!("挂载 JNI 线程失败：{e}"))?;
    f(&mut env)
}

fn build_intent<'a>(
    env: &mut jni::JNIEnv<'a>,
    ctx: &JObject<'a>,
    action: &str,
    text: Option<&str>,
) -> Result<JObject<'a>, String> {
    let intent = env
        .new_object("android/content/Intent", "()V", &[])
        .map_err(|e| format!("new Intent 失败：{e}"))?;
    let class = env
        .new_string(SERVICE_CLASS)
        .map_err(|e| e.to_string())?;
    env.call_method(
        &intent,
        "setClassName",
        "(Landroid/content/Context;Ljava/lang/String;)Landroid/content/Intent;",
        &[JValue::Object(ctx), JValue::Object(&class)],
    )
    .map_err(|e| format!("setClassName 失败：{e}"))?;
    let act = env.new_string(action).map_err(|e| e.to_string())?;
    env.call_method(
        &intent,
        "setAction",
        "(Ljava/lang/String;)Landroid/content/Intent;",
        &[JValue::Object(&act)],
    )
    .map_err(|e| format!("setAction 失败：{e}"))?;
    if let Some(text) = text {
        let key = env.new_string(EXTRA_TEXT).map_err(|e| e.to_string())?;
        let value = env.new_string(text).map_err(|e| e.to_string())?;
        env.call_method(
            &intent,
            "putExtra",
            "(Ljava/lang/String;Ljava/lang/String;)Landroid/content/Intent;",
            &[JValue::Object(&key), JValue::Object(&value)],
        )
        .map_err(|e| format!("putExtra 失败：{e}"))?;
    }
    Ok(intent)
}

fn sdk_int(env: &mut jni::JNIEnv) -> i32 {
    env.get_static_field("android/os/Build$VERSION", "SDK_INT", "I")
        .ok()
        .and_then(|v| v.i().ok())
        .unwrap_or(0)
}

fn hhmmss(seconds: f64) -> String {
    let total = if seconds.is_finite() && seconds > 0.0 {
        seconds.round() as u64
    } else {
        0
    };
    format!("{:02}:{:02}:{:02}", total / 3600, (total / 60) % 60, total % 60)
}

/// 起前台服务。Android 12+ 只允许前台应用起，而这里总在用户点「整集预转写」之后调用。
pub fn start_service(text: &str) {
    SERVICE_ON.store(true, Ordering::SeqCst);
    let result = with_env(|env| {
        let raw = ndk_context::android_context().context();
        // SAFETY: context 是 Activity 的全局引用，生命周期长于本次调用。
        let ctx = unsafe { JObject::from_raw(raw.cast()) };
        let intent = build_intent(env, &ctx, ACTION_START, Some(text))?;
        let method = if sdk_int(env) >= 26 {
            "startForegroundService"
        } else {
            "startService"
        };
        env.call_method(
            &ctx,
            method,
            "(Landroid/content/Intent;)Landroid/content/ComponentName;",
            &[JValue::Object(&intent)],
        )
        .map_err(|e| format!("{method} 失败：{e}"))?;
        Ok(())
    });
    if let Err(e) = result {
        eprintln!("[fg] {e}");
    }
}

/// 推一次进度（内部按 6 秒节流）。
pub fn progress(done: f64, total: f64, pct: f32) {
    if !SERVICE_ON.load(Ordering::SeqCst) {
        return;
    }
    let text = if total > 0.0 {
        format!(
            "整集转写 {:.0}% · {} / {}",
            pct,
            hhmmss(done),
            hhmmss(total)
        )
    } else {
        format!("整集转写 {:.0}% · {}", pct, hhmmss(done))
    };
    {
        let mut slot = LAST_NOTIFY.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, at)) = slot.as_ref() {
            if at.elapsed() < NOTIFY_EVERY {
                return;
            }
        }
        *slot = Some((text.clone(), Instant::now()));
    }
    let result = with_env(|env| {
        let raw = ndk_context::android_context().context();
        // SAFETY: 同 start_service。
        let ctx = unsafe { JObject::from_raw(raw.cast()) };
        let intent = build_intent(env, &ctx, ACTION_PROGRESS, Some(&text))?;
        env.call_method(
            &ctx,
            "startService",
            "(Landroid/content/Intent;)Landroid/content/ComponentName;",
            &[JValue::Object(&intent)],
        )
        .map_err(|e| format!("startService(progress) 失败：{e}"))?;
        Ok(())
    });
    if let Err(e) = result {
        eprintln!("[fg] {e}");
    }
}

/// 收工：撤通知、撤服务。转写线程无论成功失败都会走到这里。
pub fn stop_service() {
    SERVICE_ON.store(false, Ordering::SeqCst);
    let result = with_env(|env| {
        let raw = ndk_context::android_context().context();
        // SAFETY: 同 start_service。
        let ctx = unsafe { JObject::from_raw(raw.cast()) };
        let intent = build_intent(env, &ctx, ACTION_STOP, None)?;
        env.call_method(
            &ctx,
            "stopService",
            "(Landroid/content/Intent;)Z",
            &[JValue::Object(&intent)],
        )
        .map_err(|e| format!("stopService 失败：{e}"))?;
        Ok(())
    });
    if let Err(e) = result {
        eprintln!("[fg] {e}");
    }
}

/// 打开系统音频选择器（SAF）。选完由 Kotlin 侧拷进 files/Import，前端轮询目录变化。
pub fn pick_audio() -> Result<(), String> {
    with_env(|env| {
        env.call_static_method(IMPORT_BRIDGE, "pick", "()V", &[])
            .map_err(|e| format!("打开选择器失败：{e}"))?;
        Ok(())
    })
}

/// 通知栏「停止」的回调入口：Kotlin 的 TranscribeService.nativeCancel 落到这里。
#[no_mangle]
pub extern "system" fn Java_com_myt_transcript_desktop_TranscribeService_nativeCancel(
    _env: jni::JNIEnv,
    _this: JObject,
) {
    crate::localasr::stop();
}

static APP: Mutex<Option<tauri::AppHandle>> = Mutex::new(None);

/// setup 里存一份 AppHandle，供导入完成回调向前端发事件。
pub fn install(handle: tauri::AppHandle) {
    let mut slot = APP.lock().unwrap_or_else(|e| e.into_inner());
    *slot = Some(handle);
}

/// Kotlin 拷完文件调这里：向前端发 `local-import`，前端收到就重扫 Import 目录。
#[no_mangle]
pub extern "system" fn Java_com_myt_transcript_desktop_ImportBridge_nativeImported(
    _env: jni::JNIEnv,
    _this: JObject,
    count: jni::sys::jint,
) {
    use tauri::Emitter;
    let handle = {
        let slot = APP.lock().unwrap_or_else(|e| e.into_inner());
        slot.clone()
    };
    if let Some(handle) = handle {
        let _ = handle.emit("local-import", count as i32);
    }
}
