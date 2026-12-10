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
    assert.deepEqual(extracted.images, [
        { data: PNG_BASE64, mimeType: "image/png" },
    ]);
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
