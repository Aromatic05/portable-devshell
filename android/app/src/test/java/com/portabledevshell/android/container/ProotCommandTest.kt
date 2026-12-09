package com.portabledevshell.android.container

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ProotCommandTest {
    @Test
    fun buildProotExecArgsDisablesRemoteSelfUpdateAndConfiguresBinds() {
        val argv = ContainerManager.buildProotExecArgs(
            prootBinaryPath = "/app/lib/arm64/libproot.so",
            rootfsPath = "/data/user/0/app/files/arch-rootfs",
            tmpDirPath = "/data/user/0/app/files/proot-tmp",
            command = listOf("/usr/local/bin/devshell-worker", "status", "--instance", "android-arch"),
            user = "root",
            bindStorage = true,
            sdcardAvailable = true,
        )
        assertEquals("/app/lib/arm64/libproot.so", argv.first())
        assertTrue(argv.contains("--link2symlink"))
        assertTrue(argv.contains("-0"))
        assertTrue(argv.contains("DEVSHELL_ANDROID_CONTAINER=1"))
        assertTrue(argv.contains("DEVSHELL_ANDROID_PROOT=1"))
        assertTrue(argv.contains("PORTABLE_DEVSHELL_DISABLE_SELF_UPDATE=1"))
        assertTrue(argv.contains("/sdcard:/storage/emulated/0"))
        assertEquals("android-arch", argv.last())
    }

    @Test
    fun buildProotExecArgsDefaultsToInteractiveLoginBashWhenCommandEmpty() {
        val argv = ContainerManager.buildProotExecArgs(
            prootBinaryPath = "/app/lib/arm64/libproot.so",
            rootfsPath = "/data/user/0/app/files/arch-rootfs",
            tmpDirPath = "/data/user/0/app/files/proot-tmp",
            command = emptyList(),
            user = "root",
            bindStorage = false,
            sdcardAvailable = true,
        )
        assertFalse(argv.contains("/sdcard:/storage/emulated/0"))
        assertEquals(listOf("/bin/bash", "-l"), argv.takeLast(2))
    }
}
