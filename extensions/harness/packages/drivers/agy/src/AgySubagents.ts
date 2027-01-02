import { closeSync, createReadStream, existsSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

import type { JsonValue, StepItem } from "@portable-devshell/harness-contracts";
import {
    asNumber,
    asString,
    collectCliFlagValues,
    isRecord,
    toJsonValue,
    type NativeSubagentSnapshot,
} from "@portable-devshell/harness-driver-core";

const SAFE_ID_RE = /^[A-Za-z0-9._-]{4,128}$/u;
const ACTIVE_STEP_STATUS = new Set(["RUNNING", "PENDING", "IN_PROGRESS", "EXECUTING"]);
const FAILED_STEP_STATUS = new Set(["ERROR", "FAILED", "CANCELLED", "CANCELED"]);
const TZ_SUFFIX_RE = /(?:Z|[+-]\d{2}:?\d{2})$/iu;

export function resolveAgyGeminiDir(
    args?: readonly string[],
    homeDir?: string,
    geminiHome?: string,
): string {
    const home = homeDir?.trim() || homedir();
    const raw = collectCliFlagValues(args, "--gemini-dir")[0]?.trim() || geminiHome?.trim();
    return raw ? (raw.startsWith("~/") ? join(home, raw.slice(2)) : raw) : join(home, ".gemini");
}

export const resolveAgyAppDataDir = (args?: readonly string[]): string | undefined =>
    collectCliFlagValues(args, "--app-data-dir")[0]?.trim() || undefined;

const candidateAppDirs = (args?: readonly string[]): string[] =>
    [
        ...new Set([resolveAgyAppDataDir(args), "antigravity-cli", "antigravity"].filter(Boolean)),
    ] as string[];

function resolveBrainTranscriptPath(
    conversationId: string,
    args?: readonly string[],
    homeDir?: string,
    geminiHome?: string,
): string | undefined {
    const clean = conversationId.trim();
    if (!SAFE_ID_RE.test(clean) || clean.includes("..")) return undefined;
    const gem = resolveAgyGeminiDir(args, homeDir, geminiHome);
    for (const app of candidateAppDirs(args)) {
        const candidate = join(
            gem,
            app,
            "brain",
            clean,
            ".system_generated",
            "logs",
            "transcript.jsonl",
        );
        if (existsSync(candidate)) return candidate;
    }
    return undefined;
}

function readPbVarint(buf: Uint8Array, pos: number): readonly [bigint, number] | undefined {
    let val = 0n;
    let shift = 0n;
    while (pos < buf.length && shift < 70n) {
        const b = buf[pos++]!;
        val |= BigInt(b & 0x7f) << shift;
        if ((b & 0x80) === 0) return [val, pos];
        shift += 7n;
    }
    return undefined;
}

function readPbField(
    buf: Uint8Array,
    fieldNo: number,
    expectWire: 0 | 2,
): Uint8Array | number | undefined {
    let pos = 0;
    while (pos < buf.length) {
        const tag = readPbVarint(buf, pos);
        if (!tag) return undefined;
        pos = tag[1];
        const fn = Number(tag[0] >> 3n);
        const wt = Number(tag[0] & 7n);
        if (wt === 0) {
            const v = readPbVarint(buf, pos);
            if (!v) return undefined;
            pos = v[1];
            if (fn === fieldNo && expectWire === 0) return Number(v[0]);
        } else if (wt === 1) {
            pos += 8;
        } else if (wt === 2) {
            const lenRes = readPbVarint(buf, pos);
            if (!lenRes) return undefined;
            const len = Number(lenRes[0]);
            pos = lenRes[1];
            if (len < 0 || pos + len > buf.length) return undefined;
            if (fn === fieldNo && expectWire === 2) return buf.subarray(pos, pos + len);
            pos += len;
        } else if (wt === 5) {
            pos += 4;
        } else {
            return undefined;
        }
    }
    return undefined;
}

export function readAgySessionContextWindow(
    sessionId: string | undefined,
    args?: readonly string[],
    homeDir?: string,
    geminiHome?: string,
): number | undefined {
    const sid = sessionId?.trim();
    if (!sid || !SAFE_ID_RE.test(sid) || sid.includes("..")) return undefined;
    const gem = resolveAgyGeminiDir(args, homeDir, geminiHome);
    for (const app of candidateAppDirs(args)) {
        const dbPath = join(gem, app, "conversations", `${sid}.db`);
        if (!existsSync(dbPath)) continue;
        let db: DatabaseSync | undefined;
        try {
            db = new DatabaseSync(dbPath, { readOnly: true });
            const row = db
                .prepare("SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1")
                .get() as { data?: unknown } | undefined;
            if (!(row?.data instanceof Uint8Array)) continue;
            const f1 = readPbField(row.data, 1, 2);
            const f9 = f1 instanceof Uint8Array ? readPbField(f1, 9, 2) : undefined;
            const f10 = f9 instanceof Uint8Array ? readPbField(f9, 10, 2) : undefined;
            const maxTokens = f10 instanceof Uint8Array ? readPbField(f10, 4, 0) : undefined;
            if (typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens >= 1) {
                return Math.floor(maxTokens);
            }
        } catch {
            // ignore unreadable db
        } finally {
            try {
                db?.close();
            } catch {
                // ignore
            }
        }
    }
    return undefined;
}

function readActiveToolFromTranscriptTail(filePath: string): string | undefined {
    let fd: number | undefined;
    try {
        const size = statSync(filePath).size;
        if (size === 0) return undefined;
        const readSize = Math.min(size, 16_384);
        const buf = Buffer.allocUnsafe(readSize);
        fd = openSync(filePath, "r");
        readSync(fd, buf, 0, readSize, size - readSize);
        for (const line of buf.toString("utf8").split("\n").reverse()) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("{")) continue;
            let row: unknown;
            try {
                row = JSON.parse(trimmed);
            } catch {
                continue;
            }
            if (!isRecord(row)) continue;
            const rType = String(row.type ?? "").toUpperCase();
            if (rType === "PLANNER_RESPONSE") {
                const tcs = Array.isArray(row.tool_calls) ? row.tool_calls : [];
                const last = tcs[tcs.length - 1];
                return isRecord(last) ? asString(last.name) : undefined;
            }
            if (
                rType === "GENERIC" &&
                !ACTIVE_STEP_STATUS.has(String(row.status ?? "").toUpperCase())
            ) {
                return undefined;
            }
        }
    } catch {
        // ignore
    } finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                // ignore
            }
        }
    }
    return undefined;
}

/** Normalize naive SQLite UTC timestamps (`YYYY-MM-DD HH:MM:SS`) with trailing `Z` (P2-6) */
function normalizeAgyDateTime(raw: unknown): string | undefined {
    const s = asString(raw)?.trim();
    if (!s) return undefined;
    const iso = s.replace(" ", "T");
    const ms = Date.parse(TZ_SUFFIX_RE.test(iso) ? iso : `${iso}Z`);
    return Number.isFinite(ms) && ms >= 946_684_800_000 ? new Date(ms).toISOString() : undefined;
}

interface SummaryRow {
    readonly conversation_id: string;
    readonly parent_conversation_id: string;
    readonly title: string;
    readonly agent_name: string;
    readonly status: string;
    readonly not_fully_idle: number;
    readonly killed: number;
    readonly last_modified_time: string;
    readonly last_user_input_time: string;
}

export function queryAgySubagentsFromDb(opts: {
    readonly parentSessionId: string;
    readonly args?: readonly string[];
    readonly homeDir?: string;
    readonly geminiHome?: string;
    readonly callIdByExternalId?: ReadonlyMap<string, string>;
    readonly displayNameByExternalId?: ReadonlyMap<string, string>;
}): NativeSubagentSnapshot[] {
    const parentId = opts.parentSessionId.trim();
    if (!parentId || !SAFE_ID_RE.test(parentId)) return [];
    const gem = resolveAgyGeminiDir(opts.args, opts.homeDir, opts.geminiHome);
    const byId = new Map<string, NativeSubagentSnapshot>();

    for (const app of candidateAppDirs(opts.args)) {
        const dbPath = join(gem, app, "conversation_summaries.db");
        if (!existsSync(dbPath)) continue;
        let db: DatabaseSync | undefined;
        try {
            db = new DatabaseSync(dbPath, { readOnly: true });
            const rows = db
                .prepare(
                    `WITH RECURSIVE tree(cid) AS (
                        SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ?
                        UNION ALL
                        SELECT c.conversation_id FROM conversation_summaries c
                        JOIN tree t ON c.parent_conversation_id = t.cid
                    )
                    SELECT conversation_id, parent_conversation_id, title, agent_name,
                           status, not_fully_idle, killed, last_modified_time, last_user_input_time
                    FROM conversation_summaries
                    WHERE conversation_id IN (SELECT cid FROM tree)
                    ORDER BY last_user_input_time ASC, last_modified_time ASC`,
                )
                .all(parentId) as unknown as SummaryRow[];

            for (const row of rows) {
                const cid = asString(row.conversation_id)?.trim();
                if (!cid) continue;
                const updatedAt = normalizeAgyDateTime(row.last_modified_time);
                const prev = byId.get(cid);
                const prevMs = prev?.updatedAt ? Date.parse(prev.updatedAt) : -1;
                const nextMs = updatedAt ? Date.parse(updatedAt) : -1;
                if (prev && nextMs < prevMs) continue;
                const rawStatus = String(row.status ?? "").toUpperCase();
                const isKilled = Number(row.killed ?? 0) !== 0;
                const status: NativeSubagentSnapshot["status"] = isKilled
                    ? "terminated"
                    : rawStatus.includes("RUNNING") || Number(row.not_fully_idle ?? 0) !== 0
                      ? "running"
                      : rawStatus.includes("ERROR") || rawStatus.includes("FAILED")
                        ? "failed"
                        : "idle";
                if (
                    prev &&
                    nextMs === prevMs &&
                    prev.status !== "running" &&
                    status === "running"
                ) {
                    continue;
                }
                const transcriptPath =
                    status === "running"
                        ? resolveBrainTranscriptPath(cid, opts.args, opts.homeDir, opts.geminiHome)
                        : undefined;
                const activeTool = transcriptPath
                    ? readActiveToolFromTranscriptTail(transcriptPath)
                    : undefined;
                const agentType = asString(row.agent_name)?.trim();
                const callId = opts.callIdByExternalId?.get(cid);
                const createdAt = normalizeAgyDateTime(row.last_user_input_time) ?? updatedAt;
                byId.set(cid, {
                    externalId: cid,
                    parentExternalId: asString(row.parent_conversation_id)?.trim() ?? parentId,
                    ...(callId ? { callId } : {}),
                    displayName:
                        opts.displayNameByExternalId?.get(cid) ??
                        asString(row.title)?.trim() ??
                        agentType ??
                        cid.slice(0, 8),
                    ...(agentType ? { agentType } : {}),
                    status,
                    ...(activeTool ? { activeTool } : {}),
                    ...(createdAt ? { createdAt } : {}),
                    ...(updatedAt ? { updatedAt } : {}),
                });
            }
        } catch {
            // ignore locked or missing table
        } finally {
            try {
                db?.close();
            } catch {
                // ignore
            }
        }
    }

    return [...byId.values()];
}

const cleanAgyText = (raw: string): string =>
    (/<SYSTEM_MESSAGE>[\s\S]*?\bcontent=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/iu.exec(raw)?.[1] ?? raw)
        .replace(/<\/?USER_REQUEST>/giu, "")
        .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/giu, "")
        .replace(/^Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?/iu, "")
        .trim();

function parseAgyArgValue(v: unknown): JsonValue {
    if (typeof v !== "string" || !v.trim()) return toJsonValue(v) ?? null;
    try {
        return toJsonValue(JSON.parse(v.trim())) ?? v;
    } catch {
        return v;
    }
}

export async function readAgySubagentTranscript(opts: {
    readonly conversationId: string;
    readonly args?: readonly string[];
    readonly homeDir?: string;
    readonly geminiHome?: string;
    readonly limit?: number;
    readonly signal?: AbortSignal;
}): Promise<StepItem[]> {
    if (opts.signal?.aborted) return [];
    const file = resolveBrainTranscriptPath(
        opts.conversationId,
        opts.args,
        opts.homeDir,
        opts.geminiHome,
    );
    if (!file) return [];

    const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 80)), 400);
    const items: StepItem[] = [];
    const openCalls: Array<{ readonly callId: string; readonly toolName: string }> = [];
    let stepSeq = 0;
    let turnNum = 0;
    let lastTs = new Date().toISOString();

    const push = (createdAt: string, fields: Record<string, unknown>, includeTurn = true) => {
        items.push({
            threadId: opts.conversationId,
            ...(includeTurn ? { turnId: `turn-${Math.max(1, turnNum)}` } : {}),
            seq: ++stepSeq,
            createdAt,
            ...fields,
        } as StepItem);
        if (items.length > limit) items.shift();
    };

    const input = createReadStream(file, { encoding: "utf8", highWaterMark: 64 * 1024 });
    const rl = createInterface({ input, crlfDelay: Infinity });
    try {
        for await (const line of rl) {
            if (opts.signal?.aborted) break;
            if (!line.trim()) continue;
            let row: unknown;
            try {
                row = JSON.parse(line);
            } catch {
                continue;
            }
            if (!isRecord(row)) continue;
            const createdAt = (lastTs = asString(row.created_at) ?? lastTs);
            const rType = String(row.type ?? "").toUpperCase();
            const rSt = String(row.status ?? "").toUpperCase();
            const baseId = `agy-${asNumber(row.step_index) ?? stepSeq + 1}`;

            if (rType === "USER_INPUT" || rType === "SYSTEM_MESSAGE") {
                const rawContent = typeof row.content === "string" ? row.content : "";
                const text = cleanAgyText(rawContent);
                if (!text) continue;
                if (rType === "SYSTEM_MESSAGE" && /\bsender=system\b/iu.test(rawContent)) {
                    push(
                        createdAt,
                        { id: baseId, kind: "status_note", text, level: "info" },
                        turnNum > 0,
                    );
                } else {
                    turnNum += 1;
                    push(createdAt, { id: baseId, kind: "user_message", text });
                }
            } else if (rType === "PLANNER_RESPONSE") {
                if (turnNum === 0) turnNum = 1;
                const thinking = asString(row.thinking)?.trim();
                if (thinking)
                    push(createdAt, { id: `${baseId}:r`, kind: "reasoning", text: thinking });
                const callStatus = ACTIVE_STEP_STATUS.has(rSt)
                    ? "running"
                    : FAILED_STEP_STATUS.has(rSt)
                      ? "failed"
                      : "completed";
                (Array.isArray(row.tool_calls) ? row.tool_calls : []).forEach((tc, idx) => {
                    if (!isRecord(tc)) return;
                    const toolName = asString(tc.name) ?? "tool";
                    const callId = asString(tc.id) ?? `${baseId}:tc:${idx}`;
                    const argObj = isRecord(tc.args)
                        ? Object.fromEntries(
                              Object.entries(tc.args).map(([k, v]) => [k, parseAgyArgValue(v)]),
                          )
                        : tc.args !== undefined
                          ? parseAgyArgValue(tc.args)
                          : {};
                    openCalls.push({ callId, toolName });
                    push(createdAt, {
                        id: `${baseId}:tc:${idx}`,
                        kind: "tool_call",
                        callId,
                        toolName,
                        input: argObj,
                        status: callStatus,
                    });
                });
                const text = asString(row.content)?.trim();
                if (text) push(createdAt, { id: `${baseId}:a`, kind: "assistant_message", text });
            } else if (rType === "GENERIC") {
                const call = openCalls.shift();
                if (!call) continue;
                const out = cleanAgyText(typeof row.content === "string" ? row.content : "");
                const exitCode = asNumber(row.exit_code);
                const isError =
                    FAILED_STEP_STATUS.has(rSt) || (exitCode !== undefined && exitCode !== 0);
                push(createdAt, {
                    id: `${baseId}:tr`,
                    kind: "tool_result",
                    callId: call.callId,
                    toolName: call.toolName,
                    ...(out ? { output: out } : {}),
                    ...(isError ? { isError: true } : {}),
                });
            }
        }
    } finally {
        rl.close();
        input.destroy();
    }
    return items;
}
