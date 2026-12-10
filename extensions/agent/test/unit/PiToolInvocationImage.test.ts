import assert from "node:assert/strict";
import test from "node:test";

import {
    extractToolResultPresentation,
    type JsonValue,
} from "@portable-devshell/shared";

import {
    createPiToolDefinition,
    type PiToolInvocationSession,
    type ProjectedStructuredToolError,
} from "../../src/provider/pi/adapt/ToolInvocation.js";

const SAMPLE_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");

function createStubSession(result: JsonValue): PiToolInvocationSession {
    return {
        target: { instance: "local" },
        async callTool() {
            return result;
        },
    };
}

test("createPiToolDefinition passes through image content blocks alongside projected text without dumping base64", async () => {
    const structured = {
        files: [
            {
                images: [
                    {
                        bytes: 184_320,
                        height: 882,
                        imageRef: "a".repeat(64) + ".jpg",
                        mediaType: "image/jpeg",
                        originalBytes: 4_210_000,
                        originalHeight: 2160,
                        originalWidth: 3840,
                        resized: true,
                        width: 1568,
                    },
                ],
                mediaType: "image/png",
                path: "screenshots/ui.png",
                view: "image",
            },
        ],
    } satisfies JsonValue;

    const envelope = {
        content: [
            {
                data: SAMPLE_BASE64,
                mimeType: "image/jpeg",
                type: "image",
            },
        ],
        structuredContent: structured,
    } satisfies JsonValue;

    const tool = createPiToolDefinition(
        {
            description: "Read files",
            inputSchema: { properties: {}, type: "object" },
            name: "file_read",
        },
        createStubSession(envelope),
        new Map<string, ProjectedStructuredToolError>(),
    );

    const output = await tool.execute(
        "call-img-1",
        { files: [{ path: "screenshots/ui.png" }] },
        undefined,
        undefined,
        { model: { input: ["text", "image"] } } as never,
    );

    assert.equal(output.content.length, 2);
    assert.equal(output.content[0]?.type, "text");
    const text = (output.content[0] as { text: string; type: "text" }).text;
    assert.match(text, /file=screenshots\/ui\.png view=image mediaType=image\/png/u);
    assert.match(text, /image#1 mediaType=image\/jpeg size=1568x882 bytes=184320/u);
    assert.ok(!text.includes(SAMPLE_BASE64), "text block must not dump raw base64");

    assert.deepEqual(output.content[1], {
        data: SAMPLE_BASE64,
        mimeType: "image/jpeg",
        type: "image",
    });
    assert.deepEqual(output.details, structured);
});

test("createPiToolDefinition degrades to text metadata when the active model does not support image input", async () => {
    const structured = {
        files: [
            {
                images: [
                    {
                        bytes: 1024,
                        height: 100,
                        mediaType: "image/png",
                        width: 200,
                    },
                ],
                mediaType: "image/png",
                path: "diagram.png",
                view: "image",
            },
        ],
    } satisfies JsonValue;

    const envelope = {
        content: [
            {
                data: SAMPLE_BASE64,
                mimeType: "image/png",
                type: "image",
            },
        ],
        structuredContent: structured,
    } satisfies JsonValue;

    const tool = createPiToolDefinition(
        {
            description: "Read files",
            inputSchema: { properties: {}, type: "object" },
            name: "file_read",
        },
        createStubSession(envelope),
        new Map<string, ProjectedStructuredToolError>(),
    );

    const output = await tool.execute(
        "call-img-2",
        { files: [{ path: "diagram.png" }] },
        undefined,
        undefined,
        { model: { input: ["text"] } } as never,
    );

    assert.equal(output.content.length, 1);
    assert.equal(output.content[0]?.type, "text");
    const text = (output.content[0] as { text: string; type: "text" }).text;
    assert.match(text, /file=diagram\.png view=image/u);
    assert.match(text, /does not support image input/u);
    assert.deepEqual(output.details, structured);
});

test("createPiToolDefinition forwards image blocks from any multimodal extension tool", async () => {
    const envelope: JsonValue = {
        content: [
            { text: "Captured desktop frame", type: "text" },
            { data: SAMPLE_BASE64, mimeType: "image/png", type: "image" },
        ],
        structuredContent: { height: 720, width: 1280 },
    };

    const tool = createPiToolDefinition(
        {
            description: "Capture screen",
            inputSchema: { properties: {}, type: "object" },
            name: "computer_screenshot",
        },
        createStubSession(envelope),
        new Map<string, ProjectedStructuredToolError>(),
    );

    const output = await tool.execute("call-shot-1", {}, undefined, undefined, {} as never);
    assert.equal(output.content.length, 2);
    assert.equal(output.content[0]?.type, "text");
    assert.match(
        (output.content[0] as { text: string; type: "text" }).text,
        /Captured desktop frame/u,
    );
    assert.deepEqual(output.content[1], {
        data: SAMPLE_BASE64,
        mimeType: "image/png",
        type: "image",
    });
});

test("extractToolResultPresentation leaves plain tool results untouched", () => {
    const plain = { files: [{ content: "1:hello", path: "a.txt", view: "content" }] };
    const extracted = extractToolResultPresentation(plain);
    assert.equal(extracted.presented, false);
    assert.deepEqual(extracted.structured, plain);
    assert.deepEqual(extracted.images, []);
    assert.deepEqual(extracted.texts, []);
});

test("createPiToolDefinition preserves both text layer and page images for PDF view=image results", async () => {
    const structured: JsonValue = {
        files: [
            {
                content: "--- Page 1 / 4 ---\nArchitecture Overview",
                hasTextLayer: true,
                images: [
                    {
                        bytes: 42_000,
                        height: 1200,
                        mediaType: "image/png",
                        page: 1,
                        width: 900,
                    },
                ],
                mediaType: "application/pdf",
                pageCount: 4,
                pages: "1",
                path: "paper.pdf",
                view: "image",
            },
        ],
    };
    const envelope: JsonValue = {
        content: [{ data: SAMPLE_BASE64, mimeType: "image/png", type: "image" }],
        structuredContent: structured,
    };
    const tool = createPiToolDefinition(
        {
            description: "Read files",
            inputSchema: { properties: {}, type: "object" },
            name: "file_read",
        },
        createStubSession(envelope),
        new Map<string, ProjectedStructuredToolError>(),
    );
    const output = await tool.execute(
        "call-pdf-visual",
        { files: [{ path: "paper.pdf", selector: "1", view: "image" }] },
        undefined,
        undefined,
        { model: { input: ["text", "image"] } } as never,
    );
    assert.equal(output.content.length, 2);
    const text = (output.content[0] as { text: string; type: "text" }).text;
    assert.match(text, /Architecture Overview/u);
    assert.match(text, /image#1 page=1 mediaType=image\/png size=900x1200/u);
    assert.equal(output.content[1]?.type, "image");
});
