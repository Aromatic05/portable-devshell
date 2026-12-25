package com.portabledevshell.android.update

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import com.portabledevshell.android.BuildConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

data class AppReleaseInfo(
    val version: String,
    val tagName: String,
    val releaseNotes: String,
    val htmlUrl: String,
    val apkUrl: String,
    val apkSizeBytes: Long?,
    val sha256Url: String,
)

sealed interface AppUpdateCheckResult {
    data class UpToDate(val currentVersion: String, val latestVersion: String) : AppUpdateCheckResult
    data class UpdateAvailable(val currentVersion: String, val release: AppReleaseInfo) : AppUpdateCheckResult
}

@Serializable
private data class GitHubReleaseDto(
    @SerialName("tag_name") val tagName: String = "",
    val body: String = "",
    @SerialName("html_url") val htmlUrl: String = "",
    val assets: List<GitHubAssetDto> = emptyList(),
)

@Serializable
private data class GitHubAssetDto(
    val name: String = "",
    val size: Long = 0,
    @SerialName("browser_download_url") val downloadUrl: String = "",
)

class ApkUpdater(
    private val context: Context,
    private val latestReleaseApiUrl: String = DEFAULT_RELEASE_API_URL,
) {
    companion object {
        const val DEFAULT_RELEASE_API_URL =
            "https://api.github.com/repos/Aromatic05/portable-devshell/releases/latest"
        private fun apkAssetName(arch: String): String = "portable-devshell-android-$arch.apk"

        private val json = Json { ignoreUnknownKeys = true }

        fun normalizeVersion(raw: String): String =
            raw.trim().removePrefix("v").removePrefix("V")

        /**
         * Returns true if [candidate] is strictly newer than [current] using SemVer rules
         * (with optional leading 'v' and prerelease suffix ordering).
         */
        fun isNewerVersion(current: String, candidate: String): Boolean {
            val cur = parseSemVer(current) ?: return false
            val cand = parseSemVer(candidate) ?: return false
            if (cand.major != cur.major) return cand.major > cur.major
            if (cand.minor != cur.minor) return cand.minor > cur.minor
            if (cand.patch != cur.patch) return cand.patch > cur.patch
            // Stable release > prerelease of same major.minor.patch
            return when {
                cur.prerelease == null && cand.prerelease == null -> false
                cur.prerelease != null && cand.prerelease == null -> true
                cur.prerelease == null && cand.prerelease != null -> false
                else -> comparePrerelease(cand.prerelease!!, cur.prerelease!!) > 0
            }
        }

        fun parseSha256File(content: String, expectedFileName: String): String? {
            val lines = content.lineSequence()
                .map { it.trim() }
                .filter { it.isNotEmpty() && !it.startsWith("#") }
                .toList()
            for (line in lines) {
                val tokens = line.split(Regex("\\s+"))
                val hash = tokens.firstOrNull()?.lowercase() ?: continue
                if (!hash.matches(Regex("^[0-9a-f]{64}$"))) continue
                if (tokens.size < 2) continue
                val fileName = tokens.last().removePrefix("*").substringAfterLast('/')
                if (fileName == expectedFileName) return hash
            }
            return null
        }

        private fun parseGitHubRelease(dto: GitHubReleaseDto, arch: String): AppReleaseInfo {
            val apkName = apkAssetName(arch)
            val checksumName = "$apkName.sha256"
            val apkAsset = dto.assets.firstOrNull { it.name == apkName }
                ?: error("Release ${dto.tagName} does not contain $apkName.")
            require(apkAsset.downloadUrl.startsWith("https://")) {
                "Refusing non-HTTPS APK download URL: ${apkAsset.downloadUrl}"
            }
            val shaAsset = dto.assets.firstOrNull { it.name == checksumName }
                ?: error("Release ${dto.tagName} does not contain $checksumName.")
            require(shaAsset.downloadUrl.startsWith("https://")) {
                "Refusing non-HTTPS checksum URL: ${shaAsset.downloadUrl}"
            }
            return AppReleaseInfo(
                version = normalizeVersion(dto.tagName),
                tagName = dto.tagName,
                releaseNotes = dto.body.trim(),
                htmlUrl = dto.htmlUrl,
                apkUrl = apkAsset.downloadUrl,
                apkSizeBytes = apkAsset.size.takeIf { it > 0 },
                sha256Url = shaAsset.downloadUrl,
            )
        }

        internal fun checkRelease(jsonText: String, currentVersion: String, arch: String): AppUpdateCheckResult {
            val dto = json.decodeFromString<GitHubReleaseDto>(jsonText)
            val version = normalizeVersion(dto.tagName)
            require(version.isNotEmpty()) { "Release tag_name is empty." }
            val current = normalizeVersion(currentVersion)
            return if (isNewerVersion(current, version)) {
                AppUpdateCheckResult.UpdateAvailable(current, parseGitHubRelease(dto, arch))
            } else {
                AppUpdateCheckResult.UpToDate(current, version)
            }
        }

        private data class SemVer(
            val major: Int,
            val minor: Int,
            val patch: Int,
            val prerelease: String?,
        )

        private fun parseSemVer(raw: String): SemVer? {
            val cleaned = normalizeVersion(raw).substringBefore('+')
            val main = cleaned.substringBefore('-')
            val pre = cleaned.substringAfter('-', "").takeIf { it.isNotEmpty() }
            val parts = main.split('.')
            if (parts.isEmpty() || parts.size > 3) return null
            val major = parts[0].toIntOrNull() ?: return null
            val minor = parts.getOrNull(1)?.toIntOrNull() ?: 0
            val patch = parts.getOrNull(2)?.toIntOrNull() ?: 0
            return SemVer(major, minor, patch, pre)
        }

        private fun comparePrerelease(left: String, right: String): Int {
            val a = left.split('.')
            val b = right.split('.')
            val max = maxOf(a.size, b.size)
            for (i in 0 until max) {
                val ai = a.getOrNull(i) ?: return -1
                val bi = b.getOrNull(i) ?: return 1
                val aNum = ai.toLongOrNull()
                val bNum = bi.toLongOrNull()
                val cmp = when {
                    aNum != null && bNum != null -> aNum.compareTo(bNum)
                    aNum != null -> -1
                    bNum != null -> 1
                    else -> ai.compareTo(bi)
                }
                if (cmp != 0) return cmp
            }
            return 0
        }
    }

    private val http = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(120, TimeUnit.SECONDS)
        .followSslRedirects(false)
        .build()

    suspend fun checkForUpdate(currentVersion: String): Result<AppUpdateCheckResult> = withContext(Dispatchers.IO) {
        runCatching {
            val req = Request.Builder()
                .url(latestReleaseApiUrl)
                .header("Accept", "application/vnd.github+json")
                .header("User-Agent", "PortableDevShell-Android/$currentVersion")
                .build()
            val bodyText = http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) {
                    error("GitHub Releases check failed: HTTP ${resp.code}")
                }
                resp.body?.string() ?: error("Empty response from GitHub Releases API.")
            }
            checkRelease(bodyText, currentVersion, BuildConfig.APK_ARCH)
        }
    }

    suspend fun downloadVerifiedApk(
        release: AppReleaseInfo,
        onProgress: (String, Float?) -> Unit,
    ): Result<File> = withContext(Dispatchers.IO) {
        runCatching {
            onProgress("Fetching SHA-256 checksum...", null)
            val checksumRequest = Request.Builder()
                .url(release.sha256Url)
                .header("User-Agent", "PortableDevShell-Android")
                .build()
            val checksum = http.newCall(checksumRequest).execute().use { resp ->
                if (!resp.isSuccessful) error("Checksum download failed: HTTP ${resp.code}")
                resp.body?.string() ?: error("Empty checksum response.")
            }
            val expectedSha = parseSha256File(checksum, apkAssetName(BuildConfig.APK_ARCH))
                ?: error("Could not parse SHA-256 checksum from ${release.sha256Url}")

            val updatesDir = File(context.cacheDir, "updates").apply { mkdirs() }
            // Clean up any stale APKs before downloading the new one.
            updatesDir.listFiles()?.forEach { old ->
                if (old.isFile && old.name.endsWith(".apk")) old.delete()
            }
            val safeVersion = release.version.replace(Regex("[^A-Za-z0-9._-]"), "_")
            val targetApk = File(updatesDir, "portable-devshell-$safeVersion.apk")

            onProgress("Downloading v${release.version} APK...", if ((release.apkSizeBytes ?: -1L) > 0) 0f else null)
            val req = Request.Builder()
                .url(release.apkUrl)
                .header("User-Agent", "PortableDevShell-Android")
                .build()
            val digest = MessageDigest.getInstance("SHA-256")
            try {
                http.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) error("APK download failed: HTTP ${resp.code}")
                    val body = resp.body ?: error("Empty APK response body.")
                    val total = body.contentLength().takeIf { it > 0 } ?: (release.apkSizeBytes ?: -1L)
                    body.byteStream().use { input ->
                        targetApk.outputStream().use { output ->
                            val buffer = ByteArray(64 * 1024)
                            var copied = 0L
                            var lastPct = -1
                            while (true) {
                                val read = input.read(buffer)
                                if (read <= 0) break
                                output.write(buffer, 0, read)
                                digest.update(buffer, 0, read)
                                copied += read
                                if (total > 0) {
                                    val pct = ((copied * 100) / total).toInt().coerceIn(0, 100)
                                    if (pct != lastPct && pct % 5 == 0) {
                                        lastPct = pct
                                        onProgress(
                                            "Downloading v${release.version}... $pct% (${copied / (1024 * 1024)} MiB)",
                                            (copied.toFloat() / total.toFloat()).coerceIn(0f, 1f),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
                val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                if (actualSha != expectedSha) {
                    targetApk.delete()
                    error("APK SHA-256 mismatch: expected $expectedSha, got $actualSha")
                }
                onProgress("Verified SHA-256 (${actualSha.take(12)}...). Ready to install.", 1f)
                targetApk
            } catch (err: Throwable) {
                targetApk.delete()
                throw err
            }
        }
    }

    /**
     * Launches Android's system package installer for [apkFile].
     * Returns `true` if the installer UI was launched, or `false` if the user must first grant
     * "Install unknown apps" permission in system Settings (which this method opens).
     */
    fun launchInstall(apkFile: File): Result<Boolean> = runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !context.packageManager.canRequestPackageInstalls()
        ) {
            val settingsIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}"),
            ).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(settingsIntent)
            return@runCatching false
        }

        val apkUri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            apkFile,
        )
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(apkUri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(installIntent)
        true
    }
}
