import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import {
    parseExtensionManifest,
    type ExtensionCapabilities,
    type ExtensionContext,
    type ExtensionJsonValue,
    type ExtensionPoint,
    type ExtensionPointDeclaration,
} from "@portable-devshell/extension";
import {
    objects as capabilityObjects,
    validateCanonicalCapabilityObjectDescriptor,
    projectCapabilityObjectToCli,
} from "@portable-devshell/extension/capability";
import type {
    CliModelCommandInvocationContext,
    CliNativeCommandInvocationContext,
} from "@portable-devshell/extension/cli";
import type { CodeObjectBinding } from "@portable-devshell/extension/code";
import type {
    ExtensionDatabaseConnection,
    ExtensionSqlRow,
    ExtensionSqlValue,
} from "@portable-devshell/extension/database";
import type { ExtensionWorkerProcess } from "@portable-devshell/extension/worker";
import { BrowserRuntime } from "../src/Browser.js";
import { browserCapability, browserCapabilityDescriptor } from "../src/BrowserCapability.js";
import { BrowserStore } from "../src/Store.js";
import { WireDecoder, decodeMessage, encodeMessage } from "../src/Wire.js";
import {
    activate,
    contextEnvironmentRetired,
    deactivate,
    instanceGenerationRetired,
} from "../src/index.js";

type Deferred<T = void> = {
    promise: Promise<T>;
    resolve(value: T): void;
    reject(reason: unknown): void;
};
const deferred = <T = void>(): Deferred<T> => {
    let resolve!: (v: T) => void;
    let reject!: (r: unknown) => void;
    return {
        promise: new Promise<T>((res, rej) => {
            resolve = res;
            reject = rej;
        }),
        reject,
        resolve,
    };
};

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
    closed = false;
    closeCalls = 0;

    constructor(
        private readonly handler: (
            message: { id: number; op: string; args: unknown },
            reply: (value: unknown) => void,
        ) => void,
    ) {}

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
        return new Promise((resolve) => this.#waiters.push(resolve));
    }

    async write(bytes: Uint8Array): Promise<void> {
        if (this.closed) throw new Error("closed");
        for (const record of this.#decoder.push(bytes)) {
            this.handler(decodeMessage(record) as { id: number; op: string; args: unknown }, (v) =>
                this.reply(v),
            );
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

function createMockContext(dir: string, capabilities: ExtensionCapabilities) {
    const regs = new Map<unknown, Map<string, unknown>>();
    const pointIds = new Set<string>();
    const context: ExtensionContext = {
        capabilities,
        generation: "gen-1",
        id: "browser",
        version: "0.1.0",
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
            pointIds.add(point.id);
            let bucket = regs.get(point);
            if (!bucket) regs.set(point, (bucket = new Map()));
            bucket.set(id, binding);
        },
    };
    return {
        context,
        getBinding<T>(point: unknown, id: string): T {
            const binding = regs.get(point)?.get(id);
            assert.notEqual(binding, undefined, `Expected binding for ${id}`);
            return binding as T;
        },
        registrationPoints: () => [...pointIds].sort(),
    };
}

const tempDirs: string[] = [];
afterEach(async () => {
    await deactivate();
    while (tempDirs.length > 0) await rm(tempDirs.pop()!, { force: true, recursive: true });
});

async function setupBrowser(
    opts: {
        activateExt?: boolean;
        capabilities?: ExtensionCapabilities;
        instances?: string[];
        withDb?: boolean;
    } = {},
) {
    const dir = await mkdtemp(join(tmpdir(), "devshell-browser-"));
    tempDirs.push(dir);
    const conn = createSqliteConnection();
    const store = new BrowserStore(conn);
    if (opts.instances?.length) {
        await store.initialize();
        for (const instance of opts.instances)
            await store.setRuntime({ executable: "bin/node", generation: "g1", instance });
    }
    const caps: ExtensionCapabilities = {
        ...(opts.withDb !== false ? { database: { open: async () => conn } } : {}),
        ...opts.capabilities,
    };
    const mock = createMockContext(dir, caps);
    if (opts.activateExt !== false) await activate(mock.context);
    return { ...mock, conn, dir, store };
}

const nativeCtx = (
    overrides: Partial<CliNativeCommandInvocationContext> = {},
): CliNativeCommandInvocationContext => ({
    localOwner: true,
    requestId: "req-native",
    signal: new AbortController().signal,
    ...overrides,
});
const modelCtx = (
    overrides: Partial<CliModelCommandInvocationContext> = {},
): CliModelCommandInvocationContext => ({
    context: {
        async instanceReference() {
            return { current: true };
        },
    },
    instance: "dev",
    requestId: "req-model",
    signal: new AbortController().signal,
    workspace: "/repo",
    ...overrides,
});
const codeCtx = (signal: AbortSignal, overrides: Record<string, unknown> = {}) => ({
    audience: "model" as const,
    instance: "dev",
    localOwner: false,
    parentCallId: "call-1",
    requestId: "req-1",
    signal,
    ...overrides,
});

describe("BrowserRuntime.retire serialization", () => {
    it("serializes retire() with an in-flight start() so no orphaned session remains", async () => {
        const openStarted = deferred<void>();
        const releaseOpen = deferred<void>();
        const { context, store } = await setupBrowser({
            activateExt: false,
            instances: ["dev", "other"],
            capabilities: {
                workerProcesses: {
                    start: async (req) =>
                        new FakeHelperProcess((msg, reply) => {
                            if (msg.op === "open" && req.instance === "dev") {
                                openStarted.resolve();
                                void releaseOpen.promise.then(() =>
                                    reply({ id: msg.id, result: { tabs: [] } }),
                                );
                            } else reply({ id: msg.id, result: null });
                        }),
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
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(retireDone, false);

        releaseOpen.resolve();
        const startedSession = await starting;
        await retiring;

        assert.equal(retireDone, true);
        assert.equal(startedSession.closed, true);
        assert.equal(await browser.existing({ instance: "dev", profile: "work" }), undefined);
        assert.equal(otherSession.closed, false);
        assert.equal(
            await browser.existing({ instance: "other", profile: "default" }),
            otherSession,
        );
        await browser.retire();
        await store.close();
    });

    it("serializes retire() called synchronously right after session() before #sessions is populated", async () => {
        const { context, store } = await setupBrowser({
            activateExt: false,
            instances: ["dev"],
            capabilities: {
                workerProcesses: {
                    start: async () =>
                        new FakeHelperProcess((m, r) => r({ id: m.id, result: null })),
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

describe("Browser extension capability and index.ts handlers", () => {
    const expectedPoints = ["capability.objects", "skill.entries", "web.applications"];

    it("declares capability.objects stub in devshell-extension.json and compiled descriptor in dist/devshell-extension.json", async () => {
        const sourceText = await readFile(
            new URL("../devshell-extension.json", import.meta.url),
            "utf8",
        );
        assert.ok(
            sourceText.includes('\n  "id": "browser"'),
            "source manifest must be 2-space indented",
        );
        const source = parseExtensionManifest(JSON.parse(sourceText) as unknown);
        assert.deepEqual(Object.keys(source.extensions).sort(), expectedPoints);
        assert.deepEqual(source.extensions["capability.objects"], [
            { id: "browser" },
            { id: "browser-viewer" },
        ]);

        const distText = await readFile(
            new URL("../dist/devshell-extension.json", import.meta.url),
            "utf8",
        );
        assert.ok(
            distText.includes('\n  "id": "browser"'),
            "dist manifest must be 2-space indented",
        );
        const dist = parseExtensionManifest(JSON.parse(distText) as unknown);
        assert.deepEqual(Object.keys(dist.extensions).sort(), expectedPoints);
        const compiled = validateCanonicalCapabilityObjectDescriptor(
            dist.extensions["capability.objects"]?.[0],
        );
        assert.deepEqual(compiled, browserCapabilityDescriptor);
        assert.equal(compiled.callable, true);
        assert.equal(compiled.handleMethods?.length, 14);
    });

    it("rejects activation with a clear error when database capability is missing", async () => {
        const { context } = await setupBrowser({ activateExt: false, withDb: false });
        await assert.rejects(
            activate(context),
            /Browser extension requires the "database" capability\./,
        );
    });

    it("accepts --profile and --instance in either order and enforces model --instance omission and owner gates", async () => {
        const { getBinding, registrationPoints } = await setupBrowser();
        assert.deepEqual(registrationPoints(), expectedPoints);

        const binding = getBinding<CodeObjectBinding>(capabilityObjects, "browser");
        const native = projectCapabilityObjectToCli(
            browserCapability.descriptor,
            binding,
            "native",
        );
        const model = projectCapabilityObjectToCli(browserCapability.descriptor, binding, "model");

        for (const argv of [
            ["--instance", "dev", "--profile", "work", "profile", "source"],
            ["--profile", "work", "--instance", "dev", "profile", "source"],
            ["--profile=work", "--instance=dev", "profile", "source"],
        ]) {
            assert.deepEqual(await native(argv, nativeCtx()), {
                kind: "json",
                value: { kind: "managed" },
            });
        }
        await assert.rejects(
            model(["--profile", "work", "--instance", "dev", "profile", "source"], modelCtx()),
            /omit --instance/u,
        );
        assert.deepEqual(await model(["--profile", "work", "profile", "source"], modelCtx()), {
            kind: "json",
            value: { kind: "managed" },
        });

        for (const argv of [
            ["runtime", "list"],
            ["credential", "clear"],
            ["profile", "delete"],
            ["profile", "source", "managed"],
        ]) {
            await assert.rejects(model(argv, modelCtx()), /Owner authority/u);
        }
        await assert.rejects(
            native(["--instance", "dev", "profile", "source"], nativeCtx({ localOwner: false })),
            /Owner authority/u,
        );
    });

    it("validates identity(target) in browser-frames and reports missing capabilities clearly", async () => {
        const { getBinding } = await setupBrowser();
        const viewer = getBinding<CodeObjectBinding>(capabilityObjects, "browser-viewer");
        const signal = new AbortController().signal;
        const webCtx = { ...codeCtx(signal), peer: "web" as const };
        const noopStream = { async close() {}, async send() {}, async write() {} };

        await assert.rejects(
            Promise.resolve(
                viewer.subscribe!(noopStream, { instance: "dev", profile: "../escape" }, webCtx),
            ),
            /Invalid browser profile name\./,
        );
        await assert.rejects(
            Promise.resolve(viewer.invoke("request", { op: "runtimes" }, webCtx)),
            /Browser extension requires the "instanceObserve" capability\./,
        );
        await assert.rejects(
            Promise.resolve(viewer.invoke("request", { op: "bundles" }, webCtx)),
            /Browser extension requires the "assets" capability\./,
        );
    });

    it("registers capability.objects binding for devshell.browser with profile handles and workspace check", async () => {
        const { getBinding } = await setupBrowser();
        const binding = getBinding<CodeObjectBinding>(capabilityObjects, "browser");
        const baseCtx = codeCtx(new AbortController().signal);

        assert.equal(await binding.invoke("createProfile", { name: "work" }, baseCtx), "work");
        const profiles = await binding.invoke("profiles", {}, baseCtx);
        assert.ok(Array.isArray(profiles) && profiles.includes("work"));

        for (const target of [
            "",
            " ",
            { profle: "work" },
            { profile: "" },
            { profile: null },
        ] as ExtensionJsonValue[]) {
            assert.throws(() => binding.openHandle!(target, baseCtx), TypeError);
        }
        const handleId = await binding.openHandle?.("work", baseCtx);
        assert.ok(typeof handleId === "string" && handleId.startsWith("browser_"));
        assert.deepEqual(await binding.invokeHandle?.(handleId, "source", {}, baseCtx), {
            kind: "managed",
        });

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
            Promise.resolve(binding.invoke("profiles", {}, { ...baseCtx, signal: aborted.signal })),
            /cancelled/u,
        );

        await binding.closeHandle?.(handleId);
        await assert.rejects(
            Promise.resolve(binding.invokeHandle?.(handleId, "source", {}, baseCtx)),
            /is not open\./u,
        );
    });

    it("registers browser.render-extract@1 typed service and dispatches render-extract to the helper", async () => {
        const ops: string[] = [];
        const expected = {
            finalUrl: "https://example.com/rendered",
            html: "<html><body><h1>Rendered</h1></body></html>",
            status: 200,
            text: "Rendered",
            title: "Example Rendered",
        };
        const { getBinding } = await setupBrowser({
            instances: ["local"],
            capabilities: {
                workerProcesses: {
                    start: async () =>
                        new FakeHelperProcess((msg, reply) => {
                            ops.push(msg.op);
                            if (msg.op === "open")
                                return reply({ id: msg.id, result: { active: 0, tabs: [] } });
                            if (msg.op === "render-extract")
                                return reply({ id: msg.id, result: expected });
                            reply({ id: msg.id, result: null });
                        }),
                },
            },
        });
        const binding = getBinding<CodeObjectBinding>(capabilityObjects, "browser");
        const svcCtx = codeCtx(new AbortController().signal, { instance: "local" });

        assert.deepEqual(
            await binding.invoke("renderExtract", { url: "https://example.com/" }, svcCtx),
            expected,
        );
        assert.deepEqual(ops, ["open", "render-extract"]);
        await assert.rejects(
            () =>
                Promise.resolve(
                    binding.invoke("renderExtract", { url: "file:///etc/passwd" }, svcCtx),
                ),
            /http\(s\) URL/u,
        );
    });

    it("supports GNU-style --instance ordering for runtime list, 2-positional runtime install, and defaultInstance omission", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-browser-bundle-"));
        tempDirs.push(dir);
        const bundleDir = join(dir, "bundle");
        await mkdir(bundleDir, { recursive: true });
        await writeFile(
            join(bundleDir, "runtime.json"),
            JSON.stringify({ executable: "bin/node" }),
        );

        const { getBinding } = await setupBrowser({
            instances: ["local"],
            capabilities: {
                assets: {
                    installBundle: async () => ({ directory: bundleDir, generation: "gen-2" }),
                    installDirectory: async () => ({ directory: bundleDir, generation: "gen-2" }),
                    listBundles: async () => [{ directory: bundleDir, generation: "gen-2" }],
                    projectBundle: async () => ({ transferredBytes: 1024 }),
                    removeBundle: async () => {},
                    resolveBundle: async (g) =>
                        g === "gen-2" ? { directory: bundleDir, generation: "gen-2" } : undefined,
                },
                workerProcesses: {
                    start: async () =>
                        new FakeHelperProcess((m, r) => r({ id: m.id, result: { ok: true } })),
                },
            },
        });
        const nativeCli = projectCapabilityObjectToCli(
            browserCapability.descriptor,
            getBinding<CodeObjectBinding>(capabilityObjects, "browser"),
            "native",
        );

        const leading = await nativeCli(["--instance", "local", "runtime", "list"], nativeCtx());
        assert.ok(
            leading.kind === "json" && Array.isArray(leading.value) && leading.value.length === 1,
        );
        assert.deepEqual(await nativeCli(["runtime", "list", "--instance", "other"], nativeCtx()), {
            kind: "json",
            value: [],
        });
        assert.equal(
            (await nativeCli(["profile", "list"], nativeCtx({ defaultInstance: "local" }))).kind,
            "json",
        );
        const installed = await nativeCli(
            ["runtime", "install", "box-b", bundleDir],
            nativeCtx({ defaultInstance: "local" }),
        );
        assert.equal(installed.kind, "json");
        assert.equal((installed.value as { generation: string }).generation, "gen-2");
    });

    it("scopes contextEnvironmentRetired to (instance, ctxId) while keeping Owner WebUI and other contexts alive", async () => {
        const procs = new Map<string, FakeHelperProcess>();
        const slowStarted = new Map<string, Deferred<void>>([
            ["ctx1", deferred()],
            ["ctx2", deferred()],
        ]);
        const releaseSlow = new Map<string, Deferred<void>>([
            ["ctx1", deferred()],
            ["ctx2", deferred()],
        ]);
        const { getBinding } = await setupBrowser({
            instances: ["box-a", "box-b"],
            capabilities: {
                workerProcesses: {
                    start: async (req) => {
                        const key = `${req.instance}:${(req.args?.[1] as { key?: string } | undefined)?.key ?? "default"}`;
                        const p = new FakeHelperProcess((m, r) => {
                            if (m.op === "cli" && Array.isArray(m.args) && m.args[0] === "eval") {
                                const tag = String(m.args[1] ?? "default");
                                slowStarted.get(tag)?.resolve();
                                const gate = releaseSlow.get(tag);
                                if (gate) {
                                    void gate.promise.then(() =>
                                        r({ id: m.id, result: { ok: tag } }),
                                    );
                                    return;
                                }
                            } else if (m.op === "cancel") {
                                return r({
                                    error: "Browser request cancelled before execution.",
                                    id: (m.args as { id: number }).id,
                                });
                            }
                            r({ id: m.id, result: { active: 0, tabs: [] } });
                        });
                        procs.set(key, p);
                        return p;
                    },
                },
            },
        });
        const viewer = getBinding<CodeObjectBinding>(capabilityObjects, "browser-viewer");
        const binding = getBinding<CodeObjectBinding>(capabilityObjects, "browser");
        const model = projectCapabilityObjectToCli(browserCapability.descriptor, binding, "model");
        const signal = new AbortController().signal;
        const webCtx = (ctxId?: string) => ({
            ...codeCtx(signal, ctxId === undefined ? {} : { ctxId }),
            peer: "web" as const,
        });
        const noopStream = { async close() {}, async send() {}, async write() {} };

        await viewer.invoke(
            "request",
            { args: ["open"], instance: "box-a", op: "command", profile: "default" },
            webCtx(),
        );
        const ownerStream = viewer.subscribe!(
            noopStream,
            { instance: "box-a", profile: "default" },
            webCtx(),
        );
        const ctx1Stream = viewer.subscribe!(
            noopStream,
            { instance: "box-a", profile: "default" },
            webCtx("ctx-1"),
        );
        await model(
            ["--profile", "isolated", "open"],
            modelCtx({ ctxId: "ctx-1", instance: "box-a", signal }),
        );
        await model(["open"], modelCtx({ ctxId: "ctx-1", instance: "box-b", signal }));
        const ctx1Handle = await binding.openHandle!(
            "default",
            codeCtx(signal, {
                ctxId: "ctx-1",
                instance: "box-a",
                parentCallId: "c1",
                requestId: "r1",
            }),
        );
        const ctx2Handle = await binding.openHandle!(
            "default",
            codeCtx(signal, {
                ctxId: "ctx-2",
                instance: "box-a",
                parentCallId: "c2",
                requestId: "r2",
            }),
        );

        const ctx1InFlight = model(
            ["eval", "ctx1"],
            modelCtx({ ctxId: "ctx-1", instance: "box-a", signal }),
        );
        const ctx2InFlight = model(
            ["eval", "ctx2"],
            modelCtx({ ctxId: "ctx-2", instance: "box-a", signal }),
        );
        await Promise.all([slowStarted.get("ctx1")!.promise, slowStarted.get("ctx2")!.promise]);

        await contextEnvironmentRetired({ ctxId: "ctx-1", instance: "box-a", reason: "expired" });
        await ctx1Stream;
        await assert.rejects(ctx1InFlight, /cancelled/u);
        await assert.rejects(
            Promise.resolve(
                binding.invokeHandle!(
                    ctx1Handle,
                    "source",
                    {},
                    codeCtx(signal, {
                        ctxId: "ctx-1",
                        instance: "box-a",
                        parentCallId: "c3",
                        requestId: "r3",
                    }),
                ),
            ),
            /is not open\./u,
        );
        assert.equal(procs.get("box-a:isolated")?.closed, true);
        assert.equal(procs.get("box-a:default")?.closed, false);
        assert.equal(procs.get("box-b:default")?.closed, false);

        releaseSlow.get("ctx2")!.resolve();
        assert.deepEqual(await ctx2InFlight, { kind: "json", value: { ok: "ctx2" } });
        assert.deepEqual(
            await binding.invokeHandle!(
                ctx2Handle,
                "source",
                {},
                codeCtx(signal, {
                    ctxId: "ctx-2",
                    instance: "box-a",
                    parentCallId: "c4",
                    requestId: "r4",
                }),
            ),
            { kind: "managed" },
        );

        await instanceGenerationRetired({ instance: "box-a" });
        await ownerStream;
        assert.equal(procs.get("box-a:default")?.closed, true);
        assert.equal(procs.get("box-b:default")?.closed, false);
    });

    it("enforces URL/SSRF guards, renderExtract owner checks, and browser.exec restrictions", async () => {
        const receivedOps: Array<{ args: unknown; op: string }> = [];
        const { getBinding } = await setupBrowser({
            instances: ["dev"],
            capabilities: {
                workerProcesses: {
                    start: async () =>
                        new FakeHelperProcess((msg, reply) => {
                            receivedOps.push({ args: msg.args, op: msg.op });
                            reply({
                                id: msg.id,
                                result:
                                    msg.op === "render-extract"
                                        ? {
                                              finalUrl: "https://example.com/",
                                              html: "<html>ok</html>",
                                              status: 200,
                                              text: "ok",
                                              title: "ok",
                                          }
                                        : { active: 0, tabs: [] },
                            });
                        }),
                },
            },
        });
        const binding = getBinding<CodeObjectBinding>(capabilityObjects, "browser");
        const signal = new AbortController().signal;
        const mCtx = codeCtx(signal, { instance: "dev" });

        // Block non-http(s) and private/metadata URLs in open, goto, renderExtract
        for (const badUrl of [
            "file:///etc/passwd",
            "chrome://settings",
            "javascript:alert(1)",
            "http://127.0.0.1:8080/",
            "http://[::1]:8080/",
            "http://localhost:3000/",
            "http://localhost.:3000/",
            "http://sub.localhost./",
            "http://169.254.169.254/latest/meta-data/",
            "http://metadata.google.internal/",
            "http://metadata.google.internal./",
            "http://[64:ff9b::127.0.0.1]/",
        ]) {
            await assert.rejects(
                () => Promise.resolve(binding.invoke("open", { url: badUrl }, mCtx)),
                /http\(s\) URL|private or reserved|localhost|metadata/u,
                `expected open to block ${badUrl}`,
            );
            await assert.rejects(
                () => Promise.resolve(binding.invoke("goto", { url: badUrl }, mCtx)),
                /http\(s\) URL|private or reserved|localhost|metadata/u,
                `expected goto to block ${badUrl}`,
            );
            await assert.rejects(
                () => Promise.resolve(binding.invoke("renderExtract", { url: badUrl }, mCtx)),
                /http\(s\) URL|private or reserved|localhost|metadata/u,
                `expected renderExtract to block ${badUrl}`,
            );
        }

        // Model caller cannot bypass SSRF by passing allowPrivateHosts on renderExtract
        await assert.rejects(
            () =>
                Promise.resolve(
                    binding.invoke(
                        "renderExtract",
                        { allowPrivateHosts: ["127.0.0.1"], url: "http://127.0.0.1:8080/" },
                        mCtx,
                    ),
                ),
            /private or reserved/u,
        );

        // Native non-owner is rejected on renderExtract
        await assert.rejects(
            () =>
                Promise.resolve(
                    binding.invoke(
                        "renderExtract",
                        { url: "https://example.com/" },
                        { ...mCtx, audience: "native", localOwner: false },
                    ),
                ),
            /Owner authority/u,
        );

        // browser.exec blocks run-code, upload, state-save, state-load, --config, and file path flags for models
        for (const blockedArgv of [
            ["run-code", "async () => {}"],
            ["upload", "/etc/passwd"],
            ["state-save", "/tmp/cookies.json"],
            ["state-load", "/tmp/cookies.json"],
            ["screenshot", "--config", "/tmp/evil.json"],
            ["screenshot", "--config=/tmp/evil.json"],
            ["screenshot", "--filename=/tmp/out.png"],
            ["screenshot", "--filename", "out.png"],
            ["screenshot", "-f", "out.png"],
            ["screenshot", "-f=out.png"],
            ["screenshot", "-f/tmp/out.png"],
            ["screenshot", "-o", "/tmp/out.png"],
            ["screenshot", "--output=/tmp/out.png"],
            ["tab-select", "-1"],
            ["tab-close", "abc"],
        ]) {
            await assert.rejects(
                () => Promise.resolve(binding.invoke("exec", { args: blockedArgv }, mCtx)),
                /not permitted|non-negative integer/u,
                `expected exec to block ${JSON.stringify(blockedArgv)}`,
            );
        }

        // Owners are also blocked from --config and unsafe -f paths
        const ownerCtx = { ...mCtx, audience: "native" as const, localOwner: true };
        for (const ownerBlockedArgv of [
            ["screenshot", "--config", "/tmp/evil.json"],
            ["screenshot", "--config=/tmp/evil.json"],
            ["screenshot", "-f", "/tmp/out.png"],
            ["screenshot", "-f=../out.png"],
            ["screenshot", "-f/tmp/out.png"],
        ]) {
            await assert.rejects(
                () => Promise.resolve(binding.invoke("exec", { args: ownerBlockedArgv }, ownerCtx)),
                /not permitted|safe file name/u,
                `expected owner exec to block ${JSON.stringify(ownerBlockedArgv)}`,
            );
        }

        // Nothing should have spawned a helper process yet because all above failed validation!
        assert.equal(receivedOps.length, 0);
    });

    it("allows empty string in browser.fill to clear input fields", async () => {
        const cliCalls: unknown[] = [];
        const { getBinding } = await setupBrowser({
            instances: ["dev"],
            capabilities: {
                workerProcesses: {
                    start: async () =>
                        new FakeHelperProcess((msg, reply) => {
                            if (msg.op === "cli") cliCalls.push(msg.args);
                            reply({ id: msg.id, result: { active: 0, tabs: [] } });
                        }),
                },
            },
        });
        const binding = getBinding<CodeObjectBinding>(capabilityObjects, "browser");
        const mCtx = codeCtx(new AbortController().signal, { instance: "dev" });

        await binding.invoke("open", {}, mCtx);
        await binding.invoke("fill", { ref: "e4", text: "" }, mCtx);
        const handleId = await binding.openHandle?.("default", mCtx);
        await binding.invokeHandle?.(handleId!, "fill", { ref: "e5", text: "" }, mCtx);
        await binding.closeHandle?.(handleId!);

        assert.deepEqual(cliCalls, [
            ["fill", "e4", ""],
            ["fill", "e5", ""],
        ]);
    });
});
