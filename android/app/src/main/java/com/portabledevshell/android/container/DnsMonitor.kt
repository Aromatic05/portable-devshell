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

/**
 * Watches Android active network (Wi-Fi / Cellular / VPN) DNS servers via ConnectivityManager
 * and atomically syncs them into the Arch container's /etc/resolv.conf.
 */
class DnsMonitor(
    context: Context,
    private val containerManager: ContainerManager,
) {
    private val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val _currentDns = MutableStateFlow<List<String>>(emptyList())
    val currentDns: StateFlow<List<String>> = _currentDns.asStateFlow()

    private var registered = false

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
            applyDns(extractDnsServers(linkProperties))
        }

        override fun onAvailable(network: Network) {
            cm.getLinkProperties(network)?.let { applyDns(extractDnsServers(it)) }
        }
    }

    fun start() {
        if (registered) return
        registered = true
        runCatching {
            val active = cm.activeNetwork
            val props = active?.let { cm.getLinkProperties(it) }
            applyDns(props?.let(::extractDnsServers).orEmpty())
            cm.registerDefaultNetworkCallback(callback)
        }
    }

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

    private fun applyDns(servers: List<String>) {
        val effective = servers.ifEmpty { listOf("1.1.1.1", "8.8.8.8") }
        _currentDns.value = effective
        scope.launch {
            containerManager.syncDns(effective)
        }
    }
}
