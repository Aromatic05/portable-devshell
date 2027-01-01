import { homedir } from "node:os";
import { join, resolve } from "node:path";

import {
    ControlOfflineError,
    DevShellPool,
    type DevShellPoolOptions,
    type DevShellTarget,
} from "@portable-devshell/harness-bridge-devshell";
import {
    compactObject,
    type DriverInstanceConfig,
    type JsonValue,
    type ThreadStatus,
} from "@portable-devshell/harness-contracts";
import { AgyDriver } from "@portable-devshell/harness-driver-agy";
import { ClaudeDriver } from "@portable-devshell/harness-driver-claude";
import { CodexDriver } from "@portable-devshell/harness-driver-codex";
import type { HarnessDriver } from "@portable-devshell/harness-driver-core";
import { NativeDriver } from "@portable-devshell/harness-driver-native";
import { OpenCodeDriver } from "@portable-devshell/harness-driver-opencode";
import { PiDriver } from "@portable-devshell/harness-driver-pi";

import { ChangeBus } from "./base/ChangeBus.js";
import { commitDomainEvents, type DomainEventSpec } from "./base/DomainHelpers.js";
import { Store } from "./base/Store.js";
import {
    AutomationDomain,
    type AutomationDispatchInput,
} from "./domains/automation/AutomationDomain.js";
import { BoardDomain } from "./domains/board/BoardDomain.js";
import {
    ChannelDomain,
    type ChannelInboundDispatchInput,
} from "./domains/channel/ChannelDomain.js";
import { InboxDomain } from "./domains/inbox/InboxDomain.js";
import { MemoryDomain } from "./domains/memory/MemoryDomain.js";
import { ProjectDomain } from "./domains/project/ProjectDomain.js";
import { ProviderDomain, type CreateDriverInput } from "./domains/provider/ProviderDomain.js";
import { ReviewDomain } from "./domains/review/ReviewDomain.js";
import { SessionDomain, type RecoveryReport } from "./domains/session/SessionDomain.js";
import { SettingsPolicyDomain } from "./domains/settings/SettingsPolicyDomain.js";
import { SkillsDomain } from "./domains/skills/SkillsDomain.js";
import { WorkspaceDomain } from "./domains/workspace/WorkspaceDomain.js";
import { collectReferencedAttachmentIds } from "./gateways/client/Attachments.js";
import {
    ClientGateway,
    type ClientGatewayOptions,
    type DrainResult,
} from "./gateways/client/ClientGateway.js";
import { McpGateway } from "./gateways/mcp/McpGateway.js";
import {
    ToolRegistry,
    type ToolCallContext,
    type ToolExecutionResult,
    type ToolSpec,
} from "./gateways/mcp/ToolRegistry.js";

const DEFAULT_ATTACHMENT_GC_INTERVAL_MS = 60 * 60 * 1000;
const STOP_TURN_SETTLE_TIMEOUT_MS = 2_000;

export interface HarnessDaemonOptions {
    readonly host?: string;
    readonly port?: number;
    readonly dataDir?: string;
    readonly dbPath?: string;
    readonly webDistDir?: string;
    readonly token?: string;
    readonly controlUrl?: string;
    readonly controlToken?: string;
    readonly socketPath?: string;
    readonly homeDir?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly drivers?: readonly HarnessDriver[];
    readonly seedDefaultDrivers?: boolean;
    readonly autoProbeOnStart?: boolean;
    readonly attachmentGcIntervalMs?: number;
    readonly attachmentGracePeriodMs?: number;
    readonly poolOptions?: DevShellPoolOptions;
    readonly onError?: (error: unknown, context: string) => void;
}

function buildDefaultDriverSeeds(
    env: Readonly<Record<string, string | undefined>>,
): CreateDriverInput[] {
    const protocol: NonNullable<DriverInstanceConfig["protocol"]> = env.OPENAI_API_KEY?.trim()
        ? "openai-responses"
        : env.ANTHROPIC_API_KEY?.trim()
          ? "anthropic"
          : env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim()
            ? "google-gemini"
            : "openai-responses";
    const apiBaseUrl =
        (
            {
                anthropic: env.ANTHROPIC_BASE_URL,
                "google-gemini": env.GEMINI_BASE_URL,
                "openai-responses": env.OPENAI_BASE_URL,
                "openai-chat": env.OPENAI_BASE_URL,
            }[protocol] ?? ""
        ).trim() || undefined;
    return [
        {
            id: "native-default",
            name: "Native Agent (Default)",
            kind: "native",
            enabled: true,
            protocol,
            ...(apiBaseUrl ? { apiBaseUrl } : {}),
        },
        { id: "codex-cli", name: "Codex CLI", kind: "codex", enabled: true, command: "codex" },
        {
            id: "claude-cli",
            name: "Claude Code CLI",
            kind: "claude",
            enabled: true,
            command: "claude",
        },
        {
            id: "agy-acp",
            name: "Antigravity (agy)",
            kind: "agy",
            enabled: true,
            command: "agy",
            args: ["acp"],
            accountTag: "AG",
        },
        {
            id: "opencode-cli",
            name: "OpenCode CLI",
            kind: "opencode",
            enabled: true,
            command: "opencode",
            args: ["acp"],
            accountTag: "OC",
        },
        {
            id: "pi-cli",
            name: "Pi CLI",
            kind: "pi",
            enabled: true,
            command: "pi",
            accountTag: "PI",
        },
    ];
}

type PropType = "s" | "i" | "b" | "o" | "sa";
const PROP_SCHEMAS: Record<PropType, Record<string, unknown>> = {
    s: { type: "string" },
    i: { type: "integer" },
    b: { type: "boolean" },
    o: { type: "object" },
    sa: { type: "array", items: { type: "string" } },
};

function dsTool(
    name: string,
    description: string,
    readOnly: boolean,
    fields: Record<string, PropType>,
    required: readonly string[],
    execute: ToolSpec["execute"],
): ToolSpec {
    const properties: Record<string, unknown> = {};
    for (const [k, t] of Object.entries(fields)) properties[k] = PROP_SCHEMAS[t];
    return {
        name,
        description,
        readOnly,
        inputSchema: {
            type: "object",
            additionalProperties: false,
            ...(required.length > 0 ? { required: [...required] } : {}),
            properties,
        },
        execute,
    };
}

function registerDevShellTools(
    registry: ToolRegistry,
    pool: DevShellPool,
    projects: ProjectDomain,
): () => void {
    const run =
        (name: string) =>
        async (input: JsonValue, ctx: ToolCallContext): Promise<ToolExecutionResult> => {
            try {
                const project = projects.get(ctx.scope.projectId);
                const target = compactObject({
                    instance: project?.instance ?? "local",
                    workspace: ctx.scope.workspacePath ?? project?.path ?? process.cwd(),
                    attachedEnvironments: project?.attachedEnvironments,
                    remoteManagement: true,
                    codeMode: true,
                }) as DevShellTarget;
                const res = await pool.callProjectedTool(target, name, input, ctx.signal);
                return compactObject({
                    output: res.text,
                    structured: res.structured,
                    isError: res.isError ? true : undefined,
                }) as ToolExecutionResult;
            } catch (error) {
                const code =
                    error instanceof ControlOfflineError ? "control.offline" : "devshell.error";
                return {
                    output: JSON.stringify({
                        error: code,
                        message: error instanceof Error ? error.message : String(error),
                    }),
                    isError: true,
                };
            }
        };

    const defs: readonly [string, string, boolean, Record<string, PropType>, readonly string[]][] =
        [
            ["ds_instance_list", "List available DevShell instances and readiness.", true, {}, []],
            [
                "ds_bash_run",
                "Execute a shell command in workspace or target instance.",
                false,
                { command: "s", cwd: "s", instance: "s", waitMs: "i", env: "o" },
                ["command"],
            ],
            [
                "ds_task_inspect",
                "Inspect output and status of a background DevShell task.",
                true,
                { taskId: "s", instance: "s", cursor: "i" },
                ["taskId"],
            ],
            [
                "ds_task_input",
                "Send stdin input to a running background DevShell task.",
                false,
                { taskId: "s", input: "s", instance: "s" },
                ["taskId", "input"],
            ],
            [
                "ds_task_manage",
                "List, cancel, or signal background DevShell tasks.",
                false,
                { action: "s", taskId: "s", instance: "s" },
                ["action"],
            ],
            [
                "ds_file_read",
                "Read file contents from workspace or target instance.",
                true,
                { path: "s", instance: "s", startLine: "i", endLine: "i" },
                ["path"],
            ],
            [
                "ds_file_edit",
                "Apply edits to a file in workspace or target instance.",
                false,
                { path: "s", oldText: "s", newText: "s", instance: "s" },
                ["path"],
            ],
            [
                "ds_file_glob",
                "Find workspace files matching glob patterns.",
                true,
                { patterns: "sa", instance: "s", maxDepth: "i", hidden: "b" },
                ["patterns"],
            ],
            [
                "ds_file_grep",
                "Search workspace file contents for a pattern.",
                true,
                { pattern: "s", instance: "s", path: "s", caseSensitive: "b" },
                ["pattern"],
            ],
            [
                "ds_code_eval",
                "Run JS in a QuickJS sandbox with global `devshell` for chaining multiple workspace, bash, and MCP tool calls. Pass `describe` instead of `source` for `.d.ts` docs.",
                false,
                { source: "s", describe: "s", filter: "s", timeoutMs: "i" },
                [],
            ],
        ];

    return registry.register({
        domain: "workspace",
        capabilityHint:
            "Use `ds_*` tools to inspect DevShell instances, run commands, manage tasks, and read/edit/search workspace files.",
        tools: defs.map(([n, d, ro, f, req]) => dsTool(n, d, ro, f, req, run(n))),
    });
}

function extractSessionId(payload: JsonValue): string | undefined {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
    const p = payload as Record<string, unknown>;
    return typeof p.sessionId === "string"
        ? p.sessionId
        : typeof (p.session as { id?: unknown } | undefined)?.id === "string"
          ? String((p.session as { id: string }).id)
          : undefined;
}

/** Full Harness Daemon composition root enforcing the strict §2 shutdown order. */
export class HarnessDaemon {
    readonly dataDir: string;
    readonly store: Store;
    readonly bus: ChangeBus;
    readonly pool: DevShellPool;
    readonly toolRegistry: ToolRegistry;
    readonly mcpGateway: McpGateway;

    readonly projects: ProjectDomain;
    readonly providers: ProviderDomain;
    readonly workspace: WorkspaceDomain;
    readonly memory: MemoryDomain;
    readonly board: BoardDomain;
    readonly review: ReviewDomain;
    readonly inbox: InboxDomain;
    readonly skills: SkillsDomain;
    readonly settings: SettingsPolicyDomain;
    readonly sessions: SessionDomain;
    readonly automation: AutomationDomain;
    readonly channels: ChannelDomain;
    readonly gateway: ClientGateway;

    private readonly unregisterTools: (() => void)[] = [];
    private readonly unsubDaemonBus: (() => void)[] = [];
    private readonly startupProbeCtrl = new AbortController();
    private readonly autoProbeOnStart: boolean;
    private readonly attachmentGcIntervalMs: number;
    private gcTimer?: NodeJS.Timeout;
    private started = false;
    private stopPromise?: Promise<void>;

    constructor(options: HarnessDaemonOptions = {}) {
        const env = options.env ?? process.env;
        const home = options.homeDir ?? homedir();
        this.dataDir = resolve(options.dataDir ?? join(home, ".devshell-harness"));
        this.attachmentGcIntervalMs =
            options.attachmentGcIntervalMs ?? DEFAULT_ATTACHMENT_GC_INTERVAL_MS;

        this.store = new Store({ dbPath: options.dbPath ?? join(this.dataDir, "harness.db") });
        this.bus = new ChangeBus({ initialRevision: this.store.getRevision() });
        this.pool = new DevShellPool(
            compactObject({
                environment: env,
                controlUrl: options.controlUrl,
                controlToken: options.controlToken,
                socketPath: options.socketPath,
                ...options.poolOptions,
            }) as DevShellPoolOptions,
        );
        const base = { store: this.store, bus: this.bus };
        this.settings = new SettingsPolicyDomain(base);
        this.toolRegistry = new ToolRegistry({
            resolveSettings: () => this.settings.getSettings(),
        });
        this.mcpGateway = new McpGateway({
            registry: this.toolRegistry,
            artifactDir: join(this.dataDir, "tool-artifacts"),
        });

        this.providers = new ProviderDomain({
            ...base,
            env,
            homeDir: home,
            profilesRootDir: join(this.dataDir, "profiles"),
            openTerminalTransport: (inst, signal) => this.pool.openTerminalTransport(inst, signal),
            drivers: options.drivers ?? [
                new AgyDriver(),
                new ClaudeDriver(),
                new CodexDriver(),
                new NativeDriver({ env }),
                new OpenCodeDriver(),
                new PiDriver(),
            ],
            resolveTextGenDefaults: () => {
                const s = this.settings.getSettings();
                return compactObject({
                    driverInstanceId: s.textGenDriverInstanceId,
                    model: s.textGenModel,
                });
            },
        });
        this.projects = new ProjectDomain({
            ...base,
            scratchRootDir: join(this.dataDir, "scratch"),
            isLocalInstance: (inst) => this.pool.isLocalInstance(inst),
            resolveRemoteHome: async (inst, signal) => {
                const list = await this.pool.listInstances(signal).catch(() => []);
                return list.find((entry) => entry.name === inst)?.homeDirectory;
            },
            ensureRemoteDir: async (inst, dirPath, cwd, signal) => {
                const res = await this.pool.execCommand(
                    { instance: inst, workspace: cwd, forceRemote: true },
                    ["mkdir", "-p", dirPath],
                    { cwd, ...(signal ? { signal } : {}) },
                );
                if (res.exitCode !== 0) {
                    const msg =
                        res.stderr.trim() ||
                        res.stdout.trim() ||
                        `mkdir exited with ${res.exitCode}`;
                    throw new Error(
                        `Failed to create remote scratch directory "${dirPath}" on "${inst}": ${msg}`,
                    );
                }
            },
        });
        this.workspace = new WorkspaceDomain({
            ...base,
            pool: this.pool,
            scratchRootDir: join(this.dataDir, "scratch"),
        });
        this.memory = new MemoryDomain(base);
        this.inbox = new InboxDomain(base);
        this.skills = new SkillsDomain({ homeDir: home });

        this.sessions = new SessionDomain({
            ...base,
            providers: this.providers,
            mcpGateway: this.mcpGateway,
            workspace: this.workspace,
            contributors: [
                {
                    name: "memory",
                    contribute: ({ project, session, thread }) => {
                        const text = this.memory.buildMemoryContext(
                            project.id,
                            session.id,
                            thread.id,
                        );
                        return text
                            ? { systemInstruction: `## Persistent Memories\n${text}` }
                            : undefined;
                    },
                },
                {
                    name: "skills",
                    contribute: async ({ project, prompt }) => {
                        if (!prompt.trim()) return undefined;
                        const r = await this.skills.resolveTurnSkills(prompt, project.path);
                        return r.instructions || r.allowedTools
                            ? compactObject({
                                  systemInstruction: r.instructions || undefined,
                                  skillAllowedTools: r.allowedTools,
                              })
                            : undefined;
                    },
                },
            ],
            resolveContextPolicy: () => this.settings.getSettings(),
            resolvePermissionRules: (scope) =>
                this.settings.getEffectiveRules(scope.projectId, scope.sessionId, scope.threadId),
        });
        this.providers.setCredentialsChangedHandler((driverInstanceId) =>
            this.sessions.invalidateDriverHandles(driverInstanceId).then(() => {}),
        );

        this.review = new ReviewDomain({
            ...base,
            onPrMerged: async (sid) =>
                void (await this.sessions.settleSession(sid).catch(() => {})),
        });
        this.sessions.addContributor({
            name: "review",
            contribute: ({ session }) => {
                const summary = this.review.getUnresolvedCommentsSummary(session.id);
                return summary
                    ? { handoffNote: `Unresolved diff comments:\n${summary}` }
                    : undefined;
            },
        });

        this.board = new BoardDomain({
            ...base,
            resolveAuthorPath: (tid) => {
                try {
                    return this.sessions.resolveThreadPath(tid);
                } catch {
                    return undefined;
                }
            },
        });

        const dispatchAutomationTrigger = async (input: AutomationDispatchInput): Promise<void> => {
            const targetThreadId =
                input.threadId ?? this.sessions.getSession(input.sessionId)?.activeThreadId;
            if (!targetThreadId) return;
            if (input.isolated) {
                await this.sessions.spawnSubagent(targetThreadId, {
                    name: input.triggerName,
                    role: "automation",
                    prompt: input.prompt,
                    wakeParent: false,
                });
            } else {
                await this.sessions.sendMessage(targetThreadId, {
                    prompt: input.prompt,
                    mode: "followUp",
                });
            }
        };
        const errOpt = options.onError ? { onError: options.onError } : {};
        this.automation = new AutomationDomain({
            ...base,
            dispatchPrompt: dispatchAutomationTrigger,
            ...errOpt,
        });

        this.channels = new ChannelDomain({
            ...base,
            dispatchInbound: async (input: ChannelInboundDispatchInput) => {
                const tid = this.sessions.getSession(input.sessionId)?.activeThreadId;
                if (!tid) return;
                await this.sessions.sendMessage(tid, {
                    prompt: input.senderName ? `[${input.senderName}] ${input.text}` : input.text,
                    mode: "followUp",
                });
            },
            resolveOrCreateSession: async ({ bot, senderName }) => {
                const project = await this.projects.openScratch();
                return this.sessions.createSession({
                    projectId: project.id,
                    title: senderName ? `${bot.name} (${senderName})` : bot.name,
                    approvalProfile: "auto",
                }).session.id;
            },
            ...errOpt,
        });
        this.sessions.addContributor({
            name: "channel_persona",
            contribute: ({ session }) => {
                const prompt = this.channels.getPersona(session.id)?.systemPrompt?.trim();
                return prompt ? { systemInstruction: prompt } : undefined;
            },
        });

        this.unregisterTools.push(
            this.toolRegistry.register(this.memory.getToolRegistration()),
            this.toolRegistry.register(this.board.getToolRegistration()),
            this.toolRegistry.register(this.automation.getToolRegistration()),
            this.toolRegistry.register(this.channels.getToolRegistration()),
            registerDevShellTools(this.toolRegistry, this.pool, this.projects),
        );

        this.unsubDaemonBus.push(
            this.bus.subscribeTopic("session", (event) => {
                if (event.kind !== "session.settled" && event.kind !== "session.deleted") return;
                const sid = extractSessionId(event.payload);
                if (sid) {
                    void this.workspace
                        .cleanupSessionWorktrees(sid, { force: true })
                        .catch(() => {});
                }
            }),
            this.bus.subscribeTopic("settings", (event) => {
                if (event.kind === "settings.updated") {
                    this.toolRegistry.notifyToolsChanged();
                }
            }),
        );

        this.autoProbeOnStart = options.autoProbeOnStart ?? true;
        if (options.seedDefaultDrivers !== false && this.providers.listDrivers().length === 0) {
            for (const seed of buildDefaultDriverSeeds(env)) this.providers.createDriver(seed);
        }

        this.gateway = new ClientGateway(
            compactObject({
                host: options.host,
                port: options.port,
                token: options.token,
                webDistDir: options.webDistDir,
                attachmentsDir: join(this.dataDir, "attachments"),
                attachmentGracePeriodMs: options.attachmentGracePeriodMs,
                mcpGateway: this.mcpGateway,
                domains: {
                    store: this.store,
                    bus: this.bus,
                    projects: this.projects,
                    sessions: this.sessions,
                    providers: this.providers,
                    workspace: this.workspace,
                    memory: this.memory,
                    board: this.board,
                    review: this.review,
                    inbox: this.inbox,
                    skills: this.skills,
                    settings: this.settings,
                    automation: this.automation,
                    channels: this.channels,
                    dispatchAutomationTrigger,
                },
                onDrain: (timeoutMs: number) => this.drain(timeoutMs),
            }) as ClientGatewayOptions,
        );
    }

    async start(): Promise<{
        readonly host: string;
        readonly port: number;
        readonly url: string;
        readonly recovery: RecoveryReport;
    }> {
        if (this.stopPromise) throw new Error("HarnessDaemon has already been stopped");
        if (this.started) {
            const url = this.gateway.getBaseUrl();
            return {
                host: new URL(url).hostname,
                port: this.gateway.getPort() ?? 0,
                url,
                recovery: {
                    abortedTurns: 0,
                    recoveredThreads: 0,
                    cancelledInteractions: 0,
                    scheduledAutoResumes: 0,
                },
            };
        }
        this.started = true;
        const recovery = this.sessions.recoverOnStartup();
        this.inbox.rebuildSnoozeTimers();
        this.automation.start();
        this.channels.start();

        const bound = await this.gateway.start();
        this.mcpGateway.setBridgeBaseUrl(`http://127.0.0.1:${bound.port}/mcp/bridge`);
        if (this.autoProbeOnStart && this.providers.listDrivers().length > 0) {
            const sig = this.startupProbeCtrl.signal;
            void this.providers
                .probe(undefined, sig)
                .then((results) =>
                    Promise.all(
                        results
                            .filter((r) => r.available)
                            .map((r) => {
                                const inst = this.providers.getDriverInstance(r.driverInstanceId);
                                if (!inst) return undefined;
                                const jobs: Promise<unknown>[] = [];
                                if (inst.models.length === 0) {
                                    jobs.push(
                                        this.providers
                                            .refreshModels(r.driverInstanceId, sig)
                                            .catch(() => {}),
                                    );
                                }
                                if (inst.kind !== "native") {
                                    jobs.push(
                                        this.providers
                                            .refreshQuota(r.driverInstanceId, { signal: sig })
                                            .catch(() => {}),
                                    );
                                }
                                return jobs.length > 0 ? Promise.all(jobs) : undefined;
                            }),
                    ),
                )
                .catch(() => {});
        }
        if (this.attachmentGcIntervalMs > 0) {
            this.gcTimer = setInterval(
                () => void this.runAttachmentGc().catch(() => {}),
                this.attachmentGcIntervalMs,
            );
            this.gcTimer.unref();
        }
        return { host: bound.host, port: bound.port, url: this.gateway.getBaseUrl(), recovery };
    }

    async runAttachmentGc(): Promise<{ readonly removed: number; readonly kept: number }> {
        return this.gateway.attachments.gcOrphans(collectReferencedAttachmentIds(this.store));
    }

    async drain(timeoutMs = 30_000): Promise<DrainResult> {
        const startedAt = Date.now();
        this.gateway.setDraining(true);

        for (const tid of this.sessions.liveRegistry.listLiveThreadIds()) {
            this.sessions.liveRegistry.get(tid)?.cancelAllPendingInteractions();
        }
        const now = new Date().toISOString();
        commitDomainEvents(this.store, this.bus, () => {
            const pending = this.store
                .stmt("SELECT id, thread_id FROM interactions WHERE status = 'pending'")
                .all() as { id: string; thread_id: string }[];
            if (pending.length === 0) return { result: 0, events: [] };
            this.store
                .stmt(
                    "UPDATE interactions SET status = 'cancelled', updated_at = ? WHERE status = 'pending'",
                )
                .run(now);
            const events: DomainEventSpec[] = pending.map((r) => ({
                topic: "session",
                kind: "interaction.cancelled",
                payload: { interactionId: r.id, threadId: r.thread_id },
            }));
            for (const threadId of new Set(pending.map((r) => r.thread_id))) {
                const thread = this.sessions.getThread(threadId);
                if (!thread || thread.status !== "waiting") continue;
                const nextStatus: ThreadStatus = this.sessions.liveRegistry.get(threadId)
                    ?.activeTurnId
                    ? "running"
                    : "idle";
                this.store
                    .stmt("UPDATE threads SET status = ?, updated_at = ? WHERE id = ?")
                    .run(nextStatus, now, threadId);
                const fresh = this.sessions.getThread(threadId);
                if (fresh) {
                    events.push({
                        topic: "session",
                        kind: "thread.updated",
                        payload: { thread: fresh },
                    });
                }
            }
            return { result: pending.length, events };
        });

        const deadline = startedAt + Math.max(0, timeoutMs);
        if (this.sessions.liveRegistry.getActiveTurnCount() > 0 && Date.now() < deadline) {
            await new Promise<void>((resolveWait) => {
                let done = false;
                const finish = () => {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    clearInterval(poll);
                    unsub();
                    resolveWait();
                };
                const check = () => {
                    if (this.sessions.liveRegistry.getActiveTurnCount() === 0) finish();
                };
                const unsub = this.bus.subscribeTopic("session", check);
                const poll = setInterval(check, 100);
                poll.unref();
                const timer = setTimeout(finish, Math.max(1, deadline - Date.now()));
                timer.unref();
                check();
            });
        }
        const activeTurnCount = this.sessions.liveRegistry.getActiveTurnCount();
        return {
            ok: true,
            draining: true,
            drained: activeTurnCount === 0,
            activeTurnCount,
            elapsedMs: Date.now() - startedAt,
        };
    }

    /**
     * STRICT SHUTDOWN ORDER (§2):
     * ClientGateway -> LiveRegistry (`sessions.close`) + bounded in-flight turn settlement ->
     * peer domains/providers -> DevShellPool -> Store. Concurrent calls share `stopPromise`.
     */
    stop(): Promise<void> {
        this.stopPromise ??= this.#stopInternal();
        return this.stopPromise;
    }

    async #stopInternal(): Promise<void> {
        this.startupProbeCtrl.abort();
        if (this.gcTimer) {
            clearInterval(this.gcTimer);
            this.gcTimer = undefined;
        }
        for (const unsub of this.unsubDaemonBus.splice(0)) unsub();

        await this.gateway.close();

        const activeTurnIds = this.sessions.liveRegistry
            .listLiveThreadIds()
            .map((tid) => this.sessions.liveRegistry.get(tid)?.activeTurnId)
            .filter((id): id is string => Boolean(id));
        await this.sessions.close();
        if (activeTurnIds.length > 0) {
            let timer: NodeJS.Timeout | undefined;
            try {
                await Promise.race([
                    Promise.allSettled(activeTurnIds.map((id) => this.sessions.waitForTurn(id))),
                    new Promise<void>((res) => {
                        timer = setTimeout(res, STOP_TURN_SETTLE_TIMEOUT_MS);
                        timer.unref();
                    }),
                ]);
            } finally {
                if (timer) clearTimeout(timer);
            }
        }

        this.automation.close();
        await this.channels.close();
        this.inbox.close();
        this.providers.dispose();
        this.workspace.dispose();
        for (const unregister of this.unregisterTools.splice(0)) unregister();
        this.mcpGateway.dispose();
        await this.pool.close();
        this.store.close();
    }
}
