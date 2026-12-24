import { readFile } from "node:fs/promises";
import { isAbsolute, matchesGlob, posix, resolve } from "node:path";

import { ExtensionError, type ExtensionJsonValue } from "@portable-devshell/extension";
import {
    Type,
    defineCapabilityObject,
    type TSchema,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import type {
    ExtensionWorkerExecuteCapability,
    ExtensionWorkerSession,
} from "@portable-devshell/extension/worker";

import {
    parseFileMode,
    parseSshSpec,
    parseTransport,
    readAllStdin,
    requireSecretStore,
} from "./command/SecretStoreArgs.js";
import {
    ignoredBySecretScopes,
    parseSecretIgnore,
    type SecretIgnoreScope,
} from "./scan/SecretIgnore.js";
import { scanSecrets, scanSecretText, type SecretScanFinding } from "./scan/SecretScan.js";

const DEFAULT_SCAN_LIMIT = 200;
const MAX_SCAN_LIMIT = 1_000;
const MAX_SCAN_FILES = 20_000;
const SCAN_READ_BATCH = 32;

const nonEmpty = Type.String({ minLength: 1 });
const optStr = Type.Optional(nonEmpty);
const optBool = Type.Optional(Type.Boolean());
const optTtl = Type.Optional(Type.Number({ exclusiveMinimum: 0 }));
const optMode = Type.Optional(Type.Union([nonEmpty, Type.Integer({ minimum: 1 })]));
const obj = (props: Record<string, TSchema>) => Type.Object(props, { additionalProperties: false });

const setFromFileSchema = obj({
    ctxId: optStr,
    instance: optStr,
    key: nonEmpty,
    once: optBool,
    path: optStr,
    ssh: optStr,
    transport: optStr,
    ttlSec: optTtl,
    workspace: optStr,
});
const putSchema = obj({
    ctxId: optStr,
    instance: optStr,
    key: nonEmpty,
    mode: optMode,
    overwrite: optBool,
    path: optStr,
    ssh: optStr,
    transport: optStr,
    workspace: optStr,
});

export const secretCapability = defineCapabilityObject({
    cli: {
        summary: "Scan for secrets and manage context-scoped or persistent secrets",
        title: "Secret",
    },
    id: "secret",
    methods: [
        {
            cli: {
                flagNames: { directory: "dir" },
                optionalInstance: true,
                positionals: ["directory"],
            },
            example: 'await devshell.secret.scan({ directory: "." })',
            input: obj({
                directory: optStr,
                glob: optStr,
                limit: Type.Optional(Type.Integer({ minimum: 1 })),
            }),
            name: "scan",
            summary: "Scan a directory for potential secrets without returning secret values.",
        },
        {
            cli: {
                flagNames: { ctxId: "ctx", ttlSec: "ttl" },
                optionalInstance: true,
                positionals: ["key"],
            },
            example: 'await devshell.secret.set({ key: "DEPLOY_KEY", file: "./deploy.key" })',
            input: obj({
                ctxId: optStr,
                file: optStr,
                instance: optStr,
                key: nonEmpty,
                once: optBool,
                path: optStr,
                scope: optStr,
                ssh: optStr,
                transport: optStr,
                ttlSec: optTtl,
                visibility: optStr,
                workspace: optStr,
            }),
            mutating: true,
            name: "set",
            summary: "Store a context-scoped or persistent secret from file, SSH, or stdin.",
            visibility: "context",
        },
        {
            cli: { hidden: true },
            example:
                'await devshell.secret.setFromFile({ key: "DEPLOY_KEY", path: "./deploy.key" })',
            input: setFromFileSchema,
            mutating: true,
            name: "setFromFile",
            summary:
                "Read a secret file from a managed instance or SSH host into the current context.",
            visibility: "context",
        },
        {
            cli: {
                flagNames: { ctxId: "ctx" },
                optionalInstance: true,
                positionals: ["key", "path"],
            },
            example: 'await devshell.secret.put({ key: "DEPLOY_KEY", path: "./deploy.key" })',
            input: putSchema,
            mutating: true,
            name: "put",
            summary:
                "Write a context-scoped secret to a managed instance or SSH host with 0600 permissions.",
            visibility: "context",
        },
        {
            cli: { hidden: true },
            example: 'await devshell.secret.putToFile({ key: "DEPLOY_KEY", path: "./deploy.key" })',
            input: putSchema,
            mutating: true,
            name: "putToFile",
            summary:
                "Write a context-scoped secret to a managed instance or SSH host with 0600 permissions.",
            visibility: "context",
        },
        {
            cli: { aliases: ["ls"], flagNames: { ctxId: "ctx" }, optionalInstance: true },
            example: "await devshell.secret.list({})",
            input: obj({ ctxId: optStr, persistent: optBool, scope: optStr }),
            maintenanceWhenDisabled: true,
            name: "list",
            summary:
                "List secret metadata in the current context or persistent vault without returning values.",
            visibility: "context",
        },
        {
            cli: {
                aliases: ["rm"],
                flagNames: { ctxId: "ctx" },
                optionalInstance: true,
                positionals: ["key"],
            },
            example: 'await devshell.secret.delete({ key: "DEPLOY_KEY" })',
            input: obj({ ctxId: optStr, key: nonEmpty, scope: optStr }),
            maintenanceWhenDisabled: true,
            mutating: true,
            name: "delete",
            summary: "Delete a secret from the current context or persistent vault.",
            visibility: "context",
        },
        {
            audiences: ["native"],
            cli: { flagNames: { extensionId: "extension" }, optionalInstance: true },
            example: 'await devshell.secret.slots({ extensionId: "web" })',
            input: obj({ extensionId: optStr }),
            maintenanceWhenDisabled: true,
            name: "slots",
            summary: "Inspect declared persistent secret slots across installed extensions.",
            visibility: "owner",
        },
    ],
    requiresWorkspace: false,
    scopeLevel: "instance",
    summary:
        "Scan for leaked secrets and manage context-scoped or persistent secrets without returning values.",
});

export const secretCapabilityDescriptor = secretCapability.descriptor;

type Args = Record<string, ExtensionJsonValue>;
const asJson = <T>(value: T): ExtensionJsonValue => value as unknown as ExtensionJsonValue;

export function createSecretCapabilityBinding(
    workerExecute?: ExtensionWorkerExecuteCapability,
): CodeObjectBinding {
    const runTransfer = async (
        op: "putToFile" | "setFromFile",
        args: Args,
        ctx: CodeObjectInvocationContext,
    ) => {
        ctx.signal.throwIfAborted();
        const store = requireSecretStore(ctx.secretStore);
        const ctxId = resolveContextId(ctx, optString(args.ctxId));
        const key = requireNonEmpty(args.key, "key");
        const path =
            op === "setFromFile"
                ? (optString(args.file) ?? optString(args.path))
                : optString(args.path);
        const sshRaw = optString(args.ssh);
        if ((path === undefined) === (sshRaw === undefined))
            throw new TypeError(`secret ${op} requires exactly one of path or ssh.`);
        const target = await resolveTransferTarget(
            ctx,
            optString(args.instance),
            optString(args.workspace),
        );
        const ssh = sshRaw === undefined ? undefined : parseSshSpec(sshRaw);
        const transport =
            optString(args.transport) === undefined
                ? undefined
                : parseTransport(optString(args.transport)!);
        const mode = op === "putToFile" ? resolveFileMode(args.mode) : undefined;
        const entry = ctx.audience === "model" ? (ctx.entryInstance ?? ctx.instance) : undefined;
        ctx.signal.throwIfAborted();
        return await store({
            ctxId,
            ...(entry ? { entryInstance: entry } : {}),
            instance: target.instance,
            key,
            ...(mode !== undefined ? { mode } : {}),
            ...(op === "setFromFile" && args.once === true ? { once: true } : {}),
            op,
            ...(op === "putToFile" && args.overwrite === true ? { overwrite: true } : {}),
            ...(path ? { path } : {}),
            ...(ssh ? { ssh: { host: ssh.host, remotePath: ssh.remotePath } } : {}),
            ...(transport ? { transport } : {}),
            ...(op === "setFromFile" && typeof args.ttlSec === "number"
                ? { ttlSec: args.ttlSec }
                : {}),
            ...(target.workspace ? { workspace: target.workspace } : {}),
        });
    };

    return secretCapability.bind({
        delete: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            const store = requireSecretStore(ctx.secretStore);
            const key = requireNonEmpty(args.key, "key");
            const scope = optString(args.scope);
            const explicitCtx = optString(args.ctxId);
            if (scope !== undefined) {
                assertOwner(ctx, "Persistent secret delete");
                if (explicitCtx !== undefined)
                    throw new TypeError("secret delete accepts either --ctx or --scope, not both.");
                return await store({ key, op: "persistentDelete", scope });
            }
            return await store({ ctxId: resolveContextId(ctx, explicitCtx), key, op: "delete" });
        },
        list: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            const store = requireSecretStore(ctx.secretStore);
            const scope = optString(args.scope);
            const explicitCtx = optString(args.ctxId);
            if (args.persistent === true || scope !== undefined) {
                assertOwner(ctx, "Persistent secret list");
                if (explicitCtx !== undefined)
                    throw new TypeError(
                        "secret list accepts either --ctx or --persistent/--scope, not both.",
                    );
                return await store({ op: "persistentList", ...(scope ? { scope } : {}) });
            }
            return await store({ ctxId: resolveContextId(ctx, explicitCtx), op: "list" });
        },
        put: (args, ctx) => runTransfer("putToFile", args, ctx),
        putToFile: (args, ctx) => runTransfer("putToFile", args, ctx),
        scan: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            const directory = optString(args.directory) ?? ".";
            const glob = optString(args.glob);
            const limit = typeof args.limit === "number" ? args.limit : undefined;
            if (ctx.audience === "native") {
                assertOwner(ctx, "Secret scan");
                return asJson(
                    await scanSecrets({
                        cwd: resolveLocalPath(directory, ctx),
                        ...(glob ? { glob } : {}),
                        ...(limit !== undefined ? { limit } : {}),
                        signal: ctx.signal,
                    }),
                );
            }
            if (workerExecute === undefined)
                throw new Error("Secret scan in model mode requires the workerExecute capability.");
            if (!ctx.instance || !ctx.workspace)
                throw new TypeError("Model secret scan requires an active instance and workspace.");
            const session = await workerExecute.openSession({
                instance: ctx.instance,
                workspace: ctx.workspace,
            });
            try {
                return asJson(
                    await scanRemote(
                        session,
                        directory,
                        glob,
                        Math.min(limit ?? DEFAULT_SCAN_LIMIT, MAX_SCAN_LIMIT),
                        ctx.signal,
                    ),
                );
            } finally {
                await session.close();
            }
        },
        set: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            const store = requireSecretStore(ctx.secretStore);
            const key = requireNonEmpty(args.key, "key");
            const scope = optString(args.scope);
            const explicitCtx = optString(args.ctxId);
            const visibility = optString(args.visibility);
            const fileArg = optString(args.file);
            const pathArg = optString(args.path);
            if (fileArg !== undefined && pathArg !== undefined)
                throw new TypeError("secret set accepts either file or path, not both.");
            const filePath = fileArg ?? pathArg;
            const sshRaw = optString(args.ssh);
            const ttlSec = typeof args.ttlSec === "number" ? args.ttlSec : undefined;

            if (scope !== undefined) {
                assertOwner(ctx, "Persistent secret set");
                if (explicitCtx !== undefined)
                    throw new TypeError("secret set accepts either --ctx or --scope, not both.");
                if (
                    args.once === true ||
                    sshRaw !== undefined ||
                    optString(args.instance) !== undefined
                ) {
                    throw new TypeError(
                        "secret set --scope does not support --once, --ssh, or --instance.",
                    );
                }
                return await sendInlineSecret(ctx, filePath, (bytesBase64, source) =>
                    store({
                        bytesBase64,
                        key,
                        op: "persistentSet",
                        scope,
                        source,
                        ...(ttlSec !== undefined ? { ttlSec } : {}),
                        ...(visibility ? { visibility } : {}),
                    }),
                );
            }
            if (visibility !== undefined)
                throw new TypeError("secret set --visibility is only supported with --scope.");
            if (filePath !== undefined && sshRaw !== undefined) {
                throw new TypeError("secret set accepts at most one of file/path or ssh.");
            }
            if (
                sshRaw !== undefined ||
                (filePath !== undefined &&
                    (ctx.audience === "model" ||
                        optString(args.instance) !== undefined ||
                        optString(args.workspace) !== undefined))
            ) {
                return await runTransfer("setFromFile", args, ctx);
            }
            const ctxId = resolveContextId(ctx, explicitCtx);
            return await sendInlineSecret(ctx, filePath, (bytesBase64, source) =>
                store({
                    bytesBase64,
                    ctxId,
                    key,
                    ...(args.once === true ? { once: true } : {}),
                    op: "set",
                    source,
                    ...(ttlSec !== undefined ? { ttlSec } : {}),
                }),
            );
        },
        setFromFile: (args, ctx) => runTransfer("setFromFile", args, ctx),
        slots: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            assertOwner(ctx, "secret.slots");
            const store = requireSecretStore(ctx.secretStore);
            const extensionId = optString(args.extensionId);
            return await store({ op: "slots", ...(extensionId ? { extensionId } : {}) });
        },
    });
}

async function sendInlineSecret(
    ctx: CodeObjectInvocationContext,
    filePath: string | undefined,
    dispatch: (bytesBase64: string, source: "cli" | "stdin") => Promise<ExtensionJsonValue>,
): Promise<ExtensionJsonValue> {
    const buf =
        filePath !== undefined ? await readFile(resolveLocalPath(filePath, ctx)) : undefined;
    const bytes =
        buf !== undefined
            ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
            : await readAllStdin(ctx.io, ctx.signal);
    try {
        ctx.signal.throwIfAborted();
        return await dispatch(
            Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
            buf !== undefined ? "cli" : "stdin",
        );
    } finally {
        bytes.fill(0);
    }
}

function assertOwner(ctx: CodeObjectInvocationContext, label: string): void {
    if (ctx.audience !== "native" || !ctx.localOwner) {
        throw new ExtensionError({
            code: "control.ownerAccessDenied",
            message: `${label} requires local owner authority.`,
            retryable: false,
        });
    }
}

function isStatelessContextId(value: string): boolean {
    const normalized = value.trim().toLowerCase();
    return normalized === "stateless" || normalized.startsWith("stateless-");
}

function resolveContextId(ctx: CodeObjectInvocationContext, explicitCtx?: string): string {
    if (ctx.audience === "model") {
        if (
            typeof ctx.ctxId !== "string" ||
            ctx.ctxId.length === 0 ||
            isStatelessContextId(ctx.ctxId)
        ) {
            throw new Error(
                "secret.contextRequired: Context-scoped secret operations require an active ctxId (unavailable in /stateless mode).",
            );
        }
        if (explicitCtx !== undefined && explicitCtx !== ctx.ctxId)
            throw new Error("Model callers cannot override ctxId.");
        return ctx.ctxId;
    }
    assertOwner(ctx, "Secret command");
    const ctxId = explicitCtx ?? ctx.ctxId;
    if (!ctxId || isStatelessContextId(ctxId))
        throw new Error(
            "secret.contextRequired: Context-scoped secret operations require --ctx <ctxId> or an active ctxId.",
        );
    return ctxId;
}

async function resolveTransferTarget(
    ctx: CodeObjectInvocationContext,
    requestedInstance?: string,
    requestedWorkspace?: string,
): Promise<{ readonly instance: string; readonly workspace?: string }> {
    if (ctx.audience === "model") {
        if (requestedInstance === "host")
            throw new Error('Secret operations cannot target the Control "host".');
        if (requestedInstance !== undefined && requestedInstance !== ctx.instance) {
            const resolved = await ctx.resolveInstanceTarget?.(requestedInstance, {
                autoAttach: true,
            });
            if (resolved === undefined || resolved.instance === "host")
                throw new Error(
                    `Target instance ${requestedInstance} is not authorized or unavailable.`,
                );
            return resolved;
        }
        if (!ctx.instance || ctx.instance === "host")
            throw new TypeError("Secret file operation requires an instance.");
        return { instance: ctx.instance, ...(ctx.workspace ? { workspace: ctx.workspace } : {}) };
    }
    const instance = requestedInstance ?? ctx.instance;
    if (!instance) throw new TypeError("Secret file operation requires --instance <name>.");
    const workspace = requestedWorkspace ?? ctx.workspace;
    return { instance, ...(workspace ? { workspace } : {}) };
}

function resolveFileMode(raw: ExtensionJsonValue | undefined): number | undefined {
    if (raw === undefined) return undefined;
    if (typeof raw === "string") return parseFileMode(raw);
    if (typeof raw === "number" && Number.isInteger(raw) && raw > 0 && (raw & ~0o600) === 0)
        return raw;
    throw new TypeError("--mode must not be wider than 0600 (allowed: 0400 or 0600).");
}

function resolveLocalPath(path: string, ctx: CodeObjectInvocationContext): string {
    if (isAbsolute(path)) return resolve(path);
    const base = ctx.workingDirectory ?? ctx.workspace;
    if (base === undefined)
        throw new TypeError("Relative secret paths require a working directory.");
    return resolve(base, path);
}

const REMOTE_SKIP_DIRECTORIES = new Set([".git", ".hg", ".svn", "node_modules"]);
const REMOTE_IGNORE_FILENAMES = new Set([".gitignore", ".ignore", ".secretignore"]);

async function scanRemote(
    session: ExtensionWorkerSession,
    directory: string,
    glob: string | undefined,
    limit: number,
    signal: AbortSignal,
): Promise<{ findings: SecretScanFinding[]; truncated: boolean; truncatedFiles: number }> {
    const root = normalizeModelScanDir(directory);
    const rootPosix = root === "." ? "." : root.replace(/^\.\//u, "");
    const rawPaths: string[] = [];
    const ignoreFilePaths = new Set<string>();
    let nextCursor: string | undefined;
    do {
        signal.throwIfAborted();
        const result = asRecord(
            await session.callTool(
                "file_glob",
                nextCursor === undefined
                    ? { patterns: [`${root === "." ? "./" : `${root}/`}**/*`], type: "file" }
                    : { cursor: nextCursor },
                { signal },
            ),
        );
        for (const entry of Array.isArray(result.entries) ? result.entries : []) {
            const value = asRecord(entry);
            if (typeof value.path !== "string") continue;
            const rel = displayPath(value.path, root);
            const parts = rel.split("/");
            if (parts.slice(0, -1).some((part) => REMOTE_SKIP_DIRECTORIES.has(part))) continue;
            const base = parts[parts.length - 1] ?? "";
            if (REMOTE_IGNORE_FILENAMES.has(base)) {
                ignoreFilePaths.add(value.path);
            }
            rawPaths.push(value.path);
            if (rawPaths.length >= MAX_SCAN_FILES) break;
        }
        nextCursor =
            typeof result.nextCursor === "string" && rawPaths.length < MAX_SCAN_FILES
                ? result.nextCursor
                : undefined;
    } while (nextCursor !== undefined);

    const ignoreScopes = await loadRemoteIgnoreScopes(
        session,
        root,
        rootPosix,
        ignoreFilePaths,
        signal,
    );

    const paths: string[] = [];
    for (const candidate of rawPaths) {
        const rel = displayPath(candidate, root);
        if (isRemotePathIgnored(rel, rootPosix, ignoreScopes)) continue;
        if (glob !== undefined && !matchesGlob(rel, glob)) continue;
        paths.push(candidate);
    }

    const findings: SecretScanFinding[] = [];
    let truncatedFiles = 0;
    for (
        let offset = 0;
        offset < paths.length && findings.length < limit;
        offset += SCAN_READ_BATCH
    ) {
        signal.throwIfAborted();
        const result = asRecord(
            await session.callTool(
                "file_read",
                { files: paths.slice(offset, offset + SCAN_READ_BATCH).map((path) => ({ path })) },
                { signal },
            ),
        );
        for (const entry of Array.isArray(result.files) ? result.files : []) {
            const value = asRecord(entry);
            if (typeof value.path !== "string" || typeof value.content !== "string") continue;
            if (value.truncated === true) truncatedFiles += 1;
            findings.push(
                ...scanSecretText(
                    displayPath(value.path, root),
                    stripLineNumbers(value.content),
                    limit - findings.length,
                ),
            );
            if (findings.length >= limit) break;
        }
    }
    return {
        findings,
        truncated: rawPaths.length >= MAX_SCAN_FILES || findings.length >= limit,
        truncatedFiles,
    };
}

async function loadRemoteIgnoreScopes(
    session: ExtensionWorkerSession,
    root: string,
    rootPosix: string,
    discovered: ReadonlySet<string>,
    signal: AbortSignal,
): Promise<SecretIgnoreScope[]> {
    const prefix = root === "." ? "./" : `${root}/`;
    const candidates = new Set<string>(discovered);
    for (const name of REMOTE_IGNORE_FILENAMES) candidates.add(`${prefix}${name}`);
    const ordered = [...candidates];
    const byDirectory = new Map<string, ReturnType<typeof parseSecretIgnore>[number][]>();

    for (let offset = 0; offset < ordered.length; offset += SCAN_READ_BATCH) {
        signal.throwIfAborted();
        let result: Record<string, unknown>;
        try {
            result = asRecord(
                await session.callTool(
                    "file_read",
                    {
                        files: ordered
                            .slice(offset, offset + SCAN_READ_BATCH)
                            .map((path) => ({ path })),
                    },
                    { signal },
                ),
            );
        } catch {
            continue;
        }
        for (const entry of Array.isArray(result.files) ? result.files : []) {
            const value = asRecord(entry);
            if (typeof value.path !== "string" || typeof value.content !== "string") continue;
            const rel = displayPath(value.path, root);
            const base = posix.basename(rel);
            if (!REMOTE_IGNORE_FILENAMES.has(base)) continue;
            const dir = posix.dirname(rel);
            const scopeDir = dir === "." ? `/${rootPosix}` : `/${rootPosix}/${dir}`;
            const rules = parseSecretIgnore(stripLineNumbers(value.content));
            if (rules.length === 0) continue;
            const bucket = byDirectory.get(scopeDir) ?? [];
            bucket.push(...rules);
            byDirectory.set(scopeDir, bucket);
        }
    }

    return [...byDirectory.entries()]
        .sort(
            ([left], [right]) =>
                left.split("/").length - right.split("/").length || left.localeCompare(right),
        )
        .map(([directory, rules]) => ({ directory, rules }));
}

function isRemotePathIgnored(
    relPath: string,
    rootPosix: string,
    scopes: readonly SecretIgnoreScope[],
): boolean {
    if (scopes.length === 0) return false;
    const parts = relPath.split("/");
    let current = `/${rootPosix}`;
    for (let index = 0; index < parts.length - 1; index += 1) {
        current = `${current}/${parts[index]!}`;
        if (ignoredBySecretScopes(current, true, scopes)) return true;
    }
    return ignoredBySecretScopes(`/${rootPosix}/${relPath}`, false, scopes);
}

function normalizeModelScanDir(value: string): string {
    if (value === "." || value === "./") return ".";
    if (value.startsWith("/") || value.includes("\\"))
        throw new TypeError("Model secret scan directory must be workspace-relative.");
    const parts = value.replace(/^\.\//u, "").split("/");
    if (parts.some((p) => p.length === 0 || p === "." || p === ".."))
        throw new TypeError("Model secret scan directory must stay inside the workspace.");
    return `./${parts.join("/")}`;
}

const displayPath = (path: string, root: string): string => {
    const clean = path.replace(/^\.\//u, "");
    const prefix = root === "." ? "" : `${root.replace(/^\.\//u, "")}/`;
    return prefix.length > 0 && clean.startsWith(prefix) ? clean.slice(prefix.length) : clean;
};
const stripLineNumbers = (content: string): string =>
    content
        .split("\n")
        .map((line) => line.replace(/^\s*\d+\|\s?/u, ""))
        .join("\n");
const asRecord = (v: unknown): Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const optString = (v: unknown): string | undefined =>
    typeof v === "string" && v.length > 0 ? v : undefined;
function requireNonEmpty(value: unknown, field: string): string {
    if (typeof value === "string" && value.length > 0) return value;
    throw new TypeError(`Missing required string field "${field}".`);
}
