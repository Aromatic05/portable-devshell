package com.portabledevshell.android.container

import android.content.Context
import android.net.Uri
import com.topjohnwu.superuser.Shell
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.security.MessageDigest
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
)

class ContainerManager(private val context: Context) {
    companion object {
        const val DEFAULT_ROOTFS_DIR = "/data/local/devshell/arch-rootfs"
        const val DEFAULT_STATE_DIR = "/data/local/devshell/state"
        const val DEFAULT_HOSTNAME = "devshell-arch"

        fun shellQuote(value: String): String = "'${value.replace("'", "'\\''")}'"

        fun buildProotExecArgs(
            prootBinaryPath: String,
            rootfsPath: String,
            tmpDirPath: String,
            command: List<String>,
            user: String = "root",
            bindStorage: Boolean = true,
            sdcardAvailable: Boolean = true,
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
    private val http = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(120, TimeUnit.SECONDS)
        .followRedirects(true)
        .build()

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

    private val prootRunningMarker: File
        get() = File(File(context.filesDir, "proot-state").apply { mkdirs() }, "running")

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
            if (res.isSuccess && stdout.isNotEmpty()) {
                runCatching { json.decodeFromString<ContainerStatusInfo>(stdout) }
                    .getOrDefault(ContainerStatusInfo())
            } else {
                ContainerStatusInfo()
            }
        } else {
            val running = prootRunningMarker.isFile && isRootfsInstalled()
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
        onProgress: (String) -> Unit,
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
                    onProgress("Fetching SHA-256 manifest...")
                    fetchExpectedSha256FromManifest(sumsUrl, trimmedUrl)
                }

            val cacheArchive = File(
                context.cacheDir,
                if (trimmedUrl.endsWith(".zst")) "arch-rootfs.tar.zst" else "arch-rootfs.tar.gz",
            )
            try {
                onProgress("Downloading Arch rootfs from $trimmedUrl...")
                val digest = MessageDigest.getInstance("SHA-256")
                val request = Request.Builder().url(trimmedUrl).build()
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
                                    val pct = ((copied * 100) / total).toInt()
                                    if (pct != lastPct && pct % 5 == 0) {
                                        lastPct = pct
                                        onProgress("Downloading Arch rootfs... $pct% (${copied / (1024 * 1024)} MiB)")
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
        onProgress: (String) -> Unit,
    ): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val normalizedExpected = normalizeSha256(expectedSha256)
            val name = uri.lastPathSegment.orEmpty()
            val cacheArchive = File(
                context.cacheDir,
                if (name.endsWith(".zst")) "imported-rootfs.tar.zst" else "imported-rootfs.tar.gz",
            )
            try {
                onProgress("Copying local tarball...")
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
        val req = Request.Builder().url(sumsUrl).build()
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
        onProgress: (String) -> Unit,
    ): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val archHint = ArchRootfsSources.deviceArch()
            if (hasRoot()) {
                onProgress("Extracting rootfs into $DEFAULT_ROOTFS_DIR...")
                val extractCmd = "${shellQuote(containerBinary.absolutePath)} extract-rootfs " +
                    "--archive ${shellQuote(archive.absolutePath)} " +
                    "--dest ${shellQuote(DEFAULT_ROOTFS_DIR)}"
                val res = Shell.cmd(extractCmd).exec()
                if (!res.isSuccess) {
                    error("Rootfs extraction failed: ${(res.err + res.out).joinToString("\n")}")
                }

                onProgress("Applying Android kernel patches (aid_inet 3003, pacman DisableSandbox)...")
                val mirrorArg = mirror?.takeIf { it.isNotBlank() }?.let { " --mirror ${shellQuote(it)}" } ?: ""
                val bootstrapCmd = "${shellQuote(containerBinary.absolutePath)} bootstrap-config " +
                    "--rootfs ${shellQuote(DEFAULT_ROOTFS_DIR)} --arch ${shellQuote(archHint)}$mirrorArg"
                val bootRes = Shell.cmd(bootstrapCmd).exec()
                if (!bootRes.isSuccess) {
                    error("Bootstrap config failed: ${(bootRes.err + bootRes.out).joinToString("\n")}")
                }
            } else {
                val dest = prootRootfsDir
                onProgress("Extracting rootfs into ${dest.absolutePath} (PRoot)...")
                val (extractOk, extractOut) = runLocalBinary(
                    containerBinary,
                    listOf("extract-rootfs", "--archive", archive.absolutePath, "--dest", dest.absolutePath),
                )
                if (!extractOk) {
                    error("Rootless rootfs extraction failed: $extractOut")
                }

                onProgress("Applying Arch rootfs configuration (pacman DisableSandbox, mirrorlist)...")
                val bootArgs = mutableListOf(
                    "bootstrap-config",
                    "--rootfs",
                    dest.absolutePath,
                    "--arch",
                    archHint,
                )
                mirror?.takeIf { it.isNotBlank() }?.let {
                    bootArgs += listOf("--mirror", it)
                }
                val (bootOk, bootOut) = runLocalBinary(containerBinary, bootArgs)
                if (!bootOk) {
                    error("Rootless bootstrap config failed: $bootOut")
                }
            }
            onProgress("Arch rootfs ready.")
        }
    }

    suspend fun startContainer(
        bindStorage: Boolean = true,
        optimizeAndroid: Boolean = false,
        mirror: String? = null,
    ): Result<ContainerStatusInfo> = withContext(Dispatchers.IO) {
        runCatching {
            if (hasRoot()) {
                val workerArg = if (linuxWorkerBinary.isFile) {
                    " --worker-bin ${shellQuote(linuxWorkerBinary.absolutePath)}"
                } else {
                    ""
                }
                val bindArg = if (bindStorage) " --bind-storage" else ""
                val optArg = if (optimizeAndroid) " --optimize-android" else ""
                val mirrorArg = mirror?.takeIf { it.isNotBlank() }?.let { " --mirror ${shellQuote(it)}" } ?: ""
                val cmd = "${shellQuote(containerBinary.absolutePath)} start " +
                    "--rootfs ${shellQuote(DEFAULT_ROOTFS_DIR)} " +
                    "--state-dir ${shellQuote(DEFAULT_STATE_DIR)} " +
                    "--hostname ${shellQuote(DEFAULT_HOSTNAME)} " +
                    "--arch ${shellQuote(ArchRootfsSources.deviceArch())}" +
                    "$workerArg$bindArg$optArg$mirrorArg"
                val res = Shell.cmd(cmd).exec()
                if (!res.isSuccess) {
                    error("Container start failed: ${(res.err + res.out).joinToString("\n")}")
                }
                val stdout = res.out.joinToString("\n").trim()
                json.decodeFromString<ContainerStatusInfo>(stdout)
            } else {
                if (!prootBinary.isFile) {
                    error("Bundled PRoot binary not found (${prootBinary.absolutePath}).")
                }
                if (!isRootfsInstalled()) {
                    error("Arch rootfs is not installed yet.")
                }
                // Always refresh /usr/local/bin/devshell-worker from the signed APK.
                if (linuxWorkerBinary.isFile) {
                    val workerDest = File(prootRootfsDir, "usr/local/bin/devshell-worker")
                    workerDest.parentFile?.mkdirs()
                    val staging = File(workerDest.parentFile, ".devshell-worker.tmp")
                    linuxWorkerBinary.copyTo(staging, overwrite = true)
                    staging.setExecutable(true, false)
                    if (!staging.renameTo(workerDest)) {
                        linuxWorkerBinary.copyTo(workerDest, overwrite = true)
                        workerDest.setExecutable(true, false)
                        staging.delete()
                    }
                }
                if (!mirror.isNullOrBlank()) {
                    runLocalBinary(
                        containerBinary,
                        listOf(
                            "bootstrap-config",
                            "--rootfs",
                            prootRootfsDir.absolutePath,
                            "--arch",
                            ArchRootfsSources.deviceArch(),
                            "--mirror",
                            mirror,
                        ),
                    )
                }
                prootRunningMarker.writeText("bindStorage=$bindStorage\n")
                ContainerStatusInfo(
                    running = true,
                    pid = null,
                    rootfs = prootRootfsDir.absolutePath,
                    hostname = DEFAULT_HOSTNAME,
                    mntNs = "proot",
                )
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
                prootRunningMarker.delete()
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
                if (!prootRootfsDir.isDirectory) return@runCatching
                val (ok, output) = runLocalBinary(
                    containerBinary,
                    listOf("sync-dns", "--rootfs", prootRootfsDir.absolutePath, "--servers", joined),
                )
                if (!ok) {
                    error("Rootless sync-dns failed: $output")
                }
            }
        }
    }

    suspend fun execInContainer(
        command: List<String>,
        user: String = "root",
    ): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        if (hasRoot()) {
            val args = command.joinToString(" ") { shellQuote(it) }
            val cmd = "${shellQuote(containerBinary.absolutePath)} enter " +
                "--state-dir ${shellQuote(DEFAULT_STATE_DIR)} --user ${shellQuote(user)} -- $args"
            val res = Shell.cmd(cmd).exec()
            val combined = (res.out + res.err).joinToString("\n").trim()
            res.isSuccess to combined
        } else {
            if (!prootBinary.isFile) {
                return@withContext false to "Bundled PRoot binary not found (${prootBinary.absolutePath})."
            }
            val argv = buildProotExecArgs(
                prootBinaryPath = prootBinary.absolutePath,
                rootfsPath = prootRootfsDir.absolutePath,
                tmpDirPath = prootTmpDir.absolutePath,
                command = command,
                user = user,
                bindStorage = true,
                sdcardAvailable = File("/sdcard").exists(),
            )
            runCatching {
                val pb = ProcessBuilder(argv)
                    .directory(context.filesDir)
                    .redirectErrorStream(true)
                pb.environment().apply {
                    put("PROOT_TMP_DIR", prootTmpDir.absolutePath)
                    put("PROOT_NO_SECCOMP", "1")
                    remove("LD_PRELOAD")
                }
                val proc = pb.start()
                val output = proc.inputStream.bufferedReader().use { it.readText() }.trim()
                val code = proc.waitFor()
                (code == 0) to output
            }.getOrElse { err ->
                false to (err.message ?: "Failed to execute command in PRoot Arch container.")
            }
        }
    }

    suspend fun enrollWorker(
        controllerUrl: String,
        deviceCode: String,
        replaceRunning: Boolean = false,
    ): Pair<Boolean, String> {
        val args = mutableListOf(
            "/usr/local/bin/devshell-worker",
            "enroll",
            "--controller",
            controllerUrl.trim(),
            "--device-code",
            deviceCode.trim(),
        )
        if (replaceRunning) {
            args += "--replace-running"
        }
        return execInContainer(args)
    }

    suspend fun startWorker(instance: String): Pair<Boolean, String> {
        return execInContainer(
            listOf("/usr/local/bin/devshell-worker", "start", "--instance", instance.trim()),
        )
    }

    suspend fun stopWorker(instance: String): Pair<Boolean, String> {
        return execInContainer(
            listOf("/usr/local/bin/devshell-worker", "stop", "--instance", instance.trim()),
        )
    }

    suspend fun workerLogs(instance: String): Pair<Boolean, String> {
        return execInContainer(
            listOf("/usr/local/bin/devshell-worker", "logs", "--instance", instance.trim()),
        )
    }

    suspend fun queryArchWorkerStatus(instance: String): WorkerStatusInfo {
        val (ok, output) = execInContainer(
            listOf("/usr/local/bin/devshell-worker", "status", "--instance", instance.trim()),
        )
        if (!ok || output.isBlank()) return WorkerStatusInfo()
        return parseWorkerStatus(output)
    }

    suspend fun isArchWorkerEnrolled(instance: String): Boolean = withContext(Dispatchers.IO) {
        val safe = instance.trim()
        if (hasRoot()) {
            val check = Shell.cmd(
                "[ -f ${shellQuote("$DEFAULT_ROOTFS_DIR/root/.portable-devshell/instances/$safe/reverse.json")} ] || " +
                    "[ -f ${shellQuote("$DEFAULT_ROOTFS_DIR/root/.devshell/instances/$safe/reverse.json")} ] || " +
                    "[ -f ${shellQuote("$DEFAULT_ROOTFS_DIR/root/.local/state/portable-devshell/instances/$safe/reverse.json")} ] || " +
                    "find ${shellQuote("$DEFAULT_ROOTFS_DIR/root")} -maxdepth 5 -path ${shellQuote("*/$safe/*reverse*")} 2>/dev/null | grep -q .",
            ).exec()
            check.isSuccess
        } else {
            val rootHome = File(prootRootfsDir, "root")
            if (!rootHome.isDirectory) return@withContext false
            rootHome.walkTopDown().maxDepth(5).any { file ->
                file.isFile && file.absolutePath.contains("/$safe/") && file.name.contains("reverse", ignoreCase = true)
            }
        }
    }

    suspend fun resetRootfs(): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            stopContainer().getOrThrow()
            val postStop = queryStatus()
            if (postStop.running) {
                error("Refusing to remove rootfs while container (PID ${postStop.pid}) is still running.")
            }
            if (hasRoot()) {
                val res = Shell.cmd("rm -rf ${shellQuote(DEFAULT_ROOTFS_DIR)}").exec()
                if (!res.isSuccess) {
                    error("Failed to remove rootfs: ${(res.err + res.out).joinToString("\n")}")
                }
            } else {
                if (prootRootfsDir.exists() && !prootRootfsDir.deleteRecursively()) {
                    error("Failed to remove rootless Arch rootfs at ${prootRootfsDir.absolutePath}")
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

    fun isNativeAndroidWorkerEnrolled(instance: String): Boolean {
        val safe = instance.trim()
        val root = nativeWorkerHomeDir()
        if (!root.exists()) return false
        return root.walkTopDown().maxDepth(5).any { file ->
            file.isFile && file.absolutePath.contains("/$safe/") && file.name.contains("reverse", ignoreCase = true)
        }
    }

    private fun parseWorkerStatus(raw: String): WorkerStatusInfo {
        val jsonStart = raw.indexOf('{')
        if (jsonStart < 0) return WorkerStatusInfo()
        return runCatching {
            json.decodeFromString<WorkerStatusInfo>(raw.substring(jsonStart))
        }.getOrDefault(WorkerStatusInfo())
    }

    suspend fun installPackages(packages: List<String>): Pair<Boolean, String> {
        return execInContainer(listOf("/usr/local/bin/devshell-arch-init") + packages)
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
        bindStorage = true,
        sdcardAvailable = File("/sdcard").exists(),
    )
}
