import assert from "node:assert/strict";
import test from "node:test";
import type { Instance } from "@portable-devshell/core";
import {
    Type,
    compileCapabilityToObjectDefinition,
    defineCapabilityObject,
    objects as capabilityObjects,
} from "@portable-devshell/extension/capability";
import type { CliCommandIo } from "@portable-devshell/extension/cli";
import {
    Endpoint,
    controlErrorCodes,
    createRemoteError,
    type AuthExplainResult,
    type JsonValue,
} from "@portable-devshell/shared";
import type { CodeObjectProvider } from "../../../src/code/Api.js";
import { createCodeRouteModule } from "../../../src/code/Route.js";
import { CodeService } from "../../../src/code/Service.js";
import {
    ModelCommandBroker,
    extractExplicitInstanceArg,
} from "../../../src/extension/api/point/cli/command/Broker.js";
import { CliExtensionCommandService } from "../../../src/extension/api/point/cli/command/Service.js";
import { createCliRouteModule } from "../../../src/extension/api/point/cli/Endpoint.js";
import { createAuthControlObject, resolveDowngradeSpace } from "../../../src/server/auth/Route.js";
import type { ObjectAuthAuditEvent, Principal } from "../../../src/object/Api.js";
import { shouldLogAuthAuditEvent } from "../../../src/Factory.js";
import {
    ObjectError,
    createObjectRouteModule,
    downgradeOwnerPrincipal,
    isOwnerActor,
    isOwnerPrincipal,
    registerControlObjects,
} from "../../../src/object/Public.js";
import {
    OWNER_SUBJECT,
    UUID_A,
    UUID_B,
    createSeededCore,
    hasCode,
    makeRpcContext,
    ownerRoot,
} from "./ObjectTestHarness.js";

function seedAuthCore(onAuthAudit?: (event: ObjectAuthAuditEvent) => void) {
    const core = createSeededCore(onAuthAudit ? { onAuthAudit } : {});
    core.registry.upsertCapability({
        capabilityId: "browser",
        definitionId: "browser",
        instanceId: UUID_A,
        status: "disabled",
    });
    core.projection.maskInstance("ctx-1", UUID_B);
    return core;
}

test("downgradeOwnerPrincipal enforces Owner root boundary and ObjectDispatcher audits real owner actor", async () => {
    const events: ObjectAuthAuditEvent[] = [];
    const core = seedAuthCore((ev) => {
        events.push(ev);
        if (events.length === 1) throw new Error("sink error isolated");
    });
    const root = ownerRoot(),
        ctxSpace = {
            ctxId: "ctx-1",
            entryInstanceId: UUID_A,
            entryInstanceName: "box-a",
            kind: "context" as const,
        };
    const downgraded = downgradeOwnerPrincipal(root, ctxSpace);
    assert.deepEqual(
        [
            isOwnerPrincipal(root),
            isOwnerPrincipal(downgraded),
            isOwnerActor(downgraded.actor),
            downgraded.audience,
            downgraded.effectiveSpace,
        ],
        [true, false, true, "model", ctxSpace],
    );

    const nonOwners: Principal[] = [
        {
            actor: {
                entryInstanceId: UUID_A,
                entryInstanceName: "box-a",
                kind: "mcp-client",
                subjectId: "m-1",
            },
            audience: "model",
            effectiveSpace: ctxSpace,
        },
        {
            actor: { extensionId: "ext-1", kind: "extension", parentActor: root.actor },
            audience: "human",
            effectiveSpace: { kind: "root" },
        },
        {
            actor: { kind: "system", subjectId: "sys" },
            audience: "human",
            effectiveSpace: { kind: "root" },
        },
        downgraded,
    ];
    for (const p of nonOwners)
        assert.throws(
            () => downgradeOwnerPrincipal(p, ctxSpace),
            (e) => e instanceof ObjectError && e.code === "object.permissionDenied",
        );
    assert.throws(
        () => downgradeOwnerPrincipal(root, { kind: "root" }),
        (e) => e instanceof ObjectError && e.code === "object.invalidTarget",
    );

    core.dispatcher.explain(downgraded, "/instances/box-a/file", "read");
    assert.equal(events.length, 0);
    assert.ok(await core.dispatcher.invoke(root, "/instances/box-a/secret", "set", {}));
    assert.ok(await core.dispatcher.invoke(downgraded, "/instances/box-a/file", "read", {}));
    await assert.rejects(
        () => core.dispatcher.invoke(downgraded, "/instances/box-a/secret", "set", {}),
        ObjectError,
    );
    await assert.rejects(
        () => core.dispatcher.invoke(downgraded, "/instances/box-b/file", "read", {}),
        ObjectError,
    );

    assert.deepEqual(
        events.map((e) => [e.decision, e.actor.kind, e.effectiveSpace.kind, e.layer, e.method]),
        [
            ["allow", "owner", "root", "allowed", "set"],
            ["allow", "owner", "context", "allowed", "read"],
            ["deny", "owner", "context", "visibility", "set"],
            ["deny", "owner", "context", "mask", "read"],
        ],
    );
    assert.ok(events[0]!.timestamp.length > 0);
    core.dispose();
});

test("auth.explain RPC is owner-only, table-drives refusal layers, returns trace, and stays strictly read-only", async (t) => {
    const core = seedAuthCore();
    core.registry.upsertContext({
        ctxId: "ctx-disabled",
        entryInstanceId: UUID_A,
        status: "disabled",
    });
    core.registry.upsertContext({
        ctxId: "ctx-expired",
        entryInstanceId: UUID_A,
        status: "stopped",
    });

    const registered = registerControlObjects(core, [
        createAuthControlObject({
            approvals: () => undefined,
            objectCore: core,
            status: () => ({ running: true }),
        }),
    ]);
    t.after(registered.dispose);
    const epochBefore = core.registry.policyEpoch,
        ctxCountBefore = core.registry.listContexts().length;
    const objectPort = createObjectRouteModule({ objectCore: core });
    const invokeOp = objectPort.operations.find((op) => op.name === "invoke")!.handle;
    const call = async (payload: Record<string, string>, subject?: { id: string; kind: string }) =>
        (await invokeOp(
            {
                id: "1",
                name: "invoke",
                payload: { input: payload, method: "explain", path: "/control/auth" },
            },
            makeRpcContext(subject),
        )) as unknown as AuthExplainResult;

    for (const sub of [undefined, { id: "w-1", kind: "worker" }])
        await assert.rejects(
            () => call({ as: "ctx-1", method: "read", path: "/instances/box-a/file" }, sub),
            hasCode(controlErrorCodes.ownerAccessDenied),
        );

    const cases: readonly {
        allowed: boolean;
        layer: string;
        payload: Record<string, string>;
        reasonRe?: RegExp;
        spaceKind: "root" | "context";
        stateless?: boolean;
    }[] = [
        {
            allowed: true,
            layer: "allowed",
            payload: { method: "set", path: "/instances/box-a/secret" },
            spaceKind: "root",
        },
        {
            allowed: false,
            layer: "status",
            payload: { as: "ctx:ctx-1", method: "open", path: "/instances/box-a/browser" },
            reasonRe: /disabled or stopped/u,
            spaceKind: "context",
        },
        {
            allowed: false,
            layer: "remote-acl",
            payload: { as: "ctx-1", method: "read", path: "/instances/box-c/file" },
            reasonRe: /security\.remote/u,
            spaceKind: "context",
        },
        {
            allowed: false,
            layer: "mask",
            payload: { as: "ctx-1", method: "read", path: "/instances/box-b/file" },
            reasonRe: /masked/u,
            spaceKind: "context",
        },
        {
            allowed: false,
            layer: "visibility",
            payload: { as: "ctx-1", method: "set", path: "/instances/box-a/secret" },
            spaceKind: "context",
        },
        {
            allowed: true,
            layer: "allowed",
            payload: { as: "instance:box-a", method: "read", path: "/instances/box-b/file" },
            spaceKind: "context",
            stateless: true,
        },
        {
            allowed: false,
            layer: "remote-acl",
            payload: { as: "stateless:box-a", method: "read", path: "/instances/box-c/file" },
            spaceKind: "context",
            stateless: true,
        },
    ];
    for (const tc of cases) {
        const res = await call(tc.payload, OWNER_SUBJECT);
        assert.deepEqual(
            [res.allowed, res.layer, res.actor.kind, res.effectiveSpace.kind],
            [tc.allowed, tc.layer, "owner", tc.spaceKind],
        );
        if (tc.stateless !== undefined)
            assert.equal((res.effectiveSpace as { stateless?: boolean }).stateless, tc.stateless);
        if (tc.reasonRe) assert.match(res.reason, tc.reasonRe);
    }

    assert.deepEqual(
        [
            core.registry.policyEpoch,
            core.registry.listContexts().length,
            core.registry.getStatelessContext(UUID_A),
        ],
        [epochBefore, ctxCountBefore, undefined],
    );
    await assert.rejects(
        () =>
            call(
                { as: "ctx:missing", method: "read", path: "/instances/box-a/file" },
                OWNER_SUBJECT,
            ),
        hasCode(controlErrorCodes.invalidTarget),
    );
    await assert.rejects(
        () =>
            call(
                { as: "instance:missing", method: "read", path: "/instances/box-a/file" },
                OWNER_SUBJECT,
            ),
        hasCode(controlErrorCodes.instanceNotFound),
    );
    for (const badCtx of ["ctx-disabled", "ctx-expired"])
        assert.throws(
            () => resolveDowngradeSpace(badCtx, { objectCore: core }),
            hasCode(controlErrorCodes.invalidTarget),
        );
    core.dispose();
});

test("CLI Endpoint + ModelCommandBroker enforce --as policy, descriptor-driven browser/secret methods, bind-bundle, -i=val, non-interactive io, and never emit allow on denial or undefined throw", async () => {
    const events: ObjectAuthAuditEvent[] = [],
        core = seedAuthCore((ev) => events.push(ev));
    const optStr = Type.Optional(Type.String({ minLength: 1 }));
    const str = Type.String({ minLength: 1 });
    const skillCap = defineCapabilityObject({
        id: "skill",
        methods: [{ name: "list", summary: "List." }],
        scopeLevel: "instance",
        summary: "Skill.",
    });
    const fileCap = defineCapabilityObject({
        id: "file",
        methods: [
            { name: "read", summary: "Read." },
            { mutating: true, name: "write", summary: "Write." },
        ],
        scopeLevel: "instance",
        summary: "File.",
    });
    const secretCap = defineCapabilityObject({
        id: "secret",
        methods: [
            { name: "get", summary: "Get." },
            {
                cli: { positionals: ["key", "value"] },
                input: Type.Object({ key: str, value: str }),
                mutating: true,
                name: "set",
                summary: "Set.",
                visibility: "owner",
            },
            {
                cli: { aliases: ["rm"], positionals: ["key"] },
                input: Type.Object({ key: str }),
                mutating: true,
                name: "delete",
                summary: "Delete.",
                visibility: "owner",
            },
        ],
        scopeLevel: "instance",
        summary: "Secret.",
    });
    const browserCap = defineCapabilityObject({
        cli: { fallbackMethod: "exec", globalFlags: { profile: "p" } },
        id: "browser",
        methods: [
            { mutating: true, name: "open", summary: "Open." },
            { input: Type.Object({ profile: optStr }), name: "snapshot", summary: "Snapshot." },
            {
                cli: { positionals: ["ref"] },
                input: Type.Object({ profile: optStr, ref: str }),
                mutating: true,
                name: "click",
                summary: "Click.",
            },
            {
                cli: { aliases: ["profile create"], positionals: ["name"] },
                input: Type.Object({ name: str }),
                mutating: true,
                name: "createProfile",
                summary: "Create profile.",
            },
            {
                cli: { aliases: ["files export"], positionals: ["file", "destination"] },
                input: Type.Object({ destination: str, file: str, profile: optStr }),
                mutating: true,
                name: "exportFile",
                summary: "Export file.",
            },
            {
                cli: { hidden: true, passthroughArgs: true },
                input: Type.Object({ args: Type.Array(str, { minItems: 1 }), profile: optStr }),
                mutating: true,
                name: "exec",
                summary: "Exec.",
            },
        ],
        scopeLevel: "instance",
        summary: "Browser.",
    });
    for (const cap of [skillCap, fileCap, secretCap, browserCap])
        core.registry.registerDefinition(compileCapabilityToObjectDefinition(cap.descriptor));
    for (const id of [UUID_A, UUID_B])
        core.registry.upsertCapability({
            capabilityId: "skill",
            definitionId: "skill",
            instanceId: id,
        });
    core.registry.upsertCapability({
        capabilityId: "browser",
        definitionId: "browser",
        instanceId: UUID_B,
        status: "active",
    });
    core.projection.setRef("ctx-2", {
        kind: "bind-bundle",
        permission: { allowCapabilities: ["file", "browser"], readOnly: true },
        targetInstanceId: UUID_B,
        workspace: "/srv/b",
    });
    assert.deepEqual(extractExplicitInstanceArg(["-i=box-b", "list"]), {
        explicitInstance: "box-b",
        rest: ["list"],
    });

    const endpoint = new Endpoint({ host: "@control" });
    const fakeInst = (
        name: string,
        remoteAcl: readonly string[],
        disabledExtensions: readonly string[] = [],
    ) =>
        ({
            commandSessions: { onClose: () => () => {}, onOpen: () => () => {} },
            config: { disabledExtensions, name, remoteAcl },
        }) as unknown as Instance;
    const instances = [
        fakeInst("box-a", ["box-b"], ["browser"]),
        fakeInst("box-b", []),
        fakeInst("box-c", []),
    ];

    let nativeCalls = 0,
        lastModelIo: CliCommandIo | undefined;
    const modelCalls: Array<{
        commandId: string;
        instance?: string;
        method: string;
        workspace?: string;
    }> = [];
    const caps = [skillCap, browserCap, secretCap, fileCap].map((cap) => ({
        binding: {
            invoke: async (
                method: string,
                _input: unknown,
                inv: { instance?: string; io?: CliCommandIo; workspace?: string },
            ) => {
                lastModelIo = inv.io;
                modelCalls.push({
                    commandId: cap.descriptor.id,
                    ...(inv.instance ? { instance: inv.instance } : {}),
                    method,
                    ...(inv.workspace ? { workspace: inv.workspace } : {}),
                });
                await inv.io?.writeStdout("out");
                await inv.io?.writeStderr("err");
                return `model:${cap.descriptor.id}:${inv.instance}:${method}`;
            },
        },
        declaration: cap.descriptor,
        extensionId: cap.descriptor.id,
        id: cap.descriptor.id,
        pointId: capabilityObjects.id,
    }));
    const modelCommands = new CliExtensionCommandService(
        {
            acquireRegistration: async (_pointId, id) => {
                const found = caps.find((c) => c.id === id);
                if (!found) throw new Error(`Missing ${id}`);
                return {
                    extensionId: found.extensionId,
                    lease: { release() {} } as never,
                    registration: found as never,
                };
            },
            listDeclarations: () =>
                caps.map((c) => ({
                    declaration: c.declaration,
                    extensionId: c.extensionId,
                    generation: "g1",
                    id: c.id,
                    pointId: c.pointId,
                })),
        },
        { surface: "model" },
    );
    const broker = new ModelCommandBroker({
        changes: { onChange: () => () => {} },
        commands: modelCommands,
        contexts: {
            environment: {},
            registry: {
                assertInstanceAvailable: async (ctxId: string, t: string) => {
                    if (ctxId === "ctx-1" && t === "box-b") throw new Error("masked");
                },
                isInstanceMasked: (ctxId: string, t: string) => ctxId === "ctx-1" && t === "box-b",
                referenceInstance: async () => ({ current: true }),
                resolveEnvironment: async (_c: string, t: string) => ({
                    instance: t,
                    workspace: t === "box-b" ? "/srv/b" : "/repo-a",
                }),
                validateForInstance: async () => ({
                    environments: [{ instance: "box-a", workspace: "/repo-a" }],
                }),
            },
        } as never,
        endpoint,
        instances: { list: () => instances },
        objectCore: core,
    });
    const cliPort = createCliRouteModule(
        {
            command: async (commandId, argv) => {
                if (argv[0] === "deny-owner")
                    throw createRemoteError({
                        code: controlErrorCodes.ownerAccessDenied,
                        message: "requires owner authority",
                        retryable: false,
                    });
                if (argv[0] === "boom") throw new Error("unexpected boom");
                if (argv[0] === "throw-undef") throw undefined;
                nativeCalls += 1;
                return { kind: "text", text: `native:${commandId}:${argv.join(",")}` };
            },
            list: () => [
                { extensionId: "skill", id: "skill", title: "Skill" },
                { extensionId: "mcp", id: "mcp", title: "MCP" },
            ],
        },
        { modelCommands: broker, objectCore: core },
    );
    const cliOp = cliPort.operations.find((op) => op.name === "cliCommand")!.handle;
    const invokeCli = async (
        payload: Record<string, JsonValue>,
        subject: { id: string; kind: string } = OWNER_SUBJECT,
    ) => await cliOp({ id: "c", name: "cliCommand", payload }, makeRpcContext(subject));

    assert.equal(
        ((await invokeCli({ argv: ["list"], commandId: "skill" })) as { text: string }).text,
        "native:skill:list",
    );
    assert.deepEqual(
        [events.at(-1)?.decision, events.at(-1)?.effectiveSpace.kind],
        ["allow", "root"],
    );

    const beforeDenied = events.length;
    await assert.rejects(
        () => invokeCli({ argv: ["deny-owner"], commandId: "skill" }),
        hasCode(controlErrorCodes.ownerAccessDenied),
    );
    assert.equal(
        events.slice(beforeDenied).some((e) => e.decision === "allow"),
        false,
    );
    assert.equal(events.at(-1)?.decision, "deny");
    for (const bad of ["boom", "throw-undef"]) {
        const before = events.length;
        await assert.rejects(() => invokeCli({ argv: [bad], commandId: "skill" }));
        assert.equal(
            events.slice(before).some((e) => e.decision === "allow"),
            false,
            bad,
        );
    }

    assert.equal(
        (
            (await invokeCli({ argv: ["list"], asSpace: "ctx-1", commandId: "skill" })) as {
                text: string;
            }
        ).text,
        "model:skill:box-a:list",
    );
    assert.deepEqual(
        [
            nativeCalls,
            modelCalls[0]!.workspace,
            events.at(-1)?.decision,
            (events.at(-1)?.effectiveSpace as { ctxId?: string }).ctxId,
        ],
        [1, "/repo-a", "allow", "ctx-1"],
    );

    const denyCases: readonly [string, Record<string, JsonValue>, string, string?][] = [
        [
            "mask",
            { argv: ["--instance", "box-b", "list"], asSpace: "ctx-1", commandId: "skill" },
            "mask",
        ],
        [
            "-i=val mask",
            { argv: ["-i=box-b", "list"], asSpace: "ctx-1", commandId: "skill" },
            "mask",
        ],
        [
            "remote-acl",
            { argv: ["--instance", "box-c", "list"], asSpace: "ctx-1", commandId: "skill" },
            "remote-acl",
        ],
        ["disabled toggle", { argv: ["open"], asSpace: "ctx-1", commandId: "browser" }, "status"],
        [
            "owner-only cmd",
            { argv: ["add", "demo"], asSpace: "ctx-1", commandId: "mcp" },
            "visibility",
        ],
        [
            "owner-only method",
            { argv: ["set", "k", "v"], asSpace: "ctx-1", commandId: "secret" },
            "visibility",
        ],
        [
            "rm alias -> delete",
            { argv: ["rm", "k"], asSpace: "ctx-1", commandId: "secret" },
            "visibility",
        ],
        [
            "bind-bundle cap excluded",
            { argv: ["-i=box-b", "list"], asSpace: "ctx-2", commandId: "skill" },
            "bundle-permission",
        ],
        [
            "bind-bundle readOnly",
            { argv: ["-i=box-b", "write"], asSpace: "ctx-2", commandId: "file" },
            "bundle-permission",
            "write",
        ],
        [
            "browser global flag --profile click",
            {
                argv: ["-i=box-b", "--profile", "work", "click", "e1"],
                asSpace: "ctx-2",
                commandId: "browser",
            },
            "bundle-permission",
            "click",
        ],
        [
            "browser 2-word alias profile create",
            {
                argv: ["-i=box-b", "profile", "create", "work"],
                asSpace: "ctx-2",
                commandId: "browser",
            },
            "bundle-permission",
            "createProfile",
        ],
        [
            "browser 2-word alias files export",
            {
                argv: ["-i=box-b", "files", "export", "a", "b"],
                asSpace: "ctx-2",
                commandId: "browser",
            },
            "bundle-permission",
            "exportFile",
        ],
        [
            "browser fallback exec reload",
            { argv: ["-i=box-b", "reload"], asSpace: "ctx-2", commandId: "browser" },
            "bundle-permission",
            "exec",
        ],
    ];
    const callsBeforeDenies = modelCalls.length;
    for (const [label, payload, expectedLayer, expectedMethod] of denyCases) {
        const before = events.length;
        await assert.rejects(
            () => invokeCli(payload),
            hasCode(controlErrorCodes.cliAccessDenied),
            label,
        );
        const emitted = events.slice(before);
        assert.equal(
            emitted.some((e) => e.decision === "allow"),
            false,
            label,
        );
        assert.deepEqual(
            [emitted.at(-1)?.decision, emitted.at(-1)?.layer, emitted.at(-1)?.actor.kind],
            ["deny", expectedLayer, "owner"],
            label,
        );
        if (expectedMethod !== undefined)
            assert.equal(emitted.at(-1)?.method, expectedMethod, label);
    }
    assert.equal(
        modelCalls.length,
        callsBeforeDenies,
        "denied commands must never invoke capability bindings",
    );

    assert.equal(
        (
            (await invokeCli({
                argv: ["-i=box-b", "--profile", "work", "snapshot"],
                asSpace: "ctx-2",
                commandId: "browser",
            })) as { text: string }
        ).text,
        "model:browser:box-b:snapshot",
    );
    assert.deepEqual([events.at(-1)?.decision, events.at(-1)?.method], ["allow", "snapshot"]);

    const outChunks: string[] = [],
        errChunks: string[] = [];
    const interactiveIo: CliCommandIo = {
        readInput: async () => new Uint8Array([1]),
        requestInput: async () => undefined,
        writeStderr: async (t) => {
            errChunks.push(t);
        },
        writeStdout: async (t) => {
            outChunks.push(t);
        },
    };
    const downgradedP = downgradeOwnerPrincipal(ownerRoot(), {
        ctxId: "ctx-2",
        entryInstanceId: UUID_A,
        entryInstanceName: "box-a",
        kind: "context",
    });
    await broker.executeDowngraded({
        argv: ["-i=box-b", "read"],
        commandId: "file",
        ctxId: "ctx-2",
        entryInstance: "box-a",
        io: interactiveIo,
        principal: downgradedP,
        requestId: "r-io",
        signal: new AbortController().signal,
        stateless: false,
    });
    assert.equal(await lastModelIo!.readInput(), undefined);
    await assert.rejects(
        () => lastModelIo!.requestInput({ raw: true }),
        /cannot request interactive input/u,
    );
    assert.deepEqual([outChunks, errChunks], [["out"], ["err"]]);

    await assert.rejects(
        () =>
            invokeCli(
                { argv: ["list"], asSpace: "ctx-1", commandId: "skill" },
                { id: "worker-1", kind: "worker" },
            ),
        hasCode(controlErrorCodes.ownerAccessDenied),
    );
    broker.close();
    endpoint.close();
    core.dispose();
});

test("Code Route emits AUTH_AUDIT for code.describe and code.eval (native, --as, denials never emit allow)", async () => {
    const events: ObjectAuthAuditEvent[] = [],
        core = seedAuthCore((ev) => events.push(ev));
    const seen: Array<{
        audience: string;
        ctxId?: string;
        instance?: string;
        localOwner: boolean;
    }> = [];
    const provider: CodeObjectProvider = {
        describe: (p) => [
            {
                id: "secret",
                scopeLevel: "instance",
                summary: "Secret.",
                methods: [
                    {
                        audiences: ["native", "model"],
                        inputSchema: {
                            additionalProperties: false,
                            properties: {},
                            type: "object",
                        },
                        name: "get",
                        summary: "Get.",
                    },
                    ...(p.audience === "native"
                        ? [
                              {
                                  audiences: ["native" as const],
                                  inputSchema: {
                                      additionalProperties: false,
                                      properties: {},
                                      type: "object",
                                  },
                                  name: "set",
                                  summary: "Set.",
                              },
                          ]
                        : []),
                ],
            },
        ],
        describeGlobal: () => [],
        invoke: async (_obj, method, _in, ctx) => {
            seen.push({
                audience: ctx.audience,
                ...(ctx.ctxId ? { ctxId: ctx.ctxId } : {}),
                ...(ctx.instance ? { instance: ctx.instance } : {}),
                localOwner: ctx.localOwner,
            });
            return { method };
        },
        owns: (id) => id === "secret",
    };
    const codePort = createCodeRouteModule(new CodeService({ providers: [provider] }), {
        contexts: {
            registry: {
                validateForInstance: async () => ({
                    environments: [{ instance: "box-a", workspace: "/repo-a" }],
                }),
            },
        } as never,
        objectCore: core,
    });
    const describeOp = codePort.operations.find((op) => op.name === "describe")!.handle,
        evalStream = codePort.streams!.find((op) => op.name === "eval")!;
    const runEval = async (
        payload: Record<string, JsonValue>,
        subject: { id: string; kind: string } = OWNER_SUBJECT,
    ) => {
        let closed: JsonValue | undefined, cancelled: unknown;
        await evalStream.handle(
            {
                cancel: async (e: unknown) => {
                    cancelled = e;
                },
                close: async (v?: JsonValue) => {
                    closed = v;
                },
                onCancel: () => () => undefined,
                onClose: () => () => undefined,
                onData: () => () => undefined,
                send: async () => undefined,
            } as never,
            { id: "c", name: "eval", payload },
            makeRpcContext(subject),
        );
        return { cancelled, closed };
    };

    await describeOp(
        { id: "d1", name: "describe", payload: { instance: "box-a" } },
        makeRpcContext(OWNER_SUBJECT),
    );
    assert.deepEqual(
        [events.at(-1)?.decision, events.at(-1)?.method, events.at(-1)?.effectiveSpace.kind],
        ["allow", "describe", "root"],
    );
    await describeOp(
        { id: "d2", name: "describe", payload: { asSpace: "ctx-1" } },
        makeRpcContext(OWNER_SUBJECT),
    );
    assert.deepEqual(
        [
            events.at(-1)?.decision,
            events.at(-1)?.method,
            events.at(-1)?.actor.kind,
            events.at(-1)?.effectiveSpace.kind,
        ],
        ["allow", "describe", "owner", "context"],
    );
    const beforeDescDeny = events.length;
    await assert.rejects(
        async () =>
            await describeOp(
                { id: "d3", name: "describe", payload: { asSpace: "ctx-1", instance: "box-b" } },
                makeRpcContext(OWNER_SUBJECT),
            ),
        hasCode(controlErrorCodes.codeAccessDenied),
    );
    assert.equal(
        events.slice(beforeDescDeny).some((e) => e.decision === "allow"),
        false,
    );
    assert.deepEqual(
        [events.at(-1)?.decision, events.at(-1)?.layer, events.at(-1)?.method],
        ["deny", "mask", "describe"],
    );

    assert.equal(
        (
            await runEval({
                instance: "box-a",
                source: "await devshell.secret.set()",
                workspace: "/repo-a",
            })
        ).cancelled,
        undefined,
    );
    assert.deepEqual(
        [
            seen.at(-1)?.audience,
            seen.at(-1)?.localOwner,
            events.at(-1)?.decision,
            events.at(-1)?.effectiveSpace.kind,
        ],
        ["native", true, "allow", "root"],
    );
    assert.equal(
        (await runEval({ asSpace: "ctx-1", source: "await devshell.secret.get()" })).cancelled,
        undefined,
    );
    assert.deepEqual(
        [
            seen.at(-1)?.audience,
            seen.at(-1)?.localOwner,
            seen.at(-1)?.ctxId,
            seen.at(-1)?.instance,
            events.at(-1)?.decision,
            (events.at(-1)?.effectiveSpace as { ctxId?: string }).ctxId,
        ],
        ["model", false, "ctx-1", "box-a", "allow", "ctx-1"],
    );

    const beforeMethodDeny = events.length;
    assert.ok(
        (await runEval({ asSpace: "ctx-1", source: "await devshell.secret.set()" })).cancelled !==
            undefined,
    );
    assert.equal(
        events.slice(beforeMethodDeny).some((e) => e.decision === "allow"),
        false,
    );
    assert.equal(events.at(-1)?.decision, "deny");

    for (const [payload, layer] of [
        [{ asSpace: "ctx-1", instance: "box-b", source: "1+1" }, "mask"],
        [{ asSpace: "ctx-1", source: "1+1", workspace: "/etc" }, "space"],
    ] as const) {
        await assert.rejects(() => runEval(payload), hasCode(controlErrorCodes.codeAccessDenied));
        assert.deepEqual(
            [events.at(-1)?.decision, events.at(-1)?.layer, events.at(-1)?.actor.kind],
            ["deny", layer, "owner"],
        );
    }
    const beforeNonCliDesc = events.length;
    assert.throws(
        () =>
            describeOp(
                { id: "d-web", name: "describe", payload: {} },
                { ...makeRpcContext(OWNER_SUBJECT), peer: "web" },
            ),
        hasCode(controlErrorCodes.codeAccessDenied),
    );
    assert.deepEqual(
        [
            events.slice(beforeNonCliDesc).some((e) => e.decision === "allow"),
            events.at(-1)?.decision,
            events.at(-1)?.method,
            events.at(-1)?.path,
        ],
        [false, "deny", "describe", "/control/code"],
    );
    const beforeUndefEval = events.length;
    assert.ok((await runEval({ source: "throw undefined;" })).cancelled !== undefined);
    assert.equal(
        events.slice(beforeUndefEval).some((e) => e.decision === "allow"),
        false,
    );
    await assert.rejects(
        () => runEval({ asSpace: "ctx-1", source: "1+1" }, { id: "worker-1", kind: "worker" }),
        hasCode(controlErrorCodes.ownerAccessDenied),
    );
    core.dispose();
});

test("shouldLogAuthAuditEvent suppresses only allowed owner-root polling status calls", () => {
    const base: ObjectAuthAuditEvent = {
        actor: { channel: "web-session", kind: "owner", subjectId: "session:1" },
        decision: "allow",
        effectiveSpace: { kind: "root" },
        layer: "allowed",
        method: "status",
        path: "/control/auth",
        reason: "Authorized.",
        timestamp: "2026-12-17T00:00:00.000Z",
    };
    assert.equal(shouldLogAuthAuditEvent(base), false);
    assert.equal(
        shouldLogAuthAuditEvent({ ...base, method: "get", path: "/control/overview" }),
        false,
    );
    assert.equal(
        shouldLogAuthAuditEvent({ ...base, method: "status", path: "/control/server" }),
        false,
    );
    // Denials, mutations, auth.explain, downgraded spaces, and non-owner actors are always logged.
    assert.equal(shouldLogAuthAuditEvent({ ...base, decision: "deny", layer: "space" }), true);
    assert.equal(shouldLogAuthAuditEvent({ ...base, method: "explain" }), true);
    assert.equal(
        shouldLogAuthAuditEvent({
            ...base,
            effectiveSpace: {
                ctxId: "ctx-1",
                entryInstanceId: UUID_A,
                entryInstanceName: "box-a",
                kind: "context",
            },
        }),
        true,
    );
    assert.equal(
        shouldLogAuthAuditEvent({
            ...base,
            actor: {
                entryInstanceId: UUID_A,
                entryInstanceName: "box-a",
                kind: "mcp-client",
                subjectId: "c1",
            },
        }),
        true,
    );
});
