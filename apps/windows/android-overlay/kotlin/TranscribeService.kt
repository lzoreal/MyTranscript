package com.myt.transcript.desktop

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.IBinder

/**
 * 整集转写的前台服务：只负责「进程别被回收 + 通知栏能看进度、能停」。
 * 转写本身仍在 Rust 线程里跑；「停止」通过 nativeCancel 直接回调本进程 Rust 的取消标志。
 */
class TranscribeService : Service() {
    override fun onCreate() {
        super.onCreate()
        createChannel()
        startForeground(NOTIFICATION_ID, buildNotification("整集转写准备中…"))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                nativeCancel()
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_PROGRESS -> {
                val text = intent.getStringExtra(EXTRA_TEXT) ?: "正在整集转写…"
                manager().notify(NOTIFICATION_ID, buildNotification(text))
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun manager(): NotificationManager = getSystemService(NotificationManager::class.java)

    private fun createChannel() {
        val channel = NotificationChannel(CHANNEL_ID, "整集转写", NotificationManager.IMPORTANCE_LOW)
        channel.setShowBadge(false)
        manager().createNotificationChannel(channel)
    }

    private fun buildNotification(text: String): Notification {
        val open = Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
        val openIntent = PendingIntent.getActivity(this, 1, open, PendingIntent.FLAG_IMMUTABLE)
        val stop = Intent(this, TranscribeService::class.java).setAction(ACTION_STOP)
        val stopIntent = PendingIntent.getService(this, 2, stop, PendingIntent.FLAG_IMMUTABLE)
        val builder = Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("MyTranscript 整集转写")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openIntent)
            .addAction(Notification.Action.Builder(null, "停止", stopIntent).build())
        return builder.build()
    }

    /** 由 Rust 导出，见 android_bridge.rs。 */
    private external fun nativeCancel()

    companion object {
        const val ACTION_START = "com.myt.transcript.desktop.FG_START"
        const val ACTION_PROGRESS = "com.myt.transcript.desktop.FG_PROGRESS"
        const val ACTION_STOP = "com.myt.transcript.desktop.FG_STOP"
        const val EXTRA_TEXT = "com.myt.transcript.desktop.FG_TEXT"
        private const val CHANNEL_ID = "myt-transcribe"
        private const val NOTIFICATION_ID = 4101
    }
}
