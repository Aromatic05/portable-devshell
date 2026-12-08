import { describe, expect, it } from "vitest";

import { base64ToBytes, utf8ToBase64 } from "../../src/app/android/Bridge.js";

describe("AndroidBridge UTF-8 streaming decode", () => {
    it("preserves multi-byte characters split across TCP chunks", () => {
        const original = "你好世界 🚀 Portable DevShell 终端测试";
        const allBytes = new TextEncoder().encode(original);
        const decoder = new TextDecoder("utf-8", { fatal: false });

        // Split every 2 bytes so 3-byte CJK and 4-byte emoji sequences are cut mid-character.
        let output = "";
        for (let i = 0; i < allBytes.length; i += 2) {
            const chunk = allBytes.subarray(i, Math.min(i + 2, allBytes.length));
            let binary = "";
            for (const byte of chunk) binary += String.fromCharCode(byte);
            const b64 = btoa(binary);
            output += decoder.decode(base64ToBytes(b64), { stream: true });
        }
        output += decoder.decode();

        expect(output).toBe(original);
        expect(
            new TextDecoder().decode(base64ToBytes(utf8ToBase64(original))),
        ).toBe(original);
    });
});
