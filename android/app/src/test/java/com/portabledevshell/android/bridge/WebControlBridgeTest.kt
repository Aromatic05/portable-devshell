package com.portabledevshell.android.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class WebControlBridgeTest {
    private class FakeMainLooper {
        private val queue = ArrayDeque<() -> Unit>()
        var postedCount: Int = 0
            private set

        val poster: (() -> Unit) -> Unit = { block ->
            postedCount += 1
            queue.addLast(block)
        }

        fun drain(maxSteps: Int = 32): Int {
            var executed = 0
            while (queue.isNotEmpty()) {
                assertTrue(
                    "Main looper queue did not settle within $maxSteps steps (possible recursive re-post)",
                    executed < maxSteps,
                )
                queue.removeFirst().invoke()
                executed += 1
            }
            return executed
        }
    }

    private fun dummyDeviceInfo() = AndroidDeviceInfoSnapshot(
        appVersion = "1.4.1",
        arch = "arm64",
        boundUrl = "https://dev.example.com/web/",
        containerRunning = false,
        hasRoot = false,
        workerInstance = "",
        workerOnline = false,
        workerRunning = false,
    )

    @Test
    fun jsBridgeOnBridgeReadyInvokesOuterCallbackOnceWithoutRecursing() {
        val looper = FakeMainLooper()
        val readyGenerations = mutableListOf<Int>()
        val bridge = WebControlBridge(
            deviceInfoProvider = ::dummyDeviceInfo,
            onOpenNativeTerminalRequest = { _, _, _ -> },
            onRequestUnbind = {},
            onRequestRescan = {},
            onOpenLocalArch = {},
            onBridgeReady = { generation -> readyGenerations += generation },
            postToMain = looper.poster,
        )
        bridge.setBoundWebUrl("https://dev.example.com/web/")
        bridge.updateCurrentPageUrl("https://dev.example.com/web/#/device")

        bridge.jsInterface.onBridgeReady(1)
        val executed = looper.drain()

        assertEquals(1, looper.postedCount)
        assertEquals(1, executed)
        assertEquals(listOf(1), readyGenerations)
    }

    @Test
    fun jsBridgeOnBridgeReadyIgnoresUntrustedOrigin() {
        val looper = FakeMainLooper()
        val readyGenerations = mutableListOf<Int>()
        val bridge = WebControlBridge(
            deviceInfoProvider = ::dummyDeviceInfo,
            onOpenNativeTerminalRequest = { _, _, _ -> },
            onRequestUnbind = {},
            onRequestRescan = {},
            onOpenLocalArch = {},
            onBridgeReady = { generation -> readyGenerations += generation },
            postToMain = looper.poster,
        )
        bridge.setBoundWebUrl("https://dev.example.com/web/")
        bridge.updateCurrentPageUrl("https://evil.example.com/web/")

        bridge.jsInterface.onBridgeReady(1)
        val executed = looper.drain()

        assertEquals(0, looper.postedCount)
        assertEquals(0, executed)
        assertTrue(readyGenerations.isEmpty())
    }

    @Test
    fun jsBridgeMainThreadCallbacksInvokeOuterHandlersOnceWithoutRecursing() {
        val looper = FakeMainLooper()
        var unbindCalls = 0
        var rescanCalls = 0
        var localArchCalls = 0
        val terminalRequests = mutableListOf<Triple<String, String, String?>>()

        val bridge = WebControlBridge(
            deviceInfoProvider = ::dummyDeviceInfo,
            onOpenNativeTerminalRequest = { instance, workspace, terminalId ->
                terminalRequests += Triple(instance, workspace, terminalId)
            },
            onRequestUnbind = { unbindCalls += 1 },
            onRequestRescan = { rescanCalls += 1 },
            onOpenLocalArch = { localArchCalls += 1 },
            onBridgeReady = {},
            postToMain = looper.poster,
        )
        bridge.setBoundWebUrl("https://dev.example.com/web/")
        bridge.updateCurrentPageUrl("https://dev.example.com/web/")

        bridge.jsInterface.onRequestUnbind()
        bridge.jsInterface.onRequestRescan()
        bridge.jsInterface.onOpenLocalArch()
        bridge.jsInterface.onOpenNativeTerminal("local", "", "")
        val executed = looper.drain()

        assertEquals(4, looper.postedCount)
        assertEquals(4, executed)
        assertEquals(1, unbindCalls)
        assertEquals(1, rescanCalls)
        assertEquals(1, localArchCalls)
        assertEquals(listOf(Triple("local", "/", null)), terminalRequests)
    }
}
