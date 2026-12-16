import { resolve } from "node:path";
import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    extractGnuOptions,
    parseGnuArgs,
    resolveCliInstance,
    type CliCommandResult,
    type CliModelCommandInvocationContext,
    type CliNativeCommandInvocationContext,
} from "@portable-devshell/extension/cli";
import type {
    WebCallContext,
    WebFetchInput,
    WebRepoInput,
    WebRuntime,
    WebSearchInput,
} from "./WebRuntime.js";

export const WEB_USAGE = [
    "devshell web <command> [--instance <name>] [options]",
    "  search <query> [--limit N] [--backend auto|searxng|brave|exa|ddgs|bing-rss] [--domain host] [--exclude-domain host] [--freshness pd|pw|pm|py]",
    "  fetch <url> [--format auto|html|pdf] [--render auto|http|browser] [--no-cache] [--timeout-ms N]",
    "  repo <owner/repo> [question] [--mode ask|structure|contents] [--backend auto|deepwiki|github] [--artifact]",
    "  doctor | status                         Inspect runtime, helper, secrets, and browser fallback readiness",
    "User management commands (local owner):",
    "  runtime install [instance] <runtime-directory>",
    "  runtime list [--instance <name>]",
    "  runtime use [instance] <generation>",
    "  config list | config set <allowPrivateHosts|artifactTtlSeconds|defaultBrowserFallback|searxngUrl> <json-or-string>",
    "  cache clear",
    "Options may appear before or after the subcommand (GNU getopt style). Omit --instance to use the default/local instance.",
].join("\n");

const GLOBAL_OPTIONS = {
    help: { short: "h", type: "boolean" as const },
    instance: { short: "i", type: "string" as const },
} as const;

export function parseSearchArgs(argv: readonly string[]): WebSearchInput {
    const { positionals, values } = parseGnuArgs(argv, {
        backend: { type: "string" },
        domain: { multiple: true, type: "string" },
        "exclude-domain": { multiple: true, type: "string" },
        freshness: { type: "string" },
        limit: { short: "n", type: "string" },
    });
    const query = positionals.join(" ").trim();
    if (!query) throw new Error("Usage: devshell web search <query> [options]");
    const limit = values.limit === undefined ? undefined : Number(values.limit);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 20)) {
        throw new Error("--limit must be an integer between 1 and 20.");
    }
    const domains = values.domain;
    const excludeDomains = values["exclude-domain"];
    return {
        query,
        ...(limit === undefined ? {} : { limit }),
        ...(values.backend === undefined
            ? {}
            : { backend: values.backend as WebSearchInput["backend"] }),
        ...(domains.length === 0 ? {} : { domains }),
        ...(excludeDomains.length === 0 ? {} : { excludeDomains }),
        ...(values.freshness === undefined ? {} : { freshness: values.freshness }),
    };
}

export function parseFetchArgs(argv: readonly string[]): WebFetchInput {
    const { positionals, values } = parseGnuArgs(argv, {
        format: { type: "string" },
        "no-cache": { type: "boolean" },
        render: { type: "string" },
        "timeout-ms": { type: "string" },
    });
    if (positionals.length === 0) {
        throw new Error("Usage: devshell web fetch <url> [options]");
    }
    if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument for web fetch: ${positionals[1]!}`);
    }
    const timeoutMs =
        values["timeout-ms"] === undefined ? undefined : Number(values["timeout-ms"]);
    if (
        timeoutMs !== undefined &&
        (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60_000)
    ) {
        throw new Error("--timeout-ms must be an integer between 1000 and 60000.");
    }
    return {
        url: positionals[0]!,
        ...(values.format === undefined
            ? {}
            : { format: values.format as WebFetchInput["format"] }),
        ...(values.render === undefined
            ? {}
            : { render: values.render as WebFetchInput["render"] }),
        ...(values["no-cache"] === true ? { noCache: true } : {}),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
    };
}

export function parseRepoArgs(argv: readonly string[]): WebRepoInput {
    const { positionals, values } = parseGnuArgs(argv, {
        artifact: { type: "boolean" },
        backend: { type: "string" },
        mode: { type: "string" },
    });
    const repo = positionals[0];
    if (!repo) throw new Error("Usage: devshell web repo <owner/repo> [question] [options]");
    const question = positionals.slice(1).join(" ").trim() || undefined;
    return {
        repo,
        ...(question === undefined ? {} : { question }),
        ...(values.mode === undefined ? {} : { mode: values.mode as WebRepoInput["mode"] }),
        ...(values.backend === undefined
            ? {}
            : { backend: values.backend as WebRepoInput["backend"] }),
        ...(values.artifact === true ? { asArtifact: true } : {}),
    };
}

export async function executeWebNativeCommand(
    web: WebRuntime,
    args: readonly string[],
    invocation: Pick<
        CliNativeCommandInvocationContext,
        | "availableInstances"
        | "defaultInstance"
        | "invalidDefaultInstance"
        | "localOwner"
        | "signal"
        | "workingDirectory"
    >,
): Promise<CliCommandResult> {
    if (!invocation.localOwner) {
        throw new Error("Web extension management requires the local Control owner.");
    }
    const { rest, values: global } = extractGnuOptions(args, GLOBAL_OPTIONS);
    if (global.help === true || rest.length === 0 || rest[0] === "help") {
        return { kind: "text", text: WEB_USAGE };
    }

    const sub = rest[0]!;
    const tail = rest.slice(1);

    if (sub === "runtime") {
        const action = tail[0];
        const parsed = parseGnuArgs(tail.slice(1), {});
        if (action === "list") {
            if (parsed.positionals.length > 0) {
                throw new Error("Usage: devshell web runtime list [--instance <name>]");
            }
            const runtimes = await web.store.runtimes();
            const filtered =
                global.instance === undefined
                    ? runtimes
                    : runtimes.filter((entry) => entry.instance === global.instance);
            return { kind: "json", value: filtered as unknown as ExtensionJsonValue };
        }
        if (action === "install") {
            let targetInstance: string;
            let directoryArg: string;
            if (parsed.positionals.length === 2 && global.instance === undefined) {
                targetInstance = parsed.positionals[0]!;
                directoryArg = parsed.positionals[1]!;
            } else if (parsed.positionals.length === 1) {
                targetInstance = resolveCliInstance({
                    availableInstances: invocation.availableInstances,
                    command: "web",
                    defaultInstance: invocation.defaultInstance,
                    flag: global.instance,
                    invalidDefaultInstance: invocation.invalidDefaultInstance,
                });
                directoryArg = parsed.positionals[0]!;
            } else {
                throw new Error(
                    "Usage: devshell web runtime install [instance] <runtime-directory>",
                );
            }
            const value = await web.install(
                targetInstance,
                resolve(invocation.workingDirectory ?? ".", directoryArg),
                invocation.signal,
            );
            return { kind: "json", value };
        }
        if (action === "use") {
            let targetInstance: string;
            let generation: string;
            if (parsed.positionals.length === 2 && global.instance === undefined) {
                targetInstance = parsed.positionals[0]!;
                generation = parsed.positionals[1]!;
            } else if (parsed.positionals.length === 1) {
                targetInstance = resolveCliInstance({
                    availableInstances: invocation.availableInstances,
                    command: "web",
                    defaultInstance: invocation.defaultInstance,
                    flag: global.instance,
                    invalidDefaultInstance: invocation.invalidDefaultInstance,
                });
                generation = parsed.positionals[0]!;
            } else {
                throw new Error("Usage: devshell web runtime use [instance] <generation>");
            }
            const value = await web.useRuntime(targetInstance, generation, invocation.signal);
            return { kind: "json", value };
        }
        throw new Error(
            "Usage: devshell web runtime <install [instance] <dir> | list [--instance <name>] | use [instance] <generation>>",
        );
    }

    if (sub === "config") {
        if (global.instance !== undefined) {
            throw new Error(
                "Web config settings are global across instances; omit --instance.",
            );
        }
        const action = tail[0];
        const parsed = parseGnuArgs(tail.slice(1), {});
        if (action === "list" && parsed.positionals.length === 0) {
            return {
                kind: "json",
                value: (await web.store.settings()) as unknown as ExtensionJsonValue,
            };
        }
        if (action === "set" && parsed.positionals.length === 2) {
            const key = parsed.positionals[0]!;
            const raw = parsed.positionals[1]!;
            let parsedValue: unknown = raw;
            if (key === "allowPrivateHosts") {
                parsedValue = raw.trim().startsWith("[")
                    ? JSON.parse(raw)
                    : raw
                          .split(",")
                          .map((item) => item.trim())
                          .filter(Boolean);
            } else if (key === "artifactTtlSeconds") {
                parsedValue = Number(raw);
            } else if (key === "defaultBrowserFallback") {
                parsedValue = raw === "true";
            }
            return {
                kind: "json",
                value: (await web.store.setSetting(
                    key,
                    parsedValue,
                )) as unknown as ExtensionJsonValue,
            };
        }
        throw new Error("Usage: devshell web config <list | set <key> <value>>");
    }

    const instance = resolveCliInstance({
        availableInstances: invocation.availableInstances,
        command: "web",
        defaultInstance: invocation.defaultInstance,
        flag: global.instance,
        invalidDefaultInstance: invocation.invalidDefaultInstance,
    });

    if (sub === "cache") {
        const parsed = parseGnuArgs(tail, {});
        if (parsed.positionals.length === 1 && parsed.positionals[0] === "clear") {
            return {
                kind: "json",
                value: await web.clearCache(instance, invocation.signal),
            };
        }
        throw new Error("Usage: devshell web cache clear [--instance <name>]");
    }

    return await executeWebOperation(web, rest, {
        instance,
        signal: invocation.signal,
    });
}

export async function executeWebModelCommand(
    web: WebRuntime,
    args: readonly string[],
    invocation: Pick<
        CliModelCommandInvocationContext,
        "ctxId" | "instance" | "signal" | "workspace"
    >,
): Promise<CliCommandResult> {
    const { rest, values: global } = extractGnuOptions(args, GLOBAL_OPTIONS);
    if (global.help === true || rest.length === 0 || rest[0] === "help") {
        return { kind: "text", text: WEB_USAGE };
    }
    const instance = resolveCliInstance({
        boundInstance: invocation.instance,
        command: "web",
        flag: global.instance,
    });
    if (rest[0] === "runtime" || rest[0] === "cache" || rest[0] === "config") {
        throw new Error(
            "Web runtime, config, and cache management require the local Control owner.",
        );
    }
    return await executeWebOperation(web, rest, {
        ...(invocation.ctxId === undefined ? {} : { ctxId: invocation.ctxId }),
        instance,
        signal: invocation.signal,
        workspace: invocation.workspace,
    });
}

async function executeWebOperation(
    web: WebRuntime,
    argv: readonly string[],
    call: WebCallContext,
): Promise<CliCommandResult> {
    const subcommand = argv[0];
    const rest = argv.slice(1);
    switch (subcommand) {
        case "search":
            return { kind: "json", value: await web.search(parseSearchArgs(rest), call) };
        case "fetch":
            return { kind: "json", value: await web.fetch(parseFetchArgs(rest), call) };
        case "repo":
            return { kind: "json", value: await web.repo(parseRepoArgs(rest), call) };
        case "doctor": {
            const parsed = parseGnuArgs(rest, {});
            if (parsed.positionals.length > 0) {
                throw new Error("Usage: devshell web doctor [--instance <name>]");
            }
            return { kind: "json", value: await web.doctor(call.instance, call.signal) };
        }
        case "status": {
            const parsed = parseGnuArgs(rest, {});
            if (parsed.positionals.length > 0) {
                throw new Error("Usage: devshell web status [--instance <name>]");
            }
            return { kind: "json", value: await web.status(call.instance, call.signal) };
        }
        default:
            throw new Error(
                `Unknown web subcommand: ${String(subcommand ?? "")}. Run "devshell web --help".`,
            );
    }
}
