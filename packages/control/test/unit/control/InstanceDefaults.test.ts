import assert from "node:assert/strict";
import test from "node:test";

import {
    defineCapabilityObject,
    projectCapabilityObjectToCli,
} from "@portable-devshell/extension/capability";
import type { ControlInstanceConfig } from "@portable-devshell/shared";

import {
    isInstanceLive,
    resolveDefaultLocalInstance,
    resolveInstanceDefaults,
} from "../../../src/extension/InstanceDefaults.js";
import { createCliRouteModule } from "../../../src/extension/api/point/cli/Endpoint.js";
import {
    capabilityObjectsSandboxCodec,
    createCapabilityObjectSandboxBinding,
} from "../../../src/extension/api/point/capability/index.js";
import type { ExtensionPointSandboxBridge } from "../../../src/extension/registration/PointRegistry.js";
import { InstanceRegistry } from "../../../src/instance/Registry.js";

interface MockSpec {
    connectionState?: "connected" | "disconnected" | "failed";
    createdAt?: string;
    daemonState?: "running" | "starting" | "stale" | "stopped" | "failed";
    enabled?: boolean;
    name: string;
    provider?: ControlInstanceConfig["provider"];
    ready?: boolean;
}

const mockInstance = (s: MockSpec) =>
    ({
        config: {
            ...(s.createdAt === undefined ? {} : { createdAt: s.createdAt }),
            enabled: s.enabled ?? true,
            name: s.name,
            provider: s.provider ?? "local",
        },
        supervision: {
            snapshot: () => ({
                connectionState:
                    s.connectionState ??
                    (s.daemonState === "running" ? "connected" : "disconnected"),
                daemonState: s.daemonState ?? "stopped",
                ready: s.ready ?? s.daemonState === "running",
            }),
        },
    }) as never;

const reg = (specs: readonly MockSpec[]) => new InstanceRegistry(specs.map(mockInstance));

test("isInstanceLive and resolveDefaultLocalInstance honor precedence, legacy sorting, and live gating", () => {
    const staleOld = mockInstance({
        createdAt: "2025-01-01T00:00:00.000Z",
        daemonState: "stale",
        name: "local-stale",
        ready: false,
    });
    const unready = mockInstance({
        connectionState: "disconnected",
        createdAt: "2025-02-01T00:00:00.000Z",
        daemonState: "running",
        name: "local-unready",
        ready: false,
    });
    const readyNew = mockInstance({
        createdAt: "2026-06-01T00:00:00.000Z",
        daemonState: "running",
        name: "local-ready",
        ready: true,
    });
    for (const [inst, expected] of [
        [staleOld, false],
        [unready, false],
        [readyNew, true],
    ] as const) {
        assert.equal(isInstanceLive(inst), expected);
    }

    const base = reg([
        { createdAt: "2026-01-03T00:00:00.000Z", daemonState: "running", name: "local-newer" },
        {
            createdAt: "2026-01-01T00:00:00.000Z",
            daemonState: "stopped",
            name: "local-stopped-oldest",
        },
        { createdAt: "2026-01-02T00:00:00.000Z", daemonState: "running", name: "local-earlier" },
        {
            createdAt: "2025-12-01T00:00:00.000Z",
            daemonState: "running",
            name: "remote-ssh",
            provider: "ssh",
        },
    ]);
    const cases: Array<
        [
            Parameters<typeof resolveDefaultLocalInstance>[0],
            ReturnType<typeof resolveDefaultLocalInstance>,
        ]
    > = [
        [
            { configuredDefault: "local-newer", explicitDefault: "remote-ssh", instances: base },
            { defaultInstance: "remote-ssh" },
        ],
        [{ configuredDefault: "local-newer", instances: base }, { defaultInstance: "local-newer" }],
        [{ instances: base }, { defaultInstance: "local-earlier" }],
        [
            { configuredDefault: "missing-instance", instances: base },
            { invalidConfiguredDefault: "missing-instance" },
        ],
        [
            {
                instances: reg([
                    {
                        createdAt: "2026-01-01T00:00:00.000Z",
                        daemonState: "running",
                        name: "aaa-new",
                    },
                    { daemonState: "running", name: "zzz-legacy" },
                ]),
            },
            { defaultInstance: "zzz-legacy" },
        ],
        [
            {
                instances: reg([
                    { daemonState: "running", name: "zeta-local" },
                    { daemonState: "running", name: "alpha-local" },
                ]),
            },
            { defaultInstance: "alpha-local" },
        ],
        [
            { instances: new InstanceRegistry([staleOld, unready, readyNew]) },
            { defaultInstance: "local-ready" },
        ],
        [
            {
                instances: reg([
                    {
                        createdAt: "2026-01-01T00:00:00.000Z",
                        daemonState: "stopped",
                        name: "local-stopped",
                    },
                ]),
            },
            {},
        ],
    ];
    for (const [input, expected] of cases)
        assert.deepEqual(resolveDefaultLocalInstance(input), expected);
});

test("resolveInstanceDefaults retains single non-local fallback and propagates invalid configuredDefault", () => {
    const multi = reg([
        { createdAt: "2026-01-05T00:00:00.000Z", daemonState: "running", name: "local-second" },
        { createdAt: "2026-01-01T00:00:00.000Z", daemonState: "running", name: "local-first" },
    ]);
    const cases: Array<
        [
            InstanceRegistry,
            { configuredDefault?: string } | undefined,
            ReturnType<typeof resolveInstanceDefaults>,
        ]
    > = [
        [
            reg([{ daemonState: "running", name: "remote-box", provider: "ssh" }]),
            undefined,
            { availableInstances: ["remote-box"], defaultInstance: "remote-box" },
        ],
        [
            multi,
            { configuredDefault: "local-second" },
            {
                availableInstances: ["local-first", "local-second"],
                defaultInstance: "local-second",
            },
        ],
        [
            multi,
            { configuredDefault: "disabled-local" },
            {
                availableInstances: ["local-first", "local-second"],
                invalidConfiguredDefault: "disabled-local",
            },
        ],
        [
            reg([
                { daemonState: "stopped", name: "stopped-a" },
                { daemonState: "stale", name: "stale-b" },
                { daemonState: "running", name: "unready-c", ready: false },
            ]),
            undefined,
            { availableInstances: ["stale-b", "stopped-a", "unready-c"] },
        ],
    ];
    for (const [instances, opts, expected] of cases) {
        assert.deepEqual(resolveInstanceDefaults(undefined, instances, opts), expected);
    }
});

test("CLI endpoint and capability sandbox bridge forward invalidDefaultInstance without breaking explicit overrides", async () => {
    const instances = reg([
        { daemonState: "running", name: "ready-a" },
        { daemonState: "running", name: "ready-b" },
    ]);
    const seen: Array<{
        availableInstances?: readonly string[];
        defaultInstance?: string;
        invalidDefaultInstance?: string;
    }> = [];
    const dispatchedInstances: Array<string | undefined> = [];

    const webCap = defineCapabilityObject({
        id: "web",
        scopeLevel: "instance",
        summary: "Web capability",
        methods: [
            {
                name: "search",
                summary: "Search",
                cli: { positionals: ["query"] },
                input: { type: "object", properties: { query: { type: "string" } } },
            },
        ],
    });
    const binding = webCap.bind({
        search: async (_input, ctx) => {
            dispatchedInstances.push(ctx.instance);
            return "ok";
        },
    });
    const bridge: ExtensionPointSandboxBridge = {
        invokeBinding: async (_pointId, _id, input, options) =>
            await capabilityObjectsSandboxCodec.invokeBinding(
                binding,
                input,
                options?.signal ?? new AbortController().signal,
                {
                    codeDirectory: "/tmp/web",
                    extensionId: "web",
                    id: "web",
                    requestInterface: async () => undefined,
                },
            ),
    };
    const projected = projectCapabilityObjectToCli(
        webCap.descriptor,
        createCapabilityObjectSandboxBinding(
            { kind: "codeObject", supportsHandles: false },
            { codeDirectory: "/tmp/web", extensionId: "web", id: "web" },
            bridge,
        ),
        "native",
    );
    const route = createCliRouteModule(
        {
            command: async (_id, argv, ctx) => {
                seen.push({
                    availableInstances: ctx.availableInstances,
                    defaultInstance: ctx.defaultInstance,
                    invalidDefaultInstance: ctx.invalidDefaultInstance,
                });
                return await projected(argv, ctx);
            },
            list: () => [],
        },
        { configuredDefault: () => "missing-local", instances },
    );
    const cliCommand = route.operations.find((op) => op.name === "cliCommand");
    assert.ok(cliCommand);
    const cliCtx = {
        peer: "cli",
        requestId: "req-1",
        signal: new AbortController().signal,
        subject: { kind: "local-owner" },
    } as never;

    await assert.rejects(
        async () =>
            await cliCommand.handle(
                {
                    id: "req-1",
                    name: "cliCommand",
                    payload: { argv: ["search", "hi"], commandId: "web" },
                },
                cliCtx,
            ),
        /Configured control\.defaultInstance "missing-local"/u,
    );
    const res = await cliCommand.handle(
        {
            id: "req-2",
            name: "cliCommand",
            payload: { argv: ["search", "hi"], commandId: "web", defaultInstance: "ready-b" },
        },
        cliCtx,
    );
    assert.deepEqual(res, { kind: "text", text: "ok" });
    assert.deepEqual(seen, [
        {
            availableInstances: ["ready-a", "ready-b"],
            defaultInstance: undefined,
            invalidDefaultInstance: "missing-local",
        },
        {
            availableInstances: ["ready-a", "ready-b"],
            defaultInstance: "ready-b",
            invalidDefaultInstance: undefined,
        },
    ]);
    assert.deepEqual(dispatchedInstances, ["ready-b"]);
});
