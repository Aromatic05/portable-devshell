import assert from "node:assert/strict";
import test from "node:test";

import {
    CAPABILITY_DESCRIPTOR_IR_VERSION,
    Type,
    capabilityDescriptorFromCodeObject,
    compileCapabilityToCodeObject,
    compileCapabilityToMcpTools,
    compileCapabilityToObjectDefinition,
    defineCapabilityObject,
    objects as capabilityObjects,
    validateCanonicalCapabilityObjectDescriptor,
} from "../../src/domain/capability.ts";
import { projectCodeObjectToCli } from "../../src/domain/code.ts";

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
                mcp: {
                    enabled: true,
                    toolName: "sample_share",
                },
                mutating: true,
                name: "share",
                output: Type.Object(
                    {
                        shareId: Type.String(),
                    },
                    { additionalProperties: false },
                ),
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
            {
                mutating: true,
                name: "purgeAll",
                summary: "Owner-only purge.",
                visibility: "owner",
            },
        ],
        scopeLevel: "instance",
        summary: "Sample artifact capability.",
    });

    assert.equal(capabilityObjects.id, "capability.objects");
    assert.equal(artifact.descriptor.irVersion, CAPABILITY_DESCRIPTOR_IR_VERSION);

    // Round-trip through JSON serialization stays byte-identical.
    const json1 = JSON.stringify(artifact.toJson());
    const validated = validateCanonicalCapabilityObjectDescriptor(JSON.parse(json1));
    assert.equal(JSON.stringify(validated), json1);

    // Object Core definition preserves maintenanceWhenDisabled, mutating, visibility, requiresWorkspace.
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

    // Code object projection keeps audiences derived from visibility ("owner" -> ["native"]).
    const codeDecl = compileCapabilityToCodeObject(artifact.descriptor);
    assert.equal(codeDecl.scopeLevel, "instance");
    assert.deepEqual(
        codeDecl.methods.find((m) => m.name === "purgeAll")?.audiences,
        ["native"],
    );
    assert.deepEqual(
        codeDecl.methods.find((m) => m.name === "share")?.audiences,
        ["model", "native"],
    );

    // MCP projection only includes opt-in model-visible methods.
    const mcpTools = compileCapabilityToMcpTools(artifact.descriptor);
    assert.equal(mcpTools.length, 1);
    assert.equal(mcpTools[0]!.id, "sample_share");
    assert.equal(mcpTools[0]!.readOnlyHint, false);
    assert.equal(mcpTools[0]!.activity, "mutation");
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
            {
                name: "adminOnly",
                summary: "Owner command.",
                visibility: "owner",
            },
        ],
        scopeLevel: "instance",
        summary: "Demo capability.",
    });

    // CLI help hides owner-only methods for model audience and renders method flags.
    const modelHelp = cap.renderHelp("model");
    assert.match(modelHelp, /publish/u);
    assert.doesNotMatch(modelHelp, /adminOnly/u);
    const publishHelp = cap.renderHelp("native", "pub");
    assert.match(publishHelp, /-t, --ttl-seconds/u);
    assert.match(publishHelp, /<path>/u);

    // Parse positionals + kebab-case + short flags + repeated array + boolean negation.
    const parsed = cap.parseCliArgs("publish", [
        "./out.bin",
        "-t",
        "120",
        "--no-force",
        "--tags",
        "alpha",
        "--tags",
        "beta",
    ]);
    assert.deepEqual(parsed, {
        force: false,
        path: "./out.bin",
        tags: ["alpha", "beta"],
        ttlSeconds: 120,
    });

    // TypeBox validation rejects invalid integer or missing required field.
    assert.throws(
        () => cap.parseCliArgs("publish", ["./out.bin", "--ttl-seconds", "0"]),
        /Invalid arguments for demo publish/u,
    );
    assert.throws(
        () => cap.parseCliArgs("publish", []),
        /Invalid arguments for demo publish/u,
    );

    const seen: Array<{
        audience: string;
        ctxId?: string;
        entryInstance?: string;
        input: unknown;
        instance?: string;
        localOwner: boolean;
        method: string;
    }> = [];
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
                ...(ctx.ctxId === undefined ? {} : { ctxId: ctx.ctxId }),
                ...(ctx.entryInstance === undefined
                    ? {}
                    : { entryInstance: ctx.entryInstance }),
                input,
                ...(ctx.instance === undefined ? {} : { instance: ctx.instance }),
                localOwner: ctx.localOwner,
                method,
            });
            return { ok: true };
        },
    };

    // Native CLI projection resolves --instance and invokes via alias.
    const nativeCli = cap.projectCli(binding, "native");
    const nativeRes = await nativeCli(
        ["--instance", "box-a", "pub", "./a.txt", "-f"],
        {
            defaultInstance: "default-local",
            localOwner: true,
            requestId: "req-n1",
            signal: new AbortController().signal,
        },
    );
    assert.deepEqual(nativeRes, { kind: "json", value: { ok: true } });

    // Model CLI projection preserves immutable entryInstance and ctxId.
    const modelCli = cap.projectCli(binding, "model");
    await modelCli(["publish", "./b.txt", "--ttl-seconds=60"], {
        context: { instanceReference: async () => undefined },
        ctxId: "ctx-1",
        entryInstance: "entry-a",
        instance: "remote-b",
        requestId: "req-m1",
        signal: new AbortController().signal,
        workspace: "/ws",
    });

    // MCP projection validates and executes through the same binding.
    const mcpBindings = cap.projectMcp(binding);
    const mcpHandler = mcpBindings.get("demo_publish");
    assert.ok(mcpHandler);
    const mcpRes = await mcpHandler(
        { path: "./c.txt" },
        {
            callId: "call-1",
            ctxId: "ctx-1",
            instance: "entry-a",
            signal: new AbortController().signal,
            workspace: "/ws",
        },
    );
    assert.deepEqual(mcpRes.structuredContent, { ok: true });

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

    // Legacy projectCodeObjectToCli adapter delegates cleanly through canonical CLI projection.
    const legacyCli = projectCodeObjectToCli(
        cap.toCodeObjectDeclaration(),
        binding,
        "native",
    );
    const legacyHelp = await legacyCli(["--help"], {
        defaultInstance: "box-a",
        localOwner: true,
        requestId: "req-h",
        signal: new AbortController().signal,
    });
    assert.equal(legacyHelp.kind, "text");
    assert.match(legacyHelp.text, /publish/u);
});

test("defineCapabilityObject rejects invalid positionals, duplicate methods, and colliding aliases", () => {
    assert.throws(
        () =>
            defineCapabilityObject({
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
            }),
        /unknown input property "nonexistent"/u,
    );
    assert.throws(
        () =>
            defineCapabilityObject({
                id: "bad-dup",
                methods: [
                    { name: "run", summary: "A" },
                    { name: "run", summary: "B" },
                ],
                scopeLevel: "instance",
                summary: "Duplicate method",
            }),
        /duplicate method "run"/u,
    );
    assert.throws(
        () =>
            defineCapabilityObject({
                id: "bad-alias",
                methods: [
                    { cli: { aliases: ["list"] }, name: "run", summary: "A" },
                    { name: "list", summary: "B" },
                ],
                scopeLevel: "instance",
                summary: "Colliding alias",
            }),
        /collides with a method name/u,
    );
    assert.throws(
        () =>
            defineCapabilityObject({
                id: "bad-mcp-dup",
                methods: [
                    {
                        mcp: { enabled: true, toolName: "dup_tool" },
                        name: "read",
                        summary: "Read",
                    },
                    {
                        mcp: { enabled: true, toolName: "dup_tool" },
                        mutating: true,
                        name: "write",
                        summary: "Write",
                    },
                ],
                scopeLevel: "instance",
                summary: "Colliding MCP toolName",
            }),
        /colliding MCP tool name "dup_tool"/u,
    );
    assert.throws(
        () =>
            defineCapabilityObject({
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
            }),
        /cannot include the "model" audience/u,
    );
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
            {
                mcp: { enabled: true },
                name: "ping",
                summary: "Ping without workspace.",
            },
            {
                name: "toString",
                summary: "Valid method name matching Object.prototype.",
            },
        ],
        requiresWorkspace: false,
        scopeLevel: "instance",
        summary: "Transfer test capability.",
    });

    // 1. Method-level requiresWorkspace preserved in Code Object projection and canonical re-validation
    const codeDecl = cap.toCodeObjectDeclaration();
    assert.equal(codeDecl.requiresWorkspace, false);
    assert.equal(
        codeDecl.methods.find((m) => m.name === "transfer")?.requiresWorkspace,
        true,
    );
    assert.equal(
        codeDecl.methods.find((m) => m.name === "ping")?.requiresWorkspace,
        false,
    );

    // 2. Boolean flag before positional args does NOT swallow the next positional
    const parsed = cap.parseCliArgs("transfer", [
        "--overwrite",
        "file.bin",
        "box-b",
        "out.bin",
    ]);
    assert.deepEqual(parsed, {
        dst: "box-b",
        out: "out.bin",
        overwrite: true,
        src: "file.bin",
    });

    // 3. -- terminator prevents --help from triggering help and rejects missing value before --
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
    const nativeCli = cap.projectCli(binding, "native");
    const afterTerm = await nativeCli(
        ["transfer", "--", "--help", "box-b", "out.bin"],
        {
            defaultInstance: "box-a",
            localOwner: true,
            requestId: "r-term",
            signal: new AbortController().signal,
            workingDirectory: "/ws",
        },
    );
    assert.equal(afterTerm.kind, "json");
    assert.deepEqual(received.at(-1), {
        dst: "box-b",
        out: "out.bin",
        src: "--help",
    });
    await assert.rejects(
        async () =>
            await nativeCli(
                ["transfer", "--workspace", "--", "a", "b", "c"],
                {
                    defaultInstance: "box-a",
                    localOwner: true,
                    requestId: "r-missing-val",
                    signal: new AbortController().signal,
                    workingDirectory: "/ws",
                },
            ),
        /flag --workspace requires a value/u,
    );

    // 4. bind() rejects missing own-property handler even when name is on Object.prototype
    assert.throws(
        () => cap.bind({ ping: () => ({}), transfer: () => ({}) }),
        /missing handler for "toString"/u,
    );

    // 5. MCP projection forwards entryInstance separately from routed instance
    const mcpMap = cap.projectMcp(binding);
    const mcpResult = await mcpMap.get("xfer_ping")!(
        {},
        {
            callId: "c1",
            entryInstance: "entry-a",
            instance: "target-b",
            signal: new AbortController().signal,
        },
    );
    assert.deepEqual(mcpResult.structuredContent, {
        entryInstance: "entry-a",
        instance: "target-b",
    });

    // 6. Control-scoped capability does NOT steal --instance from CLI arguments
    const ctrlCap = defineCapabilityObject({
        id: "ctrl",
        methods: [
            {
                input: Type.Object(
                    { instance: Type.String() },
                    { additionalProperties: false },
                ),
                name: "inspect",
                summary: "Inspect an instance by flag.",
            },
        ],
        scopeLevel: "control",
        summary: "Control test.",
    });
    const ctrlCli = ctrlCap.projectCli(
        ctrlCap.bind({ inspect: (args) => args }),
        "native",
    );
    const ctrlRes = await ctrlCli(["inspect", "--instance", "box-z"], {
        localOwner: true,
        requestId: "r-ctrl",
        signal: new AbortController().signal,
    });
    assert.deepEqual(ctrlRes, { kind: "json", value: { instance: "box-z" } });

    // 7. --instance -- and -i -- are rejected instead of consuming "--" as an instance name
    await assert.rejects(
        async () =>
            await nativeCli(["ping", "--instance", "--"], {
                defaultInstance: "box-a",
                localOwner: true,
                requestId: "r-inst-term",
                signal: new AbortController().signal,
            }),
        /Option --instance requires a non-empty value/u,
    );
    await assert.rejects(
        async () =>
            await nativeCli(["ping", "-i", "--"], {
                defaultInstance: "box-a",
                localOwner: true,
                requestId: "r-short-inst-term",
                signal: new AbortController().signal,
            }),
        /Option -i requires a non-empty value/u,
    );

    // 8. capabilityDescriptorFromCodeObject preserves method-level requiresWorkspace
    const roundTripped = capabilityDescriptorFromCodeObject(
        cap.toCodeObjectDeclaration(),
    );
    assert.equal(
        roundTripped.methods.find((m) => m.name === "transfer")
            ?.requiresWorkspace,
        true,
    );
    assert.equal(
        roundTripped.methods.find((m) => m.name === "ping")?.requiresWorkspace,
        false,
    );
});
