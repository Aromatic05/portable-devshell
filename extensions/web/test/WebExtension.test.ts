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
    parseCapabilityCliArgs,
    projectCapabilityObjectToCli,
    validateCanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
import type { CodeObjectBinding } from "@portable-devshell/extension/code";
import type {
    ExtensionDatabaseConnection,
    ExtensionSqlRow,
    ExtensionSqlValue,
} from "@portable-devshell/extension/database";
import type { ExtensionWorkerProcess } from "@portable-devshell/extension/worker";

import { WebStore } from "../src/Store.js";
import { webCapability, webCapabilityDescriptor } from "../src/WebCapability.js";
import { WireDecoder, decodeMessage, encodeMessage } from "../src/Wire.js";
import { activate, contextEnvironmentRetired, deactivate } from "../src/index.js";

const tempDirs: string[] = [];
afterEach(async () => {
    await deactivate();
    while (tempDirs.length > 0)
        await rm(tempDirs.pop()!, { force: true, recursive: true }).catch(() => undefined);
});

function createSqliteConnection(): ExtensionDatabaseConnection {
    const db = new DatabaseSync(":memory:");
    const conn: ExtensionDatabaseConnection = {
        all: async <T extends ExtensionSqlRow>(sql: string, p: readonly ExtensionSqlValue[] = []) =>
            db.prepare(sql).all(...(p as SQLInputValue[])) as T[],
        close: async () => {
            db.close();
        },
        exec: async (sql) => {
            db.exec(sql);
        },
        get: async <T extends ExtensionSqlRow>(sql: string, p: readonly ExtensionSqlValue[] = []) =>
            db.prepare(sql).get(...(p as SQLInputValue[])) as T | undefined,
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
    };
    return conn;
}

class FakeHelperProcess implements ExtensionWorkerProcess {
    readonly #incoming: (Uint8Array | undefined)[] = [];
    readonly #waiters: ((chunk: Uint8Array | undefined) => void)[] = [];
    readonly #decoder = new WireDecoder();
    closed = false;

    constructor(
        private readonly handler: (
            message: { args: unknown; id: number; op: string },
            reply: (value: unknown) => void,
        ) => void,
    ) {}

    reply(value: unknown): void {
        if (this.closed) return;
        const bytes = encodeMessage(value);
        const w = this.#waiters.shift();
        if (w) w(bytes);
        else this.#incoming.push(bytes);
    }
    async read(): Promise<Uint8Array | undefined> {
        if (this.#incoming.length > 0) return this.#incoming.shift();
        return this.closed ? undefined : new Promise((r) => this.#waiters.push(r));
    }
    async write(bytes: Uint8Array): Promise<void> {
        for (const rec of this.#decoder.push(bytes)) {
            this.handler(decodeMessage(rec) as { args: unknown; id: number; op: string }, (v) =>
                this.reply(v),
            );
        }
    }
    async finish(): Promise<void> {}
    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        while (this.#waiters.length > 0) this.#waiters.shift()!(undefined);
    }
}

const makeArtifact = (
    id: string,
    kind = "directory",
    path = `/var/devshell/artifacts/bundles/${id}`,
) => ({
    artifactId: id,
    blake3: "abc123",
    bytes: 2048,
    createdAtMs: 1000,
    expiresAtMs: 999999,
    fileCount: 4,
    kind,
    path,
});

const makeSecrets = (entries: Record<string, string>): ExtensionCapabilities["secrets"] => ({
    get: async (key) => {
        const utf8 = entries[key];
        return utf8 === undefined
            ? undefined
            : {
                  base64: Buffer.from(utf8).toString("base64"),
                  key,
                  metadata: {
                      bytes: utf8.length,
                      createdAtMs: 1,
                      key,
                      persistence: "persistent",
                      scope: "extension:web",
                      updatedAtMs: 1,
                      visibility: "model-hidden",
                  },
                  utf8,
              };
    },
    has: async (key) => key in entries,
    list: async () => [],
});

const makeFetchStage = (rendered: boolean) => ({
    files: ["index.md", "meta.json", "content.md", "source/original.html"],
    meta: {
        cached: false,
        contentType: rendered ? "text/html; charset=utf-8" : "text/html",
        fetchedAt: rendered ? "2026-12-06T00:00:01.000Z" : "2026-12-06T00:00:00.000Z",
        files: ["index.md", "meta.json", "content.md", "source/original.html"],
        finalUrl: "https://spa.example/",
        markdownBytes: rendered ? 150 : 20,
        needsBrowser: !rendered,
        ...(rendered ? {} : { needsBrowserReason: "SPA root detected" }),
        outline: rendered ? [{ level: 1, text: "Hydrated SPA" }] : [],
        parser: rendered ? "readability+turndown" : "dom+turndown",
        redirects: [],
        renderedByBrowser: rendered,
        sourceBytes: rendered ? 200 : 120,
        status: 200,
        title: rendered ? "Hydrated SPA" : "App",
        url: "https://spa.example/",
    },
    stagingPath: rendered ? "/tmp/staging/rendered-spa" : "/tmp/staging/raw-spa",
});

const makeSearchStage = (backend: string, query: string, stagingPath: string) => ({
    files: ["index.md", "meta.json", "results.json", "results.md"],
    meta: {
        attempts: [{ backend, count: 1, durationMs: 12, ok: true }],
        backend,
        fetchedAt: "2026-12-06T00:00:02.000Z",
        query,
        resultCount: 1,
    },
    results: [
        {
            domain: "example.com",
            rank: 1,
            snippet: "Result snippet",
            source: backend,
            title: "Result 1",
            url: "https://example.com/1",
        },
    ],
    stagingPath,
});

const makeCodeCtx = (
    audience: "model" | "native",
    requestId: string,
    signal = new AbortController().signal,
) => ({
    audience,
    instance: "local",
    localOwner: audience === "native",
    parentCallId: `call-${requestId}`,
    requestId,
    signal,
});

const makeModelCliCtx = (signal: AbortSignal, instance = "local", requestId = "req-m") => ({
    context: { instanceReference: async () => undefined },
    instance,
    requestId,
    signal,
    workspace: "/repo",
});

async function setupWebExt(
    prefix: string,
    opts: {
        caps: (conn: ExtensionDatabaseConnection, dir: string) => ExtensionCapabilities;
        configValues?: Record<string, ExtensionJsonValue>;
        seedRuntime?: boolean;
    },
) {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    const conn = createSqliteConnection();
    const store = new WebStore(conn);
    if (opts.seedRuntime !== false) {
        await store.initialize();
        await store.setRuntime({ executable: "bin/node", generation: "gen-1", instance: "local" });
    }
    const regs = new Map<string, Map<string, unknown>>();
    const configValues = opts.configValues ?? {};
    const context: ExtensionContext = {
        capabilities: opts.caps(conn, dir),
        config: {
            get: async (p) => configValues[p],
            onChange: () => () => undefined,
            update: async () => undefined,
        },
        generation: "gen-1",
        id: "web",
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
            let bucket = regs.get(point.id);
            if (!bucket) regs.set(point.id, (bucket = new Map()));
            bucket.set(id, binding);
        },
        version: "0.1.0",
    };
    await activate(context);
    const binding = regs.get(capabilityObjects.id)?.get("web") as CodeObjectBinding;
    assert.ok(binding !== undefined);
    return {
        binding,
        dir,
        modelCli: projectCapabilityObjectToCli(webCapability.descriptor, binding, "model"),
        nativeCli: projectCapabilityObjectToCli(webCapability.descriptor, binding, "native"),
        registrationPoints: () => [...regs.keys()].sort(),
        store,
    };
}

describe("Web Extension manifest and CLI parsers", () => {
    it("declares capability.objects stub in devshell-extension.json and compiled descriptor in dist/devshell-extension.json", async () => {
        const [sourceText, distText] = await Promise.all([
            readFile(new URL("../devshell-extension.json", import.meta.url), "utf8"),
            readFile(new URL("../dist/devshell-extension.json", import.meta.url), "utf8"),
        ]);
        for (const text of [sourceText, distText]) {
            assert.ok(text.includes('\n  "id": "web"'), "manifest must be 2-space indented");
        }
        const manifest = parseExtensionManifest(JSON.parse(sourceText) as unknown);
        assert.deepEqual(
            [manifest.id, manifest.activation, manifest.optionalExtensionDependencies],
            ["web", "lazy", { browser: "^0.2.0" }],
        );
        for (const cap of ["secrets", "objects", "artifacts", "worker.process"] as const) {
            assert.ok(manifest.capabilities.includes(cap));
        }
        assert.deepEqual(
            manifest.secrets?.slots.map((s) => s.key),
            ["BRAVE_API_KEY", "GITHUB_TOKEN", "EXA_API_KEY", "SEARXNG_URL"],
        );
        assert.deepEqual(Object.keys(manifest.extensions).sort(), [
            "capability.objects",
            "skill.entries",
        ]);
        assert.deepEqual(manifest.extensions["capability.objects"], [{ id: "web" }]);

        const distManifest = parseExtensionManifest(JSON.parse(distText) as unknown);
        assert.deepEqual(Object.keys(distManifest.extensions).sort(), [
            "capability.objects",
            "skill.entries",
        ]);
        assert.deepEqual(
            validateCanonicalCapabilityObjectDescriptor(
                distManifest.extensions["capability.objects"]?.[0],
            ),
            webCapabilityDescriptor,
        );
    });

    it("parses positional search, fetch, and repo CLI arguments via capability projection", () => {
        const methodOf = (name: string) =>
            webCapability.descriptor.methods.find((m) => m.name === name)!;
        for (const [name, argv, expected] of [
            [
                "search",
                ["rust", "landlock", "--limit", "5", "--domain", "kernel.org"],
                { domains: ["kernel.org"], limit: 5, query: "rust landlock" },
            ],
            [
                "fetch",
                ["https://arxiv.org/abs/2301.00001", "--format=pdf", "--no-cache"],
                { format: "pdf", noCache: true, url: "https://arxiv.org/abs/2301.00001" },
            ],
            [
                "repo",
                ["owner/repo", "how", "does", "routing", "work", "--artifact"],
                { asArtifact: true, question: "how does routing work", repo: "owner/repo" },
            ],
        ] as const) {
            assert.deepEqual(
                parseCapabilityCliArgs([...argv], methodOf(name), `web ${name}`),
                expected,
            );
        }
    });
});

describe("Web Extension Control orchestration", () => {
    it("commits directory artifacts, injects secrets in-memory, uses browser fallback, and enforces owner gates", async () => {
        const helperRequests: Array<{ args: unknown; op: string }> = [];
        const committed: Array<{ kind?: string; stagingPath?: string }> = [];
        let browserAvailable = true;
        const browserCalls: Array<{ input: unknown; method: string; path: string }> = [];

        const { binding, modelCli, nativeCli, registrationPoints } = await setupWebExt(
            "devshell-web-ext-",
            {
                caps: (conn) => ({
                    artifacts: {
                        commitDirectory: async (input: { kind?: string; stagingPath?: string }) => {
                            committed.push({ kind: input.kind, stagingPath: input.stagingPath });
                            return makeArtifact(`art-${committed.length}`, input.kind);
                        },
                    } as unknown as ExtensionCapabilities["artifacts"],
                    database: { open: async () => conn },
                    objects: {
                        has: async () => browserAvailable,
                        invoke: async (input) => {
                            browserCalls.push({
                                input: input.input,
                                method: input.method,
                                path: input.path,
                            });
                            return {
                                finalUrl: "https://spa.example/",
                                html: "<html><body><h1>Hydrated SPA</h1><p>Full content</p></body></html>",
                                status: 200,
                                text: "Hydrated SPA Full content",
                                title: "Hydrated SPA",
                            };
                        },
                    },
                    secrets: makeSecrets({ BRAVE_API_KEY: "brave-secret-123" }),
                    workerProcesses: {
                        start: async () =>
                            new FakeHelperProcess((msg, reply) => {
                                helperRequests.push({ args: msg.args, op: msg.op });
                                const table: Record<string, unknown> = {
                                    fetch: makeFetchStage(false),
                                    probe: { capabilities: ["fetch", "search", "repo"] },
                                    search: makeSearchStage(
                                        "brave",
                                        "devshell",
                                        "/tmp/staging/search-1",
                                    ),
                                    "stage-rendered-html": makeFetchStage(true),
                                };
                                reply({ id: msg.id, result: table[msg.op] ?? null });
                            }),
                    },
                }),
            },
        );

        assert.deepEqual(registrationPoints(), ["capability.objects", "skill.entries"]);
        const signal = new AbortController().signal;
        const modelCodeCtx = makeCodeCtx("model", "req-1", signal);

        const fetchEnv = (await binding.invoke(
            "fetch",
            { url: "https://spa.example/" },
            modelCodeCtx,
        )) as Record<string, unknown>;
        assert.deepEqual(
            [browserCalls.length, browserCalls[0]?.path, browserCalls[0]?.method],
            [1, "/instances/local/browser", "renderExtract"],
        );
        assert.deepEqual(
            {
                artifactId: fetchEnv.artifactId,
                indexPath: fetchEnv.indexPath,
                path: fetchEnv.path,
                renderedByBrowser: fetchEnv.renderedByBrowser,
            },
            {
                artifactId: "art-1",
                indexPath: "/var/devshell/artifacts/bundles/art-1/index.md",
                path: "/var/devshell/artifacts/bundles/art-1",
                renderedByBrowser: true,
            },
        );
        assert.equal(committed[0]?.stagingPath, "/tmp/staging/rendered-spa");

        browserAvailable = false;
        const degraded = (await binding.invoke(
            "fetch",
            { url: "https://spa.example/" },
            modelCodeCtx,
        )) as Record<string, unknown>;
        assert.deepEqual([degraded.renderedByBrowser, degraded.needsBrowser], [false, true]);
        assert.match(String(degraded.browserFallbackNote ?? ""), /optional browser extension/u);

        const searchEnv = (await modelCli(
            ["search", "devshell"],
            makeModelCliCtx(signal, "local", "req-3"),
        )) as { kind: string; value: Record<string, unknown> };
        assert.deepEqual([searchEnv.kind, searchEnv.value.backend], ["json", "brave"]);
        assert.equal(JSON.stringify(searchEnv).includes("brave-secret-123"), false);
        assert.equal(
            (
                helperRequests.find((r) => r.op === "search")?.args as {
                    secrets?: Record<string, string>;
                }
            )?.secrets?.BRAVE_API_KEY,
            "brave-secret-123",
        );

        await assert.rejects(
            () => modelCli(["runtime", "list"], makeModelCliCtx(signal, "local", "req-4")),
            /Unknown web subcommand/u,
        );
        await assert.rejects(
            async () => await binding.invoke("clearCache", {}, modelCodeCtx),
            (err: unknown) =>
                err instanceof Error &&
                /Owner authority/u.test(err.message) &&
                (err as { code?: string }).code === "control.ownerAccessDenied",
        );
        for (const [argv, reqId] of [
            [["runtime", "list"], "req-4b"],
            [["status", "--instance", "local"], "req-4c"],
        ] as const) {
            await assert.rejects(
                () => nativeCli([...argv], { localOwner: false, requestId: reqId, signal }),
                /Owner authority/u,
            );
        }

        const ownerOpts = (requestId: string, extra?: Record<string, unknown>) => ({
            localOwner: true,
            requestId,
            signal,
            ...extra,
        });
        assert.equal((await nativeCli(["runtime", "list"], ownerOpts("req-5"))).kind, "json");
        const filteredLeading = await nativeCli(
            ["--instance", "local", "runtime", "list"],
            ownerOpts("req-6"),
        );
        assert.ok(
            filteredLeading.kind === "json" &&
                Array.isArray(filteredLeading.value) &&
                filteredLeading.value.length === 1,
        );
        assert.deepEqual(
            await nativeCli(["runtime", "list", "--instance", "other"], ownerOpts("req-7")),
            { kind: "json", value: [] },
        );
        await assert.rejects(
            () => nativeCli(["--instance", "local", "config", "list"], ownerOpts("req-8")),
            /global across instances/u,
        );

        const updatedCfg = await nativeCli(
            ["config", "set", "defaultBrowserFallback", "false"],
            ownerOpts("req-8b", { defaultInstance: "local" }),
        );
        assert.equal(updatedCfg.kind, "json");
        assert.equal(
            (updatedCfg.value as { defaultBrowserFallback: boolean }).defaultBrowserFallback,
            false,
        );

        const doctor = (await nativeCli(
            ["doctor"],
            ownerOpts("req-9", { defaultInstance: "local" }),
        )) as { kind: string; value: Record<string, unknown> };
        assert.deepEqual(
            [
                doctor.kind,
                doctor.value.ready,
                doctor.value.instance,
                JSON.stringify(doctor.value).includes("brave-secret-123"),
                (doctor.value.secrets as Record<string, boolean>).BRAVE_API_KEY,
            ],
            ["json", true, "local", false, true],
        );

        const status = (await nativeCli(
            ["status", "--instance", "local"],
            ownerOpts("req-10"),
        )) as { kind: string; value: Record<string, unknown> };
        assert.deepEqual(
            [status.kind, status.value.ready, status.value.instance],
            ["json", true, "local"],
        );
    });

    it("auto-projects a cached runtime bundle on demand for an unbound instance", async () => {
        const projectedTargets: string[] = [];
        let bundleDir = "";
        const { modelCli, nativeCli } = await setupWebExt("devshell-web-autoproject-", {
            caps: (conn, dir) => {
                bundleDir = join(dir, "bundle");
                return {
                    artifacts: {
                        commitDirectory: async (input: { instance: string; kind: string }) => ({
                            ...makeArtifact("art-auto", input.kind),
                            instance: input.instance,
                        }),
                    } as unknown as ExtensionCapabilities["artifacts"],
                    assets: {
                        installBundle: async () => ({
                            directory: bundleDir,
                            generation: "gen-cached",
                        }),
                        installDirectory: async () => ({
                            directory: bundleDir,
                            generation: "gen-cached",
                        }),
                        listBundles: async () => [
                            { directory: bundleDir, generation: "gen-cached" },
                        ],
                        projectBundle: async (input) => {
                            projectedTargets.push(input.target.instance);
                            return { transferredBytes: 4096 };
                        },
                        removeBundle: async () => {},
                        resolveBundle: async (g) =>
                            g === "gen-cached"
                                ? { directory: bundleDir, generation: "gen-cached" }
                                : undefined,
                    },
                    database: { open: async () => conn },
                    workerProcesses: {
                        start: async (input) => {
                            if (
                                Array.isArray(input.args) &&
                                JSON.stringify(input.args).includes('"probe"') &&
                                projectedTargets.length === 0
                            ) {
                                throw new Error("not projected yet");
                            }
                            return new FakeHelperProcess((msg, reply) => {
                                if (msg.op === "probe")
                                    return reply({ id: msg.id, result: { ok: true } });
                                if (msg.op === "search")
                                    return reply({
                                        id: msg.id,
                                        result: makeSearchStage("exa", "test", "/tmp/staging/auto"),
                                    });
                                reply({ id: msg.id, result: null });
                            });
                        },
                    },
                };
            },
            seedRuntime: false,
        });
        await mkdir(bundleDir, { recursive: true });
        await writeFile(
            join(bundleDir, "runtime.json"),
            JSON.stringify({ executable: "bin/node" }),
        );

        const signal = new AbortController().signal;
        const searchRes = (await modelCli(
            ["search", "auto-project"],
            makeModelCliCtx(signal, "second-box", "req-auto-1"),
        )) as { kind: string; value: Record<string, unknown> };
        assert.deepEqual(
            [searchRes.kind, searchRes.value.artifactId, projectedTargets],
            ["json", "art-auto", ["second-box"]],
        );
        const installed = await nativeCli(["runtime", "install", "third-box", bundleDir], {
            defaultInstance: "local",
            localOwner: true,
            requestId: "req-auto-2",
            signal,
        });
        assert.equal(installed.kind, "json");
        assert.equal((installed.value as { generation: string }).generation, "gen-cached");
    });

    it("enforces SSRF check-url before browser render and on redirected finalUrl", async () => {
        const checkCalls: Array<{ allowPrivateHosts: unknown; url: unknown }> = [];
        let browserInvocations = 0;
        let nextFinalUrl = "https://public.example/";

        const { binding } = await setupWebExt("devshell-web-ssrf-browser-", {
            caps: (conn) => ({
                artifacts: {
                    commitDirectory: async (input: { instance: string; kind: string }) => ({
                        ...makeArtifact("art-ssrf", input.kind),
                        instance: input.instance,
                    }),
                } as unknown as ExtensionCapabilities["artifacts"],
                database: { open: async () => conn },
                objects: {
                    has: async () => true,
                    invoke: async () => {
                        browserInvocations += 1;
                        return {
                            finalUrl: nextFinalUrl,
                            html: "<html><body>ok</body></html>",
                            status: 200,
                            title: "ok",
                        };
                    },
                },
                workerProcesses: {
                    start: async () =>
                        new FakeHelperProcess((msg, reply) => {
                            if (msg.op === "probe")
                                return reply({
                                    id: msg.id,
                                    result: { capabilities: ["check-url"] },
                                });
                            if (msg.op === "check-url") {
                                const args = msg.args as {
                                    allowPrivateHosts: string[];
                                    url: string;
                                };
                                checkCalls.push(args);
                                if (
                                    args.url.includes("127.0.0.1") ||
                                    args.url.includes("169.254.169.254")
                                ) {
                                    return reply({
                                        error: `Blocked private or reserved IP address: ${args.url}`,
                                        id: msg.id,
                                    });
                                }
                                return reply({ id: msg.id, result: { ok: true } });
                            }
                            reply({
                                id: msg.id,
                                result:
                                    msg.op === "stage-rendered-html" ? makeFetchStage(true) : null,
                            });
                        }),
                },
            }),
        });
        const ctx = makeCodeCtx("model", "req-ssrf");

        await assert.rejects(
            async () =>
                await binding.invoke(
                    "fetch",
                    { render: "browser", url: "http://127.0.0.1:8787/secret" },
                    ctx,
                ),
            /Blocked private or reserved IP/u,
        );
        assert.deepEqual([browserInvocations, checkCalls.length], [0, 1]);

        nextFinalUrl = "http://169.254.169.254/latest/meta-data/";
        await assert.rejects(
            async () =>
                await binding.invoke(
                    "fetch",
                    { render: "browser", url: "https://public.example/redirect" },
                    ctx,
                ),
            /Blocked private or reserved IP/u,
        );
        assert.equal(browserInvocations, 1);
        assert.deepEqual(
            checkCalls.slice(1).map((e) => e.url),
            ["https://public.example/redirect", "http://169.254.169.254/latest/meta-data/"],
        );

        nextFinalUrl = "https://public.example/ok";
        const ok = (await binding.invoke(
            "fetch",
            { render: "browser", url: "https://public.example/ok" },
            ctx,
        )) as Record<string, unknown>;
        assert.equal(ok.renderedByBrowser, true);
    });

    it("passes allowPrivateHosts to browser.renderExtract, cleans up staging on commit failure, reports EXA_API_KEY, and validates settings", async () => {
        const cleanupPaths: string[] = [];
        const browserInputs: unknown[] = [];

        const { binding, store } = await setupWebExt("devshell-web-hardening-", {
            caps: (conn) => ({
                artifacts: {
                    commitDirectory: async () => {
                        throw new Error("disk full");
                    },
                } as unknown as ExtensionCapabilities["artifacts"],
                database: { open: async () => conn },
                objects: {
                    has: async () => true,
                    invoke: async (call) => {
                        browserInputs.push(call.input);
                        return {
                            finalUrl: "https://spa.example/",
                            html: "<html><body>ok</body></html>",
                            status: 200,
                            title: "ok",
                        };
                    },
                },
                secrets: makeSecrets({ EXA_API_KEY: "exa-secret" }),
                workerProcesses: {
                    start: async () =>
                        new FakeHelperProcess((msg, reply) => {
                            if (msg.op === "staging-cleanup") {
                                cleanupPaths.push(
                                    (msg.args as { stagingPath: string }).stagingPath,
                                );
                                return reply({ id: msg.id, result: { cleaned: true } });
                            }
                            const table: Record<string, unknown> = {
                                "check-url": { ok: true },
                                probe: { ok: true },
                                "stage-rendered-html": makeFetchStage(true),
                            };
                            reply({ id: msg.id, result: table[msg.op] ?? null });
                        }),
                },
            }),
        });

        for (const [k, v] of [
            ["artifactTtlSeconds", Number.NaN],
            ["artifactTtlSeconds", 10],
            ["defaultBrowserFallback", "nope"],
            ["allowPrivateHosts", [""]],
            ["searxngUrl", "ftp://bad.example"],
        ] as const) {
            await assert.rejects(() => store.setSetting(k, v), TypeError);
        }
        await store.setSetting("allowPrivateHosts", ["internal.example"]);

        const ownerCtx = makeCodeCtx("native", "req-h");
        await assert.rejects(
            async () =>
                await binding.invoke(
                    "fetch",
                    { render: "browser", url: "https://spa.example/" },
                    ownerCtx,
                ),
            /disk full/u,
        );
        assert.deepEqual(cleanupPaths, ["/tmp/staging/rendered-spa"]);
        assert.deepEqual((browserInputs[0] as { allowPrivateHosts?: string[] }).allowPrivateHosts, [
            "internal.example",
        ]);

        for (const op of ["status", "doctor"] as const) {
            const res = (await binding.invoke(op, {}, ownerCtx)) as {
                secrets: Record<string, boolean>;
            };
            assert.equal(res.secrets.EXA_API_KEY, true);
        }
        for (const [key, value] of [
            ["defaultBrowserFallback", "invalid-bool"],
            ["artifactTtlSeconds", "not-a-number"],
        ]) {
            await assert.rejects(
                async () => await binding.invoke("configSet", { key, value }, ownerCtx),
                TypeError,
            );
        }
    });

    it("hits browser render cache via fetch-cache-get, uses updated renderExtract error name, and closes session on contextEnvironmentRetired", async () => {
        let browserAvailable = false;
        let browserCalls = 0;
        let cachedStage: unknown = null;
        let helperProc: FakeHelperProcess | undefined;
        const { binding } = await setupWebExt("devshell-web-ctx-retire-", {
            caps: (conn) => ({
                artifacts: {
                    commitDirectory: async (input: { kind: string }) =>
                        makeArtifact("art-b", input.kind),
                } as unknown as ExtensionCapabilities["artifacts"],
                database: { open: async () => conn },
                objects: {
                    has: async () => browserAvailable,
                    invoke: async () => {
                        browserCalls += 1;
                        return {
                            finalUrl: "https://spa.example/",
                            html: "<html><body>ok</body></html>",
                            status: 200,
                            title: "ok",
                        };
                    },
                },
                workerProcesses: {
                    start: async () => {
                        helperProc = new FakeHelperProcess((msg, reply) => {
                            if (msg.op === "fetch-cache-get")
                                return reply({ id: msg.id, result: cachedStage });
                            if (msg.op === "check-url" || msg.op === "probe")
                                return reply({ id: msg.id, result: { ok: true } });
                            reply({ id: msg.id, result: null });
                        });
                        return helperProc;
                    },
                },
            }),
        });
        const ctx = { ...makeCodeCtx("model", "req-ctx"), ctxId: "ctx-1" };
        await assert.rejects(
            async () =>
                await binding.invoke(
                    "fetch",
                    { render: "browser", url: "https://spa.example/" },
                    ctx,
                ),
            /browser\.renderExtract is unavailable/u,
        );
        cachedStage = {
            ...makeFetchStage(true),
            meta: { ...makeFetchStage(true).meta, cached: true },
        };
        browserAvailable = true;
        const hit = (await binding.invoke(
            "fetch",
            { render: "browser", url: "https://spa.example/" },
            ctx,
        )) as Record<string, unknown>;
        assert.deepEqual([hit.cached, hit.renderedByBrowser, browserCalls], [true, true, 0]);
        assert.equal(helperProc?.closed, false);

        await contextEnvironmentRetired({
            ctxId: "ctx-1",
            instance: "local",
            reason: "expired",
        });
        assert.equal(helperProc?.closed, true);
    });
});
