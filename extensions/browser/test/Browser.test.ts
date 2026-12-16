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
import { provides as serviceProvides, type ExtensionServiceBinding } from "@portable-devshell/extension/service";
import type {
    ExtensionDatabaseConnection,
    ExtensionSqlRow,
    ExtensionSqlValue,
} from "@portable-devshell/extension/database";
import type { ExtensionWorkerProcess } from "@portable-devshell/extension/worker";
import { BrowserRuntime } from "../src/Browser.js";
import { BrowserStore } from "../src/Store.js";
import { WireDecoder, decodeMessage, encodeMessage } from "../src/Wire.js";
import { activate, contextEnvironmentRetired, deactivate, instanceGenerationRetired } from "../src/index.js";

interface Deferred<T = void> {
    promise: Promise<T>;
    resolve(value: T): void;
    reject(reason: unknown): void;
}

function deferred<T = void>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function createSqliteConnection(): ExtensionDatabaseConnection {
    const db = new DatabaseSync(":memory:");
    const connection: ExtensionDatabaseConnection = {
        async exec(sql: string): Promise<void> {
            db.exec(sql);
        },
        async get<T extends ExtensionSqlRow>(sql: string, parameters: readonly ExtensionSqlValue[] = []): Promise<T | undefined> {
            return db.prepare(sql).get(...(parameters as SQLInputValue[])) as T | undefined;
        },
        async all<T extends ExtensionSqlRow>(sql: string, parameters: readonly ExtensionSqlValue[] = []): Promise<T[]> {
            return db.prepare(sql).all(...(parameters as SQLInputValue[])) as T[];
        },
        async run(sql: string, parameters: readonly ExtensionSqlValue[] = []): Promise<number> {
            return Number(db.prepare(sql).run(...(parameters as SQLInputValue[])).changes);
        },
        async transaction<T>(operation: (conn: ExtensionDatabaseConnection) => Promise<T>): Promise<T> {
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
    closed = false;
    closeCalls = 0;

    constructor(private readonly handler: (message: { id: number; op: string; args: unknown }, reply: (value: unknown) => void) => void) {}

    reply(value: unknown): void {
        if (this.closed) return;
        const bytes = encodeMessage(value);
        const waiter = this.#waiters.shift();
        if (waiter) waiter(bytes);
        else this.#incoming.push(bytes);
    }

    async read(): Promise<Uint8Array | undefined> {
        if (this.#incoming.length > 0) return this.#incoming.shift();
        if (this.closed) return undefined;
        return new Promise<Uint8Array | undefined>(resolve => this.#waiters.push(resolve));
    }

    async write(bytes: Uint8Array): Promise<void> {
        if (this.closed) throw new Error("closed");
        for (const record of this.#decoder.push(bytes)) {
            const message = decodeMessage(record) as { id: number; op: string; args: unknown };
            this.handler(message, value => this.reply(value));
        }
    }

    async finish(): Promise<void> {}

    async close(): Promise<void> {
        this.closeCalls++;
        if (this.closed) return;
        this.closed = true;
        while (this.#waiters.length > 0) this.#waiters.shift()!(undefined);
    }
}

function createMockContext(dataDirectory: string, capabilities: ExtensionCapabilities) {
    const registrations = new Map<unknown, Map<string, unknown>>();
    const context: ExtensionContext = {
        id: "browser",
        version: "0.1.0",
        generation: "gen-1",
        paths: {
            codeDirectory: dataDirectory,
            dataDirectory,
            runtimeDirectory: dataDirectory,
            stateDirectory: dataDirectory,
        },
        capabilities,
        logger: {
            debug() {},
            info() {},
            warn() {},
            error() {},
        },
        register<Declaration extends ExtensionPointDeclaration, Binding>(
            point: ExtensionPoint<Declaration, Binding>,
            id: string,
            binding: Binding,
        ): void {
            let bucket = registrations.get(point);
            if (!bucket) {
                bucket = new Map();
                registrations.set(point, bucket);
            }
            bucket.set(id, binding);
        },
    };
    const getBinding = <T>(point: unknown, id: string): T => {
        const binding = registrations.get(point)?.get(id);
        assert.notEqual(binding, undefined, `Expected binding for ${id}`);
        return binding as T;
    };
    return { context, getBinding };
}

describe("BrowserRuntime.retire serialization", () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
        await deactivate();
        while (tempDirs.length > 0) {
            await rm(tempDirs.pop()!, { recursive: true, force: true });
        }
    });

    it("serializes retire() with an in-flight start() so no orphaned session remains", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-browser-unit-"));
        tempDirs.push(dir);
        const store = new BrowserStore(createSqliteConnection());
        await store.initialize();
        await store.setRuntime({ instance: "dev", generation: "g1", executable: "bin/node" });
        await store.setRuntime({ instance: "other", generation: "g1", executable: "bin/node" });

        const openStarted = deferred<void>();
        const releaseOpen = deferred<void>();
        const spawned: FakeHelperProcess[] = [];

        const { context } = createMockContext(dir, {
            workerProcesses: {
                async start(request) {
                    const proc = new FakeHelperProcess((message, reply) => {
                        if (message.op === "open" && request.instance === "dev") {
                            openStarted.resolve();
                            void releaseOpen.promise.then(() => reply({ id: message.id, result: { tabs: [] } }));
                        } else {
                            reply({ id: message.id, result: null });
                        }
                    });
                    spawned.push(proc);
                    return proc;
                },
            },
        });

        const browser = new BrowserRuntime(context, store);
        const otherSession = await browser.session({ instance: "other", profile: "default" });

        const starting = browser.session({ instance: "dev", profile: "work" });
        await openStarted.promise;

        let retireDone = false;
        const retiring = browser.retire("dev").then(() => {
            retireDone = true;
        });

        // Retire must wait for the in-flight start transition before closing.
        await new Promise(resolve => setTimeout(resolve, 15));
        assert.equal(retireDone, false);

        releaseOpen.resolve();
        const startedSession = await starting;
        await retiring;

        assert.equal(retireDone, true);
        assert.equal(startedSession.closed, true);
        assert.equal(await browser.existing({ instance: "dev", profile: "work" }), undefined);
        assert.equal(otherSession.closed, false);
        assert.equal(await browser.existing({ instance: "other", profile: "default" }), otherSession);

        await browser.retire();
        await store.close();
    });

    it("serializes retire() called synchronously right after session() before #sessions is populated", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-browser-unit-"));
        tempDirs.push(dir);
        const store = new BrowserStore(createSqliteConnection());
        await store.initialize();
        await store.setRuntime({ instance: "dev", generation: "g1", executable: "bin/node" });

        const { context } = createMockContext(dir, {
            workerProcesses: {
                async start() {
                    return new FakeHelperProcess((message, reply) => {
                        reply({ id: message.id, result: null });
                    });
                },
            },
        });

        const browser = new BrowserRuntime(context, store);
        const starting = browser.session({ instance: "dev", profile: "default" });
        const retiring = browser.retire("dev");

        const session = await starting;
        await retiring;

        assert.equal(session.closed, true);
        assert.equal(await browser.existing({ instance: "dev", profile: "default" }), undefined);
        await store.close();
    });
});

describe("Browser extension index.ts handlers", () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
        await deactivate();
        while (tempDirs.length > 0) {
            await rm(tempDirs.pop()!, { recursive: true, force: true });
        }
    });

    it("rejects activation with a clear error when database capability is missing", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-browser-idx-"));
        tempDirs.push(dir);
        const { context } = createMockContext(dir, {});
        await assert.rejects(
            activate(context),
            /Browser extension requires the "database" capability\./,
        );
    });

    it("accepts --profile and --instance in either order and validates model --instance omission", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-browser-idx-"));
        tempDirs.push(dir);
        const { context, getBinding } = createMockContext(dir, {
            database: {
                async open() {
                    return createSqliteConnection();
                },
            },
        });
        await activate(context);

        const native = getBinding<(
            args: readonly string[],
            invocation: { localOwner: boolean; workingDirectory?: string; signal: AbortSignal },
        ) => Promise<{ kind: string; value?: ExtensionJsonValue; text?: string }>>(nativeCommands, "browser");
        const model = getBinding<(
            args: readonly string[],
            invocation: { instance: string; workspace?: string; signal: AbortSignal },
        ) => Promise<{ kind: string; value?: ExtensionJsonValue; text?: string }>>(modelCommands, "browser");
        const signal = new AbortController().signal;

        const r1 = await native(["--instance", "dev", "--profile", "work", "profile", "source"], {
            localOwner: true,
            signal,
        });
        assert.deepEqual(r1, { kind: "json", value: { kind: "managed" } });

        const r2 = await native(["--profile", "work", "--instance", "dev", "profile", "source"], {
            localOwner: true,
            signal,
        });
        assert.deepEqual(r2, { kind: "json", value: { kind: "managed" } });

        const r3 = await native(["--profile=work", "--instance=dev", "profile", "source"], {
            localOwner: true,
            signal,
        });
        assert.deepEqual(r3, { kind: "json", value: { kind: "managed" } });

        await assert.rejects(
            model(["--profile", "work", "--instance", "dev", "profile", "source"], {
                instance: "dev",
                signal,
            }),
            /omit --instance/,
        );

        const r4 = await model(["--profile", "work", "profile", "source"], {
            instance: "dev",
            signal,
        });
        assert.deepEqual(r4, { kind: "json", value: { kind: "managed" } });
    });

    it("validates identity(target) in browser-frames and reports missing capabilities clearly", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-browser-idx-"));
        tempDirs.push(dir);
        const { context, getBinding } = createMockContext(dir, {
            database: {
                async open() {
                    return createSqliteConnection();
                },
            },
        });
        await activate(context);

        const streamHandler = getBinding<(
            stream: { write(bytes: Uint8Array): Promise<void> },
            request: { payload?: ExtensionJsonValue },
            invocation: { peer: string; signal: AbortSignal },
        ) => Promise<void>>(streams, "browser-frames");
        const routeHandler = getBinding<(
            request: { payload?: ExtensionJsonValue },
            invocation: { peer: string; signal: AbortSignal },
        ) => Promise<ExtensionJsonValue>>(routes, "browser-request");
        const signal = new AbortController().signal;

        await assert.rejects(
            streamHandler(
                { async write() {} },
                { payload: { instance: "dev", profile: "../escape" } },
                { peer: "web", signal },
            ),
            /Invalid browser profile name\./,
        );

        await assert.rejects(
            routeHandler({ payload: { op: "runtimes" } }, { peer: "web", signal }),
            /Browser extension requires the "instanceObserve" capability\./,
        );

        await assert.rejects(
            routeHandler({ payload: { op: "bundles" } }, { peer: "web", signal }),
            /Browser extension requires the "assets" capability\./,
        );
    });

    it("registers code.objects binding for devshell.browser with profile handles and workspace check", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-browser-code-"));
        tempDirs.push(dir);
        const { context, getBinding } = createMockContext(dir, {
            database: {
                async open() {
                    return createSqliteConnection();
                },
            },
        });
        await activate(context);

        const binding = getBinding<CodeObjectBinding>(codeObjects, "browser");
        const signal = new AbortController().signal;
        const baseCtx = {
            audience: "model" as const,
            instance: "dev",
            localOwner: false,
            parentCallId: "call-1",
            requestId: "req-1",
            signal,
        };

        const created = await binding.invoke("createProfile", { name: "work" }, baseCtx);
        assert.equal(created, "work");

        const profiles = await binding.invoke("profiles", {}, baseCtx);
        assert.ok(Array.isArray(profiles) && profiles.includes("work"));

        for (const target of ["", " ", { profle: "work" }, { profile: "" }, { profile: null }] as ExtensionJsonValue[]) {
            assert.throws(() => binding.openHandle!(target, baseCtx), TypeError);
        }
        const handleId = await binding.openHandle?.("work", baseCtx);
        assert.ok(typeof handleId === "string" && handleId.startsWith("browser_"));

        const source = await binding.invokeHandle?.(handleId, "source", {}, baseCtx);
        assert.deepEqual(source, { kind: "managed" });

        await assert.rejects(
            Promise.resolve(
                binding.invokeHandle?.(
                    handleId,
                    "exportFile",
                    { destination: "./out.png", file: "shot.png" },
                    baseCtx,
                ),
            ),
            /browser\.exportFile requires a bound workspace\./u,
        );

        for (const badName of ["../escape.png", "/tmp/a.png", "a\\b.png", "--evil"]) {
            await assert.rejects(
                Promise.resolve(
                    binding.invokeHandle?.(handleId, "screenshot", { filename: badName }, baseCtx),
                ),
                /safe file name/u,
            );
        }

        const aborted = new AbortController();
        aborted.abort(new Error("cancelled"));
        await assert.rejects(
            Promise.resolve(
                binding.invoke("profiles", {}, { ...baseCtx, signal: aborted.signal }),
            ),
            /cancelled/u,
        );

        await binding.closeHandle?.(handleId);
        await assert.rejects(
            Promise.resolve(binding.invokeHandle?.(handleId, "source", {}, baseCtx)),
            /is not open\./u,
        );
    });

    it("registers browser.render-extract@1 typed service and dispatches render-extract to the helper", async () => {
        const dataDir = await mkdtemp(join(tmpdir(), "devshell-browser-svc-"));
        tempDirs.push(dataDir);
        const conn = createSqliteConnection();
        const store = new BrowserStore(conn);
        await store.initialize();
        await store.setRuntime({ executable: "bin/node", generation: "gen-1", instance: "local" });

        const ops: string[] = [];
        const { context, getBinding } = createMockContext(dataDir, {
            database: { open: async () => conn },
            workerProcesses: {
                start: async () =>
                    new FakeHelperProcess((message, reply) => {
                        ops.push(message.op);
                        if (message.op === "open") {
                            reply({ id: message.id, result: { active: 0, tabs: [] } });
                            return;
                        }
                        if (message.op === "render-extract") {
                            reply({
                                id: message.id,
                                result: {
                                    finalUrl: "https://example.com/rendered",
                                    html: "<html><body><h1>Rendered</h1></body></html>",
                                    status: 200,
                                    text: "Rendered",
                                    title: "Example Rendered",
                                },
                            });
                            return;
                        }
                        reply({ id: message.id, result: null });
                    }),
            },
        });
        await activate(context);
        const binding = getBinding<ExtensionServiceBinding>(serviceProvides, "browser.render-extract@1");

        const rendered = await binding.invoke(
            "renderExtract",
            { url: "https://example.com/" },
            { callerExtensionId: "web", instance: "local", signal: new AbortController().signal },
        );
        assert.deepEqual(rendered, {
            finalUrl: "https://example.com/rendered",
            html: "<html><body><h1>Rendered</h1></body></html>",
            status: 200,
            text: "Rendered",
            title: "Example Rendered",
        });
        assert.deepEqual(ops, ["open", "render-extract"]);

        await assert.rejects(
            () =>
                binding.invoke(
                    "renderExtract",
                    { url: "file:///etc/passwd" },
                    { callerExtensionId: "web", instance: "local", signal: new AbortController().signal },
                ),
            /http\(s\) URL/u,
        );
    });

    it("supports GNU-style --instance ordering for runtime list and omits --instance via defaultInstance", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-browser-cli-"));
        tempDirs.push(dir);
        const conn = createSqliteConnection();
        const store = new BrowserStore(conn);
        await store.initialize();
        await store.setRuntime({ executable: "bin/node", generation: "gen-1", instance: "local" });
        const { context, getBinding } = createMockContext(dir, {
            database: { async open() { return conn; } },
        });
        await activate(context);

        const nativeCli = getBinding<
            (argv: readonly string[], ctx: Record<string, unknown>) => Promise<{ kind: string; value?: unknown }>
        >(nativeCommands, "browser");
        const signal = new AbortController().signal;

        // Leading --instance before runtime list must route to runtime list (not "Open the browser first.")
        const leading = await nativeCli(["--instance", "local", "runtime", "list"], {
            localOwner: true,
            requestId: "req-1",
            signal,
        });
        assert.equal(leading.kind, "json");
        assert.equal(Array.isArray(leading.value) && leading.value.length, 1);

        const filteredEmpty = await nativeCli(["runtime", "list", "--instance", "other"], {
            localOwner: true,
            requestId: "req-2",
            signal,
        });
        assert.deepEqual(filteredEmpty.value, []);

        // Profile list without --instance works when defaultInstance is resolved
        const profiles = await nativeCli(["profile", "list"], {
            defaultInstance: "local",
            localOwner: true,
            requestId: "req-3",
            signal,
        });
        assert.equal(profiles.kind, "json");
    });

    it("scopes contextEnvironmentRetired to (instance, ctxId) while keeping Owner WebUI and other contexts alive", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-browser-ctx-"));
        tempDirs.push(dir);
        const conn = createSqliteConnection();
        const store = new BrowserStore(conn);
        await store.initialize();
        for (const instance of ["box-a", "box-b"]) await store.setRuntime({ executable: "bin/node", generation: "g1", instance });
        const procs = new Map<string, FakeHelperProcess>();
        const slowStarted = new Map<string, Deferred<void>>();
        const releaseSlow = new Map<string, Deferred<void>>();
        const { context, getBinding } = createMockContext(dir, {
            database: { open: async () => conn },
            workerProcesses: {
                start: async (req) => {
                    const profileArg = req.args?.[1] as { key?: string } | undefined;
                    const key = `${req.instance}:${profileArg?.key ?? "default"}`;
                    const p = new FakeHelperProcess((m, r) => {
                        if (m.op === "cli" && Array.isArray(m.args) && m.args[0] === "snapshot") {
                            const tag = String(m.args[1] ?? "default");
                            slowStarted.get(tag)?.resolve();
                            const gate = releaseSlow.get(tag);
                            if (gate) {
                                void gate.promise.then(() => r({ id: m.id, result: { ok: tag } }));
                                return;
                            }
                        } else if (m.op === "cancel") {
                            const id = (m.args as { id: number }).id;
                            r({ id, error: "Browser request cancelled before execution." });
                            return;
                        }
                        r({ id: m.id, result: { active: 0, tabs: [] } });
                    });
                    procs.set(key, p);
                    return p;
                },
            },
        });
        await activate(context);
        const route = getBinding<(req: { payload?: ExtensionJsonValue }, inv: { peer: string; signal: AbortSignal; subject?: { id: string; kind: string } }) => Promise<ExtensionJsonValue>>(routes, "browser-request");
        const stream = getBinding<(s: { write(b: Uint8Array): Promise<void> }, req: { payload?: ExtensionJsonValue }, inv: { peer: string; signal: AbortSignal; subject?: { id: string; kind: string } }) => Promise<void>>(streams, "browser-frames");
        const model = getBinding<(args: readonly string[], inv: { ctxId?: string; instance: string; workspace?: string; signal: AbortSignal }) => Promise<{ kind: string; value?: ExtensionJsonValue }>>(modelCommands, "browser");
        const binding = getBinding<CodeObjectBinding>(codeObjects, "browser");
        const signal = new AbortController().signal;

        // Owner WebUI opens box-a:default and attaches a frame stream.
        await route({ payload: { op: "command", instance: "box-a", profile: "default", args: ["open"] } }, { peer: "web", signal });
        const ownerStream = stream({ async write() {} }, { payload: { instance: "box-a", profile: "default" } }, { peer: "web", signal });

        // ctx-1 also uses box-a:default (context-bound stream + handle + in-flight command), owns box-a:isolated alone, and uses box-b:default.
        const ctx1Stream = stream(
            { async write() {} },
            { payload: { instance: "box-a", profile: "default" } },
            { peer: "web", signal, subject: { id: "ctx-1", kind: "context" } },
        );
        await model(["--profile", "isolated", "open"], { ctxId: "ctx-1", instance: "box-a", signal });
        await model(["open"], { ctxId: "ctx-1", instance: "box-b", signal });
        const ctx1Handle = await binding.openHandle!("default", {
            audience: "model", ctxId: "ctx-1", instance: "box-a", localOwner: false, parentCallId: "c1", requestId: "r1", signal,
        });
        const ctx2Handle = await binding.openHandle!("default", {
            audience: "model", ctxId: "ctx-2", instance: "box-a", localOwner: false, parentCallId: "c2", requestId: "r2", signal,
        });

        slowStarted.set("ctx1", deferred());
        releaseSlow.set("ctx1", deferred());
        slowStarted.set("ctx2", deferred());
        releaseSlow.set("ctx2", deferred());
        const ctx1InFlight = model(["snapshot", "ctx1"], { ctxId: "ctx-1", instance: "box-a", signal });
        const ctx2InFlight = model(["snapshot", "ctx2"], { ctxId: "ctx-2", instance: "box-a", signal });
        await Promise.all([slowStarted.get("ctx1")!.promise, slowStarted.get("ctx2")!.promise]);

        // Retiring (box-a, ctx-1) must abort ctx-1 ops/stream/handle and close ctx-1-only isolated profile,
        // while keeping Owner WebUI, ctx-2 on box-a, and ctx-1 on box-b alive.
        await contextEnvironmentRetired({ ctxId: "ctx-1", instance: "box-a", reason: "expired" });
        await ctx1Stream;
        await assert.rejects(ctx1InFlight, /cancelled/u);
        await assert.rejects(
            Promise.resolve(binding.invokeHandle!(ctx1Handle, "source", {}, {
                audience: "model", ctxId: "ctx-1", instance: "box-a", localOwner: false, parentCallId: "c3", requestId: "r3", signal,
            })),
            /is not open\./u,
        );
        assert.equal(procs.get("box-a:isolated")?.closed, true);
        assert.equal(procs.get("box-a:default")?.closed, false);
        assert.equal(procs.get("box-b:default")?.closed, false);

        // ctx-2 on box-a remains fully operational.
        releaseSlow.get("ctx2")!.resolve();
        assert.deepEqual(await ctx2InFlight, { kind: "json", value: { ok: "ctx2" } });
        assert.deepEqual(
            await binding.invokeHandle!(ctx2Handle, "source", {}, {
                audience: "model", ctxId: "ctx-2", instance: "box-a", localOwner: false, parentCallId: "c4", requestId: "r4", signal,
            }),
            { kind: "managed" },
        );

        // Full instanceGenerationRetired still retires Owner WebUI sessions & streams on box-a while sparing box-b.
        await instanceGenerationRetired({ instance: "box-a" });
        await ownerStream;
        assert.equal(procs.get("box-a:default")?.closed, true);
        assert.equal(procs.get("box-b:default")?.closed, false);
    });
});
