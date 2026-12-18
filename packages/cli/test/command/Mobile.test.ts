import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CliParser } from "../../src/command/Parse.js";
import { renderMobilePairText } from "../../src/command/control/Mobile.js";

describe("CLI mobile command", () => {
    it("parses `devshell mobile` and rejects unexpected arguments", () => {
        const parser = new CliParser();
        assert.deepEqual(parser.parse(["mobile"]), { kind: "mobile" });
        assert.throws(() => parser.parse(["mobile", "extra"]));
    });

    it("renders QR code, endpoint metadata, and pair URI", () => {
        const rendered = renderMobilePairText({
            authMode: "token",
            code: "pair-code-123",
            expiresAt: "2026-12-07T15:10:00.000Z",
            pairUri:
                "devshell://pair?v=1&url=https%3A%2F%2Fdemo.trycloudflare.com%2Fweb%2F&auth=token&code=pair-code-123",
            source: "public",
            url: "https://demo.trycloudflare.com/web/",
        });
        assert.ok(rendered.includes("https://demo.trycloudflare.com/web/"));
        assert.ok(rendered.includes("public (auto WebRTC Direct / P2P / Relay)"));
        assert.ok(rendered.includes("single-use pairing code"));
        assert.ok(rendered.includes("devshell://pair?"));
        assert.ok(rendered.includes("█"));
    });
});
