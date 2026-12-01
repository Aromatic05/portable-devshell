import {
    createRemoteError,
    contextErrorCodes,
    type ContextTransport,
    type ControlMcpContextMode,
    type JsonValue,
    type ContextExternalBinding,
    type ContextRecord,
} from "@portable-devshell/shared";

import { getMcpModePolicy, type McpModePolicy } from "../ModePolicy.js";

export interface McpContextRequestContext {
    principal: string;
    requestMeta?: Record<string, unknown>;
}

export interface McpResolvedContext {
    input: JsonValue;
    record: ContextRecord;
}

export interface McpContextSelector {
    readonly id: ControlMcpContextMode;
    readonly policy: McpModePolicy;
    readonly requiresExplicitContextId: boolean;
    bindings(
        requestContext: McpContextRequestContext,
    ): ContextExternalBinding[];
    resolve(
        contexts: Pick<ContextTransport, "resolve">,
        input: JsonValue,
        requestContext: McpContextRequestContext,
        options?: { touch?: boolean },
    ): Promise<McpResolvedContext>;
}

export function createMcpContextSelector(
    mode: ControlMcpContextMode = "explicit",
): McpContextSelector {
    return new UnifiedContextSelector(mode);
}

class UnifiedContextSelector implements McpContextSelector {
    readonly id: ControlMcpContextMode;
    readonly policy: McpModePolicy;
    readonly requiresExplicitContextId: boolean;

    constructor(mode: ControlMcpContextMode) {
        this.id = mode;
        this.policy = getMcpModePolicy(mode);
        this.requiresExplicitContextId = this.policy.requiresExplicitContextId;
    }

    bindings(
        requestContext: McpContextRequestContext,
    ): ContextExternalBinding[] {
        const kind = this.policy.externalBindingKind;
        if (kind === undefined) return [];
        const value = requestContext.requestMeta?.[kind];
        if (typeof value !== "string" || value.trim().length === 0)
            throw createRemoteError({
                code: contextErrorCodes.invalid,
                message: `This MCP endpoint requires the client to supply ${kind} metadata. Use the /explicit endpoint if your client does not supply it.`,
                retryable: false,
            });
        return [{ kind, value }];
    }

    async resolve(
        contexts: Pick<ContextTransport, "resolve">,
        input: JsonValue,
        requestContext: McpContextRequestContext,
        options: { touch?: boolean } = {},
    ): Promise<McpResolvedContext> {
        if (this.policy.stateless) {
            throw createRemoteError({
                code: contextErrorCodes.invalid,
                message: "Stateless MCP mode does not resolve a Context.",
                retryable: false,
            });
        }
        if (this.policy.requiresExplicitContextId) {
            const contextInput = readOptionalMcpContextInput(input);
            if (contextInput.ctxId === undefined)
                throw missingExplicitContext();
            return {
                input: contextInput.input,
                record: await contexts.resolve({
                    ctxId: contextInput.ctxId,
                    principal: requestContext.principal,
                    touch: options.touch !== false,
                }),
            };
        }
        const sanitizedInput = this.policy.stripClientCtxId
            ? stripMcpContextId(input)
            : input;
        return {
            input: sanitizedInput,
            record: await contexts.resolve({
                externalBindings: this.bindings(requestContext),
                principal: requestContext.principal,
                touch: options.touch !== false,
            }),
        };
    }
}

export function stripMcpContextId(value: JsonValue): JsonValue {
    if (!isRecord(value) || !("ctxId" in value)) return value;
    const { ctxId: _ctxId, ...visible } = value;
    return visible;
}

export function readMcpContextInput(input: JsonValue): {
    ctxId: string;
    input: JsonValue;
} {
    const context = readOptionalMcpContextInput(input);
    if (context.ctxId === undefined) throw missingExplicitContext();
    return { ctxId: context.ctxId, input: context.input };
}

export function readOptionalMcpContextInput(input: JsonValue): {
    ctxId?: string;
    input: JsonValue;
} {
    if (!isRecord(input) || input.ctxId === undefined) return { input };
    if (typeof input.ctxId !== "string" || input.ctxId.trim().length === 0) {
        throw createRemoteError({
            code: contextErrorCodes.invalid,
            message: "ctxId must be a non-empty Context ID.",
            retryable: false,
        });
    }
    const { ctxId, ...toolInput } = input;
    return { ctxId: ctxId.trim(), input: toolInput };
}

function missingExplicitContext() {
    return createRemoteError({
        code: contextErrorCodes.invalid,
        message:
            "No Context is referenced by this request. Call environ_info with workspace or provide ctxId.",
        retryable: false,
    });
}

function isRecord(
    value: JsonValue | undefined,
): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
