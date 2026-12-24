import { posix } from "node:path";
import { ExtensionError, type ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    ExtensionArtifactCapability,
    ExtensionArtifactShareRecord,
    ExtensionArtifactSource,
    ExtensionArtifactTransferRecord,
} from "@portable-devshell/extension/artifact";
import {
    Type,
    defineCapabilityObject,
    type TSchema,
} from "@portable-devshell/extension/capability";
import type {
    CodeInstanceTargetResolution,
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";

const nonEmpty = Type.String({ minLength: 1 });
const optStr = Type.Optional(nonEmpty);
const optBool = Type.Optional(Type.Boolean());
const obj = (props: Record<string, TSchema>) => Type.Object(props, { additionalProperties: false });
const listAllSchema = obj({ all: optBool });
const shareIdSchema = obj({ shareId: nonEmpty });
const transferIdSchema = obj({ transferId: nonEmpty });

export const artifactCapability = defineCapabilityObject({
    cli: { summary: "Manage artifact shares and transfers", title: "Artifact" },
    id: "artifact",
    methods: [
        {
            cli: {
                flagNames: { expiresInSeconds: "expires-in", maxDownloads: "max-downloads" },
                positionals: ["source"],
                shortFlags: { e: "expiresInSeconds", m: "maxDownloads", w: "workspace" },
            },
            example: 'await devshell.instance("local").artifact.share({ path: "./report.pdf" })',
            input: obj({
                expiresInSeconds: Type.Optional(Type.Integer({ minimum: 60 })),
                handle: optStr,
                maxDownloads: Type.Optional(Type.Integer({ minimum: 1 })),
                path: optStr,
                source: optStr,
                workspace: optStr,
            }),
            mutating: true,
            name: "share",
            summary: "Create a temporary public share for an artifact handle or workspace path.",
        },
        {
            cli: { aliases: ["ls"], optionalInstance: true },
            example: 'await devshell.instance("local").artifact.shares()',
            input: listAllSchema,
            maintenanceWhenDisabled: true,
            name: "shares",
            summary:
                "List artifact shares owned by the target instance (or all instances with --all for Owner).",
        },
        {
            cli: { aliases: ["share-url"], positionals: ["shareId"] },
            example: 'await devshell.instance("local").artifact.shareUrl({ shareId: "share-id" })',
            input: shareIdSchema,
            maintenanceWhenDisabled: true,
            name: "shareUrl",
            summary: "Retrieve the active download URL of a share owned by the target instance.",
        },
        {
            cli: { aliases: ["rm"], positionals: ["shareId"] },
            example: 'await devshell.instance("local").artifact.revoke({ shareId: "share-id" })',
            input: shareIdSchema,
            maintenanceWhenDisabled: true,
            mutating: true,
            name: "revoke",
            summary: "Revoke an existing artifact share owned by the target instance.",
        },
        {
            cli: {
                flagNames: {
                    sourceHandle: "source-handle",
                    sourcePath: "source-path",
                    sourceWorkspace: "source-workspace",
                    targetInstance: "target-instance",
                    targetPath: "target-path",
                    targetWorkspace: "target-workspace",
                },
                positionals: ["source", "targetInstance", "targetPath"],
            },
            example:
                'await devshell.instance("box-a").artifact.transfer({ sourcePath: "./dist.tar.gz", targetInstance: "box-b", targetPath: "./dist.tar.gz" })',
            input: obj({
                overwrite: optBool,
                source: optStr,
                sourceHandle: optStr,
                sourcePath: optStr,
                sourceWorkspace: optStr,
                targetInstance: nonEmpty,
                targetPath: nonEmpty,
                targetWorkspace: optStr,
            }),
            mutating: true,
            name: "transfer",
            summary:
                "Start an artifact transfer from the target source instance to a destination instance.",
        },
        {
            cli: { optionalInstance: true },
            example: 'await devshell.instance("local").artifact.transfers()',
            input: listAllSchema,
            maintenanceWhenDisabled: true,
            name: "transfers",
            summary:
                "List artifact transfers owned by the target instance (or all instances with --all for Owner).",
        },
        {
            cli: { aliases: ["transfer-status"], positionals: ["transferId"] },
            example:
                'await devshell.instance("local").artifact.transferStatus({ transferId: "xfer-id" })',
            input: transferIdSchema,
            maintenanceWhenDisabled: true,
            name: "transferStatus",
            summary: "Inspect status of an artifact transfer owned by the target instance.",
        },
        {
            cli: { aliases: ["cancel-transfer"], positionals: ["transferId"] },
            example:
                'await devshell.instance("local").artifact.cancelTransfer({ transferId: "xfer-id" })',
            input: transferIdSchema,
            maintenanceWhenDisabled: true,
            mutating: true,
            name: "cancelTransfer",
            summary: "Cancel an in-progress artifact transfer owned by the target instance.",
        },
    ],
    requiresWorkspace: false,
    scopeLevel: "instance",
    summary: "Manage artifact shares and cross-instance transfers on an instance.",
});

export const artifactCapabilityDescriptor = artifactCapability.descriptor;

type Args = Record<string, ExtensionJsonValue>;
const asJson = <T>(value: T): ExtensionJsonValue => value as unknown as ExtensionJsonValue;

export function createArtifactCapabilityBinding(
    artifacts: ExtensionArtifactCapability,
): CodeObjectBinding {
    const findVisibleShare = async (
        args: Args,
        ctx: CodeObjectInvocationContext,
        label: string,
    ) => {
        ctx.signal.throwIfAborted();
        const instance = requireBoundInstance(ctx, label);
        const shareId = requireNonEmpty(args.shareId, "shareId");
        const share = (await artifacts.listShares()).find(
            (e) => e.shareId === shareId && isShareVisible(e, instance, ctx),
        );
        return { instance, share, shareId };
    };

    const getVisibleTransfer = async (
        args: Args,
        ctx: CodeObjectInvocationContext,
        label: string,
    ) => {
        ctx.signal.throwIfAborted();
        const instance = requireBoundInstance(ctx, label);
        const transferId = requireNonEmpty(args.transferId, "transferId");
        const record = await artifacts.getTransfer(transferId);
        if (!(await isTransferVisible(record, instance, ctx))) {
            throw new Error(
                `Artifact transfer ${transferId} is unavailable on instance ${instance}.`,
            );
        }
        return record;
    };

    return artifactCapability.bind({
        cancelTransfer: async (args, ctx) => {
            assertNativeOwnerIfNative(ctx, "cancelTransfer");
            return asJson(
                await artifacts.cancelTransfer(
                    (await getVisibleTransfer(args, ctx, "artifact.cancelTransfer")).transferId,
                ),
            );
        },

        revoke: async (args, ctx) => {
            assertNativeOwnerIfNative(ctx, "revoke");
            const { instance, share, shareId } = await findVisibleShare(
                args,
                ctx,
                "artifact.revoke",
            );
            if (share === undefined)
                throw new Error(
                    `Artifact share ${shareId} is unavailable on instance ${instance}.`,
                );
            return asJson(await artifacts.revokeShare(shareId));
        },

        share: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            assertNativeOwnerIfNative(ctx, "share");
            const bound = requireBoundInstance(ctx, "artifact.share");
            assertNotHost(bound, "instance");
            const { instance, workspace } = await resolveEndpoint(
                ctx,
                bound,
                optString(args.workspace),
                ctx.workspace ?? ctx.workingDirectory,
            );
            return asJson(
                await artifacts.createShare({
                    authorityInstance: instance,
                    ...(typeof args.expiresInSeconds === "number"
                        ? { expiresInSeconds: args.expiresInSeconds }
                        : {}),
                    ...(typeof args.maxDownloads === "number"
                        ? { maxDownloads: args.maxDownloads }
                        : {}),
                    source: buildSource(
                        instance,
                        "artifact.share",
                        optString(args.handle),
                        optString(args.path),
                        optString(args.source),
                        workspace,
                    ),
                }),
            );
        },

        shareUrl: async (args, ctx) => {
            assertNativeOwnerIfNative(ctx, "shareUrl");
            const { share, shareId } = await findVisibleShare(args, ctx, "artifact.shareUrl");
            if (
                share === undefined ||
                share.state !== "active" ||
                share.expiresAtMs <= Date.now() ||
                (share.maxDownloads !== undefined &&
                    (share.downloadCount ?? 0) >= share.maxDownloads) ||
                share.url.length === 0 ||
                share.url === "[redacted]"
            ) {
                throw new Error(`Artifact share ${shareId} is unavailable or no longer valid.`);
            }
            return { shareId: share.shareId, url: share.url };
        },

        shares: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            const all = await artifacts.listShares();
            if (args.all === true) {
                assertOwnerForAll(ctx, "shares");
                return asJson(all.map(redactShare));
            }
            const instance = requireBoundInstance(ctx, "artifact.shares");
            return asJson(all.filter((e) => isShareVisible(e, instance, ctx)).map(redactShare));
        },

        transfer: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            assertNativeOwnerIfNative(ctx, "transfer");
            const boundSrc = requireBoundInstance(ctx, "artifact.transfer");
            const reqDst = requireNonEmpty(args.targetInstance, "targetInstance");
            assertNotHost(boundSrc, "sourceInstance");
            assertNotHost(reqDst, "targetInstance");
            const src = await resolveEndpoint(
                ctx,
                boundSrc,
                optString(args.sourceWorkspace),
                ctx.workspace ?? ctx.workingDirectory,
            );
            const dst = await resolveEndpoint(
                ctx,
                reqDst,
                optString(args.targetWorkspace),
                reqDst === src.instance ? src.workspace : undefined,
            );
            return asJson(
                await artifacts.startTransfer({
                    authorityInstance: src.instance,
                    ...(args.overwrite === true ? { overwrite: true } : {}),
                    source: buildSource(
                        src.instance,
                        "artifact.transfer",
                        optString(args.sourceHandle),
                        optString(args.sourcePath),
                        optString(args.source),
                        src.workspace,
                        "sourceWorkspace",
                    ),
                    target: {
                        instance: dst.instance,
                        path: normalizeTargetPath(requireNonEmpty(args.targetPath, "targetPath")),
                        workspace: requireNonEmpty(dst.workspace, "targetWorkspace"),
                    },
                }),
            );
        },

        transferStatus: async (args, ctx) =>
            asJson(await getVisibleTransfer(args, ctx, "artifact.transferStatus")),

        transfers: async (args, ctx) => {
            ctx.signal.throwIfAborted();
            const all = await artifacts.listTransfers();
            if (args.all === true) {
                assertOwnerForAll(ctx, "transfers");
                return asJson(all);
            }
            const instance = requireBoundInstance(ctx, "artifact.transfers");
            const visible: ExtensionArtifactTransferRecord[] = [];
            for (const record of all) {
                if (await isTransferVisible(record, instance, ctx)) visible.push(record);
            }
            return asJson(visible);
        },
    });
}

const redactShare = (share: ExtensionArtifactShareRecord): ExtensionArtifactShareRecord => ({
    ...share,
    url: "[redacted]",
});

function assertOwnerForAll(ctx: CodeObjectInvocationContext, kind: "shares" | "transfers"): void {
    if (ctx.audience !== "native" || !ctx.localOwner)
        throw new Error(`Listing all instances' ${kind} requires Owner authority.`);
}

function assertNativeOwnerIfNative(ctx: CodeObjectInvocationContext, method: string): void {
    if (ctx.audience === "native" && !ctx.localOwner) {
        throw new ExtensionError({
            code: "control.ownerAccessDenied",
            message: `Method "artifact.${method}" requires local owner authority for native callers.`,
            retryable: false,
        });
    }
}

function matchesBaseScope(
    record: { createdByContextId?: string; ownerInstanceId?: string; source: { instance: string } },
    instance: string,
    ctx: CodeObjectInvocationContext,
): boolean {
    if (record.source.instance === "host" || record.source.instance !== instance) return false;
    if (
        ctx.instanceId !== undefined &&
        record.ownerInstanceId?.trim().toLowerCase() !== ctx.instanceId.trim().toLowerCase()
    ) {
        return false;
    }
    return (
        ctx.audience !== "model" ||
        record.createdByContextId === undefined ||
        ctx.ctxId === undefined ||
        record.createdByContextId === ctx.ctxId
    );
}

const isShareVisible = (
    record: ExtensionArtifactShareRecord,
    instance: string,
    ctx: CodeObjectInvocationContext,
): boolean =>
    matchesBaseScope(record, instance, ctx) &&
    (ctx.audience !== "model" ||
        ctx.workspace === undefined ||
        record.source.workspace === undefined ||
        normalizeWorkspacePath(record.source.workspace) === normalizeWorkspacePath(ctx.workspace));

async function isTransferVisible(
    record: ExtensionArtifactTransferRecord,
    instance: string,
    ctx: CodeObjectInvocationContext,
): Promise<boolean> {
    if (record.target.instance === "host" || !matchesBaseScope(record, instance, ctx)) return false;
    if (ctx.audience !== "model") return true;
    const [source, target] = await Promise.all([
        resolveModelTargetOptional(ctx, record.source.instance, { autoAttach: false }),
        resolveModelTargetOptional(ctx, record.target.instance, { autoAttach: false }),
    ]);
    if (source === undefined || target === undefined) return false;
    if (
        source.workspace !== undefined &&
        record.source.workspace !== undefined &&
        normalizeWorkspacePath(record.source.workspace) !== normalizeWorkspacePath(source.workspace)
    )
        return false;
    return (
        target.workspace === undefined ||
        normalizeWorkspacePath(record.target.workspace) === normalizeWorkspacePath(target.workspace)
    );
}

async function resolveEndpoint(
    ctx: CodeObjectInvocationContext,
    target: string,
    explicitWorkspace: string | undefined,
    nativeFallbackWorkspace: string | undefined,
): Promise<{ readonly instance: string; readonly workspace: string | undefined }> {
    if (ctx.audience !== "model")
        return { instance: target, workspace: explicitWorkspace ?? nativeFallbackWorkspace };
    const resolved = await resolveModelTargetOptional(ctx, target, { autoAttach: true });
    if (resolved === undefined)
        throw new Error(`Instance ${target} is not accessible in the current model Context.`);
    const boundWorkspace =
        resolved.workspace ?? (resolved.instance === ctx.instance ? ctx.workspace : undefined);
    if (
        explicitWorkspace !== undefined &&
        boundWorkspace !== undefined &&
        normalizeWorkspacePath(explicitWorkspace) !== normalizeWorkspacePath(boundWorkspace)
    ) {
        throw new Error(
            `Model callers cannot override bound workspace "${boundWorkspace}" on instance ${resolved.instance}.`,
        );
    }
    return {
        instance: resolved.instance,
        workspace: boundWorkspace ?? explicitWorkspace,
    };
}

function normalizeWorkspacePath(value: string): string {
    const unified = value.trim().replaceAll("\\", "/");
    const normalized = posix.normalize(unified);
    const stripped =
        normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
    return /^[A-Za-z]:(?:\/|$)/u.test(stripped)
        ? `${stripped[0]!.toUpperCase()}${stripped.slice(1)}`
        : stripped;
}

function buildSource(
    instance: string,
    label: string,
    handle: string | undefined,
    path: string | undefined,
    shorthand: string | undefined,
    workspace: string | undefined,
    workspaceField = "workspace",
): ExtensionArtifactSource {
    if (shorthand !== undefined) {
        if (handle !== undefined || path !== undefined) {
            throw new TypeError(
                `${label} cannot combine positional source with explicit handle or path.`,
            );
        }
        if (shorthand.startsWith("artifact:") && shorthand.length > 9) handle = shorthand.slice(9);
        else if (shorthand.startsWith("path:") && shorthand.length > 5) path = shorthand.slice(5);
        else path = shorthand;
    }
    if ((handle === undefined) === (path === undefined)) {
        throw new TypeError(
            `${label} requires exactly one of handle or path (or positional source).`,
        );
    }
    return handle !== undefined
        ? { handle, instance }
        : { instance, path: path!, workspace: requireNonEmpty(workspace, workspaceField) };
}

function normalizeTargetPath(value: string): string {
    if (value.startsWith("/") || value.startsWith("./") || /^[A-Za-z]:[\\/]/u.test(value))
        return value;
    return value.startsWith(".\\") ? `./${value.slice(2)}` : `./${value}`;
}

function requireBoundInstance(ctx: CodeObjectInvocationContext, label: string): string {
    if (ctx.instance !== undefined && ctx.instance.length > 0) return ctx.instance;
    throw new TypeError(
        `${label} requires a target instance (use @<instance> or devshell.instance("<name>").artifact).`,
    );
}

function assertNotHost(instance: string, field: string): void {
    if (instance === "host")
        throw new Error(`Artifact operations cannot target the Control "host" (${field}).`);
}

async function resolveModelTargetOptional(
    ctx: CodeObjectInvocationContext,
    target: string,
    options: { autoAttach: boolean },
): Promise<CodeInstanceTargetResolution | undefined> {
    if (target === "host") return undefined;
    if (ctx.resolveInstanceTarget !== undefined) {
        const resolved = await ctx.resolveInstanceTarget(target, options);
        return resolved === undefined || resolved.instance === "host" ? undefined : resolved;
    }
    if (ctx.instance !== undefined && (target === "current" || target === ctx.instance)) {
        return ctx.workspace === undefined
            ? { instance: ctx.instance }
            : { instance: ctx.instance, workspace: ctx.workspace };
    }
    return undefined;
}

const optString = (v: unknown): string | undefined =>
    typeof v === "string" && v.length > 0 ? v : undefined;

function requireNonEmpty(value: unknown, field: string): string {
    if (typeof value === "string" && value.length > 0) return value;
    throw new TypeError(`Missing required string field "${field}".`);
}
