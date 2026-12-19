import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { ExtensionManifest, ExtensionPointDeclaration } from "@portable-devshell/extension";

import { CliExtensionCommandService } from "../../../src/extension/api/point/cli/command/Service.ts";
import { acquireAndInvokeCapability } from "../../../src/extension/api/point/capability/Guard.ts";
import { resolveExecutionDrivers } from "../../../src/extension/api/point/execution/index.ts";
import { McpExtensionService } from "../../../src/extension/api/point/mcp/index.ts";
import { ToolCallExtensionBinding } from "../../../src/extension/api/point/toolcall/index.ts";
import { TuiExtensionPageService } from "../../../src/extension/api/point/tui/Service.ts";
import { ExtensionHost } from "../../../src/extension/host/index.ts";
import { ExtensionGeneration } from "../../../src/extension/registration/Generation.ts";
import { createControlExtensionPointRegistry } from "../../../src/extension/registration/Points.ts";
import { ExtensionRegistrationSet } from "../../../src/extension/registration/Registration.ts";
import { ExtensionWebGateway } from "../../../src/server/web/extension/application/Gateway.ts";
import { WebExtensionPageService } from "../../../src/server/web/extension/page/Snapshot.ts";
import {
    CAPABILITY_POINT,
    capabilityDescriptor,
    capabilityManifest,
    deferred,
} from "./Round3Harness.ts";

function makeHost(opts: {
    extensions?: Record<string, { enabled: boolean; selectedGeneration: string }>;
    write?: () => Promise<void>;
    readManifest: (id: string, generation: string) => ExtensionManifest;
    load: (id: string, generation: string) => Promise<ExtensionGeneration>;
}) {
    const snapshot = {
        schemaVersion: 1 as const,
        extensions: opts.extensions ?? { first: { enabled: true, selectedGeneration: "g1" } },
    };
    return {
        snapshot,
        host: new ExtensionHost({
            registry: { read: async () => snapshot, write: opts.write ?? (async () => {}) },
            loader: {
                points: createControlExtensionPointRegistry(),
                readManifest: async (id, generation) => opts.readManifest(id, generation),
                load: opts.load,
            },
        }),
    };
}

const sharedCapability = capabilityDescriptor("shared", "Shared", "shared_tool");

test("queued admission rejects a foreign owner and permits semantic reload", async (t) => {
    const loading = deferred(),
        resume = deferred();
    const { host } = makeHost({
        readManifest: (id) => capabilityManifest(id, { [CAPABILITY_POINT]: [sharedCapability] }),
        load: async (id, generation) => {
            loading.resolve();
            await resume.promise;
            return new ExtensionGeneration({
                generation,
                manifest: capabilityManifest(id, { [CAPABILITY_POINT]: [sharedCapability] }),
                dispose: async () => {},
                registrations: new ExtensionRegistrationSet([
                    {
                        pointId: CAPABILITY_POINT,
                        id: "shared",
                        declaration: sharedCapability,
                        binding: { invoke: async () => id },
                    },
                ]),
            });
        },
    });
    await host.start();
    t.after(async () => {
        resume.resolve();
        await host.stop();
    });
    const reload = host.activateGeneration("first", "g2");
    await loading.promise;
    const disabled = host.disable("first");
    const replaced = host.activateGeneration("second", "g1");
    const pending = host.acquireRegistration(CAPABILITY_POINT, "shared");
    const rejected = assert.rejects(
        pending.then((lease) => {
            lease.lease.release();
        }),
        /declaration changed/,
    );
    resume.resolve();
    await Promise.all([reload, disabled, replaced, rejected]);
    const fresh = await host.acquireRegistration(CAPABILITY_POINT, "shared");
    assert.equal(fresh.extensionId, "second");
    fresh.lease.release();
});

test("failed validation candidate remains owned until drain retry", async () => {
    let attempts = 0,
        healthy = false;
    const candidate = new ExtensionGeneration({
        generation: "g1",
        manifest: capabilityManifest("first"),
        registrations: new ExtensionRegistrationSet([]),
        dispose: async () => {
            attempts++;
            assert.equal(healthy, true, "candidate dispose failed");
        },
    });
    const { host } = makeHost({
        extensions: { first: { enabled: false, selectedGeneration: "g1" } },
        readManifest: () => capabilityManifest("first"),
        load: async () => candidate,
    });
    await host.start();
    await assert.rejects(host.selectGeneration("first", "g1"), /candidate dispose failed/);
    await assert.rejects(host.waitForDrain("first"), /failed to drain/);
    await assert.rejects(host.forget("first"), /draining/);
    assert.equal(attempts, 2);
    healthy = true;
    await host.waitForDrain("first");
    assert.equal(candidate.state, "disposed");
    assert.equal(attempts, 3);
    await host.forget("first");
    await host.stop();
});

interface AdapterCase {
    readonly label: string;
    readonly pointId: string;
    readonly declaration: ExtensionPointDeclaration;
    readonly changedDeclaration: ExtensionPointDeclaration;
    readonly invoke: (host: ExtensionHost, signal: AbortSignal) => Promise<unknown>;
    readonly allowChanged?: boolean;
}

const capabilityChanged = capabilityDescriptor("shared", "Changed", "shared_tool");
const baseCtx = (signal: AbortSignal) => ({
    audience: "native" as const,
    callId: "test",
    instance: "local",
    localOwner: true,
    parentCallId: "test",
    requestId: "test",
    signal,
    workspace: "/ws",
});

const adapterCases: readonly AdapterCase[] = [
    {
        label: "capability.objects (cli native)",
        pointId: CAPABILITY_POINT,
        declaration: sharedCapability,
        changedDeclaration: capabilityChanged,
        invoke: (host, signal) =>
            new CliExtensionCommandService(host, { surface: "native" }).command(
                "shared",
                ["run"],
                baseCtx(signal),
            ),
    },
    {
        label: "capability.objects (cli model)",
        pointId: CAPABILITY_POINT,
        declaration: sharedCapability,
        changedDeclaration: capabilityChanged,
        invoke: (host, signal) =>
            new CliExtensionCommandService(host, { surface: "model" }).command(
                "shared",
                ["run"],
                baseCtx(signal) as never,
            ),
    },
    {
        label: "capability.objects (mcp)",
        pointId: CAPABILITY_POINT,
        declaration: sharedCapability,
        changedDeclaration: capabilityChanged,
        invoke: (host, signal) =>
            new McpExtensionService(host).callTool(
                "shared_tool",
                {},
                { callId: "test", instance: "local", workspace: "/ws" },
                signal,
            ),
    },
    {
        label: "capability.objects (code)",
        pointId: CAPABILITY_POINT,
        declaration: sharedCapability,
        changedDeclaration: capabilityChanged,
        invoke: (host, signal) =>
            acquireAndInvokeCapability({
                context: baseCtx(signal),
                extensions: host,
                input: {},
                method: "run",
                objectId: "shared",
                surfaceLabel: "Namespace",
            }),
    },
    {
        label: "tui.pages",
        pointId: "tui.pages",
        declaration: { id: "shared", title: "Shared" },
        changedDeclaration: { id: "shared", title: "Changed" },
        invoke: (host, signal) =>
            new TuiExtensionPageService(host).invoke("shared", {} as never, baseCtx(signal)),
    },
    {
        label: "web.pages",
        pointId: "web.pages",
        declaration: { id: "shared", title: "Shared" },
        changedDeclaration: { id: "shared", title: "Changed" },
        invoke: (host, signal) =>
            new WebExtensionPageService(host).invoke("shared", {} as never, baseCtx(signal)),
    },
    ...(["toolcall.review", "toolcall.rewrite"] as const).map((pointId): AdapterCase => ({
        label: pointId,
        pointId,
        declaration: { id: "shared", hook: "100-shared" },
        changedDeclaration: { id: "shared", hook: "900-changed" },
        invoke: async (host, signal) => {
            let contribute!: (...args: unknown[]) => Promise<{
                reviews: { review(input: unknown): Promise<unknown> }[];
                rewrites: { rewrite(input: unknown): Promise<unknown> }[];
                release(): void;
            }>;
            new ToolCallExtensionBinding(host).install({
                registerContributor(fn: typeof contribute) {
                    contribute = fn;
                    return () => {};
                },
            } as never);
            const contribution = await contribute({}, { signal });
            const hookInput = {
                callId: "call",
                direction: "inbound",
                value: { context: {}, kind: "call", payload: {}, toolName: "tool" },
            };
            await contribution.reviews[0]?.review(hookInput);
            await contribution.rewrites[0]?.rewrite(hookInput);
            contribution.release();
        },
    })),
    {
        label: "execution.environment",
        pointId: "execution.environment",
        declaration: { id: "shared" },
        changedDeclaration: { id: "shared", automatic: true },
        invoke: (host) =>
            resolveExecutionDrivers(host, {
                environment: [{ name: "shared", order: 1, content: {} }],
            }),
    },
];

for (const tc of adapterCases) {
    for (const mode of ["foreign", "same", "changed"] as const) {
        test(`${tc.label} production adapter queued ${mode} admission`, async (t) => {
            const loading = deferred(),
                resume = deferred(),
                calls: string[] = [];
            const makeDeclaration = (generation: string): ExtensionPointDeclaration =>
                mode === "changed" && generation === "g2"
                    ? tc.changedDeclaration
                    : {
                          ...Object.fromEntries(Object.entries(tc.declaration).reverse()),
                          id: tc.declaration.id,
                      };
            const makeManifest = (id: string, generation = "g1") =>
                capabilityManifest(
                    id,
                    id === "blocker" ? {} : { [tc.pointId]: [makeDeclaration(generation)] },
                );
            const { host } = makeHost({
                extensions: {
                    first: { enabled: true, selectedGeneration: "g1" },
                    blocker: { enabled: true, selectedGeneration: "g1" },
                },
                readManifest: makeManifest,
                load: async (id, generation) => {
                    if (id === "blocker") {
                        loading.resolve();
                        await resume.promise;
                    }
                    const binding = tc.pointId.startsWith("execution.")
                        ? { name: "shared", version: 1, executable: id, args: [] }
                        : tc.pointId === CAPABILITY_POINT
                          ? {
                                invoke: async () => {
                                    calls.push(id);
                                    return { ok: id };
                                },
                            }
                          : async (input: { value?: unknown }) => {
                                calls.push(id);
                                if (tc.pointId === "tui.pages") return { items: [] };
                                if (tc.pointId === "web.pages") return { tables: [] };
                                if (tc.pointId === "toolcall.rewrite") return input.value;
                                return undefined;
                            };
                    return new ExtensionGeneration({
                        generation,
                        manifest: makeManifest(id, generation),
                        dispose: async () => {},
                        registrations: new ExtensionRegistrationSet(
                            id === "blocker"
                                ? []
                                : [
                                      {
                                          pointId: tc.pointId,
                                          id: tc.declaration.id,
                                          declaration: makeDeclaration(generation),
                                          binding,
                                      },
                                  ],
                        ),
                    });
                },
            });
            await host.start();
            t.after(async () => {
                resume.resolve();
                await host.stop();
            });
            const blocked = host.activateGeneration("blocker", "g1");
            await loading.promise;
            const disabled = mode === "foreign" ? host.disable("first") : Promise.resolve();
            const replaced = host.activateGeneration(mode === "foreign" ? "second" : "first", "g2");
            const allowed = mode === "same" || (mode === "changed" && tc.allowChanged === true);
            const pending = tc.invoke(host, new AbortController().signal);
            const checked = allowed ? pending : assert.rejects(pending);
            resume.resolve();
            await Promise.all([blocked, disabled, replaced, checked]);
            assert.deepEqual(
                calls,
                allowed && !tc.pointId.startsWith("execution.") ? ["first"] : [],
            );
            const lease = await host.acquireRegistration(tc.pointId, tc.declaration.id);
            assert.equal(lease.extensionId, mode === "foreign" ? "second" : "first");
            lease.lease.release();
        });
    }
}

for (const branch of [
    "activate",
    "registry",
    "rollback",
    "identity",
    "lazy-abandon",
    "lazy-commit",
    "select-fault",
    "recovery",
] as const) {
    test(`unpublished ${branch} candidate retains original failure and drain ownership`, async () => {
        let healthy = false,
            attempts = 0,
            loads = 0;
        let rejectedCandidate!: ExtensionGeneration, oldRuntime!: ExtensionGeneration;
        const original = new Error(`${branch} original failure`),
            cleanup = new Error("candidate cleanup failure");
        const { host, snapshot } = makeHost({
            write: async () => {
                if (branch === "registry") throw original;
                if (branch === "rollback") rejectedCandidate.fault(original);
            },
            readManifest: () =>
                capabilityManifest("first", { [CAPABILITY_POINT]: [sharedCapability] }),
            load: async (_id, generation) => {
                loads++;
                const isOld = branch === "recovery" && loads === 1;
                const candidate = new ExtensionGeneration({
                    generation,
                    manifest: capabilityManifest(branch === "identity" ? "foreign" : "first", {
                        [CAPABILITY_POINT]: [sharedCapability],
                    }),
                    registrations: new ExtensionRegistrationSet([
                        {
                            pointId: CAPABILITY_POINT,
                            id: "shared",
                            declaration: sharedCapability,
                            binding: { invoke: async () => ({}) },
                        },
                    ]),
                    dispose: async () => {
                        if (isOld) return;
                        attempts++;
                        if (!healthy) throw cleanup;
                    },
                });
                if (!isOld) rejectedCandidate = candidate;
                else oldRuntime = candidate;
                if (
                    branch === "activate" ||
                    branch === "lazy-commit" ||
                    branch === "select-fault" ||
                    (branch === "recovery" && !isOld)
                ) {
                    candidate.fault(original);
                }
                if (branch === "lazy-abandon")
                    delete (snapshot.extensions as Record<string, unknown>).first;
                return candidate;
            },
        });
        await host.start();
        if (branch === "recovery") {
            (await host.acquireRegistration(CAPABILITY_POINT, "shared")).lease.release();
            oldRuntime.fault(original);
            await new Promise<void>((resolve) => setImmediate(resolve));
            const records = await host.list();
            assert.equal(records[0]!.state, "failed");
            assert.equal(records[0]!.failure!.message, original.message);
        } else if (branch === "lazy-abandon") {
            await assert.rejects(
                host.acquireRegistration(CAPABILITY_POINT, "shared"),
                /cleanup was incomplete/,
            );
        } else {
            const pending =
                branch === "lazy-commit"
                    ? host.acquireRegistration(CAPABILITY_POINT, "shared")
                    : branch === "select-fault"
                      ? host.selectGeneration("first", "g2")
                      : host.activateGeneration("first", "g2");
            await assert.rejects(pending, (error: unknown) => {
                assert.ok(error instanceof Error);
                const cause = error.cause ?? error;
                assert.ok(cause instanceof AggregateError);
                assert.equal(cause.errors[1], cleanup);
                if (branch === "identity") {
                    assert.ok(cause.errors[0] instanceof Error);
                    assert.equal(
                        cause.errors[0].message,
                        "Extension generation g2 declares id foreign, expected first.",
                    );
                } else assert.equal(cause.errors[0], original);
                return true;
            });
        }
        assert.equal(attempts, 1);
        assert.equal(rejectedCandidate.state, "dispose-failed");
        await assert.rejects(host.waitForDrain("first"), /failed to drain/);
        assert.equal(attempts, 2);
        healthy = true;
        await host.waitForDrain("first");
        assert.equal(attempts, 3);
        assert.equal(rejectedCandidate.state, "disposed");
        await host.stop();
        assert.equal(attempts, 3);
    });
}

for (const surface of ["http", "upgrade"] as const) {
    test(`Web application ${surface} admission rejects queued foreign binding`, async (t) => {
        const loading = deferred(),
            resume = deferred();
        const makeManifest = (id: string) =>
            capabilityManifest(
                id,
                id === "blocker" ? {} : { "web.applications": [{ id: "shared", title: "Shared" }] },
            );
        let resolutions = 0;
        const { host } = makeHost({
            readManifest: makeManifest,
            load: async (id, generation) => {
                if (id === "blocker") {
                    loading.resolve();
                    await resume.promise;
                }
                return new ExtensionGeneration({
                    generation,
                    manifest: makeManifest(id),
                    dispose: async () => {},
                    registrations: new ExtensionRegistrationSet(
                        id === "blocker"
                            ? []
                            : [
                                  {
                                      pointId: "web.applications",
                                      id: "shared",
                                      declaration: { id: "shared", title: "Shared" },
                                      binding: {
                                          source: {
                                              kind: "proxy",
                                              resolve() {
                                                  resolutions++;
                                                  throw new Error(
                                                      "must not resolve foreign upstream",
                                                  );
                                              },
                                          },
                                      },
                                  },
                              ],
                    ),
                });
            },
        });
        await host.start();
        t.after(async () => {
            resume.resolve();
            await host.stop();
        });
        let http!: (...args: unknown[]) => Promise<void>,
            upgrade!: (...args: unknown[]) => Promise<void>;
        new ExtensionWebGateway({
            basePath: "/extensions",
            loginPath: "/login",
            extensions: {
                acquireRegistration: host.acquireRegistration.bind(host),
                listDeclarations: host.listDeclarations.bind(host),
                generationDirectory: () => "/unused",
            },
        }).install(
            {
                registerRawPrefix(_p: string, h: typeof http) {
                    http = h;
                    return () => {};
                },
                registerUpgradePrefix(_p: string, h: typeof upgrade) {
                    upgrade = h;
                    return () => {};
                },
            } as never,
            {
                authorize: () => true,
                authorizeToken: () => "token",
                onRevoked: () => () => {},
            } as never,
        );
        const blocked = host.activateGeneration("blocker", "g1");
        await loading.promise;
        const disabled = host.disable("first");
        const replacement = host.activateGeneration("second", "g2");
        let status = 0,
            output = "";
        const response = {
            writableEnded: false,
            set statusCode(v: number) {
                status = v;
            },
            setHeader() {},
            end(v: string) {
                output = v;
            },
        };
        const socket = Object.assign(new EventEmitter(), {
            destroyed: false,
            write(v: string) {
                output += v;
            },
            end(v: string) {
                output += v;
            },
            destroy(this: EventEmitter & { destroyed: boolean }) {
                this.destroyed = true;
                this.emit("close");
            },
        });
        const pending =
            surface === "http"
                ? http({ url: "/shared/api", headers: {} }, response)
                : upgrade({ url: "/extensions/shared/api", headers: {} }, socket, Buffer.alloc(0));
        resume.resolve();
        await Promise.all([blocked, disabled, replacement, pending]);
        assert.equal(resolutions, 0);
        assert.equal(surface === "http" ? status : Number(output.split(" ")[1]), 503);
        const observation = host.acquire("second");
        assert.equal(observation.registrations.get("web.applications", "shared")!.id, "shared");
        observation.release();
    });
}

for (const changedHook of [false, true]) {
    test(`retired outbound hook checks retained semantic identity changed=${changedHook}`, async (t) => {
        const calls: string[] = [],
            runtimes: ExtensionGeneration[] = [];
        const makeManifest = (g: string) =>
            capabilityManifest("first", {
                "toolcall.rewrite": [
                    {
                        id: "shared",
                        hook: g === "g2" && changedHook ? "900-changed" : "100-shared",
                    },
                ],
            });
        const { host } = makeHost({
            readManifest: (_id, g) => makeManifest(g),
            load: async (_id, g) => {
                const m = makeManifest(g);
                const runtime = new ExtensionGeneration({
                    generation: g,
                    manifest: m,
                    dispose: async () => {},
                    registrations: new ExtensionRegistrationSet([
                        {
                            pointId: "toolcall.rewrite",
                            id: "shared",
                            declaration: m.extensions["toolcall.rewrite"]![0]!,
                            binding: async (input: { value: unknown }) => {
                                calls.push(g);
                                return input.value;
                            },
                        },
                    ]),
                });
                runtimes.push(runtime);
                return runtime;
            },
        });
        await host.start();
        t.after(() => host.stop());
        let contribute!: (...args: unknown[]) => Promise<{
            rewrites: { rewrite(input: unknown): Promise<unknown> }[];
            release(): void;
        }>;
        new ToolCallExtensionBinding(host).install({
            registerContributor(fn: typeof contribute) {
                contribute = fn;
                return () => {};
            },
        } as never);
        const contribution = await contribute({}, { signal: new AbortController().signal });
        await host.activateGeneration("first", "g2");
        assert.equal(runtimes[0]!.state, "draining");
        const pending = contribution.rewrites[0]!.rewrite({
            callId: "call",
            direction: "outbound",
            value: { context: {}, kind: "result", payload: {}, toolName: "tool" },
        });
        await (changedHook ? assert.rejects(pending, /declaration changed/) : pending);
        assert.deepEqual(calls, changedHook ? [] : ["g2"]);
        contribution.release();
        await host.waitForDrain("first");
        assert.equal(runtimes[0]!.state, "disposed");
        assert.equal(runtimes[1]!.inFlight, 0);
    });
}

for (const automatic of [false, true]) {
    test(`automatic execution snapshot preserves declaration across activation automatic=${automatic}`, async (t) => {
        const loading = deferred(),
            resume = deferred(),
            runtimes: ExtensionGeneration[] = [];
        const makeManifest = (g: string) =>
            capabilityManifest("first", {
                "execution.environment": [
                    { id: "shared", automatic: g === "g1" ? true : automatic },
                ],
            });
        const { host } = makeHost({
            readManifest: (_id, g) => makeManifest(g),
            load: async (_id, g) => {
                loading.resolve();
                await resume.promise;
                const runtime = new ExtensionGeneration({
                    generation: g,
                    manifest: makeManifest(g),
                    dispose: async () => {},
                    registrations: new ExtensionRegistrationSet([
                        {
                            pointId: "execution.environment",
                            id: "shared",
                            declaration: { id: "shared", automatic },
                            binding: { version: 1, name: "shared", executable: g, args: [] },
                        },
                    ]),
                });
                runtimes.push(runtime);
                return runtime;
            },
        });
        await host.start();
        t.after(async () => {
            resume.resolve();
            await host.stop();
        });
        const replacement = host.activateGeneration("first", "g2");
        await loading.promise;
        const pending = resolveExecutionDrivers(host);
        resume.resolve();
        await replacement;
        assert.deepEqual(
            await pending,
            automatic
                ? {
                      environment: [
                          {
                              order: 1,
                              name: "shared",
                              content: {},
                              phase: "process",
                              driver: { version: 1, name: "shared", executable: "g2", args: [] },
                          },
                      ],
                  }
                : {},
        );
        assert.equal(runtimes[0]!.inFlight, 0);
    });
}
