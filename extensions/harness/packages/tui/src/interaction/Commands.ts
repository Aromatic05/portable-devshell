import {
    isMainEraThread,
    parseSlashCommand,
    selectActiveSession,
    selectActiveThread,
    selectSessionTimeline,
    selectThreadTimeline,
    selectTurnTps,
    selectVisibleModels,
    shouldShowSlashMenu,
    type HarnessClient,
    type SubagentNode,
    type VisibleModelEntry,
} from "@portable-devshell/harness-client-runtime";
import type {
    ApprovalProfile,
    ExecutionMode,
    Interaction,
    JsonObject,
    ReasoningEffort,
    Thread,
} from "@portable-devshell/harness-contracts";

import { GLOBAL_DRAFT_KEY, type TuiAction, type TuiState } from "../state/TuiState.js";

export const REASONING_EFFORTS: readonly ReasoningEffort[] = [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
];
export const EXECUTION_MODES: readonly ExecutionMode[] = [
    "devshell-strict",
    "local-hybrid",
    "local-only",
];
export const APPROVAL_PROFILES: readonly ApprovalProfile[] = [
    "auto",
    "workspace-auto",
    "plan",
    "ask",
];
export const SGR_MOUSE_ON = "\x1b[?1000h\x1b[?1006h";
export const SGR_MOUSE_OFF = "\x1b[?1000l\x1b[?1006l";

const VALID_EFFORTS: ReadonlySet<ReasoningEffort> = new Set(REASONING_EFFORTS);
const VALID_EXECUTION_MODES: ReadonlySet<ExecutionMode> = new Set(EXECUTION_MODES);
const VALID_APPROVAL_PROFILES: ReadonlySet<ApprovalProfile> = new Set(APPROVAL_PROFILES);

export interface CommandContext {
    readonly client: HarnessClient;
    readonly dispatchTui: (action: TuiAction) => void;
    readonly onQuit: () => void;
    readonly writeTerminal?: (sequence: string) => void;
    readonly getMouseEnabled?: () => boolean;
}

export interface CommandResult {
    readonly ok: boolean;
    readonly message?: string;
}

class CommandUsageError extends Error {}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const notify = (ctx: CommandContext, text: string, level: "info" | "error" = "info"): void =>
    ctx.dispatchTui({ type: "set_notice", text, level });
const ok = (ctx: CommandContext, message?: string): CommandResult => {
    if (message) notify(ctx, message, "info");
    return message ? { ok: true, message } : { ok: true };
};
const fail = (ctx: CommandContext, message: string): CommandResult => (
    notify(ctx, message, "error"),
    { ok: false, message }
);
const clearComposer = (ctx: CommandContext, threadId: string | undefined): void => {
    ctx.client.setDraftText(threadId ?? GLOBAL_DRAFT_KEY, "");
    ctx.dispatchTui({ type: "composer_text_changed", cursor: 0 });
};
const showOutput = (ctx: CommandContext, title: string, body: string): CommandResult => (
    ctx.dispatchTui({ type: "set_command_output", title, body }),
    ok(ctx)
);
const writeTerm = (ctx: CommandContext, sequence: string): void => {
    if (ctx.writeTerminal) ctx.writeTerminal(sequence);
    else process.stdout.write(sequence);
};
function requireVal<T>(value: T | undefined, message: string): T {
    if (!value) throw new CommandUsageError(message);
    return value;
}

/** Encodes UTF-8 text into an OSC 52 terminal clipboard escape sequence. */
export const encodeOsc52 = (text: string): string =>
    `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;

/** Parses `/snooze` duration strings (`30`, `30m`, `2h`, `1d`, `off`). Returns `undefined` when invalid. */
export function parseSnoozeDurationMs(raw: string): number | null | undefined {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return 60 * 60_000;
    if (trimmed === "off" || trimmed === "0" || trimmed === "cancel" || trimmed === "none") {
        return null;
    }
    const match = /^(\d+)\s*(m|min|mins|h|hr|hrs|d|day|days)?$/u.exec(trimmed);
    if (!match) return undefined;
    const amount = Number.parseInt(match[1]!, 10);
    if (!Number.isFinite(amount) || amount <= 0) return undefined;
    const unit = match[2] ?? "m";
    if (unit.startsWith("d")) return amount * 24 * 60 * 60_000;
    if (unit.startsWith("h")) return amount * 60 * 60_000;
    return amount * 60_000;
}

function formatHostLine(row: JsonObject): string {
    const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : "unknown";
    const ready =
        typeof row.ready === "boolean"
            ? row.ready
            : typeof row.status === "string"
              ? row.status === "ready" || row.status === "online"
              : true;
    const badge = ready ? "ready" : typeof row.status === "string" ? row.status : "offline";
    const extra = [
        typeof row.os === "string" ? row.os : undefined,
        typeof row.endpoint === "string" ? row.endpoint : undefined,
        typeof row.homeDirectory === "string" ? row.homeDirectory : undefined,
    ].filter(Boolean);
    return `[${badge}] ${name}${extra.length ? ` (${extra.join(" · ")})` : ""}`;
}

/** Loads all Era threads (`main` + `.era-*`) so cross-Era timelines stitch cleanly. */
export async function loadSessionTranscripts(
    client: HarnessClient,
    sessionId: string,
): Promise<void> {
    const eraThreads = Object.values(client.store.getState().server.threads).filter(
        (t) => t.sessionId === sessionId && isMainEraThread(t),
    );
    await Promise.all(
        eraThreads.map(async (t) => {
            client.subscribeThread(t.id);
            await client.loadThreadTranscript(t.id).catch(() => undefined);
        }),
    );
}

async function openThread(
    ctx: CommandContext,
    sessionId: string,
    threadId: string | undefined,
    load: "session" | "thread" | "none" = "thread",
): Promise<void> {
    ctx.client.navigate({ view: "chat", sessionId, ...(threadId ? { threadId } : {}) });
    ctx.dispatchTui({ type: "close_overlay" });
    ctx.dispatchTui({ type: "scroll_bottom" });
    if (load === "session") await loadSessionTranscripts(ctx.client, sessionId);
    else if (load === "thread" && threadId) {
        ctx.client.subscribeThread(threadId);
        await ctx.client.loadThreadTranscript(threadId).catch(() => undefined);
    }
}

export async function selectOverlaySession(sessionId: string, ctx: CommandContext): Promise<void> {
    const session = ctx.client.store.getState().server.sessions[sessionId];
    if (!session) return notify(ctx, `Session not found: ${sessionId}`, "error");
    await openThread(ctx, session.id, session.activeThreadId, "session");
}

/** Jumps directly to a selected `owned` or `projected` subagent transcript (R17). */
export async function selectOverlaySubagent(
    node: SubagentNode,
    ctx: CommandContext,
): Promise<void> {
    await openThread(ctx, node.thread.sessionId, node.thread.id, "thread");
    notify(ctx, `Switched to subagent ${node.path}`);
}

/** Jumps to the session/thread that owns a pending interaction from `/approvals`. */
export async function selectOverlayInteraction(
    interaction: Interaction,
    ctx: CommandContext,
): Promise<void> {
    const thread = ctx.client.store.getState().server.threads[interaction.threadId];
    if (!thread) return notify(ctx, `Thread not found: ${interaction.threadId}`, "error");
    await openThread(
        ctx,
        thread.sessionId,
        thread.id,
        isMainEraThread(thread) ? "session" : "thread",
    );
    notify(ctx, `Opened interaction on ${thread.segment}`);
}

async function queueDriverSwitch(
    ctx: CommandContext,
    sessionId: string,
    targetDriverInstanceId: string,
    targetModel?: string,
    prefix = "Pending driver switch ->",
): Promise<CommandResult> {
    await ctx.client.sessions.switchDriver({
        sessionId,
        targetDriverInstanceId,
        ...(targetModel ? { targetModel } : {}),
    });
    const name =
        ctx.client.store.getState().server.drivers[targetDriverInstanceId]?.name ??
        targetDriverInstanceId;
    return ok(ctx, `${prefix} ${name}${targetModel ? ` (${targetModel})` : ""}`);
}

/** Applies confirmed model choice: same-driver hot switch or cross-driver pendingSwitch (R03, R04). */
export async function selectOverlayModel(
    entry: VisibleModelEntry,
    ctx: CommandContext,
): Promise<CommandResult> {
    const state = ctx.client.store.getState();
    const session = selectActiveSession(state);
    const thread = selectActiveThread(state);
    ctx.dispatchTui({ type: "close_overlay" });
    if (!session || !thread) return fail(ctx, "No active session/thread");
    try {
        if (entry.driverInstanceId !== thread.driverInstanceId) {
            return await queueDriverSwitch(ctx, session.id, entry.driverInstanceId, entry.model.id);
        }
        if (entry.model.id === thread.model) return ok(ctx, `Already using ${entry.model.id}`);
        await ctx.client.threads.switchModel({ threadId: thread.id, model: entry.model.id });
        return ok(ctx, `Switched model to ${entry.model.id}`);
    } catch (err) {
        return fail(ctx, `Model switch failed: ${errMsg(err)}`);
    }
}

export async function resolvePendingInteraction(
    interaction: Interaction,
    resolution: {
        readonly decision?: "allow" | "deny" | "allow_session" | "allow_project";
        readonly answers?: Record<string, string | readonly string[]>;
        readonly text?: string;
    },
    ctx: CommandContext,
): Promise<boolean> {
    try {
        await ctx.client.threads.resolveInteraction({
            interactionId: interaction.id,
            ...resolution,
        });
        notify(
            ctx,
            interaction.kind === "approval"
                ? `Approval resolved: ${resolution.decision ?? "done"}`
                : "Answer submitted",
        );
        return true;
    } catch (err) {
        notify(ctx, `Failed to resolve interaction: ${errMsg(err)}`, "error");
        return false;
    }
}

/** Handles `Esc` deterministically — closes slash menu even with 0 matches (R35). */
export function handleEscapeKey(
    tuiState: TuiState,
    draftText: string,
    dispatchTui: (action: TuiAction) => void,
): boolean {
    if (tuiState.overlay !== "none") dispatchTui({ type: "close_overlay" });
    else if (tuiState.commandOutput) dispatchTui({ type: "clear_command_output" });
    else if (shouldShowSlashMenu(draftText, tuiState.slashMenuDismissed))
        dispatchTui({ type: "dismiss_slash_menu" });
    else if (tuiState.notice) dispatchTui({ type: "clear_notice" });
    else return false;
    return true;
}

function findDriver(ctx: CommandContext, query: string) {
    const q = query.trim().toLowerCase();
    const drivers = Object.values(ctx.client.store.getState().server.drivers);
    return (
        drivers.find((d) => d.id.toLowerCase() === q) ??
        drivers.find((d) => d.name.toLowerCase() === q) ??
        drivers.find((d) => d.kind.toLowerCase() === q)
    );
}

function findModel(
    ctx: CommandContext,
    query: string,
    curDriverId: string,
): VisibleModelEntry | undefined {
    const state = ctx.client.store.getState();
    const colon = query.indexOf(":");
    if (colon > 0) {
        const drv = findDriver(ctx, query.slice(0, colon));
        if (!drv) return undefined;
        const id = query.slice(colon + 1);
        return (
            selectVisibleModels(state, drv.id).find((e) => e.model.id === id) ?? {
                driverInstanceId: drv.id,
                model: { id },
                isFavorite: false,
            }
        );
    }
    const local = selectVisibleModels(state, curDriverId).find((e) => e.model.id === query);
    if (local) return local;
    for (const drv of Object.values(state.server.drivers)) {
        if (!drv.enabled || drv.id === curDriverId) continue;
        const match = selectVisibleModels(state, drv.id).find((e) => e.model.id === query);
        if (match) return match;
    }
    return { driverInstanceId: curDriverId, model: { id: query }, isFavorite: false };
}

async function executeSlashCommand(
    rawInput: string,
    ctx: CommandContext,
    thread: Thread | undefined,
): Promise<CommandResult> {
    const parsed = parseSlashCommand(rawInput);
    if (!parsed) return { ok: false, message: "Not a slash command" };
    if (!parsed.spec) return fail(ctx, `Unknown command: /${parsed.name}. Type /help.`);

    const state = ctx.client.store.getState();
    const session = selectActiveSession(state);
    const needSession = () => requireVal(session, "No active session");
    const needThread = () => requireVal(thread, "No active thread");
    const clear = () => clearComposer(ctx, thread?.id);

    try {
        switch (parsed.spec.name) {
            case "quit":
                clear();
                ctx.onQuit();
                return ok(ctx);
            case "help":
            case "sessions":
            case "subagents":
            case "approvals":
                clear();
                ctx.dispatchTui({ type: "open_overlay", overlay: parsed.spec.name });
                return ok(ctx);
            case "mode": {
                const mode = parsed.args[0]?.toLowerCase() as ExecutionMode | undefined;
                if (!mode || !VALID_EXECUTION_MODES.has(mode)) {
                    throw new CommandUsageError(
                        "Usage: /mode <devshell-strict|local-hybrid|local-only>",
                    );
                }
                const thr = needThread();
                clear();
                await ctx.client.threads.setConfig({ threadId: thr.id, executionMode: mode });
                return ok(ctx, `Execution mode set to ${mode}`);
            }
            case "approval": {
                const profile = parsed.args[0]?.toLowerCase() as ApprovalProfile | undefined;
                if (!profile || !VALID_APPROVAL_PROFILES.has(profile)) {
                    throw new CommandUsageError("Usage: /approval <auto|workspace-auto|plan|ask>");
                }
                const thr = needThread();
                clear();
                await ctx.client.threads.setConfig({ threadId: thr.id, approvalProfile: profile });
                return ok(ctx, `Approval profile set to ${profile}`);
            }
            case "settle": {
                const sess = needSession();
                const arg = parsed.args[0]?.toLowerCase();
                if (arg && arg !== "reopen") throw new CommandUsageError("Usage: /settle [reopen]");
                clear();
                if (arg === "reopen") {
                    if (sess.lifecycle === "alive") {
                        return ok(ctx, `Session "${sess.title}" is already active`);
                    }
                    return fail(
                        ctx,
                        "Reopening a settled session is not supported by daemon RPC; send a message or /fork to continue.",
                    );
                }
                await ctx.client.sessions.settle({ sessionId: sess.id });
                return ok(ctx, `Settled session "${sess.title}"`);
            }
            case "snooze": {
                const sess = needSession();
                const durationMs = parseSnoozeDurationMs(parsed.rawArgs);
                if (durationMs === undefined) {
                    throw new CommandUsageError("Usage: /snooze <mins|30m|2h|1d|off>");
                }
                clear();
                if (durationMs === null) {
                    await ctx.client.inbox.snooze({ sessionId: sess.id, snoozedUntil: null });
                    return ok(ctx, `Unsnoozed session "${sess.title}"`);
                }
                const snoozedUntil = new Date(Date.now() + durationMs).toISOString();
                await ctx.client.inbox.snooze({ sessionId: sess.id, snoozedUntil });
                const mins = Math.max(1, Math.round(durationMs / 60_000));
                return ok(ctx, `Snoozed session "${sess.title}" for ${mins}m`);
            }
            case "title": {
                const sess = needSession();
                clear();
                if (parsed.rawArgs) {
                    const updated = await ctx.client.sessions.update({
                        sessionId: sess.id,
                        title: parsed.rawArgs,
                        titleLocked: true,
                    });
                    return ok(ctx, `Renamed session to "${updated.title}"`);
                }
                const updated = await ctx.client.sessions.regenerateTitle({ sessionId: sess.id });
                return ok(ctx, `Regenerated title: "${updated.title}"`);
            }
            case "clear": {
                const thr = needThread();
                clear();
                await ctx.client.threads.clear({ threadId: thr.id });
                ctx.dispatchTui({ type: "scroll_bottom" });
                return ok(ctx, "Cleared thread history");
            }
            case "new": {
                const projects = Object.values(state.server.projects);
                const projectId = requireVal(
                    session?.projectId ?? projects.find((p) => !p.isScratch)?.id ?? projects[0]?.id,
                    "No project available to create a session.",
                );
                clear();
                const created = await ctx.client.sessions.create({
                    projectId,
                    ...(parsed.rawArgs ? { title: parsed.rawArgs } : {}),
                });
                ctx.client.subscribeThread(created.thread.id);
                await openThread(ctx, created.session.id, created.thread.id, "none");
                return ok(ctx, `Created session "${created.session.title}"`);
            }
            case "model": {
                clear();
                if (!parsed.rawArgs) {
                    ctx.dispatchTui({ type: "open_overlay", overlay: "models" });
                    return ok(ctx);
                }
                return await selectOverlayModel(
                    requireVal(
                        findModel(ctx, parsed.rawArgs, needThread().driverInstanceId),
                        `Model or driver not found: ${parsed.rawArgs}`,
                    ),
                    ctx,
                );
            }
            case "reasoning": {
                const effort = parsed.args[0]?.toLowerCase() as ReasoningEffort | undefined;
                if (!effort || !VALID_EFFORTS.has(effort))
                    throw new CommandUsageError("Usage: /reasoning <low|medium|high|xhigh|max>");
                const thr = needThread();
                clear();
                await ctx.client.threads.setReasoningEffort({
                    threadId: thr.id,
                    reasoningEffort: effort,
                });
                return ok(ctx, `Reasoning effort set to ${effort}`);
            }
            case "driver": {
                const sess = needSession();
                const thr = needThread();
                const arg = requireVal(parsed.args[0], "Usage: /driver <driverId|name|cancel>");
                clear();
                if (arg.toLowerCase() === "cancel") {
                    await ctx.client.sessions.cancelPendingSwitch({ sessionId: sess.id });
                    return ok(ctx, "Cancelled pending driver switch");
                }
                const drv = requireVal(findDriver(ctx, arg), `Driver not found: ${arg}`);
                if (drv.id === thr.driverInstanceId) {
                    if (!sess.pendingSwitch) return ok(ctx, `Already on driver ${drv.name}`);
                    await ctx.client.sessions.cancelPendingSwitch({ sessionId: sess.id });
                    return ok(ctx, `Cancelled pending switch; staying on ${drv.name}`);
                }
                return await queueDriverSwitch(ctx, sess.id, drv.id, parsed.args[1]);
            }
            case "compact":
            case "handoff": {
                const thr = needThread();
                clear();
                if (parsed.spec.name === "handoff" && parsed.args[0]) {
                    const drv = requireVal(
                        findDriver(ctx, parsed.args[0]),
                        `Driver not found: ${parsed.args[0]}`,
                    );
                    return await queueDriverSwitch(
                        ctx,
                        needSession().id,
                        drv.id,
                        undefined,
                        "Queued Era handoff to driver",
                    );
                }
                const res = await ctx.client.threads.compact({ threadId: thr.id });
                const h = parsed.spec.name === "handoff";
                return ok(
                    ctx,
                    res.compacted
                        ? h
                            ? "Era handoff/compaction complete"
                            : "Context compacted"
                        : h
                          ? "Handoff skipped"
                          : "Context compaction skipped",
                );
            }
            case "fork": {
                const sess = needSession();
                clear();
                const forked = await ctx.client.sessions.fork({
                    sessionId: sess.id,
                    ...(thread ? { threadId: thread.id } : {}),
                    ...(parsed.rawArgs ? { title: parsed.rawArgs } : {}),
                });
                await openThread(ctx, forked.session.id, forked.thread.id, "session");
                return ok(ctx, `Forked session -> "${forked.session.title}"`);
            }
            case "side":
            case "btw":
            case "sidechat": {
                const sess = needSession();
                clear();
                if (
                    parsed.spec.name === "sidechat" &&
                    !parsed.rawArgs &&
                    thread?.role === "sidechat" &&
                    sess.activeThreadId
                ) {
                    await openThread(ctx, sess.id, sess.activeThreadId, "session");
                    return ok(ctx, "Returned to main chat");
                }
                const existing = Object.values(state.server.threads)
                    .filter((t) => t.sessionId === sess.id && t.role === "sidechat")
                    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
                const side =
                    existing ?? (await ctx.client.sessions.createSideChat({ sessionId: sess.id }));
                await openThread(ctx, sess.id, side.id, existing ? "thread" : "none");
                if (parsed.rawArgs) {
                    await ctx.client.threads.send({ threadId: side.id, prompt: parsed.rawArgs });
                    return ok(ctx, `Sent side question to /${sess.id}/${side.segment}`);
                }
                return ok(ctx, `Opened SideChat /${sess.id}/${side.segment}`);
            }
            case "diff": {
                const sess = needSession();
                clear();
                const staged = parsed.args.includes("--staged");
                const files = await ctx.client.workspace.gitDiff({
                    sessionId: sess.id,
                    ...(thread ? { threadId: thread.id } : {}),
                    staged,
                });
                const body = files.length
                    ? files
                          .map(
                              (f) =>
                                  `${f.status.padEnd(9)} ${f.path} (+${f.additions} -${f.deletions})`,
                          )
                          .join("\n")
                    : "Working tree clean (no diff).";
                return showOutput(ctx, staged ? "Git Diff (Staged)" : "Git Diff", body);
            }
            case "rollback": {
                const thr = needThread();
                const restoreFiles = parsed.args.includes("--files");
                const latest = [...(state.server.turnsByThread[thr.id] ?? [])]
                    .reverse()
                    .find((t) => t.state !== "queued");
                const turnId = requireVal(
                    parsed.args.find((a) => !a.startsWith("--")) ?? latest?.id,
                    "No turn available to roll back.",
                );
                clear();
                await ctx.client.threads.rollback({ threadId: thr.id, turnId, restoreFiles });
                return ok(
                    ctx,
                    `Rolled back to turn ${turnId}${restoreFiles ? " (files restored)" : ""}`,
                );
            }
            case "abort": {
                const thr = needThread();
                clear();
                await (thr.role === "subagent"
                    ? ctx.client.threads.interruptSubagent({ threadId: thr.id })
                    : ctx.client.threads.abort({ threadId: thr.id }));
                return ok(ctx, "Aborted active turn");
            }
            case "steer": {
                const thr = needThread();
                const prompt = requireVal(parsed.rawArgs || undefined, "Usage: /steer <message>");
                await ctx.client.threads.steer({ threadId: thr.id, prompt });
                clear();
                return ok(ctx, "Steer sent");
            }
            case "memory": {
                clear();
                const scopeTarget = session
                    ? { sessionId: session.id, projectId: session.projectId }
                    : {};
                if (parsed.args[0]?.toLowerCase() === "save" && parsed.args.length >= 3) {
                    const key = parsed.args[1]!;
                    await ctx.client.memory.upsert({
                        scope: session ? "session" : "global",
                        ...scopeTarget,
                        key,
                        title: key,
                        content: parsed.args.slice(2).join(" "),
                    });
                    return ok(ctx, `Saved memory "${key}"`);
                }
                const entries = parsed.rawArgs
                    ? await ctx.client.memory.search({
                          query: parsed.rawArgs,
                          ...scopeTarget,
                          limit: 20,
                      })
                    : await ctx.client.memory.list(scopeTarget);
                return showOutput(
                    ctx,
                    "Memories",
                    entries.length
                        ? entries.map((m) => `[${m.scope}] ${m.title}: ${m.content}`).join("\n")
                        : "No memories found.",
                );
            }
            case "board": {
                const sess = needSession();
                const sub = parsed.args[0]?.toLowerCase();
                if (sub === "post") {
                    if (parsed.args.length < 3) {
                        throw new CommandUsageError("Usage: /board post <topic> <body>");
                    }
                    const topic = parsed.args[1]!;
                    const body = parsed.args.slice(2).join(" ");
                    clear();
                    await ctx.client.board.post({
                        sessionId: sess.id,
                        topic,
                        body,
                        ...(thread ? { authorThreadId: thread.id } : {}),
                    });
                    return ok(ctx, `Posted to board [${topic}]`);
                }
                if (sub === "delete" || sub === "rm") {
                    const postId = parsed.args[1];
                    if (!postId) throw new CommandUsageError("Usage: /board delete <postId>");
                    clear();
                    const res = await ctx.client.board.delete({ postId });
                    return ok(
                        ctx,
                        res.deleted ? `Deleted board post ${postId}` : `Post ${postId} not found`,
                    );
                }
                clear();
                const topic = parsed.args[0];
                const posts = await ctx.client.board.list({
                    sessionId: sess.id,
                    ...(topic ? { topic } : {}),
                });
                return showOutput(
                    ctx,
                    topic ? `Board [${topic}]` : "Collaboration Board",
                    posts.length
                        ? posts
                              .map(
                                  (p) =>
                                      `[${p.topic}] ${p.authorPath ?? "user"}: ${p.body.replace(/\s+/gu, " ")}`,
                              )
                              .join("\n")
                        : "No board posts yet.",
                );
            }
            case "host": {
                clear();
                const instances = await ctx.client.workspace.listInstances();
                return showOutput(
                    ctx,
                    "DevShell Hosts",
                    instances.length
                        ? instances.map(formatHostLine).join("\n")
                        : "No DevShell remote hosts connected (local only).",
                );
            }
            case "bots": {
                clear();
                const [bots, bindings] = await Promise.all([
                    ctx.client.channels.listBots(),
                    ctx.client.channels.listBindings(
                        session ? { sessionId: session.id } : undefined,
                    ),
                ]);
                const lines: string[] = [];
                if (bots.length === 0) {
                    lines.push("No bots configured.");
                } else {
                    for (const bot of bots) {
                        const botBindings = bindings.filter((b) => b.botId === bot.id);
                        lines.push(
                            `[${bot.enabled ? "ON" : "OFF"}] ${bot.name} (${bot.platform}) — ${botBindings.length} binding(s)`,
                        );
                    }
                }
                if (bindings.length > 0) {
                    lines.push(
                        ...bindings.map(
                            (b) =>
                                `  ↳ ${b.botId} -> ${b.externalChatId}${b.label ? ` (${b.label})` : ""} [${b.enabled ? "ON" : "OFF"}]`,
                        ),
                    );
                }
                return showOutput(ctx, "Bots & Channel Bindings", lines.join("\n"));
            }
            case "triggers": {
                clear();
                const triggers = await ctx.client.automation.listTriggers(
                    session ? { sessionId: session.id } : undefined,
                );
                return showOutput(
                    ctx,
                    "Automation Triggers",
                    triggers.length
                        ? triggers
                              .map((tr) => {
                                  const spec =
                                      tr.cronExpression ??
                                      (tr.intervalMs
                                          ? `${Math.round(tr.intervalMs / 1000)}s`
                                          : undefined) ??
                                      tr.eventType ??
                                      tr.kind;
                                  const next = tr.nextFireAt ? ` (next: ${tr.nextFireAt})` : "";
                                  return `[${tr.enabled ? "ON" : "OFF"}] ${tr.name} (${tr.kind}: ${spec})${next} — ${tr.prompt.replace(/\s+/gu, " ").slice(0, 60)}`;
                              })
                              .join("\n")
                        : "No automation triggers configured.",
                );
            }
            case "usage": {
                clear();
                const quotas = await ctx.client.providers.listQuotas().catch(() => []);
                const lines: string[] = [];
                if (thread) {
                    const inputTok = thread.context?.inputTokens ?? 0;
                    const win = thread.context?.window;
                    const tps = selectTurnTps(
                        [...(state.server.turnsByThread[thread.id] ?? [])]
                            .reverse()
                            .find((t) => selectTurnTps(t) !== undefined),
                    );
                    lines.push(
                        `Thread: ${thread.model ?? "--"} | ctx ${inputTok}${win ? `/${win}` : ""}${tps !== undefined ? ` | ${tps.toFixed(1)} tok/s` : ""}`,
                    );
                }
                if (quotas.length > 0) {
                    for (const q of quotas) {
                        const drvName =
                            state.server.drivers[q.driverInstanceId]?.name ?? q.driverInstanceId;
                        const wins = q.windows
                            .map((w) => `${w.label}: ${Math.round(w.usedPct)}%`)
                            .join(", ");
                        lines.push(
                            `Quota [${drvName}${q.plan ? `/${q.plan}` : ""}]: ${wins || (q.authenticated ? "ok" : "unauthenticated")}`,
                        );
                    }
                } else if (lines.length === 0) {
                    lines.push("No usage or quota data available.");
                }
                return showOutput(ctx, "Usage & Quotas", lines.join("\n"));
            }
            case "settings": {
                clear();
                const cfg = await ctx.client.settings.get();
                return showOutput(
                    ctx,
                    "Settings",
                    [
                        `defaultExecutionMode: ${cfg.defaultExecutionMode}`,
                        `defaultApprovalProfile: ${cfg.defaultApprovalProfile}`,
                        `defaultModel: ${cfg.defaultModel ?? "(driver default)"}`,
                        `autoCompactThresholdPct: ${cfg.autoCompactThresholdPct}%`,
                        `theme: ${cfg.theme} | locale: ${cfg.locale}`,
                    ].join("\n"),
                );
            }
            case "copy": {
                const sess = needSession();
                const thr = needThread();
                const mode = parsed.args[0]?.toLowerCase();
                if (mode && mode !== "diff") throw new CommandUsageError("Usage: /copy [diff]");
                clear();
                if (mode === "diff") {
                    const files = await ctx.client.workspace.gitDiff({
                        sessionId: sess.id,
                        threadId: thr.id,
                    });
                    if (files.length === 0) return fail(ctx, "No diff to copy.");
                    const diffText = files
                        .map(
                            (f) =>
                                f.patch ??
                                `${f.status} ${f.path} (+${f.additions} -${f.deletions})`,
                        )
                        .join("\n\n");
                    writeTerm(ctx, encodeOsc52(diffText));
                    return ok(ctx, `Copied diff (${diffText.length} chars) via OSC 52`);
                }
                const timeline = isMainEraThread(thr)
                    ? selectSessionTimeline(state, sess.id)
                    : selectThreadTimeline(state, thr.id);
                const latestReply = [...timeline.items]
                    .reverse()
                    .find((item) => item.kind === "assistant_message" && item.text.length > 0);
                if (!latestReply || latestReply.kind !== "assistant_message") {
                    return fail(ctx, "No assistant reply to copy.");
                }
                writeTerm(ctx, encodeOsc52(latestReply.text));
                return ok(ctx, `Copied latest reply (${latestReply.text.length} chars) via OSC 52`);
            }
            case "mouse": {
                const arg = parsed.args[0]?.toLowerCase();
                let next: boolean;
                if (!arg) next = !(ctx.getMouseEnabled?.() ?? false);
                else if (arg === "on") next = true;
                else if (arg === "off") next = false;
                else throw new CommandUsageError("Usage: /mouse [on|off]");
                clear();
                writeTerm(ctx, next ? SGR_MOUSE_ON : SGR_MOUSE_OFF);
                ctx.dispatchTui({ type: "set_mouse_enabled", enabled: next });
                return ok(ctx, next ? "SGR mouse tracking enabled" : "SGR mouse tracking disabled");
            }
            case "skills": {
                clear();
                const skills = await ctx.client.skills.list(
                    session ? { projectId: session.projectId } : undefined,
                );
                return showOutput(
                    ctx,
                    "Skills",
                    skills.length
                        ? skills
                              .map((s) => `/${s.name} [${s.source}] - ${s.description || "(none)"}`)
                              .join("\n")
                        : "No skills available.",
                );
            }
            default:
                return fail(ctx, `Unknown command: /${parsed.name}. Type /help.`);
        }
    } catch (err) {
        return fail(
            ctx,
            err instanceof CommandUsageError
                ? err.message
                : `/${parsed.spec.name} failed: ${errMsg(err)}`,
        );
    }
}

/** Dispatches composer submission via unified `client.sendDraft` (Main/SideChat/Subagents, R07, R17). */
export async function dispatchComposerSubmit(
    rawText: string,
    ctx: CommandContext,
): Promise<CommandResult> {
    const trimmed = rawText.trim();
    if (!trimmed) return { ok: false, message: "Empty input" };

    const activeThread = selectActiveThread(ctx.client.store.getState());
    if (trimmed.startsWith("/")) return executeSlashCommand(trimmed, ctx, activeThread);
    if (!activeThread)
        return fail(
            ctx,
            "No active thread. Use /new to create a session or /sessions to pick one.",
        );

    try {
        if (ctx.client.store.getState().ui.draftsByThread[activeThread.id]?.text !== rawText) {
            ctx.client.setDraftText(activeThread.id, rawText);
        }
        await ctx.client.sendDraft(activeThread.id, {
            mode: activeThread.status === "running" ? "steer" : "followUp",
        });
        ctx.dispatchTui({ type: "composer_text_changed", cursor: 0 });
        ctx.dispatchTui({ type: "scroll_bottom" });
        return ok(ctx);
    } catch (err) {
        return fail(ctx, `Send failed: ${errMsg(err)}`);
    }
}
