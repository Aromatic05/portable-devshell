import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { AccessBinaryManager } from "../binary/AccessBinaryManager.js";
import type { FrpAccessEndpoint } from "../Config.js";
import {
    waitForStableStartup,
    type AccessProvider,
    type AccessProviderContext,
    type AccessProviderOpenInput,
    type AccessProviderSession,
} from "./AccessProvider.js";

export class FrpProvider implements AccessProvider {
    readonly kind = "frp" as const;
    readonly #binaries: AccessBinaryManager;
    readonly #context: AccessProviderContext;

    constructor(context: AccessProviderContext, binaries: AccessBinaryManager) {
        this.#binaries = binaries;
        this.#context = context;
    }

    async open(input: AccessProviderOpenInput): Promise<AccessProviderSession> {
        if (input.endpoint.provider !== this.kind)
            throw new TypeError("FrpProvider received a non-FRP endpoint.");
        const endpoint: FrpAccessEndpoint = input.endpoint;
        const resolvedToken = await resolveFrpToken(endpoint, this.#context);
        const command = await this.#binaries.resolve(this.kind, endpoint.binary);
        await mkdir(this.#context.runtimeDirectory, { mode: 0o700, recursive: true });
        const configFile = join(this.#context.runtimeDirectory, `frpc-${endpoint.id}.toml`);
        await writeFile(configFile, renderFrpConfig(endpoint, input.target.origin, resolvedToken), {
            mode: 0o600,
        });
        if (process.platform !== "win32") {
            await chmod(configFile, 0o600).catch(() => undefined);
        }
        const removeConfig = async (): Promise<void> => {
            await rm(configFile, { force: true }).catch(() => undefined);
        };
        let proc;
        try {
            proc = await this.#context.processes.start({
                args: ["-c", configFile, ...(endpoint.arguments ?? [])],
                command,
            });
            await waitForStableStartup(proc, "frpc", { readyPattern: /start proxy success/iu });
        } catch (error) {
            await proc?.terminate().catch(() => undefined);
            await removeConfig();
            throw error;
        }
        let cleanupPromise: Promise<void> | undefined;
        const cleanup = (): Promise<void> => {
            cleanupPromise ??= removeConfig();
            return cleanupPromise;
        };
        const closed = proc.closed.finally(async () => {
            await cleanup();
        });
        return Object.freeze({
            closed: closed.then(() => undefined),
            process: proc,
            publicUrl: () => endpoint.publicUrl,
            stop: async () => {
                try {
                    await proc.terminate();
                    await proc.closed;
                } finally {
                    await cleanup();
                }
            },
        });
    }
}

async function resolveFrpToken(
    endpoint: FrpAccessEndpoint,
    context: AccessProviderContext,
): Promise<string | undefined> {
    if (endpoint.tokenSecret !== undefined) {
        const secret = await context.secrets?.get(endpoint.tokenSecret);
        if (secret?.utf8 === undefined || secret.utf8.length === 0) {
            throw new Error(
                `FRP secret slot "${endpoint.tokenSecret}" is not configured for endpoint "${endpoint.id}".`,
            );
        }
        return secret.utf8;
    }
    return endpoint.token !== undefined && endpoint.token.length > 0 ? endpoint.token : undefined;
}

export function renderFrpConfig(
    endpoint: FrpAccessEndpoint,
    origin: URL,
    resolvedToken?: string,
): string {
    const host = stripIpv6Brackets(origin.hostname);
    const port = Number(origin.port || (origin.protocol === "https:" ? 443 : 80));
    const lines = [
        `serverAddr = ${tomlString(endpoint.serverHost)}`,
        `serverPort = ${endpoint.serverPort}`,
    ];
    const token = resolvedToken ?? endpoint.token;
    if (token !== undefined && token.length > 0) {
        lines.push('auth.method = "token"', `auth.token = ${tomlString(token)}`);
    }
    lines.push(
        "",
        "[[proxies]]",
        `name = ${tomlString(`devshell-${endpoint.id}`)}`,
        'type = "tcp"',
        `localIP = ${tomlString(host)}`,
        `localPort = ${port}`,
        `remotePort = ${endpoint.remotePort}`,
        "",
    );
    return lines.join("\n");
}

function tomlString(value: string): string {
    return JSON.stringify(value);
}

function stripIpv6Brackets(value: string): string {
    return value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
}
