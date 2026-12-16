import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    provides,
    type ExtensionServiceBinding,
    type ExtensionServiceInvocationContext,
} from "@portable-devshell/extension/service";

import type {
    ExtensionPointSandboxBridge,
    ExtensionPointSandboxInvocationContext,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import type { ExtensionSandboxPointCodec } from "../../../sandbox/bridge/PointCodec.js";

export const servicesProvidesSandboxCodec: ExtensionSandboxPointCodec =
    Object.freeze({
        describeBinding(
            binding: unknown,
            context: ExtensionPointValidationContext,
        ): ExtensionJsonValue {
            validateServiceBinding(binding, context);
            return Object.freeze({ kind: "service" });
        },
        id: provides.id,
        async invokeBinding(
            binding: unknown,
            input: ExtensionJsonValue | undefined,
            signal: AbortSignal,
            context: ExtensionPointSandboxInvocationContext,
        ): Promise<unknown> {
            validateServiceBinding(binding, context);
            const value = readRecord(input, "Service invocation");
            const operation = readString(value.operation, "operation");
            const invocation = readInvocationContext(value.context, signal);
            return await binding.invoke(
                operation,
                value.input ?? {},
                invocation,
            );
        },
    });

export function createServiceSandboxBinding(
    descriptor: ExtensionJsonValue,
    context: ExtensionPointValidationContext,
    bridge: ExtensionPointSandboxBridge,
): ExtensionServiceBinding {
    const desc = readRecord(
        descriptor,
        `Extension ${context.extensionId} ${provides.id}/${context.id} sandbox descriptor`,
    );
    if (desc.kind !== "service") {
        throw new TypeError(
            `Extension ${context.extensionId} ${provides.id}/${context.id} sandbox descriptor is invalid.`,
        );
    }
    return Object.freeze({
        invoke: async (
            operation: string,
            input: ExtensionJsonValue,
            invocation: ExtensionServiceInvocationContext,
        ) =>
            (await bridge.invokeBinding(
                provides.id,
                context.id,
                {
                    context: serializeContext(invocation),
                    input,
                    operation,
                },
                {
                    scope: {
                        ...(invocation.allowedExtensions === undefined
                            ? {}
                            : {
                                  allowedExtensions: [
                                      ...invocation.allowedExtensions,
                                  ],
                              }),
                        ...(invocation.ctxId === undefined
                            ? {}
                            : { ctxId: invocation.ctxId }),
                        ...(invocation.entryInstance !== undefined ||
                        invocation.instance !== undefined
                            ? {
                                  entryInstance:
                                      invocation.entryInstance ??
                                      invocation.instance,
                              }
                            : {}),
                        ...(invocation.instance === undefined
                            ? {}
                            : { instance: invocation.instance }),
                        localOwner: invocation.localOwner === true,
                        ...(invocation.requestId === undefined
                            ? {}
                            : { requestId: invocation.requestId }),
                        ...(invocation.workspace === undefined
                            ? {}
                            : { workspace: invocation.workspace }),
                    },
                    signal: invocation.signal,
                    timeoutLabel: `Service ${context.id}.${operation}`,
                },
            )) as ExtensionJsonValue | undefined,
    });
}

export function validateServiceBinding(
    binding: unknown,
    context: ExtensionPointValidationContext,
): asserts binding is ExtensionServiceBinding {
    if (typeof binding !== "object" || binding === null) {
        throw new TypeError(
            `Extension ${context.extensionId} ${provides.id}/${context.id} binding must be an object.`,
        );
    }
    const record = binding as Partial<ExtensionServiceBinding>;
    if (typeof record.invoke !== "function") {
        throw new TypeError(
            `Extension ${context.extensionId} ${provides.id}/${context.id} binding must implement invoke().`,
        );
    }
}

function serializeContext(
    invocation: ExtensionServiceInvocationContext,
): Record<string, ExtensionJsonValue> {
    return {
        ...(invocation.allowedExtensions === undefined
            ? {}
            : { allowedExtensions: [...invocation.allowedExtensions] }),
        callerExtensionId: invocation.callerExtensionId,
        ...(invocation.ctxId === undefined ? {} : { ctxId: invocation.ctxId }),
        ...(invocation.instance === undefined
            ? {}
            : { instance: invocation.instance }),
        ...(invocation.localOwner === undefined
            ? {}
            : { localOwner: invocation.localOwner }),
        ...(invocation.requestId === undefined
            ? {}
            : { requestId: invocation.requestId }),
        ...(invocation.workspace === undefined
            ? {}
            : { workspace: invocation.workspace }),
    };
}

function readInvocationContext(
    value: ExtensionJsonValue | undefined,
    signal: AbortSignal,
): ExtensionServiceInvocationContext {
    const record = readRecord(value, "Service invocation context");
    const allowedExtensions =
        Array.isArray(record.allowedExtensions) &&
        record.allowedExtensions.every((entry) => typeof entry === "string")
            ? (record.allowedExtensions as string[])
            : undefined;
    return Object.freeze({
        ...(allowedExtensions === undefined ? {} : { allowedExtensions }),
        callerExtensionId: readString(
            record.callerExtensionId,
            "callerExtensionId",
        ),
        ...(typeof record.ctxId === "string" ? { ctxId: record.ctxId } : {}),
        ...(typeof record.instance === "string"
            ? { instance: record.instance }
            : {}),
        ...(typeof record.localOwner === "boolean"
            ? { localOwner: record.localOwner }
            : {}),
        ...(typeof record.requestId === "string"
            ? { requestId: record.requestId }
            : {}),
        signal,
        ...(typeof record.workspace === "string"
            ? { workspace: record.workspace }
            : {}),
    });
}

function readRecord(
    value: ExtensionJsonValue | undefined,
    label: string,
): Record<string, ExtensionJsonValue> {
    if (typeof value === "object" && value !== null && !Array.isArray(value))
        return value as Record<string, ExtensionJsonValue>;
    throw new TypeError(`${label} must be an object.`);
}

function readString(
    value: ExtensionJsonValue | undefined,
    field: string,
): string {
    if (typeof value === "string" && value.length > 0) return value;
    throw new TypeError(`${field} must be a non-empty string.`);
}
