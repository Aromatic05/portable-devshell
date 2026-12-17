import { projectCapabilityObjectToCli } from "@portable-devshell/extension/capability";
import assert from "node:assert/strict";
import test from "node:test";

import type { AgentHostRecord } from "../../src/builtin/host/AgentHost.ts";
import {
    agentCapability,
    createAgentCapabilityBinding,
    type AgentCapabilityRuntimePort,
    type AgentProviderCommandPort,
} from "../../src/builtin/AgentCapability.ts";

function invocation() {
    return {
        ctxId: "ctx-model",
        context: {
            async instanceReference() {
                return { current: true };
            },
        },
        instance: "worker-a",
        requestId: "model-agent",
        signal: new AbortController().signal,
        workspace: "/repo",
    };
}

function record(
    agentId: string,
    instance = "worker-a",
    workspace = "/repo",
): AgentHostRecord {
    return {
        agentId,
        provider: "pi",
        providerVersion: "1.0.0",
        state: "running",
        target: { instance: instance as never, workspace },
    };
}

function fixtures(events: string[]) {
    const records = new Map<string, AgentHostRecord>([
        ["mine", record("mine")],
        ["other", record("other", "worker-b", "/else")],
    ]);
    const runtime: AgentCapabilityRuntimePort = {
        async abort(value) {
            events.push(`abort:${(value as { agentId: string }).agentId}`);
        },
        async followUp(value) {
            events.push(`follow:${(value as { agentId: string }).agentId}`);
        },
        get(agentId) {
            return records.get(agentId);
        },
        list() {
            return [...records.values()];
        },
        async prompt(value) {
            events.push(`prompt:${(value as { agentId: string }).agentId}`);
        },
        async reload(value) {
            events.push(`reload:${(value as { agentId: string }).agentId}`);
        },
        async start(value, options) {
            events.push(`start:${JSON.stringify(value)}`);
            events.push(`parent:${options?.ctxId ?? "none"}`);
            const target = (value as { target: string }).target;
            const delimiter = target.indexOf(":");
            const created = record(
                "new",
                target.slice(0, delimiter),
                target.slice(delimiter + 1),
            );
            records.set(created.agentId, created);
            return created;
        },
        async steer(value) {
            events.push(`steer:${(value as { agentId: string }).agentId}`);
        },
        async stop(value) {
            const agentId = (value as { agentId: string }).agentId;
            events.push(`stop:${agentId}`);
            return records.get(agentId)!;
        },
        async waitForIdle(value) {
            events.push(`wait:${(value as { agentId: string }).agentId}`);
        },
    };
    const providers = {
        async list() {
            return [];
        },
    } as unknown as AgentProviderCommandPort;
    const binding = createAgentCapabilityBinding(runtime, providers);
    const cli = projectCapabilityObjectToCli(agentCapability.descriptor, binding, "model");
    return { binding, cli, providers, runtime };
}

test("Agent model start is pinned to the authoritative instance/workspace and rejects explicit targets", async () => {
    const events: string[] = [];
    const { cli } = fixtures(events);
    const result = await cli(["start", "--provider", "pi"], invocation());
    assert.equal(result.kind, "json");
    assert.equal(
        events[0],
        'start:{"provider":"pi","target":"worker-a:/repo"}',
    );
    assert.equal(events[1], "parent:ctx-model");
    await assert.rejects(
        cli(["start", "worker-b:/else"], invocation()),
        /does not accept an explicit target/u,
    );
    await assert.rejects(
        cli(["worker-b:/else"], invocation()),
        /does not accept an explicit target/u,
    );
});

test("Agent model lifecycle cannot control an Agent outside the current Context", async () => {
    const events: string[] = [];
    const { cli } = fixtures(events);
    const listed = await cli(["list"], invocation());
    assert.equal(listed.kind, "json");
    assert.deepEqual(listed.kind === "json" ? listed.value : undefined, [
        {
            agentId: "mine",
            provider: "pi",
            providerVersion: "1.0.0",
            state: "running",
            target: { instance: "worker-a", workspace: "/repo" },
        },
    ]);
    await assert.rejects(
        cli(["stop", "other"], invocation()),
        /unavailable in the current model Context/u,
    );
    assert.deepEqual(events, []);
});

test("Agent model message commands cannot reach an Agent outside the current Context", async () => {
    const events: string[] = [];
    const { cli } = fixtures(events);

    await assert.rejects(
        cli(["send", "other", "change the other workspace"], invocation()),
        /unavailable in the current model Context/u,
    );
    await assert.rejects(
        cli(["abort", "other"], invocation()),
        /unavailable in the current model Context/u,
    );
    assert.deepEqual(events, []);
});

test("Agent model start stops a runtime result returned outside the authoritative Context", async () => {
    const events: string[] = [];
    const { cli, runtime } = fixtures(events);
    runtime.start = async () => record("misrouted", "worker-b", "/else");

    await assert.rejects(
        cli(["start"], invocation()),
        /outside the authoritative model Context/u,
    );
    assert.deepEqual(events, ["stop:misrouted"]);
});

test("Agent model wait blocks through the scoped runtime idle boundary and hides native-only commands", async () => {
    const events: string[] = [];
    const { cli } = fixtures(events);
    assert.deepEqual(await cli(["wait", "mine"], invocation()), {
        kind: "json",
        value: {
            agentId: "mine",
            idle: true,
            webPath: "extensions/agent/",
        },
    });
    assert.deepEqual(events, ["wait:mine"]);
    await assert.rejects(
        cli(["web"], invocation()),
        /does not accept an explicit target/u,
    );
    await assert.rejects(
        cli(["provider", "install", "pi"], invocation()),
        /does not accept an explicit target|unexpected argument/u,
    );
});
