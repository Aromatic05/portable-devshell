import { ExtensionError, type ExtensionJsonValue } from "@portable-devshell/extension";
import {
    Type,
    defineCapabilityObject,
    nonEmpty,
    strictObj,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";

import type { AccessEndpointRecord, AccessRuntime } from "./AccessRuntime.js";

const CF_ID = "cloudflare-mcp";
const SSH_ID = "ssh-mcp";
const NATIVE = ["native"] as const;
const idSchema = strictObj({ id: nonEmpty });

export const accessCapability = defineCapabilityObject({
    cli: { summary: "Manage remote access endpoints", title: "Access" },
    id: "access",
    methods: [
        {
            audiences: NATIVE,
            name: "list",
            summary: "List configured remote access endpoints.",
            visibility: "caller",
        },
        {
            audiences: NATIVE,
            cli: { positionals: ["id"] },
            input: idSchema,
            name: "show",
            summary: "Show status for one remote access endpoint.",
            visibility: "caller",
        },
        {
            audiences: NATIVE,
            mutating: true,
            name: "cloudflare",
            summary: "Configure a Cloudflare tunnel interactively.",
            visibility: "owner",
        },
        {
            audiences: NATIVE,
            cli: { aliases: ["cloudflare url"], positionals: ["url"] },
            input: strictObj({ url: nonEmpty }),
            mutating: true,
            name: "cloudflareUrl",
            summary: "Set the public HTTPS URL for the Cloudflare MCP tunnel.",
            visibility: "owner",
        },
        {
            audiences: NATIVE,
            mutating: true,
            name: "ssh",
            summary: "Configure an SSH reverse tunnel interactively.",
            visibility: "owner",
        },
        {
            audiences: NATIVE,
            input: Type.Object({}, { additionalProperties: true }),
            mutating: true,
            name: "set",
            summary: "Upsert an access endpoint from a JSON object.",
            visibility: "owner",
        },
        {
            audiences: NATIVE,
            cli: { positionals: ["id"] },
            input: idSchema,
            mutating: true,
            name: "enable",
            summary: "Enable an access endpoint.",
            visibility: "owner",
        },
        {
            audiences: NATIVE,
            cli: { positionals: ["id"] },
            input: idSchema,
            mutating: true,
            name: "disable",
            summary: "Disable an access endpoint.",
            visibility: "owner",
        },
        {
            audiences: NATIVE,
            cli: { positionals: ["id"] },
            input: idSchema,
            mutating: true,
            name: "remove",
            summary: "Remove an access endpoint.",
            visibility: "owner",
        },
        {
            audiences: NATIVE,
            mutating: true,
            name: "reload",
            summary: "Reload and reconcile all access endpoints.",
            visibility: "owner",
        },
    ],
    requiresWorkspace: false,
    scopeLevel: "control",
    summary: "Manage remote access endpoints.",
});

export const accessCapabilityDescriptor = accessCapability.descriptor;

export function createAccessCapabilityBinding(runtime: AccessRuntime): CodeObjectBinding {
    return accessCapability.bind({
        cloudflare: async (_args, ctx) => {
            assertOwner(ctx, "cloudflare");
            const token = await readSecret(ctx, "Cloudflare tunnel token");
            const record = await runtime.upsert({
                enabled: true,
                id: CF_ID,
                provider: "cloudflared",
                target: "mcp",
                token,
            });
            if (record.state !== "running")
                throw new Error(
                    `Cloudflare tunnel failed to start${record.error === undefined ? "." : `: ${record.error}`}`,
                );
            return cloudflareText(record);
        },
        cloudflareUrl: async (args, ctx) => {
            assertOwner(ctx, "cloudflareUrl");
            return cloudflareText(
                await runtime.setPublicUrl(CF_ID, trimmed(args.url, "public URL")),
            );
        },
        disable: async (args, ctx) => {
            assertOwner(ctx, "disable");
            return recordToJson(await runtime.setEnabled(trimmed(args.id, "endpoint id"), false));
        },
        enable: async (args, ctx) => {
            assertOwner(ctx, "enable");
            return recordToJson(await runtime.setEnabled(trimmed(args.id, "endpoint id"), true));
        },
        list: (_args, ctx) => {
            ctx.signal.throwIfAborted();
            return runtime.list().map(recordToJson);
        },
        reload: async (_args, ctx) => {
            assertOwner(ctx, "reload");
            await runtime.reload();
            return { reloaded: true };
        },
        remove: async (args, ctx) => {
            assertOwner(ctx, "remove");
            return await runtime.remove(trimmed(args.id, "endpoint id"));
        },
        set: async (args, ctx) => {
            assertOwner(ctx, "set");
            return recordToJson(await runtime.upsert(args as ExtensionJsonValue));
        },
        show: (args, ctx) => {
            ctx.signal.throwIfAborted();
            const record = runtime.get(trimmed(args.id, "endpoint id"));
            return record === undefined ? null : recordToJson(record);
        },
        ssh: async (_args, ctx) => {
            assertOwner(ctx, "ssh");
            return await configureSsh(runtime, ctx);
        },
    });
}

function cloudflareText(record: AccessEndpointRecord): string {
    const lines = [
        "Cloudflare tunnel configured.",
        "",
        `Service URL: ${record.origin ?? "waiting for the MCP endpoint"}`,
    ];
    if (record.publicUrl !== undefined) lines.push(`Public URL: ${record.publicUrl}`);
    else {
        lines.push(
            "",
            "In Cloudflare, add a Published application route:",
            "  Hostname: <your hostname>",
            `  Service:  ${record.origin ?? "the Service URL shown above"}`,
            "",
            "DevShell will detect the hostname automatically after Cloudflare sends the route configuration.",
            "If automatic detection is unavailable, run:",
            "  devshell access cloudflare url https://<your-hostname>",
        );
    }
    return `${lines.join("\n")}\n`;
}

async function configureSsh(
    runtime: AccessRuntime,
    ctx: CodeObjectInvocationContext,
): Promise<string> {
    const input = createLineReader(ctx);
    const host = await input.readLine("SSH host: ");
    const user = await input.readLine("SSH user [current]: ", true);
    const port = await input.readPort("SSH port [22]: ", 22);
    const remoteBindHost =
        (await input.readLine("Remote bind host [127.0.0.1]: ", true)) || "127.0.0.1";
    const remotePort = await input.readPort("Remote MCP port: ");
    const publicUrl = await input.readLine("Public MCP URL [optional]: ", true);
    const record = await runtime.upsert({
        enabled: true,
        host,
        id: SSH_ID,
        port,
        provider: "ssh",
        ...(publicUrl ? { publicUrl } : {}),
        remoteBindHost,
        remotePort,
        target: "mcp",
        ...(user ? { user } : {}),
    });
    if (record.state === "error") {
        throw new Error(
            `SSH reverse access configuration saved, but the tunnel failed to connect.\nState: ${record.state}\n${record.error ?? "Unknown tunnel error."}\nInspect: devshell access show ${record.id}\nCheck SSH host, credentials and port forwarding, then retry: devshell access reload`,
        );
    }
    return [
        "SSH reverse access configured.",
        `Tunnel state: ${record.state}${record.state === "running" ? " (SSH process running)" : " (not connected yet)"}`,
        ...(record.error === undefined ? [] : [record.error]),
        `Inspect: devshell access show ${record.id}`,
        "Retry after fixing SSH settings: devshell access reload",
        "",
        `Service URL: ${record.origin ?? "waiting for the MCP endpoint"}`,
        ...(record.publicUrl === undefined ? [] : [`Public URL: ${record.publicUrl}`]),
        "",
    ].join("\n");
}

async function readSecret(ctx: CodeObjectInvocationContext, label: string): Promise<string> {
    const io = ctx.io;
    if (io === undefined) throw new TypeError(`${label} requires interactive CLI input.`);
    await io.writeStderr(`${label}: `);
    await io.requestInput({ raw: true });
    const bytes: number[] = [];
    for (let chunk: Uint8Array | undefined; ;) {
        ctx.signal.throwIfAborted();
        chunk = await io.readInput();
        if (chunk === undefined) break;
        for (const byte of chunk) {
            if (byte === 3) throw new Error("Input cancelled.");
            if (byte === 10 || byte === 13) {
                await io.writeStderr("\n");
                return trimmed(Buffer.from(bytes).toString("utf8"), label);
            }
            if (byte === 8 || byte === 127) {
                while (bytes.length > 0 && (bytes.pop()! & 0xc0) === 0x80) {
                    // Drop UTF-8 continuation bytes along with their leading byte.
                }
            } else bytes.push(byte);
        }
    }
    await io.writeStderr("\n");
    return trimmed(Buffer.from(bytes).toString("utf8"), label);
}

function createLineReader(ctx: CodeObjectInvocationContext) {
    const io = ctx.io;
    if (io === undefined) throw new TypeError("SSH setup requires interactive CLI input.");
    let buffered: Uint8Array = new Uint8Array(0),
        offset = 0,
        skipLf = false,
        ended = false;
    async function readLine(label: string, optional = false): Promise<string> {
        await io!.writeStderr(label);
        await io!.requestInput({ raw: false });
        const line: number[] = [];
        while (true) {
            ctx.signal.throwIfAborted();
            if (offset >= buffered.length && !ended) {
                const chunk = await io!.readInput();
                if (chunk === undefined) ended = true;
                else {
                    buffered = chunk;
                    offset = 0;
                }
            }
            const byte = buffered[offset++];
            if (byte === undefined && !ended) continue;
            if (skipLf) {
                skipLf = false;
                if (byte === 10) continue;
            }
            if (byte === 3) throw new Error("Input cancelled.");
            if (byte === undefined || byte === 10 || byte === 13) {
                skipLf = byte === 13;
                const value = Buffer.from(line).toString("utf8").trim();
                if (!optional && value.length === 0)
                    throw new TypeError(`${label.trim()} is required.`);
                return value;
            }
            line.push(byte);
        }
    }
    return {
        readLine,
        async readPort(label: string, fallback?: number): Promise<number> {
            while (true) {
                const value = await readLine(label, true);
                if (value.length === 0 && fallback !== undefined) return fallback;
                const port = Number(value);
                if (/^[0-9]+$/u.test(value) && Number.isInteger(port) && port >= 1 && port <= 65535)
                    return port;
                const message = "Port must be an integer between 1 and 65535.";
                if (ended) throw new TypeError(message);
                await io!.writeStderr(`${message} Please try again.\n`);
            }
        },
    };
}

const recordToJson = (r: AccessEndpointRecord): ExtensionJsonValue => ({
    ...(r.arguments === undefined ? {} : { arguments: [...r.arguments] }),
    ...(r.binary === undefined ? {} : { binary: r.binary }),
    enabled: r.enabled,
    ...(r.error === undefined ? {} : { error: r.error }),
    ...(r.hasToken === undefined ? {} : { hasToken: r.hasToken }),
    ...(r.host === undefined ? {} : { host: r.host }),
    id: r.id,
    ...(r.identityFile === undefined ? {} : { identityFile: r.identityFile }),
    ...(r.options === undefined ? {} : { options: [...r.options] }),
    ...(r.origin === undefined ? {} : { origin: r.origin }),
    ...(r.port === undefined ? {} : { port: r.port }),
    provider: r.provider,
    ...(r.publicUrl === undefined ? {} : { publicUrl: r.publicUrl }),
    ...(r.remoteBindHost === undefined ? {} : { remoteBindHost: r.remoteBindHost }),
    ...(r.remotePort === undefined ? {} : { remotePort: r.remotePort }),
    ...(r.serverHost === undefined ? {} : { serverHost: r.serverHost }),
    ...(r.serverPort === undefined ? {} : { serverPort: r.serverPort }),
    state: r.state,
    target: r.target,
    ...(r.tokenSecret === undefined ? {} : { tokenSecret: r.tokenSecret }),
    ...(r.user === undefined ? {} : { user: r.user }),
});

function assertOwner(ctx: CodeObjectInvocationContext, method: string): void {
    ctx.signal.throwIfAborted();
    if (ctx.audience === "native" && ctx.localOwner) return;
    throw new ExtensionError({
        code: "control.ownerAccessDenied",
        message: `Method "access.${method}" requires Owner authority.`,
        retryable: false,
    });
}

function trimmed(value: unknown, label: string): string {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
    throw new TypeError(`${label} is required.`);
}
