import {
    statelessMcpContextId,
    type ApprovalRequest,
    type ToolCallRecord,
    Format,
} from "@portable-devshell/shared";

import type { BoxModel } from "../../../../layout/Box.js";
import { type TuiAppState } from "../../../../state/store/Model.js";
import type { TuiDomainReader } from "../../../../app/control/Reader.js";
import { auditInputSummary, auditOutputSummary, resolveAuditOutput } from "./projection/Detail.js";
import { compactSummary, formatField, makeBox, toolCallStatus } from "../../Support.js";
import { findAuditContext, type TuiAuditContextKey } from "../../../../state/route/Audit.js";

export function buildAuditContextBoxes(
    state: TuiAppState,
    reader: TuiDomainReader,
    instance: string,
    key: TuiAuditContextKey,
): BoxModel[] {
    const context = findAuditContext(reader, instance, key);
    if (context === undefined) return [];
    const history = reader.toolCalls.context;
    const scopedHistory =
        key.kind === "context" && history?.instance === instance && history.ctxId === key.ctxId
            ? history
            : undefined;

    return [
        ...context.calls.map((call) => ({
            at: call.startedAt,
            box: callBox(state, reader, instance, key, call),
        })),
        ...context.approvals.map((approval) => ({
            at: approval.createdAt,
            box: approvalBox(state, instance, approval),
        })),
    ]
        .sort((left, right) => right.at.localeCompare(left.at))
        .map((entry) => entry.box)
        .concat(
            scopedHistory?.loading && scopedHistory.calls.length === 0
                ? [
                      makeBox(state, "audit", instance, {
                          id: "audit-context-loading",
                          title: "Loading Context Tool Calls…",
                          summaryLines: ["Reading scoped history"],
                          detailLines: [],
                      }),
                  ]
                : [],
            scopedHistory?.failure === undefined
                ? []
                : [
                      makeBox(state, "audit", instance, {
                          id: "audit-context-error",
                          title: "Context Tool Calls unavailable",
                          summaryLines: ["r retry"],
                          detailLines: [scopedHistory.failure.message],
                          status: "failed",
                      }),
                  ],
            scopedHistory?.historyBefore === undefined || scopedHistory.historyExhausted
                ? []
                : [
                      makeBox(state, "audit", instance, {
                          id: "audit-context-older",
                          title: "Older Tool Calls",
                          summaryLines: [`${scopedHistory.calls.length} loaded`, "l load older"],
                          detailLines: [],
                      }),
                  ],
        );
}

function callBox(
    state: TuiAppState,
    reader: TuiDomainReader,
    instance: string,
    key: TuiAuditContextKey,
    call: ToolCallRecord,
): BoxModel {
    const output = resolveAuditOutput(call.output, reader.runtime(instance).logs, call.callId);
    return makeBox(state, "audit", instance, {
        detailLines: [
            formatField(
                "Context",
                key.kind === "unscoped"
                    ? "unscoped"
                    : key.ctxId === statelessMcpContextId
                      ? "stateless"
                      : key.ctxId,
            ),
            formatField("Call", call.callId),
            formatField("Tool", call.toolName),
            formatField("Status", call.status),
            formatField("Started", call.startedAt),
            formatField("Completed", call.completedAt ?? "-"),
            formatField("Duration", duration(call)),
            formatField("Workspace", call.workspace ?? "-"),
            formatField("Operation", call.requestId ?? "-"),
            {
                id: "input",
                text: formatField("Input", auditInputSummary(call.input, call.inputSummary)),
            },
            {
                id: "output",
                text: formatField("Output", auditOutputSummary(output)),
            },
            ...(call.error === undefined ? [] : [formatField("Error", call.error)]),
        ],
        id: `audit-call:${call.callId}`,
        searchText: `${call.toolName} ${call.status} ${call.callId} workspace ${call.workspace ?? ""}`,
        status: toolCallStatus(call),
        summaryLines: [
            compactSummary(
                ["status", call.status],
                ["workspace", Format.workspaceName(call.workspace)],
                ["duration", duration(call)],
            ),
        ],
        title: `${call.toolName} · ${Format.workspaceName(call.workspace)}`,
    });
}

function approvalBox(state: TuiAppState, instance: string, approval: ApprovalRequest): BoxModel {
    return makeBox(state, "audit", instance, {
        detailLines: [
            formatField("Approval", approval.approvalId),
            formatField("Tool", approval.toolName),
            formatField("Risk", approval.riskLevel),
            formatField("Workspace", approval.workspace ?? "-"),
            formatField("Reason", approval.reason),
            {
                id: `approval.open:${approval.approvalId}`,
                text: "[ Review ]",
                tone: "accent",
            },
        ],
        id: `approval-${approval.approvalId}`,
        searchText: `status ${approval.status} risk ${approval.riskLevel} source ${approval.source} tool ${approval.toolName} ${approval.approvalId} workspace ${approval.workspace ?? ""}`,
        severity: approval.riskLevel === "high" ? "danger" : "warning",
        status: approval.status === "pending" ? "pending" : "normal",
        summaryLines: [
            compactSummary(
                ["approval", approval.status],
                ["risk", approval.riskLevel],
                ["workspace", Format.workspaceName(approval.workspace)],
            ),
        ],
        title: `Approval · ${approval.toolName} · ${Format.workspaceName(approval.workspace)}`,
    });
}

function duration(call: ToolCallRecord): string {
    if (call.completedAt === undefined) return "running";
    const milliseconds = Date.parse(call.completedAt) - Date.parse(call.startedAt);
    return Number.isFinite(milliseconds) && milliseconds >= 0 ? `${milliseconds}ms` : "-";
}
