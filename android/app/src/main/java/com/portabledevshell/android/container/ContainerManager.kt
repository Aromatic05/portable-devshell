package com.portabledevshell.android.container

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import com.portabledevshell.android.BuildConfig
import com.portabledevshell.android.update.ApkUpdater
import com.termux.terminal.TerminalSession
import com.topjohnwu.superuser.Shell
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.security.MessageDigest
import java.security.DigestInputStream
import java.util.concurrent.TimeUnit

enum class ContainerBackend {
    ROOTFUL,
    PROOT,
}

@Serializable
data class ContainerStatusInfo(
    val running: Boolean = false,
    val pid: Long? = null,
    val rootfs: String? = null,
    val hostname: String? = null,
    val mntNs: String? = null,
)

@Serializable
data class WorkerStatusInfo(
    val running: Boolean = false,
    val pid: Long? = null,
    val state: String = "stopped",
    val enrolled: Boolean = false,
    val instance: String? = null,
    val workerVersion: String? = null,
    val workerSha256: String? = null,
)

@Serializable
data class ArchEnrollment(val instance: String, val origin: String)

private val defaultArchName = Regex("android-arch-[0-9a-f]{6}")

internal fun selectArchEnrollment(
    candidates: List<ArchEnrollment>,
    saved: String?,
): ArchEnrollment? = candidates.singleOrNull { it.instance == saved }
    ?: candidates.singleOrNull()?.takeIf { defaultArchName.matches(it.instance) }

@Serializable
private data class EnrollmentInfo(val instance: String)

class ContainerManager(private val context: Context) {
    companion object {
        const val DEFAULT_ROOTFS_DIR = "/data/local/devshell/arch-rootfs"
        const val DEFAULT_STATE_DIR = "/data/local/devshell/state"
        const val DEFAULT_HOSTNAME = "devshell-arch"
        private const val ARCH_WORKER = "/usr/local/bin/devshell-worker"
        private const val PROOT_COMMAND_TIMEOUT_MS = 30_000L
        val DOWNLOAD_USER_AGENT: String = "PortableDevShell-Android/${BuildConfig.VERSION_NAME}"

        internal fun buildDownloadHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(20, TimeUnit.SECONDS)
            .readTimeout(120, TimeUnit.SECONDS)
            .followRedirects(true)
            .build()

        internal fun buildDownloadRequest(
            url: String,
            userAgent: String = DOWNLOAD_USER_AGENT,
        ): Request = Request.Builder()
            .url(url)
            .header("User-Agent", userAgent)
            .build()

        fun shellQuote(value: String): String = "'${value.replace("'", "'\\''")}'"

        fun buildProotExecArgs(
            prootBinaryPath: String,
            rootfsPath: String,
            tmpDirPath: String,
            command: List<String>,
            user: String = "root",
            bindStorage: Boolean = true,
            sdcardAvailable: Boolean = true,
            killOnExit: Boolean = false,
        ): List<String> {
            val safeUser = user.trim().ifEmpty { "root" }
            val homeDir = if (safeUser == "root") "/root" else "/home/$safeUser"
            val args = mutableListOf(
                prootBinaryPath,
                "--link2symlink",
                "-0",
                "-r",
                rootfsPath,
                "-b",
                "/dev",
                "-b",
                "/proc",
                "-b",
                "/sys",
                "-b",
                "$tmpDirPath:/dev/shm",
            )
            if (killOnExit) args += "--kill-on-exit"
            if (bindStorage && sdcardAvailable) {
                args += listOf("-b", "/sdcard:/storage/emulated/0")
            }
            args += listOf(
                "-w",
                homeDir,
                "/usr/bin/env",
                "-i",
                "HOME=$homeDir",
                "USER=$safeUser",
                "LOGNAME=$safeUser",
                "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
                "TERM=xterm-256color",
                "COLORTERM=truecolor",
                "LANG=C.UTF-8",
                "DEVSHELL_ANDROID_CONTAINER=1",
                "DEVSHELL_ANDROID_PROOT=1",
                "PORTABLE_DEVSHELL_DISABLE_SELF_UPDATE=1",
            )
            if (command.isEmpty()) {
                args += listOf("/bin/bash", "-l")
            } else {
                args += command
            }
            return args
        }
    }

    private val json = Json { ignoreUnknownKeys = true }
    private val http = buildDownloadHttpClient()

    val containerBinary: File
        get() = File(context.applicationInfo.nativeLibraryDir, "libdevshell_container.so")

    val prootBinary: File
        get() = File(context.applicationInfo.nativeLibraryDir, "libproot.so")

    val linuxWorkerBinary: File
        get() = File(context.applicationInfo.nativeLibraryDir, "libdevshell_worker_linux.so")

    val androidWorkerBinary: File
        get() = File(context.applicationInfo.nativeLibraryDir, "libdevshell_worker_android.so")

    val prootRootfsDir: File
        get() = File(context.filesDir, "arch-rootfs")

    val prootTmpDir: File
        get() = File(context.filesDir, "proot-tmp").apply { mkdirs() }

    internal val archOperations = Mutex()
    private val prootLifecycle = Mutex()
    @Volatile private var prootBindStorage: Boolean? = null
    private val prootCommands = mutableSetOf<ProotChild>()
    private val prootWorkers = mutableMapOf<String, ProotChild>()
    private val prootTerminals = mutableSetOf<TerminalSession>()

    private class ProotChild(val process: Process, val output: File) {
        fun stop() {
            if (process.isAlive) process.destroy()
            check(process.waitFor(5, TimeUnit.SECONDS)) { "PRoot process did not exit." }
        }
    }

    suspend fun hasRoot(): Boolean = withContext(Dispatchers.IO) {
        Shell.getShell().isRoot
    }

    suspend fun activeBackend(): ContainerBackend =
        if (hasRoot()) ContainerBackend.ROOTFUL else ContainerBackend.PROOT

    suspend fun isRootfsInstalled(): Boolean = withContext(Dispatchers.IO) {
        if (hasRoot()) {
            val result = Shell.cmd(
                "[ -x ${shellQuote("$DEFAULT_ROOTFS_DIR/usr/bin/pacman")} ] || [ -x ${shellQuote("$DEFAULT_ROOTFS_DIR/bin/bash")} ]",
            ).exec()
            result.isSuccess
        } else {
            val root = prootRootfsDir
            File(root, "usr/bin/pacman").isFile || File(root, "usr/bin/bash").isFile || File(root, "bin/bash").isFile
        }
    }

    suspend fun queryStatus(): ContainerStatusInfo = withContext(Dispatchers.IO) {
        if (hasRoot()) {
            val cmd = "${shellQuote(containerBinary.absolutePath)} status --state-dir ${shellQuote(DEFAULT_STATE_DIR)}"
            val res = Shell.cmd(cmd).exec()
            val stdout = res.out.joinToString("\n").trim()
            check(res.isSuccess) { "Cannot query Arch container: ${res.err.joinToString()}" }
            json.decodeFromString<ContainerStatusInfo>(stdout).also {
                check(!it.running || it.rootfs == DEFAULT_ROOTFS_DIR) { "Unexpected active rootfs: ${it.rootfs}" }
            }
        } else {
            val running = prootBindStorage != null
            ContainerStatusInfo(
                running = running,
                pid = null,
                rootfs = if (running) prootRootfsDir.absolutePath else null,
                hostname = if (running) DEFAULT_HOSTNAME else null,
                mntNs = if (running) "proot" else null,
            )
        }
    }

    suspend fun downloadAndExtractRootfs(
        url: String,
        mirror: String?,
        expectedSha256: String? = null,
        sha256SumsUrl: String? = null,
        allowInsecureHttp: Boolean = false,
        onProgress: (String, Float?) -> Unit,
    ): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val trimmedUrl = url.trim()
            val isHttps = trimmedUrl.startsWith("https://", ignoreCase = true)
            val isHttp = trimmedUrl.startsWith("http://", ignoreCase = true)
            if (!isHttps && !(isHttp && allowInsecureHttp)) {
                error("Refusing non-HTTPS rootfs URL without explicit confirmation: $trimmedUrl")
            }

            val resolvedExpectedSha256 = normalizeSha256(expectedSha256)
                ?: sha256SumsUrl?.let { sumsUrl ->
                    onProgress("Fetching SHA-256 manifest...", null)
                    fetchExpectedSha256FromManifest(sumsUrl, trimmedUrl)
                }

            val cacheArchive = File(
                context.cacheDir,
                if (trimmedUrl.substringBefore('?').endsWith(".zst", ignoreCase = true)) {
                    "arch-rootfs.tar.zst"
                } else {
                    "arch-rootfs.tar.gz"
                },
            )
            try {
                onProgress("Downloading Arch rootfs from $trimmedUrl...", null)
                val digest = MessageDigest.getInstance("SHA-256")
                val request = buildDownloadRequest(trimmedUrl)
                http.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) {
                        error("Download failed with HTTP ${response.code}")
                    }
                    val body = response.body ?: error("Empty download response")
                    val total = body.contentLength()
                    body.byteStream().use { input ->
                        cacheArchive.outputStream().use { output ->
                            val buf = ByteArray(64 * 1024)
                            var copied = 0L
                            var lastPct = -1
                            while (true) {
                                val read = input.read(buf)
                                if (read <= 0) break
                                output.write(buf, 0, read)
                                digest.update(buf, 0, read)
                                copied += read
                                if (total > 0) {
                                    val pct = ((copied * 100) / total).toInt().coerceIn(0, 100)
                                    if (pct != lastPct && pct % 5 == 0) {
                                        lastPct = pct
                                        onProgress(
                                            "Downloading Arch rootfs... $pct% (${copied / (1024 * 1024)} MiB)",
                                            (copied.toFloat() / total.toFloat()).coerceIn(0f, 1f),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
                val actualSha256 = digest.digest().joinToString("") { "%02x".format(it) }
                if (resolvedExpectedSha256 != null && actualSha256 != resolvedExpectedSha256) {
                    error(
                        "Rootfs SHA-256 mismatch: expected $resolvedExpectedSha256, got $actualSha256",
                    )
                }
                onProgress(
                    if (resolvedExpectedSha256 != null) {
                        "SHA-256 verified (${actualSha256.take(12)}...). Extracting..."
                    } else {
                        "Downloaded (SHA-256 ${actualSha256.take(12)}...). Extracting..."
                    },
                    null,
                )
                extractRootfsArchive(cacheArchive, mirror, onProgress).getOrThrow()
            } finally {
                cacheArchive.delete()
            }
            Unit
        }
    }

    suspend fun importLocalRootfs(
        uri: Uri,
        mirror: String?,
        expectedSha256: String? = null,
        onProgress: (String, Float?) -> Unit,
    ): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val normalizedExpected = normalizeSha256(expectedSha256)
            val name = resolveDisplayName(uri) ?: uri.lastPathSegment.orEmpty()
            val cacheArchive = File(
                context.cacheDir,
                if (name.endsWith(".zst", ignoreCase = true)) "imported-rootfs.tar.zst" else "imported-rootfs.tar.gz",
            )
            try {
                onProgress("Copying local tarball...", null)
                val digest = MessageDigest.getInstance("SHA-256")
                context.contentResolver.openInputStream(uri)?.use { input ->
                    cacheArchive.outputStream().use { output ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val read = input.read(buf)
                            if (read <= 0) break
                            output.write(buf, 0, read)
                            digest.update(buf, 0, read)
                        }
                    }
                } ?: error("Unable to open selected tarball")
                val actualSha256 = digest.digest().joinToString("") { "%02x".format(it) }
                if (normalizedExpected != null && actualSha256 != normalizedExpected) {
                    error(
                        "Imported rootfs SHA-256 mismatch: expected $normalizedExpected, got $actualSha256",
                    )
                }
                extractRootfsArchive(cacheArchive, mirror, onProgress).getOrThrow()
            } finally {
                cacheArchive.delete()
            }
            Unit
        }
    }

    private fun resolveDisplayName(uri: Uri): String? = runCatching {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (idx >= 0 && cursor.moveToFirst()) cursor.getString(idx) else null
        }
    }.getOrNull()

    private fun normalizeSha256(raw: String?): String? {
        val cleaned = raw?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
        if (!Regex("^[0-9a-f]{64}$").matches(cleaned)) {
            error("Invalid SHA-256 digest format (expected 64 hex characters).")
        }
        return cleaned
    }

    private fun fetchExpectedSha256FromManifest(sumsUrl: String, archiveUrl: String): String {
        if (!sumsUrl.startsWith("https://", ignoreCase = true)) {
            error("Refusing non-HTTPS SHA-256 manifest URL: $sumsUrl")
        }
        val targetName = archiveUrl.substringAfterLast('/').substringBefore('?')
        val req = buildDownloadRequest(sumsUrl)
        http.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) {
                error("Failed to fetch SHA-256 manifest (HTTP ${resp.code})")
            }
            val body = resp.body?.string().orEmpty()
            for (line in body.lineSequence()) {
                val trimmed = line.trim()
                if (trimmed.isEmpty() || trimmed.startsWith("#")) continue
                val parts = trimmed.split(Regex("\\s+"), limit = 2)
                if (parts.size == 2) {
                    val hash = parts[0].lowercase()
                    val filename = parts[1].removePrefix("*").substringAfterLast('/')
                    if (filename == targetName && Regex("^[0-9a-f]{64}$").matches(hash)) {
                        return hash
                    }
                }
            }
            error("SHA-256 entry for $targetName not found in $sumsUrl")
        }
    }

    private suspend fun extractRootfsArchive(
        archive: File,
        mirror: String?,
        onProgress: (String, Float?) -> Unit,
    ): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val rootful = hasRoot()
            val dest = if (rootful) DEFAULT_ROOTFS_DIR else prootRootfsDir.absolutePath
            onProgress("Extracting and preparing Arch rootfs into $dest...", null)
            val args = mutableListOf(
                "extract-rootfs", "--archive", archive.absolutePath, "--dest", dest,
                "--arch", ArchRootfsSources.deviceArch(),
            )
            mirror?.takeIf { it.isNotBlank() }?.let { args += listOf("--mirror", it) }
            val (ok, output) = if (rootful) {
                check(!queryStatus().running) { "Stop the Arch container before replacing its rootfs." }
                val result = Shell.cmd((listOf(containerBinary.absolutePath) + args).joinToString(" ", transform = ::shellQuote)).exec()
                result.isSuccess to (result.err + result.out).joinToString("\n")
            } else {
                prootLifecycle.withLock {
                    check(prootBindStorage == null) { "Stop the Arch container before replacing its rootfs." }
                    runLocalBinary(containerBinary, args)
                }
            }
            if (!ok) error("Arch rootfs installation failed: $output")
            onProgress("Arch rootfs ready.", 1f)
        }
    }

    suspend fun startContainer(
        bindStorage: Boolean = true,
        optimizeAndroid: Boolean = false,
        mirror: String? = null,
    ): Result<ContainerStatusInfo> = withContext(Dispatchers.IO) {
        runCatching {
            val bundledWorker = linuxWorkerBinary
            check(bundledWorker.isFile) { "APK is missing the bundled Arch Worker (${bundledWorker.name})." }
            if (hasRoot()) {
                val bindArg = if (bindStorage) " --bind-storage" else ""
                val optArg = if (optimizeAndroid) " --optimize-android" else ""
                val mirrorArg = mirror?.takeIf { it.isNotBlank() }?.let { " --mirror ${shellQuote(it)}" } ?: ""
                val cmd = "${shellQuote(containerBinary.absolutePath)} start " +
                    "--rootfs ${shellQuote(DEFAULT_ROOTFS_DIR)} " +
                    "--state-dir ${shellQuote(DEFAULT_STATE_DIR)} " +
                    "--hostname ${shellQuote(DEFAULT_HOSTNAME)} " +
                    "--arch ${shellQuote(ArchRootfsSources.deviceArch())}" +
                    "$bindArg$optArg$mirrorArg"
                val res = Shell.cmd(cmd).to(mutableListOf(), mutableListOf()).exec()
                if (!res.isSuccess) {
                    val detail = (res.err + res.out).joinToString("\n").trim()
                    error(detail.ifEmpty { "Container start exited with code ${res.code} without output." })
                }
                val stdout = res.out.joinToString("\n").trim()
                json.decodeFromString<ContainerStatusInfo>(stdout)
            } else {
                prootLifecycle.withLock {
                    if (prootBindStorage == null) {
                        val workerDest = File(prootRootfsDir, ARCH_WORKER.removePrefix("/"))
                        check(File(prootRootfsDir, "usr/bin/bash").isFile) { "Arch rootfs is not installed yet." }
                        workerDest.parentFile?.mkdirs()
                        val staging = File(workerDest.parentFile, ".devshell-worker.tmp")
                        try {
                            bundledWorker.copyTo(staging, overwrite = true)
                            check(staging.setExecutable(true, false) && staging.renameTo(workerDest)) {
                                "Failed to install the bundled Arch Worker."
                            }
                        } finally {
                            staging.delete()
                        }
                        if (!mirror.isNullOrBlank()) {
                            val (ok, output) = runLocalBinary(
                                containerBinary,
                                listOf(
                                    "bootstrap-config", "--rootfs", prootRootfsDir.absolutePath,
                                    "--arch", ArchRootfsSources.deviceArch(), "--mirror", mirror,
                                ),
                            )
                            check(ok) { "PRoot bootstrap failed: $output" }
                        }
                        val (ok, output) = runProotOnceLocked(listOf("/bin/bash", "-c", "true"), 5_000, bindStorage)
                        check(ok) { "PRoot launch probe failed: $output" }
                        prootBindStorage = bindStorage
                    }
                    ContainerStatusInfo(
                        running = true,
                        rootfs = prootRootfsDir.absolutePath,
                        hostname = DEFAULT_HOSTNAME,
                        mntNs = "proot",
                    )
                }
            }
        }
    }

    suspend fun stopContainer(): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            if (hasRoot()) {
                val cmd = "${shellQuote(containerBinary.absolutePath)} stop --state-dir ${shellQuote(DEFAULT_STATE_DIR)}"
                val res = Shell.cmd(cmd).exec()
                if (!res.isSuccess) {
                    error("Container stop failed: ${(res.err + res.out).joinToString("\n")}")
                }
            } else {
                prootLifecycle.withLock { stopProotLocked() }
            }
            Unit
        }
    }

    suspend fun syncDns(servers: List<String>): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val joined = servers.filter { it.isNotBlank() }.joinToString(",")
            if (hasRoot()) {
                val cmd = "${shellQuote(containerBinary.absolutePath)} sync-dns " +
                    "--rootfs ${shellQuote(DEFAULT_ROOTFS_DIR)} --servers ${shellQuote(joined)}"
                val res = Shell.cmd(cmd).exec()
                if (!res.isSuccess) {
                    error("sync-dns failed: ${(res.err + res.out).joinToString("\n")}")
                }
            } else {
                prootLifecycle.withLock {
                    if (!prootRootfsDir.isDirectory) return@withLock
                    val (ok, output) = runLocalBinary(
                        containerBinary,
                        listOf("sync-dns", "--rootfs", prootRootfsDir.absolutePath, "--servers", joined),
                    )
                    check(ok) { "Rootless sync-dns failed: $output" }
                }
            }
        }
    }

    private fun spawnProot(
        command: List<String>,
        bindStorage: Boolean,
        user: String = "root",
        killOnExit: Boolean = true,
    ): ProotChild {
        check(prootBinary.isFile) { "Bundled PRoot binary not found (${prootBinary.absolutePath})." }
        val argv = buildProotExecArgs(
            prootBinaryPath = prootBinary.absolutePath,
            rootfsPath = prootRootfsDir.absolutePath,
            tmpDirPath = prootTmpDir.absolutePath,
            command = command,
            user = user,
            bindStorage = bindStorage,
            sdcardAvailable = File("/sdcard").exists(),
            killOnExit = killOnExit,
        )
        val output = File.createTempFile("proot-", ".log", context.cacheDir)
        val pb = ProcessBuilder(argv)
            .directory(context.filesDir)
            .redirectErrorStream(true)
            .redirectOutput(output)
        pb.environment().apply {
            put("PROOT_TMP_DIR", prootTmpDir.absolutePath)
            put("PROOT_NO_SECCOMP", "1")
            remove("LD_PRELOAD")
        }
        return try {
            ProotChild(pb.start(), output).also { it.process.outputStream.close() }
        } catch (error: Exception) {
            output.delete()
            throw error
        }
    }

    private suspend fun awaitProotExit(child: ProotChild, timeoutMs: Long): Boolean =
        withTimeoutOrNull(timeoutMs) {
            while (child.process.isAlive) delay(50)
            true
        } == true

    private suspend fun readProotResult(child: ProotChild, timeoutMs: Long): Pair<Boolean, String> {
        val exited = awaitProotExit(child, timeoutMs)
        return if (exited) {
            (child.process.exitValue() == 0) to child.output.readText().trim()
        } else {
            false to "PRoot command timed out.\n${child.output.readText().trim()}"
        }
    }

    private suspend fun runProotOnceLocked(
        command: List<String>,
        timeoutMs: Long = PROOT_COMMAND_TIMEOUT_MS,
        bindStorage: Boolean = prootBindStorage ?: false,
    ): Pair<Boolean, String> {
        val child = spawnProot(command, bindStorage)
        prootCommands.add(child)
        try {
            return readProotResult(child, timeoutMs)
        } finally {
            child.stop()
            child.output.delete()
            prootCommands.remove(child)
        }
    }

    private suspend fun <T> prootResult(onFailure: (String) -> T, block: suspend () -> T): T = try {
        block()
    } catch (error: CancellationException) {
        throw error
    } catch (error: Exception) {
        onFailure(error.message ?: "PRoot command failed.")
    }

    suspend fun execInContainer(
        command: List<String>,
        user: String = "root",
        timeoutMs: Long = PROOT_COMMAND_TIMEOUT_MS,
        stdoutOnly: Boolean = false,
    ): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        if (hasRoot()) {
            val args = command.joinToString(" ") { shellQuote(it) }
            val cmd = "${shellQuote(containerBinary.absolutePath)} enter " +
                "--state-dir ${shellQuote(DEFAULT_STATE_DIR)} --user ${shellQuote(user)} -- $args"
            val res = Shell.cmd(cmd).to(mutableListOf(), mutableListOf()).exec()
            if (res.isSuccess && stdoutOnly) return@withContext true to res.out.joinToString("\n").trim()
            val combined = (res.out + res.err).joinToString("\n").trim()
            res.isSuccess to if (res.isSuccess) combined else combined.ifEmpty {
                "Container command exited with code ${res.code} without output."
            }
        } else {
            prootResult({ false to it }) {
                val child = prootLifecycle.withLock {
                    val bindStorage = checkNotNull(prootBindStorage) { "Start the Arch container first." }
                    spawnProot(command, bindStorage, user).also { prootCommands.add(it) }
                }
                try {
                    readProotResult(child, timeoutMs)
                } finally {
                    withContext(NonCancellable) {
                        prootLifecycle.withLock {
                            child.stop()
                            child.output.delete()
                            prootCommands.remove(child)
                        }
                    }
                }
            }
        }
    }

    private suspend fun stopProotLocked() {
        prootCommands.forEach { it.stop() }
        prootWorkers.values.forEach {
            it.stop()
            it.output.delete()
        }
        prootWorkers.clear()
        withContext(Dispatchers.Main.immediate) {
            prootTerminals.forEach { it.finishIfRunning() }
            val stopped = withTimeoutOrNull(5_000) {
                while (prootTerminals.any { it.isRunning }) delay(50)
                true
            }
            check(stopped == true) { "PRoot terminal did not exit." }
            prootTerminals.clear()
        }
        prootBindStorage = null
    }

    suspend fun startProotTerminal(session: TerminalSession, cols: Int, rows: Int) {
        prootLifecycle.withLock {
            check(prootBindStorage != null) { "Start the Arch container first." }
            withContext(Dispatchers.Main.immediate) {
                prootTerminals.removeAll { !it.isRunning }
                // Termux starts the tracer on the first size update, not in its constructor.
                session.updateSize(cols, rows, 1, 1)
                prootTerminals.add(session)
            }
        }
    }

    private suspend fun queryProotWorkerLocked(instance: String): WorkerStatusInfo {
        if (!File(prootRootfsDir, ARCH_WORKER.removePrefix("/")).isFile) return WorkerStatusInfo()
        val (ok, output) = runProotOnceLocked(listOf(ARCH_WORKER, "status", "--instance", instance), 3_000)
        return if (ok) parseWorkerStatus(output) else WorkerStatusInfo()
    }

    private suspend fun startProotWorkerLocked(instance: String): Pair<Boolean, String> {
        val bindStorage = checkNotNull(prootBindStorage) { "Start the Arch container first." }
        val existing = prootWorkers[instance]
        if (existing != null && !existing.process.isAlive) {
            existing.output.delete()
            prootWorkers.remove(instance)
        }
        val child = prootWorkers.getOrPut(instance) {
            spawnProot(listOf(ARCH_WORKER, "_service-run", "--instance", instance), bindStorage, killOnExit = false)
        }
        val status = withTimeoutOrNull(15_000) {
            while (child.process.isAlive) {
                val current = queryProotWorkerLocked(instance)
                if (current.running) return@withTimeoutOrNull current
                delay(200)
            }
            null
        }
        if (status != null && child.process.isAlive) return true to "Worker $instance started (PID ${status.pid})."
        child.stop()
        val output = child.output.readText().trim()
        child.output.delete()
        prootWorkers.remove(instance)
        return false to output.ifEmpty { "Worker $instance did not become ready. Check Worker logs." }
    }

    private val packagedSha by lazy {
        val digest = MessageDigest.getInstance("SHA-256")
        DigestInputStream(linuxWorkerBinary.inputStream(), digest).use { stream ->
            val buffer = ByteArray(64 * 1024)
            while (stream.read(buffer) != -1) Unit
        }
        digest.digest().joinToString("") { "%02x".format(it) }
    }

    private suspend fun archCommand(vararg args: String): String {
        val (ok, output) = execInContainer(args.toList(), stdoutOnly = true)
        check(ok) { output.ifBlank { "Arch Worker command failed" } }
        return output
    }

    internal suspend fun discoverRootfulWorkers(): List<ArchEnrollment> = withContext(Dispatchers.IO) {
        check(hasRoot()) { "Root access lost" }
        val sha = archCommand("/bin/sh", "-c", "if [ -e $ARCH_WORKER ]; then sha256sum $ARCH_WORKER; fi").substringBefore(' ')
        if (sha != packagedSha) {
            if (sha.isNotEmpty()) {
                val version = archCommand(ARCH_WORKER, "--version").substringAfterLast(' ')
                check(version == BuildConfig.VERSION_NAME || ApkUpdater.isNewerVersion(version, BuildConfig.VERSION_NAME)) {
                    "Cannot replace Arch Worker $version with APK ${BuildConfig.VERSION_NAME}."
                }
            }
            val cmd = listOf(containerBinary.absolutePath, "sync-worker", "--rootfs", DEFAULT_ROOTFS_DIR,
                "--worker-bin", linuxWorkerBinary.absolutePath).joinToString(" ", transform = ::shellQuote)
            val result = Shell.cmd(cmd).exec()
            check(result.isSuccess) { "Worker installation failed: ${result.err.joinToString()}" }
            check(archCommand("sha256sum", ARCH_WORKER).substringBefore(' ') == packagedSha) { "Worker checksum mismatch" }
        }
        json.decodeFromString<List<ArchEnrollment>>(archCommand(ARCH_WORKER, "_android-arch"))
    }

    internal suspend fun manageRootfulWorker(instance: String, start: Boolean): WorkerStatusInfo = withContext(Dispatchers.IO) {
        val args = mutableListOf(ARCH_WORKER, "_android-arch", "--instance", instance)
        if (start) args += "--start"
        val status = json.decodeFromString<WorkerStatusInfo>(archCommand(*args.toTypedArray()))
        check(status.instance == instance && status.enrolled && (!start || status.running)) { "Invalid Worker status" }
        check(!status.running || status.workerSha256 == packagedSha) { "Running Worker checksum mismatch" }
        status
    }

    suspend fun probeArchWorker(): Pair<Boolean, String> = execInContainer(listOf(ARCH_WORKER, "--version"))

    suspend fun enrollWorker(controllerUrl: String, deviceCode: String): Pair<String?, String> =
        withContext(Dispatchers.IO) {
            val args = listOf(ARCH_WORKER, "enroll", "--controller", controllerUrl.trim(), "--device-code", deviceCode.trim())
            if (hasRoot()) {
                val (ok, output) = execInContainer(args + "--enroll-only")
                return@withContext if (ok) {
                    runCatching { parseEnrollment(output).instance to output }
                        .getOrElse { null to "Worker enrollment result was invalid:\n$output" }
                } else {
                    null to output
                }
            }
            prootResult({ null to it }) {
                prootLifecycle.withLock {
                    check(prootBindStorage != null) { "Start the Arch container first." }
                    val (ok, output) = runProotOnceLocked(args + "--enroll-only", 75_000)
                    if (!ok) return@withLock null to output
                    val instance = parseEnrollment(output).instance
                    val (started, startOutput) = prootResult({ false to it }) { startProotWorkerLocked(instance) }
                    // The Device Code has been consumed; retry start, never enrollment.
                    instance to if (started) "$output\n$startOutput" else "$output\nWorker start failed: $startOutput"
                }
            }
        }

    private fun parseEnrollment(output: String): EnrollmentInfo =
        json.decodeFromString(output.substring(output.indexOf('{'), output.lastIndexOf('}') + 1))

    suspend fun startProotWorker(instance: String): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        val name = instance.trim()
        prootResult({ false to it }) { prootLifecycle.withLock { startProotWorkerLocked(name) } }
    }

    suspend fun stopWorker(instance: String): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        val name = instance.trim()
        val command = listOf(ARCH_WORKER, "stop", "--instance", name)
        if (hasRoot()) return@withContext execInContainer(command)
        prootResult({ false to it }) {
            prootLifecycle.withLock {
                val child = prootWorkers[name] ?: return@withLock true to "Worker $name is stopped."
                val (ok, output) = runProotOnceLocked(command, 15_000)
                val graceful = ok && awaitProotExit(child, 2_000)
                child.stop()
                child.output.delete()
                prootWorkers.remove(name)
                true to if (graceful) output else "Worker $name was stopped by terminating its PRoot process.\n$output"
            }
        }
    }

    suspend fun workerLogs(instance: String): Pair<Boolean, String> {
        return execInContainer(
            listOf("/usr/local/bin/devshell-worker", "logs", "--instance", instance.trim()),
        )
    }

    suspend fun queryProotWorkerStatus(instance: String): WorkerStatusInfo = withContext(Dispatchers.IO) {
        prootResult({ WorkerStatusInfo() }) {
            prootLifecycle.withLock { queryProotWorkerLocked(instance.trim()) }
        }
    }

    suspend fun resetRootfs(): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            if (hasRoot()) {
                stopContainer().getOrThrow()
                val postStop = queryStatus()
                check(!postStop.running) { "Refusing to remove rootfs while container (PID ${postStop.pid}) is still running." }
                val res = Shell.cmd("rm -rf ${shellQuote(DEFAULT_ROOTFS_DIR)}").exec()
                if (!res.isSuccess) {
                    error("Failed to remove rootfs: ${(res.err + res.out).joinToString("\n")}")
                }
            } else {
                prootLifecycle.withLock {
                    stopProotLocked()
                    check(!prootRootfsDir.exists() || prootRootfsDir.deleteRecursively()) {
                        "Failed to remove rootless Arch rootfs at ${prootRootfsDir.absolutePath}"
                    }
                }
            }
        }
    }

    private fun runLocalBinary(binary: File, args: List<String>): Pair<Boolean, String> {
        if (!binary.isFile) {
            return false to "Bundled binary not found (${binary.absolutePath})."
        }
        return runCatching {
            val pb = ProcessBuilder(listOf(binary.absolutePath) + args)
                .directory(context.filesDir)
                .redirectErrorStream(true)
            val proc = pb.start()
            val output = proc.inputStream.bufferedReader().use { it.readText() }.trim()
            val code = proc.waitFor()
            (code == 0) to output
        }.getOrElse { err ->
            false to (err.message ?: "Failed to execute ${binary.name}.")
        }
    }

    // ---- Non-root Native Android Worker (uses bundled Bionic libdevshell_worker_android.so) ----

    private fun nativeWorkerHomeDir(): File = File(context.filesDir, ".portable-devshell").apply { mkdirs() }

    private fun nativeWorkerTmpDir(): File = File(context.filesDir, "worker-tmp").apply { mkdirs() }

    suspend fun runNativeAndroidWorkerCommand(args: List<String>): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        val bin = androidWorkerBinary
        if (!bin.isFile) {
            return@withContext false to "Bundled Android worker binary not found (${bin.absolutePath})."
        }
        runCatching {
            val homeDir = context.filesDir
            val devshellHome = nativeWorkerHomeDir()
            val tmpDir = nativeWorkerTmpDir()
            val pb = ProcessBuilder(listOf(bin.absolutePath) + args)
                .directory(homeDir)
                .redirectErrorStream(true)
            pb.environment().apply {
                put("HOME", homeDir.absolutePath)
                put("TMPDIR", tmpDir.absolutePath)
                put("XDG_RUNTIME_DIR", tmpDir.absolutePath)
                put("PORTABLE_DEVSHELL_HOME", devshellHome.absolutePath)
                put("PATH", "${context.applicationInfo.nativeLibraryDir}:/system/bin:/system/xbin")
            }
            val proc = pb.start()
            val output = proc.inputStream.bufferedReader().use { it.readText() }.trim()
            val code = proc.waitFor()
            (code == 0) to output
        }.getOrElse { err ->
            false to (err.message ?: "Failed to execute Android worker.")
        }
    }

    suspend fun enrollNativeAndroidWorker(
        controllerUrl: String,
        deviceCode: String,
        replaceRunning: Boolean = false,
    ): Pair<Boolean, String> {
        val args = mutableListOf(
            "enroll",
            "--controller",
            controllerUrl.trim(),
            "--device-code",
            deviceCode.trim(),
        )
        if (replaceRunning) {
            args += "--replace-running"
        }
        return runNativeAndroidWorkerCommand(args)
    }

    suspend fun startNativeAndroidWorker(instance: String): Pair<Boolean, String> {
        return runNativeAndroidWorkerCommand(listOf("start", "--instance", instance.trim()))
    }

    suspend fun stopNativeAndroidWorker(instance: String): Pair<Boolean, String> {
        return runNativeAndroidWorkerCommand(listOf("stop", "--instance", instance.trim()))
    }

    suspend fun nativeAndroidWorkerLogs(instance: String): Pair<Boolean, String> {
        return runNativeAndroidWorkerCommand(listOf("logs", "--instance", instance.trim()))
    }

    suspend fun queryNativeAndroidWorkerStatus(instance: String): WorkerStatusInfo {
        val (ok, output) = runNativeAndroidWorkerCommand(listOf("status", "--instance", instance.trim()))
        if (!ok || output.isBlank()) return WorkerStatusInfo()
        return parseWorkerStatus(output)
    }

    private fun parseWorkerStatus(raw: String): WorkerStatusInfo {
        val jsonStart = raw.indexOf('{')
        if (jsonStart < 0) return WorkerStatusInfo()
        return runCatching {
            json.decodeFromString<WorkerStatusInfo>(raw.substring(jsonStart))
        }.getOrDefault(WorkerStatusInfo())
    }

    suspend fun installPackages(packages: List<String>): Pair<Boolean, String> {
        return execInContainer(listOf("/usr/local/bin/devshell-arch-init") + packages, timeoutMs = 30 * 60_000L)
    }

    fun buildInteractiveEnterCommand(user: String = "root"): String {
        val bin = shellQuote(containerBinary.absolutePath)
        val state = shellQuote(DEFAULT_STATE_DIR)
        val u = shellQuote(user)
        return "su -c \"$bin enter --state-dir $state --user $u\""
    }

    fun buildInteractiveProotArgs(user: String = "root"): List<String> = buildProotExecArgs(
        prootBinaryPath = prootBinary.absolutePath,
        rootfsPath = prootRootfsDir.absolutePath,
        tmpDirPath = prootTmpDir.absolutePath,
        command = emptyList(),
        user = user,
        bindStorage = prootBindStorage == true,
        killOnExit = true,
        sdcardAvailable = File("/sdcard").exists(),
    )
}
