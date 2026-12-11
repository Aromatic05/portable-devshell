import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { asInstanceName, projectAgentModelToolResult } from "@portable-devshell/shared";

import { projectMcpModelOutput } from "../../../../mcp/src/protocol/call/ModelOutput.ts";
import { createTestInstance } from "../../../../mcp/test/ContextRuntime.ts";
import { realWorkerTestOptions, resolveTestWorkerBinary } from "../../../../../test/TestPlatformSupport.ts";

const workerBinary = resolveTestWorkerBinary();

test("raw file_read resumes at the first omitted line through both model projections",
    realWorkerTestOptions(workerBinary), async (t) => {
        assert.ok(workerBinary);
        const workspace = await mkdtemp(join(tmpdir(), "devshell-raw-file-read-"));
        const instance = createTestInstance({
            name: asInstanceName("raw-file-read-projection"),
            homeDirectory: workspace,
            workerBinaryPath: workerBinary,
            env: { ...process.env, HOME: workspace },
        });
        t.after(async () => {
            await instance.close();
            await rm(workspace, { recursive: true, force: true });
        });
        const lines = Array.from({ length: 400 }, (_, i) =>
            `${10_000 + i}: Row ${i + 1} ${"测".repeat(60)} ${"x".repeat(120)}`,
        );
        await writeFile(join(workspace, "raw.txt"), lines.join("\n"));
        await instance.start();
        const read = (selector: string) => instance.runtime.execution.invokeInternal("file_read", {
            files: [{ path: "./raw.txt", view: "raw", selector }],
        }, { source: "extension", workspace });

        type ReadResult = { files: Array<{ content: string; nextSelector: string }> };
        const first = await read("1:raw");
        assert.equal((first as ReadResult).files[0]?.nextSelector, "201:raw");
        const structured = projectMcpModelOutput("file_read", first) as ReadResult;
        const text = projectAgentModelToolResult("file_read", first, { maxCharacters: 18_000 });
        const textSelector = /nextSelector=(\S+); continue with file_read .* and view=raw/u.exec(text)?.[1];
        assert.ok(textSelector, text);

        for (const [visible, selector] of [
            [structured.files[0]!.content.split("\n"), structured.files[0]!.nextSelector],
            [text.split("\n").filter((line) => /^\d{5}: Row /u.test(line)), textSelector],
        ] as const) {
            assert.ok(visible.length > 0 && visible.length < 200);
            assert.deepEqual(visible, lines.slice(0, visible.length));
            assert.equal(selector, `${visible.length + 1}-200:raw;next=201:raw`);
            const continued = (await read(selector) as ReadResult).files[0]!;
            assert.equal(continued.content, lines.slice(visible.length, 200).join("\n"));
            assert.equal(continued.nextSelector, "201:raw");
        }
    },
);
