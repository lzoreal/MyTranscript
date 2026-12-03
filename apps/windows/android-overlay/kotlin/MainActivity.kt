package com.myt.transcript.desktop

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.WindowCompat
import java.io.File

/**
 * 覆写 Tauri 生成的 MainActivity：保留 enableEdgeToEdge，再补两条「把音频弄进来」的路。
 *
 * 1) 系统文件选择器（SAF）：应用内「选择音频」按钮 → ImportBridge.pick() → OpenMultipleDocuments()。
 * 2) 用其他应用打开 / 分享到：文件管理器、网盘、微信里点「用其他应用打开」直接进这里。
 *
 * 两条路都只做一件事：把 content:// 的字节拷进 files/Import，剩下的索引交给既有 local_scan。
 * Android 11+ 已经进不去 Android/data/，所以这里是真机唯一可用的投喂入口。
 */
class MainActivity : TauriActivity() {
    private val pickAudio =
        registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
            if (uris.isNullOrEmpty()) return@registerForActivityResult
            val app = applicationContext
            Thread {
                var imported = 0
                uris.forEach { if (copyIntoImport(app, it)) imported++ }
                if (imported > 0) ImportBridge.markImported(imported)
            }.start()
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        // Android 15/16 强制 edge-to-edge，默认 enableEdgeToEdge() 会按系统深浅决定状态栏图标明暗；
        // 系统是浅色、App 内是深色主题时，深色图标压在近黑底上等于看不见，状态栏那一条读作「全黑」。
        // 两条系统栏都设成透明 + 浅色图标（SystemBarStyle.dark = 深色背景配浅色图标），
        // 窗口底色再设成 App 的深色底，WebView 还没盖上来那几帧也不再是纯黑。
        // 图标明暗随后由 syncSystemBarIcons() 按页面实际 --bg 亮度纠正（浅色主题要深色图标）。
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )
        super.onCreate(savedInstanceState)
        window.setBackgroundDrawable(ColorDrawable(Color.parseColor("#0A0E15")))
        ImportBridge.attach(this)
        handleIntent(intent)
        SystemBarSync.attach(this)
    }

    override fun onResume() {
        super.onResume()
        SystemBarSync.start(this)
    }

    override fun onPause() {
        SystemBarSync.stop()
        super.onPause()
    }

    /** 主题可以在 App 内随时切换，这里每秒对一次页面底色，值变了才改系统栏图标。 */
    internal fun syncSystemBarIcons() {
        val wv = SystemBarSync.findWebView(window.decorView) ?: return
        if (!SystemBarSync.webviewReady) {
            // WebView 自己会给"整页滚动"画一条原生 overlay 滚动条，位置贴着屏幕最左边，
            // 375dp 下只有 1～2 CSS px 宽、两端圆头，看着就是界面左缘平白多了一道缝。
            // 页面内滚动容器各有一套，这条系统条纯属多余，直接关掉。
            wv.isVerticalScrollBarEnabled = false
            wv.isHorizontalScrollBarEnabled = false
            wv.overScrollMode = View.OVER_SCROLL_NEVER
            SystemBarSync.webviewReady = true
        }
        val probe = "(function(){try{" +
            "var bg=getComputedStyle(document.documentElement).backgroundColor||'rgb(10,14,21)';" +
            "var m=/rgba?\\(([0-9.]+)[, ]+([0-9.]+)[, ]+([0-9.]+)/.exec(bg);" +
            "if(!m)return 'dark';" +
            "var l=(0.299*+m[1]+0.587*+m[2]+0.114*+m[3])/255;" +
            "return l>0.55?'light':'dark'}catch(e){return 'dark'}})()"
        wv.evaluateJavascript(probe) { value ->
            val lightBg = value != null && value.contains("light")
            if (SystemBarSync.lastLight != lightBg) {
                SystemBarSync.lastLight = lightBg
                val controller = WindowCompat.getInsetsController(window, window.decorView)
                controller?.isAppearanceLightStatusBars = lightBg
                controller?.isAppearanceLightNavigationBars = lightBg
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    private fun handleIntent(intent: Intent?) {
        val uri: Uri = when (intent?.action) {
            Intent.ACTION_VIEW -> intent.data
            Intent.ACTION_SEND -> @Suppress("DEPRECATION") intent.getParcelableExtra(Intent.EXTRA_STREAM)
            else -> null
        } ?: return
        val app = applicationContext
        Thread {
            if (copyIntoImport(app, uri)) ImportBridge.markImported(1)
        }.start()
    }

    fun launchPicker() {
        pickAudio.launch(arrayOf("audio/*", "video/*"))
    }

    private fun copyIntoImport(context: Context, uri: Uri): Boolean {
        val dir = File(context.getExternalFilesDir(null), "Import").apply { mkdirs() }
        val raw = displayName(context, uri) ?: "imported-${System.currentTimeMillis()}"
        val name = raw.replace(Regex("[\\\\/:*?\"<>|]"), "_")
        var target = File(dir, name)
        var n = 1
        while (target.exists()) {
            target = File(dir, "${n}_$name")
            n++
        }
        return try {
            val input = context.contentResolver.openInputStream(uri) ?: return false
            input.use { src -> target.outputStream().use { dst -> src.copyTo(dst) } }
            if (target.length() == 0L) {
                target.delete()
                return false
            }
            Log.i("MyTranscript", "import -> ${target.absolutePath} (${target.length()} bytes)")
            true
        } catch (e: Exception) {
            Log.w("MyTranscript", "import failed: ${e.message}", e)
            false
        }
    }

    private fun displayName(context: Context, uri: Uri): String? {
        if (uri.scheme == "file") return uri.lastPathSegment
        return try {
            context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                ?.use { cursor ->
                    if (cursor.moveToFirst()) cursor.getString(0) else null
                }
                ?: uri.lastPathSegment
        } catch (e: Exception) {
            uri.lastPathSegment
        }
    }
}

/**
 * 状态栏 / 导航栏图标明暗跟随页面 --bg：App 内主题和系统深浅是两件事，
 * 前台每秒对一次 WebView 的底色亮度，档位变了才动 insets controller。
 * 轮询本身很便宜（一次 evaluateJavascript），且切后台就停。
 */
internal object SystemBarSync {
    var lastLight: Boolean? = null
    var webviewReady: Boolean = false
    private var host: MainActivity? = null
    private var ticking = false
    private val handler = Handler(Looper.getMainLooper())

    private val tick = object : Runnable {
        override fun run() {
            host?.syncSystemBarIcons()
            if (ticking) handler.postDelayed(this, 1000L)
        }
    }

    fun attach(activity: MainActivity) { host = activity }

    fun start(activity: MainActivity) {
        host = activity
        if (ticking) return
        ticking = true
        handler.postDelayed(tick, 400L)
    }

    fun stop() {
        ticking = false
        handler.removeCallbacks(tick)
    }

    fun findWebView(root: View): WebView? {
        if (root is WebView) return root
        if (root is ViewGroup) {
            for (i in 0 until root.childCount) {
                val hit = findWebView(root.getChildAt(i))
                if (hit != null) return hit
            }
        }
        return null
    }
}
