import assert from "node:assert/strict";
import test from "node:test";
import { CliRenderError } from "../../src/app/Failure.js";
import {
    executeControlLifecycle,
    renderControlStatus,
} from "../../src/command/control/server/Lifecycle.js";

test("restart of incompatible running Control offers recovery without stopping services", async () => {
    const calls: string[] = [];
    await assert.rejects(executeControlLifecycle({ kind: "control.restart" }, {
        controlNegotiated: false,
        async lifecycle() { return {
            async status() { calls.push("status"); return { running: true }; },
            async stop() { calls.push("stop"); },
            async start() { calls.push("start"); },
        }; },
        async negotiate() { throw new CliRenderError("control.protocolVersionMismatch", "Incompatible control protocol version: 0."); },
    } as never), (error: unknown) => {
        assert.ok(error instanceof CliRenderError);
        assert.equal(error.code, "control.protocolVersionMismatch");
        assert.match(error.message, /devshell stop/u);
        assert.match(error.message, /devshell start/u);
        assert.match(error.message, /devshell instance start <name>/u);
        assert.match(error.message, /Manual stop interrupts running Instances/u);
        return true;
    });
    assert.deepEqual(calls, ["status"]);
});

test("explicit no-sandbox is passed to the Control launch for start and restart", async () => {
    for (const kind of ["control.start", "control.restart"] as const) {
        const launches: unknown[] = [];
        const status = { running: false, instanceCount: 0 };
        await executeControlLifecycle({ kind, noSandbox: true }, {
            async lifecycle() { return {
                async status() { return status; },
                async stop() { return status; },
                async start(options: unknown) {
                    launches.push(options);
                    return { ...status, running: true };
                },
            }; },
            writeValue() {},
        } as never);
        assert.deepEqual(launches, [{ noSandbox: true }]);
    }
});

test("renderControlStatus shows sandbox disabled only when Control runs without sandbox", () => {
    assert.equal(
        renderControlStatus({ instanceCount: 1, pid: 42, running: true }),
        "control: running\npid: 42\ninstances: 1\n",
    );
    assert.equal(
        renderControlStatus({
            instanceCount: 1,
            pid: 42,
            running: true,
            sandboxEnabled: false,
        }),
        "control: running\npid: 42\ninstances: 1\nsandbox: disabled\n",
    );
    const rendered = renderControlStatus({
        instanceCount: 2,
        memory: {
            activeExtensions: ["comment"],
            arrayBuffersBytes: 2 * 1024 * 1024,
            externalBytes: 6 * 1024 * 1024,
            heapSizeLimitBytes: 4096 * 1024 * 1024,
            heapTotalBytes: 64 * 1024 * 1024,
            heapUsedBytes: 32 * 1024 * 1024,
            mallocedMemoryBytes: 4 * 1024 * 1024,
            rssBytes: 128 * 1024 * 1024,
        },
        pid: 42,
        running: true,
    });
    assert.match(rendered, /memory\.rss: 128\.0 MiB/u);
    assert.match(rendered, /memory\.heap: 32\.0 MiB \/ 64\.0 MiB/u);
    assert.match(rendered, /extensions\.active: comment/u);
});

test("restart preserves unrelated negotiation failures", async () => {
    const failure = new Error("socket unavailable");
    await assert.rejects(executeControlLifecycle({ kind: "control.restart" }, {
        controlNegotiated: false,
        async lifecycle() { return { async status() { return { running: true }; } }; },
        async negotiate() { throw failure; },
    } as never), (error) => error === failure);
});
