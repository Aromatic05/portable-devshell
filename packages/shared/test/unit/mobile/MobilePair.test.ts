import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    buildMobilePairUri,
    encodeQrCode,
    parseMobilePairUri,
    renderQrSvg,
    renderQrTerminal,
} from "../../../src/index.js";

describe("MobilePair URI and QR code helpers", () => {
    it("round-trips pairing URIs for token, none, and oauth2 modes", () => {
        const tokenUri = buildMobilePairUri({
            authMode: "token",
            code: "abcDEF123_-",
            url: "https://dev.example.com/web/",
        });
        assert.deepEqual(parseMobilePairUri(tokenUri), {
            authMode: "token",
            code: "abcDEF123_-",
            url: "https://dev.example.com/web/",
        });

        const noneUri = buildMobilePairUri({
            authMode: "none",
            url: "http://192.168.1.50:43110/web/",
        });
        assert.deepEqual(parseMobilePairUri(noneUri), {
            authMode: "none",
            url: "http://192.168.1.50:43110/web/",
        });

        const oauthUri = buildMobilePairUri({
            authMode: "oauth2",
            code: "oauthCode_789",
            url: "https://dev.example.com/web/",
        });
        assert.deepEqual(parseMobilePairUri(oauthUri), {
            authMode: "oauth2",
            code: "oauthCode_789",
            url: "https://dev.example.com/web/",
        });

        assert.equal(parseMobilePairUri("https://dev.example.com/web/"), undefined);
        assert.equal(parseMobilePairUri("devshell://pair?url=javascript:alert(1)"), undefined);
    });

    it("encodes valid QR matrices across short and long payloads and renders terminal/SVG", () => {
        const shortQr = encodeQrCode("devshell://pair?v=1&url=https://a.co/web/&auth=none");
        assert.equal(shortQr.size, shortQr.version * 4 + 17);
        assert.equal(shortQr.modules.length, shortQr.size);
        // Top-left finder pattern outer border & center 3x3 dark block
        assert.equal(shortQr.modules[0]?.[0], true);
        assert.equal(shortQr.modules[3]?.[3], true);
        assert.equal(shortQr.modules[1]?.[1], false);
        // Dark module at (size - 8, 8)
        assert.equal(shortQr.modules[shortQr.size - 8]?.[8], true);

        const longPayload = buildMobilePairUri({
            authMode: "token",
            code: "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
            url: "https://my-long-tunnel-subdomain.trycloudflare.com/web/",
        });
        const longQr = encodeQrCode(longPayload, "M");
        assert.ok(longQr.version >= 5);
        assert.equal(longQr.size, longQr.version * 4 + 17);

        const terminal = renderQrTerminal(longPayload);
        assert.ok(terminal.includes("█"));
        assert.ok(terminal.includes("▀") || terminal.includes("▄"));

        const svg = renderQrSvg(longPayload);
        assert.ok(svg.startsWith("<svg "));
        assert.ok(svg.includes("<path "));
    });
});
