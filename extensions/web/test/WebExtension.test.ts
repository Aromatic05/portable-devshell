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
import { activate, deactivate } from "../src/index.js";

const tempDirs: string[] = [];
afterEach(async () => {
    await deactivate();
    while (tempDirs.length > 0)
        await rm(tempDirs.pop()!, { force: true, recursive: true }).catch(() => undefined);
});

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

    constructor(
        private readonly handler: (
            message: { args: unknown; id: number; op: string },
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
        for (const record of this.#decoder.push(bytes)) {
            this.handler(decodeMessage(record) as { args: unknown; id: number; op: string }, (v) =>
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

function createMockContext(
    dir: string,
    capabilities: ExtensionCapabilities,
    configValues: Record<string, ExtensionJsonValue> = {},
) {
    const regs = new Map<string, Map<string, unknown>>();
    const context: ExtensionContext = {
        capabilities,
        config: {
            get: async (p) => configValues[p],
            onChange: () => () => undefined,
            update: async () => undefined,
        },
        generation: "gen-1",
        id: "web",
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
            let bucket = regs.get(point.id);
            if (!bucket) regs.set(point.id, (bucket = new Map()));
            bucket.set(id, binding);
        },
    };
    return {
        context,
        getBinding<T>(point: { id: string }, id: string): T {
            const binding = regs.get(point.id)?.get(id);
            assert.ok(binding !== undefined, `Missing registration ${point.id}/${id}`);
            return binding as T;
        },
        registrationPoints: () => [...regs.keys()].sort(),
    };
}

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

const makeModelCliCtx = (signal: AbortSignal, instance = "local", requestId = "req-m") => ({
    context: { instanceReference: async () => undefined },
    instance,
    requestId,
    signal,
    workspace: "/repo",
});

describe("Web Extension manifest and CLI parsers", () => {
    it("declares capability.objects stub in devshell-extension.json and compiled descriptor in dist/devshell-extension.json", async () => {
        const sourceText = await readFile(
            new URL("../devshell-extension.json", import.meta.url),
            "utf8",
        );
        assert.ok(
            sourceText.includes('\n  "id": "web"'),
            "source manifest must be 2-space indented",
        );
        const manifest = parseExtensionManifest(JSON.parse(sourceText) as unknown);
        assert.equal(manifest.id, "web");
        assert.equal(manifest.activation, "lazy");
        assert.deepEqual(manifest.optionalExtensionDependencies, { browser: "^0.2.0" });
        for (const cap of ["secrets", "objects", "artifacts", "worker.process"] as const)
            assert.ok(manifest.capabilities.includes(cap));
        assert.deepEqual(
            manifest.secrets?.slots.map((s) => s.key),
            ["BRAVE_API_KEY", "GITHUB_TOKEN", "EXA_API_KEY", "SEARXNG_URL"],
        );
        assert.deepEqual(Object.keys(manifest.extensions).sort(), [
            "capability.objects",
            "skill.entries",
        ]);
        assert.deepEqual(manifest.extensions["capability.objects"], [{ id: "web" }]);

        const distText = await readFile(
            new URL("../dist/devshell-extension.json", import.meta.url),
            "utf8",
        );
        assert.ok(distText.includes('\n  "id": "web"'), "dist manifest must be 2-space indented");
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
        assert.deepEqual(
            parseCapabilityCliArgs(
                ["rust", "landlock", "--limit", "5", "--domain", "kernel.org"],
                methodOf("search"),
                "web search",
            ),
            { domains: ["kernel.org"], limit: 5, query: "rust landlock" },
        );
        assert.deepEqual(
            parseCapabilityCliArgs(
                ["https://arxiv.org/abs/2301.00001", "--format=pdf", "--no-cache"],
                methodOf("fetch"),
                "web fetch",
            ),
            { format: "pdf", noCache: true, url: "https://arxiv.org/abs/2301.00001" },
        );
        assert.deepEqual(
            parseCapabilityCliArgs(
                ["owner/repo", "how", "does", "routing", "work", "--artifact"],
                methodOf("repo"),
                "web repo",
            ),
            { asArtifact: true, question: "how does routing work", repo: "owner/repo" },
        );
    });
});

describe("Web Extension Control orchestration", () => {
    it("commits directory artifacts, injects secrets in-memory, uses browser fallback, and enforces owner gates", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-web-ext-"));
        tempDirs.push(dir);
        const conn = createSqliteConnection();
        const store = new WebStore(conn);
        await store.initialize();
        await store.setRuntime({ executable: "bin/node", generation: "gen-1", instance: "local" });

        const helperRequests: Array<{ args: unknown; op: string }> = [];
        const committed: Array<{ kind?: string; stagingPath?: string }> = [];
        let browserAvailable = true;
        const browserCalls: Array<{ input: unknown; method: string; path: string }> = [];

        const { context, getBinding, registrationPoints } = createMockContext(dir, {
            artifacts: {
                commitDirectory: async (input: { kind?: string; stagingPath?: string }) => {
                    committed.push({ kind: input.kind, stagingPath: input.stagingPath });
                    return {
                        artifactId: `art-${committed.length}`,
                        blake3: "abc123",
                        bytes: 2048,
                        createdAtMs: 1000,
                        expiresAtMs: 999999,
                        fileCount: 4,
                        kind: input.kind ?? "directory",
                        path: `/var/devshell/artifacts/bundles/art-${committed.length}`,
                    };
                },
            } as unknown as ExtensionCapabilities["artifacts"],
            database: { open: async () => conn },
            secrets: {
                get: async (key) =>
                    key === "BRAVE_API_KEY"
                        ? {
                              base64: Buffer.from("brave-secret-123").toString("base64"),
                              key,
                              utf8: "brave-secret-123",
                              metadata: {
                                  bytes: 16,
                                  createdAtMs: 1,
                                  key,
                                  persistence: "persistent",
                                  scope: "extension:web",
                                  updatedAtMs: 1,
                                  visibility: "model-hidden",
                              },
                          }
                        : undefined,
                has: async (key) => key === "BRAVE_API_KEY",
                list: async () => [],
            },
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
            workerProcesses: {
                start: async () =>
                    new FakeHelperProcess((msg, reply) => {
                        helperRequests.push({ args: msg.args, op: msg.op });
                        if (msg.op === "probe")
                            return reply({
                                id: msg.id,
                                result: { capabilities: ["fetch", "search", "repo"] },
                            });
                        if (msg.op === "fetch")
                            return reply({ id: msg.id, result: makeFetchStage(false) });
                        if (msg.op === "stage-rendered-html")
                            return reply({ id: msg.id, result: makeFetchStage(true) });
                        if (msg.op === "search")
                            return reply({
                                id: msg.id,
                                result: makeSearchStage(
                                    "brave",
                                    "devshell",
                                    "/tmp/staging/search-1",
                                ),
                            });
                        reply({ id: msg.id, result: null });
                    }),
            },
        });

        await activate(context);
        assert.deepEqual(registrationPoints(), ["capability.objects", "skill.entries"]);
        const binding = getBinding<CodeObjectBinding>(capabilityObjects, "web");
        const modelCli = projectCapabilityObjectToCli(webCapability.descriptor, binding, "model");
        const nativeCli = projectCapabilityObjectToCli(webCapability.descriptor, binding, "native");
        const signal = new AbortController().signal;
        const modelCodeCtx = {
            audience: "model" as const,
            instance: "local",
            localOwner: false,
            parentCallId: "call-1",
            requestId: "req-1",
            signal,
        };

        const fetchEnvelope = (await binding.invoke(
            "fetch",
            { url: "https://spa.example/" },
            modelCodeCtx,
        )) as Record<string, unknown>;
        assert.equal(browserCalls.length, 1);
        assert.equal(browserCalls[0]?.path, "/instances/local/browser");
        assert.equal(browserCalls[0]?.method, "renderExtract");
        assert.deepEqual(
            {
                artifactId: fetchEnvelope.artifactId,
                indexPath: fetchEnvelope.indexPath,
                path: fetchEnvelope.path,
                renderedByBrowser: fetchEnvelope.renderedByBrowser,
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
        assert.equal(degraded.renderedByBrowser, false);
        assert.equal(degraded.needsBrowser, true);
        assert.match(String(degraded.browserFallbackNote ?? ""), /optional browser extension/u);

        const searchEnvelope = (await modelCli(
            ["search", "devshell"],
            makeModelCliCtx(signal, "local", "req-3"),
        )) as { kind: string; value: Record<string, unknown> };
        assert.equal(searchEnvelope.kind, "json");
        assert.equal(searchEnvelope.value.backend, "brave");
        assert.equal(JSON.stringify(searchEnvelope).includes("brave-secret-123"), false);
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

        assert.equal(
            (await nativeCli(["runtime", "list"], { localOwner: true, requestId: "req-5", signal }))
                .kind,
            "json",
        );
        const filteredLeading = await nativeCli(["--instance", "local", "runtime", "list"], {
            localOwner: true,
            requestId: "req-6",
            signal,
        });
        assert.ok(
            filteredLeading.kind === "json" &&
                Array.isArray(filteredLeading.value) &&
                filteredLeading.value.length === 1,
        );
        const filteredTrailing = await nativeCli(["runtime", "list", "--instance", "other"], {
            localOwner: true,
            requestId: "req-7",
            signal,
        });
        assert.deepEqual(filteredTrailing, { kind: "json", value: [] });

        await assert.rejects(
            () =>
                nativeCli(["--instance", "local", "config", "list"], {
                    localOwner: true,
                    requestId: "req-8",
                    signal,
                }),
            /global across instances/u,
        );
        const updatedCfg = await nativeCli(["config", "set", "defaultBrowserFallback", "false"], {
            defaultInstance: "local",
            localOwner: true,
            requestId: "req-8b",
            signal,
        });
        assert.equal(updatedCfg.kind, "json");
        assert.equal(
            (updatedCfg.value as { defaultBrowserFallback: boolean }).defaultBrowserFallback,
            false,
        );

        const doctorResult = (await nativeCli(["doctor"], {
            defaultInstance: "local",
            localOwner: true,
            requestId: "req-9",
            signal,
        })) as { kind: string; value: Record<string, unknown> };
        assert.equal(doctorResult.kind, "json");
        assert.equal(doctorResult.value.ready, true);
        assert.equal(doctorResult.value.instance, "local");
        assert.equal(JSON.stringify(doctorResult.value).includes("brave-secret-123"), false);
        assert.equal((doctorResult.value.secrets as Record<string, boolean>).BRAVE_API_KEY, true);

        const statusResult = (await nativeCli(["status", "--instance", "local"], {
            localOwner: true,
            requestId: "req-10",
            signal,
        })) as { kind: string; value: Record<string, unknown> };
        assert.equal(statusResult.kind, "json");
        assert.equal(statusResult.value.ready, true);
        assert.equal(statusResult.value.instance, "local");
    });

    it("auto-projects a cached runtime bundle on demand for an unbound instance", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-web-autoproject-"));
        tempDirs.push(dir);
        const bundleDir = join(dir, "bundle");
        await mkdir(bundleDir, { recursive: true });
        await writeFile(
            join(bundleDir, "runtime.json"),
            JSON.stringify({ executable: "bin/node" }),
        );

        const db = createSqliteConnection();
        const projectedTargets: string[] = [];
        const { context, getBinding } = createMockContext(dir, {
            artifacts: {
                commitDirectory: async (input: { instance: string; kind: string }) => ({
                    artifactId: "art-auto",
                    blake3: "deadbeef",
                    bytes: 128,
                    createdAtMs: Date.now(),
                    expiresAtMs: Date.now() + 60_000,
                    fileCount: 2,
                    instance: input.instance,
                    kind: input.kind,
                    path: "/var/devshell/artifacts/bundles/art-auto",
                }),
            } as unknown as ExtensionCapabilities["artifacts"],
            assets: {
                installBundle: async () => ({ directory: bundleDir, generation: "gen-cached" }),
                installDirectory: async () => ({ directory: bundleDir, generation: "gen-cached" }),
                listBundles: async () => [{ directory: bundleDir, generation: "gen-cached" }],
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
            database: { open: async () => db },
            workerProcesses: {
                start: async (input) => {
                    if (
                        Array.isArray(input.args) &&
                        JSON.stringify(input.args).includes('"probe"') &&
                        projectedTargets.length === 0
                    )
                        throw new Error("not projected yet");
                    return new FakeHelperProcess((msg, reply) => {
                        if (msg.op === "probe") return reply({ id: msg.id, result: { ok: true } });
                        if (msg.op === "search")
                            return reply({
                                id: msg.id,
                                result: makeSearchStage("exa", "test", "/tmp/staging/auto"),
                            });
                        reply({ id: msg.id, result: null });
                    });
                },
            },
        });

        await activate(context);
        const binding = getBinding<CodeObjectBinding>(capabilityObjects, "web");
        const signal = new AbortController().signal;

        const searchResult = (await projectCapabilityObjectToCli(
            webCapability.descriptor,
            binding,
            "model",
        )(["search", "auto-project"], makeModelCliCtx(signal, "second-box", "req-auto-1"))) as {
            kind: string;
            value: Record<string, unknown>;
        };
        assert.equal(searchResult.kind, "json");
        assert.equal(searchResult.value.artifactId, "art-auto");
        assert.deepEqual(projectedTargets, ["second-box"]);

        const installed = await projectCapabilityObjectToCli(
            webCapability.descriptor,
            binding,
            "native",
        )(["runtime", "install", "third-box", bundleDir], {
            defaultInstance: "local",
            localOwner: true,
            requestId: "req-auto-2",
            signal,
        });
        assert.equal(installed.kind, "json");
        assert.equal((installed.value as { generation: string }).generation, "gen-cached");
    });

    it("enforces SSRF check-url before browser render and on redirected finalUrl", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-web-ssrf-browser-"));
        tempDirs.push(dir);
        const db = createSqliteConnection();
        const store = new WebStore(db);
        await store.initialize();
        await store.setRuntime({ executable: "bin/node", generation: "gen-1", instance: "local" });

        const checkCalls: Array<{ allowPrivateHosts: unknown; url: unknown }> = [];
        let browserInvocations = 0;
        let nextFinalUrl = "https://public.example/";
        const { context, getBinding } = createMockContext(dir, {
            artifacts: {
                commitDirectory: async (input: { instance: string; kind: string }) => ({
                    artifactId: "art-ssrf",
                    blake3: "deadbeef",
                    bytes: 64,
                    createdAtMs: Date.now(),
                    expiresAtMs: Date.now() + 60_000,
                    fileCount: 2,
                    instance: input.instance,
                    kind: input.kind,
                    path: "/var/devshell/artifacts/bundles/art-ssrf",
                }),
            } as unknown as ExtensionCapabilities["artifacts"],
            database: { open: async () => db },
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
                            return reply({ id: msg.id, result: { capabilities: ["check-url"] } });
                        if (msg.op === "check-url") {
                            const args = msg.args as { allowPrivateHosts: string[]; url: string };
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
                        if (msg.op === "stage-rendered-html")
                            return reply({ id: msg.id, result: makeFetchStage(true) });
                        reply({ id: msg.id, result: null });
                    }),
            },
        });

        await activate(context);
        const binding = getBinding<CodeObjectBinding>(capabilityObjects, "web");
        const modelCodeCtx = {
            audience: "model" as const,
            instance: "local",
            localOwner: false,
            parentCallId: "call-ssrf",
            requestId: "req-ssrf",
            signal: new AbortController().signal,
        };

        // 1. Direct private URL is blocked BEFORE calling browser.renderExtract
        await assert.rejects(
            async () =>
                await binding.invoke(
                    "fetch",
                    { render: "browser", url: "http://127.0.0.1:8787/secret" },
                    modelCodeCtx,
                ),
            /Blocked private or reserved IP/u,
        );
        assert.equal(browserInvocations, 0);
        assert.equal(checkCalls.length, 1);

        // 2. Public URL that redirects to cloud metadata IP during browser render is blocked after render
        nextFinalUrl = "http://169.254.169.254/latest/meta-data/";
        await assert.rejects(
            async () =>
                await binding.invoke(
                    "fetch",
                    { render: "browser", url: "https://public.example/redirect" },
                    modelCodeCtx,
                ),
            /Blocked private or reserved IP/u,
        );
        assert.equal(browserInvocations, 1);
        assert.deepEqual(
            checkCalls.slice(1).map((entry) => entry.url),
            ["https://public.example/redirect", "http://169.254.169.254/latest/meta-data/"],
        );

        // 3. Safe public URL succeeds
        nextFinalUrl = "https://public.example/ok";
        const ok = (await binding.invoke(
            "fetch",
            { render: "browser", url: "https://public.example/ok" },
            modelCodeCtx,
        )) as Record<string, unknown>;
        assert.equal(ok.renderedByBrowser, true);
    });

    it("passes allowPrivateHosts to browser.renderExtract, cleans up staging on commit failure, reports EXA_API_KEY, and validates settings", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-web-hardening-"));
        tempDirs.push(dir);
        const db = createSqliteConnection();
        const store = new WebStore(db);
        await store.initialize();
        await store.setRuntime({ executable: "bin/node", generation: "gen-1", instance: "local" });

        // Setting validation rejects invalid values instead of persisting null/false
        await assert.rejects(() => store.setSetting("artifactTtlSeconds", Number.NaN), TypeError);
        await assert.rejects(() => store.setSetting("artifactTtlSeconds", 10), TypeError);
        await assert.rejects(() => store.setSetting("defaultBrowserFallback", "nope"), TypeError);
        await assert.rejects(() => store.setSetting("allowPrivateHosts", [""]), TypeError);
        await assert.rejects(() => store.setSetting("searxngUrl", "ftp://bad.example"), TypeError);
        await store.setSetting("allowPrivateHosts", ["internal.example"]);

        const cleanupPaths: string[] = [];
        const browserInputs: unknown[] = [];
        let failCommit = true;
        const { context, getBinding } = createMockContext(dir, {
            artifacts: {
                commitDirectory: async (input: { stagingPath: string }) => {
                    if (failCommit) throw new Error("disk full");
                    return {
                        artifactId: "art-ok",
                        blake3: "abc",
                        bytes: 64,
                        createdAtMs: Date.now(),
                        expiresAtMs: Date.now() + 60_000,
                        fileCount: 2,
                        kind: "web-fetch",
                        path: `/var/devshell/artifacts/${input.stagingPath}`,
                    };
                },
            } as unknown as ExtensionCapabilities["artifacts"],
            database: { open: async () => db },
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
            secrets: {
                get: async (key) =>
                    key === "EXA_API_KEY"
                        ? {
                              base64: Buffer.from("exa-secret").toString("base64"),
                              key,
                              metadata: {
                                  bytes: 10,
                                  createdAtMs: 1,
                                  key,
                                  persistence: "persistent",
                                  scope: "extension:web",
                                  updatedAtMs: 1,
                                  visibility: "model-hidden",
                              },
                              utf8: "exa-secret",
                          }
                        : undefined,
                has: async (key) => key === "EXA_API_KEY",
                list: async () => [],
            },
            workerProcesses: {
                start: async () =>
                    new FakeHelperProcess((msg, reply) => {
                        if (msg.op === "probe") return reply({ id: msg.id, result: { ok: true } });
                        if (msg.op === "check-url")
                            return reply({ id: msg.id, result: { ok: true } });
                        if (msg.op === "stage-rendered-html")
                            return reply({ id: msg.id, result: makeFetchStage(true) });
                        if (msg.op === "staging-cleanup") {
                            cleanupPaths.push((msg.args as { stagingPath: string }).stagingPath);
                            return reply({ id: msg.id, result: { cleaned: true } });
                        }
                        reply({ id: msg.id, result: null });
                    }),
            },
        });

        await activate(context);
        const binding = getBinding<CodeObjectBinding>(capabilityObjects, "web");
        const signal = new AbortController().signal;
        const ownerCtx = {
            audience: "native" as const,
            instance: "local",
            localOwner: true,
            parentCallId: "call-h",
            requestId: "req-h",
            signal,
        };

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

        // status() and doctor() report EXA_API_KEY
        const status = (await binding.invoke("status", {}, ownerCtx)) as {
            secrets: Record<string, boolean>;
        };
        const doctor = (await binding.invoke("doctor", {}, ownerCtx)) as {
            secrets: Record<string, boolean>;
        };
        assert.equal(status.secrets.EXA_API_KEY, true);
        assert.equal(doctor.secrets.EXA_API_KEY, true);

        // configSet rejects invalid CLI string values
        await assert.rejects(
            async () =>
                await binding.invoke(
                    "configSet",
                    { key: "defaultBrowserFallback", value: "invalid-bool" },
                    ownerCtx,
                ),
            TypeError,
        );
        await assert.rejects(
            async () =>
                await binding.invoke(
                    "configSet",
                    { key: "artifactTtlSeconds", value: "not-a-number" },
                    ownerCtx,
                ),
            TypeError,
        );

        failCommit = false;
    });
});
import {
    parseCapabilityCliArgs,
    projectCapabilityObjectToCli,
} from "@portable-devshell/extension/capability";
