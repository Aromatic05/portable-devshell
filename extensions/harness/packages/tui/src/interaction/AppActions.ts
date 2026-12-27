import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as K from "@portable-devshell/harness-contracts";
import type { HarnessClient, HarnessClientState } from "@portable-devshell/harness-client-runtime";

import * as C from "./ComposerState.js";
import * as SC from "./SlashCommands.js";
import * as SF from "../state/StepFormatting.js";
import * as VM from "../state/ViewModel.js";
import {
    copyToClipboardOsc52,
    type DiffStdoutStream,
    type TerminalScreenSession,
} from "../terminal/TerminalScreen.js";

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const wrapIdx = (cur: number, delta: number, len: number) => (cur + delta + len) % len;
export const recField = (v: unknown, k: string) =>
    typeof v === "object" && v !== null && !Array.isArray(v)
        ? (v as Record<string, unknown>)[k]
        : undefined;

export const SB_DELTA: Record<string, -1 | 1> = { j: 1, down: 1, k: -1, up: -1 };
export const OV_DELTA: Record<string, -1 | 1> = { up: -1, "^p": -1, down: 1, "^n": 1 };
export const SB_FOLD: Record<string, "c" | "e" | "t"> = {
    h: "c",
    left: "c",
    l: "e",
    right: "e",
    " ": "t",
    space: "t",
};
export const APPR_KEYS: Record<string, K.ApprovalDecision> = {
    y: "approve",
    r: "approve_rule",
    s: "approve_session",
    d: "deny",
};
export const EDITORS: Record<string, (s: C.ComposerBufferState) => C.ComposerBufferState> = {
    left: C.composerMoveLeft,
    right: C.composerMoveRight,
    home: C.composerMoveLineStart,
    "^a": C.composerMoveLineStart,
    end: C.composerMoveLineEnd,
    "^e": C.composerMoveLineEnd,
    "^w": C.composerDeleteWordBackward,
    "M-bs": C.composerDeleteWordBackward,
    "^u": C.composerKillLineBefore,
    backspace: C.composerBackspace,
    delete: C.composerDeleteForward,
    space: (s) => C.composerInsertText(s, " "),
};

export function copyLatestToClipboard(
    tab: VM.DetailTab,
    detail: HarnessClientState["threadDetails"][string] | undefined,
    diffIdx: number,
): string {
    const copy = (text: string, ok: string) =>
        copyToClipboardOsc52(text) ? ok : "Clipboard copy failed.";
    if (tab === "diff") {
        const files = detail?.diff ?? [];
        const tgt = diffIdx >= 0 && diffIdx < files.length ? [files[diffIdx]] : files;
        const patch = tgt
            .map((f) => f.patch)
            .filter(Boolean)
            .join("\n");
        return patch
            ? copy(
                  patch,
                  `Copied ${tgt.length} diff file${tgt.length === 1 ? "" : "s"} to clipboard (OSC 52).`,
              )
            : "Nothing in diff to copy.";
    }
    const last = [...(detail?.items ?? [])]
        .reverse()
        .find((it) => it.kind === "assistant_message" && it.text.trim());
    return last?.kind === "assistant_message"
        ? copy(
              last.text,
              `Copied latest assistant response (${last.text.length} chars) via OSC 52.`,
          )
        : "No assistant message available to copy.";
}

export function runExternalPromptEditor(
    text: string,
    screenSession?: TerminalScreenSession,
    diffStdout?: DiffStdoutStream,
): { text?: string; notice: string } {
    const [cmd = "vi", ...args] = (process.env.VISUAL || process.env.EDITOR || "vi")
        .trim()
        .split(/\s+/u)
        .filter(Boolean);
    const dir = mkdtempSync(join(tmpdir(), "devshell-tui-edit-"));
    const file = join(dir, "prompt.md");
    try {
        writeFileSync(file, text, "utf8");
        screenSession?.pauseForExternalEditor();
        const r = spawnSync(cmd, [...args, file], { stdio: "inherit" });
        return r.error
            ? { notice: `Editor "${cmd}" failed: ${r.error.message}` }
            : {
                  text: readFileSync(file, "utf8").replace(/\r?\n$/u, ""),
                  notice: `Loaded prompt from ${cmd}.`,
              };
    } catch (e: unknown) {
        return { notice: `External editor error: ${errMsg(e)}` };
    } finally {
        screenSession?.resumeAfterExternalEditor();
        diffStdout?.resetDiff();
        rmSync(dir, { recursive: true, force: true });
    }
}

export function buildApprovalBannerLines(
    appr: K.ApprovalRecord | undefined,
    contentW: number,
): string[] {
    if (!appr) return [];
    const preview = SF.formatApprovalInputPreview(appr.input, Math.max(20, contentW - 28));
    const sum = preview ? `${appr.summary} · ${preview}` : appr.summary;
    const rH = appr.suggestedRule ? ` · ^R ${appr.suggestedRule.label}` : "";
    const act =
        contentW >= 60
            ? `┃ Ctrl+Y Approve${rH} · Ctrl+S Session · Ctrl+D Deny`
            : `┃ ^Y Approve${appr.suggestedRule ? " · ^R Rule" : ""} · ^S Sess · ^D Deny`;
    return [`┃ ! APPROVAL [${appr.source}:${appr.toolName}] ${sum}`, act];
}

export function buildQuestionBannerLines(q: K.UserQuestionRecord | undefined): string[] {
    if (!q) return [];
    const opts = q.options ?? [];
    const free = q.allowFreeText !== false ? " or custom reply" : "";
    return [
        `┃ ? QUESTION ${q.header ? `[${q.header}] ` : ""}${VM.ws(q.prompt)}`,
        ...(opts.length ? [`┃ ${opts.map((o, i) => `[${i + 1}] ${o.label}`).join("  ")}`] : []),
        opts.length
            ? `┃ Enter ${q.multiSelect ? "numbers (e.g. 1,2)" : "number"}${free} · /cancel or Esc to dismiss`
            : "┃ Type answer and press Enter · /cancel or Esc to dismiss",
    ];
}

export function buildSubHeader(
    tab: VM.DetailTab,
    detail: HarnessClientState["threadDetails"][string] | undefined,
    diffIdx: number,
    cols: number,
    allApprLen: number,
    plan: readonly K.ThreadPlanStep[],
    scroll: number,
    win: {
        hasAbove: boolean;
        hasBelow: boolean;
        startIndex: number;
        endIndex: number;
        total: number;
    },
    planColor: (s: readonly { status: string }[]) => string,
) {
    if (tab === "diff") {
        const fs = detail?.diff ?? [];
        const [add, del] = [
            fs.reduce((s, f) => s + f.additions, 0),
            fs.reduce((s, f) => s + f.deletions, 0),
        ];
        const flt =
            diffIdx >= 0 && diffIdx < fs.length
                ? `file ${diffIdx + 1}/${fs.length}: ${fs[diffIdx].path}`
                : `all ${fs.length} file${fs.length === 1 ? "" : "s"}`;
        const hint = cols >= 95 ? " · [/] ^N/^P file · Alt+S stage · Alt+Y copy" : " · [/] Alt+S";
        return { text: `Diff (${flt}, +${add} -${del})${hint}`, color: "cyan", bold: true };
    }
    if (tab === "approvals")
        return {
            text: `Global Approvals (${allApprLen}) · ^Y ok · ^R rule · ^S sess · ^D deny · Enter jump`,
            color: "yellow",
            bold: true,
        };
    const rng = `${win.hasAbove ? "↑" : ""}${win.hasBelow ? "↓" : ""} ${win.startIndex + 1}-${win.endIndex}/${win.total}`;
    return tab === "transcript" && plan.length
        ? {
              text: `${VM.formatPlanProgressLine(plan)}${scroll ? ` · ${rng}` : ""}`,
              color: planColor(plan),
              bold: true,
          }
        : { text: `${rng.trim()} (PgUp/PgDn)`, color: "gray" };
}

export function runThreadSlashMutation(
    cmd: SC.TuiSlashCommand,
    client: HarnessClient,
    detail: HarnessClientState["threadDetails"][string] | undefined,
    selectFocus: (tid: string) => void,
    run: <R>(
        pend: string | undefined,
        p: Promise<R>,
        ok: string | ((r: R) => string | undefined),
        err: string,
    ) => void,
    setNotice: (m?: string) => void,
): boolean {
    switch (cmd.kind) {
        case "compact_thread":
            run(
                "Compacting context…",
                client.compactThread(cmd.threadId),
                "Context compacted.",
                "Compact failed",
            );
            return true;
        case "clear_thread":
            run(
                "Clearing history…",
                client.clearThread(cmd.threadId),
                "Thread history cleared.",
                "Clear failed",
            );
            return true;
        case "regenerate_title":
            run(
                "Regenerating title…",
                client.regenerateTitle(cmd.threadId),
                "Title regenerated.",
                "Title regeneration failed",
            );
            return true;
        case "settle_thread":
            run(
                cmd.unsettle ? "Reopening thread…" : "Settling thread…",
                client.settleThread(cmd.threadId, cmd.unsettle),
                cmd.unsettle ? "Thread reopened." : "Thread settled.",
                "Settle failed",
            );
            return true;
        case "snooze_thread":
            run(
                cmd.minutes ? `Snoozing for ${cmd.minutes}m…` : "Clearing snooze…",
                client.updateThread({
                    threadId: cmd.threadId,
                    snoozedUntil: cmd.minutes
                        ? new Date(Date.now() + cmd.minutes * 60_000).toISOString()
                        : null,
                }),
                cmd.minutes ? `Snoozed for ${cmd.minutes}m.` : "Snooze cleared.",
                "Snooze failed",
            );
            return true;
        case "set_execution_mode": {
            const l = VM.formatExecutionModeLabel(cmd.executionMode, "long");
            run(
                `Setting execution mode (${l})…`,
                client.updateThread({ threadId: cmd.threadId, executionMode: cmd.executionMode }),
                `Execution mode: ${l} (${cmd.executionMode}).`,
                "Mode update failed",
            );
            return true;
        }
        case "set_approval_profile":
            run(
                `Setting approval profile (${cmd.approvalProfile})…`,
                client.updateThread({
                    threadId: cmd.threadId,
                    approvalProfile: cmd.approvalProfile,
                }),
                `Approval profile: ${cmd.approvalProfile}.`,
                "Approval update failed",
            );
            return true;
        case "fork_thread":
            run(
                "Forking thread…",
                client.forkThread(
                    cmd.threadId,
                    cmd.fromTurnId
                        ? { fromTurnId: cmd.fromTurnId }
                        : cmd.title
                          ? { title: cmd.title }
                          : undefined,
                ),
                (res) => {
                    const id = recField(res, "threadId");
                    if (typeof id === "string") client.selectThread(id);
                    return "Thread forked.";
                },
                "Fork failed",
            );
            return true;
        case "side_chat":
            run(
                "Starting side chat…",
                client.forkThread(cmd.threadId, { sideChat: true }).then(async (res) => {
                    const id = recField(res, "threadId");
                    if (typeof id !== "string") return "Side chat forked.";
                    selectFocus(id);
                    await client.sendMessage({ threadId: id, message: cmd.question });
                    return "Side chat started.";
                }),
                (m) => m,
                "Side chat failed",
            );
            return true;
        case "rollback_thread": {
            const last = detail?.turns[detail.turns.length - 1];
            if (!last) setNotice("No turns available to roll back.");
            else
                run(
                    `Rolling back turn ${last.id}…`,
                    client.rollbackThread(
                        cmd.threadId,
                        last.id,
                        cmd.restoreFiles === false ? { restoreFiles: false } : undefined,
                    ),
                    "Rolled back last turn.",
                    "Rollback failed",
                );
            return true;
        }
        default:
            return false;
    }
}
