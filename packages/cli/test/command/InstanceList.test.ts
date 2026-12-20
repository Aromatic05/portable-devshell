import assert from "node:assert/strict";
import test from "node:test";

import { executeInstanceLifecycle } from "../../src/command/instance/lifecycle/Command.js";

test("instance list renders one Control catalog without crossing runtime incarnations", async (t) => {
    const entries = [
        {
            name: "local",
            enabled: true,
            incarnation: "first",
            snapshot: { name: "local", status: "ready", ready: true },
        },
        {
            name: "unregistered",
            enabled: true,
            snapshot: { name: "unregistered", status: "stopped", ready: false },
        },
        {
            name: "disabled",
            enabled: false,
            snapshot: { name: "disabled", status: "stopped", ready: false },
        },
    ];
    const listInstances = t.mock.fn(async () => entries);
    const runtime = t.mock.fn(() => assert.fail("a name lookup could read a replacement runtime"));
    const writeRecords = t.mock.fn();
    await executeInstanceLifecycle({ kind: "instance.list" }, {
        clients: { instance: { listInstances }, runtime },
        writeRecords,
    } as never);

    assert.equal(listInstances.mock.callCount(), 1);
    assert.equal(runtime.mock.callCount(), 0);
    assert.deepEqual(writeRecords.mock.calls[0].arguments, [
        entries,
        "local\tready\tready=true\nunregistered\tstopped\tready=false\ndisabled\tstopped\tready=false\n",
    ]);
});

test("instance cleanup CLI parses read-only listing and explicit named retry", async () => {
    const { parseInstanceCommand } = await import("../../src/command/instance/Parse.js");
    assert.deepEqual(parseInstanceCommand(["cleanup", "list"]), {
        kind: "instance.cleanup.list",
    });
    assert.deepEqual(parseInstanceCommand(["cleanup", "retry", "old-host"]), {
        kind: "instance.cleanup.retry",
        instance: "old-host",
    });
    assert.throws(() => parseInstanceCommand(["cleanup", "retry"]), /cleanup/u);

    const received: unknown[] = [];
    const calls: string[] = [];
    const debts = [
        {
            instance: "old-host",
            generationId: "prior-generation",
            state: "orphaned",
            guidance: "Inspect the old remote resource manually.",
        },
    ];
    const context = {
        clients: {
            instance: {
                async listCleanupDebts() {
                    calls.push("list");
                    return debts;
                },
                async retryCleanupDebt(name: string) {
                    calls.push("retry:" + name);
                    return debts;
                },
            },
        },
        writeJson(value: unknown) {
            received.push(value);
        },
    };
    await executeInstanceLifecycle({ kind: "instance.cleanup.list" }, context as never);
    await executeInstanceLifecycle(
        {
            kind: "instance.cleanup.retry",
            instance: "old-host",
        },
        context as never,
    );
    assert.deepEqual(calls, ["list", "retry:old-host"]);
    assert.deepEqual(received, [debts, debts]);
});
