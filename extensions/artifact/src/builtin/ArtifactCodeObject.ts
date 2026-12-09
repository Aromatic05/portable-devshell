import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    ExtensionArtifactCapability,
    ExtensionArtifactTransferRecord,
} from "@portable-devshell/extension/artifact";
import type {
    CodeInstanceTargetResolution,
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";

import { findShareUrl } from "./ShareUrl.js";

export function createArtifactCodeObject(
    artifacts: ExtensionArtifactCapability,
): CodeObjectBinding {
    return {
        invoke: async (
            method: string,
            input: ExtensionJsonValue,
            context: CodeObjectInvocationContext,
        ): Promise<ExtensionJsonValue> => {
            context.signal.throwIfAborted();
            const args = asRecord(input);
            switch (method) {
                case "shares":
                    return (await artifacts.listShares()).map((share) => ({
                        ...share,
                        url: "[redacted]",
                    })) as unknown as ExtensionJsonValue;
                case "shareUrl": {
                    if (context.audience === "model")
                        throw new Error("artifact.shareUrl is only available to native callers.");
                    const shareId = requireString(args, "shareId");
                    const result = await findShareUrl(artifacts, shareId);
                    if (result === undefined)
                        throw new Error(`Artifact share ${shareId} is unavailable or no longer valid.`);
                    return result;
                }
                case "share": {
                    const requestedInstance =
                        optionalString(args, "instance") ?? context.instance;
                    if (requestedInstance === undefined) {
                        throw new TypeError(
                            "artifact.share requires instance (or an active InstanceHandle).",
                        );
                    }
                    const handle = optionalString(args, "handle");
                    const path = optionalString(args, "path");
                    if ((handle === undefined) === (path === undefined)) {
                        throw new TypeError(
                            "artifact.share requires exactly one of handle or path.",
                        );
                    }
                    let instance = requestedInstance;
                    let workspace =
                        optionalString(args, "workspace") ?? context.workspace;
                    let authorityInstance =
                        optionalString(args, "authorityInstance") ?? instance;
                    if (context.audience === "model") {
                        assertNotHost(requestedInstance, "instance");
                        const requestedAuthority = optionalString(
                            args,
                            "authorityInstance",
                        );
                        if (requestedAuthority !== undefined) {
                            assertNotHost(
                                requestedAuthority,
                                "authorityInstance",
                            );
                        }
                        const resolved = await resolveModelTarget(
                            context,
                            requestedInstance,
                            { autoAttach: true },
                        );
                        instance = resolved.instance;
                        workspace =
                            optionalString(args, "workspace") ??
                            resolved.workspace ??
                            (instance === context.instance
                                ? context.workspace
                                : undefined);
                        if (
                            requestedAuthority !== undefined &&
                            requestedAuthority !== instance &&
                            requestedAuthority !== requestedInstance
                        ) {
                            throw new Error(
                                `Model artifact.share cannot override authorityInstance to ${requestedAuthority}.`,
                            );
                        }
                        authorityInstance = instance;
                    }
                    const source =
                        handle !== undefined
                            ? { handle, instance }
                            : {
                                  instance,
                                  path: path!,
                                  workspace: requireStringValue(
                                      workspace,
                                      "workspace",
                                  ),
                              };
                    return (await artifacts.createShare({
                        authorityInstance,
                        ...(typeof args.expiresInSeconds === "number"
                            ? { expiresInSeconds: args.expiresInSeconds }
                            : {}),
                        ...(typeof args.maxDownloads === "number"
                            ? { maxDownloads: args.maxDownloads }
                            : {}),
                        source,
                    })) as unknown as ExtensionJsonValue;
                }
                case "revoke":
                    return (await artifacts.revokeShare(
                        requireString(args, "shareId"),
                    )) as unknown as ExtensionJsonValue;
                case "transfers": {
                    const all = await artifacts.listTransfers();
                    if (context.audience !== "model") {
                        return all as unknown as ExtensionJsonValue;
                    }
                    const visible: ExtensionArtifactTransferRecord[] = [];
                    for (const record of all) {
                        if (await isTransferVisibleToModel(record, context)) {
                            visible.push(record);
                        }
                    }
                    return visible as unknown as ExtensionJsonValue;
                }
                case "transferStatus": {
                    const transferId = requireString(args, "transferId");
                    const record = await artifacts.getTransfer(transferId);
                    if (
                        context.audience === "model" &&
                        !(await isTransferVisibleToModel(record, context))
                    ) {
                        throw new Error(
                            `Artifact transfer ${transferId} is unavailable in the current model Context.`,
                        );
                    }
                    return record as unknown as ExtensionJsonValue;
                }
                case "cancelTransfer": {
                    const transferId = requireString(args, "transferId");
                    if (context.audience === "model") {
                        const record = await artifacts.getTransfer(transferId);
                        if (!(await isTransferVisibleToModel(record, context))) {
                            throw new Error(
                                `Artifact transfer ${transferId} is unavailable in the current model Context.`,
                            );
                        }
                    }
                    return (await artifacts.cancelTransfer(
                        transferId,
                    )) as unknown as ExtensionJsonValue;
                }
                case "transfer": {
                    const requestedSourceInstance =
                        optionalString(args, "sourceInstance") ??
                        context.instance;
                    if (requestedSourceInstance === undefined) {
                        throw new TypeError(
                            "artifact.transfer requires sourceInstance (or an active InstanceHandle).",
                        );
                    }
                    const sourceHandle = optionalString(args, "sourceHandle");
                    const sourcePath = optionalString(args, "sourcePath");
                    if (
                        (sourceHandle === undefined) ===
                        (sourcePath === undefined)
                    ) {
                        throw new TypeError(
                            "artifact.transfer requires exactly one of sourceHandle or sourcePath.",
                        );
                    }
                    const requestedTargetInstance = requireString(
                        args,
                        "targetInstance",
                    );
                    const targetPath = requireString(args, "targetPath");
                    let sourceInstance = requestedSourceInstance;
                    let sourceWorkspace =
                        optionalString(args, "sourceWorkspace") ??
                        (sourceInstance === context.instance
                            ? context.workspace
                            : undefined);
                    let targetInstance = requestedTargetInstance;
                    let targetWorkspace = optionalString(
                        args,
                        "targetWorkspace",
                    );
                    let authorityInstance =
                        optionalString(args, "authorityInstance") ??
                        (sourceInstance === "host" && targetInstance !== "host"
                            ? targetInstance
                            : sourceInstance);

                    if (context.audience === "model") {
                        assertNotHost(
                            requestedSourceInstance,
                            "sourceInstance",
                        );
                        assertNotHost(
                            requestedTargetInstance,
                            "targetInstance",
                        );
                        const requestedAuthority = optionalString(
                            args,
                            "authorityInstance",
                        );
                        if (requestedAuthority !== undefined) {
                            assertNotHost(
                                requestedAuthority,
                                "authorityInstance",
                            );
                        }
                        const resolvedSource = await resolveModelTarget(
                            context,
                            requestedSourceInstance,
                            { autoAttach: true },
                        );
                        const resolvedTarget = await resolveModelTarget(
                            context,
                            requestedTargetInstance,
                            { autoAttach: true },
                        );
                        sourceInstance = resolvedSource.instance;
                        targetInstance = resolvedTarget.instance;
                        sourceWorkspace =
                            optionalString(args, "sourceWorkspace") ??
                            resolvedSource.workspace ??
                            (sourceInstance === context.instance
                                ? context.workspace
                                : undefined);
                        targetWorkspace =
                            optionalString(args, "targetWorkspace") ??
                            resolvedTarget.workspace ??
                            (targetInstance === context.instance
                                ? context.workspace
                                : undefined);
                        if (
                            requestedAuthority !== undefined &&
                            requestedAuthority !== sourceInstance &&
                            requestedAuthority !== targetInstance
                        ) {
                            throw new Error(
                                `Model artifact.transfer cannot override authorityInstance to ${requestedAuthority}.`,
                            );
                        }
                        authorityInstance =
                            requestedAuthority ?? sourceInstance;
                    }

                    const source =
                        sourceHandle !== undefined
                            ? { handle: sourceHandle, instance: sourceInstance }
                            : {
                                  instance: sourceInstance,
                                  path: sourcePath!,
                                  workspace: requireStringValue(
                                      sourceWorkspace,
                                      "sourceWorkspace",
                                  ),
                              };
                    return (await artifacts.startTransfer({
                        authorityInstance,
                        ...(args.overwrite === true ? { overwrite: true } : {}),
                        source,
                        target: {
                            instance: targetInstance,
                            path: targetPath,
                            workspace: requireStringValue(
                                targetWorkspace,
                                "targetWorkspace",
                            ),
                        },
                    })) as unknown as ExtensionJsonValue;
                }
                default:
                    throw new TypeError(`Unknown artifact method: ${method}`);
            }
        },
    };
}

function assertNotHost(instance: string, field: string): void {
    if (instance === "host") {
        throw new Error(
            `Model artifact operations cannot target the Control "host" (${field}).`,
        );
    }
}

async function resolveModelTargetOptional(
    context: CodeObjectInvocationContext,
    target: string,
    options: { autoAttach: boolean },
): Promise<CodeInstanceTargetResolution | undefined> {
    if (target === "host") return undefined;
    if (context.resolveInstanceTarget !== undefined) {
        const resolved = await context.resolveInstanceTarget(target, options);
        if (resolved === undefined || resolved.instance === "host") {
            return undefined;
        }
        return resolved;
    }
    if (
        context.instance !== undefined &&
        (target === "current" || target === context.instance)
    ) {
        return {
            instance: context.instance,
            ...(context.workspace === undefined
                ? {}
                : { workspace: context.workspace }),
        };
    }
    return undefined;
}

async function resolveModelTarget(
    context: CodeObjectInvocationContext,
    target: string,
    options: { autoAttach: boolean },
): Promise<CodeInstanceTargetResolution> {
    const resolved = await resolveModelTargetOptional(context, target, options);
    if (resolved !== undefined) return resolved;
    throw new Error(
        `Instance ${target} is not accessible in the current model session.`,
    );
}

async function isTransferVisibleToModel(
    record: ExtensionArtifactTransferRecord,
    context: CodeObjectInvocationContext,
): Promise<boolean> {
    if (record.source.instance === "host" || record.target.instance === "host") {
        return false;
    }
    const [source, target] = await Promise.all([
        resolveModelTargetOptional(context, record.source.instance, {
            autoAttach: false,
        }),
        resolveModelTargetOptional(context, record.target.instance, {
            autoAttach: false,
        }),
    ]);
    return source !== undefined && target !== undefined;
}

function asRecord(value: ExtensionJsonValue): Record<string, ExtensionJsonValue> {
    if (typeof value === "object" && value !== null && !Array.isArray(value))
        return value;
    throw new TypeError("Arguments must be a JSON object.");
}

function optionalString(
    record: Record<string, ExtensionJsonValue>,
    key: string,
): string | undefined {
    const value = record[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

function requireString(
    record: Record<string, ExtensionJsonValue>,
    key: string,
): string {
    return requireStringValue(optionalString(record, key), key);
}

function requireStringValue(value: string | undefined, key: string): string {
    if (value !== undefined && value.length > 0) return value;
    throw new TypeError(`Missing required string field "${key}".`);
}
