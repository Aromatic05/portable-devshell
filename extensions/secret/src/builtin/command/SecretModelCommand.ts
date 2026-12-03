import { matchesGlob } from "node:path";

import type {
    ExtensionContext,
    ExtensionJsonValue,
} from "@portable-devshell/extension";
import type { ExtensionWorkerSession } from "@portable-devshell/extension/worker";
import type {
    CliCommandResult,
    CliModelCommandInvocationContext,
} from "@portable-devshell/extension/cli";

import { scanSecretText, type SecretScanFinding } from "../scan/SecretScan.js";
import {
    parseFileMode,
    parsePositiveNumber,
    parseSshSpec,
    parseTransport,
    readAllStdin,
    requireSecretStore,
} from "./SecretStoreArgs.js";

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1_000;
const MAX_FILES = 20_000;
const READ_BATCH = 32;

export const SECRET_MODEL_USAGE = [
    "Usage:",
    "  devshell secret scan [directory] [--glob <pattern>] [--limit <n>]",
    "  devshell secret set <key> [--file <path> | --ssh <host>:<path>] [--instance <target>] [--once] [--ttl <sec>]",
    "  devshell secret put <key> <path> [--instance <target>] [--overwrite] [--mode <0600>]",
    "  devshell secret put <key> --ssh <host>:<path> [--instance <target>] [--overwrite] [--mode <0600>] [--transport auto|sftp|ssh-pipe]",
    "  devshell secret list",
    "  devshell secret delete <key>",
    "",
    "Scans files or manages context-scoped secrets without ever returning secret values.",
].join("\n");

export async function executeSecretModelCommand(
    extension: ExtensionContext,
    argv: readonly string[],
    invocation: CliModelCommandInvocationContext,
): Promise<CliCommandResult> {
    invocation.signal.throwIfAborted();
    if (argv.length === 0 || ["help", "--help", "-h"].includes(argv[0] ?? "")) {
        if (argv.length > 1)
            throw usageError("secret help does not accept extra arguments");
        return { kind: "text", text: SECRET_MODEL_USAGE };
    }
    const subcommand = argv[0];
    if (subcommand === "scan") {
        const parsed = parseArgs(argv.slice(1));
        const workers = extension.capabilities.workerExecute;
        if (workers === undefined)
            throw new Error(
                "Secret Extension model commands require the workerExecute capability.",
            );
        const session = await workers.openSession({
            instance: invocation.instance,
            workspace: invocation.workspace,
        });
        try {
            return json(await scanRemote(session, parsed, invocation.signal));
        } finally {
            await session.close();
        }
    }
    if (subcommand === "set") {
        return json(await runModelSet(argv.slice(1), invocation));
    }
    if (subcommand === "put") {
        return json(await runModelPut(argv.slice(1), invocation));
    }
    if (subcommand === "list") {
        if (argv.length > 1) throw usageError("secret list does not accept arguments");
        const ctxId = requireModelContextId(invocation);
        const store = requireSecretStore(invocation.secretStore);
        return json(await store({ ctxId, op: "list" }));
    }
    if (subcommand === "delete") {
        if (argv.length !== 2 || argv[1]!.startsWith("-")) {
            throw usageError("secret delete requires exactly one <key>");
        }
        const ctxId = requireModelContextId(invocation);
        const store = requireSecretStore(invocation.secretStore);
        return json(await store({ ctxId, key: argv[1]!, op: "delete" }));
    }
    throw usageError(`Unknown secret command: ${subcommand}`);
}

async function runModelSet(
    args: readonly string[],
    invocation: CliModelCommandInvocationContext,
): Promise<ExtensionJsonValue> {
    const ctxId = requireModelContextId(invocation);
    const store = requireSecretStore(invocation.secretStore);
    let key: string | undefined;
    let filePath: string | undefined;
    let sshRaw: string | undefined;
    let targetInstanceArg: string | undefined;
    let once = false;
    let ttlSec: number | undefined;
    let transport: "auto" | "sftp" | "ssh-pipe" | undefined;

    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]!;
        if (arg === "--file") {
            filePath = requireOption(args, ++i, "--file");
        } else if (arg === "--ssh") {
            sshRaw = requireOption(args, ++i, "--ssh");
        } else if (arg === "--instance") {
            targetInstanceArg = requireOption(args, ++i, "--instance");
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
    if (filePath !== undefined && sshRaw !== undefined) {
        throw usageError("secret set accepts either --file or --ssh, not both");
    }

    if (sshRaw !== undefined || filePath !== undefined) {
        const target = await resolveTarget(invocation, targetInstanceArg);
        const ssh = sshRaw === undefined ? undefined : parseSshSpec(sshRaw);
        return await store({
            ctxId,
            entryInstance: invocation.instance,
            instance: target.instance,
            key,
            once,
            op: "setFromFile",
            ...(filePath === undefined ? {} : { path: filePath }),
            ...(ssh === undefined ? {} : { ssh: { host: ssh.host, remotePath: ssh.remotePath } }),
            ...(transport === undefined ? {} : { transport }),
            ...(ttlSec === undefined ? {} : { ttlSec }),
            ...(target.workspace === undefined ? {} : { workspace: target.workspace }),
        });
    }

    const bytes = await readAllStdin(invocation.io, invocation.signal);
    try {
        return await store({
            bytesBase64: Buffer.from(bytes).toString("base64"),
            ctxId,
            key,
            once,
            op: "set",
            source: "stdin",
            ...(ttlSec === undefined ? {} : { ttlSec }),
        });
    } finally {
        bytes.fill(0);
    }
}

async function runModelPut(
    args: readonly string[],
    invocation: CliModelCommandInvocationContext,
): Promise<ExtensionJsonValue> {
    const ctxId = requireModelContextId(invocation);
    const store = requireSecretStore(invocation.secretStore);
    let key: string | undefined;
    let targetPath: string | undefined;
    let sshRaw: string | undefined;
    let targetInstanceArg: string | undefined;
    let overwrite = false;
    let mode: number | undefined;
    let transport: "auto" | "sftp" | "ssh-pipe" | undefined;

    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]!;
        if (arg === "--ssh") {
            sshRaw = requireOption(args, ++i, "--ssh");
        } else if (arg === "--instance") {
            targetInstanceArg = requireOption(args, ++i, "--instance");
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
    if (sshRaw !== undefined && targetPath !== undefined) {
        throw usageError("secret put accepts either <target-path> or --ssh, not both");
    }
    if (sshRaw === undefined && targetPath === undefined) {
        throw usageError("secret put requires <target-path> or --ssh <host>:<path>");
    }

    const target = await resolveTarget(invocation, targetInstanceArg);
    const ssh = sshRaw === undefined ? undefined : parseSshSpec(sshRaw);
    return await store({
        ctxId,
        entryInstance: invocation.instance,
        instance: target.instance,
        key,
        op: "putToFile",
        overwrite,
        ...(mode === undefined ? {} : { mode }),
        ...(targetPath === undefined ? {} : { path: targetPath }),
        ...(ssh === undefined ? {} : { ssh: { host: ssh.host, remotePath: ssh.remotePath } }),
        ...(transport === undefined ? {} : { transport }),
        ...(target.workspace === undefined ? {} : { workspace: target.workspace }),
    });
}

async function resolveTarget(
    invocation: CliModelCommandInvocationContext,
    targetArg?: string,
): Promise<{ instance: string; workspace?: string }> {
    if (targetArg === undefined || targetArg === invocation.instance) {
        return { instance: invocation.instance, workspace: invocation.workspace };
    }
    const resolved = await invocation.context.resolveInstanceTarget?.(targetArg, {
        autoAttach: true,
    });
    if (resolved === undefined) {
        throw new Error(`Target instance ${targetArg} is not authorized or unavailable.`);
    }
    return resolved;
}

function requireModelContextId(
    invocation: CliModelCommandInvocationContext,
): string {
    if (typeof invocation.ctxId !== "string" || invocation.ctxId.length === 0) {
        throw new Error(
            "secret.contextRequired: Context-scoped secret commands require an active ctxId (unavailable in /stateless mode).",
        );
    }
    return invocation.ctxId;
}

async function scanRemote(
    session: ExtensionWorkerSession,
    options: { directory: string; glob?: string; limit: number },
    signal: AbortSignal,
): Promise<{
    findings: SecretScanFinding[];
    truncated: boolean;
    truncatedFiles: number;
}> {
    const root = normalizeDirectory(options.directory);
    const paths: string[] = [];
    let nextCursor: string | undefined;
    do {
        signal.throwIfAborted();
        const result = asRecord(
            await session.callTool(
                "file_glob",
                nextCursor === undefined
                    ? {
                          patterns: [`${root === "." ? "./" : `${root}/`}**/*`],
                          type: "file",
                      }
                    : { cursor: nextCursor },
                { signal },
            ),
        );
        for (const entry of Array.isArray(result.entries)
            ? result.entries
            : []) {
            const value = asRecord(entry);
            if (typeof value.path !== "string") continue;
            if (
                options.glob !== undefined &&
                !matchesGlob(displayPath(value.path, root), options.glob)
            )
                continue;
            paths.push(value.path);
            if (paths.length >= MAX_FILES) break;
        }
        nextCursor =
            typeof result.nextCursor === "string" && paths.length < MAX_FILES
                ? result.nextCursor
                : undefined;
    } while (nextCursor !== undefined);

    const findings: SecretScanFinding[] = [];
    let truncatedFiles = 0;
    for (
        let offset = 0;
        offset < paths.length && findings.length < options.limit;
        offset += READ_BATCH
    ) {
        signal.throwIfAborted();
        const batch = paths.slice(offset, offset + READ_BATCH);
        const result = asRecord(
            await session.callTool(
                "file_read",
                {
                    files: batch.map((path) => ({ path })),
                },
                { signal },
            ),
        );
        for (const entry of Array.isArray(result.files) ? result.files : []) {
            const value = asRecord(entry);
            if (
                typeof value.path !== "string" ||
                typeof value.content !== "string"
            )
                continue;
            if (value.truncated === true) truncatedFiles += 1;
            const remaining = options.limit - findings.length;
            findings.push(
                ...scanSecretText(
                    displayPath(value.path, root),
                    stripLineNumbers(value.content),
                    remaining,
                ),
            );
            if (findings.length >= options.limit) break;
        }
    }
    return {
        findings,
        truncated:
            paths.length >= MAX_FILES || findings.length >= options.limit,
        truncatedFiles,
    };
}

function parseArgs(args: readonly string[]): {
    directory: string;
    glob?: string;
    limit: number;
} {
    let directory = ".";
    let glob: string | undefined;
    let limit = DEFAULT_LIMIT;
    let pathSeen = false;
    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index]!;
        if (argument === "--glob") {
            glob = requireOption(args, ++index, "--glob");
            continue;
        }
        if (argument === "--limit") {
            const raw = requireOption(args, ++index, "--limit");
            if (!/^\d+$/u.test(raw))
                throw usageError(
                    "secret scan --limit requires a positive integer",
                );
            limit = Math.min(Number(raw), MAX_LIMIT);
            if (limit < 1)
                throw usageError(
                    "secret scan --limit requires a positive integer",
                );
            continue;
        }
        if (argument.startsWith("-"))
            throw usageError(`Unknown secret scan option: ${argument}`);
        if (pathSeen)
            throw usageError("secret scan accepts at most one directory");
        directory = argument;
        pathSeen = true;
    }
    return { directory, ...(glob === undefined ? {} : { glob }), limit };
}

function normalizeDirectory(value: string): string {
    if (value === "." || value === "./") return ".";
    if (value.startsWith("/") || value.includes("\\")) {
        throw usageError(
            "model secret scan directory must be Workspace-relative",
        );
    }
    const parts = value.replace(/^\.\//u, "").split("/");
    if (
        parts.some((part) => part.length === 0 || part === "." || part === "..")
    ) {
        throw usageError(
            "model secret scan directory must stay inside the Workspace",
        );
    }
    return `./${parts.join("/")}`;
}

function displayPath(path: string, root: string): string {
    const clean = path.replace(/^\.\//u, "");
    if (root === ".") return clean;
    const prefix = `${root.replace(/^\.\//u, "")}/`;
    return clean.startsWith(prefix) ? clean.slice(prefix.length) : clean;
}

function stripLineNumbers(content: string): string {
    return content
        .split("\n")
        .map((line) => line.replace(/^\s*\d+\|\s?/u, ""))
        .join("\n");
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

function asRecord(value: unknown): Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

function json(value: unknown): CliCommandResult {
    return { kind: "json", value: value as ExtensionJsonValue };
}

function usageError(message: string): TypeError {
    return new TypeError(`${message}\n\n${SECRET_MODEL_USAGE}`);
}
