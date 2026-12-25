export function renderToolCall(instance: string, toolName: string): string {
    return `instance: ${instance}\ntool: ${toolName}\n`;
}

import { CliArgs } from "../Args.js";
import type { ApprovalRequest, JsonValue, ToolCallRecord } from "@portable-devshell/shared";

interface CommandResultLike {
    exitCode: number | null;
    stderr: string;
    stdout: string;
}

export function renderToolResult(result: JsonValue): string {
    if (!isCommandResult(result)) {
        return `${JSON.stringify(result, null, 2)}\n`;
    }

    const sections = [`exitCode: ${result.exitCode}`];

    if (result.stdout.length > 0) {
        sections.push(`stdout:\n${result.stdout.replace(/\n$/u, "")}`);
    }

    if (result.stderr.length > 0) {
        sections.push(`stderr:\n${result.stderr.replace(/\n$/u, "")}`);
    }

    return `${sections.join("\n")}\n`;
}

function isCommandResult(value: JsonValue): value is JsonValue & CommandResultLike {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }

    const candidate = value as Record<string, JsonValue>;
    return (
        (typeof candidate.exitCode === "number" || candidate.exitCode === null) &&
        typeof candidate.stdout === "string" &&
        typeof candidate.stderr === "string"
    );
}

import { CliRenderError } from "../../app/Failure.js";
import type { CliParsedCommand } from "../Parse.js";
import { renderCliTopicUsage } from "../Usage.js";

export function parseApprovalCommand(argv: readonly string[]): CliParsedCommand {
    switch (argv[0]) {
        case "help":
        case "--help":
        case "-h":
            return CliArgs.expectNoExtra(argv, { kind: "help", topic: "approval" });
        case "list":
            return expectApprovalInstance(argv, "approval.list");
        case "show":
            if (argv.length !== 3)
                throw CliRenderError.usage("approval show requires <instance> <approvalId>");
            return {
                approvalId: CliArgs.required(argv[2], "approvalId is required"),
                instance: CliArgs.required(argv[1], "instance name is required"),
                kind: "approval.show",
            };
        case "approve":
        case "deny":
            if (argv.length < 3)
                throw CliRenderError.usage(`approval ${argv[0]} requires <instance> <approvalId>`);
            return {
                approvalId: CliArgs.required(argv[2], "approvalId is required"),
                decision: argv[0],
                instance: CliArgs.required(argv[1], "instance name is required"),
                kind: "approval.decide",
                ...parseApprovalOptions(argv.slice(3)),
            };
        default:
            throw CliRenderError.usage(
                `${`Unknown approval command: ${argv[0] ?? ""}`.trim()}\n\n${renderCliTopicUsage("approval")}`,
            );
    }
}

export function parseToolCommand(argv: readonly string[]): CliParsedCommand {
    if (argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h")
        return CliArgs.expectNoExtra(argv, { kind: "help", topic: "tool" });
    if (argv[0] !== "calls" || argv.length < 2)
        throw CliRenderError.usage(
            `tool calls requires <instance> [callId] [--limit <n>] [--before <callId>] [--after <callId>]\n\n${renderCliTopicUsage("tool")}`,
        );
    let offset = 2;
    const callId =
        argv[2] !== undefined && !argv[2].startsWith("--")
            ? CliArgs.required(argv[2], "callId is required")
            : undefined;
    if (callId !== undefined) offset += 1;
    const options = parseToolCallOptions(argv.slice(offset));
    if (
        callId !== undefined &&
        (options.after !== undefined || options.before !== undefined || options.limit !== undefined)
    )
        throw CliRenderError.usage(
            "tool calls does not accept pagination options with an exact callId",
        );
    return {
        ...(callId === undefined ? {} : { callId }),
        instance: CliArgs.required(argv[1], "instance name is required"),
        kind: "tool.calls",
        ...options,
    };
}
function parseToolCallOptions(argv: readonly string[]): {
    after?: string;
    before?: string;
    limit?: number;
} {
    let after, before, limit: number | undefined;
    for (let i = 0; i < argv.length; i += 2) {
        const option = argv[i],
            value = argv[i + 1];
        if (
            value === undefined ||
            (option !== "--after" && option !== "--before" && option !== "--limit")
        )
            throw CliRenderError.usage(
                "tool calls options are --limit <n>, --before <callId>, or --after <callId>",
            );
        if (option === "--after") after = CliArgs.required(value, "after callId is required");
        else if (option === "--before")
            before = CliArgs.required(value, "before callId is required");
        else {
            const parsed = Number(value);
            if (!Number.isSafeInteger(parsed) || parsed < 1)
                throw CliRenderError.usage("tool calls --limit requires a positive integer");
            limit = parsed;
        }
    }
    return {
        ...(after === undefined ? {} : { after }),
        ...(before === undefined ? {} : { before }),
        ...(limit === undefined ? {} : { limit }),
    };
}
function parseApprovalOptions(argv: readonly string[]): {
    policyPatchSource?: string;
    reason?: string;
    remember?: boolean;
} {
    let policyPatchSource: string | undefined,
        reason: string | undefined,
        remember = false;
    for (let i = 0; i < argv.length; i += 1) {
        const option = argv[i]!;
        if (option === "--remember") {
            remember = true;
            continue;
        }
        const value = argv[i + 1];
        if ((option !== "--reason" && option !== "--policy-patch") || value === undefined)
            throw CliRenderError.usage(
                "approval options are --reason <text>, --remember, or --policy-patch <json>",
            );
        if (option === "--reason") reason = CliArgs.required(value, "reason is required");
        else policyPatchSource = CliArgs.required(value, "policy patch source is required");
        i += 1;
    }
    return {
        ...(policyPatchSource === undefined ? {} : { policyPatchSource }),
        ...(reason === undefined ? {} : { reason }),
        ...(remember ? { remember: true } : {}),
    };
}
function expectApprovalInstance(argv: readonly string[], kind: "approval.list"): CliParsedCommand {
    if (argv.length > 2) throw CliRenderError.usage("approval list accepts at most one <instance>");
    return argv[1] === undefined
        ? { kind }
        : { instance: CliArgs.required(argv[1], "instance name is required"), kind };
}
import type { CliDispatchContext } from "../Dispatch.js";
export async function executeToolCommand(
    command: CliParsedCommand,
    context: CliDispatchContext,
): Promise<boolean> {
    switch (command.kind) {
        case "approval.list": {
            const approvals =
                command.instance === undefined
                    ? await listAllApprovals(context)
                    : await context.clients.approval(command.instance).list();
            context.writeRecords(approvals, renderApprovalList(approvals));
            return true;
        }
        case "approval.show": {
            const result = await context.clients.approval(command.instance).get(command.approvalId);
            context.writeValue(result, renderApprovalDetail(result));
            return true;
        }
        case "approval.decide": {
            const policyPatch =
                command.policyPatchSource === undefined
                    ? undefined
                    : await context.readJson(command.policyPatchSource, "approval policy patch");
            const result = await context.clients
                .approval(command.instance)
                .decide(command.approvalId, command.decision, {
                    ...(policyPatch === undefined ? {} : { policyPatch }),
                    ...(command.reason === undefined ? {} : { reason: command.reason }),
                    ...(command.remember === undefined ? {} : { remember: command.remember }),
                });
            context.writeValue(result, renderApprovalDetail(result));
            return true;
        }
        case "tool.calls": {
            const calls = await context.clients.tool(command.instance).listCalls(
                command.callId === undefined
                    ? {
                          ...(command.after === undefined ? {} : { after: command.after }),
                          ...(command.before === undefined ? {} : { before: command.before }),
                          limit: command.limit ?? 200,
                      }
                    : { callIds: [command.callId], limit: 1 },
            );
            context.writeRecords(calls, renderToolCallList(calls));
            return true;
        }
        case "instance.call": {
            const input = await context.readJson(command.inputSource, "tool input");
            const result = await context.clients
                .tool(command.instance)
                .call(command.toolName, input, command.workspace);
            context.writeValue(
                result,
                renderToolCall(command.instance, command.toolName) + renderToolResult(result),
            );
            return true;
        }
        default:
            return false;
    }
}

async function listAllApprovals(context: CliDispatchContext): Promise<ApprovalRequest[]> {
    const instances = await context.clients.instance.list();
    const settled = await Promise.allSettled(
        instances.map((entry) => context.clients.approval(entry.name).list()),
    );
    const approvals: ApprovalRequest[] = [];
    const failed: Array<{ error: unknown; name: string }> = [];
    for (let i = 0; i < settled.length; i += 1) {
        const result = settled[i]!;
        if (result.status === "fulfilled") approvals.push(...result.value);
        else failed.push({ error: result.reason, name: instances[i]!.name });
    }
    if (instances.length > 0 && failed.length === instances.length) throw failed[0]!.error;
    if (failed.length > 0) {
        context.stderr.write(
            `warning: failed to list approvals for ${failed.map((f) => f.name).join(", ")}\n`,
        );
    }
    return approvals;
}

function renderApprovalList(approvals: readonly ApprovalRequest[]): string {
    return approvals.length === 0
        ? "no approvals\n"
        : `${approvals
              .map((a) =>
                  [
                      a.approvalId,
                      a.instance ?? "-",
                      a.status ?? "-",
                      a.riskLevel ?? "-",
                      a.toolName ?? "-",
                      a.reason ?? "",
                  ]
                      .join("\t")
                      .trimEnd(),
              )
              .join("\n")}\n`;
}

function renderApprovalDetail(a: ApprovalRequest): string {
    const decision =
        a.decision === undefined
            ? undefined
            : `${a.decision.decision} (${a.decision.decidedBy}, ${a.decision.decidedAt})`;
    const pairs: ReadonlyArray<readonly [string, string | undefined]> = [
        ["approvalId", a.approvalId],
        ["instance", a.instance],
        ["callId", a.callId],
        ["tool", a.toolName],
        ["status", a.status],
        ["risk", a.riskLevel],
        ["source", a.source],
        ["workspace", a.workspace],
        ["reason", a.reason],
        ["createdAt", a.createdAt],
        ["expiresAt", a.expiresAt],
        ["input", a.inputSummary],
        ["decision", decision],
        ["decisionReason", a.decision?.reason],
    ];
    return `${pairs.flatMap(([k, v]) => (v === undefined ? [] : [`${k}: ${v}`])).join("\n")}\n`;
}

function renderToolCallList(calls: readonly ToolCallRecord[]): string {
    return calls.length === 0
        ? "no tool calls\n"
        : `${calls
              .map((c) =>
                  [
                      c.callId,
                      c.toolName ?? "-",
                      c.status ?? "-",
                      c.startedAt ?? "-",
                      c.workspace ?? "",
                  ]
                      .join("\t")
                      .trimEnd(),
              )
              .join("\n")}\n`;
}
