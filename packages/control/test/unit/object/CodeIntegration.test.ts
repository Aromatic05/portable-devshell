import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
    Endpoint,
    controlErrorCodes,
    createDefaultControlConfig,
    normalizeConfigInstanceDraft,
    statelessMcpContextId,
    type JsonValue,
} from "@portable-devshell/shared";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";
import { ContextRegistry } from "../../../src/context/registry/index.ts";
import type { InstanceRegistry } from "../../../src/instance/Api.ts";
import type { CodeExecutionPrincipal } from "../../../src/object/Api.ts";
import { createCodeRouteModule, installCodeTools } from "../../../src/object/Public.ts";
import { createControlCodeObjectProvider } from "../../../src/object/route/Providers.ts";
import { CodeService } from "../../../src/object/sandbox/Eval.ts";
import { ToolCallRegistryState } from "../../../src/toolcall/Registry.ts";
import { createTestObjectRegistry } from "../../support/ObjectRegistry.ts";
import { OWNER_SUBJECT, makeRpcContext } from "./ObjectTestHarness.ts";

async function setupIsolationFixture(t: TestContext) {
    const config = createDefaultControlConfig();
    const boxA = normalizeConfigInstanceDraft({
        enabled: true,
        mcp: { enabled: true },
        name: "box-a",
        provider: "local",
        security: { mode: "workspace", remote: ["box-b"] },
    });
    const boxB = normalizeConfigInstanceDraft({
        enabled: true,
        mcp: { enabled: true },
        name: "box-b",
        provider: "local",
        security: { mode: "workspace", remote: [] },
    });
    const boxSecret = normalizeConfigInstanceDraft({
        enabled: true,
        mcp: { enabled: true },
        name: "box-secret",
        provider: "local",
        security: { mode: "workspace", remote: [] },
    });
    config.instances = [boxA, boxB, boxSecret];

    const byName = new Map(
        config.instances.map((inst) => [
            inst.name,
            {
                config: {
                    disabledExtensions: [],
                    mcpEnabled: inst.mcp.enabled,
                    name: inst.name,
                    provider: inst.provider,
                    remoteAcl: [...(inst.security.remote ?? [])],
                    securityMode: inst.security.mode,
                },
                endpoint: new Endpoint({ host: inst.name }),
            },
        ]),
    );
    const instances = {
        get: (name: string) => byName.get(name),
        list: () => [...byName.values()],
    } as unknown as InstanceRegistry;

    const dir = await createTestTempDirectory("devshell-code-integ-");
    const objRegistry = createTestObjectRegistry(t);
    const registry = new ContextRegistry({
        filePath: join(dir, "contexts.json"),
        objectRegistry: objRegistry,
        remoteAcl: (name) => byName.get(name)?.config.remoteAcl ?? [],
    });
    await registry.initialize();
    t.after(async () => {
        registry.close();
        await rm(dir, { force: true, recursive: true });
    });

    const contexts = { environment: {} as never, registry };
    const provider = createControlCodeObjectProvider({
        config: () => config,
        contexts: contexts as never,
        endpoint: new Endpoint({ host: "control" }),
        instances,
    });
    const code = new CodeService({
        config: () => config,
        contexts: contexts as never,
        instances,
        providers: [provider],
    });
    return { code, config, contexts, instances };
}

test("Model Code Mode enforces ACL, opaque handles in manual mode, and hides native-only methods", async (t) => {
    const { code, contexts } = await setupIsolationFixture(t);

    const created = await contexts.registry.create({
        autoRemote: false,
        environments: [{ instance: "box-a", temporaryDirectory: "/tmp/a", workspace: "/repo-a" }],
        principal: "agent-manual",
    });
    const manualPrincipal: CodeExecutionPrincipal = {
        audience: "model",
        ctxId: created.ctxId,
        instance: "box-a",
        localOwner: false,
        requestId: "req-manual",
        workspace: "/repo-a",
    };

    const listRes = (
        await code.eval(
            { source: "return await devshell.instance.list();" },
            { principal: manualPrincipal },
        )
    ).value as Array<Record<string, JsonValue>>;

    assert.equal(
        listRes.some((row) => row.current === true && !("name" in row)),
        true,
    );
    const peer = listRes.find((row) => row.current === false);
    assert.ok(peer && typeof peer.handle === "string" && peer.handle.startsWith("ih-"));
    assert.equal(
        listRes.some((row) => JSON.stringify(row).includes("box-secret")),
        false,
    );

    // Native-only start() is hidden from model audience
    await assert.rejects(
        code.eval(
            { source: 'return await devshell.instance.start({ name: "box-a" });' },
            { principal: manualPrincipal },
        ),
        /Unknown method: devshell\.instance\.start/u,
    );

    // Model cannot switch workspace outside security.mode="workspace" root
    await assert.rejects(
        code.eval(
            { source: 'return await devshell.withWorkspace("/etc").ready();' },
            { principal: manualPrincipal },
        ),
        /security\.mode="workspace"/u,
    );

    // autoRemote exposes ACL-allowed peer names but still blocks box-secret
    const autoCtx = await contexts.registry.create({
        autoRemote: true,
        environments: [{ instance: "box-a", temporaryDirectory: "/tmp/a2", workspace: "/repo-a" }],
        principal: "agent-auto",
    });
    const autoPrincipal: CodeExecutionPrincipal = {
        audience: "model",
        autoRemote: true,
        ctxId: autoCtx.ctxId,
        instance: "box-a",
        localOwner: false,
        requestId: "req-auto",
        workspace: "/repo-a",
    };
    const autoList = (
        await code.eval(
            { source: "return await devshell.instance.list();" },
            { principal: autoPrincipal },
        )
    ).value as Array<{ name?: string }>;
    assert.deepEqual(autoList.map((r) => r.name).sort(), ["box-a", "box-b"]);
});

test("installCodeTools validates stateful/stateless code_eval inputs and syncs Lark CFG", async (t) => {
    const { code, contexts, instances } = await setupIsolationFixture(t);

    const hooks = new ToolCallRegistryState();
    let capturedExec:
        | ((
              callId: string,
              input: JsonValue,
              value: unknown,
              signal?: AbortSignal,
          ) => Promise<JsonValue>)
        | undefined;
    const origRegisterExecute = hooks.registerExecute.bind(hooks);
    hooks.registerExecute = (name, fn) => {
        if (name === "code_eval") capturedExec = fn as typeof capturedExec;
        return origRegisterExecute(name, fn);
    };

    const uninstall = installCodeTools(
        code,
        instances,
        { onChange: () => () => {} },
        hooks,
        contexts as never,
    );
    t.after(uninstall);

    const def = hooks.get("box-a", "code_eval")?.definition;
    assert.ok(def);
    assert.equal(
        typeof (def._meta as { devshell?: { code?: { openaiLarkGrammar?: string } } })?.devshell
            ?.code?.openaiLarkGrammar,
        "string",
    );
    assert.ok(capturedExec);

    // Stateful mode rejects unknown field "workspace"
    await assert.rejects(
        capturedExec!(
            "c-1",
            { source: "1 + 1", workspace: "/repo-a" },
            {
                context: {
                    contextMode: "stateful",
                    ctxId: "ctx-1",
                    instance: "box-a",
                    workspace: "/repo-a",
                },
            },
            new AbortController().signal,
        ),
        /unknown field "workspace"/u,
    );

    // Stateless mode allows describe without workspace, requires absolute workspace for source
    const descOut = (await capturedExec!(
        "c-2",
        { describe: "" },
        {
            context: {
                contextMode: "stateless",
                ctxId: statelessMcpContextId,
                instance: "box-a",
            },
        },
        new AbortController().signal,
    )) as { mode: string; namespaces: string[] };
    assert.equal(descOut.mode, "describe");
    assert.ok(descOut.namespaces.includes("instance"));

    await assert.rejects(
        capturedExec!(
            "c-3",
            { source: "1 + 1" },
            {
                context: {
                    contextMode: "stateless",
                    ctxId: statelessMcpContextId,
                    instance: "box-a",
                },
            },
            new AbortController().signal,
        ),
        /requires an absolute "workspace" path/u,
    );

    const evalOut = (await capturedExec!(
        "c-4",
        { source: "21 * 2", workspace: "/repo-a" },
        {
            context: {
                contextMode: "stateless",
                ctxId: statelessMcpContextId,
                instance: "box-a",
            },
        },
        new AbortController().signal,
    )) as { mode: string; value: number };
    assert.equal(evalOut.mode, "eval");
    assert.equal(evalOut.value, 42);
});

test("createCodeRouteModule enforces CLI-only access, sync describe, and streaming eval", async () => {
    const code = new CodeService();
    const mod = createCodeRouteModule(code);
    const describeOp = mod.operations.find((op) => op.name === "describe")!;
    const evalStream = mod.streams!.find((op) => op.name === "eval")!;

    const cliCtx = makeRpcContext(OWNER_SUBJECT);
    const webCtx = { ...makeRpcContext(OWNER_SUBJECT), peer: "web" as const };

    assert.throws(
        () => describeOp.handle({ id: "1", name: "describe", payload: {} }, webCtx),
        (err: unknown) => (err as { code?: string }).code === controlErrorCodes.codeAccessDenied,
    );

    const desc = describeOp.handle({ id: "2", name: "describe", payload: {} }, cliCtx) as {
        dts: string;
        namespaces: string[];
    };
    assert.match(desc.dts, /DevShell Code Mode API/u);

    const logs: JsonValue[] = [];
    let closed: JsonValue | undefined;
    await evalStream.handle(
        {
            cancel: async () => {
                throw new Error("unexpected cancel");
            },
            close: async (val?: JsonValue) => {
                closed = val;
            },
            onCancel: () => () => undefined,
            onClose: () => () => undefined,
            onData: () => () => undefined,
            send: async (msg: { payload?: JsonValue }) => {
                if (msg.payload !== undefined) logs.push(msg.payload);
            },
        } as never,
        { id: "3", name: "eval", payload: { source: 'console.log("hello"); return 7 * 6;' } },
        cliCtx,
    );
    assert.equal(logs.length, 1);
    assert.equal((closed as { value?: number })?.value, 42);
});
