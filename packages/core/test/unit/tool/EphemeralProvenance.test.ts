import assert from "node:assert/strict";
import test from "node:test";

import { asInstanceName } from "@portable-devshell/shared";
import { WorkerInstanceToolAudit } from "../../../src/toolcall/execution/record/Audit.js";

test("WorkerInstanceToolAudit exposes ephemeral caller-recorded provenance only by callIds lookup", async () => {
    const audit = new WorkerInstanceToolAudit({
        appendEvent: async () => undefined,
        toolCallHistory: {
            read: async () => [],
        } as never,
    });
    const scope = audit.createScope(
        "call-ephemeral-1",
        "bash_run",
        { command: "devshell browser open" },
        {
            ctxId: "ctx-pi",
            source: "mcp",
            workspace: "/repo",
        },
    );

    audit.trackEphemeralRunning(asInstanceName("local"), scope);

    // General Audit listing never exposes caller-recorded ephemeral calls.
    assert.deepEqual(await audit.read({ limit: 50 }), []);

    // Direct parentCallId provenance lookup finds the running call.
    const running = await audit.read({ callIds: ["call-ephemeral-1"], includeOutput: true });
    assert.equal(running.length, 1);
    assert.equal(running[0]?.callId, "call-ephemeral-1");
    assert.equal(running[0]?.source, "mcp");
    assert.equal(running[0]?.ctxId, "ctx-pi");
    assert.equal(running[0]?.status, "running");

    // Completing with a detached background task retains task provenance.
    audit.completeEphemeral("call-ephemeral-1", "process-bg-1");
    const detached = await audit.read({ callIds: ["call-ephemeral-1"], includeOutput: true });
    assert.equal(detached.length, 1);
    assert.equal(detached[0]?.status, "completed");
    assert.deepEqual(detached[0]?.output, { task: { id: "process-bg-1" } });

    // Completing a synchronous call removes it immediately.
    const syncScope = audit.createScope(
        "call-ephemeral-2",
        "bash_run",
        { command: "devshell --help" },
        {
            ctxId: "ctx-pi",
            source: "mcp",
            workspace: "/repo",
        },
    );
    audit.trackEphemeralRunning(asInstanceName("local"), syncScope);
    audit.completeEphemeral("call-ephemeral-2");
    assert.deepEqual(await audit.read({ callIds: ["call-ephemeral-2"], includeOutput: true }), []);
});
