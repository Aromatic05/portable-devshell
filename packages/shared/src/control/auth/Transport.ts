import { createObjectClient } from "../../client/Object.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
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
    const objects = createObjectClient(endpoint);
    return {
        decideApproval: (approvalId, decision) =>
            objects.invoke<OAuthApprovalRequest>("/control/auth", "decideApproval", {
                approvalId,
                decision,
            }),
        explain: (input, signal) =>
            objects.invoke<AuthExplainResult>(
                "/control/auth",
                "explain",
                {
                    ...(input.as === undefined ? {} : { as: input.as }),
                    method: input.method,
                    path: input.path,
                },
                { signal },
            ),
        listApprovals: (signal) =>
            objects.invoke<OAuthApprovalRequest[]>(
                "/control/auth",
                "listApprovals",
                undefined,
                { signal },
            ),
        status: (signal) =>
            objects.invoke<AuthStatus>("/control/auth", "status", undefined, {
                signal,
            }),
    };
}
