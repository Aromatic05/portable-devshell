import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";

import type {
    BridgeToolCallRequest,
    BridgeToolDefinition,
    BridgeToolResult,
    BridgeToolSurface,
    ControlClientLike,
    ControlInstanceInfo,
    OpenWorkspaceSessionOptions,
} from "@portable-devshell/harness-bridge-devshell";
import type {
    ApprovalDecision,
    DriverCapabilities,
    DriverInstanceConfig,
    DriverKind,
    DriverUsageLimits,
    ExecutionMode,
    HarnessCommand,
    JsonObject,
    ModelDescriptor,
    StepItem,
    StoredEventEnvelope,
    ThreadRecord,
    TurnRecord,
} from "@portable-devshell/harness-contracts";
import {
    DriverRegistry,
    type DriverHealthStatus,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";
import type { ModelChannel, ModelStreamChunk } from "@portable-devshell/harness-driver-native";
import { WebSocket } from "ws";

import {
    EventStore,
    HarnessDaemonServer,
    HarnessOrchestrator,
    OrchestratorError,
    type BridgeScopeGrant,
    type HarnessDaemonServerOptions,
    type HarnessOrchestratorOptions,
    type StartedHarnessDaemonServer,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const GIT_ENV: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Harness Test",
    GIT_AUTHOR_EMAIL: "harness@example.com",
    GIT_COMMITTER_NAME: "Harness Test",
    GIT_COMMITTER_EMAIL: "harness@example.com",
};

export const eq: typeof assert.equal = assert.equal;
export const deq: typeof assert.deepEqual = assert.deepEqual;
export const ok: typeof assert.ok = assert.ok;
export const match: typeof assert.match = assert.match;
export const rejects: typeof assert.rejects = assert.rejects;
export const throws: typeof assert.throws = assert.throws;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const gate = () => {
    let resolve!: () => void;
    return { p: new Promise<void>((r) => (resolve = r)), resolve };
};

export const DEFAULT_CAPS: DriverCapabilities = {
    streaming: true,
    thinking: true,
    resume: true,
    steer: false,
    followUp: true,
    fork: false,
    rollbackConversation: false,
    approvalInterception: true,
    mcpInjection: true,
    disableBuiltinTools: true,
    modelSelection: true,
    availableCommands: true,
};

export const FULL_DEVSHELL_TOOLS: readonly BridgeToolDefinition[] = (
    [
        ["ds_file_read", "Read files", true],
        ["ds_file_edit", "Edit files", true],
        ["ds_file_glob", "Glob files", true],
        ["ds_file_grep", "Search files", true],
        ["ds_bash_run", "Run bash", true],
        ["ds_task_inspect", "Inspect task", false],
        ["ds_code_eval", "Evaluate TS/JS code in DevShell sandbox", false],
        ["ds_environ_info", "Internal env info", false],
        ["ds_environ_remote", "Internal remote mgmt", false],
    ] as const
).map(([name, description, supportsRemote]) => ({
    name,
    devshellName: name.slice(3),
    description,
    inputSchema: { type: "object", properties: {} },
    supportsRemote,
}));

export async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 5_000, ms = 15) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
        if (await fn()) return;
        await sleep(ms);
    }
    throw new Error(`Condition not met within ${timeoutMs}ms.`);
}

export const waitForTurn = (store: EventStore, tid: string, state = "completed") =>
    waitFor(() => store.getThread(tid)?.runState === state);

export const runGit = async (cwd: string, args: readonly string[]) =>
    String((await execFileAsync("git", [...args], { cwd, env: GIT_ENV })).stdout ?? "");

export async function initGitRepo(
    dir: string,
    files: Record<string, string> = { "README.md": "# Test\n" },
    branch = "main",
) {
    await mkdir(dir, { recursive: true });
    await runGit(dir, ["init", "-b", branch]);
    for (const [k, v] of [
        ["user.name", "Harness Test"],
        ["user.email", "harness@example.com"],
        ["core.hooksPath", "/dev/null"],
    ] as const)
        await runGit(dir, ["config", k, v]);
    for (const [rel, body] of Object.entries(files)) await writeFile(join(dir, rel), body, "utf8");
    await runGit(dir, ["add", "-A"]);
    await runGit(dir, ["commit", "--no-verify", "-m", "chore(test): init"]);
}

type UsageWindow = DriverUsageLimits["windows"][number];

export const mkWin = (
    id: string,
    rem: number,
    kind: UsageWindow["kind"] = id === "weekly" ? "weekly" : "session",
    label = id === "weekly" ? "Weekly" : "5h",
): UsageWindow => ({ id, kind, label, usedPercent: 100 - rem, remainingPercent: rem });

export const jsonRes = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type MockHooks = {
    onProbe?: (i: DriverInstanceConfig, s?: AbortSignal) => Promise<DriverHealthStatus>;
    onRefreshModels?: (
        i: DriverInstanceConfig,
        s?: AbortSignal,
    ) => Promise<readonly ModelDescriptor[]>;
    onProbeUsage?: (i: DriverInstanceConfig, s?: AbortSignal) => Promise<DriverUsageLimits>;
    onRunTurn?: (i: DriverInstanceConfig, ctx: DriverTurnContext) => Promise<DriverTurnResult>;
    onSteer?: (tid: string, msg: string) => Promise<boolean>;
    onCompact?: (
        c: DriverInstanceConfig,
        th: ThreadRecord,
        s?: AbortSignal,
        h?: readonly StepItem[],
    ) => Promise<boolean | { readonly compacted: boolean; readonly summary?: string }>;
};

export interface MockDriver extends EngineDriver, MockHooks {
    readonly kind: DriverKind;
    readonly capabilities: DriverCapabilities;
    probeCalls: number;
    refreshModelsCalls: number;
    probeUsageCalls: number;
    readonly probedIds: string[];
    readonly contexts: DriverTurnContext[];
    readonly receivedPrompts: string[];
}

export function createMockDriver(
    kind: DriverKind = "native",
    opts?: MockHooks & {
        capabilities?: Partial<DriverCapabilities>;
        withRefreshModels?: boolean;
        withProbeUsage?: boolean;
    },
): MockDriver {
    const { capabilities, withRefreshModels, withProbeUsage, ...hooks } = opts ?? {};
    const d: MockDriver = {
        kind,
        capabilities: {
            ...DEFAULT_CAPS,
            fork: kind === "native",
            mcpInjection: kind !== "native",
            ...capabilities,
        },
        probeCalls: 0,
        refreshModelsCalls: 0,
        probeUsageCalls: 0,
        probedIds: [],
        contexts: [],
        receivedPrompts: [],
        ...hooks,
        async probe(inst, sig) {
            d.probeCalls += 1;
            d.probedIds.push(inst.id);
            if (d.onProbe) return await d.onProbe(inst, sig);
            return {
                available: true,
                installed: true,
                status: "ready",
                version: "1.0.0",
                detail: `${kind} ready`,
                modelDescriptors: [{ id: inst.model ?? `${kind}-default-model`, isDefault: true }],
            };
        },
        async runTurn(inst, ctx) {
            d.contexts.push(ctx);
            d.receivedPrompts.push(ctx.inputText);
            if (d.onRunTurn) return await d.onRunTurn(inst, ctx);
            const text = `ok:${kind}:${ctx.inputText}`;
            ctx.emit({ type: "assistant_delta", itemId: `asst:${ctx.turnId}`, delta: text });
            return { status: "completed", assistantText: text };
        },
        steer: async (tid, msg) => (d.onSteer ? await d.onSteer(tid, msg) : false),
        compactConversation: async (cfg, th, sig, hist) =>
            d.onCompact ? await d.onCompact(cfg, th, sig, hist) : false,
    };
    if (withRefreshModels !== false)
        d.refreshModels = async (inst, sig) => {
            d.refreshModelsCalls += 1;
            return d.onRefreshModels
                ? await d.onRefreshModels(inst, sig)
                : [{ id: inst.model ?? `${kind}-refreshed-model`, contextWindow: 200_000 }];
        };
    if (withProbeUsage !== false)
        d.probeUsage = async (inst, sig) => {
            d.probeUsageCalls += 1;
            return d.onProbeUsage
                ? await d.onProbeUsage(inst, sig)
                : {
                      checkedAt: new Date().toISOString(),
                      source: "active_probe",
                      windows: [mkWin("weekly", 75), mkWin("5h", 65)],
                  };
        };
    return d;
}

export const mkAllDrivers = () =>
    (["native", "claude", "codex", "acp"] as const).map((k) => createMockDriver(k));

export function createScriptedChannel(
    turns: readonly (readonly ModelStreamChunk[])[],
): ModelChannel {
    let i = 0;
    return {
        async *stream() {
            const chunks = turns[Math.min(i++, turns.length - 1)] ?? [
                { type: "text_delta", delta: "Done." },
                { type: "done" },
            ];
            for (const c of chunks) yield c;
        },
    };
}

type ToolHandler = (
    req: BridgeToolCallRequest,
    sess: { instance: string; workspace: string },
) => Promise<BridgeToolResult>;

export function createFakeControlClient(opts?: {
    connected?: boolean;
    instances?: ControlInstanceInfo[];
    tools?: readonly BridgeToolDefinition[];
    toolHandler?: ToolHandler;
}) {
    const tools = opts?.tools ?? FULL_DEVSHELL_TOOLS;
    const c: ControlClientLike & {
        connected: boolean;
        instances: ControlInstanceInfo[];
        reprobeCalls: number;
        reprobeResult: boolean;
        openCalls: OpenWorkspaceSessionOptions[];
        toolCalls: Array<BridgeToolCallRequest & { sessionInstance: string }>;
        toolHandler?: ToolHandler;
    } = {
        connected: opts?.connected ?? true,
        instances: opts?.instances ?? [
            { name: "local", ready: true, kind: "local", homeDirectory: tmpdir() },
            {
                name: "gpu-box",
                ready: true,
                kind: "ssh",
                homeDirectory: "/home/gpu",
                remoteAllowed: true,
            },
        ],
        reprobeCalls: 0,
        reprobeResult: false,
        openCalls: [],
        toolCalls: [],
        ...(opts?.toolHandler ? { toolHandler: opts.toolHandler } : {}),
        isConnected: () => c.connected,
        async reprobeIfDisconnected() {
            c.reprobeCalls += 1;
            return c.connected || (c.reprobeResult ? (c.connected = true) : false);
        },
        listInstances: async () => c.instances,
        async openWorkspaceSession(o) {
            c.openCalls.push(o);
            const instance = o.instance ?? "local";
            const remoteManagement =
                o.remoteManagement ??
                o.attachedEnvironments?.some((e) => e.instance !== instance) ??
                false;
            return {
                instance,
                workspace: o.workspace,
                remoteManagement,
                tools,
                callTool: async (req) => {
                    c.toolCalls.push({ ...req, sessionInstance: instance });
                    if (c.toolHandler)
                        return await c.toolHandler(req, { instance, workspace: o.workspace });
                    const inst = req.instance ?? instance;
                    return {
                        text: `executed:${req.toolName}@${inst}`,
                        structured: { toolName: req.toolName, instance: inst, input: req.input },
                    };
                },
                rebindWorkspace: async (ws) => ws,
                close: async () => undefined,
            };
        },
        close: async () => {
            c.connected = false;
        },
    };
    return c;
}

export const createFakeToolSurface = (toolNames: readonly string[]): BridgeToolSurface =>
    ({
        tools: toolNames.map((name) => ({
            name,
            description: name,
            inputSchema: { type: "object", properties: {} },
        })),
        callTool: async () => ({ text: "ok", isError: false }),
    }) as unknown as BridgeToolSurface;

export async function createDaemonHarness(
    t?: TestContext,
    opts?: {
        prefix?: string;
        dataDir?: string;
        dbPath?: string;
        env?: Record<string, string | undefined>;
        drivers?: readonly EngineDriver[];
        orchestrator?: Partial<Omit<HarnessOrchestratorOptions, "store" | "registry" | "dataDir">>;
        server?: boolean | Partial<Omit<HarnessDaemonServerOptions, "orchestrator">>;
        start?: boolean;
    },
) {
    const ownsDir = !opts?.dataDir;
    const tempDir =
        opts?.dataDir ?? (await mkdtemp(join(tmpdir(), opts?.prefix ?? "harness-test-")));
    const dataDir = opts?.dataDir ? tempDir : join(tempDir, "data");
    const dbPath = opts?.dbPath ?? ":memory:";
    const store = new EventStore({ dbPath, env: opts?.env ?? {} });
    const registry = new DriverRegistry();
    for (const d of opts?.drivers ?? []) registry.register(d);
    const orch = new HarnessOrchestrator({
        store,
        ...(opts?.drivers ? { registry } : {}),
        dataDir,
        autoBackgroundRefresh: false,
        disableTelegramPolling: true,
        ...opts?.orchestrator,
    });
    if (opts?.start !== false) await orch.start();

    let server: HarnessDaemonServer | undefined;
    let started: StartedHarnessDaemonServer | undefined;
    if (opts?.server) {
        server = new HarnessDaemonServer({
            orchestrator: orch,
            host: "127.0.0.1",
            port: 0,
            dataDir,
            ...(opts.server === true ? {} : opts.server),
        });
        started = await server.start();
    }
    let cleaned = false;
    const cleanup = async () => {
        if (cleaned) return;
        cleaned = true;
        if (started) await started.close();
        await orch.close();
        store.close();
        if (ownsDir) await rm(tempDir, { recursive: true, force: true });
    };
    t?.after(cleanup);

    type ThCmd = Partial<Extract<HarnessCommand, { type: "thread.create" }>>;
    type SendCmd = Partial<Extract<HarnessCommand, { type: "thread.send" }>>;
    const run = <T = Record<string, unknown>>(c: HarnessCommand) =>
        orch.handleCommand(c) as unknown as Promise<T>;
    const mkProj = async (
        name: string,
        path = tempDir,
        extra?: Partial<Extract<HarnessCommand, { type: "project.create" }>>,
    ) =>
        (
            await run<{ projectId: string }>({
                type: "project.create",
                name,
                target: { instance: "local", path },
                ...extra,
            })
        ).projectId;
    const mkThread = (projectId: string, extra?: ThCmd) =>
        run<{ threadId: string; sid: string; path: string }>({
            type: "thread.create",
            projectId,
            driverInstanceId: "native-default",
            ...extra,
        });
    const mkT = (
        pid: string,
        driverInstanceId = "native-default",
        executionMode?: ExecutionMode,
        extra?: ThCmd,
    ) => mkThread(pid, { driverInstanceId, ...(executionMode ? { executionMode } : {}), ...extra });
    const send = (threadId: string, message: string, extra?: SendCmd) =>
        run<{ turnId: string; status?: string }>({
            type: "thread.send",
            threadId,
            message,
            ...extra,
        });
    const sendWait = async (threadId: string, message: string, extra?: SendCmd) => {
        const res = await send(threadId, message, extra);
        await waitForTurn(store, threadId);
        return res;
    };
    const approveNext = async (tid: string, decision: ApprovalDecision, reason?: string) => {
        await waitFor(() => store.listPendingApprovals(tid).length === 1);
        const p = store.listPendingApprovals(tid)[0]!;
        await run({
            type: "approval.resolve",
            approvalId: p.id,
            decision,
            ...(reason ? { reason } : {}),
        });
        return p;
    };
    const watch = (type?: string) => {
        const list: StoredEventEnvelope[] = [];
        const unsub = store.subscribe((e) => {
            if (!type || e.event.type === type) list.push(e);
        });
        return { list, unsub };
    };
    return {
        tempDir,
        dataDir,
        dbPath,
        store,
        registry,
        orch,
        server,
        started,
        cleanup,
        run,
        mkProj,
        mkThread,
        mkT,
        send,
        sendWait,
        approveNext,
        drain: (tid?: string) => orch.effects.drain("driver", tid),
        th: (tid: string) => store.getThread(tid),
        cfg: (id: string) => store.getDriverConfig(id),
        st: (id: string) => orch.providerStatus.getStatus(id),
        stats: async (tid: string) => (await orch.getThreadDetail(tid))?.toolSurfaceStats,
        permInstances: (tid: string) =>
            orch.getEffectivePermissionPolicy(store.getThread(tid)!).boundary.allowedInstances,
        watch,
    };
}

export const mkScope = (
    orch: HarnessOrchestrator,
    th: { threadId: string; sid: string; path: string },
    projectId: string,
    ov?: Partial<BridgeScopeGrant>,
) =>
    orch.bridge.issueScope({
        threadId: th.threadId,
        sid: th.sid,
        selfPath: th.path,
        projectId,
        driverKind: "native",
        executionMode: "local-hybrid",
        maxDepth: 2,
        currentDepth: 0,
        canSpawn: true,
        ...ov,
    });

export const mkDirect = (
    orch: HarnessOrchestrator,
    th: { threadId: string; sid: string; path: string },
    projectId: string,
    ov?: Partial<BridgeScopeGrant>,
) => {
    const issued = mkScope(orch, th, projectId, ov);
    return { ...issued, exec: orch.bridge.createDirectToolExecutor(issued.scope) };
};

export const getJson = async <T = Record<string, unknown>>(
    url: string,
    headers?: Record<string, string>,
) => apiFetch<T>(url, "", { ...(headers ? { headers } : {}) });

export const postJson = async <T = Record<string, unknown>>(
    url: string,
    body: unknown,
    headers?: Record<string, string>,
) => apiFetch<T>(url, "", { method: "POST", body, ...(headers ? { headers } : {}) });

export async function postMcpRpc(
    url: string,
    token: string,
    method: string,
    params?: Record<string, unknown>,
    id = 1,
    sessionId?: string,
) {
    const headers: Record<string, string> = {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    };
    const payload = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
    return { status: res.status, res, body: (await res.json()) as Record<string, unknown> };
}

export async function openWs(url: string): Promise<WebSocket> {
    const ws = new WebSocket(url);
    await new Promise<void>((res, rej) => {
        ws.once("open", () => res());
        ws.once("error", rej);
    });
    return ws;
}

export const mkSampleThread = (ov: Partial<ThreadRecord> = {}): ThreadRecord => {
    const now = new Date().toISOString();
    return {
        id: "t-1",
        sid: "s-1",
        projectId: "p-1",
        path: "/s-1/main",
        origin: "user",
        lifecycle: "alive",
        runState: "idle",
        driverInstanceId: "native-default",
        driverKind: "native",
        executionMode: "local-hybrid",
        target: { instance: "local", path: tmpdir() },
        title: "T",
        pendingApprovalCount: 0,
        createdAt: now,
        updatedAt: now,
        ...ov,
    };
};

export const exists = (p: string): Promise<boolean> =>
    stat(p).then(
        () => true,
        () => false,
    );

export const isOrchCode = (code: string) => (e: unknown) =>
    e instanceof OrchestratorError && e.code === code;

export type FileSpec = string | Buffer | { readonly symlink: string };

export async function mkFiles(root: string, files: Readonly<Record<string, FileSpec>>) {
    await mkdir(root, { recursive: true });
    for (const [rel, spec] of Object.entries(files)) {
        const dest = join(root, rel);
        await mkdir(dirname(dest), { recursive: true });
        if (typeof spec === "object" && !Buffer.isBuffer(spec)) await symlink(spec.symlink, dest);
        else await writeFile(dest, spec, typeof spec === "string" ? "utf8" : undefined);
    }
}

export const mkMsg = (
    seq: number,
    kind: "user_message" | "assistant_message",
    text: string,
    ov: Partial<Extract<StepItem, { kind: "user_message" | "assistant_message" }>> = {},
): StepItem => ({
    kind,
    id: `i-${seq}`,
    threadId: "t1",
    turnId: `turn-${seq}`,
    seq,
    text,
    createdAt: new Date().toISOString(),
    ...ov,
});

export const mkTurn = (
    id: string,
    threadId: string,
    inputText: string,
    ov: Partial<TurnRecord> = {},
): TurnRecord => ({
    id,
    threadId,
    state: "completed",
    inputText,
    mode: "followUp",
    startedAt: new Date().toISOString(),
    ...ov,
});

export const mkUi = (title: string, root: JsonObject, ov: JsonObject = {}): JsonObject => ({
    title,
    root,
    ...ov,
});

export async function apiFetch<T = Record<string, unknown>>(
    baseUrl: string,
    path: string,
    opts?: {
        method?: string;
        body?: unknown;
        rawBody?: BodyInit;
        headers?: Record<string, string>;
        token?: string;
    },
) {
    const headers: Record<string, string> = {
        ...(opts?.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(opts?.body !== undefined && opts.rawBody === undefined
            ? { "content-type": "application/json" }
            : {}),
        ...opts?.headers,
    };
    const method = opts?.method ?? (opts?.body !== undefined || opts?.rawBody ? "POST" : "GET");
    const res = await fetch(`${baseUrl}${path}`, {
        method,
        ...(Object.keys(headers).length ? { headers } : {}),
        ...(opts?.rawBody !== undefined
            ? { body: opts.rawBody }
            : opts?.body !== undefined
              ? { body: JSON.stringify(opts.body) }
              : {}),
    });
    const text = await res.text();
    let json = undefined as unknown as T;
    try {
        json = JSON.parse(text) as T;
    } catch {
        /* non-JSON response */
    }
    return { status: res.status, res, text, json };
}

export const rawHttpGet = (url: string, headers: Record<string, string> = {}) =>
    new Promise<{
        status: number;
        headers: Record<string, string | string[] | undefined>;
        body: Buffer;
    }>((resolve, reject) => {
        const req = httpRequest(url, { method: "GET", headers }, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
                resolve({
                    status: res.statusCode ?? 0,
                    headers: res.headers,
                    body: Buffer.concat(chunks),
                }),
            );
        });
        req.on("error", reject);
        req.end();
    });

export const mkMcpReq = (
    token: string,
    body: unknown,
    opts?: { sid?: string; signal?: AbortSignal; rawBody?: BodyInit },
) =>
    new Request("http://127.0.0.1/mcp/bridge", {
        method: "POST",
        headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
            ...(opts?.sid ? { "mcp-session-id": opts.sid } : {}),
        },
        body: opts?.rawBody ?? JSON.stringify(body),
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(opts?.rawBody && typeof opts.rawBody !== "string" ? { duplex: "half" } : {}),
    } as RequestInit);

export type ThreadFixtureSpec = {
    readonly projectId?: string;
    readonly driver?: string;
    readonly mode?: ExecutionMode;
    readonly sid?: string;
    readonly title?: string;
    readonly approvalProfile?: Extract<
        HarnessCommand,
        { type: "thread.create" }
    >["approvalProfile"];
    readonly worktree?: boolean;
    readonly send?: string;
    readonly patch?: Partial<ThreadRecord>;
    readonly settle?: boolean;
};

export async function mkThreadFixtures<K extends string>(
    h: Awaited<ReturnType<typeof createDaemonHarness>>,
    defaultProjectId: string,
    specs: Readonly<Record<K, ThreadFixtureSpec>>,
): Promise<Record<K, { threadId: string; sid: string; path: string }>> {
    const out = {} as Record<K, { threadId: string; sid: string; path: string }>;
    for (const [key, s] of Object.entries(specs) as Array<[K, ThreadFixtureSpec]>) {
        const pid = s.projectId ?? defaultProjectId;
        const { projectId: _, driver, mode, send, patch, settle, ...createOpts } = s;
        const th = await h.mkT(pid, driver ?? "native-default", mode, createOpts);
        if (send) await h.sendWait(th.threadId, send);
        if (patch) {
            const cur = h.store.getThread(th.threadId)!;
            h.store.appendEvent(
                {
                    type: "thread.updated",
                    thread: { ...cur, ...patch, updatedAt: new Date().toISOString() },
                },
                { projectId: pid, sid: th.sid, threadId: th.threadId },
            );
        }
        if (settle) await h.run({ type: "thread.settle", threadId: th.threadId });
        out[key] = th;
    }
    return out;
}
