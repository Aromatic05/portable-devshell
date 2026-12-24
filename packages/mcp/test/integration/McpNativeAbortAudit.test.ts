import assert from "node:assert/strict";
import test from "node:test";
import {
    barrier,
    bounded,
    installWaitTool,
    resourceText,
    resourceUri,
} from "./AuthTransportRound4Support.ts";

test("round4 client abort mid-stream reaches leaf signal and records cancellation without poisoning another client", async (t) => {
    const entered = barrier();
    const aborted = barrier();
    const settled = barrier();
    const releaseLeaf = barrier();
    const f = await installWaitTool(t, async (_id, _input, _value, signal) => {
        assert.ok(signal);
        signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        entered.resolve();
        await releaseLeaf.promise;
        settled.resolve();
        signal.throwIfAborted();
        return { ok: true };
    });
    const peer = await f.issue("peer");
    const peerClient = await f.connect(peer.token);
    const streaming = f.nextStream();
    const controller = new AbortController();
    const pending = f.client!.callTool(
        { name: "beta_wait", arguments: { ctxId: f.ctxId } },
        { signal: controller.signal },
    );
    const failure = assert.rejects(pending);
    await bounded(entered.promise);
    await bounded(streaming);
    controller.abort(new Error("round4 remote caller cancelled"));
    await failure;
    try {
        await bounded(aborted.promise);
    } finally {
        releaseLeaf.resolve();
    }
    await bounded(settled.promise);
    assert.equal(
        resourceText((await peerClient.readResource({ uri: resourceUri })).contents[0]),
        "authenticated fixture resource",
    );
    await f.protocol.drain({ timeoutMs: 3_000 });
    const record = (await f.execution.readToolCalls({ ctxId: f.ctxId })).find(
        ({ toolName }) => toolName === "beta_wait",
    );
    t.diagnostic(
        JSON.stringify({
            status: record?.status,
            error: record?.error,
            failureStage: record?.failureStage,
            executionCompleted: record?.executionCompleted,
        }),
    );
    assert.equal(record?.status, "cancelled");
});
