import { Errors, Input, type AuthExplainRequest, type JsonValue } from "@portable-devshell/shared";

export function readAuthExplainInput(payload?: JsonValue): AuthExplainRequest {
    if (!Input.isRecord(payload)) {
        throw Errors.invalidTarget("auth.explain requires { path, method }.");
    }
    const path = typeof payload.path === "string" ? payload.path.trim() : "";
    const method = typeof payload.method === "string" ? payload.method.trim() : "";
    if (path.length === 0 || method.length === 0) {
        throw Errors.invalidTarget("auth.explain requires non-empty path and method.");
    }
    if (payload.as !== undefined) {
        if (typeof payload.as !== "string" || payload.as.trim().length === 0) {
            throw Errors.invalidTarget(
                "auth.explain optional 'as' target must be a non-empty string.",
            );
        }
        return { as: payload.as.trim(), method, path };
    }
    return { method, path };
}

export function readMcpApprovalId(payload?: JsonValue): string {
    if (
        !Input.isRecord(payload) ||
        typeof payload.approvalId !== "string" ||
        payload.approvalId.length === 0
    ) {
        throw Errors.invalidTarget("mcp.decideApproval requires approvalId.");
    }
    return payload.approvalId;
}

export function readMcpApprovalDecision(payload?: JsonValue): "approve" | "deny" {
    if (
        !Input.isRecord(payload) ||
        (payload.decision !== "approve" && payload.decision !== "deny")
    ) {
        throw Errors.invalidTarget("mcp.decideApproval requires decision approve or deny.");
    }
    return payload.decision;
}
