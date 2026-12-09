package com.portabledevshell.android.update

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class ApkUpdaterTest {
    @Test
    fun isNewerVersionComparesSemverAndPrereleases() {
        assertTrue(ApkUpdater.isNewerVersion("1.3.0", "1.3.1"))
        assertTrue(ApkUpdater.isNewerVersion("1.3.0", "v1.4.0"))
        assertTrue(ApkUpdater.isNewerVersion("1.3.0-rc.1", "1.3.0"))
        assertTrue(ApkUpdater.isNewerVersion("1.3.0-alpha.1", "1.3.0-beta.1"))
        assertFalse(ApkUpdater.isNewerVersion("1.3.0", "1.3.0"))
        assertFalse(ApkUpdater.isNewerVersion("1.3.0", "v1.3.0-rc.2"))
        assertFalse(ApkUpdater.isNewerVersion("1.4.0", "1.3.9"))
    }

    @Test
    fun parseSha256FileExtractsOnlyMatchingNamedHash() {
        val hash = "a".repeat(64)
        val apk = "portable-devshell-android-arm64.apk"
        assertEquals(hash, ApkUpdater.parseSha256File("$hash  $apk\n", apk))
        assertEquals(hash, ApkUpdater.parseSha256File("$hash *./release-assets/$apk\n", apk))
        assertNull(ApkUpdater.parseSha256File("$hash  portable-devshell-android-x64.apk\n", apk))
        assertNull(ApkUpdater.parseSha256File("$hash\n", apk))
        assertNull(ApkUpdater.parseSha256File("not-a-hash $apk", apk))
    }

    @Test
    fun checkReleaseSelectsTheApkAndChecksumForTheRequestedArchitecture() {
        val arm64 = "portable-devshell-android-arm64.apk"
        val x64 = "portable-devshell-android-x64.apk"
        val payload = releasePayload(arm64, "$arm64.sha256", x64, "$x64.sha256")
        for ((arch, apk) in listOf("arm64" to arm64, "x64" to x64)) {
            val result = ApkUpdater.checkRelease(payload, "1.3.0", arch) as AppUpdateCheckResult.UpdateAvailable
            assertEquals("1.4.0", result.release.version)
            assertEquals("v1.4.0", result.release.tagName)
            assertEquals(17000000L, result.release.apkSizeBytes)
            assertEquals("https://example.test/$apk", result.release.apkUrl)
            assertEquals("https://example.test/$apk.sha256", result.release.sha256Url)
        }
    }

    @Test
    fun checkReleaseDoesNotUseAnotherArchitectureOrTheOldUniversalAsset() {
        val x64 = "portable-devshell-android-x64.apk"
        val payload = releasePayload(x64, "$x64.sha256", "portable-devshell-android.apk")
        val error = assertThrows(IllegalStateException::class.java) {
            ApkUpdater.checkRelease(payload, "1.3.0", "arm64")
        }
        assertEquals("Release v1.4.0 does not contain portable-devshell-android-arm64.apk.", error.message)
    }

    @Test
    fun checkReleaseRequiresTheChecksumForTheSameApk() {
        val apk = "portable-devshell-android-arm64.apk"
        val payload = releasePayload(apk, "portable-devshell-android-x64.apk.sha256")
        val error = assertThrows(IllegalStateException::class.java) {
            ApkUpdater.checkRelease(payload, "1.3.0", "arm64")
        }
        assertEquals("Release v1.4.0 does not contain $apk.sha256.", error.message)
    }

    @Test
    fun checkReleaseDoesNotRequireAssetsWhenNoUpdateIsNeeded() {
        val payload = releasePayload("portable-devshell-android.apk")
        assertEquals(AppUpdateCheckResult.UpToDate("1.4.0", "1.4.0"), ApkUpdater.checkRelease(payload, "1.4.0", "x64"))
    }

    private fun releasePayload(vararg assets: String): String {
        val entries = assets.joinToString(",") { name ->
            """{"name":"$name","size":17000000,"browser_download_url":"https://example.test/$name"}"""
        }
        return """{"tag_name":"v1.4.0","assets":[$entries]}"""
    }
}
