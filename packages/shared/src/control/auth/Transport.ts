import { bindObjectPath } from "../../client/Object.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type { AuthExplainRequest, AuthExplainResult, AuthStatus, OAuthApprovalDecision, OAuthApprovalRequest } from "./Model.js";

export interface AuthTransport {
    decideApproval(approvalId: string, decision: OAuthApprovalDecision): Promise<OAuthApprovalRequest>;
    explain(input: AuthExplainRequest, signal?: AbortSignal): Promise<AuthExplainResult>;
    listApprovals(signal?: AbortSignal): Promise<OAuthApprovalRequest[]>;
    status(signal?: AbortSignal): Promise<AuthStatus>;
}

export function createAuthTransport(endpoint: Endpoint): AuthTransport {
    const obj = bindObjectPath(endpoint, "/control/auth");
    return {
        decideApproval: (approvalId, decision) => obj.invoke("decideApproval", { approvalId, decision }),
        explain: (input, signal) => obj.invoke(
            "explain",
            { ...(input.as === undefined ? {} : { as: input.as }), method: input.method, path: input.path },
            { signal },
        ),
        listApprovals: (signal) => obj.invoke("listApprovals", undefined, { signal }),
        status: (signal) => obj.invoke("status", undefined, { signal }),
    };
}
