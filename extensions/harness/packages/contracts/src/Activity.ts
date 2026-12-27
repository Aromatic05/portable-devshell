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
    "agent_poll",
    "taskoutput",
]);
const ASYNC_SUB_TOOLS = new Set([
    "invoke_subagent",
    "swarm",
    "spawn_agent",
    "subagent.spawn_agent",
    "subagent.spawn",
]);
const SYNC_SUB_TOOLS = new Set(["agent", "task"]);
const CONV_ID_RE = /"(?:conversationId|conversation_id|agentId|agent_id)"\s*:\s*"([^"]+)"/u;
const TASK_ID_RE =
    /(?:task\s+id\s*[:=]\s*["']?|TaskId["']?\s*[:=]\s*["']?|taskId["']?\s*[:=]\s*["']?|\btask=)([A-Za-z0-9_./-]+)/iu;
const BG_CMD_OUTPUT_RE =
    /^(?:Tool is running as a background task|Command is running as a background task|Background task with task id)\b/imu;
const TASK_DONE_OUTPUT_RE =
    /\bstatus\s*[:=]\s*(?:done|exited|completed|failed|cancelled|killed)\b/iu;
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
function stripPrefix(name: string): string {
    const trimmed = name.trim();
    const dunder = trimmed.startsWith("mcp__") ? trimmed.lastIndexOf("__") : -1;
    const afterMcp = dunder > 4 ? trimmed.slice(dunder + 2) : trimmed;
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
    if (stripPrefix(rawName).toLowerCase() === "tool_call" && isObj(input)) {
        const innerName = pickStr(input, ["name", "tool", "toolName"]);
        if (innerName) {
            rawName = innerName;
            const innerArgs = input.arguments ?? input.Arguments ?? input.input;
            if (innerArgs !== undefined) input = innerArgs;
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
                    pickStr(first, [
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
    const killedSubagentIds = new Set<string>();
    let lastKillAllIdx = -1;
    const killedTaskIds = new Set<string>();
    const doneTaskIds = new Set<string>();
    const textSignals: Array<{ idx: number; text: string }> = [];
    for (let i = 0; i < items.length; i += 1) {
        const it = items[i]!;
        if (it.kind === "user_message" || it.kind === "system_notice") {
            if (it.text) textSignals.push({ idx: i, text: it.text });
            continue;
        }
        if (it.kind !== "tool_call") continue;
        const { base, input } = normalizeTool(it);
        if (
            base === "manage_subagents" ||
            base === "close_agent" ||
            base === "subagent.close_agent"
        ) {
            const act = (pickStr(input, ["Action", "action"]) ?? "").toLowerCase();
            if (base === "manage_subagents" && !TERM_SUB_ACTIONS.has(act)) continue;
            if (act === "kill_all") lastKillAllIdx = i;
            else {
                const id = pickStr(input, ["id", "agentId", "conversationId"]);
                if (id) killedSubagentIds.add(id);
                if (isObj(input))
                    for (const k of ["ConversationIds", "receiverThreadIds", "receiver_thread_ids"])
                        if (Array.isArray(input[k]))
                            for (const cid of input[k] as unknown[])
                                if (typeof cid === "string" && cid.trim())
                                    killedSubagentIds.add(cid.trim());
            }
        } else if (base === "manage_task" || base === "task_manage" || base === "taskstop") {
            const act = (pickStr(input, ["Action", "action", "command"]) ?? "").toLowerCase();
            const tid = pickStr(input, ["TaskId", "taskId", "task", "task_id", "id"]);
            if (base === "taskstop" || ["kill", "close", "cancel", "stop"].includes(act)) {
                if (tid) killedTaskIds.add(tid);
            } else if (tid && typeof it.output === "string" && TASK_DONE_OUTPUT_RE.test(it.output))
                doneTaskIds.add(tid);
        }
    }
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
        if (base === "send_message") {
            const recipient = pickStr(input, ["Recipient", "recipient"]);
            if (recipient && !subagents.some((s) => s.conversationId === recipient)) {
                for (let j = subagents.length - 1; j >= 0; j -= 1)
                    if (!subagents[j]!.conversationId) {
                        subagents[j] = { ...subagents[j]!, conversationId: recipient };
                        break;
                    }
            }
            continue;
        }
        const isAsyncSub = ASYNC_SUB_TOOLS.has(base);
        if (isAsyncSub || SYNC_SUB_TOOLS.has(base)) {
            if (
                base === "swarm" &&
                SWARM_NON_SPAWN.has((pickStr(input, ["action"]) ?? "").toLowerCase())
            )
                continue;
            const runInBg = isAsyncSub || pickBool(input, ["run_in_background", "background"]);
            const label =
                pickStr(input, [
                    "Role",
                    "role",
                    "name",
                    "description",
                    "agent",
                    "TypeName",
                    "typeName",
                    "subagent_type",
                ]) ??
                hint ??
                item.toolName;
            const detail =
                pickStr(input, ["Model", "model", "TypeName", "typeName", "subagent_type"]) ??
                hint ??
                base;
            const convMatch = typeof item.output === "string" ? CONV_ID_RE.exec(item.output) : null;
            const receiverId =
                isObj(input) &&
                Array.isArray(input.receiverThreadIds) &&
                typeof input.receiverThreadIds[0] === "string" &&
                input.receiverThreadIds[0].trim()
                    ? input.receiverThreadIds[0].trim()
                    : undefined;
            const conversationId = convMatch?.[1] ?? receiverId;
            let status: ThreadBackgroundStatus =
                item.status === "running"
                    ? "running"
                    : item.status === "failed" || item.status === "cancelled"
                      ? "failed"
                      : "done";
            if (status === "done" && runInBg) {
                const killed =
                    i < lastKillAllIdx ||
                    (conversationId !== undefined && killedSubagentIds.has(conversationId));
                const noticed =
                    conversationId !== undefined &&
                    textSignals.some((s) => s.idx > i && s.text.includes(conversationId));
                if (!killed && !noticed && turnActive && !hasNewerTurn(item.turnId))
                    status = "running";
            }
            subagents.push({
                id: item.id,
                kind: "subagent",
                status,
                label: label.replace(/^Subagent:\s*/u, ""),
                detail,
                startedAt: item.createdAt,
                ...(conversationId ? { conversationId } : {}),
            });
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
                typeof item.output === "string" ? TASK_ID_RE.exec(item.output)?.[1] : undefined;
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
            const tid = TASK_ID_RE.exec(outStr)?.[1];
            if (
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
        if (base === "manage_task") {
            const act = (pickStr(input, ["Action", "action"]) ?? "").toLowerCase();
            const tid = pickStr(input, ["TaskId", "taskId"]);
            if (
                tid &&
                (act === "status" || act === "send_input") &&
                !killedTaskIds.has(tid) &&
                !doneTaskIds.has(tid) &&
                !seenTaskIds.has(tid) &&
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
