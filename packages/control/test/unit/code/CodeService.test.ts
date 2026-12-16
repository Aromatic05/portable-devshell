import assert from "node:assert/strict";
import test from "node:test";

import type { CodeLogEntry, JsonValue } from "@portable-devshell/shared";

import type {
    CodeExecutionPrincipal,
    CodeMethodInvocationContext,
    CodeObjectDescriptor,
    CodeObjectProvider,
} from "../../../src/code/Api.js";
import { ControlNativeCodeObjectProvider } from "../../../src/code/registry/ControlNativeProvider.js";
import { CodeService } from "../../../src/code/Service.js";
import { CodeExtensionObjectService } from "../../../src/extension/api/point/code/Service.js";
import { ToolCallCodeObjectProvider } from "../../../src/code/registry/ToolCallProvider.js";
import { schemaToTsType } from "../../../src/code/schema/DtsEmitter.js";
import { validateMethodInput } from "../../../src/code/schema/Validate.js";
import { InstanceRegistry } from "../../../src/instance/Registry.js";
import { ToolCallRegistryState } from "../../../src/toolcall/Registry.js";

function createTestPrincipal(
    overrides: Partial<CodeExecutionPrincipal> = {},
): CodeExecutionPrincipal {
    return {
        audience: "native",
        localOwner: true,
        requestId: "req-test",
        ...overrides,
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

    const descriptors: CodeObjectDescriptor[] = [
        {
            callable: true,
            id: "instance",
            methods: [
                {
                    audiences: ["native", "model"],
                    inputSchema: { additionalProperties: false, properties: {}, type: "object" },
                    name: "list",
                    outputSchema: {
                        items: {
                            properties: { name: { type: "string" } },
                            required: ["name"],
                            type: "object",
                        },
                        type: "array",
                    },
                    summary: "List instances.",
                },
            ],
            scopeLevel: "control",
            summary: "Instance lifecycle and handle factory.",
        },
        {
            id: "bash",
            methods: [
                {
                    audiences: ["native", "model"],
                    inputSchema: {
                        additionalProperties: false,
                        properties: {
                            command: { type: "string" },
                            delayMs: { type: "integer" },
                        },
                        required: ["command"],
                        type: "object",
                    },
                    name: "run",
                    outputSchema: {
                        properties: {
                            exitCode: { type: "number" },
                            stdout: { type: "string" },
                        },
                        required: ["exitCode", "stdout"],
                        type: "object",
                    },
                    summary: "Run a shell command.",
                },
            ],
            scopeLevel: "instance",
            summary: "Shell command execution.",
        },
        {
            id: "file",
            methods: [
                {
                    audiences: ["native", "model"],
                    inputSchema: {
                        additionalProperties: false,
                        properties: {
                            patterns: { items: { type: "string" }, type: "array" },
                        },
                        required: ["patterns"],
                        type: "object",
                    },
                    name: "glob",
                    summary: "Glob workspace files.",
                },
            ],
            scopeLevel: "instance",
            summary: "Workspace file tools.",
        },
        {
            callable: true,
            id: "session",
            methods: [
                {
                    audiences: ["native", "model"],
                    inputSchema: { additionalProperties: false, properties: {}, type: "object" },
                    name: "list",
                    summary: "List sessions.",
                },
            ],
            scopeLevel: "control",
            summary: "Scoped handle test object.",
        },
    ];

    const provider: CodeObjectProvider = {
        describe: (principal) =>
            descriptors.map((desc) => ({
                ...desc,
                methods: desc.methods.filter((m) =>
                    m.audiences.includes(principal.audience),
                ),
            })),
        describeGlobal: () => descriptors,
        owns: (objectId) => descriptors.some((desc) => desc.id === objectId),
        invoke: async (
            objectId: string,
            method: string,
            input: JsonValue,
            context: CodeMethodInvocationContext,
        ): Promise<JsonValue> => {
            invocations.push({
                input,
                ...(context.instance === undefined ? {} : { instance: context.instance }),
                method,
                objectId,
                parentCallId: context.parentCallId,
                ...(context.workspace === undefined ? {} : { workspace: context.workspace }),
            });
            if (objectId === "instance" && method === "list") {
                return [{ name: "alpha-local" }, { name: "beta-ssh" }];
            }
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
                const rec = input as { patterns: string[] };
                return { files: rec.patterns.map((p) => `${context.workspace}/${p}`) };
            }
            return { ok: true };
        },
        openHandle: async (_objectId, target) => `handle:${JSON.stringify(target)}`,
        invokeHandle: async (_objectId, handleId, method, input) => ({
            handleId,
            input,
            method,
        }),
        closeHandle: async (_objectId, handleId) => {
            closedHandles.push(handleId);
        },
    };

    return { closedHandles, invocations, provider };
}

test("trailing line comments preserve object literal completion values", async () => {
    const service = new CodeService();
    const evaluate = (source: string) => service.eval({ source }, { principal: createTestPrincipal() });
    assert.deepEqual((await evaluate("{ok:true} // note")).value, { ok: true });
    assert.deepEqual((await evaluate('{message:"ok", code:1} // note')).value, { message: "ok", code: 1 });
});

test("object completion ignores trailing semicolons and comments without dropping later statements", async () => {
    const service = new CodeService();
    const run = (source: string) => service.eval({ source }, { principal: createTestPrincipal() });
    assert.deepEqual((await run("{ok:true};")).value, { ok: true });
    assert.deepEqual((await run('/* start */ {ok:true, text:";"}; // end;')).value, { ok: true, text: ";" });
    assert.deepEqual((await run("{value: await Promise.resolve(1)} /* end */; ; /* ; */")).value, { value: 1 });
    assert.equal((await run("{ok:true}; 42;")).value, 42);
    assert.equal((await run("{ console.log('once'); } ; 7;")).logs.length, 1);
});

test("CodeService evaluates completion values, top-level return, and console logs", async () => {
    const { provider } = createMockProviders();
    const service = new CodeService({ providers: [provider] });

    // Single expression auto-return without explicit `return`
    const expr = await service.eval(
        { source: "await devshell.instance.list()" },
        { principal: createTestPrincipal() },
    );
    assert.equal(expr.hasValue, true);
    assert.deepEqual(expr.value, [{ name: "alpha-local" }, { name: "beta-ssh" }]);
    assert.equal(expr.meta.toolCalls, 1);

    // Multi-statement with completion value
    const multi = await service.eval(
        { source: "const list = await devshell.instance.list(); list.length" },
        { principal: createTestPrincipal() },
    );
    assert.equal(multi.hasValue, true);
    assert.equal(multi.value, 2);

    // Explicit top-level return + streaming logs
    const streamed: CodeLogEntry[] = [];
    const withReturn = await service.eval(
        {
            source: [
                'console.log("step", 1);',
                'console.warn("careful");',
                "const list = await devshell.instance.list();",
                "return { count: list.length };",
            ].join("\n"),
        },
        {
            onLog: (entry) => streamed.push(entry),
            principal: createTestPrincipal(),
        },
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
            workspace: "/repo",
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
    const { provider } = createMockProviders();
    const service = new CodeService({
        limits: { maxMemoryBytes: 16 * 1024 * 1024 },
        providers: [provider],
    });

    const isolation = await service.eval(
        {
            source: `({
                hasProcess: typeof process !== "undefined",
                hasRequire: typeof require !== "undefined",
                hasHost: typeof __devshell_host__ !== "undefined",
            })`,
        },
        { principal: createTestPrincipal() },
    );
    assert.deepEqual(isolation.value, {
        hasHost: false,
        hasProcess: false,
        hasRequire: false,
    });

    // Hard interrupt synchronous infinite loop
    await assert.rejects(
        service.eval(
            { source: "while (true) {}", timeoutMs: 80 },
            { principal: createTestPrincipal() },
        ),
        /timed out/u,
    );

    // AbortSignal cancellation mid-flight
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

    // Unknown method on namespace lists available signatures
    await assert.rejects(
        service.eval(
            { instance: "alpha-local", source: "devshell.file.find({})", workspace: "/repo" },
            { principal: createTestPrincipal() },
        ),
        /Unknown method: devshell\.file\.find[\s\S]*glob\(/u,
    );

    // Schema validation error shows exact .d.ts signature
    await assert.rejects(
        service.eval(
            {
                instance: "alpha-local",
                source: 'await devshell.bash.run({ cmd: "ls" })',
                workspace: "/repo",
            },
            { principal: createTestPrincipal() },
        ),
        /missing required "command"[\s\S]*unexpected key "cmd"[\s\S]*Signature:[\s\S]*devshell\.bash\.run\(/u,
    );

    // Unbound instance guidance error
    await assert.rejects(
        service.eval(
            { source: 'await devshell.bash.run({ command: "ls" })' },
            { principal: createTestPrincipal() },
        ),
        /No active instance\/workspace is bound/u,
    );

    // Runtime help() and describe() emit compact .d.ts
    const helpResult = await service.eval(
        { source: 'devshell.help("bash")' },
        { principal: createTestPrincipal() },
    );
    assert.match(String(helpResult.value), /declare namespace devshell\.bash/u);
    assert.match(String(helpResult.value), /run\(input: \{ command: string/u);

    const described = service.describe({}, createTestPrincipal());
    assert.ok(described.namespaces.includes("instance"));
    assert.match(described.dts, /interface DevShellRoot extends InstanceHandle/u);

    // Scoped handle opens, invokes, and is forcibly closed when evaluation finishes
    const handleResult = await service.eval(
        {
            source: `
                const s = devshell.session("github");
                const keys = Object.getOwnPropertyNames(s);
                const protoOk = Object.getPrototypeOf(s) !== null;
                const pinged = await s.ping({ hello: "world" });
                return { keys, pinged, protoOk };
            `,
        },
        { principal: createTestPrincipal() },
    );
    assert.deepEqual(handleResult.value, {
        keys: ["help", "tools"],
        pinged: {
            handleId: 'handle:"github"',
            input: { hello: "world" },
            method: "ping",
        },
        protoOk: true,
    });
    assert.deepEqual(closedHandles, ['handle:"github"']);
});

test("DtsEmitter and Validate expand JSON Schema $ref/$defs and support method-level drill-down", async () => {
    const provider: CodeObjectProvider = {
        describe: () => [
            {
                id: "file",
                methods: [
                    {
                        audiences: ["native", "model"],
                        description:
                            "Read one or more files from the workspace.\nContent lines include `N:` prefixes; use selector `1-10:raw` for exact ranges.",
                        inputSchema: {
                            $defs: {
                                FileReadRequest: {
                                    additionalProperties: false,
                                    properties: {
                                        path: {
                                            description: "Workspace-relative file path.",
                                            type: "string",
                                        },
                                        selector: {
                                            description: "Optional line selector such as 1-20:raw.",
                                            type: "string",
                                        },
                                        view: {
                                            $ref: "#/$defs/FileReadView",
                                        },
                                    },
                                    required: ["path"],
                                    type: "object",
                                },
                                FileReadView: {
                                    enum: ["auto", "content", "metadata", "outline"],
                                    type: "string",
                                },
                            },
                            additionalProperties: false,
                            properties: {
                                files: {
                                    items: { $ref: "#/$defs/FileReadRequest" },
                                    type: "array",
                                },
                            },
                            required: ["files"],
                            type: "object",
                        },
                        name: "read",
                        summary: "Read one or more files from the workspace.",
                    },
                ],
                scopeLevel: "instance",
                summary: "File inspection.",
            },
        ],
        describeGlobal: () => provider.describe(createTestPrincipal()),
        invoke: async () => ({ files: [] }),
        owns: (id) => id === "file",
    };

    const service = new CodeService({ providers: [provider] });
    const principal = createTestPrincipal();

    // Namespace .d.ts expands $ref into structured object fields instead of unknown[]
    const nsDts = service.describe({ target: "file" }, principal).dts;
    assert.match(nsDts, /files: \(\{ path: string; selector\?: string; view\?: "auto" \| "content" \| "metadata" \| "outline" \}\)\[\]/u);

    // Exact method drill-down renders full untruncated description + field docs
    const methodDts = service.describe({ target: "file.read" }, principal).dts;
    assert.match(methodDts, /Content lines include `N:` prefixes/u);
    assert.match(methodDts, /files\[\]\.selector: Optional line selector/u);
    assert.match(methodDts, /declare namespace devshell\.file \{[\s\S]*function read\(/u);

    // Nested validation resolves $ref and rejects string elements with full expanded signature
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
});

test("QuickJsEngine auto-awaits unawaited completion promises and safely disposes abandoned pending calls", async () => {
    const { closedHandles, provider } = createMockProviders();
    const failingHandleProvider: CodeObjectProvider = {
        ...provider,
        invokeHandle: async (_obj, _handleId, method) => {
            if (method === "fail") {
                throw new Error("Remote tool failed cleanly");
            }
            return { ok: true, method };
        },
    };
    const service = new CodeService({ providers: [failingHandleProvider] });
    const principal = createTestPrincipal();

    // Unawaited promise completion value auto-awaits cleanly
    const resolved = await service.eval(
        {
            instance: "alpha-local",
            source: 'devshell.bash.run({ command: "pwd", delayMs: 15 })',
            workspace: "/repo",
        },
        { principal },
    );
    assert.deepEqual(resolved.value, { exitCode: 0, stdout: "alpha-local:/repo:pwd" });

    // Unawaited rejecting handle call produces a clean JS error instead of JS_FreeRuntime abort
    await assert.rejects(
        service.eval(
            { source: 'devshell.session("ops").fail({ x: 1 })' },
            { principal },
        ),
        /Remote tool failed cleanly/u,
    );

    // Abandoned fire-and-forget pending host promise disposes cleanly without aborting runtime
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
});

test("QuickJsEngine queues Promise.all bursts above maxConcurrentCalls instead of throwing", async () => {
    let active = 0;
    let peak = 0;
    const provider: CodeObjectProvider = {
        describe: () => [
            {
                id: "work",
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
                scopeLevel: "control",
                summary: "Work.",
            },
        ],
        describeGlobal: () => provider.describe(createTestPrincipal()),
        invoke: async (_obj, _method, input) => {
            active += 1;
            peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 10));
            active -= 1;
            return { id: (input as { id: number }).id * 2 };
        },
        owns: (id) => id === "work",
    };

    const service = new CodeService({
        limits: { maxConcurrentCalls: 4, maxQueuedCalls: 64 },
        providers: [provider],
    });
    const res = await service.eval(
        {
            source: `
                const ids = Array.from({ length: 24 }, (_, i) => i + 1);
                const out = await Promise.all(ids.map((id) => devshell.work.step({ id })));
                return out.map((x) => x.id);
            `,
        },
        { principal: createTestPrincipal() },
    );
    assert.equal(Array.isArray(res.value) ? res.value.length : 0, 24);
    assert.equal((res.value as number[])[23], 48);
    assert.ok(peak <= 4, `expected peak concurrency <= 4, got ${peak}`);
    assert.ok(peak >= 2, `expected real parallelism >= 2, got ${peak}`);
});

test("QuickJsEngine survives guest overriding or deleting globalThis.JSON.parse when returning host values", async () => {
    const { provider } = createMockProviders();
    const service = new CodeService({ providers: [provider] });

    const result = await service.eval(
        {
            instance: "alpha-local",
            source: `
                globalThis.JSON.parse = () => { throw new Error("pwned"); };
                const list = await devshell.instance.list();
                delete globalThis.JSON;
                const run = await devshell.bash.run({ command: "echo ok" });
                return { count: list.length, first: list[0].name, stdout: run.stdout };
            `,
            workspace: "/repo",
        },
        { principal: createTestPrincipal() },
    );
    assert.deepEqual(result.value, {
        count: 2,
        first: "alpha-local",
        stdout: "alpha-local:/repo:echo ok",
    });
});

test("Validate enforces oneOf to require exactly one matching subschema", () => {
    const method: CodeObjectDescriptor["methods"][number] = {
        audiences: ["native"],
        inputSchema: {
            oneOf: [
                {
                    properties: { a: { type: "string" } },
                    required: ["a"],
                    type: "object",
                },
                {
                    properties: { b: { type: "string" } },
                    required: ["b"],
                    type: "object",
                },
            ],
        },
        name: "choose",
        summary: "Requires exactly one variant.",
    };

    assert.deepEqual(
        validateMethodInput("test", method, { a: "only-a" }),
        { a: "only-a" },
    );
    assert.deepEqual(
        validateMethodInput("test", method, { b: "only-b" }),
        { b: "only-b" },
    );
    assert.throws(
        () => validateMethodInput("test", method, { a: "both", b: "both" }),
        /must match exactly one allowed schema variant/u,
    );
    assert.throws(
        () => validateMethodInput("test", method, {}),
        /does not match any allowed schema variant/u,
    );
});

test("DtsEmitter relies on explicit callableSignature without hardcoded instance fallback", async () => {
    const providerWithoutSig: CodeObjectProvider = {
        describe: () => [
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
        describeGlobal: () => providerWithoutSig.describe(createTestPrincipal()),
        invoke: async () => undefined,
        owns: (id) => id === "instance" || id === "custom",
    };
    const service = new CodeService({ providers: [providerWithoutSig] });
    const principal = createTestPrincipal();

    const instanceDts = service.describe({ target: "instance" }, principal).dts;
    assert.match(instanceDts, /\/\/ Callable: devshell\.instance\(target: unknown\): unknown/u);
    assert.doesNotMatch(instanceDts, /InstanceHandle/u);

    const overviewDts = service.describe({}, principal).dts;
    assert.match(
        overviewDts,
        /readonly instance: \{ \(target: unknown\): unknown;/u,
    );
    assert.match(
        overviewDts,
        /readonly custom: \{ \(target: \{ id: string \}\): CustomHandle;/u,
    );
});

test("QuickJsEngine interrupts synchronous CPU loops well before total wall-clock timeout", async () => {
    const service = new CodeService({
        limits: { defaultTimeoutMs: 10_000, maxSyncCpuMs: 100 },
        providers: [],
    });
    const startedAt = Date.now();
    await assert.rejects(
        () =>
            service.eval(
                { source: "while (true) {}", timeoutMs: 10_000 },
                { principal: createTestPrincipal() },
            ),
        (error: unknown) => {
            assert.equal((error as { code?: string }).code, "control.codeEvalTimeout");
            assert.match(
                (error as { message?: string }).message ?? "",
                /synchronous CPU limit/u,
            );
            return true;
        },
    );
    assert.ok(
        Date.now() - startedAt < 2_500,
        "sync CPU guard must interrupt long before the 10s wall-clock timeout",
    );
});

test("code_eval enforces CPU and wall deadlines while exporting guest values", async () => {
    const service = new CodeService({ limits: { maxSyncCpuMs: 100 }, providers: [] });
    const busy = "const end = Date.now() + 400; while (Date.now() < end) {} return 42;";
    const evaluate = (source: string, timeoutMs = 2_000) =>
        service.eval({ source, timeoutMs }, { principal: createTestPrincipal() });
    const cpuTimeout = { code: "control.codeEvalTimeout", message: /synchronous CPU limit/u };
    await assert.rejects(evaluate(`({ get value() { ${busy} } })`), cpuTimeout);
    await assert.rejects(evaluate(`({ toJSON() { ${busy} } })`), cpuTimeout);
    await assert.rejects(evaluate(`throw { toJSON() { ${busy} } }`), cpuTimeout);
    await assert.rejects(evaluate(`({ toJSON() { ${busy} } })`, 100), {
        code: "control.codeEvalTimeout", message: /timed out after 100ms/u,
    });
});

test("code_eval enforces the CPU deadline when resolving an async tool result", async () => {
    const { provider, invocations } = createMockProviders();
    const service = new CodeService({ limits: { maxSyncCpuMs: 100 }, providers: [provider] });
    const source = `
        Object.defineProperty(Array.prototype, "then", {
            get() {
                const end = Date.now() + 400;
                while (Date.now() < end) {}
            }
        });
        (await devshell.instance.list()).length;
    `;
    await assert.rejects(
        service.eval({ source, timeoutMs: 2_000 }, { principal: createTestPrincipal() }),
        { code: "control.codeEvalTimeout", message: /synchronous CPU limit/u },
    );
    assert.deepEqual(invocations.map(call => call.method), ["list"]);
});

test("CodeService propagates deadlineMs to providers and includes logs and observedTasks on timeout", async () => {
    let seenDeadlineMs: number | undefined;
    const provider: CodeObjectProvider = {
        describe: () => [
            {
                id: "bash",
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
                scopeLevel: "instance",
                summary: "Shell",
            },
        ],
        describeGlobal: () => provider.describe(createTestPrincipal()),
        invoke: async (_objectId, _method, _input, context) => {
            seenDeadlineMs = context.deadlineMs;
            if ((_input as { command?: string }).command === "hang") {
                await new Promise((resolve) => setTimeout(resolve, 2_000));
            }
            return {
                cursor: "tc3_cursor_1",
                task: { id: "process-1", status: "running" },
                termination: "running",
            };
        },
        owns: (id) => id === "bash",
    };

    const service = new CodeService({ providers: [provider] });
    const before = Date.now();
    await assert.rejects(
        () =>
            service.eval(
                {
                    source: `
                        console.log("starting build");
                        const first = await devshell.bash.run({ command: "start" });
                        await devshell.bash.run({ command: "hang" });
                        first;
                    `,
                    timeoutMs: 250,
                },
                {
                    principal: createTestPrincipal({
                        instance: "alpha",
                        workspace: "/repo",
                    }),
                },
            ),
        (error: unknown) => {
            const body = error as {
                code?: string;
                details?: {
                    logs?: Array<{ text?: string }>;
                    observedTasks?: Array<{
                        cursor?: string;
                        status?: string;
                        taskId?: string;
                    }>;
                };
            };
            assert.equal(body.code, "control.codeEvalTimeout");
            assert.equal(body.details?.logs?.[0]?.text, "starting build");
            assert.deepEqual(body.details?.observedTasks, [
                {
                    cursor: "tc3_cursor_1",
                    status: "running",
                    taskId: "process-1",
                },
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

function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
}

test("CPU timeout prevents pending native extension mutations from starting", async () => {
    const disabled: string[] = [];
    const provider = new ControlNativeCodeObjectProvider({
        extensionControl: { disable: async (id: string) => { disabled.push(id); } },
    } as unknown as ConstructorParameters<typeof ControlNativeCodeObjectProvider>[0]);
    const service = new CodeService({ limits: { maxSyncCpuMs: 100 }, providers: [provider] });
    await assert.rejects(
        service.eval(
            { source: 'devshell.extension.disable({ id: "demo" }); while (true) {}' },
            { principal: createTestPrincipal() },
        ),
        { code: "control.codeEvalTimeout", message: /synchronous CPU limit/u },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(disabled, []);
});

test("cancellation during lazy extension activation skips invocation and releases the lease", async () => {
    const activating = deferred();
    const resume = deferred();
    const events: string[] = [];
    const extension = new CodeExtensionObjectService({
        listDeclarations: () => [{
            extensionId: "sessions",
            declaration: {
                id: "session", scopeLevel: "control",
                methods: [{ name: "list", audiences: ["native"], inputSchema: { type: "object" } }],
            },
        }],
        acquireRegistration: async () => {
            activating.resolve();
            await resume.promise;
            return {
                lease: { release: () => events.push("release") },
                registration: { binding: { invoke: () => events.push("invoke") } },
            };
        },
    } as unknown as ConstructorParameters<typeof CodeExtensionObjectService>[0]);
    const controller = new AbortController();
    const result = new CodeService({ providers: [extension] }).eval(
        { source: "await devshell.session.list()" },
        { principal: createTestPrincipal(), signal: controller.signal },
    );
    await activating.promise;
    controller.abort();
    await assert.rejects(result, { code: "control.codeEvalCancelled" });
    resume.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(events, ["release"]);
});

test("cancellation while opening an extension handle closes the late handle and releases its lease", async () => {
    const opening = deferred();
    const handle = deferred<string>();
    const closed: string[] = [];
    let releases = 0;
    const extension = new CodeExtensionObjectService({
        listDeclarations: () => [{
            extensionId: "sessions",
            declaration: { id: "session", callable: true, methods: [], scopeLevel: "control" },
        }],
        acquireRegistration: async () => ({
            lease: { release: () => { releases += 1; } },
            registration: { binding: {
                openHandle: () => { opening.resolve(); return handle.promise; },
                closeHandle: (id: string) => { closed.push(id); },
            } },
        }),
    } as unknown as ConstructorParameters<typeof CodeExtensionObjectService>[0]);
    const controller = new AbortController();
    const result = new CodeService({ providers: [extension] }).eval(
        { source: 'await devshell.session("ops").read()' },
        { principal: createTestPrincipal(), signal: controller.signal },
    );
    await opening.promise;
    controller.abort();
    await assert.rejects(result, /cancelled/u);
    handle.resolve("late");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(closed, ["late"]);
    assert.equal(releases, 1);
});

function startBlockedCleanup(timeoutMs: number) {
    const closing = deferred();
    const finish = deferred();
    const controller = new AbortController();
    const service = new CodeService({ providers: [{
        ...createMockProviders().provider,
        closeHandle: () => { closing.resolve(); return finish.promise; },
    }] });
    const result = service.eval(
        { source: 'await devshell.session("ops").read()', timeoutMs },
        { principal: createTestPrincipal(), signal: controller.signal },
    );
    return { closing, finish, controller, result };
}

test("the evaluation deadline covers blocked handle cleanup", { timeout: 3000 }, async () => {
    const { closing, finish, result } = startBlockedCleanup(250);
    await closing.promise;
    await assert.rejects(result, /timed out after 250ms/u);
    finish.resolve();
});

test("cancelling during handle cleanup interrupts the wait", { timeout: 3000 }, async () => {
    const { closing, finish, controller, result } = startBlockedCleanup(5000);
    await closing.promise;
    controller.abort();
    await assert.rejects(result, /cancelled/u);
    finish.resolve();
});

test("serialized previews fit the UTF-8 budget including metadata and JSON escaping", async () => {
    const service = new CodeService();
    const result = await service.eval(
        { source: 'return ("中".repeat(100000) + "\\n").repeat(2)' },
        { principal: createTestPrincipal() },
    );
    assert.equal(result.meta.truncatedValue, true);
    assert.ok(Buffer.byteLength(JSON.stringify(result.value)) <= 256 * 1024);
    assert.match((result.value as { preview: string }).preview, /^"中/u);
    const escaped = await new CodeService({ limits: { maxValueBytes: 128 } }).eval(
        { source: 'return "\\n".repeat(1000)' }, { principal: createTestPrincipal() },
    );
    assert.equal(escaped.meta.truncatedValue, true);
    assert.ok(Buffer.byteLength(JSON.stringify(escaped.value)) <= 128);
});

test("empty log entries consume the serialized log budget before streaming", async () => {
    const streamed: CodeLogEntry[] = [];
    const result = await new CodeService({ limits: { maxLogBytes: 128 } }).eval(
        { source: 'for (let i = 0; i < 10; i++) console.log(""); 42' },
        { principal: createTestPrincipal(), onLog: (entry) => streamed.push(entry) },
    );
    assert.equal(result.meta.truncatedLogs, true);
    assert.equal(result.logs.length, 2);
    assert.deepEqual(streamed, result.logs);
    assert.ok(Buffer.byteLength(JSON.stringify(result.logs)) <= 128);
});

test("non-JSON results fail explicitly without losing object fields", async () => {
    const service = new CodeService();
    const evaluate = (source: string) => service.eval({ source }, { principal: createTestPrincipal() });
    await assert.rejects(evaluate("return 123n"), /bigint/u);
    await assert.rejects(evaluate("return { id: 123n, name: 'ok' }"), /bigint/u);
    await assert.rejects(evaluate("return { k: undefined }"), /undefined/u);
    await assert.rejects(evaluate("const obj = {}; obj.self = obj; return obj"), /circular|cyclic/u);
    assert.equal((await evaluate("return undefined")).hasValue, false);
});

test("thrown objects with a non-callable toString retain script error details and logs", async () => {
    await assert.rejects(new CodeService().eval(
        { source: 'console.log("progress"); throw { toString: null, reason: "offline" }' },
        { principal: createTestPrincipal() },
    ), (error: Error & { code: string; details: { logs: CodeLogEntry[] } }) => {
        assert.equal(error.code, "control.codeEvalFailed");
        assert.match(error.message, /offline/u);
        assert.deepEqual(error.details.logs.map((log) => log.text), ["progress"]);
        return true;
    });
});

test("rejects lossy arguments before dispatch or lazy handle creation", async () => {
    const { provider, invocations, closedHandles } = createMockProviders();
    const service = new CodeService({ providers: [provider] });
    const evaluate = (source: string) => service.eval({ source }, { principal: createTestPrincipal() });
    await assert.rejects(evaluate("devshell.session.list(null)"), /Invalid arguments/u);
    await assert.rejects(evaluate("devshell.session(new Date(NaN)).close()"), /non-JSON/u);
    await assert.rejects(evaluate("devshell.session({profile:'work',toJSON(){return {}}}).close()"), /non-JSON/u);
    await assert.rejects(evaluate("devshell.session({[Symbol('profile')]:'work'}).close()"), /non-JSON/u);
    await assert.rejects(evaluate("devshell.session.list({toJSON(){return {}}})"), /non-JSON/u);
    await assert.rejects(evaluate("devshell.session('work').close({x:new Date()})"), /non-JSON/u);
    await assert.rejects(evaluate("devshell.session.list({ profile: () => 'work' })"), /non-JSON/u);
    await assert.rejects(evaluate("devshell.session(() => 'work').close()"), /non-JSON/u);
    await assert.rejects(evaluate("devshell.session('work').close({ id: 1n })"), /non-JSON/u);
    await assert.rejects(evaluate("devshell.session('work').close({ ids: [NaN] })"), /non-JSON/u);
    assert.deepEqual(invocations, []);
    assert.deepEqual(closedHandles, []);
    const result = await evaluate(`
        const target = { profile: 'work' };
        const handle = devshell.session(target);
        target.profile = 'other';
        return await handle.read(null);
    `);
    assert.deepEqual(result.value, { handleId: 'handle:{"profile":"work"}', input: null, method: "read" });
});

test("cancellation defers closing a handle until its in-flight method settles", async () => {
    const { provider } = createMockProviders();
    const started = deferred();
    const finish = deferred();
    const closed = deferred();
    const events: string[] = [];
    const service = new CodeService({ providers: [{
        ...provider,
        invokeHandle: async () => {
            started.resolve();
            await finish.promise;
            events.push("settled");
            return null;
        },
        closeHandle: async () => { events.push("closed"); closed.resolve(); },
    }] });
    const controller = new AbortController();
    const result = service.eval({ source: "devshell.session().read()" },
        { principal: createTestPrincipal(), signal: controller.signal });
    await started.promise;
    controller.abort();
    await assert.rejects(result, { code: "control.codeEvalCancelled" });
    assert.deepEqual(events, []);
    finish.resolve();
    await closed.promise;
    assert.deepEqual(events, ["settled", "closed"]);
});

test("Code Mode validates boolean, combined and recursive schemas before provider dispatch", async () => {
    const calls: string[] = [];
    const schemas: Record<string, JsonValue> = {
        deny: false,
        tuple: { type: "array", prefixItems: [{ type: "integer" }], unevaluatedItems: { type: "integer" } },
        dependent: { type: "object", dependentSchemas: { id: { properties: { id: { type: "integer" } } } } },
        extra: { type: "object", unevaluatedProperties: { type: "integer" } },
        click: { type: "object", properties: { count: { type: "integer" }, x: { type: "number" } } },
        search: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 20 } } },
        either: { type: "object", required: ["tag"], anyOf: [{ type: "object" }] },
        both: { type: "object", required: ["tag"], allOf: [{ type: "object" }] },
        choose: { type: "object", oneOf: [{ required: ["tag"] }, { required: ["id"] }] },
        tree: { $ref: "#/$defs/node", $defs: { node: { type: "object", required: ["tag"],
            properties: { tag: { type: "string" }, child: { $ref: "#/$defs/node" } } } } },
    };
    const probeDescriptors = [{
        id: "probe",
        scopeLevel: "control" as const,
        summary: "Probe",
        methods: Object.entries(schemas).map(([name, inputSchema]) => ({
            name,
            inputSchema,
            audiences: ["native" as const],
            summary: name,
        })),
    }];
    const service = new CodeService({ providers: [{
        describe: () => probeDescriptors,
        describeGlobal: () => probeDescriptors,
        owns: (id) => id === "probe",
        invoke: async (_, method) => { calls.push(method); return method; },
    }] });
    const run = (source: string) => service.eval({ source: `devshell.probe.${source}` }, { principal: createTestPrincipal() });
    for (const source of ["deny()", "search({limit: 21})", "either()", "both()", "tree({tag:'ok',child:{tag:1}})"]) {
        await assert.rejects(run(source), /Invalid arguments/u);
    }
    await assert.rejects(run("tuple([9007199254740993])"), /Invalid arguments/u);
    await assert.rejects(run("tuple([1, -9007199254740993])"), /Invalid arguments/u);
    await assert.rejects(run("dependent({id: 9007199254740993})"), /Invalid arguments/u);
    await assert.rejects(run("extra({id: 9007199254740993})"), /Invalid arguments/u);
    await assert.rejects(run("click({count: 9007199254740993})"), /Invalid arguments/u);
    await assert.rejects(run("click({count: -9007199254740993})"), /Invalid arguments/u);
    assert.equal((await run("click({count: Number.MAX_SAFE_INTEGER, x: 1e20})")).value, "click");
    assert.equal((await run("choose({tag:'ok'})")).value, "choose");
    assert.deepEqual(calls, ["click", "choose"]);
});

test("arrays of object unions retain the union as their element type", () => {
    const object = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
    assert.equal(schemaToTsType({ type: "array", items: { anyOf: [object, { type: "string" }] } }),
        "({ id: string } | string)[]");
});

test("a string returned by a host method retains embedded NULs in QuickJS", async () => {
    const { provider } = createMockProviders();
    const service = new CodeService({ providers: [{ ...provider, invoke: async () => "left\0right" }] });
    const result = await service.eval({ source: "devshell.session.list()" }, { principal: createTestPrincipal() });
    assert.equal(result.value, "left\0right");
});

test("help matches non-object inputs and only allows omission when the schema accepts {}", async () => {
    const schemas: Record<string, JsonValue> = {
        flag: { type: "boolean" },
        choice: { oneOf: [{ type: "string" }, { type: "number" }] },
        nullable: { type: ["object", "null"] },
        tags: { type: "array", items: { type: "string" } },
        label: { $ref: "#/$defs/name", $defs: { name: { type: "string" } } },
    };
    const helpDescriptors = [{
        id: "probe",
        scopeLevel: "control" as const,
        summary: "Probe",
        methods: Object.entries(schemas).map(([name, inputSchema]) => ({
            name,
            inputSchema,
            audiences: ["native" as const],
            summary: name,
        })),
    }];
    const service = new CodeService({ providers: [{
        describe: () => helpDescriptors,
        describeGlobal: () => helpDescriptors,
        owns: (id) => id === "probe",
        invoke: async (_, _method, input) => input,
    }] });
    const run = (source: string) => service.eval({ source: `devshell.probe.${source}` }, { principal: createTestPrincipal() });
    const help = (await run("help()")).value;
    assert.equal(typeof help, "string");
    assert.match(String(help), /flag\(input: boolean\)/u);
    assert.match(String(help), /choice\(input: string \| number\)/u);
    assert.match(String(help), /nullable\(input\?: Record<string, unknown> \| null\)/u);
    assert.match(String(help), /tags\(input: string\[\]\)/u);
    assert.match(String(help), /label\(input: string\)/u);
    await assert.rejects(run("flag()"), /flag\(input: boolean\)/u);
    assert.equal((await run("flag(false)")).value, false);
    assert.deepEqual((await run("nullable()")).value, {});
    assert.equal((await run("nullable(null)")).value, null);
});

test("help renders tuple positions instead of treating items:false as an empty array", () => {
    const inputSchema = {
        type: "array", prefixItems: [{ type: "integer" }, { type: "string" }], minItems: 1, items: false,
    };
    const method = { name: "lookup", inputSchema, audiences: ["native"] as const, summary: "Lookup" };
    assert.deepEqual(validateMethodInput("probe", method, [1, "id"]), [1, "id"]);
    assert.equal(schemaToTsType(inputSchema), "[number, string?]");
    assert.equal(schemaToTsType({ ...inputSchema, items: { type: "boolean" } }), "[number, string?, ...boolean[]]");
});

test("combined schema help preserves required fields on both parent and branches", () => {
    const parent = { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] };
    assert.equal(schemaToTsType({ ...parent, allOf: [{ properties: { note: { type: "string" } } }] }),
        "{ tag: string } & { note?: string }");
    assert.equal(schemaToTsType({ ...parent, anyOf: [{ required: ["x"] }, { required: ["y"] }] }),
        "{ tag: string } & ({ x: unknown } | { y: unknown })");
});

test("inline help does not reference an undeclared type at a recursive schema boundary", () => {
    const input = { $ref: "#/$defs/node", $defs: { node: {
        type: "object", properties: { child: { $ref: "#/$defs/node" } },
    } } };
    assert.equal(schemaToTsType(input), "{ child?: unknown }");
});

test("native Code Mode binds the default local instance, resolves cwd for local handles, and rejects invalid defaultInstance", async () => {
    const { invocations, provider } = createMockProviders();
    const describedInstances: Array<string | undefined> = [];
    const instanceAwareProvider: CodeObjectProvider = {
        ...provider,
        describe(principal, instance) {
            describedInstances.push(instance);
            if (instance === undefined) {
                return provider.describe(principal, instance).filter((d) => d.scopeLevel === "control");
            }
            return provider.describe(principal, instance);
        },
    };
    const instances = new InstanceRegistry([
        {
            config: {
                createdAt: "2026-01-03T00:00:00.000Z",
                enabled: true,
                name: "local-newer",
                provider: "local",
            },
            supervision: { snapshot: () => ({ daemonState: "running", ready: true }) },
        } as never,
        {
            config: {
                createdAt: "2026-01-01T00:00:00.000Z",
                enabled: true,
                name: "local-primary",
                provider: "local",
            },
            supervision: { snapshot: () => ({ daemonState: "running", ready: true }) },
        } as never,
        {
            config: {
                createdAt: "2025-12-01T00:00:00.000Z",
                enabled: true,
                name: "remote-server",
                provider: "ssh",
            },
            supervision: { snapshot: () => ({ daemonState: "running", ready: true }) },
        } as never,
    ]);
    const service = new CodeService({
        instances,
        providers: [instanceAwareProvider],
    });

    // describe() without --instance binds the earliest live local instance.
    const described = service.describe({}, createTestPrincipal());
    assert.ok(described.namespaces.includes("file"));
    assert.equal(describedInstances.at(-1), "local-primary");

    // eval() without --instance or --workspace binds local-primary + workingDirectory.
    await service.eval(
        {
            source: 'await devshell.file.glob({ patterns: ["*"] })',
            workingDirectory: "/home/dev/repo",
        },
        { principal: createTestPrincipal({ workingDirectory: "/home/dev/repo" }) },
    );
    assert.equal(invocations.at(-1)?.instance, "local-primary");
    assert.equal(invocations.at(-1)?.workspace, "/home/dev/repo");

    // Switching to another local instance via devshell.instance("local-newer") inherits local cwd and exposes it on .workspace.
    const secondary = await service.eval(
        {
            source: `
                const target = devshell.instance("local-newer");
                await target.file.glob({ patterns: ["*"] });
                return target.workspace;
            `,
            workingDirectory: "/home/dev/repo",
        },
        { principal: createTestPrincipal({ workingDirectory: "/home/dev/repo" }) },
    );
    assert.equal(secondary.value, "/home/dev/repo");
    assert.equal(invocations.at(-1)?.instance, "local-newer");
    assert.equal(invocations.at(-1)?.workspace, "/home/dev/repo");

    // Targeting a non-local instance must NOT inherit the local machine workingDirectory as its workspace.
    await assert.rejects(
        service.eval(
            {
                source: 'await devshell.instance("remote-server").file.glob({ patterns: ["*"] })',
                workingDirectory: "/home/dev/repo",
            },
            { principal: createTestPrincipal({ workingDirectory: "/home/dev/repo" }) },
        ),
        /requires a non-empty workspace path/u,
    );

    // Invalid control.defaultInstance fails explicitly instead of silently falling back to another instance.
    const invalidDefaultService = new CodeService({
        config: () => ({
            control: {
                artifactDirectTransfer: false,
                defaultInstance: "missing-local",
                logLevel: "info",
            },
            instances: [],
            mcp: {
                enabled: false,
                listenHost: "127.0.0.1",
                listenPort: 17890,
                oauth2: { approval: "token" },
            },
            web: {
                auth: { mode: "none" },
                enabled: false,
                listenHost: "127.0.0.1",
                listenPort: 17890,
                publicBaseUrl: "http://127.0.0.1:17890",
            },
        }),
        instances,
        providers: [instanceAwareProvider],
    });
    assert.throws(
        () => invalidDefaultService.describe({}, createTestPrincipal()),
        /control\.defaultInstance "missing-local"/u,
    );
    await assert.rejects(
        invalidDefaultService.eval(
            { source: "1 + 1" },
            { principal: createTestPrincipal() },
        ),
        /control\.defaultInstance "missing-local"/u,
    );
});

test("native Code Mode exposes worker tools even when the local instance disables MCP", () => {
    const toolRegistry = new ToolCallRegistryState();
    const localNoMcp = {
        config: {
            enabled: true,
            mcpEnabled: false,
            name: "local-only",
            provider: "local" as const,
        },
        supervision: { snapshot: () => ({ daemonState: "running", ready: true }) },
        toolCallHooks: {
            addHook: () => () => undefined,
        },
        toolDefinitions: {
            list: () => [
                {
                    description: "Match files by glob.",
                    inputSchema: {
                        properties: { patterns: { type: "array", items: { type: "string" } } },
                        required: ["patterns"],
                        type: "object",
                    },
                    name: "file_glob",
                },
            ],
            register: () => ({ dispose() {}, replace() {} }),
        },
    };
    const instances = new InstanceRegistry([localNoMcp as never]);
    toolRegistry.bind({
        changes: { onChange: () => () => undefined },
        instances: {
            list: () => [localNoMcp as never],
            onAdding: () => () => undefined,
        },
    });

    // MCP catalog listing continues to respect mcpEnabled=false.
    assert.deepEqual(toolRegistry.list("local-only"), []);

    // Code Mode discovers the worker's tools on the default local instance.
    const service = new CodeService({
        instances,
        providers: [
            new ToolCallCodeObjectProvider({
                endpoint: {} as never,
                toolRegistry,
            }),
        ],
    });
    const described = service.describe({}, createTestPrincipal());
    assert.ok(described.namespaces.includes("file"));
    assert.match(described.dts, /readonly file: \{ \/\* glob \*\/ \}/u);
    assert.match(
        service.describe({ target: "file" }, createTestPrincipal()).dts,
        /glob\(/u,
    );
});

test("model Code Mode does not expose or invoke worker tools on a target instance with mcp.enabled=false", async () => {
    const fileTool = {
        description: "Find files by glob pattern.",
        inputSchema: {
            properties: { pattern: { type: "string" } },
            required: ["pattern"],
            type: "object",
        },
        name: "file_glob",
    };

    const enabledEntry = {
        config: {
            createdAt: "2026-01-01T00:00:00.000Z",
            defaultWorkspace: "/srv/entry",
            enabled: true,
            mcpEnabled: true,
            name: "mcp-entry",
            provider: "local" as const,
            remoteAcl: ["*"],
        },
        supervision: {
            snapshot: () => ({ daemonState: "running", ready: true }),
        },
        toolCallHooks: {
            addHook: () => () => undefined,
        },
        toolDefinitions: {
            get: (name: string) => (name === "file_glob" ? fileTool : undefined),
            list: () => [fileTool],
            register: () => ({ dispose() {}, replace() {} }),
        },
    };

    const disabledLocal = {
        config: {
            createdAt: "2026-01-02T00:00:00.000Z",
            defaultWorkspace: "/srv/disabled",
            enabled: true,
            mcpEnabled: false,
            name: "disabled-local",
            provider: "local" as const,
        },
        supervision: {
            snapshot: () => ({ daemonState: "running", ready: true }),
        },
        toolCallHooks: {
            addHook: () => () => undefined,
        },
        toolDefinitions: {
            get: (name: string) => (name === "file_glob" ? fileTool : undefined),
            list: () => [fileTool],
            register: () => ({ dispose() {}, replace() {} }),
        },
    };

    const instances = new InstanceRegistry([enabledEntry as never, disabledLocal as never]);
    const toolRegistry = new ToolCallRegistryState();
    toolRegistry.bind({
        changes: { onChange: () => () => undefined },
        instances: {
            list: () => [enabledEntry as never, disabledLocal as never],
            onAdding: () => () => undefined,
        },
    });

    const provider = new ToolCallCodeObjectProvider({
        endpoint: {} as never,
        toolRegistry,
    });
    const service = new CodeService({
        instances,
        providers: [
            new ControlNativeCodeObjectProvider({
                endpoint: {} as never,
                instances,
            }),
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
            { pattern: "*" },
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

    const evalResult = await service.eval(
        {
            source: `
                const remote = devshell.instance("disabled-local");
                return {
                    entryHasFile: Object.keys(devshell).includes("file"),
                    remoteKeys: Object.keys(remote),
                    remoteHasFile: Object.keys(remote).includes("file"),
                };
            `,
        },
        { principal: modelPrincipal },
    );

    assert.deepEqual(evalResult.value, {
        entryHasFile: true,
        remoteHasFile: false,
        remoteKeys: ["name", "workspace", "withWorkspace", "ready"],
    });
});
