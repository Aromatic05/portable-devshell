package com.portabledevshell.android.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import com.portabledevshell.android.DevShellApp
import com.portabledevshell.android.MainActivity
import com.portabledevshell.android.R
import com.portabledevshell.android.container.ContainerManager
import com.portabledevshell.android.container.DnsMonitor
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock

class DevShellForegroundService : Service() {
    companion object {
        private const val CHANNEL_ID = "devshell_runtime"
        private const val NOTIFICATION_ID = 1001
        const val ACTION_START = "com.portabledevshell.android.action.START"
        const val ACTION_STOP = "com.portabledevshell.android.action.STOP"
        const val EXTRA_CONTAINER_RUNNING = "container_running"
        const val EXTRA_STATUS_TEXT = "status_text"

        fun start(
            context: Context,
            containerRunning: Boolean = false,
            statusText: String = if (containerRunning) {
                "Arch container & DNS monitor active"
            } else {
                "Portable DevShell session active"
            },
        ) {
            val intent = Intent(context, DevShellForegroundService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_CONTAINER_RUNNING, containerRunning)
                putExtra(EXTRA_STATUS_TEXT, statusText)
            }
            runCatching { context.startForegroundService(intent) }
        }

        fun stop(context: Context) {
            runCatching { context.stopService(Intent(context, DevShellForegroundService::class.java)) }
        }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private lateinit var containerManager: ContainerManager
    private lateinit var dnsMonitor: DnsMonitor

    override fun onCreate() {
        super.onCreate()
        val app = application as DevShellApp
        containerManager = app.containerManager
        dnsMonitor = app.dnsMonitor
        ensureChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            dnsMonitor.stop()
            scope.launch {
                val prefs = getSharedPreferences("devshell_android_prefs", Context.MODE_PRIVATE)
                val nativeInstance = prefs.getString("native_worker_instance", null)
                if (!nativeInstance.isNullOrBlank()) {
                    runCatching { containerManager.stopNativeAndroidWorker(nativeInstance) }
                }
                val stopped = containerManager.archOperations.withLock {
                    // Stop the entire runtime, including surviving Workers not known to this APK.
                    containerManager.stopContainer()
                }
                if (stopped.isFailure) {
                    startForegroundCompat("Could not stop Arch runtime: ${stopped.exceptionOrNull()?.message}")
                    return@launch
                }
                (application as? DevShellApp)?.notifyRuntimeStopped()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
            return START_NOT_STICKY
        }

        if (intent == null) {
            // START_STICKY process restart: satisfy foreground contract immediately,
            // then inspect real container runtime state to resume DNS monitoring.
            startForegroundCompat("Restoring Portable DevShell runtime...")
            scope.launch {
                val running = runCatching { containerManager.queryStatus().running }.getOrElse {
                    startForegroundCompat("Unable to check Arch runtime: ${it.message}")
                    return@launch
                }
                if (running) {
                    dnsMonitor.start()
                    startForegroundCompat("Arch container & DNS monitor active")
                } else {
                    dnsMonitor.stop()
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                }
            }
            return START_STICKY
        }

        val containerRunning = intent.getBooleanExtra(EXTRA_CONTAINER_RUNNING, false)
        val statusText = intent.getStringExtra(EXTRA_STATUS_TEXT)
            ?.takeIf { it.isNotBlank() }
            ?: if (containerRunning) "Arch container & DNS monitor active" else "Portable DevShell session active"
        startForegroundCompat(statusText)
        if (containerRunning) {
            dnsMonitor.start()
        } else {
            dnsMonitor.stop()
        }
        return START_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        // Android 15 (targetSdk 35) enforces a cumulative time limit on dataSync FGS;
        // stop cleanly within the grace window to prevent ForegroundServiceDidNotStopInTimeException.
        dnsMonitor.stop()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf(startId)
    }

    override fun onDestroy() {
        dnsMonitor.stop()
        scope.cancel()
        super.onDestroy()
    }

    private fun startForegroundCompat(text: String) {
        val notification = buildNotification(text)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun ensureChannel() {
        val manager = getSystemService(NotificationManager::class.java)
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Portable DevShell Runtime",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "Keeps the Arch Linux container, DNS sync, and Worker alive"
        }
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(text: String): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, DevShellForegroundService::class.java).apply { action = ACTION_STOP },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_devshell)
            .setContentTitle("Portable DevShell")
            .setContentText(text)
            .setOngoing(true)
            .setContentIntent(openIntent)
            .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop", stopIntent)
            .build()
    }
}
