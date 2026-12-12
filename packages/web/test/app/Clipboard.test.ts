import { afterEach, describe, expect, it, vi } from "vitest";

import { copyToClipboard } from "../../src/app/Clipboard.js";

describe("copyToClipboard", () => {
    const originalClipboard = navigator.clipboard;
    const originalExecCommand = document.execCommand;

    afterEach(() => {
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: originalClipboard,
        });
        Object.defineProperty(document, "execCommand", {
            configurable: true,
            value: originalExecCommand,
        });
        vi.restoreAllMocks();
    });

    it("uses navigator.clipboard.writeText when available", async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText },
        });

        await expect(copyToClipboard("hello-world")).resolves.toBe(true);
        expect(writeText).toHaveBeenCalledWith("hello-world");
    });

    it("falls back to execCommand when navigator.clipboard is unavailable", async () => {
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: undefined,
        });
        const execCommand = vi.fn().mockReturnValue(true);
        Object.defineProperty(document, "execCommand", {
            configurable: true,
            value: execCommand,
        });

        await expect(copyToClipboard("lan-http-copy")).resolves.toBe(true);
        expect(execCommand).toHaveBeenCalledWith("copy");
    });

    it("falls back to execCommand when navigator.clipboard.writeText rejects", async () => {
        const writeText = vi.fn().mockRejectedValue(new Error("NotAllowedError"));
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText },
        });
        const execCommand = vi.fn().mockReturnValue(true);
        Object.defineProperty(document, "execCommand", {
            configurable: true,
            value: execCommand,
        });

        await expect(copyToClipboard("fallback-text")).resolves.toBe(true);
        expect(writeText).toHaveBeenCalledWith("fallback-text");
        expect(execCommand).toHaveBeenCalledWith("copy");
    });
});
