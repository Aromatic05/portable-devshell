import { lstat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

import type {
    ExtensionJsonValue,
    ExtensionPointDeclaration,
} from "@portable-devshell/extension";
import {
    entries,
    type SkillEntryBinding,
    type SkillEntryDeclaration,
} from "@portable-devshell/extension/skill";

import type {
    ExtensionPointDefinition,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import {
    createSkillEntrySandboxBinding,
    validateSkillEntryBinding,
} from "./Sandbox.js";

export const skillEntriesExtensionPointDefinition: ExtensionPointDefinition =
    Object.freeze({
        createSandboxBinding: createSkillEntrySandboxBinding,
        id: entries.id,
        parseDeclaration: parseSkillEntryDeclaration,
        validateBinding(
            binding: unknown,
            context: ExtensionPointValidationContext,
        ) {
            validateSkillEntryBinding(binding, context);
        },
        async validateBindingResources(
            binding: unknown,
            context: ExtensionPointValidationContext,
        ) {
            const directory = resolveContainedPath(
                context.codeDirectory,
                (binding as SkillEntryBinding).directory,
                "Skill directory",
            );
            const info = await lstat(directory).catch(() => undefined);
            if (
                info === undefined ||
                !info.isDirectory() ||
                info.isSymbolicLink()
            ) {
                throw new TypeError(
                    `Extension ${context.extensionId} ${entries.id}/${context.id} directory is not a plain directory.`,
                );
            }
            const skillDoc = await lstat(join(directory, "SKILL.md")).catch(
                () => undefined,
            );
            if (
                skillDoc === undefined ||
                !skillDoc.isFile() ||
                skillDoc.isSymbolicLink()
            ) {
                throw new TypeError(
                    `Extension ${context.extensionId} ${entries.id}/${context.id} directory must contain a plain SKILL.md file.`,
                );
            }
        },
    });

function parseSkillEntryDeclaration(
    value: ExtensionPointDeclaration,
): SkillEntryDeclaration {
    const record = value as ExtensionPointDeclaration &
        Record<string, ExtensionJsonValue | undefined>;
    const allowed = new Set(["directory", "id", "requiresRemoteAcl"]);
    const unknown = Object.keys(record).find((key) => !allowed.has(key));
    if (unknown !== undefined) {
        throw new TypeError(
            `${entries.id} declaration has unknown field ${unknown}.`,
        );
    }
    if (
        value.id.length === 0 ||
        value.id !== value.id.trim() ||
        value.id === "." ||
        value.id === ".." ||
        /[\\/]/u.test(value.id)
    ) {
        throw new TypeError(
            `${entries.id} declaration id must be a single valid directory name.`,
        );
    }
    if (
        typeof record.directory !== "string" ||
        record.directory.length === 0 ||
        record.directory.trim() !== record.directory ||
        isAbsolute(record.directory) ||
        record.directory.split(/[\\/]/u).includes("..")
    ) {
        throw new TypeError(
            `${entries.id} declaration directory must be a relative path inside the Extension code directory.`,
        );
    }
    if (
        record.requiresRemoteAcl !== undefined &&
        typeof record.requiresRemoteAcl !== "boolean"
    ) {
        throw new TypeError(
            `${entries.id} declaration requiresRemoteAcl must be a boolean.`,
        );
    }
    return Object.freeze({
        directory: record.directory,
        id: value.id,
        ...(record.requiresRemoteAcl === undefined
            ? {}
            : { requiresRemoteAcl: record.requiresRemoteAcl }),
    });
}

export function resolveContainedPath(
    root: string,
    child: string,
    label: string,
): string {
    if (isAbsolute(child)) {
        throw new TypeError(
            `${label} must be relative to the Extension code directory.`,
        );
    }
    const resolved = resolve(root, child);
    const rel = relative(root, resolved);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)))
        return resolved;
    throw new TypeError(`${label} escapes the Extension code directory.`);
}
