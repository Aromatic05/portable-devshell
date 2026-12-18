import {
    controlErrorCodes,
    createRemoteError,
    isLocalHostControlSubject,
    type DebugPatchLoadRequest,
    type JsonValue,
    ControlObject,
    Input,
    type ControlObjectInvocationContext,
    type ControlObjectSpec,
} from "@portable-devshell/shared";

import type { DebugApi } from "./Api.js";

export function createDebugControlObject(port: DebugApi): ControlObjectSpec {
    const local =
        <T>(fn: (payload: JsonValue | undefined) => T) =>
        (input: JsonValue | undefined, context: ControlObjectInvocationContext): T => {
            const pc = context.portContext;
            if (!pc || pc.peer !== "cli" || !isLocalHostControlSubject(pc.subject)) {
                throw createRemoteError({
                    code: controlErrorCodes.debugAccessDenied,
                    message: "Debug patch operations are restricted to the local owner CLI.",
                    retryable: false,
                });
            }
            return fn(input);
        };

    return ControlObject.define({
        objectId: "/debug/patches",
        nodeKind: "state",
        methods: {
            list: ControlObject.ownerRead(local(() => port.listPatches() as unknown as JsonValue)),
            load: ControlObject.ownerWrite(
                local(async (p) => (await port.load(readLoadRequest(p))) as unknown as JsonValue),
            ),
            release: ControlObject.ownerWrite(
                local((p) => port.release(readPatchId(p, "debug.release")) as unknown as JsonValue),
            ),
            targets: ControlObject.ownerRead(
                local(() => port.listTargets() as unknown as JsonValue),
            ),
            unload: ControlObject.ownerWrite(
                local(
                    async (p) =>
                        (await port.unload(readPatchId(p, "debug.unload"))) as unknown as JsonValue,
                ),
            ),
        },
    });
}

function readOptionalNonEmpty(value: JsonValue | undefined, label: string): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.length === 0) {
        throw invalid(`${label} must be a non-empty string when supplied.`);
    }
    return value;
}

function readLoadRequest(payload: JsonValue | undefined): DebugPatchLoadRequest {
    const v = Input.record<Record<string, JsonValue>>(payload, "debug.load", invalid);
    const target = Input.string(v.target, "debug.load target", undefined, invalid);
    const source = Input.string(v.source, "debug.load source", undefined, invalid);
    const name = readOptionalNonEmpty(v.name, "debug.load name");
    const rawScope =
        v.scope === undefined
            ? undefined
            : Input.record<Record<string, JsonValue>>(v.scope, "debug.load scope", invalid);
    const scope =
        rawScope === undefined
            ? undefined
            : {
                  ctxId: Input.string(rawScope.ctxId, "debug.load scope ctxId", undefined, invalid),
                  ...(() => {
                      const toolName = readOptionalNonEmpty(
                          rawScope.toolName,
                          "debug.load scope toolName",
                      );
                      return toolName === undefined ? {} : { toolName };
                  })(),
              };
    return {
        ...(name === undefined ? {} : { name }),
        ...(scope === undefined ? {} : { scope }),
        source,
        target,
    };
}

function readPatchId(payload: JsonValue | undefined, operation: string): string {
    const v = Input.record<Record<string, JsonValue>>(payload, operation, invalid);
    return Input.string(v.patchId, `${operation} patchId`, undefined, invalid);
}

function invalid(message: string) {
    return createRemoteError({
        code: controlErrorCodes.debugPatchInvalid,
        message,
        retryable: false,
    });
}
