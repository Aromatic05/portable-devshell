import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import type {
    WebCallContext,
    WebFetchInput,
    WebRepoInput,
    WebRuntime,
    WebSearchInput,
} from "./WebRuntime.js";

function asRecord(value: ExtensionJsonValue | undefined): Record<string, ExtensionJsonValue> {
    if (value && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, ExtensionJsonValue>;
    }
    return {};
}

function readString(record: Record<string, ExtensionJsonValue>, key: string): string {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
    throw new TypeError(`devshell.web.${key} must be a non-empty string.`);
}

function readOptionalString(
    record: Record<string, ExtensionJsonValue>,
    key: string,
): string | undefined {
    const value = record[key];
    if (value === undefined) return undefined;
    if (typeof value === "string") return value;
    throw new TypeError(`devshell.web.${key} must be a string.`);
}

function readOptionalStringArray(
    record: Record<string, ExtensionJsonValue>,
    key: string,
): string[] | undefined {
    const value = record[key];
    if (value === undefined) return undefined;
    if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
        return value as string[];
    }
    throw new TypeError(`devshell.web.${key} must be an array of strings.`);
}

function toCallContext(invocation: CodeObjectInvocationContext): WebCallContext {
    if (!invocation.instance) {
        throw new Error("devshell.web requires a bound instance.");
    }
    return {
        ...(invocation.allowedExtensions === undefined
            ? {}
            : { allowedExtensions: invocation.allowedExtensions }),
        ...(invocation.ctxId === undefined ? {} : { ctxId: invocation.ctxId }),
        instance: invocation.instance,
        signal: invocation.signal,
        ...(invocation.workspace === undefined ? {} : { workspace: invocation.workspace }),
    };
}

export function createWebCodeObject(web: WebRuntime): CodeObjectBinding {
    return {
        async invoke(
            method: string,
            input: ExtensionJsonValue,
            invocation: CodeObjectInvocationContext,
        ): Promise<ExtensionJsonValue> {
            const call = toCallContext(invocation);
            const args = asRecord(input);
            switch (method) {
                case "search": {
                    const query = readString(args, "query");
                    const limit = typeof args.limit === "number" ? args.limit : undefined;
                    const backend = readOptionalString(args, "backend") as
                        | WebSearchInput["backend"]
                        | undefined;
                    const domains = readOptionalStringArray(args, "domains");
                    const excludeDomains = readOptionalStringArray(args, "excludeDomains");
                    const freshness = readOptionalString(args, "freshness");
                    return await web.search(
                        {
                            query,
                            ...(limit === undefined ? {} : { limit }),
                            ...(backend === undefined ? {} : { backend }),
                            ...(domains === undefined ? {} : { domains }),
                            ...(excludeDomains === undefined ? {} : { excludeDomains }),
                            ...(freshness === undefined ? {} : { freshness }),
                        },
                        call,
                    );
                }
                case "fetch": {
                    const url = readString(args, "url");
                    const format = readOptionalString(args, "format") as
                        | WebFetchInput["format"]
                        | undefined;
                    const render = readOptionalString(args, "render") as
                        | WebFetchInput["render"]
                        | undefined;
                    const noCache = args.noCache === true;
                    const timeoutMs =
                        typeof args.timeoutMs === "number" ? args.timeoutMs : undefined;
                    return await web.fetch(
                        {
                            url,
                            ...(format === undefined ? {} : { format }),
                            ...(render === undefined ? {} : { render }),
                            ...(noCache ? { noCache: true } : {}),
                            ...(timeoutMs === undefined ? {} : { timeoutMs }),
                        },
                        call,
                    );
                }
                case "repo": {
                    const repo = readString(args, "repo");
                    const question = readOptionalString(args, "question");
                    const mode = readOptionalString(args, "mode") as
                        | WebRepoInput["mode"]
                        | undefined;
                    const backend = readOptionalString(args, "backend") as
                        | WebRepoInput["backend"]
                        | undefined;
                    const asArtifact = args.asArtifact === true;
                    return await web.repo(
                        {
                            repo,
                            ...(question === undefined ? {} : { question }),
                            ...(mode === undefined ? {} : { mode }),
                            ...(backend === undefined ? {} : { backend }),
                            ...(asArtifact ? { asArtifact: true } : {}),
                        },
                        call,
                    );
                }
                case "clearCache": {
                    if (!invocation.localOwner) {
                        throw new Error("devshell.web.clearCache requires the local Control owner.");
                    }
                    return await web.clearCache(call.instance, call.signal);
                }
                default:
                    throw new Error(`Unknown devshell.web method: ${method}`);
            }
        },
    };
}
