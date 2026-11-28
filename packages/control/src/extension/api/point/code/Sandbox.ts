import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    objects,
    type CodeObjectAudience,
    type CodeObjectBinding,
    type CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";

import type {
    ExtensionPointSandboxBridge,
    ExtensionPointSandboxInvocationContext,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import type { ExtensionSandboxPointCodec } from "../../../sandbox/bridge/PointCodec.js";

export const codeObjectsSandboxCodec: ExtensionSandboxPointCodec = Object.freeze({
    describeBinding(
        binding: unknown,
        context: ExtensionPointValidationContext,
    ): ExtensionJsonValue {
        validateCodeObjectBinding(binding, context);
        const supportsHandles =
            typeof binding.openHandle === "function" &&
            typeof binding.invokeHandle === "function";
        return Object.freeze({ kind: "codeObject", supportsHandles });
    },
    id: objects.id,
    async invokeBinding(
        binding: unknown,
        input: ExtensionJsonValue | undefined,
        signal: AbortSignal,
        context: ExtensionPointSandboxInvocationContext,
    ): Promise<unknown> {
        validateCodeObjectBinding(binding, context);
        const value = readRecord(input, "Code object invocation");
        const op = readString(value.op, "op");
        if (op === "closeHandle") {
            const handleId = readString(value.handleId, "handleId");
            await binding.closeHandle?.(handleId);
            return null;
        }
        const invocation = readInvocationContext(value.context, signal);
        if (op === "invoke") {
            return await binding.invoke(
                readString(value.method, "method"),
                value.input ?? {},
                invocation,
            );
        }
        if (op === "openHandle") {
            if (typeof binding.openHandle !== "function") {
                throw new TypeError(
                    `Code object ${context.id} does not support openHandle.`,
                );
            }
            return await binding.openHandle(value.target ?? {}, invocation);
        }
        if (op === "invokeHandle") {
            if (typeof binding.invokeHandle !== "function") {
                throw new TypeError(
                    `Code object ${context.id} does not support invokeHandle.`,
                );
            }
            return await binding.invokeHandle(
                readString(value.handleId, "handleId"),
                readString(value.method, "method"),
                value.input ?? {},
                invocation,
            );
        }
        throw new TypeError(`Unknown code.objects sandbox operation: ${op}`);
    },
});

export function createCodeObjectSandboxBinding(
    descriptor: ExtensionJsonValue,
    context: ExtensionPointValidationContext,
    bridge: ExtensionPointSandboxBridge,
): CodeObjectBinding {
    const desc = readRecord(
        descriptor,
        `Extension ${context.extensionId} ${objects.id}/${context.id} sandbox descriptor`,
    );
    if (desc.kind !== "codeObject" || typeof desc.supportsHandles !== "boolean") {
        throw new TypeError(
            `Extension ${context.extensionId} ${objects.id}/${context.id} sandbox descriptor is invalid.`,
        );
    }
    const base: CodeObjectBinding = {
        invoke: async (
            method: string,
            input: ExtensionJsonValue,
            invocation: CodeObjectInvocationContext,
        ) =>
            (await bridge.invokeBinding(
                objects.id,
                context.id,
                {
                    context: serializeContext(invocation),
                    input,
                    method,
                    op: "invoke",
                },
                {
                    signal: invocation.signal,
                    timeoutLabel: `Code object ${context.id}.${method}`,
                },
            )) as ExtensionJsonValue | undefined,
        ...(desc.supportsHandles
            ? {
                  openHandle: async (
                      target: ExtensionJsonValue,
                      invocation: CodeObjectInvocationContext,
                  ) =>
                      (await bridge.invokeBinding(
                          objects.id,
                          context.id,
                          {
                              context: serializeContext(invocation),
                              op: "openHandle",
                              target,
                          },
                          {
                              signal: invocation.signal,
                              timeoutLabel: `Code object ${context.id}.openHandle`,
                          },
                      )) as string,
                  invokeHandle: async (
                      handleId: string,
                      method: string,
                      input: ExtensionJsonValue,
                      invocation: CodeObjectInvocationContext,
                  ) =>
                      (await bridge.invokeBinding(
                          objects.id,
                          context.id,
                          {
                              context: serializeContext(invocation),
                              handleId,
                              input,
                              method,
                              op: "invokeHandle",
                          },
                          {
                              signal: invocation.signal,
                              timeoutLabel: `Code object ${context.id}.${method}`,
                          },
                      )) as ExtensionJsonValue | undefined,
                  closeHandle: async (handleId: string) => {
                      await bridge.invokeBinding(
                          objects.id,
                          context.id,
                          {
                              handleId,
                              op: "closeHandle",
                          },
                          {
                              timeoutLabel: `Code object ${context.id}.closeHandle`,
                          },
                      );
                  },
              }
            : {}),
    };
    return Object.freeze(base);
}

export function validateCodeObjectBinding(
    binding: unknown,
    context: ExtensionPointValidationContext,
): asserts binding is CodeObjectBinding {
    if (typeof binding !== "object" || binding === null) {
        throw new TypeError(
            `Extension ${context.extensionId} ${objects.id}/${context.id} binding must be an object.`,
        );
    }
    const record = binding as Partial<CodeObjectBinding>;
    if (typeof record.invoke !== "function") {
        throw new TypeError(
            `Extension ${context.extensionId} ${objects.id}/${context.id} binding must implement invoke().`,
        );
    }
    for (const optional of ["openHandle", "invokeHandle", "closeHandle"] as const) {
        if (record[optional] !== undefined && typeof record[optional] !== "function") {
            throw new TypeError(
                `Extension ${context.extensionId} ${objects.id}/${context.id} binding.${optional} must be a function.`,
            );
        }
    }
}

function serializeContext(
    invocation: CodeObjectInvocationContext,
): Record<string, ExtensionJsonValue> {
    return {
        audience: invocation.audience,
        ...(invocation.ctxId === undefined ? {} : { ctxId: invocation.ctxId }),
        ...(invocation.instance === undefined
            ? {}
            : { instance: invocation.instance }),
        localOwner: invocation.localOwner,
        parentCallId: invocation.parentCallId,
        requestId: invocation.requestId,
        ...(invocation.workingDirectory === undefined
            ? {}
            : { workingDirectory: invocation.workingDirectory }),
        ...(invocation.workspace === undefined
            ? {}
            : { workspace: invocation.workspace }),
    };
}

function readInvocationContext(
    value: ExtensionJsonValue | undefined,
    signal: AbortSignal,
): CodeObjectInvocationContext {
    const record = readRecord(value, "Code object invocation context");
    const audience = record.audience;
    if (audience !== "native" && audience !== "model") {
        throw new TypeError("Code object invocation audience must be native or model.");
    }
    if (typeof record.localOwner !== "boolean") {
        throw new TypeError("Code object invocation localOwner must be a boolean.");
    }
    return Object.freeze({
        audience: audience as CodeObjectAudience,
        ...(typeof record.ctxId === "string" ? { ctxId: record.ctxId } : {}),
        ...(typeof record.instance === "string" ? { instance: record.instance } : {}),
        localOwner: record.localOwner,
        parentCallId: readString(record.parentCallId, "parentCallId"),
        requestId: readString(record.requestId, "requestId"),
        signal,
        ...(typeof record.workingDirectory === "string"
            ? { workingDirectory: record.workingDirectory }
            : {}),
        ...(typeof record.workspace === "string" ? { workspace: record.workspace } : {}),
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
