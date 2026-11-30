import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type { ExtensionArtifactCapability } from "@portable-devshell/extension/artifact";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";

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
                case "share": {
                    const instance =
                        optionalString(args, "instance") ?? context.instance;
                    if (instance === undefined) {
                        throw new TypeError(
                            "artifact.share requires instance (or an active InstanceHandle).",
                        );
                    }
                    const workspace =
                        optionalString(args, "workspace") ?? context.workspace;
                    const handle = optionalString(args, "handle");
                    const path = optionalString(args, "path");
                    if ((handle === undefined) === (path === undefined)) {
                        throw new TypeError(
                            "artifact.share requires exactly one of handle or path.",
                        );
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
                    const authorityInstance =
                        optionalString(args, "authorityInstance") ?? instance;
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
                case "transfers":
                    return (await artifacts.listTransfers()) as unknown as ExtensionJsonValue;
                case "transferStatus":
                    return (await artifacts.getTransfer(
                        requireString(args, "transferId"),
                    )) as unknown as ExtensionJsonValue;
                case "cancelTransfer":
                    return (await artifacts.cancelTransfer(
                        requireString(args, "transferId"),
                    )) as unknown as ExtensionJsonValue;
                case "transfer": {
                    const sourceInstance =
                        optionalString(args, "sourceInstance") ?? context.instance;
                    if (sourceInstance === undefined) {
                        throw new TypeError(
                            "artifact.transfer requires sourceInstance (or an active InstanceHandle).",
                        );
                    }
                    const sourceWorkspace =
                        optionalString(args, "sourceWorkspace") ?? context.workspace;
                    const sourceHandle = optionalString(args, "sourceHandle");
                    const sourcePath = optionalString(args, "sourcePath");
                    if ((sourceHandle === undefined) === (sourcePath === undefined)) {
                        throw new TypeError(
                            "artifact.transfer requires exactly one of sourceHandle or sourcePath.",
                        );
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
                    const targetInstance = requireString(args, "targetInstance");
                    const targetPath = requireString(args, "targetPath");
                    const targetWorkspace = requireString(args, "targetWorkspace");
                    const authorityInstance =
                        optionalString(args, "authorityInstance") ??
                        (sourceInstance === "host" && targetInstance !== "host"
                            ? targetInstance
                            : sourceInstance);
                    return (await artifacts.startTransfer({
                        authorityInstance,
                        ...(args.overwrite === true ? { overwrite: true } : {}),
                        source,
                        target: {
                            instance: targetInstance,
                            path: targetPath,
                            workspace: targetWorkspace,
                        },
                    })) as unknown as ExtensionJsonValue;
                }
                default:
                    throw new TypeError(`Unknown artifact method: ${method}`);
            }
        },
    };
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
