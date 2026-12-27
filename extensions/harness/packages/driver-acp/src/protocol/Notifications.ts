import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import {
    emitNotice,
    pickRec,
    type AcpToolId,
    type ToolTrack,
    type TurnState,
} from "../process/WarmHandle.js";
import {
    emitDiscoveredMeta,
    emitUsage,
    extractText,
    formatOut,
    parseCommands,
    parseSessionState,
    parseUsage,
} from "./SessionParsers.js";
import { extractAcpToolIdentity } from "./ToolIdentity.js";

function startTool(
    ts: TurnState,
    callId: string,
    id: AcpToolId,
    rawIn: unknown,
    recTime: boolean,
): ToolTrack {
    let e = ts.tools.get(callId);
    if (!e) {
        e = { identity: id, started: false, ended: false, progress: "" };
        ts.tools.set(callId, e);
    }
    if (e.started) return e;
    for (const i of [0, 1] as const)
        if (ts.dirty[i]) {
            ts.seg[i] += 1;
            ts.dirty[i] = false;
        }
    e.started = true;
    if (recTime) e.startedAt = Date.now();
    ts.idle?.();
    const base: C.JsonValue = rawIn !== undefined ? Core.toJsonValue(rawIn) : {};
    const enrich =
        (id.toolName === "invoke_subagent" || id.toolName === "swarm") &&
        Core.isRecord(base) &&
        base.agent === undefined &&
        /^(?:Subagent:|Swarm)/u.test(id.summary);
    ts.ctx.emit({
        type: "tool_start",
        callId,
        toolName: id.toolName,
        source: id.source,
        input: enrich ? { ...base, agent: id.summary } : base,
    });
    return e;
}

function maybePlan(ts: TurnState, callId: string, toolName: string, rawIn: unknown): void {
    const t = toolName.trim();
    const norm = !t.startsWith("mcp__") && t.includes(":") ? t.slice(t.lastIndexOf(":") + 1) : t;
    if (!Core.isPlanUpdateToolName(norm)) return;
    const steps = Core.parsePlanStepsFromPayload(rawIn);
    if (steps === undefined) return;
    const sig = JSON.stringify(steps);
    const e = ts.tools.get(callId);
    if (e?.planSig === sig) return;
    if (e) e.planSig = sig;
    ts.ctx.emit({ type: "plan_updated", steps });
}

export function onNotification(ts: TurnState, method: string, params: unknown): void {
    ts.idle?.();
    if (method !== "session/update" || !Core.isRecord(params)) return;
    const upd = pickRec(params, "update") ?? params;
    const kind = Core.pickString(upd, "sessionUpdate", "session_update");
    if (kind === "usage_update") {
        if (!ts.suppress) emitUsage(ts, parseUsage(upd, true) ?? parseUsage(params, true));
        return;
    }
    if (!ts.suppress) emitUsage(ts, parseUsage(upd) ?? parseUsage(params));
    if (!kind) return;

    if (kind === "available_commands_update") {
        const rawCmds = upd.availableCommands ?? upd.available_commands;
        if (!Array.isArray(rawCmds)) return;
        const commands = parseCommands(rawCmds);
        ts.ctx.emit({ type: "available_commands", commands });
        if (commands.length > 0) ts.ctx.emit({ type: "driver_metadata_discovered", commands });
        return;
    }
    if (kind === "config_option_update" || kind === "config_options_update") {
        const opts = upd.configOptions ?? upd.config_options;
        const list = Array.isArray(opts)
            ? opts
            : [Core.isRecord(upd.configOption) ? upd.configOption : upd];
        emitDiscoveredMeta(ts.ctx, parseSessionState({ configOptions: list }));
        return;
    }
    if (kind === "current_mode_update") {
        const next = Core.pickString(upd, "currentModeId", "current_mode_id", "modeId", "mode_id");
        if (next) {
            const prev = ts.handle.currentModeId;
            ts.handle.currentModeId = next;
            if (!ts.suppress && prev !== next)
                emitNotice(ts.ctx, "info", `ACP session mode switched to "${next}".`);
        }
        return;
    }
    if (kind === "session_info_update" || kind === "session_title_update") {
        const title =
            Core.pickString(upd, "title", "name") ??
            Core.pickString(upd.sessionInfo, "title", "name");
        if (!ts.suppress && title) ts.ctx.emit({ type: "thread_title_updated", title });
        return;
    }
    if (ts.suppress) return;

    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
        const delta = extractText(upd.content);
        if (!delta) return;
        const idx = kind === "agent_message_chunk" ? 0 : 1;
        ts.dirty[idx] = true;
        if (idx === 0) ts.assistantText += delta;
        const n = ts.seg[idx];
        const tag = idx === 0 ? "assistant" : "thinking";
        const itemId = n === 0 ? `${ts.ctx.turnId}:${tag}` : `${ts.ctx.turnId}:${tag}:${n}`;
        ts.ctx.emit({ type: idx === 0 ? "assistant_delta" : "thinking_delta", itemId, delta });
        return;
    }
    if (kind === "plan") {
        const steps = Core.parsePlanStepsFromPayload(upd);
        if (steps !== undefined) ts.ctx.emit({ type: "plan_updated", steps });
        return;
    }
    if (kind !== "tool_call" && kind !== "tool_call_update") return;

    const callId = Core.asString(upd.toolCallId);
    if (!callId) return;
    const prev = ts.tools.get(callId);
    const id = kind === "tool_call" || !prev ? extractAcpToolIdentity(upd, ts.mcp) : prev.identity;
    const entry = prev ?? { identity: id, started: false, ended: false, progress: "" };
    if (!prev) ts.tools.set(callId, entry);
    else if (kind === "tool_call") entry.identity = id;

    if (kind === "tool_call") {
        startTool(ts, callId, id, upd.rawInput, true);
        maybePlan(ts, callId, id.toolName, upd.rawInput);
        return;
    }
    if (upd.rawInput !== undefined) maybePlan(ts, callId, id.toolName, upd.rawInput);

    const status = Core.asString(upd.status);
    if (status === "completed" || status === "failed" || status === "cancelled") {
        if (entry.ended) return;
        startTool(ts, callId, id, upd.rawInput, false);
        entry.ended = true;
        entry.progress = "";
        if (
            status === "completed" &&
            /^(?:invoke_subagent|swarm|schedule|run_workflow)$/iu.test(entry.identity.toolName)
        )
            ts.hasBackgroundWork = true;
        ts.idle?.();
        const durationMs =
            entry.startedAt !== undefined ? Math.max(0, Date.now() - entry.startedAt) : undefined;
        const out = formatOut(upd.rawOutput, upd.content);
        ts.ctx.emit({
            type: "tool_end",
            callId,
            ...(status === "completed"
                ? Core.compactObj({ output: out, durationMs })
                : { error: out ?? `Tool ${status}`, ...Core.compactObj({ durationMs }) }),
        });
        return;
    }
    const chunk = formatOut(upd.rawOutput, upd.content);
    if (!chunk) return;
    let delta: string | undefined;
    if (!entry.progress) {
        entry.progress = chunk;
        delta = chunk;
    } else if (chunk !== entry.progress && !entry.progress.startsWith(chunk)) {
        const isCum = chunk.startsWith(entry.progress);
        delta = isCum ? chunk.slice(entry.progress.length) || undefined : chunk;
        entry.progress = isCum ? chunk : entry.progress + chunk;
    }
    if (delta) {
        startTool(ts, callId, id, upd.rawInput, true);
        ts.ctx.emit({ type: "tool_progress", callId, chunk: delta });
    }
}
