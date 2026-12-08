package com.portabledevshell.android

import com.portabledevshell.android.bridge.MobilePairUri
import com.portabledevshell.android.bridge.ParsedMobilePair
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class MobilePairUriTest {
    @Test
    fun parsesDevShellPairUriWithOneTimeCode() {
        val raw = "devshell://pair?v=1&url=https%3A%2F%2Fdemo.trycloudflare.com%2Fweb%2F&auth=token&code=abc_123-XYZ"
        assertEquals(
            ParsedMobilePair(
                webUrl = "https://demo.trycloudflare.com/web/",
                authMode = "token",
                pairCode = "abc_123-XYZ",
            ),
            MobilePairUri.parse(raw),
        )
    }

    @Test
    fun parsesAuthNoneAndNormalizesControlUrl() {
        val raw = "devshell://pair?v=1&url=http%3A%2F%2F192.168.1.10%3A43110&auth=none"
        assertEquals(
            ParsedMobilePair(
                webUrl = "http://192.168.1.10:43110/web/",
                authMode = "none",
                pairCode = null,
            ),
            MobilePairUri.parse(raw),
        )
    }

    @Test
    fun normalizesWsAndLegacyConnectPaths() {
        assertEquals(
            "https://dev.example.com/web/",
            MobilePairUri.normalizeControlWebUrl("wss://dev.example.com/control/v1/connect"),
        )
        assertEquals(
            "http://127.0.0.1:43110/web/",
            MobilePairUri.normalizeControlWebUrl("http://127.0.0.1:43110"),
        )
        assertEquals(
            "https://dev.example.com",
            MobilePairUri.extractOrigin("https://dev.example.com:443/web/#/device"),
        )
        assertEquals(
            "http://127.0.0.1:43110",
            MobilePairUri.baseControlOriginUrl("http://127.0.0.1:43110/web/"),
        )
    }

    @Test
    fun rejectsUnsupportedSchemes() {
        assertNull(MobilePairUri.parse("javascript:alert(1)"))
        assertNull(MobilePairUri.parse("devshell://other?url=https://a.com"))
        assertNull(MobilePairUri.parse("devshell://pair?url=file:///etc/passwd"))
    }
}
