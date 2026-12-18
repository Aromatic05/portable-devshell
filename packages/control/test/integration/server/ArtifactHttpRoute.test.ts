import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import { HttpHost } from "@portable-devshell/mcp/testing";
import { requireTcpPort } from "../../../../../test/TestHttpSupport.ts";
import type {
    ArtifactPayloadDescriptor,
    JsonValue,
    MessageStream,
    WorkerArtifactApi,
} from "@portable-devshell/shared";
import { ArtifactHttpRoute, artifactShareRoute } from "../../../src/artifact/route/Http.ts";
import { ObjectRegistry } from "../../../src/object/Public.ts";

import { ArtifactService } from "../../../src/artifact/Service.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

class MemoryShareEndpoint implements WorkerArtifactApi {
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
    readonly closed: string[] = [];
    readonly #bytes: Buffer;

    constructor(bytes: Buffer) {
        this.#bytes = bytes;
    }

    async openArtifactPayload(): Promise<{
        descriptor: ArtifactPayloadDescriptor;
        expiresAtMs: number;
        payloadId: string;
    }> {
        return {
            descriptor: {
                mediaType: "application/octet-stream",
                name: 'result "final".bin',
                payloadBlake3: "a".repeat(64),
                payloadBytes: this.#bytes.length,
                type: "file",
            },
            expiresAtMs: Date.now() + 60_000,
            payloadId: "payload-1",
        };
    }

    async readArtifactPayload(input: { maxBytes: number; offsetBytes: number; payloadId: string }) {
        const chunk = this.#bytes.subarray(input.offsetBytes, input.offsetBytes + input.maxBytes);
        const nextOffsetBytes = input.offsetBytes + chunk.length;
        return {
            bytes: chunk,
            eof: nextOffsetBytes >= this.#bytes.length,
            ...(nextOffsetBytes >= this.#bytes.length ? {} : { nextOffsetBytes }),
            offsetBytes: input.offsetBytes,
            payloadId: input.payloadId,
            returnedBytes: chunk.length,
            totalBytes: this.#bytes.length,
        };
    }

    async closeArtifactPayload(payloadId: string): Promise<void> {
        this.closed.push(payloadId);
    }

    async beginArtifactReceive(): Promise<never> {
        throw new Error("not used");
    }

    async writeArtifactReceive(): Promise<never> {
        throw new Error("not used");
    }

    async finishArtifactReceive(): Promise<never> {
        throw new Error("not used");
    }

    async abortArtifactReceive(): Promise<void> {}
}

class BadSecondChunkEndpoint extends MemoryShareEndpoint {
    #reads = 0;

    override async readArtifactPayload(input: {
        maxBytes: number;
        offsetBytes: number;
        payloadId: string;
    }) {
        const chunk = await super.readArtifactPayload(input);
        this.#reads += 1;
        return this.#reads === 2 ? { ...chunk, offsetBytes: chunk.offsetBytes + 1 } : chunk;
    }
}

class BlockingFinalChunkEndpoint extends MemoryShareEndpoint {
    readonly readingFinal = deferred();
    readonly releaseFinal = deferred();
    readonly finishedFinal = deferred();
    #blocked = false;

    override async readArtifactPayload(input: {
        maxBytes: number;
        offsetBytes: number;
        payloadId: string;
    }) {
        const chunk = await super.readArtifactPayload(input);
        if (chunk.eof && !this.#blocked) {
            this.#blocked = true;
            this.readingFinal.resolve();
            await this.releaseFinal.promise;
            this.finishedFinal.resolve();
        }
        return chunk;
    }
}

async function fixture(
    t: TestContext,
    publicBaseUrl?: string,
    maxDownloads?: number,
    endpointOverride?: WorkerArtifactApi,
    onGet?: (response: ServerResponse) => void,
) {
    const storageDir = await createTestTempDirectory("artifact-http");
    const endpoint = endpointOverride ?? new MemoryShareEndpoint(Buffer.from("0123456789abcdef"));
    const server = new HttpHost({
        auth: { enabled: false, provider: "none" },
        listenHost: "127.0.0.1",
        listenPort: 0,
    });
    const objectRegistry = new ObjectRegistry();
    const service = new ArtifactService({
        objectRegistry,
        resolveEndpoint: (name) => (name === "source-a" ? endpoint : undefined),
        shareUrl: (token) => {
            const base = new URL(publicBaseUrl ?? "http://127.0.0.1");
            base.pathname = `${artifactShareRoute(base.toString())}/${token}`;
            return base.toString();
        },
        storageDir,
    });
    await service.initialize();
    const pendingDownloads = new Set<Promise<void>>();
    const waitForDownloads = async () => {
        await Promise.all([...pendingDownloads]);
    };
    new ArtifactHttpRoute(service, { publicBaseUrl }).install({
        registerRawRoute: (method, path, handler) =>
            server.registerRawRoute(method, path, async (request, response) => {
                if (method !== "get") return await handler(request, response);
                const done = deferred();
                pendingDownloads.add(done.promise);
                onGet?.(response);
                try {
                    await handler(request, response);
                } finally {
                    done.resolve();
                    pendingDownloads.delete(done.promise);
                }
            }),
    });
    await server.start();
    t.after(async () => {
        await server.stop();
        await service.stop();
        objectRegistry.dispose();
        await rm(storageDir, { force: true, recursive: true });
    });
    const port = requireTcpPort(server.address);
    const baseUrl = `http://127.0.0.1:${port}`;
    const share = await service.createShare(
        {
            instance: "source-a",
            ...(maxDownloads === undefined ? {} : { maxDownloads }),
            path: "./result.bin",
            workspace: "/workspace",
        },
        "source-a",
    );
    const token = new URL(share.url).pathname.split("/").at(-1)!;
    const downloadUrl = `${baseUrl}${artifactShareRoute(publicBaseUrl)}/${token}`;
    return { downloadUrl, endpoint, service, share, token, waitForDownloads };
}

test("artifact HTTP route serves GET and HEAD with safe download headers", async (t) => {
    const { downloadUrl, service, waitForDownloads } = await fixture(t);

    const head = await fetch(downloadUrl, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), "16");
    assert.equal(head.headers.get("accept-ranges"), "bytes");
    assert.equal(head.headers.get("cache-control"), "private, no-store");
    assert.equal(head.headers.get("referrer-policy"), "no-referrer");
    assert.equal(head.headers.get("x-content-type-options"), "nosniff");
    assert.match(String(head.headers.get("content-disposition")), /^attachment;/u);
    assert.equal(await head.text(), "");

    const fromSeq = service.snapshot().lastSeq + 1;
    const get = await fetch(downloadUrl);
    assert.equal(get.status, 200);
    assert.equal(await get.text(), "0123456789abcdef");

    await waitForDownloads();
    const events = await readArtifactEvents(service, fromSeq);
    assert.equal(events.filter((event) => event.type === "artifact.shareDownloaded").length, 1);
});

async function readArtifactEvents(
    service: ArtifactService,
    fromSeq: number,
): Promise<Array<{ type?: string }>> {
    const messages: Array<{ name?: string; payload?: JsonValue }> = [];
    const closeListeners: Array<() => void> = [];
    let closed = false;
    const stream = {
        async send(message?: { name?: string; payload?: JsonValue }) {
            messages.push(message ?? {});
            closed = true;
            for (const listener of closeListeners.splice(0)) queueMicrotask(listener);
        },
        onClose(listener: () => void) {
            if (closed) queueMicrotask(listener);
            else closeListeners.push(listener);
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

test("artifact HTTP route supports one byte range and rejects invalid or multiple ranges", async (t) => {
    const { downloadUrl } = await fixture(t);

    const range = await fetch(downloadUrl, { headers: { range: "bytes=4-9" } });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get("content-range"), "bytes 4-9/16");
    assert.equal(range.headers.get("content-length"), "6");
    assert.equal(await range.text(), "456789");

    const suffix = await fetch(downloadUrl, { headers: { range: "bytes=-4" } });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers.get("content-range"), "bytes 12-15/16");
    assert.equal(await suffix.text(), "cdef");

    const multiple = await fetch(downloadUrl, {
        headers: { range: "bytes=0-1,4-5" },
    });
    assert.equal(multiple.status, 416);
    assert.equal(multiple.headers.get("content-range"), "bytes */16");

    const outside = await fetch(downloadUrl, {
        headers: { range: "bytes=99-100" },
    });
    assert.equal(outside.status, 416);
    assert.equal(outside.headers.get("content-range"), "bytes */16");
});

test("artifact HTTP route aborts a corrupted later chunk without committing the download lease", async (t) => {
    const endpoint = new BadSecondChunkEndpoint(Buffer.alloc(512 * 1024 + 16, 0x5a));
    const { downloadUrl, service, waitForDownloads } = await fixture(t, undefined, 2, endpoint);

    const response = await fetch(downloadUrl);
    assert.equal(response.status, 200);
    await assert.rejects(response.arrayBuffer());
    await waitForDownloads();
    assert.equal(service.listShares()[0]?.downloadCount, 0);
    assert.equal(service.listShares()[0]?.state, "active");

    const retry = await fetch(downloadUrl);
    assert.equal(retry.status, 200);
    assert.equal((await retry.arrayBuffer()).byteLength, 512 * 1024 + 16);
    await waitForDownloads();
    assert.equal(service.listShares()[0]?.downloadCount, 1);
});

test(
    "artifact HTTP route releases quota on disconnect while the Worker read is still blocked",
    { timeout: 10_000 },
    async (t) => {
        const endpoint = new BlockingFinalChunkEndpoint(Buffer.from("complete file"));
        const closed = deferred();
        const { downloadUrl, service, waitForDownloads } = await fixture(
            t,
            undefined,
            1,
            endpoint,
            (response) => response.once("close", () => closed.resolve()),
        );
        const finish = t.mock.method(service, "finishShareDownload");
        const abort = new AbortController();
        const downloading = fetch(downloadUrl, { signal: abort.signal });
        const rejected = assert.rejects(downloading, { name: "AbortError" });
        try {
            await endpoint.readingFinal.promise;
            abort.abort();
            await rejected;
            // Observe the actual ServerResponse close, not just a client-local signal.
            await closed.promise;
            assert.equal(service.listShares()[0]?.downloadCount, 0);
            assert.equal(service.listShares()[0]?.state, "active");

            // The first read deliberately ignores cancellation and remains blocked
            // until after the retry has downloaded and committed the only slot.
            const retry = await fetch(downloadUrl, { signal: AbortSignal.timeout(5_000) });
            assert.equal(retry.status, 200);
            assert.equal(await retry.text(), "complete file");
            await waitForDownloads();
            assert.equal(service.listShares()[0]?.downloadCount, 1);
            assert.equal(service.listShares()[0]?.state, "exhausted");
        } finally {
            endpoint.releaseFinal.resolve();
        }
        await endpoint.finishedFinal.promise;
        // Allow the late read result to propagate before checking release calls.
        await setImmediate();
        await waitForDownloads();
        assert.deepEqual(
            finish.mock.calls.map(({ arguments: [, completed] }) => completed),
            [false, true],
        );
        assert.equal(service.listShares()[0]?.downloadCount, 1);
    },
);

test("artifact HTTP route enforces maxDownloads while HEAD, invalid ranges, and non-terminal Range chunks do not prematurely exhaust it", async (t) => {
    const { downloadUrl, service, share, waitForDownloads } = await fixture(t, undefined, 2);
    assert.equal(share.downloadCount, 0);
    assert.equal(share.maxDownloads, 2);

    const head = await fetch(downloadUrl, { method: "HEAD" });
    assert.equal(head.status, 200);
    const etag = head.headers.get("etag");
    assert.ok(etag && etag.startsWith('"blake3-'));
    assert.equal((await fetch(downloadUrl, { headers: { range: "bytes=99-100" } })).status, 416);
    assert.equal(service.listShares()[0]?.downloadCount, 0);

    // Resumed download across two byte ranges consumes only 1 download upon reaching EOF.
    const firstHalf = await fetch(downloadUrl, {
        headers: { "if-range": etag, range: "BYTES=0-3" },
    });
    assert.equal(firstHalf.status, 206);
    assert.equal(await firstHalf.text(), "0123");
    await waitForDownloads();
    assert.equal(service.listShares()[0]?.downloadCount, 0);
    assert.equal(service.listShares()[0]?.state, "active");

    const secondHalf = await fetch(downloadUrl, {
        headers: { "if-range": etag, range: "bytes=4-15" },
    });
    assert.equal(secondHalf.status, 206);
    assert.equal(await secondHalf.text(), "456789abcdef");
    await waitForDownloads();
    assert.equal(service.listShares()[0]?.downloadCount, 1);

    // Mismatched If-Range falls back to a full 200 OK download and consumes the final quota slot.
    const full = await fetch(downloadUrl, {
        headers: { "if-range": '"blake3-stale"', range: "bytes=0-3" },
    });
    assert.equal(full.status, 200);
    assert.equal(await full.text(), "0123456789abcdef");
    await waitForDownloads();
    assert.equal(service.listShares()[0]?.downloadCount, 2);
    assert.equal(service.listShares()[0]?.state, "exhausted");

    assert.equal((await fetch(downloadUrl)).status, 410);
    assert.equal((await fetch(downloadUrl, { method: "HEAD" })).status, 410);
});

test("artifact HTTP route returns 410 after explicit revocation and never exposes token in body", async (t) => {
    const { downloadUrl, service, share, token } = await fixture(t);
    await service.revokeShare(share.shareId);

    const response = await fetch(downloadUrl);
    assert.equal(response.status, 410);
    const body = await response.text();
    assert.doesNotMatch(body, new RegExp(token, "u"));
    assert.equal(response.headers.get("cache-control"), "private, no-store");
});

test("artifact HTTP route follows a publicBaseUrl path prefix", async (t) => {
    const { downloadUrl } = await fixture(t, "https://example.test/devshell");
    assert.match(downloadUrl, /\/devshell\/artifacts\/share\//u);
    const response = await fetch(downloadUrl);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "0123456789abcdef");
});

test("artifact HTTP route streams multi-chunk (>512 KiB) full and resumed Range downloads cleanly", async (t) => {
    const payload = Buffer.alloc(600 * 1024);
    for (let i = 0; i < payload.length; i += 1) {
        payload[i] = i & 0xff;
    }
    const endpoint = new MemoryShareEndpoint(payload);
    const { downloadUrl, service, waitForDownloads } = await fixture(t, undefined, 1, endpoint);

    const head = await fetch(downloadUrl, { method: "HEAD" });
    const etag = head.headers.get("etag")!;

    const part1 = await fetch(downloadUrl, {
        headers: { "if-range": etag, range: "bytes=0-550000" },
    });
    assert.equal(part1.status, 206);
    const buf1 = Buffer.from(await part1.arrayBuffer());
    assert.equal(buf1.length, 550_001);
    assert.equal(service.listShares()[0]?.downloadCount, 0);

    const part2 = await fetch(downloadUrl, {
        headers: { "if-range": etag, range: `bytes=550001-${payload.length - 1}` },
    });
    assert.equal(part2.status, 206);
    const buf2 = Buffer.from(await part2.arrayBuffer());
    assert.deepEqual(Buffer.concat([buf1, buf2]), payload);
    await waitForDownloads();
    assert.equal(service.listShares()[0]?.downloadCount, 1);
    assert.equal(service.listShares()[0]?.state, "exhausted");
});
