import { Input } from "@portable-devshell/shared";
import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type { ExtensionPointDeclaration } from "@portable-devshell/extension";
import {
    objects as capabilityObjects,
    validateCanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
import type { CliCommandInputOptions, CliCommandIo } from "@portable-devshell/extension/cli";
import type {
    CodeObjectAudience,
    CodeObjectBinding,
    CodeObjectInvocationContext,
    CodeObjectStreamMessage,
} from "@portable-devshell/extension/code";

import type {
    ExtensionPointDefinition,
    ExtensionPointSandboxBridge,
    ExtensionPointSandboxInterfacePort,
    ExtensionPointSandboxInvocationContext,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import type { ExtensionSandboxPointCodec } from "../../../sandbox/bridge/PointCodec.js";

/** Extension point for unified declarative capability objects (`defineCapabilityObject`). */
export const capabilityObjectsExtensionPointDefinition: ExtensionPointDefinition = Object.freeze({
    createSandboxBinding: createCapabilityObjectSandboxBinding,
    id: capabilityObjects.id,
    parseDeclaration(value: ExtensionPointDeclaration) {
        return validateCanonicalCapabilityObjectDescriptor(value);
    },
    validateBinding(binding: unknown, context: ExtensionPointValidationContext) {
        validateCapabilityObjectBinding(binding, context);
    },
});

export const capabilityObjectsSandboxCodec: ExtensionSandboxPointCodec = Object.freeze({
    describeBinding(
        binding: unknown,
        context: ExtensionPointValidationContext,
    ): ExtensionJsonValue {
        validateCapabilityObjectBinding(binding, context);
        const supportsHandles =
            typeof binding.openHandle === "function" && typeof binding.invokeHandle === "function";
        const supportsSubscribe = typeof binding.subscribe === "function";
        return Object.freeze({
            kind: "codeObject",
            supportsHandles,
            ...(supportsSubscribe ? { supportsSubscribe: true } : {}),
        });
    },
    id: capabilityObjects.id,
    async invokeBinding(
        binding: unknown,
        input: ExtensionJsonValue | undefined,
        signal: AbortSignal,
        context: ExtensionPointSandboxInvocationContext,
    ): Promise<unknown> {
        validateCapabilityObjectBinding(binding, context);
        const value = Input.record(input, "Capability object invocation");
        const op = Input.string(value.op, "op");
        if (op === "closeHandle") {
            await binding.closeHandle?.(Input.string(value.handleId, "handleId"));
            return null;
        }
        const invocation = readInvocationContext(value.context, signal, context);
        if (op === "invoke")
            return await binding.invoke(
                Input.string(value.method, "method"),
                value.input ?? {},
                invocation,
            );
        if (op === "openHandle") {
            if (typeof binding.openHandle !== "function")
                throw new TypeError(`Capability object ${context.id} does not support openHandle.`);
            return await binding.openHandle(value.target ?? {}, invocation);
        }
        if (op === "invokeHandle") {
            if (typeof binding.invokeHandle !== "function")
                throw new TypeError(
                    `Capability object ${context.id} does not support invokeHandle.`,
                );
            return await binding.invokeHandle(
                Input.string(value.handleId, "handleId"),
                Input.string(value.method, "method"),
                value.input ?? {},
                invocation,
            );
        }
        if (op === "subscribe") {
            if (typeof binding.subscribe !== "function")
                throw new TypeError(`Capability object ${context.id} does not support subscribe.`);
            await binding.subscribe(
                {
                    close: async (payload) => {
                        await context.requestInterface("stream.close", payload);
                    },
                    send: async (message) => {
                        await context.requestInterface(
                            "stream.send",
                            message as unknown as ExtensionJsonValue,
                        );
                    },
                    write: async (bytes) => {
                        await context.requestInterface(
                            "stream.write",
                            Buffer.from(bytes).toString("base64"),
                        );
                    },
                },
                value.input ?? {},
                invocation,
            );
            return null;
        }
        throw new TypeError(`Unknown capability.objects sandbox operation: ${op}`);
    },
});

export function createCapabilityObjectSandboxBinding(
    descriptor: ExtensionJsonValue,
    context: ExtensionPointValidationContext,
    bridge: ExtensionPointSandboxBridge,
): CodeObjectBinding {
    const pointId = capabilityObjects.id;
    const desc = Input.record(
        descriptor,
        `Extension ${context.extensionId} ${pointId}/${context.id} sandbox descriptor`,
    );
    if (desc.kind !== "codeObject" || typeof desc.supportsHandles !== "boolean") {
        throw new TypeError(
            `Extension ${context.extensionId} ${pointId}/${context.id} sandbox descriptor is invalid.`,
        );
    }
    const invokeOpts = (
        invocation: CodeObjectInvocationContext,
        label: string,
        extra?: { acceptLateResult?: true },
    ) => ({
        ...interfacePortOption(invocation),
        scope: invocationScope(invocation),
        signal: invocation.signal,
        timeoutLabel: `Capability object ${context.id}.${label}`,
        ...extra,
    });
    const base: CodeObjectBinding = {
        invoke: async (method, input, invocation) =>
            (await bridge.invokeBinding(
                pointId,
                context.id,
                { context: serializeContext(invocation), input, method, op: "invoke" },
                invokeOpts(invocation, method),
            )) as ExtensionJsonValue | undefined,
        ...(desc.supportsSubscribe === true
            ? {
                  subscribe: async (stream, input, invocation) => {
                      await bridge.invokeBinding(
                          pointId,
                          context.id,
                          { context: serializeContext(invocation), input, op: "subscribe" },
                          {
                              interfacePort: {
                                  async request(operation, payload) {
                                      if (operation === "stream.send") {
                                          const msg = Input.record(payload, "Stream message");
                                          const out: CodeObjectStreamMessage = {
                                              name: Input.string(msg.name, "name"),
                                              ...(msg.payload === undefined
                                                  ? {}
                                                  : { payload: msg.payload as ExtensionJsonValue }),
                                              ...(typeof msg.seq === "number"
                                                  ? { seq: msg.seq }
                                                  : {}),
                                          };
                                          await stream.send(out);
                                          return undefined;
                                      }
                                      if (operation === "stream.write") {
                                          if (typeof payload !== "string")
                                              throw new TypeError(
                                                  "Stream bytes must be base64 string.",
                                              );
                                          await stream.write(Buffer.from(payload, "base64"));
                                          return undefined;
                                      }
                                      if (operation === "stream.close") {
                                          await stream.close(payload);
                                          return undefined;
                                      }
                                      throw new TypeError(
                                          `Unsupported stream interface operation: ${operation}.`,
                                      );
                                  },
                              },
                              scope: invocationScope(invocation),
                              signal: invocation.signal,
                          },
                      );
                  },
              }
            : {}),
        ...(desc.supportsHandles
            ? {
                  closeHandle: async (handleId) => {
                      await bridge.invokeBinding(
                          pointId,
                          context.id,
                          { handleId, op: "closeHandle" },
                          { timeoutLabel: `Capability object ${context.id}.closeHandle` },
                      );
                  },
                  invokeHandle: async (handleId, method, input, invocation) =>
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
                          invokeOpts(invocation, method),
                      )) as ExtensionJsonValue | undefined,
                  openHandle: async (target, invocation) =>
                      (await bridge.invokeBinding(
                          pointId,
                          context.id,
                          { context: serializeContext(invocation), op: "openHandle", target },
                          invokeOpts(invocation, "openHandle", { acceptLateResult: true }),
                      )) as string,
              }
            : {}),
    };
    return Object.freeze(base);
}

export function validateCapabilityObjectBinding(
    binding: unknown,
    context: ExtensionPointValidationContext,
): asserts binding is CodeObjectBinding {
    if (typeof binding !== "object" || binding === null) {
        throw new TypeError(
            `Extension ${context.extensionId} ${capabilityObjects.id}/${context.id} binding must be an object.`,
        );
    }
    const record = binding as Partial<CodeObjectBinding>;
    if (typeof record.invoke !== "function") {
        throw new TypeError(
            `Extension ${context.extensionId} ${capabilityObjects.id}/${context.id} binding must implement invoke().`,
        );
    }
    for (const optional of ["openHandle", "invokeHandle", "closeHandle", "subscribe"] as const) {
        if (record[optional] !== undefined && typeof record[optional] !== "function") {
            throw new TypeError(
                `Extension ${context.extensionId} ${capabilityObjects.id}/${context.id} binding.${optional} must be a function.`,
            );
        }
    }
}

function invocationScope(inv: CodeObjectInvocationContext) {
    const entryInstance = inv.entryInstance ?? inv.instance;
    return {
        ...(inv.allowedExtensions === undefined
            ? {}
            : { allowedExtensions: [...inv.allowedExtensions] }),
        ...(inv.ctxId === undefined ? {} : { ctxId: inv.ctxId }),
        ...(entryInstance === undefined ? {} : { entryInstance }),
        ...(inv.instance === undefined ? {} : { instance: inv.instance }),
        ...(inv.instanceId === undefined ? {} : { instanceId: inv.instanceId }),
        localOwner: inv.localOwner,
        requestId: inv.requestId,
        ...(inv.workspace === undefined ? {} : { workspace: inv.workspace }),
    };
}

function serializeContext(inv: CodeObjectInvocationContext): Record<string, ExtensionJsonValue> {
    return {
        ...(inv.allowedExtensions === undefined
            ? {}
            : { allowedExtensions: [...inv.allowedExtensions] }),
        audience: inv.audience,
        ...(inv.autoRemote === true ? { autoRemote: true } : {}),
        ...(inv.ctxId === undefined ? {} : { ctxId: inv.ctxId }),
        ...(inv.entryInstance === undefined ? {} : { entryInstance: inv.entryInstance }),
        ...(inv.instanceReference === undefined ? {} : { hasInstanceReference: true }),
        ...(inv.io === undefined ? {} : { hasIo: true }),
        ...(inv.resolveInstanceTarget === undefined ? {} : { hasResolveInstanceTarget: true }),
        ...(inv.secretStore === undefined ? {} : { hasSecretStore: true }),
        ...(inv.instance === undefined ? {} : { instance: inv.instance }),
        ...(inv.instanceId === undefined ? {} : { instanceId: inv.instanceId }),
        localOwner: inv.localOwner,
        parentCallId: inv.parentCallId,
        ...(inv.peer === undefined ? {} : { peer: inv.peer }),
        ...(inv.remoteAccess === undefined ? {} : { remoteAccess: inv.remoteAccess }),
        requestId: inv.requestId,
        ...(inv.workingDirectory === undefined ? {} : { workingDirectory: inv.workingDirectory }),
        ...(inv.workspace === undefined ? {} : { workspace: inv.workspace }),
    };
}

function readInvocationContext(
    value: ExtensionJsonValue | undefined,
    signal: AbortSignal,
    sandboxContext: ExtensionPointSandboxInvocationContext,
): CodeObjectInvocationContext {
    const record = Input.record(value, "Capability object invocation context");
    const audience = record.audience;
    if (audience !== "native" && audience !== "model")
        throw new TypeError("Capability object invocation audience must be native or model.");
    if (typeof record.localOwner !== "boolean")
        throw new TypeError("Capability object invocation localOwner must be a boolean.");
    const allowedExtensions =
        Array.isArray(record.allowedExtensions) &&
        record.allowedExtensions.every((e) => typeof e === "string")
            ? (record.allowedExtensions as string[])
            : undefined;
    const instanceReference =
        record.hasInstanceReference === true
            ? async (instance: string) => {
                  const result = await sandboxContext.requestInterface(
                      "code.context.instanceReference",
                      { instance },
                  );
                  if (result === undefined) return undefined;
                  const ref = Input.record(result, "code.context.instanceReference result");
                  const current = Input.boolean(ref.current, "current");
                  const handle =
                      ref.handle === undefined ? undefined : Input.string(ref.handle, "handle");
                  return { current, ...(handle === undefined ? {} : { handle }) };
              }
            : undefined;
    const resolveInstanceTarget =
        record.hasResolveInstanceTarget === true
            ? async (
                  target: string,
                  options?: { autoAttach?: boolean; includeDisabled?: boolean },
              ) => {
                  const result = await sandboxContext.requestInterface(
                      "code.context.resolveInstanceTarget",
                      {
                          ...(options?.autoAttach === true ? { autoAttach: true } : {}),
                          ...(options?.includeDisabled === true ? { includeDisabled: true } : {}),
                          target,
                      },
                  );
                  if (result === undefined) return undefined;
                  const resolved = Input.record(
                      result,
                      "code.context.resolveInstanceTarget result",
                  );
                  const instance = Input.string(resolved.instance, "instance");
                  const workspace =
                      resolved.workspace === undefined
                          ? undefined
                          : Input.string(resolved.workspace, "workspace");
                  return { instance, ...(workspace === undefined ? {} : { workspace }) };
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
        ...(typeof record.instanceId === "string" ? { instanceId: record.instanceId } : {}),
        ...(instanceReference === undefined ? {} : { instanceReference }),
        ...(record.hasIo === true ? { io: createSandboxIo(sandboxContext) } : {}),
        localOwner: record.localOwner,
        parentCallId: Input.string(record.parentCallId, "parentCallId"),
        ...(record.peer === "cli" ||
        record.peer === "mcp" ||
        record.peer === "tui" ||
        record.peer === "web"
            ? { peer: record.peer }
            : {}),
        ...(typeof record.remoteAccess === "boolean" ? { remoteAccess: record.remoteAccess } : {}),
        requestId: Input.string(record.requestId, "requestId"),
        ...(resolveInstanceTarget === undefined ? {} : { resolveInstanceTarget }),
        ...(record.hasSecretStore === true &&
        hasCapabilityHostInterface(sandboxContext.extensionId, "secret.store")
            ? {
                  secretStore: async (request: ExtensionJsonValue) =>
                      (await sandboxContext.requestInterface("secret.store", request)) ?? null,
              }
            : {}),
        signal,
        ...(typeof record.workingDirectory === "string"
            ? { workingDirectory: record.workingDirectory }
            : {}),
        ...(typeof record.workspace === "string" ? { workspace: record.workspace } : {}),
    });
}

function interfacePortOption(inv: CodeObjectInvocationContext) {
    return inv.instanceReference === undefined &&
        inv.io === undefined &&
        inv.resolveInstanceTarget === undefined &&
        inv.secretStore === undefined
        ? {}
        : { interfacePort: createInterfacePort(inv) };
}

function createSandboxIo(context: ExtensionPointSandboxInvocationContext): CliCommandIo {
    return Object.freeze({
        readInput: async () => {
            const value = await context.requestInterface("cli.readInput");
            if (value === undefined) return undefined;
            const result = Input.record(value, "cli.readInput result");
            if (typeof result.data !== "string")
                throw new TypeError("cli.readInput data must be a string.");
            const buf = Buffer.from(result.data, "base64");
            return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        },
        requestInput: async (options: CliCommandInputOptions = {}) => {
            await context.requestInterface("cli.requestInput", { raw: options.raw === true });
        },
        writeStderr: async (chunk: string) => {
            await context.requestInterface("cli.writeStderr", { chunk });
        },
        writeStdout: async (chunk: string) => {
            await context.requestInterface("cli.writeStdout", { chunk });
        },
    });
}

function createInterfacePort(
    inv: Pick<
        CodeObjectInvocationContext,
        "instanceReference" | "io" | "resolveInstanceTarget" | "secretStore"
    >,
): ExtensionPointSandboxInterfacePort {
    const { instanceReference, io, resolveInstanceTarget, secretStore } = inv;
    return Object.freeze({
        async request(operation: string, input?: ExtensionJsonValue) {
            if (operation === "secret.store") {
                if (secretStore === undefined)
                    throw new TypeError("secret.store interface is unavailable.");
                return await secretStore(input ?? {});
            }
            if (
                operation === "cli.readInput" ||
                operation === "cli.requestInput" ||
                operation === "cli.writeStderr" ||
                operation === "cli.writeStdout"
            ) {
                if (io === undefined)
                    throw new TypeError(
                        `CLI I/O interface is unavailable for operation: ${operation}.`,
                    );
                if (operation === "cli.readInput") {
                    const chunk = await io.readInput();
                    if (chunk === undefined) return undefined;
                    try {
                        return {
                            data: Buffer.from(
                                chunk.buffer,
                                chunk.byteOffset,
                                chunk.byteLength,
                            ).toString("base64"),
                        };
                    } finally {
                        chunk.fill(0);
                    }
                }
                if (operation === "cli.requestInput") {
                    const value = Input.record(input ?? {}, operation);
                    await io.requestInput({
                        raw: value.raw === undefined ? false : Input.boolean(value.raw, "raw"),
                    });
                    return undefined;
                }
                const value = Input.record(input, operation);
                if (typeof value.chunk !== "string") throw new TypeError("chunk must be a string.");
                await (operation === "cli.writeStderr"
                    ? io.writeStderr(value.chunk)
                    : io.writeStdout(value.chunk));
                return undefined;
            }
            if (operation === "code.context.instanceReference") {
                if (instanceReference === undefined)
                    throw new TypeError("code.context.instanceReference is unavailable.");
                const ref = await instanceReference(
                    Input.string(Input.record(input, operation).instance, "instance"),
                );
                return ref === undefined
                    ? undefined
                    : {
                          current: ref.current,
                          ...(ref.handle === undefined ? {} : { handle: ref.handle }),
                      };
            }
            if (operation !== "code.context.resolveInstanceTarget") {
                throw new TypeError(
                    `Unsupported capability object sandbox interface operation: ${operation}.`,
                );
            }
            if (resolveInstanceTarget === undefined)
                throw new TypeError("code.context.resolveInstanceTarget is unavailable.");
            const value = Input.record(input, operation);
            const resolved = await resolveInstanceTarget(Input.string(value.target, "target"), {
                autoAttach: value.autoAttach === true,
                ...(value.includeDisabled === true ? { includeDisabled: true } : {}),
            });
            return resolved === undefined
                ? undefined
                : {
                      instance: resolved.instance,
                      ...(resolved.workspace === undefined
                          ? {}
                          : { workspace: resolved.workspace }),
                  };
        },
    });
}

import { hasCapabilityHostInterface } from "./HostGrants.js";
