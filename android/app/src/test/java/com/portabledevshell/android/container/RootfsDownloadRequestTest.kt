package com.portabledevshell.android.container

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

class RootfsDownloadRequestTest {
    @Test
    fun buildDownloadRequestSetsAppUserAgentInsteadOfDefaultOkHttp() {
        val request = ContainerManager.buildDownloadRequest(
            "https://mirrors.tuna.tsinghua.edu.cn/archlinuxarm/os/ArchLinuxARM-aarch64-latest.tar.gz",
        )
        val ua = request.header("User-Agent").orEmpty()
        assertTrue(
            "Expected app User-Agent, got: $ua",
            ua.startsWith("PortableDevShell-Android/"),
        )
        assertFalse(
            "Must not send default okhttp User-Agent",
            ua.startsWith("okhttp/", ignoreCase = true),
        )
    }

    @Test
    fun downloadHttpClientSendsAppUserAgentAcrossRedirectsWhenMirrorBlocksOkHttp() {
        val observedUserAgents = CopyOnWriteArrayList<String>()
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val serverThread = thread(isDaemon = true) {
            repeat(2) {
                server.accept().use { socket ->
                    val reader = BufferedReader(InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII))
                    val requestLine = reader.readLine().orEmpty()
                    val path = requestLine.split(" ").getOrNull(1).orEmpty()
                    var ua = ""
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                        if (line.startsWith("User-Agent:", ignoreCase = true)) {
                            ua = line.substringAfter(":").trim()
                        }
                    }
                    observedUserAgents += ua
                    val response = when {
                        ua.isBlank() || ua.startsWith("okhttp/", ignoreCase = true) ->
                            "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        path == "/redirect" ->
                            "HTTP/1.1 302 Found\r\nLocation: /archive.tar.gz\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        else -> {
                            val body = "arch-rootfs"
                            "HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body"
                        }
                    }
                    socket.getOutputStream().write(response.toByteArray(StandardCharsets.US_ASCII))
                    socket.getOutputStream().flush()
                }
            }
        }

        val client = ContainerManager.buildDownloadHttpClient()
        try {
            val url = "http://127.0.0.1:${server.localPort}/redirect"
            client.newCall(ContainerManager.buildDownloadRequest(url)).execute().use { response ->
                assertEquals(200, response.code)
                assertEquals("arch-rootfs", response.body?.string())
            }
            serverThread.join(5_000)
            assertEquals(
                listOf(ContainerManager.DOWNLOAD_USER_AGENT, ContainerManager.DOWNLOAD_USER_AGENT),
                observedUserAgents,
            )
        } finally {
            server.close()
            client.dispatcher.executorService.shutdown()
            client.connectionPool.evictAll()
        }
    }
}
