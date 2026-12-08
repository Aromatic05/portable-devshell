package com.portabledevshell.android.container

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.util.concurrent.atomic.AtomicLong

/**
 * Watches Android active network (Wi-Fi / Cellular / VPN) DNS servers via ConnectivityManager
 * and atomically syncs them into the Arch container's /etc/resolv.conf.
 *
 * Owned as a single process-wide instance on [com.portabledevshell.android.DevShellApp].
 */
class DnsMonitor(
    context: Context,
    private val containerManager: ContainerManager,
) {
    private val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val syncMutex = Mutex()
    private val updateGeneration = AtomicLong(0L)

    private val _currentDns = MutableStateFlow<List<String>>(emptyList())
    val currentDns: StateFlow<List<String>> = _currentDns.asStateFlow()

    @Volatile
    private var registered = false

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
            applyDns(extractDnsServers(linkProperties), allowPublicFallback = false)
        }

        override fun onAvailable(network: Network) {
            cm.getLinkProperties(network)?.let {
                applyDns(extractDnsServers(it), allowPublicFallback = false)
            }
        }
    }

    @Synchronized
    fun start() {
        if (registered) return
        runCatching {
            cm.registerDefaultNetworkCallback(callback)
            registered = true
            val active = cm.activeNetwork
            val props = active?.let { cm.getLinkProperties(it) }
            applyDns(
                servers = props?.let(::extractDnsServers).orEmpty(),
                allowPublicFallback = active == null && _currentDns.value.isEmpty(),
            )
        }
    }

    @Synchronized
    fun stop() {
        if (!registered) return
        registered = false
        runCatching { cm.unregisterNetworkCallback(callback) }
    }

    fun close() {
        stop()
        scope.cancel()
    }

    private fun extractDnsServers(props: LinkProperties): List<String> {
        return props.dnsServers
            .mapNotNull { it.hostAddress?.substringBefore('%') }
            .distinct()
    }

    private fun applyDns(servers: List<String>, allowPublicFallback: Boolean) {
        // Never override VPN/private-DNS policies with public resolvers when an active
        // network simply reports no plain DNS list; only seed public fallback if nothing is set.
        val effective = when {
            servers.isNotEmpty() -> servers
            _currentDns.value.isNotEmpty() -> return
            allowPublicFallback -> listOf("1.1.1.1", "8.8.8.8")
            else -> return
        }
        val gen = updateGeneration.incrementAndGet()
        _currentDns.value = effective
        scope.launch {
            syncMutex.withLock {
                if (updateGeneration.get() != gen) return@withLock
                containerManager.syncDns(effective)
            }
        }
    }
}
