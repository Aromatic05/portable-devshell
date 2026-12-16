import {
    createRemoteError,
    controlErrorCodes,
    type AuthExplainRequest,
    type JsonValue,
} from "@portable-devshell/shared";

export function readAuthExplainInput(payload?: JsonValue): AuthExplainRequest {
    if (!isRecord(payload)) {
        throw invalid("auth.explain requires { path, method }.");
    }
    const path = typeof payload.path === "string" ? payload.path.trim() : "";
    const method = typeof payload.method === "string" ? payload.method.trim() : "";
    if (path.length === 0 || method.length === 0) {
        throw invalid("auth.explain requires non-empty path and method.");
    }
    if (payload.as !== undefined) {
        if (typeof payload.as !== "string" || payload.as.trim().length === 0) {
            throw invalid("auth.explain optional 'as' target must be a non-empty string.");
        }
        return { as: payload.as.trim(), method, path };
    }
    return { method, path };
}

export function readMcpApprovalId(payload?: JsonValue): string {
    if (
        !isRecord(payload) ||
        typeof payload.approvalId !== "string" ||
        payload.approvalId.length === 0
    ) {
        throw invalid("mcp.decideApproval requires approvalId.");
    }
    return payload.approvalId;
}

export function readMcpApprovalDecision(
    payload?: JsonValue,
): "approve" | "deny" {
    if (
        !isRecord(payload) ||
        (payload.decision !== "approve" && payload.decision !== "deny")
    ) {
        throw invalid("mcp.decideApproval requires decision approve or deny.");
    }
    return payload.decision;
}

function isRecord(
    value: JsonValue | undefined,
): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(message: string) {
    return createRemoteError({
        code: controlErrorCodes.invalidTarget,
        message,
        retryable: false,
    });
}
