import type {
    ExtensionContext,
    ExtensionJsonValue,
} from "@portable-devshell/extension";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";

import {
    listSkills,
    loadSkill,
    readSkillFile,
    searchSkills,
    type SkillCatalogOptions,
} from "./SkillCatalog.js";
import {
    modelListSkills,
    modelLoadSkill,
    modelReadSkillFile,
    modelSearchSkills,
    type ModelSkillSessionTarget,
} from "./SkillModelCommand.js";

export function createSkillCodeObject(
    extension?: ExtensionContext,
): CodeObjectBinding {
    return {
        invoke: async (
            method: string,
            input: ExtensionJsonValue,
            context: CodeObjectInvocationContext,
        ): Promise<ExtensionJsonValue> => {
            context.signal.throwIfAborted();
            const args = asRecord(input);

            if (context.audience === "model") {
                if (optionalString(args, "workspace") !== undefined) {
                    throw new TypeError(
                        'Model devshell.skill does not accept a custom "workspace" argument.',
                    );
                }
                if (
                    extension === undefined ||
                    context.instance === undefined ||
                    context.workspace === undefined
                ) {
                    throw new Error(
                        "Model devshell.skill requires a bound instance and workspace.",
                    );
                }
                const target: ModelSkillSessionTarget = {
                    ...(context.allowedExtensions === undefined
                        ? {}
                        : { allowedExtensions: context.allowedExtensions }),
                    instance: context.instance,
                    ...(context.remoteAccess === undefined
                        ? {}
                        : { remoteAccess: context.remoteAccess }),
                    signal: context.signal,
                    workspace: context.workspace,
                };
                switch (method) {
                    case "list":
                        return (await modelListSkills(
                            extension,
                            target,
                        )) as unknown as ExtensionJsonValue;
                    case "search":
                        return (await modelSearchSkills(
                            extension,
                            target,
                            requireString(args, "query"),
                        )) as unknown as ExtensionJsonValue;
                    case "load":
                        return await modelLoadSkill(
                            extension,
                            target,
                            requireString(args, "name"),
                        );
                    case "read":
                        return await modelReadSkillFile(
                            extension,
                            target,
                            requireString(args, "name"),
                            requireString(args, "path"),
                        );
                    default:
                        throw new TypeError(`Unknown skill method: ${method}`);
                }
            }

            const workspace =
                optionalString(args, "workspace") ??
                context.workspace ??
                context.workingDirectory;
            const catalogOptions: SkillCatalogOptions = {
                ...(workspace === undefined ? {} : { workspace }),
            };
            switch (method) {
                case "list":
                    return (await listSkills(
                        catalogOptions,
                    )) as unknown as ExtensionJsonValue;
                case "search":
                    return (await searchSkills(
                        requireString(args, "query"),
                        catalogOptions,
                    )) as unknown as ExtensionJsonValue;
                case "load":
                    return (await loadSkill(
                        requireString(args, "name"),
                        catalogOptions,
                    )) as unknown as ExtensionJsonValue;
                case "read":
                    return (await readSkillFile(
                        requireString(args, "name"),
                        requireString(args, "path"),
                        catalogOptions,
                    )) as unknown as ExtensionJsonValue;
                default:
                    throw new TypeError(`Unknown skill method: ${method}`);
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
    const value = optionalString(record, key);
    if (value !== undefined) return value;
    throw new TypeError(`Missing required string field "${key}".`);
}
