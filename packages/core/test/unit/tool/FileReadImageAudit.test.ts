import assert from "node:assert/strict";
import test from "node:test";

import {
    extractToolResultPresentation,
    presentToolCallResult,
    type ArtifactImageMediaType,
    type JsonValue,
} from "@portable-devshell/shared";

import { round4Target } from "./Round4Harness.ts";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_BASE64 = PNG_BYTES.toString("base64");

test("file_read presentation images persist to ArtifactImageStore and audit stores only unwrapped structuredContent without base64", async (t) => {
    const h = await round4Target();
    t.after(() => h.close());

    const persisted: Array<{ bytes: Buffer; mediaType: ArtifactImageMediaType }> = [];
    const blake3 = "b".repeat(64);
    const imageRef = `${blake3}.png`;
    h.tool.setPresentationImagePersister(async (bytes, mediaType) => {
        persisted.push({ bytes, mediaType });
        return { blake3, imageRef };
    });

    h.runtime.hooks.registerExecute("file_read", async () =>
        presentToolCallResult(
            {
                files: [
                    {
                        images: [
                            {
                                bytes: PNG_BYTES.length,
                                height: 16,
                                mediaType: "image/png",
                                width: 32,
                            },
                        ],
                        mediaType: "image/png",
                        path: "ui/banner.png",
                        view: "image",
                    },
                ],
            },
            {
                content: [
                    {
                        data: PNG_BASE64,
                        mediaType: "image/png",
                        type: "image",
                    },
                ],
            },
        ),
    );

    const liveResult = await h.runtime.api.call(
        "round4",
        "file_read",
        { files: [{ path: "ui/banner.png" }] },
        { ctxId: "ctx-img", source: "mcp" },
    );

    assert.equal(persisted.length, 1);
    assert.deepEqual(persisted[0]?.bytes, PNG_BYTES);
    assert.equal(persisted[0]?.mediaType, "image/png");

    // Live caller gets the MCP outbound envelope with the native image block + stamped imageRef.
    const extracted = extractToolResultPresentation(liveResult);
    assert.equal(extracted.presented, true);
    assert.deepEqual(extracted.images, [{ data: PNG_BASE64, mimeType: "image/png" }]);
    const liveFiles = (extracted.structured as { files: Array<Record<string, JsonValue>> }).files;
    const liveImg = (liveFiles[0]?.images as Array<Record<string, JsonValue>>)[0];
    assert.equal(liveImg?.blake3, blake3);
    assert.equal(liveImg?.imageRef, imageRef);

    // Audit stores ONLY unwrapped structuredContent (with imageRef, zero base64 payload).
    const [audited] = await h.history.read({ includeOutput: true });
    assert.ok(audited !== undefined);
    const auditedJson = JSON.stringify(audited.output);
    assert.ok(
        !auditedJson.includes(PNG_BASE64),
        "Audit output must not persist base64 image payloads",
    );
    assert.deepEqual(audited.output, extracted.structured);
});

test("outbound Rewrite removing file_read image prevents persisting the original image and leaves no audit imageRef", async (t) => {
    const h = await round4Target();
    t.after(() => h.close());

    const persisted: Array<{ bytes: Buffer; mediaType: ArtifactImageMediaType }> = [];
    h.tool.setPresentationImagePersister(async (bytes, mediaType) => {
        persisted.push({ bytes, mediaType });
        return { blake3: "c".repeat(64), imageRef: `${"c".repeat(64)}.png` };
    });

    h.runtime.hooks.registerExecute("file_read", async () =>
        presentToolCallResult(
            {
                files: [
                    {
                        images: [
                            {
                                bytes: PNG_BYTES.length,
                                height: 16,
                                mediaType: "image/png",
                                width: 32,
                            },
                        ],
                        mediaType: "image/png",
                        path: "secrets/token.png",
                        view: "image",
                    },
                ],
            },
            {
                content: [{ data: PNG_BASE64, mediaType: "image/png", type: "image" }],
            },
        ),
    );

    // Outbound Rewrite strips the image block from the response.
    h.runtime.hooks.registerContributor(() => ({
        release() {},
        rewrites: [
            {
                hook: "dlp",
                id: "strip-image",
                rewrite(input) {
                    if (input.direction !== "outbound") return input.value;
                    const payload = input.value.payload as Record<string, JsonValue>;
                    return {
                        ...input.value,
                        payload: {
                            ...payload,
                            content: [{ text: "[image redacted]", type: "text" }],
                        },
                    };
                },
            },
        ],
    }));

    const liveResult = await h.runtime.api.call(
        "round4",
        "file_read",
        { files: [{ path: "secrets/token.png" }] },
        { ctxId: "ctx-redact", source: "mcp" },
    );

    assert.equal(
        persisted.length,
        0,
        "Redacted image must never be persisted to ArtifactImageStore",
    );
    const extracted = extractToolResultPresentation(liveResult);
    assert.deepEqual(extracted.images, []);
    const [audited] = await h.history.read({ includeOutput: true });
    assert.ok(audited !== undefined);
    const auditedFiles = (
        audited.output as { files: Array<{ images?: Array<Record<string, JsonValue>> }> }
    ).files;
    assert.equal(auditedFiles[0]?.images?.[0]?.imageRef, undefined);
    assert.equal(auditedFiles[0]?.images?.[0]?.blake3, undefined);
});

test("outbound Rewrite replacing or partially removing file_read images persists only surviving post-outbound images", async (t) => {
    const h = await round4Target();
    t.after(() => h.close());

    const secretBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    const publicBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02]);
    const redactedBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x99]);

    const persisted: Buffer[] = [];
    let seq = 0;
    h.tool.setPresentationImagePersister(async (bytes) => {
        persisted.push(bytes);
        seq += 1;
        const hash = String(seq).repeat(64).slice(0, 64);
        return { blake3: hash, imageRef: `${hash}.png` };
    });

    // Case 1: Partial removal (removes secret.png, keeps public.png)
    const unregisterExec1 = h.runtime.hooks.registerExecute("file_read", async () =>
        presentToolCallResult(
            {
                files: [
                    {
                        images: [
                            {
                                bytes: secretBytes.length,
                                height: 10,
                                mediaType: "image/png",
                                width: 10,
                            },
                        ],
                        mediaType: "image/png",
                        path: "secret.png",
                        view: "image",
                    },
                    {
                        images: [
                            {
                                bytes: publicBytes.length,
                                height: 10,
                                mediaType: "image/png",
                                width: 10,
                            },
                        ],
                        mediaType: "image/png",
                        path: "public.png",
                        view: "image",
                    },
                ],
            },
            {
                content: [
                    { data: secretBytes.toString("base64"), mediaType: "image/png", type: "image" },
                    { data: publicBytes.toString("base64"), mediaType: "image/png", type: "image" },
                ],
            },
        ),
    );

    const unregisterPartial = h.runtime.hooks.registerContributor(() => ({
        release() {},
        rewrites: [
            {
                hook: "dlp",
                id: "drop-first",
                rewrite(input) {
                    if (input.direction !== "outbound") return input.value;
                    const payload = input.value.payload as Record<string, JsonValue>;
                    const content = (payload.content as JsonValue[]).slice(1);
                    return { ...input.value, payload: { ...payload, content } };
                },
            },
        ],
    }));

    await h.runtime.api.call(
        "round4",
        "file_read",
        { files: [{ path: "secret.png" }, { path: "public.png" }] },
        { ctxId: "ctx-partial", source: "mcp" },
    );
    unregisterPartial();
    unregisterExec1();

    assert.equal(persisted.length, 1);
    assert.deepEqual(persisted[0], publicBytes);
    const [partialAudit] = await h.history.read({ ctxId: "ctx-partial", includeOutput: true });
    const partialFiles = (
        partialAudit?.output as { files: Array<{ images?: Array<Record<string, JsonValue>> }> }
    ).files;
    assert.equal(partialFiles[0]?.images?.[0]?.imageRef, undefined);
    assert.equal(partialFiles[1]?.images?.[0]?.imageRef, `${"1".repeat(64)}.png`);

    // Case 2: In-place replacement (blurs secretBytes -> redactedBytes)
    h.runtime.hooks.registerExecute("file_read", async () =>
        presentToolCallResult(
            {
                files: [
                    {
                        images: [
                            {
                                bytes: secretBytes.length,
                                height: 10,
                                mediaType: "image/png",
                                width: 10,
                            },
                        ],
                        mediaType: "image/png",
                        path: "blurred.png",
                        view: "image",
                    },
                ],
            },
            {
                content: [
                    { data: secretBytes.toString("base64"), mediaType: "image/png", type: "image" },
                ],
            },
        ),
    );

    const unregisterReplace = h.runtime.hooks.registerContributor(() => ({
        release() {},
        rewrites: [
            {
                hook: "dlp",
                id: "blur-image",
                rewrite(input) {
                    if (input.direction !== "outbound") return input.value;
                    const payload = input.value.payload as Record<string, JsonValue>;
                    return {
                        ...input.value,
                        payload: {
                            ...payload,
                            content: [
                                {
                                    data: redactedBytes.toString("base64"),
                                    mimeType: "image/png",
                                    type: "image",
                                },
                            ],
                        },
                    };
                },
            },
        ],
    }));

    await h.runtime.api.call(
        "round4",
        "file_read",
        { files: [{ path: "blurred.png" }] },
        { ctxId: "ctx-replace", source: "mcp" },
    );
    unregisterReplace();

    assert.equal(persisted.length, 2);
    assert.deepEqual(persisted[1], redactedBytes);
    const [replaceAudit] = await h.history.read({ ctxId: "ctx-replace", includeOutput: true });
    const replaceFiles = (
        replaceAudit?.output as { files: Array<{ images?: Array<Record<string, JsonValue>> }> }
    ).files;
    assert.equal(replaceFiles[0]?.images?.[0]?.imageRef, `${"2".repeat(64)}.png`);
});

test("outbound Review failure never persists file_read images to ArtifactImageStore", async (t) => {
    const h = await round4Target();
    t.after(() => h.close());

    let persistedCount = 0;
    h.tool.setPresentationImagePersister(async () => {
        persistedCount += 1;
        return { blake3: "d".repeat(64), imageRef: `${"d".repeat(64)}.png` };
    });

    h.runtime.hooks.registerExecute("file_read", async () =>
        presentToolCallResult(
            {
                files: [
                    {
                        images: [
                            {
                                bytes: PNG_BYTES.length,
                                height: 16,
                                mediaType: "image/png",
                                width: 32,
                            },
                        ],
                        mediaType: "image/png",
                        path: "blocked.png",
                        view: "image",
                    },
                ],
            },
            {
                content: [{ data: PNG_BASE64, mediaType: "image/png", type: "image" }],
            },
        ),
    );

    h.runtime.hooks.registerContributor(() => ({
        release() {},
        rewrites: [
            {
                hook: "dlp",
                id: "fail-outbound",
                rewrite(input) {
                    if (input.direction !== "outbound") return input.value;
                    throw new Error("blocked by outbound policy");
                },
            },
        ],
    }));

    await assert.rejects(() =>
        h.runtime.api.call(
            "round4",
            "file_read",
            { files: [{ path: "blocked.png" }] },
            { ctxId: "ctx-blocked", source: "mcp" },
        ),
    );
    assert.equal(persistedCount, 0);
});
