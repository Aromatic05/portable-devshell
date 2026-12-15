import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rm, symlink } from "node:fs/promises";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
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

test(
    "CLI handles a closed pipe without losing the command exit code",
    { skip: process.platform === "win32" },
    () => {
        const loader = new URL(
            "../../../mcp/test/RegisterWorkspacePackages.mjs",
            import.meta.url,
        ).href;
        const entry = fileURLToPath(new URL("../../src/app/Entry.ts", import.meta.url));
        const main = new URL("../../src/app/Main.ts", import.meta.url).href;
        const finite = `
            const { CliMain } = await import(${JSON.stringify(main)});
            CliMain.prototype.run = async () => {
                process.stdout.write("early output");
                await new Promise((resolve) => setImmediate(resolve));
                return 7;
            };
        `;
        for (const [args, redirect, expected] of [
            [[entry, "--version"], "", 0],
            [[entry, "--invalid-cli-argument"], "2>&1 >/dev/null", 2],
            [["--import", `data:text/javascript,${encodeURIComponent(finite)}`, entry], "", 7],
        ] as const) {
            // An actual Unix pipe, not the duplex socket used by Node spawn().
            // The shell no-op closes the read end before the CLI starts writing.
            const result = spawnSync(
                "bash",
                [
                    "-c",
                    `"$@" ${redirect} | :; exit "\${PIPESTATUS[0]}"`,
                    "cli-pipe",
                    process.execPath,
                    "--import",
                    "tsx",
                    "--import",
                    loader,
                    ...args,
                ],
                { encoding: "utf8", timeout: 20_000, windowsHide: true },
            );
            assert.equal(result.error, undefined);
            assert.equal(result.status, expected, result.stderr);
            assert.equal(result.stderr, "");
        }
    },
);

test(
    "CLI watch cleans up the subscription and connection on a closed pipe",
    { skip: process.platform === "win32" },
    () => {
        const loader = new URL(
            "../../../mcp/test/RegisterWorkspacePackages.mjs",
            import.meta.url,
        ).href;
        const entry = fileURLToPath(new URL("../../src/app/Entry.ts", import.meta.url));
        const fixture = `
const snapshot = { name: "demo-local", status: "ready", ready: true };
export const negotiateCliControl = async () => {};
export const createCliClients = () => ({
    cli: { async commands() { return []; } },
    runtime: () => ({
        async snapshot() { return { lastSeq: 1, snapshot }; },
        async refresh() { return { lastSeq: 2, snapshot }; },
        async subscribe() {
            if (process.env.TEST_CLOSE_BEFORE_SUBSCRIBE) return new Promise(() => {});
            let delivered = false;
            return {
                close() { process.stderr.write("subscription closed\\n"); },
                async nextEvent() {
                    if (delivered) return new Promise(() => {});
                    delivered = true;
                    await new Promise((resolve) => setTimeout(resolve, 100));
                    return {};
                },
            };
        },
    }),
    close() { process.stderr.write("client closed\\n"); },
});
`;
        const preload = `
import { registerHooks } from "node:module";
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === "../transport/Client.js" && context.parentURL?.endsWith("/app/Main.ts"))
            return { url: "data:text/javascript," + encodeURIComponent(${JSON.stringify(fixture)}), shortCircuit: true };
        return nextResolve(specifier, context);
    },
});
`;
        for (const [reader, early, expected] of [
            ["{ IFS= read -r line; }", false, "subscription closed\nclient closed\n"],
            [":", true, "client closed\n"],
        ] as const) {
            const result = spawnSync(
                "bash",
                [
                    "-c",
                    `"$@" | ${reader}; exit "\${PIPESTATUS[0]}"`,
                    "cli-watch",
                    process.execPath,
                    "--import", "tsx",
                    "--import", loader,
                    "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
                    entry, "watch", "status", "demo-local",
                ],
                {
                    encoding: "utf8", timeout: 20_000, windowsHide: true,
                    env: { ...process.env, TEST_CLOSE_BEFORE_SUBSCRIBE: early ? "1" : "" },
                },
            );
            assert.equal(result.error, undefined);
            assert.equal(result.status, 0, result.stderr);
            assert.equal(result.stderr, expected);
        }
    },
);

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
