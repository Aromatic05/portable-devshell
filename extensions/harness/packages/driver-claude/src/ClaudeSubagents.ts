import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { StepItem } from "@portable-devshell/harness-contracts";
import {
    asString,
    isRecord,
    pickString,
    type NativeSubagentSnapshot,
} from "@portable-devshell/harness-driver-core";

import {
    PARENT_TOOL_KEYS,
    extractTextContent,
    extractXmlTaskNotifications,
    isFailedTaskStatus,
    parseAssistantBlocks,
} from "./ClaudeProtocol.js";

const SAFE_AGENT_ID_RE = /^[A-Za-z0-9._-]{2,128}$/u;

interface TrackedSubagent {
    readonly key: string;
    callId?: string;
    externalId?: string;
    displayName?: string;
    agentType?: string;
    status: NativeSubagentSnapshot["status"];
    activeTool?: string;
    readonly createdAt: string;
    updatedAt: string;
}

export class ClaudeSubagentTracker {
    private readonly nodes = new Map<string, TrackedSubagent>();
    private readonly aliasToKey = new Map<string, string>();
    private readonly watchers = new Set<(nodes: readonly NativeSubagentSnapshot[]) => void>();
    private lastSig = "";

    subscribe(onSnapshot: (nodes: readonly NativeSubagentSnapshot[]) => void): { stop(): void } {
        this.watchers.add(onSnapshot);
        onSnapshot(this.snapshot());
        return { stop: () => void this.watchers.delete(onSnapshot) };
    }

    snapshot(): NativeSubagentSnapshot[] {
        return [...this.nodes.values()].map((n) => ({
            ...(n.externalId ? { externalId: n.externalId } : {}),
            ...(n.callId ? { callId: n.callId } : {}),
            ...(n.displayName ? { displayName: n.displayName } : {}),
            ...(n.agentType ? { agentType: n.agentType } : {}),
            status: n.status,
            ...(n.activeTool ? { activeTool: n.activeTool } : {}),
            createdAt: n.createdAt,
            updatedAt: n.updatedAt,
        }));
    }

    registerAgentToolCall(callId: string, toolName: string, input: unknown): void {
        if (toolName !== "Agent" && toolName !== "Task") return;
        const obj = isRecord(input) ? input : {};
        const agentType = pickString(obj, "subagent_type", "subagentType");
        const desc = pickString(obj, "description", "name");
        const now = new Date().toISOString();
        const node = this.getOrCreate(callId, {
            callId,
            displayName: desc ?? agentType ?? toolName,
            agentType,
            now,
        });
        node.status = "running";
        node.updatedAt = now;
        this.emit();
    }

    markAgentToolEnded(callId: string, isError: boolean, output?: string): void {
        const key = this.aliasToKey.get(callId) ?? callId;
        const node = this.nodes.get(key);
        if (!node) return;
        const idMatch =
            output &&
            /\b(?:agentId|agent_id)\s*[:=]\s*["']?([A-Za-z0-9._-]{2,128})/u.exec(output)?.[1];
        if (idMatch) {
            node.externalId = idMatch;
            this.aliasToKey.set(idMatch, key);
        }
        node.updatedAt = new Date().toISOString();
        if (
            !isError &&
            output &&
            /\bAsync agent launched\b|\bworking in the background\b/iu.test(output)
        ) {
            this.emit();
            return;
        }
        node.status = isError ? "failed" : "idle";
        node.activeTool = undefined;
        this.emit();
    }

    observeLine(line: string): void {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
        let raw: unknown;
        try {
            raw = JSON.parse(trimmed);
        } catch {
            return;
        }
        if (!isRecord(raw)) return;
        const type = asString(raw.type);
        const subtype = asString(raw.subtype);
        const now = asString(raw.timestamp) ?? new Date().toISOString();
        const content = (isRecord(raw.message) ? raw.message : raw).content;

        const parentToolId = pickString(raw, ...PARENT_TOOL_KEYS);
        if (parentToolId && (type === "assistant" || type === "user")) {
            const node = this.getOrCreate(parentToolId, { callId: parentToolId, now });
            node.updatedAt = now;
            if (type === "assistant") {
                node.status = "running";
                const toolBlock = [...parseAssistantBlocks(content)]
                    .reverse()
                    .find((b) => b.kind === "tool_use");
                if (toolBlock && toolBlock.kind === "tool_use") node.activeTool = toolBlock.name;
            } else {
                node.activeTool = undefined;
            }
            this.emit();
            return;
        }

        if (
            type === "system" &&
            (subtype === "task_started" ||
                subtype === "task_progress" ||
                subtype === "task_notification")
        ) {
            const box = isRecord(raw.task) ? raw.task : isRecord(raw.data) ? raw.data : undefined;
            const pick = (...ks: string[]) =>
                pickString(raw, ...ks) ?? (box ? pickString(box, ...ks) : undefined);
            const taskId = pick("task_id", "taskId", "agent_id", "agentId", "id");
            const toolUseId = pick(
                "tool_use_id",
                "toolUseId",
                "parent_tool_use_id",
                "parentToolUseId",
            );
            const key = toolUseId ?? taskId;
            if (!key) return;
            const node = this.getOrCreate(key, {
                callId: toolUseId,
                externalId: taskId,
                displayName:
                    subtype === "task_started" ? pick("description", "summary") : undefined,
                now,
            });
            if (taskId) this.aliasToKey.set((node.externalId = taskId), node.key);
            if (toolUseId) this.aliasToKey.set((node.callId = toolUseId), node.key);
            node.updatedAt = now;
            if (subtype === "task_notification") {
                node.status = isFailedTaskStatus(pick("status", "state")) ? "failed" : "idle";
                node.activeTool = undefined;
            } else {
                node.status = "running";
                const active = pick("last_tool_name", "tool_name", "toolName");
                if (active) node.activeTool = active;
            }
            this.emit();
            return;
        }

        if (type === "user") {
            const xmlNotifs = extractXmlTaskNotifications(extractTextContent(content));
            if (xmlNotifs.length === 0) return;
            for (const notif of xmlNotifs) {
                const key = notif.toolUseId ?? notif.taskId;
                if (!key) continue;
                const node = this.getOrCreate(key, {
                    callId: notif.toolUseId,
                    externalId: notif.taskId,
                    now,
                });
                if (notif.taskId) this.aliasToKey.set((node.externalId = notif.taskId), node.key);
                node.status = isFailedTaskStatus(notif.status) ? "failed" : "idle";
                node.activeTool = undefined;
                node.updatedAt = now;
            }
            this.emit();
        }
    }

    private getOrCreate(
        primaryKey: string,
        init: {
            readonly callId?: string;
            readonly externalId?: string;
            readonly displayName?: string;
            readonly agentType?: string;
            readonly now: string;
        },
    ): TrackedSubagent {
        const canonical =
            (init.callId && this.aliasToKey.get(init.callId)) ||
            (init.externalId && this.aliasToKey.get(init.externalId)) ||
            this.aliasToKey.get(primaryKey) ||
            init.callId ||
            primaryKey;
        let node = this.nodes.get(canonical);
        if (!node) {
            node = {
                key: canonical,
                callId: init.callId,
                externalId: init.externalId,
                displayName: init.displayName,
                agentType: init.agentType,
                status: "running",
                createdAt: init.now,
                updatedAt: init.now,
            };
            this.nodes.set(canonical, node);
        }
        if (init.callId) this.aliasToKey.set(init.callId, canonical);
        if (init.externalId) this.aliasToKey.set(init.externalId, canonical);
        this.aliasToKey.set(primaryKey, canonical);
        return node;
    }

    private emit(): void {
        if (this.watchers.size === 0) return;
        const snap = this.snapshot();
        const sig = JSON.stringify(snap);
        if (sig === this.lastSig) return;
        this.lastSig = sig;
        for (const fn of this.watchers) {
            try {
                fn(snap);
            } catch {
                // isolate listener
            }
        }
    }
}

export async function readClaudeSubagentTranscript(opts: {
    readonly externalId: string;
    readonly cwd: string;
    readonly externalSessionId?: string;
    readonly claudeConfigDir?: string;
    readonly limit?: number;
    readonly signal?: AbortSignal;
}): Promise<StepItem[]> {
    if (opts.signal?.aborted) return [];
    const cleanId = opts.externalId.trim().replace(/^agent-/u, "");
    if (!SAFE_AGENT_ID_RE.test(cleanId) || cleanId.includes("..")) return [];

    const cfgDir = opts.claudeConfigDir?.trim() || join(homedir(), ".claude");
    const projDir = join(cfgDir, "projects", opts.cwd.replace(/[^A-Za-z0-9-]/gu, "-"));
    const fileName = `agent-${cleanId}.jsonl`;

    let target = [
        ...(opts.externalSessionId
            ? [join(projDir, opts.externalSessionId, "subagents", fileName)]
            : []),
        join(projDir, "subagents", fileName),
    ].find(existsSync);

    if (!target && existsSync(projDir)) {
        for (const d of await readdir(projDir, { withFileTypes: true }).catch(() => [])) {
            if (!d.isDirectory()) continue;
            const cand = join(projDir, d.name, "subagents", fileName);
            if (existsSync(cand)) {
                target = cand;
                break;
            }
        }
    }
    if (!target) return [];
    const rawText = await readFile(target, "utf8").catch(() => "");
    if (!rawText) return [];

    const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 80)), 400);
    const items: StepItem[] = [];
    const toolNameByCallId = new Map<string, string>();
    let seq = 0;
    let turnNum = 0;
    let lastTs = new Date().toISOString();

    const push = (createdAt: string, fields: Record<string, unknown>) => {
        items.push({
            threadId: opts.externalId,
            turnId: `turn-${Math.max(1, turnNum)}`,
            seq: ++seq,
            createdAt,
            ...fields,
        } as StepItem);
        if (items.length > limit) items.shift();
    };

    for (const line of rawText.split("\n")) {
        if (opts.signal?.aborted) break;
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        let row: unknown;
        try {
            row = JSON.parse(trimmed);
        } catch {
            continue;
        }
        if (!isRecord(row)) continue;
        const ts = (lastTs = asString(row.timestamp) ?? lastTs);
        const type = asString(row.type);
        const content = (isRecord(row.message) ? row.message : row).content;

        if (type === "assistant") {
            if (turnNum === 0) turnNum = 1;
            parseAssistantBlocks(content, `cl-${seq + 1}`).forEach((b, i) => {
                if (b.kind === "tool_use") {
                    toolNameByCallId.set(b.id, b.name);
                    push(ts, {
                        id: b.id,
                        kind: "tool_call",
                        callId: b.id,
                        toolName: b.name,
                        input: b.input,
                        status: "completed",
                    });
                } else if (b.kind === "thinking" && b.thinking.trim()) {
                    push(ts, {
                        id: `cl-${seq + 1}:r:${i}`,
                        kind: "reasoning",
                        text: b.thinking.trim(),
                    });
                } else if (b.kind === "text" && b.text.trim()) {
                    push(ts, {
                        id: `cl-${seq + 1}:a:${i}`,
                        kind: "assistant_message",
                        text: b.text.trim(),
                    });
                }
            });
        } else if (type === "user") {
            if (Array.isArray(content)) {
                for (const entry of content) {
                    const callId =
                        isRecord(entry) && entry.type === "tool_result"
                            ? asString(entry.tool_use_id)
                            : undefined;
                    if (!isRecord(entry) || !callId) continue;
                    const out = extractTextContent(entry.content);
                    push(ts, {
                        id: `cl-${seq + 1}:tr`,
                        kind: "tool_result",
                        callId,
                        toolName: toolNameByCallId.get(callId) ?? "tool",
                        ...(out ? { output: out } : {}),
                        ...(entry.is_error === true ? { isError: true } : {}),
                    });
                }
                const textParts = content
                    .filter(
                        (e) =>
                            isRecord(e) && e.type !== "tool_result" && typeof e.text === "string",
                    )
                    .map((e) => (e as { text: string }).text)
                    .join("\n")
                    .trim();
                if (textParts) {
                    turnNum += 1;
                    push(ts, { id: `cl-${seq + 1}:u`, kind: "user_message", text: textParts });
                }
            } else if (typeof content === "string" && content.trim()) {
                turnNum += 1;
                push(ts, { id: `cl-${seq + 1}:u`, kind: "user_message", text: content.trim() });
            }
        }
    }
    return items;
}
