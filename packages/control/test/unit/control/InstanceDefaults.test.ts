import assert from "node:assert/strict";
import test from "node:test";

import type { CliNativeCommandBinding } from "@portable-devshell/extension/cli";
import type { ControlInstanceConfig } from "@portable-devshell/shared";

import {
    isInstanceLive,
    resolveDefaultLocalInstance,
    resolveInstanceDefaults,
} from "../../../src/extension/InstanceDefaults.js";
import { createCliRouteModule } from "../../../src/extension/api/point/cli/Endpoint.js";
import {
    cliNativeCommandsSandboxCodec,
    createCliNativeSandboxBinding,
} from "../../../src/extension/api/point/cli/Sandbox.js";
import type { ExtensionPointSandboxBridge } from "../../../src/extension/registration/PointRegistry.js";
import { InstanceRegistry } from "../../../src/instance/Registry.js";

function mockInstance(input: {
    connectionState?: "connected" | "disconnected" | "failed";
    createdAt?: string;
    daemonState?: "running" | "starting" | "stale" | "stopped" | "failed";
    enabled?: boolean;
    name: string;
    provider: ControlInstanceConfig["provider"];
    ready?: boolean;
}) {
    return {
        config: {
            ...(input.createdAt === undefined
                ? {}
                : { createdAt: input.createdAt }),
            enabled: input.enabled ?? true,
            name: input.name,
            provider: input.provider,
        },
        supervision: {
            snapshot: () => ({
                connectionState:
                    input.connectionState ??
                    (input.daemonState === "running"
                        ? "connected"
                        : "disconnected"),
                daemonState: input.daemonState ?? "stopped",
                ready: input.ready ?? input.daemonState === "running",
            }),
        },
    } as never;
}

test("resolveDefaultLocalInstance prefers explicit default, then configured default, then live earliest createdAt", () => {
    const instances = new InstanceRegistry([
        mockInstance({
            createdAt: "2026-01-03T00:00:00.000Z",
            daemonState: "running",
            name: "local-newer",
            provider: "local",
        }),
        mockInstance({
            createdAt: "2026-01-01T00:00:00.000Z",
            daemonState: "stopped",
            name: "local-stopped-oldest",
            provider: "local",
        }),
        mockInstance({
            createdAt: "2026-01-02T00:00:00.000Z",
            daemonState: "running",
            name: "local-earlier",
            provider: "local",
        }),
        mockInstance({
            createdAt: "2025-12-01T00:00:00.000Z",
            daemonState: "running",
            name: "remote-ssh",
            provider: "ssh",
        }),
    ]);

    assert.deepEqual(
        resolveDefaultLocalInstance({
            configuredDefault: "local-newer",
            explicitDefault: "remote-ssh",
            instances,
        }),
        { defaultInstance: "remote-ssh" },
    );

    assert.deepEqual(
        resolveDefaultLocalInstance({
            configuredDefault: "local-newer",
            instances,
        }),
        { defaultInstance: "local-newer" },
    );

    assert.deepEqual(resolveDefaultLocalInstance({ instances }), {
        defaultInstance: "local-earlier",
    });

    // Missing or disabled configured default is reported explicitly rather than silently misrouted.
    assert.deepEqual(
        resolveDefaultLocalInstance({
            configuredDefault: "missing-instance",
            instances,
        }),
        { invalidConfiguredDefault: "missing-instance" },
    );
});

test("legacy instances without createdAt sort ahead of newly created stamped instances and tie-break by name", () => {
    const mixed = new InstanceRegistry([
        mockInstance({
            createdAt: "2026-01-01T00:00:00.000Z",
            daemonState: "running",
            name: "aaa-new-local",
            provider: "local",
        }),
        mockInstance({
            daemonState: "running",
            name: "zzz-legacy-local",
            provider: "local",
        }),
    ]);
    assert.deepEqual(resolveDefaultLocalInstance({ instances: mixed }), {
        defaultInstance: "zzz-legacy-local",
    });

    const multiLegacy = new InstanceRegistry([
        mockInstance({ daemonState: "running", name: "zeta-local", provider: "local" }),
        mockInstance({ daemonState: "running", name: "alpha-local", provider: "local" }),
    ]);
    assert.deepEqual(resolveDefaultLocalInstance({ instances: multiLegacy }), {
        defaultInstance: "alpha-local",
    });
});

test("isInstanceLive excludes stale and disconnected instances, and stopped locals remain unbound for root binding", () => {
    const staleOld = mockInstance({
        createdAt: "2025-01-01T00:00:00.000Z",
        daemonState: "stale",
        name: "local-stale",
        provider: "local",
        ready: false,
    });
    const disconnectedRunning = mockInstance({
        connectionState: "disconnected",
        createdAt: "2025-02-01T00:00:00.000Z",
        daemonState: "running",
        name: "local-unready",
        provider: "local",
        ready: false,
    });
    const healthyNew = mockInstance({
        createdAt: "2026-06-01T00:00:00.000Z",
        daemonState: "running",
        name: "local-ready",
        provider: "local",
        ready: true,
    });

    assert.equal(isInstanceLive(staleOld), false);
    assert.equal(isInstanceLive(disconnectedRunning), false);
    assert.equal(isInstanceLive(healthyNew), true);

    assert.deepEqual(
        resolveDefaultLocalInstance({
            instances: new InstanceRegistry([staleOld, disconnectedRunning, healthyNew]),
        }),
        { defaultInstance: "local-ready" },
    );

    // When no local instance is live, auto-selection returns unbound rather than a stopped instance.
    const allStopped = new InstanceRegistry([
        mockInstance({
            createdAt: "2026-01-01T00:00:00.000Z",
            daemonState: "stopped",
            name: "local-stopped",
            provider: "local",
        }),
    ]);
    assert.deepEqual(resolveDefaultLocalInstance({ instances: allStopped }), {});
});

test("resolveInstanceDefaults retains single enabled non-local fallback while propagating invalid configuredDefault", () => {
    const singleRemote = new InstanceRegistry([
        mockInstance({ daemonState: "running", name: "remote-box", provider: "ssh" }),
    ]);
    assert.deepEqual(resolveInstanceDefaults(undefined, singleRemote), {
        availableInstances: ["remote-box"],
        defaultInstance: "remote-box",
    });

    const multi = new InstanceRegistry([
        mockInstance({
            createdAt: "2026-01-05T00:00:00.000Z",
            daemonState: "running",
            name: "local-second",
            provider: "local",
        }),
        mockInstance({
            createdAt: "2026-01-01T00:00:00.000Z",
            daemonState: "running",
            name: "local-first",
            provider: "local",
        }),
    ]);
    assert.deepEqual(
        resolveInstanceDefaults(undefined, multi, {
            configuredDefault: "local-second",
        }),
        {
            availableInstances: ["local-first", "local-second"],
            defaultInstance: "local-second",
        },
    );
    assert.deepEqual(
        resolveInstanceDefaults(undefined, multi, {
            configuredDefault: "disabled-local",
        }),
        {
            availableInstances: ["local-first", "local-second"],
            invalidConfiguredDefault: "disabled-local",
        },
    );

    const stoppedLocals = new InstanceRegistry([
        mockInstance({ daemonState: "stopped", name: "stopped-a", provider: "local" }),
        mockInstance({ daemonState: "stale", name: "stale-b", provider: "local" }),
        mockInstance({ daemonState: "running", name: "unready-c", provider: "local", ready: false }),
    ]);
    assert.deepEqual(resolveInstanceDefaults(undefined, stoppedLocals), {
        availableInstances: ["stale-b", "stopped-a", "unready-c"],
    });
});

test("CLI endpoint and sandbox bridge forward invalidDefaultInstance without breaking explicit overrides", async () => {
    const instances = new InstanceRegistry([
        mockInstance({ daemonState: "running", name: "ready-a", provider: "local" }),
        mockInstance({ daemonState: "running", name: "ready-b", provider: "local" }),
    ]);

    const seen: Array<{
        availableInstances?: readonly string[];
        defaultInstance?: string;
        invalidDefaultInstance?: string;
    }> = [];

    const binding: CliNativeCommandBinding = async (_argv, invocation) => {
        seen.push({
            availableInstances: invocation.availableInstances,
            defaultInstance: invocation.defaultInstance,
            invalidDefaultInstance: invocation.invalidDefaultInstance,
        });
        return { kind: "text", text: "ok" };
    };

    const bridge: ExtensionPointSandboxBridge = {
        async invokeBinding(_pointId, _id, input, options) {
            return await cliNativeCommandsSandboxCodec.invokeBinding(
                binding,
                input,
                options?.signal ?? new AbortController().signal,
                {
                    codeDirectory: "/tmp/web",
                    extensionId: "web",
                    id: "web",
                    requestInterface: async () => undefined,
                },
            );
        },
    };

    const sandboxBinding = createCliNativeSandboxBinding(
        { kind: "command" },
        { codeDirectory: "/tmp/web", extensionId: "web", id: "web" },
        bridge,
    );

    const route = createCliRouteModule(
        {
            command: async (_commandId, argv, context) =>
                await sandboxBinding(argv, context),
            list: () => [],
        },
        {
            configuredDefault: () => "missing-local",
            instances,
        },
    );

    const cliContext = {
        peer: "cli",
        requestId: "req-1",
        signal: new AbortController().signal,
        subject: { kind: "local-owner" },
    } as never;

    const cliCommand = route.operations.find(
        (candidate) => candidate.name === "cliCommand",
    );
    assert.ok(cliCommand !== undefined);

    await cliCommand.handle(
        {
            id: "req-1",
            name: "cliCommand",
            payload: { argv: ["search", "hi"], commandId: "web" },
        },
        cliContext,
    );
    await cliCommand.handle(
        {
            id: "req-2",
            name: "cliCommand",
            payload: {
                argv: ["search", "hi"],
                commandId: "web",
                defaultInstance: "ready-b",
            },
        },
        cliContext,
    );

    assert.deepEqual(seen[0], {
        availableInstances: ["ready-a", "ready-b"],
        defaultInstance: undefined,
        invalidDefaultInstance: "missing-local",
    });
    assert.deepEqual(seen[1], {
        availableInstances: ["ready-a", "ready-b"],
        defaultInstance: "ready-b",
        invalidDefaultInstance: undefined,
    });
});
