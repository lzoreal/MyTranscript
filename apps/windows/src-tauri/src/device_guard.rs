//! 设备守门：整集转写前后看电量、充电、机身温度、剩余空间与网络类型。
//!
//! 安卓整集转写是「长时间满核跑 CPU」的负载，手机上最容易踩的三件事：
//! ① 电量 20% 以下还开跑，跑一半直接关机，断点也没来得及存；
//! ② 边充边跑或塞在被子里，thermal 走到 SEVERE 后继续烤，系统降频甚至杀进程；
//! ③ 4 GB 机型默认塞 `small.en`，加载阶段就 OOM。
//!
//! 这里只提供「读数 + 判据」两件事，真正拦/停由调用方决定：
//! - `start_block()` 在开跑前给出拦截理由（`force` 可越过电量一项）；
//! - `runtime_stop()` 在跑动中每 15 秒给一次「该暂停了」的理由；
//! - 决策函数是纯函数，桌面上没有电量读数时一律不拦，Windows 侧行为不变。

use std::path::Path;

/// 开跑门槛：低于这个电量且没在充电，先别开整集。
pub const BATTERY_MIN_START: u8 = 20;
/// 跑动门槛：低于这个电量且没在充电，暂停并保留断点。
pub const BATTERY_MIN_RUN: u8 = 15;
/// PowerManager.THERMAL_STATUS_SEVERE；再往上就是 CRITICAL/EMERGENCY。
pub const THERMAL_SEVERE: i32 = 3;
/// 4 GB 机型（标称 4 GB，实际可用 3.6～3.9 GB）判为内存紧张。
pub const LOW_MEM_MB: u64 = 4500;

#[cfg(target_os = "android")]
const PLATFORM: &str = "android";
#[cfg(not(target_os = "android"))]
const PLATFORM: &str = "desktop";

#[derive(Clone, Debug, Default)]
pub struct Snapshot {
    pub platform: &'static str,
    /// 0..=100；None = 读不到（桌面）。
    pub battery_pct: Option<u8>,
    pub charging: Option<bool>,
    /// PowerManager 的 thermal status；None = 系统不支持或读不到。
    pub thermal: Option<i32>,
    /// isActiveNetworkMetered：计量网络（移动数据/热点）为 true。
    pub metered: Option<bool>,
    pub mem_total_mb: Option<u64>,
    pub free_bytes: Option<u64>,
}

impl Snapshot {
    pub fn low_mem(&self) -> bool {
        matches!(self.mem_total_mb, Some(mb) if mb < LOW_MEM_MB)
    }

    pub fn to_json(&self) -> serde_json::Value {
        serde_json::json!({
            "platform": self.platform,
            "battery_pct": self.battery_pct,
            "charging": self.charging,
            "thermal": self.thermal,
            "metered": self.metered,
            "mem_total_mb": self.mem_total_mb,
            "low_mem": self.low_mem(),
            "free_bytes": self.free_bytes,
        })
    }
}

/// 开跑前：温度、电量两道闸。空间不在这里查，模型下载阶段已经按体积×1.2 预检过。
pub fn start_block(s: &Snapshot) -> Option<String> {
    if let Some(thermal) = s.thermal {
        if thermal >= THERMAL_SEVERE {
            return Some(format!(
                "已拦下：机身温度过高（thermal={thermal}），先放凉一会儿再开整集；模型已下好，不用重下。"
            ));
        }
    }
    if let (Some(pct), false) = (s.battery_pct, s.charging.unwrap_or(true)) {
        if pct < BATTERY_MIN_START {
            return Some(format!(
                "已拦下：电量只剩 {pct}%，没在充电时不开整集转写。插上充电线，或点「仍然继续」手动跑。"
            ));
        }
    }
    None
}

/// 跑动中：每 15 秒看一次，过热或电量见底就暂停（断点保留，可以接着跑）。
pub fn runtime_stop(s: &Snapshot) -> Option<String> {
    if let Some(thermal) = s.thermal {
        if thermal >= THERMAL_SEVERE {
            return Some(format!(
                "已暂停：机身过热（thermal={thermal}），先停下保护设备；已转的进度保留，降温后点「继续预转写」。"
            ));
        }
    }
    if let (Some(pct), false) = (s.battery_pct, s.charging.unwrap_or(true)) {
        if pct < BATTERY_MIN_RUN {
            return Some(format!(
                "已暂停：电量降到 {pct}%；进度已保留，插上充电线后点「继续预转写」。"
            ));
        }
    }
    None
}

/// 所在分区剩余空间；读不到返回 None（调用方当作「不预检」）。
pub fn free_bytes(dir: &Path) -> Option<u64> {
    // 目录可能还没建，往上找到第一个真实存在的父目录再问。
    let mut probe = dir;
    loop {
        if probe.as_os_str().is_empty() {
            return None;
        }
        match fs2::available_space(probe) {
            Ok(bytes) => return Some(bytes),
            Err(_) => probe = probe.parent()?,
        }
    }
}

fn mem_total_mb() -> Option<u64> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            let kb: u64 = rest.split_whitespace().next()?.parse().ok()?;
            return Some(kb / 1024);
        }
    }
    None
}

/// 读一次设备现状；`dir` 用来算所在分区的剩余空间。
pub fn snapshot(dir: Option<&Path>) -> Snapshot {
    let mut s = Snapshot {
        platform: PLATFORM,
        mem_total_mb: mem_total_mb(),
        free_bytes: dir.and_then(free_bytes),
        ..Default::default()
    };
    probe(&mut s);
    s
}

#[cfg(target_os = "android")]
fn clear_exception(env: &mut jni::JNIEnv<'_>) {
    // 这些系统服务都会抛 Java 异常（少声明权限、老系统没有对应方法）。
    // 不清掉的话，异常会一路带到 Java 栈帧，直接把进程干掉。
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_clear();
    }
}

#[cfg(target_os = "android")]
fn int_extra(
    env: &mut jni::JNIEnv<'_>,
    intent: &jni::objects::JObject<'_>,
    key: &str,
) -> Option<i32> {
    let k = env.new_string(key).ok()?;
    env.call_method(
        intent,
        "getIntExtra",
        "(Ljava/lang/String;I)I",
        &[jni::objects::JValue::Object(&k), jni::objects::JValue::Int(-1)],
    )
    .ok()?
    .i()
    .ok()
    .filter(|v| *v >= 0)
}

#[cfg(target_os = "android")]
fn probe(s: &mut Snapshot) {
    use jni::objects::{JObject, JValue};
    use jni::JavaVM;

    let ctx = ndk_context::android_context();
    // SAFETY: Tauri 的安卓运行时在启动时初始化了 JavaVM 与 Activity 全局引用。
    let Ok(vm) = (unsafe { JavaVM::from_raw(ctx.vm().cast()) }) else { return };
    let Ok(mut env) = vm.attach_current_thread() else { return };
    // SAFETY: 同 wake_lock.rs，context 是 Activity 全局引用。
    let context = unsafe { JObject::from_raw(ctx.context().cast()) };

    // 取系统服务：返回的 JObject 只活到当前 env，借用范围就在这几次调用里。
    macro_rules! service {
        ($env:ident, $ctx:expr, $name:literal) => {
            match $env.new_string($name) {
                Ok(arg) => $env
                    .call_method(
                        $ctx,
                        "getSystemService",
                        "(Ljava/lang/String;)Ljava/lang/Object;",
                        &[JValue::Object(&arg)],
                    )
                    .ok()
                    .and_then(|v| v.l().ok()),
                Err(_) => None,
            }
        };
    }

    if let Some(bm) = service!(env, &context, "battery") {
        // BatteryManager.BATTERY_PROPERTY_CAPACITY = 4
        if let Ok(v) = env.call_method(&bm, "getIntProperty", "(I)I", &[JValue::Int(4)]) {
            if let Ok(pct) = v.i() {
                if (0..=100).contains(&pct) {
                    s.battery_pct = Some(pct as u8);
                }
            }
        }
        if let Ok(v) = env.call_method(&bm, "isCharging", "()Z", &[]) {
            if let Ok(charging) = v.z() {
                s.charging = Some(charging);
            }
        }
        clear_exception(&mut env);
    }

    if let Some(pm) = service!(env, &context, "power") {
        // API 29+ 才有；老设备调不到就当「读不到」，不据此拦人。
        if let Ok(v) = env.call_method(&pm, "getCurrentThermalStatus", "()I", &[]) {
            if let Ok(status) = v.i() {
                if status >= 0 {
                    s.thermal = Some(status);
                }
            }
        }
        clear_exception(&mut env);
    }

    // 兜底：粘性广播 ACTION_BATTERY_CHANGED。部分机型/模拟器上
    // BatteryManager.getIntProperty(CAPACITY) 返回 Integer.MIN_VALUE，
    // 只靠它会导致「电量读不到 → 从不拦截」。
    if s.battery_pct.is_none() || s.charging.is_none() {
        if let Ok(action) = env.new_string("android.intent.action.BATTERY_CHANGED") {
            let filter = env.new_object(
                "android/content/IntentFilter",
                "(Ljava/lang/String;)V",
                &[JValue::Object(&action)],
            );
            if let Ok(filter) = filter {
                let reg = env.call_method(
                    &context,
                    "registerReceiver",
                    "(Landroid/content/BroadcastReceiver;Landroid/content/IntentFilter;)Landroid/content/Intent;",
                    &[JValue::Object(&JObject::null()), JValue::Object(&filter)],
                );
                if let Ok(intent) = reg.and_then(|v| v.l()) {
                    if !intent.is_null() {
                        let level = int_extra(&mut env, &intent, "level");
                        let scale = int_extra(&mut env, &intent, "scale");
                        if let (Some(level), Some(scale)) = (level, scale) {
                            if scale > 0 {
                                let pct = (level.max(0) as f32 / scale as f32 * 100.0).round();
                                s.battery_pct = Some(pct.min(100.0) as u8);
                            }
                        }
                        // BatteryManager.BATTERY_STATUS_CHARGING=2 / FULL=5；plugged 非 0 也算在充电。
                        let status = int_extra(&mut env, &intent, "status");
                        let plugged = int_extra(&mut env, &intent, "plugged");
                        let charging = matches!(status, Some(2) | Some(5))
                            || matches!(plugged, Some(p) if p != 0);
                        s.charging = Some(charging);
                    }
                }
            }
            clear_exception(&mut env);
        }
    }

    if let Some(cm) = service!(env, &context, "connectivity") {
        if let Ok(v) = env.call_method(&cm, "isActiveNetworkMetered", "()Z", &[]) {
            if let Ok(metered) = v.z() {
                s.metered = Some(metered);
            }
        }
        clear_exception(&mut env);
    }
}

#[cfg(not(target_os = "android"))]
fn probe(_s: &mut Snapshot) {}

#[cfg(test)]
mod tests {
    use super::*;

    fn snap(pct: Option<u8>, charging: Option<bool>, thermal: Option<i32>) -> Snapshot {
        Snapshot {
            platform: "android",
            battery_pct: pct,
            charging,
            thermal,
            ..Default::default()
        }
    }

    #[test]
    fn low_battery_without_charger_blocks_the_start() {
        assert!(start_block(&snap(Some(12), Some(false), Some(0))).is_some());
        assert!(start_block(&snap(Some(12), Some(true), Some(0))).is_none());
        assert!(start_block(&snap(Some(80), Some(false), Some(0))).is_none());
    }

    #[test]
    fn desktop_without_readings_never_blocks() {
        assert!(start_block(&Snapshot { platform: "desktop", ..Default::default() }).is_none());
        assert!(runtime_stop(&Snapshot { platform: "desktop", ..Default::default() }).is_none());
    }

    #[test]
    fn severe_heat_pauses_running_job() {
        assert!(runtime_stop(&snap(Some(90), Some(true), Some(THERMAL_SEVERE))).is_some());
        assert!(runtime_stop(&snap(Some(90), Some(true), Some(2))).is_none());
    }

    #[test]
    fn battery_thresholds_differ_between_start_and_run() {
        let s = snap(Some(18), Some(false), Some(1));
        assert!(start_block(&s).is_some());
        assert!(runtime_stop(&s).is_none(), "18% 已在跑，不给停");
        let s = snap(Some(10), Some(false), Some(1));
        assert!(runtime_stop(&s).is_some());
    }

    #[test]
    fn low_mem_flags_the_four_gig_class() {
        let mut s = Snapshot::default();
        s.mem_total_mb = Some(3700);
        assert!(s.low_mem());
        s.mem_total_mb = Some(7600);
        assert!(!s.low_mem());
    }

    #[test]
    fn free_bytes_reads_the_temp_dir() {
        let dir = std::env::temp_dir();
        assert!(free_bytes(&dir).unwrap_or(0) > 0);
    }
}
