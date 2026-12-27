import {
    HarnessClient,
    WS_READY_STATE_OPEN,
    type FetchLike,
    type ThreadDetailState,
    type WebSocketLike,
} from "@portable-devshell/harness-client-runtime";
import {
    DEFAULT_GLOBAL_SETTINGS,
    HARNESS_PROTOCOL_VERSION,
} from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, vi } from "vitest";
import { App } from "../src/App.js";
import type { BotsViewProps } from "../src/components/bots/BotsView.js";
import type { ChatComposerProps } from "../src/components/chat/ChatComposer.js";
import type { ChatViewProps } from "../src/components/chat/ChatView.js";
import type { ThreadDetailsCardProps } from "../src/components/inspector/ThreadDetailsCard.js";
import type { WorkspaceSheetProps } from "../src/components/inspector/WorkspaceSheet.js";
import type { SidebarProps } from "../src/components/sidebar/Sidebar.js";
import { setLocale, type Locale } from "../src/lib/i18n.js";

export const NOW = "2026-12-26T06:00:00.000Z";
const TS = { createdAt: NOW, updatedAt: NOW };
const BASE = { threadId: "t-main", turnId: "turn-1", createdAt: NOW };
export const PATCH_TEXT =
    "@@ -10,3 +10,4 @@\n export function App() {\n-    return <div>old</div>;\n+    return <main>DevShell Harness</main>;\n+}\n\\ No newline at end of file";

const mapVal = <T>(keys: string, val: () => unknown): T =>
    Object.fromEntries(keys.split(" ").map((k) => [k, val()])) as T;
const fnMap = <T>(keys: string): T => mapVal<T>(keys, () => vi.fn());
const asyncFn = () => vi.fn(async () => undefined);
const EFF_ALL: readonly C.ReasoningEffort[] = ["none", "low", "medium", "high", "xhigh"];
const EFF_LMH: readonly C.ReasoningEffort[] = ["low", "medium", "high"];
const EFF_MHX: readonly C.ReasoningEffort[] = ["medium", "high", "xhigh"];
const NATIVE_CAPS = mapVal<C.DriverStatusEntry["capabilities"]>(
    "streaming thinking resume steer followUp fork rollbackConversation approvalInterception mcpInjection disableBuiltinTools modelSelection reasoningEffort",
    () => true,
);

const mkAdapter = (
    kind: C.BotAdapterDescriptor["kind"],
    label: string,
    implemented: boolean,
    fields: readonly [string, string, string, boolean?][],
): C.BotAdapterDescriptor => ({
    kind,
    label,
    description: `${label} adapter`,
    implemented,
    supportsInbound: true,
    supportsOutbound: true,
    supportsApprovals: true,
    configFields: fields.map(([key, fLabel, placeholder, secret]) => ({
        key,
        label: fLabel,
        placeholder,
        ...(secret ? { secret: true, required: true } : {}),
    })),
});

export const SAMPLE_ADAPTERS: readonly C.BotAdapterDescriptor[] = [
    mkAdapter("webhook", "Webhook", true, [
        ["outboundUrl", "Outbound URL", "https://example.com/hook"],
        ["secretRef", "Secret", "SECRET", true],
    ]),
    mkAdapter("telegram", "Telegram Bot", true, [
        ["botTokenRef", "Bot Token", "TOKEN", true],
        ["apiBaseUrl", "API Base URL", "https://api.telegram.org"],
        ["allowedChatIds", "Allowed Chat IDs", "123,-1009"],
    ]),
    mkAdapter("discord", "Discord Bot", false, []),
];

export class MockHarnessSocket implements WebSocketLike {
    readyState = WS_READY_STATE_OPEN;
    readonly sent: C.WsClientMessage[] = [];
    readonly commands: C.HarnessCommand[] = [];
    private readonly ls = new Map<string, Set<(e: unknown) => void>>();
    private seq = 100;
    constructor(
        private readonly onRes?: (c: C.HarnessCommand) => C.JsonValue | undefined,
        private readonly autoAck = true,
    ) {}
    addEventListener(type: string, fn: (e: unknown) => void): void {
        this.ls.set(type, (this.ls.get(type) ?? new Set()).add(fn));
    }
    removeEventListener(type: string, fn: (e: unknown) => void): void {
        this.ls.get(type)?.delete(fn);
    }
    send(data: string): void {
        const parsed = JSON.parse(data) as C.WsClientMessage;
        this.sent.push(parsed);
        if (parsed.type === "command") {
            this.commands.push(parsed.command);
            if (this.autoAck) {
                this.emitMessage({
                    type: "command_ack",
                    requestId: parsed.requestId,
                    result: this.onRes?.(parsed.command) ?? { ok: true },
                });
            }
        }
    }
    close(): void {
        this.readyState = 3;
    }
    emitOpen(): void {
        for (const fn of this.ls.get("open") ?? []) fn({});
    }
    emitMessage(message: C.WsServerMessage): void {
        for (const fn of this.ls.get("message") ?? []) fn({ data: JSON.stringify(message) });
    }
    emitEventDelta(events: readonly { event: C.HarnessEvent; threadId?: string }[]): void {
        act(() =>
            this.emitMessage({
                type: "event_delta",
                events: events.map((e) => ({
                    eventLogId: "log-1",
                    seq: ++this.seq,
                    timestamp: NOW,
                    ...(e.threadId ? { threadId: e.threadId } : {}),
                    event: e.event,
                })),
            }),
        );
    }
    has = (expected: unknown): void => expect(this.commands).toContainEqual(expected);
    wait = (expected: unknown): Promise<void> => waitFor(() => this.has(expected));
    waitMatch = (p: Record<string, unknown>): Promise<void> =>
        waitFor(() => expect(this.commands).toContainEqual(expect.objectContaining(p)));
}

const sc = (r?: HTMLElement) => (r ? within(r) : screen);
export const byId = (id: string, r?: HTMLElement) => sc(r).getByTestId(id);
export const hasId = (id: string, r?: HTMLElement) => expect(byId(id, r)).toBeInTheDocument();
export const noId = (id: string, r?: HTMLElement) =>
    expect(sc(r).queryByTestId(id)).not.toBeInTheDocument();
export const idHas = (id: string, t: string | RegExp, r?: HTMLElement) =>
    expect(byId(id, r)).toHaveTextContent(t);
export const noText = (t: string | RegExp, r?: HTMLElement) =>
    expect(sc(r).queryByText(t)).not.toBeInTheDocument();
export const click = (el: Element) => fireEvent.click(el);
export const clickRole = (role: string, name: string | RegExp, r?: HTMLElement) =>
    fireEvent.click(sc(r).getByRole(role, { name }));
export const clickBtn = (name: string | RegExp, r?: HTMLElement) => clickRole("button", name, r);
export const clickId = (id: string, r?: HTMLElement) => fireEvent.click(byId(id, r));
export const typeIn = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
export const fillLabel = (l: string | RegExp, v: string, r?: HTMLElement) =>
    typeIn(sc(r).getByLabelText(l), v);
export const fillPh = (ph: string | RegExp, v: string, r?: HTMLElement) =>
    typeIn(sc(r).getByPlaceholderText(ph), v);
export const keyDown = (t: Element | Window, key: string, mods?: Record<string, unknown>) =>
    fireEvent.keyDown(t, { key, ...mods });
export const hasTexts = (r: HTMLElement | undefined, ...texts: (string | RegExp)[]) => {
    for (const t of texts) expect(sc(r).getByText(t)).toBeInTheDocument();
};
export const withLocale = <R>(loc: Locale, fn: () => R): R => {
    setLocale(loc);
    try {
        return fn();
    } finally {
        setLocale("en");
    }
};

const mkModel = (
    id: string,
    label: string,
    contextWindow: number,
    reasoningLevels: readonly C.ReasoningEffort[],
    defaultEffort?: C.ReasoningEffort,
) => ({ id, label, contextWindow, reasoningLevels, ...(defaultEffort ? { defaultEffort } : {}) });

export const makeProject = (o?: Partial<C.ProjectRecord>): C.ProjectRecord => ({
    ...TS,
    id: "proj-1",
    name: "portable-devshell",
    target: { instance: "local", path: "/repo/portable-devshell" },
    defaultDriverInstanceId: "drv-native",
    defaultModel: "gpt-5.4",
    defaultApprovalProfile: "supervised",
    defaultExecutionMode: "local-hybrid",
    instructions: "Keep changes strictly typed.",
    scripts: [{ id: "scr-1", name: "Test", command: "pnpm test" }],
    ...o,
});

export const makeThread = (o?: Partial<C.ThreadRecord>): C.ThreadRecord => ({
    ...TS,
    id: "t-main",
    sid: "a7k2m9",
    projectId: "proj-1",
    path: "/a7k2m9/main",
    origin: "user",
    lifecycle: "alive",
    runState: "idle",
    driverInstanceId: "drv-native",
    driverKind: "native",
    model: "gpt-5.4",
    reasoningEffort: "medium",
    approvalProfile: "supervised",
    executionMode: "local-hybrid",
    contextWindow: 200_000,
    totalTokens: 18_000,
    target: { instance: "local", path: "/repo/portable-devshell" },
    title: "Build Harness WebUI",
    pendingApprovalCount: 0,
    ...o,
});

export const makeTurn = (o?: Partial<C.TurnRecord>): C.TurnRecord => ({
    id: "turn-1",
    threadId: "t-main",
    state: "completed",
    inputText: "Create the calm workspace UI",
    mode: "followUp",
    startedAt: NOW,
    ...o,
});

export const msgStep = (
    kind: "user_message" | "assistant_message" | "thinking",
    id: string,
    text: string,
    seq = 1,
    createdAt = NOW,
): C.StepItem => ({ ...BASE, kind, id, seq, text, createdAt });

export const toolStep = (
    id: string,
    toolName: string,
    input: C.JsonValue = {},
    extra?: Partial<Extract<C.StepItem, { kind: "tool_call" }>>,
): C.StepItem => ({
    ...BASE,
    kind: "tool_call",
    id,
    seq: 1,
    callId: `call-${id}`,
    toolName,
    source: "bridge",
    input,
    status: "completed",
    ...extra,
});

export const makeDriver = (
    o?: Omit<Partial<C.DriverStatusEntry>, "config" | "capabilities"> & {
        config?: Partial<C.DriverStatusEntry["config"]>;
        capabilities?: Partial<C.DriverStatusEntry["capabilities"]>;
    },
): C.DriverStatusEntry => ({
    available: true,
    version: "1.2.0",
    detail: "In-process Native Engine",
    models: [
        mkModel("gpt-5.4", "GPT-5.4", 200_000, EFF_ALL, "medium"),
        mkModel("gpt-5.4-mini", "GPT-5.4 Mini", 400_000, EFF_LMH),
    ],
    reasoningLevels: EFF_ALL,
    ...o,
    config: {
        id: "drv-native",
        name: "Native Primary",
        driver: "native",
        enabled: true,
        model: "gpt-5.4",
        accountTag: "NA",
        ...o?.config,
    },
    capabilities: { ...NATIVE_CAPS, ...o?.capabilities },
});

const CODEX_DRIVER = makeDriver({
    config: { id: "drv-codex", name: "Codex CLI", driver: "codex", model: "o4-mini" },
    capabilities: { fork: false, rollbackConversation: false },
    detail: "codex app-server",
    models: [
        mkModel("o4-mini", "o4-mini", 200_000, EFF_LMH),
        mkModel("codex-max", "Codex Max", 400_000, EFF_MHX),
    ],
});
export const AGY_DRIVER = makeDriver({
    config: {
        id: "agy-acp",
        name: "Antigravity (agy)",
        driver: "acp",
        enabled: true,
        command: "agy",
        accountTag: "AN",
        model: "gemini-4-neon",
    },
    models: [{ id: "gemini-4-neon", label: "Gemini Neon", contextWindow: 512_000 }],
});
export const CLAUDE_DRIVER = makeDriver({
    config: {
        id: "claude-cli",
        name: "Claude Code CLI",
        driver: "claude",
        enabled: true,
        command: "claude",
        model: "claude-opus-4-6",
    },
    models: [{ id: "claude-opus-4-6", label: "Claude Opus 4.6", contextWindow: 200_000 }],
});

export const makeBot = (
    o?: Omit<Partial<C.BotStatusEntry>, "config"> & {
        config?: Partial<C.BotStatusEntry["config"]>;
    },
): C.BotStatusEntry => ({
    status: "running",
    connected: true,
    messagesIn: 4,
    messagesOut: 9,
    ...o,
    config: {
        ...TS,
        id: "bot-1",
        name: "CI Alerts",
        kind: "webhook",
        enabled: true,
        defaultProjectId: "proj-1",
        defaultDriverInstanceId: "drv-native",
        defaultApprovalProfile: "workspace-auto",
        defaultExecutionMode: "devshell-strict",
        outboundUrl: "https://hooks.example.com/ci",
        eventSubscriptions: ["turn.completed", "turn.failed"],
        ...o?.config,
    },
});

export const makeTrigger = (o?: Partial<C.TriggerRecord>): C.TriggerRecord => ({
    ...TS,
    id: "trig-1",
    threadId: "t-bot-1",
    label: "GitHub Release Callback",
    enabled: true,
    once: false,
    match: "any",
    matchers: [{ kind: "callback", callbackId: "gh-release" }],
    deliveryMode: "followUp",
    contextMode: "shared",
    prompt: "Summarize the new release tag.",
    callbackId: "gh-release",
    callbackSecret: "RELEASE_SECRET",
    triggerCount: 2,
    lastTriggeredAt: NOW,
    ...o,
});

export const makeBinding = (o?: Partial<C.SessionChannelBinding>): C.SessionChannelBinding => ({
    ...TS,
    id: "bind-1",
    threadId: "t-bot-1",
    channelId: "ch-tg-1",
    label: "Ops Group",
    targetChatId: "-100999",
    inboundEnabled: true,
    outboundEnabled: true,
    replyMode: "fallback",
    ...o,
});

const APP_PROJ = makeProject({
    name: "app-repo",
    target: { instance: "local", path: "/repo/app" },
});
export const DIFF_FILE: C.DiffFileRecord = {
    path: "src/App.tsx",
    status: "modified",
    additions: 2,
    deletions: 1,
    patch: PATCH_TEXT,
};
export const makeThreadDetail = (o?: Partial<ThreadDetailState>): ThreadDetailState => ({
    ...mapVal<ThreadDetailState>(
        "turns queuedTurns items diff diffComments permissionRules availableCommands pendingQuestions triggers channelBindings planSteps",
        () => [],
    ),
    seq: 1,
    eventLogId: "log-1",
    ...o,
});
export const makeComposerProps = (o?: Partial<ChatComposerProps>): ChatComposerProps => ({
    ...fnMap<ChatComposerProps>(
        "onSelectModel onToggleFavoriteModel onChangeReasoningEffort onChangeApprovalProfile onChangeExecutionMode onOpenProvidersSettings onSend onAbort",
    ),
    draftKey: "t-comp",
    disabled: false,
    isRunning: false,
    canSteer: true,
    drivers: [makeDriver()],
    favoriteModels: [],
    selectedDriverId: "drv-native",
    approvalProfile: "supervised",
    executionMode: "local-hybrid",
    instanceName: "local",
    ...o,
});
export const makeSidebarProps = (o?: Partial<SidebarProps>): SidebarProps => ({
    ...fnMap<SidebarProps>(
        "onSelectThread onOpenLaunchpad onToggleTheme onToggleCollapse onOpenNewThread onOpenNewProject onOpenProjectSettings onOpenSettings onTogglePinThread onArchiveThread onCloseMobile",
    ),
    connectionState: "connected",
    projects: [APP_PROJ],
    threads: [makeThread()],
    activeThreadId: "t-main",
    pinnedThreadIds: new Set(),
    theme: "dark",
    collapsed: false,
    mobileOpen: false,
    ...o,
});
export const makeBotsViewProps = (o?: Partial<BotsViewProps>): BotsViewProps => ({
    ...mapVal<BotsViewProps>("bots drivers botThreads", () => []),
    ...mapVal<BotsViewProps>("onUpsertBot onDeleteBot onSetBotEnabled onTestBot", asyncFn),
    botAdapters: SAMPLE_ADAPTERS,
    projects: [APP_PROJ],
    onSelectThread: vi.fn(),
    ...o,
});
export const makeThreadDetailsProps = (
    o?: Partial<ThreadDetailsCardProps>,
): ThreadDetailsCardProps => ({
    ...fnMap<ThreadDetailsCardProps>("onOpenDiffSheet onOpenSubagentsSheet onCompactContext"),
    ...mapVal<ThreadDetailsCardProps>("allThreads drivers turns diffFiles", () => []),
    open: true,
    activeThread: makeThread(),
    ...o,
});
export const makeWorkspaceSheetProps = (o?: Partial<WorkspaceSheetProps>): WorkspaceSheetProps => ({
    ...fnMap<WorkspaceSheetProps>(
        "onSelectTab onAddLauncherTab onOpenPanelInActiveTab onCloseTab onToggleWide onCloseSheet onSelectThread onOpenNewThread onRefreshDiffAndVcs onRefreshDiff",
    ),
    ...mapVal<WorkspaceSheetProps>("allThreads drivers instances diffFiles diffComments", () => []),
    open: true,
    tabs: [{ id: "tab-launch", kind: "launcher" }],
    activeTabId: "tab-launch",
    wide: false,
    client: {} as unknown as HarnessClient,
    controlConnected: true,
    onSendSideChat: vi.fn(async () => undefined),
    onSafe: vi.fn(async (p) => p) as WorkspaceSheetProps["onSafe"],
    ...o,
});
export const makeChatViewProps = (o?: Partial<ChatViewProps>): ChatViewProps => {
    const thread = makeThread();
    return {
        ...fnMap<ChatViewProps>(
            "onCloseFind onSelectThread onSendMessage onLaunchpadSend onOpenScratchSession onAbortThread onForkThread onConsumePendingScript onRefreshVcs onOpenFile onRunCommand onResync onApplyToken onClearToken onOpenNewProject onOpenProjectSettings onOpenSettings onOpenCommandPalette onToggleSidebarCollapse onToggleDetails onCloseDetails onToggleTerminal onToggleSheet onOpenDiffSheet onOpenSubagentsSheet onToggleMobileSidebar onCopyPath",
        ),
        ...mapVal<ChatViewProps>("favoriteModels skills pendingApprovals diffFiles", () => []),
        ...mapVal<ChatViewProps>("sidebarCollapsed terminalOpen sheetOpen findOpen", () => false),
        connectionState: "connected",
        activeThread: thread,
        activeProject: APP_PROJ,
        projects: [APP_PROJ],
        allThreads: [thread],
        drivers: [makeDriver()],
        instances: [{ name: "local", ready: true, kind: "local" }],
        detailsOpen: true,
        ...o,
    };
};

export function mockClipboard(): ReturnType<typeof vi.fn> {
    const writeText = asyncFn();
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    return writeText;
}

export type HarnessClientOptions = Partial<
    Pick<
        C.ShellSnapshot,
        "threads" | "bots" | "botAdapters" | "triggers" | "channelBindings" | "pendingApprovals"
    > &
        Pick<C.ThreadDetailSnapshot, "items" | "toolSurfaceStats">
> & {
    emptyWorkspace?: boolean;
    useDiffSummaryFallback?: boolean;
    viewportWidth?: number;
    vcsStatus?: C.VcsStatusResponse;
    dirBrowse?: C.DirectoryBrowseResponse;
    driverUsageLimits?: C.DriverUsageLimits;
    globalSettings?: Partial<C.GlobalSettings>;
    activeThreadId?: string | null;
    detailTriggers?: readonly C.TriggerRecord[];
    detailBindings?: readonly C.SessionChannelBinding[];
    onCommandResult?: (c: C.HarnessCommand) => C.JsonValue | undefined;
    autoAck?: boolean;
};

export const sendCmd = (threadId: string, message: string, mode: C.InteractMode) => ({
    type: "thread.send" as const,
    executionMode: "local-hybrid" as const,
    threadId,
    message,
    mode,
});
const activeClients = new Set<HarnessClient>();
afterEach(() => {
    for (const c of activeClients) c.disconnect();
    activeClients.clear();
});
const jsonRes = (payload: unknown, ok = true, status = 200) => ({
    ok,
    status,
    statusText: ok ? "OK" : "Not Found",
    json: async () => payload,
    text: async () => JSON.stringify(payload),
});
const LOG = { eventLogId: "log-1", seq: 10 };
const DIFF_ENTRY = { path: "src/App.tsx", additions: 2, deletions: 1, patch: PATCH_TEXT };
const DEFAULT_APPROVAL: C.ApprovalRecord = {
    ...BASE,
    id: "apr-1",
    threadPath: "/a7k2m9/main",
    source: "bridge",
    toolName: "ds_bash_run",
    summary: "Run pnpm test",
    input: { command: "pnpm test" },
    suggestedRule: { toolName: "ds_bash_run", pattern: "pnpm *", label: "Allow `pnpm *` commands" },
    status: "pending",
};
const DEFAULT_MEMORIES: C.MemoryRecord[] = [
    {
        ...TS,
        id: "mem-1",
        scope: "project",
        projectId: "proj-1",
        key: "repo.formatting",
        title: "Strict Prettier Style",
        content: "Use 4 spaces.",
        tags: ["style"],
        sourceThreadPath: "/a7k2m9/main",
    },
];
const DEFAULT_DIRS: C.DirectoryBrowseResponse = {
    instance: "local",
    path: "/home/dev",
    homePath: "/home/dev",
    parentPath: "/home",
    exists: true,
    entries: [{ name: "sandbox-app", path: "/home/dev/sandbox-app", kind: "directory" }],
};
const STATIC_FETCH: readonly [string, unknown][] = [
    ["/files", { files: ["src/App.tsx", "src/lib/syntax.ts"] }],
    [
        "/file?",
        {
            path: "src/App.tsx",
            content: "export function App() {\n    return <main>DevShell Harness</main>;\n}",
        },
    ],
    ["/exec", { stdout: "All 12 tests passed\n", stderr: "", exitCode: 0 }],
];

export function createMockHarnessClient(o?: HarnessClientOptions) {
    Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: o?.viewportWidth ?? 1440,
    });
    const main = makeThread({
        runState: "waiting_approval",
        pendingApprovalCount: 1,
        target: {
            instance: "local",
            path: "/repo/portable-devshell",
            worktree: { branch: "feat/harness-web", path: "/repo/.worktrees/harness-web" },
        },
    });
    const child = makeThread({
        id: "t-child",
        path: "/a7k2m9/main/codex-review",
        parentThreadId: "t-main",
        parentPath: "/a7k2m9/main",
        origin: "agent",
        runState: "running",
        driverInstanceId: "drv-codex",
        driverKind: "codex",
        model: "o4-mini",
        executionMode: "devshell-strict",
        title: "Codex Diff Review",
    });
    const empty = o?.emptyWorkspace === true;
    const threads = empty ? [] : [...(o?.threads ?? [main, child])];
    const pendingApprovals = empty ? [] : [...(o?.pendingApprovals ?? [DEFAULT_APPROVAL])];
    const shell: C.ShellSnapshot = {
        ...LOG,
        projects: empty ? [] : [makeProject()],
        sessions: threads.map((t) => ({
            ...TS,
            sid: t.sid,
            projectId: t.projectId,
            title: t.title,
        })),
        threads,
        pendingApprovals,
        drivers: [
            makeDriver(o?.driverUsageLimits ? { usageLimits: o.driverUsageLimits } : undefined),
            CODEX_DRIVER,
        ],
        instances: [{ name: "local", ready: true, kind: "local" }],
        channels: [],
        favoriteModels: [],
        skills: [],
        controlConnected: true,
        globalSettings: { ...DEFAULT_GLOBAL_SETTINGS, ...o?.globalSettings },
        bots: o?.bots,
        botAdapters: o?.botAdapters,
        triggers: o?.triggers,
        channelBindings: o?.channelBindings,
    };

    const selectedId =
        o?.activeThreadId === null ? undefined : (o?.activeThreadId ?? threads[0]?.id);
    const active = threads.find((t) => t.id === selectedId) ?? main;
    const defaultItems: C.StepItem[] = [
        msgStep("user_message", "item-1", "Create the calm workspace UI", 1),
        msgStep("thinking", "item-2", "Planning sidebar, transcript, and sheet.", 2),
        toolStep(
            "item-3",
            "ds_file_edit",
            { path: "src/App.tsx" },
            { seq: 3, output: "Updated", durationMs: 42 },
        ),
        {
            ...BASE,
            kind: "agent_event",
            id: "item-4",
            seq: 4,
            targetPath: "/a7k2m9/main/codex-review",
            eventKind: "spawned",
            summary: "Spawned Codex reviewer",
        },
        ...(o?.useDiffSummaryFallback
            ? [
                  {
                      ...BASE,
                      kind: "diff_summary" as const,
                      id: "item-diff-1",
                      seq: 5,
                      files: [DIFF_ENTRY],
                      checkpointRef: "chk-1",
                  },
              ]
            : []),
        msgStep(
            "assistant_message",
            "item-5",
            "Implemented **calm workspace** with `useStableCallback`.\n\n```ts\nconst ready = true;\n```",
            6,
        ),
    ];
    const detail: C.ThreadDetailSnapshot = {
        ...LOG,
        thread: active,
        turns: [
            makeTurn({
                threadId: active.id,
                state: "waiting_approval",
                checkpointRef: "chk-1",
                tokenUsage: { inputTokens: 1200, outputTokens: 450, cachedTokens: 300 },
            }),
        ],
        queuedTurns: [
            makeTurn({
                id: "turn-q1",
                threadId: active.id,
                state: "queued",
                inputText: "Verify responsive layout after tests",
            }),
        ],
        items: o?.items ?? defaultItems,
        children: threads.filter((t) => t.parentThreadId === active.id),
        pendingApprovals: pendingApprovals.filter((a) => a.threadId === active.id),
        diff: o?.useDiffSummaryFallback ? [] : [{ ...DIFF_ENTRY, status: "modified" }],
        diffComments: [
            {
                id: "cmt-1",
                threadId: active.id,
                filePath: "src/App.tsx",
                line: 11,
                body: "Double check landmark",
                resolved: false,
                createdAt: NOW,
            },
        ],
        availableCommands: [],
        toolSurfaceStats: o?.toolSurfaceStats,
        triggers: o?.detailTriggers,
        channelBindings: o?.detailBindings,
    };

    const mockFetch: FetchLike = async (url) => {
        if (url.includes("/api/fs/dirs")) return jsonRes(o?.dirBrowse ?? DEFAULT_DIRS);
        if (url.includes("/vcs"))
            return o?.vcsStatus
                ? jsonRes(o.vcsStatus)
                : jsonRes({ error: "not_found" }, false, 404);
        const hit = STATIC_FETCH.find(([k]) => url.includes(k));
        return jsonRes(hit ? hit[1] : { memories: DEFAULT_MEMORIES });
    };

    const socket = new MockHarnessSocket(o?.onCommandResult, o?.autoAck);
    const client = new HarnessClient({
        baseUrl: "http://127.0.0.1:17920",
        webSocketFactory: () => socket,
        fetch: mockFetch,
    });
    activeClients.add(client);
    client.connect();
    socket.emitOpen();
    socket.emitMessage({
        type: "hello_ok",
        protocolVersion: HARNESS_PROTOCOL_VERSION,
        serverVersion: "0.1.0",
        eventLogId: "log-1",
        latestSeq: 10,
    });
    socket.emitMessage({ type: "shell_snapshot", snapshot: shell });
    if (!empty && selectedId !== undefined) {
        client.selectThread(selectedId);
        socket.emitMessage({ type: "thread_snapshot", snapshot: detail });
    }
    return { client, socket };
}

export const renderHarnessApp = (o?: HarnessClientOptions) => {
    const { client, socket } = createMockHarnessClient(o);
    return { ...render(createElement(App, { client })), client, socket };
};
