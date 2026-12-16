import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import type {
    ExtensionCapabilities,
    ExtensionContext,
    ExtensionJsonValue,
    ExtensionPoint,
    ExtensionPointDeclaration,
} from "@portable-devshell/extension";
import { modelCommands, nativeCommands } from "@portable-devshell/extension/cli";
import { objects as codeObjects, type CodeObjectBinding } from "@portable-devshell/extension/code";
import { routes, streams } from "@portable-devshell/extension/control";
import type {
    ExtensionDatabaseConnection,
    ExtensionSqlRow,
    ExtensionSqlValue,
} from "@portable-devshell/extension/database";
import type { ExtensionWorkerProcess } from "@portable-devshell/extension/worker";
import {
    FrameEncoding,
    WireDecoder,
    WireKind,
    decodeFrame,
    decodeMessage,
    encodeFrame,
    encodeMessage,
} from "../src/Wire.js";
import { ComputerRuntime } from "../src/Computer.js";
import { ComputerStore } from "../src/Store.js";
import { ComputerSession } from "../src/Session.js";
import {
    activate,
    contextEnvironmentRetired,
    deactivate,
    instanceGenerationRetired,
} from "../src/index.js";

function createSqliteConnection(): ExtensionDatabaseConnection {
    const db = new DatabaseSync(":memory:");
    const connection: ExtensionDatabaseConnection = {
        async exec(sql: string): Promise<void> {
            db.exec(sql);
        },
        async get<T extends ExtensionSqlRow>(
            sql: string,
            parameters: readonly ExtensionSqlValue[] = [],
        ): Promise<T | undefined> {
            return db.prepare(sql).get(...(parameters as SQLInputValue[])) as T | undefined;
        },
        async all<T extends ExtensionSqlRow>(
            sql: string,
            parameters: readonly ExtensionSqlValue[] = [],
        ): Promise<T[]> {
            return db.prepare(sql).all(...(parameters as SQLInputValue[])) as T[];
        },
        async run(sql: string, parameters: readonly ExtensionSqlValue[] = []): Promise<number> {
            return Number(db.prepare(sql).run(...(parameters as SQLInputValue[])).changes);
        },
        async transaction<T>(
            operation: (conn: ExtensionDatabaseConnection) => Promise<T>,
        ): Promise<T> {
            db.exec("BEGIN");
            try {
                const value = await operation(connection);
                db.exec("COMMIT");
                return value;
            } catch (error) {
                db.exec("ROLLBACK");
                throw error;
            }
        },
        async close(): Promise<void> {
            db.close();
        },
    };
    return connection;
}

class FakeHelperProcess implements ExtensionWorkerProcess {
    readonly #incoming: (Uint8Array | undefined)[] = [];
    readonly #waiters: ((chunk: Uint8Array | undefined) => void)[] = [];
    readonly #decoder = new WireDecoder();
    readonly received: Array<{ id?: number; op?: string; args?: ExtensionJsonValue }> = [];
    closed = false;

    constructor(
        private readonly handler: (
            req: { id?: number; op?: string; args?: ExtensionJsonValue },
            push: (packet: Uint8Array) => void,
        ) => void,
    ) {}

    push(packet: Uint8Array): void {
        const waiter = this.#waiters.shift();
        if (waiter !== undefined) waiter(packet);
        else this.#incoming.push(packet);
    }

    async write(chunk: Uint8Array): Promise<void> {
        for (const rec of this.#decoder.push(chunk)) {
            if (rec.kind === WireKind.message) {
                const req = decodeMessage(rec) as {
                    id?: number;
                    op?: string;
                    args?: ExtensionJsonValue;
                };
                this.received.push(req);
                this.handler(req, (packet) => this.push(packet));
            }
        }
    }

    async read(): Promise<Uint8Array | undefined> {
        if (this.#incoming.length > 0) return this.#incoming.shift();
        if (this.closed) return undefined;
        return await new Promise<Uint8Array | undefined>((resolve) => {
            this.#waiters.push(resolve);
        });
    }

    async finish(): Promise<void> {
        await this.close();
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        while (this.#waiters.length > 0) {
            this.#waiters.shift()?.(undefined);
        }
    }
}

function createMockContext(dir: string, capabilities: ExtensionCapabilities) {
    const bindings = new Map<string, unknown>();
    const context: ExtensionContext = {
        capabilities,
        config: {
            get: () => undefined,
            onDidChange: () => ({ dispose() {} }),
            set: async () => undefined,
        } as never,
        extensionId: "computer",
        logger: {
            debug() {},
            error() {},
            info() {},
            warn() {},
        },
        paths: {
            codeDirectory: dir,
            dataDirectory: dir,
            runtimeDirectory: dir,
            stateDirectory: dir,
        },
        register<D extends ExtensionPointDeclaration, B>(
            point: ExtensionPoint<D, B>,
            id: string,
            binding: B,
        ) {
            bindings.set(`${point.id}:${id}`, binding);
            return { dispose() {} };
        },
        subscriptions: [],
    } as unknown as ExtensionContext;

    return {
        context,
        getBinding<T>(point: ExtensionPoint<ExtensionPointDeclaration, unknown>, id: string): T {
            const value = bindings.get(`${point.id}:${id}`);
            assert.ok(value !== undefined, `missing binding ${point.id}:${id}`);
            return value as T;
        },
    };
}

const tempDirs: string[] = [];
afterEach(async () => {
    await deactivate();
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        await rm(dir, { force: true, recursive: true }).catch(() => undefined);
    }
});

describe("Wire framing", () => {
    it("round-trips messages and DPI-scaled frames split across arbitrary chunks", () => {
        const msg = encodeMessage({ id: 1, op: "observe" });
        const frame = encodeFrame(1920, 1080, new Uint8Array([0xff, 0xd8, 0xff]), {
            encoding: FrameEncoding.jpeg,
            scale: 1.5,
        });
        const combined = new Uint8Array(msg.length + frame.length);
        combined.set(msg, 0);
        combined.set(frame, msg.length);

        const decoder = new WireDecoder();
        const records = [
            ...decoder.push(combined.subarray(0, 3)),
            ...decoder.push(combined.subarray(3, msg.length + 7)),
            ...decoder.push(combined.subarray(msg.length + 7)),
        ];
        assert.equal(records.length, 2);
        assert.deepEqual(decodeMessage(records[0]!), { id: 1, op: "observe" });
        const decoded = decodeFrame(records[1]!.data);
        assert.equal(decoded.width, 1920);
        assert.equal(decoded.height, 1080);
        assert.equal(decoded.scale, 1.5);
        assert.equal(decoded.encoding, FrameEncoding.jpeg);
        assert.deepEqual([...decoded.payload], [0xff, 0xd8, 0xff]);
    });
});

describe("ComputerStore", () => {
    it("persists runtime, control mode, and prunes actions beyond retention cap", async () => {
        const store = new ComputerStore(createSqliteConnection(), {
            maxActionsPerInstance: 3,
        });
        await store.initialize();
        await store.setRuntime({
            executable: "bin/devshell-computer-helper",
            generation: "g1",
            instance: "niri-box",
        });
        assert.equal((await store.runtime("niri-box"))?.generation, "g1");
        assert.equal(await store.controlMode("niri-box"), "shared");
        await store.setControlMode("niri-box", "human");
        assert.equal(await store.controlMode("niri-box"), "human");

        for (let i = 1; i <= 5; i++) {
            await store.recordAction({
                action: `act-${i}`,
                actor: "model",
                instance: "niri-box",
                ok: true,
                revision: i,
            });
        }
        const actions = await store.actions("niri-box", 10);
        assert.equal(actions.length, 3);
        assert.deepEqual(
            actions.map((a) => a.action),
            ["act-5", "act-4", "act-3"],
        );
    });
});

describe("ComputerSession takeover, revision, and on-demand screencast", () => {
    it("blocks writes and takeover while a cancelled dispatched write is unconfirmed", async () => {
        let writeId: number | undefined;
        let notifyDispatched!: () => void;
        const dispatched = new Promise<void>(resolve => { notifyDispatched = resolve; });
        const helper = new FakeHelperProcess((req, push) => {
            if (req.op === "click") {
                writeId = req.id;
                notifyDispatched();
                return;
            }
            push(encodeMessage({ id: req.id, result: null }));
        });
        const session = new ComputerSession(helper, () => {});
        try {
            const local = new AbortController();
            const unsent = session.request("never-sent", null, { write: true, signal: local.signal });
            local.abort(new Error("cancelled locally"));
            await assert.rejects(unsent, /cancelled locally/);

            const controller = new AbortController();
            const pending = session.request("click", null, { write: true, signal: controller.signal });
            await dispatched;
            controller.abort();
            await assert.rejects(pending, /outcome is unconfirmed/);
            assert.equal(helper.received.some(req => req.op === "never-sent"), false);
            assert.throws(() => session.assertWritesSettled(), { code: "computer.write_unconfirmed" });
            assert.throws(() => session.assertWriteAllowed({ actor: "model" }), { code: "computer.write_unconfirmed" });
            const revision = session.revision;

            helper.push(encodeMessage({ id: writeId, result: null }));
            await session.request("status");
            session.assertWritesSettled();
            session.assertWriteAllowed({ actor: "model" });
            assert.ok(session.revision > revision);
        } finally {
            await session.close();
        }
    });

    it("enforces human takeover, expectedRevision, and toggles cast only while viewers are attached", async () => {
        const helper = new FakeHelperProcess((req, push) => {
            if (req.op === "cast") {
                push(encodeMessage({ id: req.id, result: req.args ?? null }));
                const args = req.args as { enabled?: boolean } | undefined;
                if (args?.enabled) {
                    push(encodeFrame(1280, 720, new Uint8Array([1, 2, 3]), { scale: 1 }));
                }
                return;
            }
            push(encodeMessage({ id: req.id, result: { ok: true } }));
        });
        const session = new ComputerSession(helper, () => {});
        try {
            assert.equal(session.revision, 1);
            session.setControlMode("human");
            assert.equal(session.revision, 2);

            assert.throws(
                () => session.assertWriteAllowed({ actor: "model" }),
                (err: unknown) =>
                    err instanceof Error &&
                    (err as { code?: string }).code === "computer.human_takeover",
            );

            session.setControlMode("shared");
            assert.equal(session.revision, 3);
            assert.throws(
                () => session.assertWriteAllowed({ actor: "model", expectedRevision: 2 }),
                (err: unknown) =>
                    err instanceof Error &&
                    (err as { code?: string }).code === "computer.stale_observation",
            );
            session.assertWriteAllowed({ actor: "model", expectedRevision: 3 });

            // On-demand screencast starts on viewer attach and stops on abort
            const ac = new AbortController();
            const frames: Uint8Array[] = [];
            for await (const frame of session.frames(ac.signal)) {
                frames.push(frame);
                ac.abort();
            }
            assert.equal(frames.length, 1);
            assert.deepEqual(
                helper.received.filter((r) => r.op === "cast").map((r) => r.args),
                [{ enabled: true }, { enabled: false }],
            );
        } finally {
            await session.close();
        }
    });

    it("sends castAck flow-control credits when helper negotiates acked cast", async () => {
        const helper = new FakeHelperProcess((req, push) => {
            if (req.op === "castAck") return;
            if (req.op === "cast") {
                const args = req.args as { enabled?: boolean } | undefined;
                push(
                    encodeMessage({
                        id: req.id,
                        result: args?.enabled ? { acked: true, enabled: true } : { enabled: false },
                    }),
                );
                if (args?.enabled) {
                    push(encodeFrame(1280, 830, new Uint8Array([1, 2, 3]), { scale: 0.667 }));
                }
                return;
            }
            push(encodeMessage({ id: req.id, result: { ok: true } }));
        });
        const session = new ComputerSession(helper, () => {});
        try {
            const ac = new AbortController();
            for await (const _frame of session.frames(ac.signal)) {
                ac.abort();
            }
            assert.equal(
                helper.received.filter((r) => r.op === "castAck").length,
                1,
            );
        } finally {
            await session.close();
        }
    });

    it("sends cast(false) and resets castActive when single viewer aborts right after cast(true) resolves", async () => {
        let resolveCastId!: (id: number) => void;
        const castStart = new Promise<number>((resolve) => { resolveCastId = resolve; });
        let resolveCastStop!: () => void;
        const castStop = new Promise<void>((resolve) => { resolveCastStop = resolve; });
        const castCalls: unknown[] = [];
        let failNextCastStart = false;
        const helper = new FakeHelperProcess((req, push) => {
            if (req.op === "cast") {
                castCalls.push(req.args);
                const enabled = (req.args as { enabled?: boolean } | undefined)?.enabled === true;
                if (enabled) {
                    if (failNextCastStart) {
                        push(encodeMessage({ id: req.id, error: "cast start failed" }));
                    } else {
                        resolveCastId(req.id!);
                    }
                } else {
                    push(encodeMessage({ id: req.id, result: { enabled: false } }));
                    resolveCastStop();
                }
                return;
            }
            push(encodeMessage({ id: req.id, result: null }));
        });
        const session = new ComputerSession(helper, () => {});
        try {
            const ac = new AbortController();
            const pending = session.frames(ac.signal).next();
            const castId = await castStart;

            helper.push(encodeMessage({ id: castId, result: { enabled: true } }));
            await Promise.resolve();
            await Promise.resolve();
            ac.abort();

            assert.equal((await pending).done, true);
            await castStop;
            assert.deepEqual(castCalls, [{ enabled: true }, { enabled: false }]);

            failNextCastStart = true;
            await assert.rejects(session.frames(new AbortController().signal).next(), /cast start failed/);
            assert.deepEqual(castCalls, [{ enabled: true }, { enabled: false }, { enabled: true }]);
        } finally {
            await session.close();
        }
    });

    it("sends cast(false) and resets castActive on two-viewer exit-order race", async () => {
        const castCalls: unknown[] = [];
        let failNextCastStart = false;
        const helper = new FakeHelperProcess((req, push) => {
            if (req.op === "cast") {
                castCalls.push(req.args);
                const enabled = (req.args as { enabled?: boolean } | undefined)?.enabled === true;
                if (enabled) {
                    if (failNextCastStart) {
                        push(encodeMessage({ id: req.id, error: "cast start failed" }));
                    } else {
                        push(encodeMessage({ id: req.id, result: { enabled: true } }));
                        push(encodeFrame(640, 480, new Uint8Array([1, 2, 3]), { scale: 1 }));
                    }
                } else {
                    push(encodeMessage({ id: req.id, result: { enabled: false } }));
                }
                return;
            }
            push(encodeMessage({ id: req.id, result: null }));
        });
        const session = new ComputerSession(helper, () => {});
        try {
            const ac1 = new AbortController();
            const v1 = session.frames(ac1.signal);
            assert.equal((await v1.next()).done, false);

            const ac2 = new AbortController();
            const v2 = session.frames(ac2.signal);
            const v2Next = v2.next();
            const v1Done = v1.return(undefined);
            ac2.abort();

            await v1Done;
            assert.equal((await v2Next).done, true);
            assert.deepEqual(castCalls, [{ enabled: true }, { enabled: false }]);

            failNextCastStart = true;
            await assert.rejects(session.frames(new AbortController().signal).next(), /cast start failed/);
            assert.deepEqual(castCalls, [{ enabled: true }, { enabled: false }, { enabled: true }]);
        } finally {
            await session.close();
        }
    });
});

describe("Computer extension code.objects and CLI run JS sandbox", () => {
    it("supports devshell.computer handles, takeover, and devshell computer run QuickJS scripts", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-computer-ext-"));
        tempDirs.push(dir);
        const db = createSqliteConnection();
        const store = new ComputerStore(db);
        await store.initialize();
        await store.setRuntime({
            executable: "bin/devshell-computer-helper",
            generation: "g1",
            instance: "niri-box",
        });

        const helper = new FakeHelperProcess((req, push) => {
            if (req.op === "windows") {
                push(
                    encodeMessage({
                        id: req.id,
                        result: [{ appId: "code", focused: true, id: "w_1", title: "VS Code" }],
                    }),
                );
                return;
            }
            if (req.op === "observe") {
                push(
                    encodeMessage({
                        id: req.id,
                        result: {
                            nodes: [{ name: "Run", ref: "e12", role: "push-button" }],
                            window: (req.args as Record<string, unknown>)?.windowId ?? "w_1",
                        },
                    }),
                );
                return;
            }
            if (req.op === "act") {
                push(
                    encodeMessage({
                        id: req.id,
                        result: {
                            ok: true,
                            received: req.args ?? null,
                        },
                    }),
                );
                return;
            }
            push(encodeMessage({ id: req.id, result: { ok: true } }));
        });

        const { context, getBinding } = createMockContext(dir, {
            database: { async open() { return db; } },
            workerProcesses: {
                async start() {
                    return helper;
                },
            },
        });
        await activate(context);

        const binding = getBinding<CodeObjectBinding>(codeObjects, "computer");
        const modelCli = getBinding<
            (argv: readonly string[], ctx: Record<string, unknown>) => Promise<{ kind: string; value?: unknown }>
        >(modelCommands, "computer");
        const nativeCli = getBinding<
            (argv: readonly string[], ctx: Record<string, unknown>) => Promise<{ kind: string; value?: unknown }>
        >(nativeCommands, "computer");
        const signal = new AbortController().signal;

        // 1. Code Mode injected object + scoped window handle
        const codeCtx = {
            audience: "model" as const,
            instance: "niri-box",
            localOwner: false,
            parentCallId: "call-1",
            requestId: "req-1",
            signal,
        };
        for (const target of ["", { windowId: 42 }, { windowId: " " }, { display: null }, { window: "w_1" }] as ExtensionJsonValue[]) {
            assert.throws(() => binding.openHandle!(target, codeCtx), TypeError);
        }
        const handleId = await binding.openHandle?.({ windowId: "w_1" }, codeCtx);
        assert.ok(typeof handleId === "string");
        const snap = (await binding.invokeHandle?.(handleId, "observe", {}, codeCtx)) as {
            nodes: Array<{ ref: string }>;
            revision: number;
            window: string;
        };
        assert.equal(snap.window, "w_1");
        assert.equal(snap.revision, 1);

        const acted = (await binding.invokeHandle?.(
            handleId,
            "act",
            { action: "click", expectedRevision: snap.revision, ref: "e12" },
            codeCtx,
        )) as { ok: boolean; revision: number; received: { windowId: string; ref: string } };
        assert.equal(acted.ok, true);
        assert.equal(acted.revision, 2);
        assert.equal(acted.received.windowId, "w_1");
        await binding.closeHandle?.(handleId);

        // 2. Non-Code-Mode CLI JS runner (`devshell computer run`)
        const ran = await modelCli(
            [
                "run",
                `
                const wins = await computer.windows();
                const w = computer(wins[0].id);
                const s = await w.observe();
                console.log("saw", s.nodes.length);
                const res = await w.act({ ref: s.nodes[0].ref, action: "click", expectedRevision: s.revision });
                return { title: wins[0].title, revision: res.revision };
                `,
            ],
            { instance: "niri-box", requestId: "req-run", signal },
        );
        assert.equal(ran.kind, "json");
        assert.deepEqual(ran.value, {
            logs: ["saw 1"],
            value: { revision: 3, title: "VS Code" },
        });

        // 3. Human takeover blocks model writes, while model CLI cannot call takeover itself
        await assert.rejects(
            modelCli(["takeover"], { instance: "niri-box", requestId: "req-bad", signal }),
            /require the user/u,
        );
        await nativeCli(["--instance", "niri-box", "takeover"], {
            localOwner: true,
            requestId: "req-owner",
            signal,
        });
        await assert.rejects(
            Promise.resolve(
                binding.invoke("act", { action: "click", ref: "e12" }, codeCtx),
            ),
            (err: unknown) =>
                err instanceof Error &&
                (err as { code?: string }).code === "computer.human_takeover",
        );

        // Clipboard write is also guarded by human takeover.
        await assert.rejects(
            Promise.resolve(
                binding.invoke("clipboard", { op: "set", text: "blocked" }, codeCtx),
            ),
            (err: unknown) =>
                err instanceof Error &&
                (err as { code?: string }).code === "computer.human_takeover",
        );

        // Release back to shared and verify concurrent writes with same expectedRevision serialize cleanly.
        await nativeCli(["--instance", "niri-box", "release"], {
            localOwner: true,
            requestId: "req-release",
            signal,
        });
        const currentStatus = (await binding.invoke("status", {}, codeCtx)) as { revision: number };
        const results = await Promise.allSettled([
            binding.invoke(
                "act",
                { action: "click", expectedRevision: currentStatus.revision, ref: "e12" },
                codeCtx,
            ),
            binding.invoke(
                "act",
                { action: "click", expectedRevision: currentStatus.revision, ref: "e12" },
                codeCtx,
            ),
        ]);
        assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
        const rejected = results.find((r) => r.status === "rejected");
        assert.ok(rejected && rejected.status === "rejected");
        assert.equal((rejected.reason as { code?: string }).code, "computer.stale_observation");

        // Agent Focus mode rejects viewer input via control route.
        const routeHandler = getBinding<
            (req: { payload: Record<string, unknown> }, inv: { peer: string; signal: AbortSignal }) => Promise<unknown>
        >(routes, "computer-request");
        assert.ok(routeHandler);
        await nativeCli(["--instance", "niri-box", "mode", "agent"], {
            localOwner: true,
            requestId: "req-agent-mode",
            signal,
        });
        await assert.rejects(
            routeHandler(
                { payload: { instance: "niri-box", op: "type", text: "viewer paste" } },
                { peer: "web", signal },
            ),
            { code: "computer.agent_focus" },
        );
        assert.equal(helper.received.some((request) => request.op === "type"), false);
        await assert.rejects(
            routeHandler(
                {
                    payload: {
                        args: { button: "left", type: "down", x: 10, y: 10 },
                        instance: "niri-box",
                        op: "input",
                    },
                },
                { peer: "web", signal },
            ),
            (err: unknown) =>
                err instanceof Error &&
                (err as { code?: string }).code === "computer.agent_focus",
        );
    });

    it("uses trusted core [network] STUN config for WebRTC and tracks WebRTC viewers in status", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-computer-webrtc-"));
        tempDirs.push(dir);
        const db = createSqliteConnection();
        const store = new ComputerStore(db);
        await store.initialize();
        await store.setRuntime({
            executable: "bin/devshell-computer-helper",
            generation: "g1",
            instance: "niri-box",
        });

        let capturedOfferArgs: Record<string, unknown> | undefined;
        const helper = new FakeHelperProcess((req, push) => {
            if (req.op === "webrtcOffer") {
                capturedOfferArgs = req.args as Record<string, unknown>;
                push(
                    encodeMessage({
                        id: req.id,
                        result: { sdp: "v=0\r\n", viewerId: capturedOfferArgs?.viewerId },
                    }),
                );
                return;
            }
            push(encodeMessage({ id: req.id, result: { closed: true } }));
        });

        const coreValues: Record<string, ExtensionJsonValue> = {
            "network.advertisePorts": ["10.10.20.100:17890"],
            "network.stunServers": ["stun:stun.example.internal:3478"],
        };
        const { context, getBinding } = createMockContext(dir, {
            configCore: {
                async get(path: string) {
                    return coreValues[path];
                },
                onChange() {
                    return () => {};
                },
                async update() {},
            },
            database: { async open() { return db; } },
            workerProcesses: {
                async start() {
                    return helper;
                },
            },
        });
        await activate(context);

        const routeHandler = getBinding<
            (req: { payload: Record<string, unknown> }, inv: { peer: string; signal: AbortSignal }) => Promise<unknown>
        >(routes, "computer-request");
        assert.ok(routeHandler);
        const signal = new AbortController().signal;

        const cfg = (await routeHandler({ payload: { op: "webrtcConfig" } }, { peer: "web", signal })) as {
            stunServers: string[];
        };
        assert.deepEqual(cfg.stunServers, ["stun:stun.example.internal:3478"]);

        // Client-supplied untrusted stunServers/advertiseIps must be ignored.
        await routeHandler(
            {
                payload: {
                    advertiseIps: ["169.254.169.254"],
                    instance: "niri-box",
                    op: "webrtcOffer",
                    sdp: "v=0\r\n",
                    stunServers: ["stun:evil.invalid:9999"],
                    viewerId: "viewer-abc",
                },
            },
            { peer: "web", signal },
        );
        assert.deepEqual(capturedOfferArgs?.stunServers, ["stun:stun.example.internal:3478"]);
        assert.equal(capturedOfferArgs?.advertiseIps, undefined);

        const statusWithWebRtc = (await routeHandler(
            { payload: { instance: "niri-box", op: "status" } },
            { peer: "web", signal },
        )) as { viewers: number };
        assert.equal(statusWithWebRtc.viewers, 1);

        await routeHandler(
            { payload: { instance: "niri-box", op: "webrtcClose", viewerId: "viewer-abc" } },
            { peer: "web", signal },
        );
        const statusAfterClose = (await routeHandler(
            { payload: { instance: "niri-box", op: "status" } },
            { peer: "web", signal },
        )) as { viewers: number };
        assert.equal(statusAfterClose.viewers, 0);

        // GNU-style --instance after subcommand AND omitting --instance via defaultInstance both work
        const nativeCli = getBinding<
            (argv: readonly string[], ctx: Record<string, unknown>) => Promise<{ kind: string; value?: unknown }>
        >(nativeCommands, "computer");
        const doctorTrailing = await nativeCli(["doctor", "--instance", "niri-box"], {
            localOwner: true,
            requestId: "req-doc-1",
            signal,
        });
        assert.equal(doctorTrailing.kind, "json");
        const doctorDefault = await nativeCli(["doctor"], {
            defaultInstance: "niri-box",
            localOwner: true,
            requestId: "req-doc-2",
            signal,
        });
        assert.equal(doctorDefault.kind, "json");
        const runtimeFiltered = await nativeCli(["--instance", "niri-box", "runtime", "list"], {
            localOwner: true,
            requestId: "req-rt-1",
            signal,
        });
        assert.equal(runtimeFiltered.kind, "json");
        assert.equal(Array.isArray(runtimeFiltered.value) && runtimeFiltered.value.length, 1);
    });

    it("sends webrtcClose and skips registering viewer when webrtcOffer aborts right after reply resolves", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-computer-webrtc-abort-"));
        tempDirs.push(dir);
        const db = createSqliteConnection();
        const store = new ComputerStore(db);
        await store.initialize();
        await store.setRuntime({
            executable: "bin/devshell-computer-helper",
            generation: "g1",
            instance: "niri-box",
        });

        let resolveOfferId!: (id: number) => void;
        const offerReceived = new Promise<number>((resolve) => { resolveOfferId = resolve; });
        let resolveCloseSent!: () => void;
        const closeSent = new Promise<void>((resolve) => { resolveCloseSent = resolve; });
        const helper = new FakeHelperProcess((req, push) => {
            if (req.op === "webrtcOffer") {
                resolveOfferId(req.id!);
                return;
            }
            if (req.op === "webrtcClose") {
                push(encodeMessage({ id: req.id, result: { closed: true } }));
                resolveCloseSent();
                return;
            }
            push(encodeMessage({ id: req.id, result: { ok: true } }));
        });

        const { context } = createMockContext(dir, {
            database: { async open() { return db; } },
            workerProcesses: { async start() { return helper; } },
        });
        const comp = new ComputerRuntime(context, store);
        try {
            const ac = new AbortController();
            const pending = comp.webrtcOffer(
                "niri-box",
                { sdp: "v=0\r\n", viewerId: "v-late" },
                ac.signal,
            );
            const offerId = await offerReceived;

            // Resolve webrtcOffer RPC, then abort in the microtask window before addWebRtcViewer runs.
            helper.push(encodeMessage({ id: offerId, result: { sdp: "v=0\r\n", sessionId: 7, viewerId: "v-late" } }));
            await Promise.resolve();
            ac.abort(new Error("late offer abort"));

            await assert.rejects(pending, /late offer abort/);
            await closeSent;
            assert.deepEqual(
                helper.received.filter((r) => r.op === "webrtcClose").map((r) => r.args),
                [{ viewerId: "v-late" }],
            );
            assert.equal(((await comp.status("niri-box")) as { viewers: number }).viewers, 0);
        } finally {
            await comp.retire();
            await db.close();
        }
    });

    it("scopes contextEnvironmentRetired to (instance, ctxId) while instanceGenerationRetired closes the instance", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-computer-retire-"));
        tempDirs.push(dir);
        const db = createSqliteConnection();
        const store = new ComputerStore(db);
        await store.initialize();
        for (const instance of ["box-a", "box-b"]) {
            await store.setRuntime({ executable: "bin/devshell-computer-helper", generation: "g1", instance });
        }
        const helpers = new Map<string, FakeHelperProcess>();
        const slowStarted = new Map<string, () => void>();
        const slowPromises = new Map<string, Promise<void>>();
        const slowReleasers = new Map<string, () => void>();
        const slowGates = new Map<string, Promise<void>>();
        for (const tag of ["ctx1", "ctx2"]) {
            slowPromises.set(tag, new Promise<void>((r) => { slowStarted.set(tag, r); }));
            slowGates.set(tag, new Promise<void>((r) => { slowReleasers.set(tag, r); }));
        }
        const { context, getBinding } = createMockContext(dir, {
            database: { open: async () => db },
            workerProcesses: {
                start: async (req) => {
                    const h = new FakeHelperProcess((m, push) => {
                        if (m.op === "observe") {
                            const tag = String((m.args as Record<string, unknown> | undefined)?.windowId ?? "");
                            if (slowStarted.has(tag)) {
                                slowStarted.get(tag)!();
                                void slowGates.get(tag)!.then(() =>
                                    push(encodeMessage({ id: m.id, result: { nodes: [], window: tag } })),
                                );
                                return;
                            }
                        }
                        push(
                            encodeMessage({
                                id: m.id,
                                result: m.op === "webrtcOffer" ? { sdp: "v=0\r\n" } : { ok: true },
                            }),
                        );
                    });
                    helpers.set(req.instance, h);
                    return h;
                },
            },
        });
        await activate(context);
        const route = getBinding<
            (
                req: { payload: Record<string, unknown> },
                inv: { peer: string; signal: AbortSignal; subject?: { id: string; kind: string } },
            ) => Promise<unknown>
        >(routes, "computer-request");
        const stream = getBinding<
            (
                s: { write(b: Uint8Array): Promise<void> },
                req: { payload: Record<string, unknown> },
                inv: { peer: string; signal: AbortSignal; subject?: { id: string; kind: string } },
            ) => Promise<void>
        >(streams, "computer-frames");
        const binding = getBinding<CodeObjectBinding>(codeObjects, "computer");
        const signal = new AbortController().signal;

        // Owner WebUI attaches WebRTC viewer and frame stream on box-a.
        await route({ payload: { instance: "box-a", op: "webrtcOffer", sdp: "v=0\r\n", viewerId: "v-owner" } }, { peer: "web", signal });
        const ownerStream = stream({ async write() {} }, { payload: { instance: "box-a" } }, { peer: "web", signal });

        // ctx-1 attaches context-bound WebRTC viewer, frame stream, handle, and in-flight observe on box-a, plus sole session on box-b.
        await route(
            { payload: { instance: "box-a", op: "webrtcOffer", sdp: "v=0\r\n", viewerId: "v-ctx1" } },
            { peer: "web", signal, subject: { id: "ctx-1", kind: "context" } },
        );
        const ctx1Stream = stream(
            { async write() {} },
            { payload: { instance: "box-a" } },
            { peer: "web", signal, subject: { id: "ctx-1", kind: "context" } },
        );
        const ctx1Handle = await binding.openHandle!("ctx1", {
            audience: "model", ctxId: "ctx-1", instance: "box-a", localOwner: false, parentCallId: "c1", requestId: "r1", signal,
        });
        const ctx2Handle = await binding.openHandle!("ctx2", {
            audience: "model", ctxId: "ctx-2", instance: "box-a", localOwner: false, parentCallId: "c2", requestId: "r2", signal,
        });
        await binding.invoke("doctor", {}, {
            audience: "model", ctxId: "ctx-1", instance: "box-b", localOwner: false, parentCallId: "cb", requestId: "rb", signal,
        });

        const ctx1Observe = binding.invokeHandle!(ctx1Handle, "observe", {}, {
            audience: "model", ctxId: "ctx-1", instance: "box-a", localOwner: false, parentCallId: "c3", requestId: "r3", signal,
        });
        const ctx2Observe = binding.invokeHandle!(ctx2Handle, "observe", {}, {
            audience: "model", ctxId: "ctx-2", instance: "box-a", localOwner: false, parentCallId: "c4", requestId: "r4", signal,
        });
        await Promise.all([slowPromises.get("ctx1")!, slowPromises.get("ctx2")!]);

        // Retire (box-a, ctx-1): aborts ctx-1 ops/stream/handle and closes v-ctx1, while preserving Owner WebUI, ctx-2, and box-b.
        await contextEnvironmentRetired({ ctxId: "ctx-1", instance: "box-a", reason: "expired" });
        await ctx1Stream;
        await assert.rejects(Promise.resolve(ctx1Observe), /Context ctx-1 was expired\./u);
        await assert.rejects(
            Promise.resolve(binding.invokeHandle!(ctx1Handle, "observe", {}, {
                audience: "model", ctxId: "ctx-1", instance: "box-a", localOwner: false, parentCallId: "c5", requestId: "r5", signal,
            })),
            /is not open\./u,
        );
        assert.equal(helpers.get("box-a")?.closed, false);
        assert.equal(helpers.get("box-b")?.closed, false);
        assert.deepEqual(
            helpers.get("box-a")?.received.filter((r) => r.op === "webrtcClose").map((r) => r.args),
            [{ viewerId: "v-ctx1" }],
        );
        // Owner WebRTC viewer + Owner frame stream remain attached (viewers === 2).
        assert.equal(((await route({ payload: { instance: "box-a", op: "status" } }, { peer: "web", signal })) as { viewers: number }).viewers, 2);

        // ctx-2 on box-a completes normally.
        slowReleasers.get("ctx2")!();
        assert.deepEqual(await ctx2Observe, { nodes: [], revision: 1, window: "ctx2" });

        // Retiring (box-b, ctx-1) closes box-b because ctx-1 was its sole holder.
        await contextEnvironmentRetired({ ctxId: "ctx-1", instance: "box-b", reason: "disabled" });
        assert.equal(helpers.get("box-b")?.closed, true);
        assert.equal(helpers.get("box-a")?.closed, false);

        // Full instanceGenerationRetired retires Owner WebUI session, WebRTC viewer, and frame stream on box-a.
        await instanceGenerationRetired({ instance: "box-a" });
        await ownerStream;
        assert.equal(helpers.get("box-a")?.closed, true);
        assert.equal(((await route({ payload: { instance: "box-a", op: "status" } }, { peer: "web", signal })) as { viewers: number }).viewers, 0);
    });
});
