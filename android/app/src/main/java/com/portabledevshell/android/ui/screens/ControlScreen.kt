package com.portabledevshell.android.ui.screens

import android.content.ClipboardManager
import android.content.Context
import android.graphics.Bitmap
import android.view.View
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Cloud
import androidx.compose.material.icons.filled.CloudOff
import androidx.compose.material.icons.filled.ContentPaste
import androidx.compose.material.icons.filled.Link
import androidx.compose.material.icons.filled.LinkOff
import androidx.compose.material.icons.filled.QrCodeScanner
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.portabledevshell.android.bridge.MobilePairUri
import com.portabledevshell.android.ui.AppViewModel
import com.portabledevshell.android.ui.components.QrScannerOverlay

/**
 * Persistent Web-centered Control Console (strict 1:1 Control binding on mobile).
 *
 * - Always kept alive in the Activity root across tab switches (`View.VISIBLE` / `View.INVISIBLE`)
 *   so `WebDomainSession` (WebRTC Direct/P2P/Relay, live instances, and bridged native terminals)
 *   never disconnects or reloads on tab change.
 * - Unbound: zero-form QR pairing welcome card (`devshell mobile`) with manual fallback sheet.
 * - Bound: pure full-bleed Web Console (zero browser title/address bar) + native offline recovery card.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ControlScreen(
    viewModel: AppViewModel,
    visible: Boolean,
) {
    val context = LocalContext.current
    val savedUrl by viewModel.savedControlUrl.collectAsState()
    val savedToken by viewModel.savedControlToken.collectAsState()
    val controlError by viewModel.controlError.collectAsState()
    val pairingBusy by viewModel.pairingBusy.collectAsState()
    val showQrScanner by viewModel.showQrScanner.collectAsState()
    val reloadNonce by viewModel.webReloadNonce.collectAsState()

    val webUrl = savedUrl.takeIf { it.isNotBlank() }
    val bgArgb = MaterialTheme.colorScheme.background.toArgb()

    var showManualSheet by remember { mutableStateOf(false) }
    var draftInput by remember(savedUrl) { mutableStateOf(savedUrl) }
    var draftToken by remember(savedToken) { mutableStateOf(savedToken) }
    var manualError by remember { mutableStateOf<String?>(null) }

    var webViewRef by remember { mutableStateOf<WebView?>(null) }
    var webViewGeneration by remember { mutableIntStateOf(0) }
    var canGoBack by remember { mutableStateOf(false) }
    var loadProgress by remember { mutableIntStateOf(100) }
    var webLoadError by remember { mutableStateOf<String?>(null) }
    var loadedKey by remember { mutableStateOf<Pair<String, Long>?>(null) }
    var clearHistoryOnNextFinish by remember { mutableStateOf(false) }
    val fileChooser = rememberWebViewFileChooser()

    val readClipboard: () -> String = {
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString()?.trim().orEmpty()
    }
    fun openManualSheet() {
        draftInput = savedUrl
        draftToken = savedToken
        manualError = null
        showManualSheet = true
    }

    LaunchedEffect(visible) {
        if (!visible) showManualSheet = false
    }

    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        webViewRef?.onResume()
        if (webUrl != null && webLoadError == null && !viewModel.connectionStatus.value.isOnline) {
            viewModel.webBridge.reconnect()
        }
    }

    BackHandler(enabled = visible && showQrScanner) {
        viewModel.closeQrScanner()
    }

    BackHandler(enabled = visible && !showQrScanner && webUrl != null && canGoBack && webLoadError == null) {
        webViewRef?.goBack()
    }

    DisposableEffect(Unit) {
        onDispose {
            fileChooser.cancelPending()
            viewModel.webBridge.attachWebView(null)
            webViewRef?.destroy()
            webViewRef = null
        }
    }

    LaunchedEffect(webUrl, reloadNonce, webViewRef) {
        val wv = webViewRef ?: return@LaunchedEffect
        if (webUrl == null) {
            loadedKey = null
            webLoadError = null
            canGoBack = false
            clearHistoryOnNextFinish = true
            viewModel.webBridge.updateCurrentPageUrl(null)
            wv.stopLoading()
            wv.loadUrl("about:blank")
            wv.clearHistory()
            return@LaunchedEffect
        }
        val key = webUrl to reloadNonce
        if (loadedKey != key) {
            if (loadedKey?.first != webUrl) clearHistoryOnNextFinish = true
            loadedKey = key
            webLoadError = null
            viewModel.webBridge.setBoundWebUrl(webUrl)
            viewModel.webBridge.updateCurrentPageUrl(webUrl)
            wv.loadUrl(webUrl)
        }
    }

    Box(modifier = Modifier.fillMaxSize()) {
        // Always-mounted persistent WebView (recreated cleanly if renderer process dies)
        key(webViewGeneration) {
            AndroidView(
                modifier = Modifier.fillMaxSize(),
                factory = { ctx ->
                    createDevShellWebView(
                        context = ctx,
                        bgArgb = bgArgb,
                        initialVisible = visible && webUrl != null,
                    ) {
                        addJavascriptInterface(viewModel.webBridge.jsInterface, "__devshellAndroid")

                        setDownloadListener(
                            createWebViewDownloadListener(
                                context = ctx,
                                isAllowedOrigin = { viewModel.webBridge.isAllowedOrigin(it) },
                            ),
                        )

                        webViewClient = object : WebViewClient() {
                            private var inOAuthFlow = false
                            private var pendingOAuthHarnessReload = false

                            override fun shouldOverrideUrlLoading(
                                view: WebView?,
                                request: WebResourceRequest?,
                            ): Boolean {
                                val target = request?.url?.toString().orEmpty()
                                if (target.startsWith("devshell://pair", ignoreCase = true)) {
                                    viewModel.pairFromUri(target, requireConfirmation = true)
                                    return true
                                }
                                if (request?.isForMainFrame == true &&
                                    MobilePairUri.isHarnessExtensionUrl(target, viewModel.savedControlUrl.value)
                                ) {
                                    viewModel.openHarness(target)
                                    return true
                                }
                                if (viewModel.webBridge.isAllowedOrigin(target)) {
                                    val path = request?.url?.path.orEmpty()
                                    if (path.endsWith("/oauth/start")) {
                                        inOAuthFlow = true
                                        pendingOAuthHarnessReload = true
                                    } else if (path.endsWith("/oauth/callback")) {
                                        inOAuthFlow = false
                                        pendingOAuthHarnessReload = true
                                    }
                                    return false
                                }
                                // Allow OAuth2 IdP main-frame redirects initiated by Control's /oauth/start
                                // so the WebView preserves its devshell_web_oauth_state cookie; JS bridge
                                // stays locked out on non-bound origins via isTrustedOrigin().
                                if (inOAuthFlow &&
                                    request?.isForMainFrame == true &&
                                    target.startsWith("https://", ignoreCase = true)
                                ) {
                                    return false
                                }
                                // Block cross-origin subframes from loading inside the privileged WebView,
                                // and open external main-frame links in the system browser instead.
                                if (request?.isForMainFrame == true) {
                                    ctx.openExternalHttpUrl(target)
                                }
                                return true
                            }

                            override fun shouldInterceptRequest(
                                view: WebView?,
                                request: WebResourceRequest?,
                            ): WebResourceResponse? = blockCrossOriginSubframeRequest(
                                request = request,
                                isAllowedOrigin = { viewModel.webBridge.isAllowedOrigin(it) },
                            )

                            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                                viewModel.webBridge.updateCurrentPageUrl(url)
                                canGoBack = view?.canGoBack() == true
                                if (url != null && url != "about:blank") {
                                    webLoadError = null
                                }
                            }

                            override fun onPageFinished(view: WebView?, url: String?) {
                                viewModel.webBridge.updateCurrentPageUrl(url)
                                if (clearHistoryOnNextFinish) {
                                    view?.clearHistory()
                                    clearHistoryOnNextFinish = false
                                }
                                canGoBack = view?.canGoBack() == true
                                CookieManager.getInstance().flush()
                                if (viewModel.webBridge.isAllowedOrigin(url) &&
                                    url?.contains("/oauth/start") != true &&
                                    url?.contains("/oauth/callback") != true
                                ) {
                                    if (inOAuthFlow || pendingOAuthHarnessReload) {
                                        inOAuthFlow = false
                                        pendingOAuthHarnessReload = false
                                        viewModel.reloadHarness()
                                    }
                                }
                            }

                            override fun onReceivedError(
                                view: WebView?,
                                request: WebResourceRequest?,
                                error: WebResourceError?,
                            ) {
                                if (request?.isForMainFrame == true) {
                                    webLoadError = error?.description?.toString()?.takeIf { it.isNotBlank() }
                                        ?: "Unable to reach Control server."
                                }
                            }

                            override fun onReceivedHttpError(
                                view: WebView?,
                                request: WebResourceRequest?,
                                errorResponse: WebResourceResponse?,
                            ) {
                                if (request?.isForMainFrame == true && (errorResponse?.statusCode ?: 200) >= 500) {
                                    webLoadError = "Control returned HTTP ${errorResponse?.statusCode}."
                                }
                            }

                            override fun onRenderProcessGone(
                                view: WebView?,
                                detail: RenderProcessGoneDetail?,
                            ): Boolean {
                                fileChooser.cancelPending()
                                canGoBack = false
                                viewModel.webBridge.attachWebView(null)
                                if (webViewRef === view) webViewRef = null
                                loadedKey = null
                                view.detachAndDestroy()
                                webViewGeneration += 1
                                return true
                            }
                        }

                        webChromeClient = DevShellWebChromeClient(
                            logTag = "DevShellWebView",
                            fileChooser = fileChooser,
                            onProgress = { loadProgress = it },
                        )

                        viewModel.webBridge.attachWebView(this)
                        webViewRef = this
                    }
                },
                update = { view ->
                    view.setBackgroundColor(bgArgb)
                    val shouldShowWeb = visible && webUrl != null && webLoadError == null && !showQrScanner
                    view.visibility = if (shouldShowWeb) View.VISIBLE else View.INVISIBLE
                },
            )
        }

        if (visible) {
            if (webUrl == null) {
                // Unbound: QR-first pairing welcome card
                WebViewStatusCard(
                    icon = Icons.Default.Cloud,
                    title = "Pair Your Control",
                ) {
                    Text(
                        text = "Run `devshell mobile` on your host and scan the QR code. Web console, native Nerd Font terminals, and local Arch worker will share one P2P-capable connection.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        textAlign = TextAlign.Center,
                    )
                    controlError?.let {
                        Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, textAlign = TextAlign.Center)
                    }
                    if (pairingBusy) {
                        CircularProgressIndicator(modifier = Modifier.size(28.dp), strokeWidth = 2.5.dp)
                    } else {
                        Spacer(Modifier.height(4.dp))
                        Button(
                            onClick = { viewModel.openQrScanner() },
                            shape = RoundedCornerShape(14.dp),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Icon(Icons.Default.QrCodeScanner, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(8.dp))
                            Text("Scan QR Code")
                        }
                        OutlinedButton(
                            onClick = ::openManualSheet,
                            shape = RoundedCornerShape(14.dp),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Icon(Icons.Default.Link, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(8.dp))
                            Text("Paste Pair Link or Manual")
                        }
                    }
                }
            } else {
                // Thin progress bar while Web Console is loading or re-pairing
                WebViewLoadingBar(
                    pairingBusy = pairingBusy,
                    loadProgress = loadProgress,
                    hasError = webLoadError != null,
                    modifier = Modifier.align(Alignment.TopCenter),
                )

                // Native offline / unreachable recovery fallback so the user is never trapped
                webLoadError?.let { errText ->
                    WebViewStatusCard(
                        icon = Icons.Default.CloudOff,
                        title = "Control Unreachable",
                        isError = true,
                    ) {
                        Text(webUrl, fontFamily = FontFamily.Monospace, fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
                        Text(errText, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, textAlign = TextAlign.Center)
                        Spacer(Modifier.height(4.dp))
                        Button(
                            onClick = { webLoadError = null; viewModel.reloadWebConsole() },
                            shape = RoundedCornerShape(14.dp),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Icon(Icons.Default.Refresh, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(8.dp))
                            Text("Retry Connection")
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
                            OutlinedButton(
                                onClick = { viewModel.openQrScanner() },
                                shape = RoundedCornerShape(14.dp),
                                modifier = Modifier.weight(1f),
                            ) {
                                Icon(Icons.Default.QrCodeScanner, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Scan QR")
                            }
                            OutlinedButton(
                                onClick = { viewModel.unbindControl(clearCookies = true) },
                                shape = RoundedCornerShape(14.dp),
                                modifier = Modifier.weight(1f),
                            ) {
                                Icon(Icons.Default.LinkOff, contentDescription = null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Disconnect", color = MaterialTheme.colorScheme.error)
                            }
                        }
                        TextButton(onClick = ::openManualSheet) {
                            Icon(Icons.Default.Link, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("Edit URL or Paste Pair Link")
                        }
                    }
                }

                controlError?.let { errMsg ->
                    Surface(
                        modifier = Modifier.align(Alignment.TopCenter).fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
                        shape = RoundedCornerShape(14.dp),
                        color = MaterialTheme.colorScheme.errorContainer,
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.error.copy(alpha = 0.5f)),
                    ) {
                        Row(
                            modifier = Modifier.padding(start = 14.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(errMsg, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onErrorContainer, modifier = Modifier.weight(1f))
                            IconButton(onClick = { viewModel.clearControlError() }, modifier = Modifier.size(32.dp)) {
                                Icon(Icons.Default.Close, contentDescription = "Dismiss error", tint = MaterialTheme.colorScheme.onErrorContainer, modifier = Modifier.size(16.dp))
                            }
                        }
                    }
                }
            }
        }

        if (visible && showQrScanner) {
            QrScannerOverlay(
                onScanned = { scanned -> viewModel.pairFromUri(scanned) },
                onPasteFromClipboard = {
                    val clip = readClipboard()
                    if (clip.isNotEmpty()) {
                        viewModel.pairFromUri(clip)
                    } else {
                        viewModel.closeQrScanner()
                        showManualSheet = true
                    }
                },
                onDismiss = { viewModel.closeQrScanner() },
            )
        }
    }

    if (visible && showManualSheet) {
        fun pasteOrError(apply: (String) -> Unit) {
            val clip = readClipboard()
            if (clip.isNotEmpty()) { apply(clip); manualError = null } else manualError = "Clipboard is empty."
        }
        ModalBottomSheet(
            onDismissRequest = { showManualSheet = false },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
            containerColor = MaterialTheme.colorScheme.surfaceContainer,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .imePadding()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp)
                    .padding(bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Text("Connect Control Server", style = MaterialTheme.typography.titleLarge)
                Text(
                    text = "Paste a `devshell://pair?...` link from `devshell mobile`, or enter your Control URL and optional Bearer Token.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                OutlinedTextField(
                    value = draftInput,
                    onValueChange = { draftInput = it; manualError = null },
                    label = { Text("Pair URI or Control URL") },
                    placeholder = { Text("devshell://pair?... or https://...") },
                    singleLine = true,
                    isError = manualError != null,
                    shape = RoundedCornerShape(14.dp),
                    trailingIcon = {
                        IconButton(onClick = { pasteOrError { draftInput = it } }) {
                            Icon(Icons.Default.ContentPaste, contentDescription = "Paste")
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                if (!draftInput.trim().startsWith("devshell://", ignoreCase = true)) {
                    OutlinedTextField(
                        value = draftToken,
                        onValueChange = { draftToken = it; manualError = null },
                        label = { Text("Bearer Token (optional)") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        shape = RoundedCornerShape(14.dp),
                        trailingIcon = {
                            IconButton(onClick = { pasteOrError { draftToken = it } }) {
                                Icon(Icons.Default.ContentPaste, contentDescription = "Paste Token")
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                manualError?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
                    TextButton(onClick = { showManualSheet = false; viewModel.openQrScanner() }) {
                        Icon(Icons.Default.QrCodeScanner, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Scan QR")
                    }
                    Button(
                        onClick = {
                            val raw = draftInput.trim()
                            manualError = MobilePairUri.validationError(raw, "Enter a pairing link or a valid HTTP(S) or WS(S) Control URL.")
                            if (manualError != null) return@Button
                            showManualSheet = false
                            if (raw.startsWith("devshell://", ignoreCase = true)) viewModel.pairFromUri(raw) else viewModel.bindManualControl(raw, draftToken)
                        },
                        enabled = draftInput.isNotBlank(),
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.weight(1f),
                    ) {
                        Icon(Icons.Default.Link, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Text("Connect")
                    }
                }
            }
        }
    }
}
