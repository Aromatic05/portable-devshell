import { isAbsolute, resolve, sep } from "node:path";

import type * as C from "@portable-devshell/harness-contracts";
import * as Core from "@portable-devshell/harness-driver-core";

import { type AcpToolId, type TurnState } from "../process/WarmHandle.js";

const DIFF_SINGLE_OPS = new Set(["add", "delete", "modify", "copy"]);
const PATH_KEYS = ["path", "filePath", "file_path", "TargetFile", "AbsolutePath", "target_file"];
export type AcpPermOpt = { optionId: string; name?: string; kind?: string };
export const CANCEL_OUTCOME = { outcome: { outcome: "cancelled" } } as const;
export const selectOptOutcome = (optionId: string) => ({
    outcome: { outcome: "selected", optionId },
});
export function resolveToolSource(name: string, mcp?: Core.DriverMcpInjection): C.ToolCallSource {
    if (
        mcp &&
        (name.startsWith(`${mcp.serverName}:`) ||
            name.startsWith(`mcp__${mcp.serverName}__`) ||
            name.startsWith(`mcp_${mcp.serverName}_`))
    )
        return "bridge";
    return name.startsWith("mcp__") || name.startsWith("mcp_") ? "mcp" : "builtin";
}
export function extractAcpToolIdentity(
    toolCall: Record<string, unknown>,
    mcp?: Core.DriverMcpInjection,
    fallbackName = "tool_call",
): AcpToolId {
    const title = Core.asOptionalString(toolCall.title);
    const kind = Core.asOptionalString(toolCall.kind);
    const rawIn = Core.pickRecord(toolCall, "rawInput");
    const meta = Core.pickRecord(toolCall, "_meta");
    const make = (toolName: string, fb: string, forced?: C.ToolCallSource): AcpToolId => {
        let summary = fb;
        if (toolName === "invoke_subagent") {
            const lbl = Core.pickString(rawIn, "Role", "role", "TypeName", "typeName");
            if (lbl) summary = `Subagent: ${lbl}`;
        } else if (toolName === "swarm") {
            const act = Core.asOptionalString(rawIn?.action);
            const target = Core.pickString(rawIn, "name", "title");
            const nm = Core.asOptionalString(rawIn?.name);
            if (act && target) summary = `Swarm ${act}: ${target}`;
            else if (act) summary = `Swarm ${act}`;
            else if (nm) summary = `Swarm: ${nm}`;
        }
        return { toolName, source: forced ?? resolveToolSource(toolName, mcp), summary };
    };
    const metaMcp = Core.pickRecord(meta, "mcp");
    const srv = Core.asOptionalString(rawIn?.ServerName) ?? Core.asOptionalString(metaMcp?.server);
    const tool = Core.asOptionalString(rawIn?.ToolName) ?? Core.asOptionalString(metaMcp?.tool);
    if (srv && tool) return make(`mcp__${srv}__${tool}`, title ?? `Call mcp__${srv}__${tool}`);
    const explicit =
        Core.pickString(toolCall, "toolName", "name") ??
        Core.pickString(meta, "toolName", "tool_name") ??
        Core.asOptionalString(Core.pickRecord(meta, "claudeCode")?.toolName);
    if (explicit) {
        if (mcp && explicit.startsWith(`mcp_${mcp.serverName}_`)) {
            const t = explicit.slice(`mcp_${mcp.serverName}_`.length);
            if (t) {
                const norm = `mcp__${mcp.serverName}__${t}`;
                return make(norm, title ?? `Approve ACP permission for "${norm}"`, "bridge");
            }
        }
        return make(explicit, title ?? `Approve ACP permission for "${explicit}"`);
    }
    if (title && typeof rawIn?.CommandLine !== "string") {
        const rest = /^(?:Run|Running)\s+mcp_([A-Za-z0-9_-]+)\??$/u.exec(title)?.[1];
        if (rest) {
            if (mcp && rest.startsWith(`${mcp.serverName}_`)) {
                const t = rest.slice(mcp.serverName.length + 1);
                if (t) return make(`mcp__${mcp.serverName}__${t}`, title, "bridge");
            }
            return make(`mcp_${rest}`, title);
        }
    }
    const native = title ? /^(?:Run|Running)\s+([a-z][a-z0-9_]*)\??$/u.exec(title)?.[1] : undefined;
    if (native && title) return make(native, title);
    const toolName = title || kind || fallbackName;
    return make(toolName, title ?? `Approve ACP permission for "${toolName}"`);
}
export const isBridgePerm = (
    tc: Record<string, unknown>,
    toolName: string,
    mcp?: Core.DriverMcpInjection,
): boolean =>
    mcp !== undefined &&
    typeof Core.pickRecord(tc, "rawInput")?.CommandLine !== "string" &&
    resolveToolSource(toolName, mcp) === "bridge";
export function selectPermOutcome(
    decision: C.ApprovalDecision,
    opts: readonly AcpPermOpt[],
): Record<string, unknown> {
    const pick = (kinds: readonly string[]) =>
        kinds.map((k) => opts.find((o) => o.kind === k)).find(Boolean);
    const allowKinds = Core.isSessionScopeApproval(decision)
        ? ["allow_always", "allow_once"]
        : ["allow_once", "allow_always"];
    const chosen = Core.isApprovalAllowed(decision)
        ? (pick(allowKinds) ?? opts.find((o) => o.kind?.startsWith("allow_")))
        : pick(["reject_once", "reject_always"]);
    return chosen ? selectOptOutcome(chosen.optionId) : CANCEL_OUTCOME;
}
function isValidPath(v: unknown): v is string {
    if (typeof v !== "string" || !v.trim() || v.includes("\0")) return false;
    return (
        isAbsolute(v) ||
        (!v.startsWith("~") &&
            !/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(v) &&
            !(sep === "/" && v.includes("\\")))
    );
}
function extractChangedPaths(tc: Record<string, unknown>): readonly string[] | "unknown" {
    const paths = new Set<string>();
    let ok = true;
    const add = (v: unknown) => {
        if (isValidPath(v)) paths.add(v);
        else ok = false;
    };
    if (Array.isArray(tc.locations))
        for (const l of tc.locations) add(Core.isRecord(l) ? l.path : undefined);
    else if (tc.locations != null) ok = false;
    if (Array.isArray(tc.content)) {
        for (const e of tc.content) {
            if (!Core.isRecord(e)) ok = false;
            else if (e.type === "content" || e.type === "terminal") continue;
            else if (e.type !== "diff") ok = false;
            else if (e.changes == null) add(e.path);
            else if (!Array.isArray(e.changes)) ok = false;
            else {
                if (e.path != null) add(e.path);
                for (const ch of e.changes) {
                    if (!Core.isRecord(ch)) ok = false;
                    else if (ch.operation === "move") {
                        add(ch.oldPath);
                        add(ch.path);
                    } else if (
                        typeof ch.operation === "string" &&
                        DIFF_SINGLE_OPS.has(ch.operation)
                    )
                        add(ch.path);
                    else ok = false;
                }
            }
        }
    } else if (tc.content != null) ok = false;
    const rawIn = Core.pickRecord(tc, "rawInput");
    for (const k of PATH_KEYS) if (rawIn?.[k] != null) add(rawIn[k]);
    return ok && paths.size <= 256 ? [...paths] : "unknown";
}
export function evalAgyPerm(
    ts: TurnState,
    tc: Record<string, unknown>,
    toolName: string,
): "allow" | "ask" {
    const auto = ts.profile === "workspace-auto" || ts.profile === "full-auto";
    if (auto && isBridgePerm(tc, toolName, ts.mcp)) return "allow";
    if (ts.profile === "full-auto") return ts.handle.currentModeId === "auto" ? "ask" : "allow";
    if (ts.profile !== "workspace-auto") return "ask";
    const kind = Core.asOptionalString(tc.kind)?.toLowerCase() ?? "";
    if (kind === "read" || kind === "search" || kind === "think") return "allow";
    if (kind !== "edit" && kind !== "delete" && kind !== "move") return "ask";
    const paths = extractChangedPaths(tc);
    if (paths === "unknown" || paths.length === 0) return "ask";
    if (
        (ts.ctx.capabilityBoundary ?? ts.ctx.thread.capabilityBoundary)?.workspaceScope ===
        "unrestricted"
    )
        return "allow";
    const root = Core.canonicalizePathRealSync(ts.cwd);
    if (!root) return "ask";
    return paths.every((p) => {
        const real = Core.canonicalizePathRealSync(isAbsolute(p) ? p : resolve(ts.cwd, p));
        return real !== undefined && Core.isPathWithinRoot(root, real);
    })
        ? "allow"
        : "ask";
}
