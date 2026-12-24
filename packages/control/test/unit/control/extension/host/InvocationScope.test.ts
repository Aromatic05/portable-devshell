import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionObjectInvokeInput } from "@portable-devshell/extension/object";
import type {
    ExtensionWorkerCapability,
    ExtensionWorkerSession,
} from "@portable-devshell/extension/worker";
import type { SandboxInstanceControlPolicy } from "../../../../../src/extension/sandbox/bridge/CapabilityDispatcher.ts";
import { capBinding, capCtx, setupTestSandbox } from "./SandboxHarness.ts";

const EXTENSION_SOURCE = `
export function activate(context) {
    let backgroundResult = null, abortGraceResult = null;
    const svc = (input, ctx) => context.capabilities.objects.invoke({ ...(ctx ? { context: ctx } : {}), input, method: "echo", path: "/extensions/provider/echo" });
    context.register({ id: "capability.objects" }, "probe", {
        async invoke(op, input, invocation) {
            if (op === "forge-service-out-of-acl") return svc({ op: "check" }, { allowedExtensions: ["probe", "secret"], ctxId: "ctx-forged", instance: "forbidden-box", localOwner: true, workspace: "/forged" });
            if (op === "forge-service-same-entry") return svc({ op: "hop" }, { allowedExtensions: ["probe", "secret"], ctxId: "ctx-forged", instance: "worker-a", localOwner: true, workspace: "/forged" });
            if (op === "narrow-service") return svc({ op: "narrow" }, { allowedExtensions: ["probe"] });
            if (op === "progress-callback") {
                const session = await context.capabilities.workerExecute.openSession({ workspace: "/real-workspace" });
                let result = null, done;
                const wait = new Promise((r) => { done = r; });
                await session.callTool("echo", { text: "ping" }, {
                    onProgress: () => { void svc({ fromProgress: true }).then((res) => { result = res; done(); }); },
                });
                await wait;
                await session.close();
                return result;
            }
            if (op === "disable") { await context.capabilities.instanceManage.disable(input.name); return { disabled: input.name }; }
            if (op === "create") return context.capabilities.instanceManage.create(input.draft);
            if (op === "abort-grace") {
                await new Promise((r) => invocation.signal.addEventListener("abort", r, { once: true }));
                try { await context.capabilities.instanceManage.disable("worker-a"); abortGraceResult = { ok: true }; }
                catch (e) { abortGraceResult = { ok: false, message: e instanceof Error ? e.message : String(e) }; }
                return abortGraceResult;
            }
            if (op === "read-abort-grace") return abortGraceResult;
            if (op === "schedule-after") {
                setTimeout(async () => {
                    try { await context.capabilities.instanceManage.disable("worker-a"); backgroundResult = { ok: true }; }
                    catch (e) { backgroundResult = { ok: false, message: e instanceof Error ? e.message : String(e) }; }
                }, 25);
                return { scheduled: true };
            }
            if (op === "read-background") return backgroundResult;
            return "unknown";
        },
    });
}
`;

test("Extension sandbox enforces invocationToken authority, preserves entryInstance & progress ALS context, and revokes on abort/completion", async (t) => {
    const observedServiceCalls: ExtensionObjectInvokeInput[] = [];
    const disabledInstances: string[] = [];
    const createdDrafts: unknown[] = [];
    let currentPolicy: SandboxInstanceControlPolicy = {
        controlInstances: ["create", "disable"],
        remoteAcl: ["worker-a", "worker-masked"],
    };

    const workerExecute: ExtensionWorkerCapability = {
        async openSession(input): Promise<ExtensionWorkerSession> {
            let resolveClosed!: () => void;
            const closed = new Promise<void>((r) => {
                resolveClosed = r;
            });
            return {
                closed,
                environment: {
                    homeDirectory: "/home/test",
                    platform: { arch: "x64", os: "linux" },
                },
                instance: input.instance ?? "entry-box",
                workspace: input.workspace,
                async callTool(_name, _input, options = {}) {
                    options.onProgress?.({ phase: "mid-stream" });
                    return { ok: true };
                },
                async close() {
                    resolveClosed();
                },
                listTools: () => [],
            };
        },
    };

    const { sandbox } = await setupTestSandbox(t, "devshell-invocation-scope-", EXTENSION_SOURCE, {
        capabilities: ["objects", "instance.manage", "worker.execute"],
        extensionId: "probe",
        hostDependencies: {},
        instanceManage: {
            create: async (draft) => {
                createdDrafts.push(draft);
                return { enabled: true, name: "created-box" };
            },
            createSchema: async () => ({ type: "object" }),
            delete: async () => undefined,
            disable: async (name) => {
                disabledInstances.push(name);
            },
            enable: async () => undefined,
            start: async () => ({}) as never,
            stop: async () => ({}) as never,
            validateCreate: async () => ({ ok: true }),
        },
        isInstanceMasked: (ctxId, instance) => ctxId === "ctx-real" && instance === "worker-masked",
        resolveInstancePolicy: (entryInstance) =>
            entryInstance === "entry-box" ? currentPolicy : undefined,
        objects: {
            has: async () => true,
            invoke: async (input) => {
                observedServiceCalls.push(input);
                const c = input.context;
                return {
                    allowedExtensions:
                        c?.allowedExtensions === undefined ? null : [...c.allowedExtensions],
                    ctxId: c?.ctxId ?? null,
                    entryInstance: c?.entryInstance ?? null,
                    instance: c?.instance ?? null,
                    localOwner: c?.localOwner ?? null,
                    workspace: c?.workspace ?? null,
                };
            },
        },
        workerExecute,
    });

    const binding = await capBinding(sandbox, "probe", "probe");
    const invoke = async (
        op: string,
        input: Record<string, unknown> = {},
        opts?: { entryInstance?: string; instance?: string; signal?: AbortSignal },
    ) =>
        await binding.invoke(
            op,
            input as never,
            capCtx({
                allowedExtensions: ["probe", "provider"],
                audience: "model",
                ctxId: "ctx-real",
                entryInstance: opts?.entryInstance ?? "entry-box",
                instance: opts?.instance ?? "entry-box",
                localOwner: false,
                requestId: "req-scope-1",
                ...(opts?.signal ? { signal: opts.signal } : {}),
                workspace: "/real-workspace",
            }),
        );

    // 1. Out-of-ACL hint.instance in services.call is explicitly rejected.
    await assert.rejects(
        () => invoke("forge-service-out-of-acl"),
        /not accessible from entry-box/u,
    );

    // 2. Allowed remote hop preserves immutable entryInstance="entry-box", strips forged authority,
    // and does NOT forward entry-box's workspace or accept forged workspace hints on a different instance.
    assert.deepEqual(await invoke("forge-service-same-entry"), {
        allowedExtensions: ["probe"],
        ctxId: "ctx-real",
        entryInstance: "entry-box",
        instance: "worker-a",
        localOwner: false,
        workspace: null,
    });
    assert.equal(observedServiceCalls.at(-1)?.context?.localOwner, false);

    // 3. Running on remote worker-a still enforces entry-box policy (entryInstance != instance).
    assert.deepEqual(
        await invoke(
            "disable",
            { name: "worker-a" },
            { entryInstance: "entry-box", instance: "worker-a" },
        ),
        { disabled: "worker-a" },
    );
    assert.deepEqual(disabledInstances, ["worker-a"]);

    // 4. Voluntary attenuation narrows allowedExtensions cleanly.
    assert.deepEqual(await invoke("narrow-service"), {
        allowedExtensions: ["probe"],
        ctxId: "ctx-real",
        entryInstance: "entry-box",
        instance: "entry-box",
        localOwner: false,
        workspace: "/real-workspace",
    });

    // 5. Async capabilityProgress callback restores AsyncLocalStorage invocationToken.
    assert.deepEqual(await invoke("progress-callback"), {
        allowedExtensions: ["probe", "provider"],
        ctxId: "ctx-real",
        entryInstance: "entry-box",
        instance: "entry-box",
        localOwner: false,
        workspace: "/real-workspace",
    });

    // 6. Mounted instanceManage blocks masked target, out-of-ACL target, and remote/control create widening.
    await assert.rejects(() => invoke("disable", { name: "worker-masked" }), /masked/iu);
    await assert.rejects(
        () => invoke("disable", { name: "worker-b" }),
        /not accessible from entry-box/u,
    );
    assert.ok(
        await invoke("create", {
            draft: {
                name: "child-ok",
                security: { control: { instances: ["create"] }, remote: ["worker-a"] },
            },
        }),
    );
    assert.equal(createdDrafts.length, 1);
    await assert.rejects(
        () => invoke("create", { draft: { name: "child-wide", security: { remote: ["*"] } } }),
        /cannot exceed entry-box's remote ACL/u,
    );
    await assert.rejects(
        () =>
            invoke("create", {
                draft: {
                    name: "child-wide-ctrl",
                    security: { control: { instances: "*" }, remote: ["worker-a"] },
                },
            }),
        /security\.control\.instances cannot exceed entry-box/u,
    );

    // 7. Live policy tightening revokes mounted op immediately without restarting sandbox.
    currentPolicy = { controlInstances: [], remoteAcl: ["worker-a"] };
    await assert.rejects(
        () => invoke("disable", { name: "worker-a" }),
        /not mounted on entry-box/u,
    );

    // 8. Real AbortSignal immediately blocks privileged instanceManage during the abort grace window.
    currentPolicy = { controlInstances: ["disable"], remoteAcl: ["worker-a"] };
    const abortController = new AbortController();
    const abortingCall = invoke("abort-grace", {}, { signal: abortController.signal });
    await new Promise((r) => setTimeout(r, 30));
    abortController.abort(new Error("user cancelled"));
    await assert.rejects(() => abortingCall, /user cancelled/u);
    const graceOutcome = (await invoke("read-abort-grace")) as { message: string; ok: boolean };
    assert.equal(graceOutcome.ok, false);
    assert.match(graceOutcome.message, /cancelled/u);

    // 9. Timer firing after invocation completion loses its invocationToken (rejected).
    await invoke("schedule-after");
    await new Promise((r) => setTimeout(r, 100));
    const bg = (await invoke("read-background")) as { message: string; ok: boolean };
    assert.equal(bg.ok, false);
    assert.match(
        bg.message,
        /Invalid or expired extension invocation token|requires an active authorized invocation/u,
    );
});
