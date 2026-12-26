import stringWidth from "string-width";
import {
    DEFAULT_GLOBAL_SETTINGS,
    parseAgentPath,
    type ApprovalDecision,
    type ApprovalProfile,
    type ApprovalRecord,
    type BotStatusEntry,
    type DriverKind,
    type DriverStatusEntry,
    type ExecutionMode,
    type InteractMode,
    type JsonValue,
    type MemoryRecord,
    type ProjectRecord,
    type ReasoningEffort,
    type RunState,
    type SlashCommandDescriptor,
    type StepItem,
    type ThinkingStepItem,
    type ThreadLifecycle,
    type ThreadRecord,
    type ThreadToolSurfaceStats,
    type ToolCallStepItem,
    type UserQuestionRecord,
} from "@portable-devshell/harness-contracts";
import type { HarnessClientState } from "@portable-devshell/harness-client-runtime";

export type TuiMode = "browse" | "compose";

export type DetailTab = "transcript" | "approvals" | "memory" | "diff";

export const DETAIL_TABS: readonly DetailTab[] = [
    "transcript",
    "approvals",
    "memory",
    "diff",
] as const;

export const EXECUTION_MODES: readonly ExecutionMode[] = [
    "local-hybrid",
    "devshell-strict",
    "devshell-disabled",
] as const;

export interface NewThreadDefaults {
    readonly projectId?: string;
    readonly driverInstanceId?: string;
    readonly approvalProfile: ApprovalProfile;
    readonly executionMode: ExecutionMode;
    readonly worktree: boolean;
}

export interface TuiSlashSuggestion {
    readonly name: string;
    readonly description: string;
    readonly argumentHint?: string;
    readonly source: "builtin" | "harness" | "provider" | "skill";
}

export const BUILTIN_TUI_SLASH_COMMANDS: readonly TuiSlashSuggestion[] = [
    {
        name: "/model",
        description: "Open driver & model picker",
        argumentHint: "[filter]",
        source: "builtin",
    },
    {
        name: "/driver",
        description: "Switch driver instance & model",
        argumentHint: "[filter]",
        source: "builtin",
    },
    {
        name: "/mode",
        description: "Set execution mode",
        argumentHint: "[hybrid|strict|off]",
        source: "builtin",
    },
    {
        name: "/approval",
        description: "Set approval profile",
        argumentHint: "[plan|supervised|workspace-auto|full-auto]",
        source: "builtin",
    },
    {
        name: "/new",
        description: "Create a new thread in active project",
        argumentHint: "[title]",
        source: "builtin",
    },
    {
        name: "/compact",
        description: "Compact conversation context",
        source: "builtin",
    },
    {
        name: "/fork",
        description: "Fork current thread",
        argumentHint: "[title]",
        source: "builtin",
    },
    {
        name: "/clear",
        description: "Clear current thread history",
        source: "builtin",
    },
    {
        name: "/rollback",
        description: "Roll back last completed turn checkpoint",
        source: "builtin",
    },
    {
        name: "/diff",
        description: "Switch to Diff viewer tab",
        source: "builtin",
    },
    {
        name: "/approvals",
        description: "Switch to global Approvals inbox",
        source: "builtin",
    },
    {
        name: "/board",
        description: "Switch to Swarm Board, Memories & Hosts",
        source: "builtin",
    },
    {
        name: "/memory",
        description: "Switch to Memories & Swarm Board",
        source: "builtin",
    },
    {
        name: "/host",
        description: "Inspect DevShell remote hosts & environments",
        source: "builtin",
    },
    {
        name: "/bots",
        description: "Show connected bot adapters status",
        source: "builtin",
    },
    {
        name: "/copy",
        description: "Copy latest assistant reply or diff (OSC 52)",
        source: "builtin",
    },
    {
        name: "/mouse",
        description: "Toggle SGR mouse wheel scrolling",
        argumentHint: "[on|off]",
        source: "builtin",
    },
    {
        name: "/help",
        description: "Show shortcuts and command reference",
        source: "builtin",
    },
    {
        name: "/quit",
        description: "Exit Harness TUI",
        source: "builtin",
    },
] as const;

export type TuiSlashCommand =
    | { readonly kind: "bots"; readonly summary: string }
    | { readonly kind: "help"; readonly summary: string }
    | {
          readonly kind: "set_execution_mode";
          readonly threadId: string;
          readonly executionMode: ExecutionMode;
      }
    | {
          readonly kind: "set_approval_profile";
          readonly threadId: string;
          readonly approvalProfile: ApprovalProfile;
      }
    | {
          readonly kind: "create_thread";
          readonly projectId: string;
          readonly driverInstanceId?: string;
          readonly executionMode: ExecutionMode;
          readonly approvalProfile: ApprovalProfile;
          readonly worktree: boolean;
          readonly title?: string;
      }
    | { readonly kind: "open_model_picker"; readonly query?: string }
    | { readonly kind: "compact_thread"; readonly threadId: string }
    | { readonly kind: "fork_thread"; readonly threadId: string; readonly title?: string }
    | { readonly kind: "clear_thread"; readonly threadId: string }
    | { readonly kind: "rollback_thread"; readonly threadId: string }
    | { readonly kind: "switch_tab"; readonly tab: DetailTab; readonly notice?: string }
    | { readonly kind: "copy_latest" }
    | { readonly kind: "toggle_mouse"; readonly enabled?: boolean }
    | { readonly kind: "quit" }
    | { readonly kind: "unknown"; readonly command: string; readonly message: string }
    | { readonly kind: "error"; readonly message: string };

export interface TreeProjectRow {
    readonly kind: "project";
    readonly key: string;
    readonly projectId: string;
    readonly name: string;
    readonly instance: string;
    readonly targetLabel: string;
    readonly threadCount: number;
    readonly pendingApprovalCount: number;
}

export interface TreeThreadRow {
    readonly kind: "thread";
    readonly key: string;
    readonly threadId: string;
    readonly projectId: string;
    readonly sid: string;
    readonly path: string;
    readonly parentThreadId?: string;
    readonly depth: number;
    readonly label: string;
    readonly title: string;
    readonly driverTag: string;
    readonly driverKind: DriverKind;
    readonly executionMode: ExecutionMode;
    readonly runState: RunState;
    readonly lifecycle: ThreadLifecycle;
    readonly statusGlyph: string;
    readonly pendingApprovalCount: number;
    readonly childCount: number;
    readonly collapsed: boolean;
    readonly selected: boolean;
}

export type TreeRow = TreeProjectRow | TreeThreadRow;

export interface TreeWindow {
    readonly rows: readonly TreeRow[];
    readonly startIndex: number;
    readonly hasAbove: boolean;
    readonly hasBelow: boolean;
}

export interface ScrollWindow<T> {
    readonly items: readonly T[];
    readonly startIndex: number;
    readonly endIndex: number;
    readonly total: number;
    readonly maxOffset: number;
    readonly clampedOffset: number;
    readonly hasAbove: boolean;
    readonly hasBelow: boolean;
}

export const APPROVAL_DECISION_PAST_TENSE: Readonly<Record<ApprovalDecision, string>> = {
    approve: "approved",
    approve_session: "approved for session",
    approve_rule: "approved with rule",
    approve_project_rule: "approved with project rule",
    deny: "denied",
};

export type StepTone = "default" | "accent" | "muted" | "success" | "warning" | "error";

export interface FormattedStepLine {
    readonly id: string;
    readonly kind: StepItem["kind"];
    readonly prefix: string;
    readonly header: string;
    readonly body?: string;
    readonly line: string;
    readonly tone: StepTone;
}

export interface KeyEventInput {
    readonly input?: string;
    readonly upArrow?: boolean;
    readonly downArrow?: boolean;
    readonly pageUp?: boolean;
    readonly pageDown?: boolean;
    readonly return?: boolean;
    readonly escape?: boolean;
    readonly tab?: boolean;
    readonly ctrl?: boolean;
    readonly meta?: boolean;
    readonly shift?: boolean;
    readonly backspace?: boolean;
    readonly delete?: boolean;
}

export interface TuiViewState {
    readonly client: HarnessClientState;
    readonly detailTab: DetailTab;
    readonly collapsedThreadIds?: ReadonlySet<string>;
}

export type KeyAction =
    | { readonly type: "noop" }
    | { readonly type: "select_thread"; readonly threadId: string }
    | {
          readonly type: "set_thread_collapsed";
          readonly threadId: string;
          readonly collapsed: boolean;
      }
    | { readonly type: "set_mode"; readonly mode: TuiMode }
    | { readonly type: "notify"; readonly message: string }
    | { readonly type: "scroll_detail"; readonly direction: "up" | "down" }
    | {
          readonly type: "resolve_approval";
          readonly approvalId: string;
          readonly decision: ApprovalDecision;
          readonly rulePattern?: string;
          readonly ruleLabel?: string;
      }
    | { readonly type: "abort_thread"; readonly threadId: string }
    | {
          readonly type: "set_execution_mode";
          readonly threadId: string;
          readonly executionMode: ExecutionMode;
      }
    | {
          readonly type: "create_thread";
          readonly projectId: string;
          readonly driverInstanceId?: string;
          readonly executionMode: ExecutionMode;
          readonly approvalProfile: ApprovalProfile;
          readonly worktree: boolean;
      }
    | { readonly type: "set_detail_tab"; readonly tab: DetailTab }
    | { readonly type: "quit" };

export function getThreadRunStatusGlyph(
    runState: RunState,
    lifecycle: ThreadLifecycle,
    pendingApprovalCount: number,
): string {
    if (lifecycle === "terminated") {
        return "×";
    }
    if (lifecycle === "archived") {
        return "◌";
    }
    if (pendingApprovalCount > 0 || runState === "waiting_approval") {
        return "!";
    }
    switch (runState) {
        case "running":
        case "starting":
        case "settling":
            return "●";
        case "queued":
            return "◔";
        case "failed":
            return "✗";
        case "aborted":
        case "interrupted":
            return "⊘";
        case "completed":
            return "✓";
        case "idle":
            return "○";
    }
}

export function isAbortableRunState(runState: RunState): boolean {
    switch (runState) {
        case "queued":
        case "starting":
        case "running":
        case "waiting_approval":
        case "settling":
            return true;
        default:
            return false;
    }
}

export function isReadOnlyThread(thread: Pick<ThreadRecord, "lifecycle">): boolean {
    return thread.lifecycle === "terminated" || thread.lifecycle === "archived";
}

export function formatExecutionModeLabel(
    mode: ExecutionMode,
    style: "compact" | "long" = "compact",
): string {
    switch (mode) {
        case "local-hybrid":
            return "Hybrid";
        case "devshell-strict":
            return style === "long" ? "Full DevShell" : "Strict";
        case "devshell-disabled":
            return style === "long" ? "No DevShell" : "Off";
        default: {
            const exhaustiveCheck: never = mode;
            throw new Error(`Unhandled execution mode: ${String(exhaustiveCheck)}`);
        }
    }
}

export function parseExecutionModeInput(raw: string): ExecutionMode | undefined {
    const normalized = raw.trim().toLowerCase();
    switch (normalized) {
        case "local-hybrid":
        case "hybrid":
            return "local-hybrid";
        case "devshell-strict":
        case "strict":
        case "full":
        case "full-devshell":
            return "devshell-strict";
        case "devshell-disabled":
        case "off":
        case "disabled":
        case "none":
        case "no-devshell":
            return "devshell-disabled";
        default:
            return undefined;
    }
}

export function getAvailableExecutionModes(
    driver?: Pick<DriverStatusEntry, "capabilities">,
): readonly ExecutionMode[] {
    if (driver !== undefined && !driver.capabilities.disableBuiltinTools) {
        return ["local-hybrid", "devshell-disabled"];
    }
    return EXECUTION_MODES;
}

export function cycleExecutionMode(
    current: ExecutionMode,
    driver?: Pick<DriverStatusEntry, "capabilities">,
): ExecutionMode {
    const available = getAvailableExecutionModes(driver);
    const startIdx = EXECUTION_MODES.indexOf(current);
    const safeStart = startIdx === -1 ? 0 : startIdx;
    for (let step = 1; step <= EXECUTION_MODES.length; step += 1) {
        const candidate = EXECUTION_MODES[(safeStart + step) % EXECUTION_MODES.length];
        if (available.includes(candidate)) {
            return candidate;
        }
    }
    return available[0] ?? "local-hybrid";
}

export function resolveEffectiveApprovalProfile(
    state: HarnessClientState,
    thread?: ThreadRecord,
    project?: ProjectRecord,
    driver?: DriverStatusEntry,
): ApprovalProfile {
    const resolvedProject =
        project ?? (thread !== undefined ? state.projects[thread.projectId] : undefined);
    const resolvedDriver =
        driver ??
        (thread !== undefined
            ? state.drivers.find((entry) => entry.config.id === thread.driverInstanceId)
            : undefined);
    const globalSettings = state.globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    return (
        thread?.approvalProfile ??
        resolvedProject?.defaultApprovalProfile ??
        resolvedDriver?.config.defaultApprovalProfile ??
        globalSettings.defaultApprovalProfile
    );
}

export function resolveEffectiveExecutionMode(
    state: HarnessClientState,
    thread?: ThreadRecord,
    project?: ProjectRecord,
    driver?: DriverStatusEntry,
): ExecutionMode {
    const resolvedProject =
        project ?? (thread !== undefined ? state.projects[thread.projectId] : undefined);
    const resolvedDriver =
        driver ??
        (thread !== undefined
            ? state.drivers.find((entry) => entry.config.id === thread.driverInstanceId)
            : undefined);
    const globalSettings = state.globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    return (
        thread?.executionMode ??
        resolvedProject?.defaultExecutionMode ??
        resolvedDriver?.config.defaultExecutionMode ??
        globalSettings.defaultExecutionMode
    );
}

export function resolveNewThreadDefaults(
    state: HarnessClientState,
    project?: ProjectRecord,
    driver?: DriverStatusEntry,
): NewThreadDefaults {
    const activeThread =
        state.activeThreadId !== undefined ? state.threads[state.activeThreadId] : undefined;
    const targetProject =
        project ??
        (activeThread !== undefined ? state.projects[activeThread.projectId] : undefined) ??
        Object.values(state.projects).sort(compareProjects)[0];

    const resolvedDriver =
        driver ??
        (targetProject?.defaultDriverInstanceId !== undefined
            ? state.drivers.find(
                  (entry) => entry.config.id === targetProject.defaultDriverInstanceId,
              )
            : undefined) ??
        state.drivers.find((entry) => entry.config.enabled && entry.available) ??
        state.drivers[0];

    const globalSettings = state.globalSettings ?? DEFAULT_GLOBAL_SETTINGS;

    const approvalProfile: ApprovalProfile =
        targetProject?.defaultApprovalProfile ??
        resolvedDriver?.config.defaultApprovalProfile ??
        globalSettings.defaultApprovalProfile;

    let executionMode: ExecutionMode =
        targetProject?.defaultExecutionMode ??
        resolvedDriver?.config.defaultExecutionMode ??
        globalSettings.defaultExecutionMode;

    if (
        executionMode === "devshell-strict" &&
        resolvedDriver !== undefined &&
        !resolvedDriver.capabilities.disableBuiltinTools
    ) {
        executionMode = "local-hybrid";
    }

    const worktree = targetProject?.gitWorktreeDefault ?? globalSettings.defaultWorktree;

    return {
        ...(targetProject !== undefined ? { projectId: targetProject.id } : {}),
        ...(resolvedDriver !== undefined ? { driverInstanceId: resolvedDriver.config.id } : {}),
        approvalProfile,
        executionMode,
        worktree,
    };
}

export function resolveSendMode(
    state: HarnessClientState,
    activeThread?: ThreadRecord,
): InteractMode {
    if (activeThread === undefined || !isAbortableRunState(activeThread.runState)) {
        return "followUp";
    }
    const globalSettings = state.globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    if (globalSettings.followUpBehavior === "queue") {
        return "followUp";
    }
    const driverEntry = state.drivers.find(
        (entry) => entry.config.id === activeThread.driverInstanceId,
    );
    return driverEntry?.capabilities.steer === true ? "steer" : "followUp";
}

export function countConnectedBots(bots: readonly BotStatusEntry[]): number {
    return bots.filter((bot) => bot.connected).length;
}

export function formatBotsStatusBadge(bots: readonly BotStatusEntry[]): string {
    if (bots.length === 0) {
        return "";
    }
    const connected = countConnectedBots(bots);
    return `Bots:${connected}/${bots.length}`;
}

export function formatBotsSummary(bots: readonly BotStatusEntry[]): string {
    if (bots.length === 0) {
        return "No bots configured.";
    }
    const connected = countConnectedBots(bots);
    const details = bots
        .map((bot) => {
            const statusLabel = bot.connected ? "connected" : bot.status;
            return `${bot.config.name}[${bot.config.kind}:${statusLabel}]`;
        })
        .join(", ");
    return `Bots (${connected}/${bots.length} connected): ${details}`;
}

export function parseApprovalProfileInput(raw: string): ApprovalProfile | undefined {
    const normalized = raw.trim().toLowerCase();
    switch (normalized) {
        case "plan":
            return "plan";
        case "supervised":
        case "ask":
            return "supervised";
        case "workspace-auto":
        case "workspace":
        case "auto":
            return "workspace-auto";
        case "full-auto":
        case "full":
        case "yolo":
            return "full-auto";
        default:
            return undefined;
    }
}

function normalizeSlashName(name: string): string {
    const trimmed = name.trim();
    if (trimmed.length === 0) {
        return "";
    }
    return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function filterSlashSuggestions(
    query: string,
    availableCommands?: readonly SlashCommandDescriptor[],
    skills?: readonly SlashCommandDescriptor[],
): TuiSlashSuggestion[] {
    const merged: TuiSlashSuggestion[] = [...BUILTIN_TUI_SLASH_COMMANDS];
    const seen = new Set<string>(BUILTIN_TUI_SLASH_COMMANDS.map((cmd) => cmd.name.toLowerCase()));
    seen.add("/exit");

    const addDescriptor = (entry: SlashCommandDescriptor): void => {
        const normalized = normalizeSlashName(entry.name);
        if (normalized.length <= 1) {
            return;
        }
        const key = normalized.toLowerCase();
        if (seen.has(key)) {
            return;
        }
        seen.add(key);
        merged.push({
            name: normalized,
            description: entry.description,
            ...(entry.argumentHint !== undefined ? { argumentHint: entry.argumentHint } : {}),
            source: entry.source,
        });
    };

    if (availableCommands !== undefined) {
        for (const cmd of availableCommands) {
            addDescriptor(cmd);
        }
    }
    if (skills !== undefined) {
        for (const skill of skills) {
            addDescriptor(skill);
        }
    }

    const trimmed = query.trim().toLowerCase();
    const token = trimmed.startsWith("/") ? trimmed.slice(1) : trimmed;
    const firstWord = token.split(/\s+/u)[0] ?? "";
    if (firstWord.length === 0) {
        return merged;
    }

    const prefixMatches: TuiSlashSuggestion[] = [];
    const substringMatches: TuiSlashSuggestion[] = [];
    for (const item of merged) {
        const bareName = item.name.slice(1).toLowerCase();
        if (bareName.startsWith(firstWord)) {
            prefixMatches.push(item);
        } else if (
            bareName.includes(firstWord) ||
            item.description.toLowerCase().includes(firstWord)
        ) {
            substringMatches.push(item);
        }
    }
    return [...prefixMatches, ...substringMatches];
}

const KNOWN_BUILTIN_COMMAND_SET = new Set<string>([
    ...BUILTIN_TUI_SLASH_COMMANDS.map((cmd) => cmd.name.toLowerCase()),
    "/exit",
]);

function extractLeadingSlashCommandToken(text: string): string | undefined {
    const trimmed = text.trim();
    if (!trimmed.startsWith("/")) {
        return undefined;
    }
    const firstSpace = trimmed.search(/\s/u);
    const token = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace);
    // Avoid mistaking absolute file paths (e.g. /home/user/file) for slash commands.
    if (!/^\/[A-Za-z0-9_:-]+$/u.test(token)) {
        return undefined;
    }
    return token.toLowerCase();
}

export function isUnknownSlashCommand(
    text: string,
    availableCommands?: readonly SlashCommandDescriptor[],
    skills?: readonly SlashCommandDescriptor[],
): boolean {
    const command = extractLeadingSlashCommandToken(text);
    if (command === undefined) {
        return false;
    }
    if (KNOWN_BUILTIN_COMMAND_SET.has(command)) {
        return false;
    }
    if (availableCommands !== undefined) {
        for (const cmd of availableCommands) {
            if (normalizeSlashName(cmd.name).toLowerCase() === command) {
                return false;
            }
        }
    }
    if (skills !== undefined) {
        for (const skill of skills) {
            if (normalizeSlashName(skill.name).toLowerCase() === command) {
                return false;
            }
        }
    }
    return true;
}

export function formatTuiHelpSummary(state: HarnessClientState): string {
    const globalSettings = state.globalSettings ?? DEFAULT_GLOBAL_SETTINGS;
    const defaultModeLabel = formatExecutionModeLabel(
        globalSettings.defaultExecutionMode,
        "compact",
    );
    const worktreeFlag = globalSettings.defaultWorktree ? "on" : "off";
    const botsBadge = formatBotsStatusBadge(state.bots);
    const parts = [
        "Commands: /model /mode /approval /new /compact /fork /diff /approvals /board /copy /bots /help /quit",
        `Defaults: ${defaultModeLabel}, ${globalSettings.defaultApprovalProfile}, wt:${worktreeFlag}`,
        ...(botsBadge.length > 0 ? [botsBadge] : []),
    ];
    return parts.join(" · ");
}

function resolveWritableActiveThread(
    state: HarnessClientState,
    actionLabel: string,
):
    | { readonly ok: true; readonly thread: ThreadRecord }
    | { readonly ok: false; readonly message: string } {
    const activeId = state.activeThreadId;
    const activeThread = activeId !== undefined ? state.threads[activeId] : undefined;
    if (activeThread === undefined) {
        return { ok: false, message: `Select a thread before ${actionLabel}.` };
    }
    if (isReadOnlyThread(activeThread)) {
        return {
            ok: false,
            message:
                activeThread.lifecycle === "archived"
                    ? "Thread is archived (read-only)."
                    : "Thread is terminated (read-only).",
        };
    }
    return { ok: true, thread: activeThread };
}

export function parseTuiSlashCommand(
    rawInput: string,
    state: HarnessClientState,
): TuiSlashCommand | undefined {
    const trimmed = rawInput.trim();
    if (!trimmed.startsWith("/")) {
        return undefined;
    }

    const command = extractLeadingSlashCommandToken(trimmed);
    if (command === undefined) {
        return undefined;
    }

    const firstSpace = trimmed.search(/\s/u);
    const arg = firstSpace === -1 ? "" : trimmed.slice(firstSpace).trim();

    if (command === "/bots") {
        return { kind: "bots", summary: formatBotsSummary(state.bots) };
    }

    if (command === "/help") {
        return { kind: "help", summary: formatTuiHelpSummary(state) };
    }

    if (command === "/quit" || command === "/exit") {
        return { kind: "quit" };
    }

    if (command === "/model" || command === "/driver") {
        return { kind: "open_model_picker", ...(arg.length > 0 ? { query: arg } : {}) };
    }

    if (command === "/diff") {
        return { kind: "switch_tab", tab: "diff" };
    }

    if (command === "/approvals") {
        return { kind: "switch_tab", tab: "approvals" };
    }

    if (command === "/board" || command === "/memory") {
        return { kind: "switch_tab", tab: "memory" };
    }

    if (command === "/host") {
        const readyCount = state.instances.filter((inst) => inst.ready).length;
        const hostSummary =
            state.instances.length > 0
                ? `Hosts (${readyCount}/${state.instances.length} ready): ${state.instances.map((i) => `${i.name}${i.ready ? "●" : "○"}`).join(", ")}`
                : "No DevShell instances reported.";
        return { kind: "switch_tab", tab: "memory", notice: hostSummary };
    }

    if (command === "/copy") {
        return { kind: "copy_latest" };
    }

    if (command === "/mouse") {
        const lower = arg.toLowerCase();
        if (lower === "on" || lower === "enable" || lower === "true") {
            return { kind: "toggle_mouse", enabled: true };
        }
        if (lower === "off" || lower === "disable" || lower === "false") {
            return { kind: "toggle_mouse", enabled: false };
        }
        return { kind: "toggle_mouse" };
    }

    if (command === "/mode") {
        const resolved = resolveWritableActiveThread(state, "changing execution mode");
        if (!resolved.ok) {
            return { kind: "error", message: resolved.message };
        }
        const activeThread = resolved.thread;
        const driver = state.drivers.find(
            (entry) => entry.config.id === activeThread.driverInstanceId,
        );
        if (arg.length === 0) {
            return {
                kind: "set_execution_mode",
                threadId: activeThread.id,
                executionMode: cycleExecutionMode(activeThread.executionMode, driver),
            };
        }
        const parsed = parseExecutionModeInput(arg);
        if (parsed === undefined) {
            return {
                kind: "error",
                message: 'Unknown mode. Use: "hybrid", "strict", or "off".',
            };
        }
        if (
            parsed === "devshell-strict" &&
            driver !== undefined &&
            !driver.capabilities.disableBuiltinTools
        ) {
            return {
                kind: "error",
                message: `Driver "${driver.config.name}" does not support Full DevShell (devshell-strict).`,
            };
        }
        return {
            kind: "set_execution_mode",
            threadId: activeThread.id,
            executionMode: parsed,
        };
    }

    if (command === "/approval") {
        const resolved = resolveWritableActiveThread(state, "changing approval profile");
        if (!resolved.ok) {
            return { kind: "error", message: resolved.message };
        }
        const parsed = parseApprovalProfileInput(arg);
        if (parsed === undefined) {
            return {
                kind: "error",
                message:
                    'Unknown approval profile. Use: "plan", "supervised", "workspace-auto", or "full-auto".',
            };
        }
        return {
            kind: "set_approval_profile",
            threadId: resolved.thread.id,
            approvalProfile: parsed,
        };
    }

    if (command === "/compact") {
        const resolved = resolveWritableActiveThread(state, "compacting context");
        if (!resolved.ok) {
            return { kind: "error", message: resolved.message };
        }
        return { kind: "compact_thread", threadId: resolved.thread.id };
    }

    if (command === "/fork") {
        const activeId = state.activeThreadId;
        const activeThread = activeId !== undefined ? state.threads[activeId] : undefined;
        if (activeThread === undefined) {
            return { kind: "error", message: "Select a thread before forking." };
        }
        return {
            kind: "fork_thread",
            threadId: activeThread.id,
            ...(arg.length > 0 ? { title: arg } : {}),
        };
    }

    if (command === "/clear") {
        const resolved = resolveWritableActiveThread(state, "clearing history");
        if (!resolved.ok) {
            return { kind: "error", message: resolved.message };
        }
        return { kind: "clear_thread", threadId: resolved.thread.id };
    }

    if (command === "/rollback") {
        const resolved = resolveWritableActiveThread(state, "rolling back");
        if (!resolved.ok) {
            return { kind: "error", message: resolved.message };
        }
        return { kind: "rollback_thread", threadId: resolved.thread.id };
    }

    if (command === "/new") {
        const defaults = resolveNewThreadDefaults(state);
        if (defaults.projectId === undefined) {
            return { kind: "error", message: "No project available to create a thread." };
        }
        return {
            kind: "create_thread",
            projectId: defaults.projectId,
            ...(defaults.driverInstanceId !== undefined
                ? { driverInstanceId: defaults.driverInstanceId }
                : {}),
            executionMode: defaults.executionMode,
            approvalProfile: defaults.approvalProfile,
            worktree: defaults.worktree,
            ...(arg.length > 0 ? { title: arg } : {}),
        };
    }

    // Allow known provider/skill slash commands to pass through to the agent driver.
    const activeDetail =
        state.activeThreadId !== undefined ? state.threadDetails[state.activeThreadId] : undefined;
    if (!isUnknownSlashCommand(trimmed, activeDetail?.availableCommands, state.skills)) {
        return undefined;
    }

    return {
        kind: "unknown",
        command,
        message: `Unknown slash command "${command}". Type /help or / to see available commands.`,
    };
}

export function formatKeybindingHelpLine(mode: TuiMode, columns: number): string {
    const budget = Math.max(10, columns - 4);
    const text =
        mode === "compose"
            ? columns < 96
                ? "COMPOSE: Enter send · /mode /new /bots /help · Esc cancel · Ctrl+C quit"
                : "COMPOSE: Enter submit · /mode /new /bots /help · Esc cancel · Backspace delete · Ctrl+C quit"
            : columns < 112
              ? "j/k nav · i msg · n new · m mode · a/r/s/d ok · x stop · Tab · q quit"
              : "BROWSE: j/k nav · Space/h/l fold · i compose · n new · m mode · a/r/s/d approve · x abort · Tab view · q quit";
    return truncateToWidth(text, budget);
}

export function formatCompactTokenCount(tokens: number): string {
    if (!Number.isFinite(tokens) || tokens < 0) {
        return "0";
    }
    if (tokens >= 1_000_000) {
        return `${(tokens / 1_000_000).toFixed(1)}M`;
    }
    if (tokens >= 1_000) {
        return `${(tokens / 1_000).toFixed(1)}k`;
    }
    return String(Math.round(tokens));
}

export function formatFriendlyModelLabel(
    thread?: ThreadRecord,
    driver?: DriverStatusEntry,
): string {
    const selectedId = thread?.model ?? driver?.config.model;
    const models = driver?.models ?? [];
    let baseLabel: string | undefined;

    if (selectedId !== undefined && selectedId.trim().length > 0) {
        const matched = models.find((m) => m.id === selectedId);
        baseLabel = matched?.label?.trim() || selectedId.trim();
    } else {
        const defaultModel = models.find((m) => m.isDefault);
        if (defaultModel !== undefined) {
            baseLabel = defaultModel.label?.trim() || defaultModel.id;
        }
    }

    if (!baseLabel) {
        const driverName = driver?.config.name?.trim();
        if (driverName && driverName.toUpperCase() !== "ACP") {
            baseLabel = driverName;
        } else if (thread?.driverKind === "acp") {
            baseLabel = driverName && driverName.toUpperCase() !== "ACP" ? driverName : "Agent";
        } else {
            baseLabel = thread?.driverKind ?? "no model";
        }
    }

    const effortSuffix =
        thread?.reasoningEffort !== undefined && thread.reasoningEffort !== "none"
            ? ` (${thread.reasoningEffort})`
            : "";
    return `${baseLabel}${effortSuffix}`;
}

export function formatCacheHitRate(
    thread?: Pick<ThreadRecord, "latestInputTokens" | "latestCachedTokens">,
): string {
    if (
        thread === undefined ||
        thread.latestCachedTokens === undefined ||
        thread.latestCachedTokens <= 0
    ) {
        return "";
    }
    const denom = (thread.latestInputTokens ?? 0) + thread.latestCachedTokens;
    if (denom <= 0) {
        return "";
    }
    const pct = Math.min(100, Math.max(0, Math.round((thread.latestCachedTokens / denom) * 100)));
    return `cache ${pct}%`;
}

export function formatToolSurfaceSummary(stats?: ThreadToolSurfaceStats): string {
    if (stats === undefined) {
        return "";
    }
    return `tools ${stats.directCount}c/${stats.searchableCount}d`;
}

export interface TelemetryFooterOptions {
    readonly columns: number;
    readonly thread?: ThreadRecord;
    readonly project?: ProjectRecord;
    readonly driver?: DriverStatusEntry;
    readonly executionMode: ExecutionMode;
    readonly approvalProfile: ApprovalProfile;
    readonly toolSurfaceStats?: ThreadToolSurfaceStats;
    readonly bots: readonly BotStatusEntry[];
    readonly mouseEnabled?: boolean;
    readonly inlineMode?: boolean;
}

export function formatTelemetryFooter(opts: TelemetryFooterOptions): string {
    const budget = Math.max(10, Math.floor(opts.columns) - 2);
    const wide = opts.columns >= 112;
    const ctxText = opts.thread !== undefined ? formatThreadContextSummary(opts.thread) : "";
    const cacheText = formatCacheHitRate(opts.thread);
    const modeText = formatExecutionModeLabel(opts.executionMode, wide ? "long" : "compact");
    const approvalText = opts.approvalProfile;
    const hostInstance = opts.thread?.target.instance ?? opts.project?.target.instance;
    const hostText =
        hostInstance !== undefined && hostInstance.length > 0 ? `[${hostInstance}]` : "";
    const toolsText = formatToolSurfaceSummary(opts.toolSurfaceStats);
    const botsConnected = countConnectedBots(opts.bots);
    const botsText = opts.bots.length > 0 ? `Bots ${botsConnected}/${opts.bots.length}` : "";
    const mouseText = opts.mouseEnabled ? "mouse" : "";
    const hintsText = wide
        ? "^B sidebar · ^K palette · ^O tools · ? help"
        : "^B tree ^K pal ? help";

    // Prioritized segments: always preserve ctx/cache/mode/approval/host first, then append extras as width permits.
    const prioritized = [
        ctxText,
        cacheText,
        modeText,
        approvalText,
        hostText,
        toolsText,
        botsText,
        mouseText,
        hintsText,
    ].filter((part) => part.length > 0);

    const sep = " · ";
    const sepWidth = stringWidth(sep);
    const chosen: string[] = [];
    let usedWidth = 0;

    for (const segment of prioritized) {
        const segWidth = stringWidth(segment);
        const needed = chosen.length === 0 ? segWidth : sepWidth + segWidth;
        if (usedWidth + needed <= budget) {
            chosen.push(segment);
            usedWidth += needed;
        }
    }

    if (chosen.length === 0 && prioritized.length > 0) {
        return truncateToWidth(prioritized[0], budget);
    }
    return chosen.join(sep);
}

export interface ModelPickerOption {
    readonly key: string;
    readonly driverInstanceId: string;
    readonly driverName: string;
    readonly driverKind: DriverKind;
    readonly modelId?: string;
    readonly modelLabel: string;
    readonly contextWindow?: number;
    readonly isFavorite: boolean;
    readonly isCurrent: boolean;
    readonly available: boolean;
    readonly quotaSummary?: string;
    readonly reasoningLevels?: readonly ReasoningEffort[];
}

export function getModelPickerOptions(
    state: HarnessClientState,
    activeThread?: ThreadRecord,
): ModelPickerOption[] {
    const favSet = new Set<string>(
        state.favoriteModels.map((fav) => `${fav.driverInstanceId}::${fav.model}`),
    );
    const options: ModelPickerOption[] = [];

    for (const driver of state.drivers) {
        if (!driver.config.enabled) {
            continue;
        }
        const discovered = driver.models ?? [];
        if (discovered.length > 0) {
            for (const model of discovered) {
                const isCurrent =
                    activeThread !== undefined &&
                    activeThread.driverInstanceId === driver.config.id &&
                    (activeThread.model === model.id ||
                        (activeThread.model === undefined && model.isDefault === true));
                options.push({
                    key: `${driver.config.id}::${model.id}`,
                    driverInstanceId: driver.config.id,
                    driverName: driver.config.name,
                    driverKind: driver.config.driver,
                    modelId: model.id,
                    modelLabel: model.label?.trim() || model.id,
                    ...(model.contextWindow !== undefined
                        ? { contextWindow: model.contextWindow }
                        : {}),
                    isFavorite: favSet.has(`${driver.config.id}::${model.id}`),
                    isCurrent,
                    available: driver.available,
                    ...(driver.quotaSummary !== undefined
                        ? { quotaSummary: driver.quotaSummary }
                        : {}),
                    ...(model.reasoningLevels !== undefined
                        ? { reasoningLevels: model.reasoningLevels }
                        : driver.reasoningLevels !== undefined
                          ? { reasoningLevels: driver.reasoningLevels }
                          : {}),
                });
            }
        } else {
            const fallbackModel = driver.config.model;
            const isCurrent =
                activeThread !== undefined && activeThread.driverInstanceId === driver.config.id;
            options.push({
                key: `${driver.config.id}::${fallbackModel ?? ""}`,
                driverInstanceId: driver.config.id,
                driverName: driver.config.name,
                driverKind: driver.config.driver,
                ...(fallbackModel !== undefined ? { modelId: fallbackModel } : {}),
                modelLabel: fallbackModel ?? driver.config.name,
                isFavorite:
                    fallbackModel !== undefined &&
                    favSet.has(`${driver.config.id}::${fallbackModel}`),
                isCurrent,
                available: driver.available,
                ...(driver.quotaSummary !== undefined ? { quotaSummary: driver.quotaSummary } : {}),
                ...(driver.reasoningLevels !== undefined
                    ? { reasoningLevels: driver.reasoningLevels }
                    : {}),
            });
        }
    }

    options.sort((a, b) => {
        if (a.isCurrent !== b.isCurrent) {
            return a.isCurrent ? -1 : 1;
        }
        if (a.isFavorite !== b.isFavorite) {
            return a.isFavorite ? -1 : 1;
        }
        if (a.available !== b.available) {
            return a.available ? -1 : 1;
        }
        return (
            compareStrings(a.driverName, b.driverName) || compareStrings(a.modelLabel, b.modelLabel)
        );
    });
    return options;
}

export interface AtMentionContext {
    readonly query: string;
    readonly startGrapheme: number;
    readonly endGrapheme: number;
}

export function extractAtMentionContext(text: string, cursor: number): AtMentionContext | null {
    const graphemes = splitGraphemes(text);
    const pos = Math.max(0, Math.min(graphemes.length, Math.floor(cursor)));
    let i = pos - 1;
    while (i >= 0) {
        const g = graphemes[i];
        if (g === "@") {
            // Require start of text or whitespace before '@' so emails like a@b.com don't trigger.
            if (i === 0 || /\s/u.test(graphemes[i - 1])) {
                const query = graphemes.slice(i + 1, pos).join("");
                return { query, startGrapheme: i, endGrapheme: pos };
            }
            return null;
        }
        if (/\s/u.test(g)) {
            return null;
        }
        i -= 1;
    }
    return null;
}

export function formatCollapsedStepSummary(item: ToolCallStepItem | ThinkingStepItem): string {
    if (item.kind === "thinking") {
        const preview = previewText(item.text, 72);
        const tag = item.streaming ? "thinking…" : "thinking";
        return preview.length > 0 ? `~ ${tag} · ${preview}` : `~ ${tag}`;
    }
    const glyph =
        item.status === "completed"
            ? "✓"
            : item.status === "failed"
              ? "✗"
              : item.status === "cancelled"
                ? "⊘"
                : "●";
    const dur = item.durationMs !== undefined ? ` (${item.durationMs}ms)` : "";
    let detail = "";
    if (item.error && item.error.trim().length > 0) {
        detail = previewText(item.error, 64);
    } else if (item.output && item.output.trim().length > 0) {
        detail = previewText(item.output, 64);
    } else {
        const inputStr = previewJson(item.input, 60);
        if (inputStr.length > 0 && inputStr !== "{}") {
            detail = inputStr;
        }
    }
    return detail.length > 0
        ? `${glyph} ${item.toolName}${dur} — ${detail}`
        : `${glyph} ${item.toolName}${dur}`;
}

export function formatExpandedStepLines(
    item: ToolCallStepItem | ThinkingStepItem,
    width: number,
): string[] {
    const bodyWidth = Math.max(8, Math.floor(width) - 2);
    if (item.kind === "thinking") {
        const header = item.streaming ? "~ [thinking…]" : "~ [thinking]";
        const body = wrapLinesToWidth(item.text.split(/\r?\n/u), bodyWidth).map((l) => `  ${l}`);
        return [header, ...body];
    }
    const header = formatCollapsedStepSummary(item);
    const lines: string[] = [header];
    try {
        const formattedInput = JSON.stringify(item.input, null, 2);
        if (formattedInput && formattedInput !== "{}") {
            lines.push("  args:");
            for (const line of wrapLinesToWidth(formattedInput.split(/\r?\n/u), bodyWidth - 2)) {
                lines.push(`    ${line}`);
            }
        }
    } catch {
        // ignore unserializable input
    }
    if (item.output && item.output.trim().length > 0) {
        lines.push("  output:");
        for (const line of wrapLinesToWidth(item.output.split(/\r?\n/u), bodyWidth - 2)) {
            lines.push(`    ${line}`);
        }
    }
    if (item.error && item.error.trim().length > 0) {
        lines.push("  error:");
        for (const line of wrapLinesToWidth(item.error.split(/\r?\n/u), bodyWidth - 2)) {
            lines.push(`    ${line}`);
        }
    }
    return lines;
}

export function formatThreadContextSummary(thread: ThreadRecord): string {
    const activeInput = thread.latestInputTokens;
    const contextWindow = thread.contextWindow;
    if (activeInput !== undefined && contextWindow !== undefined && contextWindow > 0) {
        const pct = Math.min(100, Math.round((activeInput / contextWindow) * 100));
        return `ctx ${formatCompactTokenCount(activeInput)}/${formatCompactTokenCount(contextWindow)} (${pct}%)`;
    }
    if (activeInput !== undefined) {
        return `ctx ${formatCompactTokenCount(activeInput)}`;
    }
    if (thread.totalTokens !== undefined && thread.totalTokens > 0) {
        return `${formatCompactTokenCount(thread.totalTokens)} tok`;
    }
    return "";
}

function compareStrings(a: string, b: string): number {
    if (a < b) {
        return -1;
    }
    if (a > b) {
        return 1;
    }
    return 0;
}

function compareProjects(a: ProjectRecord, b: ProjectRecord): number {
    return compareStrings(a.name, b.name) || compareStrings(a.id, b.id);
}

function compareRootThreads(a: ThreadRecord, b: ThreadRecord): number {
    return (
        compareStrings(a.createdAt, b.createdAt) ||
        compareStrings(a.path, b.path) ||
        compareStrings(a.id, b.id)
    );
}

function compareChildThreads(a: ThreadRecord, b: ThreadRecord): number {
    return (
        compareStrings(a.path, b.path) ||
        compareStrings(a.createdAt, b.createdAt) ||
        compareStrings(a.id, b.id)
    );
}

function resolveThreadParentId(
    thread: ThreadRecord,
    byId: ReadonlyMap<string, ThreadRecord>,
    byPath: ReadonlyMap<string, ThreadRecord>,
): string | undefined {
    if (
        thread.parentThreadId !== undefined &&
        thread.parentThreadId !== thread.id &&
        byId.has(thread.parentThreadId)
    ) {
        return thread.parentThreadId;
    }
    if (thread.parentPath !== undefined) {
        const candidate = byPath.get(thread.parentPath);
        if (candidate !== undefined && candidate.id !== thread.id) {
            return candidate.id;
        }
    }
    try {
        const parsed = parseAgentPath(thread.path);
        if (parsed.parentPath !== undefined) {
            const candidate = byPath.get(parsed.parentPath);
            if (candidate !== undefined && candidate.id !== thread.id) {
                return candidate.id;
            }
        }
    } catch {
        // Non-canonical path; treat as root.
    }
    return undefined;
}

function deriveThreadLabel(thread: ThreadRecord, depth: number): string {
    if (depth === 0) {
        return thread.path;
    }
    try {
        const parsed = parseAgentPath(thread.path);
        return parsed.name;
    } catch {
        const lastSlash = thread.path.lastIndexOf("/");
        return lastSlash >= 0 ? thread.path.slice(lastSlash + 1) : thread.path;
    }
}

function countThreadPendingApprovals(state: HarnessClientState, thread: ThreadRecord): number {
    let liveCount = 0;
    for (const approval of Object.values(state.pendingApprovals)) {
        if (approval.threadId === thread.id && approval.status === "pending") {
            liveCount += 1;
        }
    }
    return Math.max(liveCount, thread.pendingApprovalCount);
}

export function buildTreeRows(
    state: HarnessClientState,
    collapsedThreadIds?: ReadonlySet<string>,
): TreeRow[] {
    const threadsByProject = new Map<string, ThreadRecord[]>();
    for (const thread of Object.values(state.threads)) {
        let list = threadsByProject.get(thread.projectId);
        if (list === undefined) {
            list = [];
            threadsByProject.set(thread.projectId, list);
        }
        list.push(thread);
    }

    const orderedProjects = Object.values(state.projects).sort(compareProjects);
    const seenProjectIds = new Set<string>();
    const projectBuckets: Array<{
        readonly projectId: string;
        readonly name: string;
        readonly instance: string;
        readonly targetLabel: string;
        readonly threads: ThreadRecord[];
    }> = [];

    for (const project of orderedProjects) {
        seenProjectIds.add(project.id);
        projectBuckets.push({
            projectId: project.id,
            name: project.name,
            instance: project.target.instance,
            targetLabel: `${project.target.instance}:${project.target.path}`,
            threads: threadsByProject.get(project.id) ?? [],
        });
    }

    const orphanProjectIds = Array.from(threadsByProject.keys())
        .filter((projectId) => !seenProjectIds.has(projectId))
        .sort(compareStrings);
    for (const projectId of orphanProjectIds) {
        const threads = threadsByProject.get(projectId) ?? [];
        const firstTarget = threads[0]?.target;
        projectBuckets.push({
            projectId,
            name: projectId,
            instance: firstTarget?.instance ?? "local",
            targetLabel:
                firstTarget !== undefined ? `${firstTarget.instance}:${firstTarget.path}` : "",
            threads,
        });
    }

    const rows: TreeRow[] = [];

    for (const bucket of projectBuckets) {
        const pendingTotal = bucket.threads.reduce(
            (sum, thread) => sum + countThreadPendingApprovals(state, thread),
            0,
        );
        rows.push({
            kind: "project",
            key: `project:${bucket.projectId}`,
            projectId: bucket.projectId,
            name: bucket.name,
            instance: bucket.instance,
            targetLabel: bucket.targetLabel,
            threadCount: bucket.threads.length,
            pendingApprovalCount: pendingTotal,
        });

        const byId = new Map<string, ThreadRecord>();
        const byPath = new Map<string, ThreadRecord>();
        for (const thread of bucket.threads) {
            byId.set(thread.id, thread);
            const existingAtPath = byPath.get(thread.path);
            if (
                existingAtPath === undefined ||
                (existingAtPath.lifecycle !== "alive" && thread.lifecycle === "alive")
            ) {
                byPath.set(thread.path, thread);
            }
        }

        const childrenByParent = new Map<string, ThreadRecord[]>();
        const roots: ThreadRecord[] = [];
        for (const thread of bucket.threads) {
            const parentId = resolveThreadParentId(thread, byId, byPath);
            if (parentId === undefined) {
                roots.push(thread);
            } else {
                let children = childrenByParent.get(parentId);
                if (children === undefined) {
                    children = [];
                    childrenByParent.set(parentId, children);
                }
                children.push(thread);
            }
        }

        roots.sort(compareRootThreads);
        for (const children of childrenByParent.values()) {
            children.sort(compareChildThreads);
        }

        const countDescendants = (threadId: string, seen: Set<string>): number => {
            const children = childrenByParent.get(threadId);
            if (children === undefined || children.length === 0) {
                return 0;
            }
            let total = 0;
            for (const child of children) {
                if (seen.has(child.id)) {
                    continue;
                }
                seen.add(child.id);
                total += 1 + countDescendants(child.id, seen);
            }
            return total;
        };

        const visited = new Set<string>();
        const markDescendantsVisited = (threadId: string): void => {
            const children = childrenByParent.get(threadId);
            if (children === undefined) {
                return;
            }
            for (const child of children) {
                if (visited.has(child.id)) {
                    continue;
                }
                visited.add(child.id);
                markDescendantsVisited(child.id);
            }
        };

        const visit = (thread: ThreadRecord, depth: number): void => {
            if (visited.has(thread.id)) {
                return;
            }
            visited.add(thread.id);
            const pendingApprovalCount = countThreadPendingApprovals(state, thread);
            const childCount = countDescendants(thread.id, new Set([thread.id]));
            const collapsed = childCount > 0 && (collapsedThreadIds?.has(thread.id) ?? false);
            rows.push({
                kind: "thread",
                key: `thread:${thread.id}`,
                threadId: thread.id,
                projectId: thread.projectId,
                sid: thread.sid,
                path: thread.path,
                parentThreadId: thread.parentThreadId,
                depth,
                label: deriveThreadLabel(thread, depth),
                title: thread.title,
                driverTag: `[${thread.driverKind}]`,
                driverKind: thread.driverKind,
                executionMode: thread.executionMode,
                runState: thread.runState,
                lifecycle: thread.lifecycle,
                statusGlyph: getThreadRunStatusGlyph(
                    thread.runState,
                    thread.lifecycle,
                    pendingApprovalCount,
                ),
                pendingApprovalCount,
                childCount,
                collapsed,
                selected: state.activeThreadId === thread.id,
            });
            if (collapsed) {
                markDescendantsVisited(thread.id);
                return;
            }
            const children = childrenByParent.get(thread.id);
            if (children !== undefined) {
                for (const child of children) {
                    visit(child, depth + 1);
                }
            }
        };

        for (const root of roots) {
            visit(root, 0);
        }

        // Guard against any cyclic parent links so no thread is ever dropped.
        for (const thread of bucket.threads) {
            if (!visited.has(thread.id)) {
                visit(thread, 0);
            }
        }
    }

    return rows;
}

export function getSelectableThreadRows(rows: readonly TreeRow[]): TreeThreadRow[] {
    const result: TreeThreadRow[] = [];
    for (const row of rows) {
        if (row.kind === "thread") {
            result.push(row);
        }
    }
    return result;
}

export function getSelectableTreeRows(rows: readonly TreeRow[]): TreeRow[] {
    return [...rows];
}

export function computeTreeWindow(
    rows: readonly TreeRow[],
    activeThreadIdOrKey: string | undefined,
    maxVisibleRows: number,
): TreeWindow {
    if (rows.length === 0 || maxVisibleRows <= 0) {
        return { rows: [], startIndex: 0, hasAbove: false, hasBelow: false };
    }
    if (rows.length <= maxVisibleRows) {
        return { rows: [...rows], startIndex: 0, hasAbove: false, hasBelow: false };
    }

    const activeIndex =
        activeThreadIdOrKey !== undefined
            ? rows.findIndex(
                  (row) =>
                      row.key === activeThreadIdOrKey ||
                      (row.kind === "thread" && row.threadId === activeThreadIdOrKey) ||
                      (row.kind === "project" && row.projectId === activeThreadIdOrKey),
              )
            : -1;

    const maxStart = rows.length - maxVisibleRows;
    const rawStart = activeIndex === -1 ? 0 : activeIndex - Math.floor(maxVisibleRows / 2);
    const startIndex = Math.max(0, Math.min(maxStart, rawStart));
    const sliced = rows.slice(startIndex, startIndex + maxVisibleRows);

    return {
        rows: sliced,
        startIndex,
        hasAbove: startIndex > 0,
        hasBelow: startIndex + sliced.length < rows.length,
    };
}

export function computeDetailScrollWindow<T>(
    items: readonly T[],
    maxLines: number,
    scrollOffset: number,
    anchor: "bottom" | "top",
): ScrollWindow<T> {
    if (items.length === 0 || maxLines <= 0) {
        return {
            items: [],
            startIndex: 0,
            endIndex: 0,
            total: items.length,
            maxOffset: 0,
            clampedOffset: 0,
            hasAbove: false,
            hasBelow: false,
        };
    }
    const maxOffset = Math.max(0, items.length - maxLines);
    const clampedOffset = Math.max(0, Math.min(maxOffset, scrollOffset));
    const startIndex = anchor === "bottom" ? maxOffset - clampedOffset : clampedOffset;
    const endIndex = Math.min(items.length, startIndex + maxLines);
    return {
        items: items.slice(startIndex, endIndex),
        startIndex,
        endIndex,
        total: items.length,
        maxOffset,
        clampedOffset,
        hasAbove: startIndex > 0,
        hasBelow: endIndex < items.length,
    };
}

function collapseWhitespace(text: string): string {
    return text.replace(/\s+/gu, " ").trim();
}

function previewText(text: string, maxChars = 120): string {
    const normalized = collapseWhitespace(text);
    if (normalized.length <= maxChars) {
        return normalized;
    }
    return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

function previewJson(value: JsonValue, maxChars = 80): string {
    try {
        return previewText(JSON.stringify(value), maxChars);
    } catch {
        return "";
    }
}

export function formatApprovalInputPreview(input: JsonValue | undefined, maxChars = 80): string {
    if (input === undefined) {
        return "";
    }
    const preview = previewJson(input, maxChars);
    return preview === "{}" ? "" : preview;
}

export function formatStepLine(item: StepItem): FormattedStepLine {
    switch (item.kind) {
        case "user_message": {
            const attachSuffix =
                item.attachments !== undefined && item.attachments.length > 0
                    ? ` (${item.attachments.length} attachment${item.attachments.length === 1 ? "" : "s"})`
                    : "";
            const header = `[user]${attachSuffix}`;
            const body = item.text;
            const summary = previewText(item.text);
            return {
                id: item.id,
                kind: item.kind,
                prefix: ">",
                header,
                body,
                line: summary.length > 0 ? `> ${header} ${summary}` : `> ${header}`,
                tone: "accent",
            };
        }
        case "assistant_message": {
            const header = item.streaming ? "[assistant…]" : "[assistant]";
            const body = item.text;
            const summary = previewText(item.text);
            return {
                id: item.id,
                kind: item.kind,
                prefix: "<",
                header,
                body,
                line: summary.length > 0 ? `< ${header} ${summary}` : `< ${header}`,
                tone: "default",
            };
        }
        case "thinking": {
            const header = item.streaming ? "[thinking…]" : "[thinking]";
            const summary = previewText(item.text, 100);
            return {
                id: item.id,
                kind: item.kind,
                prefix: "~",
                header,
                body: summary,
                line: summary.length > 0 ? `~ ${header} ${summary}` : `~ ${header}`,
                tone: "muted",
            };
        }
        case "tool_call": {
            const durationSuffix = item.durationMs !== undefined ? ` (${item.durationMs}ms)` : "";
            const header = `[tool:${item.source}:${item.status}] ${item.toolName}${durationSuffix}`;
            let detail: string | undefined;
            if (item.error !== undefined && item.error.length > 0) {
                detail = previewText(item.error, 100);
            } else if (item.output !== undefined && item.output.length > 0) {
                detail = previewText(item.output, 100);
            } else {
                const inputPreview = previewJson(item.input, 80);
                if (inputPreview.length > 0 && inputPreview !== "{}") {
                    detail = inputPreview;
                }
            }
            const tone: StepTone =
                item.status === "failed"
                    ? "error"
                    : item.status === "completed"
                      ? "success"
                      : "warning";
            return {
                id: item.id,
                kind: item.kind,
                prefix: "*",
                header,
                body: detail,
                line: detail !== undefined ? `* ${header} — ${detail}` : `* ${header}`,
                tone,
            };
        }
        case "agent_event": {
            const header = `[agent:${item.eventKind}] ${item.targetPath}`;
            const summary = previewText(item.summary, 100);
            const tone: StepTone =
                item.eventKind === "failed"
                    ? "error"
                    : item.eventKind === "interrupted"
                      ? "warning"
                      : item.eventKind === "completed"
                        ? "success"
                        : "accent";
            return {
                id: item.id,
                kind: item.kind,
                prefix: "@",
                header,
                body: summary,
                line: summary.length > 0 ? `@ ${header} — ${summary}` : `@ ${header}`,
                tone,
            };
        }
        case "diff_summary": {
            const additions = item.files.reduce((sum, file) => sum + file.additions, 0);
            const deletions = item.files.reduce((sum, file) => sum + file.deletions, 0);
            const fileCount = item.files.length;
            const checkpoint = item.checkpointRef !== undefined ? ` [${item.checkpointRef}]` : "";
            const header = `[diff] ${fileCount} file${fileCount === 1 ? "" : "s"} (+${additions} -${deletions})${checkpoint}`;
            const fileNames = item.files
                .slice(0, 4)
                .map((file) => file.path)
                .join(", ");
            const body =
                item.files.length > 4 ? `${fileNames}, +${item.files.length - 4} more` : fileNames;
            return {
                id: item.id,
                kind: item.kind,
                prefix: "±",
                header,
                body: body.length > 0 ? body : undefined,
                line: body.length > 0 ? `± ${header}: ${body}` : `± ${header}`,
                tone: "accent",
            };
        }
        case "approval": {
            const decisionSuffix = item.decision !== undefined ? ` (${item.decision})` : "";
            const header = `[approval:${item.status}] ${item.source}:${item.toolName}${decisionSuffix}`;
            const summary = previewText(item.summary, 100);
            const tone: StepTone =
                item.status === "pending"
                    ? "warning"
                    : item.status === "approved"
                      ? "success"
                      : "error";
            return {
                id: item.id,
                kind: item.kind,
                prefix: "!",
                header,
                body: summary,
                line: summary.length > 0 ? `! ${header} — ${summary}` : `! ${header}`,
                tone,
            };
        }
        case "system_notice": {
            const header = `[notice:${item.level}]`;
            const summary = previewText(item.text, 120);
            const tone: StepTone =
                item.level === "error" ? "error" : item.level === "warning" ? "warning" : "muted";
            return {
                id: item.id,
                kind: item.kind,
                prefix: "#",
                header,
                body: item.text,
                line: summary.length > 0 ? `# ${header} ${summary}` : `# ${header}`,
                tone,
            };
        }
        default: {
            const exhaustiveCheck: never = item;
            throw new Error(`Unhandled step item kind: ${String(exhaustiveCheck)}`);
        }
    }
}

export function getPendingApprovalsForThread(
    state: HarnessClientState,
    threadId?: string,
): ApprovalRecord[] {
    if (threadId === undefined) {
        return [];
    }
    return Object.values(state.pendingApprovals)
        .filter((approval) => approval.threadId === threadId && approval.status === "pending")
        .sort((a, b) => compareStrings(a.createdAt, b.createdAt) || compareStrings(a.id, b.id));
}

export function getAllPendingApprovals(state: HarnessClientState): ApprovalRecord[] {
    return Object.values(state.pendingApprovals)
        .filter((approval) => approval.status === "pending")
        .sort((a, b) => compareStrings(a.createdAt, b.createdAt) || compareStrings(a.id, b.id));
}

export function getPendingQuestionsForThread(
    state: HarnessClientState,
    threadId?: string,
): UserQuestionRecord[] {
    if (threadId === undefined) {
        return [];
    }
    return state.pendingQuestions
        .filter((question) => question.threadId === threadId && question.status === "pending")
        .sort((a, b) => compareStrings(a.createdAt, b.createdAt) || compareStrings(a.id, b.id));
}

export function getAllPendingQuestions(state: HarnessClientState): UserQuestionRecord[] {
    return state.pendingQuestions
        .filter((question) => question.status === "pending")
        .sort((a, b) => compareStrings(a.createdAt, b.createdAt) || compareStrings(a.id, b.id));
}

export type ResolvedQuestionComposerInput =
    | {
          readonly kind: "answer";
          readonly payload: {
              readonly selectedOptionIds?: readonly string[];
              readonly answer?: string;
              readonly cancelled?: boolean;
          };
          readonly summary: string;
      }
    | {
          readonly kind: "error";
          readonly message: string;
      };

export function resolvePendingQuestionComposerInput(
    question: UserQuestionRecord,
    rawMessage: string,
): ResolvedQuestionComposerInput {
    const trimmed = rawMessage.trim();
    if (trimmed === "/cancel" || trimmed === "/dismiss") {
        return {
            kind: "answer",
            payload: { cancelled: true },
            summary: "Dismissing question…",
        };
    }

    let text = trimmed;
    if (text === "/answer") {
        return {
            kind: "error",
            message: "Usage: /answer <option number or reply> (or /cancel to dismiss).",
        };
    }
    if (text.startsWith("/answer ")) {
        text = text.slice("/answer ".length).trim();
        if (text.length === 0) {
            return {
                kind: "error",
                message: "Usage: /answer <option number or reply> (or /cancel to dismiss).",
            };
        }
    }

    const options = question.options ?? [];
    if (options.length > 0) {
        if (question.multiSelect === true) {
            const tokens = text
                .split(/[\s,]+/u)
                .map((token) => token.trim())
                .filter((token) => token.length > 0);
            if (tokens.length > 0 && tokens.every((token) => /^\d+$/u.test(token))) {
                const selectedOptionIds: string[] = [];
                for (const token of tokens) {
                    const index = Number.parseInt(token, 10) - 1;
                    if (index < 0 || index >= options.length) {
                        return {
                            kind: "error",
                            message: `Option number out of range (1–${options.length}).`,
                        };
                    }
                    const optId = options[index].id;
                    if (!selectedOptionIds.includes(optId)) {
                        selectedOptionIds.push(optId);
                    }
                }
                return {
                    kind: "answer",
                    payload: { selectedOptionIds },
                    summary: `Sending ${selectedOptionIds.length} selection${selectedOptionIds.length === 1 ? "" : "s"}…`,
                };
            }
        } else if (/^\d+$/u.test(text)) {
            const index = Number.parseInt(text, 10) - 1;
            if (index >= 0 && index < options.length) {
                const chosen = options[index];
                return {
                    kind: "answer",
                    payload: { selectedOptionIds: [chosen.id] },
                    summary: `Selected "${chosen.label}"…`,
                };
            }
            return {
                kind: "error",
                message: `Option number out of range (1–${options.length}).`,
            };
        }

        if (question.allowFreeText === false) {
            return {
                kind: "error",
                message: `Enter an option number (1–${options.length}) or /cancel to dismiss.`,
            };
        }
    }

    return {
        kind: "answer",
        payload: { answer: text },
        summary: "Submitting answer…",
    };
}

export function getVisibleMemories(
    memories: readonly MemoryRecord[],
    activeThread?: ThreadRecord,
): MemoryRecord[] {
    return memories
        .filter((memory) => {
            if (memory.scope === "global") {
                return true;
            }
            if (activeThread === undefined) {
                return false;
            }
            if (memory.scope === "project") {
                return memory.projectId === activeThread.projectId;
            }
            return memory.threadId === activeThread.id;
        })
        .sort((a, b) => compareStrings(b.updatedAt, a.updatedAt) || compareStrings(a.key, b.key));
}

export function cycleDetailTab(current: DetailTab, reverse = false): DetailTab {
    const index = DETAIL_TABS.indexOf(current);
    const safeIndex = index === -1 ? 0 : index;
    const delta = reverse ? -1 : 1;
    const nextIndex = (safeIndex + delta + DETAIL_TABS.length) % DETAIL_TABS.length;
    return DETAIL_TABS[nextIndex];
}

export function resolveKeyAction(
    key: KeyEventInput,
    mode: TuiMode,
    state: TuiViewState,
): KeyAction {
    if (key.ctrl && key.input === "c") {
        return { type: "quit" };
    }

    if (mode === "compose") {
        if (key.escape) {
            return { type: "set_mode", mode: "browse" };
        }
        return { type: "noop" };
    }

    if (key.pageUp || (key.ctrl && key.input === "u")) {
        return { type: "scroll_detail", direction: "up" };
    }

    if (key.pageDown || (key.ctrl && key.input === "d")) {
        return { type: "scroll_detail", direction: "down" };
    }

    if (key.ctrl || key.meta) {
        return { type: "noop" };
    }

    if (key.input === "q") {
        return { type: "quit" };
    }

    if (key.tab) {
        return {
            type: "set_detail_tab",
            tab: cycleDetailTab(state.detailTab, Boolean(key.shift)),
        };
    }

    if (key.return || key.input === "i") {
        const activeId = state.client.activeThreadId;
        const activeThread = activeId !== undefined ? state.client.threads[activeId] : undefined;
        if (activeThread !== undefined && isReadOnlyThread(activeThread)) {
            return {
                type: "notify",
                message:
                    activeThread.lifecycle === "archived"
                        ? "Thread is archived (read-only)."
                        : "Thread is terminated (read-only).",
            };
        }
        return { type: "set_mode", mode: "compose" };
    }

    if (key.input === "j" || key.downArrow) {
        const threads = getSelectableThreadRows(
            buildTreeRows(state.client, state.collapsedThreadIds),
        );
        if (threads.length === 0) {
            return { type: "noop" };
        }
        const activeId = state.client.activeThreadId;
        const currentIndex = threads.findIndex((row) => row.threadId === activeId);
        const nextRow =
            currentIndex === -1
                ? threads[0]
                : threads[Math.min(threads.length - 1, currentIndex + 1)];
        if (nextRow.threadId === activeId) {
            return { type: "noop" };
        }
        return { type: "select_thread", threadId: nextRow.threadId };
    }

    if (key.input === "k" || key.upArrow) {
        const threads = getSelectableThreadRows(
            buildTreeRows(state.client, state.collapsedThreadIds),
        );
        if (threads.length === 0) {
            return { type: "noop" };
        }
        const activeId = state.client.activeThreadId;
        const currentIndex = threads.findIndex((row) => row.threadId === activeId);
        const nextRow = currentIndex === -1 ? threads[0] : threads[Math.max(0, currentIndex - 1)];
        if (nextRow.threadId === activeId) {
            return { type: "noop" };
        }
        return { type: "select_thread", threadId: nextRow.threadId };
    }

    if (key.input === " " || key.input === "h" || key.input === "l") {
        const activeId = state.client.activeThreadId;
        if (activeId === undefined) {
            return { type: "noop" };
        }
        const threads = getSelectableThreadRows(
            buildTreeRows(state.client, state.collapsedThreadIds),
        );
        const activeRow = threads.find((row) => row.threadId === activeId);
        if (activeRow === undefined || activeRow.childCount === 0) {
            return { type: "noop" };
        }
        if (key.input === " ") {
            return {
                type: "set_thread_collapsed",
                threadId: activeRow.threadId,
                collapsed: !activeRow.collapsed,
            };
        }
        if (key.input === "h") {
            if (activeRow.collapsed) {
                return { type: "noop" };
            }
            return {
                type: "set_thread_collapsed",
                threadId: activeRow.threadId,
                collapsed: true,
            };
        }
        if (!activeRow.collapsed) {
            return { type: "noop" };
        }
        return {
            type: "set_thread_collapsed",
            threadId: activeRow.threadId,
            collapsed: false,
        };
    }

    if (key.input === "r") {
        const pending = getPendingApprovalsForThread(state.client, state.client.activeThreadId);
        const top = pending[0];
        if (top === undefined || top.suggestedRule === undefined) {
            return { type: "noop" };
        }
        return {
            type: "resolve_approval",
            approvalId: top.id,
            decision: "approve_rule",
            ...(top.suggestedRule.pattern !== undefined
                ? { rulePattern: top.suggestedRule.pattern }
                : {}),
            ...(top.suggestedRule.label !== undefined
                ? { ruleLabel: top.suggestedRule.label }
                : {}),
        };
    }

    if (key.input === "a" || key.input === "s" || key.input === "d") {
        const pending = getPendingApprovalsForThread(state.client, state.client.activeThreadId);
        const top = pending[0];
        if (top === undefined) {
            return { type: "noop" };
        }
        const decision: ApprovalDecision =
            key.input === "a" ? "approve" : key.input === "s" ? "approve_session" : "deny";
        return {
            type: "resolve_approval",
            approvalId: top.id,
            decision,
        };
    }

    if (key.input === "m") {
        const activeId = state.client.activeThreadId;
        if (activeId === undefined) {
            return { type: "noop" };
        }
        const activeThread = state.client.threads[activeId];
        if (activeThread === undefined) {
            return { type: "noop" };
        }
        if (isReadOnlyThread(activeThread)) {
            return {
                type: "notify",
                message:
                    activeThread.lifecycle === "archived"
                        ? "Thread is archived (read-only)."
                        : "Thread is terminated (read-only).",
            };
        }
        const driverEntry = state.client.drivers.find(
            (entry) => entry.config.id === activeThread.driverInstanceId,
        );
        const nextMode = cycleExecutionMode(activeThread.executionMode, driverEntry);
        if (nextMode === activeThread.executionMode) {
            return { type: "noop" };
        }
        return {
            type: "set_execution_mode",
            threadId: activeThread.id,
            executionMode: nextMode,
        };
    }

    if (key.input === "n") {
        const defaults = resolveNewThreadDefaults(state.client);
        if (defaults.projectId === undefined) {
            return {
                type: "notify",
                message: "No project available to create a thread.",
            };
        }
        return {
            type: "create_thread",
            projectId: defaults.projectId,
            ...(defaults.driverInstanceId !== undefined
                ? { driverInstanceId: defaults.driverInstanceId }
                : {}),
            executionMode: defaults.executionMode,
            approvalProfile: defaults.approvalProfile,
            worktree: defaults.worktree,
        };
    }

    if (key.input === "x") {
        const activeId = state.client.activeThreadId;
        if (activeId === undefined) {
            return { type: "noop" };
        }
        const activeThread = state.client.threads[activeId];
        if (activeThread === undefined || !isAbortableRunState(activeThread.runState)) {
            return { type: "noop" };
        }
        return { type: "abort_thread", threadId: activeThread.id };
    }

    return { type: "noop" };
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function splitGraphemes(text: string): string[] {
    const segments: string[] = [];
    for (const { segment } of graphemeSegmenter.segment(text)) {
        segments.push(segment);
    }
    return segments;
}

export function deleteLastGrapheme(text: string): string {
    const segments = splitGraphemes(text);
    if (segments.length <= 1) {
        return "";
    }
    return segments.slice(0, -1).join("");
}

export function truncateToWidth(text: string, maxWidth: number): string {
    if (maxWidth <= 0) {
        return "";
    }
    if (stringWidth(text) <= maxWidth) {
        return text;
    }
    if (maxWidth === 1) {
        return "…";
    }
    let result = "";
    let usedWidth = 0;
    const budget = maxWidth - 1;
    for (const { segment } of graphemeSegmenter.segment(text)) {
        const segmentWidth = stringWidth(segment);
        if (usedWidth + segmentWidth > budget) {
            break;
        }
        result += segment;
        usedWidth += segmentWidth;
    }
    return `${result}…`;
}

export function truncateHeadToWidth(text: string, maxWidth: number): string {
    if (maxWidth <= 0) {
        return "";
    }
    if (stringWidth(text) <= maxWidth) {
        return text;
    }
    if (maxWidth === 1) {
        return "…";
    }
    const segments = splitGraphemes(text);
    const kept: string[] = [];
    let usedWidth = 0;
    const budget = maxWidth - 1;
    for (let i = segments.length - 1; i >= 0; i -= 1) {
        const segment = segments[i];
        const segmentWidth = stringWidth(segment);
        if (usedWidth + segmentWidth > budget) {
            break;
        }
        kept.push(segment);
        usedWidth += segmentWidth;
    }
    kept.reverse();
    return `…${kept.join("")}`;
}

function isWhitespaceGrapheme(segment: string): boolean {
    return /^\s+$/u.test(segment);
}

function wrapSingleLogicalLine(logicalLine: string, maxWidth: number): string[] {
    const expanded = logicalLine.replace(/\t/gu, "    ");
    if (expanded.length === 0) {
        return [""];
    }
    if (stringWidth(expanded) <= maxWidth) {
        return [expanded];
    }

    const segments = splitGraphemes(expanded);
    const wrapped: string[] = [];
    let currentSegments: string[] = [];
    let currentWidth = 0;

    for (const segment of segments) {
        const segmentWidth = stringWidth(segment);
        if (currentWidth + segmentWidth <= maxWidth) {
            currentSegments.push(segment);
            currentWidth += segmentWidth;
            continue;
        }

        if (currentSegments.length === 0) {
            // Single grapheme wider than maxWidth (e.g., wide CJK/emoji at maxWidth === 1).
            wrapped.push(segment);
            continue;
        }

        if (isWhitespaceGrapheme(segment)) {
            wrapped.push(currentSegments.join("").trimEnd());
            currentSegments = [];
            currentWidth = 0;
            continue;
        }

        // Prefer breaking at the last whitespace that has non-whitespace content before it.
        let breakIndex = -1;
        let sawNonWhitespace = false;
        for (let i = 0; i < currentSegments.length; i += 1) {
            if (isWhitespaceGrapheme(currentSegments[i])) {
                if (sawNonWhitespace) {
                    breakIndex = i;
                }
            } else {
                sawNonWhitespace = true;
            }
        }

        if (breakIndex !== -1) {
            const head = currentSegments.slice(0, breakIndex).join("").trimEnd();
            const tail = currentSegments.slice(breakIndex + 1);
            const tailWidth = tail.reduce((sum, item) => sum + stringWidth(item), 0);
            if (tailWidth + segmentWidth <= maxWidth) {
                wrapped.push(head);
                currentSegments = [...tail, segment];
                currentWidth = tailWidth + segmentWidth;
                continue;
            }
        }

        wrapped.push(currentSegments.join(""));
        currentSegments = [segment];
        currentWidth = segmentWidth;
    }

    if (currentSegments.length > 0) {
        wrapped.push(currentSegments.join(""));
    }

    return wrapped;
}

export function wrapLinesToWidth(lines: readonly string[], maxWidth: number): string[] {
    if (maxWidth <= 0) {
        return [];
    }
    const result: string[] = [];
    for (const rawLine of lines) {
        const logicalLines = rawLine.split(/\r?\n/u);
        for (const logicalLine of logicalLines) {
            for (const wrapped of wrapSingleLogicalLine(logicalLine, maxWidth)) {
                result.push(wrapped);
            }
        }
    }
    return result;
}
