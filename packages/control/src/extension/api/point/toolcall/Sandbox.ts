import type { ExtensionJsonValue, ExtensionPointDeclaration } from "@portable-devshell/extension";
import {
    review,
    rewrite,
    type ToolCallContext,
    type ToolCallExtensionDeclaration,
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
    ExtensionPointDefinition,
    ExtensionPointSandboxBridge,
    ExtensionPointSandboxInterfacePort,
    ExtensionPointSandboxInvocationContext,
    ExtensionPointSandboxInvocationScope,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import type { ExtensionSandboxPointCodec } from "../../../sandbox/bridge/PointCodec.js";

export const toolCallReviewExtensionPointDefinition: ExtensionPointDefinition = Object.freeze({
    createSandboxBinding: createToolCallReviewSandboxBinding,
    id: review.id,
    parseDeclaration: parseToolCallDeclaration,
    validateBinding(binding: unknown, context: ExtensionPointValidationContext) {
        validateToolCallReviewBinding(binding, context);
    },
});

export const toolCallRewriteExtensionPointDefinition: ExtensionPointDefinition = Object.freeze({
    createSandboxBinding: createToolCallRewriteSandboxBinding,
    id: rewrite.id,
    parseDeclaration: parseToolCallDeclaration,
    validateBinding(binding: unknown, context: ExtensionPointValidationContext) {
        validateToolCallRewriteBinding(binding, context);
    },
});

function parseToolCallDeclaration(
    declaration: ExtensionPointDeclaration,
): ToolCallExtensionDeclaration {
    const unknown = Object.keys(declaration).find((key) => key !== "hook" && key !== "id");
    if (unknown !== undefined)
        throw new TypeError(`ToolCall Extension Point declaration has unknown field ${unknown}.`);
    const hook = declaration.hook;
    if (typeof hook !== "string" || !/^(?!000)[0-9]{3}-[a-z][a-z0-9-]*$/u.test(hook)) {
        throw new TypeError(
            "ToolCall hook must match NNN-name with a priority from 001 through 999.",
        );
    }
    return Object.freeze({ hook, id: declaration.id });
}

function createToolCallCodec(
    id: string,
    kind: "review" | "rewrite",
    invoke: (
        binding: unknown,
        invocation: ToolCallReviewInvocation & ToolCallRewriteInvocation,
        ctx: ToolCallReviewContext & ToolCallRewriteContext,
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
            return await invoke(binding, decodeInvocation(input, kind), {
                signal,
                requestInterface: async (operation, payload) =>
                    await context.requestInterface(operation, payload),
            });
        },
    });
}

export const toolCallReviewSandboxCodec: ExtensionSandboxPointCodec = createToolCallCodec(
    review.id,
    "review",
    async (binding, invocation, context) =>
        encodeReviewResult(await (binding as ToolCallReviewBinding)(invocation, context)),
);

export const toolCallRewriteSandboxCodec: ExtensionSandboxPointCodec = createToolCallCodec(
    rewrite.id,
    "rewrite",
    async (binding, invocation, context) =>
        encodeToolCallValue(await (binding as ToolCallRewriteBinding)(invocation, context)),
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
    if (record.direction !== "inbound" && record.direction !== "outbound")
        throw new TypeError("ToolCall direction is invalid.");
    return Object.freeze({
        callId: readString(record.callId, "callId"),
        direction: record.direction,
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
    if (
        record.kind !== "call" &&
        record.kind !== "error" &&
        record.kind !== "progress" &&
        record.kind !== "result"
    )
        throw new TypeError("ToolCall kind is invalid.");
    const ctx = readRecord(record.context, "ToolCall context");
    return {
        context: {
            ...Input.compact({
                ctxId: readOptionalString(ctx.ctxId, "context.ctxId"),
                operationId: readOptionalString(ctx.operationId, "context.operationId"),
                requestId: readOptionalString(ctx.requestId, "context.requestId"),
                workspace: readOptionalString(ctx.workspace, "context.workspace"),
            }),
            instance: readString(ctx.instance, "context.instance"),
            source: readString(ctx.source, "context.source") as ToolCallContext["source"],
        },
        kind: record.kind,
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
            reason: readOptionalString(record.reason, "review reason"),
        }),
        decision: record.decision,
    };
}

function readOptionalString(value: unknown, field: string): string | undefined {
    return value === undefined ? undefined : readString(value, field);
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
