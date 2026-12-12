package com.portabledevshell.android.container

import com.portabledevshell.android.ui.ArchUiState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RootfulRecoveryTest {
    private val original = ArchEnrollment("android-arch-123456", "https://control.example")
    private val duplicate = ArchEnrollment("android-arch-654321", "https://other.example")

    @Test
    fun reinstallRecoversExistingArchIdentityWithoutPreferences() {
        assertEquals(original, selectArchEnrollment(listOf(original), null))
        assertEquals(original, selectArchEnrollment(listOf(original), duplicate.instance))
    }

    @Test
    fun duplicateWorkersNeedAnExplicitSelection() {
        val workers = listOf(original, duplicate)
        assertNull(selectArchEnrollment(workers, null))
        assertNull(selectArchEnrollment(workers, "android-arch-absent"))
        assertEquals(duplicate, selectArchEnrollment(workers, duplicate.instance))
    }

    @Test
    fun unrelatedReverseWorkerIsNotSilentlyTakenOver() {
        val custom = original.copy(instance = "android-arch-custom")
        assertNull(selectArchEnrollment(listOf(custom), null))
        assertEquals(custom, selectArchEnrollment(listOf(custom), custom.instance))
    }

    @Test
    fun sameRemoteNameDoesNotProveLocalWorkerIsOnline() {
        val state = ArchUiState(
            hasRoot = true, workerRunning = true, workerEnrolled = true,
            workerInstance = original.instance, workerCandidates = listOf(original),
        )
        assertTrue(state.matchesControl("https://control.example/web"))
        assertFalse(state.matchesControl("https://other.example/web"))
        assertFalse(state.copy(workerRunning = false).matchesControl("https://control.example/web"))
    }
}
