import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { artifactErrorCodes, type WorkerArtifactApi } from "@portable-devshell/shared";
import {
    objects as capabilityObjects,
    type CanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
import { ArtifactService } from "../../../../src/artifact/Service.js";
import { ExtensionArtifactCapabilityControl } from "../../../../src/extension/api/cap/artifact/index.js";
import { CliExtensionCommandService } from "../../../../src/extension/api/point/cli/command/Service.js";
import { syncCapabilityObjectHandlers } from "../../../../src/extension/api/point/capability/Guard.js";
import { createExtensionRuntime } from "../../../../src/extension/index.js";
import { InstanceRegistry } from "../../../../src/instance/Registry.js";
import { createTestObjectRegistry } from "../../../support/ObjectRegistry.ts";
import {
    ObjectRegistry,
    buildCapabilityObjectDefinition,
    createObjectCore,
} from "../../../../src/object/Public.js";
import { createObjectCoreCapabilityProvider } from "../../../../src/object/route/Providers.js";
import { CodeService } from "../../../../src/object/sandbox/Eval.js";

const ARTIFACT_DIST_DIR = fileURLToPath(
    new URL("../../../../../../extensions/artifact/dist/builtin", import.meta.url),
);
const shareUrl = (tok: string) => `http://127.0.0.1:9999/shares/${tok}`;

function makeWorker(
    payloadText: string,
    overrides: Partial<WorkerArtifactApi> = {},
): WorkerArtifactApi {
    const payloads = new Map<string, Uint8Array>();
    let seq = 0;
    return {
        abortArtifactReceive: async () => {},
        beginArtifactReceive: async () => {
            throw new Error("unused");
        },
        closeArtifactPayload: async (id) => {
            payloads.delete(id);
        },
        commitDirectory: async () => {
            throw new Error("unused");
        },
        finishArtifactReceive: async () => {
            throw new Error("unused");
        },
        inspectDirectory: async () => undefined,
        listDirectories: async () => [],
        openArtifactPayload: async (input) => {
            const payloadId = `payload-${++seq}`,
                bytes = new TextEncoder().encode(payloadText);
            payloads.set(payloadId, bytes);
            return {
                descriptor: {
                    mediaType: "text/plain",
                    name: "path" in input && input.path ? input.path : "artifact.txt",
                    payloadBlake3: "deadbeef",
                    payloadBytes: bytes.byteLength,
                    type: "file",
                },
                expiresAtMs: input.expiresAtMs,
                payloadId,
            };
        },
        readArtifactPayload: async ({ maxBytes, offsetBytes, payloadId }) => {
            const data = payloads.get(payloadId);
            if (!data) throw new Error(`Payload ${payloadId} is closed.`);
            const bytes = data.subarray(offsetBytes, offsetBytes + maxBytes),
                nextOffsetBytes = offsetBytes + bytes.byteLength;
            return {
                bytes,
                eof: nextOffsetBytes >= data.byteLength,
                nextOffsetBytes,
                offsetBytes,
                payloadId,
                returnedBytes: bytes.byteLength,
                totalBytes: data.byteLength,
            };
        },
        retainText: async () => {
            throw new Error("unused");
        },
        writeArtifactReceive: async () => {
            throw new Error("unused");
        },
        ...overrides,
    };
}

test("Artifact capability end-to-end: stateless same-entry isolation, disabled maintenance Facet, and instance rename/recreate", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-artifact-cap-e2e-"));
    const uuidA = "11111111-1111-4111-8111-111111111111",
        uuidB = "22222222-2222-4222-8222-222222222222",
        uuidA2 = "33333333-3333-4333-8333-333333333333";
    type LiveBox = {
        disabledExtensions: string[];
        id: string;
        name: string;
        remoteAcl: string[];
        worker: WorkerArtifactApi;
    };
    const boxes = new Map<string, LiveBox>([
        [
            "box-a",
            {
                disabledExtensions: [],
                id: uuidA,
                name: "box-a",
                remoteAcl: ["box-b"],
                worker: makeWorker("hello-from-a"),
            },
        ],
        [
            "box-b",
            {
                disabledExtensions: [],
                id: uuidB,
                name: "box-b",
                remoteAcl: ["box-a"],
                worker: makeWorker("hello-from-b"),
            },
        ],
    ]);
    const objectRegistry = new ObjectRegistry();
    const artifactService = new ArtifactService({
        objectRegistry,
        resolveEndpoint: (n) => boxes.get(n)?.worker,
        resolveInstanceId: (n) => boxes.get(n)?.id,
        resolveInstanceName: (id) => [...boxes.values()].find((b) => b.id === id)?.name,
        shareUrl,
        storageDir: join(home, "artifacts"),
    });
    await artifactService.initialize();
    const extensions = createExtensionRuntime({
        objectRegistry,
        artifactFactory: ({ allowed, extensionId }) =>
            new ExtensionArtifactCapabilityControl({
                allowed,
                extensionId,
                service: artifactService,
            }),
        instanceRuntime: () => {
            throw new Error("unused");
        },
        instances: new InstanceRegistry([]),
        pathOptions: { homeDirectory: home },
        readToolCalls: async () => [],
        resolveInstancePolicy: (n) => {
            const b = boxes.get(n);
            return b
                ? {
                      controlInstances: [],
                      disabledExtensions: b.disabledExtensions,
                      instanceId: b.id,
                      remoteAcl: b.remoteAcl,
                  }
                : undefined;
        },
    });
    t.after(async () => {
        await extensions.stop();
        await artifactService.stop();
        objectRegistry.dispose();
        await rm(home, { force: true, recursive: true });
    });
    await extensions.start();
    await extensions.installBuiltin("artifact", ARTIFACT_DIST_DIR);

    const isExtensionEnabled = (inst: string, extId: string) =>
        boxes.get(inst)?.disabledExtensions.includes(extId) !== true;
    const resolveInstanceId = (n: string) => boxes.get(n)?.id;
    const objectCore = createObjectCore();
    const syncBoxes = () => {
        for (const [name, b] of boxes) {
            objectCore.registry.upsertInstance({
                enabled: true,
                id: b.id,
                name,
                provider: "local",
                remoteAcl: [...b.remoteAcl],
                status: "active",
            });
        }
        for (const reg of extensions.listDeclarations(capabilityObjects.id)) {
            const decl = reg.declaration as CanonicalCapabilityObjectDescriptor;
            const def = buildCapabilityObjectDefinition(decl, reg.extensionId);
            objectCore.registry.registerDefinition(def);
            for (const [name, b] of boxes) {
                objectCore.registry.upsertCapability({
                    capabilityId: decl.id,
                    definitionId: def.id,
                    instanceId: b.id,
                    status: isExtensionEnabled(name, reg.extensionId) ? "active" : "disabled",
                });
            }
        }
    };
    syncBoxes();
    syncCapabilityObjectHandlers({
        dispatcher: objectCore.dispatcher,
        extensions,
        isExtensionEnabled,
        resolveInstanceId,
    });
    const code = new CodeService({
        providers: [createObjectCoreCapabilityProvider(objectCore)],
    });
    const nativeCli = new CliExtensionCommandService(extensions, {
        isExtensionEnabled,
        resolveInstanceId,
        surface: "native",
    });

    let reqSeq = 0;
    const evalAs = (
        instance: string,
        source: string,
        opts: { audience?: "model" | "native"; ctxId?: string; workspace?: string } = {},
    ) => {
        if (opts.ctxId && !objectCore.registry.getContext(opts.ctxId)) {
            const entryId = boxes.get(instance)?.id;
            if (entryId) {
                objectCore.registry.upsertContext({ ctxId: opts.ctxId, entryInstanceId: entryId });
            }
        }
        return code.eval(
            { source },
            {
                principal: {
                    audience: opts.audience ?? "model",
                    ...(opts.ctxId ? { ctxId: opts.ctxId } : {}),
                    instance,
                    localOwner: opts.audience === "native",
                    requestId: `r-${++reqSeq}`,
                    ...(opts.audience === "native"
                        ? { workingDirectory: opts.workspace ?? "/repo/a" }
                        : { workspace: opts.workspace ?? `/repo/${instance.slice(-1)}` }),
                },
            },
        );
    };
    const cliAs = (argv: readonly string[], defaultInstance?: string) =>
        nativeCli.command("artifact", argv, {
            availableInstances: [...boxes.keys()],
            ...(defaultInstance ? { defaultInstance } : {}),
            localOwner: true,
            requestId: `cli-${++reqSeq}`,
            signal: new AbortController().signal,
        });
    const download = async (token: string) => {
        const access = await artifactService.beginShareDownload(token);
        const chunk = await artifactService.readSharePayload(access, 0, 1024);
        await artifactService.finishShareDownload(token, true);
        return new TextDecoder().decode(chunk.bytes);
    };

    // 1. Stateless same-entry isolation (box-a stateless calls share management; box-b cannot see or revoke despite remoteAcl)
    const shareA = (
        await evalAs(
            "box-a",
            `return await devshell.artifact.share({ path: "./a.txt", workspace: "/repo/a" });`,
        )
    ).value as { createdByContextId?: string; ownerInstanceId?: string; shareId: string };
    assert.deepEqual(
        [shareA.ownerInstanceId, shareA.createdByContextId],
        [uuidA, `stateless-${uuidA}`],
    );
    assert.deepEqual(
        (
            (await evalAs("box-a", `return await devshell.artifact.shares();`)).value as Array<{
                shareId: string;
            }>
        ).map((s) => s.shareId),
        [shareA.shareId],
    );
    assert.deepEqual((await evalAs("box-b", `return await devshell.artifact.shares();`)).value, []);
    await assert.rejects(
        evalAs(
            "box-b",
            `return await devshell.artifact.revoke({ shareId: ${JSON.stringify(shareA.shareId)} });`,
        ),
        /unavailable|not found/iu,
    );
    assert.deepEqual(
        (
            await evalAs(
                "box-a",
                `return await devshell.artifact.revoke({ shareId: ${JSON.stringify(shareA.shareId)} });`,
            )
        ).value,
        { revoked: true, shareId: shareA.shareId },
    );

    // 2. Disabled maintenance Facet: anonymous HTTP download works, Model hidden, Owner blocks share but allows shares/revoke
    const ctxShare = (
        await evalAs(
            "box-a",
            `return await devshell.artifact.share({ path: "./report.txt", workspace: "/repo/a" });`,
            { ctxId: "ctx-ephemeral" },
        )
    ).value as { shareId: string; url: string };
    const shareToken = ctxShare.url.split("/").pop()!;
    boxes.get("box-a")!.disabledExtensions = ["artifact"];
    syncBoxes();

    assert.equal(await download(shareToken), "hello-from-a");
    assert.equal(
        code
            .describe(
                {},
                {
                    audience: "model",
                    ctxId: "ctx-other",
                    instance: "box-a",
                    localOwner: false,
                    requestId: "m-desc",
                    workspace: "/repo/a",
                },
            )
            .namespaces.includes("artifact"),
        false,
    );
    await assert.rejects(
        evalAs(
            "box-a",
            `return await devshell.artifact.share({ path: "./new.txt", workspace: "/repo/a" });`,
            { audience: "native" },
        ),
        /Unknown method: devshell\.artifact\.share/u,
    );
    await assert.rejects(
        cliAs(["-i", "box-a", "share", "path:./new.txt", "--workspace", "/repo/a"], "box-a"),
        /only maintenance commands are available/u,
    );

    const ownerShares = await cliAs(["-i", "box-a", "shares"], "box-a");
    assert.ok(
        ownerShares.kind === "json" &&
            (ownerShares.value as Array<{ shareId: string }>).some(
                (s) => s.shareId === ctxShare.shareId,
            ),
    );
    assert.deepEqual(await cliAs(["-i", "box-a", "revoke", ctxShare.shareId], "box-a"), {
        kind: "json",
        value: { revoked: true, shareId: ctxShare.shareId },
    });
    await assert.rejects(
        artifactService.beginShareDownload(shareToken),
        (err: unknown) => (err as { code?: string })?.code === artifactErrorCodes.shareRevoked,
    );

    // 3. Rename preserves share identity; delete + same-name recreate isolates old shares while Owner --all sees history
    boxes.get("box-a")!.disabledExtensions = [];
    syncBoxes();
    const renameShare = (
        await evalAs(
            "box-a",
            `return await devshell.artifact.share({ path: "./keep.txt", workspace: "/repo/a" });`,
            { ctxId: "ctx-rename" },
        )
    ).value as { shareId: string; url: string };
    const boxA = boxes.get("box-a")!;
    boxes.delete("box-a");
    boxA.name = "box-renamed";
    boxes.set("box-renamed", boxA);
    syncBoxes();
    const afterRename = artifactService
        .listShares()
        .find((s) => s.shareId === renameShare.shareId)!;
    assert.deepEqual(
        [afterRename.source.instance, afterRename.ownerInstanceId],
        ["box-renamed", uuidA],
    );
    assert.equal(await download(renameShare.url.split("/").pop()!), "hello-from-a");

    await artifactService.retireInstance("box-renamed", uuidA);
    objectCore.registry.removeInstance(uuidA);
    boxes.set("box-renamed", {
        disabledExtensions: [],
        id: uuidA2,
        name: "box-renamed",
        remoteAcl: [],
        worker: makeWorker("brand-new-box"),
    });
    syncBoxes();
    assert.deepEqual(
        (
            await evalAs("box-renamed", `return await devshell.artifact.shares();`, {
                ctxId: "ctx-recreated",
                workspace: "/repo/a",
            })
        ).value,
        [],
    );
    assert.deepEqual(await cliAs(["-i", "box-renamed", "shares"], "box-renamed"), {
        kind: "json",
        value: [],
    });
    const ownerAll = await cliAs(["shares", "--all"]);
    assert.ok(
        ownerAll.kind === "json" &&
            (ownerAll.value as Array<{ shareId: string }>).some(
                (s) => s.shareId === renameShare.shareId,
            ),
    );
});

test("Artifact lifecycle regressions: queued transfer target rename, persistent legacy UUID migration, unbound share & recovery isolation", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-artifact-lifecycle-"));
    t.after(() => rm(home, { force: true, recursive: true }));
    const openRegistry = (dir: string) => new ObjectRegistry(join(dir, "control.sqlite3"));
    const srcWorker = makeWorker("payload-bytes");

    // 1. Queued transfer target rename resolves live target by UUID during execution
    let runScheduled: (() => void) | undefined,
        targetName = "box-b";
    const received: Uint8Array[] = [],
        srcUuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        dstUuid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const dstWorker = makeWorker("unused", {
        beginArtifactReceive: async () => ({ nextOffsetBytes: 0, receiveId: "rcv-1" }),
        finishArtifactReceive: async (receiveId) => ({
            blake3: "deadbeef",
            bytes: received.reduce((s, c) => s + c.byteLength, 0),
            receiveId,
            targetPath: "/ws/out.txt",
        }),
        writeArtifactReceive: async ({ bytes, offsetBytes, receiveId }) => {
            received.push(bytes);
            return {
                nextOffsetBytes: offsetBytes + bytes.byteLength,
                receivedBytes: bytes.byteLength,
                receiveId,
            };
        },
    });
    const xferSvc = new ArtifactService({
        objectRegistry: createTestObjectRegistry(t),
        resolveEndpoint: (n) =>
            n === "box-a" ? srcWorker : n === targetName ? dstWorker : undefined,
        resolveInstanceId: (n) =>
            n === "box-a" ? srcUuid : n === targetName ? dstUuid : undefined,
        resolveInstanceName: (id) =>
            id === srcUuid ? "box-a" : id === dstUuid ? targetName : undefined,
        schedule: (task) => {
            runScheduled = task;
        },
        shareUrl,
        storageDir: join(home, "xfer"),
    });
    await xferSvc.initialize();
    const started = await xferSvc.startTransfer(
        {
            operation: "start",
            sourcePath: "./src.txt",
            sourceWorkspace: "/ws",
            targetInstance: "box-b",
            targetPath: "./out.txt",
            targetWorkspace: "/ws",
        },
        "box-a",
    );
    targetName = "box-c";
    assert.equal(xferSvc.getTransfer(started.transfer.transferId).target.instance, "box-c");
    runScheduled!();
    const completed = await xferSvc.waitForTransfer(started.transfer.transferId);
    assert.deepEqual([completed.status, completed.target.instance], ["completed", "box-c"]);
    await xferSvc.stop();

    // 2. Stored share without UUID binds & persists once without drifting across restarts
    const writeLegacyShare = async (dir: string, id: string, instance: string, token: string) => {
        const reg = openRegistry(dir);
        await reg
            .state<Record<string, unknown>>(
                "/artifacts/state",
                "artifacts.state",
                { shares: {}, transfers: {} },
                "sqlite",
            )
            .update(() => ({
                shares: {
                    [id]: {
                        authorityInstance: instance,
                        payloadClosed: false,
                        payloadId: `p-${id}`,
                        result: {
                            blake3: "b3",
                            bytes: 5,
                            downloadCount: 0,
                            downloadName: "a.txt",
                            expiresAtMs: Date.now() + 60_000,
                            mediaType: "text/plain",
                            shareId: id,
                            source: { instance, path: "./a.txt", workspace: "/ws" },
                            state: "active",
                            url: shareUrl(token),
                        },
                        sourceInstance: instance,
                        token,
                        version: 1,
                    },
                },
                transfers: {},
            }));
        reg.dispose();
    };
    const u1 = "11111111-1111-4111-8111-111111111111",
        u9 = "99999999-9999-4999-8999-999999999999";
    const legacyDir = join(home, "legacy");
    await writeLegacyShare(legacyDir, "legacy-s1", "box-a", "tok");
    for (const [bootUuid, expected] of [
        [u1, u1],
        [u9, u1],
    ] as const) {
        const bootRegistry = openRegistry(legacyDir);
        const boot = new ArtifactService({
            objectRegistry: bootRegistry,
            resolveEndpoint: () => srcWorker,
            resolveInstanceId: (n) => (n === "box-a" ? bootUuid : undefined),
            shareUrl,
            storageDir: legacyDir,
        });
        await boot.initialize();
        assert.equal(boot.listShares()[0]?.ownerInstanceId, expected);
        await boot.stop();
        bootRegistry.dispose();
    }

    // 3. Unbound legacy share never rebinds to a recreated same-name instance
    const unboundDir = join(home, "unbound");
    await writeLegacyShare(unboundDir, "unbound-s1", "ghost-box", "tok-ghost");
    const migRegistry = openRegistry(unboundDir);
    const mig = new ArtifactService({
        objectRegistry: migRegistry,
        resolveEndpoint: () => srcWorker,
        resolveInstanceId: () => undefined,
        shareUrl,
        storageDir: unboundDir,
    });
    await mig.initialize();
    await mig.stop();
    migRegistry.dispose();
    const ghostCalls: string[] = [];
    const ghostWorker = makeWorker("new-ghost", {
        closeArtifactPayload: async (id) => {
            ghostCalls.push(`close:${id}`);
        },
        readArtifactPayload: async ({ payloadId }) => {
            ghostCalls.push(`read:${payloadId}`);
            throw new Error("nope");
        },
    });
    const u7 = "77777777-7777-4777-8777-777777777777";
    const afterGhostRegistry = openRegistry(unboundDir);
    const afterGhost = new ArtifactService({
        objectRegistry: afterGhostRegistry,
        resolveEndpoint: (n) => (n === "ghost-box" ? ghostWorker : undefined),
        resolveInstanceId: (n) => (n === "ghost-box" ? u7 : undefined),
        resolveInstanceName: (id) => (id === u7 ? "ghost-box" : undefined),
        shareUrl,
        storageDir: unboundDir,
    });
    await afterGhost.initialize();
    const ghostAccess = await afterGhost.beginShareDownload("tok-ghost");
    await assert.rejects(afterGhost.readSharePayload(ghostAccess, 0, 1024), /not found/iu);
    await afterGhost.finishShareDownload("tok-ghost", false);
    await afterGhost.revokeShare("unbound-s1");
    assert.deepEqual(ghostCalls, []);
    await afterGhost.stop();
    afterGhostRegistry.dispose();

    // 4. Interrupted transfer recovery cleanup NEVER calls closeArtifactPayload on recreated same-name instance
    const cleanupDir = join(home, "cleanup");
    const cleanupSeed = openRegistry(cleanupDir);
    await cleanupSeed
        .state<Record<string, unknown>>(
            "/artifacts/state",
            "artifacts.state",
            { shares: {}, transfers: {} },
            "sqlite",
        )
        .update(() => ({
            shares: {},
            transfers: {
                "xfer-old": {
                    cancelRequested: false,
                    defaultInstance: "src-box",
                    ownerInstanceId: u1,
                    payloadId: "old-payload",
                    record: {
                        createdAt: "2026-01-01T00:00:00.000Z",
                        ownerInstanceId: u1,
                        source: { instance: "src-box", path: "./a", workspace: "/ws" },
                        status: "transferring",
                        target: { instance: "dst-box", path: "./b", workspace: "/ws" },
                        targetInstanceId: "22222222-2222-4222-8222-222222222222",
                        transferId: "xfer-old",
                        transferredBytes: 0,
                        updatedAt: "2026-01-01T00:00:00.000Z",
                    },
                    request: {
                        instance: "src-box",
                        operation: "start",
                        sourcePath: "./a",
                        sourceWorkspace: "/ws",
                        targetInstance: "dst-box",
                        targetPath: "./b",
                        targetWorkspace: "/ws",
                    },
                    targetInstanceId: "22222222-2222-4222-8222-222222222222",
                    version: 1,
                },
            },
        }));
    cleanupSeed.dispose();
    const closes: string[] = [];
    const cleanupSvcRegistry = openRegistry(cleanupDir);
    const cleanupSvc = new ArtifactService({
        objectRegistry: cleanupSvcRegistry,
        resolveEndpoint: (n) =>
            n === "src-box"
                ? makeWorker("new", {
                      closeArtifactPayload: async (id) => {
                          closes.push(id);
                      },
                  })
                : undefined,
        resolveInstanceId: (n) => (n === "src-box" ? u9 : undefined),
        resolveInstanceName: (id) => (id === u9 ? "src-box" : undefined),
        shareUrl,
        storageDir: cleanupDir,
    });
    await cleanupSvc.initialize();
    assert.deepEqual([cleanupSvc.getTransfer("xfer-old").status, closes], ["interrupted", []]);
    await cleanupSvc.stop();
    cleanupSvcRegistry.dispose();
});
