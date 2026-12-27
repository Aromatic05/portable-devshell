import { existsSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import { pickRec, type TurnState } from "../process/WarmHandle.js";

export const AGY_DEFAULT_MODES = ["default", "plan", "auto_edit", "auto"] as const;
export const inferAgyModelContextWindow = Core.inferModelContextWindow;

const AGY_USAGE_WIN: Readonly<Record<string, [C.UsageQuotaWindow["kind"], string, number]>> = {
    "5h": ["session", "Session", 300],
    weekly: ["weekly", "Weekly", 10_080],
    monthly: ["monthly", "Monthly", 43_200],
};
const TSV_WIN: readonly [RegExp, C.UsageQuotaWindow["kind"], number][] = [
    [/five hour|5 hour|5h|session/u, "session", 300],
    [/week|7d/u, "weekly", 10_080],
    [/month|30d/u, "monthly", 43_200],
];

export const isAgyCmd = (cmd: string): boolean =>
    basename(cmd)
        .replace(/\.(exe|cmd|bat)$/iu, "")
        .toLowerCase() === "agy";

export const cmpVer = (a: readonly number[], b: readonly number[]): number =>
    a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

export function parseAntigravityVersion(
    v: string | null | undefined,
): readonly [number, number, number] | undefined {
    const m = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/u.exec(v?.trim() ?? "");
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

export function getAgyPromptAppendFlag(caps: Record<string, unknown>): boolean | undefined {
    const sp = pickRec(pickRec(pickRec(caps, "_meta"), "antigravity"), "systemPrompt");
    return typeof sp?.append === "boolean" ? sp.append : undefined;
}

export function resolveAntigravitySessionMode(
    profile: C.ApprovalProfile,
    ids: readonly string[],
): string {
    if (profile === "plan") return ids.includes("plan") ? "plan" : "default";
    if (profile === "full-auto") return ids.includes("auto") ? "auto" : "default";
    return "default";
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
        } else if (wt === 1) pos += 8;
        else if (wt === 2) {
            const lenRes = readPbVarint(buf, pos);
            if (!lenRes) return undefined;
            const len = Number(lenRes[0]);
            pos = lenRes[1];
            if (len < 0 || pos + len > buf.length) return undefined;
            if (fn === fieldNo && expectWire === 2) return buf.subarray(pos, pos + len);
            pos += len;
        } else if (wt === 5) pos += 4;
        else return undefined;
    }
    return undefined;
}

function parseCliFlag(args: readonly string[] | undefined, flag: string): string | undefined {
    for (let i = 0; i < (args?.length ?? 0); i += 1) {
        const a = args![i]!;
        if (a === flag && args![i + 1]) return args![i + 1];
        if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
    }
    return undefined;
}

export function readAgySessionContextWindow(
    sessionId: string | undefined,
    args?: readonly string[],
    homeDir?: string,
): number | undefined {
    const sid = sessionId?.trim();
    if (!sid || sid.includes("/") || sid.includes("\\") || sid.includes("..")) return undefined;
    const home = homeDir?.trim() || homedir();
    const rawGem = parseCliFlag(args, "--gemini-dir");
    const geminiDir = rawGem
        ? rawGem.startsWith("~/")
            ? join(home, rawGem.slice(2))
            : rawGem
        : join(home, ".gemini");
    const dbPath = join(
        geminiDir,
        parseCliFlag(args, "--app-data-dir") || "antigravity-cli",
        "conversations",
        `${sid}.db`,
    );
    if (!existsSync(dbPath)) return undefined;
    let db: DatabaseSync | undefined;
    try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const row = db.prepare("SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1").get() as
            { data?: unknown } | undefined;
        if (!(row?.data instanceof Uint8Array)) return undefined;
        const f1 = readPbField(row.data, 1, 2);
        const f9 = f1 instanceof Uint8Array ? readPbField(f1, 9, 2) : undefined;
        const f10 = f9 instanceof Uint8Array ? readPbField(f9, 10, 2) : undefined;
        const maxTokens = f10 instanceof Uint8Array ? readPbField(f10, 4, 0) : undefined;
        return typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens >= 1
            ? Math.floor(maxTokens)
            : undefined;
    } catch {
        return undefined;
    } finally {
        try {
            db?.close();
        } catch {
            /* ignore close error */
        }
    }
}

export const resolveAgyContextWindow = (ts: TurnState): number | undefined =>
    ts.handle.isAgySession && ts.handle.sessionId
        ? readAgySessionContextWindow(ts.handle.sessionId, ts.inst.args, ts.homeDir)
        : undefined;

export function syncAgyContextWindow(ts: TurnState): void {
    const win = resolveAgyContextWindow(ts);
    if (win !== undefined && ts.emittedContextWindow !== win) {
        ts.contextWindow = win;
        ts.emittedContextWindow = win;
        ts.ctx.emit({ type: "driver_metadata_discovered", contextWindow: win });
    }
}

export async function ensureManagedAgyStrictAgent(
    keepWebSearch: boolean,
    homeDir?: string,
): Promise<string> {
    const name = keepWebSearch ? "devshell-strict" : "devshell-strict-noweb";
    const target = join(homeDir?.trim() || homedir(), ".gemini", "config", "agents", `${name}.md`);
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
DevShell MCP tools (\`ds_file_read\`, \`ds_file_edit\`, \`ds_file_glob\`, \`ds_file_grep\`, \`ds_bash_run\`, \`tool_search\`, \`tool_call\`, \`agent_spawn\`) are attached directly via MCP server \`devshell-harness\`.
Use those DevShell MCP tools (and \`tool_search\` / \`tool_call\` for additional DevShell, memory, and collaboration tools) for all workspace file, shell, task, memory, and subagent operations.
`;
    try {
        if ((await readFile(target, "utf8")) === content) return name;
    } catch (e) {
        if (!Core.isRecord(e) || e.code !== "ENOENT") throw e;
    }
    await Core.writeAtomicFile0600(target, content);
    return name;
}

export async function cleanupManagedAgyStrictAgents(homeDir?: string): Promise<void> {
    const dir = join(homeDir?.trim() || homedir(), ".gemini", "config", "agents");
    await Promise.all(
        ["devshell-strict.md", "devshell-strict-noweb.md"].map((f) =>
            unlink(join(dir, f)).catch((e) => {
                if (!Core.isRecord(e) || e.code !== "ENOENT") throw e;
            }),
        ),
    );
}

function stripTerm(line: string): string {
    const s = line.includes("\r") ? line.slice(line.lastIndexOf("\r") + 1) : line;
    let out = "";
    for (let i = 0; i < s.length; i += 1) {
        if (s.charCodeAt(i) === 0x1b && s[i + 1] === "[") {
            let j = i + 2;
            while (j < s.length && (s.charCodeAt(j) < 0x40 || s.charCodeAt(j) > 0x7e)) j += 1;
            i = j;
        } else out += s[i];
    }
    return out.trim();
}

export function parseAgyModelsOutput(stdout: string): C.ModelDescriptor[] {
    const byId = new Map<string, Core.RawModelEntry>();
    for (const rawLine of stdout.split("\n")) {
        let line = stripTerm(rawLine);
        if (!line || line.toLowerCase().startsWith("fetching ")) continue;
        let isDefault = /^\*\s+/u.test(line);
        if (isDefault) line = line.replace(/^\*\s+/u, "").trim();
        if (/(?:^|\s)(?:\(default\)|\[default\])(?=\s|$)/iu.test(line)) {
            isDefault = true;
            line = line.replace(/\s*(?:\(default\)|\[default\])/giu, "").trim();
        }
        const parts = (line.includes("\t") ? line.split("\t") : line.split(/\s{2,}/u))
            .map((p) => p.trim())
            .filter(Boolean);
        const id = parts.length >= 2 ? parts[0] : !line.includes(" ") ? line : "";
        const label = parts.length >= 2 ? parts.slice(1).join(" ") : undefined;
        if (!id || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u.test(id) || byId.has(id)) continue;
        byId.set(id, {
            id,
            ...Core.compactObj({ label, isDefault: isDefault ? true : undefined }),
        });
    }
    return Core.foldEffortSuffixedModels([...byId.values()], { defaultSupportsVision: true });
}

const roundPcts = (raw: number): readonly [number, number] => {
    const rem = Math.round(Math.min(100, Math.max(0, raw)) * 10) / 10;
    return [rem, Math.max(0, Math.round((100 - rem) * 10) / 10)];
};

export const usageRes = (
    checkedAt: string,
    extra: Partial<Omit<C.DriverUsageLimits, "checkedAt" | "source">>,
): C.DriverUsageLimits => ({
    checkedAt,
    windows: [],
    source: "active_probe",
    ...Core.compactObj(extra),
});

export function parseAgyUsageJsonOutput(
    stdout: string,
    checkedAt = new Date().toISOString(),
): C.DriverUsageLimits | undefined {
    const trimmed = stdout.trim();
    if (!trimmed.startsWith("{")) return undefined;
    let raw: unknown;
    try {
        raw = JSON.parse(trimmed);
    } catch {
        return undefined;
    }
    if (!Core.isRecord(raw)) return undefined;

    const cmd = pickRec(raw, "command");
    const data = pickRec(cmd, "data");
    const groups = data && Array.isArray(data.groups) ? data.groups : undefined;
    if (
        Core.asString(raw.status) !== "SUCCESS" ||
        Core.asString(cmd?.name) !== "usage" ||
        !data ||
        !groups
    ) {
        return usageRes(checkedAt, { message: "Failed to read Antigravity usage limits." });
    }
    const acct = pickRec(raw, "account") ?? pickRec(data, "account");
    const email = [
        Core.pickString(data, "email", "accountEmail", "account_email", "id_token_email"),
        Core.asOptionalString(acct?.email),
        Core.pickString(raw, "email", "accountEmail", "account_email"),
    ].find((c) => c?.includes("@"));

    const recs = groups.filter(Core.isRecord);
    if (
        recs.every((g) => !Array.isArray(g.buckets) || g.buckets.length === 0) &&
        recs.some((g) => /contact your administrator/iu.test(Core.asString(g.description) ?? ""))
    ) {
        return usageRes(checkedAt, {
            unsupported: true,
            message:
                "Google does not report remaining quota for this account. Ask your administrator for usage details.",
            accountEmail: email,
        });
    }

    const windows: C.UsageQuotaWindow[] = [];
    for (const g of recs) {
        const gName = Core.asOptionalString(g.name)?.replace(
            /^(gemini|claude and gpt)\s+models$/iu,
            "$1",
        );
        for (const b of Array.isArray(g.buckets) ? g.buckets : []) {
            if (!Core.isRecord(b)) continue;
            const id = Core.asOptionalString(b.id);
            const frac = Core.asNumber(b.remaining_fraction);
            if (!id || frac === undefined) continue;
            const rRaw = Core.asOptionalString(b.reset_time);
            const rMs = rRaw ? Date.parse(rRaw) : NaN;
            if (rRaw && Number.isFinite(rMs) && rMs <= 0) continue;
            const resetsAt = rRaw && Number.isFinite(rMs) ? new Date(rMs).toISOString() : rRaw;
            const win = AGY_USAGE_WIN[Core.asOptionalString(b.window) ?? ""];
            const fam =
                gName ||
                (id.startsWith("gemini-")
                    ? "Gemini"
                    : id.startsWith("3p-")
                      ? "Claude and GPT"
                      : "Antigravity");
            const [remainingPercent, usedPercent] = roundPcts(frac * 100);
            const suffix = win?.[0] ?? (Core.asOptionalString(b.name) || "quota");
            windows.push({
                id,
                kind: win?.[0] ?? "other",
                label: win && fam.toLowerCase() === "gemini" ? win[1] : `${fam} ${suffix}`,
                usedPercent,
                remainingPercent,
                ...Core.compactObj({ resetsAt, windowDurationMins: win?.[2] }),
            });
        }
    }
    return windows.length === 0
        ? usageRes(checkedAt, {
              message: "Failed to read Antigravity usage: no active quota windows returned.",
              accountEmail: email,
          })
        : usageRes(checkedAt, { windows, accountEmail: email });
}

export function parseAgyUsageOutput(
    stdout: string,
    checkedAt = new Date().toISOString(),
): C.DriverUsageLimits {
    const windows: C.UsageQuotaWindow[] = [];
    for (const rawLine of stdout.split("\n")) {
        const line = stripTerm(rawLine);
        if (!line || line.toLowerCase().startsWith("fetching ")) continue;
        const cols = (line.includes("\t") ? line.split("\t") : line.split(/\s{2,}/u)).map((p) =>
            p.trim(),
        );
        if (cols.length < 3 || cols.some((c) => c.toLowerCase() === "disabled")) continue;
        const [group, metric, valRaw, resRaw] = cols;
        const pct = group && metric && valRaw ? /^(\d+(?:\.\d+)?)%$/u.exec(valRaw)?.[1] : undefined;
        if (!pct) continue;
        const [remainingPercent, usedPercent] = roundPcts(Number.parseFloat(pct));
        const m = TSV_WIN.find(([re]) => re.test(metric.toLowerCase()));
        const slug = `${group}_${metric}`
            .toLowerCase()
            .replace(/[^a-z0-9]+/gu, "_")
            .replace(/^_+|_+$/gu, "");
        const resetsAt =
            resRaw && resRaw !== "-" && resRaw.toLowerCase() !== "n/a" ? resRaw : undefined;
        windows.push({
            id: slug || `window_${windows.length + 1}`,
            kind: m?.[1] ?? "other",
            label: `${group} — ${metric}`,
            usedPercent,
            remainingPercent,
            ...Core.compactObj({ resetsAt, windowDurationMins: m?.[2] }),
        });
    }
    return usageRes(checkedAt, { windows });
}
