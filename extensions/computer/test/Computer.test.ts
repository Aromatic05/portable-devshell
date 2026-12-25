import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
import {
    objects as capabilityObjects,
    projectCapabilityObjectToCli,
} from "@portable-devshell/extension/capability";
import type { CodeObjectBinding } from "@portable-devshell/extension/code";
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
    computerCapability,
    contextEnvironmentRetired,
    deactivate,
    instanceGenerationRetired,
} from "../src/index.js";

type HelperReq = { id?: number; op?: string; args?: ExtensionJsonValue };

function createSqliteConnection(): ExtensionDatabaseConnection {
    const db = new DatabaseSync(":memory:");
    const conn: ExtensionDatabaseConnection = {
        exec: async (sql) => {
            db.exec(sql);
        },
        get: async <T extends ExtensionSqlRow>(sql: string, p: readonly ExtensionSqlValue[] = []) =>
            db.prepare(sql).get(...(p as SQLInputValue[])) as T | undefined,
        all: async <T extends ExtensionSqlRow>(sql: string, p: readonly ExtensionSqlValue[] = []) =>
            db.prepare(sql).all(...(p as SQLInputValue[])) as T[],
        run: async (sql, p = []) => Number(db.prepare(sql).run(...(p as SQLInputValue[])).changes),
        transaction: async (op) => {
            db.exec("BEGIN");
            try {
                const v = await op(conn);
                db.exec("COMMIT");
                return v;
            } catch (e) {
                db.exec("ROLLBACK");
                throw e;
            }
        },
        close: async () => {
            db.close();
        },
    };
    return conn;
}

class FakeHelperProcess implements ExtensionWorkerProcess {
    readonly #incoming: (Uint8Array | undefined)[] = [];
    readonly #waiters: ((chunk: Uint8Array | undefined) => void)[] = [];
    readonly #decoder = new WireDecoder();
    readonly received: HelperReq[] = [];
    closed = false;

    constructor(
        private readonly handler: (req: HelperReq, push: (packet: Uint8Array) => void) => void,
    ) {}

    push(packet: Uint8Array): void {
        const waiter = this.#waiters.shift();
        if (waiter !== undefined) waiter(packet);
        else this.#incoming.push(packet);
    }

    async write(chunk: Uint8Array): Promise<void> {
        for (const rec of this.#decoder.push(chunk)) {
            if (rec.kind === WireKind.message) {
                const req = decodeMessage(rec) as HelperReq;
                this.received.push(req);
                this.handler(req, (packet) => this.push(packet));
            }
        }
    }

    async read(): Promise<Uint8Array | undefined> {
        if (this.#incoming.length > 0) return this.#incoming.shift();
        if (this.closed) return undefined;
        return new Promise((resolve) => this.#waiters.push(resolve));
    }

    async finish(): Promise<void> {
        await this.close();
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        while (this.#waiters.length > 0) this.#waiters.shift()?.(undefined);
    }
}

function createMockContext(dir: string, capabilities: ExtensionCapabilities) {
    const bindings = new Map<string, unknown>();
    const context = {
        capabilities,
        config: {
            get: () => undefined,
            onDidChange: () => ({ dispose() {} }),
            set: async () => undefined,
        } as never,
        extensionId: "computer",
        logger: { debug() {}, error() {}, info() {}, warn() {} },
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
    while (tempDirs.length > 0)
        await rm(tempDirs.pop()!, { force: true, recursive: true }).catch(() => undefined);
});

async function setupComputerEnv(opts: {
    activateExt?: boolean;
    capabilities?: Partial<ExtensionCapabilities>;
    instances?: string[];
    startWorker: NonNullable<ExtensionCapabilities["workerProcesses"]>["start"];
}) {
    const dir = await mkdtemp(join(tmpdir(), "devshell-computer-"));
    tempDirs.push(dir);
    const db = createSqliteConnection();
    const store = new ComputerStore(db);
    await store.initialize();
    for (const instance of opts.instances ?? ["niri-box"]) {
        await store.setRuntime({
            executable: "bin/devshell-computer-helper",
            generation: "g1",
            instance,
        });
    }
    const mock = createMockContext(dir, {
        database: { open: async () => db },
        workerProcesses: { start: opts.startWorker },
        ...opts.capabilities,
    });
    if (opts.activateExt !== false) await activate(mock.context);
    return { ...mock, db, dir, store };
}

const codeCtx = (signal: AbortSignal, overrides: Record<string, unknown> = {}) => ({
    audience: "model" as const,
    instance: "niri-box",
    localOwner: false,
    parentCallId: "call-1",
    requestId: "req-1",
    signal,
    ...overrides,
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
        assert.deepEqual(
            {
                encoding: decoded.encoding,
                height: decoded.height,
                payload: [...decoded.payload],
                scale: decoded.scale,
                width: decoded.width,
            },
            {
                encoding: FrameEncoding.jpeg,
                height: 1080,
                payload: [0xff, 0xd8, 0xff],
                scale: 1.5,
                width: 1920,
            },
        );
    });
});

describe("ComputerStore", () => {
    it("persists runtime, control mode, and prunes actions beyond retention cap", async () => {
        const store = new ComputerStore(createSqliteConnection(), { maxActionsPerInstance: 3 });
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

        for (let i = 1; i <= 5; i++)
            await store.recordAction({
                action: `act-${i}`,
                actor: "model",
                instance: "niri-box",
                ok: true,
                revision: i,
            });
        assert.deepEqual(
            (await store.actions("niri-box", 10)).map((a) => a.action),
            ["act-5", "act-4", "act-3"],
        );
    });
});

describe("ComputerSession takeover, revision, and on-demand screencast", () => {
    it("blocks writes and takeover while a cancelled dispatched write is unconfirmed", async () => {
        let writeId: number | undefined;
        let notifyDispatched!: () => void;
        const dispatched = new Promise<void>((r) => {
            notifyDispatched = r;
        });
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
            const unsent = session.request("never-sent", null, {
                signal: local.signal,
                write: true,
            });
            local.abort(new Error("cancelled locally"));
            await assert.rejects(unsent, /cancelled locally/);

            const controller = new AbortController();
            const pending = session.request("click", null, {
                signal: controller.signal,
                write: true,
            });
            await dispatched;
            controller.abort();
            await assert.rejects(pending, /outcome is unconfirmed/);
            assert.equal(
                helper.received.some((req) => req.op === "never-sent"),
                false,
            );
            assert.throws(() => session.assertWritesSettled(), {
                code: "computer.write_unconfirmed",
            });
            assert.throws(() => session.assertWriteAllowed({ actor: "model" }), {
                code: "computer.write_unconfirmed",
            });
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
                if ((req.args as { enabled?: boolean } | undefined)?.enabled)
                    push(encodeFrame(1280, 720, new Uint8Array([1, 2, 3]), { scale: 1 }));
                return;
            }
            push(encodeMessage({ id: req.id, result: { ok: true } }));
        });
        const session = new ComputerSession(helper, () => {});
        try {
            assert.equal(session.revision, 1);
            session.setControlMode("human");
            assert.equal(session.revision, 2);
            assert.throws(() => session.assertWriteAllowed({ actor: "model" }), {
                code: "computer.human_takeover",
            });

            session.setControlMode("shared");
            assert.equal(session.revision, 3);
            assert.throws(
                () => session.assertWriteAllowed({ actor: "model", expectedRevision: 2 }),
                { code: "computer.stale_observation" },
            );
            session.assertWriteAllowed({ actor: "model", expectedRevision: 3 });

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
                const enabled = (req.args as { enabled?: boolean } | undefined)?.enabled;
                push(
                    encodeMessage({
                        id: req.id,
                        result: enabled ? { acked: true, enabled: true } : { enabled: false },
                    }),
                );
                if (enabled)
                    push(encodeFrame(1280, 830, new Uint8Array([1, 2, 3]), { scale: 0.667 }));
                return;
            }
            push(encodeMessage({ id: req.id, result: { ok: true } }));
        });
        const session = new ComputerSession(helper, () => {});
        try {
            const ac = new AbortController();
            for await (const _frame of session.frames(ac.signal)) ac.abort();
            assert.equal(helper.received.filter((r) => r.op === "castAck").length, 1);
        } finally {
            await session.close();
        }
    });

    function makeCastRaceHelper(
        onCastEnable: (id: number, push: (p: Uint8Array) => void) => void,
        onCastDisable?: () => void,
    ) {
        const castCalls: unknown[] = [];
        let failNextCastStart = false;
        const helper = new FakeHelperProcess((req, push) => {
            if (req.op === "cast") {
                castCalls.push(req.args);
                if ((req.args as { enabled?: boolean } | undefined)?.enabled === true) {
                    if (failNextCastStart)
                        push(encodeMessage({ error: "cast start failed", id: req.id }));
                    else onCastEnable(req.id!, push);
                } else {
                    push(encodeMessage({ id: req.id, result: { enabled: false } }));
                    onCastDisable?.();
                }
                return;
            }
            push(encodeMessage({ id: req.id, result: null }));
        });
        return {
            castCalls,
            helper,
            setFailNext: () => {
                failNextCastStart = true;
            },
        };
    }

    it("sends cast(false) and resets castActive when single viewer aborts right after cast(true) resolves", async () => {
        let resolveCastId!: (id: number) => void;
        const castStart = new Promise<number>((r) => {
            resolveCastId = r;
        });
        let resolveCastStop!: () => void;
        const castStop = new Promise<void>((r) => {
            resolveCastStop = r;
        });
        const { castCalls, helper, setFailNext } = makeCastRaceHelper(
            (id) => resolveCastId(id),
            () => resolveCastStop(),
        );
        const session = new ComputerSession(helper, () => {});
        try {
            const ac = new AbortController();
            const pending = session.frames(ac.signal).next();
            helper.push(encodeMessage({ id: await castStart, result: { enabled: true } }));
            await Promise.resolve();
            await Promise.resolve();
            ac.abort();

            assert.equal((await pending).done, true);
            await castStop;
            assert.deepEqual(castCalls, [{ enabled: true }, { enabled: false }]);

            setFailNext();
            await assert.rejects(
                session.frames(new AbortController().signal).next(),
                /cast start failed/,
            );
            assert.deepEqual(castCalls, [{ enabled: true }, { enabled: false }, { enabled: true }]);
        } finally {
            await session.close();
        }
    });

    it("sends cast(false) and resets castActive on two-viewer exit-order race", async () => {
        const { castCalls, helper, setFailNext } = makeCastRaceHelper((id, push) => {
            push(encodeMessage({ id, result: { enabled: true } }));
            push(encodeFrame(640, 480, new Uint8Array([1, 2, 3]), { scale: 1 }));
        });
        const session = new ComputerSession(helper, () => {});
        try {
            const v1 = session.frames(new AbortController().signal);
            assert.equal((await v1.next()).done, false);

            const ac2 = new AbortController();
            const v2Next = session.frames(ac2.signal).next();
            const v1Done = v1.return(undefined);
            ac2.abort();

            await v1Done;
            assert.equal((await v2Next).done, true);
            assert.deepEqual(castCalls, [{ enabled: true }, { enabled: false }]);

            setFailNext();
            await assert.rejects(
                session.frames(new AbortController().signal).next(),
                /cast start failed/,
            );
            assert.deepEqual(castCalls, [{ enabled: true }, { enabled: false }, { enabled: true }]);
        } finally {
            await session.close();
        }
    });
});

describe("Computer extension capability.objects and CLI run JS sandbox", () => {
    it("supports devshell.computer handles, takeover, and devshell computer run QuickJS scripts", async () => {
        const helper = new FakeHelperProcess((req, push) => {
            if (req.op === "windows")
                return push(
                    encodeMessage({
                        id: req.id,
                        result: [{ appId: "code", focused: true, id: "w_1", title: "VS Code" }],
                    }),
                );
            if (req.op === "observe")
                return push(
                    encodeMessage({
                        id: req.id,
                        result: {
                            nodes: [{ name: "Run", ref: "e12", role: "push-button" }],
                            window: (req.args as Record<string, unknown>)?.windowId ?? "w_1",
                        },
                    }),
                );
            if (req.op === "act" || req.op === "click" || req.op === "type")
                return push(
                    encodeMessage({ id: req.id, result: { ok: true, received: req.args ?? null } }),
                );
            push(encodeMessage({ id: req.id, result: { ok: true } }));
        });
        const { getBinding } = await setupComputerEnv({ startWorker: async () => helper });

        const binding = getBinding<CodeObjectBinding>(capabilityObjects, "computer");
        const modelCli = projectCapabilityObjectToCli(
            computerCapability.descriptor,
            binding,
            "model",
        );
        const nativeCli = projectCapabilityObjectToCli(
            computerCapability.descriptor,
            binding,
            "native",
        );
        const signal = new AbortController().signal;
        const cCtx = codeCtx(signal);

        for (const target of [
            "",
            { windowId: 42 },
            { windowId: " " },
            { display: null },
            { window: "w_1" },
        ] as ExtensionJsonValue[]) {
            assert.throws(() => binding.openHandle!(target, cCtx), TypeError);
        }
        const handleId = await binding.openHandle?.({ windowId: "w_1" }, cCtx);
        assert.ok(typeof handleId === "string");
        const snap = (await binding.invokeHandle?.(handleId, "observe", {}, cCtx)) as {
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
            cCtx,
        )) as { ok: boolean; revision: number; received: { windowId: string } };
        assert.deepEqual(
            { ok: acted.ok, revision: acted.revision, windowId: acted.received.windowId },
            { ok: true, revision: 2, windowId: "w_1" },
        );
        await binding.closeHandle?.(handleId);

        const modelCtx = {
            context: { instanceReference: async () => undefined },
            instance: "niri-box",
            requestId: "req-run",
            signal,
            workspace: "/repo",
        };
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
            modelCtx,
        );
        assert.deepEqual(ran, {
            kind: "json",
            value: { logs: ["saw 1"], value: { revision: 3, title: "VS Code" } },
        });

        for (const [argv, expected] of [
            [["click", "e12", "--button", "right"], { button: "right", ref: "e12" }],
            [["click", "120", "240"], { x: 120, y: 240 }],
            [["type", "hello", "desktop", "--submit"], { submit: true, text: "hello desktop" }],
        ] as const) {
            const res = await modelCli([...argv], modelCtx);
            assert.equal(res.kind, "json");
            assert.deepEqual((res.value as { received: unknown }).received, expected);
        }

        await assert.rejects(
            modelCli(["takeover"], { ...modelCtx, requestId: "req-bad" }),
            /Unknown computer subcommand: takeover/u,
        );
        await assert.rejects(Promise.resolve(binding.invoke("takeover", {}, cCtx)), {
            code: "control.ownerAccessDenied",
        });
        await nativeCli(["--instance", "niri-box", "takeover"], {
            localOwner: true,
            requestId: "req-owner",
            signal,
        });
        await assert.rejects(
            Promise.resolve(binding.invoke("act", { action: "click", ref: "e12" }, cCtx)),
            { code: "computer.human_takeover" },
        );
        await assert.rejects(
            Promise.resolve(binding.invoke("clipboard", { op: "set", text: "blocked" }, cCtx)),
            { code: "computer.human_takeover" },
        );

        await nativeCli(["--instance", "niri-box", "release"], {
            localOwner: true,
            requestId: "req-release",
            signal,
        });
        const { revision } = (await binding.invoke("status", {}, cCtx)) as { revision: number };
        const results = await Promise.allSettled([
            binding.invoke(
                "act",
                { action: "click", expectedRevision: revision, ref: "e12" },
                cCtx,
            ),
            binding.invoke(
                "act",
                { action: "click", expectedRevision: revision, ref: "e12" },
                cCtx,
            ),
        ]);
        assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
        const rejected = results.find((r) => r.status === "rejected");
        assert.ok(
            rejected?.status === "rejected" &&
                (rejected.reason as { code?: string }).code === "computer.stale_observation",
        );

        const viewer = getBinding<CodeObjectBinding>(capabilityObjects, "computer-viewer");
        const webCtx = { ...codeCtx(signal), peer: "web" as const };
        await nativeCli(["--instance", "niri-box", "mode", "agent"], {
            localOwner: true,
            requestId: "req-agent-mode",
            signal,
        });
        const typeBeforeAgent = helper.received.filter((r) => r.op === "type").length;
        await assert.rejects(
            Promise.resolve(
                viewer.invoke(
                    "request",
                    { instance: "niri-box", op: "type", text: "viewer paste" },
                    webCtx,
                ),
            ),
            { code: "computer.agent_focus" },
        );
        assert.equal(helper.received.filter((r) => r.op === "type").length, typeBeforeAgent);
        await assert.rejects(
            Promise.resolve(
                viewer.invoke(
                    "request",
                    {
                        args: { button: "left", type: "down", x: 10, y: 10 },
                        instance: "niri-box",
                        op: "input",
                    },
                    webCtx,
                ),
            ),
            { code: "computer.agent_focus" },
        );
    });

    it("uses trusted core [network] STUN config for WebRTC and tracks WebRTC viewers in status", async () => {
        let capturedOfferArgs: Record<string, unknown> | undefined;
        const helper = new FakeHelperProcess((req, push) => {
            if (req.op === "webrtcOffer") {
                capturedOfferArgs = req.args as Record<string, unknown>;
                return push(
                    encodeMessage({
                        id: req.id,
                        result: { sdp: "v=0\r\n", viewerId: capturedOfferArgs?.viewerId },
                    }),
                );
            }
            push(encodeMessage({ id: req.id, result: { closed: true } }));
        });
        const coreValues: Record<string, ExtensionJsonValue> = {
            "network.advertisePorts": ["10.10.20.100:17890"],
            "network.stunServers": ["stun:stun.example.internal:3478"],
        };
        const { getBinding } = await setupComputerEnv({
            capabilities: {
                configCore: {
                    get: async (p) => coreValues[p],
                    onChange: () => () => {},
                    update: async () => {},
                },
            },
            startWorker: async () => helper,
        });

        const viewer = getBinding<CodeObjectBinding>(capabilityObjects, "computer-viewer");
        const signal = new AbortController().signal;
        const webCtx = { ...codeCtx(signal), peer: "web" as const };
        assert.deepEqual(
            (
                (await viewer.invoke("request", { op: "webrtcConfig" }, webCtx)) as {
                    stunServers: string[];
                }
            ).stunServers,
            ["stun:stun.example.internal:3478"],
        );

        await viewer.invoke(
            "request",
            {
                advertiseIps: ["169.254.169.254"],
                instance: "niri-box",
                op: "webrtcOffer",
                sdp: "v=0\r\n",
                stunServers: ["stun:evil.invalid:9999"],
                viewerId: "viewer-abc",
            },
            webCtx,
        );
        assert.deepEqual(capturedOfferArgs?.stunServers, ["stun:stun.example.internal:3478"]);
        assert.equal(capturedOfferArgs?.advertiseIps, undefined);
        assert.equal(
            (
                (await viewer.invoke(
                    "request",
                    { instance: "niri-box", op: "status" },
                    webCtx,
                )) as { viewers: number }
            ).viewers,
            1,
        );

        await viewer.invoke(
            "request",
            { instance: "niri-box", op: "webrtcClose", viewerId: "viewer-abc" },
            webCtx,
        );
        assert.equal(
            (
                (await viewer.invoke(
                    "request",
                    { instance: "niri-box", op: "status" },
                    webCtx,
                )) as { viewers: number }
            ).viewers,
            0,
        );

        const nativeCli = projectCapabilityObjectToCli(
            computerCapability.descriptor,
            getBinding<CodeObjectBinding>(capabilityObjects, "computer"),
            "native",
        );
        assert.equal(
            (
                await nativeCli(["doctor", "--instance", "niri-box"], {
                    localOwner: true,
                    requestId: "req-doc-1",
                    signal,
                })
            ).kind,
            "json",
        );
        assert.equal(
            (
                await nativeCli(["doctor"], {
                    defaultInstance: "niri-box",
                    localOwner: true,
                    requestId: "req-doc-2",
                    signal,
                })
            ).kind,
            "json",
        );
        const runtimeFiltered = await nativeCli(["--instance", "niri-box", "runtime", "list"], {
            localOwner: true,
            requestId: "req-rt-1",
            signal,
        });
        assert.ok(
            runtimeFiltered.kind === "json" &&
                Array.isArray(runtimeFiltered.value) &&
                runtimeFiltered.value.length === 1,
        );
    });

    it("sends webrtcClose and skips registering viewer when webrtcOffer aborts right after reply resolves", async () => {
        let resolveOfferId!: (id: number) => void;
        const offerReceived = new Promise<number>((r) => {
            resolveOfferId = r;
        });
        let resolveCloseSent!: () => void;
        const closeSent = new Promise<void>((r) => {
            resolveCloseSent = r;
        });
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
        const { context, db, store } = await setupComputerEnv({
            activateExt: false,
            startWorker: async () => helper,
        });
        const comp = new ComputerRuntime(context, store);
        try {
            const ac = new AbortController();
            const pending = comp.webrtcOffer(
                "niri-box",
                { sdp: "v=0\r\n", viewerId: "v-late" },
                ac.signal,
            );
            helper.push(
                encodeMessage({
                    id: await offerReceived,
                    result: { sdp: "v=0\r\n", sessionId: 7, viewerId: "v-late" },
                }),
            );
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
        const helpers = new Map<string, FakeHelperProcess>();
        const gates = Object.fromEntries(
            ["ctx1", "ctx2"].map((tag) => {
                let started!: () => void;
                let release!: () => void;
                return [
                    tag,
                    {
                        gate: new Promise<void>((r) => {
                            release = r;
                        }),
                        release,
                        started: new Promise<void>((r) => {
                            started = r;
                        }),
                        trigger: started,
                    },
                ];
            }),
        );
        const { getBinding } = await setupComputerEnv({
            instances: ["box-a", "box-b"],
            startWorker: async (req) => {
                const h = new FakeHelperProcess((m, push) => {
                    const tag = String(
                        (m.args as Record<string, unknown> | undefined)?.windowId ?? "",
                    );
                    if (m.op === "observe" && gates[tag]) {
                        gates[tag]!.trigger();
                        void gates[tag]!.gate.then(() =>
                            push(encodeMessage({ id: m.id, result: { nodes: [], window: tag } })),
                        );
                        return;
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
        });
        const viewer = getBinding<CodeObjectBinding>(capabilityObjects, "computer-viewer");
        const binding = getBinding<CodeObjectBinding>(capabilityObjects, "computer");
        const signal = new AbortController().signal;
        const webCtx = (ctxId?: string) => ({
            ...codeCtx(signal, ctxId === undefined ? {} : { ctxId }),
            peer: "web" as const,
        });
        const noopStream = { async close() {}, async send() {}, async write() {} };

        await viewer.invoke(
            "request",
            { instance: "box-a", op: "webrtcOffer", sdp: "v=0\r\n", viewerId: "v-owner" },
            webCtx(),
        );
        const ownerStream = viewer.subscribe!(noopStream, { instance: "box-a" }, webCtx());

        await viewer.invoke(
            "request",
            { instance: "box-a", op: "webrtcOffer", sdp: "v=0\r\n", viewerId: "v-ctx1" },
            webCtx("ctx-1"),
        );
        const ctx1Stream = viewer.subscribe!(noopStream, { instance: "box-a" }, webCtx("ctx-1"));
        const ctx1Handle = await binding.openHandle!(
            "ctx1",
            codeCtx(signal, {
                ctxId: "ctx-1",
                instance: "box-a",
                parentCallId: "c1",
                requestId: "r1",
            }),
        );
        const ctx2Handle = await binding.openHandle!(
            "ctx2",
            codeCtx(signal, {
                ctxId: "ctx-2",
                instance: "box-a",
                parentCallId: "c2",
                requestId: "r2",
            }),
        );
        await binding.invoke(
            "doctor",
            {},
            codeCtx(signal, {
                ctxId: "ctx-1",
                instance: "box-b",
                parentCallId: "cb",
                requestId: "rb",
            }),
        );

        const ctx1Observe = binding.invokeHandle!(
            ctx1Handle,
            "observe",
            {},
            codeCtx(signal, {
                ctxId: "ctx-1",
                instance: "box-a",
                parentCallId: "c3",
                requestId: "r3",
            }),
        );
        const ctx2Observe = binding.invokeHandle!(
            ctx2Handle,
            "observe",
            {},
            codeCtx(signal, {
                ctxId: "ctx-2",
                instance: "box-a",
                parentCallId: "c4",
                requestId: "r4",
            }),
        );
        await Promise.all([gates.ctx1!.started, gates.ctx2!.started]);

        await contextEnvironmentRetired({ ctxId: "ctx-1", instance: "box-a", reason: "expired" });
        await ctx1Stream;
        await assert.rejects(Promise.resolve(ctx1Observe), /Context ctx-1 was expired\./u);
        await assert.rejects(
            Promise.resolve(
                binding.invokeHandle!(
                    ctx1Handle,
                    "observe",
                    {},
                    codeCtx(signal, {
                        ctxId: "ctx-1",
                        instance: "box-a",
                        parentCallId: "c5",
                        requestId: "r5",
                    }),
                ),
            ),
            /is not open\./u,
        );
        assert.equal(helpers.get("box-a")?.closed, false);
        assert.equal(helpers.get("box-b")?.closed, false);
        assert.deepEqual(
            helpers
                .get("box-a")
                ?.received.filter((r) => r.op === "webrtcClose")
                .map((r) => r.args),
            [{ viewerId: "v-ctx1" }],
        );
        assert.equal(
            (
                (await viewer.invoke("request", { instance: "box-a", op: "status" }, webCtx())) as {
                    viewers: number;
                }
            ).viewers,
            2,
        );

        gates.ctx2!.release();
        assert.deepEqual(await ctx2Observe, { nodes: [], revision: 1, window: "ctx2" });

        await contextEnvironmentRetired({ ctxId: "ctx-1", instance: "box-b", reason: "disabled" });
        assert.equal(helpers.get("box-b")?.closed, true);
        assert.equal(helpers.get("box-a")?.closed, false);

        await instanceGenerationRetired({ instance: "box-a" });
        await ownerStream;
        assert.equal(helpers.get("box-a")?.closed, true);
        assert.equal(
            (
                (await viewer.invoke("request", { instance: "box-a", op: "status" }, webCtx())) as {
                    viewers: number;
                }
            ).viewers,
            0,
        );
    });

    it("blocks computer.run({ file }) for model/non-owner callers, closes SQLite on deactivate, and guards webrtcClose", async () => {
        let dbClosed = false;
        const innerDb = createSqliteConnection();
        const trackedDb: ExtensionDatabaseConnection = {
            ...innerDb,
            close: async () => {
                dbClosed = true;
                await innerDb.close();
            },
        };
        const dir = await mkdtemp(join(tmpdir(), "devshell-computer-sec-"));
        tempDirs.push(dir);
        const scriptFile = join(dir, "owner-script.js");
        await writeFile(scriptFile, 'return "owner-ok";\n', "utf8");

        const store = new ComputerStore(trackedDb);
        await store.initialize();
        await store.setRuntime({
            executable: "bin/devshell-computer-helper",
            generation: "g1",
            instance: "niri-box",
        });

        let failStart = false;
        const helper = new FakeHelperProcess((req, push) => {
            push(encodeMessage({ id: req.id, result: { ok: true } }));
        });
        const mock = createMockContext(dir, {
            database: { open: async () => trackedDb },
            workerProcesses: {
                start: async () => {
                    if (failStart) throw new Error("worker boot failed");
                    return helper;
                },
            },
        });
        await activate(mock.context);

        const binding = mock.getBinding<CodeObjectBinding>(capabilityObjects, "computer");
        const signal = new AbortController().signal;

        // Model caller cannot read host files via computer.run({ file })
        await assert.rejects(
            Promise.resolve(
                binding.invoke("run", { file: scriptFile }, codeCtx(signal, { audience: "model" })),
            ),
            { code: "control.ownerAccessDenied" },
        );
        // Non-owner native caller cannot read host files via computer.run({ file })
        await assert.rejects(
            Promise.resolve(
                binding.invoke(
                    "run",
                    { file: scriptFile },
                    codeCtx(signal, { audience: "native", localOwner: false }),
                ),
            ),
            { code: "control.ownerAccessDenied" },
        );
        // Local owner native caller CAN run a local script file
        const ownerRun = (await binding.invoke(
            "run",
            { file: scriptFile },
            codeCtx(signal, { audience: "native", localOwner: true }),
        )) as { value: string };
        assert.equal(ownerRun.value, "owner-ok");

        // webrtcClose guards against rejected session startup promise
        failStart = true;
        const runtime = new ComputerRuntime(mock.context, store);
        await assert.rejects(
            runtime.webrtcOffer("niri-box", { sdp: "v=0", viewerId: "v1" }, signal),
            /worker boot failed/u,
        );
        assert.deepEqual(await runtime.webrtcClose("niri-box", "v1", signal), { closed: true });

        // deactivate() closes the SQLite store
        assert.equal(dbClosed, false);
        await deactivate();
        assert.equal(dbClosed, true);
    });

    it("normalizes observe and click arguments inside computer.run scripts", async () => {
        const received: HelperReq[] = [];
        const helper = new FakeHelperProcess((req, push) => {
            received.push(req);
            push(encodeMessage({ id: req.id, result: { ok: true } }));
        });
        const { getBinding } = await setupComputerEnv({ startWorker: async () => helper });
        const binding = getBinding<CodeObjectBinding>(capabilityObjects, "computer");
        const signal = new AbortController().signal;

        await binding.invoke(
            "run",
            { source: "await computer.observe(); return true;" },
            codeCtx(signal),
        );
        const obs = received.find((r) => r.op === "observe");
        assert.deepEqual(obs?.args, { focused: true });

        await assert.rejects(
            Promise.resolve(
                binding.invoke("run", { source: "await computer.click({});" }, codeCtx(signal)),
            ),
            /Usage: devshell computer click/u,
        );
    });
});
