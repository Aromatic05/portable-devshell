import { environment, type ExecutionDriverDescriptor } from "@portable-devshell/extension/execution";
import type { ExtensionJsonValue, ExtensionPointDeclaration } from "@portable-devshell/extension";
import type { ExtensionPointDefinition, ExtensionPointSandboxBridge, ExtensionPointValidationContext } from "../../../registration/PointRegistry.js";
import { createExecutionSandboxBinding, validateExecutionBinding } from "./Sandbox.js";

export const executionEnvironmentExtensionPointDefinition: ExtensionPointDefinition = Object.freeze({
    createSandboxBinding: (descriptor: ExtensionJsonValue, context: ExtensionPointValidationContext, bridge: ExtensionPointSandboxBridge) =>
        createExecutionSandboxBinding(descriptor, context, bridge, environment.id),
    id: environment.id,
    parseDeclaration(value: ExtensionPointDeclaration) {
        const unknown = Object.keys(value).find((key) => key !== "id" && key !== "automatic");
        if (unknown !== undefined) throw new TypeError(`${environment.id} declaration has unknown field ${unknown}.`);
        if (typeof value.id !== "string" || !/^[a-z][a-z0-9-]*$/u.test(value.id))
            throw new TypeError(`${environment.id} declaration id must be a lowercase provider name.`);
        if (value.automatic !== undefined && typeof value.automatic !== "boolean")
            throw new TypeError(`${environment.id} declaration automatic must be a boolean.`);
        return Object.freeze({
            id: value.id,
            ...(value.automatic !== undefined ? { automatic: value.automatic } : {}),
        });
    },
    validateBinding(binding: unknown, context: ExtensionPointValidationContext) {
        validateExecutionBinding(binding, context, environment.id);
    },
});

export function readExecutionDriver(value: ExtensionJsonValue, context: ExtensionPointValidationContext, pointId: string): ExecutionDriverDescriptor {
    validateExecutionBinding(value, context, pointId);
    return value as ExecutionDriverDescriptor;
}
