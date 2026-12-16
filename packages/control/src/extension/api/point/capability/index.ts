import type { ExtensionPointDeclaration } from "@portable-devshell/extension";
import {
    objects as capabilityObjects,
    validateCanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";

import type {
    ExtensionPointDefinition,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import type { ExtensionSandboxPointCodec } from "../../../sandbox/bridge/PointCodec.js";
import {
    codeObjectsSandboxCodec,
    createCodeObjectSandboxBindingForPoint,
    validateCodeObjectBinding,
} from "../code/Sandbox.js";

/**
 * Extension point for unified declarative capability objects (`defineCapabilityObject`).
 * Reuses the canonical descriptor IR validator and the code-object sandbox codec so
 * a single declaration drives Object Core, Code Mode, CLI, and MCP without duplication.
 */
export const capabilityObjectsExtensionPointDefinition: ExtensionPointDefinition =
    Object.freeze({
        createSandboxBinding: createCodeObjectSandboxBindingForPoint(
            capabilityObjects.id,
        ),
        id: capabilityObjects.id,
        parseDeclaration(value: ExtensionPointDeclaration) {
            return validateCanonicalCapabilityObjectDescriptor(value);
        },
        validateBinding(
            binding: unknown,
            context: ExtensionPointValidationContext,
        ) {
            validateCodeObjectBinding(binding, context);
        },
    });

export const capabilityObjectsSandboxCodec: ExtensionSandboxPointCodec =
    Object.freeze({
        ...codeObjectsSandboxCodec,
        id: capabilityObjects.id,
    });
