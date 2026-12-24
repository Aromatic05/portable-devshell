import { join } from "node:path";
import { readFile } from "node:fs/promises";
import type { ExtensionContext, ExtensionJsonValue } from "@portable-devshell/extension";
import type { ExtensionArtifactDirectoryRecord } from "@portable-devshell/extension/artifact";
import { WebSession } from "./Session.js";
import type { WebStore } from "./Store.js";

export interface WebCallContext {
    allowedExtensions?: readonly string[];
    ctxId?: string;
    instance: string;
    signal?: AbortSignal;
    workspace?: string;
}

export interface WebFetchInput {
    format?: "auto" | "html" | "pdf";
    noCache?: boolean;
    render?: "auto" | "http" | "browser";
    timeoutMs?: number;
    url: string;
}

export interface WebSearchInput {
    backend?: "auto" | "searxng" | "brave" | "exa" | "ddgs" | "bing-rss";
    domains?: readonly string[];
    excludeDomains?: readonly string[];
    freshness?: string;
    limit?: number;
    query: string;
}

export interface WebRepoInput {
    asArtifact?: boolean;
    backend?: "auto" | "deepwiki" | "github";
    mode?: "ask" | "structure" | "contents";
    question?: string;
    repo: string;
}

interface HelperStagedFetchResult {
    files: string[];
    meta: {
        byline?: string;
        cached?: boolean;
        contentType: string;
        excerpt?: string;
        fetchedAt: string;
        files: string[];
        finalUrl: string;
        markdownBytes: number;
        needsBrowser: boolean;
        needsBrowserReason?: string;
        outline: Array<{ level: number; text: string }>;
        pageCount?: number;
        parser: string;
        redirects: Array<{ from: string; status: number; to: string }>;
        renderedByBrowser: boolean;
        siteName?: string;
        sourceBytes: number;
        status: number;
        title: string;
        url: string;
    };
    stagingPath: string;
}

interface HelperStagedSearchResult {
    files: string[];
    meta: {
        attempts: Array<{
            backend: string;
            count?: number;
            durationMs?: number;
            ok: boolean;
            reason?: string;
            skipped?: boolean;
        }>;
        backend: string;
        fetchedAt: string;
        query: string;
        resultCount: number;
    };
    results: Array<{
        domain: string;
        publishedAt?: string;
        rank: number;
        snippet: string;
        source: string;
        title: string;
        url: string;
    }>;
    stagingPath: string;
}

interface HelperRepoResult {
    answer?: string;
    attempts: Array<{ backend: string; ok: boolean; reason?: string }>;
    backend: string;
    files?: string[];
    mode: string;
    overflowed: boolean;
    preview?: string;
    references: string[];
    repo: string;
    stagingPath?: string;
}

function requireCapability<T>(capability: T | undefined, name: string): T {
    if (capability === undefined) {
        throw new Error(`Web extension requires the "${name}" capability.`);
    }
    return capability;
}

function joinArtifactPath(root: string, rel: string): string {
    const trimmed = root.replace(/[\\/]+$/u, "");
    return `${trimmed}/${rel}`;
}

export class WebRuntime {
    readonly #sessions = new Map<string, Promise<WebSession>>();
    readonly #transitions = new Map<string, Promise<unknown>>();

    constructor(
        private readonly context: ExtensionContext,
        readonly store: WebStore,
    ) {}

    async install(
        instance: string,
        directory: string,
        signal: AbortSignal,
    ): Promise<ExtensionJsonValue> {
        const assets = requireCapability(this.context.capabilities.assets, "assets");
        const bundle = await assets.installDirectory(directory);
        return await this.useRuntime(instance, bundle.generation, signal);
    }

    async useRuntime(
        instance: string,
        generation: string,
        signal: AbortSignal,
    ): Promise<ExtensionJsonValue> {
        return await this.#projectRuntime(instance, generation, signal, true);
    }

    async #projectRuntime(
        instance: string,
        generation: string,
        signal: AbortSignal,
        closeExistingSession: boolean,
    ): Promise<ExtensionJsonValue> {
        const assets = requireCapability(this.context.capabilities.assets, "assets");
        const bundle = await assets.resolveBundle(generation);
        if (!bundle) throw new Error("Web runtime bundle is not installed.");
        const manifest = JSON.parse(
            await readFile(join(bundle.directory, "runtime.json"), "utf8"),
        ) as { executable: string };
        if (!["bin/node", "bin/node.exe"].includes(manifest.executable)) {
            throw new Error("Invalid Web runtime executable.");
        }
        let transferredBytes = 0;
        try {
            await this.#probe(instance, generation, manifest.executable, signal);
        } catch {
            signal.throwIfAborted();
            if (closeExistingSession) {
                await this.closeSession(instance);
            }
            const projected = await assets.projectBundle({
                generation: bundle.generation,
                overwrite: true,
                signal,
                target: { collection: "runtime", instance, key: bundle.generation },
            });
            transferredBytes = projected.transferredBytes;
            await this.#probe(instance, generation, manifest.executable, signal);
        }
        await this.store.setRuntime({
            executable: manifest.executable,
            generation: bundle.generation,
            instance,
        });
        return { generation: bundle.generation, transferredBytes };
    }

    async fetch(input: WebFetchInput, call: WebCallContext): Promise<ExtensionJsonValue> {
        call.signal?.throwIfAborted();
        const cfg = await this.#readConfig();
        const session = await this.session(call.instance, call.signal);
        const requestOptions = call.signal === undefined ? undefined : { signal: call.signal };

        let staged: HelperStagedFetchResult;
        let browserFallbackNote: string | undefined;

        if (input.render === "browser") {
            await this.#assertSafeUrl(session, input.url, cfg.allowPrivateHosts, requestOptions);
            const rendered = await this.#tryBrowserRender(
                input.url,
                call,
                cfg.allowPrivateHosts,
                input.timeoutMs,
            );
            if (!rendered.ok) {
                throw new Error(
                    `Browser rendering was requested for ${input.url}, but browser.render-extract@1 is unavailable: ${rendered.reason}`,
                );
            }
            if (rendered.finalUrl !== input.url) {
                await this.#assertSafeUrl(
                    session,
                    rendered.finalUrl,
                    cfg.allowPrivateHosts,
                    requestOptions,
                );
            }
            staged = (await session.request(
                "stage-rendered-html",
                {
                    finalUrl: rendered.finalUrl,
                    html: rendered.html,
                    noCache: input.noCache === true,
                    status: rendered.status ?? 200,
                    title: rendered.title,
                    url: input.url,
                },
                requestOptions,
            )) as unknown as HelperStagedFetchResult;
        } else {
            staged = (await session.request(
                "fetch",
                {
                    allowPrivateHosts: cfg.allowPrivateHosts,
                    ...(input.format === undefined ? {} : { format: input.format }),
                    ...(input.noCache === true ? { noCache: true } : {}),
                    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
                    url: input.url,
                },
                requestOptions,
            )) as unknown as HelperStagedFetchResult;

            const shouldAutoRender =
                input.render !== "http" && staged.meta.needsBrowser && cfg.defaultBrowserFallback;

            if (shouldAutoRender) {
                const initialStagingPath = staged.stagingPath;
                const rendered = await this.#tryBrowserRender(
                    staged.meta.finalUrl,
                    call,
                    cfg.allowPrivateHosts,
                    input.timeoutMs,
                );
                if (rendered.ok) {
                    try {
                        if (rendered.finalUrl !== staged.meta.finalUrl) {
                            await this.#assertSafeUrl(
                                session,
                                rendered.finalUrl,
                                cfg.allowPrivateHosts,
                                requestOptions,
                            );
                        }
                        staged = (await session.request(
                            "stage-rendered-html",
                            {
                                finalUrl: rendered.finalUrl,
                                html: rendered.html,
                                noCache: input.noCache === true,
                                redirects: staged.meta.redirects,
                                status: rendered.status ?? staged.meta.status,
                                title: rendered.title,
                                url: input.url,
                            },
                            requestOptions,
                        )) as unknown as HelperStagedFetchResult;
                        await this.#cleanupStaging(session, initialStagingPath);
                    } catch (error) {
                        await this.#cleanupStaging(session, initialStagingPath);
                        throw error;
                    }
                } else {
                    browserFallbackNote = rendered.reason;
                }
            }
        }

        const artifact = await this.#commitArtifactDirectory(
            session,
            call.instance,
            "web-fetch",
            staged.stagingPath,
            cfg.artifactTtlSeconds,
        );
        const sourceFile = staged.files.find((file) => file.startsWith("source/"));

        return {
            artifactId: artifact.artifactId,
            cached: staged.meta.cached === true,
            contentPath: joinArtifactPath(artifact.path, "content.md"),
            contentType: staged.meta.contentType,
            expiresAtMs: artifact.expiresAtMs,
            fetchedAt: staged.meta.fetchedAt,
            files: staged.files,
            finalUrl: staged.meta.finalUrl,
            indexPath: joinArtifactPath(artifact.path, "index.md"),
            markdownBytes: staged.meta.markdownBytes,
            metaPath: joinArtifactPath(artifact.path, "meta.json"),
            needsBrowser: staged.meta.needsBrowser,
            ...(staged.meta.needsBrowserReason === undefined
                ? {}
                : { needsBrowserReason: staged.meta.needsBrowserReason }),
            ...(browserFallbackNote === undefined ? {} : { browserFallbackNote }),
            outline: staged.meta.outline.slice(0, 20),
            ...(staged.meta.pageCount === undefined ? {} : { pageCount: staged.meta.pageCount }),
            parser: staged.meta.parser,
            path: artifact.path,
            renderedByBrowser: staged.meta.renderedByBrowser,
            ...(sourceFile === undefined
                ? {}
                : { sourcePath: joinArtifactPath(artifact.path, sourceFile) }),
            status: staged.meta.status,
            title: staged.meta.title,
            url: staged.meta.url,
        };
    }

    async search(input: WebSearchInput, call: WebCallContext): Promise<ExtensionJsonValue> {
        call.signal?.throwIfAborted();
        const cfg = await this.#readConfig();
        const secrets = await this.#readSecrets(["BRAVE_API_KEY", "EXA_API_KEY", "SEARXNG_URL"]);
        const session = await this.session(call.instance, call.signal);
        const requestOptions = call.signal === undefined ? undefined : { signal: call.signal };

        const staged = (await session.request(
            "search",
            {
                allowPrivateHosts: cfg.allowPrivateHosts,
                ...(input.backend === undefined ? {} : { backend: input.backend }),
                ...(input.domains === undefined ? {} : { domains: [...input.domains] }),
                ...(input.excludeDomains === undefined
                    ? {}
                    : { excludeDomains: [...input.excludeDomains] }),
                ...(input.freshness === undefined ? {} : { freshness: input.freshness }),
                ...(input.limit === undefined ? {} : { limit: input.limit }),
                query: input.query,
                ...(cfg.searxngUrl === undefined ? {} : { searxngUrl: cfg.searxngUrl }),
                secrets,
            },
            requestOptions,
        )) as unknown as HelperStagedSearchResult;

        const artifact = await this.#commitArtifactDirectory(
            session,
            call.instance,
            "web-search",
            staged.stagingPath,
            cfg.artifactTtlSeconds,
        );

        return {
            artifactId: artifact.artifactId,
            attempts: staged.meta.attempts,
            backend: staged.meta.backend,
            expiresAtMs: artifact.expiresAtMs,
            fetchedAt: staged.meta.fetchedAt,
            files: staged.files,
            indexPath: joinArtifactPath(artifact.path, "index.md"),
            metaPath: joinArtifactPath(artifact.path, "meta.json"),
            path: artifact.path,
            query: staged.meta.query,
            resultCount: staged.meta.resultCount,
            resultsPath: joinArtifactPath(artifact.path, "results.json"),
            topResults: staged.results.slice(0, 8).map((item) => ({
                domain: item.domain,
                rank: item.rank,
                snippet: item.snippet.slice(0, 180),
                title: item.title,
                url: item.url,
            })),
        };
    }

    async repo(input: WebRepoInput, call: WebCallContext): Promise<ExtensionJsonValue> {
        call.signal?.throwIfAborted();
        const cfg = await this.#readConfig();
        const secrets = await this.#readSecrets(["GITHUB_TOKEN"]);
        const session = await this.session(call.instance, call.signal);
        const requestOptions = call.signal === undefined ? undefined : { signal: call.signal };

        const result = (await session.request(
            "repo",
            {
                allowPrivateHosts: cfg.allowPrivateHosts,
                ...(input.asArtifact === true ? { asArtifact: true } : {}),
                ...(input.backend === undefined ? {} : { backend: input.backend }),
                ...(input.mode === undefined ? {} : { mode: input.mode }),
                ...(input.question === undefined ? {} : { question: input.question }),
                repo: input.repo,
                secrets,
            },
            requestOptions,
        )) as unknown as HelperRepoResult;

        if (result.overflowed && result.stagingPath) {
            const artifact = await this.#commitArtifactDirectory(
                session,
                call.instance,
                "web-repo",
                result.stagingPath,
                cfg.artifactTtlSeconds,
            );
            return {
                artifactId: artifact.artifactId,
                backend: result.backend,
                contentPath: joinArtifactPath(artifact.path, "content.md"),
                expiresAtMs: artifact.expiresAtMs,
                files: result.files ?? ["index.md", "meta.json", "content.md"],
                indexPath: joinArtifactPath(artifact.path, "index.md"),
                metaPath: joinArtifactPath(artifact.path, "meta.json"),
                mode: result.mode,
                overflowed: true,
                path: artifact.path,
                preview: result.preview ?? "",
                references: result.references,
                repo: result.repo,
            };
        }

        return {
            answer: result.answer ?? "",
            backend: result.backend,
            mode: result.mode,
            overflowed: false,
            references: result.references,
            repo: result.repo,
        };
    }

    async clearCache(instance: string, signal?: AbortSignal): Promise<ExtensionJsonValue> {
        const session = await this.session(instance, signal);
        return await session.request(
            "cache-clear",
            null,
            signal === undefined ? undefined : { signal },
        );
    }

    async status(instance: string, signal?: AbortSignal): Promise<ExtensionJsonValue> {
        signal?.throwIfAborted();
        const cfg = await this.#readConfig();
        const runtime = await this.store.runtime(instance);
        const secrets = await this.#readSecrets([
            "BRAVE_API_KEY",
            "EXA_API_KEY",
            "GITHUB_TOKEN",
            "SEARXNG_URL",
        ]);
        const searxngConfigured = Boolean(
            (cfg.searxngUrl && cfg.searxngUrl.length > 0) || secrets.SEARXNG_URL,
        );
        const braveConfigured = Boolean(secrets.BRAVE_API_KEY);
        const searchBackends = [
            ...(searxngConfigured ? ["searxng"] : []),
            ...(braveConfigured ? ["brave"] : []),
            "exa",
            "ddgs",
            "bing-rss",
        ];
        const browserServiceAvailable =
            (await this.context.capabilities.objects
                ?.has(`/instances/${instance}/browser`, "renderExtract")
                .catch(() => false)) ?? false;
        return {
            browserFallback: {
                enabled: cfg.defaultBrowserFallback,
                serviceAvailable: browserServiceAvailable,
            },
            instance,
            ready: runtime !== undefined,
            runtime:
                runtime === undefined
                    ? null
                    : {
                          executable: runtime.executable,
                          generation: runtime.generation,
                      },
            searchBackends,
            secrets: {
                BRAVE_API_KEY: braveConfigured,
                EXA_API_KEY: Boolean(secrets.EXA_API_KEY),
                GITHUB_TOKEN: Boolean(secrets.GITHUB_TOKEN),
                SEARXNG_URL: Boolean(secrets.SEARXNG_URL),
            },
            sessionActive: this.#sessions.has(instance),
        };
    }

    async doctor(instance: string, signal?: AbortSignal): Promise<ExtensionJsonValue> {
        signal?.throwIfAborted();
        const cfg = await this.#readConfig();
        const runtime = await this.store.runtime(instance);
        const cachedBundles =
            (await this.context.capabilities.assets?.listBundles().catch(() => [])) ?? [];
        const secrets = await this.#readSecrets([
            "BRAVE_API_KEY",
            "EXA_API_KEY",
            "GITHUB_TOKEN",
            "SEARXNG_URL",
        ]);
        const browserServiceAvailable =
            (await this.context.capabilities.objects
                ?.has(`/instances/${instance}/browser`, "renderExtract")
                .catch(() => false)) ?? false;

        let helperOk = false;
        let helperError: string | undefined;
        let helperHint: string | undefined;
        if (runtime === undefined) {
            helperError = `No Web runtime bundle is bound to instance "${instance}".`;
            helperHint =
                cachedBundles.length > 0
                    ? `Run "devshell web runtime use ${instance} ${cachedBundles[0]!.generation}" or "devshell web runtime install ${instance} <runtime-directory>".`
                    : `Run "devshell web runtime install ${instance} <runtime-directory>".`;
        } else {
            try {
                await this.#probe(
                    instance,
                    runtime.generation,
                    runtime.executable,
                    signal ?? new AbortController().signal,
                );
                helperOk = true;
            } catch (error) {
                helperError = error instanceof Error ? error.message : String(error);
                helperHint = `Re-project or reinstall the Web runtime: devshell web runtime use ${instance} ${runtime.generation}`;
            }
        }

        const searxngConfigured = Boolean(
            (cfg.searxngUrl && cfg.searxngUrl.length > 0) || secrets.SEARXNG_URL,
        );
        const braveConfigured = Boolean(secrets.BRAVE_API_KEY);
        const searchBackends = [
            ...(searxngConfigured ? ["searxng"] : []),
            ...(braveConfigured ? ["brave"] : []),
            "exa",
            "ddgs",
            "bing-rss",
        ];

        return {
            browserFallback: {
                enabled: cfg.defaultBrowserFallback,
                ok: !cfg.defaultBrowserFallback || browserServiceAvailable,
                serviceAvailable: browserServiceAvailable,
                ...(cfg.defaultBrowserFallback && !browserServiceAvailable
                    ? {
                          note: "Optional browser extension is not installed/enabled; JS-only pages will fall back to HTTP extraction.",
                      }
                    : {}),
            },
            cachedBundles: cachedBundles.map((bundle) => bundle.generation),
            helper: {
                ok: helperOk,
                ...(helperError === undefined ? {} : { error: helperError }),
                ...(helperHint === undefined ? {} : { hint: helperHint }),
            },
            instance,
            ready: runtime !== undefined && helperOk,
            runtime: {
                installed: runtime !== undefined,
                ...(runtime === undefined
                    ? {}
                    : {
                          executable: runtime.executable,
                          generation: runtime.generation,
                      }),
            },
            searchBackends,
            secrets: {
                BRAVE_API_KEY: braveConfigured,
                EXA_API_KEY: Boolean(secrets.EXA_API_KEY),
                GITHUB_TOKEN: Boolean(secrets.GITHUB_TOKEN),
                SEARXNG_URL: Boolean(secrets.SEARXNG_URL),
            },
            settings: {
                allowPrivateHosts: cfg.allowPrivateHosts,
                artifactTtlSeconds: cfg.artifactTtlSeconds,
                defaultBrowserFallback: cfg.defaultBrowserFallback,
                ...(cfg.searxngUrl === undefined ? {} : { searxngUrl: cfg.searxngUrl }),
            },
        };
    }

    session(instance: string, signal?: AbortSignal): Promise<WebSession> {
        return this.#transition(instance, () => this.#ensureSession(instance, signal));
    }

    closeSession(instance: string): Promise<void> {
        return this.#transition(instance, () => this.#closeSession(instance));
    }

    async retire(instance?: string): Promise<void> {
        const instances = new Set<string>([...this.#sessions.keys(), ...this.#transitions.keys()]);
        const targets = [...instances].filter(
            (candidate) => instance === undefined || candidate === instance,
        );
        await Promise.allSettled(
            targets.map((target) => this.#transition(target, () => this.#closeSession(target))),
        );
    }

    async #assertSafeUrl(
        session: WebSession,
        url: string,
        allowPrivateHosts: readonly string[],
        requestOptions?: { signal?: AbortSignal },
    ): Promise<void> {
        await session.request(
            "check-url",
            {
                allowPrivateHosts: [...allowPrivateHosts],
                url,
            },
            requestOptions,
        );
    }

    async #tryBrowserRender(
        url: string,
        call: WebCallContext,
        allowPrivateHosts: readonly string[],
        timeoutMs?: number,
    ): Promise<
        | { finalUrl: string; html: string; ok: true; status?: number; title: string }
        | { ok: false; reason: string }
    > {
        const objects = this.context.capabilities.objects;
        if (objects === undefined) {
            return { ok: false, reason: "objects capability is unavailable" };
        }
        try {
            const browserPath = `/instances/${call.instance}/browser`;
            const available = await objects.has(browserPath, "renderExtract");
            if (!available) {
                return {
                    ok: false,
                    reason: "optional browser extension is not installed or enabled",
                };
            }
            const rendered = (await objects.invoke({
                context: {
                    ...(call.allowedExtensions === undefined
                        ? {}
                        : { allowedExtensions: call.allowedExtensions }),
                    ...(call.ctxId === undefined ? {} : { ctxId: call.ctxId }),
                    instance: call.instance,
                    ...(call.signal === undefined ? {} : { signal: call.signal }),
                    ...(call.workspace === undefined ? {} : { workspace: call.workspace }),
                },
                input: {
                    allowPrivateHosts: [...allowPrivateHosts],
                    ...(timeoutMs === undefined ? {} : { timeoutMs }),
                    url,
                },
                method: "renderExtract",
                path: browserPath,
            })) as {
                finalUrl?: string;
                html?: string;
                status?: number;
                title?: string;
            } | null;
            if (
                !rendered ||
                typeof rendered.html !== "string" ||
                typeof rendered.finalUrl !== "string"
            ) {
                return { ok: false, reason: "browser.renderExtract returned an empty response" };
            }
            return {
                finalUrl: rendered.finalUrl,
                html: rendered.html,
                ok: true,
                ...(typeof rendered.status === "number" ? { status: rendered.status } : {}),
                title: typeof rendered.title === "string" ? rendered.title : "",
            };
        } catch (error) {
            return {
                ok: false,
                reason: error instanceof Error ? error.message : String(error),
            };
        }
    }

    async #cleanupStaging(session: WebSession, stagingPath: string): Promise<void> {
        if (!stagingPath || session.closed) return;
        await session.request("staging-cleanup", { stagingPath }).catch(() => undefined);
    }

    async #commitArtifactDirectory(
        session: WebSession,
        instance: string,
        kind: string,
        stagingPath: string,
        ttlSeconds: number,
    ): Promise<ExtensionArtifactDirectoryRecord> {
        const artifacts = requireCapability(this.context.capabilities.artifacts, "artifacts");
        try {
            return await artifacts.commitDirectory({
                instance,
                kind,
                removeStaging: true,
                stagingPath,
                ttlSeconds,
            });
        } catch (error) {
            await this.#cleanupStaging(session, stagingPath);
            throw error;
        }
    }

    async #readSecrets(keys: readonly string[]): Promise<Record<string, string>> {
        const secretsCap = this.context.capabilities.secrets;
        if (secretsCap === undefined) return {};
        const result: Record<string, string> = {};
        for (const key of keys) {
            const record = await secretsCap.get(key).catch(() => undefined);
            const secretText =
                record === undefined
                    ? undefined
                    : (record.utf8 ?? Buffer.from(record.base64, "base64").toString("utf8"));
            if (secretText !== undefined && secretText.length > 0) {
                result[key] = secretText;
            }
        }
        return result;
    }

    async #readConfig(): Promise<{
        allowPrivateHosts: string[];
        artifactTtlSeconds: number;
        defaultBrowserFallback: boolean;
        searxngUrl?: string;
    }> {
        return await this.store.settings();
    }

    async #probe(
        instance: string,
        generation: string,
        executable: string,
        signal: AbortSignal,
    ): Promise<void> {
        const workerProcesses = requireCapability(
            this.context.capabilities.workerProcesses,
            "workerProcesses",
        );
        const proc = await workerProcesses.start(
            {
                args: [
                    { collection: "runtime", key: generation, path: "helper.mjs" },
                    { collection: "work", key: "probe" },
                ],
                executable: { collection: "runtime", key: generation, path: executable },
                instance,
            },
            signal,
        );
        const probe = new WebSession(proc, () => {});
        try {
            await probe.request("probe", null, { signal });
        } finally {
            await probe.close();
        }
    }

    async #ensureSession(instance: string, signal?: AbortSignal): Promise<WebSession> {
        signal?.throwIfAborted();
        let pending = this.#sessions.get(instance);
        if (pending !== undefined) {
            const existing = await pending;
            if (!existing.closed) return existing;
            if (this.#sessions.get(instance) === pending) this.#sessions.delete(instance);
            return await this.#ensureSession(instance, signal);
        }
        pending = this.#startHelper(instance, signal);
        this.#sessions.set(instance, pending);
        try {
            return await pending;
        } catch (error) {
            if (this.#sessions.get(instance) === pending) this.#sessions.delete(instance);
            throw error;
        }
    }

    async #ensureRuntime(
        instance: string,
        signal?: AbortSignal,
    ): Promise<{ executable: string; generation: string }> {
        const bound = await this.store.runtime(instance);
        if (bound !== undefined) return bound;

        const assets = this.context.capabilities.assets;
        if (assets !== undefined) {
            const bundles = await assets.listBundles().catch(() => []);
            const effectiveSignal = signal ?? new AbortController().signal;
            for (let i = bundles.length - 1; i >= 0; i -= 1) {
                effectiveSignal.throwIfAborted();
                const candidate = bundles[i]!;
                try {
                    await this.#projectRuntime(
                        instance,
                        candidate.generation,
                        effectiveSignal,
                        false,
                    );
                    const projected = await this.store.runtime(instance);
                    if (projected !== undefined) return projected;
                } catch {
                    // Try any other cached bundle (e.g., different OS/architecture).
                }
            }
        }

        throw new Error(
            `Install a Web runtime for instance "${instance}" first: devshell web runtime install ${instance} <runtime-directory>`,
        );
    }

    async #startHelper(instance: string, signal?: AbortSignal): Promise<WebSession> {
        signal?.throwIfAborted();
        const runtime = await this.#ensureRuntime(instance, signal);
        const workerProcesses = requireCapability(
            this.context.capabilities.workerProcesses,
            "workerProcesses",
        );
        const proc = await workerProcesses.start(
            {
                args: [
                    { collection: "runtime", key: runtime.generation, path: "helper.mjs" },
                    { collection: "work", key: "default" },
                ],
                executable: {
                    collection: "runtime",
                    key: runtime.generation,
                    path: runtime.executable,
                },
                instance,
            },
            signal,
        );
        const session = new WebSession(proc, (error) => {
            this.context.logger.error(`Web helper failed on ${instance}: ${String(error)}`);
        });
        try {
            await session.request("probe", null, signal === undefined ? undefined : { signal });
            return session;
        } catch (error) {
            await session.close().catch(() => undefined);
            throw error;
        }
    }

    async #closeSession(instance: string): Promise<void> {
        const pending = this.#sessions.get(instance);
        if (pending === undefined) return;
        try {
            await (await pending).close();
        } finally {
            if (this.#sessions.get(instance) === pending) this.#sessions.delete(instance);
        }
    }

    async #transition<T>(instance: string, operation: () => Promise<T>): Promise<T> {
        const previous = this.#transitions.get(instance) ?? Promise.resolve();
        const pending = previous.catch(() => undefined).then(operation);
        this.#transitions.set(instance, pending);
        try {
            return await pending;
        } finally {
            if (this.#transitions.get(instance) === pending) this.#transitions.delete(instance);
        }
    }
}
