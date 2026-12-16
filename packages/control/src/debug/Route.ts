import {
    routeModule,
    createRemoteError,
    controlErrorCodes,
    isLocalHostControlSubject,
    type DebugPatchLoadRequest,
    type JsonValue,
    type ControlPortContext,
    type ControlPortDefinition,
} from "@portable-devshell/shared";

import type { DebugApi } from "./Api.js";
import { readRecord, readString } from "../util/Input.js";

export function createDebugRouteModule(
    port: DebugApi,
): ControlPortDefinition {
    return routeModule("debug", {
        list: (_request, context) => {
            requireLocalDebug(context);
            return port.listPatches() as unknown as JsonValue;
        },
        load: async (request, context) => {
            requireLocalDebug(context);
            return (await port.load(
                readLoadRequest(request.payload),
            )) as unknown as JsonValue;
        },
        release: (request, context) => {
            requireLocalDebug(context);
            return port.release(
                readPatchId(request.payload, "debug.release"),
            ) as unknown as JsonValue;
        },
        targets: (_request, context) => {
            requireLocalDebug(context);
            return port.listTargets() as unknown as JsonValue;
        },
        unload: async (request, context) => {
            requireLocalDebug(context);
            return (await port.unload(
                readPatchId(request.payload, "debug.unload"),
            )) as unknown as JsonValue;
        },
    });
}

function requireLocalDebug(context: ControlPortContext): void {
    if (
        context.peer === "cli" &&
        isLocalHostControlSubject(context.subject)
    )
        return;
    throw createRemoteError({
        code: controlErrorCodes.debugAccessDenied,
        message:
            "Debug patch operations are restricted to the local owner CLI.",
        retryable: false,
    });
}

function readLoadRequest(
    payload: JsonValue | undefined,
): DebugPatchLoadRequest {
    const value = readRecord<Record<string, JsonValue>>(payload, "debug.load", invalid);
    const target = readString(value.target, "debug.load target", undefined, invalid);
    const source = readString(value.source, "debug.load source", undefined, invalid);
    if (
        value.name !== undefined &&
        (typeof value.name !== "string" || value.name.length === 0)
    ) {
        throw invalid(
            "debug.load name must be a non-empty string when supplied.",
        );
    }
    const scope =
        value.scope === undefined
            ? undefined
            : readRecord<Record<string, JsonValue>>(value.scope, "debug.load scope", invalid);
    const scopeCtxId =
        scope === undefined
            ? undefined
            : readString(scope.ctxId, "debug.load scope ctxId", undefined, invalid);
    if (
        scope?.toolName !== undefined &&
        (typeof scope.toolName !== "string" || scope.toolName.length === 0)
    ) {
        throw invalid(
            "debug.load scope toolName must be a non-empty string when supplied.",
        );
    }
    return {
        ...(value.name === undefined ? {} : { name: value.name }),
        ...(scope === undefined
            ? {}
            : {
                  scope: {
                      ctxId: scopeCtxId!,
                      ...(scope.toolName === undefined
                          ? {}
                          : { toolName: scope.toolName as string }),
                  },
              }),
        source,
        target,
    };
}

function readPatchId(
    payload: JsonValue | undefined,
    operation: string,
): string {
    const value = readRecord<Record<string, JsonValue>>(payload, operation, invalid);
    return readString(value.patchId, `${operation} patchId`, undefined, invalid);
}

function invalid(message: string) {
    return createRemoteError({
        code: controlErrorCodes.debugPatchInvalid,
        message,
        retryable: false,
    });
}
