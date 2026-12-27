import type { JsonValue, RunState } from "./domain/Primitives.js";
import type { StepItem, ToolCallStepItem, TurnRecord } from "./domain/Transcript.js";
import type { ThreadBackgroundItem, ThreadBackgroundStatus } from "./protocol/Snapshots.js";

const ACTIVE_STATES = new Set<string>([
    "queued",
    "starting",
    "running",
    "waiting_approval",
    "settling",
]);
const TERM_SUB_ACTIONS = new Set(["kill", "kill_all", "terminate", "cancel", "stop"]);
const SWARM_NON_SPAWN = new Set(["status", "models", "kill", "title", "model"]);
const WAIT_TOOLS = new Set([
    "event_wait",
    "wait_event",
    "wait_for_event",
    "wait",
    "wait_agent",
    "subagent.wait",
    "subagent.wait_agent",
    "agent_poll",
    "taskoutput",
    "sleep",
]);
const WAIT_SUBAGENT_REPORT_TOOLS = new Set([
    "wait",
    "wait_agent",
    "subagent.wait",
    "subagent.wait_agent",
]);
const ASYNC_SUB_TOOLS = new Set([
    "invoke_subagent",
    "swarm",
    "spawn_agent",
    "subagent.spawn_agent",
    "subagent.spawn",
]);
const SUBAGENT_INTERACT_TOOLS = new Set([
    "subagent.send_input",
    "subagent.interact",
    "subagent.followup_task",
    "subagent.send_message",
    "subagent.resume_agent",
    "send_input",
    "followup_task",
    "resume_agent",
]);
const SYNC_SUB_TOOLS = new Set(["agent", "task"]);
const TOOL_CALL_PROXY_RE = /^tool_call(?:\s*->\s*(.+))?$/iu;
const CONV_ID_RE =
    /(?:"(?:conversationId|conversation_id|agentId|agent_id)"\s*:\s*"([^"]+)"|\b(?:conversationId|conversation_id|agentId|agent_id)\s*[:=]\s*["']?([A-Za-z0-9_./:-]*[A-Za-z0-9_/-])["']?)/u;
const ASYNC_SUB_OUTPUT_RE = /\bAsync agent launched\b|\bworking in the background\b/iu;
const TASK_ID_RE =
    /(?:<task-id>\s*([A-Za-z0-9_./:-]+)\s*<\/task-id>|(?:Command running in background with ID|task\s+id|TaskId|taskId|task_id)["']?\s*[:=]\s*["']?([A-Za-z0-9_./-]*[A-Za-z0-9_/-])|\btask=([A-Za-z0-9_./-]*[A-Za-z0-9_/-]))/iu;
const SCHEDULE_ID_RE =
    /(?:"(?:job_?id|cron_?id|schedule_?id|id)"\s*:\s*"([^"]+)"|\b(?:job_?id|cron_?id|schedule_?id|id)\s*[:=]\s*["']?([A-Za-z0-9_.-]*[A-Za-z0-9_-])["']?)/iu;
const BG_CMD_OUTPUT_RE =
    /^(?:Tool is running as a background task|Command is running as a background task|Command running in background with ID|Background task with task id)\b/imu;
const TASK_DONE_OUTPUT_RE =
    /\bstatus\s*[:=]\s*(?:done|exited|completed|failed|cancelled|killed)\b/iu;
const WAIT_SUBAGENT_STATUS_RE =
    /^\s*([A-Za-z0-9_./:-]+)\s*\((completed|errored|failed|shutdown|not_found)\)/gimu;
const TASK_NOTIFICATION_XML_RE = /<task-notification\b[^>]*>([\s\S]*?)<\/task-notification>/giu;
const TASK_NOTICE_LINE_RE = /^Task\s+([A-Za-z0-9_./:-]+)\s*\(([^)]+)\)/gimu;
const TASK_FAIL_STATUS_RE = /^(?:failed|killed|error|errored|cancelled|canceled|stopped)$/iu;
const TASK_DONE_STATUS_RE = /^(?:completed|done|succeeded|success|finished|exited)$/iu;
const isObj = (v: unknown): v is Record<string, JsonValue> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
const pickStr = (input: JsonValue | undefined, keys: readonly string[]): string | undefined => {
    if (!isObj(input)) return undefined;
    for (const k of keys) {
        const v = input[k];
        if (typeof v === "string" && v.trim()) return v.trim();
    }
    return undefined;
};
const pickIdStr = (input: JsonValue | undefined, keys: readonly string[]): string | undefined => {
    if (!isObj(input)) return undefined;
    for (const k of keys) {
        const v = input[k];
        if (typeof v === "string" && v.trim()) return v.trim();
        if (typeof v === "number" && Number.isFinite(v)) return String(v);
    }
    return undefined;
};
const pickBool = (input: JsonValue | undefined, keys: readonly string[]): boolean =>
    isObj(input) && keys.some((k) => input[k] === true);
const pickNum = (input: JsonValue | undefined, keys: readonly string[]): number | undefined => {
    if (!isObj(input)) return undefined;
    for (const k of keys) {
        const v = input[k];
        if (typeof v === "number" && Number.isFinite(v)) return v;
    }
    return undefined;
};
const extractTaskId = (text: string): string | undefined => {
    const m = TASK_ID_RE.exec(text);
    return m?.[1] ?? m?.[2] ?? m?.[3];
};
const extractScheduleId = (text: string): string | undefined => {
    const direct = extractTaskId(text);
    if (direct) return direct;
    const m = SCHEDULE_ID_RE.exec(text);
    return m?.[1] ?? m?.[2];
};
const extractConvId = (text: string): string | undefined => {
    const m = CONV_ID_RE.exec(text);
    return m?.[1] ?? m?.[2];
};
const cleanAgentPathLabel = (agentPath: string): string | undefined => {
    const cleaned = agentPath
        .trim()
        .replace(/^\/?root\//iu, "")
        .replace(/^\/+/u, "")
        .trim();
    return cleaned || undefined;
};
function collectReceiverAgentIds(input: JsonValue | undefined): string[] {
    if (!isObj(input)) return [];
    const out: string[] = [];
    for (const k of ["receiverAgents", "receiver_agents"]) {
        const raw = input[k];
        if (!Array.isArray(raw)) continue;
        for (const entry of raw) {
            if (typeof entry === "string" && entry.trim()) out.push(entry.trim());
            else if (isObj(entry)) {
                const id = pickIdStr(entry, [
                    "threadId",
                    "thread_id",
                    "agentThreadId",
                    "agent_thread_id",
                    "id",
                ]);
                if (id) out.push(id);
            }
        }
    }
    return out;
}
function extractReceiverId(input: JsonValue | undefined): string | undefined {
    if (!isObj(input)) return undefined;
    const direct = pickIdStr(input, [
        "agentThreadId",
        "agent_thread_id",
        "receiverThreadId",
        "receiver_thread_id",
    ]);
    if (direct) return direct;
    for (const k of ["receiverThreadIds", "receiver_thread_ids"]) {
        const arr = input[k];
        if (Array.isArray(arr) && typeof arr[0] === "string" && arr[0].trim()) return arr[0].trim();
    }
    return collectReceiverAgentIds(input)[0];
}
function extractAgentFallbackLabel(input: JsonValue | undefined): string | undefined {
    if (!isObj(input)) return undefined;
    for (const k of ["receiverAgents", "receiver_agents"]) {
        const raw = input[k];
        if (!Array.isArray(raw)) continue;
        const first = raw[0];
        if (isObj(first)) {
            const lbl = pickStr(first, [
                "role",
                "agentRole",
                "agent_role",
                "nickname",
                "name",
                "taskName",
                "task_name",
            ]);
            if (lbl) return lbl;
            const path = pickStr(first, ["agentPath", "agent_path", "path"]);
            if (path) return cleanAgentPathLabel(path);
        }
    }
    const path = pickStr(input, ["agentPath", "agent_path"]);
    return path ? cleanAgentPathLabel(path) : undefined;
}
interface TaskNotificationSignal {
    readonly idx: number;
    readonly taskId?: string;
    readonly toolUseId?: string;
    readonly status: "done" | "failed";
}
function parseTaskNotificationsFromText(idx: number, text: string): TaskNotificationSignal[] {
    const out: TaskNotificationSignal[] = [];
    if (text.includes("<task-notification")) {
        for (const m of text.matchAll(TASK_NOTIFICATION_XML_RE)) {
            const body = m[1] ?? "";
            const taskId = /<task-id\b[^>]*>\s*([^<\s]+)\s*<\/task-id>/iu.exec(body)?.[1]?.trim();
            const toolUseId = /<tool-use-id\b[^>]*>\s*([^<\s]+)\s*<\/tool-use-id>/iu
                .exec(body)?.[1]
                ?.trim();
            const rawStatus = /<status\b[^>]*>\s*([^<\s]+)\s*<\/status>/iu.exec(body)?.[1]?.trim();
            if (!taskId && !toolUseId) continue;
            let status: "done" | "failed" | undefined;
            if (!rawStatus || TASK_DONE_STATUS_RE.test(rawStatus)) status = "done";
            else if (TASK_FAIL_STATUS_RE.test(rawStatus)) status = "failed";
            if (status) out.push({ idx, taskId, toolUseId, status });
        }
    }
    for (const m of text.matchAll(TASK_NOTICE_LINE_RE)) {
        const taskId = m[1]?.trim();
        const rawStatus = m[2]?.trim();
        if (!taskId || !rawStatus) continue;
        if (TASK_FAIL_STATUS_RE.test(rawStatus)) out.push({ idx, taskId, status: "failed" });
        else if (TASK_DONE_STATUS_RE.test(rawStatus)) out.push({ idx, taskId, status: "done" });
    }
    return out;
}
function stripPrefix(name: string): string {
    const trimmed = name.trim();
    let afterMcp = trimmed;
    if (trimmed.startsWith("mcp__")) {
        const dunder = trimmed.lastIndexOf("__");
        if (dunder > 4) afterMcp = trimmed.slice(dunder + 2);
    } else if (trimmed.startsWith("mcp_")) {
        const dsIdx = trimmed.indexOf("_ds_", 4);
        if (dsIdx >= 4) afterMcp = trimmed.slice(dsIdx + 1);
        else {
            const single = /^mcp_[^_]+_(.+)$/u.exec(trimmed);
            if (single?.[1]) afterMcp = single[1];
        }
    }
    const colon = afterMcp.lastIndexOf(":");
    const afterColon = colon >= 0 ? afterMcp.slice(colon + 1) : afterMcp;
    const dot = afterColon.lastIndexOf(".");
    const leaf =
        dot > 0 && !afterColon.toLowerCase().startsWith("subagent.")
            ? afterColon.slice(dot + 1)
            : afterColon;
    return leaf.startsWith("ds_") ? leaf.slice(3) : leaf;
}
function normalizeTool(item: ToolCallStepItem) {
    let rawName = item.toolName.trim();
    let input = item.input;
    const arrowIdx = rawName.indexOf("->");
    const headBase = stripPrefix(arrowIdx >= 0 ? rawName.slice(0, arrowIdx) : rawName);
    const tcMatch = TOOL_CALL_PROXY_RE.exec(
        arrowIdx >= 0 ? `${headBase} -> ${rawName.slice(arrowIdx + 2)}` : headBase,
    );
    if (tcMatch) {
        const innerName =
            tcMatch[1]?.trim() ||
            (isObj(input) ? pickStr(input, ["name", "tool", "toolName"]) : undefined);
        if (innerName) {
            rawName = innerName;
            if (isObj(input)) {
                const innerArgs = input.arguments ?? input.Arguments ?? input.input;
                if (innerArgs !== undefined) input = innerArgs;
            }
        }
    }
    const paren = /^(.+?)\s*\(([^)]+)\)\s*$/u.exec(rawName);
    const hint = paren?.[1] ? paren[2]?.trim() || undefined : undefined;
    if (paren?.[1]) rawName = paren[1].trim();
    return { base: stripPrefix(rawName).toLowerCase(), hint, input };
}
function formatWaitLabel(input: JsonValue | undefined, fallback: string): string {
    const direct = pickStr(input, ["label", "reason", "description", "summary"]);
    if (direct) return direct;
    if (isObj(input) && Array.isArray(input.events) && input.events.length > 0) {
        const first = input.events[0];
        if (isObj(first)) {
            const head =
                [
                    typeof first.kind === "string" ? first.kind : "",
                    pickIdStr(first, [
                        "taskId",
                        "threadPath",
                        "threadId",
                        "channelId",
                        "callbackId",
                        "path",
                        "id",
                    ]),
                ]
                    .filter(Boolean)
                    .join(" ") || "event";
            const base = typeof first.on === "string" && first.on ? `${head} (${first.on})` : head;
            return input.events.length > 1 ? `${base} +${input.events.length - 1}` : base;
        }
        return `${input.events.length} ${input.events.length === 1 ? "event" : "events"}`;
    }
    if (fallback === "sleep") {
        const durSec = pickNum(input, ["durationSeconds", "duration_seconds", "seconds"]);
        if (durSec !== undefined) return `sleep ${durSec}s`;
        const durMs = pickNum(input, ["durationMs", "duration_ms"]);
        if (durMs !== undefined)
            return `sleep ${durMs >= 1000 && durMs % 1000 === 0 ? `${durMs / 1000}s` : `${durMs}ms`}`;
        const durStr = pickStr(input, ["duration"]);
        if (durStr) return `sleep ${durStr}`;
        const durNum = pickNum(input, ["duration"]);
        if (durNum !== undefined) return `sleep ${durNum}ms`;
    }
    const match = pickStr(input, ["match"]);
    return match ? `${fallback} (${match})` : fallback;
}
const shortCmd = (raw: string, max = 56): string => {
    const clean = raw.replace(/\s+/gu, " ").trim();
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};
export interface ExtractThreadActivityOptions {
    readonly turns?: readonly TurnRecord[];
    readonly threadRunState?: RunState;
    readonly nowMs?: number;
}
export interface ExtractedThreadActivity {
    readonly subagents: ThreadBackgroundItem[];
    readonly backgroundTasks: ThreadBackgroundItem[];
    readonly totalToolCalls: number;
}
export function extractThreadActivityFromItems(
    items: readonly StepItem[],
    options: ExtractThreadActivityOptions = {},
): ExtractedThreadActivity {
    const nowMs = options.nowMs ?? Date.now();
    const turnById = new Map((options.turns ?? []).map((t) => [t.id, t]));
    const latestTurnId = options.turns?.[options.turns.length - 1]?.id;
    const threadIsActive =
        options.threadRunState !== undefined && ACTIVE_STATES.has(options.threadRunState);
    const seenTurnOrder: string[] = [];
    const turnOrderIdx = new Map<string, number>();
    for (const item of items) {
        if ("turnId" in item && item.turnId && !turnOrderIdx.has(item.turnId)) {
            turnOrderIdx.set(item.turnId, seenTurnOrder.length);
            seenTurnOrder.push(item.turnId);
        }
    }
    const isLaunchTurnActive = (turnId?: string): boolean => {
        if (!turnId) return threadIsActive;
        const t = turnById.get(turnId);
        if (t) return ACTIVE_STATES.has(t.state);
        if (!threadIsActive || (latestTurnId && turnId !== latestTurnId)) return false;
        const idx = turnOrderIdx.get(turnId);
        return idx === undefined || idx === seenTurnOrder.length - 1;
    };
    const hasNewerTurn = (turnId?: string): boolean => {
        const idx = turnId ? turnOrderIdx.get(turnId) : undefined;
        return idx !== undefined && idx < seenTurnOrder.length - 1;
    };
    const killedSubagentIdx = new Map<string, number>();
    const markSubagentKilled = (id: string, idx: number) => {
        const prev = killedSubagentIdx.get(id) ?? -1;
        if (idx > prev) killedSubagentIdx.set(id, idx);
    };
    let lastKillAllIdx = -1;
    const killedTaskIds = new Set<string>();
    const doneTaskIds = new Set<string>();
    const waitSubagentTerminal: Array<{ idx: number; id: string; status: "done" | "failed" }> = [];
    const taskNotifications: TaskNotificationSignal[] = [];
    const textSignals: Array<{ idx: number; text: string }> = [];
    for (let i = 0; i < items.length; i += 1) {
        const it = items[i]!;
        if (it.kind === "user_message" || it.kind === "system_notice") {
            if (it.text) {
                textSignals.push({ idx: i, text: it.text });
                taskNotifications.push(...parseTaskNotificationsFromText(i, it.text));
            }
            continue;
        }
        if (it.kind !== "tool_call") continue;
        const { base, input } = normalizeTool(it);
        if (
            base === "manage_subagents" ||
            base === "close_agent" ||
            base === "subagent.close_agent" ||
            base === "interrupt_agent" ||
            base === "subagent.interrupt_agent"
        ) {
            const act = (pickStr(input, ["Action", "action"]) ?? "").toLowerCase();
            if (base === "manage_subagents" && !TERM_SUB_ACTIONS.has(act)) continue;
            if (act === "kill_all") lastKillAllIdx = i;
            else {
                const id = pickIdStr(input, [
                    "id",
                    "agentId",
                    "agent_id",
                    "conversationId",
                    "conversation_id",
                    "agentThreadId",
                    "agent_thread_id",
                    "receiverThreadId",
                    "receiver_thread_id",
                ]);
                if (id) markSubagentKilled(id, i);
                if (isObj(input)) {
                    for (const k of ["ConversationIds", "receiverThreadIds", "receiver_thread_ids"])
                        if (Array.isArray(input[k]))
                            for (const cid of input[k] as unknown[])
                                if (typeof cid === "string" && cid.trim())
                                    markSubagentKilled(cid.trim(), i);
                    for (const cid of collectReceiverAgentIds(input)) markSubagentKilled(cid, i);
                }
            }
        } else if (base === "crondelete") {
            const cid = pickIdStr(input, [
                "id",
                "jobId",
                "job_id",
                "cronId",
                "cron_id",
                "TaskId",
                "taskId",
                "task",
                "task_id",
            ]);
            if (cid) killedTaskIds.add(cid);
        } else if (base === "manage_task" || base === "task_manage" || base === "taskstop") {
            const act = (pickStr(input, ["Action", "action", "command"]) ?? "").toLowerCase();
            const tid = pickIdStr(input, ["TaskId", "taskId", "task", "task_id", "id"]);
            if (base === "taskstop") {
                if (tid) {
                    killedTaskIds.add(tid);
                    markSubagentKilled(tid, i);
                }
            } else if (["kill", "close", "cancel", "stop"].includes(act)) {
                if (tid) killedTaskIds.add(tid);
            } else if (tid && typeof it.output === "string" && TASK_DONE_OUTPUT_RE.test(it.output))
                doneTaskIds.add(tid);
        } else if (WAIT_SUBAGENT_REPORT_TOOLS.has(base) && typeof it.output === "string") {
            for (const m of it.output.matchAll(WAIT_SUBAGENT_STATUS_RE)) {
                const id = m[1]?.trim();
                const rawSt = m[2]?.toLowerCase();
                if (!id || !rawSt) continue;
                waitSubagentTerminal.push({
                    idx: i,
                    id,
                    status: rawSt === "errored" || rawSt === "failed" ? "failed" : "done",
                });
            }
        }
    }
    const latestTaskNotificationAfter = (
        afterIdx: number,
        id?: string,
        callId?: string,
    ): "done" | "failed" | undefined => {
        let res: "done" | "failed" | undefined;
        for (const n of taskNotifications) {
            if (n.idx <= afterIdx) continue;
            const matched =
                (id !== undefined && (n.taskId === id || n.toolUseId === id)) ||
                (callId !== undefined && (n.toolUseId === callId || n.taskId === callId));
            if (matched) res = n.status;
        }
        return res;
    };
    const latestWaitStatusAfter = (
        afterIdx: number,
        id?: string,
    ): "done" | "failed" | undefined => {
        if (!id) return undefined;
        let res: "done" | "failed" | undefined;
        for (const w of waitSubagentTerminal) {
            if (w.idx > afterIdx && w.id === id) res = w.status;
        }
        return res;
    };
    const subagents: ThreadBackgroundItem[] = [];
    const backgroundTasks: ThreadBackgroundItem[] = [];
    const seenTaskIds = new Set<string>();
    let totalToolCalls = 0;
    for (let i = 0; i < items.length; i += 1) {
        const item = items[i]!;
        if (item.kind !== "tool_call") continue;
        totalToolCalls += 1;
        const { base, hint, input } = normalizeTool(item);
        const turnActive = isLaunchTurnActive(item.turnId);
        if (WAIT_TOOLS.has(base)) {
            if (item.status === "running")
                backgroundTasks.push({
                    id: item.id,
                    kind: "wait",
                    status: "waiting",
                    label: formatWaitLabel(input, base),
                    detail: base,
                    startedAt: item.createdAt,
                });
            continue;
        }
        if (base === "send_message" || base === "sendmessage") {
            const recipient = pickStr(input, ["Recipient", "recipient", "to"]);
            if (recipient && !subagents.some((s) => s.conversationId === recipient)) {
                for (let j = subagents.length - 1; j >= 0; j -= 1)
                    if (!subagents[j]!.conversationId) {
                        const prev = subagents[j]!;
                        let nextStatus = prev.status;
                        const notifStatus = latestTaskNotificationAfter(i, recipient);
                        const waitStatus = latestWaitStatusAfter(i, recipient);
                        if (nextStatus !== "failed") {
                            if (notifStatus) nextStatus = notifStatus;
                            else if (waitStatus) nextStatus = waitStatus;
                            else if (
                                nextStatus === "running" &&
                                ((killedSubagentIdx.get(recipient) ?? -1) > i ||
                                    textSignals.some(
                                        (s) => s.idx > i && s.text.includes(recipient),
                                    ))
                            )
                                nextStatus = "done";
                        }
                        subagents[j] = { ...prev, conversationId: recipient, status: nextStatus };
                        break;
                    }
            }
            continue;
        }
        const isAsyncSub = ASYNC_SUB_TOOLS.has(base);
        const isInteractSub = SUBAGENT_INTERACT_TOOLS.has(base);
        if (isAsyncSub || isInteractSub || SYNC_SUB_TOOLS.has(base)) {
            if (
                base === "swarm" &&
                SWARM_NON_SPAWN.has((pickStr(input, ["action"]) ?? "").toLowerCase())
            )
                continue;
            const outStr = typeof item.output === "string" ? item.output : "";
            const conversationId = extractConvId(outStr) ?? extractReceiverId(input);
            if (isInteractSub && !conversationId && !base.startsWith("subagent.")) continue;
            const runInBg =
                isAsyncSub ||
                isInteractSub ||
                pickBool(input, ["run_in_background", "background"]) ||
                ASYNC_SUB_OUTPUT_RE.test(outStr);
            const label =
                pickStr(input, [
                    "Role",
                    "role",
                    "name",
                    "description",
                    "agent",
                    "taskName",
                    "task_name",
                    "TypeName",
                    "typeName",
                    "subagent_type",
                ]) ??
                extractAgentFallbackLabel(input) ??
                hint ??
                item.toolName;
            const detail =
                pickStr(input, ["Model", "model", "TypeName", "typeName", "subagent_type"]) ??
                hint ??
                base;
            let status: ThreadBackgroundStatus =
                item.status === "running"
                    ? "running"
                    : item.status === "failed" || item.status === "cancelled"
                      ? "failed"
                      : "done";
            const notifStatus = latestTaskNotificationAfter(i, conversationId, item.callId);
            const waitStatus = latestWaitStatusAfter(i, conversationId);
            if (status !== "failed") {
                if (notifStatus) status = notifStatus;
                else if (waitStatus) status = waitStatus;
                else if (status === "done" && runInBg) {
                    const killed =
                        i < lastKillAllIdx ||
                        (conversationId !== undefined &&
                            (killedSubagentIdx.get(conversationId) ?? -1) > i) ||
                        (killedSubagentIdx.get(item.callId) ?? -1) > i;
                    const noticed =
                        conversationId !== undefined &&
                        textSignals.some((s) => s.idx > i && s.text.includes(conversationId));
                    if (!killed && !noticed && turnActive && !hasNewerTurn(item.turnId))
                        status = "running";
                }
            }
            const cleanLabel = label.replace(/^Subagent:\s*/u, "");
            const existingIdx = conversationId
                ? subagents.findIndex((s) => s.conversationId === conversationId)
                : -1;
            if (existingIdx >= 0) {
                const prev = subagents[existingIdx]!;
                subagents[existingIdx] = {
                    ...prev,
                    status,
                    label: prev.label || cleanLabel,
                    detail: prev.detail || detail,
                };
            } else {
                subagents.push({
                    id: item.id,
                    kind: "subagent",
                    status,
                    label: cleanLabel,
                    detail,
                    startedAt: item.createdAt,
                    ...(conversationId ? { conversationId } : {}),
                });
            }
            continue;
        }
        if (base === "run_workflow") {
            const label =
                pickStr(input, ["Description", "description", "ScriptPath", "scriptPath"]) ??
                "Workflow";
            if (
                item.status === "running" ||
                (item.status === "completed" && turnActive && !hasNewerTurn(item.turnId))
            )
                backgroundTasks.push({
                    id: item.id,
                    kind: "workflow",
                    status: "running",
                    label: shortCmd(label),
                    detail: base,
                    startedAt: item.createdAt,
                });
            continue;
        }
        if (base === "schedule" || base === "croncreate") {
            const outTid =
                typeof item.output === "string" ? extractScheduleId(item.output) : undefined;
            if (
                (outTid && (killedTaskIds.has(outTid) || doneTaskIds.has(outTid))) ||
                item.status === "failed" ||
                item.status === "cancelled"
            )
                continue;
            const durSec = pickNum(input, ["DurationSeconds", "durationSeconds"]);
            const cron = pickStr(input, ["CronExpression", "cronExpression", "cron"]);
            const isDaemon = pickBool(input, ["IsDaemon", "isDaemon"]);
            const prompt = pickStr(input, ["Prompt", "prompt", "description"]);
            const createdMs = Date.parse(item.createdAt);
            if (
                item.status === "running" ||
                (durSec !== undefined &&
                    Number.isFinite(createdMs) &&
                    nowMs < createdMs + durSec * 1000) ||
                (cron !== undefined && (isDaemon || turnActive))
            )
                backgroundTasks.push({
                    id: outTid ?? item.id,
                    kind: "schedule",
                    status: "waiting",
                    label: shortCmd(prompt ?? (cron ? `Cron ${cron}` : `Timer ${durSec ?? ""}s`)),
                    detail: cron ?? (durSec !== undefined ? `${durSec}s` : base),
                    startedAt: item.createdAt,
                });
            continue;
        }
        if (base === "run_command" || base === "bash" || base === "bash_run") {
            const isDaemon = pickBool(input, ["IsDaemon", "isDaemon"]);
            const outStr = typeof item.output === "string" ? item.output : "";
            const detached =
                isDaemon ||
                pickBool(input, ["run_in_background", "background"]) ||
                BG_CMD_OUTPUT_RE.test(outStr) ||
                (base === "bash_run" && /\btask=/u.test(outStr) && !/\bexitCode=/u.test(outStr));
            if (!detached || item.status === "failed" || item.status === "cancelled") continue;
            const tid = extractTaskId(outStr);
            const taskNotif = latestTaskNotificationAfter(i, tid, item.callId);
            if (
                taskNotif !== undefined ||
                (tid && (killedTaskIds.has(tid) || doneTaskIds.has(tid) || seenTaskIds.has(tid))) ||
                (!isDaemon && (!turnActive || hasNewerTurn(item.turnId)))
            )
                continue;
            if (tid) seenTaskIds.add(tid);
            const label =
                pickStr(input, ["toolSummary", "description", "CommandLine", "command", "cmd"]) ??
                (tid ? `Task ${tid}` : base);
            backgroundTasks.push({
                id: tid ?? item.id,
                kind: "task",
                status: "running",
                label: shortCmd(label),
                detail: isDaemon ? "daemon" : (tid ?? base),
                startedAt: item.createdAt,
            });
            continue;
        }
        if (base === "manage_task" || base === "task_manage") {
            const act = (pickStr(input, ["Action", "action", "command"]) ?? "").toLowerCase();
            const tid = pickIdStr(input, ["TaskId", "taskId", "task", "task_id", "id"]);
            if (
                tid &&
                (act === "status" || act === "send_input") &&
                !killedTaskIds.has(tid) &&
                !doneTaskIds.has(tid) &&
                !seenTaskIds.has(tid) &&
                latestTaskNotificationAfter(i, tid) === undefined &&
                turnActive
            ) {
                seenTaskIds.add(tid);
                backgroundTasks.push({
                    id: tid,
                    kind: "task",
                    status: "running",
                    label: tid,
                    detail: "background",
                    startedAt: item.createdAt,
                });
            }
        }
    }
    return { subagents, backgroundTasks, totalToolCalls };
}
