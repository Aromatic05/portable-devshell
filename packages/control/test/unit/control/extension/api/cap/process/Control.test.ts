import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionJsonValue } from "@portable-devshell/extension";

import { ExtensionProcessCapabilityControl } from "../../../../../../../src/extension/api/cap/process/index.ts";
import { ExtensionSandboxProcessBridge } from "../../../../../../../src/extension/sandbox/bridge/ProcessBridge.ts";

test("Extension processes capability refuses undeclared access before spawning", async () => {
    let spawns = 0;
    const capability = new ExtensionProcessCapabilityControl({
        allowed: false,
        extensionId: "example",
        generation: "g1",
        spawn() {
            spawns += 1;
            throw new Error("must not spawn");
        },
    });

    await assert.rejects(
        capability.start({ command: process.execPath }),
        /did not declare the processes capability/u,
    );
    assert.equal(spawns, 0);
});

test("Extension managed process owns structured messages, stdout, stderr, and exit lifetime", async () => {
    const capability = new ExtensionProcessCapabilityControl({
        allowed: true,
        extensionId: "example",
        generation: "g1",
    });
    const managed = await capability.start({
        args: [
            "-e",
            [
                "process.stdout.write('started\\n');",
                "process.stderr.write('ready\\n');",
                "process.on('message', (message) => {",
                "  if (message?.stop) process.exit(0);",
                "  process.send?.({ echoed: message });",
                "});",
            ].join("\n"),
        ],
        command: process.execPath,
        messages: true,
    });
    const stdout = new Promise<string>((resolve) => {
        const remove = managed.onStdout((chunk) => {
            remove();
            resolve(chunk);
        });
    });
    const stderr = new Promise<string>((resolve) => {
        const remove = managed.onStderr((chunk) => {
            remove();
            resolve(chunk);
        });
    });
    const response = new Promise<ExtensionJsonValue>((resolve) => {
        const remove = managed.onMessage((message) => {
            remove();
            resolve(message);
        });
    });

    await managed.send({ hello: "world" });
    assert.match(await stdout, /started/u);
    assert.match(await stderr, /ready/u);
    assert.deepEqual(await response, { echoed: { hello: "world" } });
    await managed.send({ stop: true });
    assert.deepEqual(await managed.closed, { code: 0 });
    await capability.closeAll();
});

test("Extension process start rejects when the executable cannot be spawned", async () => {
    const capability = new ExtensionProcessCapabilityControl({
        allowed: true,
        extensionId: "example",
        generation: "g1",
    });

    await assert.rejects(
        capability.start({ command: `${process.execPath}.missing` }),
        (error: unknown) =>
            error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT",
    );
    await capability.closeAll();
});

test("Extension managed process preserves early stdout and stderr until the first observer subscribes", async () => {
    const capability = new ExtensionProcessCapabilityControl({
        allowed: true,
        extensionId: "example",
        generation: "g1",
    });
    const managed = await capability.start({
        args: [
            "-e",
            [
                "process.stdout.write('early-out\\n');",
                "process.stderr.write('early-err\\n');",
                "setInterval(() => {}, 1000);",
            ].join("\n"),
        ],
        command: process.execPath,
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    const stdout = new Promise<string>((resolve) => {
        const remove = managed.onStdout((chunk) => {
            remove();
            resolve(chunk);
        });
    });
    const stderr = new Promise<string>((resolve) => {
        const remove = managed.onStderr((chunk) => {
            remove();
            resolve(chunk);
        });
    });

    assert.match(await stdout, /early-out/u);
    assert.match(await stderr, /early-err/u);
    await managed.terminate();
    await capability.closeAll();
});

test("Extension process generation cleanup terminates open processes and fences future starts", async () => {
    const capability = new ExtensionProcessCapabilityControl({
        allowed: true,
        extensionId: "example",
        generation: "g1",
    });
    const managed = await capability.start({
        args: ["-e", "setInterval(() => {}, 10_000);"],
        command: process.execPath,
    });

    await capability.closeAll();
    const exit = await managed.closed;
    assert.equal(exit.signal, "SIGTERM");
    await assert.rejects(
        capability.start({ command: process.execPath }),
        /processes capability is closed/u,
    );
});

test("Extension managed message process is reclaimed when its IPC channel disconnects", async () => {
    const capability = new ExtensionProcessCapabilityControl({
        allowed: true,
        extensionId: "example",
        generation: "g1",
    });
    const managed = await capability.start({
        args: ["-e", "process.disconnect(); setInterval(() => {}, 10_000);"],
        command: process.execPath,
        messages: true,
    });

    const exit = await managed.closed;
    assert.equal(exit.signal, "SIGTERM");
    await capability.closeAll();
});

test("Extension process defaults to a stable working directory when cwd is omitted", async () => {
    const observedCwds: Array<unknown> = [];
    const { spawn } = await import("node:child_process");
    const capability = new ExtensionProcessCapabilityControl({
        allowed: true,
        extensionId: "example",
        generation: "g1",
        spawn(command, args, options) {
            observedCwds.push(options.cwd);
            return spawn(command, [...args], options);
        },
    });
    const managed = await capability.start({
        args: ["-e", "process.exit(0);"],
        command: process.execPath,
    });
    assert.deepEqual(await managed.closed, { code: 0 });
    assert.equal(observedCwds.length, 1);
    assert.equal(typeof observedCwds[0], "string");
    assert.ok((observedCwds[0] as string).length > 0);
    await capability.closeAll();
});

test(
    "Extension managed process terminates grandchild processes via POSIX process group",
    { skip: process.platform === "win32" },
    async () => {
        const capability = new ExtensionProcessCapabilityControl({
            allowed: true,
            extensionId: "example",
            generation: "g1",
        });
        const managed = await capability.start({
            args: [
                "-e",
                [
                    "const { spawn } = require('node:child_process');",
                    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000);'], { stdio: 'ignore' });",
                    "process.stdout.write(String(child.pid) + '\\n');",
                    "setInterval(() => {}, 10000);",
                ].join("\n"),
            ],
            command: process.execPath,
        });
        const grandchildPid = Number(
            (
                await new Promise<string>((resolve) => {
                    const off = managed.onStdout((chunk) => {
                        off();
                        resolve(chunk);
                    });
                })
            ).trim(),
        );
        assert.ok(Number.isSafeInteger(grandchildPid) && grandchildPid > 0);
        await managed.terminate("SIGTERM");
        await capability.closeAll();
        const deadline = Date.now() + 1_000;
        let alive = true;
        while (Date.now() < deadline) {
            try {
                process.kill(grandchildPid, 0);
                await new Promise((r) => setTimeout(r, 20));
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ESRCH") {
                    alive = false;
                    break;
                }
                throw error;
            }
        }
        assert.equal(alive, false, `grandchild PID ${grandchildPid} leaked after terminate()`);
    },
);

test("ExtensionSandboxProcessBridge preserves normal bursts without dropping prefix and caps runaway floods with surrogate safety", async () => {
    const runBridge = async (chunks: readonly string[]) => {
        const sent: Array<{ chunk?: string; type: string }> = [];
        let emitStdout!: (chunk: string) => void;
        let resolveClosed!: (exit: { code?: number }) => void;
        const closed = new Promise<{ code?: number }>((r) => {
            resolveClosed = r;
        });
        const bridge = new ExtensionSandboxProcessBridge({
            acceptanceError: () => undefined,
            capability: {
                start: async () => ({
                    closed,
                    onMessage: () => () => undefined,
                    onStderr: () => () => undefined,
                    onStdout: (listener) => {
                        emitStdout = listener;
                        return () => undefined;
                    },
                    send: async () => {},
                    terminate: async () => {},
                }),
            },
            send: (message) => {
                sent.push(message as { chunk?: string; type: string });
            },
        });
        await bridge.start({ command: "burst" });
        for (const chunk of chunks) emitStdout(chunk);
        resolveClosed({ code: 0 });
        await new Promise((r) => setImmediate(r));
        bridge.releaseSubscriptions();
        return sent;
    };

    // Normal startup burst (160 KiB) preserves the initial readiness handshake completely.
    const handshake = '{"ready":true}\n';
    const normalSent = await runBridge([
        handshake,
        "A".repeat(48 * 1024),
        "B".repeat(48 * 1024),
        "C".repeat(64 * 1024),
    ]);
    const normalText = normalSent
        .filter((m) => m.type === "processStdout")
        .map((m) => m.chunk ?? "")
        .join("");
    assert.equal(normalText.startsWith(handshake), true);
    assert.equal(normalText.length, handshake.length + 160 * 1024);
    assert.equal(normalSent.at(-1)?.type, "processClosed");

    // Runaway 3 MiB flood of astral emoji is bounded to <= 1 MiB + 64 KiB and preserves UTF-16 surrogate pairs.
    const floodChunks = Array.from({ length: 192 }, () => "😀".repeat(8 * 1024));
    const floodSent = await runBridge(floodChunks);
    const floodStdout = floodSent.filter((m) => m.type === "processStdout");
    const totalForwarded = floodStdout.reduce((sum, m) => sum + (m.chunk?.length ?? 0), 0);
    assert.ok(
        totalForwarded <= (1024 + 64) * 1024,
        `expected bounded flood, got ${totalForwarded}`,
    );
    for (const msg of floodStdout) {
        const chunk = msg.chunk ?? "";
        assert.equal(
            Buffer.from(chunk, "utf8").toString("utf8"),
            chunk,
            "chunk must not split UTF-16 surrogate pair",
        );
    }
    assert.equal(floodSent.at(-1)?.type, "processClosed");
});
