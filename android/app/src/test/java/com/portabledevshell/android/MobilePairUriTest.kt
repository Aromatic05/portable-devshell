package com.portabledevshell.android

import com.portabledevshell.android.bridge.MobilePairUri
import com.portabledevshell.android.bridge.ParsedMobilePair
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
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
    fun parsesOAuth2PairUriWithOneTimeCode() {
        val raw = "devshell://pair?v=1&url=https%3A%2F%2Fdemo.trycloudflare.com%2Fweb%2F&auth=oauth2&code=oauth_code-456"
        assertEquals(
            ParsedMobilePair(
                webUrl = "https://demo.trycloudflare.com/web/",
                authMode = "oauth2",
                pairCode = "oauth_code-456",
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
    fun parsesWebSocketControlAddressesForPairing() {
        assertEquals(
            ParsedMobilePair("https://dev.example.com/web/", "token"),
            MobilePairUri.parse("wss://dev.example.com/control/v1/connect"),
        )
        assertEquals(
            ParsedMobilePair("http://192.168.1.10:43110/web/", "token"),
            MobilePairUri.parse("ws://192.168.1.10:43110/control/v1/connect"),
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

    @Test
    fun validatesNormalizedPairingTransportBeforeAcceptingInput() {
        val blocked = "Use HTTPS or a private LAN address."
        assertEquals(blocked, MobilePairUri.validationError("http://dev.example.com", "Invalid URL"))
        assertEquals(blocked, MobilePairUri.validationError("ws://dev.example.com/control/v1/connect", "Invalid URL"))
        assertEquals(
            blocked,
            MobilePairUri.validationError("devshell://pair?url=http%3A%2F%2Fdev.example.com&code=abc", "Invalid QR"),
        )
        assertEquals("Invalid URL", MobilePairUri.validationError("not a URL", "Invalid URL"))
        assertNull(MobilePairUri.validationError("https://dev.example.com", "Invalid URL"))
        assertNull(MobilePairUri.validationError("ws://192.168.1.10:43110/control/v1/connect", "Invalid URL"))
    }

    @Test
    fun enforcesHttpsOrPrivateLanForTransport() {
        assertTrue(MobilePairUri.isTransportAllowed("https://dev.example.com/web/"))
        assertTrue(MobilePairUri.isTransportAllowed("http://127.0.0.1:43110/web/"))
        assertTrue(MobilePairUri.isTransportAllowed("http://192.168.1.50:43110/web/"))
        assertTrue(MobilePairUri.isTransportAllowed("http://10.0.0.5:43110/web/"))
        assertTrue(MobilePairUri.isTransportAllowed("http://100.64.1.2:43110/web/"))
        assertTrue(MobilePairUri.isTransportAllowed("http://mybox.local:43110/web/"))
        assertFalse(MobilePairUri.isTransportAllowed("http://dev.example.com/web/"))
        assertFalse(MobilePairUri.isTransportAllowed("http://8.8.8.8:43110/web/"))
    }

    @Test
    fun rejectsUnsupportedPairProtocolVersions() {
        assertNull(MobilePairUri.parse("devshell://pair?v=2&url=https%3A%2F%2Fdev.example.com"))
        assertNull(MobilePairUri.parse("devshell://pair?v=abc&url=https%3A%2F%2Fdev.example.com"))
        assertEquals(
            "https://dev.example.com/web/",
            MobilePairUri.parse("devshell://pair?v=1&url=https%3A%2F%2Fdev.example.com")?.webUrl,
        )
    }
}
