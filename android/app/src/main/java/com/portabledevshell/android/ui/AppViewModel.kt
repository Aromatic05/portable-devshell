package com.portabledevshell.android.ui

import android.app.Application
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.util.Log
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.portabledevshell.android.BuildConfig
import com.portabledevshell.android.DevShellApp
import com.portabledevshell.android.bridge.AndroidDeviceInfoSnapshot
import com.portabledevshell.android.bridge.MobilePairUri
import com.portabledevshell.android.bridge.ParsedMobilePair
import com.portabledevshell.android.bridge.RemoteInstanceSummary
import com.portabledevshell.android.bridge.WebConnectionStatus
import com.portabledevshell.android.bridge.WebControlBridge
import com.portabledevshell.android.container.ArchRootfsSources
import com.portabledevshell.android.container.ArchEnrollment
import com.portabledevshell.android.container.WorkerStatusInfo
import com.portabledevshell.android.container.selectArchEnrollment
import com.portabledevshell.android.container.ContainerManager
import com.portabledevshell.android.container.ContainerStatusInfo
import com.portabledevshell.android.container.DnsMonitor
import com.portabledevshell.android.security.CredentialStore
import com.portabledevshell.android.service.DevShellForegroundService
import com.portabledevshell.android.terminal.ManagedTerminalTab
import com.portabledevshell.android.terminal.TerminalSessionFactory
import com.portabledevshell.android.terminal.TerminalTabKind
import com.portabledevshell.android.terminal.TerminalTabStatus
import com.portabledevshell.android.ui.theme.AppThemeStyle
import com.portabledevshell.android.ui.theme.TerminalColorPalette
import com.portabledevshell.android.ui.theme.TerminalPalettes
import com.portabledevshell.android.update.ApkUpdater
import com.portabledevshell.android.update.AppReleaseInfo
import com.portabledevshell.android.update.AppUpdateCheckResult
import com.termux.terminal.TerminalSession
import com.termux.terminal.TerminalSessionClient
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlin.math.roundToInt

enum class AppDestination(val index: Int) {
    TERMINAL(0),
    CONTROL(1),
    HARNESS(2),
    ARCH(3),
}

@Serializable
private data class PersistedRemoteTab(
    val instance: String,
    val workspace: String,
    val terminalId: String? = null,
)

data class ArchUiState(
    val hasRoot: Boolean? = null,
    val rootfsInstalled: Boolean = false,
    val containerStatus: ContainerStatusInfo = ContainerStatusInfo(),
    val busyMessage: String? = null,
    val busyProgress: Float? = null,
    val lastOutput: String = "",
    val workerInstance: String = "android-arch",
    val workerRunning: Boolean = false,
    val workerPid: Long? = null,
    val workerEnrolled: Boolean = false,
    val workerCandidates: List<ArchEnrollment> = emptyList(),
    val workerVersion: String? = null,
    val nativeWorkerInstance: String = "android-shell",
    val nativeWorkerRunning: Boolean = false,
    val nativeWorkerPid: Long? = null,
    val nativeWorkerEnrolled: Boolean = false,
) {
    val selectedWorker: ArchEnrollment?
        get() = workerCandidates.singleOrNull { workerEnrolled && it.instance == workerInstance }

    fun matchesControl(url: String): Boolean = hasRoot != true ||
        (workerRunning && selectedWorker != null && selectedWorker?.origin == MobilePairUri.extractOrigin(url))
}

data class AppUpdateUiState(
    val currentVersion: String = BuildConfig.VERSION_NAME,
    val checking: Boolean = false,
    val downloading: Boolean = false,
    val downloadProgress: Float? = null,
    val statusMessage: String? = null,
    val availableRelease: AppReleaseInfo? = null,
    val downloadedApkPath: String? = null,
    val errorMessage: String? = null,
)

internal fun shouldDropTerminalIdOnReconnect(status: TerminalTabStatus, statusNote: String?): Boolean {
    if (status == TerminalTabStatus.EXITED) return true
    if (status != TerminalTabStatus.ERROR) return false
    val note = statusNote.orEmpty()
    return note.contains("no longer running", ignoreCase = true) ||
        note.contains("not found", ignoreCase = true) ||
        note.contains("exited", ignoreCase = true)
}

class AppViewModel(application: Application) : AndroidViewModel(application) {
    companion object {
        const val MIN_FONT_SP = 8
        const val MAX_FONT_SP = 28
        const val DEFAULT_FONT_SP = 13
    }
    private val prefs = application.getSharedPreferences("devshell_android_prefs", Context.MODE_PRIVATE)
    private val credentialStore = CredentialStore(application)
    private val appInstance = application as DevShellApp
    val containerManager: ContainerManager = appInstance.containerManager
    private val dnsMonitor: DnsMonitor = appInstance.dnsMonitor
    private val apkUpdater = ApkUpdater(application)

    private val _selectedDestination = MutableStateFlow(AppDestination.CONTROL)
    val selectedDestination: StateFlow<AppDestination> = _selectedDestination.asStateFlow()

    private val _themeStyle = MutableStateFlow(
        AppThemeStyle.entries.find { it.name == prefs.getString("theme_style", null) }
            ?: AppThemeStyle.TOKYO,
    )
    val themeStyle: StateFlow<AppThemeStyle> = _themeStyle.asStateFlow()

    private val _terminalPalette = MutableStateFlow(
        TerminalPalettes.all.find { it.id == prefs.getString("terminal_palette", null) }
            ?: TerminalPalettes.TokyoNight,
    )
    val terminalPalette: StateFlow<TerminalColorPalette> = _terminalPalette.asStateFlow()

    private val _archState = MutableStateFlow(
        run {
            val suffix = prefs.getString("device_instance_suffix", null)
                ?.takeIf { it.isNotBlank() }
                ?: UUID.randomUUID().toString().replace("-", "").take(6).also { generated ->
                    prefs.edit().putString("device_instance_suffix", generated).apply()
                }
            val defaultArch = "android-arch-$suffix"
            val defaultNative = "android-shell-$suffix"
            val archName = prefs.getString("worker_instance", null)
                ?.takeIf { it.isNotBlank() }
                ?: defaultArch
            val nativeName = prefs.getString("native_worker_instance", null)
                ?.takeIf { it.isNotBlank() }
                ?: defaultNative.also { prefs.edit().putString("native_worker_instance", it).apply() }
            ArchUiState(
                workerInstance = archName,
                nativeWorkerInstance = nativeName,
            )
        },
    )
    val archState: StateFlow<ArchUiState> = _archState.asStateFlow()

    private val _tabs = MutableStateFlow<List<ManagedTerminalTab>>(emptyList())
    val tabs: StateFlow<List<ManagedTerminalTab>> = _tabs.asStateFlow()

    private val _activeTabId = MutableStateFlow<String?>(null)
    val activeTabId: StateFlow<String?> = _activeTabId.asStateFlow()

    private val _terminalFontSize = MutableStateFlow(
        if (prefs.contains("terminal_font_sp")) {
            prefs.getInt("terminal_font_sp", DEFAULT_FONT_SP).coerceIn(MIN_FONT_SP, MAX_FONT_SP)
        } else if (prefs.contains("terminal_font_size")) {
            val metrics = application.resources.displayMetrics
            val scale = (metrics.density * application.resources.configuration.fontScale).coerceAtLeast(1f)
            (prefs.getInt("terminal_font_size", 32) / scale).roundToInt().coerceIn(MIN_FONT_SP, MAX_FONT_SP)
        } else {
            DEFAULT_FONT_SP
        },
    )
    val terminalFontSize: StateFlow<Int> = _terminalFontSize.asStateFlow()

    private val _savedControlUrl = MutableStateFlow(
        MobilePairUri.normalizeControlWebUrl(credentialStore.readControlUrl()).orEmpty(),
    )
    val savedControlUrl: StateFlow<String> = _savedControlUrl.asStateFlow()

    private val _savedControlToken = MutableStateFlow(credentialStore.readControlToken())
    val savedControlToken: StateFlow<String> = _savedControlToken.asStateFlow()

    private val _controlError = MutableStateFlow<String?>(null)
    val controlError: StateFlow<String?> = _controlError.asStateFlow()

    private val _pairingBusy = MutableStateFlow(false)
    val pairingBusy: StateFlow<Boolean> = _pairingBusy.asStateFlow()

    private val _appUpdateState = MutableStateFlow(AppUpdateUiState())
    val appUpdateState: StateFlow<AppUpdateUiState> = _appUpdateState.asStateFlow()

    private val _showQrScanner = MutableStateFlow(false)
    val showQrScanner: StateFlow<Boolean> = _showQrScanner.asStateFlow()

    private val _pendingPairConfirmation = MutableStateFlow<ParsedMobilePair?>(null)
    val pendingPairConfirmation: StateFlow<ParsedMobilePair?> = _pendingPairConfirmation.asStateFlow()
    private var pendingManualBearerToken: String? = null
    private val pairGeneration = AtomicLong(0L)

    // Incremented to trigger a clean reload of the persistent WebView after pairing/redeem.
    private val _webReloadNonce = MutableStateFlow(0L)
    val webReloadNonce: StateFlow<Long> = _webReloadNonce.asStateFlow()

    // Dedicated reload nonce & deep-link target for the isolated Harness tab WebView.
    private val _harnessReloadNonce = MutableStateFlow(0L)
    val harnessReloadNonce: StateFlow<Long> = _harnessReloadNonce.asStateFlow()

    private val _harnessPendingUrl = MutableStateFlow<String?>(null)
    val harnessPendingUrl: StateFlow<String?> = _harnessPendingUrl.asStateFlow()

    val currentDns: StateFlow<List<String>> = dnsMonitor.currentDns

    @Volatile
    private var measuredTerminalCols: Int = 52

    @Volatile
    private var measuredTerminalRows: Int = 26

    private val archOpBusy = AtomicBoolean(false)

    private fun launchExclusiveArchOp(
        initialBusyMessage: String,
        block: suspend () -> Unit,
    ) {
        if (!archOpBusy.compareAndSet(false, true)) {
            _archState.value = _archState.value.copy(
                lastOutput = "Another rootfs/container operation is already in progress.",
            )
            return
        }
        viewModelScope.launch {
            try {
                _archState.value = _archState.value.copy(busyMessage = initialBusyMessage, busyProgress = null)
                containerManager.archOperations.withLock { block() }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                _archState.value = _archState.value.copy(lastOutput = "Arch operation failed: ${error.message}")
            } finally {
                archOpBusy.set(false)
                if (_archState.value.busyMessage != null || _archState.value.busyProgress != null) {
                    _archState.value = _archState.value.copy(busyMessage = null, busyProgress = null)
                }
            }
        }
    }

    var onTerminalInvalidate: (() -> Unit)? = null

    val webBridge = WebControlBridge(
        deviceInfoProvider = {
            val arch = _archState.value
            val useArchWorker = arch.containerStatus.running || arch.workerRunning || arch.hasRoot == true
            val activeInstance = if (useArchWorker) arch.workerInstance else arch.nativeWorkerInstance
            val activeRunning = if (useArchWorker) arch.workerRunning else arch.nativeWorkerRunning
            val online = (!useArchWorker || arch.matchesControl(_savedControlUrl.value)) &&
                remoteInstances.value.any { it.name == activeInstance && it.ready }
            AndroidDeviceInfoSnapshot(
                appVersion = BuildConfig.VERSION_NAME,
                arch = ArchRootfsSources.deviceArch(),
                boundUrl = _savedControlUrl.value,
                containerRunning = arch.containerStatus.running,
                hasRoot = arch.hasRoot == true,
                workerInstance = activeInstance,
                workerOnline = online,
                workerRunning = activeRunning,
            )
        },
        onOpenNativeTerminalRequest = { instance, workspace, terminalId ->
            openRemoteTerminal(
                instance = instance,
                workspace = workspace,
                terminalId = terminalId,
            )
        },
        onRequestUnbind = {
            unbindControl(clearCookies = true)
        },
        onRequestRescan = {
            openQrScanner()
        },
        onOpenLocalArch = {
            selectDestination(AppDestination.ARCH)
        },
        onBridgeReady = { generation ->
            handleWebBridgeReady(generation)
        },
    )

    private val tabStateJson = Json { ignoreUnknownKeys = true }
    @Volatile
    private var lastBridgeGeneration: Int = 0
    @Volatile
    private var restoredPersistedTabs: Boolean = false

    private fun persistRemoteTabsSnapshot(tabs: List<ManagedTerminalTab>) {
        val remote = tabs.mapNotNull { tab ->
            val kind = tab.kind as? TerminalTabKind.RemoteInstance ?: return@mapNotNull null
            PersistedRemoteTab(
                instance = kind.instance,
                workspace = kind.workspace,
                terminalId = tab.remoteTerminalId,
            )
        }
        val encoded = runCatching { tabStateJson.encodeToString(remote) }.getOrNull() ?: "[]"
        prefs.edit().putString("persisted_remote_tabs", encoded).apply()
    }

    private fun handleWebBridgeReady(generation: Int) {
        val previousGen = lastBridgeGeneration
        lastBridgeGeneration = generation
        if (!restoredPersistedTabs && _tabs.value.none { it.kind is TerminalTabKind.RemoteInstance }) {
            restoredPersistedTabs = true
            val raw = prefs.getString("persisted_remote_tabs", null)
            if (!raw.isNullOrBlank() && _savedControlUrl.value.isNotBlank()) {
                val saved = runCatching { tabStateJson.decodeFromString<List<PersistedRemoteTab>>(raw) }.getOrDefault(emptyList())
                for (entry in saved) {
                    val tab = createManagedRemoteTab(entry.instance, entry.workspace, entry.terminalId)
                    _tabs.value = _tabs.value + tab
                    if (_activeTabId.value == null) {
                        _activeTabId.value = tab.id
                    }
                }
                if (saved.isNotEmpty()) {
                    updateForegroundServiceState()
                }
            }
            return
        }
        // WebView reloaded / renderer recovered while remote tabs were open: reattach existing remote tabs.
        if (previousGen != 0 && previousGen != generation) {
            val remoteIds = _tabs.value
                .filter { it.kind is TerminalTabKind.RemoteInstance }
                .map { it.id }
            for (tabId in remoteIds) {
                reconnectTab(tabId)
            }
        }
    }

    val connectionStatus: StateFlow<WebConnectionStatus> = webBridge.connectionStatus
    val remoteInstances: StateFlow<List<RemoteInstanceSummary>> = webBridge.instances

    val terminalSessionClient = object : TerminalSessionClient {
        override fun onTextChanged(changedSession: TerminalSession) {
            onTerminalInvalidate?.invoke()
        }

        override fun onTitleChanged(changedSession: TerminalSession) {
            onTerminalInvalidate?.invoke()
        }

        override fun onSessionFinished(finishedSession: TerminalSession) {
            onTerminalInvalidate?.invoke()
        }

        override fun onCopyTextToClipboard(session: TerminalSession, text: String?) {
            if (text.isNullOrEmpty()) return
            val cm = getApplication<Application>().getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            cm.setPrimaryClip(ClipData.newPlainText("Portable DevShell Terminal", text))
        }

        override fun onPasteTextFromClipboard(session: TerminalSession?) {
            val target = session ?: return
            val cm = getApplication<Application>().getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val text = cm.primaryClip?.getItemAt(0)?.coerceToText(getApplication())?.toString()
            if (!text.isNullOrEmpty()) {
                target.write(text)
            }
        }

        override fun onBell(session: TerminalSession) = Unit
        override fun onColorsChanged(session: TerminalSession) {
            onTerminalInvalidate?.invoke()
        }

        override fun onTerminalCursorStateChange(state: Boolean) {
            onTerminalInvalidate?.invoke()
        }

        override fun getTerminalCursorStyle(): Int = 0
        override fun logError(tag: String?, message: String?) {
            Log.e(tag ?: "DevShellTerm", message ?: "")
        }

        override fun logWarn(tag: String?, message: String?) {
            Log.w(tag ?: "DevShellTerm", message ?: "")
        }

        override fun logInfo(tag: String?, message: String?) {
            Log.i(tag ?: "DevShellTerm", message ?: "")
        }

        override fun logDebug(tag: String?, message: String?) = Unit
        override fun logVerbose(tag: String?, message: String?) = Unit
        override fun logStackTraceWithMessage(tag: String?, message: String?, e: Exception?) {
            Log.e(tag ?: "DevShellTerm", message ?: "", e)
        }

        override fun logStackTrace(tag: String?, e: Exception?) {
            Log.e(tag ?: "DevShellTerm", "error", e)
        }
    }

    init {
        // Defer root probe until the user opens the Local Runtime tab (avoids unexpected root prompts on first launch).
        viewModelScope.launch {
            appInstance.runtimeStopEvents.collect {
                _archState.value = _archState.value.copy(
                    containerStatus = ContainerStatusInfo(),
                    workerRunning = false,
                    workerPid = null,
                    workerCandidates = emptyList(),
                    workerVersion = null,
                    workerEnrolled = false,
                    nativeWorkerRunning = false,
                    nativeWorkerPid = null,
                )
                closeAllRemoteTabs()
            }
        }
        val initialUrl = _savedControlUrl.value
        if (initialUrl.isNotEmpty()) {
            webBridge.setBoundWebUrl(initialUrl)
            // Start on Control (Web core) when bound; sync bearer token cookie if stored.
            val savedToken = _savedControlToken.value
            if (savedToken.isNotEmpty()) {
                viewModelScope.launch {
                    val synced = webBridge.syncBearerSessionCookie(initialUrl, savedToken)
                    synced.onFailure { err ->
                        _controlError.value = "Session sync failed: ${err.message ?: "unable to authenticate"}"
                    }
                    if (synced.isSuccess) {
                        _webReloadNonce.value += 1
                        _harnessReloadNonce.value += 1
                    }
                }
            }
        }
    }

    fun selectDestination(destination: AppDestination) {
        _selectedDestination.value = destination
        if (destination != AppDestination.CONTROL) {
            _showQrScanner.value = false
        }
        if (destination == AppDestination.ARCH) {
            refreshArchEnvironment()
        }
    }

    fun openHarness(targetUrl: String? = null) {
        if (!targetUrl.isNullOrBlank()) {
            _harnessPendingUrl.value = targetUrl
        }
        selectDestination(AppDestination.HARNESS)
    }

    fun consumeHarnessPendingUrl(): String? {
        val pending = _harnessPendingUrl.value
        if (pending != null) {
            _harnessPendingUrl.value = null
        }
        return pending
    }

    fun reloadHarness() {
        _harnessReloadNonce.value += 1
    }

    fun openQrScanner() {
        _controlError.value = null
        _selectedDestination.value = AppDestination.CONTROL
        _showQrScanner.value = true
    }

    fun closeQrScanner() {
        _showQrScanner.value = false
    }

    fun clearControlError() {
        _controlError.value = null
    }

    fun updateMeasuredTerminalSize(cols: Int, rows: Int) {
        if (cols >= 20 && rows >= 8) {
            measuredTerminalCols = cols
            measuredTerminalRows = rows
        }
    }

    fun cycleThemeStyle() {
        val list = AppThemeStyle.entries
        val next = list[(list.indexOf(_themeStyle.value) + 1) % list.size]
        _themeStyle.value = next
        prefs.edit().putString("theme_style", next.name).apply()
    }

    fun cycleTerminalPalette() {
        val list = TerminalPalettes.all
        val next = list[(list.indexOf(_terminalPalette.value) + 1) % list.size]
        _terminalPalette.value = next
        prefs.edit().putString("terminal_palette", next.id).apply()
    }

    fun setFontSize(size: Int) {
        val clamped = size.coerceIn(MIN_FONT_SP, MAX_FONT_SP)
        _terminalFontSize.value = clamped
        prefs.edit().putInt("terminal_font_sp", clamped).apply()
    }

    fun pairFromUri(
        raw: String,
        forceReplace: Boolean = false,
        requireConfirmation: Boolean = false,
    ) {
        val parsed = MobilePairUri.parse(raw)
        if (parsed == null) {
            _controlError.value = "Invalid pairing QR or URL. Run `devshell mobile` on your host."
            return
        }
        if (!MobilePairUri.isTransportAllowed(parsed.webUrl)) {
            _controlError.value = "Refusing public plaintext HTTP Control URL. Use HTTPS or a private LAN address."
            return
        }
        _showQrScanner.value = false
        _controlError.value = null

        val currentUrl = _savedControlUrl.value
        val hasRemoteTabs = _tabs.value.any { it.kind is TerminalTabKind.RemoteInstance }
        val switchingOrigin = currentUrl.isNotBlank() &&
            MobilePairUri.extractOrigin(currentUrl) != MobilePairUri.extractOrigin(parsed.webUrl)
        val needsHttpAck = MobilePairUri.isPlainHttp(parsed.webUrl)
        if (requireConfirmation || (!forceReplace && (needsHttpAck || (currentUrl.isNotBlank() && (switchingOrigin || hasRemoteTabs))))) {
            _pendingPairConfirmation.value = parsed
            return
        }
        executePair(parsed)
    }

    fun confirmPendingPair() {
        val pending = _pendingPairConfirmation.value ?: return
        val manualToken = pendingManualBearerToken
        _pendingPairConfirmation.value = null
        pendingManualBearerToken = null
        if (manualToken != null) {
            executeManualBind(pending.webUrl, manualToken)
        } else {
            executePair(pending)
        }
    }

    fun dismissPendingPair() {
        _pendingPairConfirmation.value = null
        pendingManualBearerToken = null
    }

    private fun executePair(parsed: ParsedMobilePair) {
        val gen = pairGeneration.incrementAndGet()
        viewModelScope.launch {
            _pairingBusy.value = true
            try {
                if (parsed.pairCode != null) {
                    val redeemed = webBridge.redeemMobilePairCode(parsed.webUrl, parsed.pairCode)
                    if (pairGeneration.get() != gen) return@launch
                    redeemed.onFailure { err ->
                        _controlError.value = err.message ?: "Pairing code rejected."
                        return@launch
                    }
                }
                if (pairGeneration.get() != gen) return@launch
                closeAllRemoteTabs()
                // Single-use pairing code exchanged into persistent HttpOnly session cookie;
                // no need to keep any master token on device.
                credentialStore.saveControlUrl(parsed.webUrl)
                credentialStore.saveControlToken("")
                _savedControlUrl.value = parsed.webUrl
                _savedControlToken.value = ""
                webBridge.setBoundWebUrl(parsed.webUrl)
                _harnessPendingUrl.value = null
                _webReloadNonce.value += 1
                _harnessReloadNonce.value += 1
                _selectedDestination.value = AppDestination.CONTROL
                updateForegroundServiceState()
            } finally {
                if (pairGeneration.get() == gen) {
                    _pairingBusy.value = false
                }
            }
        }
    }

    fun bindManualControl(rawUrl: String, bearerToken: String, forceReplace: Boolean = false) {
        val webUrl = MobilePairUri.normalizeControlWebUrl(rawUrl)
        if (webUrl == null) {
            _controlError.value = "Enter a valid http:// or https:// Control URL."
            return
        }
        if (!MobilePairUri.isTransportAllowed(webUrl)) {
            _controlError.value = "Refusing public plaintext HTTP Control URL. Use HTTPS or a private LAN address."
            return
        }
        _controlError.value = null
        val token = bearerToken.trim()
        val currentUrl = _savedControlUrl.value
        val hasRemoteTabs = _tabs.value.any { it.kind is TerminalTabKind.RemoteInstance }
        val switchingOrigin = currentUrl.isNotBlank() &&
            MobilePairUri.extractOrigin(currentUrl) != MobilePairUri.extractOrigin(webUrl)
        val needsHttpAck = MobilePairUri.isPlainHttp(webUrl)
        if (!forceReplace && (needsHttpAck || (currentUrl.isNotBlank() && (switchingOrigin || hasRemoteTabs)))) {
            pendingManualBearerToken = token
            _pendingPairConfirmation.value = ParsedMobilePair(
                webUrl = webUrl,
                authMode = if (token.isNotEmpty()) "token" else "none",
            )
            return
        }
        executeManualBind(webUrl, token)
    }

    private fun executeManualBind(webUrl: String, token: String) {
        val gen = pairGeneration.incrementAndGet()
        viewModelScope.launch {
            _pairingBusy.value = true
            try {
                if (token.isNotEmpty()) {
                    val synced = webBridge.syncBearerSessionCookie(webUrl, token)
                    if (pairGeneration.get() != gen) return@launch
                    synced.onFailure { err ->
                        _controlError.value = err.message ?: "Authentication failed."
                        return@launch
                    }
                }
                if (pairGeneration.get() != gen) return@launch
                closeAllRemoteTabs()
                credentialStore.saveControlUrl(webUrl)
                credentialStore.saveControlToken(token)
                _savedControlUrl.value = webUrl
                _savedControlToken.value = token
                webBridge.setBoundWebUrl(webUrl)
                _harnessPendingUrl.value = null
                _webReloadNonce.value += 1
                _harnessReloadNonce.value += 1
                _selectedDestination.value = AppDestination.CONTROL
                updateForegroundServiceState()
            } finally {
                if (pairGeneration.get() == gen) {
                    _pairingBusy.value = false
                }
            }
        }
    }

    fun unbindControl(clearCookies: Boolean = true) {
        val previousUrl = _savedControlUrl.value
        _controlError.value = null
        _showQrScanner.value = false
        closeAllRemoteTabs()
        webBridge.setBoundWebUrl(null)
        credentialStore.clearBinding()
        _savedControlUrl.value = ""
        _savedControlToken.value = ""
        _harnessPendingUrl.value = null
        updateForegroundServiceState()
        if (clearCookies) {
            viewModelScope.launch {
                webBridge.revokeServerSession(previousUrl)
                webBridge.clearWebCookies()
            }
        }
    }

    fun refreshControlInstances() {
        webBridge.refreshInstances()
    }

    fun reloadWebConsole() {
        _controlError.value = null
        _webReloadNonce.value += 1
        _harnessReloadNonce.value += 1
    }

    fun openRemoteInstanceTerminal(instance: RemoteInstanceSummary) {
        openRemoteTerminal(
            instance = instance.name,
            workspace = instance.homeDirectory.ifBlank { "/" },
            terminalId = null,
        )
    }

    fun openRemoteTerminal(
        instance: String,
        workspace: String = "/",
        terminalId: String? = null,
    ) {
        val tab = createManagedRemoteTab(instance, workspace, terminalId)
        val nextTabs = _tabs.value + tab
        _tabs.value = nextTabs
        persistRemoteTabsSnapshot(nextTabs)
        _activeTabId.value = tab.id
        _selectedDestination.value = AppDestination.TERMINAL
        updateForegroundServiceState()
    }

    fun reconnectTab(tabId: String) {
        val current = _tabs.value
        val index = current.indexOfFirst { it.id == tabId }
        if (index < 0) return
        val existing = current[index]
        val kind = existing.kind as? TerminalTabKind.RemoteInstance ?: return
        runCatching { existing.session.finishIfRunning() }
        runCatching { existing.onCloseResources() }
        // Reattach to a live remote terminalId; start a fresh PTY if the previous session already exited/died.
        val nextTerminalId = if (shouldDropTerminalIdOnReconnect(existing.status, existing.statusNote)) {
            null
        } else {
            existing.remoteTerminalId
        }
        val replacement = createManagedRemoteTab(kind.instance, kind.workspace, terminalId = nextTerminalId)
        val updated = current.toMutableList()
        updated[index] = replacement
        _tabs.value = updated
        persistRemoteTabsSnapshot(updated)
        if (_activeTabId.value == tabId) {
            _activeTabId.value = replacement.id
        }
        updateForegroundServiceState()
    }

    private fun createManagedRemoteTab(
        instance: String,
        workspace: String,
        terminalId: String?,
    ): ManagedTerminalTab {
        return TerminalSessionFactory.createBridgeRemoteTab(
            containerManager = containerManager,
            webBridge = webBridge,
            instance = instance,
            workspace = workspace.ifBlank { "/" },
            initialCols = measuredTerminalCols,
            initialRows = measuredTerminalRows,
            terminalId = terminalId,
            scope = viewModelScope,
            sessionClient = terminalSessionClient,
            onStatusChanged = { id, status, note, remoteTid ->
                val nextTabs = _tabs.value.map { tab ->
                    if (tab.id == id) {
                        tab.copy(
                            status = status,
                            statusNote = note,
                            remoteTerminalId = remoteTid ?: tab.remoteTerminalId,
                        )
                    } else {
                        tab
                    }
                }
                _tabs.value = nextTabs
                if (remoteTid != null) {
                    persistRemoteTabsSnapshot(nextTabs)
                }
            },
        )
    }

    fun clearArchOutput() {
        _archState.value = _archState.value.copy(lastOutput = "")
    }

    fun openLocalArchTerminal(user: String = "root") {
        viewModelScope.launch {
            val useProot = !containerManager.hasRoot()
            val tab = TerminalSessionFactory.createLocalArchTab(
                containerManager = containerManager,
                sessionClient = terminalSessionClient,
                user = user,
                title = if (useProot) "Arch PRoot ($user)" else "Arch ($user)",
                useProot = useProot,
            )
            if (useProot) {
                try {
                    containerManager.startProotTerminal(tab.session, measuredTerminalCols, measuredTerminalRows)
                } catch (error: CancellationException) {
                    throw error
                } catch (error: Exception) {
                    _archState.value = _archState.value.copy(lastOutput = "Terminal start failed: ${error.message}")
                    return@launch
                }
            }
            _tabs.value = _tabs.value + tab
            _activeTabId.value = tab.id
            _selectedDestination.value = AppDestination.TERMINAL
        }
    }

    fun openLocalAndroidShell() {
        val app = getApplication<Application>()
        val home = app.filesDir.absolutePath
        val libDir = app.applicationInfo.nativeLibraryDir
        val tab = TerminalSessionFactory.createLocalAndroidShellTab(
            homeDir = home,
            nativeLibDir = libDir,
            sessionClient = terminalSessionClient,
        )
        _tabs.value = _tabs.value + tab
        _activeTabId.value = tab.id
        _selectedDestination.value = AppDestination.TERMINAL
    }

    fun selectTab(tabId: String) {
        _activeTabId.value = tabId
    }

    fun closeTab(tabId: String) {
        val current = _tabs.value
        val target = current.find { it.id == tabId } ?: return
        runCatching { target.session.finishIfRunning() }
        runCatching { target.onCloseResources() }
        val remaining = current.filterNot { it.id == tabId }
        _tabs.value = remaining
        persistRemoteTabsSnapshot(remaining)
        if (_activeTabId.value == tabId) {
            _activeTabId.value = remaining.lastOrNull()?.id
        }
        updateForegroundServiceState()
    }

    private fun closeAllRemoteTabs() {
        val current = _tabs.value
        val (remote, local) = current.partition { it.kind is TerminalTabKind.RemoteInstance }
        for (tab in remote) {
            runCatching { tab.session.finishIfRunning() }
            runCatching { tab.onCloseResources() }
        }
        _tabs.value = local
        persistRemoteTabsSnapshot(local)
        if (_activeTabId.value != null && local.none { it.id == _activeTabId.value }) {
            _activeTabId.value = local.lastOrNull()?.id
        }
    }

    private fun updateForegroundServiceState() {
        val hasActiveRemote = _tabs.value.any { it.kind is TerminalTabKind.RemoteInstance }
        val containerRunning = _archState.value.containerStatus.running
        val workerRunning = _archState.value.workerRunning || _archState.value.nativeWorkerRunning
        if (containerRunning || workerRunning || hasActiveRemote) {
            val statusText = when {
                containerRunning && workerRunning -> "Arch container & reverse Worker active"
                containerRunning -> "Arch container & DNS monitor active"
                workerRunning -> "Android reverse Worker active"
                else -> "Remote terminal session active"
            }
            DevShellForegroundService.start(
                context = getApplication(),
                containerRunning = containerRunning,
                statusText = statusText,
            )
        } else {
            DevShellForegroundService.stop(getApplication())
        }
    }

    fun refreshArchEnvironment() {
        viewModelScope.launch {
            try {
                containerManager.archOperations.withLock { refreshArchLocked() }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                _archState.value = _archState.value.copy(lastOutput = "Arch status unavailable: ${error.message}")
            }
        }
    }

    fun selectArchWorker(name: String) {
        launchExclusiveArchOp("Checking Arch Worker...") {
            restoreRootfulWorker(start = false, choice = name)
        }
    }

    // Only a successful, empty discovery permits provisioning. Ambiguity is not absence.
    private suspend fun restoreRootfulWorker(
        start: Boolean,
        choice: String? = null,
        connect: Boolean = false,
    ): Boolean {
        val candidates = containerManager.discoverRootfulWorkers()
        val selected = selectArchEnrollment(candidates, choice ?: prefs.getString("worker_instance", null))
        check(choice == null || selected?.instance == choice) { "Worker selection changed. Refresh Arch." }
        if (selected == null) {
            _archState.value = _archState.value.copy(
                workerCandidates = candidates, workerEnrolled = false, workerRunning = false,
                workerPid = null, workerVersion = null,
            )
            if (candidates.isNotEmpty() && start) error("Select an existing Arch Worker first.")
            return candidates.isNotEmpty()
        }
        val bound = MobilePairUri.extractOrigin(_savedControlUrl.value)
        val differentControl = bound != null && selected.origin != bound
        val status = containerManager.manageRootfulWorker(selected.instance, start && !(connect && differentControl))
        prefs.edit().putString("worker_instance", selected.instance).apply()
        _archState.value = _archState.value.copy(
            workerCandidates = candidates, workerInstance = selected.instance,
            workerRunning = status.running, workerPid = status.pid, workerEnrolled = status.enrolled,
            workerVersion = status.workerVersion,
        )
        updateForegroundServiceState()
        check(!connect || !differentControl) { "${selected.instance} belongs to ${selected.origin}. Binding unchanged." }
        return true
    }

    private suspend fun refreshArchLocked() {
        val root = containerManager.hasRoot()
        val installed = containerManager.isRootfsInstalled()
        val status = containerManager.queryStatus()
        val nativeStatus = containerManager.queryNativeAndroidWorkerStatus(_archState.value.nativeWorkerInstance)
        val worker = if (!root && installed) {
            containerManager.queryProotWorkerStatus(_archState.value.workerInstance)
        } else WorkerStatusInfo()
        _archState.value = _archState.value.copy(
            hasRoot = root, rootfsInstalled = installed, containerStatus = status,
            nativeWorkerEnrolled = nativeStatus.enrolled, nativeWorkerRunning = nativeStatus.running,
            nativeWorkerPid = nativeStatus.pid, workerEnrolled = worker.enrolled,
            workerRunning = worker.running, workerPid = worker.pid,
            workerCandidates = emptyList(), workerVersion = null,
        )
        if (status.running) startDnsSyncLoop()
        updateForegroundServiceState()
        if (root && status.running) restoreRootfulWorker(start = false)
    }

    fun resetArchRootfs() {
        launchExclusiveArchOp("Stopping container and removing rootfs...") {
            dnsMonitor.stop()
            val result = containerManager.resetRootfs()
            if (result.isSuccess && _archState.value.hasRoot == true) {
                prefs.edit().remove("worker_instance").apply()
                _archState.value = _archState.value.copy(workerInstance = "android-arch-${UUID.randomUUID().toString().take(6)}")
            }
            _archState.value = _archState.value.copy(
                busyMessage = null,
                workerRunning = false,
                workerPid = null,
                workerEnrolled = false,
                lastOutput = result.fold(
                    onSuccess = { "Arch rootfs removed cleanly. Ready for fresh install." },
                    onFailure = { "Reset failed: ${it.message}" },
                ),
            )
            refreshArchEnvironment()
        }
    }

    /**
     * One-tap end-to-end pipeline:
     * download/patch rootfs (if needed) -> start Arch container -> auto-create/reuse reverse instance
     * & issue device-code via Web Bridge -> enroll worker inside container -> start & verify live.
     */
    fun deployAndConnectArchWorker(
        rootfsUrl: String,
        mirror: String,
        sha256SumsUrl: String? = null,
    ) {
        launchExclusiveArchOp("Preparing Arch container...") {
            if (!containerManager.isRootfsInstalled()) {
                _archState.value = _archState.value.copy(busyMessage = "Downloading Arch rootfs...")
                val dl = containerManager.downloadAndExtractRootfs(
                    url = rootfsUrl,
                    mirror = mirror,
                    sha256SumsUrl = sha256SumsUrl,
                ) { progress, fraction ->
                    _archState.value = _archState.value.copy(busyMessage = progress, busyProgress = fraction)
                }
                if (dl.isFailure) {
                    _archState.value = _archState.value.copy(
                        busyMessage = null,
                        lastOutput = "Rootfs download failed: ${dl.exceptionOrNull()?.message}",
                    )
                    refreshArchEnvironment()
                    return@launchExclusiveArchOp
                }
            }

            if (!containerManager.queryStatus().running) {
                _archState.value = _archState.value.copy(busyMessage = "Starting Arch container...", busyProgress = null)
                val started = containerManager.startContainer(
                    bindStorage = true,
                    optimizeAndroid = false,
                    mirror = mirror,
                )
                if (started.isFailure) {
                    _archState.value = _archState.value.copy(
                        busyMessage = null,
                        lastOutput = "Container start failed: ${started.exceptionOrNull()?.message}",
                    )
                    refreshArchEnvironment()
                    return@launchExclusiveArchOp
                }
                startDnsSyncLoop()
                _archState.value = _archState.value.copy(
                    rootfsInstalled = true,
                    containerStatus = started.getOrThrow(),
                )
                updateForegroundServiceState()
            }

            val root = containerManager.hasRoot()
            if (root && restoreRootfulWorker(start = true, connect = true)) {
                webBridge.refreshInstances()
                _archState.value = _archState.value.copy(lastOutput = "Using existing Worker '${_archState.value.workerInstance}'.")
                return@launchExclusiveArchOp
            }
            val instanceName = _archState.value.workerInstance
            if (!connectionStatus.value.isOnline) {
                _archState.value = _archState.value.copy(
                    busyMessage = null,
                    lastOutput = "Arch container started (offline standalone mode). Bind Control to auto-connect Worker.",
                )
                refreshArchEnvironment()
                return@launchExclusiveArchOp
            }

            val (workerAvailable, workerOutput) = containerManager.probeArchWorker()
            if (!workerAvailable) {
                _archState.value = _archState.value.copy(
                    busyMessage = null,
                    lastOutput = "Arch Worker could not execute:\n$workerOutput",
                )
                return@launchExclusiveArchOp
            }

            _archState.value = _archState.value.copy(busyMessage = "Creating reverse instance '$instanceName' on Control...")
            val provision = webBridge.provisionLocalReverseWorker(instanceName)
            if (provision.isFailure) {
                _archState.value = _archState.value.copy(
                    busyMessage = null,
                    lastOutput = "Control reverse setup failed: ${provision.exceptionOrNull()?.message}",
                )
                refreshArchEnvironment()
                return@launchExclusiveArchOp
            }
            val code = provision.getOrThrow()

            _archState.value = _archState.value.copy(busyMessage = "Enrolling Worker inside Arch container...")
            var (enrolledInstance, out) = containerManager.enrollWorker(code.controllerUrl, code.deviceCode)
            val fallbackBase = MobilePairUri.baseControlOriginUrl(_savedControlUrl.value)
            if (!root && enrolledInstance == null && fallbackBase.isNotBlank() && fallbackBase != code.controllerUrl.trimEnd('/')) {
                _archState.value = _archState.value.copy(busyMessage = "Retrying enroll via bound Control URL...")
                val retry = containerManager.enrollWorker(fallbackBase, code.deviceCode)
                enrolledInstance = retry.first
                out = retry.second
            }
            if (enrolledInstance == null) {
                _archState.value = _archState.value.copy(
                    busyMessage = null,
                    lastOutput = "Worker enroll failed:\n$out",
                )
                refreshArchEnvironment()
                return@launchExclusiveArchOp
            }

            _archState.value = _archState.value.copy(busyMessage = "Starting reverse Worker '$instanceName'...")
            if (root) {
                check(enrolledInstance == code.instance) { "Registered Worker identity mismatch" }
                restoreRootfulWorker(start = true, choice = enrolledInstance)
                webBridge.refreshInstances()
                _archState.value = _archState.value.copy(lastOutput = "Worker '$enrolledInstance' started.")
                return@launchExclusiveArchOp
            }
            val (startOk, startOut) = containerManager.startProotWorker(code.instance)
            webBridge.refreshInstances()
            _archState.value = _archState.value.copy(
                busyMessage = null,
                lastOutput = if (startOk) {
                    "Arch container & reverse Worker '${code.instance}' started."
                } else {
                    "Enrolled '${code.instance}', but start reported:\n$startOut"
                },
            )
            refreshArchEnvironment()
        }
    }

    /**
     * One-tap non-root pipeline: provisions reverse instance on Control and enrolls/starts
     * the bundled Bionic `libdevshell_worker_android.so` directly on Android (zero root needed).
     */
    fun deployAndConnectNativeAndroidWorker() {
        val instanceName = _archState.value.nativeWorkerInstance
        if (!connectionStatus.value.isOnline) {
            _archState.value = _archState.value.copy(
                lastOutput = "Bind and connect Control first to auto-connect the local Android Worker.",
            )
            return
        }
        launchExclusiveArchOp("Creating reverse instance '$instanceName' on Control...") {
            val provision = webBridge.provisionLocalReverseWorker(instanceName)
            if (provision.isFailure) {
                _archState.value = _archState.value.copy(
                    busyMessage = null,
                    lastOutput = "Control reverse setup failed: ${provision.exceptionOrNull()?.message}",
                )
                return@launchExclusiveArchOp
            }
            val code = provision.getOrThrow()

            _archState.value = _archState.value.copy(busyMessage = "Enrolling native Android Worker...")
            var (ok, out) = containerManager.enrollNativeAndroidWorker(code.controllerUrl, code.deviceCode)
            val fallbackBase = MobilePairUri.baseControlOriginUrl(_savedControlUrl.value)
            if (!ok && fallbackBase.isNotBlank() && fallbackBase != code.controllerUrl.trimEnd('/')) {
                _archState.value = _archState.value.copy(busyMessage = "Retrying enroll via bound Control URL...")
                val retry = containerManager.enrollNativeAndroidWorker(fallbackBase, code.deviceCode)
                ok = retry.first
                out = retry.second
            }
            if (!ok) {
                _archState.value = _archState.value.copy(
                    busyMessage = null,
                    lastOutput = "Android Worker enroll failed:\n$out",
                )
                refreshArchEnvironment()
                return@launchExclusiveArchOp
            }

            _archState.value = _archState.value.copy(busyMessage = "Starting native Android Worker '${code.instance}'...")
            val (startOk, startOut) = containerManager.startNativeAndroidWorker(code.instance)
            webBridge.refreshInstances()
            _archState.value = _archState.value.copy(
                busyMessage = null,
                lastOutput = if (startOk) {
                    "Native Android Worker '${code.instance}' connected to Control (no root)."
                } else {
                    "Enrolled '${code.instance}', start reported:\n$startOut"
                },
            )
            refreshArchEnvironment()
        }
    }

    fun startNativeAndroidWorker() {
        val instance = _archState.value.nativeWorkerInstance
        launchExclusiveArchOp("Starting Android Worker ($instance)...") {
            val (ok, output) = containerManager.startNativeAndroidWorker(instance)
            webBridge.refreshInstances()
            _archState.value = _archState.value.copy(
                busyMessage = null,
                lastOutput = if (ok) output.ifEmpty { "Android Worker started." } else "Start failed:\n$output",
            )
            refreshArchEnvironment()
        }
    }

    fun stopNativeAndroidWorker() {
        val instance = _archState.value.nativeWorkerInstance
        launchExclusiveArchOp("Stopping Android Worker ($instance)...") {
            val (ok, output) = containerManager.stopNativeAndroidWorker(instance)
            webBridge.refreshInstances()
            _archState.value = _archState.value.copy(
                busyMessage = null,
                lastOutput = if (ok) output.ifEmpty { "Android Worker stopped." } else "Stop failed:\n$output",
            )
            refreshArchEnvironment()
        }
    }

    fun readNativeAndroidWorkerLogs() {
        viewModelScope.launch {
            val (_, output) = containerManager.nativeAndroidWorkerLogs(_archState.value.nativeWorkerInstance)
            _archState.value = _archState.value.copy(lastOutput = output.ifEmpty { "(no logs yet)" })
        }
    }

    fun downloadRootfs(
        url: String,
        mirror: String,
        expectedSha256: String? = null,
        sha256SumsUrl: String? = null,
        allowInsecureHttp: Boolean = false,
    ) {
        launchExclusiveArchOp("Starting Arch rootfs download...") {
            val result = containerManager.downloadAndExtractRootfs(
                url = url,
                mirror = mirror,
                expectedSha256 = expectedSha256,
                sha256SumsUrl = sha256SumsUrl,
                allowInsecureHttp = allowInsecureHttp,
            ) { progress, fraction ->
                _archState.value = _archState.value.copy(busyMessage = progress, busyProgress = fraction)
            }
            _archState.value = _archState.value.copy(
                busyMessage = null,
                busyProgress = null,
                lastOutput = result.fold(
                    onSuccess = { "Arch rootfs downloaded and patched successfully." },
                    onFailure = { "Error: ${it.message}" },
                ),
            )
            refreshArchEnvironment()
        }
    }

    fun importLocalRootfs(uri: android.net.Uri, mirror: String) {
        launchExclusiveArchOp("Importing local Arch tarball...") {
            val result = containerManager.importLocalRootfs(uri, mirror) { progress, fraction ->
                _archState.value = _archState.value.copy(busyMessage = progress, busyProgress = fraction)
            }
            _archState.value = _archState.value.copy(
                busyMessage = null,
                busyProgress = null,
                lastOutput = result.fold(
                    onSuccess = { "Imported Arch rootfs successfully." },
                    onFailure = { "Import error: ${it.message}" },
                ),
            )
            refreshArchEnvironment()
        }
    }

    fun startContainer(mirror: String?) {
        val modeLabel = if (_archState.value.hasRoot == true) "rootful" else "PRoot"
        launchExclusiveArchOp("Starting $modeLabel Arch container...") {
            val result = containerManager.startContainer(
                bindStorage = true,
                optimizeAndroid = false,
                mirror = mirror,
            )
            result.onSuccess { status ->
                startDnsSyncLoop()
                _archState.value = _archState.value.copy(
                    containerStatus = status,
                )
                val instance = _archState.value.workerInstance
                updateForegroundServiceState()
                if (containerManager.hasRoot()) {
                    restoreRootfulWorker(start = true)
                    webBridge.refreshInstances()
                } else if (containerManager.queryProotWorkerStatus(instance).enrolled) {
                    _archState.value = _archState.value.copy(busyMessage = "Auto-starting enrolled Worker ($instance)...")
                    containerManager.startProotWorker(instance)
                    webBridge.refreshInstances()
                }
                _archState.value = _archState.value.copy(
                    busyMessage = null,
                    lastOutput = if (status.pid != null) {
                        "Container started (PID ${status.pid})."
                    } else {
                        "Rootless PRoot Arch container started."
                    },
                )
                refreshArchEnvironment()
            }.onFailure { err ->
                _archState.value = _archState.value.copy(
                    busyMessage = null,
                    lastOutput = "Start failed: ${err.message}",
                )
            }
        }
    }

    fun stopContainer() {
        launchExclusiveArchOp("Stopping container...") {
            dnsMonitor.stop()
            if (containerManager.hasRoot() && _archState.value.workerRunning) {
                runCatching { containerManager.stopWorker(_archState.value.workerInstance) }
            }
            val result = containerManager.stopContainer()
            _archState.value = _archState.value.copy(
                busyMessage = null,
                workerRunning = result.isFailure && _archState.value.workerRunning,
                lastOutput = result.fold(
                    onSuccess = { "Container stopped and mounts released." },
                    onFailure = { "Stop failed: ${it.message}" },
                ),
            )
            refreshArchEnvironment()
        }
    }

    fun installRecommendedPackages(packages: List<String> = ArchRootfsSources.recommendedPackages) {
        launchExclusiveArchOp("Installing ${packages.joinToString(", ")} via pacman...") {
            val (ok, output) = containerManager.installPackages(packages)
            _archState.value = _archState.value.copy(
                busyMessage = null,
                lastOutput = if (ok) output.ifEmpty { "Packages installed." } else "Install failed:\n$output",
            )
        }
    }

    fun enrollLocalWorker(controllerUrl: String, deviceCode: String) {
        launchExclusiveArchOp("Enrolling Worker in Arch container...") {
            val root = containerManager.hasRoot()
            if (root) check(!restoreRootfulWorker(start = false)) { "An Arch Worker is already enrolled." }
            val (instance, output) = containerManager.enrollWorker(controllerUrl, deviceCode)
            if (root && instance != null) restoreRootfulWorker(start = true, choice = instance)
            if (instance != null) prefs.edit().putString("worker_instance", instance).apply()
            _archState.value = _archState.value.copy(
                busyMessage = null,
                workerInstance = instance ?: _archState.value.workerInstance,
                workerEnrolled = instance != null || _archState.value.workerEnrolled,
                lastOutput = if (instance != null) "Enrolled:\n$output" else "Enroll failed:\n$output",
            )
            refreshArchEnvironment()
        }
    }

    fun startLocalWorker(instance: String) {
        launchExclusiveArchOp("Starting devshell-worker ($instance)...") {
            if (containerManager.hasRoot()) {
                check(restoreRootfulWorker(start = true)) { "Enroll the Arch Worker first." }
                webBridge.refreshInstances()
                _archState.value = _archState.value.copy(lastOutput = "Worker '${_archState.value.workerInstance}' started.")
                return@launchExclusiveArchOp
            }
            prefs.edit().putString("worker_instance", instance).apply()
            val (ok, output) = containerManager.startProotWorker(instance)
            _archState.value = _archState.value.copy(
                busyMessage = null,
                workerRunning = ok,
                lastOutput = if (ok) output.ifEmpty { "Worker started." } else "Worker start failed:\n$output",
            )
            updateForegroundServiceState()
        }
    }

    fun stopLocalWorker(instance: String) {
        launchExclusiveArchOp("Stopping devshell-worker ($instance)...") {
            val (ok, output) = containerManager.stopWorker(instance)
            _archState.value = _archState.value.copy(
                busyMessage = null,
                workerRunning = !ok && _archState.value.workerRunning,
                workerPid = if (ok) null else _archState.value.workerPid,
                workerVersion = if (ok) null else _archState.value.workerVersion,
                lastOutput = if (ok) output.ifEmpty { "Worker stopped." } else "Worker stop failed:\n$output",
            )
            updateForegroundServiceState()
        }
    }

    fun readLocalWorkerLogs(instance: String) {
        viewModelScope.launch {
            val (_, output) = containerManager.workerLogs(instance)
            _archState.value = _archState.value.copy(lastOutput = output.ifEmpty { "(no logs yet)" })
        }
    }

    fun checkForAppUpdate() {
        if (_appUpdateState.value.checking || _appUpdateState.value.downloading) return
        viewModelScope.launch {
            _appUpdateState.value = _appUpdateState.value.copy(
                checking = true,
                errorMessage = null,
                statusMessage = "Checking GitHub Releases...",
            )
            val result = apkUpdater.checkForUpdate(BuildConfig.VERSION_NAME)
            result.onSuccess { check ->
                when (check) {
                    is AppUpdateCheckResult.UpToDate -> {
                        _appUpdateState.value = _appUpdateState.value.copy(
                            checking = false,
                            availableRelease = null,
                            downloadedApkPath = null,
                            statusMessage = "Up to date (v${check.currentVersion}).",
                            errorMessage = null,
                        )
                    }
                    is AppUpdateCheckResult.UpdateAvailable -> {
                        _appUpdateState.value = _appUpdateState.value.copy(
                            checking = false,
                            availableRelease = check.release,
                            downloadedApkPath = null,
                            statusMessage = "Update v${check.release.version} available.",
                            errorMessage = null,
                        )
                    }
                }
            }.onFailure { err ->
                _appUpdateState.value = _appUpdateState.value.copy(
                    checking = false,
                    statusMessage = null,
                    errorMessage = err.message ?: "Update check failed.",
                )
            }
        }
    }

    fun downloadAndInstallAppUpdate() {
        val state = _appUpdateState.value
        if (state.downloading || state.checking) return
        val existingFile = state.downloadedApkPath?.let(::File)?.takeIf { it.isFile }
        if (existingFile != null) {
            launchVerifiedApkInstall(existingFile)
            return
        }
        val release = state.availableRelease ?: return
        viewModelScope.launch {
            _appUpdateState.value = state.copy(
                downloading = true,
                downloadProgress = null,
                errorMessage = null,
                statusMessage = "Preparing v${release.version} download...",
            )
            val downloadResult = apkUpdater.downloadVerifiedApk(release) { progress, fraction ->
                _appUpdateState.value = _appUpdateState.value.copy(
                    statusMessage = progress,
                    downloadProgress = fraction,
                )
            }
            downloadResult.onSuccess { apkFile ->
                _appUpdateState.value = _appUpdateState.value.copy(
                    downloading = false,
                    downloadProgress = null,
                    downloadedApkPath = apkFile.absolutePath,
                )
                launchVerifiedApkInstall(apkFile)
            }.onFailure { err ->
                _appUpdateState.value = _appUpdateState.value.copy(
                    downloading = false,
                    downloadProgress = null,
                    statusMessage = null,
                    errorMessage = err.message ?: "APK download failed.",
                )
            }
        }
    }

    private fun launchVerifiedApkInstall(apkFile: File) {
        apkUpdater.launchInstall(apkFile).onSuccess { launched ->
            _appUpdateState.value = _appUpdateState.value.copy(
                statusMessage = if (launched) {
                    "System installer opened. Confirm upgrade to update App & bundled Workers."
                } else {
                    "Grant \"Install unknown apps\" permission, then tap Install again."
                },
                errorMessage = null,
            )
        }.onFailure { err ->
            _appUpdateState.value = _appUpdateState.value.copy(
                errorMessage = err.message ?: "Failed to open package installer.",
            )
        }
    }

    private fun startDnsSyncLoop() {
        dnsMonitor.start()
    }

    override fun onCleared() {
        super.onCleared()
        for (tab in _tabs.value) {
            runCatching { tab.session.finishIfRunning() }
            runCatching { tab.onCloseResources() }
        }
    }
}
