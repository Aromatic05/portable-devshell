import assert from "node:assert/strict";
import test from "node:test";

import {
    Endpoint,
    createDefaultControlConfig,
    normalizeConfigInstanceDraft,
    type JsonValue,
} from "@portable-devshell/shared";

import type { ContextApi } from "../../../src/context/Api.js";
import { ControlNativeCodeObjectProvider } from "../../../src/code/registry/ControlNativeProvider.js";
import { CodeService } from "../../../src/code/Service.js";
import type { CodeObjectProvider } from "../../../src/code/Api.js";
import { InstanceRegistry } from "../../../src/instance/Registry.js";

test("model Code Mode hides native-only namespaces, masks hidden instances, and requires opaque handles", async () => {
    const config = createDefaultControlConfig();
    config.instances.push(
        normalizeConfigInstanceDraft({ name: "primary-local", provider: "local" }),
        normalizeConfigInstanceDraft({ name: "remote-ssh", provider: "local" }),
        normalizeConfigInstanceDraft({ name: "masked-prod", provider: "local" }),
    );
    const endpoint = new Endpoint({ host: "test-control" });
    const contexts = {
        registry: {
            assertInstanceAvailable: async (_ctxId: string, instance: string) => {
                if (instance === "masked-prod") {
                    throw new Error("Instance masked-prod is masked for this Context.");
                }
            },
            referenceInstance: async (_ctxId: string, instance: string) => {
                if (instance === "primary-local") return { current: true };
                if (instance === "remote-ssh")
                    return { current: false, handle: "inst_remote_opaque" };
                return undefined; // masked-prod is masked!
            },
            resolveRemoteInstanceHandle: async (_ctxId: string, handle: string) => {
                if (handle === "inst_remote_opaque") return "remote-ssh";
                throw new Error(`Invalid opaque handle: ${handle}`);
            },
        },
    } as unknown as ContextApi;

    const routedCalls: Array<{ instance?: string; workspace?: string }> = [];
    const bashProvider: CodeObjectProvider = {
        describe: () => [
            {
                id: "bash",
                methods: [
                    {
                        audiences: ["native", "model"],
                        inputSchema: {
                            additionalProperties: false,
                            properties: { command: { type: "string" } },
                            required: ["command"],
                            type: "object",
                        },
                        name: "run",
                        summary: "Run shell command.",
                    },
                ],
                scopeLevel: "instance",
                summary: "Shell execution.",
            },
            {
                extensionId: "secret-ext",
                id: "blocked",
                methods: [
                    {
                        audiences: ["model"],
                        inputSchema: { type: "object" },
                        name: "ping",
                        summary: "Blocked extension.",
                    },
                ],
                scopeLevel: "control",
                summary: "Blocked.",
            },
        ],
        owns: (id) => id === "bash" || id === "blocked",
        invoke: async (_obj, _method, input, ctx): Promise<JsonValue> => {
            routedCalls.push({
                ...(ctx.instance === undefined ? {} : { instance: ctx.instance }),
                ...(ctx.workspace === undefined ? {} : { workspace: ctx.workspace }),
            });
            return { ok: true, instance: ctx.instance ?? null, input };
        },
    };

    const nativeProvider = new ControlNativeCodeObjectProvider({
        config: () => config,
        contexts,
        endpoint,
        instances: new InstanceRegistry([]),
    });

    const service = new CodeService({
        contexts,
        endpoint,
        providers: [bashProvider, nativeProvider],
    });

    const modelPrincipal = {
        allowedExtensions: ["artifact"],
        audience: "model" as const,
        ctxId: "ctx-1",
        instance: "primary-local",
        localOwner: false,
        requestId: "req-m1",
        workspace: "/work/main",
    };

    // Native-only namespaces (config, context) and disallowed extensions are hidden
    const described = service.describe({}, modelPrincipal);
    assert.ok(described.namespaces.includes("bash"));
    assert.ok(described.namespaces.includes("instance"));
    assert.ok(!described.namespaces.includes("config"));
    assert.ok(!described.namespaces.includes("blocked"));

    // devshell.instance.list() marks current: true without leaking raw instance names,
    // emits opaque handles for peers, and omits masked-prod
    const listed = await service.eval(
        { source: "await devshell.instance.list()" },
        { principal: modelPrincipal },
    );
    assert.deepEqual(listed.value, [
        { current: true, enabled: true, provider: "local" },
        { current: false, enabled: true, handle: "inst_remote_opaque", provider: "local" },
    ]);

    // devshell.name does not leak the raw Control instance name in model mode
    const identity = await service.eval(
        {
            source: `
                const peer = devshell.instance({ handle: "inst_remote_opaque", workspace: "/srv/remote" });
                return { rootName: devshell.name, peerName: peer.name };
            `,
        },
        { principal: modelPrincipal },
    );
    assert.deepEqual(identity.value, {
        peerName: "inst_remote_opaque",
        rootName: "current",
    });

    // describe("instance") reflects model-mode opaque handles rather than raw names
    const instanceDts = service.describe({ target: "instance" }, modelPrincipal);
    assert.match(instanceDts.dts, /handle\?: string; workspace: string/u);
    assert.match(instanceDts.dts, /current: boolean/u);
    assert.doesNotMatch(instanceDts.dts, /function call\(target:/u);

    // Using opaque handle resolves to remote-ssh
    const remoteRun = await service.eval(
        {
            source: `
                const r = devshell.instance({ handle: "inst_remote_opaque", workspace: "/srv/remote" });
                return await r.bash.run({ command: "uname" });
            `,
        },
        { principal: modelPrincipal },
    );
    assert.deepEqual(remoteRun.value, {
        input: { command: "uname" },
        instance: "remote-ssh",
        ok: true,
    });
    assert.deepEqual(routedCalls, [
        { instance: "remote-ssh", workspace: "/srv/remote" },
    ]);

    // Guessing raw instance name in model mode is rejected
    await assert.rejects(
        service.eval(
            {
                source: `
                    const bad = devshell.instance({ name: "masked-prod", workspace: "/srv" });
                    return await bad.bash.run({ command: "id" });
                `,
            },
            { principal: modelPrincipal },
        ),
        /Invalid opaque handle/u,
    );

    // Native-only instance.start is not exposed in model mode
    await assert.rejects(
        service.eval(
            { source: 'await devshell.instance.start({ name: "primary-local" })' },
            { principal: modelPrincipal },
        ),
        /Unknown method: devshell\.instance\.start/u,
    );
    endpoint.close();
});
