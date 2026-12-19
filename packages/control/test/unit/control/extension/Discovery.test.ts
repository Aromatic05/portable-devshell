import assert from "node:assert/strict";
import test from "node:test";

import {
    Type,
    compileCapabilityObjectDescriptor,
    objects as capabilityObjects,
    type CapabilityObjectSpec,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import {
    controlErrorCodes,
    toRemoteErrorBody,
    type ControlPortContext,
    type ControlPortDefinition,
} from "@portable-devshell/shared";

import { CliExtensionCommandService } from "../../../../src/extension/api/point/cli/command/index.ts";
import { createCliRouteModule } from "../../../../src/extension/api/point/cli/Endpoint.ts";
import { TuiExtensionPageService } from "../../../../src/extension/api/point/tui/index.ts";
import { createExtensionControlObject } from "../../../../src/extension/manager/Endpoint.ts";
import type { ExtensionCatalogRegistration } from "../../../../src/extension/discovery/Catalog.ts";
import { WebApplicationCatalog } from "../../../../src/server/web/extension/application/Gateway.ts";
import { WebExtensionPageService } from "../../../../src/server/web/extension/page/Snapshot.ts";

const capReg = (extensionId: string, spec: CapabilityObjectSpec): ExtensionCatalogRegistration =>
    ({
        declaration: compileCapabilityObjectDescriptor(spec),
        extensionId,
        generation: "v1",
        id: spec.id,
        pointId: capabilityObjects.id,
    }) as ExtensionCatalogRegistration;

const reg = (
    pointId: "tui.pages" | "web.applications" | "web.pages",
    extensionId: string,
    id: string,
    declaration: Record<string, unknown>,
): ExtensionCatalogRegistration =>
    ({
        declaration: { id, ...declaration },
        extensionId,
        generation: "v1",
        id,
        pointId,
    }) as ExtensionCatalogRegistration;

function extensionHost(entries: readonly ExtensionCatalogRegistration[], events: string[] = []) {
    return {
        async acquireRegistration(pointId: string, id: string) {
            const entry = entries.find((c) => c.pointId === pointId && c.id === id);
            if (!entry) throw new Error(`missing registration ${pointId}/${id}`);
            const binding: CodeObjectBinding = {
                invoke: async (method, input, inv: CodeObjectInvocationContext) => {
                    const args = Array.isArray((input as { args?: unknown[] }).args)
                        ? (input as { args: string[] }).args.join("|")
                        : method;
                    if (inv.audience === "model") {
                        events.push(
                            `model:${id}:${args}:${inv.requestId}:${inv.instance ?? ""}:${inv.workspace ?? ""}`,
                        );
                    } else {
                        events.push(
                            `command:${id}:${args}:${inv.requestId}:${inv.localOwner}:${inv.workingDirectory ?? ""}`,
                        );
                    }
                    if (method === "fail" || args === "fail") throw new Error("binding failed");
                    return "ok";
                },
            };
            return {
                extensionId: entry.extensionId,
                lease: {
                    release() {
                        events.push(`release:${id}`);
                    },
                },
                registration: {
                    binding,
                    declaration: entry.declaration,
                    id: entry.id,
                    pointId: entry.pointId,
                },
            } as never;
        },
        listDeclarations: (pointId: string) => entries.filter((e) => e.pointId === pointId),
    };
}

const context = (
    peer: "cli" | "tui" | "web",
    subjectKind = peer === "cli" ? "local-owner" : "web-session",
): ControlPortContext =>
    ({
        afterReply() {},
        connectionId: "conn-1",
        host: "@control",
        peer,
        requestId: "req-1",
        signal: new AbortController().signal,
        sourceHost: "conn-1",
        subject: { id: "subject-1", kind: subjectKind },
    }) as ControlPortContext;

const operation = (module: ControlPortDefinition, name: string) => {
    const found = module.operations.find((c) => c.name === name);
    if (!found) throw new Error(`${module.name}.${name} operation is missing`);
    return found;
};

const agentCap = capReg("agent", {
    cli: {
        fallbackMethod: "run",
        summary: "Run and manage Agent providers",
        title: "Agent",
        usage: "agent <command>",
    },
    id: "agent",
    methods: [
        {
            audiences: ["native"],
            cli: { passthroughArgs: true },
            input: Type.Object({ args: Type.Array(Type.String()) }),
            name: "run",
            summary: "Run agent.",
        },
        { audiences: ["native"], name: "fail", summary: "Fail." },
    ],
    scopeLevel: "control",
    summary: "Run and manage Agent providers",
});

test("CLI discovery projects capability.objects metadata per surface and isolates native-only commands from model CLI", async () => {
    const nativeService = new CliExtensionCommandService(
        extensionHost([
            agentCap,
            reg("web.applications", "agent", "agent", { title: "Agent Web" }),
        ]),
        { surface: "native" },
    );
    assert.deepEqual(nativeService.list(), [
        {
            extensionId: "agent",
            id: "agent",
            summary: "Run and manage Agent providers",
            title: "Agent",
            usage: "agent <command>",
        },
    ]);
    assert.equal("generation" in nativeService.list()[0]!, false);
    assert.equal("binding" in nativeService.list()[0]!, false);

    const calls: string[] = [];
    const modelService = new CliExtensionCommandService(
        extensionHost(
            [
                capReg("artifact", {
                    cli: {
                        summary: "Manage artifacts",
                        title: "Artifact",
                        usage: "artifact <command>",
                    },
                    id: "artifact",
                    methods: [
                        { audiences: ["model", "native"], name: "shares", summary: "List shares." },
                    ],
                    scopeLevel: "instance",
                    summary: "Manage artifacts",
                }),
            ],
            calls,
        ),
        { surface: "model" },
    );
    assert.deepEqual(modelService.list(), [
        {
            extensionId: "artifact",
            id: "artifact",
            instanceScoped: true,
            summary: "Manage artifacts",
            title: "Artifact",
            usage: "artifact <command>",
        },
    ]);
    assert.deepEqual(
        await modelService.command("artifact", ["shares"], {
            context: { instanceReference: async () => ({ current: true }) },
            instance: "demo-local",
            requestId: "req-model",
            signal: new AbortController().signal,
            workspace: "/repo",
        }),
        { kind: "text", text: "ok" },
    );
    assert.deepEqual(calls, [
        "model:artifact:shares:req-model:demo-local:/repo",
        "release:artifact",
    ]);

    const nativeOnlyOnModel = new CliExtensionCommandService(
        extensionHost([
            capReg("status-ui", {
                cli: { title: "Native Status" },
                id: "status",
                methods: [{ audiences: ["native"], name: "show", summary: "Show status." }],
                scopeLevel: "control",
                summary: "Native status.",
            }),
        ]),
        { surface: "model" },
    );
    assert.deepEqual(nativeOnlyOnModel.list(), []);
    await assert.rejects(
        () =>
            nativeOnlyOnModel.command("status", ["show"], {
                context: { instanceReference: async () => ({ current: true }) },
                instance: "demo-local",
                requestId: "req-model",
                signal: new AbortController().signal,
                workspace: "/repo",
            }),
        (error: unknown) => {
            const body = toRemoteErrorBody(error);
            assert.equal(body?.code, controlErrorCodes.cliCommandFailed);
            assert.deepEqual(body?.details, { commandId: "status" });
            return true;
        },
    );
});

test("Web discovery projects only web.applications declaration metadata", () => {
    const catalog = new WebApplicationCatalog(
        extensionHost([reg("web.applications", "agent", "agent", { title: "Agent" }), agentCap]),
    );
    assert.deepEqual(catalog.list(), [{ extensionId: "agent", id: "agent", title: "Agent" }]);
    assert.equal("generation" in catalog.list()[0]!, false);
    assert.equal("binding" in catalog.list()[0]!, false);
});

test("Web and TUI Extension pages keep separate discovery, invocation, client-domain contracts, and reject unsafe snapshots", async () => {
    const events: string[] = [];
    const entries = [
        reg("web.pages", "access", "access", { title: "Access Web" }),
        reg("tui.pages", "access", "access", { title: "Access TUI" }),
    ];
    const extensions = {
        async acquireRegistration(pointId: string, id: string) {
            const entry = entries.find((c) => c.pointId === pointId && c.id === id);
            if (!entry) throw new Error(`missing ${pointId}/${id}`);
            const binding =
                pointId === "web.pages"
                    ? async (req: { kind: string }, inv: { requestId: string }) => {
                          events.push(`web:${req.kind}:${inv.requestId}`);
                          return {
                              tables: [
                                  {
                                      columns: [{ id: "state", label: "State" }],
                                      id: "endpoints",
                                      rows: [
                                          { cells: { state: { text: "running" } }, id: "endpoint" },
                                      ],
                                  },
                              ],
                          };
                      }
                    : async (
                          req: { kind: string },
                          inv: { localOwner: boolean; requestId: string },
                      ) => {
                          events.push(`tui:${req.kind}:${inv.requestId}:${inv.localOwner}`);
                          return {
                              items: [
                                  {
                                      id: "endpoint",
                                      summary: [{ text: "running" }],
                                      title: "endpoint",
                                  },
                              ],
                          };
                      };
            return {
                extensionId: entry.extensionId,
                lease: {
                    generation: "v1",
                    release() {
                        events.push(`release:${pointId}`);
                    },
                },
                registration: { ...entry, binding },
            } as never;
        },
        listDeclarations: (pointId: string) => entries.filter((e) => e.pointId === pointId),
    };
    const webPages = new WebExtensionPageService(extensions as never);
    const tuiPages = new TuiExtensionPageService(extensions as never);
    const extObj = createExtensionControlObject({} as never, {
        tuiPages,
        webApplications: { list: () => [] },
        webPages,
    });
    const callExt = (method: string, input: unknown, peer: "cli" | "tui" | "web", kind?: string) =>
        extObj.handler(
            {
                definitionId: extObj.definition.id,
                objectId: extObj.objectId,
                path: "/extensions",
            } as never,
            method,
            input as never,
            { portContext: context(peer, kind), signal: new AbortController().signal } as never,
        );

    assert.deepEqual(await callExt("webPages", undefined, "web"), [
        { extensionId: "access", id: "access", title: "Access Web" },
    ]);
    assert.deepEqual(await callExt("tuiPages", undefined, "tui", "local-owner"), [
        { extensionId: "access", id: "access", title: "Access TUI" },
    ]);
    assert.deepEqual(await callExt("webPage", { kind: "read", pageId: "access" }, "web"), {
        tables: [
            {
                columns: [{ id: "state", label: "State" }],
                id: "endpoints",
                rows: [{ cells: { state: { text: "running" } }, id: "endpoint" }],
            },
        ],
    });
    assert.deepEqual(
        await callExt("tuiPage", { kind: "read", pageId: "access" }, "tui", "local-owner"),
        {
            items: [{ id: "endpoint", summary: [{ text: "running" }], title: "endpoint" }],
        },
    );
    await assert.rejects(
        async () =>
            await callExt("webPage", { kind: "read", pageId: "access" }, "tui", "local-owner"),
        /only to WEB clients/iu,
    );
    await assert.rejects(
        async () => await callExt("tuiPage", { kind: "read", pageId: "access" }, "web"),
        /only to TUI clients/iu,
    );
    assert.deepEqual(events, [
        "web:read:req-1",
        "release:web.pages",
        "tui:read:req-1:true",
        "release:tui.pages",
    ]);

    const unsafeHost = (pointId: "tui.pages" | "web.pages", binding: unknown) =>
        ({
            acquireRegistration: async () => ({
                extensionId: "example",
                lease: { generation: "v1", release() {} },
                registration: {
                    binding,
                    declaration: { id: "unsafe", title: "Unsafe" },
                    extensionId: "example",
                    generation: "v1",
                    id: "unsafe",
                    pointId,
                },
            }),
            listDeclarations: () => [],
        }) as never;

    await assert.rejects(
        () =>
            new WebExtensionPageService(
                unsafeHost("web.pages", async () => ({
                    tables: [
                        {
                            columns: [{ id: "link", label: "Link" }],
                            id: "table",
                            rows: [
                                {
                                    cells: {
                                        link: { href: "javascript:alert(1)", text: "unsafe" },
                                    },
                                    id: "row",
                                },
                            ],
                        },
                    ],
                })),
            ).invoke(
                "unsafe",
                { kind: "read" },
                { requestId: "web-unsafe", signal: new AbortController().signal },
            ),
        TypeError,
    );
    await assert.rejects(
        () =>
            new TuiExtensionPageService(
                unsafeHost("tui.pages", async () => ({
                    items: [
                        { id: "row", summary: [{ text: "one", tone: "unknown" }], title: "Row" },
                    ],
                })),
            ).invoke(
                "unsafe",
                { kind: "read" },
                { localOwner: true, requestId: "tui-unsafe", signal: new AbortController().signal },
            ),
        TypeError,
    );
});

test("CLI command route owns invocation, caller cwd, payload validation, and sanitized errors", async () => {
    const events: string[] = [];
    const cli = createCliRouteModule(
        new CliExtensionCommandService(extensionHost([agentCap], events), { surface: "native" }),
    );
    const command = operation(cli, "cliCommand");

    assert.deepEqual(
        await command.handle(
            { id: "1", name: "command", payload: { argv: ["ping"], commandId: "agent" } },
            context("cli", "bearer"),
        ),
        { kind: "text", text: "ok" },
    );
    assert.deepEqual(
        await command.handle(
            { id: "1b", name: "command", payload: { argv: ["ping"], commandId: "agent" } },
            context("cli", "remote-client"),
        ),
        { kind: "text", text: "ok" },
    );
    assert.deepEqual(
        await command.handle(
            {
                id: "2",
                name: "command",
                payload: {
                    argv: ["provider", "list"],
                    commandId: "agent",
                    workingDirectory: "/repo",
                },
            },
            context("cli", "local-owner"),
        ),
        { kind: "text", text: "ok" },
    );
    await assert.rejects(
        async () =>
            await command.handle(
                { id: "2a", name: "command", payload: { argv: ["fail"], commandId: "agent" } },
                context("cli", "local-owner"),
            ),
        /binding failed/u,
    );
    await assert.rejects(
        async () =>
            await command.handle(
                {
                    id: "3",
                    name: "command",
                    payload: { argv: [], commandId: "agent", workingDirectory: "/repo" },
                },
                context("cli", "bearer"),
            ),
        /workingDirectory is restricted to the local owner CLI/iu,
    );
    await assert.rejects(
        async () =>
            await command.handle(
                { id: "4", name: "command", payload: { argv: [], commandId: "agent" } },
                context("web"),
            ),
        /only to CLI clients/iu,
    );
    await assert.rejects(
        async () =>
            await command.handle(
                { id: "5", name: "command", payload: { argv: [], commandId: "Bad_ID" } },
                context("cli"),
            ),
        /commandId must match/iu,
    );
    await assert.rejects(
        async () =>
            await command.handle(
                { id: "6", name: "command", payload: { argv: [1], commandId: "agent" } },
                context("cli"),
            ),
        /array of strings/iu,
    );
    await assert.rejects(
        async () =>
            await command.handle(
                {
                    id: "7",
                    name: "command",
                    payload: { argv: [], commandId: "agent", workingDirectory: "relative" },
                },
                context("cli"),
            ),
        /workingDirectory must be an absolute path/iu,
    );

    assert.deepEqual(events, [
        "command:agent:ping:req-1:true:",
        "release:agent",
        "command:agent:ping:req-1:false:",
        "release:agent",
        "command:agent:provider|list:req-1:true:/repo",
        "release:agent",
        "command:agent:fail:req-1:true:",
        "release:agent",
    ]);

    const emptyCli = createCliRouteModule(
        new CliExtensionCommandService(extensionHost([]), { surface: "native" }),
    );
    await assert.rejects(
        async () =>
            await operation(emptyCli, "cliCommand").handle(
                { id: "8", name: "command", payload: { argv: [], commandId: "missing" } },
                context("cli", "local-owner"),
            ),
        (error: unknown) => {
            const body = toRemoteErrorBody(error);
            assert.equal(body?.code, controlErrorCodes.cliCommandFailed);
            assert.equal(body?.message, "CLI command missing is unavailable.");
            assert.deepEqual(body?.details, { commandId: "missing" });
            assert.equal(body?.cause, undefined);
            assert.doesNotMatch(body?.message ?? "", /missing registration|Extension/u);
            return true;
        },
    );
});

test("CLI and Web discovery routes enforce their owning client domain", async () => {
    const cli = createCliRouteModule(
        new CliExtensionCommandService(extensionHost([agentCap]), { surface: "native" }),
    );
    const extObj = createExtensionControlObject({} as never, {
        webApplications: { list: () => [{ extensionId: "agent", id: "agent", title: "Agent" }] },
    });
    const callApps = (peer: "cli" | "web") =>
        extObj.handler(
            {
                definitionId: extObj.definition.id,
                objectId: extObj.objectId,
                path: "/extensions",
            } as never,
            "webApplications",
            null,
            { portContext: context(peer), signal: new AbortController().signal } as never,
        );

    assert.deepEqual(
        await operation(cli, "cliCommands").handle({ id: "1", name: "commands" }, context("cli")),
        [
            {
                extensionId: "agent",
                id: "agent",
                summary: "Run and manage Agent providers",
                title: "Agent",
                usage: "agent <command>",
            },
        ],
    );
    await assert.rejects(
        async () =>
            await operation(cli, "cliCommands").handle(
                { id: "2", name: "commands" },
                context("web"),
            ),
        /only to CLI clients/u,
    );
    assert.deepEqual(await callApps("web"), [
        { extensionId: "agent", id: "agent", title: "Agent" },
    ]);
    await assert.rejects(async () => await callApps("cli"), /only to WEB clients/iu);
});
