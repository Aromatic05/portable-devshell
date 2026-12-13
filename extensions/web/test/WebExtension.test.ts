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
import { modelCommands, nativeCommands, type CliModelCommandBinding, type CliNativeCommandBinding } from "@portable-devshell/extension/cli";
import { objects as codeObjects, type CodeObjectBinding } from "@portable-devshell/extension/code";
import type {
    ExtensionDatabaseConnection,
    ExtensionSqlRow,
    ExtensionSqlValue,
} from "@portable-devshell/extension/database";
import type { ExtensionWorkerProcess } from "@portable-devshell/extension/worker";

import { WebStore } from "../src/Store.js";
import { parseFetchArgs, parseRepoArgs, parseSearchArgs } from "../src/WebCommand.js";
import { WireDecoder, decodeMessage, encodeMessage } from "../src/Wire.js";
import { activate, deactivate } from "../src/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
    await deactivate();
    while (tempDirs.length > 0) {
        await rm(tempDirs.pop()!, { force: true, recursive: true }).catch(() => undefined);
    }
});

function createSqliteConnection(): ExtensionDatabaseConnection {
    const db = new DatabaseSync(":memory:");
    const connection: ExtensionDatabaseConnection = {
        async exec(sql: string) {
            db.exec(sql);
        },
        async get<T extends ExtensionSqlRow>(sql: string, parameters: readonly ExtensionSqlValue[] = []) {
            return db.prepare(sql).get(...(parameters as SQLInputValue[])) as T | undefined;
        },
        async all<T extends ExtensionSqlRow>(sql: string, parameters: readonly ExtensionSqlValue[] = []) {
            return db.prepare(sql).all(...(parameters as SQLInputValue[])) as T[];
        },
        async run(sql: string, parameters: readonly ExtensionSqlValue[] = []) {
            return Number(db.prepare(sql).run(...(parameters as SQLInputValue[])).changes);
        },
        async transaction<T>(operation: (conn: ExtensionDatabaseConnection) => Promise<T>) {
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
        async close() {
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
        return await new Promise<Uint8Array | undefined>((resolve) => this.#waiters.push(resolve));
    }

    async write(bytes: Uint8Array): Promise<void> {
        for (const record of this.#decoder.push(bytes)) {
            const msg = decodeMessage(record) as { args: unknown; id: number; op: string };
            this.handler(msg, (value) => this.reply(value));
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
    const registrations = new Map<string, Map<string, unknown>>();
    const context: ExtensionContext = {
        capabilities,
        config: {
            get: async (path: string) => configValues[path],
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
        register<Declaration extends ExtensionPointDeclaration, Binding>(
            point: ExtensionPoint<Declaration, Binding>,
            id: string,
            binding: Binding,
        ) {
            let bucket = registrations.get(point.id);
            if (!bucket) {
                bucket = new Map();
                registrations.set(point.id, bucket);
            }
            bucket.set(id, binding);
        },
        version: "0.1.0",
    };
    return {
        context,
        getBinding<T>(point: { id: string }, id: string): T {
            const binding = registrations.get(point.id)?.get(id);
            assert.ok(binding !== undefined, `Missing registration ${point.id}/${id}`);
            return binding as T;
        },
    };
}

describe("Web Extension manifest and CLI parsers", () => {
    it("parses devshell-extension.json cleanly with optional browser dependency and secret slots", async () => {
        const raw = JSON.parse(
            await readFile(new URL("../devshell-extension.json", import.meta.url), "utf8"),
        ) as unknown;
        const manifest = parseExtensionManifest(raw);
        assert.equal(manifest.id, "web");
        assert.equal(manifest.activation, "lazy");
        assert.deepEqual(manifest.optionalExtensionDependencies, { browser: "^0.1.0" });
        assert.ok(manifest.capabilities.includes("secrets"));
        assert.ok(manifest.capabilities.includes("services"));
        assert.ok(manifest.capabilities.includes("artifacts"));
        assert.ok(manifest.capabilities.includes("worker.process"));
        assert.deepEqual(
            manifest.secrets?.slots.map((slot) => slot.key),
            ["BRAVE_API_KEY", "GITHUB_TOKEN", "EXA_API_KEY", "SEARXNG_URL"],
        );
    });

    it("parses positional search, fetch, and repo CLI arguments", () => {
        assert.deepEqual(
            parseSearchArgs(["rust", "landlock", "--limit", "5", "--domain", "kernel.org"]),
            { domains: ["kernel.org"], limit: 5, query: "rust landlock" },
        );
        assert.deepEqual(
            parseFetchArgs(["https://arxiv.org/abs/2301.00001", "--format=pdf", "--no-cache"]),
            { format: "pdf", noCache: true, url: "https://arxiv.org/abs/2301.00001" },
        );
        assert.deepEqual(
            parseRepoArgs(["owner/repo", "how", "does", "routing", "work", "--artifact"]),
            { asArtifact: true, question: "how does routing work", repo: "owner/repo" },
        );
    });
});

describe("Web Extension Control orchestration", () => {
    it("commits real directory artifacts for fetch & search, injects secrets in-memory, and uses optional browser fallback", async () => {
        const dir = await mkdtemp(join(tmpdir(), "devshell-web-ext-"));
        tempDirs.push(dir);
        const conn = createSqliteConnection();
        const store = new WebStore(conn);
        await store.initialize();
        await store.setRuntime({ executable: "bin/node", generation: "gen-1", instance: "local" });

        const helperRequests: Array<{ args: unknown; op: string }> = [];
        const committed: Array<{ kind?: string; stagingPath?: string }> = [];
        let browserAvailable = true;
        const browserCalls: Array<{ input: unknown; operation: string; serviceId: string }> = [];

        const { context, getBinding } = createMockContext(dir, {
            artifacts: {
                cancelTransfer: async () => ({}) as never,
                commitDirectory: async (input) => {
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
                createShare: async () => ({}) as never,
                getTransfer: async () => ({}) as never,
                inspectDirectory: async () => undefined,
                listDirectories: async () => [],
                listShares: async () => [],
                listTransfers: async () => [],
                retainText: async () => ({ expiresAtMs: 1, path: "/x", sourceBytes: 1 }),
                revokeShare: async () => ({ revoked: true, shareId: "s" }),
                startTransfer: async () => ({}) as never,
                waitForTransfer: async () => ({}) as never,
            },
            database: { open: async () => conn },
            secrets: {
                get: async (key) =>
                    key === "BRAVE_API_KEY"
                        ? {
                              base64: Buffer.from("brave-secret-123").toString("base64"),
                              key,
                              metadata: {
                                  bytes: 16,
                                  createdAtMs: 1,
                                  key,
                                  persistence: "persistent",
                                  scope: "extension:web",
                                  updatedAtMs: 1,
                                  visibility: "model-hidden",
                              },
                              utf8: "brave-secret-123",
                          }
                        : undefined,
                has: async (key) => key === "BRAVE_API_KEY",
                list: async () => [],
            },
            services: {
                call: async (input) => {
                    browserCalls.push({
                        input: input.input,
                        operation: input.operation,
                        serviceId: input.serviceId,
                    });
                    return {
                        finalUrl: "https://spa.example/",
                        html: "<html><body><h1>Hydrated SPA</h1><p>Full content</p></body></html>",
                        status: 200,
                        text: "Hydrated SPA Full content",
                        title: "Hydrated SPA",
                    };
                },
                has: async () => browserAvailable,
                list: async () => [],
            },
            workerProcesses: {
                start: async () =>
                    new FakeHelperProcess((msg, reply) => {
                        helperRequests.push({ args: msg.args, op: msg.op });
                        if (msg.op === "probe") {
                            reply({ id: msg.id, result: { capabilities: ["fetch", "search", "repo"] } });
                            return;
                        }
                        if (msg.op === "fetch") {
                            reply({
                                id: msg.id,
                                result: {
                                    files: ["index.md", "meta.json", "content.md", "source/original.html"],
                                    meta: {
                                        cached: false,
                                        contentType: "text/html",
                                        fetchedAt: "2026-12-06T00:00:00.000Z",
                                        files: ["index.md", "meta.json", "content.md", "source/original.html"],
                                        finalUrl: "https://spa.example/",
                                        markdownBytes: 20,
                                        needsBrowser: true,
                                        needsBrowserReason: "SPA root detected",
                                        outline: [],
                                        parser: "dom+turndown",
                                        redirects: [],
                                        renderedByBrowser: false,
                                        sourceBytes: 120,
                                        status: 200,
                                        title: "App",
                                        url: "https://spa.example/",
                                    },
                                    stagingPath: "/tmp/staging/raw-spa",
                                },
                            });
                            return;
                        }
                        if (msg.op === "stage-rendered-html") {
                            reply({
                                id: msg.id,
                                result: {
                                    files: ["index.md", "meta.json", "content.md", "source/original.html"],
                                    meta: {
                                        cached: false,
                                        contentType: "text/html; charset=utf-8",
                                        fetchedAt: "2026-12-06T00:00:01.000Z",
                                        files: ["index.md", "meta.json", "content.md", "source/original.html"],
                                        finalUrl: "https://spa.example/",
                                        markdownBytes: 150,
                                        needsBrowser: false,
                                        outline: [{ level: 1, text: "Hydrated SPA" }],
                                        parser: "readability+turndown",
                                        redirects: [],
                                        renderedByBrowser: true,
                                        sourceBytes: 200,
                                        status: 200,
                                        title: "Hydrated SPA",
                                        url: "https://spa.example/",
                                    },
                                    stagingPath: "/tmp/staging/rendered-spa",
                                },
                            });
                            return;
                        }
                        if (msg.op === "search") {
                            reply({
                                id: msg.id,
                                result: {
                                    files: ["index.md", "meta.json", "results.json", "results.md"],
                                    meta: {
                                        attempts: [{ backend: "brave", count: 1, durationMs: 12, ok: true }],
                                        backend: "brave",
                                        fetchedAt: "2026-12-06T00:00:02.000Z",
                                        query: "devshell",
                                        resultCount: 1,
                                    },
                                    results: [
                                        {
                                            domain: "example.com",
                                            rank: 1,
                                            snippet: "Result snippet",
                                            source: "brave",
                                            title: "Result 1",
                                            url: "https://example.com/1",
                                        },
                                    ],
                                    stagingPath: "/tmp/staging/search-1",
                                },
                            });
                            return;
                        }
                        reply({ id: msg.id, result: null });
                    }),
            },
        });

        await activate(context);
        const codeBinding = getBinding<CodeObjectBinding>(codeObjects, "web");
        const modelCli = getBinding<CliModelCommandBinding>(modelCommands, "web");
        const nativeCli = getBinding<CliNativeCommandBinding>(nativeCommands, "web");

        const signal = new AbortController().signal;
        // 1. Fetch triggers automatic optional browser.render-extract@1 fallback and commits real directory artifact.
        const fetchEnvelope = (await codeBinding.invoke(
            "fetch",
            { url: "https://spa.example/" },
            {
                audience: "model",
                instance: "local",
                localOwner: false,
                parentCallId: "call-1",
                requestId: "req-1",
                signal,
            },
        )) as Record<string, unknown>;

        assert.equal(browserCalls.length, 1);
        assert.equal(browserCalls[0]?.serviceId, "browser.render-extract@1");
        assert.equal(fetchEnvelope.renderedByBrowser, true);
        assert.equal(fetchEnvelope.artifactId, "art-1");
        assert.equal(fetchEnvelope.path, "/var/devshell/artifacts/bundles/art-1");
        assert.equal(fetchEnvelope.indexPath, "/var/devshell/artifacts/bundles/art-1/index.md");
        assert.equal(committed[0]?.stagingPath, "/tmp/staging/rendered-spa");

        // 2. When browser is unavailable, fetch degrades cleanly to HTTP artifact.
        browserAvailable = false;
        const degraded = (await codeBinding.invoke(
            "fetch",
            { url: "https://spa.example/" },
            {
                audience: "model",
                instance: "local",
                localOwner: false,
                parentCallId: "call-2",
                requestId: "req-2",
                signal,
            },
        )) as Record<string, unknown>;
        assert.equal(degraded.renderedByBrowser, false);
        assert.equal(degraded.needsBrowser, true);
        assert.match(String(degraded.browserFallbackNote ?? ""), /optional browser extension/u);

        // 3. Search passes BRAVE_API_KEY in-memory to Helper, commits directory artifact, and never leaks secret in envelope.
        const searchEnvelope = (await modelCli(["search", "devshell"], {
            context: { instanceReference: async () => undefined },
            instance: "local",
            requestId: "req-3",
            signal,
            workspace: "/repo",
        })) as { kind: string; value: Record<string, unknown> };
        assert.equal(searchEnvelope.kind, "json");
        assert.equal(searchEnvelope.value.backend, "brave");
        assert.equal(JSON.stringify(searchEnvelope).includes("brave-secret-123"), false);
        const searchReq = helperRequests.find((r) => r.op === "search");
        assert.equal(
            (searchReq?.args as { secrets?: Record<string, string> })?.secrets?.BRAVE_API_KEY,
            "brave-secret-123",
        );

        // 4. Model CLI refuses runtime/cache management; native CLI exposes runtime list.
        await assert.rejects(
            async () =>
                await modelCli(["runtime", "list"], {
                    context: { instanceReference: async () => undefined },
                    instance: "local",
                    requestId: "req-4",
                    signal,
                    workspace: "/repo",
                }),
            /local Control owner/u,
        );
        const runtimes = await nativeCli(["runtime", "list"], {
            localOwner: true,
            requestId: "req-5",
            signal,
        });
        assert.equal(runtimes.kind, "json");

        // 5. GNU-style --instance works before or after subcommands, and omits when defaultInstance is provided.
        const filteredLeading = await nativeCli(["--instance", "local", "runtime", "list"], {
            localOwner: true,
            requestId: "req-6",
            signal,
        });
        assert.equal(filteredLeading.kind, "json");
        assert.equal(Array.isArray(filteredLeading.value) && filteredLeading.value.length, 1);

        const filteredTrailing = await nativeCli(["runtime", "list", "--instance", "other"], {
            localOwner: true,
            requestId: "req-7",
            signal,
        });
        assert.equal(filteredTrailing.kind, "json");
        assert.deepEqual(filteredTrailing.value, []);

        // 6. Global config rejects --instance with an explicit message instead of unknown subcommand.
        await assert.rejects(
            async () =>
                await nativeCli(["--instance", "local", "config", "list"], {
                    localOwner: true,
                    requestId: "req-8",
                    signal,
                }),
            /global across instances/u,
        );

        // 7. web doctor and web status work with defaultInstance (omitting --instance) and never leak secret values.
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
                async commitDirectory(input: { instance: string; kind: string }) {
                    return {
                        artifactId: "art-auto",
                        blake3: "deadbeef",
                        bytes: 128,
                        createdAtMs: Date.now(),
                        expiresAtMs: Date.now() + 60_000,
                        fileCount: 2,
                        instance: input.instance,
                        kind: input.kind,
                        path: "/var/devshell/artifacts/bundles/art-auto",
                    };
                },
            } as unknown as ExtensionCapabilities["artifacts"],
            assets: {
                async installBundle() {
                    return { directory: bundleDir, generation: "gen-cached" };
                },
                async installDirectory() {
                    return { directory: bundleDir, generation: "gen-cached" };
                },
                async listBundles() {
                    return [{ directory: bundleDir, generation: "gen-cached" }];
                },
                async projectBundle(input) {
                    projectedTargets.push(input.target.instance);
                    return { transferredBytes: 4096 };
                },
                async removeBundle() {},
                async resolveBundle(generation: string) {
                    return generation === "gen-cached"
                        ? { directory: bundleDir, generation: "gen-cached" }
                        : undefined;
                },
            },
            database: {
                async open() {
                    return db;
                },
            },
            workerProcesses: {
                async start(input) {
                    // Fail initial probe before projection so projectBundle runs, then succeed.
                    const isProbe =
                        Array.isArray(input.args) &&
                        JSON.stringify(input.args).includes('"probe"');
                    if (isProbe && projectedTargets.length === 0) {
                        throw new Error("not projected yet");
                    }
                    return new FakeHelperProcess((msg, reply) => {
                        if (msg.op === "probe") {
                            reply({ id: msg.id, result: { ok: true } });
                            return;
                        }
                        if (msg.op === "search") {
                            reply({
                                id: msg.id,
                                result: {
                                    files: ["index.md"],
                                    meta: {
                                        attempts: [{ backend: "exa", count: 1, ok: true }],
                                        backend: "exa",
                                        fetchedAt: new Date().toISOString(),
                                        query: "test",
                                        resultCount: 1,
                                    },
                                    results: [
                                        {
                                            domain: "example.com",
                                            rank: 1,
                                            snippet: "ok",
                                            source: "exa",
                                            title: "Example",
                                            url: "https://example.com",
                                        },
                                    ],
                                    stagingPath: "/tmp/staging/auto",
                                },
                            });
                            return;
                        }
                        reply({ id: msg.id, result: null });
                    });
                },
            },
        });

        await activate(context);
        const modelCli = getBinding<CliModelCommandBinding>(modelCommands, "web");
        const signal = new AbortController().signal;

        const searchResult = (await modelCli(["search", "auto-project"], {
            context: { instanceReference: async () => undefined },
            instance: "second-box",
            requestId: "req-auto-1",
            signal,
            workspace: "/repo",
        })) as { kind: string; value: Record<string, unknown> };

        assert.equal(searchResult.kind, "json");
        assert.equal(searchResult.value.artifactId, "art-auto");
        assert.deepEqual(projectedTargets, ["second-box"]);
    });
});
