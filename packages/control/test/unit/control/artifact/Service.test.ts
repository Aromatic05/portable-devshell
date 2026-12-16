import assert from "node:assert/strict";
import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import type {
    ArtifactPayloadDescriptor,
    ArtifactTransferRecord,
    JsonValue,
    MessageStream,
    WorkerArtifactApi,
} from "@portable-devshell/shared";
import { ArtifactImageStore } from "../../../../src/artifact/Image.ts";
import { ArtifactService } from "../../../../src/artifact/Service.ts";
import { ArtifactRecordStore } from "../../../../src/artifact/RecordStore.ts";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";

const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
);

class Deferred {
    readonly promise: Promise<void>;
    #resolve!: () => void;

    constructor() {
        this.promise = new Promise((resolve) => {
            this.#resolve = resolve;
        });
    }

    resolve(): void {
        this.#resolve();
    }
}

async function waitWithAbort(
    promise: Promise<void>,
    signal: AbortSignal | undefined,
    onAbort: () => void,
): Promise<void> {
    if (signal === undefined) {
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

class MemoryArtifactEndpoint implements WorkerArtifactApi {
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
    readonly closedPayloads: string[] = [];
    readonly payloadClosed = new Deferred();
    readonly abortedReceives: string[] = [];
    readonly received = new Map<string, Buffer>();
    readonly openStarted = new Deferred();
    readonly openAborted = new Deferred();
    readonly finishStarted = new Deferred();
    readonly finishAborted = new Deferred();
    readPayloadCalls = 0;
    writeReceiveCalls = 0;
    readonly #bytes: Buffer;
    readonly #finishGate?: Deferred;
    readonly #openGate?: Deferred;
    #nextReceive = 1;

    constructor(bytes: Buffer, openGate?: Deferred, finishGate?: Deferred) {
        this.#bytes = bytes;
        this.#finishGate = finishGate;
        this.#openGate = openGate;
    }

    async openArtifactPayload(
        _input?: unknown,
        signal?: AbortSignal,
    ): Promise<{
        descriptor: ArtifactPayloadDescriptor;
        expiresAtMs: number;
        payloadId: string;
    }> {
        this.openStarted.resolve();
        if (this.#openGate !== undefined) {
            await waitWithAbort(this.#openGate.promise, signal, () =>
                this.openAborted.resolve(),
            );
        }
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

    async readArtifactPayload(input: {
        maxBytes: number;
        offsetBytes: number;
        payloadId: string;
    }) {
        this.readPayloadCalls += 1;
        const chunk = this.#bytes.subarray(
            input.offsetBytes,
            input.offsetBytes + input.maxBytes,
        );
        const nextOffsetBytes = input.offsetBytes + chunk.length;
        return {
            bytes: chunk,
            eof: nextOffsetBytes >= this.#bytes.length,
            ...(nextOffsetBytes >= this.#bytes.length
                ? {}
                : { nextOffsetBytes }),
            offsetBytes: input.offsetBytes,
            payloadId: input.payloadId,
            returnedBytes: chunk.length,
            totalBytes: this.#bytes.length,
        };
    }

    async closeArtifactPayload(payloadId: string): Promise<void> {
        this.closedPayloads.push(payloadId);
        this.payloadClosed.resolve();
    }

    async beginArtifactReceive(): Promise<{
        nextOffsetBytes: number;
        receiveId: string;
    }> {
        const receiveId = `receive-${this.#nextReceive++}`;
        this.received.set(receiveId, Buffer.alloc(0));
        return { nextOffsetBytes: 0, receiveId };
    }

    async writeArtifactReceive(input: {
        bytes: Uint8Array;
        offsetBytes: number;
        receiveId: string;
    }) {
        this.writeReceiveCalls += 1;
        const current = this.received.get(input.receiveId) ?? Buffer.alloc(0);
        assert.equal(input.offsetBytes, current.length);
        const next = Buffer.concat([current, Buffer.from(input.bytes)]);
        this.received.set(input.receiveId, next);
        return {
            nextOffsetBytes: next.length,
            receivedBytes: next.length,
            receiveId: input.receiveId,
        };
    }

    async finishArtifactReceive(
        receiveId: string,
        options?: { operationLeaseId?: string; signal?: AbortSignal },
    ) {
        this.finishStarted.resolve();
        if (this.#finishGate !== undefined) {
            await waitWithAbort(this.#finishGate.promise, options?.signal, () =>
                this.finishAborted.resolve(),
            );
        }
        return {
            blake3: "a".repeat(64),
            bytes: this.received.get(receiveId)?.length ?? 0,
            receiveId,
            targetPath: "/target/payload.bin",
        };
    }

    async abortArtifactReceive(receiveId: string): Promise<void> {
        this.abortedReceives.push(receiveId);
    }
}

class DirectTargetEndpoint extends MemoryArtifactEndpoint {
    readonly closedReceivers: string[] = [];
    failDirectOpen = false;

    async openArtifactDirectReceive(input: {
        expiresAtMs: number;
        receiveId: string;
    }) {
        if (this.failDirectOpen) throw new Error("method not found");
        return {
            expiresAtMs: input.expiresAtMs,
            nextOffsetBytes: this.received.get(input.receiveId)?.length ?? 0,
            receiverId: `receiver-${input.receiveId}`,
            urls: [`memory://${input.receiveId}`],
        };
    }

    async closeArtifactDirectReceive(receiverId: string): Promise<void> {
        this.closedReceivers.push(receiverId);
    }

    writeDirect(url: string, offsetBytes: number, bytes: Buffer): number {
        const receiveId = url.slice("memory://".length);
        const current = this.received.get(receiveId) ?? Buffer.alloc(0);
        assert.equal(offsetBytes, current.length);
        const next = Buffer.concat([current, bytes]);
        this.received.set(receiveId, next);
        return next.length;
    }
}

class InvalidVerificationEndpoint extends MemoryArtifactEndpoint {
    async finishArtifactReceive(receiveId: string) {
        return {
            blake3: "b".repeat(64),
            bytes: this.received.get(receiveId)?.length ?? 0,
            receiveId,
            targetPath: "/target/payload.bin",
        };
    }
}

class InvalidChunkEndpoint extends MemoryArtifactEndpoint {
    async readArtifactPayload(input: {
        maxBytes: number;
        offsetBytes: number;
        payloadId: string;
    }) {
        const chunk = await super.readArtifactPayload(input);
        return { ...chunk, offsetBytes: input.offsetBytes + 1 };
    }
}

class InvalidReceiveOffsetEndpoint extends MemoryArtifactEndpoint {
    async writeArtifactReceive(input: {
        bytes: Uint8Array;
        offsetBytes: number;
        receiveId: string;
    }) {
        const result = await super.writeArtifactReceive(input);
        return { ...result, nextOffsetBytes: result.nextOffsetBytes + 1 };
    }
}

class SeededReceiveEndpoint extends MemoryArtifactEndpoint {
    override async beginArtifactReceive(): Promise<{
        nextOffsetBytes: number;
        receiveId: string;
    }> {
        const result = await super.beginArtifactReceive();
        const prefix = Buffer.from("already-");
        this.received.set(result.receiveId, prefix);
        return { ...result, nextOffsetBytes: prefix.length };
    }
}

class WriteThenBlockEndpoint extends MemoryArtifactEndpoint {
    readonly writeStarted = new Deferred();
    readonly writeAborted = new Deferred();

    override async writeArtifactReceive(input: {
        bytes: Uint8Array;
        offsetBytes: number;
        receiveId: string;
    }, signal?: AbortSignal) {
        const result = await super.writeArtifactReceive(input);
        this.writeStarted.resolve();
        await waitWithAbort(new Promise<void>(() => undefined), signal, () =>
            this.writeAborted.resolve(),
        );
        return result;
    }
}

class DirectSourceEndpoint extends MemoryArtifactEndpoint {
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
        const nextOffsetBytes = this.#target.writeDirect(
            input.urls[0]!,
            input.offsetBytes,
            chunk,
        );
        return { nextOffsetBytes, pushedBytes: chunk.length };
    }
}

function resolver(endpoints: Record<string, WorkerArtifactApi>) {
    return (name: string) => endpoints[name];
}

async function waitForStatus(
    service: ArtifactService,
    transferId: string,
    status: ArtifactTransferRecord["status"],
): Promise<ArtifactTransferRecord> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        const record = service.getTransfer(transferId);
        if (record.status === status) {
            return record;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Transfer ${transferId} did not reach ${status}.`);
}

test("artifact transfer returns queued immediately and completes asynchronously", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-service");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const gate = new Deferred();
    const source = new MemoryArtifactEndpoint(Buffer.from("abcdefgh"), gate);
    const target = new MemoryArtifactEndpoint(Buffer.alloc(0));
    const service = new ArtifactService({
        chunkBytes: 3,
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();

    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./payload.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/payload.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    assert.equal(started.transfer.status, "queued");

    gate.resolve();
    const completed = await service.waitForTransfer(
        started.transfer.transferId,
    );
    assert.equal(completed.status, "completed");
    assert.equal(completed.transferredBytes, 8);
    assert.deepEqual(target.received.get("receive-1"), Buffer.from("abcdefgh"));
    assert.deepEqual(source.closedPayloads, ["payload-1"]);
    const events = await readArtifactEvents(service, 1);
    assert.ok(events.some((event) => event.type === "artifact.transferCompleted"));
    assert.equal(service.snapshot().lastSeq, events.length);
});

test("artifact transfer rejects a receiver hash mismatch and aborts the orphaned receive", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-hash-mismatch");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("verified bytes"));
    const target = new InvalidVerificationEndpoint(Buffer.alloc(0));
    const service = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();

    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./payload.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/payload.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    const failed = await service.waitForTransfer(started.transfer.transferId);

    assert.equal(failed.status, "failed");
    assert.equal(failed.failure?.code, "artifact.payloadInvalid");
    assert.deepEqual(target.abortedReceives, ["receive-1"]);
    assert.deepEqual(source.closedPayloads, ["payload-1"]);
});

test("artifact transfer rejects a chunk with a mismatched offset and rolls back the receive", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-invalid-chunk");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new InvalidChunkEndpoint(Buffer.from("chunk data"));
    const target = new MemoryArtifactEndpoint(Buffer.alloc(0));
    const service = new ArtifactService({
        chunkBytes: 3,
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();

    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./payload.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/payload.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    const failed = await service.waitForTransfer(started.transfer.transferId);

    assert.equal(failed.status, "failed");
    assert.equal(failed.failure?.code, "artifact.payloadInvalid");
    assert.deepEqual(target.abortedReceives, ["receive-1"]);
    assert.deepEqual(source.closedPayloads, ["payload-1"]);
});

test("artifact transfer cancellation after a persisted partial write aborts the receive and closes the source lease", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-cancel-partial-write");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("partial-payload"));
    const target = new WriteThenBlockEndpoint(Buffer.alloc(0));
    const service = new ArtifactService({
        chunkBytes: 4,
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();
    t.after(() => service.stop());
    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./payload.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/payload.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );

    await target.writeStarted.promise;
    assert.deepEqual(target.received.get("receive-1"), Buffer.from("part"));
    await service.cancelTransfer(started.transfer.transferId);
    const cancelled = await service.waitForTransfer(started.transfer.transferId);

    assert.equal(cancelled.status, "cancelled");
    assert.deepEqual(target.abortedReceives, ["receive-1"]);
    assert.deepEqual(source.closedPayloads, ["payload-1"]);
    assert.deepEqual(target.received.get("receive-1"), Buffer.from("part"));
});

test("artifact transfer rejects a receiver offset jump after bytes were written and aborts the partial receive", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-receiver-offset-jump");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("offset-jump"));
    const target = new InvalidReceiveOffsetEndpoint(Buffer.alloc(0));
    const service = new ArtifactService({
        chunkBytes: 4,
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();
    t.after(() => service.stop());
    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./payload.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/payload.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    const failed = await service.waitForTransfer(started.transfer.transferId);

    assert.equal(failed.status, "failed");
    assert.equal(failed.failure?.code, "artifact.payloadInvalid");
    assert.deepEqual(target.received.get("receive-1"), Buffer.from("offs"));
    assert.deepEqual(target.abortedReceives, ["receive-1"]);
    assert.deepEqual(source.closedPayloads, ["payload-1"]);
});

test("artifact transfer resumes from the target's reported persisted byte offset", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-resume-offset");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const bytes = Buffer.from("already-complete");
    const source = new MemoryArtifactEndpoint(bytes);
    const target = new SeededReceiveEndpoint(Buffer.alloc(0));
    const service = new ArtifactService({
        chunkBytes: 3,
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();
    t.after(() => service.stop());
    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./payload.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/payload.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    const completed = await service.waitForTransfer(started.transfer.transferId);

    assert.equal(completed.status, "completed");
    assert.deepEqual(target.received.get("receive-1"), bytes);
    assert.deepEqual(source.closedPayloads, ["payload-1"]);
});

test("artifact transfer hash mismatch after multiple writes aborts the partially written destination", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-hash-after-partial");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const bytes = Buffer.from("hash-mismatch-after-chunks");
    const source = new MemoryArtifactEndpoint(bytes);
    const target = new InvalidVerificationEndpoint(Buffer.alloc(0));
    const service = new ArtifactService({
        chunkBytes: 5,
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();
    t.after(() => service.stop());
    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./payload.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/payload.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    const failed = await service.waitForTransfer(started.transfer.transferId);

    assert.equal(failed.status, "failed");
    assert.equal(failed.failure?.code, "artifact.payloadInvalid");
    assert.deepEqual(target.received.get("receive-1"), bytes);
    assert.ok(target.writeReceiveCalls > 1);
    assert.deepEqual(target.abortedReceives, ["receive-1"]);
    assert.deepEqual(source.closedPayloads, ["payload-1"]);
});


async function readArtifactEvents(
    service: ArtifactService,
    fromSeq: number,
): Promise<Array<{ type?: string }>> {
    const messages: Array<{ name?: string; payload?: JsonValue }> = [];
    let closed = false;
    const stream = {
        async send(message?: { name?: string; payload?: JsonValue }) {
            messages.push(message ?? {});
            closed = true;
        },
        onClose(listener: () => void) {
            if (closed) queueMicrotask(listener);
            return () => undefined;
        },
        onCancel() {
            return () => undefined;
        },
        async close() {
            closed = true;
        },
    } as unknown as MessageStream;

    await service.subscribe(stream, fromSeq);
    const seed = messages.find((message) => message.name === "seed");
    if (
        typeof seed?.payload !== "object" ||
        seed.payload === null ||
        Array.isArray(seed.payload) ||
        !Array.isArray(seed.payload.events)
    ) {
        return [];
    }
    return seed.payload.events.filter(
        (event): event is { type?: string } =>
            typeof event === "object" && event !== null && !Array.isArray(event),
    );
}

test("artifact transfer relays through Control unless direct transfer is explicitly enabled", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-direct-default");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const bytes = Buffer.from("relay-by-default");
    const target = new DirectTargetEndpoint(Buffer.alloc(0));
    const source = new DirectSourceEndpoint(bytes, target);
    const service = new ArtifactService({
        chunkBytes: 4,
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();

    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./payload.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/payload.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    const completed = await service.waitForTransfer(
        started.transfer.transferId,
    );

    assert.equal(completed.status, "completed");
    assert.deepEqual(target.received.get("receive-1"), bytes);
    assert.equal(source.directPushCalls, 0);
    assert.equal(source.readPayloadCalls > 0, true);
    assert.equal(target.writeReceiveCalls > 0, true);
    assert.deepEqual(target.closedReceivers, []);
});

test("artifact transfer sends worker payload chunks directly without relaying bytes through Control", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-direct");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const bytes = Buffer.from("direct-worker-payload");
    const target = new DirectTargetEndpoint(Buffer.alloc(0));
    const source = new DirectSourceEndpoint(bytes, target);
    const service = new ArtifactService({
        chunkBytes: 5,
        directTransfer: true,
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();

    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./payload.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/payload.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    const completed = await service.waitForTransfer(
        started.transfer.transferId,
    );

    assert.equal(completed.status, "completed");
    assert.deepEqual(target.received.get("receive-1"), bytes);
    assert.equal(source.directPushCalls > 0, true);
    assert.equal(source.readPayloadCalls, 0);
    assert.equal(target.writeReceiveCalls, 0);
    assert.deepEqual(target.closedReceivers, ["receiver-receive-1"]);
});

test("artifact transfer restarts receive and falls back to relay when direct push fails", async (t) => {
    const storageDir = await createTestTempDirectory(
        "artifact-direct-fallback",
    );
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const bytes = Buffer.from("relay-fallback");
    const target = new DirectTargetEndpoint(Buffer.alloc(0));
    const source = new DirectSourceEndpoint(bytes, target);
    source.failDirect = true;
    const service = new ArtifactService({
        chunkBytes: 4,
        directTransfer: true,
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();

    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./payload.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/payload.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    const completed = await service.waitForTransfer(
        started.transfer.transferId,
    );

    assert.equal(completed.status, "completed");
    assert.deepEqual(target.abortedReceives, ["receive-1"]);
    assert.deepEqual(target.received.get("receive-2"), bytes);
    assert.equal(source.directPushCalls, 1);
    assert.equal(source.readPayloadCalls > 0, true);
    assert.equal(target.writeReceiveCalls > 0, true);
});

test("artifact transfer falls back when an older target worker has no direct receiver RPC", async (t) => {
    const storageDir = await createTestTempDirectory(
        "artifact-direct-old-worker",
    );
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const bytes = Buffer.from("old-worker-relay");
    const target = new DirectTargetEndpoint(Buffer.alloc(0));
    target.failDirectOpen = true;
    const source = new DirectSourceEndpoint(bytes, target);
    const service = new ArtifactService({
        chunkBytes: 4,
        directTransfer: true,
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();

    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./payload.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/payload.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    const completed = await service.waitForTransfer(
        started.transfer.transferId,
    );

    assert.equal(completed.status, "completed");
    assert.deepEqual(target.abortedReceives, ["receive-1"]);
    assert.deepEqual(target.received.get("receive-2"), bytes);
    assert.equal(source.directPushCalls, 0);
    assert.equal(source.readPayloadCalls > 0, true);
});

test("artifact image view reads through the payload protocol and always closes the lease", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-image");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(png);
    const service = new ArtifactService({
        chunkBytes: 7,
        resolveEndpoint: resolver({ "source-a": source }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();

    const image = await service.viewImage(
        { path: "./pixel.png", workspace: "/workspace" },
        "source-a",
    );

    assert.equal(image.bytes, png.length);
    assert.equal(image.content, png.toString("base64"));
    assert.equal(image.encoding, "base64");
    assert.equal(image.mediaType, "image/png");
    assert.equal(image.name, "payload.bin");
    assert.match(image.blake3, /^[0-9a-f]{64}$/u);
    assert.equal(image.imageRef, `${image.blake3}.png`);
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
        await readFile(
            join(
                storageDir,
                "images",
                image.blake3.slice(0, 2),
                image.imageRef,
            ),
        ),
        png,
    );
    assert.deepEqual(source.closedPayloads, ["payload-1"]);
});

test("artifact image view rejects unsupported and oversized payloads before returning content", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-image-invalid");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const unsupported = new MemoryArtifactEndpoint(Buffer.from("not an image"));
    const oversized = new MemoryArtifactEndpoint(
        Buffer.alloc(10 * 1024 * 1024 + 1),
    );
    const service = new ArtifactService({
        resolveEndpoint: resolver({ oversized, unsupported }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();

    await assert.rejects(
        service.viewImage(
            { path: "./plain.txt", workspace: "/workspace" },
            "unsupported",
        ),
        (error: unknown) =>
            (error as { code?: string }).code === "artifact.imageUnsupported",
    );
    await assert.rejects(
        service.viewImage(
            { path: "./huge.png", workspace: "/workspace" },
            "oversized",
        ),
        (error: unknown) =>
            (error as { code?: string }).code === "artifact.imageTooLarge",
    );
    assert.deepEqual(unsupported.closedPayloads, ["payload-1"]);
    assert.deepEqual(oversized.closedPayloads, ["payload-1"]);
});

test("artifact image persist stores deduplicated images readable via readImage", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-image-persist");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const service = new ArtifactService({
        resolveEndpoint: resolver({}),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();
    const png = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d,
    ]);
    const stored = await service.persistImage(png, "image/png");
    assert.match(stored.imageRef, /^[0-9a-f]{64}\.png$/u);
    assert.equal(stored.mediaType, "image/png");
    const loaded = await service.readImage(stored.imageRef);
    assert.equal(loaded.content, png.toString("base64"));
    assert.equal(loaded.blake3, stored.blake3);

    await assert.rejects(
        () => service.persistImage(Buffer.from("not-an-image"), "image/png"),
        (error: unknown) =>
            (error as { code?: string }).code === "artifact.imageUnsupported",
    );
    await assert.rejects(
        () => service.persistImage(png, "image/jpeg"),
        (error: unknown) =>
            (error as { code?: string }).code === "artifact.imageUnsupported",
    );
});

test("ArtifactImageStore.prune evicts expired images and oldest entries exceeding maxBytes", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-image-prune");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const firstBytes = Buffer.concat([png, Buffer.from("aaaa-first-image-payload")]);
    const secondBytes = Buffer.concat([png, Buffer.from("bbbb-second-image-payload")]);
    const thirdBytes = Buffer.concat([png, Buffer.from("cccc-third-image-payload")]);
    const store = new ArtifactImageStore(storageDir, {
        maxBytes: secondBytes.length + thirdBytes.length,
        retentionMs: 60_000,
    });
    await store.initialize();

    const first = await store.persist(firstBytes, "image/png");
    const second = await store.persist(secondBytes, "image/png");
    const third = await store.persist(thirdBytes, "image/png");

    const nowMs = Date.now();
    const fileFor = (ref: string) => join(storageDir, "images", ref.slice(0, 2), ref);
    await utimes(fileFor(first.imageRef), new Date(nowMs - 10_000), new Date(nowMs - 10_000));
    await utimes(fileFor(second.imageRef), new Date(nowMs - 5_000), new Date(nowMs - 5_000));
    await utimes(fileFor(third.imageRef), new Date(nowMs - 1_000), new Date(nowMs - 1_000));

    await store.prune(nowMs);
    await assert.rejects(store.read(first.imageRef));
    assert.equal((await store.read(second.imageRef)).blake3, second.blake3);
    assert.equal((await store.read(third.imageRef)).blake3, third.blake3);

    // Expire second by retentionMs
    await utimes(fileFor(second.imageRef), new Date(nowMs - 120_000), new Date(nowMs - 120_000));
    await store.prune(nowMs);
    await assert.rejects(store.read(second.imageRef));
    assert.equal((await store.read(third.imageRef)).blake3, third.blake3);
});

test("queued transfer resumes after restart while active transfer becomes interrupted", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-recovery");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const scheduled: Array<() => void> = [];
    const manualSchedule = (task: () => void) =>
        scheduled.push(task);
    const source = new MemoryArtifactEndpoint(Buffer.from("queued"));
    const target = new MemoryArtifactEndpoint(Buffer.alloc(0));
    const first = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        schedule: manualSchedule,
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await first.initialize();
    const queued = await first.startTransfer(
        {
            operation: "start",
            sourcePath: "./queued.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/queued.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    assert.equal(queued.transfer.status, "queued");
    assert.equal(scheduled.length, 1);

    const second = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await second.initialize();
    const recovered = await second.waitForTransfer(queued.transfer.transferId);
    assert.equal(recovered.status, "completed");

    const activeStorageDir = await createTestTempDirectory(
        "artifact-interrupted",
    );
    t.after(() => rm(activeStorageDir, { force: true, recursive: true }));
    const gate = new Deferred();
    const blockedSource = new MemoryArtifactEndpoint(
        Buffer.from("blocked"),
        gate,
    );
    const active = new ArtifactService({
        resolveEndpoint: resolver({
            "source-a": blockedSource,
            "target-b": target,
        }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir: activeStorageDir,
    });
    await active.initialize();
    const activeTransfer = await active.startTransfer(
        {
            operation: "start",
            sourcePath: "./blocked.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/blocked.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    await waitForStatus(
        active,
        activeTransfer.transfer.transferId,
        "preparing",
    );
    await blockedSource.openStarted.promise;
    await active.stop();
    await blockedSource.openAborted.promise;

    const restarted = new ArtifactService({
        resolveEndpoint: resolver({
            "source-a": blockedSource,
            "target-b": target,
        }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir: activeStorageDir,
    });
    await restarted.initialize();
    assert.equal(
        restarted.getTransfer(activeTransfer.transfer.transferId).status,
        "interrupted",
    );
    const verified = new ArtifactService({
        resolveEndpoint: resolver({
            "source-a": blockedSource,
            "target-b": target,
        }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir: activeStorageDir,
    });
    await verified.initialize();
    assert.equal(
        verified.getTransfer(activeTransfer.transfer.transferId).status,
        "interrupted",
    );
    assert.deepEqual(blockedSource.closedPayloads, []);
});

test("control stop waits for an in-flight artifact commit and preserves completed state", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-commit-stop");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const finishGate = new Deferred();
    const source = new MemoryArtifactEndpoint(Buffer.from("committed"));
    const target = new MemoryArtifactEndpoint(
        Buffer.alloc(0),
        undefined,
        finishGate,
    );
    const service = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();
    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./commit.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/commit.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );

    await waitForStatus(service, started.transfer.transferId, "committing");
    await target.finishStarted.promise;
    let stopSettled = false;
    const stopping = service.stop().then(() => {
        stopSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(stopSettled, false);

    finishGate.resolve();
    await stopping;

    const reloaded = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await reloaded.initialize();
    assert.equal(
        reloaded.getTransfer(started.transfer.transferId).status,
        "completed",
    );
});

test("artifact stop retries incomplete transfer cleanup after persistence recovers", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-stop-retry");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const gate = new Deferred();
    const source = new MemoryArtifactEndpoint(Buffer.from("blocked"), gate);
    const target = new MemoryArtifactEndpoint(Buffer.alloc(0));
    const options = {
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token: string) =>
            `https://example.test/artifacts/share/${token}`,
        storageDir,
    };
    const service = new ArtifactService(options);
    await service.initialize();
    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./blocked.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/blocked.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    await waitForStatus(service, started.transfer.transferId, "preparing");
    await source.openStarted.promise;

    const transfersDir = join(storageDir, "transfers");
    await rm(transfersDir, { force: true, recursive: true });
    await writeFile(transfersDir, "not a directory", "utf8");
    await assert.rejects(service.stop());
    await source.openAborted.promise;

    await rm(transfersDir);
    await mkdir(transfersDir, { mode: 0o700 });
    await service.stop();

    const reloaded = new ArtifactService(options);
    await reloaded.initialize();
    assert.equal(
        reloaded.getTransfer(started.transfer.transferId).status,
        "interrupted",
    );
    await reloaded.stop();
});

test("artifact cancellation rolls back its in-memory state when persistence fails", async (t) => {
    const storageDir = await createTestTempDirectory(
        "artifact-cancel-persist-failure",
    );
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const scheduled: Array<() => void> = [];
    const source = new MemoryArtifactEndpoint(Buffer.from("queued"));
    const target = new MemoryArtifactEndpoint(Buffer.alloc(0));
    const service = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        schedule: (task) => scheduled.push(task),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();
    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./queued.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/queued.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    assert.equal(scheduled.length, 1);

    const transfersDir = join(storageDir, "transfers");
    await rm(transfersDir, { force: true, recursive: true });
    await writeFile(transfersDir, "not a directory", "utf8");
    await assert.rejects(service.cancelTransfer(started.transfer.transferId));

    assert.equal(
        service.getTransfer(started.transfer.transferId).status,
        "queued",
    );
});

test("artifact share persists its payload lease and revoke closes it", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-share");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("share"));
    const service = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();

    const share = await service.createShare(
        { path: "./share.bin", workspace: "/workspace" },
        "source-a",
    );
    assert.equal(share.state, "active");
    assert.match(share.url, /^https:\/\/example\.test\/artifacts\/share\//u);
    assert.equal(service.listShares().length, 1);
    const revoked = await service.revokeShare(share.shareId);
    assert.equal(revoked.revoked, true);
    assert.deepEqual(source.closedPayloads, ["payload-1"]);
    assert.equal(service.listShares()[0]?.state, "revoked");
});

test("artifact share persists maxDownloads and completed download count across restart", async (t) => {
    const storageDir = await createTestTempDirectory(
        "artifact-share-download-count",
    );
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("share"));
    const options = {
        resolveEndpoint: resolver({ "source-a": source }),
        shareUrl: (token: string) =>
            `https://example.test/artifacts/share/${token}`,
        storageDir,
    };
    const first = new ArtifactService(options);
    await first.initialize();
    const share = await first.createShare(
        {
            maxDownloads: 2,
            path: "./share.bin",
            workspace: "/workspace",
        },
        "source-a",
    );
    const token = new URL(share.url).pathname.split("/").at(-1)!;
    await first.beginShareDownload(token);
    await first.finishShareDownload(token, true);
    assert.equal(first.listShares()[0]?.downloadCount, 1);
    assert.equal(first.listShares()[0]?.maxDownloads, 2);
    await first.stop();

    const reloaded = new ArtifactService(options);
    await reloaded.initialize();
    t.after(() => reloaded.stop());
    assert.equal(reloaded.listShares()[0]?.downloadCount, 1);
    assert.equal(reloaded.listShares()[0]?.maxDownloads, 2);
    assert.equal(reloaded.listShares()[0]?.state, "active");
});

test("artifact share reserves maxDownloads slots and releases a failed download", async (t) => {
    const storageDir = await createTestTempDirectory(
        "artifact-share-download-reservation",
    );
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("share"));
    const service = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();
    t.after(() => service.stop());
    const share = await service.createShare(
        {
            maxDownloads: 1,
            path: "./share.bin",
            workspace: "/workspace",
        },
        "source-a",
    );
    const token = new URL(share.url).pathname.split("/").at(-1)!;

    await service.beginShareDownload(token);
    await assert.rejects(
        service.beginShareDownload(token),
        (error: unknown) =>
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "artifact.shareExhausted",
    );
    await service.finishShareDownload(token, false);
    await service.beginShareDownload(token);
    await service.finishShareDownload(token, true);
    assert.equal(service.listShares()[0]?.state, "exhausted");
    assert.equal(service.listShares()[0]?.downloadCount, 1);
});

test("artifact share rolls back download quota state when persistence fails", async (t) => {
    const storageDir = await createTestTempDirectory(
        "artifact-share-download-persist-failure",
    );
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("share"));
    const service = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();
    t.after(() => service.stop());
    const share = await service.createShare(
        {
            maxDownloads: 1,
            path: "./share.bin",
            workspace: "/workspace",
        },
        "source-a",
    );
    const token = new URL(share.url).pathname.split("/").at(-1)!;
    await service.beginShareDownload(token);

    const sharesDir = join(storageDir, "shares");
    await rm(sharesDir, { force: true, recursive: true });
    await writeFile(sharesDir, "not a directory", "utf8");
    await assert.rejects(service.finishShareDownload(token, true));
    assert.deepEqual(
        {
            downloadCount: service.listShares()[0]?.downloadCount,
            state: service.listShares()[0]?.state,
        },
        { downloadCount: 0, state: "active" },
    );

    await rm(sharesDir, { force: true });
    await mkdir(sharesDir, { recursive: true });
    await service.beginShareDownload(token);
    await service.finishShareDownload(token, false);
});

test("artifact share persists only successful concurrent completion when another quota write fails", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-share-concurrent-persist");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("share"));
    const options = { resolveEndpoint: resolver({"source-a": source}), shareUrl: (token: string) => `https://example.test/artifacts/share/${token}`, storageDir };
    const service = new ArtifactService(options);
    await service.initialize();
    t.after(() => service.stop());
    const share = await service.createShare({maxDownloads:2,path:"./share.bin",workspace:"/workspace"},"source-a");
    const token = new URL(share.url).pathname.split("/").at(-1)!;
    await service.beginShareDownload(token);
    await service.beginShareDownload(token);
    const entered = new Deferred(), release = new Deferred();
    const persist = ArtifactRecordStore.prototype.persistShare;
    let fail = true;
    const injected = t.mock.method(ArtifactRecordStore.prototype, "persistShare", async function(this: ArtifactRecordStore, record: Parameters<ArtifactRecordStore["persistShare"]>[0]) {
        if (fail) { fail = false; entered.resolve(); await release.promise; throw new Error("quota persistence unavailable"); }
        await persist.call(this, record);
    });
    const first = service.finishShareDownload(token, true);
    const firstRejected = assert.rejects(first, /quota persistence unavailable/u);
    await entered.promise;
    const second = service.finishShareDownload(token, true);
    release.resolve();
    await firstRejected;
    await second;
    injected.mock.restore();
    assert.equal(service.listShares()[0]?.downloadCount, 1);
    assert.equal(service.listShares()[0]?.state, "active");
    await service.stop();
    const reloaded = new ArtifactService(options);
    await reloaded.initialize();
    t.after(() => reloaded.stop());
    assert.equal(reloaded.listShares()[0]?.downloadCount, 1);
    await reloaded.beginShareDownload(token);
    await reloaded.finishShareDownload(token, true);
    assert.equal(reloaded.listShares()[0]?.downloadCount, 2);
    assert.equal(reloaded.listShares()[0]?.state, "exhausted");
});

test("normal Artifact shutdown waits for completed downloads to persist before releasing quota", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-share-shutdown");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("share"));
    const options = { resolveEndpoint: resolver({ "source-a": source }), shareUrl: (token: string) => `https://example.test/artifacts/share/${token}`, storageDir };
    const service = new ArtifactService(options);
    await service.initialize();
    const share = await service.createShare({ maxDownloads: 1, path: "./share.bin", workspace: "/workspace" }, "source-a");
    const token = new URL(share.url).pathname.split("/").at(-1)!;
    await service.beginShareDownload(token);
    const entered = new Deferred();
    const release = new Deferred();
    const persist = ArtifactRecordStore.prototype.persistShare;
    const injected = t.mock.method(ArtifactRecordStore.prototype, "persistShare", async function (this: ArtifactRecordStore, record: Parameters<ArtifactRecordStore["persistShare"]>[0]) {
        entered.resolve();
        await release.promise;
        await persist.call(this, record);
    });
    const completed = service.finishShareDownload(token, true);
    await entered.promise;
    let stopped = false;
    const stopping = service.stop().then(() => { stopped = true; });
    try {
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(stopped, false, "normal shutdown must drain accepted completion");
    } finally {
        release.resolve();
        await Promise.all([completed, stopping]);
        injected.mock.restore();
    }
    const reloaded = new ArtifactService(options);
    await reloaded.initialize();
    t.after(() => reloaded.stop());
    assert.equal(reloaded.listShares()[0]?.downloadCount, 1);
    assert.equal(reloaded.listShares()[0]?.state, "exhausted");
    await assert.rejects(reloaded.beginShareDownload(token));
});

test("artifact share history bounds terminal records while preserving active shares", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-share-history");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("share"));
    const service = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
        terminalHistoryLimit: 2,
    });
    await service.initialize();

    const active = await service.createShare(
        { path: "./active.bin", workspace: "/workspace" },
        "source-a",
    );
    const terminalIds: string[] = [];
    for (const name of ["old-1.bin", "old-2.bin", "old-3.bin"]) {
        const share = await service.createShare(
            { path: `./${name}`, workspace: "/workspace" },
            "source-a",
        );
        terminalIds.push(share.shareId);
        await service.revokeShare(share.shareId);
    }

    const shares = service.listShares();
    assert.equal(
        shares.some(
            (share) =>
                share.shareId === active.shareId && share.state === "active",
        ),
        true,
    );
    assert.equal(
        shares.some((share) => share.shareId === terminalIds[0]),
        false,
    );
    assert.deepEqual(
        shares
            .filter((share) => share.state !== "active")
            .map((share) => share.shareId)
            .sort(),
        terminalIds.slice(-2).sort(),
    );
});

test("terminal share history preserves in-flight downloads until their reservation is released", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-share-active-history");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("share"));
    const service = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
        terminalHistoryLimit: 0,
    });
    await service.initialize();
    t.after(() => service.stop());
    const share = await service.createShare(
        { path: "./active.bin", workspace: "/workspace", maxDownloads: 1 },
        "source-a",
    );
    const token = new URL(share.url).pathname.split("/").at(-1)!;
    await service.beginShareDownload(token);
    await service.revokeShare(share.shareId);
    assert.equal(service.listShares()[0]?.state, "revoked");
    await service.finishShareDownload(token, false);
    assert.deepEqual(service.listShares(), []);
});

test("artifact transfer history bounds terminal records while preserving an in-flight transfer", async (t) => {
    const storageDir = await createTestTempDirectory(
        "artifact-transfer-history",
    );
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    let source: MemoryArtifactEndpoint = new MemoryArtifactEndpoint(
        Buffer.from("transfer"),
    );
    const target = new MemoryArtifactEndpoint(Buffer.alloc(0));
    const service = new ArtifactService({
        resolveEndpoint: (name) =>
            name === "source-a"
                ? source
                : name === "target-b"
                  ? target
                  : undefined,
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
        terminalHistoryLimit: 2,
    });
    await service.initialize();

    const terminalIds: string[] = [];
    for (let index = 1; index <= 3; index += 1) {
        const started = await service.startTransfer(
            {
                operation: "start",
                sourcePath: `./source-${index}.bin`,
                sourceWorkspace: "/source",
                targetInstance: "target-b",
                targetPath: `/target/${index}.bin`,
                targetWorkspace: "/target",
            },
            "source-a",
        );
        terminalIds.push(started.transfer.transferId);
        assert.equal(
            (await service.waitForTransfer(started.transfer.transferId)).status,
            "completed",
        );
    }

    const gate = new Deferred();
    source = new MemoryArtifactEndpoint(Buffer.from("active"), gate);
    const active = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./active.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/active.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    await waitForStatus(service, active.transfer.transferId, "preparing");

    const transfers = service.listTransfers();
    assert.equal(
        transfers.some(
            (transfer) =>
                transfer.transferId === active.transfer.transferId &&
                transfer.status === "preparing",
        ),
        true,
    );
    assert.equal(
        transfers.some((transfer) => transfer.transferId === terminalIds[0]),
        false,
    );
    assert.deepEqual(
        transfers
            .filter((transfer) => transfer.status === "completed")
            .map((transfer) => transfer.transferId)
            .sort(),
        terminalIds.slice(-2).sort(),
    );

    gate.resolve();
    await service.waitForTransfer(active.transfer.transferId);
});

test("completed transfer waiters resolve before zero-retention history is discarded", async (t) => {
    const storageDir = await createTestTempDirectory(
        "artifact-transfer-no-terminal-history",
    );
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const gate = new Deferred();
    const source = new MemoryArtifactEndpoint(Buffer.from("transfer"), gate);
    const target = new MemoryArtifactEndpoint(Buffer.alloc(0));
    const service = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
        terminalHistoryLimit: 0,
    });
    await service.initialize();
    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./source.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/source.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    const completed = service.waitForTransfer(started.transfer.transferId);

    gate.resolve();
    assert.equal((await completed).status, "completed");
    assert.deepEqual(service.listTransfers(), []);
});

test("expired share is closed and unavailable after restart", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-share-expired");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("expired"));
    const options = {
        resolveEndpoint: resolver({ "source-a": source }),
        shareUrl: (token: string) =>
            `https://example.test/artifacts/share/${token}`,
        storageDir,
    };
    const service = new ArtifactService(options);
    await service.initialize();
    const share = await service.createShare(
        { path: "./expired.bin", workspace: "/workspace" },
        "source-a",
    );
    await service.stop();

    const recordPath = join(storageDir, "shares", `${share.shareId}.json`);
    const record = JSON.parse(await readFile(recordPath, "utf8")) as {
        result: { expiresAtMs: number };
    };
    record.result.expiresAtMs = Date.now() - 1;
    await writeFile(recordPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });

    const restarted = new ArtifactService(options);
    await restarted.initialize();
    assert.equal(restarted.listShares()[0]?.state, "expired");
    assert.deepEqual(source.closedPayloads, ["payload-1"]);
    await assert.rejects(
        restarted.resolveShare(new URL(share.url).pathname.split("/").at(-1)!),
        (error: unknown) =>
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "artifact.shareExpired",
    );
});
test("artifact instance retirement revokes shares and queued transfers bound to the deleted generation", async (t) => {
    const storageDir = await createTestTempDirectory(
        "artifact-instance-retirement",
    );
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const scheduled: Array<() => void> = [];
    const source = new MemoryArtifactEndpoint(Buffer.from("source"));
    const other = new MemoryArtifactEndpoint(Buffer.from("other"));
    const target = new MemoryArtifactEndpoint(Buffer.alloc(0));
    const host = new MemoryArtifactEndpoint(Buffer.from("host"));
    const service = new ArtifactService({
        resolveEndpoint: (name, authorityInstance) => {
            if (name === "source-a") return source;
            if (name === "other") return other;
            if (name === "target-b") return target;
            if (
                name === "host" &&
                (authorityInstance === "source-a" ||
                    authorityInstance === "other")
            )
                return host;
            return undefined;
        },
        schedule: (task) => scheduled.push(task),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();

    const directShare = await service.createShare(
        { path: "./direct.bin", workspace: "/source" },
        "source-a",
    );
    const hostShare = await service.createShare(
        { instance: "host", path: "./host.bin", workspace: "/host" },
        "source-a",
    );
    const unrelatedShare = await service.createShare(
        { path: "./other.bin", workspace: "/other" },
        "other",
    );

    const sourceTransfer = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./source.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/source.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    const targetTransfer = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./other.bin",
            sourceWorkspace: "/other",
            targetInstance: "source-a",
            targetPath: "/source/incoming.bin",
            targetWorkspace: "/source",
        },
        "other",
    );
    const hostAuthorityTransfer = await service.startTransfer(
        {
            instance: "host",
            operation: "start",
            sourcePath: "./host.bin",
            sourceWorkspace: "/host",
            targetInstance: "target-b",
            targetPath: "/target/host.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    const unrelatedTransfer = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./other.bin",
            sourceWorkspace: "/other",
            targetInstance: "target-b",
            targetPath: "/target/other.bin",
            targetWorkspace: "/target",
        },
        "other",
    );
    assert.equal(scheduled.length, 4);

    await service.retireInstance("source-a");

    const shares = new Map(
        service.listShares().map((share) => [share.shareId, share.state]),
    );
    assert.equal(shares.get(directShare.shareId), "revoked");
    assert.equal(shares.get(hostShare.shareId), "revoked");
    assert.equal(shares.get(unrelatedShare.shareId), "active");
    assert.equal(
        service.getTransfer(sourceTransfer.transfer.transferId).status,
        "cancelled",
    );
    assert.equal(
        service.getTransfer(targetTransfer.transfer.transferId).status,
        "cancelled",
    );
    assert.equal(
        service.getTransfer(hostAuthorityTransfer.transfer.transferId).status,
        "cancelled",
    );
    assert.equal(
        service.getTransfer(unrelatedTransfer.transfer.transferId).status,
        "queued",
    );
});

test("artifact instance retirement aborts an in-flight transfer before waiting for terminal state", async (t) => {
    const storageDir = await createTestTempDirectory(
        "artifact-instance-retirement-active",
    );
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const gate = new Deferred();
    const source = new MemoryArtifactEndpoint(Buffer.from("blocked"), gate);
    const target = new MemoryArtifactEndpoint(Buffer.alloc(0));
    const service = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source, "target-b": target }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();
    const started = await service.startTransfer(
        {
            operation: "start",
            sourcePath: "./blocked.bin",
            sourceWorkspace: "/source",
            targetInstance: "target-b",
            targetPath: "/target/blocked.bin",
            targetWorkspace: "/target",
        },
        "source-a",
    );
    await source.openStarted.promise;

    const retirement = service.retireInstance("source-a");
    await source.openAborted.promise;
    await retirement;
    assert.equal(
        service.getTransfer(started.transfer.transferId).status,
        "cancelled",
    );
    assert.deepEqual(source.closedPayloads, []);
});

test("stop and re-initialize during createShare persist rolls back to revoked and closes payload", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-share-stop-reinit");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("stale-create"));
    const service = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();
    t.after(() => service.stop());

    const persisted = new Deferred(), resume = new Deferred();
    const realPersist = ArtifactRecordStore.prototype.persistShare;
    let pausedShareId = "";
    const mocked = t.mock.method(ArtifactRecordStore.prototype, "persistShare", async function (this: ArtifactRecordStore, record: Parameters<ArtifactRecordStore["persistShare"]>[0]) {
        await realPersist.call(this, record);
        if (pausedShareId === "" && record.result.state === "active") {
            pausedShareId = record.result.shareId;
            persisted.resolve();
            await resume.promise;
        }
    });
    const pending = service.createShare({ path: "./stale.bin", workspace: "/src" }, "source-a");
    await persisted.promise;
    await service.stop();
    await service.initialize();
    resume.resolve();
    try {
        await assert.rejects(pending, (err: unknown) => typeof err === "object" && err !== null && "code" in err && err.code === "control.instanceNotFound");
    } finally {
        mocked.mock.restore();
    }
    assert.deepEqual(source.closedPayloads, ["payload-1"]);
    const onDisk = JSON.parse(await readFile(join(storageDir, "shares", `${pausedShareId}.json`), "utf8")) as { payloadClosed: boolean; result: { state: string } };
    assert.equal(onDisk.result.state, "revoked");
    assert.equal(onDisk.payloadClosed, true);
    assert.equal(service.listShares().some((s) => s.state === "active"), false);
});

test("retiring an independent authority instance revokes shares and cancels transfers by UUID", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-authority-uuid");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const uuidA = "11111111-1111-4111-8111-111111111111", uuidB = "22222222-2222-4222-8222-222222222222";
    const uuidC1 = "33333333-3333-4333-8333-333333333331", uuidC2 = "33333333-3333-4333-8333-333333333332";
    const idsByName = new Map([["source-a", uuidA], ["target-b", uuidB], ["auth-c", uuidC1]]);
    const namesById = new Map([[uuidA, "source-a"], [uuidB, "target-b"], [uuidC1, "auth-c"]]);
    const scheduled: Array<() => void> = [];
    const source = new MemoryArtifactEndpoint(Buffer.from("payload"));
    const target = new MemoryArtifactEndpoint(Buffer.alloc(0));
    const service = new ArtifactService({
        resolveEndpoint: (name) => (name === "source-a" ? source : name === "target-b" ? target : undefined),
        resolveInstanceId: (name) => idsByName.get(name),
        resolveInstanceName: (id) => namesById.get(id),
        schedule: (task) => scheduled.push(task),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();
    t.after(() => service.stop());

    const share1 = await service.createShare({ instance: "source-a", path: "./a.bin", workspace: "/src" }, "auth-c");
    const transfer1 = await service.startTransfer(
        { instance: "source-a", operation: "start", sourcePath: "./a.bin", sourceWorkspace: "/src", targetInstance: "target-b", targetPath: "/dst/a.bin", targetWorkspace: "/dst" },
        "auth-c",
    );
    idsByName.set("auth-c", uuidC2);
    namesById.set(uuidC2, "auth-c");
    const share2 = await service.createShare({ instance: "source-a", path: "./b.bin", workspace: "/src" }, "auth-c");

    await service.retireInstance("auth-c", uuidC2);
    const statesAfterC2 = new Map(service.listShares().map((s) => [s.shareId, s.state]));
    assert.equal(statesAfterC2.get(share2.shareId), "revoked");
    assert.equal(statesAfterC2.get(share1.shareId), "active");
    assert.equal(service.getTransfer(transfer1.transfer.transferId).status, "queued");

    await service.retireInstance("auth-c", uuidC1);
    const statesAfterC1 = new Map(service.listShares().map((s) => [s.shareId, s.state]));
    assert.equal(statesAfterC1.get(share1.shareId), "revoked");
    assert.equal(service.getTransfer(transfer1.transfer.transferId).status, "cancelled");
});

test("createShare rollback persistence failure propagates error and retains revoked share", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-share-rollback-persist-fail");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("rollback-error"));
    const service = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();
    t.after(() => service.stop());

    const persisted = new Deferred(), resume = new Deferred();
    const realPersist = ArtifactRecordStore.prototype.persistShare;
    let firstPaused = false;
    const mocked = t.mock.method(ArtifactRecordStore.prototype, "persistShare", async function (this: ArtifactRecordStore, record: Parameters<ArtifactRecordStore["persistShare"]>[0]) {
        if (!firstPaused && record.result.state === "active") {
            firstPaused = true;
            await realPersist.call(this, record);
            persisted.resolve();
            await resume.promise;
            return;
        }
        if (record.result.state === "revoked") throw new Error("rollback persist failed");
        await realPersist.call(this, record);
    });
    const pending = service.createShare({ path: "./fail.bin", workspace: "/src" }, "source-a");
    await persisted.promise;
    await service.retireInstance("source-a");
    resume.resolve();
    try {
        await assert.rejects(pending, /rollback persist failed/u);
    } finally {
        mocked.mock.restore();
    }
    assert.deepEqual(source.closedPayloads, ["payload-1"]);
    assert.equal(service.listShares()[0]?.state, "revoked");
    // Re-initializing after write fault clears never revives the closed share as active.
    await service.stop();
    await service.initialize();
    assert.equal(service.listShares().some((s) => s.state === "active"), false);
});

test("initialize stale loadShares snapshot cannot revive a share revoked during rollback", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-share-stale-load");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("stale-snapshot"));
    const service = new ArtifactService({
        resolveEndpoint: resolver({ "source-a": source }),
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();
    t.after(() => service.stop());

    const activeWritten = new Deferred(), resumeCreate = new Deferred();
    const loadedStale = new Deferred(), resumeLoad = new Deferred();
    const closeStarted = new Deferred(), resumeClose = new Deferred();
    const origClose = source.closeArtifactPayload.bind(source);
    let pausedClose = false;
    source.closeArtifactPayload = async (id) => {
        if (!pausedClose) {
            pausedClose = true;
            closeStarted.resolve();
            await resumeClose.promise;
        }
        return await origClose(id);
    };
    const realPersist = ArtifactRecordStore.prototype.persistShare;
    const realLoad = ArtifactRecordStore.prototype.loadShares;
    let pausedPersist = false, pausedLoad = false;
    t.mock.method(ArtifactRecordStore.prototype, "persistShare", async function (this: ArtifactRecordStore, rec: Parameters<ArtifactRecordStore["persistShare"]>[0]) {
        await realPersist.call(this, rec);
        if (!pausedPersist && rec.result.state === "active") {
            pausedPersist = true;
            activeWritten.resolve();
            await resumeCreate.promise;
        }
    });
    t.mock.method(ArtifactRecordStore.prototype, "loadShares", async function (this: ArtifactRecordStore) {
        const rows = await realLoad.call(this);
        if (!pausedLoad && rows.length > 0) {
            pausedLoad = true;
            loadedStale.resolve();
            await resumeLoad.promise;
        }
        return rows;
    });

    const pendingCreate = service.createShare({ path: "./s.bin", workspace: "/src" }, "source-a");
    await activeWritten.promise;
    await service.stop();
    const pendingInit = service.initialize();
    await loadedStale.promise;
    resumeCreate.resolve();
    await closeStarted.promise;
    resumeLoad.resolve();
    resumeClose.resolve();
    await assert.rejects(pendingCreate);
    await pendingInit;

    assert.deepEqual(source.closedPayloads, ["payload-1"]);
    assert.equal(service.listShares()[0]?.state, "revoked");
});

test("transfer cancels when authority retires during initial persist, while stopped, or during verifying persist", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-transfer-r4-races");
    t.after(() => rm(storageDir, { force: true, recursive: true }));
    const source = new MemoryArtifactEndpoint(Buffer.from("hello-world"));
    const target = new MemoryArtifactEndpoint(Buffer.alloc(0));
    const liveIds = new Map([
        ["src-a", "11111111-1111-4111-8111-111111111111"],
        ["dst-b", "22222222-2222-4222-8222-222222222222"],
        ["auth-c", "33333333-3333-4333-8333-333333333333"],
    ]);
    let finishedCount = 0;
    const origFinish = target.finishArtifactReceive.bind(target);
    target.finishArtifactReceive = async (id) => { finishedCount += 1; return await origFinish(id); };
    const service = new ArtifactService({
        resolveEndpoint: resolver({ "src-a": source, "dst-b": target, "auth-c": source }),
        resolveInstanceId: (name) => liveIds.get(name),
        resolveInstanceName: (id) => [...liveIds.entries()].find(([, v]) => v === id)?.[0],
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir,
    });
    await service.initialize();
    t.after(() => service.stop());

    // 1. Authority retires during initial persistTransfer.
    const persistPaused = new Deferred(), resumePersist = new Deferred();
    const realPersist = ArtifactRecordStore.prototype.persistTransfer;
    let pauseFirstQueued = true;
    const persistMock = t.mock.method(ArtifactRecordStore.prototype, "persistTransfer", async function (this: ArtifactRecordStore, rec: Parameters<ArtifactRecordStore["persistTransfer"]>[0]) {
        await realPersist.call(this, rec);
        if (pauseFirstQueued && rec.record.status === "queued") {
            pauseFirstQueued = false;
            persistPaused.resolve();
            await resumePersist.promise;
        }
    });
    const pendingStart = service.startTransfer(
        { instance: "src-a", operation: "start", sourcePath: "./a.bin", sourceWorkspace: "/src", targetInstance: "dst-b", targetPath: "/dst/a.bin", targetWorkspace: "/dst" },
        "auth-c",
    );
    await persistPaused.promise;
    const oldAuthId = liveIds.get("auth-c")!;
    await service.retireInstance("auth-c", oldAuthId);
    liveIds.set("auth-c", "44444444-4444-4444-8444-444444444444");
    resumePersist.resolve();
    await assert.rejects(pendingStart);
    persistMock.mock.restore();
    assert.equal(finishedCount, 0);

    // 2. Retirement during verifying persist prevents finishArtifactReceive commit.
    const verifyingPaused = new Deferred(), resumeVerifying = new Deferred();
    const verifyMock = t.mock.method(ArtifactRecordStore.prototype, "persistTransfer", async function (this: ArtifactRecordStore, rec: Parameters<ArtifactRecordStore["persistTransfer"]>[0]) {
        await realPersist.call(this, rec);
        if (rec.record.status === "verifying") {
            verifyingPaused.resolve();
            await resumeVerifying.promise;
        }
    });
    const started = await service.startTransfer(
        { instance: "src-a", operation: "start", sourcePath: "./b.bin", sourceWorkspace: "/src", targetInstance: "dst-b", targetPath: "/dst/b.bin", targetWorkspace: "/dst" },
        "auth-c",
    );
    await verifyingPaused.promise;
    const retirePromise = service.retireInstance("auth-c", liveIds.get("auth-c")!);
    resumeVerifying.resolve();
    await retirePromise;
    verifyMock.mock.restore();
    assert.equal(finishedCount, 0);
    assert.equal(service.getTransfer(started.transfer.transferId).status, "cancelled");

    // 3. Authority replaced while stopped cancels recovered queued transfer before commit.
    const manualSchedule: Array<() => void> = [];
    const stoppedService = new ArtifactService({
        resolveEndpoint: resolver({ "src-a": source, "dst-b": target, "auth-c": source }),
        resolveInstanceId: (name) => liveIds.get(name),
        resolveInstanceName: (id) => [...liveIds.entries()].find(([, v]) => v === id)?.[0],
        schedule: (task) => { manualSchedule.push(task); },
        shareUrl: (token) => `https://example.test/artifacts/share/${token}`,
        storageDir: await createTestTempDirectory("artifact-transfer-r4-stopped-auth"),
    });
    await stoppedService.initialize();
    const queued = await stoppedService.startTransfer(
        { instance: "src-a", operation: "start", sourcePath: "./c.bin", sourceWorkspace: "/src", targetInstance: "dst-b", targetPath: "/dst/c.bin", targetWorkspace: "/dst" },
        "auth-c",
    );
    await stoppedService.stop();
    liveIds.set("auth-c", "55555555-5555-4555-8555-555555555555");
    await stoppedService.initialize();
    t.after(() => stoppedService.stop());
    assert.equal(stoppedService.getTransfer(queued.transfer.transferId).status, "cancelled");
    assert.equal(finishedCount, 0);
});
