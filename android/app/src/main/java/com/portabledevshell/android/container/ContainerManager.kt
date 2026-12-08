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
import java.util.concurrent.TimeUnit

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
    }

    private val json = Json { ignoreUnknownKeys = true }
    private val http = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(120, TimeUnit.SECONDS)
        .followRedirects(true)
        .build()

    val containerBinary: File
        get() = File(context.applicationInfo.nativeLibraryDir, "libdevshell_container.so")

    val linuxWorkerBinary: File
        get() = File(context.applicationInfo.nativeLibraryDir, "libdevshell_worker_linux.so")

    val androidWorkerBinary: File
        get() = File(context.applicationInfo.nativeLibraryDir, "libdevshell_worker_android.so")

    suspend fun hasRoot(): Boolean = withContext(Dispatchers.IO) {
        Shell.getShell().isRoot
    }

    suspend fun isRootfsInstalled(): Boolean = withContext(Dispatchers.IO) {
        val result = Shell.cmd(
            "[ -x ${shellQuote("$DEFAULT_ROOTFS_DIR/usr/bin/pacman")} ] || [ -x ${shellQuote("$DEFAULT_ROOTFS_DIR/bin/bash")} ]",
        ).exec()
        result.isSuccess
    }

    suspend fun queryStatus(): ContainerStatusInfo = withContext(Dispatchers.IO) {
        val cmd = "${shellQuote(containerBinary.absolutePath)} status --state-dir ${shellQuote(DEFAULT_STATE_DIR)}"
        val res = Shell.cmd(cmd).exec()
        val stdout = res.out.joinToString("\n").trim()
        if (res.isSuccess && stdout.isNotEmpty()) {
            runCatching { json.decodeFromString<ContainerStatusInfo>(stdout) }
                .getOrDefault(ContainerStatusInfo())
        } else {
            ContainerStatusInfo()
        }
    }

    suspend fun downloadAndExtractRootfs(
        url: String,
        mirror: String?,
        onProgress: (String) -> Unit,
    ): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val cacheArchive = File(
                context.cacheDir,
                if (url.endsWith(".zst")) "arch-rootfs.tar.zst" else "arch-rootfs.tar.gz",
            )
            onProgress("Downloading Arch rootfs from $url...")
            val request = Request.Builder().url(url).build()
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
            extractRootfsArchive(cacheArchive, mirror, onProgress).getOrThrow()
            cacheArchive.delete()
            Unit
        }
    }

    suspend fun importLocalRootfs(
        uri: Uri,
        mirror: String?,
        onProgress: (String) -> Unit,
    ): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val name = uri.lastPathSegment.orEmpty()
            val cacheArchive = File(
                context.cacheDir,
                if (name.endsWith(".zst")) "imported-rootfs.tar.zst" else "imported-rootfs.tar.gz",
            )
            onProgress("Copying local tarball...")
            context.contentResolver.openInputStream(uri)?.use { input ->
                cacheArchive.outputStream().use { output -> input.copyTo(output) }
            } ?: error("Unable to open selected tarball")
            extractRootfsArchive(cacheArchive, mirror, onProgress).getOrThrow()
            cacheArchive.delete()
            Unit
        }
    }

    private suspend fun extractRootfsArchive(
        archive: File,
        mirror: String?,
        onProgress: (String) -> Unit,
    ): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            onProgress("Extracting rootfs into $DEFAULT_ROOTFS_DIR...")
            val extractCmd = "${shellQuote(containerBinary.absolutePath)} extract-rootfs " +
                "--archive ${shellQuote(archive.absolutePath)} " +
                "--dest ${shellQuote(DEFAULT_ROOTFS_DIR)}"
            val res = Shell.cmd(extractCmd).exec()
            if (!res.isSuccess) {
                error("Rootfs extraction failed: ${(res.err + res.out).joinToString("\n")}")
            }

            onProgress("Applying Android kernel patches (aid_inet 3003, pacman DisableSandbox)...")
            val archHint = ArchRootfsSources.deviceArch()
            val mirrorArg = mirror?.takeIf { it.isNotBlank() }?.let { " --mirror ${shellQuote(it)}" } ?: ""
            val bootstrapCmd = "${shellQuote(containerBinary.absolutePath)} bootstrap-config " +
                "--rootfs ${shellQuote(DEFAULT_ROOTFS_DIR)} --arch ${shellQuote(archHint)}$mirrorArg"
            val bootRes = Shell.cmd(bootstrapCmd).exec()
            if (!bootRes.isSuccess) {
                error("Bootstrap config failed: ${(bootRes.err + bootRes.out).joinToString("\n")}")
            }
            onProgress("Arch rootfs ready.")
        }
    }

    suspend fun startContainer(
        bindStorage: Boolean = true,
        optimizeAndroid: Boolean = true,
        mirror: String? = null,
    ): Result<ContainerStatusInfo> = withContext(Dispatchers.IO) {
        runCatching {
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
        }
    }

    suspend fun stopContainer(): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val cmd = "${shellQuote(containerBinary.absolutePath)} stop --state-dir ${shellQuote(DEFAULT_STATE_DIR)}"
            val res = Shell.cmd(cmd).exec()
            if (!res.isSuccess) {
                error("Container stop failed: ${(res.err + res.out).joinToString("\n")}")
            }
        }
    }

    suspend fun syncDns(servers: List<String>): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val joined = servers.filter { it.isNotBlank() }.joinToString(",")
            val cmd = "${shellQuote(containerBinary.absolutePath)} sync-dns " +
                "--rootfs ${shellQuote(DEFAULT_ROOTFS_DIR)} --servers ${shellQuote(joined)}"
            val res = Shell.cmd(cmd).exec()
            if (!res.isSuccess) {
                error("sync-dns failed: ${(res.err + res.out).joinToString("\n")}")
            }
        }
    }

    suspend fun execInContainer(
        command: List<String>,
        user: String = "root",
    ): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        val args = command.joinToString(" ") { shellQuote(it) }
        val cmd = "${shellQuote(containerBinary.absolutePath)} enter " +
            "--state-dir ${shellQuote(DEFAULT_STATE_DIR)} --user ${shellQuote(user)} -- $args"
        val res = Shell.cmd(cmd).exec()
        val combined = (res.out + res.err).joinToString("\n").trim()
        res.isSuccess to combined
    }

    suspend fun enrollWorker(controllerUrl: String, deviceCode: String): Pair<Boolean, String> {
        return execInContainer(
            listOf(
                "/usr/local/bin/devshell-worker",
                "enroll",
                "--controller",
                controllerUrl.trim(),
                "--device-code",
                deviceCode.trim(),
                "--replace-running",
            ),
        )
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
        val check = Shell.cmd(
            "[ -f ${shellQuote("$DEFAULT_ROOTFS_DIR/root/.portable-devshell/instances/$safe/reverse.json")} ] || " +
                "[ -f ${shellQuote("$DEFAULT_ROOTFS_DIR/root/.devshell/instances/$safe/reverse.json")} ] || " +
                "[ -f ${shellQuote("$DEFAULT_ROOTFS_DIR/root/.local/state/portable-devshell/instances/$safe/reverse.json")} ] || " +
                "find ${shellQuote("$DEFAULT_ROOTFS_DIR/root")} -maxdepth 5 -path ${shellQuote("*/$safe/*reverse*")} 2>/dev/null | grep -q .",
        ).exec()
        check.isSuccess
    }

    suspend fun resetRootfs(): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            stopContainer()
            val res = Shell.cmd("rm -rf ${shellQuote(DEFAULT_ROOTFS_DIR)}").exec()
            if (!res.isSuccess) {
                error("Failed to remove rootfs: ${(res.err + res.out).joinToString("\n")}")
            }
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

    suspend fun enrollNativeAndroidWorker(controllerUrl: String, deviceCode: String): Pair<Boolean, String> {
        return runNativeAndroidWorkerCommand(
            listOf(
                "enroll",
                "--controller",
                controllerUrl.trim(),
                "--device-code",
                deviceCode.trim(),
                "--replace-running",
            ),
        )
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
}
