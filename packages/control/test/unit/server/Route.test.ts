import assert from "node:assert/strict";
import test from "node:test";

import {
    createToolIngressHost,
    type ControlPortContext,
    type ToolCallIngressPort,
} from "@portable-devshell/shared";

import type { ArtifactService } from "../../../src/artifact/Service.ts";
import { InstanceRegistry } from "../../../src/instance/Registry.ts";
import type { OperationalOverviewApi } from "../../../src/overview/Api.ts";
import { ControlRouteRegistry } from "../../../src/server/Route.ts";

test("core status reports degraded Hosts separately from Control readiness", async () => {
    const routes = new ControlRouteRegistry({
        controlReady: () => true,
        controlDegradedServices: async () => ["mcpapp", "web", "extension:comment"],
        instances: new InstanceRegistry([]),
        overview: createTestOverview(),
        shutdown() {},
    });
    const control = routes.hosts().find((host) => host.host === "@control")!;
    const invoke = control.ports
        .find((port) => port.name === "object")!
        .operations.find((entry) => entry.name === "invoke")!.handle;
    const result = await invoke(
        { id: "status", name: "invoke", payload: { method: "status", path: "/control/server" } },
        createContext("@control"),
    );
    assert.equal((result as { ready: boolean }).ready, true);
    assert.equal((result as { degraded: boolean }).degraded, true);
    assert.deepEqual((result as { degradedServices: string[] }).degradedServices, [
        "mcpapp",
        "web",
        "extension:comment",
    ]);
    assert.equal("sandboxEnabled" in (result as Record<string, unknown>), false);
});

test("core status explicitly reports disabled extension sandbox", async () => {
    const routes = new ControlRouteRegistry({
        activeExtensions: () => ["comment"],
        instances: new InstanceRegistry([]),
        isRuntimeStale: () => true,
        overview: createTestOverview(),
        sandboxEnabled: false,
        shutdown() {},
    });
    const control = routes.hosts().find((host) => host.host === "@control")!;
    const invoke = control.ports
        .find((port) => port.name === "object")!
        .operations.find((entry) => entry.name === "invoke")!.handle;
    const result = await invoke(
        { id: "status", name: "invoke", payload: { method: "status", path: "/control/server" } },
        createContext("@control"),
    );
    assert.equal((result as { sandboxEnabled?: boolean }).sandboxEnabled, false);
    assert.equal((result as { runtimeStale?: boolean }).runtimeStale, true);
    assert.equal("memory" in (result as Record<string, unknown>), false);
    const withMemory = (await invoke(
        {
            id: "status-mem",
            name: "invoke",
            payload: { input: { includeMemory: true }, method: "status", path: "/control/server" },
        },
        createContext("@control"),
    )) as {
        memory?: {
            activeExtensions?: string[];
            heapUsedBytes: number;
            rssBytes: number;
        };
    };
    assert.ok(withMemory.memory !== undefined);
    assert.ok(withMemory.memory.rssBytes > 0);
    assert.ok(withMemory.memory.heapUsedBytes > 0);
    assert.deepEqual(withMemory.memory.activeExtensions, ["comment"]);
});

test("artifact.startTransfer accepts an explicit source instance", async () => {
    const calls: unknown[] = [];
    const artifactService = {
        async startTransfer(input: unknown, defaultInstance: string) {
            calls.push({ defaultInstance, input });
            return {
                operation: "start",
                transfer: {
                    createdAt: "2026-07-13T00:00:00.000Z",
                    source: { instance: defaultInstance, path: "./result.bin" },
                    status: "queued",
                    target: { instance: "target-b", path: "/tmp/result.bin" },
                    transferId: "transfer-1",
                    transferredBytes: 0,
                    updatedAt: "2026-07-13T00:00:00.000Z",
                },
            };
        },
    } as unknown as ArtifactService;
    const instances = new InstanceRegistry([]);
    const routes = new ControlRouteRegistry({
        artifact: artifactService,
        instances,
        overview: createTestOverview(),
        shutdown() {},
    });
    const control = routes.hosts().find((host) => host.host === "@control")!;
    const objectPort = control.ports.find((port) => port.name === "object")!;
    const handler = objectPort.operations.find((operation) => operation.name === "invoke")!.handle;

    const result = await handler(
        {
            id: "artifact-start",
            name: "invoke",
            payload: {
                input: {
                    instance: "source-a",
                    sourcePath: "./result.bin",
                    sourceWorkspace: "/source",
                    targetInstance: "target-b",
                    targetPath: "/tmp/result.bin",
                    targetWorkspace: "/tmp",
                },
                method: "transfer",
                path: "/extensions/artifact",
            },
        },
        createContext("@control"),
    );

    assert.equal((result as { transfer: { status: string } }).transfer.status, "queued");
    assert.deepEqual(calls, [
        {
            defaultInstance: "source-a",
            input: {
                instance: "source-a",
                operation: "start",
                sourcePath: "./result.bin",
                sourceWorkspace: "/source",
                targetInstance: "target-b",
                targetPath: "/tmp/result.bin",
                targetWorkspace: "/tmp",
            },
        },
    ]);
});

function createContext(host: string): ControlPortContext {
    return {
        afterReply() {},
        connectionId: "connection-1",
        sourceHost: "connection-1",
        host,
        peer: "cli",
        requestId: "request-1",
        signal: new AbortController().signal,
        subject: { id: "local-owner", kind: "local-owner" },
    };
}

test("native control tool.call admits a nonexistent original instance to host ingress", async () => {
    const calls: string[] = [];
    const toolCalls: ToolCallIngressPort = {
        async call(instance, toolName, input, context) {
            calls.push(instance);
            assert.equal(toolName, "file_read");
            assert.deepEqual(input, { path: "file.txt" });
            assert.equal(context.workspace, "/workspace");
            return { content: "read" };
        },
    };
    const dynamic = createToolIngressHost(toolCalls);
    const tool = dynamic.ports.filter((port) => port.name === "tool");
    assert.equal(tool.length, 1);
    assert.deepEqual(
        tool[0]!.operations.map((entry) => entry.name),
        ["call"],
    );
    assert.deepEqual(
        tool[0]!.streams!.map((entry) => entry.name),
        ["callStream"],
    );
    assert.deepEqual(
        await tool[0]!.operations[0]!.handle(
            {
                id: "call-unknown",
                name: "call",
                payload: {
                    toolName: "file_read",
                    input: { path: "file.txt" },
                    workspace: "/workspace",
                },
            },
            createContext("nonexistent"),
        ),
        { content: "read" },
    );
    assert.deepEqual(calls, ["nonexistent"]);
});

function createTestOverview(): OperationalOverviewApi {
    return {
        async read() {
            throw new Error("Operational overview is unused by route fixtures.");
        },
    };
}
