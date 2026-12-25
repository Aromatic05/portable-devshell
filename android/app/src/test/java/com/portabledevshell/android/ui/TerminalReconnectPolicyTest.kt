package com.portabledevshell.android.ui

import com.portabledevshell.android.terminal.TerminalTabStatus
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TerminalReconnectPolicyTest {
    @Test
    fun dropsTerminalIdWhenExitedOrDead() {
        assertTrue(shouldDropTerminalIdOnReconnect(TerminalTabStatus.EXITED, null))
        assertTrue(shouldDropTerminalIdOnReconnect(TerminalTabStatus.ERROR, "Selected terminal session is no longer running."))
        assertTrue(shouldDropTerminalIdOnReconnect(TerminalTabStatus.ERROR, "Terminal not found"))
        assertTrue(shouldDropTerminalIdOnReconnect(TerminalTabStatus.ERROR, "Process exited (exit 1)"))
    }

    @Test
    fun preservesTerminalIdOnTransientDisconnect() {
        assertFalse(shouldDropTerminalIdOnReconnect(TerminalTabStatus.RUNNING, null))
        assertFalse(shouldDropTerminalIdOnReconnect(TerminalTabStatus.ERROR, "Console bridge disconnected"))
        assertFalse(shouldDropTerminalIdOnReconnect(TerminalTabStatus.ERROR, "Network transport timeout"))
    }
}
