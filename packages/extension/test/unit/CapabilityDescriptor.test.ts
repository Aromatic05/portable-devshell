import assert from "node:assert/strict";
import test from "node:test";

import {
    CAPABILITY_DESCRIPTOR_IR_VERSION,
    Type,
    compileCapabilityToCodeObject,
    compileCapabilityToMcpTools,
    compileCapabilityToObjectDefinition,
    defineCapabilityObject,
    objects as capabilityObjects,
    parseCapabilityCliArgs,
    projectCapabilityObjectToCli,
    projectCapabilityObjectToMcp,
    renderCapabilityCliHelp,
    resolveCliInstance,
    validateCanonicalCapabilityObjectDescriptor,
} from "../../src/domain/capability.ts";

const signal = () => new AbortController().signal;

test("defineCapabilityObject compiles TypeBox schemas into deterministic canonical IR JSON", () => {
    const artifact = defineCapabilityObject({
        id: "sample-artifact",
        methods: [
            {
                cli: {
                    aliases: ["put"],
                    positionals: ["path"],
                    shortFlags: { f: "force", t: "ttlSeconds" },
                },
                example: 'await devshell.sampleArtifact.share({ path: "./dist.tar.gz" })',
                input: Type.Object(
                    {
                        force: Type.Optional(Type.Boolean({ description: "Overwrite existing" })),
                        path: Type.String({ description: "Path to share", minLength: 1 }),
                        tags: Type.Optional(Type.Array(Type.String())),
                        ttlSeconds: Type.Optional(Type.Integer({ minimum: 1 })),
                    },
                    { additionalProperties: false },
                ),
                mcp: { enabled: true, toolName: "sample_share" },
                mutating: true,
                name: "share",
                output: Type.Object({ shareId: Type.String() }, { additionalProperties: false }),
                requiresWorkspace: true,
                summary: "Create a temporary share.",
                visibility: "caller",
            },
            {
                maintenanceWhenDisabled: true,
                mutating: false,
                name: "shares",
                summary: "List active shares.",
                visibility: "caller",
            },
            { mutating: true, name: "purgeAll", summary: "Owner-only purge.", visibility: "owner" },
        ],
        scopeLevel: "instance",
        summary: "Sample artifact capability.",
    });

    assert.equal(capabilityObjects.id, "capability.objects");
    assert.equal(artifact.descriptor.irVersion, CAPABILITY_DESCRIPTOR_IR_VERSION);

    const json1 = JSON.stringify(artifact.toJson());
    assert.equal(
        JSON.stringify(validateCanonicalCapabilityObjectDescriptor(JSON.parse(json1))),
        json1,
    );

    const objDef = compileCapabilityToObjectDefinition(artifact.descriptor);
    assert.equal(objDef.kind, "capability");
    assert.equal(objDef.scope, "instance");
    assert.deepEqual(
        objDef.methods.map((m) => ({
            maintenanceWhenDisabled: m.maintenanceWhenDisabled === true,
            mutating: m.mutating === true,
            name: m.name,
            requiresWorkspace: m.requiresWorkspace === true,
            visibility: m.visibility,
        })),
        [
            {
                maintenanceWhenDisabled: false,
                mutating: true,
                name: "share",
                requiresWorkspace: true,
                visibility: "caller",
            },
            {
                maintenanceWhenDisabled: true,
                mutating: false,
                name: "shares",
                requiresWorkspace: false,
                visibility: "caller",
            },
            {
                maintenanceWhenDisabled: false,
                mutating: true,
                name: "purgeAll",
                requiresWorkspace: false,
                visibility: "owner",
            },
        ],
    );

    const codeDecl = compileCapabilityToCodeObject(artifact.descriptor);
    assert.equal(codeDecl.scopeLevel, "instance");
    assert.deepEqual(codeDecl.methods.find((m) => m.name === "purgeAll")?.audiences, ["native"]);
    assert.deepEqual(codeDecl.methods.find((m) => m.name === "share")?.audiences, [
        "model",
        "native",
    ]);

    const mcpTools = compileCapabilityToMcpTools(artifact.descriptor);
    assert.equal(mcpTools.length, 1);
    assert.deepEqual(
        {
            activity: mcpTools[0]!.activity,
            id: mcpTools[0]!.id,
            readOnlyHint: mcpTools[0]!.readOnlyHint,
        },
        { activity: "mutation", id: "sample_share", readOnlyHint: false },
    );
});

test("canonical CLI projection parses positionals, kebab/short/boolean/array flags, validates TypeBox, and forwards context", async () => {
    const cap = defineCapabilityObject({
        id: "demo",
        methods: [
            {
                cli: {
                    aliases: ["pub"],
                    positionals: ["path"],
                    shortFlags: { f: "force", t: "ttlSeconds" },
                },
                input: Type.Object(
                    {
                        force: Type.Optional(Type.Boolean()),
                        path: Type.String({ minLength: 1 }),
                        tags: Type.Optional(Type.Array(Type.String())),
                        ttlSeconds: Type.Optional(Type.Integer({ minimum: 1 })),
                    },
                    { additionalProperties: false },
                ),
                mcp: { enabled: true },
                mutating: true,
                name: "publish",
                summary: "Publish a file.",
            },
            { name: "adminOnly", summary: "Owner command.", visibility: "owner" },
        ],
        scopeLevel: "instance",
        summary: "Demo capability.",
    });

    const modelHelp = renderCapabilityCliHelp(cap.descriptor, "model");
    assert.match(modelHelp, /publish/u);
    assert.doesNotMatch(modelHelp, /adminOnly/u);
    const publishHelp = renderCapabilityCliHelp(cap.descriptor, "native", "pub");
    assert.match(publishHelp, /-t, --ttl-seconds/u);
    assert.match(publishHelp, /<path>/u);

    const publishMethod = cap.descriptor.methods.find((m) => m.name === "publish")!;
    assert.deepEqual(
        parseCapabilityCliArgs(
            ["./out.bin", "-t", "120", "--no-force", "--tags", "alpha", "--tags", "beta"],
            publishMethod,
            "demo publish",
        ),
        { force: false, path: "./out.bin", tags: ["alpha", "beta"], ttlSeconds: 120 },
    );
    for (const bad of [["./out.bin", "--ttl-seconds", "0"], []]) {
        assert.throws(
            () => parseCapabilityCliArgs(bad, publishMethod, "demo publish"),
            /Invalid arguments for demo publish/u,
        );
    }

    const seen: Record<string, unknown>[] = [];
    const binding = {
        invoke: async (
            method: string,
            input: unknown,
            ctx: {
                audience: string;
                ctxId?: string;
                entryInstance?: string;
                instance?: string;
                localOwner: boolean;
            },
        ) => {
            seen.push({
                audience: ctx.audience,
                input,
                localOwner: ctx.localOwner,
                method,
                ...(ctx.ctxId !== undefined ? { ctxId: ctx.ctxId } : {}),
                ...(ctx.entryInstance !== undefined ? { entryInstance: ctx.entryInstance } : {}),
                ...(ctx.instance !== undefined ? { instance: ctx.instance } : {}),
            });
            return { ok: true };
        },
    };

    assert.deepEqual(
        await projectCapabilityObjectToCli(
            cap.descriptor,
            binding,
            "native",
        )(["--instance", "box-a", "pub", "./a.txt", "-f"], {
            defaultInstance: "default-local",
            localOwner: true,
            requestId: "req-n1",
            signal: signal(),
        }),
        { kind: "json", value: { ok: true } },
    );
    await projectCapabilityObjectToCli(
        cap.descriptor,
        binding,
        "model",
    )(["publish", "./b.txt", "--ttl-seconds=60"], {
        context: { instanceReference: async () => undefined },
        ctxId: "ctx-1",
        entryInstance: "entry-a",
        instance: "remote-b",
        requestId: "req-m1",
        signal: signal(),
        workspace: "/ws",
    });
    const mcpHandler = projectCapabilityObjectToMcp(cap.descriptor, binding).get("demo_publish");
    assert.ok(mcpHandler);
    assert.deepEqual(
        (
            await mcpHandler(
                { path: "./c.txt" },
                {
                    callId: "call-1",
                    ctxId: "ctx-1",
                    instance: "entry-a",
                    signal: signal(),
                    workspace: "/ws",
                },
            )
        ).structuredContent,
        { ok: true },
    );
    assert.deepEqual(seen, [
        {
            audience: "native",
            input: { force: true, path: "./a.txt" },
            instance: "box-a",
            localOwner: true,
            method: "publish",
        },
        {
            audience: "model",
            ctxId: "ctx-1",
            entryInstance: "entry-a",
            input: { path: "./b.txt", ttlSeconds: 60 },
            instance: "remote-b",
            localOwner: false,
            method: "publish",
        },
        {
            audience: "model",
            ctxId: "ctx-1",
            entryInstance: "entry-a",
            input: { path: "./c.txt" },
            instance: "entry-a",
            localOwner: false,
            method: "publish",
        },
    ]);
});

test("defineCapabilityObject rejects invalid positionals, duplicate methods, and colliding aliases", () => {
    const cases: Array<[Parameters<typeof defineCapabilityObject>[0], RegExp]> = [
        [
            {
                id: "bad-pos",
                methods: [
                    {
                        cli: { positionals: ["nonexistent"] },
                        input: Type.Object({ path: Type.String() }),
                        name: "run",
                        summary: "Run.",
                    },
                ],
                scopeLevel: "instance",
                summary: "Bad positional",
            },
            /unknown input property "nonexistent"/u,
        ],
        [
            {
                id: "bad-dup",
                methods: [
                    { name: "run", summary: "A" },
                    { name: "run", summary: "B" },
                ],
                scopeLevel: "instance",
                summary: "Duplicate method",
            },
            /duplicate method "run"/u,
        ],
        [
            {
                id: "bad-alias",
                methods: [
                    { cli: { aliases: ["list"] }, name: "run", summary: "A" },
                    { name: "list", summary: "B" },
                ],
                scopeLevel: "instance",
                summary: "Colliding alias",
            },
            /collides with a method name/u,
        ],
        [
            {
                id: "bad-mcp-dup",
                methods: [
                    { mcp: { enabled: true, toolName: "dup_tool" }, name: "read", summary: "Read" },
                    {
                        mcp: { enabled: true, toolName: "dup_tool" },
                        mutating: true,
                        name: "write",
                        summary: "Write",
                    },
                ],
                scopeLevel: "instance",
                summary: "Colliding MCP toolName",
            },
            /colliding MCP tool name "dup_tool"/u,
        ],
        [
            {
                id: "bad-owner-model",
                methods: [
                    {
                        audiences: ["native", "model"],
                        name: "admin",
                        summary: "Admin",
                        visibility: "owner",
                    },
                ],
                scopeLevel: "instance",
                summary: "Owner method with model audience",
            },
            /cannot include the "model" audience/u,
        ],
    ];
    for (const [def, pattern] of cases) assert.throws(() => defineCapabilityObject(def), pattern);
});

test("CLI parsing handles boolean flags before positionals, -- terminators, control --instance, method requiresWorkspace, bind own-properties, and MCP entryInstance", async () => {
    const cap = defineCapabilityObject({
        id: "xfer",
        methods: [
            {
                cli: { positionals: ["src", "dst", "out"] },
                input: Type.Object(
                    {
                        dst: Type.String(),
                        out: Type.String(),
                        overwrite: Type.Optional(Type.Boolean()),
                        src: Type.String(),
                        workspace: Type.Optional(Type.String()),
                    },
                    { additionalProperties: false },
                ),
                name: "transfer",
                requiresWorkspace: true,
                summary: "Transfer with boolean flag before positionals.",
            },
            { mcp: { enabled: true }, name: "ping", summary: "Ping without workspace." },
            { name: "toString", summary: "Valid method name matching Object.prototype." },
        ],
        requiresWorkspace: false,
        scopeLevel: "instance",
        summary: "Transfer test capability.",
    });

    const codeDecl = compileCapabilityToCodeObject(cap.descriptor);
    assert.equal(codeDecl.requiresWorkspace, false);
    assert.equal(codeDecl.methods.find((m) => m.name === "transfer")?.requiresWorkspace, true);
    assert.equal(codeDecl.methods.find((m) => m.name === "ping")?.requiresWorkspace, false);
    const transferMethod = cap.descriptor.methods.find((m) => m.name === "transfer")!;
    assert.deepEqual(
        parseCapabilityCliArgs(
            ["--overwrite", "file.bin", "box-b", "out.bin"],
            transferMethod,
            "xfer transfer",
        ),
        { dst: "box-b", out: "out.bin", overwrite: true, src: "file.bin" },
    );

    const received: unknown[] = [];
    const binding = cap.bind({
        ping: (_args, ctx) => ({
            entryInstance: ctx.entryInstance ?? null,
            instance: ctx.instance ?? null,
        }),
        toString: () => ({ ok: true }),
        transfer: (args) => {
            received.push(args);
            return args;
        },
    });
    const nativeCli = projectCapabilityObjectToCli(cap.descriptor, binding, "native");
    const baseCtx = (requestId: string) => ({
        defaultInstance: "box-a",
        localOwner: true,
        requestId,
        signal: signal(),
        workingDirectory: "/ws",
    });

    const afterTerm = await nativeCli(
        ["transfer", "--", "--help", "box-b", "out.bin"],
        baseCtx("r-term"),
    );
    assert.equal(afterTerm.kind, "json");
    assert.deepEqual(received.at(-1), { dst: "box-b", out: "out.bin", src: "--help" });

    for (const [argv, reqId, pattern] of [
        [
            ["transfer", "--workspace", "--", "a", "b", "c"],
            "r-missing-val",
            /flag --workspace requires a value/u,
        ],
        [
            ["ping", "--instance", "--"],
            "r-inst-term",
            /Option --instance requires a non-empty value/u,
        ],
        [["ping", "-i", "--"], "r-short-inst-term", /Option -i requires a non-empty value/u],
    ] as const) {
        await assert.rejects(() => nativeCli([...argv], baseCtx(reqId)), pattern);
    }

    assert.throws(
        () => cap.bind({ ping: () => ({}), transfer: () => ({}) }),
        /missing handler for "toString"/u,
    );

    const mcpResult = await projectCapabilityObjectToMcp(cap.descriptor, binding).get("xfer_ping")!(
        {},
        { callId: "c1", entryInstance: "entry-a", instance: "target-b", signal: signal() },
    );
    assert.deepEqual(mcpResult.structuredContent, {
        entryInstance: "entry-a",
        instance: "target-b",
    });

    const ctrlCap = defineCapabilityObject({
        id: "ctrl",
        methods: [
            {
                input: Type.Object({ instance: Type.String() }, { additionalProperties: false }),
                name: "inspect",
                summary: "Inspect an instance by flag.",
            },
        ],
        scopeLevel: "control",
        summary: "Control test.",
    });
    assert.deepEqual(
        await projectCapabilityObjectToCli(
            ctrlCap.descriptor,
            ctrlCap.bind({ inspect: (args) => args }),
            "native",
        )(["inspect", "--instance", "box-z"], {
            localOwner: true,
            requestId: "r-ctrl",
            signal: signal(),
        }),
        { kind: "json", value: { instance: "box-z" } },
    );
});

test("resolveCliInstance resolves explicit flag, defaultInstance, and actionable ambiguity errors", () => {
    const valid: Array<[Parameters<typeof resolveCliInstance>[0], string]> = [
        [{ command: "web", defaultInstance: "local-pc", flag: "remote-1" }, "remote-1"],
        [{ command: "web", defaultInstance: "local-pc" }, "local-pc"],
        [{ boundInstance: "worker-a", command: "web" }, "worker-a"],
        [
            {
                availableInstances: ["box-a", "box-b"],
                command: "web",
                flag: "box-b",
                invalidDefaultInstance: "missing-local",
            },
            "box-b",
        ],
    ];
    for (const [input, expected] of valid) assert.equal(resolveCliInstance(input), expected);

    const errors: Array<[Parameters<typeof resolveCliInstance>[0], RegExp]> = [
        [
            { boundInstance: "worker-a", command: "web", flag: "other" },
            /binds to its current instance; omit --instance/u,
        ],
        [
            { availableInstances: ["box-a", "box-b"], command: "web" },
            /Multiple instances available \(box-a, box-b\)/u,
        ],
        [{ availableInstances: [], command: "web" }, /No default instance available/u],
        [
            {
                availableInstances: ["box-a", "box-b"],
                command: "web",
                invalidDefaultInstance: "missing-local",
            },
            /Configured control\.defaultInstance "missing-local" is disabled or does not exist/u,
        ],
    ];
    for (const [input, pattern] of errors) assert.throws(() => resolveCliInstance(input), pattern);
});
