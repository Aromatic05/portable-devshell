import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface McpProfile {
    readonly headers?: Readonly<Record<string, string>>;
    readonly name: string;
    readonly timeoutMs?: number;
    readonly url: string;
}

export interface McpProfileOptions {
    readonly headers?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
}

export interface McpProfileUpdate {
    readonly headers?: Readonly<Record<string, string>> | null;
    readonly timeoutMs?: number | null;
    readonly url?: string;
}

interface McpProfileDocument {
    profiles: McpProfile[];
    version: 1;
}

const MAX_TIMEOUT_MS = 600_000;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const RESERVED_HEADER_NAMES = new Set([
    "__proto__",
    "accept",
    "connection",
    "content-length",
    "content-type",
    "host",
    "keep-alive",
    "mcp-protocol-version",
    "mcp-session-id",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
]);

export class McpProfileStore {
    readonly #path: string;
    #mutation: Promise<void> = Promise.resolve();

    constructor(stateDirectory: string) {
        this.#path = join(stateDirectory, "profiles.json");
    }

    async list(): Promise<readonly McpProfile[]> {
        return [...(await this.#read()).profiles].sort((left, right) =>
            left.name.localeCompare(right.name),
        );
    }

    async get(name: string): Promise<McpProfile | undefined> {
        return (await this.#read()).profiles.find((profile) => profile.name === name);
    }

    async add(profile: McpProfile): Promise<McpProfile> {
        return await this.#mutate(async (document) => {
            if (document.profiles.some((candidate) => candidate.name === profile.name)) {
                throw new Error(`MCP profile ${profile.name} already exists.`);
            }
            document.profiles.push(profile);
            return profile;
        });
    }

    async update(name: string, patch: McpProfileUpdate): Promise<McpProfile> {
        return await this.#mutate((document) => {
            const index = document.profiles.findIndex((profile) => profile.name === name);
            if (index < 0) throw new Error(`MCP profile ${name} does not exist.`);
            const current = document.profiles[index]!;
            const nextHeaders =
                patch.headers === null
                    ? undefined
                    : patch.headers !== undefined
                      ? patch.headers
                      : current.headers;
            const nextTimeoutMs =
                patch.timeoutMs === null
                    ? undefined
                    : patch.timeoutMs !== undefined
                      ? patch.timeoutMs
                      : current.timeoutMs;
            const updated = validateMcpProfile(name, patch.url ?? current.url, {
                ...(nextHeaders === undefined ? {} : { headers: nextHeaders }),
                ...(nextTimeoutMs === undefined ? {} : { timeoutMs: nextTimeoutMs }),
            });
            document.profiles[index] = updated;
            return updated;
        });
    }

    async remove(name: string): Promise<McpProfile> {
        return await this.#mutate(async (document) => {
            const index = document.profiles.findIndex((profile) => profile.name === name);
            if (index < 0) throw new Error(`MCP profile ${name} does not exist.`);
            return document.profiles.splice(index, 1)[0]!;
        });
    }

    async #mutate<T>(change: (document: McpProfileDocument) => Promise<T> | T): Promise<T> {
        let resolveResult!: (value: T) => void;
        let rejectResult!: (error: unknown) => void;
        const result = new Promise<T>((resolve, reject) => {
            resolveResult = resolve;
            rejectResult = reject;
        });
        this.#mutation = this.#mutation.then(async () => {
            try {
                const document = await this.#read();
                const value = await change(document);
                await this.#write(document);
                resolveResult(value);
            } catch (error) {
                rejectResult(error);
            }
        });
        await this.#mutation;
        return await result;
    }

    async #read(): Promise<McpProfileDocument> {
        let raw: string;
        try {
            raw = await readFile(this.#path, "utf8");
        } catch (error) {
            if (isNotFound(error)) return { profiles: [], version: 1 };
            throw error;
        }
        return parseDocument(JSON.parse(raw) as unknown);
    }

    async #write(document: McpProfileDocument): Promise<void> {
        await mkdir(dirname(this.#path), { mode: 0o700, recursive: true });
        const temporary = `${this.#path}.${randomUUID()}.tmp`;
        try {
            await writeFile(temporary, `${JSON.stringify(document, null, 4)}\n`, {
                encoding: "utf8",
                mode: 0o600,
            });
            await rename(temporary, this.#path);
        } finally {
            await rm(temporary, { force: true }).catch(() => undefined);
        }
    }
}

export function validateMcpProfile(
    name: string,
    urlText: string,
    options?: McpProfileOptions,
): McpProfile {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(name)) {
        throw new TypeError(
            "MCP profile name must contain only letters, numbers, dot, underscore, or hyphen.",
        );
    }
    let url: URL;
    try {
        url = new URL(urlText);
    } catch (error) {
        throw new TypeError("MCP profile URL must be an absolute http(s) URL.", { cause: error });
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new TypeError("MCP profile URL must use http or https.");
    }
    if (url.username.length > 0 || url.password.length > 0) {
        throw new TypeError("MCP profile URL must not embed credentials.");
    }
    url.hash = "";
    const headers = validateHeaders(options?.headers);
    const timeoutMs = validateTimeoutMs(options?.timeoutMs);
    return Object.freeze({
        ...(headers === undefined ? {} : { headers }),
        name,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        url: url.href,
    });
}

function validateHeaders(
    headers: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
    if (headers === undefined) return undefined;
    if (!isRecord(headers)) throw new TypeError("MCP profile headers must be a string map.");
    const entries = Object.entries(headers);
    if (entries.length === 0) return undefined;
    const normalized: Record<string, string> = {};
    const seen = new Set<string>();
    for (const [key, value] of entries) {
        const lower = key.toLowerCase();
        if (!HEADER_NAME_RE.test(key) || RESERVED_HEADER_NAMES.has(lower)) {
            throw new TypeError(`MCP profile header name "${key}" is invalid or reserved.`);
        }
        if (seen.has(lower)) {
            throw new TypeError(`MCP profile header "${key}" is duplicated.`);
        }
        if (typeof value !== "string" || hasInvalidHeaderValue(value)) {
            throw new TypeError(`MCP profile header "${key}" value is invalid.`);
        }
        seen.add(lower);
        Object.defineProperty(normalized, key, {
            configurable: false,
            enumerable: true,
            value,
            writable: false,
        });
    }
    return Object.freeze(normalized);
}

function hasInvalidHeaderValue(value: string): boolean {
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code > 0xff || code === 0x7f || (code < 0x20 && code !== 0x09)) return true;
    }
    return false;
}

function validateTimeoutMs(timeoutMs: number | undefined): number | undefined {
    if (timeoutMs === undefined) return undefined;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
        throw new TypeError(
            `MCP profile timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}.`,
        );
    }
    return timeoutMs;
}

function parseDocument(value: unknown): McpProfileDocument {
    if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.profiles)) {
        throw new TypeError("MCP profile store is invalid.");
    }
    const profiles = value.profiles.map((profile) => {
        if (
            !isRecord(profile) ||
            typeof profile.name !== "string" ||
            typeof profile.url !== "string"
        ) {
            throw new TypeError("MCP profile store contains an invalid profile.");
        }
        return validateMcpProfile(profile.name, profile.url, {
            ...(profile.headers === undefined
                ? {}
                : { headers: profile.headers as Record<string, string> }),
            ...(profile.timeoutMs === undefined ? {} : { timeoutMs: profile.timeoutMs as number }),
        });
    });
    const names = new Set<string>();
    for (const profile of profiles) {
        if (names.has(profile.name))
            throw new TypeError(`MCP profile store contains duplicate profile ${profile.name}.`);
        names.add(profile.name);
    }
    return { profiles: [...profiles], version: 1 };
}

function isNotFound(error: unknown): boolean {
    return isRecord(error) && error.code === "ENOENT";
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
