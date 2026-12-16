import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    modelCommands,
    nativeCommands,
    type CliCommandInputOptions,
    type CliCommandIo,
    type CliCommandResult,
    type CliModelCommandContext,
    type CliModelCommandBinding,
    type CliModelCommandInvocationContext,
    type CliNativeCommandBinding,
    type CliNativeCommandInvocationContext,
} from "@portable-devshell/extension/cli";

import type {
    ExtensionPointSandboxBridge,
    ExtensionPointSandboxInterfacePort,
    ExtensionPointSandboxInvocationContext,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import type { ExtensionSandboxPointCodec } from "../../../sandbox/bridge/PointCodec.js";

export const cliNativeCommandsSandboxCodec: ExtensionSandboxPointCodec =
    Object.freeze({
        describeBinding(
            binding: unknown,
            context: ExtensionPointValidationContext,
        ): ExtensionJsonValue {
            validateCliCommandBinding(binding, context, nativeCommands.id);
            return Object.freeze({ kind: "command" });
        },
        id: nativeCommands.id,
        async invokeBinding(
            binding: unknown,
            input: ExtensionJsonValue | undefined,
            signal: AbortSignal,
            context: ExtensionPointSandboxInvocationContext,
        ): Promise<unknown> {
            validateCliCommandBinding(binding, context, nativeCommands.id);
            const value = readRecord(
                input,
                `Extension ${context.extensionId} ${nativeCommands.id}/${context.id} invocation`,
            );
            const argv = readStringArray(value.argv, "argv");
            const invocation = readRecord(
                value.context,
                "native CLI invocation context",
            );
            return await (binding as CliNativeCommandBinding)(
                argv,
                Object.freeze({
                    ...(invocation.availableInstances === undefined
                        ? {}
                        : {
                              availableInstances: Object.freeze(
                                  readStringArray(
                                      invocation.availableInstances,
                                      "availableInstances",
                                  ),
                              ),
                          }),
                    ...(invocation.defaultInstance === undefined
                        ? {}
                        : {
                              defaultInstance: readString(
                                  invocation.defaultInstance,
                                  "defaultInstance",
                              ),
                          }),
                    ...(invocation.invalidDefaultInstance === undefined
                        ? {}
                        : {
                              invalidDefaultInstance: readString(
                                  invocation.invalidDefaultInstance,
                                  "invalidDefaultInstance",
                              ),
                          }),
                    ...(invocation.io === true
                        ? { io: createCliSandboxIo(context) }
                        : {}),
                    localOwner: readBoolean(
                        invocation.localOwner,
                        "localOwner",
                    ),
                    requestId: readString(invocation.requestId, "requestId"),
                    ...(invocation.hasSecretStore === true && context.extensionId === "secret"
                        ? {
                              secretStore: async (request: ExtensionJsonValue) =>
                                  (await context.requestInterface(
                                      "secret.store",
                                      request,
                                  )) ?? null,
                          }
                        : {}),
                    signal,
                    ...(invocation.workingDirectory === undefined
                        ? {}
                        : {
                              workingDirectory: readString(
                                  invocation.workingDirectory,
                                  "workingDirectory",
                              ),
                          }),
                }),
            );
        },
    });

export const cliModelCommandsSandboxCodec: ExtensionSandboxPointCodec =
    Object.freeze({
        describeBinding(
            binding: unknown,
            context: ExtensionPointValidationContext,
        ): ExtensionJsonValue {
            validateCliCommandBinding(binding, context, modelCommands.id);
            return Object.freeze({ kind: "command" });
        },
        id: modelCommands.id,
        async invokeBinding(
            binding: unknown,
            input: ExtensionJsonValue | undefined,
            signal: AbortSignal,
            context: ExtensionPointSandboxInvocationContext,
        ): Promise<unknown> {
            validateCliCommandBinding(binding, context, modelCommands.id);
            const value = readRecord(
                input,
                `Extension ${context.extensionId} ${modelCommands.id}/${context.id} invocation`,
            );
            const argv = readStringArray(value.argv, "argv");
            const invocation = readRecord(
                value.context,
                "model CLI invocation context",
            );
            return await (binding as CliModelCommandBinding)(
                argv,
                Object.freeze({
                    ...(invocation.allowedExtensions === undefined
                        ? {}
                        : {
                              allowedExtensions: readStringArray(
                                  invocation.allowedExtensions,
                                  "allowedExtensions",
                              ),
                          }),
                    context: createCliSandboxModelContext(context),
                    ...(invocation.ctxId === undefined ? {} : { ctxId: readString(invocation.ctxId, "ctxId") }),
                    instance: readString(invocation.instance, "instance"),
                    ...(invocation.io === true
                        ? { io: createCliSandboxIo(context) }
                        : {}),
                    ...(typeof invocation.remoteAccess === "boolean"
                        ? { remoteAccess: invocation.remoteAccess }
                        : {}),
                    requestId: readString(invocation.requestId, "requestId"),
                    ...(invocation.hasSecretStore === true && context.extensionId === "secret"
                        ? {
                              secretStore: async (request: ExtensionJsonValue) =>
                                  (await context.requestInterface(
                                      "secret.store",
                                      request,
                                  )) ?? null,
                          }
                        : {}),
                    signal,
                    workspace: readString(invocation.workspace, "workspace"),
                }),
            );
        },
    });

export function createCliNativeSandboxBinding(
    descriptor: ExtensionJsonValue,
    context: ExtensionPointValidationContext,
    bridge: ExtensionPointSandboxBridge,
): CliNativeCommandBinding {
    assertCommandDescriptor(descriptor, context, nativeCommands.id);
    return async (
        argv: readonly string[],
        invocation: CliNativeCommandInvocationContext,
    ): Promise<CliCommandResult> =>
        (await bridge.invokeBinding(
            nativeCommands.id,
            context.id,
            {
                argv: [...argv],
                context: {
                    ...(invocation.availableInstances === undefined
                        ? {}
                        : { availableInstances: [...invocation.availableInstances] }),
                    ...(invocation.defaultInstance === undefined
                        ? {}
                        : { defaultInstance: invocation.defaultInstance }),
                    ...(invocation.invalidDefaultInstance === undefined
                        ? {}
                        : {
                              invalidDefaultInstance:
                                  invocation.invalidDefaultInstance,
                          }),
                    io: invocation.io !== undefined,
                    localOwner: invocation.localOwner,
                    requestId: invocation.requestId,
                    ...(invocation.secretStore === undefined
                        ? {}
                        : { hasSecretStore: true }),
                    ...(invocation.workingDirectory === undefined
                        ? {}
                        : { workingDirectory: invocation.workingDirectory }),
                },
            },
            {
                ...(invocation.io === undefined && invocation.secretStore === undefined
                    ? {}
                    : {
                          interfacePort: createCliInterfacePort(
                              invocation.io,
                              invocation.secretStore,
                          ),
                      }),
                scope: {
                    localOwner: invocation.localOwner,
                    requestId: invocation.requestId,
                },
                signal: invocation.signal,
            },
        )) as CliCommandResult;
}

export function createCliModelSandboxBinding(
    descriptor: ExtensionJsonValue,
    context: ExtensionPointValidationContext,
    bridge: ExtensionPointSandboxBridge,
): CliModelCommandBinding {
    assertCommandDescriptor(descriptor, context, modelCommands.id);
    return async (
        argv: readonly string[],
        invocation: CliModelCommandInvocationContext,
    ): Promise<CliCommandResult> =>
        (await bridge.invokeBinding(
            modelCommands.id,
            context.id,
            {
                argv: [...argv],
                context: {
                    ...(invocation.allowedExtensions === undefined
                        ? {}
                        : { allowedExtensions: [...invocation.allowedExtensions] }),
                    ...(invocation.ctxId === undefined ? {} : { ctxId: invocation.ctxId }),
                    instance: invocation.instance,
                    io: invocation.io !== undefined,
                    ...(invocation.remoteAccess === undefined
                        ? {}
                        : { remoteAccess: invocation.remoteAccess }),
                    requestId: invocation.requestId,
                    ...(invocation.secretStore === undefined
                        ? {}
                        : { hasSecretStore: true }),
                    workspace: invocation.workspace,
                },
            },
            {
                interfacePort: createCliModelInterfacePort(invocation),
                scope: {
                    ...(invocation.allowedExtensions === undefined
                        ? {}
                        : { allowedExtensions: [...invocation.allowedExtensions] }),
                    ...(invocation.ctxId === undefined ? {} : { ctxId: invocation.ctxId }),
                    entryInstance:
                        invocation.entryInstance ?? invocation.instance,
                    instance: invocation.instance,
                    localOwner: false,
                    requestId: invocation.requestId,
                    workspace: invocation.workspace,
                },
                signal: invocation.signal,
            },
        )) as CliCommandResult;
}

export function validateCliCommandBinding(
    binding: unknown,
    context: ExtensionPointValidationContext,
    pointId: string,
): asserts binding is CliNativeCommandBinding | CliModelCommandBinding {
    if (typeof binding !== "function") {
        throw new TypeError(
            `Extension ${context.extensionId} ${pointId}/${context.id} binding must be a function.`,
        );
    }
}

function createCliSandboxIo(
    context: ExtensionPointSandboxInvocationContext,
): CliCommandIo {
    return Object.freeze({
        readInput: async () => {
            const value = await context.requestInterface("cli.readInput");
            if (value === undefined) return undefined;
            const result = readRecord(value, "cli.readInput result");
            return new Uint8Array(
                Buffer.from(readString(result.data, "data"), "base64"),
            );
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

function createCliSandboxModelContext(
    context: ExtensionPointSandboxInvocationContext,
): CliModelCommandContext {
    return Object.freeze({
        instanceReference: async (instance: string) => {
            const result = await context.requestInterface(
                "cli.context.instanceReference",
                { instance },
            );
            if (result === undefined) return undefined;
            const value = readRecord(
                result,
                "cli.context.instanceReference result",
            );
            const current = readBoolean(value.current, "current");
            const handle =
                value.handle === undefined
                    ? undefined
                    : readString(value.handle, "handle");
            return {
                current,
                ...(handle === undefined ? {} : { handle }),
            };
        },
        resolveInstanceTarget: async (
            target: string,
            options?: { autoAttach?: boolean; includeDisabled?: boolean },
        ) => {
            const result = await context.requestInterface(
                "cli.context.resolveInstanceTarget",
                {
                    ...(options?.autoAttach === true
                        ? { autoAttach: true }
                        : {}),
                    ...(options?.includeDisabled === true
                        ? { includeDisabled: true }
                        : {}),
                    target,
                },
            );
            if (result === undefined) return undefined;
            const value = readRecord(
                result,
                "cli.context.resolveInstanceTarget result",
            );
            const instance = readString(value.instance, "instance");
            const workspace =
                value.workspace === undefined
                    ? undefined
                    : readString(value.workspace, "workspace");
            return {
                instance,
                ...(workspace === undefined ? {} : { workspace }),
            };
        },
    });
}

function createCliInterfacePort(
    io?: CliCommandIo,
    secretStore?: CliNativeCommandInvocationContext["secretStore"],
): ExtensionPointSandboxInterfacePort {
    return Object.freeze({
        async request(operation: string, input?: ExtensionJsonValue) {
            if (operation === "secret.store") {
                if (secretStore === undefined) {
                    throw new TypeError("secret.store interface is unavailable.");
                }
                return await secretStore(input ?? {});
            }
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
                        : { data: Buffer.from(chunk).toString("base64") };
                }
                case "cli.requestInput": {
                    const value = readRecord(input ?? {}, "cli.requestInput");
                    const raw =
                        value.raw === undefined
                            ? false
                            : readBoolean(value.raw, "raw");
                    await io.requestInput({ raw });
                    return undefined;
                }
                case "cli.writeStderr": {
                    const value = readRecord(input, "cli.writeStderr");
                    await io.writeStderr(readString(value.chunk, "chunk"));
                    return undefined;
                }
                case "cli.writeStdout": {
                    const value = readRecord(input, "cli.writeStdout");
                    await io.writeStdout(readString(value.chunk, "chunk"));
                    return undefined;
                }
                default:
                    throw new TypeError(
                        `Unsupported CLI sandbox interface operation: ${operation}.`,
                    );
            }
        },
    });
}

function createCliModelInterfacePort(
    invocation: CliModelCommandInvocationContext,
): ExtensionPointSandboxInterfacePort {
    const ioPort =
        invocation.io === undefined && invocation.secretStore === undefined
            ? undefined
            : createCliInterfacePort(invocation.io, invocation.secretStore);
    return Object.freeze({
        async request(operation: string, input?: ExtensionJsonValue) {
            if (operation === "secret.store") {
                if (invocation.secretStore === undefined) {
                    throw new TypeError("secret.store interface is unavailable.");
                }
                return await invocation.secretStore(input ?? {});
            }
            if (operation === "cli.context.instanceReference") {
                const value = readRecord(
                    input,
                    "cli.context.instanceReference",
                );
                const instance = readString(value.instance, "instance");
                const reference =
                    await invocation.context.instanceReference(instance);
                return reference === undefined
                    ? undefined
                    : {
                          current: reference.current,
                          ...(reference.handle === undefined
                              ? {}
                              : { handle: reference.handle }),
                      };
            }
            if (operation === "cli.context.resolveInstanceTarget") {
                const value = readRecord(
                    input,
                    "cli.context.resolveInstanceTarget",
                );
                const target = readString(value.target, "target");
                const autoAttach = value.autoAttach === true;
                const includeDisabled = value.includeDisabled === true;
                const resolved =
                    await invocation.context.resolveInstanceTarget?.(target, {
                        autoAttach,
                        ...(includeDisabled ? { includeDisabled: true } : {}),
                    });
                return resolved === undefined
                    ? undefined
                    : {
                          instance: resolved.instance,
                          ...(resolved.workspace === undefined
                              ? {}
                              : { workspace: resolved.workspace }),
                      };
            }
            if (ioPort !== undefined)
                return await ioPort.request(operation, input);
            throw new TypeError(
                `Unsupported CLI sandbox interface operation: ${operation}.`,
            );
        },
    });
}

function assertCommandDescriptor(
    descriptor: ExtensionJsonValue,
    context: ExtensionPointValidationContext,
    pointId: string,
): void {
    const value = readRecord(
        descriptor,
        `Extension ${context.extensionId} ${pointId}/${context.id} sandbox descriptor`,
    );
    if (
        value.kind !== "command" ||
        Object.keys(value).some((key) => key !== "kind")
    ) {
        throw new TypeError(
            `Extension ${context.extensionId} ${pointId}/${context.id} sandbox descriptor is invalid.`,
        );
    }
}

function readRecord(
    value: unknown,
    label: string,
): Record<string, ExtensionJsonValue> {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        return value as Record<string, ExtensionJsonValue>;
    }
    throw new TypeError(`${label} must be an object.`);
}

function readStringArray(
    value: ExtensionJsonValue | undefined,
    field: string,
): string[] {
    if (
        Array.isArray(value) &&
        value.every((candidate) => typeof candidate === "string")
    ) {
        return [...value] as string[];
    }
    throw new TypeError(`CLI sandbox ${field} must be an array of strings.`);
}

function readString(
    value: ExtensionJsonValue | undefined,
    field: string,
): string {
    if (typeof value === "string" && value.length > 0) return value;
    throw new TypeError(`CLI sandbox ${field} must be a non-empty string.`);
}

function readBoolean(
    value: ExtensionJsonValue | undefined,
    field: string,
): boolean {
    if (typeof value === "boolean") return value;
    throw new TypeError(`CLI sandbox ${field} must be boolean.`);
}
