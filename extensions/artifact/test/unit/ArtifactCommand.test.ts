import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionArtifactCapability } from "@portable-devshell/extension/artifact";

import { executeArtifactCommand } from "../../src/builtin/ArtifactCommand.ts";

function fakeCapability(calls: unknown[]): ExtensionArtifactCapability {
    return {
        async commitDirectory() {
            throw new Error("unused");
        },
        async inspectDirectory() {
            throw new Error("unused");
        },
        async listDirectories() {
            throw new Error("unused");
        },
        async retainText() {
            throw new Error("unused");
        },
        async cancelTransfer(transferId) {
            calls.push(["cancel", transferId]);
            return { operation: "cancel", transfer: record(transferId) };
        },
        async createShare(input) {
            calls.push(["share", input]);
            return {
                blake3: "b3",
                bytes: 1,
                downloadName: "x",
                expiresAtMs: 1,
                mediaType: "text/plain",
                shareId: "s1",
                source: input.source,
                state: "active",
                url: "http://example.invalid/s1",
            };
        },
        async getTransfer(transferId) {
            calls.push(["get", transferId]);
            return record(transferId);
        },
        async listShares() {
            return [];
        },
        async listTransfers() {
            return [];
        },
        async revokeShare(shareId) {
            return { revoked: true, shareId };
        },
        async startTransfer(input) {
            calls.push(["transfer", input]);
            return { operation: "start", transfer: record("t1") };
        },
        async waitForTransfer(transferId) {
            return record(transferId);
        },
    };
}

function record(transferId: string) {
    return {
        createdAt: "now",
        source: { handle: "h", instance: "one" } as const,
        status: "completed" as const,
        target: { instance: "two", path: "./x", workspace: "/two" },
        transferId,
        transferredBytes: 1,
        updatedAt: "now",
    };
}

test("Artifact command maps explicit CLI source/authority into the public capability", async () => {
    const calls: unknown[] = [];
    const result = await executeArtifactCommand(
        fakeCapability(calls),
        [
            "share",
            "one",
            "path:./x",
            "--workspace",
            "/one",
            "--authority",
            "two",
        ],
        new AbortController().signal,
    );
    assert.equal(result.kind, "json");
    assert.deepEqual(calls, [
        [
            "share",
            {
                authorityInstance: "two",
                source: { instance: "one", path: "./x", workspace: "/one" },
            },
        ],
    ]);
});

test("Artifact share-url retrieves only an explicitly selected valid URL without creating a share", async () => {
    const calls: unknown[] = [];
    const cap = fakeCapability(calls);
    const live = { blake3: "b3", bytes: 1, downloadName: "x", expiresAtMs: Date.now() + 60_000, mediaType: "text/plain", shareId: "live", source: { instance: "one", handle: "h" }, state: "active" as const, url: "http://example.invalid/live", maxDownloads: 3, downloadCount: 1 };
    cap.listShares = async () => [live, { ...live, shareId: "expired", expiresAtMs: 0 }, { ...live, shareId: "revoked", state: "revoked" }, { ...live, shareId: "exhausted", downloadCount: 3 }, { ...live, shareId: "hidden", url: "[redacted]" }];
    const signal = new AbortController().signal;
    const result = await executeArtifactCommand(cap, ["share-url", "live"], signal);
    assert.deepEqual(result.kind === "json" ? result.value : undefined, { shareId: "live", url: live.url });
    const listed = await executeArtifactCommand(cap, ["shares"], signal);
    assert.ok(listed.kind === "json" && Array.isArray(listed.value));
    assert.deepEqual(listed.value.map((record) => (record as { url: string }).url), Array(5).fill("[redacted]"));
    for (const id of ["missing", "expired", "revoked", "exhausted", "hidden"]) {
        await assert.rejects(executeArtifactCommand(cap, ["share-url", id], signal), /unavailable or no longer valid/u);
    }
    assert.deepEqual(calls, []);
});

test("Artifact transfer normalizes relative target paths before invoking the public capability", async () => {
    const calls: unknown[] = [];
    await executeArtifactCommand(
        fakeCapability(calls),
        [
            "transfer",
            "one",
            "artifact:h",
            "two",
            "dest/file",
            "--target-workspace",
            "/two",
        ],
        new AbortController().signal,
    );
    assert.deepEqual(calls, [
        [
            "transfer",
            {
                authorityInstance: "one",
                source: { handle: "h", instance: "one" },
                target: {
                    instance: "two",
                    path: "./dest/file",
                    workspace: "/two",
                },
            },
        ],
    ]);
});
