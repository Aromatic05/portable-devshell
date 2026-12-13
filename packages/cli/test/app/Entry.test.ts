import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rm, symlink } from "node:fs/promises";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import test from "node:test";

import {
    flushWritableStream,
    isCliEntrypoint,
} from "../../src/app/Entry.js";
import { createTestTempDirectory } from "../../../../test/TestTempDirectory.js";

test("isCliEntrypoint compares the module URL with the platform-native argv path", () => {
    const argvPath = process.argv[1] ?? process.execPath;
    const moduleUrl = pathToFileURL(argvPath).href;

    assert.equal(isCliEntrypoint(moduleUrl, argvPath), true);
    assert.equal(
        isCliEntrypoint("file:///different-entry.js", argvPath),
        false,
    );
    assert.equal(isCliEntrypoint(moduleUrl, undefined), false);
});

test(
    "isCliEntrypoint resolves a Unix command symlink before comparing paths",
    { skip: process.platform === "win32" },
    async () => {
        const directory = await createTestTempDirectory("cli-entry");
        const commandPath = resolve(directory, "devshell");

        try {
            await symlink(process.execPath, commandPath);
            assert.equal(
                isCliEntrypoint(
                    pathToFileURL(process.execPath).href,
                    commandPath,
                ),
                true,
            );
        } finally {
            await rm(directory, { force: true, recursive: true });
        }
    },
);

test("flushWritableStream resolves only after queued chunks are flushed", async () => {
    const flushed: string[] = [];
    const stream = new Writable({
        write(chunk, _encoding, callback) {
            setTimeout(() => {
                flushed.push(chunk.toString());
                callback();
            }, 5);
        },
    });
    const payload = "x".repeat(200_000);

    stream.write(payload);
    await flushWritableStream(stream);

    assert.equal(flushed.join(""), payload);
});

test("flushWritableStream resolves instead of hanging when a write fails", async () => {
    const stream = new Writable({
        write(_chunk, _encoding, callback) {
            callback(new Error("broken pipe"));
        },
    });
    // Consumers of the real stdout/stderr streams see write failures through
    // the write callback; swallow the stream-level error event for this test.
    stream.on("error", () => {});

    stream.write("payload");
    await flushWritableStream(stream);
});

test("CLI version and topic help do not load Control or bundled extensions", () => {
    const loader = new URL(
        "../../../mcp/test/RegisterWorkspacePackages.mjs",
        import.meta.url,
    ).href;
    const main = new URL("../../src/app/Main.ts", import.meta.url).href;
    const result = spawnSync(
        process.execPath,
        [
            "--import",
            "tsx",
            "--import",
            loader,
            "--input-type=module",
            "--eval",
            `
import { registerHooks } from 'node:module';
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === '@portable-devshell/control' ||
            (specifier.startsWith('@portable-devshell/') && specifier.endsWith('-extension'))) {
            throw new Error('Unexpected startup import: ' + specifier);
        }
        return nextResolve(specifier, context);
    },
});
const { CliMain } = await import(${JSON.stringify(main)});
for (const args of [['--version'], ['doctor', '--help']]) {
    const status = await new CliMain().run(args);
    if (status !== 0) process.exit(status);
}
`,
        ],
        { encoding: "utf8", timeout: 20_000, windowsHide: true },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /devshell \d+\.\d+\.\d+/u);
    assert.match(result.stdout, /doctor/u);
});
