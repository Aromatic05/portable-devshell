package com.portabledevshell.android.ui.screens

import android.annotation.SuppressLint
import android.app.Activity
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.portabledevshell.android.BuildConfig
import com.portabledevshell.android.bridge.MobilePairUri
import com.portabledevshell.android.ui.components.CardCorner

internal fun String.isHttpUrl(): Boolean =
    startsWith("https://", ignoreCase = true) || startsWith("http://", ignoreCase = true)

internal fun Context.openExternalHttpUrl(url: String) {
    if (url.isHttpUrl()) {
        runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
    }
}

internal fun isSameOriginAs(url: String?, boundUrl: String?): Boolean {
    val boundOrigin = MobilePairUri.extractOrigin(boundUrl) ?: return false
    return MobilePairUri.extractOrigin(url) == boundOrigin
}

@SuppressLint("SetJavaScriptEnabled")
internal fun createDevShellWebView(
    context: Context,
    bgArgb: Int,
    initialVisible: Boolean,
    supportMultipleWindows: Boolean = false,
    configure: WebView.() -> Unit,
): WebView {
    if (BuildConfig.DEBUG) {
        WebView.setWebContentsDebuggingEnabled(true)
    }
    return WebView(context).apply {
        layoutParams = ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
        )
        setBackgroundColor(bgArgb)
        visibility = if (initialVisible) View.VISIBLE else View.INVISIBLE
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.setSupportZoom(false)
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        if (supportMultipleWindows) {
            settings.setSupportMultipleWindows(true)
            settings.javaScriptCanOpenWindowsAutomatically = true
        }
        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(this, false)
        configure()
    }
}

internal fun WebView?.detachAndDestroy() {
    runCatching {
        (this?.parent as? ViewGroup)?.removeView(this)
        this?.destroy()
    }
}

internal fun createWebViewDownloadListener(
    context: Context,
    isAllowedOrigin: (String) -> Boolean,
    openCrossOriginExternally: Boolean = false,
    onNonHttpDownload: ((downloadUrl: String, contentDisposition: String?, mimeType: String?) -> Unit)? = null,
): DownloadListener = DownloadListener { downloadUrl, userAgent, contentDisposition, mimeType, _ ->
    if (!downloadUrl.isHttpUrl()) {
        onNonHttpDownload?.invoke(downloadUrl, contentDisposition, mimeType)
        return@DownloadListener
    }
    val allowed = isAllowedOrigin(downloadUrl)
    if (!allowed && openCrossOriginExternally) {
        context.openExternalHttpUrl(downloadUrl)
        return@DownloadListener
    }
    val fileName = URLUtil.guessFileName(downloadUrl, contentDisposition, mimeType)
    val cookie = if (allowed) {
        CookieManager.getInstance().getCookie(downloadUrl)?.takeIf { it.isNotBlank() }
    } else {
        null
    }
    fun buildRequest(publicDir: Boolean) = DownloadManager.Request(Uri.parse(downloadUrl)).apply {
        setMimeType(mimeType)
        cookie?.let { addRequestHeader("Cookie", it) }
        userAgent?.takeIf { it.isNotBlank() }?.let { addRequestHeader("User-Agent", it) }
        setTitle(fileName)
        setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
        if (publicDir) {
            setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
        } else {
            setDestinationInExternalFilesDir(context, Environment.DIRECTORY_DOWNLOADS, fileName)
        }
    }
    val dm = context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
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
        Toast.makeText(context, "Downloading $fileName...", Toast.LENGTH_SHORT).show()
    }.onFailure {
        context.openExternalHttpUrl(downloadUrl)
    }
}

internal fun blockCrossOriginSubframeRequest(
    request: WebResourceRequest?,
    isAllowedOrigin: (String) -> Boolean,
): WebResourceResponse? {
    val req = request ?: return null
    val target = req.url?.toString().orEmpty()
    val dest = req.requestHeaders["Sec-Fetch-Dest"]?.lowercase()
    val isSubframeDoc = !req.isForMainFrame &&
        (dest == "iframe" || dest == "frame" || dest == "document")
    if (isSubframeDoc && !isAllowedOrigin(target)) {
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

internal class WebViewFileChooser {
    private var pendingCallback: ValueCallback<Array<Uri>>? = null
    internal var launchIntent: ((Intent) -> Unit)? = null

    fun onActivityResult(resultCode: Int, data: Intent?) {
        val uris = if (resultCode == Activity.RESULT_OK) {
            val clip = data?.clipData
            when {
                clip != null && clip.itemCount > 0 -> Array(clip.itemCount) { clip.getItemAt(it).uri }
                data?.data != null -> arrayOf(data.data!!)
                else -> null
            }
        } else {
            null
        }
        pendingCallback?.onReceiveValue(uris)
        pendingCallback = null
    }

    fun onShowFileChooser(
        filePathCallback: ValueCallback<Array<Uri>>?,
        fileChooserParams: WebChromeClient.FileChooserParams?,
    ): Boolean {
        cancelPending()
        pendingCallback = filePathCallback
        val intent = runCatching { fileChooserParams?.createIntent() }.getOrNull()
            ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
            }
        if (fileChooserParams?.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
            intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        }
        return runCatching {
            val launch = launchIntent ?: error("File chooser launcher unavailable")
            launch(intent)
            true
        }.getOrElse {
            cancelPending()
            true
        }
    }

    fun cancelPending() {
        pendingCallback?.onReceiveValue(null)
        pendingCallback = null
    }
}

@Composable
internal fun rememberWebViewFileChooser(): WebViewFileChooser {
    val chooser = remember { WebViewFileChooser() }
    val launcher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        chooser.onActivityResult(result.resultCode, result.data)
    }
    chooser.launchIntent = { launcher.launch(it) }
    DisposableEffect(chooser) {
        onDispose { chooser.cancelPending() }
    }
    return chooser
}

internal open class DevShellWebChromeClient(
    private val logTag: String,
    private val fileChooser: WebViewFileChooser,
    private val onProgress: (Int) -> Unit,
) : WebChromeClient() {
    override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {
        if (BuildConfig.DEBUG && consoleMessage?.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
            Log.e(
                logTag,
                "${consoleMessage.sourceId().orEmpty()}:${consoleMessage.lineNumber()} ${consoleMessage.message().orEmpty()}",
            )
        }
        return true
    }

    override fun onProgressChanged(view: WebView?, newProgress: Int) {
        onProgress(newProgress)
    }

    override fun onShowFileChooser(
        webView: WebView?,
        filePathCallback: ValueCallback<Array<Uri>>?,
        fileChooserParams: FileChooserParams?,
    ): Boolean = fileChooser.onShowFileChooser(filePathCallback, fileChooserParams)
}

@Composable
internal fun WebViewLoadingBar(
    pairingBusy: Boolean,
    loadProgress: Int,
    hasError: Boolean,
    modifier: Modifier = Modifier,
) {
    val barModifier = modifier.fillMaxWidth().height(2.dp)
    if (pairingBusy) {
        LinearProgressIndicator(
            modifier = barModifier,
            trackColor = MaterialTheme.colorScheme.background,
        )
    } else if (loadProgress in 1..99 && !hasError) {
        LinearProgressIndicator(
            progress = { loadProgress / 100f },
            modifier = barModifier,
            trackColor = MaterialTheme.colorScheme.background,
        )
    }
}

@Composable
internal fun WebViewStatusCard(
    icon: ImageVector,
    title: String,
    isError: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    val badgeColor = if (isError) {
        MaterialTheme.colorScheme.errorContainer.copy(alpha = 0.55f)
    } else {
        MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.6f)
    }
    val iconTint = if (isError) {
        MaterialTheme.colorScheme.error
    } else {
        MaterialTheme.colorScheme.primary
    }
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
                    color = badgeColor,
                    modifier = Modifier.size(56.dp),
                ) {
                    Icon(
                        imageVector = icon,
                        contentDescription = null,
                        tint = iconTint,
                        modifier = Modifier.padding(14.dp),
                    )
                }
                Text(title, style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center)
                content()
            }
        }
    }
}
