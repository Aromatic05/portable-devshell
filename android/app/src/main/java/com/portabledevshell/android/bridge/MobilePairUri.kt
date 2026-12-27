package com.portabledevshell.android.bridge

import java.net.URI
import java.net.URLDecoder

data class ParsedMobilePair(
    val webUrl: String,
    val authMode: String,
    val pairCode: String? = null,
)

/**
 * Pure Kotlin parser for `devshell://pair?v=1&url=...&auth=...&code=...` QR payloads
 * and bare HTTP/HTTPS Control URLs.
 */
object MobilePairUri {
    fun parse(raw: String): ParsedMobilePair? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null

        if (trimmed.startsWith("devshell://", ignoreCase = true)) {
            val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
            if (!uri.host.equals("pair", ignoreCase = true)) return null
            val params = parseQuery(uri.rawQuery.orEmpty())
            val version = params["v"]?.trim()
            if (version != null && version != "1") return null
            val rawUrl = params["url"]?.trim().orEmpty()
            val webUrl = normalizeControlWebUrl(rawUrl) ?: return null
            val authMode = when (params["auth"]?.trim()?.lowercase()) {
                "none" -> "none"
                "oauth2" -> "oauth2"
                else -> "token"
            }
            val code = params["code"]?.trim()?.takeIf { it.isNotEmpty() }
            return ParsedMobilePair(
                webUrl = webUrl,
                authMode = authMode,
                pairCode = code,
            )
        }

        val webUrl = normalizeControlWebUrl(trimmed) ?: return null
        return ParsedMobilePair(webUrl = webUrl, authMode = "token")
    }

    fun validationError(raw: String, invalidFormatMessage: String): String? {
        val parsed = parse(raw) ?: return invalidFormatMessage
        if (!isTransportAllowed(parsed.webUrl)) return "Use HTTPS or a private LAN address."
        return null
    }

    fun normalizeControlWebUrl(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        return runCatching {
            val uri = URI(trimmed)
            val scheme = when (uri.scheme?.lowercase()) {
                "ws" -> "http"
                "wss" -> "https"
                "http", "https" -> uri.scheme.lowercase()
                else -> return null
            }
            val host = uri.host ?: return null
            val port = if (uri.port != -1) ":${uri.port}" else ""
            val cleanPath = (uri.path ?: "")
                .removeSuffix("/control/v1/connect")
                .removeSuffix("/session")
                .removeSuffix("/mobile-pair/redeem")
                .trimEnd('/')
            val webPath = if (cleanPath.endsWith("/web")) "$cleanPath/" else "$cleanPath/web/"
            "$scheme://$host$port$webPath"
        }.getOrNull()
    }

    fun extractOrigin(url: String?): String? {
        if (url.isNullOrBlank()) return null
        return runCatching {
            val uri = URI(url.trim())
            val scheme = uri.scheme?.lowercase() ?: return null
            val host = uri.host?.lowercase() ?: return null
            val defaultPort = when (scheme) {
                "http" -> 80
                "https" -> 443
                else -> -1
            }
            val port = if (uri.port != -1 && uri.port != defaultPort) ":${uri.port}" else ""
            "$scheme://$host$port"
        }.getOrNull()
    }

    fun baseControlOriginUrl(webUrl: String): String {
        val uri = runCatching { URI(webUrl.trim()) }.getOrNull() ?: return webUrl.trimEnd('/')
        val scheme = uri.scheme?.lowercase() ?: "https"
        val host = uri.host ?: return webUrl.trimEnd('/')
        val port = if (uri.port != -1) ":${uri.port}" else ""
        val cleanPath = (uri.path ?: "")
            .trimEnd('/')
            .removeSuffix("/web")
        return "$scheme://$host$port$cleanPath"
    }

    fun harnessWebUrl(controlWebUrl: String?): String? {
        if (controlWebUrl.isNullOrBlank()) return null
        return normalizeControlWebUrl(controlWebUrl)?.let { "${it}extensions/harness/" }
    }

    fun isHarnessExtensionUrl(targetUrl: String?, boundWebUrl: String?): Boolean {
        if (targetUrl.isNullOrBlank() || boundWebUrl.isNullOrBlank()) return false
        val normalizedBound = normalizeControlWebUrl(boundWebUrl) ?: return false
        val expectedOrigin = extractOrigin(normalizedBound) ?: return false
        val actualOrigin = extractOrigin(targetUrl) ?: return false
        if (expectedOrigin != actualOrigin) return false
        val boundUri = runCatching { URI(normalizedBound) }.getOrNull() ?: return false
        val targetUri = runCatching { URI(targetUrl.trim()) }.getOrNull() ?: return false
        val boundWebPath = boundUri.normalize().path.orEmpty().let { if (it.endsWith("/")) it else "$it/" }
        val harnessPrefix = "${boundWebPath}extensions/harness"
        val targetPath = targetUri.normalize().path.orEmpty()
        return targetPath == harnessPrefix || targetPath.startsWith("$harnessPrefix/")
    }

    /**
     * Returns true for HTTPS URLs, or for plaintext HTTP URLs strictly targeting
     * loopback, RFC1918 private LAN, link-local, CGNAT/Tailscale, or `.local` hosts.
     * Public plaintext HTTP endpoints are rejected for credential exchange.
     */
    fun isTransportAllowed(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        val uri = runCatching { URI(url.trim()) }.getOrNull() ?: return false
        return when (uri.scheme?.lowercase()) {
            "https" -> !uri.host.isNullOrBlank()
            "http" -> isLanOrLoopbackHost(uri.host)
            else -> false
        }
    }

    fun isPlainHttp(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        val uri = runCatching { URI(url.trim()) }.getOrNull() ?: return false
        return uri.scheme?.lowercase() == "http"
    }

    fun isLanOrLoopbackHost(rawHost: String?): Boolean {
        val host = rawHost?.trim()?.lowercase()?.removePrefix("[")?.removeSuffix("]")
            ?.takeIf { it.isNotEmpty() } ?: return false
        if (host == "localhost" || host == "::1" || host.endsWith(".local")) return true
        if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) return true
        val parts = host.split('.')
        if (parts.size == 4) {
            val octets = parts.map { it.toIntOrNull() }
            if (octets.all { it != null && it in 0..255 }) {
                val a = octets[0]!!
                val b = octets[1]!!
                return a == 127 ||
                    a == 10 ||
                    (a == 192 && b == 168) ||
                    (a == 172 && b in 16..31) ||
                    (a == 169 && b == 254) ||
                    (a == 100 && b in 64..127)
            }
        }
        return false
    }

    private fun parseQuery(rawQuery: String): Map<String, String> {
        if (rawQuery.isEmpty()) return emptyMap()
        val result = LinkedHashMap<String, String>()
        for (pair in rawQuery.split("&")) {
            if (pair.isEmpty()) continue
            val idx = pair.indexOf('=')
            val key = if (idx >= 0) pair.substring(0, idx) else pair
            val value = if (idx >= 0) pair.substring(idx + 1) else ""
            result[decode(key)] = decode(value)
        }
        return result
    }

    private fun decode(s: String): String =
        runCatching { URLDecoder.decode(s, "UTF-8") }.getOrDefault(s)
}
