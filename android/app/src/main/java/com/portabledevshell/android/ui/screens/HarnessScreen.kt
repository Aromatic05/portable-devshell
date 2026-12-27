package com.portabledevshell.android.ui.screens

import android.annotation.SuppressLint
import android.app.Activity
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.Cloud
import androidx.compose.material.icons.filled.CloudOff
import androidx.compose.material.icons.filled.QrCodeScanner
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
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
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.portabledevshell.android.BuildConfig
import com.portabledevshell.android.bridge.MobilePairUri
import com.portabledevshell.android.ui.AppDestination
import com.portabledevshell.android.ui.AppViewModel
import com.portabledevshell.android.ui.components.CardCorner

/**
 * Dedicated persistent WebView tab for the Harness extension (`<controlWebUrl>extensions/harness/`).
 *
 * - Lazy-mounted on first visit in `MainActivity`, then kept permanently mounted across tab
 *   switches (`View.VISIBLE` / `View.INVISIBLE`) so active chats and streaming turns survive.
 * - Strictly isolated from Control's `WebControlBridge`: NEVER registers `__devshellAndroid`
 *   and NEVER calls `webBridge.attachWebView(...)`.
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun HarnessScreen(
    viewModel: AppViewModel,
    visible: Boolean,
) {
    val context = LocalContext.current
    val savedControlUrl by viewModel.savedControlUrl.collectAsState()
    val reloadNonce by viewModel.harnessReloadNonce.collectAsState()
    val pendingUrl by viewModel.harnessPendingUrl.collectAsState()
    val pairingBusy by viewModel.pairingBusy.collectAsState()

    val baseHarnessUrl = remember(savedControlUrl) {
        MobilePairUri.harnessWebUrl(savedControlUrl)
    }
    val bgArgb = MaterialTheme.colorScheme.background.toArgb()

    var webViewRef by remember { mutableStateOf<WebView?>(null) }
    var webViewGeneration by remember { mutableIntStateOf(0) }
    var canGoBack by remember { mutableStateOf(false) }
    var loadProgress by remember { mutableIntStateOf(100) }
    var webLoadError by remember { mutableStateOf<String?>(null) }
    var loadedKey by remember { mutableStateOf<Pair<String, Long>?>(null) }
    var pendingFileCallback by remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }

    val fileChooserLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val uris = if (result.resultCode == Activity.RESULT_OK) {
            val data = result.data
            val clip = data?.clipData
            when {
                clip != null && clip.itemCount > 0 -> Array(clip.itemCount) { clip.getItemAt(it).uri }
                data?.data != null -> arrayOf(data.data!!)
                else -> null
            }
        } else {
            null
        }
        pendingFileCallback?.onReceiveValue(uris)
        pendingFileCallback = null
    }

    LaunchedEffect(visible) {
        if (!visible) {
            webViewRef?.let { wv ->
                val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
                imm.hideSoftInputFromWindow(wv.windowToken, 0)
                wv.clearFocus()
            }
        }
    }

    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        webViewRef?.onResume()
    }

    BackHandler(enabled = visible && baseHarnessUrl != null && canGoBack && webLoadError == null) {
        webViewRef?.goBack()
    }

    DisposableEffect(Unit) {
        onDispose {
            pendingFileCallback?.onReceiveValue(null)
            pendingFileCallback = null
            webViewRef?.destroy()
            webViewRef = null
        }
    }

    LaunchedEffect(baseHarnessUrl, reloadNonce, pendingUrl, webViewRef) {
        val wv = webViewRef ?: return@LaunchedEffect
        if (baseHarnessUrl == null) {
            loadedKey = null
            webLoadError = null
            canGoBack = false
            wv.loadUrl("about:blank")
            return@LaunchedEffect
        }
        val key = baseHarnessUrl to reloadNonce
        val consumedPending = if (pendingUrl != null) viewModel.consumeHarnessPendingUrl() else null
        if (consumedPending != null && MobilePairUri.isHarnessExtensionUrl(consumedPending, savedControlUrl)) {
            val needsLoad = loadedKey != key || webLoadError != null || wv.url != consumedPending
            loadedKey = key
            if (needsLoad) {
                webLoadError = null
                wv.loadUrl(consumedPending)
            }
            return@LaunchedEffect
        }
        if (loadedKey != key) {
            loadedKey = key
            webLoadError = null
            wv.loadUrl(baseHarnessUrl)
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .imePadding(),
    ) {
        key(webViewGeneration) {
            AndroidView(
                modifier = Modifier.fillMaxSize(),
                factory = { ctx ->
                    if (BuildConfig.DEBUG) {
                        WebView.setWebContentsDebuggingEnabled(true)
                    }
                    WebView(ctx).apply {
                        layoutParams = ViewGroup.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT,
                        )
                        setBackgroundColor(bgArgb)
                        visibility = if (visible && baseHarnessUrl != null && webLoadError == null) {
                            View.VISIBLE
                        } else {
                            View.INVISIBLE
                        }
                        settings.javaScriptEnabled = true
                        settings.domStorageEnabled = true
                        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                        settings.useWideViewPort = true
                        settings.loadWithOverviewMode = true
                        settings.setSupportZoom(false)
                        settings.builtInZoomControls = false
                        settings.displayZoomControls = false

                        val cm = CookieManager.getInstance()
                        cm.setAcceptCookie(true)
                        cm.setAcceptThirdPartyCookies(this, false)

                        setDownloadListener { downloadUrl, userAgent, contentDisposition, mimeType, _ ->
                            if (!downloadUrl.startsWith("https://", ignoreCase = true) &&
                                !downloadUrl.startsWith("http://", ignoreCase = true)
                            ) {
                                return@setDownloadListener
                            }
                            val boundOrigin = MobilePairUri.extractOrigin(viewModel.savedControlUrl.value)
                            val isSameOrigin = boundOrigin != null &&
                                MobilePairUri.extractOrigin(downloadUrl) == boundOrigin
                            if (!isSameOrigin) {
                                runCatching {
                                    ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(downloadUrl)))
                                }
                                return@setDownloadListener
                            }
                            val fileName = URLUtil.guessFileName(downloadUrl, contentDisposition, mimeType)
                            val cookie = CookieManager.getInstance().getCookie(downloadUrl)?.takeIf { it.isNotBlank() }
                            fun buildRequest(publicDir: Boolean) = DownloadManager.Request(Uri.parse(downloadUrl)).apply {
                                setMimeType(mimeType)
                                cookie?.let { addRequestHeader("Cookie", it) }
                                userAgent?.takeIf { it.isNotBlank() }?.let { addRequestHeader("User-Agent", it) }
                                setTitle(fileName)
                                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                                if (publicDir) {
                                    setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
                                } else {
                                    setDestinationInExternalFilesDir(ctx, Environment.DIRECTORY_DOWNLOADS, fileName)
                                }
                            }
                            val dm = ctx.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
                            runCatching {
                                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                                    try {
                                        dm.enqueue(buildRequest(publicDir = true))
                                    } catch (_: SecurityException) {
                                        dm.enqueue(buildRequest(publicDir = false))
                                    }
                                } else {
                                    dm.enqueue(buildRequest(publicDir = false))
                                }
                                Toast.makeText(ctx, "Downloading $fileName...", Toast.LENGTH_SHORT).show()
                            }.onFailure {
                                runCatching { ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(downloadUrl))) }
                            }
                        }

                        webViewClient = object : WebViewClient() {
                            override fun shouldOverrideUrlLoading(
                                view: WebView?,
                                request: WebResourceRequest?,
                            ): Boolean {
                                val target = request?.url?.toString().orEmpty()
                                if (target.startsWith("devshell://pair", ignoreCase = true)) {
                                    viewModel.pairFromUri(target, requireConfirmation = true)
                                    return true
                                }
                                val boundUrl = viewModel.savedControlUrl.value
                                if (MobilePairUri.isHarnessExtensionUrl(target, boundUrl)) {
                                    return false
                                }
                                val boundOrigin = MobilePairUri.extractOrigin(boundUrl)
                                if (request?.isForMainFrame == true &&
                                    boundOrigin != null &&
                                    MobilePairUri.extractOrigin(target) == boundOrigin
                                ) {
                                    viewModel.selectDestination(AppDestination.CONTROL)
                                    return true
                                }
                                if (request?.isForMainFrame == true &&
                                    (target.startsWith("https://", ignoreCase = true) ||
                                        target.startsWith("http://", ignoreCase = true))
                                ) {
                                    runCatching {
                                        ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(target)))
                                    }
                                }
                                return true
                            }

                            override fun shouldInterceptRequest(
                                view: WebView?,
                                request: WebResourceRequest?,
                            ): WebResourceResponse? {
                                val req = request ?: return null
                                val target = req.url?.toString().orEmpty()
                                val dest = req.requestHeaders["Sec-Fetch-Dest"]?.lowercase()
                                val isSubframeDoc = !req.isForMainFrame &&
                                    (dest == "iframe" || dest == "frame" || dest == "document")
                                val boundOrigin = MobilePairUri.extractOrigin(viewModel.savedControlUrl.value)
                                if (isSubframeDoc &&
                                    (boundOrigin == null || MobilePairUri.extractOrigin(target) != boundOrigin)
                                ) {
                                    return WebResourceResponse(
                                        "text/plain",
                                        "utf-8",
                                        403,
                                        "Forbidden",
                                        emptyMap(),
                                        "".byteInputStream(),
                                    )
                                }
                                return null
                            }

                            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                                canGoBack = view?.canGoBack() == true
                                if (url != null && url != "about:blank") {
                                    webLoadError = null
                                }
                            }

                            override fun onPageFinished(view: WebView?, url: String?) {
                                canGoBack = view?.canGoBack() == true
                                CookieManager.getInstance().flush()
                            }

                            override fun onReceivedError(
                                view: WebView?,
                                request: WebResourceRequest?,
                                error: WebResourceError?,
                            ) {
                                if (request?.isForMainFrame == true) {
                                    webLoadError = error?.description?.toString()?.takeIf { it.isNotBlank() }
                                        ?: "Unable to load Harness."
                                }
                            }

                            override fun onReceivedHttpError(
                                view: WebView?,
                                request: WebResourceRequest?,
                                errorResponse: WebResourceResponse?,
                            ) {
                                val statusCode = errorResponse?.statusCode ?: 200
                                if (request?.isForMainFrame == true && (statusCode == 404 || statusCode >= 500)) {
                                    webLoadError = if (statusCode == 404) {
                                        "Harness extension is not available on this Control server (HTTP 404)."
                                    } else {
                                        "Harness returned HTTP $statusCode."
                                    }
                                }
                            }

                            override fun onRenderProcessGone(
                                view: WebView?,
                                detail: RenderProcessGoneDetail?,
                            ): Boolean {
                                pendingFileCallback?.onReceiveValue(null)
                                pendingFileCallback = null
                                canGoBack = false
                                if (webViewRef === view) webViewRef = null
                                loadedKey = null
                                runCatching {
                                    (view?.parent as? ViewGroup)?.removeView(view)
                                    view?.destroy()
                                }
                                webViewGeneration += 1
                                return true
                            }
                        }

                        webChromeClient = object : WebChromeClient() {
                            override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {
                                if (BuildConfig.DEBUG && consoleMessage?.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                                    Log.e(
                                        "DevShellHarnessWebView",
                                        "${consoleMessage.sourceId().orEmpty()}:${consoleMessage.lineNumber()} ${consoleMessage.message().orEmpty()}",
                                    )
                                }
                                return true
                            }

                            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                                loadProgress = newProgress
                            }

                            override fun onShowFileChooser(
                                webView: WebView?,
                                filePathCallback: ValueCallback<Array<Uri>>?,
                                fileChooserParams: FileChooserParams?,
                            ): Boolean {
                                pendingFileCallback?.onReceiveValue(null)
                                pendingFileCallback = filePathCallback
                                val intent = runCatching { fileChooserParams?.createIntent() }.getOrNull()
                                    ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                                        addCategory(Intent.CATEGORY_OPENABLE)
                                        type = "*/*"
                                    }
                                if (fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                                }
                                return runCatching {
                                    fileChooserLauncher.launch(intent)
                                    true
                                }.getOrElse {
                                    pendingFileCallback?.onReceiveValue(null)
                                    pendingFileCallback = null
                                    true
                                }
                            }
                        }

                        webViewRef = this
                    }
                },
                update = { view ->
                    view.setBackgroundColor(bgArgb)
                    val shouldShowWeb = visible && baseHarnessUrl != null && webLoadError == null
                    view.visibility = if (shouldShowWeb) View.VISIBLE else View.INVISIBLE
                },
            )
        }

        if (visible) {
            if (baseHarnessUrl == null) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(MaterialTheme.colorScheme.background)
                        .padding(24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Surface(
                        shape = RoundedCornerShape(CardCorner),
                        color = MaterialTheme.colorScheme.surfaceContainer,
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.35f)),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                            modifier = Modifier.padding(24.dp),
                        ) {
                            Surface(
                                shape = RoundedCornerShape(16.dp),
                                color = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.6f),
                                modifier = Modifier.size(56.dp),
                            ) {
                                Icon(
                                    Icons.Default.AutoAwesome,
                                    contentDescription = null,
                                    tint = MaterialTheme.colorScheme.primary,
                                    modifier = Modifier.padding(14.dp),
                                )
                            }
                            Text("Pair Control to Use Harness", style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center)
                            Text(
                                text = "Pair this device with your Portable DevShell Control server first to open the Harness agent workspace.",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                textAlign = TextAlign.Center,
                            )
                            Spacer(Modifier.height(4.dp))
                            Button(
                                onClick = { viewModel.selectDestination(AppDestination.CONTROL) },
                                shape = RoundedCornerShape(14.dp),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Icon(Icons.Default.Cloud, contentDescription = null, modifier = Modifier.size(18.dp))
                                Spacer(Modifier.width(8.dp))
                                Text("Go to Control")
                            }
                            OutlinedButton(
                                onClick = { viewModel.openQrScanner() },
                                shape = RoundedCornerShape(14.dp),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Icon(Icons.Default.QrCodeScanner, contentDescription = null, modifier = Modifier.size(18.dp))
                                Spacer(Modifier.width(8.dp))
                                Text("Scan QR Code")
                            }
                        }
                    }
                }
            } else {
                val progressModifier = Modifier
                    .fillMaxWidth()
                    .height(2.dp)
                    .align(Alignment.TopCenter)
                if (pairingBusy) {
                    LinearProgressIndicator(
                        modifier = progressModifier,
                        trackColor = MaterialTheme.colorScheme.background,
                    )
                } else if (loadProgress in 1..99 && webLoadError == null) {
                    LinearProgressIndicator(
                        progress = { loadProgress / 100f },
                        modifier = progressModifier,
                        trackColor = MaterialTheme.colorScheme.background,
                    )
                }

                webLoadError?.let { errText ->
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .background(MaterialTheme.colorScheme.background)
                            .padding(24.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Surface(
                            shape = RoundedCornerShape(CardCorner),
                            color = MaterialTheme.colorScheme.surfaceContainer,
                            border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.35f)),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                                modifier = Modifier.padding(24.dp),
                            ) {
                                Surface(
                                    shape = RoundedCornerShape(16.dp),
                                    color = MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.55f),
                                    modifier = Modifier.size(56.dp),
                                ) {
                                    Icon(
                                        Icons.Default.CloudOff,
                                        contentDescription = null,
                                        tint = MaterialTheme.colorScheme.error,
                                        modifier = Modifier.padding(14.dp),
                                    )
                                }
                                Text("Harness Unavailable", style = MaterialTheme.typography.titleLarge)
                                Text(
                                    baseHarnessUrl,
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 12.sp,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    textAlign = TextAlign.Center,
                                )
                                Text(
                                    errText,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.error,
                                    textAlign = TextAlign.Center,
                                )
                                Spacer(Modifier.height(4.dp))
                                Button(
                                    onClick = {
                                        webLoadError = null
                                        viewModel.reloadHarness()
                                    },
                                    shape = RoundedCornerShape(14.dp),
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Icon(Icons.Default.Refresh, contentDescription = null, modifier = Modifier.size(18.dp))
                                    Spacer(Modifier.width(8.dp))
                                    Text("Retry")
                                }
                                OutlinedButton(
                                    onClick = { viewModel.selectDestination(AppDestination.CONTROL) },
                                    shape = RoundedCornerShape(14.dp),
                                    modifier = Modifier.fillMaxWidth(),
                                ) {
                                    Icon(Icons.Default.Cloud, contentDescription = null, modifier = Modifier.size(18.dp))
                                    Spacer(Modifier.width(8.dp))
                                    Text("Open Control")
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
