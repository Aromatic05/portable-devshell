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

    @Test
    fun derivesHarnessWebUrlForRootAndReverseProxySubpaths() {
        assertEquals(
            "https://dev.example.com/web/extensions/harness/",
            MobilePairUri.harnessWebUrl("https://dev.example.com/web/"),
        )
        assertEquals(
            "https://dev.example.com/web/extensions/harness/",
            MobilePairUri.harnessWebUrl("https://dev.example.com"),
        )
        assertEquals(
            "https://dev.example.com/prefix/web/extensions/harness/",
            MobilePairUri.harnessWebUrl("https://dev.example.com/prefix/web/"),
        )
        assertEquals(
            "http://192.168.1.10:43110/web/extensions/harness/",
            MobilePairUri.harnessWebUrl("http://192.168.1.10:43110/web"),
        )
        assertNull(MobilePairUri.harnessWebUrl(null))
        assertNull(MobilePairUri.harnessWebUrl("   "))
        assertNull(MobilePairUri.harnessWebUrl("javascript:alert(1)"))
    }

    @Test
    fun matchesSameOriginHarnessExtensionUrlsAndRejectsOthers() {
        val rootBound = "https://dev.example.com/web/"
        assertTrue(MobilePairUri.isHarnessExtensionUrl("https://dev.example.com/web/extensions/harness", rootBound))
        assertTrue(MobilePairUri.isHarnessExtensionUrl("https://dev.example.com/web/extensions/harness/", rootBound))
        assertTrue(MobilePairUri.isHarnessExtensionUrl("https://dev.example.com:443/web/extensions/harness/", rootBound))
        assertTrue(
            MobilePairUri.isHarnessExtensionUrl(
                "https://dev.example.com/web/extensions/harness/sessions/abc?tab=chat#latest",
                rootBound,
            ),
        )
        assertTrue(
            MobilePairUri.isHarnessExtensionUrl(
                "https://dev.example.com/web/extensions/harness?session=1#top",
                rootBound,
            ),
        )

        // Reverse-proxy subpath bound URL
        val proxyBound = "https://dev.example.com/prefix/web/"
        assertTrue(MobilePairUri.isHarnessExtensionUrl("https://dev.example.com/prefix/web/extensions/harness", proxyBound))
        assertTrue(MobilePairUri.isHarnessExtensionUrl("https://dev.example.com/prefix/web/extensions/harness/", proxyBound))
        assertTrue(
            MobilePairUri.isHarnessExtensionUrl(
                "https://dev.example.com/prefix/web/extensions/harness/runs/42?follow=1#bottom",
                proxyBound,
            ),
        )
        assertFalse(MobilePairUri.isHarnessExtensionUrl("https://dev.example.com/web/extensions/harness/", proxyBound))

        // Reject sibling paths, traversal, Control root, and cross-origin URLs
        assertFalse(MobilePairUri.isHarnessExtensionUrl("https://dev.example.com/web/extensions/harness-v2/", rootBound))
        assertFalse(MobilePairUri.isHarnessExtensionUrl("https://dev.example.com/web/extensions/harness/../other", rootBound))
        assertFalse(MobilePairUri.isHarnessExtensionUrl("https://dev.example.com/web/", rootBound))
        assertFalse(MobilePairUri.isHarnessExtensionUrl("https://evil.example.com/web/extensions/harness/", rootBound))
        assertFalse(MobilePairUri.isHarnessExtensionUrl("http://dev.example.com/web/extensions/harness/", rootBound))
        assertFalse(MobilePairUri.isHarnessExtensionUrl("https://dev.example.com:8443/web/extensions/harness/", rootBound))
        assertFalse(MobilePairUri.isHarnessExtensionUrl(null, rootBound))
        assertFalse(MobilePairUri.isHarnessExtensionUrl("https://dev.example.com/web/extensions/harness/", null))
    }
}
