package com.myt.transcript.desktop

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.util.Log
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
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
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        ImportBridge.attach(this)
        handleIntent(intent)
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
