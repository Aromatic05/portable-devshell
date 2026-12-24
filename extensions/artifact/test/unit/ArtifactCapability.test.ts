import { projectCapabilityObjectToCli } from "@portable-devshell/extension/capability";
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

const makeShare = (
    shareId: string,
    instance: string,
    workspace: string,
    extra: Partial<ExtensionArtifactShareRecord> = {},
): ExtensionArtifactShareRecord => ({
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
});

const makeTransfer = (
    transferId: string,
    targetInstance = "instance-a",
): ExtensionArtifactTransferRecord => ({
    createdAt: "now",
    source: { handle: "h", instance: "instance-a" },
    status: "completed",
    target: {
        instance: targetInstance,
        path: "./x",
        workspace: targetInstance === "instance-a" ? "/repo/a" : "/repo/b",
    },
    transferId,
    transferredBytes: 1,
    updatedAt: "now",
});

function fakeCapability(calls: unknown[]): ExtensionArtifactCapability {
    const unused = async (): Promise<never> => {
        throw new Error("unused");
    };
    return {
        commitDirectory: unused,
        inspectDirectory: unused,
        listDirectories: unused,
        retainText: unused,
        async cancelTransfer(transferId) {
            calls.push(["cancel", transferId]);
            return { operation: "cancel", transfer: makeTransfer(transferId) };
        },
        async createShare(input) {
            calls.push(["share", input]);
            return makeShare("s1", input.source.instance, input.source.workspace ?? "/", {
                source: input.source,
            });
        },
        async getTransfer(transferId) {
            calls.push(["get", transferId]);
            return makeTransfer(transferId, transferId === "cross" ? "instance-b" : "instance-a");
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
            return makeTransfer(transferId);
        },
    };
}

const nativeCtx = (
    overrides: Partial<CliNativeCommandInvocationContext> = {},
): CliNativeCommandInvocationContext => ({
    availableInstances: ["one", "two"],
    defaultInstance: "one",
    localOwner: true,
    requestId: "req-native",
    signal: new AbortController().signal,
    ...overrides,
});

const modelCtx = (
    overrides: Partial<CliModelCommandInvocationContext> = {},
): CliModelCommandInvocationContext => ({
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
});

test("Artifact manifest declares only unified capability.objects matching ArtifactCapability descriptor", async () => {
    const manifest = JSON.parse(
        await readFile(
            new URL("../../dist/builtin/devshell-extension.json", import.meta.url),
            "utf8",
        ),
    ) as { extensions: Record<string, unknown> };
    assert.deepEqual(Object.keys(manifest.extensions), ["capability.objects"]);
    assert.deepEqual(manifest.extensions["capability.objects"], [artifactCapabilityDescriptor]);
    assert.equal(artifactCapabilityDescriptor.scopeLevel, "instance");
    assert.equal(artifactCapabilityDescriptor.requiresWorkspace, false);
});

test("Native CLI projection handles share, shares --all, share-url, revoke, and transfer from single capability object", async () => {
    const calls: unknown[] = [];
    const cap = fakeCapability(calls);
    const liveOne = makeShare("live-1", "one", "/one", { downloadCount: 1, maxDownloads: 3 });
    cap.listShares = async () => [
        liveOne,
        makeShare("live-2", "two", "/two"),
        makeShare("expired", "one", "/one", { expiresAtMs: 0 }),
        makeShare("revoked", "one", "/one", { state: "revoked" }),
        makeShare("exhausted", "one", "/one", { downloadCount: 3, maxDownloads: 3 }),
        makeShare("hidden", "one", "/one", { url: "[redacted]" }),
    ];

    const cli = projectCapabilityObjectToCli(
        artifactCapability.descriptor,
        createArtifactCapabilityBinding(cap),
        "native",
    );

    const shared = await cli(
        ["-i", "one", "share", "path:./x", "--workspace", "/one"],
        nativeCtx(),
    );
    assert.equal(shared.kind, "json");
    assert.deepEqual(calls[0], [
        "share",
        { authorityInstance: "one", source: { instance: "one", path: "./x", workspace: "/one" } },
    ]);

    const scopedShares = await cli(["-i", "one", "shares"], nativeCtx());
    assert.ok(
        scopedShares.kind === "json" &&
            Array.isArray(scopedShares.value) &&
            scopedShares.value.length === 5,
    );
    assert.ok(
        scopedShares.value.every(
            (e) =>
                (e as { url: string }).url === "[redacted]" &&
                (e as { source: { instance: string } }).source.instance === "one",
        ),
    );

    const allShares = await cli(["shares", "--all"], nativeCtx({ defaultInstance: undefined }));
    assert.ok(
        allShares.kind === "json" && Array.isArray(allShares.value) && allShares.value.length === 6,
    );
    await assert.rejects(
        () => cli(["shares", "--all"], nativeCtx({ localOwner: false })),
        /requires Owner authority/u,
    );

    const urlRes = await cli(["-i", "one", "share-url", "live-1"], nativeCtx());
    assert.deepEqual(urlRes.kind === "json" ? urlRes.value : undefined, {
        shareId: "live-1",
        url: liveOne.url,
    });
    for (const id of ["live-2", "missing", "expired", "revoked", "exhausted", "hidden"]) {
        await assert.rejects(
            () => cli(["-i", "one", "share-url", id], nativeCtx()),
            /unavailable or no longer valid/u,
        );
    }

    await assert.rejects(
        () => cli(["-i", "one", "revoke", "live-2"], nativeCtx()),
        /unavailable on instance one/u,
    );
    await cli(["-i", "one", "revoke", "live-1"], nativeCtx());
    assert.deepEqual(calls.at(-1), ["revoke", "live-1"]);

    await cli(
        ["-i", "one", "transfer", "artifact:h", "two", "dest/file", "--target-workspace", "/two"],
        nativeCtx(),
    );
    assert.deepEqual(calls.at(-1), [
        "transfer",
        {
            authorityInstance: "one",
            source: { handle: "h", instance: "one" },
            target: { instance: "two", path: "./dest/file", workspace: "/two" },
        },
    ]);

    const help = await cli(["--help"], nativeCtx());
    assert.equal(help.kind, "text");
    for (const re of [/\[@<instance>\] artifact <command>/u, /\bshares\b/u, /\btransfer\b/u])
        assert.match(help.text, re);
});

test("Model CLI and Code Mode enforce instance/context scope, ACL target resolution, and host denial", async () => {
    const calls: unknown[] = [];
    const cap = fakeCapability(calls);
    cap.listShares = async () => [
        makeShare("share-local", "instance-a", "/repo/a", { createdByContextId: "ctx-1" }),
        makeShare("share-other-ctx", "instance-a", "/repo/a", { createdByContextId: "ctx-2" }),
        makeShare("share-other-workspace", "instance-a", "/repo/other"),
        makeShare("share-other-instance", "instance-b", "/repo/b", { createdByContextId: "ctx-1" }),
    ];
    cap.listTransfers = async () => [
        makeTransfer("local", "instance-a"),
        makeTransfer("cross", "instance-b"),
    ];

    const binding = createArtifactCapabilityBinding(cap);
    const modelCli = projectCapabilityObjectToCli(artifactCapability.descriptor, binding, "model");

    await modelCli(["share", "path:./out.txt"], modelCtx());
    assert.deepEqual(calls.at(-1), [
        "share",
        {
            authorityInstance: "instance-a",
            source: { instance: "instance-a", path: "./out.txt", workspace: "/repo/a" },
        },
    ]);

    const listed = await modelCli(["shares"], modelCtx());
    assert.equal(listed.kind, "json");
    assert.deepEqual(
        (listed.value as Array<{ shareId: string; url: string }>).map(({ shareId, url }) => ({
            shareId,
            url,
        })),
        [{ shareId: "share-local", url: "[redacted]" }],
    );

    await assert.rejects(
        () => modelCli(["shares", "--all"], modelCtx()),
        /requires Owner authority/u,
    );
    for (const id of ["share-other-ctx", "share-other-instance"]) {
        await assert.rejects(
            () => modelCli(["revoke", id], modelCtx()),
            /unavailable on instance instance-a/u,
        );
    }
    await modelCli(["revoke", "share-local"], modelCtx());
    assert.deepEqual(calls.at(-1), ["revoke", "share-local"]);

    const modelCodeCtx: CodeObjectInvocationContext = {
        audience: "model",
        ctxId: "ctx-1",
        entryInstance: "instance-a",
        instance: "instance-a",
        localOwner: false,
        parentCallId: "code-1",
        requestId: "req-1",
        resolveInstanceTarget: async (target) =>
            target === "current" || target === "instance-a"
                ? { instance: "instance-a", workspace: "/repo/a" }
                : target === "instance-b"
                  ? { instance: "instance-b", workspace: "/home/b" }
                  : undefined,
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
            source: { instance: "instance-a", path: "./bin/app", workspace: "/repo/a" },
            target: { instance: "instance-b", path: "./bin/app", workspace: "/home/b" },
        },
    ]);

    for (const [method, input, ctx, pattern] of [
        [
            "transfer",
            { sourcePath: "./bin/app", targetInstance: "host", targetPath: "./bin/app" },
            modelCodeCtx,
            /cannot target the Control "host"/u,
        ],
        [
            "transfer",
            { sourcePath: "./bin/app", targetInstance: "forbidden-box", targetPath: "./bin/app" },
            modelCodeCtx,
            /not accessible in the current model Context/u,
        ],
        [
            "share",
            { path: "/etc/passwd", workspace: "/" },
            { ...modelCodeCtx, instance: "host" },
            /cannot target the Control "host"/u,
        ],
        [
            "share",
            { path: "./secret.txt", workspace: "/etc" },
            modelCodeCtx,
            /cannot override bound workspace/u,
        ],
        [
            "transfer",
            {
                sourcePath: "./bin/app",
                sourceWorkspace: "/repo/a/../other",
                targetInstance: "instance-b",
                targetPath: "./bin/app",
            },
            modelCodeCtx,
            /cannot override bound workspace/u,
        ],
        [
            "transfer",
            {
                sourcePath: "./bin/app",
                targetInstance: "instance-b",
                targetPath: "./bin/app",
                targetWorkspace: "/etc",
            },
            modelCodeCtx,
            /cannot override bound workspace/u,
        ],
    ] as const) {
        await assert.rejects(() => Promise.resolve(binding.invoke(method, input, ctx)), pattern);
    }

    // Matching normalized workspace is allowed and canonicalized to bound workspace
    await binding.invoke("share", { path: "./ok.txt", workspace: "/repo/a/" }, modelCodeCtx);
    assert.deepEqual(calls.at(-1), [
        "share",
        {
            authorityInstance: "instance-a",
            source: { instance: "instance-a", path: "./ok.txt", workspace: "/repo/a" },
        },
    ]);

    // isShareVisible normalizes workspace paths (trailing slashes / relative segments)
    cap.listShares = async () => [
        makeShare("share-slash", "instance-a", "/repo/a/", { createdByContextId: "ctx-1" }),
    ];
    const visibleWithNormalizedWorkspace = await binding.invoke("shares", {}, modelCodeCtx);
    assert.equal(Array.isArray(visibleWithNormalizedWorkspace), true);
    assert.equal(
        (visibleWithNormalizedWorkspace as Array<{ shareId: string }>)[0]?.shareId,
        "share-slash",
    );

    // Native non-owner callers cannot mutate via share, transfer, revoke, or cancelTransfer
    const nonOwnerNative: CodeObjectInvocationContext = {
        audience: "native",
        instance: "instance-a",
        localOwner: false,
        parentCallId: "native-1",
        requestId: "req-non-owner",
        signal: new AbortController().signal,
        workspace: "/repo/a",
    };
    for (const [method, input] of [
        ["share", { path: "./x" }],
        ["shareUrl", { shareId: "share-slash" }],
        ["revoke", { shareId: "share-slash" }],
        ["transfer", { sourcePath: "./x", targetInstance: "instance-b", targetPath: "./y" }],
        ["cancelTransfer", { transferId: "local" }],
    ] as const) {
        await assert.rejects(
            () => Promise.resolve(binding.invoke(method, input, nonOwnerNative)),
            /local owner authority/u,
        );
    }
});
