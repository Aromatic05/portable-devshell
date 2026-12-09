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
    fun parseSha256FileExtractsMatchingHash() {
        val hash = "a".repeat(64)
        assertEquals(
            hash,
            ApkUpdater.parseSha256File("$hash  portable-devshell-android.apk\n"),
        )
        assertEquals(
            hash,
            ApkUpdater.parseSha256File("$hash *./release-assets/portable-devshell-android.apk\n"),
        )
        assertEquals(hash, ApkUpdater.parseSha256File("$hash\n"))
        assertNull(ApkUpdater.parseSha256File("not-a-hash portable-devshell-android.apk"))
    }

    @Test
    fun parseGitHubReleaseFindsApkAndChecksumAssets() {
        val payload = """
            {
              "tag_name": "v1.4.0",
              "body": "Android proot + APK updater",
              "html_url": "https://github.com/Aromatic05/portable-devshell/releases/tag/v1.4.0",
              "assets": [
                {
                  "name": "portable-devshell-android.apk",
                  "size": 42000000,
                  "browser_download_url": "https://github.com/Aromatic05/portable-devshell/releases/download/v1.4.0/portable-devshell-android.apk"
                },
                {
                  "name": "portable-devshell-android.apk.sha256",
                  "size": 98,
                  "browser_download_url": "https://github.com/Aromatic05/portable-devshell/releases/download/v1.4.0/portable-devshell-android.apk.sha256"
                }
              ]
            }
        """.trimIndent()
        val info = ApkUpdater.parseGitHubRelease(payload)
        assertEquals("1.4.0", info.version)
        assertEquals("v1.4.0", info.tagName)
        assertEquals(42000000L, info.apkSizeBytes)
        assertTrue(info.apkUrl.endsWith("portable-devshell-android.apk"))
        assertTrue(info.sha256Url.endsWith("portable-devshell-android.apk.sha256"))
    }

    @Test
    fun releaseWithoutChecksumCannotProduceADownload() {
        val payload = """
            {"tag_name":"v1.4.0","assets":[{
              "name":"portable-devshell-android.apk",
              "browser_download_url":"https://example.test/portable-devshell-android.apk"
            }]}
        """.trimIndent()
        val error = assertThrows(IllegalStateException::class.java) { ApkUpdater.parseGitHubRelease(payload) }
        assertEquals("Release v1.4.0 does not contain portable-devshell-android.apk.sha256.", error.message)
    }

}
