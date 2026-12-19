import { Input } from "@portable-devshell/shared";
import {
    environment,
    sandbox,
    type ExecutionDriverDescriptor,
} from "@portable-devshell/extension/execution";
import type { ExtensionJsonValue, ExtensionPointDeclaration } from "@portable-devshell/extension";
import type {
    ExtensionPointDefinition,
    ExtensionPointSandboxBridge,
    ExtensionPointSandboxInvocationContext,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import type { ExtensionSandboxPointCodec } from "../../../sandbox/bridge/PointCodec.js";

export const executionEnvironmentExtensionPointDefinition = createExecutionDefinition(
    environment.id,
);
export const executionSandboxExtensionPointDefinition = createExecutionDefinition(sandbox.id);

function createExecutionDefinition(pointId: string): ExtensionPointDefinition {
    return Object.freeze({
        createSandboxBinding: (
            descriptor: ExtensionJsonValue,
            context: ExtensionPointValidationContext,
            bridge: ExtensionPointSandboxBridge,
        ) => createExecutionSandboxBinding(descriptor, context, bridge, pointId),
        id: pointId,
        parseDeclaration(value: ExtensionPointDeclaration) {
            const unknown = Object.keys(value).find(
                (key) => key !== "id" && !(pointId === environment.id && key === "automatic"),
            );
            if (unknown !== undefined)
                throw new TypeError(`${pointId} declaration has unknown field ${unknown}.`);
            if (typeof value.id !== "string" || !/^[a-z][a-z0-9-]*$/u.test(value.id))
                throw new TypeError(`${pointId} declaration id must be a lowercase provider name.`);
            if (
                pointId === environment.id &&
                value.automatic !== undefined &&
                typeof value.automatic !== "boolean"
            )
                throw new TypeError(`${pointId} declaration automatic must be a boolean.`);
            return Object.freeze({
                id: value.id,
                ...(pointId === environment.id && value.automatic !== undefined
                    ? { automatic: value.automatic }
                    : {}),
            });
        },
        validateBinding(binding: unknown, context: ExtensionPointValidationContext) {
            validateExecutionBinding(binding, context, pointId);
        },
    });
}

export function validateExecutionBinding(
    binding: unknown,
    context: ExtensionPointValidationContext,
    pointId: string,
): asserts binding is ExecutionDriverDescriptor {
    if (
        !Input.isRecord(binding) ||
        Object.keys(binding).some(
            (key) => !["name", "version", "executable", "args", "options"].includes(key),
        ) ||
        binding.name !== context.id ||
        binding.version !== 1
    ) {
        throw new TypeError(
            `Extension ${context.extensionId} ${pointId}/${context.id} must provide a version 1 Worker driver descriptor whose name matches its registration id.`,
        );
    }
    if (
        binding.executable !== undefined &&
        (typeof binding.executable !== "string" ||
            binding.executable.length === 0 ||
            binding.executable.trim() !== binding.executable)
    )
        throw new TypeError(
            `${pointId}/${context.id} executable must be a non-empty trimmed string.`,
        );
    if (
        binding.args !== undefined &&
        (!Array.isArray(binding.args) || binding.args.some((arg) => typeof arg !== "string"))
    )
        throw new TypeError(`${pointId}/${context.id} args must be an array of strings.`);
    if (binding.options !== undefined && !Input.isJsonValue(binding.options))
        throw new TypeError(`${pointId}/${context.id} options must be JSON serializable.`);
}

export const executionEnvironmentSandboxCodec = createCodec("execution.environment");
export const executionSandboxSandboxCodec = createCodec("execution.sandbox");
function createCodec(id: string): ExtensionSandboxPointCodec {
    return Object.freeze({
        id,
        describeBinding(
            binding: unknown,
            context: ExtensionPointValidationContext,
        ): ExtensionJsonValue {
            validateExecutionBinding(binding, context, id);
            return structuredClone(binding) as ExtensionJsonValue;
        },
        invokeBinding(
            binding: unknown,
            input: ExtensionJsonValue | undefined,
            _signal: AbortSignal,
            context: ExtensionPointSandboxInvocationContext,
        ): unknown {
            validateExecutionBinding(binding, context, id);
            if (input !== undefined)
                throw new TypeError(`${id} driver descriptors do not accept invocation input.`);
            return structuredClone(binding);
        },
    });
}

export function createExecutionSandboxBinding(
    descriptor: ExtensionJsonValue,
    context: ExtensionPointValidationContext,
    _bridge: ExtensionPointSandboxBridge,
    pointId: string,
): ExecutionDriverDescriptor {
    validateExecutionBinding(descriptor, context, pointId);
    return Object.freeze(structuredClone(descriptor)) as ExecutionDriverDescriptor;
}
