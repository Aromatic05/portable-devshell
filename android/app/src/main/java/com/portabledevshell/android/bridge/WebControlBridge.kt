package com.portabledevshell.android.bridge

import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

@Serializable
data class RemoteInstanceSummary(
    val name: String,
    val enabled: Boolean = true,
    val ready: Boolean = false,
    val state: String = "stopped",
    val connectionState: String = "disconnected",
    val homeDirectory: String = "/",
)

data class WebConnectionStatus(
    val status: String = "offline", // "online" | "connecting" | "offline"
    val linkMode: String = "relay", // "webrtc" | "relay"
    val linkLabel: String = "Offline",
    val rttMs: Int? = null,
    val authMode: String = "none",
) {
    val isOnline: Boolean get() = status == "online"
}

data class ProvisionWorkerResult(
    val instance: String,
    val controllerUrl: String,
    val deviceCode: String,
    val expiresAt: String? = null,
)

@Serializable
data class AndroidDeviceInfoSnapshot(
    val appVersion: String,
    val arch: String,
    val boundUrl: String,
    val containerRunning: Boolean,
    val hasRoot: Boolean,
    val workerInstance: String,
    val workerOnline: Boolean,
    val workerRunning: Boolean,
)

data class BridgeTerminalCallbacks(
    val onOutput: (ByteArray) -> Unit,
    val onState: (status: String, error: String?, exitCode: Int?, terminalId: String?) -> Unit,
)

/**
 * Single transport bridge between Android native UI (Termux TerminalView + local Arch Worker)
 * and the persistent WebView running `packages/web`'s `WebDomainSession` (which already provides
 * WebRTC Direct/P2P/Relay, OAuth2/Token/None auth, auto-reconnect, and live instance sync).
 */
class WebControlBridge(
    private val deviceInfoProvider: () -> AndroidDeviceInfoSnapshot,
    private val onOpenNativeTerminalRequest: (instance: String, workspace: String, terminalId: String?) -> Unit,
    private val onRequestUnbind: () -> Unit,
    private val onRequestRescan: () -> Unit,
    private val onOpenLocalArch: () -> Unit,
    private val onBridgeReady: (generation: Int) -> Unit = {},
    private val postToMain: ((() -> Unit) -> Unit)? = null,
) {
    private val mainHandler by lazy { Handler(Looper.getMainLooper()) }
    private val json = Json { ignoreUnknownKeys = true }
    private val http = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .build()

    @Volatile
    private var webView: WebView? = null

    @Volatile
    private var boundOrigin: String? = null

    @Volatile
    private var currentPageOrigin: String? = null

    private val terminalCallbacks = ConcurrentHashMap<String, BridgeTerminalCallbacks>()
    private val pendingProvisions = ConcurrentHashMap<String, CompletableDeferred<Result<ProvisionWorkerResult>>>()

    private val _connectionStatus = MutableStateFlow(WebConnectionStatus())
    val connectionStatus: StateFlow<WebConnectionStatus> = _connectionStatus.asStateFlow()

    private val _instances = MutableStateFlow<List<RemoteInstanceSummary>>(emptyList())
    val instances: StateFlow<List<RemoteInstanceSummary>> = _instances.asStateFlow()

    fun attachWebView(view: WebView?) {
        webView = view
    }

    fun setBoundWebUrl(webUrl: String?) {
        boundOrigin = MobilePairUri.extractOrigin(webUrl)
        if (webUrl.isNullOrBlank()) {
            _connectionStatus.value = WebConnectionStatus()
            _instances.value = emptyList()
            for ((_, deferred) in pendingProvisions) {
                deferred.complete(Result.failure(IllegalStateException("Control unbound.")))
            }
            pendingProvisions.clear()
        }
    }

    fun updateCurrentPageUrl(url: String?) {
        currentPageOrigin = MobilePairUri.extractOrigin(url)
    }

    fun isAllowedOrigin(url: String?): Boolean {
        val expected = boundOrigin ?: return false
        val actual = MobilePairUri.extractOrigin(url) ?: return false
        return expected == actual
    }

    fun registerTerminal(tabId: String, callbacks: BridgeTerminalCallbacks) {
        terminalCallbacks[tabId] = callbacks
    }

    fun unregisterTerminal(tabId: String) {
        terminalCallbacks.remove(tabId)
    }

    fun openTerminal(
        tabId: String,
        instance: String,
        workspace: String,
        cols: Int,
        rows: Int,
        terminalId: String? = null,
    ) {
        val args = listOf(
            jsString(tabId),
            jsString(instance),
            jsString(workspace.ifBlank { "/" }),
            cols.coerceAtLeast(2).toString(),
            rows.coerceAtLeast(2).toString(),
            if (terminalId.isNullOrBlank()) "undefined" else jsString(terminalId),
        ).joinToString(",")
        evalJs("window.__devshellWebBridge && window.__devshellWebBridge.openTerminal($args)")
    }

    fun sendTerminalInput(tabId: String, bytes: ByteArray) {
        val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
        evalJs("window.__devshellWebBridge && window.__devshellWebBridge.sendTerminalInput(${jsString(tabId)},${jsString(b64)})")
    }

    fun resizeTerminal(tabId: String, cols: Int, rows: Int) {
        evalJs(
            "window.__devshellWebBridge && window.__devshellWebBridge.resizeTerminal(" +
                "${jsString(tabId)},${cols.coerceAtLeast(2)},${rows.coerceAtLeast(2)})",
        )
    }

    fun closeTerminal(tabId: String) {
        terminalCallbacks.remove(tabId)
        evalJs("window.__devshellWebBridge && window.__devshellWebBridge.closeTerminal(${jsString(tabId)})")
    }

    fun refreshInstances() {
        evalJs("window.__devshellWebBridge && window.__devshellWebBridge.refreshInstances()")
    }

    fun reconnect() {
        evalJs("window.__devshellWebBridge && window.__devshellWebBridge.reconnect()")
    }

    fun logoutAndUnbind() {
        evalJs("window.__devshellWebBridge && window.__devshellWebBridge.logoutAndUnbind()")
    }

    suspend fun provisionLocalReverseWorker(instanceName: String): Result<ProvisionWorkerResult> {
        if (webView == null || !_connectionStatus.value.isOnline) {
            return Result.failure(IllegalStateException("Control is not connected yet."))
        }
        val requestId = UUID.randomUUID().toString()
        val deferred = CompletableDeferred<Result<ProvisionWorkerResult>>()
        pendingProvisions[requestId] = deferred
        evalJs(
            "window.__devshellWebBridge && window.__devshellWebBridge.provisionLocalReverseWorker(" +
                "${jsString(requestId)},${jsString(instanceName)})",
        )
        return try {
            withTimeout(25_000) { deferred.await() }
        } catch (err: Exception) {
            pendingProvisions.remove(requestId)
            Result.failure(err)
        }
    }

    /**
     * Redeems a single-use `devshell mobile` pairing code against `<webUrl>/mobile-pair/redeem`
     * and stores the returned `devshell_web_session` cookie into Android CookieManager.
     */
    suspend fun redeemMobilePairCode(webUrl: String, code: String): Result<String> = withContext(Dispatchers.IO) {
        runCatching {
            if (!MobilePairUri.isTransportAllowed(webUrl)) {
                error("Refusing to exchange pairing code over public plaintext HTTP. Use HTTPS or a private LAN address.")
            }
            val endpoint = webUrl.trimEnd('/') + "/mobile-pair/redeem"
            val payload = """{"code":${json.encodeToString(code.trim())}}"""
            val req = Request.Builder()
                .url(endpoint)
                .post(payload.toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()
            http.newCall(req).execute().use { resp ->
                val bodyStr = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    val msg = runCatching {
                        json.parseToJsonElement(bodyStr) as? JsonObject
                    }.getOrNull()?.get("error")?.jsonPrimitive?.contentOrNull
                    error(msg ?: "Pairing failed (HTTP ${resp.code})")
                }
                applySetCookies(webUrl, resp.headers("Set-Cookie"))
                val auth = runCatching {
                    json.parseToJsonElement(bodyStr) as? JsonObject
                }.getOrNull()?.get("auth")?.jsonPrimitive?.contentOrNull ?: "token"
                auth
            }
        }
    }

    /**
     * Exchanges a manual Bearer token at `<webUrl>/session` and writes the session cookie
     * into Android CookieManager so the WebView loads authenticated immediately.
     */
    suspend fun syncBearerSessionCookie(webUrl: String, bearerToken: String): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            if (!MobilePairUri.isTransportAllowed(webUrl)) {
                error("Refusing to send Bearer token over public plaintext HTTP. Use HTTPS or a private LAN address.")
            }
            val endpoint = webUrl.trimEnd('/') + "/session"
            val req = Request.Builder()
                .url(endpoint)
                .post("".toRequestBody(null))
                .header("Authorization", "Bearer ${bearerToken.trim()}")
                .build()
            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) {
                    error("Authentication failed (HTTP ${resp.code})")
                }
                applySetCookies(webUrl, resp.headers("Set-Cookie"))
            }
        }
    }

    fun clearWebCookies() {
        postOnMain {
            val cm = CookieManager.getInstance()
            cm.removeAllCookies(null)
            cm.flush()
        }
    }

    /**
     * Best-effort server-side session revocation before clearing local WebView cookies on Unbind.
     */
    suspend fun revokeServerSession(webUrl: String) = withContext(Dispatchers.IO) {
        if (webUrl.isBlank() || !MobilePairUri.isTransportAllowed(webUrl)) return@withContext
        runCatching {
            val cookieHeader = CookieManager.getInstance().getCookie(webUrl).orEmpty()
            val endpoint = webUrl.trimEnd('/') + "/session"
            val builder = Request.Builder()
                .url(endpoint)
                .delete()
            if (cookieHeader.isNotBlank()) {
                builder.header("Cookie", cookieHeader)
            }
            http.newCall(builder.build()).execute().use { }
        }
    }

    private fun applySetCookies(webUrl: String, cookies: List<String>) {
        if (cookies.isEmpty()) return
        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        for (cookie in cookies) {
            cm.setCookie(webUrl, cookie)
        }
        cm.flush()
    }

    private fun isTrustedOrigin(): Boolean {
        val expected = boundOrigin ?: return false
        val actual = currentPageOrigin ?: return false
        return expected == actual
    }

    private fun postOnMain(block: () -> Unit) {
        val customPoster = postToMain
        if (customPoster != null) {
            customPoster(block)
        } else {
            mainHandler.post(block)
        }
    }

    private fun evalJs(script: String) {
        postOnMain {
            val wv = webView ?: return@postOnMain
            val expected = boundOrigin ?: return@postOnMain
            val liveOrigin = MobilePairUri.extractOrigin(wv.url)
            if (liveOrigin != expected) return@postOnMain
            wv.evaluateJavascript(script, null)
        }
    }

    private fun jsString(value: String): String = json.encodeToString(value)

    val jsInterface: JsBridge = JsBridge()

    inner class JsBridge {
        @JavascriptInterface
        fun getDeviceInfo(): String {
            if (!isTrustedOrigin()) return "{}"
            return runCatching { json.encodeToString(deviceInfoProvider()) }.getOrDefault("{}")
        }

        @JavascriptInterface
        fun onBridgeReady(generation: Int) {
            if (!isTrustedOrigin()) return
            postOnMain { this@WebControlBridge.onBridgeReady(generation) }
        }

        @JavascriptInterface
        fun onConnectionChanged(payloadJson: String) {
            if (!isTrustedOrigin()) return
            runCatching {
                val obj = json.parseToJsonElement(payloadJson) as? JsonObject ?: return
                _connectionStatus.value = WebConnectionStatus(
                    status = obj["status"]?.jsonPrimitive?.contentOrNull ?: "offline",
                    linkMode = obj["linkMode"]?.jsonPrimitive?.contentOrNull ?: "relay",
                    linkLabel = obj["linkLabel"]?.jsonPrimitive?.contentOrNull ?: "Offline",
                    rttMs = obj["rttMs"]?.jsonPrimitive?.intOrNull,
                    authMode = obj["authMode"]?.jsonPrimitive?.contentOrNull ?: "none",
                )
            }
        }

        @JavascriptInterface
        fun onInstancesChanged(payloadJson: String) {
            if (!isTrustedOrigin()) return
            runCatching {
                _instances.value = json.decodeFromString<List<RemoteInstanceSummary>>(payloadJson)
            }.onFailure { err ->
                Log.w("DevShellBridge", "Failed to parse instances JSON", err)
            }
        }

        @JavascriptInterface
        fun onTerminalOutput(tabId: String, base64Utf8: String) {
            if (!isTrustedOrigin()) return
            val cb = terminalCallbacks[tabId] ?: return
            runCatching {
                val bytes = Base64.decode(base64Utf8, Base64.DEFAULT)
                cb.onOutput(bytes)
            }
        }

        @JavascriptInterface
        fun onTerminalState(tabId: String, payloadJson: String) {
            if (!isTrustedOrigin()) return
            val cb = terminalCallbacks[tabId] ?: return
            runCatching {
                val obj = json.parseToJsonElement(payloadJson) as? JsonObject ?: return
                val status = obj["status"]?.jsonPrimitive?.contentOrNull ?: return
                val error = obj["error"]?.jsonPrimitive?.contentOrNull
                val exitCode = obj["exitCode"]?.jsonPrimitive?.intOrNull
                val terminalId = obj["terminalId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                cb.onState(status, error, exitCode, terminalId)
            }
        }

        @JavascriptInterface
        fun onOpenNativeTerminal(instance: String, workspace: String, terminalId: String) {
            if (!isTrustedOrigin()) return
            postOnMain {
                onOpenNativeTerminalRequest(
                    instance,
                    workspace.ifBlank { "/" },
                    terminalId.takeIf { it.isNotBlank() },
                )
            }
        }

        @JavascriptInterface
        fun onProvisionResult(requestId: String, payloadJson: String) {
            if (!isTrustedOrigin()) return
            val deferred = pendingProvisions.remove(requestId) ?: return
            val parsed = runCatching {
                val obj = json.parseToJsonElement(payloadJson) as? JsonObject
                    ?: error("Invalid provision response")
                val ok = obj["ok"]?.jsonPrimitive?.booleanOrNull == true
                if (!ok) {
                    error(obj["error"]?.jsonPrimitive?.contentOrNull ?: "Provision failed")
                }
                ProvisionWorkerResult(
                    instance = obj["instance"]?.jsonPrimitive?.contentOrNull ?: error("Missing instance"),
                    controllerUrl = obj["controllerUrl"]?.jsonPrimitive?.contentOrNull ?: error("Missing controllerUrl"),
                    deviceCode = obj["deviceCode"]?.jsonPrimitive?.contentOrNull ?: error("Missing deviceCode"),
                    expiresAt = obj["expiresAt"]?.jsonPrimitive?.contentOrNull,
                )
            }
            deferred.complete(parsed)
        }

        @JavascriptInterface
        fun onRequestUnbind() {
            if (!isTrustedOrigin()) return
            postOnMain { this@WebControlBridge.onRequestUnbind() }
        }

        @JavascriptInterface
        fun onRequestRescan() {
            if (!isTrustedOrigin()) return
            postOnMain { this@WebControlBridge.onRequestRescan() }
        }

        @JavascriptInterface
        fun onOpenLocalArch() {
            if (!isTrustedOrigin()) return
            postOnMain { this@WebControlBridge.onOpenLocalArch() }
        }
    }
}
