import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type {
    ApprovalProfile,
    DriverModelInfo,
    DriverQuotaSnapshot,
    DriverQuotaWindow,
} from "@portable-devshell/harness-contracts";
import {
    asNumber,
    asString,
    foldEffortModels,
    isRecord,
    pickRecord,
    pickString,
} from "@portable-devshell/harness-driver-core";

export const AGY_BRAIN_URI_RE =
    /\/brain\/([A-Za-z0-9._-]{4,128})\/\.system_generated\/logs\/transcript\.jsonl/u;

const ANSI_CSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "gu");

const CONV_KEYS = [
    "conversationId",
    "conversation_id",
    "subagentConversationId",
    "subagent_conversation_id",
    "childConversationId",
    "child_conversation_id",
    "agentId",
    "agent_id",
    "subagentId",
    "subagent_id",
] as const;

export const cmpVer = (a: readonly number[], b: readonly number[]): number =>
    (a[0] ?? 0) - (b[0] ?? 0) || (a[1] ?? 0) - (b[1] ?? 0) || (a[2] ?? 0) - (b[2] ?? 0);

export function parseAntigravityVersion(
    v: string | null | undefined,
): readonly [number, number, number] | undefined {
    const m = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/u.exec(v?.trim() ?? "");
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

export function getAgyPromptAppendFlag(caps: Record<string, unknown>): boolean | undefined {
    const meta = pickRecord(caps, "_meta");
    const agy = meta ? pickRecord(meta, "antigravity") : undefined;
    const sp = agy ? pickRecord(agy, "systemPrompt") : undefined;
    return typeof sp?.append === "boolean" ? sp.append : undefined;
}

export function resolveAgyMode(
    profile: ApprovalProfile,
    availableModes: readonly string[],
): string | undefined {
    if (availableModes.length === 0) return undefined;
    if (profile === "plan") return availableModes.includes("plan") ? "plan" : "default";
    if (profile === "auto") return availableModes.includes("auto") ? "auto" : "default";
    return availableModes.includes("default") ? "default" : availableModes[0];
}

export function collectAgyConvIds(v: unknown, depth = 0, out = new Set<string>()): Set<string> {
    if (v == null || depth > 4) return out;
    if (typeof v === "string") {
        const uriMatch = AGY_BRAIN_URI_RE.exec(v)?.[1];
        if (uriMatch) out.add(uriMatch);
        if (v.startsWith("{") || v.startsWith("[")) {
            try {
                collectAgyConvIds(JSON.parse(v), depth + 1, out);
            } catch {
                // ignore malformed json
            }
        }
    } else if (Array.isArray(v)) {
        for (const item of v) collectAgyConvIds(item, depth + 1, out);
    } else if (isRecord(v)) {
        for (const k of CONV_KEYS) {
            const id = asString(v[k])?.trim();
            if (id) out.add(id);
        }
        const logUri = asString(v.logAbsoluteUri ?? v.log_absolute_uri);
        const uriMatch = logUri ? AGY_BRAIN_URI_RE.exec(logUri)?.[1] : undefined;
        if (uriMatch) out.add(uriMatch);
        for (const val of Object.values(v)) {
            if (typeof val === "object" && val !== null) collectAgyConvIds(val, depth + 1, out);
        }
    }
    return out;
}

const stripTerm = (line: string): string =>
    (line.includes("\r") ? line.slice(line.lastIndexOf("\r") + 1) : line)
        .replace(ANSI_CSI_RE, "")
        .trim();

const splitCols = (line: string) =>
    (line.includes("\t") ? line.split("\t") : line.split(/\s{2,}/u)).map((p) => p.trim());

export function parseAgyModelsOutput(stdout: string): DriverModelInfo[] {
    const entries: Array<{ id: string; name?: string }> = [];
    const seen = new Set<string>();
    for (const rawLine of stdout.split("\n")) {
        const line = stripTerm(rawLine)
            .replace(/^\*\s+/u, "")
            .replace(/\s*(?:\(default\)|\[default\])/giu, "")
            .trim();
        if (!line || line.toLowerCase().startsWith("fetching ")) continue;
        const parts = splitCols(line).filter(Boolean);
        const id = parts.length >= 2 ? parts[0]! : !line.includes(" ") ? line : "";
        if (!id || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u.test(id) || seen.has(id)) continue;
        seen.add(id);
        entries.push({ id, ...(parts.length >= 2 ? { name: parts.slice(1).join(" ") } : {}) });
    }
    return foldEffortModels(entries);
}

const clampPct = (v: number): number => Math.max(0, Math.min(100, Math.round(v * 10) / 10));

export function parseAgyUsageJsonOutput(
    stdout: string,
    driverInstanceId: string,
    updatedAt = new Date().toISOString(),
): DriverQuotaSnapshot | undefined {
    const trimmed = stdout.trim();
    if (!trimmed.startsWith("{")) return undefined;
    let raw: unknown;
    try {
        raw = JSON.parse(trimmed);
    } catch {
        return undefined;
    }
    if (!isRecord(raw)) return undefined;
    const cmd = pickRecord(raw, "command");
    const data = cmd ? pickRecord(cmd, "data") : undefined;
    const groups = data && Array.isArray(data.groups) ? data.groups : undefined;
    if (raw.status !== "SUCCESS" || cmd?.name !== "usage" || !data || !groups) return undefined;
    const acct = pickRecord(raw, "account") ?? pickRecord(data, "account");
    const email = [
        pickString(data, "email", "accountEmail", "account_email", "id_token_email"),
        asString(acct?.email),
        pickString(raw, "email", "accountEmail", "account_email"),
    ].find((c) => c?.includes("@"));
    const windows: DriverQuotaWindow[] = [];
    for (const g of groups.filter(isRecord)) {
        const gName = asString(g.name)?.replace(/^(gemini|claude and gpt)\s+models$/iu, "$1");
        for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
            if (!isRecord(b)) continue;
            const id = asString(b.id);
            const frac = asNumber(b.remaining_fraction);
            const reset = asString(b.reset_time);
            if (!id || frac === undefined) continue;
            if (reset && Number.isFinite(Date.parse(reset)) && Date.parse(reset) <= 0) continue;
            const w = asString(b.window) ?? "";
            const winLabel =
                w === "5h"
                    ? "Session"
                    : w === "weekly"
                      ? "Weekly"
                      : w === "monthly"
                        ? "Monthly"
                        : asString(b.name) || "Quota";
            const fam =
                gName ||
                (id.startsWith("gemini-")
                    ? "Gemini"
                    : id.startsWith("3p-")
                      ? "Claude and GPT"
                      : "Antigravity");
            windows.push({
                label: fam.toLowerCase() === "gemini" ? winLabel : `${fam} ${winLabel}`,
                usedPct: clampPct((1 - frac) * 100),
                ...(reset ? { resetsAt: reset } : {}),
            });
        }
    }
    return {
        driverInstanceId,
        accountKey: email ?? "agy-default",
        authenticated: true,
        windows,
        updatedAt,
    };
}

export function parseAgyUsageTextOutput(
    stdout: string,
    driverInstanceId: string,
    updatedAt = new Date().toISOString(),
): DriverQuotaSnapshot {
    const windows: DriverQuotaWindow[] = [];
    for (const rawLine of stdout.split("\n")) {
        const line = stripTerm(rawLine);
        if (!line || line.toLowerCase().startsWith("fetching ")) continue;
        const cols = splitCols(line);
        if (cols.length < 3 || cols.some((c) => c.toLowerCase() === "disabled")) continue;
        const [group, metric, valRaw, resRaw] = cols;
        const pct = group && metric && valRaw ? /^(\d+(?:\.\d+)?)%$/u.exec(valRaw)?.[1] : undefined;
        if (!pct) continue;
        const resetsAt =
            resRaw && resRaw !== "-" && resRaw.toLowerCase() !== "n/a" ? resRaw : undefined;
        windows.push({
            label: `${group} — ${metric}`,
            usedPct: clampPct(100 - clampPct(Number.parseFloat(pct))),
            ...(resetsAt ? { resetsAt } : {}),
        });
    }
    return {
        driverInstanceId,
        accountKey: "agy-default",
        authenticated: windows.length > 0,
        windows,
        updatedAt,
    };
}

export async function ensureManagedAgyStrictAgent(
    keepWebSearch: boolean,
    homeDir?: string,
    geminiHome?: string,
): Promise<string> {
    const name = keepWebSearch ? "devshell-strict" : "devshell-strict-noweb";
    const home = homeDir?.trim() || homedir();
    const rawGemini = geminiHome?.trim();
    const geminiDir = rawGemini
        ? rawGemini.startsWith("~/")
            ? join(home, rawGemini.slice(2))
            : rawGemini
        : join(home, ".gemini");
    const target = join(geminiDir, "config", "agents", `${name}.md`);
    const content = `---
name: ${name}
description: Managed strict DevShell agent (disables local filesystem and shell builtins)
mainAgent: true
excludeDefaultComponents: true
tools:
  - ask_question
  - update_steps
  - update_focus${keepWebSearch ? "\n  - search_web" : ""}
---
You are running inside Portable DevShell Harness in strict DevShell mode.
Local filesystem and shell built-in tools are intentionally disabled.
DevShell MCP tools are attached directly via MCP server \`devshell-harness\`.
`;
    try {
        if ((await readFile(target, "utf8")) === content) return name;
    } catch (e) {
        if (!isRecord(e) || e.code !== "ENOENT") throw e;
    }
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, content, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, target);
    return name;
}
