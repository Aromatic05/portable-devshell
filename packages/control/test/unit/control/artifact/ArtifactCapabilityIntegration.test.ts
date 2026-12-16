import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { artifactExtensionDirectory } from "@portable-devshell/artifact-extension";
import {
    artifactErrorCodes,
    type WorkerArtifactApi,
} from "@portable-devshell/shared";

import { ArtifactService } from "../../../../src/artifact/Service.js";
import { CodeService } from "../../../../src/code/Service.js";
import { ExtensionArtifactCapabilityControl } from "../../../../src/extension/api/cap/artifact/index.js";
import { CliExtensionCommandService } from "../../../../src/extension/api/point/cli/command/Service.js";
import { CodeExtensionObjectService } from "../../../../src/extension/api/point/code/Service.js";
import { createExtensionRuntime } from "../../../../src/extension/index.js";
import { InstanceRegistry } from "../../../../src/instance/Registry.js";

function createInMemoryWorkerArtifact(payloadText: string): WorkerArtifactApi {
    const payloads = new Map<string, Uint8Array>();
    let seq = 0;
    return {
        async abortArtifactReceive() {},
        async beginArtifactReceive() {
            throw new Error("unused");
        },
        async closeArtifactPayload(payloadId) {
            payloads.delete(payloadId);
        },
        async commitDirectory() {
            throw new Error("unused");
        },
        async finishArtifactReceive() {
            throw new Error("unused");
        },
        async inspectDirectory() {
            return undefined;
        },
        async listDirectories() {
            return [];
        },
        async openArtifactPayload(input) {
            const payloadId = `payload-${++seq}`;
            const bytes = new TextEncoder().encode(payloadText);
            payloads.set(payloadId, bytes);
            return {
                descriptor: {
                    mediaType: "text/plain",
                    name:
                        "path" in input && input.path !== undefined
                            ? input.path
                            : "artifact.txt",
                    payloadBlake3: "deadbeef",
                    payloadBytes: bytes.byteLength,
                    type: "file",
                },
                expiresAtMs: input.expiresAtMs,
                payloadId,
            };
        },
        async readArtifactPayload({ maxBytes, offsetBytes, payloadId }) {
            const data = payloads.get(payloadId);
            if (data === undefined) {
                throw new Error(`Payload ${payloadId} is closed.`);
            }
            const slice = data.subarray(offsetBytes, offsetBytes + maxBytes);
            const nextOffsetBytes = offsetBytes + slice.byteLength;
            return {
                bytes: slice,
                eof: nextOffsetBytes >= data.byteLength,
                nextOffsetBytes,
                offsetBytes,
                payloadId,
                returnedBytes: slice.byteLength,
                totalBytes: data.byteLength,
            };
        },
        async retainText() {
            throw new Error("unused");
        },
        async writeArtifactReceive() {
            throw new Error("unused");
        },
    };
}

test("Artifact capability end-to-end: stateless same-entry isolation, disabled maintenance Facet, and instance rename/recreate", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-artifact-cap-e2e-"));
    const uuidA = "11111111-1111-4111-8111-111111111111";
    const uuidB = "22222222-2222-4222-8222-222222222222";
    const uuidARecreated = "33333333-3333-4333-8333-333333333333";

    interface LiveBox {
        disabledExtensions: string[];
        id: string;
        name: string;
        remoteAcl: string[];
        worker: WorkerArtifactApi;
    }

    const boxes = new Map<string, LiveBox>([
        [
            "box-a",
            {
                disabledExtensions: [],
                id: uuidA,
                name: "box-a",
                remoteAcl: ["box-b"],
                worker: createInMemoryWorkerArtifact("hello-from-a"),
            },
        ],
        [
            "box-b",
            {
                disabledExtensions: [],
                id: uuidB,
                name: "box-b",
                remoteAcl: ["box-a"],
                worker: createInMemoryWorkerArtifact("hello-from-b"),
            },
        ],
    ]);

    const artifactService = new ArtifactService({
        resolveEndpoint: (name) => boxes.get(name)?.worker,
        resolveInstanceId: (name) => boxes.get(name)?.id,
        resolveInstanceName: (id) =>
            [...boxes.values()].find((b) => b.id === id)?.name,
        shareUrl: (token) => `http://127.0.0.1:9999/shares/${token}`,
        storageDir: join(home, "artifacts"),
    });
    await artifactService.initialize();

    const instances = new InstanceRegistry([]);
    const extensions = createExtensionRuntime({
        artifactFactory: ({ allowed, extensionId }) =>
            new ExtensionArtifactCapabilityControl({
                allowed,
                extensionId,
                service: artifactService,
            }),
        instanceRuntime: () => {
            throw new Error("unused");
        },
        instances,
        pathOptions: { homeDirectory: home },
        readToolCalls: async () => [],
        resolveInstancePolicy: (name) => {
            const box = boxes.get(name);
            if (box === undefined) return undefined;
            return {
                controlInstances: [],
                disabledExtensions: box.disabledExtensions,
                instanceId: box.id,
                remoteAcl: box.remoteAcl,
            };
        },
    });

    t.after(async () => {
        await extensions.stop().catch(() => undefined);
        await artifactService.stop().catch(() => undefined);
        await rm(home, { force: true, recursive: true }).catch(() => undefined);
    });

    await extensions.start();
    await extensions.installBuiltin("artifact", artifactExtensionDirectory());

    const isExtensionEnabled = (instance: string, extensionId: string) =>
        boxes.get(instance)?.disabledExtensions.includes(extensionId) !== true;

    const codeProvider = new CodeExtensionObjectService(extensions, undefined, {
        isExtensionEnabled,
        resolveInstanceId: (name) => boxes.get(name)?.id,
    });
    const code = new CodeService({
        providers: [codeProvider],
    });
    const nativeCli = new CliExtensionCommandService(extensions, {
        isExtensionEnabled,
        resolveInstanceId: (name) => boxes.get(name)?.id,
        surface: "native",
    });

    // 1. Stateless Scenario C: two independent stateless calls on box-a share management;
    //    box-b stateless call cannot see or revoke box-a's share even with remoteAcl=["box-a"].
    const statelessA1 = await code.eval(
        {
            source: `return await devshell.artifact.share({ path: "./a.txt", workspace: "/repo/a" });`,
        },
        {
            principal: {
                audience: "model",
                instance: "box-a",
                localOwner: false,
                requestId: "stateless-a-1",
                workspace: "/repo/a",
            },
        },
    );
    const shareA = statelessA1.value as {
        createdByContextId?: string;
        ownerInstanceId?: string;
        shareId: string;
    };
    assert.equal(shareA.ownerInstanceId, uuidA);
    assert.equal(shareA.createdByContextId, `stateless-${uuidA}`);

    const statelessA2List = await code.eval(
        { source: `return await devshell.artifact.shares();` },
        {
            principal: {
                audience: "model",
                instance: "box-a",
                localOwner: false,
                requestId: "stateless-a-2",
                workspace: "/repo/a",
            },
        },
    );
    assert.deepEqual(
        (statelessA2List.value as Array<{ shareId: string }>).map(
            (s) => s.shareId,
        ),
        [shareA.shareId],
    );

    // Cross-entry stateless caller on box-b cannot see or revoke box-a's stateless share!
    const statelessBList = await code.eval(
        { source: `return await devshell.artifact.shares();` },
        {
            principal: {
                audience: "model",
                instance: "box-b",
                localOwner: false,
                requestId: "stateless-b-1",
                workspace: "/repo/b",
            },
        },
    );
    assert.deepEqual(statelessBList.value, []);
    await assert.rejects(
        code.eval(
            {
                source: `return await devshell.artifact.revoke({ shareId: ${JSON.stringify(shareA.shareId)} });`,
            },
            {
                principal: {
                    audience: "model",
                    instance: "box-b",
                    localOwner: false,
                    requestId: "stateless-b-2",
                    workspace: "/repo/b",
                },
            },
        ),
        /unavailable|not found/iu,
    );

    // Second stateless caller on box-a CAN revoke shareA
    const statelessA2Revoke = await code.eval(
        {
            source: `return await devshell.artifact.revoke({ shareId: ${JSON.stringify(shareA.shareId)} });`,
        },
        {
            principal: {
                audience: "model",
                instance: "box-a",
                localOwner: false,
                requestId: "stateless-a-3",
                workspace: "/repo/a",
            },
        },
    );
    assert.deepEqual(statelessA2Revoke.value, {
        revoked: true,
        shareId: shareA.shareId,
    });

    // 2. Scenario E: Create share in stateful ctx-1, destroy ctx-1, disable [extensions.artifact] on box-a:
    //    - Anonymous HTTP download still works!
    //    - Model discovery hides artifact & Model invoke fails!
    //    - Owner cannot create new share on disabled box-a!
    //    - Owner CAN list & revoke existing share on disabled box-a via Maintenance Facet without re-enabling!
    const ctxShareEval = await code.eval(
        {
            source: `return await devshell.artifact.share({ path: "./report.txt", workspace: "/repo/a" });`,
        },
        {
            principal: {
                audience: "model",
                ctxId: "ctx-ephemeral",
                instance: "box-a",
                localOwner: false,
                requestId: "ctx-share-1",
                workspace: "/repo/a",
            },
        },
    );
    const ctxShare = ctxShareEval.value as { shareId: string; url: string };
    const shareToken = ctxShare.url.split("/").pop()!;

    // Disable artifact on box-a (simulating ctx-ephemeral destroyed + [extensions.artifact] enabled = false)
    boxes.get("box-a")!.disabledExtensions = ["artifact"];

    // Anonymous HTTP download still works!
    const access = await artifactService.beginShareDownload(shareToken);
    const chunk = await artifactService.readSharePayload(access, 0, 1024);
    assert.equal(new TextDecoder().decode(chunk.bytes), "hello-from-a");
    await artifactService.finishShareDownload(shareToken, true);

    // Model discovery hides artifact on box-a
    const modelDescribed = code.describe(
        {},
        {
            audience: "model",
            ctxId: "ctx-other",
            instance: "box-a",
            localOwner: false,
            requestId: "model-desc",
            workspace: "/repo/a",
        },
    );
    assert.equal(modelDescribed.namespaces.includes("artifact"), false);

    // Owner cannot create a new share on disabled box-a (Code Mode & Native CLI)
    await assert.rejects(
        code.eval(
            {
                source: `return await devshell.artifact.share({ path: "./new.txt", workspace: "/repo/a" });`,
            },
            {
                principal: {
                    audience: "native",
                    instance: "box-a",
                    localOwner: true,
                    requestId: "owner-share-disabled",
                    workingDirectory: "/repo/a",
                },
            },
        ),
        /Unknown method: devshell\.artifact\.share/u,
    );
    await assert.rejects(
        nativeCli.command(
            "artifact",
            ["-i", "box-a", "share", "path:./new.txt", "--workspace", "/repo/a"],
            {
                availableInstances: ["box-a", "box-b"],
                defaultInstance: "box-a",
                localOwner: true,
                requestId: "cli-disabled-share",
                signal: new AbortController().signal,
            },
        ),
        /only maintenance commands are available/u,
    );

    // Owner CAN inspect & revoke via disabled Maintenance Facet (Native CLI & Code Mode)!
    const ownerCliShares = await nativeCli.command(
        "artifact",
        ["-i", "box-a", "shares"],
        {
            availableInstances: ["box-a", "box-b"],
            defaultInstance: "box-a",
            localOwner: true,
            requestId: "cli-maint-shares",
            signal: new AbortController().signal,
        },
    );
    assert.equal(ownerCliShares.kind, "json");
    assert.ok(
        (ownerCliShares.value as Array<{ shareId: string }>).some(
            (s) => s.shareId === ctxShare.shareId,
        ),
    );

    const ownerCliRevoke = await nativeCli.command(
        "artifact",
        ["-i", "box-a", "revoke", ctxShare.shareId],
        {
            availableInstances: ["box-a", "box-b"],
            defaultInstance: "box-a",
            localOwner: true,
            requestId: "cli-maint-revoke",
            signal: new AbortController().signal,
        },
    );
    assert.deepEqual(
        ownerCliRevoke.kind === "json" ? ownerCliRevoke.value : undefined,
        { revoked: true, shareId: ctxShare.shareId },
    );

    // Download after Owner revoke is now rejected with artifact.shareRevoked
    await assert.rejects(
        artifactService.beginShareDownload(shareToken),
        (err: unknown) =>
            (err as { code?: string })?.code === artifactErrorCodes.shareRevoked,
    );

    // 3. Scenario F: Instance rename retains share identity; delete + same-name recreate isolates old shares
    boxes.get("box-a")!.disabledExtensions = [];
    const renameShareEval = await code.eval(
        {
            source: `return await devshell.artifact.share({ path: "./keep.txt", workspace: "/repo/a" });`,
        },
        {
            principal: {
                audience: "model",
                ctxId: "ctx-rename",
                instance: "box-a",
                localOwner: false,
                requestId: "rename-share",
                workspace: "/repo/a",
            },
        },
    );
    const renameShare = renameShareEval.value as { shareId: string; url: string };
    const renameToken = renameShare.url.split("/").pop()!;

    // Rename box-a -> box-renamed (same UUID uuidA!)
    const boxA = boxes.get("box-a")!;
    boxes.delete("box-a");
    boxA.name = "box-renamed";
    boxes.set("box-renamed", boxA);

    const afterRename = artifactService
        .listShares()
        .find((s) => s.shareId === renameShare.shareId)!;
    assert.equal(afterRename.source.instance, "box-renamed");
    assert.equal(afterRename.ownerInstanceId, uuidA);
    const renameAccess = await artifactService.beginShareDownload(renameToken);
    const renameChunk = await artifactService.readSharePayload(
        renameAccess,
        0,
        1024,
    );
    assert.equal(new TextDecoder().decode(renameChunk.bytes), "hello-from-a");
    await artifactService.finishShareDownload(renameToken, true);

    // Delete box-renamed (uuidA) and recreate box-renamed with NEW uuidARecreated
    await artifactService.retireInstance("box-renamed", uuidA);
    boxes.set("box-renamed", {
        disabledExtensions: [],
        id: uuidARecreated,
        name: "box-renamed",
        remoteAcl: [],
        worker: createInMemoryWorkerArtifact("brand-new-box"),
    });

    // Old share is revoked and NOT visible to recreated box-renamed (new UUID!)
    const recreatedModelShares = await code.eval(
        { source: `return await devshell.artifact.shares();` },
        {
            principal: {
                audience: "model",
                ctxId: "ctx-rename",
                instance: "box-renamed",
                localOwner: false,
                requestId: "recreated-list",
                workspace: "/repo/a",
            },
        },
    );
    assert.deepEqual(recreatedModelShares.value, []);

    // Owner per-instance view on recreated box-renamed (u2) also excludes retired u1 shares,
    // while Owner root --all aggregation still includes historical records!
    const recreatedOwnerPerInstance = await nativeCli.command(
        "artifact",
        ["-i", "box-renamed", "shares"],
        {
            availableInstances: ["box-renamed", "box-b"],
            defaultInstance: "box-renamed",
            localOwner: true,
            requestId: "owner-recreated-scoped",
            signal: new AbortController().signal,
        },
    );
    assert.deepEqual(recreatedOwnerPerInstance, { kind: "json", value: [] });
    const ownerAllShares = await nativeCli.command(
        "artifact",
        ["shares", "--all"],
        {
            availableInstances: ["box-renamed", "box-b"],
            localOwner: true,
            requestId: "owner-recreated-all",
            signal: new AbortController().signal,
        },
    );
    assert.equal(ownerAllShares.kind, "json");
    assert.ok(
        (ownerAllShares.value as Array<{ shareId: string }>).some(
            (s) => s.shareId === renameShare.shareId,
        ),
    );
});

test("Artifact lifecycle regressions: share creation vs retire race, queued transfer target rename, and persistent legacy UUID migration", async (t) => {
    const home = await mkdtemp(join(tmpdir(), "devshell-artifact-lifecycle-"));
    t.after(async () => {
        await rm(home, { force: true, recursive: true }).catch(() => undefined);
    });

    // 1. Share creation vs retireInstance race (paused openArtifactPayload)
    let releaseOpen!: () => void;
    const openPaused = new Promise<void>((resolve) => {
        releaseOpen = resolve;
    });
    const closedPayloads: string[] = [];
    const raceWorker: WorkerArtifactApi = {
        ...createInMemoryWorkerArtifact("race-data"),
        async closeArtifactPayload(payloadId) {
            closedPayloads.push(payloadId);
        },
        async openArtifactPayload(input) {
            await openPaused;
            return {
                descriptor: {
                    mediaType: "text/plain",
                    name: "race.txt",
                    payloadBlake3: "cafe",
                    payloadBytes: 9,
                    type: "file",
                },
                expiresAtMs: input.expiresAtMs,
                payloadId: "payload-race",
            };
        },
    };
    let currentBoxAId = "11111111-1111-4111-8111-111111111111";
    const raceService = new ArtifactService({
        resolveEndpoint: (name) => (name === "box-a" ? raceWorker : undefined),
        resolveInstanceId: (name) => (name === "box-a" ? currentBoxAId : undefined),
        resolveInstanceName: (id) => (id === currentBoxAId ? "box-a" : undefined),
        shareUrl: (token) => `http://127.0.0.1:9999/shares/${token}`,
        storageDir: join(home, "race"),
    });
    await raceService.initialize();
    const pendingCreate = raceService.createShare(
        { path: "./race.txt", workspace: "/ws" },
        "box-a",
    );
    await new Promise((r) => setTimeout(r, 10));
    await raceService.retireInstance("box-a", currentBoxAId);
    currentBoxAId = "22222222-2222-4222-8222-222222222222";
    releaseOpen();
    await assert.rejects(pendingCreate, /retired/iu);
    assert.deepEqual(closedPayloads, ["payload-race"]);
    assert.deepEqual(raceService.listShares(), []);
    await raceService.stop();

    // 2. Queued transfer target rename resolves live target by UUID during execution
    let runScheduled: (() => void) | undefined;
    const receivedChunks: Uint8Array[] = [];
    const targetWorker: WorkerArtifactApi = {
        ...createInMemoryWorkerArtifact("unused"),
        async beginArtifactReceive() {
            return { nextOffsetBytes: 0, receiveId: "rcv-1" };
        },
        async writeArtifactReceive({ bytes, offsetBytes, receiveId }) {
            receivedChunks.push(bytes);
            return {
                nextOffsetBytes: offsetBytes + bytes.byteLength,
                receivedBytes: bytes.byteLength,
                receiveId,
            };
        },
        async finishArtifactReceive(receiveId) {
            return {
                blake3: "deadbeef",
                bytes: receivedChunks.reduce((sum, c) => sum + c.byteLength, 0),
                receiveId,
                targetPath: "/ws/out.txt",
            };
        },
    };
    const sourceWorker = createInMemoryWorkerArtifact("payload-bytes");
    let targetName = "box-b";
    const targetUuid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const sourceUuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const xferService = new ArtifactService({
        resolveEndpoint: (name) =>
            name === "box-a"
                ? sourceWorker
                : name === targetName
                  ? targetWorker
                  : undefined,
        resolveInstanceId: (name) =>
            name === "box-a"
                ? sourceUuid
                : name === targetName
                  ? targetUuid
                  : undefined,
        resolveInstanceName: (id) =>
            id === sourceUuid
                ? "box-a"
                : id === targetUuid
                  ? targetName
                  : undefined,
        schedule: (task) => {
            runScheduled = task;
        },
        shareUrl: (token) => `http://127.0.0.1:9999/shares/${token}`,
        storageDir: join(home, "xfer"),
    });
    await xferService.initialize();
    const started = await xferService.startTransfer(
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
    // Rename box-b -> box-c while transfer is still queued!
    targetName = "box-c";
    assert.equal(
        xferService.getTransfer(started.transfer.transferId).target.instance,
        "box-c",
    );
    runScheduled!();
    const completed = await xferService.waitForTransfer(
        started.transfer.transferId,
    );
    assert.equal(completed.status, "completed");
    assert.equal(completed.target.instance, "box-c");
    await xferService.stop();

    // 3. Legacy share without UUID migrates and persists once, never drifting on subsequent restart
    const legacyDir = join(home, "legacy");
    const firstBoot = new ArtifactService({
        resolveEndpoint: () => sourceWorker,
        resolveInstanceId: () => "11111111-1111-4111-8111-111111111111",
        shareUrl: (token) => `http://127.0.0.1:9999/shares/${token}`,
        storageDir: legacyDir,
    });
    await firstBoot.initialize();
    await firstBoot.stop();
    const legacySharePath = join(legacyDir, "shares", "legacy-s1.json");
    await writeFile(
        legacySharePath,
        JSON.stringify({
            authorityInstance: "box-a",
            payloadClosed: false,
            payloadId: "p-legacy",
            result: {
                blake3: "b3",
                bytes: 5,
                downloadCount: 0,
                downloadName: "a.txt",
                expiresAtMs: Date.now() + 60_000,
                mediaType: "text/plain",
                shareId: "legacy-s1",
                source: { instance: "box-a", path: "./a.txt", workspace: "/ws" },
                state: "active",
                url: "http://127.0.0.1:9999/shares/tok",
            },
            sourceInstance: "box-a",
            token: "tok",
            version: 1,
        }),
        "utf8",
    );
    const boot1 = new ArtifactService({
        resolveEndpoint: () => sourceWorker,
        resolveInstanceId: (name) =>
            name === "box-a"
                ? "11111111-1111-4111-8111-111111111111"
                : undefined,
        shareUrl: (token) => `http://127.0.0.1:9999/shares/${token}`,
        storageDir: legacyDir,
    });
    await boot1.initialize();
    assert.equal(
        boot1.listShares()[0]?.ownerInstanceId,
        "11111111-1111-4111-8111-111111111111",
    );
    await boot1.stop();
    const persistedJson = JSON.parse(await readFile(legacySharePath, "utf8")) as {
        ownerInstanceId?: string;
    };
    assert.equal(
        persistedJson.ownerInstanceId,
        "11111111-1111-4111-8111-111111111111",
    );

    // Second restart with a DIFFERENT UUID for "box-a" must preserve the persisted first UUID!
    const boot2 = new ArtifactService({
        resolveEndpoint: () => sourceWorker,
        resolveInstanceId: (name) =>
            name === "box-a"
                ? "99999999-9999-4999-8999-999999999999"
                : undefined,
        shareUrl: (token) => `http://127.0.0.1:9999/shares/${token}`,
        storageDir: legacyDir,
    });
    await boot2.initialize();
    assert.equal(
        boot2.listShares()[0]?.ownerInstanceId,
        "11111111-1111-4111-8111-111111111111",
    );
    await boot2.stop();

    // 4. Unbound legacy share never re-binds to a newly created instance with the same name
    const unboundDir = join(home, "legacy-unbound");
    const initUnbound = new ArtifactService({
        resolveEndpoint: () => sourceWorker,
        resolveInstanceId: () => undefined,
        shareUrl: (token) => `http://127.0.0.1:9999/shares/${token}`,
        storageDir: unboundDir,
    });
    await initUnbound.initialize();
    await initUnbound.stop();
    await writeFile(
        join(unboundDir, "shares", "unbound-s1.json"),
        JSON.stringify({
            authorityInstance: "ghost-box",
            payloadClosed: false,
            payloadId: "p-ghost",
            result: {
                blake3: "b3",
                bytes: 5,
                downloadCount: 0,
                downloadName: "g.txt",
                expiresAtMs: Date.now() + 60_000,
                mediaType: "text/plain",
                shareId: "unbound-s1",
                source: { instance: "ghost-box", path: "./g.txt", workspace: "/ws" },
                state: "active",
                url: "http://127.0.0.1:9999/shares/tok-ghost",
            },
            sourceInstance: "ghost-box",
            token: "tok-ghost",
            version: 1,
        }),
        "utf8",
    );
    const migrateUnbound = new ArtifactService({
        resolveEndpoint: () => sourceWorker,
        resolveInstanceId: () => undefined,
        shareUrl: (token) => `http://127.0.0.1:9999/shares/${token}`,
        storageDir: unboundDir,
    });
    await migrateUnbound.initialize();
    await migrateUnbound.stop();

    const ghostEndpointCalls: string[] = [];
    const recreatedGhostWorker: WorkerArtifactApi = {
        ...createInMemoryWorkerArtifact("new-ghost"),
        async closeArtifactPayload(id) {
            ghostEndpointCalls.push(`close:${id}`);
        },
        async readArtifactPayload({ payloadId }) {
            ghostEndpointCalls.push(`read:${payloadId}`);
            throw new Error("should not be called");
        },
    };
    const afterRecreateUnbound = new ArtifactService({
        resolveEndpoint: (name) =>
            name === "ghost-box" ? recreatedGhostWorker : undefined,
        resolveInstanceId: (name) =>
            name === "ghost-box"
                ? "77777777-7777-4777-8777-777777777777"
                : undefined,
        resolveInstanceName: (id) =>
            id === "77777777-7777-4777-8777-777777777777"
                ? "ghost-box"
                : undefined,
        shareUrl: (token) => `http://127.0.0.1:9999/shares/${token}`,
        storageDir: unboundDir,
    });
    await afterRecreateUnbound.initialize();
    const ghostAccess = await afterRecreateUnbound.beginShareDownload("tok-ghost");
    await assert.rejects(
        afterRecreateUnbound.readSharePayload(ghostAccess, 0, 1024),
        /not found/iu,
    );
    await afterRecreateUnbound.finishShareDownload("tok-ghost", false);
    await afterRecreateUnbound.revokeShare("unbound-s1");
    assert.deepEqual(ghostEndpointCalls, []);
    await afterRecreateUnbound.stop();

    // 5. Interrupted transfer recovery cleanup NEVER calls closeArtifactPayload on recreated same-name instance
    const cleanupDir = join(home, "transfer-cleanup-recreated");
    const initCleanup = new ArtifactService({
        resolveEndpoint: () => undefined,
        resolveInstanceId: () => undefined,
        shareUrl: (token) => `http://127.0.0.1:9999/shares/${token}`,
        storageDir: cleanupDir,
    });
    await initCleanup.initialize();
    await initCleanup.stop();
    await writeFile(
        join(cleanupDir, "transfers", "xfer-old.json"),
        JSON.stringify({
            cancelRequested: false,
            defaultInstance: "src-box",
            ownerInstanceId: "11111111-1111-4111-8111-111111111111",
            payloadId: "old-payload",
            record: {
                createdAt: "2026-01-01T00:00:00.000Z",
                ownerInstanceId: "11111111-1111-4111-8111-111111111111",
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
        }),
        "utf8",
    );
    const recreatedSrcCloses: string[] = [];
    const recreatedSrcWorker: WorkerArtifactApi = {
        ...createInMemoryWorkerArtifact("new-src"),
        async closeArtifactPayload(payloadId) {
            recreatedSrcCloses.push(payloadId);
        },
    };
    const cleanupService = new ArtifactService({
        resolveEndpoint: (name) =>
            name === "src-box" ? recreatedSrcWorker : undefined,
        resolveInstanceId: (name) =>
            name === "src-box"
                ? "99999999-9999-4999-8999-999999999999"
                : undefined,
        resolveInstanceName: (id) =>
            id === "99999999-9999-4999-8999-999999999999"
                ? "src-box"
                : undefined,
        shareUrl: (token) => `http://127.0.0.1:9999/shares/${token}`,
        storageDir: cleanupDir,
    });
    await cleanupService.initialize();
    assert.equal(cleanupService.getTransfer("xfer-old").status, "interrupted");
    assert.deepEqual(recreatedSrcCloses, []);
    await cleanupService.stop();
});
