import { resolve } from "node:path";
import { ExtensionError, type ExtensionJsonValue } from "@portable-devshell/extension";
import {
    Type,
    defineCapabilityObject,
    nonEmpty,
    optBool,
    optStr,
    strictObj,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import type { ContextScopeTracker } from "@portable-devshell/extension/context";
import type {
    WebCallContext,
    WebFetchInput,
    WebRepoInput,
    WebRuntime,
    WebSearchInput,
} from "./WebRuntime.js";

const optEnum = <T extends readonly string[]>(values: T) =>
    Type.Optional(Type.Union(values.map((v) => Type.Literal(v))));

export const webCapability = defineCapabilityObject({
    cli: {
        summary:
            "Search the web, fetch pages/PDFs into directory artifacts, and research repositories on a Worker",
        title: "Web Research",
    },
    id: "web",
    methods: [
        {
            cli: {
                flagNames: { domains: "domain", excludeDomains: "exclude-domain" },
                positionals: ["query"],
                shortFlags: { n: "limit" },
                variadicPositional: true,
            },
            example: "await devshell.web.search({ query: 'rust landlock sandbox', limit: 8 })",
            input: strictObj({
                backend: optEnum(["auto", "searxng", "brave", "exa", "ddgs", "bing-rss"]),
                domains: Type.Optional(Type.Array(nonEmpty)),
                excludeDomains: Type.Optional(Type.Array(nonEmpty)),
                freshness: optStr,
                limit: Type.Optional(Type.Integer({ maximum: 20, minimum: 1 })),
                query: nonEmpty,
            }),
            name: "search",
            summary:
                "Run deterministic web search and materialize a read-only directory artifact (index.md, meta.json, results.json, results.md).",
        },
        {
            cli: { positionals: ["url"] },
            example: "await devshell.web.fetch({ url: 'https://arxiv.org/abs/2301.00001' })",
            input: strictObj({
                format: optEnum(["auto", "html", "pdf"]),
                noCache: optBool,
                render: optEnum(["auto", "http", "browser"]),
                timeoutMs: Type.Optional(Type.Integer({ maximum: 60_000, minimum: 1000 })),
                url: nonEmpty,
            }),
            name: "fetch",
            summary:
                "Fetch a webpage, PDF, or arXiv paper on the Worker and materialize a read-only directory artifact (index.md, meta.json, content.md, source/).",
        },
        {
            cli: {
                flagNames: { asArtifact: "artifact" },
                positionals: ["repo", "question"],
                variadicPositional: true,
            },
            example:
                "await devshell.web.repo({ repo: 'owner/repo', question: 'How is routing structured?' })",
            input: strictObj({
                asArtifact: optBool,
                backend: optEnum(["auto", "deepwiki", "github"]),
                mode: optEnum(["ask", "structure", "contents"]),
                question: optStr,
                repo: nonEmpty,
            }),
            name: "repo",
            summary:
                "Research a GitHub repository via DeepWiki (primary) or GitHub API (fallback).",
        },
        {
            example: "await devshell.web.doctor()",
            name: "doctor",
            summary: "Inspect runtime, helper, secrets, and browser fallback readiness.",
        },
        {
            example: "await devshell.web.status()",
            name: "status",
            summary: "Inspect Web runtime, search backends, and session status.",
        },
        {
            audiences: ["native"],
            cli: { aliases: ["cache clear"] },
            mutating: true,
            name: "clearCache",
            summary: "Clear the Worker helper fetch cache and search circuit breaker state.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            cli: { aliases: ["runtime list"], optionalInstance: true },
            input: strictObj({ instance: optStr }),
            name: "runtimeList",
            summary: "List installed Web runtimes across instances.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            cli: {
                aliases: ["runtime install"],
                optionalInstance: true,
                positionals: ["target", "directory"],
            },
            input: strictObj({ directory: optStr, target: optStr }),
            mutating: true,
            name: "runtimeInstall",
            summary: "Install a Web runtime bundle onto an instance.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            cli: {
                aliases: ["runtime use"],
                optionalInstance: true,
                positionals: ["target", "generation"],
            },
            input: strictObj({ generation: optStr, target: optStr }),
            mutating: true,
            name: "runtimeUse",
            summary: "Activate an installed Web runtime generation on an instance.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            cli: { aliases: ["config list"], optionalInstance: true },
            input: strictObj({ instance: optStr }),
            name: "configList",
            summary: "List global Web extension settings.",
            visibility: "owner",
        },
        {
            audiences: ["native"],
            cli: { aliases: ["config set"], optionalInstance: true, positionals: ["key", "value"] },
            input: strictObj({
                instance: optStr,
                key: nonEmpty,
                value: Type.Union([
                    Type.String(),
                    Type.Number(),
                    Type.Boolean(),
                    Type.Array(Type.String()),
                ]),
            }),
            mutating: true,
            name: "configSet",
            summary: "Update a global Web extension setting.",
            visibility: "owner",
        },
    ],
    requiresWorkspace: false,
    scopeLevel: "instance",
    summary:
        "Worker-side web search, URL/PDF fetch (materialized as real read-only directory artifacts), and repository research.",
});

export const webCapabilityDescriptor = webCapability.descriptor;

function assertOwner(ctx: CodeObjectInvocationContext, method: string): void {
    if (ctx.audience !== "native" || !ctx.localOwner) {
        throw new ExtensionError({
            code: "control.ownerAccessDenied",
            message: `Method "web.${method}" requires Owner authority.`,
            retryable: false,
        });
    }
}

function assertNativeOwnerIfNative(ctx: CodeObjectInvocationContext, method: string): void {
    if (ctx.audience === "native" && !ctx.localOwner) assertOwner(ctx, method);
}

function requireInstance(ctx: CodeObjectInvocationContext): string {
    if (typeof ctx.instance === "string" && ctx.instance.length > 0) return ctx.instance;
    throw new Error("devshell.web requires a bound instance.");
}

function toCallContext(ctx: CodeObjectInvocationContext, method: string): WebCallContext {
    ctx.signal.throwIfAborted();
    assertNativeOwnerIfNative(ctx, method);
    return {
        ...(ctx.allowedExtensions === undefined
            ? {}
            : { allowedExtensions: ctx.allowedExtensions }),
        ...(ctx.ctxId === undefined ? {} : { ctxId: ctx.ctxId }),
        instance: requireInstance(ctx),
        signal: ctx.signal,
        ...(ctx.workspace === undefined ? {} : { workspace: ctx.workspace }),
    };
}

function resolveRuntimeTarget(
    args: Record<string, ExtensionJsonValue>,
    ctx: CodeObjectInvocationContext,
    field: "directory" | "generation",
    usage: string,
): { instance: string; value: string } {
    const target = typeof args.target === "string" ? args.target : undefined;
    const second = typeof args[field] === "string" ? args[field] : undefined;
    if (target !== undefined && second !== undefined) return { instance: target, value: second };
    const value = second ?? target;
    if (value === undefined) throw new Error(`Usage: ${usage}`);
    return { instance: requireInstance(ctx), value };
}

function parseConfigValue(key: string, raw: ExtensionJsonValue): unknown {
    if (typeof raw !== "string") return raw;
    const trimmed = raw.trim();
    if (key === "allowPrivateHosts") {
        if (trimmed.startsWith("[")) {
            try {
                return JSON.parse(trimmed) as unknown;
            } catch {
                throw new TypeError(
                    'Web setting "allowPrivateHosts" must be valid JSON or a comma-separated list.',
                );
            }
        }
        return trimmed
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean);
    }
    if (key === "artifactTtlSeconds") {
        if (!/^-?\d+$/.test(trimmed)) {
            throw new TypeError(
                'Web setting "artifactTtlSeconds" must be an integer between 60 and 86400.',
            );
        }
        return Number(trimmed);
    }
    if (key === "defaultBrowserFallback") {
        const lower = trimmed.toLowerCase();
        if (lower === "true") return true;
        if (lower === "false") return false;
        throw new TypeError(
            'Web setting "defaultBrowserFallback" must be a boolean ("true" or "false").',
        );
    }
    return raw;
}

export function createWebCapabilityBinding(
    web: WebRuntime,
    scopes?: ContextScopeTracker,
): CodeObjectBinding {
    const runScoped = async <T>(
        instance: string,
        ctx: CodeObjectInvocationContext,
        attach: boolean,
        op: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> => {
        const execute = async (signal: AbortSignal): Promise<T> => {
            if (attach) scopes?.attachSession(instance, instance, ctx.ctxId);
            return await op(signal);
        };
        return scopes === undefined
            ? await execute(ctx.signal)
            : await scopes.run(instance, ctx.ctxId, ctx.signal, execute);
    };
    return webCapability.bind({
        clearCache: async (_args, ctx) => {
            ctx.signal.throwIfAborted();
            assertOwner(ctx, "clearCache");
            const instance = requireInstance(ctx);
            return await runScoped(instance, ctx, true, (signal) =>
                web.clearCache(instance, signal),
            );
        },
        configList: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            assertOwner(ctx, "configList");
            if (args.instance !== undefined) {
                throw new Error(
                    "Web config settings are global across instances; omit --instance.",
                );
            }
            return (await web.store.settings()) as unknown as ExtensionJsonValue;
        },
        configSet: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            assertOwner(ctx, "configSet");
            if (args.instance !== undefined) {
                throw new Error(
                    "Web config settings are global across instances; omit --instance.",
                );
            }
            const key = args.key as string;
            return (await web.store.setSetting(
                key,
                parseConfigValue(key, args.value!),
            )) as unknown as ExtensionJsonValue;
        },
        doctor: async (_args, ctx) => {
            const call = toCallContext(ctx, "doctor");
            return await runScoped(call.instance, ctx, false, (signal) =>
                web.doctor(call.instance, signal),
            );
        },
        fetch: async (args, ctx) => {
            const call = toCallContext(ctx, "fetch");
            return await runScoped(call.instance, ctx, true, (signal) =>
                web.fetch(args as unknown as WebFetchInput, { ...call, signal }),
            );
        },
        repo: async (args, ctx) => {
            const call = toCallContext(ctx, "repo");
            return await runScoped(call.instance, ctx, true, (signal) =>
                web.repo(args as unknown as WebRepoInput, { ...call, signal }),
            );
        },
        runtimeInstall: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            assertOwner(ctx, "runtimeInstall");
            const { instance, value } = resolveRuntimeTarget(
                args,
                ctx,
                "directory",
                "devshell web runtime install [instance] <runtime-directory>",
            );
            return await runScoped(instance, ctx, false, async (signal) => {
                const result = await web.install(
                    instance,
                    resolve(ctx.workingDirectory ?? ".", value),
                    signal,
                );
                scopes?.clearSession(instance);
                return result;
            });
        },
        runtimeList: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            assertOwner(ctx, "runtimeList");
            const runtimes = await web.store.runtimes();
            const filtered =
                args.instance === undefined
                    ? runtimes
                    : runtimes.filter((entry) => entry.instance === args.instance);
            return filtered as unknown as ExtensionJsonValue;
        },
        runtimeUse: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            assertOwner(ctx, "runtimeUse");
            const { instance, value } = resolveRuntimeTarget(
                args,
                ctx,
                "generation",
                "devshell web runtime use [instance] <generation>",
            );
            return await runScoped(instance, ctx, false, async (signal) => {
                const result = await web.useRuntime(instance, value, signal);
                scopes?.clearSession(instance);
                return result;
            });
        },
        search: async (args, ctx) => {
            const call = toCallContext(ctx, "search");
            return await runScoped(call.instance, ctx, true, (signal) =>
                web.search(args as unknown as WebSearchInput, { ...call, signal }),
            );
        },
        status: async (_args, ctx) => {
            const call = toCallContext(ctx, "status");
            return await runScoped(call.instance, ctx, false, (signal) =>
                web.status(call.instance, signal),
            );
        },
    });
}
