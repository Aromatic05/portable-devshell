import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    ExtensionArtifactCapability,
    ExtensionArtifactShareRecord,
    ExtensionArtifactTransferRecord,
} from "@portable-devshell/extension/artifact";
import type {
    CliCommandResult,
    CliModelCommandInvocationContext,
} from "@portable-devshell/extension/cli";

import { findShareUrl } from "./ShareUrl.js";

export const ARTIFACT_MODEL_USAGE = [
    "Artifact commands for the current model Context:",
    "  devshell artifact share <artifact:<handle>|path:<path>> [--expires-in <seconds>] [--max-downloads <count>]",
    "  devshell artifact shares",
    "  devshell artifact share-url <shareId>",
    "  devshell artifact revoke <shareId>",
    "  devshell artifact transfer <source-instance> <artifact:<handle>|path:<path>> <target-instance> <target-path> [--source-workspace <absolute-path>] [--target-workspace <absolute-path>] [--overwrite]",
    "  devshell artifact transfer status <transferId>",
    "  devshell artifact transfer cancel <transferId>",
    "  devshell artifact transfers",
    "",
    "Cross-instance transfers are governed by the entry instance security.remote ACL (Control 'host' is never accessible).",
].join("\n");

export async function executeArtifactModelCommand(
    artifacts: ExtensionArtifactCapability,
    args: readonly string[],
    invocation: CliModelCommandInvocationContext,
): Promise<CliCommandResult> {
    invocation.signal.throwIfAborted();
    const [command, ...rest] = args;
    if (
        command !== undefined &&
        (rest.includes("--help") || rest.includes("-h"))
    ) {
        return { kind: "text", text: ARTIFACT_MODEL_USAGE };
    }
    switch (command) {
        case "share":
            return json(await share(artifacts, rest, invocation));
        case "shares":
            expect(rest, 0, "artifact shares");
            return json(
                (await artifacts.listShares())
                    .filter((record) =>
                        shareBelongsToContext(record, invocation),
                    )
                    .map((record) => ({ ...record, url: "[redacted]" })),
            );
        case "share-url": {
            expect(rest, 1, "artifact share-url <shareId>");
            const shareId = required(rest[0], "shareId");
            const result = await findShareUrl(artifacts, shareId, (record) =>
                shareBelongsToContext(record, invocation),
            );
            if (result === undefined) throw unavailable("share", shareId);
            return json(result);
        }
        case "revoke": {
            expect(rest, 1, "artifact revoke <shareId>");
            const shareId = required(rest[0], "shareId");
            const shareRecord = (await artifacts.listShares()).find(
                (record) => record.shareId === shareId,
            );
            if (
                shareRecord === undefined ||
                !shareBelongsToContext(shareRecord, invocation)
            ) {
                throw unavailable("share", shareId);
            }
            return json(await artifacts.revokeShare(shareId));
        }
        case "transfer":
            return json(await transfer(artifacts, rest, invocation));
        case "transfers": {
            expect(rest, 0, "artifact transfers");
            const all = await artifacts.listTransfers();
            const visible: ExtensionArtifactTransferRecord[] = [];
            for (const record of all) {
                if (await transferBelongsToContext(record, invocation)) {
                    visible.push(record);
                }
            }
            return json(visible);
        }
        case "help":
        case "--help":
        case "-h":
            expect(rest, 0, "artifact help");
            return { kind: "text", text: ARTIFACT_MODEL_USAGE };
        case undefined:
            throw usage(ARTIFACT_MODEL_USAGE);
        default:
            throw usage(
                `Unknown artifact model command: ${command}\n\n${ARTIFACT_MODEL_USAGE}`,
            );
    }
}

async function share(
    artifacts: ExtensionArtifactCapability,
    args: readonly string[],
    invocation: CliModelCommandInvocationContext,
) {
    const parsed = parseOptions(
        args,
        new Set(["--expires-in", "--max-downloads"]),
    );
    if (parsed.positionals.length !== 1) {
        throw usage(
            "artifact share requires <artifact:<handle>|path:<path>> [--expires-in <seconds>] [--max-downloads <count>]",
        );
    }
    const sourceText = parsed.positionals[0]!;
    const source =
        sourceText.startsWith("artifact:") &&
        sourceText.length > "artifact:".length
            ? {
                  handle: sourceText.slice("artifact:".length),
                  instance: invocation.instance,
              }
            : sourceText.startsWith("path:") &&
                sourceText.length > "path:".length
              ? {
                    instance: invocation.instance,
                    path: sourceText.slice("path:".length),
                    workspace: invocation.workspace,
                }
              : undefined;
    if (source === undefined)
        throw usage("Source must use artifact:<handle> or path:<path>.");
    return await artifacts.createShare({
        authorityInstance: invocation.instance,
        ...(parsed.options.has("--expires-in")
            ? {
                  expiresInSeconds: integerAtLeast(
                      parsed.options.get("--expires-in"),
                      "--expires-in",
                      60,
                  ),
              }
            : {}),
        ...(parsed.options.has("--max-downloads")
            ? {
                  maxDownloads: integerAtLeast(
                      parsed.options.get("--max-downloads"),
                      "--max-downloads",
                      1,
                  ),
              }
            : {}),
        source,
    });
}

async function transfer(
    artifacts: ExtensionArtifactCapability,
    args: readonly string[],
    invocation: CliModelCommandInvocationContext,
): Promise<ExtensionArtifactTransferRecord | unknown> {
    const operation = args[0];
    if (operation === "status" || operation === "cancel") {
        expect(args, 2, `artifact transfer ${operation} <transferId>`);
        const transferId = required(args[1], "transferId");
        const record = await artifacts.getTransfer(transferId);
        if (!(await transferBelongsToContext(record, invocation)))
            throw unavailable("transfer", transferId);
        return operation === "status"
            ? record
            : await artifacts.cancelTransfer(transferId);
    }

    const parsed = parseTransferOptions(args);
    if (parsed.positionals.length !== 4) {
        throw usage(
            "artifact transfer requires <source-instance> <artifact:<handle>|path:<path>> <target-instance> <target-path> [--source-workspace <absolute-path>] [--target-workspace <absolute-path>] [--overwrite] (or transfer status|cancel <transferId>).",
        );
    }
    const [rawSourceInstance, sourceText, rawTargetInstance, targetPath] =
        parsed.positionals as [string, string, string, string];
    if (rawSourceInstance === "host" || rawTargetInstance === "host") {
        throw new Error(
            'Model Artifact transfers cannot target the Control "host".',
        );
    }
    const resolvedSource = await resolveModelCommandTarget(
        invocation,
        rawSourceInstance,
        { autoAttach: true },
    );
    const resolvedTarget = await resolveModelCommandTarget(
        invocation,
        rawTargetInstance,
        { autoAttach: true },
    );
    const sourceWorkspace =
        parsed.options.get("--source-workspace") ??
        resolvedSource.workspace ??
        (resolvedSource.instance === invocation.instance
            ? invocation.workspace
            : undefined);
    const targetWorkspace =
        parsed.options.get("--target-workspace") ??
        resolvedTarget.workspace ??
        (resolvedTarget.instance === invocation.instance
            ? invocation.workspace
            : undefined);
    if (targetWorkspace === undefined || targetWorkspace.length === 0) {
        throw usage(
            `--target-workspace is required for target instance ${resolvedTarget.instance}.`,
        );
    }
    const source =
        sourceText.startsWith("artifact:") &&
        sourceText.length > "artifact:".length
            ? {
                  handle: sourceText.slice("artifact:".length),
                  instance: resolvedSource.instance,
              }
            : sourceText.startsWith("path:") &&
                sourceText.length > "path:".length
              ? {
                    instance: resolvedSource.instance,
                    path: sourceText.slice("path:".length),
                    workspace: required(
                        sourceWorkspace,
                        "--source-workspace",
                    ),
                }
              : undefined;
    if (source === undefined) {
        throw usage("Source must use artifact:<handle> or path:<path>.");
    }
    return await artifacts.startTransfer({
        authorityInstance: resolvedSource.instance,
        ...(parsed.overwrite ? { overwrite: true } : {}),
        source,
        target: {
            instance: resolvedTarget.instance,
            path: targetPath,
            workspace: targetWorkspace,
        },
    });
}

function shareBelongsToContext(
    record: ExtensionArtifactShareRecord,
    invocation: CliModelCommandInvocationContext,
): boolean {
    if (record.source.instance !== invocation.instance) return false;
    return (
        record.source.workspace === undefined ||
        record.source.workspace === invocation.workspace
    );
}

async function transferBelongsToContext(
    record: ExtensionArtifactTransferRecord,
    invocation: CliModelCommandInvocationContext,
): Promise<boolean> {
    if (record.source.instance === "host" || record.target.instance === "host")
        return false;
    if (invocation.context.resolveInstanceTarget !== undefined) {
        const [source, target] = await Promise.all([
            invocation.context.resolveInstanceTarget(record.source.instance, {
                autoAttach: false,
            }),
            invocation.context.resolveInstanceTarget(record.target.instance, {
                autoAttach: false,
            }),
        ]);
        return source !== undefined && target !== undefined;
    }
    if (
        record.source.instance !== invocation.instance ||
        record.target.instance !== invocation.instance
    )
        return false;
    if (
        record.source.workspace !== undefined &&
        record.source.workspace !== invocation.workspace
    )
        return false;
    return record.target.workspace === invocation.workspace;
}

async function resolveModelCommandTarget(
    invocation: CliModelCommandInvocationContext,
    target: string,
    options: { autoAttach: boolean },
): Promise<{ instance: string; workspace?: string }> {
    if (invocation.context.resolveInstanceTarget !== undefined) {
        const resolved = await invocation.context.resolveInstanceTarget(
            target,
            options,
        );
        if (resolved !== undefined && resolved.instance !== "host") {
            return resolved;
        }
        throw new Error(
            `Instance ${target} is not accessible in the current model Context.`,
        );
    }
    if (target === "current" || target === invocation.instance) {
        return { instance: invocation.instance, workspace: invocation.workspace };
    }
    throw new Error(
        `Instance ${target} is not accessible in the current model Context.`,
    );
}

function parseTransferOptions(args: readonly string[]): {
    options: Map<string, string>;
    overwrite: boolean;
    positionals: string[];
} {
    const supported = new Set(["--source-workspace", "--target-workspace"]);
    const options = new Map<string, string>();
    const positionals: string[] = [];
    let overwrite = false;
    for (let index = 0; index < args.length; index += 1) {
        const value = args[index]!;
        if (value === "--overwrite") {
            overwrite = true;
            continue;
        }
        if (!value.startsWith("--")) {
            positionals.push(value);
            continue;
        }
        if (!supported.has(value)) throw usage(`Unknown option: ${value}`);
        const optionValue = args[++index];
        if (optionValue === undefined || optionValue.startsWith("--"))
            throw usage(`${value} requires a value.`);
        options.set(value, optionValue);
    }
    return { options, overwrite, positionals };
}

function parseOptions(
    args: readonly string[],
    supported: ReadonlySet<string>,
): { options: Map<string, string>; positionals: string[] } {
    const options = new Map<string, string>();
    const positionals: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
        const value = args[index]!;
        if (!value.startsWith("--")) {
            positionals.push(value);
            continue;
        }
        if (!supported.has(value)) throw usage(`Unknown option: ${value}`);
        const optionValue = args[++index];
        if (optionValue === undefined || optionValue.startsWith("--"))
            throw usage(`${value} requires a value.`);
        options.set(value, optionValue);
    }
    return { options, positionals };
}

function integerAtLeast(
    value: string | undefined,
    option: string,
    minimum: number,
): number {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < minimum) {
        throw usage(
            `${option} must be an integer greater than or equal to ${minimum}.`,
        );
    }
    return parsed;
}

function expect(
    values: readonly string[],
    length: number,
    usageText: string,
): void {
    if (values.length !== length) throw usage(`Usage: devshell ${usageText}`);
}

function required(value: string | undefined, label: string): string {
    if (value !== undefined && value.length > 0) return value;
    throw usage(`${label} is required.`);
}

function unavailable(kind: string, id: string): Error {
    return new Error(
        `Artifact ${kind} ${id} is unavailable in the current model Context.`,
    );
}

function json(value: unknown): CliCommandResult {
    return {
        kind: "json",
        value: JSON.parse(JSON.stringify(value)) as ExtensionJsonValue,
    };
}

function usage(message: string): TypeError {
    return new TypeError(message);
}
