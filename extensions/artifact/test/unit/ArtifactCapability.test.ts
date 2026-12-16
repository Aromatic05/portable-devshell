import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import type {
    ExtensionArtifactCapability,
    ExtensionArtifactShareRecord,
    ExtensionArtifactTransferRecord,
} from "@portable-devshell/extension/artifact";
import type {
    CliModelCommandInvocationContext,
    CliNativeCommandInvocationContext,
} from "@portable-devshell/extension/cli";
import type { CodeObjectInvocationContext } from "@portable-devshell/extension/code";

import {
    artifactCapability,
    artifactCapabilityDescriptor,
    createArtifactCapabilityBinding,
} from "../../src/builtin/ArtifactCapability.ts";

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
            return { operation: "cancel", transfer: localTransfer(transferId) };
        },
        async createShare(input) {
            calls.push(["share", input]);
            return {
                blake3: "b3",
                bytes: 1,
                downloadName: "x",
                expiresAtMs: Date.now() + 60_000,
                mediaType: "text/plain",
                shareId: "s1",
                source: input.source,
                state: "active",
                url: "http://example.invalid/s1",
            };
        },
        async getTransfer(transferId) {
            calls.push(["get", transferId]);
            return transferId === "cross"
                ? crossTransfer(transferId)
                : localTransfer(transferId);
        },
        async listShares() {
            return [];
        },
        async listTransfers() {
            return [];
        },
        async revokeShare(shareId) {
            calls.push(["revoke", shareId]);
            return { revoked: true, shareId };
        },
        async startTransfer(input) {
            calls.push(["transfer", input]);
            return {
                operation: "start",
                transfer: {
                    createdAt: "now",
                    source: input.source,
                    status: "completed",
                    target: input.target,
                    transferId: "t1",
                    transferredBytes: 42,
                    updatedAt: "now",
                },
            };
        },
        async waitForTransfer(transferId) {
            return localTransfer(transferId);
        },
    };
}

function makeShare(
    shareId: string,
    instance: string,
    workspace: string,
    extra: Partial<ExtensionArtifactShareRecord> = {},
): ExtensionArtifactShareRecord {
    return {
        blake3: "b3",
        bytes: 1,
        downloadName: "x",
        expiresAtMs: Date.now() + 60_000,
        mediaType: "text/plain",
        shareId,
        source: { instance, path: "./x", workspace },
        state: "active",
        url: `http://example.invalid/${shareId}`,
        ...extra,
    };
}

function localTransfer(transferId: string): ExtensionArtifactTransferRecord {
    return {
        createdAt: "now",
        source: { handle: "h", instance: "instance-a" },
        status: "completed",
        target: { instance: "instance-a", path: "./x", workspace: "/repo/a" },
        transferId,
        transferredBytes: 1,
        updatedAt: "now",
    };
}

function crossTransfer(transferId: string): ExtensionArtifactTransferRecord {
    return {
        createdAt: "now",
        source: { handle: "h", instance: "instance-a" },
        status: "completed",
        target: { instance: "instance-b", path: "./x", workspace: "/repo/b" },
        transferId,
        transferredBytes: 1,
        updatedAt: "now",
    };
}

function nativeInvocation(
    overrides: Partial<CliNativeCommandInvocationContext> = {},
): CliNativeCommandInvocationContext {
    return {
        availableInstances: ["one", "two"],
        defaultInstance: "one",
        localOwner: true,
        requestId: "req-native",
        signal: new AbortController().signal,
        ...overrides,
    };
}

function modelInvocation(
    overrides: Partial<CliModelCommandInvocationContext> = {},
): CliModelCommandInvocationContext {
    return {
        context: {
            async instanceReference() {
                return { current: true };
            },
        },
        ctxId: "ctx-1",
        entryInstance: "instance-a",
        instance: "instance-a",
        requestId: "req-model",
        signal: new AbortController().signal,
        workspace: "/repo/a",
        ...overrides,
    };
}

test("Artifact manifest declares only unified capability.objects matching ArtifactCapability descriptor", async () => {
    const manifest = JSON.parse(
        await readFile(
            new URL("../../src/builtin/devshell-extension.json", import.meta.url),
            "utf8",
        ),
    ) as { extensions: Record<string, unknown> };
    assert.deepEqual(Object.keys(manifest.extensions), ["capability.objects"]);
    assert.deepEqual(manifest.extensions["capability.objects"], [
        artifactCapabilityDescriptor,
    ]);
    assert.equal(artifactCapabilityDescriptor.scopeLevel, "instance");
    assert.equal(artifactCapabilityDescriptor.requiresWorkspace, false);
});

test("Native CLI projection handles share, shares --all, share-url, revoke, and transfer from single capability object", async () => {
    const calls: unknown[] = [];
    const cap = fakeCapability(calls);
    const liveOne = makeShare("live-1", "one", "/one", {
        downloadCount: 1,
        maxDownloads: 3,
    });
    const liveTwo = makeShare("live-2", "two", "/two");
    cap.listShares = async () => [
        liveOne,
        liveTwo,
        makeShare("expired", "one", "/one", { expiresAtMs: 0 }),
        makeShare("revoked", "one", "/one", { state: "revoked" }),
        makeShare("exhausted", "one", "/one", {
            downloadCount: 3,
            maxDownloads: 3,
        }),
        makeShare("hidden", "one", "/one", { url: "[redacted]" }),
    ];

    const cli = artifactCapability.projectCli(
        createArtifactCapabilityBinding(cap),
        "native",
    );

    // 1. share binds to -i / default instance
    const shared = await cli(
        ["-i", "one", "share", "path:./x", "--workspace", "/one"],
        nativeInvocation(),
    );
    assert.equal(shared.kind, "json");
    assert.deepEqual(calls[0], [
        "share",
        {
            authorityInstance: "one",
            source: { instance: "one", path: "./x", workspace: "/one" },
        },
    ]);

    // 2. instance-scoped shares vs Owner root --all aggregation (works without defaultInstance!)
    const scopedShares = await cli(["-i", "one", "shares"], nativeInvocation());
    assert.equal(scopedShares.kind, "json");
    assert.ok(Array.isArray(scopedShares.value));
    assert.equal(scopedShares.value.length, 5);
    assert.ok(
        scopedShares.value.every(
            (entry) =>
                (entry as { url: string }).url === "[redacted]" &&
                (entry as { source: { instance: string } }).source.instance === "one",
        ),
    );

    const allShares = await cli(
        ["shares", "--all"],
        nativeInvocation({ defaultInstance: undefined }),
    );
    assert.equal(allShares.kind, "json");
    assert.ok(Array.isArray(allShares.value));
    assert.equal(allShares.value.length, 6);

    // Non-owner cannot use --all
    await assert.rejects(
        async () =>
            await cli(["shares", "--all"], nativeInvocation({ localOwner: false })),
        /requires Owner authority/u,
    );

    // 3. share-url works for active share on bound instance, rejects foreign/expired/revoked/exhausted
    const urlRes = await cli(
        ["-i", "one", "share-url", "live-1"],
        nativeInvocation(),
    );
    assert.deepEqual(urlRes.kind === "json" ? urlRes.value : undefined, {
        shareId: "live-1",
        url: liveOne.url,
    });
    for (const id of [
        "live-2",
        "missing",
        "expired",
        "revoked",
        "exhausted",
        "hidden",
    ]) {
        await assert.rejects(
            async () =>
                await cli(["-i", "one", "share-url", id], nativeInvocation()),
            /unavailable or no longer valid/u,
        );
    }

    // 4. revoke enforces instance ownership (cannot revoke two's share from one)
    await assert.rejects(
        async () =>
            await cli(["-i", "one", "revoke", "live-2"], nativeInvocation()),
        /unavailable on instance one/u,
    );
    await cli(["-i", "one", "revoke", "live-1"], nativeInvocation());
    assert.deepEqual(calls.at(-1), ["revoke", "live-1"]);

    // 5. transfer normalizes relative target paths and binds source to -i
    await cli(
        [
            "-i",
            "one",
            "transfer",
            "artifact:h",
            "two",
            "dest/file",
            "--target-workspace",
            "/two",
        ],
        nativeInvocation(),
    );
    assert.deepEqual(calls.at(-1), [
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
    ]);

    // 6. help output rendered from descriptor IR
    const help = await cli(["--help"], nativeInvocation());
    assert.equal(help.kind, "text");
    assert.match(help.text, /\[@<instance>\] artifact <command>/u);
    assert.match(help.text, /\bshares\b/u);
    assert.match(help.text, /\btransfer\b/u);
});

test("Model CLI and Code Mode enforce instance/context scope, ACL target resolution, and host denial", async () => {
    const calls: unknown[] = [];
    const cap = fakeCapability(calls);
    cap.listShares = async () => [
        makeShare("share-local", "instance-a", "/repo/a", {
            createdByContextId: "ctx-1",
        }),
        makeShare("share-other-ctx", "instance-a", "/repo/a", {
            createdByContextId: "ctx-2",
        }),
        makeShare("share-other-workspace", "instance-a", "/repo/other"),
        makeShare("share-other-instance", "instance-b", "/repo/b", {
            createdByContextId: "ctx-1",
        }),
    ];
    cap.listTransfers = async () => [
        localTransfer("local"),
        crossTransfer("cross"),
    ];

    const binding = createArtifactCapabilityBinding(cap);
    const modelCli = artifactCapability.projectCli(binding, "model");

    // 1. Model share pins instance & workspace to bound context
    await modelCli(["share", "path:./out.txt"], modelInvocation());
    assert.deepEqual(calls.at(-1), [
        "share",
        {
            authorityInstance: "instance-a",
            source: {
                instance: "instance-a",
                path: "./out.txt",
                workspace: "/repo/a",
            },
        },
    ]);

    // 2. Model shares hides other contexts, other workspaces, and other instances
    const listed = await modelCli(["shares"], modelInvocation());
    assert.equal(listed.kind, "json");
    assert.deepEqual(
        (listed.value as Array<{ shareId: string; url: string }>).map((s) => ({
            shareId: s.shareId,
            url: s.url,
        })),
        [{ shareId: "share-local", url: "[redacted]" }],
    );

    // 3. Model cannot use --all
    await assert.rejects(
        async () => await modelCli(["shares", "--all"], modelInvocation()),
        /requires Owner authority/u,
    );

    // 4. Model revoke rejects foreign ctx/instance shares
    await assert.rejects(
        async () =>
            await modelCli(["revoke", "share-other-ctx"], modelInvocation()),
        /unavailable on instance instance-a/u,
    );
    await assert.rejects(
        async () =>
            await modelCli(["revoke", "share-other-instance"], modelInvocation()),
        /unavailable on instance instance-a/u,
    );
    await modelCli(["revoke", "share-local"], modelInvocation());
    assert.deepEqual(calls.at(-1), ["revoke", "share-local"]);

    // 5. Model transfer uses resolveInstanceTarget for ACL-allowed remote targets and blocks host
    const modelCodeCtx: CodeObjectInvocationContext = {
        audience: "model",
        ctxId: "ctx-1",
        entryInstance: "instance-a",
        instance: "instance-a",
        localOwner: false,
        parentCallId: "code-1",
        requestId: "req-1",
        resolveInstanceTarget: async (target) => {
            if (target === "current" || target === "instance-a") {
                return { instance: "instance-a", workspace: "/repo/a" };
            }
            if (target === "instance-b") {
                return { instance: "instance-b", workspace: "/home/b" };
            }
            return undefined;
        },
        signal: new AbortController().signal,
        workspace: "/repo/a",
    };

    await binding.invoke(
        "transfer",
        {
            overwrite: true,
            sourcePath: "./bin/app",
            targetInstance: "instance-b",
            targetPath: "./bin/app",
        },
        modelCodeCtx,
    );
    assert.deepEqual(calls.at(-1), [
        "transfer",
        {
            authorityInstance: "instance-a",
            overwrite: true,
            source: {
                instance: "instance-a",
                path: "./bin/app",
                workspace: "/repo/a",
            },
            target: {
                instance: "instance-b",
                path: "./bin/app",
                workspace: "/home/b",
            },
        },
    ]);

    // Rejects host & unauthorized target
    await assert.rejects(
        async () =>
            await binding.invoke(
                "transfer",
                {
                    sourcePath: "./bin/app",
                    targetInstance: "host",
                    targetPath: "./bin/app",
                },
                modelCodeCtx,
            ),
        /cannot target the Control "host"/u,
    );
    await assert.rejects(
        async () =>
            await binding.invoke(
                "transfer",
                {
                    sourcePath: "./bin/app",
                    targetInstance: "forbidden-box",
                    targetPath: "./bin/app",
                },
                modelCodeCtx,
            ),
        /not accessible in the current model Context/u,
    );
    await assert.rejects(
        async () =>
            await binding.invoke(
                "share",
                { path: "/etc/passwd", workspace: "/" },
                { ...modelCodeCtx, instance: "host" },
            ),
        /cannot target the Control "host"/u,
    );
});
