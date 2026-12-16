import { CONTROL_HOST } from "../../client/Control.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import { createPortClient } from "../../transport/endpoint/PortClient.js";
import type {
    AuthExplainRequest,
    AuthExplainResult,
    AuthStatus,
    OAuthApprovalDecision,
    OAuthApprovalRequest,
} from "./Model.js";

export interface AuthTransport {
    decideApproval(
        approvalId: string,
        decision: OAuthApprovalDecision,
    ): Promise<OAuthApprovalRequest>;
    explain(
        input: AuthExplainRequest,
        signal?: AbortSignal,
    ): Promise<AuthExplainResult>;
    listApprovals(signal?: AbortSignal): Promise<OAuthApprovalRequest[]>;
    status(signal?: AbortSignal): Promise<AuthStatus>;
}

export function createAuthTransport(endpoint: Endpoint): AuthTransport {
    const port = createPortClient(endpoint, CONTROL_HOST, "auth");
    return {
        decideApproval: (approvalId, decision) =>
            port.request<OAuthApprovalRequest>("decideApproval", {
                approvalId,
                decision,
            }),
        explain: (input, signal) =>
            port.request<AuthExplainResult>(
                "explain",
                {
                    ...(input.as === undefined ? {} : { as: input.as }),
                    method: input.method,
                    path: input.path,
                },
                signal,
            ),
        listApprovals: (signal) =>
            port.request<OAuthApprovalRequest[]>("listApprovals", undefined, signal),
        status: (signal) => port.request<AuthStatus>("status", undefined, signal),
    };
}
