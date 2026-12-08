package com.portabledevshell.android

import android.app.Application
import com.portabledevshell.android.container.ContainerManager
import com.portabledevshell.android.container.DnsMonitor
import com.topjohnwu.superuser.Shell
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow

class DevShellApp : Application() {
    val containerManager: ContainerManager by lazy { ContainerManager(this) }
    val dnsMonitor: DnsMonitor by lazy { DnsMonitor(this, containerManager) }

    private val _runtimeStopEvents = MutableSharedFlow<Unit>(extraBufferCapacity = 1)
    val runtimeStopEvents: SharedFlow<Unit> = _runtimeStopEvents.asSharedFlow()

    fun notifyRuntimeStopped() {
        _runtimeStopEvents.tryEmit(Unit)
    }

    override fun onCreate() {
        super.onCreate()
        Shell.enableVerboseLogging = BuildConfig.DEBUG
        Shell.setDefaultBuilder(
            Shell.Builder.create()
                .setFlags(Shell.FLAG_MOUNT_MASTER)
                .setTimeout(15),
        )
    }
}
