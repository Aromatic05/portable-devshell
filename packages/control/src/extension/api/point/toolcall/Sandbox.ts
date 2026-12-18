import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    review,
    rewrite,
    type ToolCallContext,
    type ToolCallDirection,
    type ToolCallKind,
    type ToolCallReviewBinding,
    type ToolCallReviewContext,
    type ToolCallReviewInvocation,
    type ToolCallReviewResult,
    type ToolCallRewriteBinding,
    type ToolCallRewriteContext,
    type ToolCallRewriteInvocation,
    type ToolCallValue,
} from "@portable-devshell/extension/toolcall";
import { Input } from "@portable-devshell/shared";

import type {
    ExtensionPointSandboxBridge,
    ExtensionPointSandboxInterfacePort,
    ExtensionPointSandboxInvocationContext,
    ExtensionPointSandboxInvocationScope,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import type { ExtensionSandboxPointCodec } from "../../../sandbox/bridge/PointCodec.js";

function createToolCallCodec(
    id: string,
    kind: "review" | "rewrite",
    invoke: (
        binding: unknown,
        input: ExtensionJsonValue | undefined,
        signal: AbortSignal,
        ctx: ExtensionPointSandboxInvocationContext,
    ) => Promise<ExtensionJsonValue>,
): ExtensionSandboxPointCodec {
    return Object.freeze({
        describeBinding(binding: unknown, context: ExtensionPointValidationContext) {
            assertFunctionBinding(binding, context, id);
            return Object.freeze({ kind });
        },
        id,
        async invokeBinding(
            binding: unknown,
            input: ExtensionJsonValue | undefined,
            signal: AbortSignal,
            context: ExtensionPointSandboxInvocationContext,
        ) {
            assertFunctionBinding(binding, context, id);
            return await invoke(binding, input, signal, context);
        },
    });
}

export const toolCallReviewSandboxCodec: ExtensionSandboxPointCodec = createToolCallCodec(
    review.id,
    "review",
    async (binding, input, signal, context) =>
        encodeReviewResult(
            await (binding as ToolCallReviewBinding)(
                decodeInvocation(input, "review"),
                createSandboxContext(context, signal),
            ),
        ),
);

export const toolCallRewriteSandboxCodec: ExtensionSandboxPointCodec = createToolCallCodec(
    rewrite.id,
    "rewrite",
    async (binding, input, signal, context) =>
        encodeToolCallValue(
            await (binding as ToolCallRewriteBinding)(
                decodeInvocation(input, "rewrite"),
                createSandboxContext(context, signal),
            ),
        ),
);

export function createToolCallReviewSandboxBinding(
    descriptor: ExtensionJsonValue,
    context: ExtensionPointValidationContext,
    bridge: ExtensionPointSandboxBridge,
): ToolCallReviewBinding {
    assertDescriptor(descriptor, "review", context, review.id);
    return async (input, invocation) =>
        decodeReviewResult(
            await bridge.invokeBinding(
                review.id,
                context.id,
                encodeInvocation(input),
                buildBridgeOptions(input.value.context, invocation),
            ),
        );
}

export function createToolCallRewriteSandboxBinding(
    descriptor: ExtensionJsonValue,
    context: ExtensionPointValidationContext,
    bridge: ExtensionPointSandboxBridge,
): ToolCallRewriteBinding {
    assertDescriptor(descriptor, "rewrite", context, rewrite.id);
    return async (input, invocation) =>
        decodeToolCallValue(
            (await bridge.invokeBinding(
                rewrite.id,
                context.id,
                encodeInvocation(input),
                buildBridgeOptions(input.value.context, invocation),
            )) as ExtensionJsonValue | undefined,
            "ToolCall rewrite result",
        );
}

export function validateToolCallReviewBinding(
    binding: unknown,
    context: ExtensionPointValidationContext,
): asserts binding is ToolCallReviewBinding {
    assertFunctionBinding(binding, context, review.id);
}

export function validateToolCallRewriteBinding(
    binding: unknown,
    context: ExtensionPointValidationContext,
): asserts binding is ToolCallRewriteBinding {
    assertFunctionBinding(binding, context, rewrite.id);
}

function buildBridgeOptions(
    tc: ToolCallContext,
    invocation: ToolCallReviewContext | ToolCallRewriteContext,
): {
    interfacePort: ExtensionPointSandboxInterfacePort;
    scope: ExtensionPointSandboxInvocationScope;
    signal: AbortSignal;
} {
    return {
        interfacePort: {
            request: async (operation, input) =>
                await invocation.requestInterface(operation, input),
        },
        scope: {
            ...Input.compact({ ctxId: tc.ctxId, requestId: tc.requestId, workspace: tc.workspace }),
            entryInstance: tc.entryInstance ?? tc.instance,
            instance: tc.instance,
            localOwner: false,
        },
        signal: invocation.signal,
    };
}

function createSandboxContext(
    context: ExtensionPointSandboxInvocationContext,
    signal: AbortSignal,
): ToolCallReviewContext & ToolCallRewriteContext {
    return {
        signal,
        requestInterface: async (operation, input) =>
            await context.requestInterface(operation, input),
    };
}

function encodeInvocation(
    input: ToolCallReviewInvocation | ToolCallRewriteInvocation,
): ExtensionJsonValue {
    return {
        callId: input.callId,
        direction: input.direction,
        value: encodeToolCallValue(input.value),
    };
}

function decodeInvocation(
    input: ExtensionJsonValue | undefined,
    kind: "review" | "rewrite",
): ToolCallReviewInvocation & ToolCallRewriteInvocation {
    const record = readRecord(input, `ToolCall ${kind} invocation`);
    return Object.freeze({
        callId: readString(record.callId, "callId"),
        direction: readDirection(record.direction),
        value: decodeToolCallValue(
            record.value as ExtensionJsonValue | undefined,
            `ToolCall ${kind} value`,
        ),
    });
}

function encodeToolCallValue(value: Readonly<ToolCallValue>): ExtensionJsonValue {
    const c = value.context;
    return {
        context: {
            ...Input.compact({
                ctxId: c.ctxId,
                operationId: c.operationId,
                requestId: c.requestId,
                workspace: c.workspace,
            }),
            instance: c.instance,
            source: c.source,
        },
        kind: value.kind,
        payload: value.payload,
        toolName: value.toolName,
    };
}

function decodeToolCallValue(value: ExtensionJsonValue | undefined, label: string): ToolCallValue {
    const record = readRecord(value, label);
    if (record.payload === undefined) throw new TypeError(`ToolCall ${label}.payload is required.`);
    const ctx = readRecord(record.context, "ToolCall context");
    return {
        context: {
            ...Input.compact({
                ctxId: ctx.ctxId === undefined ? undefined : readString(ctx.ctxId, "context.ctxId"),
                operationId:
                    ctx.operationId === undefined
                        ? undefined
                        : readString(ctx.operationId, "context.operationId"),
                requestId:
                    ctx.requestId === undefined
                        ? undefined
                        : readString(ctx.requestId, "context.requestId"),
                workspace:
                    ctx.workspace === undefined
                        ? undefined
                        : readString(ctx.workspace, "context.workspace"),
            }),
            instance: readString(ctx.instance, "context.instance"),
            source: readString(ctx.source, "context.source") as ToolCallContext["source"],
        },
        kind: readKind(record.kind),
        payload: record.payload as ExtensionJsonValue,
        toolName: readString(record.toolName, `${label}.toolName`),
    };
}

function encodeReviewResult(result: ToolCallReviewResult): ExtensionJsonValue {
    return {
        ...Input.compact({
            error:
                result.error === undefined
                    ? undefined
                    : {
                          ...Input.compact({ details: result.error.details }),
                          code: result.error.code,
                      },
            reason: result.reason,
        }),
        decision: result.decision,
    };
}

function decodeReviewResult(value: unknown): ToolCallReviewResult {
    const record = readRecord(value, "ToolCall review result");
    if (record.decision !== "continue" && record.decision !== "reject")
        throw new TypeError("ToolCall review decision is invalid.");
    const err =
        record.error === undefined ? undefined : readRecord(record.error, "ToolCall review error");
    return {
        ...Input.compact({
            error:
                err === undefined
                    ? undefined
                    : {
                          ...Input.compact({
                              details: err.details as ExtensionJsonValue | undefined,
                          }),
                          code: readString(err.code, "review error code"),
                      },
            reason:
                record.reason === undefined
                    ? undefined
                    : readString(record.reason, "review reason"),
        }),
        decision: record.decision,
    };
}

function readDirection(value: unknown): ToolCallDirection {
    if (value === "inbound" || value === "outbound") return value;
    throw new TypeError("ToolCall direction is invalid.");
}

function readKind(value: unknown): ToolCallKind {
    if (value === "call" || value === "error" || value === "progress" || value === "result")
        return value;
    throw new TypeError("ToolCall kind is invalid.");
}

function readString(value: unknown, field: string): string {
    if (typeof value === "string") return value;
    throw new TypeError(`ToolCall ${field} must be a string.`);
}

function readRecord(value: unknown, label: string): Record<string, unknown> {
    if (Input.isRecord(value)) return value;
    throw new TypeError(`${label} must be an object.`);
}

function assertDescriptor(
    descriptor: ExtensionJsonValue,
    kind: string,
    context: ExtensionPointValidationContext,
    pointId: string,
): void {
    if (readRecord(descriptor, `${pointId} descriptor`).kind !== kind) {
        throw new TypeError(
            `Extension ${context.extensionId} ${pointId}/${context.id} descriptor is invalid.`,
        );
    }
}

function assertFunctionBinding(
    binding: unknown,
    context: ExtensionPointValidationContext,
    pointId: string,
): void {
    if (typeof binding !== "function") {
        throw new TypeError(
            `Extension ${context.extensionId} ${pointId}/${context.id} binding must be a function.`,
        );
    }
}
