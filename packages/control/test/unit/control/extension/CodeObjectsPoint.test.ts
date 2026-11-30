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
