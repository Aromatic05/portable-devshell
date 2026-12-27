import type { SuggestedPermissionRule } from "../Permissions.js";
import type {
    ApprovalDecision,
    ApprovalSource,
    ApprovalStatus,
    AttachmentRecord,
    JsonValue,
} from "./Primitives.js";

export interface ApprovalRecord {
    id: string;
    threadId: string;
    threadPath: string;
    turnId?: string;
    source: ApprovalSource;
    toolName: string;
    summary: string;
    input?: JsonValue;
    readonly suggestedRule?: SuggestedPermissionRule;
    status: ApprovalStatus;
    decision?: ApprovalDecision;
    reason?: string;
    createdAt: string;
    resolvedAt?: string;
}

export type UserQuestionStatus = "pending" | "answered" | "cancelled";

export interface UserQuestionOption {
    readonly id: string;
    readonly label: string;
    readonly description?: string;
}

export interface UserQuestionRecord {
    readonly id: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly source: ApprovalSource;
    readonly prompt: string;
    readonly header?: string;
    readonly options?: readonly UserQuestionOption[];
    readonly multiSelect?: boolean;
    readonly allowFreeText?: boolean;
    readonly status: UserQuestionStatus;
    readonly selectedOptionIds?: readonly string[];
    readonly answer?: string;
    readonly answerAttachments?: readonly AttachmentRecord[];
    readonly createdAt: string;
    readonly resolvedAt?: string;
}
