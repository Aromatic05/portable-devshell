import { resolve } from "node:path";
import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type { CliCommandResult } from "@portable-devshell/extension/cli";
import type {
    WebCallContext,
    WebFetchInput,
    WebRepoInput,
    WebRuntime,
    WebSearchInput,
} from "./WebRuntime.js";

export const WEB_USAGE = [
    "devshell web [--instance <name>] <command>",
    "  search <query> [--limit N] [--backend auto|searxng|brave|exa|ddgs|bing-rss] [--domain host] [--exclude-domain host] [--freshness pd|pw|pm|py]",
    "  fetch <url> [--format auto|html|pdf] [--render auto|http|browser] [--no-cache] [--timeout-ms N]",
    "  repo <owner/repo> [question] [--mode ask|structure|contents] [--backend auto|deepwiki|github] [--artifact]",
    "User management commands (local owner):",
    "  runtime install <instance> <runtime-directory>",
    "  runtime list",
    "  runtime use <instance> <generation>",
    "  config list | config set <allowPrivateHosts|artifactTtlSeconds|defaultBrowserFallback|searxngUrl> <json-or-string>",
    "  cache clear",
    "Search and fetch materialize real read-only directory Artifacts on the target Worker.",
].join("\n");

function isHelp(argv: readonly string[]): boolean {
    return (
        argv.length === 0 ||
        (argv.length === 1 && ["help", "--help", "-h"].includes(argv[0]!))
    );
}

function parseLeadingInstance(
    args: readonly string[],
    boundInstance?: string,
): { argv: string[]; instance: string } {
    const argv = [...args];
    let instance = boundInstance;
    let seenInstance = false;
    while (argv.length > 0) {
        const flag = argv[0]!;
        if (flag === "--instance" || flag.startsWith("--instance=")) {
            if (boundInstance !== undefined) {
                throw new Error(
                    "The model web command binds to its current instance; omit --instance.",
                );
            }
            if (seenInstance) throw new Error("Duplicate --instance flag.");
            seenInstance = true;
            argv.shift();
            instance =
                flag === "--instance" ? argv.shift() : flag.slice("--instance=".length);
            if (!instance) throw new Error("Specify --instance <name>.");
            continue;
        }
        break;
    }
    if (!instance) throw new Error("Specify --instance <name>.");
    return { argv, instance };
}

function nextValue(argv: readonly string[], index: number, flag: string): string {
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`Missing value for ${flag}.`);
    return value;
}

export function parseSearchArgs(argv: readonly string[]): WebSearchInput {
    const queryParts: string[] = [];
    let limit: number | undefined;
    let backend: WebSearchInput["backend"];
    const domains: string[] = [];
    const excludeDomains: string[] = [];
    let freshness: string | undefined;

    for (let i = 0; i < argv.length; i += 1) {
        const token = argv[i]!;
        if (token === "--limit") {
            limit = Number(nextValue(argv, i, token));
            i += 1;
        } else if (token.startsWith("--limit=")) {
            limit = Number(token.slice("--limit=".length));
        } else if (token === "--backend") {
            backend = nextValue(argv, i, token) as WebSearchInput["backend"];
            i += 1;
        } else if (token.startsWith("--backend=")) {
            backend = token.slice("--backend=".length) as WebSearchInput["backend"];
        } else if (token === "--domain") {
            domains.push(nextValue(argv, i, token));
            i += 1;
        } else if (token.startsWith("--domain=")) {
            domains.push(token.slice("--domain=".length));
        } else if (token === "--exclude-domain") {
            excludeDomains.push(nextValue(argv, i, token));
            i += 1;
        } else if (token.startsWith("--exclude-domain=")) {
            excludeDomains.push(token.slice("--exclude-domain=".length));
        } else if (token === "--freshness") {
            freshness = nextValue(argv, i, token);
            i += 1;
        } else if (token.startsWith("--freshness=")) {
            freshness = token.slice("--freshness=".length);
        } else if (token.startsWith("--")) {
            throw new Error(`Unknown web search option: ${token}`);
        } else {
            queryParts.push(token);
        }
    }
    const query = queryParts.join(" ").trim();
    if (!query) throw new Error("Usage: devshell web search <query> [options]");
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 20)) {
        throw new Error("--limit must be an integer between 1 and 20.");
    }
    return {
        query,
        ...(limit === undefined ? {} : { limit }),
        ...(backend === undefined ? {} : { backend }),
        ...(domains.length === 0 ? {} : { domains }),
        ...(excludeDomains.length === 0 ? {} : { excludeDomains }),
        ...(freshness === undefined ? {} : { freshness }),
    };
}

export function parseFetchArgs(argv: readonly string[]): WebFetchInput {
    let url: string | undefined;
    let format: WebFetchInput["format"];
    let render: WebFetchInput["render"];
    let noCache = false;
    let timeoutMs: number | undefined;

    for (let i = 0; i < argv.length; i += 1) {
        const token = argv[i]!;
        if (token === "--format") {
            format = nextValue(argv, i, token) as WebFetchInput["format"];
            i += 1;
        } else if (token.startsWith("--format=")) {
            format = token.slice("--format=".length) as WebFetchInput["format"];
        } else if (token === "--render") {
            render = nextValue(argv, i, token) as WebFetchInput["render"];
            i += 1;
        } else if (token.startsWith("--render=")) {
            render = token.slice("--render=".length) as WebFetchInput["render"];
        } else if (token === "--no-cache") {
            noCache = true;
        } else if (token === "--timeout-ms") {
            timeoutMs = Number(nextValue(argv, i, token));
            i += 1;
        } else if (token.startsWith("--timeout-ms=")) {
            timeoutMs = Number(token.slice("--timeout-ms=".length));
        } else if (token.startsWith("--")) {
            throw new Error(`Unknown web fetch option: ${token}`);
        } else if (url === undefined) {
            url = token;
        } else {
            throw new Error(`Unexpected extra argument for web fetch: ${token}`);
        }
    }
    if (!url) throw new Error("Usage: devshell web fetch <url> [options]");
    if (
        timeoutMs !== undefined &&
        (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60_000)
    ) {
        throw new Error("--timeout-ms must be an integer between 1000 and 60000.");
    }
    return {
        url,
        ...(format === undefined ? {} : { format }),
        ...(render === undefined ? {} : { render }),
        ...(noCache ? { noCache: true } : {}),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
    };
}

export function parseRepoArgs(argv: readonly string[]): WebRepoInput {
    const positionals: string[] = [];
    let mode: WebRepoInput["mode"];
    let backend: WebRepoInput["backend"];
    let asArtifact = false;

    for (let i = 0; i < argv.length; i += 1) {
        const token = argv[i]!;
        if (token === "--mode") {
            mode = nextValue(argv, i, token) as WebRepoInput["mode"];
            i += 1;
        } else if (token.startsWith("--mode=")) {
            mode = token.slice("--mode=".length) as WebRepoInput["mode"];
        } else if (token === "--backend") {
            backend = nextValue(argv, i, token) as WebRepoInput["backend"];
            i += 1;
        } else if (token.startsWith("--backend=")) {
            backend = token.slice("--backend=".length) as WebRepoInput["backend"];
        } else if (token === "--artifact") {
            asArtifact = true;
        } else if (token.startsWith("--")) {
            throw new Error(`Unknown web repo option: ${token}`);
        } else {
            positionals.push(token);
        }
    }
    const repo = positionals[0];
    if (!repo) throw new Error("Usage: devshell web repo <owner/repo> [question] [options]");
    const question = positionals.slice(1).join(" ").trim() || undefined;
    return {
        repo,
        ...(question === undefined ? {} : { question }),
        ...(mode === undefined ? {} : { mode }),
        ...(backend === undefined ? {} : { backend }),
        ...(asArtifact ? { asArtifact: true } : {}),
    };
}

export async function executeWebNativeCommand(
    web: WebRuntime,
    args: readonly string[],
    invocation: {
        localOwner: boolean;
        signal: AbortSignal;
        workingDirectory?: string;
    },
): Promise<CliCommandResult> {
    if (!invocation.localOwner) {
        throw new Error("Web extension management requires the local Control owner.");
    }
    if (isHelp(args)) return { kind: "text", text: WEB_USAGE };

    if (args[0] === "runtime") {
        if (args[1] === "install") {
            if (args.length !== 4) {
                throw new Error("Usage: devshell web runtime install <instance> <directory>");
            }
            const value = await web.install(
                args[2]!,
                resolve(invocation.workingDirectory ?? ".", args[3]!),
                invocation.signal,
            );
            return { kind: "json", value };
        }
        if (args[1] === "list") {
            const value = (await web.store.runtimes()) as unknown as ExtensionJsonValue;
            return { kind: "json", value };
        }
        if (args[1] === "use" && args.length === 4) {
            const value = await web.useRuntime(args[2]!, args[3]!, invocation.signal);
            return { kind: "json", value };
        }
        throw new Error(
            "Usage: devshell web runtime <install <instance> <dir> | list | use <instance> <generation>>",
        );
    }

    if (args[0] === "config") {
        if (args[1] === "list" && args.length === 2) {
            return {
                kind: "json",
                value: (await web.store.settings()) as unknown as ExtensionJsonValue,
            };
        }
        if (args[1] === "set" && args.length === 4) {
            const key = args[2]!;
            const raw = args[3]!;
            let parsed: unknown = raw;
            if (key === "allowPrivateHosts") {
                parsed = raw.trim().startsWith("[")
                    ? JSON.parse(raw)
                    : raw
                          .split(",")
                          .map((item) => item.trim())
                          .filter(Boolean);
            } else if (key === "artifactTtlSeconds") {
                parsed = Number(raw);
            } else if (key === "defaultBrowserFallback") {
                parsed = raw === "true";
            }
            return {
                kind: "json",
                value: (await web.store.setSetting(
                    key,
                    parsed,
                )) as unknown as ExtensionJsonValue,
            };
        }
        throw new Error("Usage: devshell web config <list | set <key> <value>>");
    }

    const { argv, instance } = parseLeadingInstance(args);
    if (isHelp(argv)) return { kind: "text", text: WEB_USAGE };

    if (argv[0] === "cache" && argv[1] === "clear" && argv.length === 2) {
        return {
            kind: "json",
            value: await web.clearCache(instance, invocation.signal),
        };
    }

    return await executeWebOperation(web, argv, {
        instance,
        signal: invocation.signal,
    });
}

export async function executeWebModelCommand(
    web: WebRuntime,
    args: readonly string[],
    invocation: {
        ctxId?: string;
        instance: string;
        signal: AbortSignal;
        workspace: string;
    },
): Promise<CliCommandResult> {
    if (isHelp(args)) return { kind: "text", text: WEB_USAGE };
    const { argv, instance } = parseLeadingInstance(args, invocation.instance);
    if (isHelp(argv)) return { kind: "text", text: WEB_USAGE };
    if (argv[0] === "runtime" || argv[0] === "cache" || argv[0] === "config") {
        throw new Error("Web runtime, config, and cache management require the local Control owner.");
    }
    return await executeWebOperation(web, argv, {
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
        default:
            throw new Error(`Unknown web subcommand: ${String(subcommand ?? "")}. Run "devshell web --help".`);
    }
}
