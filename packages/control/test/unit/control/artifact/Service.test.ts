import assert from "node:assert/strict";
import { readFile, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createArtifactTransport, createObjectClient, Endpoint, Rpc } from "@portable-devshell/shared";
import type {
    ArtifactPayloadDescriptor,
    ArtifactTransferRecord,
    JsonValue,
    MessageStream,
    WorkerArtifactApi,
} from "@portable-devshell/shared";
import { ArtifactImageStore } from "../../../../src/artifact/Image.ts";
import { createArtifactControlObject } from "../../../../src/artifact/Public.ts";
import { ArtifactService } from "../../../../src/artifact/Service.ts";
import { ArtifactRecordStore } from "../../../../src/artifact/RecordStore.ts";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";
import { ObjectRegistry } from "../../../../src/object/Public.ts";

const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
);
const shareUrl = (tok: string) => `https://example.test/artifacts/share/${tok}`;
const tokenOf = (share: { url: string }) => new URL(share.url).pathname.split("/").at(-1)!;
const xferReq = (overrides: Record<string, unknown> = {}) => ({
    operation: "start" as const,
    sourcePath: "./payload.bin",
    sourceWorkspace: "/source",
    targetInstance: "target-b",
    targetPath: "/target/payload.bin",
    targetWorkspace: "/target",
    ...overrides,
});
const deferred = () => {
    let resolve!: () => void;
    return {
        promise: new Promise<void>((r) => {
            resolve = r;
        }),
        resolve,
    };
};

async function waitWithAbort(
    promise: Promise<void>,
    signal: AbortSignal | undefined,
    onAbort: () => void,
): Promise<void> {
    if (!signal) {
        await promise;
        return;
    }
    if (signal.aborted) {
        onAbort();
        throw new Error(String(signal.reason ?? "aborted"));
    }
    await new Promise<void>((resolve, reject) => {
        const abort = () => {
            onAbort();
            reject(new Error(String(signal.reason ?? "aborted")));
        };
        signal.addEventListener("abort", abort, { once: true });
        void promise.then(() => {
            signal.removeEventListener("abort", abort);
            resolve();
        }, reject);
    });
}

interface EndpointOpts {
    badChunkOffset?: boolean;
    badFinishHash?: boolean;
    badReceiveOffset?: boolean;
    blockAfterWrite?: boolean;
    finishGate?: ReturnType<typeof deferred>;
    openGate?: ReturnType<typeof deferred>;
    seededPrefix?: string;
}

class MemoryEndpoint implements WorkerArtifactApi {
    readonly closedPayloads: string[] = [];
    readonly abortedReceives: string[] = [];
    readonly received = new Map<string, Buffer>();
    readonly payloadClosed = deferred();
    readonly openStarted = deferred();
    readonly openAborted = deferred();
    readonly finishStarted = deferred();
    readonly finishAborted = deferred();
    readonly writeStarted = deferred();
    readonly writeAborted = deferred();
    readPayloadCalls = 0;
    writeReceiveCalls = 0;
    readonly #bytes: Buffer;
    readonly #opts: EndpointOpts;
    #nextReceive = 1;

    constructor(bytes: Buffer, opts: EndpointOpts = {}) {
        this.#bytes = bytes;
        this.#opts = opts;
    }
    async commitDirectory(): Promise<never> {
        throw new Error("unused");
    }
    async inspectDirectory(): Promise<never> {
        throw new Error("unused");
    }
    async listDirectories(): Promise<never> {
        throw new Error("unused");
    }
    async retainText(): Promise<{ path: string; sourceBytes: number; expiresAtMs: number }> {
        throw new Error("unused");
    }

    async openArtifactPayload(
        _input?: unknown,
        signal?: AbortSignal,
    ): Promise<{ descriptor: ArtifactPayloadDescriptor; expiresAtMs: number; payloadId: string }> {
        this.openStarted.resolve();
        if (this.#opts.openGate)
            await waitWithAbort(this.#opts.openGate.promise, signal, () =>
                this.openAborted.resolve(),
            );
        return {
            descriptor: {
                mediaType: "application/octet-stream",
                name: "payload.bin",
                payloadBlake3: "a".repeat(64),
                payloadBytes: this.#bytes.length,
                type: "file",
            },
            expiresAtMs: Date.now() + 60_000,
            payloadId: "payload-1",
        };
    }
    async readArtifactPayload(input: { maxBytes: number; offsetBytes: number; payloadId: string }) {
        this.readPayloadCalls += 1;
        const chunk = this.#bytes.subarray(input.offsetBytes, input.offsetBytes + input.maxBytes);
        const nextOffsetBytes = input.offsetBytes + chunk.length;
        return {
            bytes: chunk,
            eof: nextOffsetBytes >= this.#bytes.length,
            ...(nextOffsetBytes >= this.#bytes.length ? {} : { nextOffsetBytes }),
            offsetBytes: input.offsetBytes + (this.#opts.badChunkOffset ? 1 : 0),
            payloadId: input.payloadId,
            returnedBytes: chunk.length,
            totalBytes: this.#bytes.length,
        };
    }
    async closeArtifactPayload(payloadId: string) {
        this.closedPayloads.push(payloadId);
        this.payloadClosed.resolve();
    }
    async beginArtifactReceive() {
        const receiveId = `receive-${this.#nextReceive++}`,
            prefix = this.#opts.seededPrefix
                ? Buffer.from(this.#opts.seededPrefix)
                : Buffer.alloc(0);
        this.received.set(receiveId, prefix);
        return { nextOffsetBytes: prefix.length, receiveId };
    }
    async writeArtifactReceive(
        input: { bytes: Uint8Array; offsetBytes: number; receiveId: string },
        signal?: AbortSignal,
    ) {
        this.writeReceiveCalls += 1;
        const current = this.received.get(input.receiveId) ?? Buffer.alloc(0);
        assert.equal(input.offsetBytes, current.length);
        const next = Buffer.concat([current, Buffer.from(input.bytes)]);
        this.received.set(input.receiveId, next);
        if (this.#opts.blockAfterWrite) {
            this.writeStarted.resolve();
            await waitWithAbort(new Promise<void>(() => undefined), signal, () =>
                this.writeAborted.resolve(),
            );
        }
        return {
            nextOffsetBytes: next.length + (this.#opts.badReceiveOffset ? 1 : 0),
            receivedBytes: next.length,
            receiveId: input.receiveId,
        };
    }
    async finishArtifactReceive(
        receiveId: string,
        options?: { operationLeaseId?: string; signal?: AbortSignal },
    ) {
        this.finishStarted.resolve();
        if (this.#opts.finishGate)
            await waitWithAbort(this.#opts.finishGate.promise, options?.signal, () =>
                this.finishAborted.resolve(),
            );
        return {
            blake3: (this.#opts.badFinishHash ? "b" : "a").repeat(64),
            bytes: this.received.get(receiveId)?.length ?? 0,
            receiveId,
            targetPath: "/target/payload.bin",
        };
    }
    async abortArtifactReceive(receiveId: string) {
        this.abortedReceives.push(receiveId);
    }
}

class DirectTargetEndpoint extends MemoryEndpoint {
    readonly closedReceivers: string[] = [];
    failDirectOpen = false;
    async openArtifactDirectReceive(input: { expiresAtMs: number; receiveId: string }) {
        if (this.failDirectOpen) throw new Error("method not found");
        return {
            expiresAtMs: input.expiresAtMs,
            nextOffsetBytes: this.received.get(input.receiveId)?.length ?? 0,
            receiverId: `receiver-${input.receiveId}`,
            urls: [`memory://${input.receiveId}`],
        };
    }
    async closeArtifactDirectReceive(id: string) {
        this.closedReceivers.push(id);
    }
    writeDirect(url: string, offsetBytes: number, bytes: Buffer): number {
        const id = url.slice("memory://".length),
            cur = this.received.get(id) ?? Buffer.alloc(0);
        assert.equal(offsetBytes, cur.length);
        const next = Buffer.concat([cur, bytes]);
        this.received.set(id, next);
        return next.length;
    }
}

class DirectSourceEndpoint extends MemoryEndpoint {
    directPushCalls = 0;
    failDirect = false;
    readonly #directBytes: Buffer;
    readonly #target: DirectTargetEndpoint;
    constructor(bytes: Buffer, target: DirectTargetEndpoint) {
        super(bytes);
        this.#directBytes = bytes;
        this.#target = target;
    }
    async pushArtifactPayloadDirect(input: {
        maxBytes: number;
        offsetBytes: number;
        payloadId: string;
        urls: string[];
    }) {
        this.directPushCalls += 1;
        if (this.failDirect) throw new Error("direct path unavailable");
        const chunk = this.#directBytes.subarray(
            input.offsetBytes,
            input.offsetBytes + input.maxBytes,
        );
        return {
            nextOffsetBytes: this.#target.writeDirect(input.urls[0]!, input.offsetBytes, chunk),
            pushedBytes: chunk.length,
        };
    }
}

async function setupSvc(
    t: TestContext,
    prefix: string,
    endpoints:
        | Record<string, WorkerArtifactApi>
        | ((name: string, auth?: string) => WorkerArtifactApi | undefined),
    opts: Omit<
        Partial<ConstructorParameters<typeof ArtifactService>[0]>,
        "objectRegistry" | "resolveEndpoint" | "shareUrl" | "storageDir"
    > = {},
) {
    const storageDir = await createTestTempDirectory(prefix);
    const resolveEndpoint =
        typeof endpoints === "function" ? endpoints : (n: string) => endpoints[n];
    const database = join(storageDir, "control.sqlite3");
    const svcOpts = { resolveEndpoint, shareUrl, storageDir, ...opts };
    let objectRegistry = new ObjectRegistry(database);
    let service = new ArtifactService({ ...svcOpts, objectRegistry });
    t.after(async () => {
        await service.stop();
        objectRegistry.dispose();
        await rm(storageDir, { force: true, recursive: true });
    });
    await service.initialize();
    const restart = async () => {
        await service.stop();
        objectRegistry.dispose();
        objectRegistry = new ObjectRegistry(database);
        service = new ArtifactService({ ...svcOpts, objectRegistry, schedule: undefined });
        await service.initialize();
        return service;
    };
    return { service, storageDir, objectRegistry, restart };
}

async function waitForStatus(
    service: ArtifactService,
    transferId: string,
    status: ArtifactTransferRecord["status"],
): Promise<ArtifactTransferRecord> {
    for (let i = 0; i < 100; i += 1) {
        const rec = service.getTransfer(transferId);
        if (rec.status === status) return rec;
        await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`Transfer ${transferId} did not reach ${status}.`);
}

async function readArtifactEvents(
    service: ArtifactService,
    fromSeq: number,
): Promise<Array<{ type?: string }>> {
    const messages: Array<{ name?: string; payload?: JsonValue }> = [];
    const ctrl = new AbortController();
    await service.subscribe(
        {
            async send(m?: { name?: string; payload?: JsonValue }) {
                messages.push(m ?? {});
                ctrl.abort();
            },
            onClose: () => () => undefined,
            onCancel: () => () => undefined,
            async close() {},
        } as unknown as MessageStream,
        fromSeq,
        ctrl.signal,
    );
    const seed = messages.find((m) => m.name === "seed");
    const evs =
        typeof seed?.payload === "object" &&
        seed.payload &&
        !Array.isArray(seed.payload) &&
        Array.isArray(seed.payload.events)
            ? seed.payload.events
            : [];
    return evs.filter(
        (e): e is { type?: string } => typeof e === "object" && e !== null && !Array.isArray(e),
    );
}

test("owner artifact transport uses the extension methods and reveals only a requested live share", async (t) => {
    const { service } = await setupSvc(
        t,
        "artifact-owner",
        { "source-a": new MemoryEndpoint(png), "target-b": new MemoryEndpoint(Buffer.alloc(0)) },
        { schedule: () => {} },
    );
    const spec = createArtifactControlObject(service);
    const path = "/extensions/artifact";
    assert.equal(spec.objectId, path);
    assert.equal(spec.subscribePath, "/extensions/artifact/events");
    assert.deepEqual(
        spec.definition.methods.map((method) => method.name).sort(),
        [
            "cancelTransfer",
            "readImage",
            "revoke",
            "share",
            "shareUrl",
            "shares",
            "snapshot",
            "transfer",
            "transferStatus",
            "transfers",
            "viewImage",
        ],
    );
    assert.ok(spec.definition.methods.every((method) => method.visibility === "owner"));
    const endpoint = new Endpoint({ host: "owner" });
    endpoint.connect = async (host, port) => endpoint.bind(`client-${port}`).connect(host, port);
    const rpc = new Rpc(endpoint.bind("object", "@control"), {
        invoke: (raw, context) => {
            const request = raw as { path: string; method: string; input: JsonValue };
            assert.equal(request.path, path);
            return spec.handler(
                { definitionId: spec.definition.id, objectId: path, path },
                request.method,
                request.input,
                context,
            );
        },
    });
    t.after(() => {
        rpc.close();
        endpoint.close();
    });
    const transport = createArtifactTransport(endpoint);
    const objects = createObjectClient(endpoint);
    const share = await transport.createShare("source-a", { handle: "preview", maxDownloads: 1 });
    const { shareId, url } = share;
    assert.deepEqual(await objects.invoke(path, "shares"), [{ ...share, url: "[redacted]" }]);
    assert.deepEqual(await objects.invoke(path, "shareUrl", { shareId }), { shareId, url });
    assert.deepEqual((await transport.snapshot()).shares, [share]);
    await transport.revokeShare(shareId);
    await assert.rejects(objects.invoke(path, "shareUrl", { shareId }), {
        code: "artifact.shareNotFound",
    });

    const { transfer } = await transport.startTransfer("source-a", xferReq());
    assert.deepEqual(await objects.invoke(path, "transfers"), [transfer]);
    assert.deepEqual(await transport.getTransfer(transfer.transferId), transfer);
    assert.equal((await transport.cancelTransfer(transfer.transferId)).transfer.status, "cancelled");
});

test("artifact transfer queues immediately, completes asynchronously, and records event sequence", async (t) => {
    const gate = deferred(),
        source = new MemoryEndpoint(Buffer.from("abcdefgh"), { openGate: gate }),
        target = new MemoryEndpoint(Buffer.alloc(0));
    const { service } = await setupSvc(
        t,
        "artifact-service",
        { "source-a": source, "target-b": target },
        { chunkBytes: 3 },
    );
    const started = await service.startTransfer(xferReq(), "source-a");
    assert.equal(started.transfer.status, "queued");
    gate.resolve();
    const completed = await service.waitForTransfer(started.transfer.transferId);
    assert.deepEqual(
        [
            completed.status,
            completed.transferredBytes,
            target.received.get("receive-1"),
            source.closedPayloads,
        ],
        ["completed", 8, Buffer.from("abcdefgh"), ["payload-1"]],
    );
    const events = await readArtifactEvents(service, 1);
    assert.ok(events.some((e) => e.type === "artifact.transferCompleted"));
    assert.equal(service.snapshot().lastSeq, events.length);
});

test("artifact transfer rejects hash mismatch, bad chunk offset, and receiver offset jump while rolling back & closing lease", async (t) => {
    const cases: readonly {
        bytes: string;
        chunkBytes?: number;
        expectMultiWrite?: boolean;
        expectReceived?: string;
        name: string;
        srcOpts?: EndpointOpts;
        tgtOpts?: EndpointOpts;
    }[] = [
        { bytes: "verified bytes", name: "hash-mismatch", tgtOpts: { badFinishHash: true } },
        {
            bytes: "chunk data",
            chunkBytes: 3,
            name: "invalid-chunk-offset",
            srcOpts: { badChunkOffset: true },
        },
        {
            bytes: "offset-jump",
            chunkBytes: 4,
            expectReceived: "offs",
            name: "receiver-offset-jump",
            tgtOpts: { badReceiveOffset: true },
        },
        {
            bytes: "hash-mismatch-after-chunks",
            chunkBytes: 5,
            expectMultiWrite: true,
            expectReceived: "hash-mismatch-after-chunks",
            name: "hash-after-partial",
            tgtOpts: { badFinishHash: true },
        },
    ];
    for (const tc of cases) {
        const source = new MemoryEndpoint(Buffer.from(tc.bytes), tc.srcOpts),
            target = new MemoryEndpoint(Buffer.alloc(0), tc.tgtOpts);
        const { service } = await setupSvc(
            t,
            `artifact-${tc.name}`,
            { "source-a": source, "target-b": target },
            tc.chunkBytes ? { chunkBytes: tc.chunkBytes } : {},
        );
        const failed = await service.waitForTransfer(
            (await service.startTransfer(xferReq(), "source-a")).transfer.transferId,
        );
        assert.deepEqual(
            [failed.status, failed.failure?.code, target.abortedReceives, source.closedPayloads],
            ["failed", "artifact.payloadInvalid", ["receive-1"], ["payload-1"]],
            tc.name,
        );
        if (tc.expectReceived)
            assert.deepEqual(
                target.received.get("receive-1"),
                Buffer.from(tc.expectReceived),
                tc.name,
            );
        if (tc.expectMultiWrite) assert.ok(target.writeReceiveCalls > 1, tc.name);
    }
});

test("artifact transfer cancellation after partial write aborts receive, and resume honors persisted offset", async (t) => {
    const src1 = new MemoryEndpoint(Buffer.from("partial-payload")),
        tgt1 = new MemoryEndpoint(Buffer.alloc(0), { blockAfterWrite: true });
    const { service: s1 } = await setupSvc(
        t,
        "artifact-cancel-partial",
        { "source-a": src1, "target-b": tgt1 },
        { chunkBytes: 4 },
    );
    const started = await s1.startTransfer(xferReq(), "source-a");
    await tgt1.writeStarted.promise;
    assert.deepEqual(tgt1.received.get("receive-1"), Buffer.from("part"));
    await s1.cancelTransfer(started.transfer.transferId);
    const cancelled = await s1.waitForTransfer(started.transfer.transferId);
    assert.deepEqual(
        [
            cancelled.status,
            tgt1.abortedReceives,
            src1.closedPayloads,
            tgt1.received.get("receive-1"),
        ],
        ["cancelled", ["receive-1"], ["payload-1"], Buffer.from("part")],
    );

    const fullBytes = Buffer.from("already-complete"),
        src2 = new MemoryEndpoint(fullBytes),
        tgt2 = new MemoryEndpoint(Buffer.alloc(0), { seededPrefix: "already-" });
    const { service: s2 } = await setupSvc(
        t,
        "artifact-resume-offset",
        { "source-a": src2, "target-b": tgt2 },
        { chunkBytes: 3 },
    );
    const completed = await s2.waitForTransfer(
        (await s2.startTransfer(xferReq(), "source-a")).transfer.transferId,
    );
    assert.deepEqual(
        [completed.status, tgt2.received.get("receive-1"), src2.closedPayloads],
        ["completed", fullBytes, ["payload-1"]],
    );
});

test("artifact direct transfer vs relay default and automatic fallback on push or old-worker failure", async (t) => {
    const cases: readonly {
        bytes: string;
        chunkBytes: number;
        direct: boolean;
        failDirect?: boolean;
        failOpen?: boolean;
        name: string;
    }[] = [
        { bytes: "relay-by-default", chunkBytes: 4, direct: false, name: "default-relay" },
        { bytes: "direct-worker-payload", chunkBytes: 5, direct: true, name: "direct" },
        {
            bytes: "relay-fallback",
            chunkBytes: 4,
            direct: true,
            failDirect: true,
            name: "push-fallback",
        },
        {
            bytes: "old-worker-relay",
            chunkBytes: 4,
            direct: true,
            failOpen: true,
            name: "old-worker-fallback",
        },
    ];
    for (const tc of cases) {
        const buf = Buffer.from(tc.bytes),
            target = new DirectTargetEndpoint(Buffer.alloc(0)),
            source = new DirectSourceEndpoint(buf, target);
        if (tc.failDirect) source.failDirect = true;
        if (tc.failOpen) target.failDirectOpen = true;
        const { service } = await setupSvc(
            t,
            `artifact-${tc.name}`,
            { "source-a": source, "target-b": target },
            { chunkBytes: tc.chunkBytes, ...(tc.direct ? { directTransfer: true } : {}) },
        );
        const completed = await service.waitForTransfer(
            (await service.startTransfer(xferReq(), "source-a")).transfer.transferId,
        );
        assert.equal(completed.status, "completed", tc.name);
        if (!tc.direct) {
            assert.deepEqual(
                [target.received.get("receive-1"), source.directPushCalls, target.closedReceivers],
                [buf, 0, []],
                tc.name,
            );
            assert.ok(source.readPayloadCalls > 0 && target.writeReceiveCalls > 0, tc.name);
        } else if (!tc.failDirect && !tc.failOpen) {
            assert.deepEqual(
                [
                    target.received.get("receive-1"),
                    source.readPayloadCalls,
                    target.writeReceiveCalls,
                    target.closedReceivers,
                ],
                [buf, 0, 0, ["receiver-receive-1"]],
                tc.name,
            );
            assert.ok(source.directPushCalls > 0, tc.name);
        } else {
            assert.deepEqual(
                [target.abortedReceives, target.received.get("receive-2"), source.directPushCalls],
                [["receive-1"], buf, tc.failDirect ? 1 : 0],
                tc.name,
            );
            assert.ok(
                source.readPayloadCalls > 0 && (tc.failOpen || target.writeReceiveCalls > 0),
                tc.name,
            );
        }
    }
});

test("artifact image view, persist, validation, lease closure, and prune eviction", async (t) => {
    const validSrc = new MemoryEndpoint(png),
        unsupported = new MemoryEndpoint(Buffer.from("not an image")),
        oversized = new MemoryEndpoint(Buffer.alloc(10 * 1024 * 1024 + 1));
    const { service, storageDir } = await setupSvc(
        t,
        "artifact-image",
        { oversized, "source-a": validSrc, unsupported },
        { chunkBytes: 7 },
    );

    const image = await service.viewImage(
        { path: "./pixel.png", workspace: "/workspace" },
        "source-a",
    );
    assert.deepEqual(
        [image.bytes, image.content, image.encoding, image.mediaType, image.name, image.imageRef],
        [
            png.length,
            png.toString("base64"),
            "base64",
            "image/png",
            "payload.bin",
            `${image.blake3}.png`,
        ],
    );
    assert.match(image.blake3, /^[0-9a-f]{64}$/u);
    assert.deepEqual(image.source, {
        instance: "source-a",
        path: "./pixel.png",
        type: "file",
        workspace: "/workspace",
    });
    assert.deepEqual(await service.readImage(image.imageRef), {
        blake3: image.blake3,
        bytes: png.length,
        content: png.toString("base64"),
        encoding: "base64",
        imageRef: image.imageRef,
        mediaType: "image/png",
    });
    assert.deepEqual(
        await readFile(join(storageDir, "images", image.blake3.slice(0, 2), image.imageRef)),
        png,
    );
    assert.deepEqual(validSrc.closedPayloads, ["payload-1"]);

    await assert.rejects(
        service.viewImage({ path: "./plain.txt", workspace: "/workspace" }, "unsupported"),
        (e: unknown) => (e as { code?: string }).code === "artifact.imageUnsupported",
    );
    await assert.rejects(
        service.viewImage({ path: "./huge.png", workspace: "/workspace" }, "oversized"),
        (e: unknown) => (e as { code?: string }).code === "artifact.imageTooLarge",
    );
    assert.deepEqual(
        [unsupported.closedPayloads, oversized.closedPayloads],
        [["payload-1"], ["payload-1"]],
    );

    const pngHdr = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const stored = await service.persistImage(pngHdr, "image/png");
    assert.match(stored.imageRef, /^[0-9a-f]{64}\.png$/u);
    assert.deepEqual(
        [
            (await service.readImage(stored.imageRef)).content,
            (await service.readImage(stored.imageRef)).blake3,
        ],
        [pngHdr.toString("base64"), stored.blake3],
    );
    await assert.rejects(
        () => service.persistImage(Buffer.from("not-an-image"), "image/png"),
        (e: unknown) => (e as { code?: string }).code === "artifact.imageUnsupported",
    );
    await assert.rejects(
        () => service.persistImage(pngHdr, "image/jpeg"),
        (e: unknown) => (e as { code?: string }).code === "artifact.imageUnsupported",
    );

    const pruneDir = await createTestTempDirectory("artifact-image-prune");
    t.after(() => rm(pruneDir, { force: true, recursive: true }));
    const b1 = Buffer.concat([png, Buffer.from("aaaa-first-image-payload")]),
        b2 = Buffer.concat([png, Buffer.from("bbbb-second-image-payload")]),
        b3 = Buffer.concat([png, Buffer.from("cccc-third-image-payload")]);
    const store = new ArtifactImageStore(pruneDir, {
        maxBytes: b2.length + b3.length,
        retentionMs: 60_000,
    });
    await store.initialize();
    const [p1, p2, p3] = [
        await store.persist(b1, "image/png"),
        await store.persist(b2, "image/png"),
        await store.persist(b3, "image/png"),
    ];
    const nowMs = Date.now(),
        fileFor = (ref: string) => join(pruneDir, "images", ref.slice(0, 2), ref);
    await utimes(fileFor(p1.imageRef), new Date(nowMs - 10_000), new Date(nowMs - 10_000));
    await utimes(fileFor(p2.imageRef), new Date(nowMs - 5_000), new Date(nowMs - 5_000));
    await utimes(fileFor(p3.imageRef), new Date(nowMs - 1_000), new Date(nowMs - 1_000));
    await store.prune(nowMs);
    await assert.rejects(store.read(p1.imageRef));
    assert.deepEqual(
        [(await store.read(p2.imageRef)).blake3, (await store.read(p3.imageRef)).blake3],
        [p2.blake3, p3.blake3],
    );
    await utimes(fileFor(p2.imageRef), new Date(nowMs - 120_000), new Date(nowMs - 120_000));
    await store.prune(nowMs);
    await assert.rejects(store.read(p2.imageRef));
    assert.equal((await store.read(p3.imageRef)).blake3, p3.blake3);
});

test("transfer restart recovery, in-flight commit drain on stop, stop retry, and cancel persist rollback", async (t) => {
    const scheduled: Array<() => void> = [],
        srcQ = new MemoryEndpoint(Buffer.from("queued")),
        tgt = new MemoryEndpoint(Buffer.alloc(0));
    const { service: first, restart: restartQueued } = await setupSvc(
        t,
        "artifact-recovery",
        { "source-a": srcQ, "target-b": tgt },
        { schedule: (fn) => scheduled.push(fn) },
    );
    const queued = await first.startTransfer(
        xferReq({ sourcePath: "./queued.bin", targetPath: "/target/queued.bin" }),
        "source-a",
    );
    assert.deepEqual([queued.transfer.status, scheduled.length], ["queued", 1]);
    const second = await restartQueued();
    assert.equal((await second.waitForTransfer(queued.transfer.transferId)).status, "completed");

    // Active transfer interrupted across restarts
    const gate = deferred(),
        blockedSrc = new MemoryEndpoint(Buffer.from("blocked"), { openGate: gate });
    const { service: active, restart: restartActive } = await setupSvc(t, "artifact-interrupted", {
        "source-a": blockedSrc,
        "target-b": tgt,
    });
    const actTr = await active.startTransfer(
        xferReq({ sourcePath: "./blocked.bin", targetPath: "/target/blocked.bin" }),
        "source-a",
    );
    await waitForStatus(active, actTr.transfer.transferId, "preparing");
    await blockedSrc.openStarted.promise;
    await active.stop();
    await blockedSrc.openAborted.promise;
    for (let i = 0; i < 2; i += 1) {
        const rel = await restartActive();
        assert.equal(rel.getTransfer(actTr.transfer.transferId).status, "interrupted");
    }
    assert.deepEqual(blockedSrc.closedPayloads, []);

    // Control stop waits for in-flight commit and preserves completed state
    const finishGate = deferred(),
        srcC = new MemoryEndpoint(Buffer.from("committed")),
        tgtC = new MemoryEndpoint(Buffer.alloc(0), { finishGate });
    const { service: sCommit, restart: restartCommit } = await setupSvc(t, "artifact-commit-stop", {
        "source-a": srcC,
        "target-b": tgtC,
    });
    const cTr = await sCommit.startTransfer(
        xferReq({ sourcePath: "./commit.bin", targetPath: "/target/commit.bin" }),
        "source-a",
    );
    await waitForStatus(sCommit, cTr.transfer.transferId, "committing");
    await tgtC.finishStarted.promise;
    let stopSettled = false;
    const stopping = sCommit.stop().then(() => {
        stopSettled = true;
    });
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(stopSettled, false);
    finishGate.resolve();
    await stopping;
    const relCommit = await restartCommit();
    assert.equal(relCommit.getTransfer(cTr.transfer.transferId).status, "completed");

    // Stop retries cleanup after persistence recovers
    const retryGate = deferred(),
        retrySrc = new MemoryEndpoint(Buffer.from("blocked"), { openGate: retryGate });
    const { service: sRetry, restart: restartRetry } = await setupSvc(t, "artifact-stop-retry", {
        "source-a": retrySrc,
        "target-b": tgt,
    });
    const rTr = await sRetry.startTransfer(xferReq(), "source-a");
    await waitForStatus(sRetry, rTr.transfer.transferId, "preparing");
    await retrySrc.openStarted.promise;
    const failRetryPersist = t.mock.method(
        ArtifactRecordStore.prototype,
        "persistTransfer",
        async () => {
            throw new Error("persist unavailable");
        },
    );
    await assert.rejects(sRetry.stop());
    await retrySrc.openAborted.promise;
    failRetryPersist.mock.restore();
    await sRetry.stop();
    const relRetry = await restartRetry();
    assert.equal(relRetry.getTransfer(rTr.transfer.transferId).status, "interrupted");

    // Cancel rolls back in-memory state when persistence fails
    const sched2: Array<() => void> = [];
    const { service: sCancel } = await setupSvc(
        t,
        "artifact-cancel-persist",
        { "source-a": srcQ, "target-b": tgt },
        { schedule: (fn) => sched2.push(fn) },
    );
    const c2 = await sCancel.startTransfer(xferReq(), "source-a");
    assert.equal(sched2.length, 1);
    const failCancelPersist = t.mock.method(
        ArtifactRecordStore.prototype,
        "persistTransfer",
        async () => {
            throw new Error("persist unavailable");
        },
    );
    try {
        await assert.rejects(sCancel.cancelTransfer(c2.transfer.transferId));
    } finally {
        failCancelPersist.mock.restore();
    }
    assert.equal(sCancel.getTransfer(c2.transfer.transferId).status, "queued");
});

test("artifact share lifecycle: lease close, maxDownloads persistence/reservation, expiry, quota rollback, concurrent persist, and shutdown drain", async (t) => {
    // Basic share + revoke closes lease
    const sBasic = new MemoryEndpoint(Buffer.from("share"));
    const { service: svc1 } = await setupSvc(t, "artifact-share", { "source-a": sBasic });
    const sh1 = await svc1.createShare(
        { path: "./share.bin", workspace: "/workspace" },
        "source-a",
    );
    assert.equal(sh1.state, "active");
    assert.match(sh1.url, /^https:\/\/example\.test\/artifacts\/share\//u);
    assert.equal((await svc1.revokeShare(sh1.shareId)).revoked, true);
    assert.deepEqual(
        [sBasic.closedPayloads, svc1.listShares()[0]?.state],
        [["payload-1"], "revoked"],
    );

    // Persists maxDownloads & downloadCount across restart
    const sCnt = new MemoryEndpoint(Buffer.from("share"));
    const { service: svc2, restart: restartCount } = await setupSvc(t, "artifact-share-cnt", {
        "source-a": sCnt,
    });
    const sh2 = await svc2.createShare(
        { maxDownloads: 2, path: "./share.bin", workspace: "/workspace" },
        "source-a",
    );
    const tok2 = tokenOf(sh2);
    await svc2.beginShareDownload(tok2);
    await svc2.finishShareDownload(tok2, true);
    assert.deepEqual(
        [svc2.listShares()[0]?.downloadCount, svc2.listShares()[0]?.maxDownloads],
        [1, 2],
    );
    await svc2.stop();
    const rel2 = await restartCount();
    assert.deepEqual(
        [
            rel2.listShares()[0]?.downloadCount,
            rel2.listShares()[0]?.maxDownloads,
            rel2.listShares()[0]?.state,
        ],
        [1, 2, "active"],
    );

    // Reserves maxDownloads slots & releases failed download; rolls back quota on persistence failure
    const sRes = new MemoryEndpoint(Buffer.from("share"));
    const { service: svc3 } = await setupSvc(t, "artifact-share-res", { "source-a": sRes });
    const sh3 = await svc3.createShare(
        { maxDownloads: 1, path: "./share.bin", workspace: "/workspace" },
        "source-a",
    );
    const tok3 = tokenOf(sh3);
    await svc3.beginShareDownload(tok3);
    await assert.rejects(
        svc3.beginShareDownload(tok3),
        (e: unknown) => (e as { code?: string })?.code === "artifact.shareExhausted",
    );
    const failQuotaPersist = t.mock.method(
        ArtifactRecordStore.prototype,
        "persistShare",
        async () => {
            throw new Error("persist unavailable");
        },
    );
    try {
        await assert.rejects(svc3.finishShareDownload(tok3, true));
    } finally {
        failQuotaPersist.mock.restore();
    }
    assert.deepEqual(
        [svc3.listShares()[0]?.downloadCount, svc3.listShares()[0]?.state],
        [0, "active"],
    );
    await svc3.beginShareDownload(tok3);
    await svc3.finishShareDownload(tok3, false);
    await svc3.beginShareDownload(tok3);
    await svc3.finishShareDownload(tok3, true);
    assert.deepEqual(
        [svc3.listShares()[0]?.state, svc3.listShares()[0]?.downloadCount],
        ["exhausted", 1],
    );

    // Expired share closed & unavailable after restart
    const sExp = new MemoryEndpoint(Buffer.from("expired"));
    const {
        service: svc4,
        objectRegistry: expRegistry,
        restart: restartExpired,
    } = await setupSvc(t, "artifact-share-exp", { "source-a": sExp });
    const sh4 = await svc4.createShare(
        { path: "./expired.bin", workspace: "/workspace" },
        "source-a",
    );
    await svc4.stop();
    const expStore = new ArtifactRecordStore(expRegistry);
    const rec = (await expStore.loadShares()).find((item) => item.result.shareId === sh4.shareId)!;
    rec.result.expiresAtMs = Date.now() - 1;
    await expStore.persistShare(rec);
    const rel4 = await restartExpired();
    assert.deepEqual(
        [rel4.listShares()[0]?.state, sExp.closedPayloads],
        ["expired", ["payload-1"]],
    );
    await assert.rejects(
        rel4.resolveShare(tokenOf(sh4)),
        (e: unknown) => (e as { code?: string })?.code === "artifact.shareExpired",
    );

    // Concurrent completion persists only successful write when another fails
    const { service: svc5, restart: restartConcurrent } = await setupSvc(t, "artifact-share-conc", {
        "source-a": new MemoryEndpoint(Buffer.from("share")),
    });
    const tok5 = tokenOf(
        await svc5.createShare(
            { maxDownloads: 2, path: "./share.bin", workspace: "/workspace" },
            "source-a",
        ),
    );
    await svc5.beginShareDownload(tok5);
    await svc5.beginShareDownload(tok5);
    const ent5 = deferred(),
        rel5 = deferred(),
        realPersist = ArtifactRecordStore.prototype.persistShare;
    let failOnce = true;
    const mock5 = t.mock.method(
        ArtifactRecordStore.prototype,
        "persistShare",
        async function (
            this: ArtifactRecordStore,
            r: Parameters<ArtifactRecordStore["persistShare"]>[0],
        ) {
            if (failOnce) {
                failOnce = false;
                ent5.resolve();
                await rel5.promise;
                throw new Error("quota persistence unavailable");
            }
            await realPersist.call(this, r);
        },
    );
    const firstDone = assert.rejects(
        svc5.finishShareDownload(tok5, true),
        /quota persistence unavailable/u,
    );
    await ent5.promise;
    const secondDone = svc5.finishShareDownload(tok5, true);
    rel5.resolve();
    await Promise.all([firstDone, secondDone]);
    mock5.mock.restore();
    assert.deepEqual(
        [svc5.listShares()[0]?.downloadCount, svc5.listShares()[0]?.state],
        [1, "active"],
    );
    await svc5.stop();
    const reload5 = await restartConcurrent();
    assert.equal(reload5.listShares()[0]?.downloadCount, 1);
    await reload5.beginShareDownload(tok5);
    await reload5.finishShareDownload(tok5, true);
    assert.deepEqual(
        [reload5.listShares()[0]?.downloadCount, reload5.listShares()[0]?.state],
        [2, "exhausted"],
    );

    // Normal shutdown drains completed download persistence before releasing quota
    const { service: svc6, restart: restartShutdown } = await setupSvc(t, "artifact-share-shut", {
        "source-a": new MemoryEndpoint(Buffer.from("share")),
    });
    const tok6 = tokenOf(
        await svc6.createShare(
            { maxDownloads: 1, path: "./share.bin", workspace: "/workspace" },
            "source-a",
        ),
    );
    await svc6.beginShareDownload(tok6);
    const ent6 = deferred(),
        rel6 = deferred();
    const mock6 = t.mock.method(
        ArtifactRecordStore.prototype,
        "persistShare",
        async function (
            this: ArtifactRecordStore,
            r: Parameters<ArtifactRecordStore["persistShare"]>[0],
        ) {
            ent6.resolve();
            await rel6.promise;
            await realPersist.call(this, r);
        },
    );
    const comp6 = svc6.finishShareDownload(tok6, true);
    await ent6.promise;
    let stopped = false;
    const stopping = svc6.stop().then(() => {
        stopped = true;
    });
    try {
        await new Promise<void>((r) => setImmediate(r));
        assert.equal(stopped, false);
    } finally {
        rel6.resolve();
        await Promise.all([comp6, stopping]);
        mock6.mock.restore();
    }
    const reload6 = await restartShutdown();
    assert.deepEqual(
        [reload6.listShares()[0]?.downloadCount, reload6.listShares()[0]?.state],
        [1, "exhausted"],
    );
    await assert.rejects(reload6.beginShareDownload(tok6));
});

test("terminal history bounds shares and transfers while preserving active entries, reservations, and waiters", async (t) => {
    const src = new MemoryEndpoint(Buffer.from("share"));
    const { service: sHist } = await setupSvc(
        t,
        "artifact-share-hist",
        { "source-a": src },
        { terminalHistoryLimit: 2 },
    );
    const active = await sHist.createShare(
        { path: "./active.bin", workspace: "/workspace" },
        "source-a",
    );
    const termShareIds: string[] = [];
    for (const n of ["old-1.bin", "old-2.bin", "old-3.bin"]) {
        const sh = await sHist.createShare({ path: `./${n}`, workspace: "/workspace" }, "source-a");
        termShareIds.push(sh.shareId);
        await sHist.revokeShare(sh.shareId);
    }
    const shares = sHist.listShares();
    assert.ok(
        shares.some((s) => s.shareId === active.shareId && s.state === "active") &&
            !shares.some((s) => s.shareId === termShareIds[0]),
    );
    assert.deepEqual(
        shares
            .filter((s) => s.state !== "active")
            .map((s) => s.shareId)
            .sort(),
        termShareIds.slice(-2).sort(),
    );

    const { service: sZero } = await setupSvc(
        t,
        "artifact-share-zero",
        { "source-a": src },
        { terminalHistoryLimit: 0 },
    );
    const shZ = await sZero.createShare(
            { maxDownloads: 1, path: "./a.bin", workspace: "/workspace" },
            "source-a",
        ),
        tokZ = tokenOf(shZ);
    await sZero.beginShareDownload(tokZ);
    await sZero.revokeShare(shZ.shareId);
    assert.equal(sZero.listShares()[0]?.state, "revoked");
    await sZero.finishShareDownload(tokZ, false);
    assert.deepEqual(sZero.listShares(), []);

    let xSrc = new MemoryEndpoint(Buffer.from("transfer"));
    const xTgt = new MemoryEndpoint(Buffer.alloc(0));
    const { service: tHist } = await setupSvc(
        t,
        "artifact-xfer-hist",
        (n) => (n === "source-a" ? xSrc : n === "target-b" ? xTgt : undefined),
        { terminalHistoryLimit: 2 },
    );
    const termXferIds: string[] = [];
    for (let i = 1; i <= 3; i += 1) {
        const st = await tHist.startTransfer(
            xferReq({ sourcePath: `./s-${i}.bin`, targetPath: `/target/${i}.bin` }),
            "source-a",
        );
        termXferIds.push(st.transfer.transferId);
        assert.equal((await tHist.waitForTransfer(st.transfer.transferId)).status, "completed");
    }
    const g1 = deferred();
    xSrc = new MemoryEndpoint(Buffer.from("active"), { openGate: g1 });
    const actX = await tHist.startTransfer(xferReq({ sourcePath: "./active.bin" }), "source-a");
    await waitForStatus(tHist, actX.transfer.transferId, "preparing");
    const xfers = tHist.listTransfers();
    assert.ok(
        xfers.some((x) => x.transferId === actX.transfer.transferId && x.status === "preparing") &&
            !xfers.some((x) => x.transferId === termXferIds[0]),
    );
    assert.deepEqual(
        xfers
            .filter((x) => x.status === "completed")
            .map((x) => x.transferId)
            .sort(),
        termXferIds.slice(-2).sort(),
    );
    g1.resolve();
    await tHist.waitForTransfer(actX.transfer.transferId);

    const g0 = deferred(),
        s0 = new MemoryEndpoint(Buffer.from("transfer"), { openGate: g0 });
    const { service: tZero } = await setupSvc(
        t,
        "artifact-xfer-zero",
        { "source-a": s0, "target-b": xTgt },
        { terminalHistoryLimit: 0 },
    );
    const waitZ = tZero.waitForTransfer(
        (await tZero.startTransfer(xferReq(), "source-a")).transfer.transferId,
    );
    g0.resolve();
    assert.deepEqual([(await waitZ).status, tZero.listTransfers()], ["completed", []]);
});

test("instance retirement revokes bound shares/transfers, aborts in-flight transfer, and scopes authority by UUID", async (t) => {
    const scheduled: Array<() => void> = [];
    const src = new MemoryEndpoint(Buffer.from("source")),
        other = new MemoryEndpoint(Buffer.from("other")),
        tgt = new MemoryEndpoint(Buffer.alloc(0)),
        host = new MemoryEndpoint(Buffer.from("host"));
    const { service } = await setupSvc(
        t,
        "artifact-retire",
        (n, auth) =>
            n === "source-a"
                ? src
                : n === "other"
                  ? other
                  : n === "target-b"
                    ? tgt
                    : n === "host" && (auth === "source-a" || auth === "other")
                      ? host
                      : undefined,
        { schedule: (fn) => scheduled.push(fn) },
    );
    const directSh = await service.createShare(
        { path: "./d.bin", workspace: "/source" },
        "source-a",
    );
    const hostSh = await service.createShare(
        { instance: "host", path: "./h.bin", workspace: "/host" },
        "source-a",
    );
    const otherSh = await service.createShare({ path: "./o.bin", workspace: "/other" }, "other");
    const srcTr = await service.startTransfer(xferReq(), "source-a");
    const tgtTr = await service.startTransfer(xferReq({ targetInstance: "source-a" }), "other");
    const hostTr = await service.startTransfer(xferReq({ instance: "host" }), "source-a");
    const otherTr = await service.startTransfer(xferReq(), "other");
    assert.equal(scheduled.length, 4);
    await service.retireInstance("source-a");
    const shStates = new Map(service.listShares().map((s) => [s.shareId, s.state]));
    assert.deepEqual(
        [
            shStates.get(directSh.shareId),
            shStates.get(hostSh.shareId),
            shStates.get(otherSh.shareId),
        ],
        ["revoked", "revoked", "active"],
    );
    assert.deepEqual(
        [srcTr, tgtTr, hostTr, otherTr].map(
            (x) => service.getTransfer(x.transfer.transferId).status,
        ),
        ["cancelled", "cancelled", "cancelled", "queued"],
    );

    // In-flight transfer abort on retirement
    const gate = deferred(),
        blk = new MemoryEndpoint(Buffer.from("blocked"), { openGate: gate });
    const { service: sAct } = await setupSvc(t, "artifact-retire-active", {
        "source-a": blk,
        "target-b": tgt,
    });
    const stAct = await sAct.startTransfer(xferReq(), "source-a");
    await blk.openStarted.promise;
    const retiring = sAct.retireInstance("source-a");
    await blk.openAborted.promise;
    await retiring;
    assert.deepEqual(
        [sAct.getTransfer(stAct.transfer.transferId).status, blk.closedPayloads],
        ["cancelled", []],
    );

    // Independent authority instance retirement scoped by UUID
    const uA = "11111111-1111-4111-8111-111111111111",
        uB = "22222222-2222-4222-8222-222222222222",
        uC1 = "33333333-3333-4333-8333-333333333331",
        uC2 = "33333333-3333-4333-8333-333333333332";
    const idsByName = new Map([
            ["source-a", uA],
            ["target-b", uB],
            ["auth-c", uC1],
        ]),
        namesById = new Map([
            [uA, "source-a"],
            [uB, "target-b"],
            [uC1, "auth-c"],
        ]);
    const { service: sAuth } = await setupSvc(
        t,
        "artifact-auth-uuid",
        { "source-a": src, "target-b": tgt },
        {
            resolveInstanceId: (n) => idsByName.get(n),
            resolveInstanceName: (id) => namesById.get(id),
            schedule: () => undefined,
        },
    );
    const shC1 = await sAuth.createShare(
        { instance: "source-a", path: "./a.bin", workspace: "/src" },
        "auth-c",
    );
    const trC1 = await sAuth.startTransfer(xferReq({ instance: "source-a" }), "auth-c");
    idsByName.set("auth-c", uC2);
    namesById.set(uC2, "auth-c");
    const shC2 = await sAuth.createShare(
        { instance: "source-a", path: "./b.bin", workspace: "/src" },
        "auth-c",
    );
    await sAuth.retireInstance("auth-c", uC2);
    const stC2 = new Map(sAuth.listShares().map((s) => [s.shareId, s.state]));
    assert.deepEqual(
        [
            stC2.get(shC2.shareId),
            stC2.get(shC1.shareId),
            sAuth.getTransfer(trC1.transfer.transferId).status,
        ],
        ["revoked", "active", "queued"],
    );
    await sAuth.retireInstance("auth-c", uC1);
    assert.deepEqual(
        [
            new Map(sAuth.listShares().map((s) => [s.shareId, s.state])).get(shC1.shareId),
            sAuth.getTransfer(trC1.transfer.transferId).status,
        ],
        ["revoked", "cancelled"],
    );
});

test("createShare rollback races: stop+reinit, rollback persist failure, and stale loadShares snapshot never revive revoked share", async (t) => {
    const realPersist = ArtifactRecordStore.prototype.persistShare,
        realLoad = ArtifactRecordStore.prototype.loadShares;

    // 1. Stop + re-initialize during createShare persist rolls back to revoked & closes payload
    {
        const src = new MemoryEndpoint(Buffer.from("stale-create"));
        const { service, objectRegistry } = await setupSvc(t, "artifact-share-stop-reinit", {
            "source-a": src,
        });
        const persisted = deferred(),
            resume = deferred();
        let pausedId = "";
        const m = t.mock.method(
            ArtifactRecordStore.prototype,
            "persistShare",
            async function (
                this: ArtifactRecordStore,
                rec: Parameters<ArtifactRecordStore["persistShare"]>[0],
            ) {
                await realPersist.call(this, rec);
                if (!pausedId && rec.result.state === "active") {
                    pausedId = rec.result.shareId;
                    persisted.resolve();
                    await resume.promise;
                }
            },
        );
        const pending = service.createShare({ path: "./stale.bin", workspace: "/src" }, "source-a");
        await persisted.promise;
        await service.stop();
        await service.initialize();
        resume.resolve();
        try {
            await assert.rejects(
                pending,
                (e: unknown) => (e as { code?: string })?.code === "control.instanceNotFound",
            );
        } finally {
            m.mock.restore();
        }
        const checkStore = new ArtifactRecordStore(objectRegistry);
        const onDisk = (await checkStore.loadShares()).find(
            (item) => item.result.shareId === pausedId,
        )!;
        assert.deepEqual(
            [
                src.closedPayloads,
                onDisk.result.state,
                onDisk.payloadClosed,
                service.listShares().some((s) => s.state === "active"),
            ],
            [["payload-1"], "revoked", true, false],
        );
    }

    // 2. Rollback persistence failure propagates error, closes payload, and retains revoked across restart
    {
        const src = new MemoryEndpoint(Buffer.from("rollback-error"));
        const { service } = await setupSvc(t, "artifact-share-rb-fail", { "source-a": src });
        const persisted = deferred(),
            resume = deferred();
        let paused = false;
        const m = t.mock.method(
            ArtifactRecordStore.prototype,
            "persistShare",
            async function (
                this: ArtifactRecordStore,
                rec: Parameters<ArtifactRecordStore["persistShare"]>[0],
            ) {
                if (!paused && rec.result.state === "active") {
                    paused = true;
                    await realPersist.call(this, rec);
                    persisted.resolve();
                    await resume.promise;
                    return;
                }
                if (rec.result.state === "revoked") throw new Error("rollback persist failed");
                await realPersist.call(this, rec);
            },
        );
        const pending = service.createShare({ path: "./fail.bin", workspace: "/src" }, "source-a");
        await persisted.promise;
        await service.retireInstance("source-a");
        resume.resolve();
        try {
            await assert.rejects(pending, /rollback persist failed/u);
        } finally {
            m.mock.restore();
        }
        assert.deepEqual(
            [src.closedPayloads, service.listShares()[0]?.state],
            [["payload-1"], "revoked"],
        );
        await service.stop();
        await service.initialize();
        assert.equal(
            service.listShares().some((s) => s.state === "active"),
            false,
        );
    }

    // 3. Stale loadShares snapshot cannot revive a share revoked during rollback (exact-once close)
    {
        const src = new MemoryEndpoint(Buffer.from("stale-snapshot"));
        const { service } = await setupSvc(t, "artifact-share-stale-load", { "source-a": src });
        const activeWritten = deferred(),
            resumeCreate = deferred(),
            loadedStale = deferred(),
            resumeLoad = deferred(),
            closeStarted = deferred(),
            resumeClose = deferred();
        const origClose = src.closeArtifactPayload.bind(src);
        let pausedClose = false,
            pausedPersist = false,
            pausedLoad = false;
        src.closeArtifactPayload = async (id) => {
            if (!pausedClose) {
                pausedClose = true;
                closeStarted.resolve();
                await resumeClose.promise;
            }
            return await origClose(id);
        };
        const mockPersist = t.mock.method(
            ArtifactRecordStore.prototype,
            "persistShare",
            async function (
                this: ArtifactRecordStore,
                rec: Parameters<ArtifactRecordStore["persistShare"]>[0],
            ) {
                await realPersist.call(this, rec);
                if (!pausedPersist && rec.result.state === "active") {
                    pausedPersist = true;
                    activeWritten.resolve();
                    await resumeCreate.promise;
                }
            },
        );
        const mockLoad = t.mock.method(
            ArtifactRecordStore.prototype,
            "loadShares",
            async function (this: ArtifactRecordStore) {
                const rows = await realLoad.call(this);
                if (!pausedLoad && rows.length > 0) {
                    pausedLoad = true;
                    loadedStale.resolve();
                    await resumeLoad.promise;
                }
                return rows;
            },
        );
        const pendingCreate = service.createShare(
            { path: "./s.bin", workspace: "/src" },
            "source-a",
        );
        await activeWritten.promise;
        await service.stop();
        const pendingInit = service.initialize();
        await loadedStale.promise;
        resumeCreate.resolve();
        await closeStarted.promise;
        resumeLoad.resolve();
        resumeClose.resolve();
        try {
            await assert.rejects(pendingCreate);
            await pendingInit;
        } finally {
            mockPersist.mock.restore();
            mockLoad.mock.restore();
        }
        assert.deepEqual(
            [src.closedPayloads, service.listShares()[0]?.state],
            [["payload-1"], "revoked"],
        );
    }
});

test("transfer cancels when authority retires during initial persist, verifying persist, or while stopped", async (t) => {
    const src = new MemoryEndpoint(Buffer.from("hello-world")),
        tgt = new MemoryEndpoint(Buffer.alloc(0));
    const liveIds = new Map([
        ["src-a", "11111111-1111-4111-8111-111111111111"],
        ["dst-b", "22222222-2222-4222-8222-222222222222"],
        ["auth-c", "33333333-3333-4333-8333-333333333333"],
    ]);
    let finishedCount = 0;
    const origFinish = tgt.finishArtifactReceive.bind(tgt);
    tgt.finishArtifactReceive = async (id) => {
        finishedCount += 1;
        return await origFinish(id);
    };
    const { service } = await setupSvc(
        t,
        "artifact-xfer-races",
        { "auth-c": src, "dst-b": tgt, "src-a": src },
        {
            resolveInstanceId: (n) => liveIds.get(n),
            resolveInstanceName: (id) => [...liveIds.entries()].find(([, v]) => v === id)?.[0],
        },
    );
    const realPersist = ArtifactRecordStore.prototype.persistTransfer;
    const authXfer = (name: string) =>
        xferReq({
            instance: "src-a",
            sourcePath: `./${name}.bin`,
            targetInstance: "dst-b",
            targetPath: `/dst/${name}.bin`,
        });

    // 1. Authority retires during initial persistTransfer
    const p1 = deferred(),
        r1 = deferred();
    let pauseQueued = true;
    const mockQueued = t.mock.method(
        ArtifactRecordStore.prototype,
        "persistTransfer",
        async function (
            this: ArtifactRecordStore,
            rec: Parameters<ArtifactRecordStore["persistTransfer"]>[0],
        ) {
            await realPersist.call(this, rec);
            if (pauseQueued && rec.record.status === "queued") {
                pauseQueued = false;
                p1.resolve();
                await r1.promise;
            }
        },
    );
    const pending1 = service.startTransfer(authXfer("a"), "auth-c");
    await p1.promise;
    await service.retireInstance("auth-c", liveIds.get("auth-c")!);
    liveIds.set("auth-c", "44444444-4444-4444-8444-444444444444");
    r1.resolve();
    await assert.rejects(pending1);
    mockQueued.mock.restore();
    assert.equal(finishedCount, 0);

    // 2. Retirement during verifying persist prevents finishArtifactReceive commit
    const p2 = deferred(),
        r2 = deferred();
    const mockVerify = t.mock.method(
        ArtifactRecordStore.prototype,
        "persistTransfer",
        async function (
            this: ArtifactRecordStore,
            rec: Parameters<ArtifactRecordStore["persistTransfer"]>[0],
        ) {
            await realPersist.call(this, rec);
            if (rec.record.status === "verifying") {
                p2.resolve();
                await r2.promise;
            }
        },
    );
    const st2 = await service.startTransfer(authXfer("b"), "auth-c");
    await p2.promise;
    const ret2 = service.retireInstance("auth-c", liveIds.get("auth-c")!);
    r2.resolve();
    await ret2;
    mockVerify.mock.restore();
    assert.deepEqual(
        [finishedCount, service.getTransfer(st2.transfer.transferId).status],
        [0, "cancelled"],
    );

    // 3. Authority replaced while stopped cancels recovered queued transfer before commit
    const { service: stoppedSvc } = await setupSvc(
        t,
        "artifact-xfer-stopped-auth",
        { "auth-c": src, "dst-b": tgt, "src-a": src },
        {
            resolveInstanceId: (n) => liveIds.get(n),
            resolveInstanceName: (id) => [...liveIds.entries()].find(([, v]) => v === id)?.[0],
            schedule: () => undefined,
        },
    );
    const queued = await stoppedSvc.startTransfer(authXfer("c"), "auth-c");
    await stoppedSvc.stop();
    liveIds.set("auth-c", "55555555-5555-4555-8555-555555555555");
    await stoppedSvc.initialize();
    assert.deepEqual(
        [stoppedSvc.getTransfer(queued.transfer.transferId).status, finishedCount],
        ["cancelled", 0],
    );
});
