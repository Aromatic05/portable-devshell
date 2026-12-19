import { lstat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Fs } from "@portable-devshell/shared";
import type { ExtensionJsonValue, ExtensionPointDeclaration } from "@portable-devshell/extension";
import {
    entries,
    type SkillEntryBinding,
    type SkillEntryDeclaration,
} from "@portable-devshell/extension/skill";

import type {
    ExtensionPointDefinition,
    ExtensionPointSandboxBridge,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import type { ExtensionSandboxPointCodec } from "../../../sandbox/bridge/PointCodec.js";

export const skillEntriesExtensionPointDefinition: ExtensionPointDefinition = Object.freeze({
    createSandboxBinding: createSkillEntrySandboxBinding,
    id: entries.id,
    parseDeclaration: parseSkillEntryDeclaration,
    validateBinding(binding: unknown, context: ExtensionPointValidationContext) {
        validateSkillEntryBinding(binding, context);
    },
    async validateBindingResources(binding: unknown, context: ExtensionPointValidationContext) {
        const directory = Fs.resolveContained(
            context.codeDirectory,
            (binding as SkillEntryBinding).directory,
            "Skill directory",
            "the Extension code directory",
        );
        const info = await lstat(directory).catch(() => undefined);
        if (info === undefined || !info.isDirectory() || info.isSymbolicLink()) {
            throw new TypeError(
                `Extension ${context.extensionId} ${entries.id}/${context.id} directory is not a plain directory.`,
            );
        }
        const skillDoc = await lstat(join(directory, "SKILL.md")).catch(() => undefined);
        if (skillDoc === undefined || !skillDoc.isFile() || skillDoc.isSymbolicLink()) {
            throw new TypeError(
                `Extension ${context.extensionId} ${entries.id}/${context.id} directory must contain a plain SKILL.md file.`,
            );
        }
    },
});

function parseSkillEntryDeclaration(value: ExtensionPointDeclaration): SkillEntryDeclaration {
    const record = value as ExtensionPointDeclaration &
        Record<string, ExtensionJsonValue | undefined>;
    const allowed = new Set(["directory", "id", "requiresRemoteAcl"]);
    const unknown = Object.keys(record).find((key) => !allowed.has(key));
    if (unknown !== undefined) {
        throw new TypeError(`${entries.id} declaration has unknown field ${unknown}.`);
    }
    if (
        value.id.length === 0 ||
        value.id !== value.id.trim() ||
        value.id === "." ||
        value.id === ".." ||
        /[\\/]/u.test(value.id)
    ) {
        throw new TypeError(`${entries.id} declaration id must be a single valid directory name.`);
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
    if (record.requiresRemoteAcl !== undefined && typeof record.requiresRemoteAcl !== "boolean") {
        throw new TypeError(`${entries.id} declaration requiresRemoteAcl must be a boolean.`);
    }
    return Object.freeze({
        directory: record.directory,
        id: value.id,
        ...(record.requiresRemoteAcl === undefined
            ? {}
            : { requiresRemoteAcl: record.requiresRemoteAcl }),
    });
}

export const skillEntriesSandboxCodec: ExtensionSandboxPointCodec = Object.freeze({
    describeBinding(
        binding: unknown,
        context: ExtensionPointValidationContext,
    ): ExtensionJsonValue {
        validateSkillEntryBinding(binding, context);
        return Object.freeze({
            directory: binding.directory,
            kind: "directory",
        });
    },
    id: entries.id,
    async invokeBinding(
        _binding: unknown,
        _input: ExtensionJsonValue | undefined,
        _signal: AbortSignal,
        context: ExtensionPointValidationContext,
    ): Promise<unknown> {
        throw new TypeError(
            `Extension ${context.extensionId} ${entries.id}/${context.id} does not support sandbox invocation.`,
        );
    },
});

export function createSkillEntrySandboxBinding(
    descriptor: ExtensionJsonValue,
    context: ExtensionPointValidationContext,
    _bridge: ExtensionPointSandboxBridge,
): SkillEntryBinding {
    if (typeof descriptor !== "object" || descriptor === null || Array.isArray(descriptor)) {
        throw new TypeError(
            `Extension ${context.extensionId} ${entries.id}/${context.id} sandbox descriptor is invalid.`,
        );
    }
    const record = descriptor as Record<string, ExtensionJsonValue>;
    if (
        record.kind !== "directory" ||
        Object.keys(record).some((key) => key !== "directory" && key !== "kind") ||
        typeof record.directory !== "string" ||
        record.directory.length === 0
    ) {
        throw new TypeError(
            `Extension ${context.extensionId} ${entries.id}/${context.id} sandbox descriptor is invalid.`,
        );
    }
    return Object.freeze({ directory: record.directory });
}

export function validateSkillEntryBinding(
    value: unknown,
    context: ExtensionPointValidationContext,
): asserts value is SkillEntryBinding {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new TypeError(
            `Extension ${context.extensionId} ${entries.id}/${context.id} binding must be an object.`,
        );
    }
    const record = value as Record<string, unknown>;
    if (Object.keys(record).some((key) => key !== "directory")) {
        throw new TypeError(
            `Extension ${context.extensionId} ${entries.id}/${context.id} binding has unknown fields.`,
        );
    }
    if (typeof record.directory !== "string" || record.directory.length === 0) {
        throw new TypeError(
            `Extension ${context.extensionId} ${entries.id}/${context.id} directory must be non-empty.`,
        );
    }
}
