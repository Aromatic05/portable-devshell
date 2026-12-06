import { readFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    CliCommandResult,
    CliNativeCommandInvocationContext,
} from "@portable-devshell/extension/cli";

import { scanSecrets } from "../scan/SecretScan.js";
import {
    parseFileMode,
    parsePositiveNumber,
    parseSshSpec,
    parseTransport,
    readAllStdin,
    requireSecretStore,
} from "./SecretStoreArgs.js";

export const SECRET_USAGE = [
    "Usage:",
    "  devshell secret scan [directory] [--glob <pattern>] [--limit <n>]",
    "  devshell secret set <key> --ctx <ctxId> [--file <path> | --ssh <host>:<path> --instance <name>] [--once] [--ttl <sec>]",
    "  devshell secret set <key> --scope <control|extension:<id>|instance:<name>> [--visibility model-hidden|model-blind|user-only] [--file <path>] [--ttl <sec>]",
    "  devshell secret put <key> <path> --ctx <ctxId> --instance <name> [--workspace <abs>] [--overwrite] [--mode <0600>]",
    "  devshell secret put <key> --ssh <host>:<path> --ctx <ctxId> --instance <name> [--overwrite] [--mode <0600>] [--transport auto|sftp|ssh-pipe]",
    "  devshell secret list --ctx <ctxId>",
    "  devshell secret list --persistent [--scope <control|extension:<id>|instance:<name>>]",
    "  devshell secret delete <key> --ctx <ctxId>",
    "  devshell secret delete <key> --scope <control|extension:<id>|instance:<name>>",
    "  devshell secret slots [--extension <id>]",
    "",
    "Ephemeral (--ctx) secrets live in Control memory; persistent (--scope) secrets are stored in Control's encrypted vault and never echoed back.",
].join("\n");

export async function executeSecretCommand(
    argv: readonly string[],
    invocation: CliNativeCommandInvocationContext,
): Promise<CliCommandResult> {
    invocation.signal.throwIfAborted();
    requireLocalOwner(invocation);
    if (argv.length === 0 || ["help", "--help", "-h"].includes(argv[0] ?? "")) {
        if (argv.length > 1)
            throw usageError("secret help does not accept extra arguments");
        return { kind: "text", text: SECRET_USAGE };
    }
    const subcommand = argv[0];
    if (subcommand === "scan") {
        const options = parseSecretScanArgs(argv.slice(1), invocation);
        return {
            kind: "json",
            value: (await scanSecrets({
                ...options,
                signal: invocation.signal,
            })) as unknown as ExtensionJsonValue,
        };
    }
    if (subcommand === "set") {
        return { kind: "json", value: await runNativeSet(argv.slice(1), invocation) };
    }
    if (subcommand === "put") {
        return { kind: "json", value: await runNativePut(argv.slice(1), invocation) };
    }
    if (subcommand === "list") {
        return { kind: "json", value: await runNativeList(argv.slice(1), invocation) };
    }
    if (subcommand === "delete") {
        return { kind: "json", value: await runNativeDelete(argv.slice(1), invocation) };
    }
    if (subcommand === "slots") {
        return { kind: "json", value: await runNativeSlots(argv.slice(1), invocation) };
    }
    throw usageError(`Unknown secret command: ${subcommand}`);
}

async function runNativeSet(
    args: readonly string[],
    invocation: CliNativeCommandInvocationContext,
): Promise<ExtensionJsonValue> {
    const store = requireSecretStore(invocation.secretStore);
    let key: string | undefined;
    let ctxId: string | undefined;
    let scope: string | undefined;
    let visibility: string | undefined;
    let filePath: string | undefined;
    let sshRaw: string | undefined;
    let instance: string | undefined;
    let workspace: string | undefined;
    let once = false;
    let ttlSec: number | undefined;
    let transport: "auto" | "sftp" | "ssh-pipe" | undefined;

    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]!;
        if (arg === "--ctx") {
            ctxId = requireOption(args, ++i, "--ctx");
        } else if (arg === "--scope") {
            scope = requireOption(args, ++i, "--scope");
        } else if (arg === "--visibility") {
            visibility = requireOption(args, ++i, "--visibility");
        } else if (arg === "--file") {
            filePath = requireOption(args, ++i, "--file");
        } else if (arg === "--ssh") {
            sshRaw = requireOption(args, ++i, "--ssh");
        } else if (arg === "--instance") {
            instance = requireOption(args, ++i, "--instance");
        } else if (arg === "--workspace") {
            workspace = requireOption(args, ++i, "--workspace");
        } else if (arg === "--once") {
            once = true;
        } else if (arg === "--ttl") {
            ttlSec = parsePositiveNumber(requireOption(args, ++i, "--ttl"), "--ttl");
        } else if (arg === "--transport") {
            transport = parseTransport(requireOption(args, ++i, "--transport"));
        } else if (arg === "--value") {
            throw usageError(
                "secret set intentionally does not accept --value; pipe via stdin or use --file / --ssh",
            );
        } else if (arg.startsWith("-")) {
            throw usageError(`Unknown secret set option: ${arg}`);
        } else if (key === undefined) {
            key = arg;
        } else {
            throw usageError("secret set accepts exactly one <key>");
        }
    }
    if (key === undefined) throw usageError("secret set requires <key>");
    if (ctxId !== undefined && scope !== undefined) {
        throw usageError("secret set accepts either --ctx or --scope, not both");
    }
    if (scope !== undefined) {
        if (once) throw usageError("secret set --scope does not support --once");
        if (sshRaw !== undefined) {
            throw usageError("secret set --scope does not support --ssh");
        }
        if (instance !== undefined) {
            throw usageError("secret set --scope does not support --instance; encode instance in --scope instance:<name>");
        }
        let bytes: Uint8Array;
        let source: "cli" | "stdin";
        if (filePath !== undefined) {
            const resolved = resolveLocalPath(filePath, invocation);
            const buf = await readFile(resolved);
            bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            source = "cli";
        } else {
            bytes = await readAllStdin(invocation.io, invocation.signal);
            source = "stdin";
        }
        try {
            return await store({
                bytesBase64: Buffer.from(bytes).toString("base64"),
                key,
                op: "persistentSet",
                scope,
                source,
                ...(ttlSec === undefined ? {} : { ttlSec }),
                ...(visibility === undefined ? {} : { visibility }),
            });
        } finally {
            bytes.fill(0);
        }
    }
    if (ctxId === undefined) {
        throw usageError("secret set requires --ctx <ctxId> or --scope <scope>");
    }
    if (visibility !== undefined) {
        throw usageError("secret set --visibility is only supported with --scope");
    }
    if (filePath !== undefined && sshRaw !== undefined) {
        throw usageError("secret set accepts either --file or --ssh, not both");
    }

    if (sshRaw !== undefined) {
        if (instance === undefined) {
            throw usageError("secret set --ssh requires --instance <worker> to run ssh/sftp");
        }
        const ssh = parseSshSpec(sshRaw);
        return await store({
            ctxId,
            instance,
            key,
            once,
            op: "setFromFile",
            ssh: { host: ssh.host, remotePath: ssh.remotePath },
            ...(transport === undefined ? {} : { transport }),
            ...(ttlSec === undefined ? {} : { ttlSec }),
        });
    }

    if (filePath !== undefined && instance !== undefined) {
        return await store({
            ctxId,
            instance,
            key,
            once,
            op: "setFromFile",
            path: filePath,
            ...(ttlSec === undefined ? {} : { ttlSec }),
            ...(workspace === undefined ? {} : { workspace }),
        });
    }

    let bytes: Uint8Array;
    let source: "cli" | "stdin";
    if (filePath !== undefined) {
        const resolved = resolveLocalPath(filePath, invocation);
        const buf = await readFile(resolved);
        bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        source = "cli";
    } else {
        bytes = await readAllStdin(invocation.io, invocation.signal);
        source = "stdin";
    }
    try {
        return await store({
            bytesBase64: Buffer.from(bytes).toString("base64"),
            ctxId,
            key,
            once,
            op: "set",
            source,
            ...(ttlSec === undefined ? {} : { ttlSec }),
        });
    } finally {
        bytes.fill(0);
    }
}

async function runNativePut(
    args: readonly string[],
    invocation: CliNativeCommandInvocationContext,
): Promise<ExtensionJsonValue> {
    const store = requireSecretStore(invocation.secretStore);
    let key: string | undefined;
    let targetPath: string | undefined;
    let ctxId: string | undefined;
    let instance: string | undefined;
    let workspace: string | undefined;
    let sshRaw: string | undefined;
    let overwrite = false;
    let mode: number | undefined;
    let transport: "auto" | "sftp" | "ssh-pipe" | undefined;

    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]!;
        if (arg === "--ctx") {
            ctxId = requireOption(args, ++i, "--ctx");
        } else if (arg === "--instance") {
            instance = requireOption(args, ++i, "--instance");
        } else if (arg === "--workspace") {
            workspace = requireOption(args, ++i, "--workspace");
        } else if (arg === "--ssh") {
            sshRaw = requireOption(args, ++i, "--ssh");
        } else if (arg === "--overwrite") {
            overwrite = true;
        } else if (arg === "--mode") {
            mode = parseFileMode(requireOption(args, ++i, "--mode"));
        } else if (arg === "--transport") {
            transport = parseTransport(requireOption(args, ++i, "--transport"));
        } else if (arg.startsWith("-")) {
            throw usageError(`Unknown secret put option: ${arg}`);
        } else if (key === undefined) {
            key = arg;
        } else if (targetPath === undefined) {
            targetPath = arg;
        } else {
            throw usageError("secret put accepts <key> [target-path]");
        }
    }
    if (key === undefined) throw usageError("secret put requires <key>");
    if (ctxId === undefined) throw usageError("secret put requires --ctx <ctxId>");
    if (instance === undefined) throw usageError("secret put requires --instance <name>");
    if (sshRaw !== undefined && targetPath !== undefined) {
        throw usageError("secret put accepts either <target-path> or --ssh, not both");
    }
    if (sshRaw === undefined && targetPath === undefined) {
        throw usageError("secret put requires <target-path> or --ssh <host>:<path>");
    }

    const ssh = sshRaw === undefined ? undefined : parseSshSpec(sshRaw);
    return await store({
        ctxId,
        instance,
        key,
        op: "putToFile",
        overwrite,
        ...(mode === undefined ? {} : { mode }),
        ...(targetPath === undefined ? {} : { path: targetPath }),
        ...(ssh === undefined ? {} : { ssh: { host: ssh.host, remotePath: ssh.remotePath } }),
        ...(transport === undefined ? {} : { transport }),
        ...(workspace === undefined ? {} : { workspace }),
    });
}

async function runNativeList(
    args: readonly string[],
    invocation: CliNativeCommandInvocationContext,
): Promise<ExtensionJsonValue> {
    const store = requireSecretStore(invocation.secretStore);
    let ctxId: string | undefined;
    let scope: string | undefined;
    let persistent = false;
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]!;
        if (arg === "--ctx") {
            ctxId = requireOption(args, ++i, "--ctx");
        } else if (arg === "--scope") {
            scope = requireOption(args, ++i, "--scope");
            persistent = true;
        } else if (arg === "--persistent") {
            persistent = true;
        } else {
            throw usageError(`Unknown secret list argument: ${arg}`);
        }
    }
    if (ctxId !== undefined && persistent) {
        throw usageError("secret list accepts either --ctx or --persistent/--scope, not both");
    }
    if (persistent) {
        return await store({
            op: "persistentList",
            ...(scope === undefined ? {} : { scope }),
        });
    }
    if (ctxId === undefined) {
        throw usageError("secret list requires --ctx <ctxId>, --scope <scope>, or --persistent");
    }
    return await store({ ctxId, op: "list" });
}

async function runNativeDelete(
    args: readonly string[],
    invocation: CliNativeCommandInvocationContext,
): Promise<ExtensionJsonValue> {
    const store = requireSecretStore(invocation.secretStore);
    let key: string | undefined;
    let ctxId: string | undefined;
    let scope: string | undefined;
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]!;
        if (arg === "--ctx") {
            ctxId = requireOption(args, ++i, "--ctx");
        } else if (arg === "--scope") {
            scope = requireOption(args, ++i, "--scope");
        } else if (arg.startsWith("-")) {
            throw usageError(`Unknown secret delete option: ${arg}`);
        } else if (key === undefined) {
            key = arg;
        } else {
            throw usageError("secret delete accepts exactly one <key>");
        }
    }
    if (key === undefined) throw usageError("secret delete requires <key>");
    if (ctxId !== undefined && scope !== undefined) {
        throw usageError("secret delete accepts either --ctx or --scope, not both");
    }
    if (scope !== undefined) {
        return await store({ key, op: "persistentDelete", scope });
    }
    if (ctxId === undefined) {
        throw usageError("secret delete requires --ctx <ctxId> or --scope <scope>");
    }
    return await store({ ctxId, key, op: "delete" });
}

async function runNativeSlots(
    args: readonly string[],
    invocation: CliNativeCommandInvocationContext,
): Promise<ExtensionJsonValue> {
    const store = requireSecretStore(invocation.secretStore);
    let extensionId: string | undefined;
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]!;
        if (arg === "--extension") {
            extensionId = requireOption(args, ++i, "--extension");
        } else {
            throw usageError(`Unknown secret slots argument: ${arg}`);
        }
    }
    return await store({
        op: "slots",
        ...(extensionId === undefined ? {} : { extensionId }),
    });
}

function parseSecretScanArgs(
    args: readonly string[],
    invocation: CliNativeCommandInvocationContext,
): { cwd: string; glob?: string; limit?: number } {
    let directory = ".";
    let glob: string | undefined;
    let limit: number | undefined;
    let pathSeen = false;
    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index]!;
        if (argument === "--glob") {
            glob = requireOption(args, ++index, "--glob");
            continue;
        }
        if (argument === "--limit") {
            const value = requireOption(args, ++index, "--limit");
            if (!/^\d+$/u.test(value))
                throw usageError(
                    "secret scan --limit requires a positive integer",
                );
            limit = Number(value);
            continue;
        }
        if (argument.startsWith("-"))
            throw usageError(`Unknown secret scan option: ${argument}`);
        if (pathSeen)
            throw usageError("secret scan accepts at most one directory");
        directory = argument;
        pathSeen = true;
    }
    const cwd = resolveLocalPath(directory, invocation);
    return {
        cwd,
        ...(glob === undefined ? {} : { glob }),
        ...(limit === undefined ? {} : { limit }),
    };
}

function resolveLocalPath(
    path: string,
    invocation: CliNativeCommandInvocationContext,
): string {
    if (isAbsolute(path)) return resolve(path);
    if (invocation.workingDirectory === undefined) {
        throw usageError(
            "relative secret scan paths require the local CLI working directory",
        );
    }
    return resolve(invocation.workingDirectory, path);
}

function requireOption(
    args: readonly string[],
    index: number,
    option: string,
): string {
    const value = args[index];
    if (value === undefined || value.length === 0)
        throw usageError(`secret ${option} requires a value`);
    return value;
}

function requireLocalOwner(
    invocation: CliNativeCommandInvocationContext,
): void {
    if (!invocation.localOwner)
        throw new Error(
            "Secret commands are restricted to the local owner CLI.",
        );
}

function usageError(message: string): TypeError {
    return new TypeError(`${message}\n\n${SECRET_USAGE}`);
}
