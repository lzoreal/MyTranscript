package com.myt.transcript.desktop

import java.lang.ref.WeakReference

/**
 * Rust 侧（local_import_pick）与 MainActivity 之间的静态桥。
 * 只持有弱引用，避免 Activity 泄漏；done 计数给前端轮询用。
 */
object ImportBridge {
    private var activity: WeakReference<MainActivity>? = null
    private var lastCount = 0
    private var lastAt = 0L

    fun attach(activity: MainActivity) {
        this.activity = WeakReference(activity)
    }

    @JvmStatic
    fun pick() {
        val activity = activity?.get() ?: return
        activity.runOnUiThread { activity.launchPicker() }
    }

    fun markImported(count: Int) {
        lastCount = count
        lastAt = System.currentTimeMillis()
        // 通知 Rust 侧向前端推 local-import 事件，页面立刻重扫，不用等轮询。
        try { nativeImported(count) } catch (e: Throwable) { }
    }

    @JvmStatic
    fun lastImportedAt(): Long = lastAt

    @JvmStatic
    fun lastImportedCount(): Int = lastCount

    /** 由 Rust 导出，见 android_bridge.rs。 */
    private external fun nativeImported(count: Int)
}
