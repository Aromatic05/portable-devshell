package com.portabledevshell.android.terminal

import com.portabledevshell.android.bridge.BridgeTerminalCallbacks
import com.portabledevshell.android.bridge.WebControlBridge
import com.portabledevshell.android.container.ContainerManager
import com.termux.terminal.TerminalEmulator
import com.termux.terminal.TerminalSession
import com.termux.terminal.TerminalSessionClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import java.io.BufferedInputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

enum class TerminalTabStatus {
    RUNNING,
    EXITED,
    ERROR,
}

sealed interface TerminalTabKind {
    data class LocalArch(val user: String = "root") : TerminalTabKind
    data object LocalAndroidShell : TerminalTabKind
    data class RemoteInstance(val instance: String, val workspace: String) : TerminalTabKind
}

data class ManagedTerminalTab(
    val id: String = UUID.randomUUID().toString(),
    val title: String,
    val kind: TerminalTabKind,
    val session: TerminalSession,
    val status: TerminalTabStatus = TerminalTabStatus.RUNNING,
    val statusNote: String? = null,
    val onResizeRemote: ((Int, Int) -> Unit)? = null,
    val onCloseResources: () -> Unit = {},
)

/**
 * Factory for native Termux TerminalSession instances:
 * 1. Local Arch container PTY (`su -c "libdevshell_container.so enter ..."`).
 * 2. Local Android Shell (`/system/bin/sh` with bundled worker CLI on PATH).
 * 3. Remote Control PTY bridged over the persistent WebView's WebDomainSession
 *    (inheriting WebRTC Direct / P2P / Relay + OAuth2 + gap recovery!) via
 *    authenticated 127.0.0.1 loopback `tty-bridge` (zero root required).
 */
object TerminalSessionFactory {
    fun createLocalArchTab(
        containerManager: ContainerManager,
        sessionClient: TerminalSessionClient,
        user: String = "root",
        title: String = "Arch ($user)",
    ): ManagedTerminalTab {
        val enterCmd = containerManager.buildInteractiveEnterCommand(user)
        val env = arrayOf(
            "TERM=xterm-256color",
            "COLORTERM=truecolor",
            "LANG=C.UTF-8",
            "HOME=/root",
            "PATH=/sbin:/system/bin:/system/xbin",
        )
        val session = TerminalSession(
            "/system/bin/sh",
            "/",
            arrayOf("/system/bin/sh", "-c", enterCmd),
            env,
            TerminalEmulator.DEFAULT_TERMINAL_TRANSCRIPT_ROWS,
            sessionClient,
        )
        return ManagedTerminalTab(
            title = title,
            kind = TerminalTabKind.LocalArch(user),
            session = session,
        )
    }

    fun createLocalAndroidShellTab(
        homeDir: String,
        nativeLibDir: String,
        sessionClient: TerminalSessionClient,
        title: String = "Android Shell",
    ): ManagedTerminalTab {
        val env = arrayOf(
            "TERM=xterm-256color",
            "COLORTERM=truecolor",
            "LANG=C.UTF-8",
            "HOME=$homeDir",
            "TMPDIR=$homeDir",
            "PORTABLE_DEVSHELL_HOME=$homeDir/.portable-devshell",
            "PATH=$nativeLibDir:/system/bin:/system/xbin",
            "PS1=\\[\\033[1;32m\\]devshell@android\\[\\033[0m\\]:\\[\\033[1;34m\\]\\w\\[\\033[0m\\]$ ",
        )
        val session = TerminalSession(
            "/system/bin/sh",
            homeDir,
            arrayOf("/system/bin/sh", "-i"),
            env,
            TerminalEmulator.DEFAULT_TERMINAL_TRANSCRIPT_ROWS,
            sessionClient,
        )
        return ManagedTerminalTab(
            title = title,
            kind = TerminalTabKind.LocalAndroidShell,
            session = session,
        )
    }

    fun createBridgeRemoteTab(
        containerManager: ContainerManager,
        webBridge: WebControlBridge,
        instance: String,
        workspace: String,
        initialCols: Int,
        initialRows: Int,
        terminalId: String?,
        scope: CoroutineScope,
        sessionClient: TerminalSessionClient,
        onStatusChanged: (tabId: String, status: TerminalTabStatus, note: String?) -> Unit = { _, _, _ -> },
    ): ManagedTerminalTab {
        val tabId = UUID.randomUUID().toString()
        val token = UUID.randomUUID().toString().replace("-", "")
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val port = server.localPort
        val closed = AtomicBoolean(false)
        val writeLock = Any()
        var socketOutput: OutputStream? = null
        val pendingOutput = ArrayList<ByteArray>()
        var lastCols = initialCols.coerceAtLeast(20)
        var lastRows = initialRows.coerceAtLeast(8)

        fun writeToSocket(bytes: ByteArray) {
            if (closed.get() || bytes.isEmpty()) return
            synchronized(writeLock) {
                val out = socketOutput
                if (out == null) {
                    pendingOutput.add(bytes)
                } else {
                    runCatching {
                        out.write(bytes)
                        out.flush()
                    }
                }
            }
        }

        val bridgeJob = scope.launch(Dispatchers.IO) {
            var clientSocket: java.net.Socket? = null
            try {
                server.soTimeout = 15_000
                clientSocket = server.accept()
                server.close()
                clientSocket.tcpNoDelay = true
                val input = BufferedInputStream(clientSocket.getInputStream())
                val output = clientSocket.getOutputStream()

                val authLine = readLineAscii(input)
                if (authLine != "AUTH $token") {
                    clientSocket.close()
                    return@launch
                }

                synchronized(writeLock) {
                    socketOutput = output
                    for (chunk in pendingOutput) {
                        output.write(chunk)
                    }
                    pendingOutput.clear()
                    output.flush()
                }

                val buf = ByteArray(4096)
                while (!closed.get()) {
                    val n = input.read(buf)
                    if (n <= 0) break
                    webBridge.sendTerminalInput(tabId, buf.copyOf(n))
                }
            } catch (_: Exception) {
                // Socket closed cleanly or interrupted
            } finally {
                closed.set(true)
                runCatching { server.close() }
                runCatching { clientSocket?.close() }
                webBridge.closeTerminal(tabId)
            }
        }

        webBridge.registerTerminal(
            tabId = tabId,
            callbacks = BridgeTerminalCallbacks(
                onOutput = { bytes -> writeToSocket(bytes) },
                onState = { status, error, exitCode ->
                    when (status) {
                        "connected", "connecting" -> {
                            onStatusChanged(tabId, TerminalTabStatus.RUNNING, null)
                        }
                        "error" -> {
                            val detail = error ?: "Terminal connection error"
                            val msg = "\r\n\u001b[31m[devshell] $detail\u001b[0m\r\n"
                            writeToSocket(msg.toByteArray(Charsets.UTF_8))
                            onStatusChanged(tabId, TerminalTabStatus.ERROR, detail)
                        }
                        "exited" -> {
                            val codeNote = exitCode?.let { " (exit $it)" }.orEmpty()
                            writeToSocket("\r\n\u001b[90m[devshell] session exited$codeNote\u001b[0m\r\n".toByteArray(Charsets.UTF_8))
                            onStatusChanged(tabId, TerminalTabStatus.EXITED, "Session exited$codeNote")
                        }
                        "closed" -> {
                            closed.set(true)
                            synchronized(writeLock) {
                                runCatching { socketOutput?.close() }
                            }
                            onStatusChanged(tabId, TerminalTabStatus.EXITED, "Connection closed")
                        }
                    }
                },
            ),
        )

        webBridge.openTerminal(
            tabId = tabId,
            instance = instance,
            workspace = workspace,
            cols = lastCols,
            rows = lastRows,
            terminalId = terminalId,
        )

        val bridgeBin = containerManager.containerBinary.absolutePath
        val session = TerminalSession(
            bridgeBin,
            "/",
            arrayOf(bridgeBin, "tty-bridge", "--port", port.toString(), "--token", token),
            arrayOf("TERM=xterm-256color", "COLORTERM=truecolor", "LANG=C.UTF-8"),
            TerminalEmulator.DEFAULT_TERMINAL_TRANSCRIPT_ROWS,
            sessionClient,
        )

        return ManagedTerminalTab(
            id = tabId,
            title = instance,
            kind = TerminalTabKind.RemoteInstance(instance, workspace),
            session = session,
            onResizeRemote = { cols, rows ->
                if (!closed.get() && cols >= 2 && rows >= 2 && (cols != lastCols || rows != lastRows)) {
                    lastCols = cols
                    lastRows = rows
                    webBridge.resizeTerminal(tabId, cols, rows)
                }
            },
            onCloseResources = {
                closed.set(true)
                webBridge.closeTerminal(tabId)
                bridgeJob.cancel()
                runCatching { server.close() }
                synchronized(writeLock) {
                    runCatching { socketOutput?.close() }
                    socketOutput = null
                }
            },
        )
    }

    private fun readLineAscii(input: BufferedInputStream): String {
        val sb = StringBuilder()
        while (sb.length < 256) {
            val b = input.read()
            if (b == -1 || b == '\n'.code) break
            if (b != '\r'.code) sb.append(b.toChar())
        }
        return sb.toString()
    }
}
