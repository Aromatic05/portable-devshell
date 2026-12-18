import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { asInstanceName, projectAgentModelToolResult } from "@portable-devshell/shared";

import { projectMcpModelOutput } from "../../../../mcp/src/protocol/call/ModelOutput.ts";
import { createTestInstance } from "../../../../mcp/test/ContextRuntime.ts";
import {
    realWorkerTestOptions,
    resolveTestWorkerBinary,
} from "../../../../../test/TestPlatformSupport.ts";

const workerBinary = resolveTestWorkerBinary();

async function startFileReadFixture(t: TestContext) {
    assert.ok(workerBinary);
    const workspace = await mkdtemp(join(tmpdir(), "devshell-file-read-"));
    const instance = createTestInstance({
        name: asInstanceName("file-read-projection"),
        homeDirectory: workspace,
        workerBinaryPath: workerBinary,
        env: { ...process.env, HOME: workspace },
    });
    t.after(async () => {
        await instance.close();
        await rm(workspace, { recursive: true, force: true });
    });
    await instance.start();
    const read = (files: Array<{ path: string; view: "raw" | "content"; selector: string }>) =>
        instance.runtime.execution.invokeInternal(
            "file_read",
            { files },
            { source: "extension", workspace },
        );
    return { read, workspace };
}

type ReadResult = { files: Array<{ content: string; nextSelector: string }> };

test(
    "raw file_read resumes at the first omitted line through both model projections",
    realWorkerTestOptions(workerBinary),
    async (t) => {
        const { read, workspace } = await startFileReadFixture(t);
        const lines = Array.from(
            { length: 400 },
            (_, i) => `${10_000 + i}: Row ${i + 1} ${"测".repeat(60)} ${"x".repeat(120)}`,
        );
        await writeFile(join(workspace, "raw.txt"), lines.join("\n"));
        const readRaw = (selector: string) => read([{ path: "./raw.txt", view: "raw", selector }]);

        const first = await readRaw("1:raw");
        assert.equal((first as ReadResult).files[0]?.nextSelector, "201:raw");
        const structured = projectMcpModelOutput("file_read", first) as ReadResult;
        const text = projectAgentModelToolResult("file_read", first, { maxCharacters: 18_000 });
        const textSelector = /nextSelector=(\S+); continue with file_read .* and view=raw/u.exec(
            text,
        )?.[1];
        assert.ok(textSelector, text);

        for (const [visible, selector] of [
            [structured.files[0]!.content.split("\n"), structured.files[0]!.nextSelector],
            [text.split("\n").filter((line) => /^\d{5}: Row /u.test(line)), textSelector],
        ] as const) {
            assert.ok(visible.length > 0 && visible.length < 200);
            assert.deepEqual(visible, lines.slice(0, visible.length));
            assert.equal(selector, `${visible.length + 1}-200:raw;next=201:raw`);
            const continued = ((await readRaw(selector)) as ReadResult).files[0]!;
            assert.equal(continued.content, lines.slice(visible.length, 200).join("\n"));
            assert.equal(continued.nextSelector, "201:raw");
        }
    },
);

test(
    "numbered Agent file_read advances through long lines without repeating context",
    realWorkerTestOptions(workerBinary),
    async (t) => {
        const { read, workspace } = await startFileReadFixture(t);
        const lines = Array.from({ length: 220 }, (_, i) =>
            JSON.stringify({ id: i + 1, message: "x".repeat(4_800) }),
        );
        await writeFile(join(workspace, "events.jsonl"), lines.join("\n"));
        const project = async (selector: string) =>
            projectAgentModelToolResult(
                "file_read",
                await read([{ path: "./events.jsonl", view: "content", selector }]),
            );

        const first = await project("1");
        assert.deepEqual(
            first.split("\n").filter((line) => /^\d+:/u.test(line)),
            [`1:${lines[0]}`],
        );
        const selector = /nextSelector=(\S+); continue with file_read/u.exec(first)?.[1];
        assert.ok(selector, first);
        const second = await project(selector);
        assert.deepEqual(
            second.split("\n").filter((line) => /^\d+:/u.test(line)),
            [`2:${lines[1]}`],
        );
        assert.equal(selector, "2-203:raw;next=204:raw");
        assert.match(second, /nextSelector=3-203:raw;next=204:raw;/u);
    },
);

test(
    "batch Agent raw file_read fits framing and continues after the last visible line in each file",
    realWorkerTestOptions(workerBinary),
    async (t) => {
        const { read, workspace } = await startFileReadFixture(t);
        const directory = `subdirectory-${"x".repeat(100)}`;
        await mkdir(join(workspace, directory));
        const fixtures = Array.from({ length: 12 }, (_, index) => ({
            path: `./${directory}/file-${index + 1}.txt`,
            lines: Array.from(
                { length: 220 },
                (_, i) => `FILE${index + 1}-LINE${i + 1} ${"x".repeat(40)}`,
            ),
        }));
        await Promise.all(
            fixtures.map(({ path, lines }) => writeFile(join(workspace, path), lines.join("\n"))),
        );

        const batch = await read(
            fixtures.map(({ path }) => ({ path, view: "raw", selector: "1:raw" })),
        );
        const text = projectAgentModelToolResult("file_read", batch);
        assert.ok(text.length <= 12_000);
        const sections = text.split("\n\n");
        assert.equal(sections.length, fixtures.length);
        const continuations = fixtures.map(({ path, lines }, index) => {
            const section = sections[index]!;
            assert.ok(section.startsWith(`file=${path} view=raw\n`));
            const visible = section
                .split("\n")
                .filter((line) => /^FILE\d+-LINE\d+ x{40}$/u.test(line));
            assert.ok(visible.length > 0 && visible.length < 200);
            assert.deepEqual(visible, lines.slice(0, visible.length));
            const selector = /nextSelector=(\S+); continue with file_read/u.exec(section)?.[1];
            assert.equal(selector, `${visible.length + 1}-200:raw;next=201:raw`);
            return {
                path,
                view: "raw" as const,
                selector,
                expected: lines.slice(visible.length, 200).join("\n"),
            };
        });

        const continued = (await read(
            continuations.map(({ path, view, selector }) => ({ path, view, selector })),
        )) as ReadResult;
        assert.deepEqual(
            continued.files.map(({ content, nextSelector }) => ({ content, nextSelector })),
            continuations.map(({ expected }) => ({ content: expected, nextSelector: "201:raw" })),
        );
    },
);
