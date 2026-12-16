import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    CliCommandInputOptions,
    CliCommandIo,
} from "@portable-devshell/extension/cli";
import {
    objects,
    type CodeObjectAudience,
    type CodeObjectBinding,
    type CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";

import type {
    ExtensionPointSandboxBridge,
    ExtensionPointSandboxInterfacePort,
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
        const invocation = readInvocationContext(value.context, signal, context);
        if (op === "invoke") {
            return await binding.invoke(
                readString(value.method, "method"),
                value.input === undefined ? {} : value.input,
                invocation,
            );
        }
        if (op === "openHandle") {
            if (typeof binding.openHandle !== "function") {
                throw new TypeError(
                    `Code object ${context.id} does not support openHandle.`,
                );
            }
            return await binding.openHandle(value.target === undefined ? {} : value.target, invocation);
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
                value.input === undefined ? {} : value.input,
                invocation,
            );
        }
        throw new TypeError(`Unknown code.objects sandbox operation: ${op}`);
    },
});

export function createCodeObjectSandboxBindingForPoint(pointId: string) {
    return function createSandboxBinding(
        descriptor: ExtensionJsonValue,
        context: ExtensionPointValidationContext,
        bridge: ExtensionPointSandboxBridge,
    ): CodeObjectBinding {
        const desc = readRecord(
            descriptor,
            `Extension ${context.extensionId} ${pointId}/${context.id} sandbox descriptor`,
        );
        if (desc.kind !== "codeObject" || typeof desc.supportsHandles !== "boolean") {
            throw new TypeError(
                `Extension ${context.extensionId} ${pointId}/${context.id} sandbox descriptor is invalid.`,
            );
        }
        const base: CodeObjectBinding = {
            invoke: async (
                method: string,
                input: ExtensionJsonValue,
                invocation: CodeObjectInvocationContext,
            ) =>
                (await bridge.invokeBinding(
                    pointId,
                    context.id,
                    {
                        context: serializeContext(invocation),
                        input,
                        method,
                        op: "invoke",
                    },
                    {
                        ...interfacePortOption(invocation),
                        scope: codeInvocationScope(invocation),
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
                              pointId,
                              context.id,
                              {
                                  context: serializeContext(invocation),
                                  op: "openHandle",
                                  target,
                              },
                              {
                                  ...interfacePortOption(invocation),
                                  scope: codeInvocationScope(invocation),
                                  signal: invocation.signal,
                                  acceptLateResult: true,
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
                              pointId,
                              context.id,
                              {
                                  context: serializeContext(invocation),
                                  handleId,
                                  input,
                                  method,
                                  op: "invokeHandle",
                              },
                              {
                                  ...interfacePortOption(invocation),
                                  scope: codeInvocationScope(invocation),
                                  signal: invocation.signal,
                                  timeoutLabel: `Code object ${context.id}.${method}`,
                              },
                          )) as ExtensionJsonValue | undefined,
                      closeHandle: async (handleId: string) => {
                          await bridge.invokeBinding(
                              pointId,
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
    };
}

export const createCodeObjectSandboxBinding =
    createCodeObjectSandboxBindingForPoint(objects.id);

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

function codeInvocationScope(invocation: CodeObjectInvocationContext) {
    return {
        ...(invocation.allowedExtensions === undefined
            ? {}
            : { allowedExtensions: [...invocation.allowedExtensions] }),
        ...(invocation.ctxId === undefined ? {} : { ctxId: invocation.ctxId }),
        ...(invocation.entryInstance !== undefined ||
        invocation.instance !== undefined
            ? {
                  entryInstance:
                      invocation.entryInstance ?? invocation.instance,
              }
            : {}),
        ...(invocation.instance === undefined
            ? {}
            : { instance: invocation.instance }),
        ...(invocation.instanceId === undefined
            ? {}
            : { instanceId: invocation.instanceId }),
        localOwner: invocation.localOwner,
        requestId: invocation.requestId,
        ...(invocation.workspace === undefined
            ? {}
            : { workspace: invocation.workspace }),
    };
}

function serializeContext(
    invocation: CodeObjectInvocationContext,
): Record<string, ExtensionJsonValue> {
    return {
        ...(invocation.allowedExtensions === undefined
            ? {}
            : { allowedExtensions: [...invocation.allowedExtensions] }),
        audience: invocation.audience,
        ...(invocation.autoRemote === true ? { autoRemote: true } : {}),
        ...(invocation.ctxId === undefined ? {} : { ctxId: invocation.ctxId }),
        ...(invocation.entryInstance === undefined
            ? {}
            : { entryInstance: invocation.entryInstance }),
        ...(invocation.io === undefined ? {} : { hasIo: true }),
        ...(invocation.resolveInstanceTarget === undefined
            ? {}
            : { hasResolveInstanceTarget: true }),
        ...(invocation.secretStore === undefined
            ? {}
            : { hasSecretStore: true }),
        ...(invocation.instance === undefined
            ? {}
            : { instance: invocation.instance }),
        ...(invocation.instanceId === undefined
            ? {}
            : { instanceId: invocation.instanceId }),
        localOwner: invocation.localOwner,
        parentCallId: invocation.parentCallId,
        ...(invocation.remoteAccess === undefined
            ? {}
            : { remoteAccess: invocation.remoteAccess }),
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
    sandboxContext: ExtensionPointSandboxInvocationContext,
): CodeObjectInvocationContext {
    const record = readRecord(value, "Code object invocation context");
    const audience = record.audience;
    if (audience !== "native" && audience !== "model") {
        throw new TypeError("Code object invocation audience must be native or model.");
    }
    if (typeof record.localOwner !== "boolean") {
        throw new TypeError("Code object invocation localOwner must be a boolean.");
    }
    const allowedExtensions =
        Array.isArray(record.allowedExtensions) &&
        record.allowedExtensions.every((entry) => typeof entry === "string")
            ? (record.allowedExtensions as string[])
            : undefined;
    const resolveInstanceTarget =
        record.hasResolveInstanceTarget === true
            ? async (target: string, options?: { autoAttach?: boolean }) => {
                  const result = await sandboxContext.requestInterface(
                      "code.context.resolveInstanceTarget",
                      {
                          ...(options?.autoAttach === true
                              ? { autoAttach: true }
                              : {}),
                          target,
                      },
                  );
                  if (result === undefined) return undefined;
                  const resolved = readRecord(
                      result,
                      "code.context.resolveInstanceTarget result",
                  );
                  const instance = readString(resolved.instance, "instance");
                  const workspace =
                      resolved.workspace === undefined
                          ? undefined
                          : readString(resolved.workspace, "workspace");
                  return {
                      instance,
                      ...(workspace === undefined ? {} : { workspace }),
                  };
              }
            : undefined;
    return Object.freeze({
        ...(allowedExtensions === undefined ? {} : { allowedExtensions }),
        audience: audience as CodeObjectAudience,
        ...(record.autoRemote === true ? { autoRemote: true } : {}),
        ...(typeof record.ctxId === "string" ? { ctxId: record.ctxId } : {}),
        ...(typeof record.entryInstance === "string"
            ? { entryInstance: record.entryInstance }
            : {}),
        ...(typeof record.instance === "string" ? { instance: record.instance } : {}),
        ...(typeof record.instanceId === "string"
            ? { instanceId: record.instanceId }
            : {}),
        ...(record.hasIo === true
            ? { io: createCodeSandboxIo(sandboxContext) }
            : {}),
        localOwner: record.localOwner,
        parentCallId: readString(record.parentCallId, "parentCallId"),
        ...(typeof record.remoteAccess === "boolean"
            ? { remoteAccess: record.remoteAccess }
            : {}),
        requestId: readString(record.requestId, "requestId"),
        ...(resolveInstanceTarget === undefined ? {} : { resolveInstanceTarget }),
        ...(record.hasSecretStore === true && sandboxContext.extensionId === "secret"
            ? {
                  secretStore: async (request: ExtensionJsonValue) =>
                      (await sandboxContext.requestInterface(
                          "secret.store",
                          request,
                      )) ?? null,
              }
            : {}),
        signal,
        ...(typeof record.workingDirectory === "string"
            ? { workingDirectory: record.workingDirectory }
            : {}),
        ...(typeof record.workspace === "string" ? { workspace: record.workspace } : {}),
    });
}

function interfacePortOption(invocation: CodeObjectInvocationContext) {
    return invocation.io === undefined &&
        invocation.resolveInstanceTarget === undefined &&
        invocation.secretStore === undefined
        ? {}
        : {
              interfacePort: createCodeObjectInterfacePort(
                  invocation.resolveInstanceTarget,
                  invocation.secretStore,
                  invocation.io,
              ),
          };
}

function createCodeSandboxIo(
    context: ExtensionPointSandboxInvocationContext,
): CliCommandIo {
    return Object.freeze({
        readInput: async () => {
            const value = await context.requestInterface("cli.readInput");
            if (value === undefined) return undefined;
            const result = readRecord(value, "cli.readInput result");
            if (typeof result.data !== "string") {
                throw new TypeError("cli.readInput data must be a string.");
            }
            const buf = Buffer.from(result.data, "base64");
            return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        },
        requestInput: async (options: CliCommandInputOptions = {}) => {
            await context.requestInterface("cli.requestInput", {
                raw: options.raw === true,
            });
        },
        writeStderr: async (chunk: string) => {
            await context.requestInterface("cli.writeStderr", { chunk });
        },
        writeStdout: async (chunk: string) => {
            await context.requestInterface("cli.writeStdout", { chunk });
        },
    });
}

function createCodeObjectInterfacePort(
    resolveInstanceTarget?: CodeObjectInvocationContext["resolveInstanceTarget"],
    secretStore?: CodeObjectInvocationContext["secretStore"],
    io?: CliCommandIo,
): ExtensionPointSandboxInterfacePort {
    return Object.freeze({
        async request(operation: string, input?: ExtensionJsonValue) {
            if (operation === "secret.store") {
                if (secretStore === undefined) {
                    throw new TypeError("secret.store interface is unavailable.");
                }
                return await secretStore(input ?? {});
            }
            if (
                operation === "cli.readInput" ||
                operation === "cli.requestInput" ||
                operation === "cli.writeStderr" ||
                operation === "cli.writeStdout"
            ) {
                if (io === undefined) {
                    throw new TypeError(
                        `CLI I/O interface is unavailable for operation: ${operation}.`,
                    );
                }
                switch (operation) {
                    case "cli.readInput": {
                        const chunk = await io.readInput();
                        return chunk === undefined
                            ? undefined
                            : {
                                  data: Buffer.from(
                                      chunk.buffer,
                                      chunk.byteOffset,
                                      chunk.byteLength,
                                  ).toString("base64"),
                              };
                    }
                    case "cli.requestInput": {
                        const value = readRecord(
                            input ?? {},
                            "cli.requestInput",
                        );
                        const raw =
                            value.raw === undefined
                                ? false
                                : readBoolean(value.raw, "raw");
                        await io.requestInput({ raw });
                        return undefined;
                    }
                    case "cli.writeStderr": {
                        const value = readRecord(input, "cli.writeStderr");
                        if (typeof value.chunk !== "string") {
                            throw new TypeError("chunk must be a string.");
                        }
                        await io.writeStderr(value.chunk);
                        return undefined;
                    }
                    case "cli.writeStdout": {
                        const value = readRecord(input, "cli.writeStdout");
                        if (typeof value.chunk !== "string") {
                            throw new TypeError("chunk must be a string.");
                        }
                        await io.writeStdout(value.chunk);
                        return undefined;
                    }
                }
            }
            if (operation !== "code.context.resolveInstanceTarget") {
                throw new TypeError(
                    `Unsupported code object sandbox interface operation: ${operation}.`,
                );
            }
            if (resolveInstanceTarget === undefined) {
                throw new TypeError("code.context.resolveInstanceTarget is unavailable.");
            }
            const value = readRecord(input, "code.context.resolveInstanceTarget");
            const target = readString(value.target, "target");
            const autoAttach = value.autoAttach === true;
            const resolved = await resolveInstanceTarget(target, { autoAttach });
            if (resolved === undefined) return undefined;
            return {
                instance: resolved.instance,
                ...(resolved.workspace === undefined
                    ? {}
                    : { workspace: resolved.workspace }),
            };
        },
    });
}

function readBoolean(
    value: ExtensionJsonValue | undefined,
    field: string,
): boolean {
    if (typeof value === "boolean") return value;
    throw new TypeError(`${field} must be boolean.`);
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
