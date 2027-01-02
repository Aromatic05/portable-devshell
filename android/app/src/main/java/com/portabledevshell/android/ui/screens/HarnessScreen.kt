package com.portabledevshell.android.ui.screens

import android.annotation.SuppressLint
import android.app.Activity
import android.app.DownloadManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Message
import android.provider.MediaStore
import android.util.Base64
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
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
import androidx.annotation.Keep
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
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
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
import java.io.File
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

private const val MAX_BLOB_DOWNLOAD_BYTES = 50 * 1024 * 1024
private const val MAX_BLOB_BASE64_CHARS = (MAX_BLOB_DOWNLOAD_BYTES / 3 + 2) * 4

private data class PendingBlobDownload(val fileName: String, val mimeType: String)

private fun openExternalUrl(ctx: Context, url: String) {
    if (url.startsWith("https://", ignoreCase = true) || url.startsWith("http://", ignoreCase = true)) {
        runCatching { ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
    }
}

@Keep
private class HarnessBlobDownloadBridge(
    private val appContext: Context,
    private val pending: ConcurrentHashMap<String, PendingBlobDownload>,
    private val scope: kotlinx.coroutines.CoroutineScope,
) {
    @Keep
    @JavascriptInterface
    fun onBlobData(token: String, base64Data: String, mimeType: String?) {
        val entry = pending.remove(token) ?: return
        val resolvedMime = mimeType?.substringBefore(';')?.trim().orEmpty().ifBlank { entry.mimeType }
        val safeName = sanitizeDownloadFileName(entry.fileName, resolvedMime)
        scope.launch {
            val saved = runCatching {
                require(base64Data.length <= MAX_BLOB_BASE64_CHARS) { "File exceeds 50 MB download limit" }
                withContext(Dispatchers.IO) {
                    val decoded = Base64.decode(base64Data, Base64.DEFAULT)
                    require(decoded.size <= MAX_BLOB_DOWNLOAD_BYTES) { "File exceeds 50 MB download limit" }
                    saveBlobToDownloads(appContext, decoded, safeName, resolvedMime)
                }
            }
            val msg = saved.fold(
                onSuccess = { "Saved $it to Downloads" },
                onFailure = { "Download failed: ${it.message ?: "unable to save file"}" },
            )
            Toast.makeText(appContext, msg, Toast.LENGTH_SHORT).show()
        }
    }

    @Keep
    @JavascriptInterface
    fun onBlobError(token: String) {
        if (pending.remove(token) != null) {
            scope.launch { Toast.makeText(appContext, "Download failed", Toast.LENGTH_SHORT).show() }
        }
    }
}

private fun sanitizeDownloadFileName(raw: String, mimeType: String): String {
    val cleaned = raw.replace(Regex("[\\\\/\\u0000-\\u001F]"), "_").trim().trimStart('.').take(180)
    if (cleaned.isNotBlank() && cleaned != "downloadfile.bin") return cleaned
    val ext = when (mimeType.substringBefore(';').trim().lowercase()) {
        "text/markdown" -> "md"
        "application/json" -> "json"
        "text/plain" -> "txt"
        "text/html" -> "html"
        "text/csv" -> "csv"
        else -> "bin"
    }
    return "harness-export.$ext"
}

private fun saveBlobToDownloads(context: Context, bytes: ByteArray, fileName: String, mimeType: String): String {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val resolver = context.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, fileName)
            put(MediaStore.Downloads.MIME_TYPE, mimeType)
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)?.let { uri ->
            try {
                resolver.openOutputStream(uri)?.use { it.write(bytes) } ?: error("Unable to open Downloads output stream")
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                resolver.update(uri, values, null, null)
                return fileName
            } catch (e: Exception) {
                runCatching { resolver.delete(uri, null, null) }
                throw e
            }
        }
    }
    val dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
        ?: File(context.filesDir, Environment.DIRECTORY_DOWNLOADS)
    dir.mkdirs()
    return File(dir, fileName).apply { writeBytes(bytes) }.name
}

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

    val isVisible by rememberUpdatedState(visible)
    val coroutineScope = rememberCoroutineScope()
    val pendingBlobDownloads = remember { ConcurrentHashMap<String, PendingBlobDownload>() }
    var webViewRef by remember { mutableStateOf<WebView?>(null) }
    var webViewGeneration by remember { mutableIntStateOf(0) }
    var canGoBack by remember { mutableStateOf(false) }
    var loadProgress by remember { mutableIntStateOf(100) }
    var webLoadError by remember { mutableStateOf<String?>(null) }
    var loadedKey by remember { mutableStateOf<Pair<String, Long>?>(null) }
    var clearHistoryOnNextFinish by remember { mutableStateOf(false) }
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
            pendingBlobDownloads.clear()
            pendingFileCallback?.onReceiveValue(null)
            pendingFileCallback = null
            webViewRef?.destroy()
            webViewRef = null
        }
    }

    LaunchedEffect(baseHarnessUrl, reloadNonce, pendingUrl, webViewRef, visible) {
        val wv = webViewRef ?: return@LaunchedEffect
        if (baseHarnessUrl == null) {
            loadedKey = null
            webLoadError = null
            canGoBack = false
            pendingBlobDownloads.clear()
            clearHistoryOnNextFinish = true
            wv.stopLoading()
            wv.loadUrl("about:blank")
            wv.clearHistory()
            return@LaunchedEffect
        }
        val key = baseHarnessUrl to reloadNonce
        val consumedPending = if (pendingUrl != null) viewModel.consumeHarnessPendingUrl() else null
        if (!visible && consumedPending == null) {
            return@LaunchedEffect
        }
        if (consumedPending != null && MobilePairUri.isHarnessExtensionUrl(consumedPending, savedControlUrl)) {
            val needsLoad = loadedKey != key || webLoadError != null || wv.url != consumedPending
            if (loadedKey?.first != baseHarnessUrl) clearHistoryOnNextFinish = true
            loadedKey = key
            if (needsLoad) {
                webLoadError = null
                wv.loadUrl(consumedPending)
            }
            return@LaunchedEffect
        }
        if (loadedKey != key) {
            if (loadedKey?.first != baseHarnessUrl) clearHistoryOnNextFinish = true
            loadedKey = key
            webLoadError = null
            wv.loadUrl(baseHarnessUrl)
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .then(if (visible) Modifier.imePadding() else Modifier),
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
                        settings.setSupportMultipleWindows(true)
                        settings.javaScriptCanOpenWindowsAutomatically = true

                        val cm = CookieManager.getInstance()
                        cm.setAcceptCookie(true)
                        cm.setAcceptThirdPartyCookies(this, false)

                        addJavascriptInterface(
                            HarnessBlobDownloadBridge(ctx.applicationContext, pendingBlobDownloads, coroutineScope),
                            "__harnessBlobDownload",
                        )

                        setDownloadListener { downloadUrl, userAgent, contentDisposition, mimeType, _ ->
                            if (downloadUrl.startsWith("blob:", ignoreCase = true)) {
                                val boundOrigin = MobilePairUri.extractOrigin(viewModel.savedControlUrl.value)
                                if (boundOrigin == null || MobilePairUri.extractOrigin(downloadUrl.substring(5)) != boundOrigin) {
                                    return@setDownloadListener
                                }
                                val cleanMime = mimeType?.substringBefore(';')?.trim().orEmpty()
                                    .ifBlank { "application/octet-stream" }
                                val guessedName = sanitizeDownloadFileName(
                                    URLUtil.guessFileName(downloadUrl, contentDisposition, cleanMime),
                                    cleanMime,
                                )
                                val token = UUID.randomUUID().toString()
                                pendingBlobDownloads[token] = PendingBlobDownload(guessedName, cleanMime)
                                evaluateJavascript(
                                    """
                                    (function(u,t,m,max){
                                      var b=window.__harnessBlobDownload;
                                      fetch(u).then(function(r){if(!r.ok)throw 0;return r.blob();}).then(function(bl){
                                        if(bl.size>max)throw 0;
                                        var rd=new FileReader();
                                        rd.onloadend=function(){var s=typeof rd.result==='string'?rd.result:'',i=s.indexOf(',');b&&b.onBlobData(t,i>=0?s.slice(i+1):s,bl.type||m);};
                                        rd.onerror=function(){b&&b.onBlobError(t);};
                                        rd.readAsDataURL(bl);
                                      }).catch(function(){b&&b.onBlobError(t);});
                                    })(${JSONObject.quote(downloadUrl)},${JSONObject.quote(token)},${JSONObject.quote(cleanMime)},$MAX_BLOB_DOWNLOAD_BYTES);
                                    """.trimIndent(),
                                    null,
                                )
                                return@setDownloadListener
                            }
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
                                    loadedKey = null
                                    if (isVisible) {
                                        viewModel.selectDestination(AppDestination.CONTROL)
                                    }
                                    return true
                                }
                                if (request?.isForMainFrame == true) {
                                    openExternalUrl(ctx, target)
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
                                if (clearHistoryOnNextFinish) {
                                    view?.clearHistory()
                                    clearHistoryOnNextFinish = false
                                }
                                canGoBack = view?.canGoBack() == true
                                CookieManager.getInstance().flush()
                                if (MobilePairUri.isHarnessExtensionUrl(url, viewModel.savedControlUrl.value)) {
                                    view?.evaluateJavascript(
                                        "(function(){if(window.__harnessBlobRevokePatched)return;window.__harnessBlobRevokePatched=true;var o=URL.revokeObjectURL.bind(URL);URL.revokeObjectURL=function(u){typeof u==='string'&&u.indexOf('blob:')===0?setTimeout(function(){o(u);},10000):o(u);};})();",
                                        null,
                                    )
                                }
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
                                if (request?.isForMainFrame != true) return
                                val statusCode = errorResponse?.statusCode ?: 200
                                when {
                                    statusCode == 401 || statusCode == 403 -> {
                                        loadedKey = null
                                        webLoadError = "Authentication required (HTTP $statusCode). Sign in on Control to continue."
                                        if (isVisible) {
                                            viewModel.selectDestination(AppDestination.CONTROL)
                                        }
                                    }
                                    statusCode == 404 -> {
                                        webLoadError = "Harness extension is not available on this Control server (HTTP 404)."
                                    }
                                    statusCode >= 500 -> {
                                        webLoadError = "Harness returned HTTP $statusCode."
                                    }
                                }
                            }

                            override fun onRenderProcessGone(
                                view: WebView?,
                                detail: RenderProcessGoneDetail?,
                            ): Boolean {
                                pendingBlobDownloads.clear()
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

                            override fun onCreateWindow(
                                view: WebView?,
                                isDialog: Boolean,
                                isUserGesture: Boolean,
                                resultMsg: Message?,
                            ): Boolean {
                                val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
                                var destroyed = false
                                val popupWebView = WebView(ctx)
                                lateinit var timeout: Runnable
                                fun destroyOnce() {
                                    if (destroyed) return
                                    destroyed = true
                                    popupWebView.removeCallbacks(timeout)
                                    runCatching { popupWebView.destroy() }
                                }
                                timeout = Runnable { destroyOnce() }
                                popupWebView.webViewClient = object : WebViewClient() {
                                    private var handled = false

                                    override fun shouldOverrideUrlLoading(
                                        popup: WebView?,
                                        request: WebResourceRequest?,
                                    ): Boolean {
                                        val target = request?.url?.toString().orEmpty()
                                        if (target.isBlank() || target == "about:blank") return false
                                        if (handled) return true
                                        handled = true
                                        when {
                                            target.startsWith("devshell://pair", ignoreCase = true) ->
                                                viewModel.pairFromUri(target, requireConfirmation = true)
                                            MobilePairUri.isHarnessExtensionUrl(target, viewModel.savedControlUrl.value) ->
                                                view?.loadUrl(target)
                                            else -> openExternalUrl(ctx, target)
                                        }
                                        popupWebView.post { destroyOnce() }
                                        return true
                                    }
                                }
                                popupWebView.postDelayed(timeout, 15_000L)
                                transport.webView = popupWebView
                                resultMsg.sendToTarget()
                                return true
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
