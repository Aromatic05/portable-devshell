import type { ExtensionJsonValue } from "@portable-devshell/extension";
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

export function createSkillCodeObject(): CodeObjectBinding {
    return {
        invoke: async (
            method: string,
            input: ExtensionJsonValue,
            context: CodeObjectInvocationContext,
        ): Promise<ExtensionJsonValue> => {
            context.signal.throwIfAborted();
            const args = asRecord(input);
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
