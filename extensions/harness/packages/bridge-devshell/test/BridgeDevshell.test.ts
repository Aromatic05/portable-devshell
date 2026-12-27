import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { JsonValue } from "@portable-devshell/harness-contracts";
import {
    CONTROL_PROTOCOL_VERSION,
    ChannelBase,
    Endpoint,
    Rpc,
    Stream,
} from "@portable-devshell/shared";
import * as Bridge from "../src/index.js";
import type {
    BridgeToolCallRequest as CallReq,
    BridgeToolDefinition as ToolDef,
    ControlBridgeSession,
    ControlClientLike,
    ControlInstanceInfo,
} from "../src/index.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const rej: typeof assert.rejects = assert.rejects;
const ok: typeof assert.ok = assert.ok;
const { InstanceAccessDeniedError: Denied, ToolUnavailableError: Unavail } = Bridge;
const NON_LOCAL = ["ds_task_input", "ds_task_inspect", "ds_task_manage", "ds_code_eval"];
const REMOTE_TOOLS =
    "bash_run,file_read,file_edit,file_glob,file_grep,task_input,task_inspect,task_manage".split(
        ",",
    );
const ALL_STD = [...REMOTE_TOOLS.slice(0, 5).map((n) => `ds_${n}`), ...NON_LOCAL];

const names = (ts: readonly ToolDef[]) => ts.map((t) => t.name);
const props = (t?: ToolDef) =>
    (t?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
const reqOf = (toolName: string, input: JsonValue, instance?: string): CallReq => ({
    toolName,
    input,
    ...(instance ? { instance } : {}),
});
const bash = (command: string, instance?: string) => reqOf("ds_bash_run", { command }, instance);
const edit = (changes: string, instance?: string) => reqOf("ds_file_edit", { changes }, instance);
const codeEval = (instance?: string) => reqOf("ds_code_eval", { source: "1 + 1" }, instance);
const mkTool = (
    ds: string,
    supportsRemote = false,
    properties: Record<string, JsonValue> = {},
    name = Bridge.toBridgeToolName(ds),
): ToolDef => ({
    name,
    devshellName: ds,
    description: `Mock ${ds}`,
    inputSchema: { type: "object", properties },
    supportsRemote,
});
const stdTools = (remote: boolean) => {
    const p = { command: { type: "string" }, instance: { type: "string" } };
    return [...REMOTE_TOOLS.map((n) => mkTool(n, remote, p)), mkTool("code_eval")];
};
const proj = (
    tools: readonly ToolDef[],
    opts: Partial<Parameters<typeof Bridge.projectBridgeTools>[1]> = {},
) =>
    Bridge.projectBridgeTools(tools, {
        executionMode: "local-hybrid",
        excludeLocalBuiltins: true,
        remoteManagement: true,
        primaryInstance: "local",
        ...opts,
    });

class FakeSession implements ControlBridgeSession {
    readonly tools: readonly ToolDef[];
    readonly calls: CallReq[] = [];
    closed = false;
    constructor(
        readonly remoteManagement = true,
        extra: readonly ToolDef[] = [],
        readonly instance = "local",
        public workspace = "/repo",
    ) {
        this.tools = [...stdTools(remoteManagement), ...extra];
    }
    async callTool(req: CallReq) {
        this.calls.push(req);
        const inst = req.instance ?? this.instance;
        return {
            text: `ok:${req.toolName}@${inst}`,
            structured: { toolName: req.toolName, instance: inst },
        };
    }
    async rebindWorkspace(w: string) {
        return (this.workspace = w);
    }
    async close() {
        this.closed = true;
    }
}

class FakeClient implements ControlClientLike {
    readonly instances: readonly ControlInstanceInfo[] = [
        { name: "local", ready: true, kind: "local", remoteAllowed: true },
        { name: "gpu-box", ready: true, kind: "ssh", remoteAllowed: false },
        { name: "prod-secret", ready: true, kind: "ssh", remoteAllowed: false },
    ];
    constructor(public connected = true) {}
    isConnected = () => this.connected;
    async listInstances() {
        if (!this.connected) throw new Bridge.ControlOfflineError();
        return this.instances;
    }
    async openWorkspaceSession(o: Bridge.OpenWorkspaceSessionOptions) {
        if (!this.connected) throw new Bridge.ControlOfflineError();
        return new FakeSession(o.remoteManagement ?? true, [], o.instance ?? "local", o.workspace);
    }
    async close() {
        this.connected = false;
    }
}

class MemChannel extends ChannelBase {
    #peer?: MemChannel;
    link = (p: MemChannel) => (this.#peer = p);
    async write(data: Uint8Array) {
        if (this.closed) throw new Error("Channel closed");
        const copy = Uint8Array.from(data);
        queueMicrotask(() => this.#peer?.emitData(copy));
    }
    close(error?: Error) {
        if (this.closed) return;
        this.finish(error);
        this.#peer?.finish(error);
    }
}

function mkSurface(
    opts: Partial<ConstructorParameters<typeof Bridge.BridgeToolSurface>[0]> & {
        remoteManagement?: boolean;
        extraTools?: readonly ToolDef[];
    } = {},
) {
    const client = (opts.client as FakeClient | undefined) ?? new FakeClient();
    const session =
        (opts.session as FakeSession | undefined) ??
        new FakeSession(opts.remoteManagement ?? true, opts.extraTools);
    const surface = new Bridge.BridgeToolSurface({
        ...opts,
        client,
        session,
        executionMode: opts.executionMode ?? "devshell-strict",
    });
    return { client, session, surface };
}

type InstSpec = [name: string, provider: string, home: string, ready?: () => boolean];

function fakeServer(
    opts: {
        instances?: InstSpec[];
        remotePolicy?: "allow" | "deny";
        onHello?: () => Promise<void>;
        onInvoke?: (p: string, m: string, i?: Record<string, unknown>) => Promise<unknown>;
        onOpen?: (w: string) => Promise<void>;
        onClose?: () => Promise<void>;
        instanceProp?: boolean;
    } = {},
) {
    const endpoint = new Endpoint({ host: "@control" });
    const res: Array<{ close: () => void }> = [];
    const track = <T extends { close: () => void }>(r: T): T => (res.push(r), r);
    const insts: InstSpec[] = opts.instances ?? [["local", "local", "/home/dev"]];
    const policy = opts.remotePolicy ?? "allow";
    track(new Rpc(endpoint.bind("server"))).handle(
        "hello",
        async () => (
            await opts.onHello?.(),
            { protocolVersion: CONTROL_PROTOCOL_VERSION, serverVersion: "0.1.0" }
        ),
    );
    track(new Rpc(endpoint.bind("object"))).handle("invoke", async (raw) => {
        const r = raw as { path?: string; method?: string; input?: Record<string, unknown> };
        const custom = await opts.onInvoke?.(r.path ?? "", r.method ?? "", r.input);
        if (custom !== undefined) return custom;
        if (r.path === "/instances" && r.method === "list") {
            return insts.map(([name, provider, homeDirectory, ready]) => ({
                name,
                provider,
                homeDirectory,
                snapshot: { ready: ready ? ready() : true },
            }));
        }
        if (r.path === "/config" && r.method === "get") {
            const list = insts.map(([name, provider]) => ({
                name,
                provider,
                security: { remote: policy },
            }));
            return { instances: list };
        }
        return {};
    });

    const localToolPort = endpoint.bind("tool", "local");
    const toolRpc = track(new Rpc(localToolPort));
    toolRpc.handle("openSession", async (raw) => {
        const workspace = (raw as { workspace: string }).workspace;
        await opts.onOpen?.(workspace);
        const properties: Record<string, unknown> = { command: { type: "string" } };
        if (opts.instanceProp) properties.instance = { type: "string" };
        const bashTool = {
            name: "bash_run",
            description: "Run bash",
            inputSchema: { type: "object", properties },
        };
        return { workspace, tools: [bashTool] };
    });
    toolRpc.handle("closeSession", async () => (await opts.onClose?.(), {}));

    const pair = (onClose?: () => void) => {
        const [client, server] = [new MemChannel(), new MemChannel()];
        client.link(server);
        server.link(client);
        if (onClose) client.onClose(onClose);
        void endpoint.accept(server);
        return { client, server };
    };
    const connector = (
        extra: Partial<ConstructorParameters<typeof Bridge.ControlIpcConnector>[0]> = {},
    ) =>
        new Bridge.ControlIpcConnector({
            sessionCloseTimeoutMs: 50,
            connectChannel: async () => pair().client,
            ...extra,
        });
    const dispose = () => {
        for (const r of res.reverse()) r.close();
        endpoint.close();
    };
    return { endpoint, localToolPort, track, pair, connector, dispose };
}

describe("ToolProjection name mapping", () => {
    it("maps standard, synthetic, and custom DevShell tool names and builtin checks", () => {
        for (const n of [...REMOTE_TOOLS, "code_eval", "environ_info", "environ_remote"]) {
            const ds = `ds_${n}`;
            eq(Bridge.toBridgeToolName(n), ds);
            eq(Bridge.toBridgeToolName(`devshell_${n}`), ds);
            eq(Bridge.toBridgeToolName(ds), ds);
            eq(Bridge.toDevshellToolName(ds), n);
            eq(Bridge.toDevshellToolName(n), n);
        }
        const mapChecks: ReadonlyArray<[string, string, string | undefined]> = [
            ["instance_list", Bridge.BRIDGE_INSTANCE_LIST_TOOL_NAME, undefined],
            ["ds_instance_list", Bridge.BRIDGE_INSTANCE_LIST_TOOL_NAME, undefined],
            ["browser_open", "ds_browser_open", undefined],
            ["ds_browser_open", "ds_browser_open", "browser_open"],
            ["", "ds_", undefined],
            ["unknown_tool", "ds_unknown_tool", undefined],
        ];
        for (const [raw, br, ds] of mapChecks) {
            if (raw && raw !== "unknown_tool") eq(Bridge.toBridgeToolName(raw), br);
            eq(Bridge.toDevshellToolName(raw), ds);
        }
        for (const [n, isB] of [
            ["bash_run", true],
            ["ds_file_edit", true],
            ["ds_code_eval", false],
            ["ds_task_manage", false],
        ] as const) {
            eq(Bridge.isLocalBuiltinBridgeTool(n), isB);
        }
    });
});

describe("ToolProjection ExecutionMode filtering", () => {
    it("projects tools across devshell-strict, local-hybrid, and remote modes", () => {
        const strict = proj(stdTools(false), {
            executionMode: "devshell-strict",
            remoteManagement: false,
        });
        deq(names(strict), ALL_STD);
        const sBash = strict.find((t) => t.name === "ds_bash_run");
        deq(
            [
                sBash?.supportsRemote,
                "instance" in (props(sBash) ?? {}),
                "command" in (props(sBash) ?? {}),
            ],
            [false, false, true],
        );

        const withList = proj(stdTools(false), {
            executionMode: "devshell-strict",
            remoteManagement: false,
            includeInstanceList: true,
        });
        ok(names(withList).includes("ds_instance_list"));

        const custom = proj([...stdTools(false), mkTool("browser_navigate")], {
            remoteManagement: false,
        });
        deq(names(custom), [...NON_LOCAL, "ds_browser_navigate"]);
        deq(names(proj(stdTools(true), { allowedInstances: ["local"] })), NON_LOCAL);

        const raw = stdTools(true);
        const remote = proj(raw, { allowedInstances: ["local", "gpu-box"] });
        const rNames = names(remote);
        for (const req of "ds_bash_run,ds_file_read,ds_code_eval,ds_task_manage,ds_instance_list".split(
            ",",
        )) {
            ok(rNames.includes(req));
        }
        const rBash = remote.find((t) => t.name === "ds_bash_run");
        eq(rBash?.supportsRemote, true);
        const instProp = props(rBash)?.instance as { type?: string; description?: string };
        eq(instProp.type, "string");
        eq(instProp.description, Bridge.INSTANCE_PROPERTY_DESCRIPTION);
        eq((props(raw[0])?.instance as { description?: string }).description, undefined);
    });

    it("rejects calls to filtered-out tools in local-hybrid mode without invoking session", async () => {
        const { session, surface } = mkSurface({
            executionMode: "local-hybrid",
            excludeLocalBuiltins: true,
            remoteManagement: false,
        });
        await rej(
            () => surface.callTool(bash("pwd")),
            (e: unknown) => e instanceof Unavail && e.code === "bridge.toolUnavailable",
        );
        eq(session.calls.length, 0);
    });
});

describe("allowedInstances ACL enforcement", () => {
    it("allows calls targeting permitted primary and remote instances", async () => {
        const { session, surface } = mkSurface({ allowedInstances: ["local", "gpu-box"] });
        const readGpu: CallReq = {
            toolName: "ds_file_read",
            input: { path: "README.md", instance: "gpu-box" },
        };
        for (const [req, exp] of [
            [bash("echo hi"), "ok:ds_bash_run@local"],
            [bash("nvidia-smi", "gpu-box"), "ok:ds_bash_run@gpu-box"],
            [readGpu, "ok:ds_file_read@gpu-box"],
        ] as const) {
            eq((await surface.callTool(req)).text, exp);
        }
        eq(session.calls.length, 3);
    });

    it("rejects unauthorized remote instances without leaking allowed list or existence", async () => {
        const { client, session, surface } = mkSurface({ allowedInstances: ["local", "gpu-box"] });
        const noLeak = (e: unknown): boolean => {
            ok(e instanceof Denied);
            eq(e.code, "bridge.instanceAccessDenied");
            for (const s of ["gpu-box", "prod-secret", "does-not-exist", "local"]) {
                eq(e.message.includes(s), false);
            }
            return true;
        };

        eq(names(surface.tools).includes("ds_code_eval"), true);
        const multiHunk =
            "*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** End Patch\n" +
            "instance: prod-secret\n*** Begin Patch\n*** End Patch";
        const denied: CallReq[] = [
            bash("cat /etc/passwd", "prod-secret"),
            reqOf("ds_file_read", { path: "/etc/hosts", instance: "prod-secret" }),
            bash("uname -a", "does-not-exist"),
            reqOf("ds_bash_run", { command: "uname -a", instance: "prod-secret" }, "gpu-box"),
            codeEval("gpu-box"),
            edit("instance: prod-secret\n*** Begin Patch\n*** End Patch"),
            edit(multiHunk),
        ];
        for (const req of denied) await rej(() => surface.callTool(req), noLeak);

        const { surface: noCode } = mkSurface({
            client,
            session,
            allowedInstances: ["local", "gpu-box"],
            codeMode: false,
        });
        eq(names(noCode.tools).includes("ds_code_eval"), false);
        await rej(() => noCode.callTool(codeEval()), Unavail);

        const { surface: envSurf } = mkSurface({
            client,
            allowedInstances: ["local", "gpu-box"],
            extraTools: [
                mkTool("environ_info"),
                mkTool("environ_remote", true, {
                    command: { type: "string" },
                    handle: { type: "string" },
                }),
            ],
        });
        eq(names(envSurf.tools).includes("ds_environ_info"), false);
        eq(names(envSurf.tools).includes("ds_environ_remote"), false);
        const attach = reqOf("ds_environ_remote", {
            command: "attach",
            handle: "gpu-box",
            workspace: "/app",
        });
        await rej(() => envSurf.callTool(attach), Unavail);
        await rej(() => envSurf.callTool(reqOf("ds_environ_info", {})), Unavail);

        const { session: localSes, surface: localSurf } = mkSurface({
            client,
            remoteManagement: false,
            allowedInstances: ["local"],
        });
        eq(names(localSurf.tools).includes("ds_code_eval"), true);
        await rej(() => localSurf.callTool(codeEval("gpu-box")), noLeak);
        eq(session.calls.length, 0);
        eq(localSes.calls.length, 0);
    });

    it("filters ds_instance_list and validates extractRequestedInstance / assertInstanceAllowed", async () => {
        const { client, surface } = mkSurface({
            executionMode: "local-hybrid",
            allowedInstances: ["local", "gpu-box"],
        });
        const listRes = await surface.callTool({ toolName: "ds_instance_list", input: {} });
        ok(listRes.text.includes("local") && listRes.text.includes("gpu-box"));
        eq(listRes.text.includes("prod-secret"), false);
        deq(
            Bridge.filterAllowedInstances(client.instances, ["gpu-box"]).map((i) => i.name),
            ["gpu-box"],
        );

        type Req = Parameters<typeof Bridge.extractRequestedInstance>[0];
        const multiOk =
            "*** Begin Patch\n*** Update File: a.ts\n@@\n+instance: prod-secret\n*** End Patch\n" +
            "instance: gpu-box\n*** Begin Patch\n*** End Patch";
        const multiBad =
            "instance: gpu-box\n*** Begin Patch\n*** End Patch\n" +
            "instance: prod-secret\n*** Begin Patch\n*** End Patch";
        const valid: Array<[Req, string | undefined]> = [
            [{ input: { command: "ls" } }, undefined],
            [{ input: { command: "ls", instance: " gpu-box " } }, "gpu-box"],
            [edit("instance: gpu-box\n*** Begin Patch\n*** End Patch"), "gpu-box"],
            [edit(multiOk), "gpu-box"],
            [
                { toolName: "ds_environ_remote", input: { command: "attach", handle: "gpu-box" } },
                "gpu-box",
            ],
        ];
        for (const [req, exp] of valid) eq(Bridge.extractRequestedInstance(req), exp);

        const invalid: Req[] = [
            { input: {}, instance: "   " },
            { input: { instance: 123 } },
            edit("instance:   \n*** Begin Patch"),
            edit("instance: prod-secret\n*** Begin Patch", "gpu-box"),
            edit(multiBad),
        ];
        for (const req of invalid)
            assert.throws(() => Bridge.extractRequestedInstance(req), Denied);
        assert.throws(
            () =>
                Bridge.assertInstanceAllowed("prod-secret", {
                    allowedInstances: ["local"],
                    primaryInstance: "local",
                }),
            Denied,
        );
    });
});

describe("Graceful offline Control IPC behavior", () => {
    it("fails gracefully when Control IPC socket or fake client is offline", async () => {
        const connector = new Bridge.ControlIpcConnector({
            controlUrl: "",
            socketPath: join(tmpdir(), `devshell-missing-${randomUUID()}.sock`),
            environment: {},
        });
        eq(connector.isConnected(), false);
        eq(await connector.probe(), false);
        const isOff = (e: unknown) =>
            e instanceof Bridge.ControlOfflineError && Bridge.isControlOfflineError(e);
        await rej(
            () => connector.listInstances(),
            (e: unknown) => isOff(e) && /offline|unreachable/iu.test((e as Error).message),
        );
        await rej(() => connector.openWorkspaceSession({ workspace: "/tmp" }), isOff);
        await connector.close();
        eq(connector.isConnected(), false);

        const client = new FakeClient(false);
        eq(client.isConnected(), false);
        await rej(() => client.listInstances(), Bridge.isControlOfflineError);
        await rej(
            () => client.openWorkspaceSession({ workspace: "/repo" }),
            Bridge.isControlOfflineError,
        );
    });

    it("bounds session.close() on stalled closeSession RPC and force-closes endpoint", async () => {
        let closeCalls = 0;
        const srv = fakeServer({
            remotePolicy: "deny",
            onClose: () => ((closeCalls += 1), new Promise<void>(() => undefined)),
        });
        let closed = false;
        const connector = srv.connector({
            sessionCloseTimeoutMs: 60,
            connectChannel: async () => srv.pair(() => (closed = true)).client,
        });
        try {
            const ses = await connector.openWorkspaceSession({
                instance: "local",
                workspace: "/repo",
            });
            eq(connector.isConnected(), true);
            const t0 = Date.now();
            await ses.close();
            deq([closeCalls, closed, connector.isConnected()], [1, true, false]);
            ok(Date.now() - t0 < 1_000);
        } finally {
            await connector.close();
            srv.dispose();
        }
    });

    it("rate-limits reprobeIfDisconnected and recovers when Control restarts", async () => {
        const srv = fakeServer();
        let now = 10_000;
        let online = false;
        let attempts = 0;
        let lastServer: MemChannel | undefined;
        const connector = srv.connector({
            reprobeIntervalMs: 5_000,
            now: () => now,
            connectChannel: async () => {
                attempts += 1;
                if (!online) throw Object.assign(new Error("Control offline"), { code: "ENOENT" });
                const p = srv.pair();
                lastServer = p.server;
                return p.client;
            },
        });
        try {
            eq(await connector.reprobeIfDisconnected(), false);
            eq(attempts, 1);
            now += 2_000;
            eq(await connector.reprobeIfDisconnected(), false);
            eq(attempts, 1);
            online = true;
            now += 3_500;
            eq(await connector.reprobeIfDisconnected(), true);
            eq(attempts, 2);
            eq(connector.isConnected(), true);
            eq(await connector.reprobeIfDisconnected(), true);
            eq(attempts, 2);
            lastServer?.close();
            await new Promise((r) => setTimeout(r, 20));
            eq(connector.isConnected(), false);
            eq(await connector.reprobeIfDisconnected(), true);
            eq(attempts, 3);
            eq(connector.isConnected(), true);
        } finally {
            await connector.close();
            srv.dispose();
        }
    });

    it("auto-starts unready remote, isolates AbortSignal, closes mid-open leaks, resyncs dirty rebind, and flags string errors", async () => {
        let delayHello = false;
        let releaseHello: (() => void) | undefined;
        let gpuReady = false;
        let gpuStarts = 0;
        const opens: string[] = [];
        let failRollback = false;
        let failEnsure = false;
        let pauseOpen = false;
        let resumeOpen: (() => void) | undefined;

        const srv = fakeServer({
            instances: [
                ["local", "local", "/home/dev"],
                ["gpu-box", "ssh", "/home/gpu", () => gpuReady],
            ],
            onHello: async () => {
                if (delayHello) await new Promise<void>((r) => (releaseHello = r));
            },
            onInvoke: async (path, method) => {
                if (path === "/contexts" && method === "ensureAutoSession") {
                    if (failEnsure) {
                        failEnsure = false;
                        throw new Error("context ensure failed");
                    }
                    return { ctxId: "ctx-1" };
                }
                if (path === "/contexts" && method === "resolve") {
                    return { environments: [{ instance: "gpu-box", workspace: "/home/gpu/work" }] };
                }
                return undefined;
            },
            onOpen: async (ws) => {
                opens.push(ws);
                if (pauseOpen) {
                    pauseOpen = false;
                    await new Promise<void>((r) => (resumeOpen = r));
                }
                if (failRollback && ws === "/repo") {
                    failRollback = false;
                    throw new Error("rollback failed");
                }
            },
        });

        const gpuPort = srv.endpoint.bind("process", "gpu-box");
        const snap = (seq: number, ready: boolean) => ({
            name: "gpu-box",
            lastSeq: seq,
            ready,
            connectionState: ready ? "connected" : "disconnected",
            daemonState: ready ? "running" : "stopped",
            status: ready ? "ready" : "stopped",
        });
        srv.track(new Rpc(gpuPort)).handle("snapshot", async () => ({
            instance: "gpu-box",
            snapshot: snap(1, gpuReady),
        }));
        srv.track(new Stream(gpuPort)).onOpen(async (s, name) => {
            if (name !== "start") return;
            gpuStarts += 1;
            gpuReady = true;
            await s.close(snap(2, true));
        });
        srv.track(new Stream(srv.localToolPort)).onOpen(async (s, name) => {
            if (name === "callStream") await s.close({ error: "string error message" });
        });
        srv.track(new Stream(srv.endpoint.bind("tool", "gpu-box"))).onOpen(async (s, name) => {
            if (name !== "callStream") return;
            eq(gpuReady, true);
            await s.close({ exitCode: 0, stdout: "gpu-ok" });
        });

        const channels: MemChannel[] = [];
        const mk = () =>
            srv.connector({
                reprobeIntervalMs: 5_000,
                connectChannel: async () => {
                    const { client } = srv.pair();
                    channels.push(client);
                    return client;
                },
            });

        const connector = mk();
        try {
            // 1. Aborting Caller 1 does NOT poison shared reprobe Caller 2
            delayHello = true;
            const c1 = new AbortController();
            const p1 = connector.reprobeIfDisconnected(c1.signal);
            const p2 = connector.reprobeIfDisconnected();
            await new Promise((r) => setTimeout(r, 10));
            c1.abort(new Error("caller1 aborted"));
            await rej(() => p1, /caller1 aborted/u);
            delayHello = false;
            releaseHello?.();
            eq(await p2, true);

            // 2. Unready remote auto-starts + string `error` sets isError: true
            const ses = await connector.openWorkspaceSession({
                instance: "local",
                workspace: "/repo",
            });
            const rRes = await ses.callTool(bash("nvidia-smi", "gpu-box"));
            eq(gpuStarts, 1);
            assert.match(rRes.text, /gpu-ok/u);
            eq((await ses.callTool(bash("fail"))).isError, true);

            // 3. rebindWorkspace rollback failure marks dirty -> next callTool resyncs
            failEnsure = true;
            failRollback = true;
            await rej(() => ses.rebindWorkspace("/other"), /context ensure failed/u);
            const before = opens.length;
            await ses.callTool(bash("pwd"));
            eq(opens.length, before + 1);
            eq(opens.at(-1), "/repo");
            await ses.close();
        } finally {
            await connector.close();
        }

        // 4. Closing connector mid-openWorkspaceSession closes endpoint (zero socket leak)
        const closing = mk();
        pauseOpen = true;
        const idx = channels.length;
        const openP = closing.openWorkspaceSession({ instance: "local", workspace: "/repo" });
        for (let i = 0; i < 30 && !resumeOpen; i += 1) await new Promise((r) => setTimeout(r, 5));
        const closeP = closing.close();
        resumeOpen?.();
        await rej(() => openP, /closed/u);
        await closeP;
        eq(channels[idx]?.closed, true);
        srv.dispose();
    });
});

describe("Wave 2A tool projection, hidden internal tools, and attachedEnvironments", () => {
    it("exports core/hidden tool sets, hard-hides environ_*, and handles devshell-disabled", () => {
        deq([...Bridge.DEVSHELL_CORE_DIRECT_TOOLS].sort(), ALL_STD.slice(0, 5).sort());
        deq([...Bridge.HIDDEN_INTERNAL_BRIDGE_TOOLS].sort(), [
            "ds_environ_info",
            "ds_environ_remote",
        ]);
        const raw = [
            ...stdTools(true),
            mkTool("environ_info", false, {}, "environ_info"),
            mkTool("environ_remote", true, {}, "ds_environ_remote"),
            mkTool("environ_info", false, {}, "devshell_environ_info"),
        ];
        for (const executionMode of ["devshell-strict", "local-hybrid"] as const) {
            const ns = names(proj(raw, { executionMode, allowedInstances: ["local", "gpu-box"] }));
            eq(ns.includes("ds_environ_info") || ns.includes("ds_environ_remote"), false);
        }
        const disabled = proj(stdTools(true), {
            executionMode: "devshell-disabled",
            includeInstanceList: true,
            attachedEnvironments: [{ instance: "gpu-box", workspace: "/data" }],
        });
        deq(disabled, []);

        const tools = stdTools(true);
        const assertLocal = (p: readonly ToolDef[]) => {
            deq(names(p), NON_LOCAL);
            for (const t of p) {
                eq(t.supportsRemote, false);
                eq("instance" in (props(t) ?? {}), false);
            }
        };
        const localEnv = [{ instance: "local", workspace: "/r" }];
        assertLocal(proj(tools, { attachedEnvironments: [] }));
        assertLocal(proj(tools, { attachedEnvironments: localEnv }));
        assertLocal(
            Bridge.projectBridgeTools(tools, {
                executionMode: "local-hybrid",
                excludeLocalBuiltins: true,
                remoteManagement: true,
                attachedEnvironments: localEnv,
            }),
        );
        const overridden = proj(tools, {
            attachedEnvironments: [],
            allowedInstances: ["local", "gpu-box"],
        });
        ok(overridden.some((t) => t.name === "ds_bash_run" && t.supportsRemote));
        ok(names(overridden).includes("ds_instance_list"));
    });

    it("enforces strict primary + attached ACL in BridgeToolSurface and resolveEffectiveAllowedInstances", async () => {
        deq(Bridge.resolveEffectiveAllowedInstances(undefined, [], "local"), ["local"]);
        deq(
            Bridge.resolveEffectiveAllowedInstances(
                undefined,
                [{ instance: "gpu-box", workspace: "/data" }],
                "local",
            ),
            ["local", "gpu-box"],
        );
        const { surface } = mkSurface({
            executionMode: "local-hybrid",
            excludeLocalBuiltins: true,
            attachedEnvironments: [{ instance: "gpu-box", workspace: "/data/train" }],
        });
        ok(surface.tools.some((t) => t.name === "ds_bash_run" && t.supportsRemote));
        ok(names(surface.tools).includes("ds_instance_list"));
        eq((await surface.callTool(bash("nvidia-smi", "gpu-box"))).text, "ok:ds_bash_run@gpu-box");
        await rej(() => surface.callTool(bash("id", "prod-secret")), Denied);
        const list = await surface.callTool({ toolName: "ds_instance_list", input: {} });
        ok(list.text.includes("local") && list.text.includes("gpu-box"));
        eq(list.text.includes("prod-secret"), false);
    });

    it("routes attachedEnvironments preset workspaces via attach, falls back to resolve, and enforces ACL", async () => {
        const attaches: Array<{ path: string; input?: Record<string, unknown> }> = [];
        const resolves: Array<Record<string, unknown>> = [];
        const seen: Record<string, string[]> = { "gpu-box": [], "cpu-box": [] };
        const srv = fakeServer({
            instanceProp: true,
            instances: [
                ["local", "local", "/home/dev"],
                ["gpu-box", "ssh", "/home/gpu"],
                ["cpu-box", "ssh", "/home/cpu"],
                ["prod-secret", "ssh", "/home/prod"],
            ],
            onInvoke: async (path, m, input) => {
                if (path === "/contexts" && m === "ensureAutoSession") {
                    return { ctxId: "ctx-preset-1" };
                }
                if (path === "/contexts/ctx-preset-1" && m === "attach") {
                    attaches.push({ path, ...(input ? { input } : {}) });
                    const ws = typeof input?.workspace === "string" ? input.workspace : "/home/gpu";
                    return { instance: input?.instance, workspace: ws, workspaceBound: true };
                }
                if (path === "/contexts" && m === "resolve") {
                    if (input) resolves.push(input);
                    return { environments: [{ instance: "cpu-box", workspace: "/home/cpu" }] };
                }
                return undefined;
            },
        });
        for (const [inst, tag] of [
            ["gpu-box", "gpu"],
            ["cpu-box", "cpu"],
        ] as const) {
            srv.track(new Stream(srv.endpoint.bind("tool", inst))).onOpen(async (s, name, p) => {
                if (name !== "callStream") return;
                const ws = (p as { workspace?: string }).workspace;
                if (typeof ws === "string") seen[inst]?.push(ws);
                await s.close({ exitCode: 0, stdout: `${tag}@${ws}` });
            });
        }
        const connector = srv.connector();
        const open = (attachedEnvironments: Array<{ instance: string; workspace?: string }>) =>
            connector.openWorkspaceSession({
                instance: "local",
                workspace: "/repo",
                attachedEnvironments,
            });
        try {
            const single = await open([]);
            const sBash = single.tools.find((t) => t.name === "ds_bash_run");
            deq(
                [
                    single.remoteManagement,
                    sBash?.supportsRemote,
                    "instance" in (props(sBash) ?? {}),
                ],
                [false, false, false],
            );
            await rej(() => single.callTool(bash("id", "gpu-box")), Denied);
            await single.close();

            const multi = await open([
                { instance: "gpu-box", workspace: "  /data/train  " },
                { instance: "cpu-box" },
            ]);
            eq(multi.remoteManagement, true);
            assert.match((await multi.callTool(bash("pwd", "gpu-box"))).text, /gpu@\/data\/train/u);
            deq(seen["gpu-box"], ["/data/train"]);
            deq(attaches, [
                {
                    path: "/contexts/ctx-preset-1",
                    input: { instance: "gpu-box", workspace: "/data/train" },
                },
            ]);
            assert.match((await multi.callTool(bash("pwd", "cpu-box"))).text, /cpu@\/home\/cpu/u);
            deq(
                [seen["cpu-box"], resolves.length, resolves[0]?.instance],
                [["/home/cpu"], 1, "cpu-box"],
            );
            await rej(() => multi.callTool(bash("id", "prod-secret")), Denied);
            await multi.close();
        } finally {
            await connector.close();
            srv.dispose();
        }
    });
});
