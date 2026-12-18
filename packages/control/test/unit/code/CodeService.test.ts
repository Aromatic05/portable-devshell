import assert from "node:assert/strict";
import test from "node:test";

import { defineCapabilityObject } from "@portable-devshell/extension/capability";
import {
    createDefaultControlConfig,
    type CodeLogEntry,
    type JsonValue,
} from "@portable-devshell/shared";

import type {
    CodeExecutionPrincipal,
    CodeMethodInvocationContext,
    CodeObjectDescriptor,
    CodeObjectProvider,
} from "../../../src/code/Api.js";
import { createControlCodeObjectProvider } from "../../../src/code/Public.js";
import { ToolCallCodeObjectProvider } from "../../../src/code/registry/ToolCallProvider.js";
import { schemaToTsType } from "../../../src/code/schema/DtsEmitter.js";
import { validateMethodInput } from "../../../src/code/schema/Validate.js";
import { CodeService } from "../../../src/code/Service.js";
import { CodeExtensionObjectService } from "../../../src/extension/api/point/code/Service.js";
import { InstanceRegistry } from "../../../src/instance/Registry.js";
import { ToolCallRegistryState } from "../../../src/toolcall/Registry.js";

const createTestPrincipal = (
    overrides: Partial<CodeExecutionPrincipal> = {},
): CodeExecutionPrincipal => ({
    audience: "native",
    localOwner: true,
    requestId: "req-test",
    ...overrides,
});

function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function makeProvider(
    descriptors: readonly CodeObjectDescriptor[],
    invoke: CodeObjectProvider["invoke"],
    extra: Partial<CodeObjectProvider> = {},
): CodeObjectProvider {
    return {
        describe: (principal) =>
            descriptors.map((desc) => ({
                ...desc,
                methods: desc.methods.filter((m) => m.audiences.includes(principal.audience)),
            })),
        describeGlobal: () => descriptors,
        invoke,
        owns: (id) => descriptors.some((d) => d.id === id),
        ...extra,
    };
}

function mockWorkerInstance(
    name: string,
    opts: {
        createdAt?: string;
        defaultWorkspace?: string;
        mcpEnabled?: boolean;
        provider?: "local" | "ssh";
        remoteAcl?: string[];
        tools?: unknown[];
    } = {},
) {
    const tools = opts.tools ?? [];
    return {
        config: {
            ...(opts.createdAt === undefined ? {} : { createdAt: opts.createdAt }),
            ...(opts.defaultWorkspace === undefined
                ? {}
                : { defaultWorkspace: opts.defaultWorkspace }),
            enabled: true,
            mcpEnabled: opts.mcpEnabled ?? true,
            name,
            provider: opts.provider ?? ("local" as const),
            ...(opts.remoteAcl === undefined ? {} : { remoteAcl: opts.remoteAcl }),
        },
        supervision: { snapshot: () => ({ daemonState: "running", ready: true }) },
        toolCallHooks: { addHook: () => () => undefined },
        toolDefinitions: {
            get: (toolName: string) =>
                (tools as Array<{ name: string }>).find((t) => t.name === toolName),
            list: () => tools,
            register: () => ({ dispose() {}, replace() {} }),
        },
    };
}

function createMockProviders() {
    const invocations: Array<{
        input: JsonValue;
        instance?: string;
        method: string;
        objectId: string;
        parentCallId: string;
        workspace?: string;
    }> = [];
    const closedHandles: string[] = [];
    const both = ["native", "model"] as ("native" | "model")[];
    const emptyObj: JsonValue = { additionalProperties: false, properties: {}, type: "object" };
    const descriptors: CodeObjectDescriptor[] = [
        {
            callable: true,
            id: "instance",
            scopeLevel: "control",
            summary: "Instance lifecycle and handle factory.",
            methods: [
                {
                    audiences: both,
                    inputSchema: emptyObj,
                    name: "list",
                    summary: "List instances.",
                    outputSchema: {
                        items: {
                            properties: { name: { type: "string" } },
                            required: ["name"],
                            type: "object",
                        },
                        type: "array",
                    },
                },
            ],
        },
        {
            id: "bash",
            scopeLevel: "instance",
            summary: "Shell command execution.",
            methods: [
                {
                    audiences: both,
                    name: "run",
                    summary: "Run a shell command.",
                    inputSchema: {
                        additionalProperties: false,
                        properties: { command: { type: "string" }, delayMs: { type: "integer" } },
                        required: ["command"],
                        type: "object",
                    },
                    outputSchema: {
                        properties: { exitCode: { type: "number" }, stdout: { type: "string" } },
                        required: ["exitCode", "stdout"],
                        type: "object",
                    },
                },
            ],
        },
        {
            id: "file",
            scopeLevel: "instance",
            summary: "Workspace file tools.",
            methods: [
                {
                    audiences: both,
                    name: "glob",
                    summary: "Glob workspace files.",
                    inputSchema: {
                        additionalProperties: false,
                        properties: { patterns: { items: { type: "string" }, type: "array" } },
                        required: ["patterns"],
                        type: "object",
                    },
                },
            ],
        },
        {
            callable: true,
            id: "session",
            scopeLevel: "control",
            summary: "Scoped handle test object.",
            methods: [
                { audiences: both, inputSchema: emptyObj, name: "list", summary: "List sessions." },
            ],
        },
    ];

    const provider = makeProvider(
        descriptors,
        async (
            objectId,
            method,
            input,
            context: CodeMethodInvocationContext,
        ): Promise<JsonValue> => {
            invocations.push({
                input,
                method,
                objectId,
                parentCallId: context.parentCallId,
                ...(context.instance === undefined ? {} : { instance: context.instance }),
                ...(context.workspace === undefined ? {} : { workspace: context.workspace }),
            });
            if (objectId === "instance" && method === "list")
                return [{ name: "alpha-local" }, { name: "beta-ssh" }];
            if (objectId === "bash" && method === "run") {
                const rec = input as { command: string; delayMs?: number };
                if (rec.delayMs !== undefined) {
                    await new Promise<void>((resolve, reject) => {
                        const timer = setTimeout(resolve, rec.delayMs);
                        context.signal.addEventListener(
                            "abort",
                            () => {
                                clearTimeout(timer);
                                reject(new Error("aborted"));
                            },
                            { once: true },
                        );
                    });
                }
                return {
                    exitCode: 0,
                    stdout: `${context.instance}:${context.workspace}:${rec.command}`,
                };
            }
            if (objectId === "file" && method === "glob") {
                return {
                    files: (input as { patterns: string[] }).patterns.map(
                        (p) => `${context.workspace}/${p}`,
                    ),
                };
            }
            return { ok: true };
        },
        {
            closeHandle: async (_objectId, handleId) => {
                closedHandles.push(handleId);
            },
            invokeHandle: async (_objectId, handleId, method, input) => ({
                handleId,
                input,
                method,
            }),
            openHandle: async (_objectId, target) => `handle:${JSON.stringify(target)}`,
        },
    );
    return { closedHandles, invocations, provider };
}

test("completion values preserve object literals across trailing comments, semicolons, and statements", async () => {
    const run = (source: string) =>
        new CodeService().eval({ source }, { principal: createTestPrincipal() });
    const cases: Array<[string, JsonValue]> = [
        ["{ok:true} // note", { ok: true }],
        ['{message:"ok", code:1} // note', { message: "ok", code: 1 }],
        ["{ok:true};", { ok: true }],
        ['/* start */ {ok:true, text:";"}; // end;', { ok: true, text: ";" }],
        ["{value: await Promise.resolve(1)} /* end */; ; /* ; */", { value: 1 }],
        ["{ok:true}; 42;", 42],
    ];
    for (const [source, expected] of cases) assert.deepEqual((await run(source)).value, expected);
    assert.equal((await run("{ console.log('once'); } ; 7;")).logs.length, 1);
});

test("CodeService evaluates completion values, top-level return, and streaming console logs", async () => {
    const service = new CodeService({ providers: [createMockProviders().provider] });

    const expr = await service.eval(
        { source: "await devshell.instance.list()" },
        { principal: createTestPrincipal() },
    );
    assert.equal(expr.hasValue, true);
    assert.deepEqual(expr.value, [{ name: "alpha-local" }, { name: "beta-ssh" }]);
    assert.equal(expr.meta.toolCalls, 1);

    const multi = await service.eval(
        { source: "const list = await devshell.instance.list(); list.length" },
        { principal: createTestPrincipal() },
    );
    assert.equal(multi.hasValue, true);
    assert.equal(multi.value, 2);

    const streamed: CodeLogEntry[] = [];
    const withReturn = await service.eval(
        {
            source: 'console.log("step", 1);\nconsole.warn("careful");\nconst list = await devshell.instance.list();\nreturn { count: list.length };',
        },
        { onLog: (entry) => streamed.push(entry), principal: createTestPrincipal() },
    );
    assert.deepEqual(withReturn.value, { count: 2 });
    assert.equal(streamed.length, 2);
    assert.equal(streamed[0]?.text, "step 1");
    assert.equal(streamed[1]?.level, "warn");
});

test("CodeService supports Promise.all concurrency and multi-instance handles", async () => {
    const { invocations, provider } = createMockProviders();
    const service = new CodeService({ providers: [provider] });
    const result = await service.eval(
        {
            instance: "alpha-local",
            workspace: "/repo",
            source: `
                const beta = devshell.instance({ name: "beta-ssh", workspace: "/srv/beta" });
                const altAlpha = devshell.withWorkspace("/repo/sub");
                const [a, b, c, files] = await Promise.all([
                    devshell.bash.run({ command: "pwd", delayMs: 25 }),
                    beta.bash.run({ command: "uname", delayMs: 25 }),
                    altAlpha.bash.run({ command: "id", delayMs: 25 }),
                    devshell.file.glob({ patterns: ["src/**/*.rs"] }),
                ]);
                return { a: a.stdout, b: b.stdout, c: c.stdout, files };
            `,
        },
        { principal: createTestPrincipal() },
    );
    assert.deepEqual(result.value, {
        a: "alpha-local:/repo:pwd",
        b: "beta-ssh:/srv/beta:uname",
        c: "alpha-local:/repo/sub:id",
        files: { files: ["/repo/src/**/*.rs"] },
    });
    assert.equal(invocations.length, 4);
    assert.ok(invocations.every((call) => call.parentCallId === result.meta.callId));
});

test("CodeService enforces sandbox isolation, infinite-loop timeout, and AbortSignal cancellation", async () => {
    const service = new CodeService({
        limits: { maxMemoryBytes: 16 * 1024 * 1024 },
        providers: [createMockProviders().provider],
    });

    const isolation = await service.eval(
        {
            source: '({ hasProcess: typeof process !== "undefined", hasRequire: typeof require !== "undefined", hasHost: typeof __devshell_host__ !== "undefined" })',
        },
        { principal: createTestPrincipal() },
    );
    assert.deepEqual(isolation.value, { hasHost: false, hasProcess: false, hasRequire: false });

    await assert.rejects(
        service.eval(
            { source: "while (true) {}", timeoutMs: 80 },
            { principal: createTestPrincipal() },
        ),
        /timed out/u,
    );

    const controller = new AbortController();
    const pending = service.eval(
        {
            instance: "alpha-local",
            source: 'await devshell.bash.run({ command: "slow", delayMs: 5000 })',
            workspace: "/repo",
        },
        { principal: createTestPrincipal(), signal: controller.signal },
    );
    setTimeout(() => controller.abort(new Error("stop now")), 25);
    await assert.rejects(pending, /cancelled/u);
});

test("CodeService produces self-healing Proxy/schema errors, .d.ts help, and closes scoped handles", async () => {
    const { closedHandles, provider } = createMockProviders();
    const service = new CodeService({ providers: [provider] });
    const principal = createTestPrincipal();

    await assert.rejects(
        service.eval(
            { instance: "alpha-local", source: "devshell.file.find({})", workspace: "/repo" },
            { principal },
        ),
        /Unknown method: devshell\.file\.find[\s\S]*glob\(/u,
    );
    await assert.rejects(
        service.eval(
            {
                instance: "alpha-local",
                source: 'await devshell.bash.run({ cmd: "ls" })',
                workspace: "/repo",
            },
            { principal },
        ),
        /missing required "command"[\s\S]*unexpected key "cmd"[\s\S]*Signature:[\s\S]*devshell\.bash\.run\(/u,
    );
    await assert.rejects(
        service.eval({ source: 'await devshell.bash.run({ command: "ls" })' }, { principal }),
        /No active instance\/workspace is bound/u,
    );

    const helpResult = await service.eval({ source: 'devshell.help("bash")' }, { principal });
    assert.match(String(helpResult.value), /declare namespace devshell\.bash/u);
    assert.match(String(helpResult.value), /run\(input: \{ command: string/u);

    const described = service.describe({}, principal);
    assert.ok(described.namespaces.includes("instance"));
    assert.match(described.dts, /interface DevShellRoot extends InstanceHandle/u);

    const handleResult = await service.eval(
        {
            source: 'const s = devshell.session("github"); return { keys: Object.getOwnPropertyNames(s), pinged: await s.ping({ hello: "world" }), protoOk: Object.getPrototypeOf(s) !== null };',
        },
        { principal },
    );
    assert.deepEqual(handleResult.value, {
        keys: ["help", "tools"],
        pinged: { handleId: 'handle:"github"', input: { hello: "world" }, method: "ping" },
        protoOk: true,
    });
    assert.deepEqual(closedHandles, ['handle:"github"']);
});

test("DtsEmitter and Validate expand JSON Schema $ref/$defs, method drill-down, and explicit callableSignature", async () => {
    const fileProvider = makeProvider(
        [
            {
                id: "file",
                scopeLevel: "instance",
                summary: "File inspection.",
                methods: [
                    {
                        audiences: ["native", "model"],
                        name: "read",
                        summary: "Read one or more files from the workspace.",
                        description:
                            "Read one or more files from the workspace.\nContent lines include `N:` prefixes; use selector `1-10:raw` for exact ranges.",
                        inputSchema: {
                            $defs: {
                                FileReadRequest: {
                                    additionalProperties: false,
                                    required: ["path"],
                                    type: "object",
                                    properties: {
                                        path: {
                                            description: "Workspace-relative file path.",
                                            type: "string",
                                        },
                                        selector: {
                                            description: "Optional line selector such as 1-20:raw.",
                                            type: "string",
                                        },
                                        view: { $ref: "#/$defs/FileReadView" },
                                    },
                                },
                                FileReadView: {
                                    enum: ["auto", "content", "metadata", "outline"],
                                    type: "string",
                                },
                            },
                            additionalProperties: false,
                            required: ["files"],
                            type: "object",
                            properties: {
                                files: {
                                    items: { $ref: "#/$defs/FileReadRequest" },
                                    type: "array",
                                },
                            },
                        },
                    },
                ],
            },
        ],
        async () => ({ files: [] }),
    );
    const service = new CodeService({ providers: [fileProvider] });
    const principal = createTestPrincipal();

    assert.match(
        service.describe({ target: "file" }, principal).dts,
        /files: \(\{ path: string; selector\?: string; view\?: "auto" \| "content" \| "metadata" \| "outline" \}\)\[\]/u,
    );
    const methodDts = service.describe({ target: "file.read" }, principal).dts;
    assert.match(methodDts, /Content lines include `N:` prefixes/u);
    assert.match(methodDts, /files\[\]\.selector: Optional line selector/u);
    assert.match(methodDts, /declare namespace devshell\.file \{[\s\S]*function read\(/u);
    await assert.rejects(
        service.eval(
            {
                instance: "alpha-local",
                source: 'await devshell.file.read({ files: ["README.md"] })',
                workspace: "/repo",
            },
            { principal },
        ),
        /files\[0\] must be an object \(got string\)[\s\S]*path: string/u,
    );

    const callableService = new CodeService({
        providers: [
            makeProvider(
                [
                    {
                        callable: true,
                        id: "instance",
                        methods: [],
                        scopeLevel: "control",
                        summary: "Custom callable without explicit signature.",
                    },
                    {
                        callable: true,
                        callableSignature: "(target: { id: string }): CustomHandle",
                        id: "custom",
                        methods: [],
                        scopeLevel: "control",
                        summary: "Custom callable with explicit signature.",
                    },
                ],
                async () => undefined,
            ),
        ],
    });
    const instanceDts = callableService.describe({ target: "instance" }, principal).dts;
    assert.match(instanceDts, /\/\/ Callable: devshell\.instance\(target: unknown\): unknown/u);
    assert.doesNotMatch(instanceDts, /InstanceHandle/u);
    const overviewDts = callableService.describe({}, principal).dts;
    assert.match(overviewDts, /readonly instance: \{ \(target: unknown\): unknown;/u);
    assert.match(overviewDts, /readonly custom: \{ \(target: \{ id: string \}\): CustomHandle;/u);
});

test("QuickJsEngine handles unawaited promises, queued bursts, JSON tampering, and embedded NULs", async () => {
    const { closedHandles, provider } = createMockProviders();
    const principal = createTestPrincipal();
    const service = new CodeService({
        providers: [
            {
                ...provider,
                invokeHandle: async (_o, _h, method) => {
                    if (method === "fail") throw new Error("Remote tool failed cleanly");
                    return { ok: true, method };
                },
            },
        ],
    });

    const resolved = await service.eval(
        {
            instance: "alpha-local",
            source: 'devshell.bash.run({ command: "pwd", delayMs: 15 })',
            workspace: "/repo",
        },
        { principal },
    );
    assert.deepEqual(resolved.value, { exitCode: 0, stdout: "alpha-local:/repo:pwd" });
    await assert.rejects(
        service.eval({ source: 'devshell.session("ops").fail({ x: 1 })' }, { principal }),
        /Remote tool failed cleanly/u,
    );
    const abandoned = await service.eval(
        {
            instance: "alpha-local",
            source: 'devshell.bash.run({ command: "slow", delayMs: 200 }); 42',
            workspace: "/repo",
        },
        { principal },
    );
    assert.equal(abandoned.value, 42);
    assert.ok(closedHandles.length >= 1);

    const tampered = await service.eval(
        {
            instance: "alpha-local",
            workspace: "/repo",
            source: 'globalThis.JSON.parse = () => { throw new Error("pwned"); }; const list = await devshell.instance.list(); delete globalThis.JSON; const run = await devshell.bash.run({ command: "echo ok" }); return { count: list.length, first: list[0].name, stdout: run.stdout };',
        },
        { principal },
    );
    assert.deepEqual(tampered.value, {
        count: 2,
        first: "alpha-local",
        stdout: "alpha-local:/repo:echo ok",
    });

    const nulService = new CodeService({
        providers: [{ ...provider, invoke: async () => "left\0right" }],
    });
    assert.equal(
        (await nulService.eval({ source: "devshell.session.list()" }, { principal })).value,
        "left\0right",
    );

    let active = 0,
        peak = 0;
    const burstService = new CodeService({
        limits: { maxConcurrentCalls: 4, maxQueuedCalls: 64 },
        providers: [
            makeProvider(
                [
                    {
                        id: "work",
                        scopeLevel: "control",
                        summary: "Work.",
                        methods: [
                            {
                                audiences: ["native", "model"],
                                inputSchema: {
                                    additionalProperties: false,
                                    properties: { id: { type: "number" } },
                                    required: ["id"],
                                    type: "object",
                                },
                                name: "step",
                                summary: "Async step.",
                            },
                        ],
                    },
                ],
                async (_o, _m, input) => {
                    active += 1;
                    peak = Math.max(peak, active);
                    await new Promise((r) => setTimeout(r, 10));
                    active -= 1;
                    return { id: (input as { id: number }).id * 2 };
                },
            ),
        ],
    });
    const res = await burstService.eval(
        {
            source: "const ids = Array.from({ length: 24 }, (_, i) => i + 1); return (await Promise.all(ids.map((id) => devshell.work.step({ id })))).map((x) => x.id);",
        },
        { principal },
    );
    assert.equal(Array.isArray(res.value) ? res.value.length : 0, 24);
    assert.equal((res.value as number[])[23], 48);
    assert.ok(peak >= 2 && peak <= 4, `expected peak concurrency in [2,4], got ${peak}`);
});

test("schemaToTsType and validateMethodInput cover oneOf, unions, tuples, combined and recursive schemas", () => {
    const oneOfMethod: CodeObjectDescriptor["methods"][number] = {
        audiences: ["native"],
        name: "choose",
        summary: "Requires exactly one variant.",
        inputSchema: {
            oneOf: [
                { properties: { a: { type: "string" } }, required: ["a"], type: "object" },
                { properties: { b: { type: "string" } }, required: ["b"], type: "object" },
            ],
        },
    };
    assert.deepEqual(validateMethodInput("test", oneOfMethod, { a: "only-a" }), { a: "only-a" });
    assert.deepEqual(validateMethodInput("test", oneOfMethod, { b: "only-b" }), { b: "only-b" });
    assert.throws(
        () => validateMethodInput("test", oneOfMethod, { a: "both", b: "both" }),
        /must match exactly one allowed schema variant/u,
    );
    assert.throws(
        () => validateMethodInput("test", oneOfMethod, {}),
        /does not match any allowed schema variant/u,
    );

    assert.equal(
        schemaToTsType({
            type: "array",
            items: {
                anyOf: [
                    { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
                    { type: "string" },
                ],
            },
        }),
        "({ id: string } | string)[]",
    );

    const tupleSchema = {
        type: "array",
        prefixItems: [{ type: "integer" }, { type: "string" }],
        minItems: 1,
        items: false,
    };
    assert.deepEqual(
        validateMethodInput(
            "probe",
            { name: "lookup", inputSchema: tupleSchema, audiences: ["native"], summary: "Lookup" },
            [1, "id"],
        ),
        [1, "id"],
    );
    assert.equal(schemaToTsType(tupleSchema), "[number, string?]");
    assert.equal(
        schemaToTsType({ ...tupleSchema, items: { type: "boolean" } }),
        "[number, string?, ...boolean[]]",
    );

    const parent = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    assert.equal(
        schemaToTsType({ ...parent, allOf: [{ properties: { note: { type: "string" } } }] }),
        "{ tag: string } & { note?: string }",
    );
    assert.equal(
        schemaToTsType({ ...parent, anyOf: [{ required: ["x"] }, { required: ["y"] }] }),
        "{ tag: string } & ({ x: unknown } | { y: unknown })",
    );
    assert.equal(
        schemaToTsType({
            $ref: "#/$defs/node",
            $defs: { node: { type: "object", properties: { child: { $ref: "#/$defs/node" } } } },
        }),
        "{ child?: unknown }",
    );
});

test("QuickJsEngine enforces sync CPU limits, export deadlines, async resolution deadlines, and blocks pending mutations", async () => {
    const cpuTimeout = { code: "control.codeEvalTimeout", message: /synchronous CPU limit/u };
    const service = new CodeService({
        limits: { defaultTimeoutMs: 10_000, maxSyncCpuMs: 100 },
        providers: [],
    });
    const principal = createTestPrincipal();

    const startedAt = Date.now();
    await assert.rejects(
        () => service.eval({ source: "while (true) {}", timeoutMs: 10_000 }, { principal }),
        cpuTimeout,
    );
    assert.ok(
        Date.now() - startedAt < 2_500,
        "sync CPU guard must interrupt long before the 10s wall-clock timeout",
    );

    const busy = "const end = Date.now() + 400; while (Date.now() < end) {} return 42;";
    const evalShort = (source: string, timeoutMs = 2_000) =>
        service.eval({ source, timeoutMs }, { principal });
    for (const src of [
        `({ get value() { ${busy} } })`,
        `({ toJSON() { ${busy} } })`,
        `throw { toJSON() { ${busy} } }`,
    ]) {
        await assert.rejects(evalShort(src), cpuTimeout);
    }
    await assert.rejects(evalShort(`({ toJSON() { ${busy} } })`, 100), {
        code: "control.codeEvalTimeout",
        message: /timed out after 100ms/u,
    });

    const { provider, invocations } = createMockProviders();
    await assert.rejects(
        new CodeService({ limits: { maxSyncCpuMs: 100 }, providers: [provider] }).eval(
            {
                source: 'Object.defineProperty(Array.prototype, "then", { get() { const end = Date.now() + 400; while (Date.now() < end) {} } }); (await devshell.instance.list()).length;',
                timeoutMs: 2_000,
            },
            { principal },
        ),
        cpuTimeout,
    );
    assert.deepEqual(
        invocations.map((c) => c.method),
        ["list"],
    );

    const disabled: string[] = [];
    const extProvider = createControlCodeObjectProvider({
        extensionControl: {
            disable: async (id: string) => {
                disabled.push(id);
            },
        },
    } as unknown as Parameters<typeof createControlCodeObjectProvider>[0]);
    await assert.rejects(
        new CodeService({ limits: { maxSyncCpuMs: 100 }, providers: [extProvider] }).eval(
            { source: 'devshell.extension.disable({ id: "demo" }); while (true) {}' },
            { principal },
        ),
        cpuTimeout,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(disabled, []);
});

test("CodeService propagates deadlineMs to providers and includes logs and observedTasks on timeout", async () => {
    let seenDeadlineMs: number | undefined;
    const provider = makeProvider(
        [
            {
                id: "bash",
                scopeLevel: "instance",
                summary: "Shell",
                methods: [
                    {
                        audiences: ["native", "model"],
                        inputSchema: {
                            additionalProperties: true,
                            properties: { command: { type: "string" } },
                            required: ["command"],
                            type: "object",
                        },
                        name: "run",
                        summary: "Run shell command.",
                    },
                ],
            },
        ],
        async (_o, _m, input, context) => {
            seenDeadlineMs = context.deadlineMs;
            if ((input as { command?: string }).command === "hang")
                await new Promise((r) => setTimeout(r, 2_000));
            return {
                cursor: "tc3_cursor_1",
                task: { id: "process-1", status: "running" },
                termination: "running",
            };
        },
    );
    const before = Date.now();
    await assert.rejects(
        () =>
            new CodeService({ providers: [provider] }).eval(
                {
                    source: 'console.log("starting build"); const first = await devshell.bash.run({ command: "start" }); await devshell.bash.run({ command: "hang" }); first;',
                    timeoutMs: 250,
                },
                { principal: createTestPrincipal({ instance: "alpha", workspace: "/repo" }) },
            ),
        (error: unknown) => {
            const body = error as {
                code?: string;
                details?: {
                    logs?: Array<{ text?: string }>;
                    observedTasks?: Array<{ cursor?: string; status?: string; taskId?: string }>;
                };
            };
            assert.equal(body.code, "control.codeEvalTimeout");
            assert.equal(body.details?.logs?.[0]?.text, "starting build");
            assert.deepEqual(body.details?.observedTasks, [
                { cursor: "tc3_cursor_1", status: "running", taskId: "process-1" },
            ]);
            return true;
        },
    );
    assert.ok(
        seenDeadlineMs !== undefined &&
            seenDeadlineMs >= before + 200 &&
            seenDeadlineMs <= before + 2_000,
        `expected deadlineMs near start+250ms, got ${String(seenDeadlineMs)}`,
    );
});

test("cancellation during lazy extension activation or handle open releases lease and closes late handles", async () => {
    const sessionDecl = defineCapabilityObject({
        callable: true,
        id: "session",
        scopeLevel: "control",
        summary: "Session capability",
        methods: [
            {
                audiences: ["native"],
                input: { type: "object" },
                name: "list",
                summary: "List sessions",
            },
        ],
    }).descriptor;

    const activating = deferred(),
        resume = deferred(),
        events: string[] = [];
    const ext1 = new CodeExtensionObjectService({
        listDeclarations: () => [{ declaration: sessionDecl, extensionId: "sessions" }],
        acquireRegistration: async () => {
            activating.resolve();
            await resume.promise;
            return {
                lease: { release: () => events.push("release") },
                registration: { binding: { invoke: () => events.push("invoke") } },
            };
        },
    } as unknown as ConstructorParameters<typeof CodeExtensionObjectService>[0]);
    const c1 = new AbortController();
    const r1 = new CodeService({ providers: [ext1] }).eval(
        { source: "await devshell.session.list()" },
        { principal: createTestPrincipal(), signal: c1.signal },
    );
    await activating.promise;
    c1.abort();
    await assert.rejects(r1, { code: "control.codeEvalCancelled" });
    resume.resolve();
    await new Promise<void>((r) => setImmediate(r));
    assert.deepEqual(events, ["release"]);

    const opening = deferred(),
        handle = deferred<string>(),
        closed: string[] = [];
    let releases = 0;
    const ext2 = new CodeExtensionObjectService({
        listDeclarations: () => [{ declaration: sessionDecl, extensionId: "sessions" }],
        acquireRegistration: async () => ({
            lease: {
                release: () => {
                    releases += 1;
                },
            },
            registration: {
                binding: {
                    closeHandle: (id: string) => {
                        closed.push(id);
                    },
                    invoke: async () => null,
                    openHandle: () => {
                        opening.resolve();
                        return handle.promise;
                    },
                },
            },
        }),
    } as unknown as ConstructorParameters<typeof CodeExtensionObjectService>[0]);
    const c2 = new AbortController();
    const r2 = new CodeService({ providers: [ext2] }).eval(
        { source: 'await devshell.session("ops").read()' },
        { principal: createTestPrincipal(), signal: c2.signal },
    );
    await opening.promise;
    c2.abort();
    await assert.rejects(r2, /cancelled/u);
    handle.resolve("late");
    await new Promise<void>((r) => setImmediate(r));
    assert.deepEqual(closed, ["late"]);
    assert.equal(releases, 1);
});

test(
    "handle cleanup honors evaluation deadline, cancellation, and defers closing until in-flight settles",
    { timeout: 5000 },
    async () => {
        const startBlockedCleanup = (timeoutMs: number) => {
            const closing = deferred(),
                finish = deferred(),
                controller = new AbortController();
            const service = new CodeService({
                providers: [
                    {
                        ...createMockProviders().provider,
                        closeHandle: () => {
                            closing.resolve();
                            return finish.promise;
                        },
                    },
                ],
            });
            const result = service.eval(
                { source: 'await devshell.session("ops").read()', timeoutMs },
                { principal: createTestPrincipal(), signal: controller.signal },
            );
            return { closing, controller, finish, result };
        };

        const timed = startBlockedCleanup(250);
        await timed.closing.promise;
        await assert.rejects(timed.result, /timed out after 250ms/u);
        timed.finish.resolve();

        const cancelled = startBlockedCleanup(5000);
        await cancelled.closing.promise;
        cancelled.controller.abort();
        await assert.rejects(cancelled.result, /cancelled/u);
        cancelled.finish.resolve();

        const started = deferred(),
            finish = deferred(),
            closed = deferred(),
            events: string[] = [];
        const deferredService = new CodeService({
            providers: [
                {
                    ...createMockProviders().provider,
                    closeHandle: async () => {
                        events.push("closed");
                        closed.resolve();
                    },
                    invokeHandle: async () => {
                        started.resolve();
                        await finish.promise;
                        events.push("settled");
                        return null;
                    },
                },
            ],
        });
        const controller = new AbortController();
        const pending = deferredService.eval(
            { source: "devshell.session().read()" },
            { principal: createTestPrincipal(), signal: controller.signal },
        );
        await started.promise;
        controller.abort();
        await assert.rejects(pending, { code: "control.codeEvalCancelled" });
        assert.deepEqual(events, []);
        finish.resolve();
        await closed.promise;
        assert.deepEqual(events, ["settled", "closed"]);
    },
);

test("value/log UTF-8 budgets, non-JSON results, and thrown non-callable toString errors", async () => {
    const principal = createTestPrincipal();
    const service = new CodeService();

    const large = await service.eval(
        { source: 'return ("中".repeat(100000) + "\\n").repeat(2)' },
        { principal },
    );
    assert.equal(large.meta.truncatedValue, true);
    assert.ok(Buffer.byteLength(JSON.stringify(large.value)) <= 256 * 1024);
    assert.match((large.value as { preview: string }).preview, /^"中/u);

    const escaped = await new CodeService({ limits: { maxValueBytes: 128 } }).eval(
        { source: 'return "\\n".repeat(1000)' },
        { principal },
    );
    assert.equal(escaped.meta.truncatedValue, true);
    assert.ok(Buffer.byteLength(JSON.stringify(escaped.value)) <= 128);

    const streamed: CodeLogEntry[] = [];
    const emptyLogs = await new CodeService({ limits: { maxLogBytes: 128 } }).eval(
        { source: 'for (let i = 0; i < 10; i++) console.log(""); 42' },
        { onLog: (entry) => streamed.push(entry), principal },
    );
    assert.equal(emptyLogs.meta.truncatedLogs, true);
    assert.equal(emptyLogs.logs.length, 2);
    assert.deepEqual(streamed, emptyLogs.logs);
    assert.ok(Buffer.byteLength(JSON.stringify(emptyLogs.logs)) <= 128);

    for (const [source, re] of [
        ["return 123n", /bigint/u],
        ["return { id: 123n, name: 'ok' }", /bigint/u],
        ["return { k: undefined }", /undefined/u],
        ["const obj = {}; obj.self = obj; return obj", /circular|cyclic/u],
    ] as const) {
        await assert.rejects(service.eval({ source }, { principal }), re);
    }
    assert.equal(
        (await service.eval({ source: "return undefined" }, { principal })).hasValue,
        false,
    );

    await assert.rejects(
        service.eval(
            { source: 'console.log("progress"); throw { toString: null, reason: "offline" }' },
            { principal },
        ),
        (error: Error & { code: string; details: { logs: CodeLogEntry[] } }) => {
            assert.equal(error.code, "control.codeEvalFailed");
            assert.match(error.message, /offline/u);
            assert.deepEqual(
                error.details.logs.map((log) => log.text),
                ["progress"],
            );
            return true;
        },
    );
});

test("rejects lossy arguments before dispatch or lazy handle creation and snapshots handle target", async () => {
    const { provider, invocations, closedHandles } = createMockProviders();
    const run = (source: string) =>
        new CodeService({ providers: [provider] }).eval(
            { source },
            { principal: createTestPrincipal() },
        );
    const bad: Array<[string, RegExp]> = [
        ["devshell.session.list(null)", /Invalid arguments/u],
        ["devshell.session(new Date(NaN)).close()", /non-JSON/u],
        ["devshell.session({profile:'work',toJSON(){return {}}}).close()", /non-JSON/u],
        ["devshell.session({[Symbol('profile')]:'work'}).close()", /non-JSON/u],
        ["devshell.session.list({toJSON(){return {}}})", /non-JSON/u],
        ["devshell.session('work').close({x:new Date()})", /non-JSON/u],
        ["devshell.session.list({ profile: () => 'work' })", /non-JSON/u],
        ["devshell.session(() => 'work').close()", /non-JSON/u],
        ["devshell.session('work').close({ id: 1n })", /non-JSON/u],
        ["devshell.session('work').close({ ids: [NaN] })", /non-JSON/u],
    ];
    for (const [source, re] of bad) await assert.rejects(run(source), re);
    assert.deepEqual(invocations, []);
    assert.deepEqual(closedHandles, []);

    const result = await run(
        "const target = { profile: 'work' }; const handle = devshell.session(target); target.profile = 'other'; return await handle.read(null);",
    );
    assert.deepEqual(result.value, {
        handleId: 'handle:{"profile":"work"}',
        input: null,
        method: "read",
    });
});

test("Code Mode validates boolean, combined, recursive, and non-object schemas and renders matching help", async () => {
    const calls: string[] = [];
    const schemas: Record<string, JsonValue> = {
        deny: false,
        tuple: {
            type: "array",
            prefixItems: [{ type: "integer" }],
            unevaluatedItems: { type: "integer" },
        },
        dependent: {
            type: "object",
            dependentSchemas: { id: { properties: { id: { type: "integer" } } } },
        },
        extra: { type: "object", unevaluatedProperties: { type: "integer" } },
        click: {
            type: "object",
            properties: { count: { type: "integer" }, x: { type: "number" } },
        },
        search: {
            type: "object",
            properties: { limit: { type: "integer", minimum: 1, maximum: 20 } },
        },
        either: { type: "object", required: ["tag"], anyOf: [{ type: "object" }] },
        both: { type: "object", required: ["tag"], allOf: [{ type: "object" }] },
        choose: { type: "object", oneOf: [{ required: ["tag"] }, { required: ["id"] }] },
        tree: {
            $ref: "#/$defs/node",
            $defs: {
                node: {
                    type: "object",
                    required: ["tag"],
                    properties: { tag: { type: "string" }, child: { $ref: "#/$defs/node" } },
                },
            },
        },
    };
    const probeService = new CodeService({
        providers: [
            makeProvider(
                [
                    {
                        id: "probe",
                        scopeLevel: "control",
                        summary: "Probe",
                        methods: Object.entries(schemas).map(([name, inputSchema]) => ({
                            audiences: ["native"],
                            inputSchema,
                            name,
                            summary: name,
                        })),
                    },
                ],
                async (_o, method) => {
                    calls.push(method);
                    return method;
                },
            ),
        ],
    });
    const runProbe = (src: string) =>
        probeService.eval(
            { source: `devshell.probe.${src}` },
            { principal: createTestPrincipal() },
        );
    for (const bad of [
        "deny()",
        "search({limit: 21})",
        "either()",
        "both()",
        "tree({tag:'ok',child:{tag:1}})",
        "tuple([9007199254740993])",
        "tuple([1, -9007199254740993])",
        "dependent({id: 9007199254740993})",
        "extra({id: 9007199254740993})",
        "click({count: 9007199254740993})",
        "click({count: -9007199254740993})",
    ]) {
        await assert.rejects(runProbe(bad), /Invalid arguments/u);
    }
    assert.equal(
        (await runProbe("click({count: Number.MAX_SAFE_INTEGER, x: 1e20})")).value,
        "click",
    );
    assert.equal((await runProbe("choose({tag:'ok'})")).value, "choose");
    assert.deepEqual(calls, ["click", "choose"]);

    const nonObjSchemas: Record<string, JsonValue> = {
        flag: { type: "boolean" },
        choice: { oneOf: [{ type: "string" }, { type: "number" }] },
        nullable: { type: ["object", "null"] },
        tags: { type: "array", items: { type: "string" } },
        label: { $ref: "#/$defs/name", $defs: { name: { type: "string" } } },
    };
    const helpService = new CodeService({
        providers: [
            makeProvider(
                [
                    {
                        id: "probe",
                        scopeLevel: "control",
                        summary: "Probe",
                        methods: Object.entries(nonObjSchemas).map(([name, inputSchema]) => ({
                            audiences: ["native"],
                            inputSchema,
                            name,
                            summary: name,
                        })),
                    },
                ],
                async (_o, _m, input) => input,
            ),
        ],
    });
    const runHelp = (src: string) =>
        helpService.eval({ source: `devshell.probe.${src}` }, { principal: createTestPrincipal() });
    const help = String((await runHelp("help()")).value);
    for (const re of [
        /flag\(input: boolean\)/u,
        /choice\(input: string \| number\)/u,
        /nullable\(input\?: Record<string, unknown> \| null\)/u,
        /tags\(input: string\[\]\)/u,
        /label\(input: string\)/u,
    ]) {
        assert.match(help, re);
    }
    await assert.rejects(runHelp("flag()"), /flag\(input: boolean\)/u);
    assert.equal((await runHelp("flag(false)")).value, false);
    assert.deepEqual((await runHelp("nullable()")).value, {});
    assert.equal((await runHelp("nullable(null)")).value, null);
});

test("native Code Mode binds default local instance, resolves cwd for local handles, and rejects invalid defaultInstance", async () => {
    const { invocations, provider } = createMockProviders();
    const describedInstances: Array<string | undefined> = [];
    const instanceAwareProvider: CodeObjectProvider = {
        ...provider,
        describe(principal, instance) {
            describedInstances.push(instance);
            const all = provider.describe(principal, instance);
            return instance === undefined ? all.filter((d) => d.scopeLevel === "control") : all;
        },
    };
    const instances = new InstanceRegistry([
        mockWorkerInstance("local-newer", { createdAt: "2026-01-03T00:00:00.000Z" }) as never,
        mockWorkerInstance("local-primary", { createdAt: "2026-01-01T00:00:00.000Z" }) as never,
        mockWorkerInstance("remote-server", {
            createdAt: "2025-12-01T00:00:00.000Z",
            provider: "ssh",
        }) as never,
    ]);
    const service = new CodeService({ instances, providers: [instanceAwareProvider] });
    const cwdPrincipal = createTestPrincipal({ workingDirectory: "/home/dev/repo" });

    assert.ok(service.describe({}, createTestPrincipal()).namespaces.includes("file"));
    assert.equal(describedInstances.at(-1), "local-primary");

    await service.eval(
        {
            source: 'await devshell.file.glob({ patterns: ["*"] })',
            workingDirectory: "/home/dev/repo",
        },
        { principal: cwdPrincipal },
    );
    assert.equal(invocations.at(-1)?.instance, "local-primary");
    assert.equal(invocations.at(-1)?.workspace, "/home/dev/repo");

    const secondary = await service.eval(
        {
            source: 'const target = devshell.instance("local-newer"); await target.file.glob({ patterns: ["*"] }); return target.workspace;',
            workingDirectory: "/home/dev/repo",
        },
        { principal: cwdPrincipal },
    );
    assert.equal(secondary.value, "/home/dev/repo");
    assert.equal(invocations.at(-1)?.instance, "local-newer");
    assert.equal(invocations.at(-1)?.workspace, "/home/dev/repo");

    await assert.rejects(
        service.eval(
            {
                source: 'await devshell.instance("remote-server").file.glob({ patterns: ["*"] })',
                workingDirectory: "/home/dev/repo",
            },
            { principal: cwdPrincipal },
        ),
        /requires a non-empty workspace path/u,
    );

    const cfg = createDefaultControlConfig();
    cfg.control.defaultInstance = "missing-local";
    const invalidDefaultService = new CodeService({
        config: () => cfg,
        instances,
        providers: [instanceAwareProvider],
    });
    assert.throws(
        () => invalidDefaultService.describe({}, createTestPrincipal()),
        /control\.defaultInstance "missing-local"/u,
    );
    await assert.rejects(
        invalidDefaultService.eval({ source: "1 + 1" }, { principal: createTestPrincipal() }),
        /control\.defaultInstance "missing-local"/u,
    );
});

test("mcpEnabled=false keeps worker tools visible to native Code Mode while hiding and rejecting them for model Code Mode", async () => {
    const fileTool = {
        description: "Match files by glob.",
        inputSchema: {
            properties: { patterns: { items: { type: "string" }, type: "array" } },
            required: ["patterns"],
            type: "object",
        },
        name: "file_glob",
    };
    const enabledEntry = mockWorkerInstance("mcp-entry", {
        createdAt: "2026-01-01T00:00:00.000Z",
        defaultWorkspace: "/srv/entry",
        mcpEnabled: true,
        remoteAcl: ["*"],
        tools: [fileTool],
    });
    const disabledLocal = mockWorkerInstance("disabled-local", {
        createdAt: "2026-01-02T00:00:00.000Z",
        defaultWorkspace: "/srv/disabled",
        mcpEnabled: false,
        tools: [fileTool],
    });

    const nativeRegistry = new InstanceRegistry([disabledLocal as never]);
    const nativeToolRegistry = new ToolCallRegistryState();
    nativeToolRegistry.bind({
        changes: { onChange: () => () => undefined },
        instances: { list: () => [disabledLocal as never], onAdding: () => () => undefined },
    });
    assert.deepEqual(nativeToolRegistry.list("disabled-local"), []);
    const nativeService = new CodeService({
        instances: nativeRegistry,
        providers: [
            new ToolCallCodeObjectProvider({
                endpoint: {} as never,
                toolRegistry: nativeToolRegistry,
            }),
        ],
    });
    const nativeDescribed = nativeService.describe({}, createTestPrincipal());
    assert.ok(nativeDescribed.namespaces.includes("file"));
    assert.match(nativeDescribed.dts, /readonly file: \{ \/\* glob \*\/ \}/u);
    assert.match(nativeService.describe({ target: "file" }, createTestPrincipal()).dts, /glob\(/u);

    const modelInstances = new InstanceRegistry([enabledEntry as never, disabledLocal as never]);
    const modelToolRegistry = new ToolCallRegistryState();
    modelToolRegistry.bind({
        changes: { onChange: () => () => undefined },
        instances: {
            list: () => [enabledEntry as never, disabledLocal as never],
            onAdding: () => () => undefined,
        },
    });
    const provider = new ToolCallCodeObjectProvider({
        endpoint: {} as never,
        toolRegistry: modelToolRegistry,
    });
    const modelService = new CodeService({
        instances: modelInstances,
        providers: [
            createControlCodeObjectProvider({ endpoint: {} as never, instances: modelInstances }),
            provider,
        ],
    });
    const modelPrincipal = createTestPrincipal({
        audience: "model",
        autoRemote: true,
        instance: "mcp-entry",
        localOwner: false,
        workspace: "/srv/entry",
    });

    assert.equal(provider.owns("file", modelPrincipal, "disabled-local"), false);
    assert.deepEqual(provider.describe(modelPrincipal, "disabled-local"), []);
    assert.equal(provider.owns("file", modelPrincipal, "mcp-entry"), true);
    await assert.rejects(
        provider.invoke(
            "file",
            "glob",
            { patterns: ["*"] },
            {
                audience: "model",
                instance: "disabled-local",
                localOwner: false,
                parentCallId: "call-1",
                requestId: "req-1",
                signal: new AbortController().signal,
                workspace: "/srv/disabled",
            },
        ),
        /Worker method devshell\.file\.glob is unavailable/u,
    );
    const evalResult = await modelService.eval(
        {
            source: 'const remote = devshell.instance("disabled-local"); return { entryHasFile: Object.keys(devshell).includes("file"), remoteKeys: Object.keys(remote), remoteHasFile: Object.keys(remote).includes("file") };',
        },
        { principal: modelPrincipal },
    );
    assert.deepEqual(evalResult.value, {
        entryHasFile: true,
        remoteHasFile: false,
        remoteKeys: ["name", "workspace", "withWorkspace", "ready"],
    });
});
