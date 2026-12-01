import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    entries,
    type SkillEntryBinding,
} from "@portable-devshell/extension/skill";

import type {
    ExtensionPointSandboxBridge,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import type { ExtensionSandboxPointCodec } from "../../../sandbox/bridge/PointCodec.js";

export const skillEntriesSandboxCodec: ExtensionSandboxPointCodec =
    Object.freeze({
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
    if (
        typeof descriptor !== "object" ||
        descriptor === null ||
        Array.isArray(descriptor)
    ) {
        throw new TypeError(
            `Extension ${context.extensionId} ${entries.id}/${context.id} sandbox descriptor is invalid.`,
        );
    }
    const record = descriptor as Record<string, ExtensionJsonValue>;
    if (
        record.kind !== "directory" ||
        Object.keys(record).some(
            (key) => key !== "directory" && key !== "kind",
        ) ||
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
