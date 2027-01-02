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
} from "@portable-devshell/harness-contracts";
import { AgyDriver } from "@portable-devshell/harness-driver-agy";
import { ClaudeDriver } from "@portable-devshell/harness-driver-claude";
import { CodexDriver } from "@portable-devshell/harness-driver-codex";
import type { HarnessDriver } from "@portable-devshell/harness-driver-core";
import { NativeDriver } from "@portable-devshell/harness-driver-native";
import { OpenCodeDriver } from "@portable-devshell/harness-driver-opencode";
import { PiDriver } from "@portable-devshell/harness-driver-pi";

import { ChangeBus } from "./base/ChangeBus.js";
import { PendingEffects } from "./base/PendingEffects.js";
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
import type { BackgroundPrewarmOptions } from "./domains/session/BackgroundPrewarm.js";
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
    readonly scopedTokens?: ClientGatewayOptions["scopedTokens"];
    readonly wsTicketTtlMs?: number;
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
    readonly prewarmOptions?: BackgroundPrewarmOptions;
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

const READ_ONLY_DEVSHELL_TOOLS = new Set([
    "ds_instance_list",
    "ds_file_read",
    "ds_file_glob",
    "ds_file_grep",
    "ds_task_inspect",
]);

const DEVSHELL_CAPABILITY_HINT =
    "Use `ds_*` tools to inspect DevShell instances, run commands, manage tasks, and read/edit/search workspace files.";

interface DevShellToolProjector {
    sync(target?: DevShellTarget, signal?: AbortSignal): Promise<void>;
    dispose(): void;
}

function createDevShellToolProjector(
    registry: ToolRegistry,
    pool: DevShellPool,
    projects: ProjectDomain,
): DevShellToolProjector {
    let syncedFromControl = false;
    let lastSignature = "";
    let syncInFlight: Promise<void> | undefined;
    let unregister: (() => void) | undefined;

    const buildTarget = (ctx: ToolCallContext): DevShellTarget => {
        const project = projects.get(ctx.scope.projectId);
        return compactObject({
            instance: project?.instance ?? "local",
            workspace: ctx.scope.workspacePath ?? project?.path ?? process.cwd(),
            attachedEnvironments: project?.attachedEnvironments,
            remoteManagement: true,
            codeMode: true,
        }) as DevShellTarget;
    };

    const runProjected =
        (name: string) =>
        async (input: JsonValue, ctx: ToolCallContext): Promise<ToolExecutionResult> => {
            try {
                const target = buildTarget(ctx);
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

    const registerOfflineLocalFallback = (): void => {
        // Minimal local-only fallback when DevShell Control is offline; never overrides live schemas.
        if (syncedFromControl && pool.isConnected()) return;
        unregister = registry.register({
            domain: "workspace",
            capabilityHint: DEVSHELL_CAPABILITY_HINT,
            tools: [
                {
                    name: "ds_instance_list",
                    description: "List available DevShell instances and readiness.",
                    readOnly: true,
                    inputSchema: { type: "object", additionalProperties: false, properties: {} },
                    execute: async (input, ctx) => {
                        const res = await runProjected("ds_instance_list")(input, ctx);
                        if (!res.isError) return res;
                        return {
                            output: "- local | ready | provider=local | primary",
                            structured: {
                                instances: [
                                    {
                                        name: "local",
                                        ready: true,
                                        enabled: true,
                                        provider: "local",
                                    },
                                ],
                            },
                        };
                    },
                },
                {
                    name: "ds_bash_run",
                    description: "Run a non-login shell command in the local workspace.",
                    readOnly: false,
                    inputSchema: {
                        type: "object",
                        additionalProperties: false,
                        required: ["command"],
                        properties: {
                            command: { type: "string" },
                            cwd: { type: "string" },
                            env: { type: "object" },
                            waitMs: { type: "integer" },
                        },
                    },
                    execute: async (input, ctx) => {
                        const target = buildTarget(ctx);
                        if (pool.isConnected() || !pool.isLocalInstance(target.instance)) {
                            return runProjected("ds_bash_run")(input, ctx);
                        }
                        const obj =
                            typeof input === "object" && input !== null && !Array.isArray(input)
                                ? (input as Record<string, unknown>)
                                : {};
                        const command = typeof obj.command === "string" ? obj.command : "";
                        if (!command.trim()) {
                            return {
                                output: JSON.stringify({
                                    error: "invalid_params",
                                    message: "command is required",
                                }),
                                isError: true,
                            };
                        }
                        const cwd =
                            typeof obj.cwd === "string" && obj.cwd.trim()
                                ? obj.cwd.trim()
                                : target.workspace;
                        const timeoutMs =
                            typeof obj.waitMs === "number" && obj.waitMs > 0
                                ? obj.waitMs
                                : undefined;
                        let envOverride: Record<string, string> | undefined;
                        if (obj.env && typeof obj.env === "object" && !Array.isArray(obj.env)) {
                            envOverride = {};
                            for (const [k, v] of Object.entries(
                                obj.env as Record<string, unknown>,
                            )) {
                                if (typeof v === "string") envOverride[k] = v;
                            }
                        }
                        const res = await pool.execCommand(
                            { instance: "local", workspace: target.workspace },
                            command,
                            {
                                cwd,
                                ...(envOverride ? { env: envOverride } : {}),
                                ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                                signal: ctx.signal,
                            },
                        );
                        const output = [res.stdout, res.stderr].filter(Boolean).join("\n");
                        return {
                            output: output || `(exit ${res.exitCode ?? 0})`,
                            structured: {
                                stdout: res.stdout,
                                stderr: res.stderr,
                                exitCode: res.exitCode,
                                durationMs: res.durationMs,
                            },
                            ...(res.exitCode !== 0 ? { isError: true } : {}),
                        };
                    },
                },
            ],
        });
    };

    registerOfflineLocalFallback();

    const sync = async (target?: DevShellTarget, signal?: AbortSignal): Promise<void> => {
        if (syncedFromControl && pool.isConnected()) return;
        if (syncInFlight) return syncInFlight;
        const effectiveTarget: DevShellTarget = target ?? {
            instance: "local",
            workspace: process.cwd(),
            remoteManagement: true,
            codeMode: true,
        };
        const run = (async () => {
            try {
                const defs = await pool.listProjectedTools(effectiveTarget, signal);
                if (defs.length === 0) return;
                const specs: ToolSpec[] = defs.map((def) => ({
                    name: def.name,
                    description: def.description,
                    readOnly: READ_ONLY_DEVSHELL_TOOLS.has(def.name),
                    inputSchema:
                        typeof def.inputSchema === "object" &&
                        def.inputSchema !== null &&
                        !Array.isArray(def.inputSchema)
                            ? (def.inputSchema as Record<string, unknown>)
                            : { type: "object", properties: {} },
                    execute: runProjected(def.name),
                }));
                const sig = JSON.stringify(specs.map((s) => [s.name, s.inputSchema]));
                if (sig !== lastSignature) {
                    unregister = registry.register({
                        domain: "workspace",
                        capabilityHint: DEVSHELL_CAPABILITY_HINT,
                        tools: specs,
                    });
                    lastSignature = sig;
                }
                syncedFromControl = true;
            } catch {
                if (syncedFromControl || !unregister) {
                    syncedFromControl = false;
                    lastSignature = "";
                    registerOfflineLocalFallback();
                }
            }
        })().finally(() => {
            if (syncInFlight === run) syncInFlight = undefined;
        });
        syncInFlight = run;
        return run;
    };

    return {
        sync,
        dispose: () => {
            unregister?.();
            unregister = undefined;
        },
    };
}

/** Full Harness Daemon composition root enforcing the strict §2 shutdown order. */
export class HarnessDaemon {
    readonly dataDir: string;
    readonly store: Store;
    readonly bus: ChangeBus;
    readonly pendingEffects: PendingEffects;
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
    private readonly devShellTools: DevShellToolProjector;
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
        this.bus = new ChangeBus({
            initialRevision: this.store.getRevision(),
            eventLogId: this.store.getEventLogId(),
        });
        this.pendingEffects = new PendingEffects(this.store, {
            ...(options.onError
                ? {
                      onError: (err, eff) =>
                          options.onError?.(err, `pending_effects:${eff.kind}:${eff.id}`),
                  }
                : {}),
        });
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
            pendingEffects: this.pendingEffects,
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
                    contribute: async ({ project, thread, prompt }) => {
                        if (!prompt.trim()) return undefined;
                        const r = await this.skills.resolveTurnSkills(prompt, project.path, {
                            workspaceOverridePath: thread.workspaceOverride?.path,
                            existingBoundary: thread.boundary,
                        });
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
            ...(options.prewarmOptions ? { prewarmOptions: options.prewarmOptions } : {}),
        });
        this.providers.setCredentialsChangedHandler((driverInstanceId) =>
            this.sessions.invalidateDriverHandles(driverInstanceId).then(() => {}),
        );

        const strOf = (p: Record<string, unknown>, k: string) =>
            typeof p[k] === "string" ? p[k] : "";
        this.pendingEffects.registerHandler("worktree.remove", async (p, signal) => {
            const worktreeId = strOf(p, "worktreeId");
            if (!worktreeId) return;
            const callerSessionId = strOf(p, "callerSessionId");
            await this.workspace.removeWorktree(worktreeId, {
                force: p.force !== false,
                deleteBranch: p.deleteBranch !== false,
                skipIfProtected: p.skipIfProtected !== false,
                ...(callerSessionId ? { callerSessionId } : {}),
                signal,
            });
        });
        this.pendingEffects.registerHandler("checkpoint.prune", async (p, signal) => {
            const [instance, path, scope] = [
                strOf(p, "instance"),
                strOf(p, "path"),
                strOf(p, "scope"),
            ];
            if (!instance || !path || !scope) return;
            const keepLast =
                typeof p.keepLast === "number" && Number.isFinite(p.keepLast) ? p.keepLast : 30;
            await this.workspace.pruneCheckpoints({ instance, path }, { scope, keepLast, signal });
        });
        this.pendingEffects.registerHandler("session.title", async (p, signal) => {
            const [sessionId, threadId] = [strOf(p, "sessionId"), strOf(p, "threadId")];
            if (!sessionId || !threadId) return;
            await this.sessions.runAutoTitle(
                sessionId,
                threadId,
                strOf(p, "prompt"),
                strOf(p, "assistantText"),
                signal,
            );
        });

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
                    ? {
                          systemInstruction: `## Unresolved Code Review Comments\n${summary}`,
                          handoffNote: `Unresolved diff comments:\n${summary}`,
                      }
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
                    mode: input.deliveryMode ?? "followUp",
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
                    approvalProfile: "ask",
                }).session.id;
            },
            ...errOpt,
        });
        this.sessions.addContributor({
            name: "channel_persona",
            contribute: ({ session }) => {
                const prompt = this.channels.getActivePersona(session.id)?.systemPrompt?.trim();
                return prompt ? { systemInstruction: prompt } : undefined;
            },
        });

        this.devShellTools = createDevShellToolProjector(
            this.toolRegistry,
            this.pool,
            this.projects,
        );
        this.mcpGateway.setRefreshToolsHandler((scope, signal) => {
            const project = this.projects.get(scope.projectId);
            const target = compactObject({
                instance: project?.instance ?? "local",
                workspace: scope.workspacePath ?? project?.path ?? process.cwd(),
                attachedEnvironments: project?.attachedEnvironments,
                remoteManagement: true,
                codeMode: true,
            }) as DevShellTarget;
            return this.devShellTools.sync(target, signal);
        });

        this.unregisterTools.push(
            this.toolRegistry.register(this.memory.getToolRegistration()),
            this.toolRegistry.register(this.board.getToolRegistration()),
            this.toolRegistry.register(this.automation.getToolRegistration()),
            this.toolRegistry.register(this.channels.getToolRegistration()),
            () => this.devShellTools.dispose(),
        );

        this.unsubDaemonBus.push(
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
                scopedTokens: options.scopedTokens,
                wsTicketTtlMs: options.wsTicketTtlMs,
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

        let bound: { readonly host: string; readonly port: number };
        try {
            bound = await this.gateway.start();
        } catch (err) {
            this.started = false;
            throw err;
        }
        this.mcpGateway.setBridgeBaseUrl(`http://127.0.0.1:${bound.port}/mcp/bridge`);
        this.inbox.start();
        this.automation.start();
        this.channels.start();
        this.pendingEffects.start();

        const sig = this.startupProbeCtrl.signal;
        void this.devShellTools.sync(undefined, sig).catch(() => {});
        if (this.autoProbeOnStart && this.providers.listDrivers().length > 0) {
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
        this.sessions.cancelAllPendingInteractions();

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
     * STRICT SHUTDOWN ORDER:
     * 1. Stop accepting new requests (ClientGateway draining + close)
     * 2. Cancel pending interactions & drain/abort active turns while Store is still open
     * 3. Stop auxiliary domains/timers (automation, channels, inbox, GC/probes)
     * 4. Close handles, providers, workspace, MCP gateway, DevShellPool, and SQLite Store.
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

        // 1. Stop accepting new requests
        this.gateway.setDraining(true);
        await this.gateway.close();

        // 2. Abort & drain active turns cleanly before closing auxiliary domains or SQLite
        this.sessions.cancelAllPendingInteractions();
        const activeEntries = this.sessions.liveRegistry
            .listLiveThreadIds()
            .map((tid) => ({
                threadId: tid,
                turnId: this.sessions.liveRegistry.get(tid)?.activeTurnId,
            }))
            .filter((entry): entry is { threadId: string; turnId: string } =>
                Boolean(entry.turnId),
            );
        if (activeEntries.length > 0) {
            let timer: NodeJS.Timeout | undefined;
            try {
                await Promise.race([
                    Promise.allSettled(
                        activeEntries.map((e) => this.sessions.abortThread(e.threadId)),
                    ),
                    new Promise<void>((res) => {
                        timer = setTimeout(res, STOP_TURN_SETTLE_TIMEOUT_MS);
                        timer.unref();
                    }),
                ]);
            } finally {
                if (timer) clearTimeout(timer);
            }
        }

        // 3. Stop auxiliary domains, timers, and bus subscriptions
        await this.pendingEffects.stop();
        this.automation.close();
        await this.channels.close();
        this.inbox.stop();
        for (const unsub of this.unsubDaemonBus.splice(0)) unsub();

        // 4. Close live handles, providers, workspace, MCP gateway, pool, and store
        await this.sessions.close();
        this.providers.dispose();
        this.workspace.dispose();
        for (const unregister of this.unregisterTools.splice(0)) unregister();
        this.mcpGateway.dispose();
        await this.pool.close();
        this.store.close();
    }
}
