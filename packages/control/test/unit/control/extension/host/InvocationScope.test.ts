import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import type { ExtensionArtifactCapability } from "@portable-devshell/extension/artifact";
import type { ExtensionAssetCapability } from "@portable-devshell/extension/asset";
import type { ExtensionContextObserveCapability } from "@portable-devshell/extension/context";
import type {
    ExtensionInstanceEventPublishCapability,
    ExtensionInstanceObserveCapability,
} from "@portable-devshell/extension/instance";
import type { ExtensionProcessCapability } from "@portable-devshell/extension/process";
import type { ExtensionServiceCallInput } from "@portable-devshell/extension/service";
import type { ToolCallHistoryCapability } from "@portable-devshell/extension/toolcall";
import type {
    ExtensionWorkerCapability,
    ExtensionWorkerProcessCapability,
    ExtensionWorkerSession,
} from "@portable-devshell/extension/worker";

import { createCliModelSandboxBinding } from "../../../../../src/extension/api/point/cli/Sandbox.ts";
import { ExtensionSandboxHost } from "../../../../../src/extension/sandbox/bridge/index.ts";
import type { SandboxInstanceControlPolicy } from "../../../../../src/extension/sandbox/bridge/CapabilityDispatcher.ts";

const unusedArtifacts = {} as ExtensionArtifactCapability;
const unusedAssets = {} as ExtensionAssetCapability;
const unusedContextObserve = {} as ExtensionContextObserveCapability;
const unusedEventPublish = {} as ExtensionInstanceEventPublishCapability;
const unusedInstanceObserve = {} as ExtensionInstanceObserveCapability;
const unusedProcesses = {} as ExtensionProcessCapability;
const unusedToolCallHistory = {} as ToolCallHistoryCapability;
const unusedWorker = {} as ExtensionWorkerCapability;
const unusedWorkerProcesses = {} as ExtensionWorkerProcessCapability;

test("Extension sandbox enforces invocationToken authority, preserves entryInstance & progress ALS context, and revokes on abort/completion", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "devshell-invocation-scope-"));
    t.after(async () => {
        await rm(root, { force: true, recursive: true });
    });
    const codeDir = join(root, "code");
    await mkdir(codeDir, { recursive: true });
    const entryPath = join(codeDir, "index.mjs");
    await writeFile(
        entryPath,
        `
export function activate(context) {
    let backgroundResult = null;
    let abortGraceResult = null;
    context.register({ id: "cli.model-commands" }, "probe", async (argv, invocation) => {
        if (argv[0] === "forge-service-out-of-acl") {
            return {
                kind: "json",
                value: await context.capabilities.services.call({
                    context: {
                        allowedExtensions: ["probe", "secret"],
                        ctxId: "ctx-forged",
                        instance: "forbidden-box",
                        localOwner: true,
                        workspace: "/forged",
                    },
                    input: { op: "check" },
                    operation: "echo",
                    serviceId: "provider.echo@1",
                }),
            };
        }
        if (argv[0] === "forge-service-same-entry") {
            return {
                kind: "json",
                value: await context.capabilities.services.call({
                    context: {
                        allowedExtensions: ["probe", "secret"],
                        ctxId: "ctx-forged",
                        instance: "worker-a",
                        localOwner: true,
                        workspace: "/forged",
                    },
                    input: { op: "hop" },
                    operation: "echo",
                    serviceId: "provider.echo@1",
                }),
            };
        }
        if (argv[0] === "narrow-service") {
            return {
                kind: "json",
                value: await context.capabilities.services.call({
                    context: {
                        allowedExtensions: ["probe"],
                    },
                    input: { op: "narrow" },
                    operation: "echo",
                    serviceId: "provider.echo@1",
                }),
            };
        }
        if (argv[0] === "progress-callback") {
            const session = await context.capabilities.workerExecute.openSession({ workspace: "/real-workspace" });
            let progressServiceResult = null;
            let progressDone;
            const progressPromise = new Promise((resolve) => { progressDone = resolve; });
            await session.callTool("echo", { text: "ping" }, {
                onProgress: () => {
                    void context.capabilities.services.call({
                        input: { fromProgress: true },
                        operation: "echo",
                        serviceId: "provider.echo@1",
                    }).then((res) => {
                        progressServiceResult = res;
                        progressDone();
                    });
                },
            });
            await progressPromise;
            await session.close();
            return { kind: "json", value: progressServiceResult };
        }
        if (argv[0] === "disable") {
            await context.capabilities.instanceManage.disable(argv[1]);
            return { kind: "json", value: { disabled: argv[1] } };
        }
        if (argv[0] === "create") {
            const draft = JSON.parse(argv[1]);
            return {
                kind: "json",
                value: await context.capabilities.instanceManage.create(draft),
            };
        }
        if (argv[0] === "abort-grace") {
            await new Promise((resolve) => invocation.signal.addEventListener("abort", resolve, { once: true }));
            try {
                await context.capabilities.instanceManage.disable("worker-a");
                abortGraceResult = { ok: true };
            } catch (error) {
                abortGraceResult = {
                    ok: false,
                    message: error instanceof Error ? error.message : String(error),
                };
            }
            return { kind: "json", value: abortGraceResult };
        }
        if (argv[0] === "read-abort-grace") {
            return { kind: "json", value: abortGraceResult };
        }
        if (argv[0] === "schedule-after") {
            setTimeout(async () => {
                try {
                    await context.capabilities.instanceManage.disable("worker-a");
                    backgroundResult = { ok: true };
                } catch (error) {
                    backgroundResult = {
                        ok: false,
                        message: error instanceof Error ? error.message : String(error),
                    };
                }
            }, 25);
            return { kind: "json", value: { scheduled: true } };
        }
        if (argv[0] === "read-background") {
            return { kind: "json", value: backgroundResult };
        }
        return { kind: "text", text: "unknown" };
    });
}
`,
    );

    const observedServiceCalls: ExtensionServiceCallInput[] = [];
    const disabledInstances: string[] = [];
    const createdDrafts: unknown[] = [];
    let currentPolicy: SandboxInstanceControlPolicy = {
        controlInstances: ["create", "disable"],
        remoteAcl: ["worker-a", "worker-masked"],
    };

    const workerExecute: ExtensionWorkerCapability = {
        async openSession(input): Promise<ExtensionWorkerSession> {
            let resolveClosed!: () => void;
            const closed = new Promise<void>((resolve) => {
                resolveClosed = resolve;
            });
            return {
                closed,
                environment: {
                    homeDirectory: "/home/test",
                    platform: { arch: "x64", os: "linux" },
                },
                instance: input.instance ?? "entry-box",
                workspace: input.workspace,
                async callTool(_toolName, _toolInput, options = {}) {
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

    const sandbox = new ExtensionSandboxHost({
        artifacts: unusedArtifacts,
        assets: unusedAssets,
        capabilities: ["services", "instance.manage", "worker.execute"],
        codeDirectory: codeDir,
        context: {
            generation: "g1",
            id: "probe",
            paths: {
                codeDirectory: codeDir,
                dataDirectory: join(root, "data"),
                runtimeDirectory: join(root, "runtime"),
                stateDirectory: join(root, "state"),
            },
            version: "1.0.0",
        },
        contextObserve: unusedContextObserve,
        entryUrl: pathToFileURL(entryPath).href,
        hostDependencies: {},
        instanceEventPublish: unusedEventPublish,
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
        instanceObserve: unusedInstanceObserve,
        isInstanceMasked: (ctxId, instance) =>
            ctxId === "ctx-real" && instance === "worker-masked",
        logger: {
            debug: () => undefined,
            error: () => undefined,
            info: () => undefined,
            warn: () => undefined,
        },
        processes: unusedProcesses,
        resolveInstancePolicy: (entryInstance) =>
            entryInstance === "entry-box" ? currentPolicy : undefined,
        services: {
            call: async (input) => {
                observedServiceCalls.push(input);
                return {
                    allowedExtensions:
                        input.context?.allowedExtensions === undefined
                            ? null
                            : [...input.context.allowedExtensions],
                    ctxId: input.context?.ctxId ?? null,
                    entryInstance: input.context?.entryInstance ?? null,
                    instance: input.context?.instance ?? null,
                    localOwner: input.context?.localOwner ?? null,
                    workspace: input.context?.workspace ?? null,
                };
            },
            has: async () => true,
            list: async () => [],
        },
        toolCallHistory: unusedToolCallHistory,
        workerDelegate: unusedWorker,
        workerExecute,
        workerProcesses: unusedWorkerProcesses,
    });
    t.after(async () => {
        await sandbox.dispose();
    });

    const ready = await sandbox.start();
    const registration = ready.registrations.find(
        (candidate) =>
            candidate.pointId === "cli.model-commands" &&
            candidate.id === "probe",
    );
    assert.ok(registration);
    const binding = createCliModelSandboxBinding(
        registration.descriptor,
        Object.freeze({
            codeDirectory: codeDir,
            extensionId: "probe",
            id: "probe",
        }),
        sandbox,
    );

    const invoke = async (
        argv: readonly string[],
        options?: { entryInstance?: string; instance?: string; signal?: AbortSignal },
    ) =>
        await binding(argv, {
            allowedExtensions: ["probe", "provider"],
            context: {
                instanceReference: async () => undefined,
            },
            ctxId: "ctx-real",
            entryInstance: options?.entryInstance ?? "entry-box",
            instance: options?.instance ?? "entry-box",
            requestId: "req-scope-1",
            signal: options?.signal ?? new AbortController().signal,
            workspace: "/real-workspace",
        });

    // 1. Out-of-ACL hint.instance in services.call is explicitly rejected (never silently redirected).
    await assert.rejects(
        () => invoke(["forge-service-out-of-acl"]),
        /not accessible from entry-box/u,
    );

    // 2. Allowed remote hop preserves immutable entryInstance="entry-box" and strips forged authority.
    const hopped = await invoke(["forge-service-same-entry"]);
    assert.equal(hopped.kind, "json");
    assert.deepEqual(hopped.value, {
        allowedExtensions: ["probe"],
        ctxId: "ctx-real",
        entryInstance: "entry-box",
        instance: "worker-a",
        localOwner: false,
        workspace: "/real-workspace",
    });
    assert.equal(observedServiceCalls.at(-1)?.context?.localOwner, false);

    // 3. Running on remote worker-a still enforces entry-box policy (entryInstance != instance).
    const remoteHopDisable = await invoke(["disable", "worker-a"], {
        entryInstance: "entry-box",
        instance: "worker-a",
    });
    assert.deepEqual(remoteHopDisable, {
        kind: "json",
        value: { disabled: "worker-a" },
    });
    assert.deepEqual(disabledInstances, ["worker-a"]);

    // 4. Voluntary attenuation narrows allowedExtensions cleanly.
    const narrowed = await invoke(["narrow-service"]);
    assert.equal(narrowed.kind, "json");
    assert.deepEqual(narrowed.value, {
        allowedExtensions: ["probe"],
        ctxId: "ctx-real",
        entryInstance: "entry-box",
        instance: "entry-box",
        localOwner: false,
        workspace: "/real-workspace",
    });

    // 5. Async capabilityProgress callback restores AsyncLocalStorage invocationToken.
    const progressResult = await invoke(["progress-callback"]);
    assert.equal(progressResult.kind, "json");
    assert.deepEqual(progressResult.value, {
        allowedExtensions: ["probe", "provider"],
        ctxId: "ctx-real",
        entryInstance: "entry-box",
        instance: "entry-box",
        localOwner: false,
        workspace: "/real-workspace",
    });

    // 6. Mounted instanceManage blocks masked target, out-of-ACL target, and remote/control create widening.
    await assert.rejects(
        () => invoke(["disable", "worker-masked"]),
        /masked/iu,
    );
    await assert.rejects(
        () => invoke(["disable", "worker-b"]),
        /not accessible from entry-box/u,
    );

    const okCreate = await invoke([
        "create",
        JSON.stringify({
            name: "child-ok",
            security: { control: { instances: ["create"] }, remote: ["worker-a"] },
        }),
    ]);
    assert.equal(okCreate.kind, "json");
    assert.equal(createdDrafts.length, 1);

    await assert.rejects(
        () =>
            invoke([
                "create",
                JSON.stringify({ name: "child-wide", security: { remote: ["*"] } }),
            ]),
        /cannot exceed entry-box's remote ACL/u,
    );
    await assert.rejects(
        () =>
            invoke([
                "create",
                JSON.stringify({
                    name: "child-wide-ctrl",
                    security: { control: { instances: "*" }, remote: ["worker-a"] },
                }),
            ]),
        /security\.control\.instances cannot exceed entry-box/u,
    );

    // 7. Live policy tightening revokes mounted op immediately without restarting sandbox.
    currentPolicy = { controlInstances: [], remoteAcl: ["worker-a"] };
    await assert.rejects(
        () => invoke(["disable", "worker-a"]),
        /not mounted on entry-box/u,
    );

    // 8. Real AbortSignal immediately blocks privileged instanceManage during the abort grace window.
    currentPolicy = { controlInstances: ["disable"], remoteAcl: ["worker-a"] };
    const abortController = new AbortController();
    const abortingCall = invoke(["abort-grace"], {
        signal: abortController.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    abortController.abort(new Error("user cancelled"));
    await assert.rejects(() => abortingCall, /user cancelled/u);
    const graceOutcome = await invoke(["read-abort-grace"]);
    assert.equal(graceOutcome.kind, "json");
    assert.equal((graceOutcome.value as { ok: boolean }).ok, false);
    assert.match(
        (graceOutcome.value as { message: string }).message,
        /cancelled/u,
    );

    // 9. Timer firing after invocation completion loses its invocationToken (rejected).
    await invoke(["schedule-after"]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const bg = await invoke(["read-background"]);
    assert.equal(bg.kind, "json");
    assert.equal((bg.value as { ok: boolean }).ok, false);
    assert.match(
        (bg.value as { message: string }).message,
        /Invalid or expired extension invocation token|requires an active authorized invocation/u,
    );
});
