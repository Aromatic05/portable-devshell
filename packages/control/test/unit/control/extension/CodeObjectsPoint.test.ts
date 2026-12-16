import assert from "node:assert/strict";
import test from "node:test";

import {
    objects,
    projectCodeObjectToCli,
    type CodeObjectBinding,
    type CodeObjectDeclaration,
} from "@portable-devshell/extension/code";

import { CodeService } from "../../../../src/code/Service.js";
import { CodeExtensionObjectService } from "../../../../src/extension/api/point/code/Service.js";
import {
    codeObjectsSandboxCodec,
    createCodeObjectSandboxBinding,
} from "../../../../src/extension/api/point/code/Sandbox.js";
import { createControlExtensionPointRegistry } from "../../../../src/extension/registration/Points.js";

test("code.objects point passes registry parity, declaration validation, and sandbox codec round-trip", async () => {
    const registry = createControlExtensionPointRegistry();
    assert.ok(registry.ids().includes(objects.id));

    const parsed = registry.parseDeclaration(
        objects.id,
        {
            callable: true,
            id: "demo",
            methods: [
                {
                    audiences: ["native", "model"],
                    example: 'await devshell.demo.echo({ text: "hi" })',
                    inputSchema: {
                        additionalProperties: false,
                        properties: { text: { type: "string" } },
                        required: ["text"],
                        type: "object",
                    },
                    name: "echo",
                    summary: "Echo input text.",
                },
            ],
            scopeLevel: "control",
            summary: "Demo structured code object.",
        },
        "ext-demo",
    ) as CodeObjectDeclaration;
    assert.equal(parsed.id, "demo");
    assert.equal(parsed.scopeLevel, "control");

    assert.throws(
        () =>
            registry.parseDeclaration(
                objects.id,
                {
                    id: "bad-id",
                    methods: [],
                    scopeLevel: "control",
                    summary: "Invalid id.",
                },
                "ext-demo",
            ),
        /camelCase/u,
    );

    const closedHandles: string[] = [];
    const targetBinding: CodeObjectBinding = {
        closeHandle: (handleId) => {
            closedHandles.push(handleId);
        },
        invoke: async (method, input) => ({ input, method }),
        invokeHandle: async (handleId, method, input) => ({
            handleId,
            input,
            method,
        }),
        openHandle: async (target) => `h:${JSON.stringify(target)}`,
    };
    const ctx = {
        codeDirectory: "/tmp/ext-demo",
        extensionId: "ext-demo",
        id: "demo",
        requestInterface: async () => undefined,
    };
    const descriptor = codeObjectsSandboxCodec.describeBinding(targetBinding, ctx);
    const restored = createCodeObjectSandboxBinding(descriptor, ctx, {
        invokeBinding: async (_pointId, _id, payload, opts) =>
            await codeObjectsSandboxCodec.invokeBinding(
                targetBinding,
                payload,
                opts?.signal ?? new AbortController().signal,
                ctx,
            ),
    });

    let leased = 0;
    let released = 0;
    const serviceProvider = new CodeExtensionObjectService({
        acquireRegistration: async (pointId, id) => {
            assert.equal(pointId, objects.id);
            assert.equal(id, "demo");
            leased += 1;
            return {
                extensionId: "ext-demo",
                lease: {
                    generation: "g1",
                    manifest: {} as never,
                    registrations: {} as never,
                    release: () => {
                        released += 1;
                    },
                    retirementSignal: new AbortController().signal,
                },
                registration: {
                    binding: restored,
                    declaration: parsed,
                    extensionId: "ext-demo",
                    id: "demo",
                    pointId: objects.id,
                },
            };
        },
        listDeclarations: (pointId) =>
            pointId === objects.id
                ? [
                      {
                          declaration: parsed,
                          extensionId: "ext-demo",
                          generation: "g1",
                          id: "demo",
                          pointId,
                      },
                  ]
                : [],
    });

    const code = new CodeService({ providers: [serviceProvider] });
    // Describe does not activate or lease the lazy extension
    const described = code.describe(
        { target: "demo" },
        { audience: "native", localOwner: true, requestId: "r0" },
    );
    assert.equal(leased, 0);
    assert.match(described.dts, /declare namespace devshell\.demo/u);
    assert.match(described.dts, /echo\(input: \{ text: string \}\)/u);

    // Executing both method and scoped handle acquires and releases leases cleanly
    const result = await code.eval(
        {
            source: `
                const echoed = await devshell.demo.echo({ text: "hello" });
                const h = devshell.demo("slot-1");
                const pinged = await h.ping({ n: 2 });
                return { echoed, pinged };
            `,
        },
        { principal: { audience: "native", localOwner: true, requestId: "r1" } },
    );
    assert.deepEqual(result.value, {
        echoed: { input: { text: "hello" }, method: "echo" },
        pinged: { handleId: 'h:"slot-1"', input: { n: 2 }, method: "ping" },
    });
    assert.equal(leased, 2);
    assert.equal(released, 2);
    assert.deepEqual(closedHandles, ['h:"slot-1"']);

    // CLI projection runs the exact same structured binding
    const cliBinding = projectCodeObjectToCli(parsed, targetBinding, "native");
    const cliResult = await cliBinding(["echo", "--text", "from-cli"], {
        localOwner: true,
        requestId: "r2",
        signal: new AbortController().signal,
    });
    assert.deepEqual(cliResult, {
        kind: "json",
        value: { input: { text: "from-cli" }, method: "echo" },
    });
});

test("code.objects supports instance-scoped callable handles, typed handleMethods, and requiresWorkspace=false", async () => {
    const registry = createControlExtensionPointRegistry();

    assert.throws(
        () =>
            registry.parseDeclaration(
                objects.id,
                {
                    id: "badScope",
                    methods: [],
                    requiresWorkspace: false,
                    scopeLevel: "control",
                    summary: "Invalid requiresWorkspace on control object.",
                },
                "ext-bad",
            ),
        /requiresWorkspace is only valid when scopeLevel is "instance"/u,
    );

    assert.throws(
        () =>
            registry.parseDeclaration(
                objects.id,
                {
                    callableSignature: "(x: string): Handle",
                    id: "badCallable",
                    methods: [],
                    scopeLevel: "instance",
                    summary: "Callable metadata without callable: true.",
                },
                "ext-bad",
            ),
        /require callable: true/u,
    );

    const parsed = registry.parseDeclaration(
        objects.id,
        {
            callable: true,
            callableExample: 'const d = devshell.desktop("main"); await d.click({ ref: "e1" });',
            callableSignature: "(target?: string): DesktopHandle",
            handleMethods: [
                {
                    audiences: ["native", "model"],
                    inputSchema: {
                        additionalProperties: false,
                        properties: { ref: { type: "string" } },
                        required: ["ref"],
                        type: "object",
                    },
                    name: "click",
                    summary: "Click a UI element by ref.",
                },
            ],
            id: "desktop",
            methods: [
                {
                    audiences: ["native", "model"],
                    inputSchema: { additionalProperties: false, properties: {}, type: "object" },
                    name: "windows",
                    summary: "List desktop windows.",
                },
            ],
            requiresWorkspace: false,
            scopeLevel: "instance",
            summary: "Desktop automation namespace.",
        },
        "ext-desktop",
    ) as CodeObjectDeclaration;

    const events: unknown[] = [];
    const binding: CodeObjectBinding = {
        closeHandle: (handleId) => {
            events.push({ closed: handleId });
        },
        invoke: async (method, input, ctx) => ({
            input,
            instance: ctx.instance ?? null,
            method,
            workspace: ctx.workspace ?? null,
        }),
        invokeHandle: async (handleId, method, input, ctx) => ({
            handleId,
            input,
            instance: ctx.instance ?? null,
            method,
            workspace: ctx.workspace ?? null,
        }),
        openHandle: async (target, ctx) =>
            `h:${ctx.instance ?? "none"}:${JSON.stringify(target)}`,
    };

    const serviceProvider = new CodeExtensionObjectService({
        acquireRegistration: async () => ({
            extensionId: "ext-desktop",
            lease: {
                generation: "g1",
                manifest: {} as never,
                registrations: {} as never,
                release: () => undefined,
                retirementSignal: new AbortController().signal,
            },
            registration: {
                binding,
                declaration: parsed,
                extensionId: "ext-desktop",
                id: "desktop",
                pointId: objects.id,
            },
        }),
        listDeclarations: (pointId) =>
            pointId === objects.id
                ? [
                      {
                          declaration: parsed,
                          extensionId: "ext-desktop",
                          generation: "g1",
                          id: "desktop",
                          pointId,
                      },
                  ]
                : [],
    });

    const instanceProvider = {
        describe: () => [
            {
                callable: true,
                id: "instance",
                methods: [],
                scopeLevel: "control" as const,
                summary: "Instance handle factory.",
            },
        ],
        describeGlobal: () => instanceProvider.describe(),
        invoke: async () => undefined,
        owns: (id: string) => id === "instance",
    };

    const code = new CodeService({ providers: [instanceProvider, serviceProvider] });
    const principal = { audience: "native" as const, localOwner: true, requestId: "r-inst" };

    // Overview and namespace .d.ts include auto-generated DesktopHandle and instance callable signature
    const overview = code.describe({}, principal).dts;
    assert.match(overview, /interface DesktopHandle/u);
    assert.match(overview, /readonly desktop: \{ \(target\?: string\): DesktopHandle;/u);
    const detail = code.describe({ target: "desktop" }, principal).dts;
    assert.match(detail, /click\(input: \{ ref: string \}\): Promise<unknown>/u);

    const clickDts = code.describe({ target: "desktop.click" }, principal).dts;
    assert.match(clickDts, /interface DesktopHandle \{[\s\S]*click\(input:/u);
    assert.doesNotMatch(clickDts, /function devshell/u);

    // Instance-bound execution WITHOUT workspace succeeds on both root and devshell.instance("remote")
    const result = await code.eval(
        {
            instance: "local-niri",
            source: `
                const wins = await devshell.desktop.windows();
                const d = devshell.desktop("main");
                const keys = Object.getOwnPropertyNames(d);
                const clicked = await d.click({ ref: "e1" });
                const remoteClicked = await devshell.instance("remote-x11").desktop("sec").click({ ref: "e9" });
                return { clicked, keys, remoteClicked, wins };
            `,
        },
        { principal },
    );
    assert.deepEqual(result.value, {
        clicked: {
            handleId: 'h:local-niri:"main"',
            input: { ref: "e1" },
            instance: "local-niri",
            method: "click",
            workspace: null,
        },
        keys: ["click", "help"],
        remoteClicked: {
            handleId: 'h:remote-x11:"sec"',
            input: { ref: "e9" },
            instance: "remote-x11",
            method: "click",
            workspace: null,
        },
        wins: {
            input: {},
            instance: "local-niri",
            method: "windows",
            workspace: null,
        },
    });
    assert.deepEqual(events, [
        { closed: 'h:local-niri:"main"' },
        { closed: 'h:remote-x11:"sec"' },
    ]);

    // Typed handleMethods reject unknown methods and invalid arguments with self-healing errors
    await assert.rejects(
        code.eval(
            {
                instance: "local-niri",
                source: 'const d = devshell.desktop("main"); await d.nope();',
            },
            { principal },
        ),
        /Unknown method on devshell\.desktop\(\.\.\.\) handle: nope[\s\S]*click\(/u,
    );
    await assert.rejects(
        code.eval(
            {
                instance: "local-niri",
                source: 'const d = devshell.desktop("main"); await d.click({ wrong: 1 });',
            },
            { principal },
        ),
        /missing required "ref"[\s\S]*unexpected key "wrong"/u,
    );
});

test("overlapping generations keep their own handle IDs, schemas and leases", async () => {
    const events: string[] = [];
    let started!: () => void;
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { started = resolve; });
    const resumed = new Promise<void>((resolve) => { resume = resolve; });
    function generation(id: string, type: string) {
        const binding: CodeObjectBinding = {
            invoke: async () => undefined,
            openHandle: () => "1",
            invokeHandle: async (handle, method, input) => {
                events.push(`${id}:${handle}:${method}`);
                if (method === "pause") {
                    started();
                    await resumed;
                }
                return input;
            },
            closeHandle: (handle) => { events.push(`close ${id}:${handle}`); },
        };
        const declaration: CodeObjectDeclaration = {
            id: "session", callable: true, methods: [], summary: "Sessions", scopeLevel: "control",
            handleMethods: [
                { name: "pause", audiences: ["native"], inputSchema: {}, summary: "Pause" },
                { name: "read", audiences: ["native"], summary: "Read",
                    inputSchema: { type: "object", properties: { id: { type } }, required: ["id"] } },
            ],
        };
        const registration = { declaration, id: "session", extensionId: "sessions", generation: id, pointId: objects.id };
        return { registration, binding, lease: {
            generation: id, manifest: {} as never, registrations: {} as never,
            retirementSignal: new AbortController().signal,
            release: () => { events.push(`release ${id}`); },
        } };
    }
    let active = generation("old", "string");
    const provider = new CodeExtensionObjectService({
        listDeclarations: () => [active.registration],
        acquireRegistration: async () => ({
            extensionId: "sessions", lease: active.lease, registration: { ...active.registration, binding: active.binding },
        }),
    });
    const code = new CodeService({ providers: [provider] });
    const principal = { audience: "native" as const, localOwner: true, requestId: "test" };
    const old = code.eval({ source: `const s = devshell.session(); await s.pause(); return { help: s.help(), data: await s.read({id: "old"}) }` }, { principal });
    await paused;
    active = generation("new", "number");
    const current = await code.eval({ source: "devshell.session().read({id: 2})" }, { principal });
    assert.deepEqual(current.value, { id: 2 });
    resume();
    const result = (await old).value as { help: string; data: { id: string } };
    assert.deepEqual(result.data, { id: "old" });
    assert.match(result.help, /read\(input: \{ id: string \}/u);
    assert.deepEqual(events, ["old:1:pause", "new:1:read", "close new:1", "release new", "old:1:read", "close old:1", "release old"]);
});
