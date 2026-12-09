import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionArtifactCapability } from "@portable-devshell/extension/artifact";
import type { CliModelCommandInvocationContext } from "@portable-devshell/extension/cli";
import type { CodeObjectInvocationContext } from "@portable-devshell/extension/code";

import { createArtifactCodeObject } from "../../src/builtin/ArtifactCodeObject.ts";
import { executeArtifactModelCommand } from "../../src/builtin/ArtifactModelCommand.ts";

const invocation: CliModelCommandInvocationContext = {
    context: {
        async instanceReference() {
            return { current: true };
        },
    },
    instance: "instance-a",
    requestId: "request-1",
    signal: new AbortController().signal,
    workspace: "/repo/a",
};

function capability(calls: unknown[]): ExtensionArtifactCapability {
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
                expiresAtMs: 1,
                mediaType: "text/plain",
                shareId: "share-local",
                source: input.source,
                state: "active",
                url: "http://example.invalid/share-local",
            };
        },
        async getTransfer(transferId) {
            return transferId === "cross"
                ? crossTransfer(transferId)
                : localTransfer(transferId);
        },
        async listShares() {
            return [
                share("share-local", "instance-a", "/repo/a"),
                share("share-other-workspace", "instance-a", "/repo/other"),
                share("share-other-instance", "instance-b", "/repo/b"),
            ];
        },
        async listTransfers() {
            return [localTransfer("local"), crossTransfer("cross")];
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
                    transferId: "xfer-new",
                    transferredBytes: 42,
                    updatedAt: "now",
                },
            };
        },
        async waitForTransfer() {
            throw new Error("unused");
        },
    };
}

test("Artifact model share pins authority, instance, and path Workspace to the current Context", async () => {
    const calls: unknown[] = [];
    await executeArtifactModelCommand(
        capability(calls),
        ["share", "path:./out.txt"],
        invocation,
    );
    assert.deepEqual(calls, [
        [
            "share",
            {
                authorityInstance: "instance-a",
                source: {
                    instance: "instance-a",
                    path: "./out.txt",
                    workspace: "/repo/a",
                },
            },
        ],
    ]);
    await assert.rejects(
        executeArtifactModelCommand(
            capability(calls),
            ["share", "path:./out.txt", "--authority", "instance-b"],
            invocation,
        ),
        /Unknown option/u,
    );
});

test("Artifact model list/revoke hides records outside the current Context", async () => {
    const calls: unknown[] = [];
    const listed = await executeArtifactModelCommand(
        capability(calls),
        ["shares"],
        invocation,
    );
    assert.deepEqual(listed.kind === "json" ? listed.value : undefined, [
        {
            blake3: "b3",
            bytes: 1,
            downloadName: "x",
            expiresAtMs: 1,
            mediaType: "text/plain",
            shareId: "share-local",
            source: {
                instance: "instance-a",
                path: "./x",
                workspace: "/repo/a",
            },
            state: "active",
            url: "[redacted]",
        },
    ]);
    await assert.rejects(
        executeArtifactModelCommand(
            capability(calls),
            ["revoke", "share-other-instance"],
            invocation,
        ),
        /unavailable in the current model Context/u,
    );
    await executeArtifactModelCommand(
        capability(calls),
        ["revoke", "share-local"],
        invocation,
    );
    assert.deepEqual(calls, [["revoke", "share-local"]]);
});

test("Artifact model share-url retains the current Context visibility and validity checks", async () => {
    const calls: unknown[] = [];
    const cap = capability(calls);
    const live = { ...share("share-local", "instance-a", "/repo/a"), expiresAtMs: Date.now() + 60_000 };
    cap.listShares = async () => [live, { ...live, shareId: "other-workspace", source: { ...live.source, workspace: "/repo/other" } }, { ...live, shareId: "other-instance", source: { ...live.source, instance: "instance-b" } }, { ...live, shareId: "expired", expiresAtMs: 0 }];
    const result = await executeArtifactModelCommand(cap, ["share-url", live.shareId], invocation);
    assert.deepEqual(result.kind === "json" ? result.value : undefined, { shareId: live.shareId, url: live.url });
    for (const id of ["other-workspace", "other-instance", "expired", "missing"]) {
        await assert.rejects(executeArtifactModelCommand(cap, ["share-url", id], invocation), /unavailable in the current model Context/u);
    }
    assert.deepEqual(calls, []);
});

test("Artifact model transfer status/cancel only operate on allowed records and rejects unauthorized cross-instance transfers", async () => {
    const calls: unknown[] = [];
    const listed = await executeArtifactModelCommand(
        capability(calls),
        ["transfers"],
        invocation,
    );
    assert.deepEqual(listed.kind === "json" ? listed.value : undefined, [
        localTransfer("local"),
    ]);
    await assert.rejects(
        executeArtifactModelCommand(
            capability(calls),
            ["transfer", "status", "cross"],
            invocation,
        ),
        /unavailable in the current model Context/u,
    );
    await executeArtifactModelCommand(
        capability(calls),
        ["transfer", "cancel", "local"],
        invocation,
    );
    assert.deepEqual(calls, [["cancel", "local"]]);
    await assert.rejects(
        executeArtifactModelCommand(
            capability(calls),
            ["transfer", "instance-a", "artifact:h", "instance-b", "./x"],
            invocation,
        ),
        /not accessible in the current model Context/u,
    );
});

test("Artifact model transfer allows ACL-authorized remote transfers and blocks host", async () => {
    const calls: unknown[] = [];
    const remoteInvocation: CliModelCommandInvocationContext = {
        ...invocation,
        context: {
            async instanceReference(target) {
                if (target === "instance-a") return { current: true };
                if (target === "instance-b") return { current: false };
                return undefined;
            },
            async resolveInstanceTarget(target) {
                if (target === "current" || target === "instance-a") {
                    return { instance: "instance-a", workspace: "/repo/a" };
                }
                if (target === "instance-b") {
                    return { instance: "instance-b", workspace: "/home/b" };
                }
                return undefined;
            },
        },
    };
    const started = await executeArtifactModelCommand(
        capability(calls),
        [
            "transfer",
            "current",
            "path:./dist.tar.gz",
            "instance-b",
            "./deploy/dist.tar.gz",
            "--overwrite",
        ],
        remoteInvocation,
    );
    assert.equal(started.kind, "json");
    assert.deepEqual(calls, [
        [
            "transfer",
            {
                authorityInstance: "instance-a",
                overwrite: true,
                source: {
                    instance: "instance-a",
                    path: "./dist.tar.gz",
                    workspace: "/repo/a",
                },
                target: {
                    instance: "instance-b",
                    path: "./deploy/dist.tar.gz",
                    workspace: "/home/b",
                },
            },
        ],
    ]);

    const visibleTransfers = await executeArtifactModelCommand(
        capability(calls),
        ["transfers"],
        remoteInvocation,
    );
    assert.equal(
        visibleTransfers.kind === "json" && Array.isArray(visibleTransfers.value)
            ? visibleTransfers.value.length
            : 0,
        2,
    );

    await assert.rejects(
        executeArtifactModelCommand(
            capability(calls),
            ["transfer", "host", "path:/etc/hosts", "instance-b", "./hosts"],
            remoteInvocation,
        ),
        /cannot target the Control "host"/u,
    );
    await assert.rejects(
        executeArtifactModelCommand(
            capability(calls),
            ["transfer", "instance-a", "path:./a", "instance-forbidden", "./b"],
            remoteInvocation,
        ),
        /not accessible in the current model Context/u,
    );
});

test("ArtifactCodeObject enforces model ACL on share/transfer and blocks host bypass", async () => {
    const calls: unknown[] = [];
    const codeObject = createArtifactCodeObject(capability(calls));
    const modelCtx: CodeObjectInvocationContext = {
        audience: "model",
        ctxId: "ctx-1",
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

    await assert.rejects(async () => await codeObject.invoke("shareUrl", { shareId: "share-local" }, modelCtx), /only available to native callers/u);

    // share must block host and unauthorized instances
    await assert.rejects(
        async () =>
            await codeObject.invoke(
                "share",
                { instance: "host", path: "/etc/passwd", workspace: "/" },
                modelCtx,
            ),
        /cannot target the Control "host"/u,
    );
    await assert.rejects(
        async () =>
            await codeObject.invoke(
                "share",
                { instance: "forbidden-box", path: "./secret", workspace: "/srv" },
                modelCtx,
            ),
        /not accessible in the current model session/u,
    );

    // transfer succeeds within ACL and resolves remote default targetWorkspace
    await codeObject.invoke(
        "transfer",
        {
            overwrite: true,
            sourcePath: "./bin/app",
            targetInstance: "instance-b",
            targetPath: "./bin/app",
        },
        modelCtx,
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

    // transfer blocks unauthorized targets and host
    await assert.rejects(
        async () =>
            await codeObject.invoke(
                "transfer",
                {
                    sourcePath: "./bin/app",
                    targetInstance: "forbidden-box",
                    targetPath: "./bin/app",
                    targetWorkspace: "/srv",
                },
                modelCtx,
            ),
        /not accessible in the current model session/u,
    );
    await assert.rejects(
        async () =>
            await codeObject.invoke(
                "transfer",
                {
                    sourceInstance: "host",
                    sourcePath: "/etc/hosts",
                    sourceWorkspace: "/",
                    targetInstance: "instance-b",
                    targetPath: "./hosts",
                },
                modelCtx,
            ),
        /cannot target the Control "host"/u,
    );
});

test("Artifact model rejects a same-instance transfer whose source Workspace differs", async () => {
    const foreignWorkspace = {
        ...localTransfer("foreign-workspace"),
        source: { instance: "instance-a", path: "./source.txt", workspace: "/repo/other" },
    };
    const cap = capability([]);
    cap.getTransfer = async () => foreignWorkspace;
    await assert.rejects(
        executeArtifactModelCommand(cap, ["transfer", "status", "foreign-workspace"], invocation),
        /unavailable in the current model Context/u,
    );
});

test("Artifact model never cancels a transfer after the capability returns a foreign target", async () => {
    const calls: unknown[] = [];
    const cap = capability(calls);
    cap.getTransfer = async (id) => ({ ...crossTransfer(id), target: { instance: "instance-a", path: "./x", workspace: "/repo/other" } });
    await assert.rejects(
        executeArtifactModelCommand(cap, ["transfer", "cancel", "local"], invocation),
        /unavailable in the current model Context/u,
    );
    assert.deepEqual(calls, []);
});

function share(shareId: string, instance: string, workspace: string) {
    return {
        blake3: "b3",
        bytes: 1,
        downloadName: "x",
        expiresAtMs: 1,
        mediaType: "text/plain",
        shareId,
        source: { instance, path: "./x", workspace } as const,
        state: "active" as const,
        url: `http://example.invalid/${shareId}`,
    };
}

function localTransfer(transferId: string) {
    return {
        createdAt: "now",
        source: { handle: "h", instance: "instance-a" } as const,
        status: "completed" as const,
        target: { instance: "instance-a", path: "./x", workspace: "/repo/a" },
        transferId,
        transferredBytes: 1,
        updatedAt: "now",
    };
}

function crossTransfer(transferId: string) {
    return {
        createdAt: "now",
        source: { handle: "h", instance: "instance-a" } as const,
        status: "completed" as const,
        target: { instance: "instance-b", path: "./x", workspace: "/repo/b" },
        transferId,
        transferredBytes: 1,
        updatedAt: "now",
    };
}
