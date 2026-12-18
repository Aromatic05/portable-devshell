import { createObjectTransport } from "../../client/Object.js";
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
    explain(input: AuthExplainRequest, signal?: AbortSignal): Promise<AuthExplainResult>;
    listApprovals(signal?: AbortSignal): Promise<OAuthApprovalRequest[]>;
    status(signal?: AbortSignal): Promise<AuthStatus>;
}

export const createAuthTransport = (endpoint: Endpoint): AuthTransport =>
    createObjectTransport(endpoint, "/control/auth", {
        decideApproval: ["approvalId", "decision"],
        explain: "passthrough",
        listApprovals: "none",
        status: "none",
    });
