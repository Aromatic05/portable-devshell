import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { asInstanceName, projectAgentModelToolResult } from "@portable-devshell/shared";

import { projectMcpModelOutput } from "../../../../mcp/src/protocol/call/ModelOutput.ts";
import { createTestInstance } from "../../../../mcp/test/ContextRuntime.ts";
import {
    realWorkerTestOptions,
    resolveTestWorkerBinary,
} from "../../../../../test/TestPlatformSupport.ts";

const workerBinary = resolveTestWorkerBinary();

test(
    "file_glob budgets unreached patterns without losing cursor-consuming paths",
    realWorkerTestOptions(workerBinary),
    async (t) => {
        assert.ok(workerBinary);
        const workspace = await mkdtemp(join(tmpdir(), "devshell-glob-projection-"));
        const instance = createTestInstance({
            name: asInstanceName("file-glob-projection"),
            homeDirectory: workspace,
            workerBinaryPath: workerBinary,
            env: { ...process.env, HOME: workspace },
        });
        t.after(async () => {
            await instance.close();
            await rm(workspace, { recursive: true, force: true });
        });
        const names = Array.from(
            { length: 50 },
            (_, i) => `file-${String(i).padStart(3, "0")}-${"x".repeat(153)}.txt`,
        );
        await mkdir(join(workspace, "many"));
        await Promise.all(names.map((name) => writeFile(join(workspace, "many", name), "")));
        const unreached = Array.from(
            { length: 220 },
            (_, i) => `./not-present/${"x".repeat(100)}${i}/**`,
        );
        await instance.start();
        const context = { source: "extension", workspace } as const;
        const result = await instance.runtime.execution.invokeInternal(
            "file_glob",
            {
                patterns: ["./many/*.txt", ...unreached],
                type: "file",
            },
            context,
        );
        type GlobPage = {
            entries: Array<{ path: string }>;
            nextCursor: string;
            unreachedPatterns: string[];
            omittedUnreachedPatterns: number;
        };
        const page = result as GlobPage;
        assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 5 * 1024);
        assert.ok(page.unreachedPatterns.length > 0);
        assert.ok(page.omittedUnreachedPatterns > 0);
        assert.equal(
            page.omittedUnreachedPatterns + page.unreachedPatterns.length,
            unreached.length,
        );
        assert.deepEqual(page.unreachedPatterns, unreached.slice(0, page.unreachedPatterns.length));

        const projected = projectMcpModelOutput("file_glob", result, {
            defaultTokens: 350,
        }) as GlobPage;
        assert.deepEqual(projected.entries, page.entries);
        assert.equal(projected.nextCursor, page.nextCursor);
        assert.equal(projected.unreachedPatterns, undefined);
        assert.equal(projected.omittedUnreachedPatterns, unreached.length);

        const text = projectAgentModelToolResult("file_glob", result, { maxCharacters: 6_000 });
        assert.ok(text.length <= 6_000);
        for (const rendered of [
            text,
            projectAgentModelToolResult("file_glob", result, { maxCharacters: 1_050 }),
        ]) {
            assert.ok(rendered.includes(`nextCursor=${page.nextCursor}`));
            assert.deepEqual(
                rendered.split("\n").filter((line) => line.startsWith("./many/")),
                page.entries.map((entry) => entry.path),
            );
        }

        const next = (await instance.runtime.execution.invokeInternal(
            "file_glob",
            { cursor: page.nextCursor },
            context,
        )) as GlobPage;
        assert.deepEqual(
            [...page.entries, ...next.entries].map((entry) => entry.path),
            names
                .slice(0, page.entries.length + next.entries.length)
                .map((name) => `./many/${name}`),
        );
        assert.ok(next.entries.length > 0);
    },
);
