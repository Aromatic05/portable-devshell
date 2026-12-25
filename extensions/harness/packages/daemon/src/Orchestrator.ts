import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
    BridgeToolSurface,
    isControlOfflineError,
    type ControlBridgeSession,
    type ControlClientLike,
} from "@portable-devshell/harness-bridge-devshell";
import {
    attenuatePermissionPolicy,
    createChildAgentPath,
    createMainAgentPath,
    evaluatePermissionRules,
    generateSessionId,
    isDescendantPath,
    parseAgentPath,
    suggestPermissionRule,
    type AgentInteractInput,
    type AgentInteractResult,
    type AgentManageInput,
    type AgentManageResult,
    type AgentSpawnInput,
    type AgentSpawnResult,
    type ApprovalDecision,
    type ApprovalProfile,
    type ApprovalRecord,
    type ApprovalSource,
    type AttachmentRecord,
    type AttachmentRef,
    type BoardPostRecord,
    type CapabilityBoundary,
    type DiffCommentRecord,
    type DiffFileRecord,
    type DriverInstanceConfig,
    type DriverStatusEntry,
    type EffectivePermissionPolicy,
    type ExecutionMode,
    type HarnessCommand,
    type InstanceStatusEntry,
    type InteractMode,
    type JsonValue,
    type MemoryRecord,
    type ModelDescriptor,
    type PermissionRule,
    type ProjectRecord,
    type ReasoningEffort,
    type RunState,
    type ScheduleRecord,
    type SessionRecord,
    type ShellSnapshot,
    type SlashCommandDescriptor,
    type StepItem,
    type SuggestedPermissionRule,
    type ThreadDetailSnapshot,
    type ThreadRecord,
    type ToolCallStepItem,
    type TurnRecord,
} from "@portable-devshell/harness-contracts";
import { AcpDriver } from "@portable-devshell/harness-driver-acp";
import { ClaudeCodeDriver } from "@portable-devshell/harness-driver-claude";
import { CodexDriver } from "@portable-devshell/harness-driver-codex";
import {
    DriverCapabilityError,
    DriverRegistry,
    assertCapabilities,
    type DriverMcpInjection,
    type DriverTurnEvent,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";
import { NativeDriver } from "@portable-devshell/harness-driver-native";

import { ChannelManager, WebhookChannelAdapter } from "./ChannelManager.js";
import { EffectWorker } from "./EffectWorker.js";
import { EventStore } from "./EventStore.js";
import {
    ScopedMcpBridge,
    type BridgeMemoryUpsertInput,
    type BridgeScopeGrant,
} from "./ScopedMcpBridge.js";
import { VcsService } from "./VcsService.js";

export const DEFAULT_MAX_AGENT_DEPTH = 2;
export const DEFAULT_MAX_AUTO_WAKEUPS = 6;
const DRIVER_STATUS_CACHE_TTL_MS = 30_000;
const SKILLS_CACHE_TTL_MS = 60_000;

export class OrchestratorError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = "OrchestratorError";
        this.code = code;
    }
}

export interface ApprovalRequestInput {
    readonly threadId: string;
    readonly threadPath: string;
    readonly turnId?: string;
    readonly source: ApprovalSource;
    readonly toolName: string;
    readonly summary: string;
    readonly input?: JsonValue;
    readonly suggestedRule?: SuggestedPermissionRule;
    readonly signal?: AbortSignal;
}

export interface ApprovalResolveRuleOptions {
    readonly rulePattern?: string;
    readonly ruleLabel?: string;
}

interface PendingApprovalEntry {
    readonly approval: ApprovalRecord;
    readonly resolve: (decision: ApprovalDecision) => void;
    readonly cleanup: () => void;
}

interface QueuedTurnOverrides {
    readonly executionMode?: ExecutionMode;
    readonly driverInstanceId?: string;
    readonly model?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly approvalProfile?: ApprovalProfile;
}

interface QueuedTurnEntry {
    turn: TurnRecord;
    readonly abortEpoch: number;
    readonly overrides?: QueuedTurnOverrides;
    readonly attachments?: readonly (AttachmentRecord | AttachmentRef)[];
}

function sanitizeWorktreeName(value: string): string {
    const cleaned = value.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "");
    return cleaned.length > 0 ? cleaned.slice(0, 48) : "agent";
}

function normalizeAttachments(
    attachments?: readonly (AttachmentRecord | AttachmentRef)[],
): AttachmentRecord[] | undefined {
    if (!attachments || attachments.length === 0) return undefined;
    return attachments.map((att, idx) => ({
        id: att.id ?? `att-${idx}`,
        name: att.name,
        mimeType: att.mimeType ?? "application/octet-stream",
        size: att.size ?? 0,
        ...(att.path !== undefined ? { path: att.path } : {}),
        ...(att.url !== undefined ? { url: att.url } : {}),
        ...(att.previewDataUrl !== undefined ? { previewDataUrl: att.previewDataUrl } : {}),
    }));
}

function parseSkillFrontmatter(content: string): { name?: string; description?: string } {
    const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(content);
    if (!match) return {};
    let name: string | undefined;
    let description: string | undefined;
    for (const line of match[1].split(/\r?\n/u)) {
        const nameMatch = /^name\s*:\s*(.+)$/u.exec(line);
        if (nameMatch) {
            name = nameMatch[1].trim().replace(/^["']|["']$/gu, "");
            continue;
        }
        const descMatch = /^description\s*:\s*(.+)$/u.exec(line);
        if (descMatch) {
            description = descMatch[1].trim().replace(/^["']|["']$/gu, "");
        }
    }
    return { name, description };
}

async function scanSkillsDirectory(dir: string): Promise<SlashCommandDescriptor[]> {
    const found: SlashCommandDescriptor[] = [];
    let entries;
    try {
        entries = await readdir(dir, { withFileTypes: true });
    } catch {
        return found;
    }
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const skillFile = join(dir, entry.name, "SKILL.md");
        try {
            const raw = await readFile(skillFile, "utf8");
            const meta = parseSkillFrontmatter(raw);
            const name = meta.name?.trim() || entry.name;
            const description = meta.description?.trim() || `Skill ${name}`;
            found.push({
                name,
                description,
                source: "skill",
            });
        } catch {
            // Skip directories without readable SKILL.md
        }
    }
    return found;
}

/**
 * Unified Approval Queue normalizing driver-native and DevShell Bridge
 * permission requests into a single persisted ApprovalRecord flow (INV-8).
 */
export class ApprovalQueue {
    readonly #store: EventStore;
    readonly #pending = new Map<string, PendingApprovalEntry>();
    readonly #sessionApproved = new Map<string, Set<string>>();

    constructor(store: EventStore) {
        this.#store = store;
    }

    isSessionApproved(threadId: string, toolName: string): boolean {
        return this.#sessionApproved.get(threadId)?.has(toolName) === true;
    }

    clearThreadSessionApprovals(threadId: string): void {
        this.#sessionApproved.delete(threadId);
    }

    async requestApproval(
        req: ApprovalRequestInput,
        signal?: AbortSignal,
    ): Promise<ApprovalDecision> {
        const thread = this.#store.getThread(req.threadId);
        if (thread) {
            const effectiveRules = this.#store.listEffectivePermissionRules(
                thread.projectId,
                thread.id,
            );
            const ruleMatch = evaluatePermissionRules(effectiveRules, req.toolName, req.input);
            if (ruleMatch === "deny") {
                return "deny";
            }
            if (ruleMatch === "allow") {
                return "approve_rule";
            }
        }

        if (this.isSessionApproved(req.threadId, req.toolName)) {
            return "approve_session";
        }

        const effectiveSignal =
            req.signal !== undefined && signal !== undefined
                ? AbortSignal.any([req.signal, signal])
                : (signal ?? req.signal);
        if (effectiveSignal?.aborted) {
            return "deny";
        }

        const now = new Date().toISOString();
        const approvalId = randomUUID();
        const suggestedRule = req.suggestedRule ?? suggestPermissionRule(req.toolName, req.input);
        const approval: ApprovalRecord = {
            id: approvalId,
            threadId: req.threadId,
            threadPath: req.threadPath,
            ...(req.turnId !== undefined ? { turnId: req.turnId } : {}),
            source: req.source,
            toolName: req.toolName,
            summary: req.summary,
            ...(req.input !== undefined ? { input: req.input } : {}),
            suggestedRule,
            status: "pending",
            createdAt: now,
        };

        const scope = {
            projectId: thread?.projectId,
            sid: thread?.sid,
            threadId: req.threadId,
        };

        this.#store.appendEvent({ type: "approval.requested", approval }, scope);

        if (req.turnId) {
            this.#store.appendEvent(
                {
                    type: "item.appended",
                    item: {
                        kind: "approval",
                        id: `approval-item:${approvalId}`,
                        threadId: req.threadId,
                        turnId: req.turnId,
                        seq: this.#store.nextItemSeq(req.threadId),
                        approvalId,
                        source: req.source,
                        toolName: req.toolName,
                        summary: req.summary,
                        ...(req.input !== undefined ? { input: req.input } : {}),
                        status: "pending",
                        createdAt: now,
                    },
                },
                scope,
            );
            this.#store.appendEvent(
                {
                    type: "turn.state_changed",
                    threadId: req.threadId,
                    turnId: req.turnId,
                    state: "waiting_approval",
                },
                scope,
            );
        }

        return await new Promise<ApprovalDecision>((resolveDecision) => {
            const onAbort = () => {
                const entry = this.#pending.get(approvalId);
                if (!entry) return;
                this.#pending.delete(approvalId);
                entry.cleanup();
                const expired: ApprovalRecord = {
                    ...entry.approval,
                    status: "expired",
                    reason: "Turn aborted while awaiting approval",
                    resolvedAt: new Date().toISOString(),
                };
                this.#store.appendEvent({ type: "approval.resolved", approval: expired }, scope);
                resolveDecision("deny");
            };

            effectiveSignal?.addEventListener("abort", onAbort, { once: true });

            this.#pending.set(approvalId, {
                approval,
                resolve: resolveDecision,
                cleanup: () => {
                    effectiveSignal?.removeEventListener("abort", onAbort);
                },
            });
        });
    }

    resolveApproval(
        approvalId: string,
        decision: ApprovalDecision,
        reason?: string,
        ruleOptions?: ApprovalResolveRuleOptions,
    ): ApprovalRecord {
        const stored = this.#store.getApproval(approvalId);
        if (!stored) {
            throw new OrchestratorError(
                "approval.not_found",
                `Approval "${approvalId}" not found.`,
            );
        }
        if (stored.status !== "pending") {
            throw new OrchestratorError(
                "approval.already_resolved",
                `Approval "${approvalId}" is already ${stored.status}.`,
            );
        }

        const resolvedAt = new Date().toISOString();
        const thread = this.#store.getThread(stored.threadId);
        const scope = {
            projectId: thread?.projectId,
            sid: thread?.sid,
            threadId: stored.threadId,
        };

        if (decision === "approve_session") {
            let set = this.#sessionApproved.get(stored.threadId);
            if (!set) {
                set = new Set();
                this.#sessionApproved.set(stored.threadId, set);
            }
            set.add(stored.toolName);
        } else if (decision === "approve_rule" || decision === "approve_project_rule") {
            const isProjectScope = decision === "approve_project_rule" && thread !== undefined;
            const pattern = ruleOptions?.rulePattern ?? stored.suggestedRule?.pattern;
            const label =
                ruleOptions?.ruleLabel ?? stored.suggestedRule?.label ?? `Allow ${stored.toolName}`;
            const rule: PermissionRule = {
                id: randomUUID(),
                scope: isProjectScope ? "project" : "session",
                ...(thread !== undefined ? { projectId: thread.projectId } : {}),
                ...(!isProjectScope ? { threadId: stored.threadId } : {}),
                toolName: stored.toolName,
                ...(pattern !== undefined && pattern.length > 0 ? { pattern } : {}),
                action: "allow",
                label,
                createdAt: resolvedAt,
            };
            this.#store.upsertPermissionRule(rule);
            if (thread) {
                this.#store.appendEvent(
                    {
                        type: "permissions.updated",
                        projectId: thread.projectId,
                        sid: thread.sid,
                        threadId: thread.id,
                        rules: this.#store.listEffectivePermissionRules(
                            thread.projectId,
                            thread.id,
                        ),
                    },
                    scope,
                );
            }
        }

        const updated: ApprovalRecord = {
            ...stored,
            status: decision === "deny" ? "denied" : "approved",
            decision,
            ...(reason !== undefined ? { reason } : {}),
            resolvedAt,
        };

        this.#store.appendEvent({ type: "approval.resolved", approval: updated }, scope);

        if (
            stored.turnId &&
            thread?.runState === "waiting_approval" &&
            this.#store.listPendingApprovals(stored.threadId).length === 0
        ) {
            this.#store.appendEvent(
                {
                    type: "turn.state_changed",
                    threadId: stored.threadId,
                    turnId: stored.turnId,
                    state: "running",
                },
                scope,
            );
        }

        const pending = this.#pending.get(approvalId);
        if (pending) {
            this.#pending.delete(approvalId);
            pending.cleanup();
            pending.resolve(decision);
        }

        return updated;
    }

    cancelAll(): void {
        const entries = [...this.#pending.values()];
        this.#pending.clear();
        for (const entry of entries) {
            entry.cleanup();
            entry.resolve("deny");
        }
    }
}

export interface HarnessOrchestratorOptions {
    readonly store: EventStore;
    readonly effects?: EffectWorker;
    readonly registry?: DriverRegistry;
    readonly vcs?: VcsService;
    readonly controlClient?: ControlClientLike;
    readonly dataDir?: string;
    readonly maxAgentDepth?: number;
    readonly maxAutoWakeups?: number;
    readonly bridgeEndpointUrl?: string;
    readonly scheduleTickIntervalMs?: number;
    readonly autoStartSchedules?: boolean;
    readonly registerDefaultWebhook?: boolean;
    readonly defaultWebhookSecret?: string;
}

export class HarnessOrchestrator {
    readonly store: EventStore;
    readonly effects: EffectWorker;
    readonly registry: DriverRegistry;
    readonly vcs: VcsService;
    readonly approvals: ApprovalQueue;
    readonly bridge: ScopedMcpBridge;
    readonly channels: ChannelManager;

    readonly #controlClient?: ControlClientLike;
    readonly #dataDir: string;
    readonly #maxAgentDepth: number;
    readonly #maxAutoWakeups: number;
    readonly #activeTurnControllers = new Map<string, AbortController>();
    readonly #busyThreads = new Set<string>();
    readonly #abortEpochs = new Map<string, number>();
    readonly #queuedTurnsByThread = new Map<string, QueuedTurnEntry[]>();
    readonly #autoWakeupCounts = new Map<string, number>();
    readonly #threadAvailableCommands = new Map<string, readonly SlashCommandDescriptor[]>();
    #driverStatusCache?: { expiresAt: number; entries: DriverStatusEntry[] };
    #skillsCache?: { expiresAt: number; skills: SlashCommandDescriptor[] };
    #bridgeEndpointUrl?: string;

    constructor(options: HarnessOrchestratorOptions) {
        this.store = options.store;
        this.effects = options.effects ?? new EffectWorker();
        this.registry = options.registry ?? new DriverRegistry();
        this.vcs = options.vcs ?? new VcsService();
        this.#controlClient = options.controlClient;
        this.#dataDir = options.dataDir ?? join(tmpdir(), "devshell-harness-data");
        this.#maxAgentDepth = options.maxAgentDepth ?? DEFAULT_MAX_AGENT_DEPTH;
        this.#maxAutoWakeups = options.maxAutoWakeups ?? DEFAULT_MAX_AUTO_WAKEUPS;
        this.#bridgeEndpointUrl = options.bridgeEndpointUrl;

        // Register first-party drivers if caller did not supply overrides
        if (!this.registry.has("native")) {
            this.registry.register(new NativeDriver());
        }
        if (!this.registry.has("claude")) {
            this.registry.register(new ClaudeCodeDriver());
        }
        if (!this.registry.has("codex")) {
            this.registry.register(new CodexDriver());
        }
        if (!this.registry.has("acp")) {
            this.registry.register(new AcpDriver());
        }

        this.approvals = new ApprovalQueue(this.store);
        this.bridge = new ScopedMcpBridge({
            store: this.store,
            spawnAgent: async (scope, input) => await this.#bridgeSpawnAgent(scope, input),
            interactAgent: async (scope, target, input) =>
                await this.#bridgeInteractAgent(scope, target, input),
            manageAgent: async (scope, target, input) =>
                await this.#bridgeManageAgent(scope, target, input),
            upsertMemory: async (scope, input) => this.#bridgeUpsertMemory(scope, input),
            postBoard: async (scope, title, content) =>
                this.#bridgePostBoard(scope, title, content),
            getEffectivePolicy: (scope) => {
                const thread = this.store.getThread(scope.threadId);
                if (thread) {
                    return this.getEffectivePermissionPolicy(thread);
                }
                return (
                    scope.policy ?? {
                        approvalProfile: scope.approvalProfile ?? "workspace-auto",
                        boundary: {
                            executionMode: scope.executionMode,
                            ...(scope.allowedInstances !== undefined
                                ? { allowedInstances: scope.allowedInstances }
                                : {}),
                            workspaceScope: "project-root",
                            canSpawn: scope.canSpawn,
                            maxDepth: Math.max(0, scope.maxDepth - scope.currentDepth),
                        },
                        rules: this.store.listEffectivePermissionRules(
                            scope.projectId,
                            scope.threadId,
                        ),
                    }
                );
            },
            requestBridgeApproval: async (scope, req) => {
                const activeController = this.#activeTurnControllers.get(scope.threadId);
                const activeThread = this.store.getThread(scope.threadId);
                return await this.approvals.requestApproval(
                    {
                        threadId: scope.threadId,
                        threadPath: scope.selfPath,
                        ...(activeController !== undefined && activeThread?.lastTurnId !== undefined
                            ? { turnId: activeThread.lastTurnId }
                            : {}),
                        source: "bridge",
                        toolName: req.toolName,
                        summary: req.summary,
                        input: req.input,
                        ...(req.suggestedRule !== undefined
                            ? { suggestedRule: req.suggestedRule }
                            : {}),
                    },
                    activeController?.signal,
                );
            },
        });

        this.channels = new ChannelManager(
            this.store,
            this.effects,
            async (command) => await this.handleCommand(command),
            {
                tickIntervalMs: options.scheduleTickIntervalMs,
                autoStartTimer: options.autoStartSchedules ?? false,
            },
        );

        // B-1: NEVER auto-register an unauthenticated default webhook.
        const webhookSecret = options.defaultWebhookSecret?.trim();
        if (options.registerDefaultWebhook === true && webhookSecret && webhookSecret.length > 0) {
            this.channels.registerAdapter(
                new WebhookChannelAdapter({
                    id: "default-webhook",
                    name: "Inbound Webhook",
                    secret: webhookSecret,
                }),
            );
        }
    }

    get dataDir(): string {
        return this.#dataDir;
    }

    isControlConnected(): boolean {
        return this.#controlClient?.isConnected() ?? false;
    }

    setBridgeEndpointUrl(url: string): void {
        this.#bridgeEndpointUrl = url;
    }

    async start(): Promise<void> {
        this.store.recoverInterruptedRuns();
        await this.channels.start();
    }

    async close(): Promise<void> {
        await this.channels.stop();
        this.approvals.cancelAll();
        for (const [threadId, controller] of this.#activeTurnControllers.entries()) {
            this.#bumpAbortEpoch(threadId);
            controller.abort();
        }
        this.#activeTurnControllers.clear();
        this.#busyThreads.clear();
        this.#queuedTurnsByThread.clear();
        await this.effects.close();
        await this.registry.disposeAll();
    }

    // ---- Effective Permission Policy ----

    getEffectivePermissionPolicy(thread: ThreadRecord): EffectivePermissionPolicy {
        const project = this.store.getProject(thread.projectId);
        const driverConfig = this.store.getDriverConfig(thread.driverInstanceId);
        const parsedPath = parseAgentPath(thread.path);
        const currentDepth = Math.max(0, parsedPath.segments.length - 1);

        const approvalProfile: ApprovalProfile =
            thread.approvalProfile ??
            project?.defaultApprovalProfile ??
            driverConfig?.defaultApprovalProfile ??
            "workspace-auto";

        const defaultBoundary: CapabilityBoundary = {
            executionMode: thread.executionMode,
            ...(project?.allowedInstances !== undefined
                ? { allowedInstances: project.allowedInstances }
                : {}),
            workspaceScope: thread.target.worktree ? "worktree-only" : "project-root",
            canSpawn: currentDepth < this.#maxAgentDepth,
            maxDepth: Math.max(0, this.#maxAgentDepth - currentDepth),
            maxAutoWakeups: this.#maxAutoWakeups,
        };

        const boundary: CapabilityBoundary = thread.capabilityBoundary
            ? {
                  ...defaultBoundary,
                  ...thread.capabilityBoundary,
                  executionMode:
                      thread.executionMode === "devshell-strict" ||
                      thread.capabilityBoundary.executionMode === "devshell-strict"
                          ? "devshell-strict"
                          : thread.capabilityBoundary.executionMode,
              }
            : defaultBoundary;

        const rules = this.store.listEffectivePermissionRules(thread.projectId, thread.id);
        return {
            approvalProfile,
            boundary,
            rules,
        };
    }

    // ---- Snapshot & Query Helpers ----

    async getShellSnapshot(): Promise<ShellSnapshot> {
        const [drivers, instances, skills] = await Promise.all([
            this.getDriverStatuses(),
            this.getInstanceStatuses(),
            this.getDiscoveredSkills(),
        ]);
        return this.store.getShellSnapshot({
            drivers,
            instances,
            channels: this.channels.listStatuses(),
            controlConnected: this.isControlConnected(),
            skills,
        });
    }

    async getThreadDetail(threadId: string): Promise<ThreadDetailSnapshot | undefined> {
        const thread = this.store.getThread(threadId);
        if (!thread) return undefined;
        let diff: DiffFileRecord[] = [];
        const workPath = thread.target.worktree?.path ?? thread.target.path;
        if (workPath && (thread.target.instance === "local" || thread.target.instance === "")) {
            diff = await this.vcs.getWorkingDiff(workPath).catch(() => []);
        }
        const availableCommands = this.#threadAvailableCommands.get(threadId) ?? [];
        return this.store.getThreadDetail(threadId, diff, { availableCommands });
    }

    invalidateDriverStatusCache(): void {
        this.#driverStatusCache = undefined;
    }

    async getDriverStatuses(forceRefresh = false): Promise<DriverStatusEntry[]> {
        const now = Date.now();
        if (!forceRefresh && this.#driverStatusCache && now < this.#driverStatusCache.expiresAt) {
            return this.#driverStatusCache.entries;
        }
        const configs = this.store.listDriverConfigs();
        const entries = await Promise.all(
            configs.map(async (config): Promise<DriverStatusEntry> => {
                const driver = this.registry.get(config.driver);
                if (!driver) {
                    return {
                        config,
                        capabilities: {
                            streaming: false,
                            thinking: false,
                            resume: false,
                            steer: false,
                            followUp: false,
                            fork: false,
                            rollbackConversation: false,
                            approvalInterception: false,
                            mcpInjection: false,
                            disableBuiltinTools: false,
                            modelSelection: false,
                        },
                        available: false,
                        detail: `Driver "${config.driver}" is not registered.`,
                    };
                }
                if (!config.enabled) {
                    return {
                        config,
                        capabilities: driver.capabilities,
                        available: false,
                        detail: "Disabled in configuration",
                    };
                }
                try {
                    const health = await driver.probe(config);
                    const models: readonly ModelDescriptor[] | undefined =
                        health.modelDescriptors !== undefined
                            ? health.modelDescriptors
                            : health.models !== undefined
                              ? health.models.map((id) => ({ id }))
                              : undefined;
                    return {
                        config,
                        capabilities: driver.capabilities,
                        available: health.available,
                        ...(health.detail !== undefined ? { detail: health.detail } : {}),
                        ...(health.version !== undefined ? { version: health.version } : {}),
                        ...(models !== undefined ? { models } : {}),
                        ...(health.modes !== undefined ? { modes: health.modes } : {}),
                        ...(health.reasoningLevels !== undefined
                            ? { reasoningLevels: health.reasoningLevels }
                            : {}),
                        ...(health.commands !== undefined ? { commands: health.commands } : {}),
                        ...(health.accountLabel !== undefined
                            ? { accountLabel: health.accountLabel }
                            : {}),
                        ...(health.quotaSummary !== undefined
                            ? { quotaSummary: health.quotaSummary }
                            : {}),
                    };
                } catch (error: unknown) {
                    return {
                        config,
                        capabilities: driver.capabilities,
                        available: false,
                        detail: error instanceof Error ? error.message : String(error),
                    };
                }
            }),
        );
        this.#driverStatusCache = {
            expiresAt: Date.now() + DRIVER_STATUS_CACHE_TTL_MS,
            entries,
        };
        return entries;
    }

    async getDiscoveredSkills(): Promise<SlashCommandDescriptor[]> {
        const now = Date.now();
        if (this.#skillsCache && now < this.#skillsCache.expiresAt) {
            return this.#skillsCache.skills;
        }
        const dirs = [
            join(homedir(), ".devshell", "skills"),
            join(process.cwd(), ".agents", "skills"),
        ];
        const lists = await Promise.all(dirs.map((dir) => scanSkillsDirectory(dir)));
        const byName = new Map<string, SlashCommandDescriptor>();
        for (const list of lists) {
            for (const skill of list) {
                if (!byName.has(skill.name)) {
                    byName.set(skill.name, skill);
                }
            }
        }
        const skills = [...byName.values()];
        this.#skillsCache = {
            expiresAt: Date.now() + SKILLS_CACHE_TTL_MS,
            skills,
        };
        return skills;
    }

    async getInstanceStatuses(): Promise<InstanceStatusEntry[]> {
        if (this.#controlClient && this.#controlClient.isConnected()) {
            try {
                const list = await this.#controlClient.listInstances();
                return list.map((item) => ({
                    name: item.name,
                    ready: item.ready,
                    ...(item.kind !== undefined ? { kind: item.kind } : {}),
                }));
            } catch (error) {
                if (!isControlOfflineError(error)) {
                    throw error;
                }
            }
        }
        return [{ name: "local", ready: true, kind: "local" }];
    }

    // ---- Command Processor ----

    async handleCommand(command: HarnessCommand): Promise<JsonValue> {
        switch (command.type) {
            case "project.create":
                return this.#handleProjectCreate(command);
            case "project.update":
                return this.#handleProjectUpdate(command);
            case "project.delete":
                return await this.#handleProjectDelete(command.projectId);
            case "thread.create":
                return await this.#handleThreadCreate(command);
            case "thread.update":
                return this.#handleThreadUpdate(command);
            case "thread.delete":
                return await this.#handleThreadDelete(command.threadId);
            case "thread.send":
                return await this.#handleThreadSend(command, false);
            case "thread.cancel_queued_turn":
                return this.#handleCancelQueuedTurn(command.threadId, command.turnId);
            case "thread.edit_queued_turn":
                return this.#handleEditQueuedTurn(
                    command.threadId,
                    command.turnId,
                    command.message,
                );
            case "thread.compact":
                return this.#handleThreadCompact(command.threadId);
            case "thread.abort":
                return await this.#handleThreadAbort(command.threadId);
            case "thread.terminate":
                return await this.#handleThreadTerminate(command.threadId, command.reason);
            case "thread.rollback":
                return await this.#handleThreadRollback(command.threadId, command.turnId);
            case "thread.switch_driver":
                return this.#handleThreadSwitchDriver(
                    command.threadId,
                    command.driverInstanceId,
                    command.model,
                );
            case "approval.resolve": {
                const resolved = this.approvals.resolveApproval(
                    command.approvalId,
                    command.decision,
                    command.reason,
                    {
                        ...(command.rulePattern !== undefined
                            ? { rulePattern: command.rulePattern }
                            : {}),
                        ...(command.ruleLabel !== undefined
                            ? { ruleLabel: command.ruleLabel }
                            : {}),
                    },
                );
                return { approvalId: resolved.id, status: resolved.status };
            }
            case "memory.upsert": {
                const mem = this.#upsertMemoryRecord(command);
                return { memoryId: mem.id, key: mem.key, scope: mem.scope };
            }
            case "memory.delete": {
                this.store.appendEvent({ type: "memory.deleted", memoryId: command.memoryId });
                return { memoryId: command.memoryId, deleted: true };
            }
            case "diff.refresh":
                return await this.#handleDiffRefresh(command.threadId);
            case "diff.add_comment":
                return await this.#handleDiffAddComment(command);
            case "diff.resolve_comment":
                return this.#handleDiffResolveComment(command);
            case "driver.upsert": {
                const saved = this.store.upsertDriverConfig(command.config);
                this.invalidateDriverStatusCache();
                const drivers = await this.getDriverStatuses(true);
                this.store.appendEvent({ type: "drivers.updated", drivers });
                return { driverInstanceId: saved.id };
            }
            case "driver.delete": {
                const deleted = this.store.deleteDriverConfig(command.driverInstanceId);
                this.invalidateDriverStatusCache();
                const drivers = await this.getDriverStatuses(true);
                this.store.appendEvent({ type: "drivers.updated", drivers });
                return { driverInstanceId: command.driverInstanceId, deleted };
            }
            case "driver.probe": {
                this.invalidateDriverStatusCache();
                const drivers = await this.getDriverStatuses(true);
                this.store.appendEvent({ type: "drivers.updated", drivers });
                const matched = command.driverInstanceId
                    ? drivers.filter((d) => d.config.id === command.driverInstanceId)
                    : drivers;
                return {
                    probed: matched.length,
                    available: matched.filter((d) => d.available).length,
                };
            }
            case "favorites.toggle": {
                const result = this.store.toggleFavoriteModel(
                    command.driverInstanceId,
                    command.model,
                );
                this.store.appendEvent({
                    type: "favorites.updated",
                    favoriteModels: result.favoriteModels,
                });
                return {
                    added: result.added,
                    driverInstanceId: command.driverInstanceId,
                    model: command.model,
                };
            }
            case "permission.upsert_rule": {
                const existing = command.rule.id
                    ? this.store.getPermissionRule(command.rule.id)
                    : undefined;
                const rule: PermissionRule = {
                    id: existing?.id ?? command.rule.id ?? randomUUID(),
                    scope: command.rule.scope,
                    ...(command.rule.projectId !== undefined
                        ? { projectId: command.rule.projectId }
                        : {}),
                    ...(command.rule.threadId !== undefined
                        ? { threadId: command.rule.threadId }
                        : {}),
                    toolName: command.rule.toolName,
                    ...(command.rule.pattern !== undefined
                        ? { pattern: command.rule.pattern }
                        : {}),
                    action: command.rule.action,
                    ...(command.rule.label !== undefined ? { label: command.rule.label } : {}),
                    createdAt: existing?.createdAt ?? new Date().toISOString(),
                };
                this.store.upsertPermissionRule(rule);
                this.#emitPermissionsUpdatedForRule(rule.projectId, rule.threadId);
                return { ruleId: rule.id };
            }
            case "permission.delete_rule": {
                const existing = this.store.getPermissionRule(command.ruleId);
                const deleted = this.store.deletePermissionRule(command.ruleId);
                this.#emitPermissionsUpdatedForRule(
                    command.projectId ?? existing?.projectId,
                    command.threadId ?? existing?.threadId,
                );
                return { ruleId: command.ruleId, deleted };
            }
            case "schedule.upsert": {
                const existing = command.id ? this.store.getSchedule(command.id) : undefined;
                const record: ScheduleRecord = {
                    id: existing?.id ?? command.id ?? randomUUID(),
                    projectId: command.projectId,
                    name: command.name,
                    cronExpr: command.cronExpr,
                    prompt: command.prompt,
                    ...(command.driverInstanceId !== undefined
                        ? { driverInstanceId: command.driverInstanceId }
                        : {}),
                    ...(command.reuseThreadId !== undefined
                        ? { reuseThreadId: command.reuseThreadId }
                        : {}),
                    enabled: command.enabled,
                    ...(command.maxSteps !== undefined ? { maxSteps: command.maxSteps } : {}),
                    ...(existing?.lastRunAt !== undefined ? { lastRunAt: existing.lastRunAt } : {}),
                    createdAt: existing?.createdAt ?? new Date().toISOString(),
                };
                this.store.upsertSchedule(record);
                this.store.appendEvent({
                    type: "schedules.updated",
                    schedules: this.store.listSchedules(),
                });
                return { scheduleId: record.id };
            }
            case "schedule.delete": {
                const deleted = this.store.deleteSchedule(command.scheduleId);
                this.store.appendEvent({
                    type: "schedules.updated",
                    schedules: this.store.listSchedules(),
                });
                return { scheduleId: command.scheduleId, deleted };
            }
            case "schedule.trigger":
                return await this.channels.triggerSchedule(command.scheduleId);
        }
    }

    // ---- Command Handlers ----

    #emitPermissionsUpdatedForRule(projectId?: string, threadId?: string): void {
        if (threadId !== undefined) {
            const thread = this.store.getThread(threadId);
            if (thread) {
                this.store.appendEvent(
                    {
                        type: "permissions.updated",
                        projectId: thread.projectId,
                        sid: thread.sid,
                        threadId: thread.id,
                        rules: this.store.listEffectivePermissionRules(thread.projectId, thread.id),
                    },
                    { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
                );
                return;
            }
        }
        if (projectId !== undefined) {
            const projectRules = this.store.listPermissionRules({ scope: "project", projectId });
            this.store.appendEvent(
                {
                    type: "permissions.updated",
                    projectId,
                    rules: projectRules,
                },
                { projectId },
            );
            for (const thread of this.store.listThreads({ projectId })) {
                this.store.appendEvent(
                    {
                        type: "permissions.updated",
                        projectId: thread.projectId,
                        sid: thread.sid,
                        threadId: thread.id,
                        rules: this.store.listEffectivePermissionRules(thread.projectId, thread.id),
                    },
                    { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
                );
            }
        }
    }

    #handleProjectCreate(cmd: Extract<HarnessCommand, { type: "project.create" }>): JsonValue {
        const now = new Date().toISOString();
        const project: ProjectRecord = {
            id: randomUUID(),
            name: cmd.name.trim(),
            target: cmd.target,
            ...(cmd.defaultDriverInstanceId !== undefined
                ? { defaultDriverInstanceId: cmd.defaultDriverInstanceId }
                : {}),
            ...(cmd.gitWorktreeDefault !== undefined
                ? { gitWorktreeDefault: cmd.gitWorktreeDefault }
                : {}),
            ...(cmd.instructions !== undefined ? { instructions: cmd.instructions } : {}),
            ...(cmd.defaultModel !== undefined ? { defaultModel: cmd.defaultModel } : {}),
            ...(cmd.defaultExecutionMode !== undefined
                ? { defaultExecutionMode: cmd.defaultExecutionMode }
                : {}),
            ...(cmd.defaultApprovalProfile !== undefined
                ? { defaultApprovalProfile: cmd.defaultApprovalProfile }
                : {}),
            ...(cmd.defaultReasoningEffort !== undefined
                ? { defaultReasoningEffort: cmd.defaultReasoningEffort }
                : {}),
            ...(cmd.allowedInstances !== undefined
                ? { allowedInstances: [...cmd.allowedInstances] }
                : {}),
            ...(cmd.worktreeBaseRef !== undefined ? { worktreeBaseRef: cmd.worktreeBaseRef } : {}),
            ...(cmd.approvalRules !== undefined ? { approvalRules: [...cmd.approvalRules] } : {}),
            ...(cmd.scripts !== undefined ? { scripts: [...cmd.scripts] } : {}),
            createdAt: now,
            updatedAt: now,
        };
        this.store.appendEvent({ type: "project.upserted", project }, { projectId: project.id });
        return { projectId: project.id };
    }

    #handleProjectUpdate(cmd: Extract<HarnessCommand, { type: "project.update" }>): JsonValue {
        const existing = this.store.getProject(cmd.projectId);
        if (!existing) {
            throw new OrchestratorError(
                "project.not_found",
                `Project "${cmd.projectId}" not found.`,
            );
        }

        const nextDefaultDriver =
            cmd.defaultDriverInstanceId === null
                ? undefined
                : (cmd.defaultDriverInstanceId ?? existing.defaultDriverInstanceId);
        const nextInstructions =
            cmd.instructions === null ? undefined : (cmd.instructions ?? existing.instructions);
        const nextDefaultModel =
            cmd.defaultModel === null ? undefined : (cmd.defaultModel ?? existing.defaultModel);
        const nextDefaultExec =
            cmd.defaultExecutionMode === null
                ? undefined
                : (cmd.defaultExecutionMode ?? existing.defaultExecutionMode);
        const nextDefaultApproval =
            cmd.defaultApprovalProfile === null
                ? undefined
                : (cmd.defaultApprovalProfile ?? existing.defaultApprovalProfile);
        const nextDefaultReasoning =
            cmd.defaultReasoningEffort === null
                ? undefined
                : (cmd.defaultReasoningEffort ?? existing.defaultReasoningEffort);
        const nextAllowedInstances =
            cmd.allowedInstances === null
                ? undefined
                : (cmd.allowedInstances ?? existing.allowedInstances);
        const nextWorktreeBaseRef =
            cmd.worktreeBaseRef === null
                ? undefined
                : (cmd.worktreeBaseRef ?? existing.worktreeBaseRef);
        const nextApprovalRules =
            cmd.approvalRules === null ? undefined : (cmd.approvalRules ?? existing.approvalRules);
        const nextScripts = cmd.scripts === null ? undefined : (cmd.scripts ?? existing.scripts);

        const updated: ProjectRecord = {
            id: existing.id,
            name: cmd.name !== undefined ? cmd.name.trim() : existing.name,
            target: cmd.target ?? existing.target,
            ...(nextDefaultDriver !== undefined
                ? { defaultDriverInstanceId: nextDefaultDriver }
                : {}),
            ...(cmd.gitWorktreeDefault !== undefined
                ? { gitWorktreeDefault: cmd.gitWorktreeDefault }
                : existing.gitWorktreeDefault !== undefined
                  ? { gitWorktreeDefault: existing.gitWorktreeDefault }
                  : {}),
            ...(nextInstructions !== undefined ? { instructions: nextInstructions } : {}),
            ...(nextDefaultModel !== undefined ? { defaultModel: nextDefaultModel } : {}),
            ...(nextDefaultExec !== undefined ? { defaultExecutionMode: nextDefaultExec } : {}),
            ...(nextDefaultApproval !== undefined
                ? { defaultApprovalProfile: nextDefaultApproval }
                : {}),
            ...(nextDefaultReasoning !== undefined
                ? { defaultReasoningEffort: nextDefaultReasoning }
                : {}),
            ...(nextAllowedInstances !== undefined
                ? { allowedInstances: [...nextAllowedInstances] }
                : {}),
            ...(nextWorktreeBaseRef !== undefined ? { worktreeBaseRef: nextWorktreeBaseRef } : {}),
            ...(nextApprovalRules !== undefined ? { approvalRules: [...nextApprovalRules] } : {}),
            ...(nextScripts !== undefined ? { scripts: [...nextScripts] } : {}),
            createdAt: existing.createdAt,
            updatedAt: new Date().toISOString(),
        };
        this.store.appendEvent(
            { type: "project.upserted", project: updated },
            { projectId: updated.id },
        );
        return { projectId: updated.id };
    }

    async #handleProjectDelete(projectId: string): Promise<JsonValue> {
        const projectThreads = this.store.listThreads({ projectId });
        for (const thread of projectThreads) {
            await this.#handleThreadAbort(thread.id).catch(() => undefined);
            this.bridge.revokeThreadScopes(thread.id);
            this.approvals.clearThreadSessionApprovals(thread.id);
            this.#autoWakeupCounts.delete(thread.id);
            this.#threadAvailableCommands.delete(thread.id);
            await this.#cleanupThreadWorktree(thread);
        }
        this.store.appendEvent({ type: "project.deleted", projectId }, { projectId });
        return { projectId, deleted: true };
    }

    async #handleThreadCreate(
        cmd: Extract<HarnessCommand, { type: "thread.create" }>,
    ): Promise<JsonValue> {
        const project = this.store.getProject(cmd.projectId);
        if (!project) {
            throw new OrchestratorError(
                "project.not_found",
                `Project "${cmd.projectId}" not found.`,
            );
        }

        const driverConfig = this.#resolveDriverConfig(
            cmd.driverInstanceId ?? project.defaultDriverInstanceId,
        );

        const now = new Date().toISOString();
        let sid: string;
        let path: string;
        let parentThreadId: string | undefined;
        let parentPath: string | undefined;

        if (cmd.parentThreadId) {
            const parent = this.store.getThread(cmd.parentThreadId);
            if (!parent) {
                throw new OrchestratorError(
                    "thread.parent_not_found",
                    `Parent thread "${cmd.parentThreadId}" not found.`,
                );
            }
            sid = parent.sid;
            parentThreadId = parent.id;
            parentPath = parent.path;
            const childName = cmd.name?.trim() || `agent-${randomUUID().slice(0, 6)}`;
            path = createChildAgentPath(parent.path, childName);
        } else {
            sid = cmd.sid ?? generateSessionId(8);
            const existingSession = this.store.getSession(sid);
            if (!existingSession) {
                const session: SessionRecord = {
                    sid,
                    projectId: project.id,
                    title: cmd.title?.trim() || `${project.name} session`,
                    createdAt: now,
                    updatedAt: now,
                    archived: false,
                };
                this.store.appendEvent(
                    { type: "session.created", session },
                    { projectId: project.id, sid },
                );
            }
            const mainPath = createMainAgentPath(sid);
            const existingMain = this.store.resolveActiveThreadByPath(mainPath);
            if (!existingMain) {
                path = mainPath;
            } else {
                const childName = cmd.name?.trim() || `branch-${randomUUID().slice(0, 6)}`;
                path = createChildAgentPath(mainPath, childName);
                parentThreadId = existingMain.id;
                parentPath = existingMain.path;
            }
        }

        const existingActive = this.store.resolveActiveThreadByPath(path);
        if (existingActive) {
            throw new OrchestratorError(
                "thread.path_exists",
                `An active thread already exists at "${path}".`,
            );
        }

        const baseTarget = cmd.target ?? project.target;
        let target = { ...baseTarget };
        const shouldCreateWorktree =
            cmd.worktree === true ||
            (cmd.worktree === undefined &&
                project.gitWorktreeDefault === true &&
                parentThreadId !== undefined);

        if (
            shouldCreateWorktree &&
            !target.worktree &&
            (target.instance === "local" || target.instance === "") &&
            (await this.vcs.isGitRepo(target.path))
        ) {
            const parsed = parseAgentPath(path);
            const safeName = sanitizeWorktreeName(parsed.name);
            const suffix = randomUUID().slice(0, 8);
            const branchName = `harness/${sid}/${safeName}-${suffix}`;
            // B-7: store worktrees strictly OUTSIDE the repo under dataDir/worktrees/<projectId>/
            const worktreePath = join(
                this.#dataDir,
                "worktrees",
                project.id,
                `${sid}-${safeName}-${suffix}`,
            );
            const worktree = await this.vcs.createWorktree(
                target.path,
                branchName,
                worktreePath,
                project.worktreeBaseRef,
            );
            target = {
                ...target,
                worktree,
            };
        }

        const executionMode: ExecutionMode =
            cmd.executionMode ??
            project.defaultExecutionMode ??
            driverConfig.defaultExecutionMode ??
            "local-hybrid";
        const approvalProfile: ApprovalProfile =
            cmd.approvalProfile ??
            project.defaultApprovalProfile ??
            driverConfig.defaultApprovalProfile ??
            "workspace-auto";
        const reasoningEffort: ReasoningEffort | undefined =
            cmd.reasoningEffort ??
            project.defaultReasoningEffort ??
            driverConfig.defaultReasoningEffort;
        const model =
            cmd.model ??
            (driverConfig.id === project.defaultDriverInstanceId
                ? project.defaultModel
                : undefined) ??
            driverConfig.model;

        const parsedPath = parseAgentPath(path);
        const currentDepth = Math.max(0, parsedPath.segments.length - 1);
        const capabilityBoundary: CapabilityBoundary | undefined =
            cmd.capabilityBoundary !== undefined
                ? {
                      executionMode: cmd.capabilityBoundary.executionMode ?? executionMode,
                      ...(cmd.capabilityBoundary.allowedInstances !== undefined
                          ? { allowedInstances: cmd.capabilityBoundary.allowedInstances }
                          : project.allowedInstances !== undefined
                            ? { allowedInstances: project.allowedInstances }
                            : {}),
                      workspaceScope:
                          cmd.capabilityBoundary.workspaceScope ??
                          (target.worktree ? "worktree-only" : "project-root"),
                      canSpawn:
                          cmd.capabilityBoundary.canSpawn ?? currentDepth < this.#maxAgentDepth,
                      ...(cmd.capabilityBoundary.allowedDrivers !== undefined
                          ? { allowedDrivers: cmd.capabilityBoundary.allowedDrivers }
                          : {}),
                      maxDepth:
                          cmd.capabilityBoundary.maxDepth ??
                          Math.max(0, this.#maxAgentDepth - currentDepth),
                      ...(cmd.capabilityBoundary.maxAutoWakeups !== undefined
                          ? { maxAutoWakeups: cmd.capabilityBoundary.maxAutoWakeups }
                          : { maxAutoWakeups: this.#maxAutoWakeups }),
                  }
                : undefined;

        const thread: ThreadRecord = {
            id: randomUUID(),
            sid,
            projectId: project.id,
            path,
            ...(parentThreadId !== undefined ? { parentThreadId } : {}),
            ...(parentPath !== undefined ? { parentPath } : {}),
            origin: cmd.origin ?? "user",
            lifecycle: "alive",
            runState: "idle",
            driverInstanceId: driverConfig.id,
            driverKind: driverConfig.driver,
            ...(model !== undefined ? { model } : {}),
            executionMode,
            approvalProfile,
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            ...(capabilityBoundary !== undefined ? { capabilityBoundary } : {}),
            target,
            title: cmd.title?.trim() || parseAgentPath(path).name,
            pendingApprovalCount: 0,
            createdAt: now,
            updatedAt: now,
        };

        this.store.appendEvent(
            { type: "thread.created", thread },
            { projectId: project.id, sid, threadId: thread.id },
        );

        return {
            threadId: thread.id,
            sid: thread.sid,
            path: thread.path,
        };
    }

    #handleThreadUpdate(cmd: Extract<HarnessCommand, { type: "thread.update" }>): JsonValue {
        const existing = this.store.getThread(cmd.threadId);
        if (!existing) {
            throw new OrchestratorError("thread.not_found", `Thread "${cmd.threadId}" not found.`);
        }

        const now = new Date().toISOString();
        const currentPolicy = this.getEffectivePermissionPolicy(existing);
        const nextExecutionMode = cmd.executionMode ?? existing.executionMode;
        const nextApprovalProfile = cmd.approvalProfile ?? existing.approvalProfile;
        const nextBoundary: CapabilityBoundary | undefined =
            cmd.capabilityBoundary !== undefined || cmd.executionMode !== undefined
                ? {
                      ...currentPolicy.boundary,
                      ...(cmd.capabilityBoundary ?? {}),
                      executionMode:
                          cmd.capabilityBoundary?.executionMode ??
                          cmd.executionMode ??
                          currentPolicy.boundary.executionMode,
                  }
                : existing.capabilityBoundary;

        const nextLifecycle =
            cmd.archived === undefined
                ? existing.lifecycle
                : cmd.archived
                  ? "archived"
                  : existing.lifecycle === "archived"
                    ? "alive"
                    : existing.lifecycle;

        const updated: ThreadRecord = {
            ...existing,
            ...(cmd.title !== undefined ? { title: cmd.title.trim() || existing.title } : {}),
            ...(cmd.pinned !== undefined ? { pinned: cmd.pinned } : {}),
            ...(cmd.unread !== undefined ? { unread: cmd.unread } : {}),
            lifecycle: nextLifecycle,
            executionMode: nextExecutionMode,
            ...(nextApprovalProfile !== undefined ? { approvalProfile: nextApprovalProfile } : {}),
            ...(cmd.reasoningEffort !== undefined ? { reasoningEffort: cmd.reasoningEffort } : {}),
            ...(nextBoundary !== undefined ? { capabilityBoundary: nextBoundary } : {}),
            updatedAt: now,
        };

        this.store.appendEvent(
            { type: "thread.updated", thread: updated },
            { projectId: updated.projectId, sid: updated.sid, threadId: updated.id },
        );

        const permissionsChanged =
            cmd.approvalProfile !== undefined ||
            cmd.executionMode !== undefined ||
            cmd.capabilityBoundary !== undefined;

        const updatedPolicy = this.getEffectivePermissionPolicy(updated);
        if (permissionsChanged) {
            this.store.appendEvent(
                {
                    type: "permissions.updated",
                    projectId: updated.projectId,
                    sid: updated.sid,
                    threadId: updated.id,
                    approvalProfile: updatedPolicy.approvalProfile,
                    boundary: updatedPolicy.boundary,
                    rules: updatedPolicy.rules,
                },
                { projectId: updated.projectId, sid: updated.sid, threadId: updated.id },
            );
        }

        const propagatedThreadIds: string[] = [];
        if (cmd.propagateToChildren === true && permissionsChanged) {
            const sessionThreads = this.store.listSessionThreads(updated.sid);
            for (const candidate of sessionThreads) {
                if (
                    candidate.id === updated.id ||
                    candidate.lifecycle !== "alive" ||
                    !isDescendantPath(candidate.path, updated.path)
                ) {
                    continue;
                }
                const candidatePolicy = this.getEffectivePermissionPolicy(candidate);
                const attenuated = attenuatePermissionPolicy(updatedPolicy, {
                    approvalProfile: candidatePolicy.approvalProfile,
                    boundary: candidatePolicy.boundary,
                });
                const updatedChild: ThreadRecord = {
                    ...candidate,
                    executionMode: attenuated.boundary.executionMode,
                    approvalProfile: attenuated.approvalProfile,
                    capabilityBoundary: attenuated.boundary,
                    updatedAt: now,
                };
                this.store.appendEvent(
                    { type: "thread.updated", thread: updatedChild },
                    {
                        projectId: updatedChild.projectId,
                        sid: updatedChild.sid,
                        threadId: updatedChild.id,
                    },
                );
                this.store.appendEvent(
                    {
                        type: "permissions.updated",
                        projectId: updatedChild.projectId,
                        sid: updatedChild.sid,
                        threadId: updatedChild.id,
                        approvalProfile: attenuated.approvalProfile,
                        boundary: attenuated.boundary,
                        rules: this.store.listEffectivePermissionRules(
                            updatedChild.projectId,
                            updatedChild.id,
                        ),
                    },
                    {
                        projectId: updatedChild.projectId,
                        sid: updatedChild.sid,
                        threadId: updatedChild.id,
                    },
                );
                propagatedThreadIds.push(updatedChild.id);
            }
        }

        return {
            threadId: updated.id,
            ...(propagatedThreadIds.length > 0 ? { propagatedThreadIds } : {}),
        };
    }

    async #handleThreadDelete(threadId: string): Promise<JsonValue> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        await this.#handleThreadAbort(threadId);
        this.bridge.revokeThreadScopes(threadId);
        this.approvals.clearThreadSessionApprovals(threadId);
        this.#autoWakeupCounts.delete(threadId);
        this.#threadAvailableCommands.delete(threadId);
        await this.#cleanupThreadWorktree(thread);
        this.store.appendEvent(
            { type: "thread.deleted", threadId: thread.id },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return { threadId: thread.id, deleted: true };
    }

    #handleThreadCompact(threadId: string): JsonValue {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const turns = this.store.listTurns(threadId);
        const items = this.store.listItems(threadId);
        const toolCalls = items.filter((item) => item.kind === "tool_call").length;
        const assistantMessages = items.filter((item) => item.kind === "assistant_message");
        const lastAssistant = assistantMessages[assistantMessages.length - 1];
        const summaryLines = [
            `Context compacted (${turns.length} turns, ${items.length} items, ${toolCalls} tool calls).`,
            ...(lastAssistant && lastAssistant.kind === "assistant_message"
                ? [
                      `Latest highlight: ${lastAssistant.text.trim().slice(0, 240)}${lastAssistant.text.length > 240 ? "..." : ""}`,
                  ]
                : []),
        ];
        const summaryText = summaryLines.join("\n");
        const noticeId = `notice:compact:${randomUUID()}`;
        this.store.appendEvent(
            {
                type: "item.appended",
                item: {
                    kind: "system_notice",
                    id: noticeId,
                    threadId: thread.id,
                    ...(thread.lastTurnId !== undefined ? { turnId: thread.lastTurnId } : {}),
                    seq: this.store.nextItemSeq(thread.id),
                    level: "info",
                    text: summaryText,
                    createdAt: new Date().toISOString(),
                },
            },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return { threadId: thread.id, noticeId, summary: summaryText };
    }

    async #handleThreadSend(
        cmd: Extract<HarnessCommand, { type: "thread.send" }>,
        isAutoWakeup: boolean,
    ): Promise<JsonValue> {
        if (cmd.idempotencyKey) {
            const cached = this.store.getIdempotentResult(cmd.idempotencyKey);
            if (cached !== undefined) {
                return cached;
            }
        }

        let thread = this.store.getThread(cmd.threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${cmd.threadId}" not found.`);
        }
        if (thread.lifecycle !== "alive") {
            throw new OrchestratorError(
                "thread.terminated",
                `Thread "${thread.path}" is ${thread.lifecycle} and cannot accept messages.`,
            );
        }

        if (!isAutoWakeup) {
            this.#autoWakeupCounts.delete(thread.id);
        }

        const mode: InteractMode = cmd.mode ?? "followUp";
        const overrides: QueuedTurnOverrides | undefined =
            cmd.executionMode !== undefined ||
            cmd.driverInstanceId !== undefined ||
            cmd.model !== undefined ||
            cmd.reasoningEffort !== undefined ||
            cmd.approvalProfile !== undefined
                ? {
                      ...(cmd.executionMode !== undefined
                          ? { executionMode: cmd.executionMode }
                          : {}),
                      ...(cmd.driverInstanceId !== undefined
                          ? { driverInstanceId: cmd.driverInstanceId }
                          : {}),
                      ...(cmd.model !== undefined ? { model: cmd.model } : {}),
                      ...(cmd.reasoningEffort !== undefined
                          ? { reasoningEffort: cmd.reasoningEffort }
                          : {}),
                      ...(cmd.approvalProfile !== undefined
                          ? { approvalProfile: cmd.approvalProfile }
                          : {}),
                  }
                : undefined;

        const isBusy =
            this.#busyThreads.has(thread.id) || this.#activeTurnControllers.has(thread.id);
        const driverConfig = this.#resolveDriverConfig(
            overrides?.driverInstanceId ?? thread.driverInstanceId,
        );
        const driver = this.registry.require(driverConfig.driver);

        // Live steering when thread is currently running
        if (
            this.#activeTurnControllers.has(thread.id) &&
            mode === "steer" &&
            driver.capabilities.steer &&
            driver.steer
        ) {
            const steered = await driver.steer(thread.id, cmd.message);
            if (steered) {
                const steerTurnId = thread.lastTurnId ?? randomUUID();
                this.store.appendEvent(
                    {
                        type: "item.appended",
                        item: {
                            kind: "user_message",
                            id: `user:${randomUUID()}`,
                            threadId: thread.id,
                            turnId: steerTurnId,
                            seq: this.store.nextItemSeq(thread.id),
                            text: cmd.message,
                            ...(cmd.attachments ? { attachments: cmd.attachments } : {}),
                            createdAt: new Date().toISOString(),
                        },
                    },
                    { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
                );
                const result: JsonValue = {
                    threadId: thread.id,
                    turnId: steerTurnId,
                    acceptedMode: "steer",
                    status: "running",
                };
                if (cmd.idempotencyKey) {
                    this.store.setIdempotentResult(cmd.idempotencyKey, result);
                }
                return result;
            }
        }

        const now = new Date().toISOString();
        const turnId = randomUUID();
        const scope = {
            projectId: thread.projectId,
            sid: thread.sid,
            threadId: thread.id,
        };

        // B-4: If busy and NOT interrupting, enqueue into queuedTurns WITHOUT overwriting active runState/lastTurnId
        if (isBusy && mode !== "interrupt") {
            const queuedTurn: TurnRecord = {
                id: turnId,
                threadId: thread.id,
                state: "queued",
                inputText: cmd.message,
                mode,
                ...(overrides?.reasoningEffort !== undefined
                    ? { reasoningEffort: overrides.reasoningEffort }
                    : thread.reasoningEffort !== undefined
                      ? { reasoningEffort: thread.reasoningEffort }
                      : {}),
                ...(overrides?.approvalProfile !== undefined
                    ? { approvalProfile: overrides.approvalProfile }
                    : thread.approvalProfile !== undefined
                      ? { approvalProfile: thread.approvalProfile }
                      : {}),
                startedAt: now,
            };
            const queue = this.#queuedTurnsByThread.get(thread.id) ?? [];
            queue.push({
                turn: queuedTurn,
                abortEpoch: this.#getAbortEpoch(thread.id),
                ...(overrides !== undefined ? { overrides } : {}),
                ...(cmd.attachments !== undefined ? { attachments: cmd.attachments } : {}),
            });
            this.#queuedTurnsByThread.set(thread.id, queue);
            this.store.appendEvent({ type: "turn.queued", turn: queuedTurn }, scope);

            const result: JsonValue = {
                threadId: thread.id,
                turnId,
                acceptedMode: mode,
                status: "queued",
            };
            if (cmd.idempotencyKey) {
                this.store.setIdempotentResult(cmd.idempotencyKey, result);
            }
            return result;
        }

        if (isBusy && mode === "interrupt") {
            await this.#handleThreadAbort(thread.id);
        }

        // Apply optional per-send overrides immediately for a turn starting now
        if (overrides !== undefined) {
            thread = this.#applyThreadSendOverrides(thread, overrides);
        }

        const epoch = this.#getAbortEpoch(thread.id);
        this.#busyThreads.add(thread.id);

        const turn: TurnRecord = {
            id: turnId,
            threadId: thread.id,
            state: "queued",
            inputText: cmd.message,
            mode,
            ...(thread.reasoningEffort !== undefined
                ? { reasoningEffort: thread.reasoningEffort }
                : {}),
            ...(thread.approvalProfile !== undefined
                ? { approvalProfile: thread.approvalProfile }
                : {}),
            startedAt: now,
        };

        this.store.appendEvent({ type: "turn.started", turn }, scope);
        this.store.appendEvent(
            {
                type: "item.appended",
                item: {
                    kind: "user_message",
                    id: `user:${turnId}`,
                    threadId: thread.id,
                    turnId,
                    seq: this.store.nextItemSeq(thread.id),
                    text: cmd.message,
                    ...(cmd.attachments ? { attachments: cmd.attachments } : {}),
                    createdAt: now,
                },
            },
            scope,
        );

        // Schedule asynchronous execution on the per-thread "driver" lane (INV-4)
        void this.effects
            .enqueue("driver", thread.id, async () => {
                await this.#executeTurn(
                    thread.id,
                    turnId,
                    cmd.message,
                    mode,
                    epoch,
                    cmd.attachments,
                );
            })
            .catch(() => undefined);

        const result: JsonValue = {
            threadId: thread.id,
            turnId,
            acceptedMode: mode,
            status: "queued",
        };
        if (cmd.idempotencyKey) {
            this.store.setIdempotentResult(cmd.idempotencyKey, result);
        }
        return result;
    }

    #handleCancelQueuedTurn(threadId: string, turnId: string): JsonValue {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const queue = this.#queuedTurnsByThread.get(threadId);
        const index = queue?.findIndex((entry) => entry.turn.id === turnId) ?? -1;
        if (!queue || index === -1) {
            throw new OrchestratorError(
                "turn.not_found",
                `Queued turn "${turnId}" not found on thread "${threadId}".`,
            );
        }
        queue.splice(index, 1);
        if (queue.length === 0) {
            this.#queuedTurnsByThread.delete(threadId);
        }
        this.store.appendEvent(
            {
                type: "turn.dequeued",
                threadId,
                turnId,
                reason: "cancelled",
            },
            { projectId: thread.projectId, sid: thread.sid, threadId },
        );
        return { threadId, turnId, cancelled: true };
    }

    #handleEditQueuedTurn(threadId: string, turnId: string, message: string): JsonValue {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const queue = this.#queuedTurnsByThread.get(threadId);
        const entry = queue?.find((item) => item.turn.id === turnId);
        if (!entry) {
            throw new OrchestratorError(
                "turn.not_found",
                `Queued turn "${turnId}" not found on thread "${threadId}".`,
            );
        }
        entry.turn = {
            ...entry.turn,
            inputText: message,
        };
        this.store.appendEvent(
            {
                type: "turn.dequeued",
                threadId,
                turnId,
                reason: "edited",
                newInputText: message,
            },
            { projectId: thread.projectId, sid: thread.sid, threadId },
        );
        return { threadId, turnId, edited: true };
    }

    async #handleThreadAbort(threadId: string): Promise<JsonValue> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        // B-4: increment abortEpoch and cancel all queued turns BEFORE aborting active controller
        this.#bumpAbortEpoch(threadId);
        this.#cancelQueuedTurnsForThread(thread);

        const controller = this.#activeTurnControllers.get(threadId);
        if (controller) {
            controller.abort();
        }
        const driver = this.registry.get(thread.driverKind);
        if (driver?.abort) {
            await driver.abort(threadId).catch(() => undefined);
        }
        return { threadId, aborted: true };
    }

    async #handleThreadTerminate(threadId: string, reason?: string): Promise<JsonValue> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        await this.#handleThreadAbort(threadId);
        this.bridge.revokeThreadScopes(threadId);
        this.approvals.clearThreadSessionApprovals(threadId);
        this.#autoWakeupCounts.delete(threadId);
        await this.#cleanupThreadWorktree(thread);
        this.store.appendEvent(
            {
                type: "thread.terminated",
                threadId: thread.id,
                path: thread.path,
                ...(reason !== undefined ? { reason } : {}),
            },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return { threadId, terminated: true };
    }

    async #handleThreadRollback(threadId: string, turnId: string): Promise<JsonValue> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }

        const driverConfig = this.#resolveDriverConfig(thread.driverInstanceId);
        const driver = this.registry.require(driverConfig.driver);

        // Honest capability invariant (INV-5): check BEFORE touching VCS or state!
        assertCapabilities(driver, ["rollbackConversation"]);

        // B-4: ensure no active or queued turns race with rollback
        if (
            this.#busyThreads.has(threadId) ||
            this.#activeTurnControllers.has(threadId) ||
            (this.#queuedTurnsByThread.get(threadId)?.length ?? 0) > 0
        ) {
            await this.#handleThreadAbort(threadId);
            await this.effects.drain("driver", threadId);
        }

        // Wait for any in-flight VCS checkpoints on this thread before restoring
        await this.effects.drain("vcs", threadId);

        const targetTurn = this.store.getTurn(turnId);
        if (!targetTurn || targetTurn.threadId !== threadId) {
            throw new OrchestratorError(
                "turn.not_found",
                `Turn "${turnId}" not found on thread "${threadId}".`,
            );
        }

        if (driver.rollbackConversation) {
            const ok = await driver.rollbackConversation(driverConfig, thread, turnId);
            if (!ok) {
                throw new DriverCapabilityError(driver.kind, ["rollbackConversation"]);
            }
        }

        let vcsRestored = false;
        const workPath = thread.target.worktree?.path ?? thread.target.path;
        if (targetTurn.checkpointRef) {
            if (workPath && (thread.target.instance === "local" || thread.target.instance === "")) {
                vcsRestored = await this.vcs.restoreCheckpoint(workPath, targetTurn.checkpointRef);
            }
        }

        const scope = { projectId: thread.projectId, sid: thread.sid, threadId };
        const { removedTurnIds, removedItemIds } = this.store.computeRollbackDelta(
            threadId,
            turnId,
        );

        // Emit authoritative thread.rolled_back event (which also projects the SQLite rollback)
        this.store.appendEvent(
            {
                type: "thread.rolled_back",
                threadId,
                targetTurnId: turnId,
                removedTurnIds,
                removedItemIds,
            },
            scope,
        );

        // Clear session approval cache for rolled-back thread (B-4)
        this.approvals.clearThreadSessionApprovals(threadId);

        const refreshed = this.store.getThread(threadId);
        if (refreshed) {
            this.store.appendEvent({ type: "thread.updated", thread: refreshed }, scope);
        }

        if (workPath && (thread.target.instance === "local" || thread.target.instance === "")) {
            const files = await this.vcs.getWorkingDiff(workPath).catch(() => []);
            this.store.appendEvent({ type: "diff.updated", threadId, files }, scope);
        }

        this.store.appendEvent(
            {
                type: "item.appended",
                item: {
                    kind: "system_notice",
                    id: `notice:rollback:${randomUUID()}`,
                    threadId,
                    turnId,
                    seq: this.store.nextItemSeq(threadId),
                    level: "info",
                    text: `Rolled back thread to turn ${turnId}${vcsRestored ? " (VCS checkpoint restored)" : ""}.`,
                    createdAt: new Date().toISOString(),
                },
            },
            scope,
        );

        return { threadId, turnId, vcsRestored, removedTurnIds, removedItemIds };
    }

    #handleThreadSwitchDriver(
        threadId: string,
        driverInstanceId: string,
        model?: string,
    ): JsonValue {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const config = this.#resolveDriverConfig(driverInstanceId);
        const kindChanged = config.driver !== thread.driverKind;
        const updated: ThreadRecord = {
            ...thread,
            driverInstanceId: config.id,
            driverKind: config.driver,
            model: model ?? config.model ?? (kindChanged ? undefined : thread.model),
            ...(kindChanged ? { externalSessionId: undefined } : {}),
            updatedAt: new Date().toISOString(),
        };
        this.store.appendEvent(
            { type: "thread.updated", thread: updated },
            { projectId: updated.projectId, sid: updated.sid, threadId: updated.id },
        );
        return {
            threadId: updated.id,
            driverInstanceId: updated.driverInstanceId,
            driverKind: updated.driverKind,
        };
    }

    async #handleDiffRefresh(threadId: string): Promise<JsonValue> {
        const thread = this.store.getThread(threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${threadId}" not found.`);
        }
        const workPath = thread.target.worktree?.path ?? thread.target.path;
        const files =
            workPath && (thread.target.instance === "local" || thread.target.instance === "")
                ? await this.vcs.getWorkingDiff(workPath).catch(() => [])
                : [];
        this.store.appendEvent(
            { type: "diff.updated", threadId: thread.id, files },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return { threadId: thread.id, fileCount: files.length };
    }

    async #handleDiffAddComment(
        cmd: Extract<HarnessCommand, { type: "diff.add_comment" }>,
    ): Promise<JsonValue> {
        const thread = this.store.getThread(cmd.threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${cmd.threadId}" not found.`);
        }
        const comment: DiffCommentRecord = {
            id: randomUUID(),
            threadId: thread.id,
            filePath: cmd.filePath,
            line: cmd.line,
            body: cmd.body,
            resolved: false,
            createdAt: new Date().toISOString(),
        };
        this.store.appendEvent(
            { type: "diff.comment_added", comment },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );

        if (cmd.sendToAgent) {
            await this.#handleThreadSend(
                {
                    type: "thread.send",
                    threadId: thread.id,
                    message: `[Diff Review Comment on ${cmd.filePath}:${cmd.line}]\n${cmd.body}`,
                    mode: "followUp",
                },
                false,
            );
        }

        return { commentId: comment.id };
    }

    #handleDiffResolveComment(
        cmd: Extract<HarnessCommand, { type: "diff.resolve_comment" }>,
    ): JsonValue {
        const thread = this.store.getThread(cmd.threadId);
        if (!thread) {
            throw new OrchestratorError("thread.not_found", `Thread "${cmd.threadId}" not found.`);
        }
        this.store.appendEvent(
            {
                type: "diff.comment_resolved",
                threadId: thread.id,
                commentId: cmd.commentId,
                resolved: cmd.resolved,
            },
            { projectId: thread.projectId, sid: thread.sid, threadId: thread.id },
        );
        return { threadId: thread.id, commentId: cmd.commentId, resolved: cmd.resolved };
    }

    // ---- Turn Execution Pipeline (Driver Lane) ----

    #getAbortEpoch(threadId: string): number {
        return this.#abortEpochs.get(threadId) ?? 0;
    }

    #bumpAbortEpoch(threadId: string): number {
        const next = this.#getAbortEpoch(threadId) + 1;
        this.#abortEpochs.set(threadId, next);
        return next;
    }

    #cancelQueuedTurnsForThread(thread: ThreadRecord): void {
        const queue = this.#queuedTurnsByThread.get(thread.id);
        if (!queue || queue.length === 0) return;
        this.#queuedTurnsByThread.delete(thread.id);
        const scope = { projectId: thread.projectId, sid: thread.sid, threadId: thread.id };
        for (const entry of queue) {
            this.store.appendEvent(
                {
                    type: "turn.dequeued",
                    threadId: thread.id,
                    turnId: entry.turn.id,
                    reason: "cancelled",
                },
                scope,
            );
        }
    }

    #applyThreadSendOverrides(thread: ThreadRecord, overrides: QueuedTurnOverrides): ThreadRecord {
        const nextDriver =
            overrides.driverInstanceId !== undefined
                ? this.#resolveDriverConfig(overrides.driverInstanceId)
                : this.#resolveDriverConfig(thread.driverInstanceId);
        const switchedDriverKind = nextDriver.driver !== thread.driverKind;
        const updated: ThreadRecord = {
            ...thread,
            driverInstanceId: nextDriver.id,
            driverKind: nextDriver.driver,
            model: overrides.model ?? (switchedDriverKind ? nextDriver.model : thread.model),
            executionMode: overrides.executionMode ?? thread.executionMode,
            ...(overrides.reasoningEffort !== undefined
                ? { reasoningEffort: overrides.reasoningEffort }
                : {}),
            ...(overrides.approvalProfile !== undefined
                ? { approvalProfile: overrides.approvalProfile }
                : {}),
            ...(switchedDriverKind ? { externalSessionId: undefined } : {}),
            updatedAt: new Date().toISOString(),
        };
        this.store.appendEvent(
            { type: "thread.updated", thread: updated },
            { projectId: updated.projectId, sid: updated.sid, threadId: updated.id },
        );
        return updated;
    }

    async #cleanupThreadWorktree(thread: ThreadRecord): Promise<void> {
        if (
            thread.target.worktree &&
            (thread.target.instance === "local" || thread.target.instance === "")
        ) {
            await this.vcs
                .removeWorktree(
                    thread.target.path,
                    thread.target.worktree.path,
                    thread.target.worktree.branch,
                )
                .catch(() => undefined);
        }
    }

    async #executeTurn(
        threadId: string,
        turnId: string,
        inputText: string,
        mode: InteractMode,
        epoch: number,
        attachments?: readonly (AttachmentRecord | AttachmentRef)[],
    ): Promise<void> {
        // B-4: abortEpoch guard before starting
        if (this.#getAbortEpoch(threadId) !== epoch) {
            this.#drainNextQueuedTurnOrIdle(threadId, epoch);
            return;
        }

        const thread = this.store.getThread(threadId);
        if (!thread || thread.lifecycle !== "alive") {
            this.#busyThreads.delete(threadId);
            return;
        }

        const project = this.store.getProject(thread.projectId);
        const driverConfig = this.#resolveDriverConfig(thread.driverInstanceId);
        const driver: EngineDriver = this.registry.require(driverConfig.driver);
        const eventScope = {
            projectId: thread.projectId,
            sid: thread.sid,
            threadId: thread.id,
        };

        const abortController = new AbortController();
        this.#activeTurnControllers.set(threadId, abortController);

        let controlSession: ControlBridgeSession | undefined;
        let issuedScopeToken: string | undefined;

        try {
            // Honest executionMode check: devshell-strict requires disableBuiltinTools
            if (
                thread.executionMode === "devshell-strict" &&
                !driver.capabilities.disableBuiltinTools
            ) {
                throw new DriverCapabilityError(driver.kind, ["disableBuiltinTools"]);
            }

            this.store.appendEvent(
                {
                    type: "turn.state_changed",
                    threadId,
                    turnId,
                    state: "starting",
                },
                eventScope,
            );

            const effectivePolicy = this.getEffectivePermissionPolicy(thread);
            const workPath = thread.target.worktree?.path ?? thread.target.path;
            const primaryInstance =
                thread.target.instance === "" ? "local" : thread.target.instance;

            // Optional Control IPC workspace session for DevShell Bridge tools
            let toolSurface: BridgeToolSurface | undefined;
            if (this.#controlClient && this.#controlClient.isConnected()) {
                try {
                    controlSession = await this.#controlClient.openWorkspaceSession({
                        instance:
                            thread.target.instance === "local" ? undefined : thread.target.instance,
                        workspace: workPath,
                        signal: abortController.signal,
                    });
                    toolSurface = new BridgeToolSurface({
                        client: this.#controlClient,
                        session: controlSession,
                        executionMode: effectivePolicy.boundary.executionMode,
                        excludeLocalBuiltins:
                            effectivePolicy.boundary.executionMode === "local-hybrid" &&
                            driver.kind !== "native",
                        // B-5: forward effective CapabilityBoundary allowedInstances
                        ...(effectivePolicy.boundary.allowedInstances !== undefined
                            ? { allowedInstances: effectivePolicy.boundary.allowedInstances }
                            : {}),
                    });
                } catch (error) {
                    if (!isControlOfflineError(error)) {
                        // Degrade gracefully if session fails while standalone
                        controlSession = undefined;
                    }
                }
            }

            const parsedPath = parseAgentPath(thread.path);
            const currentDepth = Math.max(0, parsedPath.segments.length - 1);
            const scopeGrant: BridgeScopeGrant = {
                threadId: thread.id,
                sid: thread.sid,
                selfPath: thread.path,
                ...(thread.parentThreadId !== undefined
                    ? { parentThreadId: thread.parentThreadId }
                    : {}),
                ...(thread.parentPath !== undefined ? { parentPath: thread.parentPath } : {}),
                projectId: thread.projectId,
                executionMode: effectivePolicy.boundary.executionMode,
                approvalProfile: effectivePolicy.approvalProfile,
                policy: effectivePolicy,
                workspacePath: workPath,
                primaryInstance,
                ...(effectivePolicy.boundary.allowedInstances !== undefined
                    ? { allowedInstances: effectivePolicy.boundary.allowedInstances }
                    : {}),
                allowedSessions: [],
                maxDepth: currentDepth + effectivePolicy.boundary.maxDepth,
                currentDepth,
                canSpawn:
                    effectivePolicy.boundary.canSpawn && effectivePolicy.boundary.maxDepth > 0,
                ...(toolSurface !== undefined ? { toolSurface } : {}),
            };
            const issued = this.bridge.issueScope(scopeGrant);
            issuedScopeToken = issued.token;

            const directToolExecutor = this.bridge.createDirectToolExecutor(scopeGrant);
            const mcpBridge: DriverMcpInjection | undefined =
                driver.capabilities.mcpInjection && this.#bridgeEndpointUrl
                    ? {
                          endpointUrl: this.#bridgeEndpointUrl,
                          bearerToken: issued.token,
                          serverName: "devshell-harness",
                      }
                    : undefined;

            const history = this.store.listItems(threadId);
            const memorySnippets = [
                ...this.store.searchMemories({
                    scope: "project",
                    projectId: thread.projectId,
                    limit: 10,
                }),
                ...this.store.searchMemories({ scope: "global", limit: 5 }),
            ];

            this.store.appendEvent(
                {
                    type: "turn.state_changed",
                    threadId,
                    turnId,
                    state: "running",
                },
                eventScope,
            );

            const createdItems = new Set<string>();
            const toolCallItemIds = new Map<string, string>();
            const streamingItemIds = new Set<string>();

            const emitDriverEvent = (ev: DriverTurnEvent): void => {
                const now = new Date().toISOString();
                switch (ev.type) {
                    case "startup_phase":
                        return;

                    case "available_commands": {
                        this.#threadAvailableCommands.set(threadId, [...ev.commands]);
                        return;
                    }

                    case "thinking_delta": {
                        if (!createdItems.has(ev.itemId)) {
                            createdItems.add(ev.itemId);
                            streamingItemIds.add(ev.itemId);
                            this.store.appendEvent(
                                {
                                    type: "item.appended",
                                    item: {
                                        kind: "thinking",
                                        id: ev.itemId,
                                        threadId,
                                        turnId,
                                        seq: this.store.nextItemSeq(threadId),
                                        text: ev.delta,
                                        streaming: true,
                                        createdAt: now,
                                    },
                                },
                                eventScope,
                            );
                        } else {
                            this.store.appendEvent(
                                {
                                    type: "item.delta",
                                    threadId,
                                    turnId,
                                    itemId: ev.itemId,
                                    field: "text",
                                    delta: ev.delta,
                                    streaming: true,
                                },
                                eventScope,
                            );
                        }
                        return;
                    }

                    case "assistant_delta": {
                        if (!createdItems.has(ev.itemId)) {
                            createdItems.add(ev.itemId);
                            streamingItemIds.add(ev.itemId);
                            this.store.appendEvent(
                                {
                                    type: "item.appended",
                                    item: {
                                        kind: "assistant_message",
                                        id: ev.itemId,
                                        threadId,
                                        turnId,
                                        seq: this.store.nextItemSeq(threadId),
                                        text: ev.delta,
                                        streaming: true,
                                        createdAt: now,
                                    },
                                },
                                eventScope,
                            );
                        } else {
                            this.store.appendEvent(
                                {
                                    type: "item.delta",
                                    threadId,
                                    turnId,
                                    itemId: ev.itemId,
                                    field: "text",
                                    delta: ev.delta,
                                    streaming: true,
                                },
                                eventScope,
                            );
                        }
                        return;
                    }

                    case "tool_start": {
                        const itemId = `tool:${turnId}:${ev.callId}`;
                        toolCallItemIds.set(ev.callId, itemId);
                        createdItems.add(itemId);
                        const item: ToolCallStepItem = {
                            kind: "tool_call",
                            id: itemId,
                            threadId,
                            turnId,
                            seq: this.store.nextItemSeq(threadId),
                            callId: ev.callId,
                            toolName: ev.toolName,
                            source: ev.source,
                            input: ev.input,
                            status: "running",
                            createdAt: now,
                        };
                        this.store.appendEvent({ type: "item.appended", item }, eventScope);
                        return;
                    }

                    case "tool_progress": {
                        const itemId = toolCallItemIds.get(ev.callId);
                        if (!itemId) return;
                        this.store.appendEvent(
                            {
                                type: "item.delta",
                                threadId,
                                turnId,
                                itemId,
                                field: "output",
                                delta: ev.chunk,
                            },
                            eventScope,
                        );
                        return;
                    }

                    case "tool_end": {
                        const itemId = toolCallItemIds.get(ev.callId);
                        if (!itemId) return;
                        this.store.appendEvent(
                            {
                                type: "item.delta",
                                threadId,
                                turnId,
                                itemId,
                                field: ev.error ? "error" : "output",
                                ...(ev.output !== undefined ? { delta: ev.output } : {}),
                                status: ev.error ? "failed" : "completed",
                                ...(ev.error !== undefined ? { error: ev.error } : {}),
                                ...(ev.durationMs !== undefined
                                    ? { durationMs: ev.durationMs }
                                    : {}),
                            },
                            eventScope,
                        );
                        return;
                    }

                    case "external_session": {
                        const latest = this.store.getThread(threadId);
                        if (latest && latest.externalSessionId !== ev.externalSessionId) {
                            this.store.appendEvent(
                                {
                                    type: "thread.updated",
                                    thread: {
                                        ...latest,
                                        externalSessionId: ev.externalSessionId,
                                        updatedAt: now,
                                    },
                                },
                                eventScope,
                            );
                        }
                        return;
                    }

                    case "token_usage":
                        return;

                    case "notice": {
                        this.store.appendEvent(
                            {
                                type: "item.appended",
                                item: {
                                    kind: "system_notice",
                                    id: `notice:${randomUUID()}`,
                                    threadId,
                                    turnId,
                                    seq: this.store.nextItemSeq(threadId),
                                    level: ev.level,
                                    text: ev.text,
                                    createdAt: now,
                                },
                            },
                            eventScope,
                        );
                        return;
                    }
                }
            };

            const latestThread = this.store.getThread(threadId) ?? thread;
            const normalizedAttachments = normalizeAttachments(attachments);
            const result = await driver.runTurn(driverConfig, {
                thread: latestThread,
                turnId,
                inputText,
                mode,
                approvalProfile: effectivePolicy.approvalProfile,
                ...(latestThread.reasoningEffort !== undefined
                    ? { reasoningEffort: latestThread.reasoningEffort }
                    : {}),
                capabilityBoundary: effectivePolicy.boundary,
                ...(normalizedAttachments !== undefined
                    ? { attachments: normalizedAttachments }
                    : {}),
                history,
                memorySnippets,
                ...(project?.instructions !== undefined
                    ? { projectInstructions: project.instructions }
                    : {}),
                ...(mcpBridge !== undefined ? { mcpBridge } : {}),
                toolExecutor: directToolExecutor,
                requestApproval: async (req) =>
                    await this.approvals.requestApproval({
                        threadId,
                        threadPath: latestThread.path,
                        turnId,
                        source: req.source,
                        toolName: req.toolName,
                        summary: req.summary,
                        input: req.input,
                        signal: abortController.signal,
                    }),
                emit: emitDriverEvent,
                signal: abortController.signal,
            });

            // Close streaming flags on any streamed assistant/thinking items
            for (const itemId of streamingItemIds) {
                this.store.appendEvent(
                    {
                        type: "item.delta",
                        threadId,
                        turnId,
                        itemId,
                        field: "status",
                        streaming: false,
                    },
                    eventScope,
                );
            }

            if (result.externalSessionId) {
                const current = this.store.getThread(threadId);
                if (current && current.externalSessionId !== result.externalSessionId) {
                    this.store.appendEvent(
                        {
                            type: "thread.updated",
                            thread: {
                                ...current,
                                externalSessionId: result.externalSessionId,
                                updatedAt: new Date().toISOString(),
                            },
                        },
                        eventScope,
                    );
                }
            }

            const existingTurn = this.store.getTurn(turnId);
            const finalState: RunState =
                abortController.signal.aborted || result.status === "aborted"
                    ? "aborted"
                    : result.status === "completed"
                      ? "completed"
                      : "failed";
            const finishedAt = new Date().toISOString();
            const completedTurn: TurnRecord = {
                id: turnId,
                threadId,
                state: finalState,
                inputText,
                mode,
                ...(existingTurn?.reasoningEffort !== undefined
                    ? { reasoningEffort: existingTurn.reasoningEffort }
                    : {}),
                ...(existingTurn?.approvalProfile !== undefined
                    ? { approvalProfile: existingTurn.approvalProfile }
                    : {}),
                ...(existingTurn?.checkpointRef !== undefined
                    ? { checkpointRef: existingTurn.checkpointRef }
                    : {}),
                ...(result.error !== undefined ? { error: result.error } : {}),
                ...(result.tokenUsage !== undefined ? { tokenUsage: result.tokenUsage } : {}),
                startedAt: existingTurn?.startedAt ?? finishedAt,
                finishedAt,
            };
            this.store.appendEvent({ type: "turn.completed", turn: completedTurn }, eventScope);

            // Enqueue VCS hidden ref checkpoint + diff.updated asynchronously (INV-4)
            if (
                finalState === "completed" &&
                workPath &&
                (latestThread.target.instance === "local" || latestThread.target.instance === "")
            ) {
                void this.effects
                    .enqueue("vcs", threadId, async () => {
                        const checkpointRef = await this.vcs.captureCheckpoint(
                            workPath,
                            threadId,
                            turnId,
                        );
                        if (checkpointRef) {
                            this.store.appendEvent(
                                {
                                    type: "checkpoint.recorded",
                                    threadId,
                                    turnId,
                                    checkpointRef,
                                },
                                eventScope,
                            );
                        }
                        const diff = await this.vcs.getWorkingDiff(workPath);
                        this.store.appendEvent(
                            { type: "diff.updated", threadId, files: diff },
                            eventScope,
                        );
                        if (diff.length > 0) {
                            this.store.appendEvent(
                                {
                                    type: "item.appended",
                                    item: {
                                        kind: "diff_summary",
                                        id: `diff:${turnId}`,
                                        threadId,
                                        turnId,
                                        seq: this.store.nextItemSeq(threadId),
                                        files: diff.map((f) => ({
                                            path: f.path,
                                            additions: f.additions,
                                            deletions: f.deletions,
                                            patch: f.patch,
                                        })),
                                        ...(checkpointRef !== undefined ? { checkpointRef } : {}),
                                        createdAt: new Date().toISOString(),
                                    },
                                },
                                eventScope,
                            );
                        }
                    })
                    .catch(() => undefined);
            }

            // Reactive Wakeup to parent thread when child finishes or fails (only if not aborted/terminated)
            const currentThreadAfter = this.store.getThread(threadId);
            if (
                this.#getAbortEpoch(threadId) === epoch &&
                currentThreadAfter?.lifecycle === "alive" &&
                latestThread.parentThreadId &&
                (finalState === "completed" || finalState === "failed")
            ) {
                const summary =
                    finalState === "completed"
                        ? result.assistantText?.slice(0, 600) || "Child turn completed."
                        : `Child failed: ${result.error ?? "unknown error"}`;
                this.#scheduleParentWakeup(
                    latestThread.parentThreadId,
                    latestThread.path,
                    finalState === "completed" ? "completed" : "failed",
                    summary,
                );
            }
        } catch (error: unknown) {
            const wasAborted = abortController.signal.aborted;
            const message = error instanceof Error ? error.message : String(error);
            const existingTurn = this.store.getTurn(turnId);
            const finishedAt = new Date().toISOString();
            const terminalTurn: TurnRecord = {
                id: turnId,
                threadId,
                state: wasAborted ? "aborted" : "failed",
                inputText,
                mode,
                ...(existingTurn?.reasoningEffort !== undefined
                    ? { reasoningEffort: existingTurn.reasoningEffort }
                    : {}),
                ...(existingTurn?.approvalProfile !== undefined
                    ? { approvalProfile: existingTurn.approvalProfile }
                    : {}),
                ...(!wasAborted ? { error: message } : {}),
                startedAt: existingTurn?.startedAt ?? finishedAt,
                finishedAt,
            };
            this.store.appendEvent({ type: "turn.completed", turn: terminalTurn }, eventScope);

            // B-4 / B-10: do not trigger failure wakeup when turn was intentionally aborted or terminated
            const latest = this.store.getThread(threadId);
            if (
                !wasAborted &&
                this.#getAbortEpoch(threadId) === epoch &&
                latest?.lifecycle === "alive" &&
                latest.parentThreadId
            ) {
                this.#scheduleParentWakeup(
                    latest.parentThreadId,
                    latest.path,
                    "failed",
                    `Child failed: ${message}`,
                );
            }
        } finally {
            if (!abortController.signal.aborted) {
                abortController.abort();
            }
            if (this.#activeTurnControllers.get(threadId) === abortController) {
                this.#activeTurnControllers.delete(threadId);
            }
            if (issuedScopeToken) {
                this.bridge.revokeScope(issuedScopeToken);
            }
            if (controlSession) {
                await controlSession.close().catch(() => undefined);
            }
            this.#drainNextQueuedTurnOrIdle(threadId, epoch);
        }
    }

    #drainNextQueuedTurnOrIdle(threadId: string, finishedEpoch: number): void {
        const thread = this.store.getThread(threadId);
        const queue = this.#queuedTurnsByThread.get(threadId);
        if (
            !thread ||
            thread.lifecycle !== "alive" ||
            this.#getAbortEpoch(threadId) !== finishedEpoch ||
            !queue ||
            queue.length === 0
        ) {
            this.#busyThreads.delete(threadId);
            return;
        }

        const next = queue.shift()!;
        if (queue.length === 0) {
            this.#queuedTurnsByThread.delete(threadId);
        }

        const scope = { projectId: thread.projectId, sid: thread.sid, threadId: thread.id };
        this.store.appendEvent(
            {
                type: "turn.dequeued",
                threadId: thread.id,
                turnId: next.turn.id,
                reason: "started",
            },
            scope,
        );

        let updatedThread = thread;
        if (next.overrides !== undefined) {
            updatedThread = this.#applyThreadSendOverrides(thread, next.overrides);
        }

        const now = new Date().toISOString();
        const startedTurn: TurnRecord = {
            ...next.turn,
            state: "queued",
            ...(updatedThread.reasoningEffort !== undefined
                ? { reasoningEffort: updatedThread.reasoningEffort }
                : {}),
            ...(updatedThread.approvalProfile !== undefined
                ? { approvalProfile: updatedThread.approvalProfile }
                : {}),
            startedAt: now,
        };

        this.store.appendEvent({ type: "turn.started", turn: startedTurn }, scope);
        this.store.appendEvent(
            {
                type: "item.appended",
                item: {
                    kind: "user_message",
                    id: `user:${startedTurn.id}`,
                    threadId: updatedThread.id,
                    turnId: startedTurn.id,
                    seq: this.store.nextItemSeq(updatedThread.id),
                    text: startedTurn.inputText,
                    ...(next.attachments ? { attachments: next.attachments } : {}),
                    createdAt: now,
                },
            },
            scope,
        );

        void this.effects
            .enqueue("driver", updatedThread.id, async () => {
                await this.#executeTurn(
                    updatedThread.id,
                    startedTurn.id,
                    startedTurn.inputText,
                    startedTurn.mode,
                    next.abortEpoch,
                    next.attachments,
                );
            })
            .catch(() => undefined);
    }

    // ---- Reactive Wakeup ----

    #scheduleParentWakeup(
        parentThreadId: string,
        childPath: string,
        eventKind: "completed" | "failed" | "message",
        summary: string,
    ): void {
        const parent = this.store.getThread(parentThreadId);
        if (!parent || parent.lifecycle !== "alive") {
            return;
        }

        const now = new Date().toISOString();
        const eventScope = {
            projectId: parent.projectId,
            sid: parent.sid,
            threadId: parent.id,
        };

        this.store.appendEvent(
            {
                type: "item.appended",
                item: {
                    kind: "agent_event",
                    id: `agent-event:${randomUUID()}`,
                    threadId: parent.id,
                    turnId: parent.lastTurnId ?? "wakeup",
                    seq: this.store.nextItemSeq(parent.id),
                    targetPath: childPath,
                    eventKind,
                    summary,
                    createdAt: now,
                },
            },
            eventScope,
        );

        const parentPolicy = this.getEffectivePermissionPolicy(parent);
        const maxWakeups = parentPolicy.boundary.maxAutoWakeups ?? this.#maxAutoWakeups;
        const count = this.#autoWakeupCounts.get(parentThreadId) ?? 0;
        if (count >= maxWakeups) {
            this.store.appendEvent(
                {
                    type: "item.appended",
                    item: {
                        kind: "system_notice",
                        id: `notice:wakeup-limit:${randomUUID()}`,
                        threadId: parent.id,
                        seq: this.store.nextItemSeq(parent.id),
                        level: "warning",
                        text: `Auto-wakeup limit (${maxWakeups}) reached for ${parent.path}; manual intervention required.`,
                        createdAt: now,
                    },
                },
                eventScope,
            );
            return;
        }
        this.#autoWakeupCounts.set(parentThreadId, count + 1);

        const wakeupMessage = `[Reactive Wakeup from ${childPath} (${eventKind})]\n${summary}`;

        void this.effects
            .enqueue("wakeup", parentThreadId, async () => {
                const currentParent = this.store.getThread(parentThreadId);
                if (!currentParent || currentParent.lifecycle !== "alive") {
                    return;
                }
                const driver = this.registry.get(currentParent.driverKind);
                const parentActive = this.#activeTurnControllers.has(parentThreadId);
                if (parentActive && driver?.capabilities.steer) {
                    await this.#handleThreadSend(
                        {
                            type: "thread.send",
                            threadId: parentThreadId,
                            message: wakeupMessage,
                            mode: "steer",
                        },
                        true,
                    );
                } else {
                    await this.#handleThreadSend(
                        {
                            type: "thread.send",
                            threadId: parentThreadId,
                            message: wakeupMessage,
                            mode: "followUp",
                        },
                        true,
                    );
                }
            })
            .catch(() => undefined);
    }

    // ---- Scoped Bridge Callbacks ----

    async #bridgeSpawnAgent(
        scope: BridgeScopeGrant,
        input: AgentSpawnInput,
    ): Promise<AgentSpawnResult> {
        const parentThread = this.store.getThread(scope.threadId);
        if (!parentThread) {
            throw new OrchestratorError(
                "thread.not_found",
                `Parent thread "${scope.threadId}" not found.`,
            );
        }

        // B-5: Monotonic child capability & permission attenuation (zero privilege escalation!)
        const parentPolicy = this.getEffectivePermissionPolicy(parentThread);
        if (!parentPolicy.boundary.canSpawn || parentPolicy.boundary.maxDepth <= 0) {
            throw new OrchestratorError(
                "agent.spawn_forbidden",
                "Agent spawning is disabled or maxDepth reached.",
            );
        }

        let driverInstanceId = input.driverInstanceId;
        if (!driverInstanceId && input.driver) {
            const matching = this.store
                .listDriverConfigs()
                .find((cfg) => cfg.driver === input.driver && cfg.enabled);
            const fallback = this.store
                .listDriverConfigs()
                .find((cfg) => cfg.driver === input.driver);
            driverInstanceId = matching?.id ?? fallback?.id;
        }

        const resolvedDriver = this.#resolveDriverConfig(
            driverInstanceId ?? parentThread.driverInstanceId,
        );
        if (
            parentPolicy.boundary.allowedDrivers !== undefined &&
            !parentPolicy.boundary.allowedDrivers.includes(resolvedDriver.driver)
        ) {
            throw new OrchestratorError(
                "agent.driver_forbidden",
                `Driver "${resolvedDriver.driver}" is not permitted by parent capability boundary.`,
            );
        }

        const childPolicy = attenuatePermissionPolicy(parentPolicy, {
            ...(input.approvalProfile !== undefined
                ? { approvalProfile: input.approvalProfile }
                : {}),
            boundary: {
                ...(input.executionMode !== undefined
                    ? { executionMode: input.executionMode }
                    : {}),
            },
        });

        const createdRaw = await this.#handleThreadCreate({
            type: "thread.create",
            projectId: scope.projectId,
            parentThreadId: scope.threadId,
            name: input.name,
            title: input.name,
            origin: "agent",
            driverInstanceId: resolvedDriver.id,
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
            executionMode: childPolicy.boundary.executionMode,
            approvalProfile: childPolicy.approvalProfile,
            ...(input.reasoningEffort !== undefined
                ? { reasoningEffort: input.reasoningEffort }
                : {}),
            capabilityBoundary: childPolicy.boundary,
        });

        const created = createdRaw as { threadId: string; path: string };
        const child = this.store.getThread(created.threadId);
        if (!child) {
            throw new Error(`Spawned child thread "${created.threadId}" could not be loaded.`);
        }

        // Optional fork: copy compact summary of parent items as initial context
        if (input.fork) {
            const parentItems = this.store.listItems(scope.threadId);
            const now = new Date().toISOString();
            for (const parentItem of parentItems.slice(-20)) {
                if (parentItem.kind === "user_message" || parentItem.kind === "assistant_message") {
                    const cloned: StepItem = {
                        ...parentItem,
                        id: `fork:${randomUUID()}`,
                        threadId: child.id,
                        seq: this.store.nextItemSeq(child.id),
                        createdAt: now,
                    };
                    this.store.appendEvent(
                        { type: "item.appended", item: cloned },
                        { projectId: child.projectId, sid: child.sid, threadId: child.id },
                    );
                }
            }
        }

        // Record spawn agent_event on caller thread
        const caller = this.store.getThread(scope.threadId);
        if (caller) {
            this.store.appendEvent(
                {
                    type: "item.appended",
                    item: {
                        kind: "agent_event",
                        id: `agent-spawn:${randomUUID()}`,
                        threadId: caller.id,
                        turnId: caller.lastTurnId ?? "spawn",
                        seq: this.store.nextItemSeq(caller.id),
                        targetPath: child.path,
                        eventKind: "spawned",
                        summary: `Spawned ${child.path} (${child.driverKind})`,
                        createdAt: new Date().toISOString(),
                    },
                },
                { projectId: caller.projectId, sid: caller.sid, threadId: caller.id },
            );
        }

        // Immediately kick off the child's task asynchronously (non-blocking spawn!)
        await this.#handleThreadSend(
            {
                type: "thread.send",
                threadId: child.id,
                message: input.task,
                mode: "followUp",
            },
            true,
        );

        return {
            agent: child.path,
            threadId: child.id,
            self: scope.selfPath,
            status: "starting",
            driver: child.driverKind,
        };
    }

    async #bridgeInteractAgent(
        scope: BridgeScopeGrant,
        target: ThreadRecord,
        input: AgentInteractInput,
    ): Promise<AgentInteractResult> {
        const mode: InteractMode = input.mode ?? "followUp";

        // Messaging direct parent triggers Reactive Wakeup
        if (scope.parentThreadId && target.id === scope.parentThreadId) {
            this.#scheduleParentWakeup(target.id, scope.selfPath, "message", input.message);
            const refreshed = this.store.getThread(target.id) ?? target;
            return {
                agent: target.path,
                threadId: target.id,
                acceptedMode: mode,
                status: refreshed.runState,
            };
        }

        // B-10: pass isAutoWakeup = true so inter-agent traffic never resets #autoWakeupCounts
        const res = (await this.#handleThreadSend(
            {
                type: "thread.send",
                threadId: target.id,
                message: `[Message from ${scope.selfPath}]\n${input.message}`,
                mode,
            },
            true,
        )) as { turnId?: string; acceptedMode: InteractMode; status: RunState };

        return {
            agent: target.path,
            threadId: target.id,
            ...(res.turnId !== undefined ? { turnId: res.turnId } : {}),
            acceptedMode: res.acceptedMode,
            status: res.status,
        };
    }

    async #bridgeManageAgent(
        _scope: BridgeScopeGrant,
        target: ThreadRecord,
        input: AgentManageInput,
    ): Promise<AgentManageResult> {
        if (input.action === "interrupt") {
            await this.#handleThreadAbort(target.id);
        } else {
            await this.#handleThreadTerminate(target.id, input.reason);
        }
        const refreshed = this.store.getThread(target.id) ?? target;
        return {
            agent: refreshed.path,
            threadId: refreshed.id,
            action: input.action,
            lifecycle: refreshed.lifecycle,
            runState: refreshed.runState,
        };
    }

    #canScopeAccessMemory(scope: BridgeScopeGrant, memory: MemoryRecord): boolean {
        if (memory.scope === "global") return true;
        if (memory.scope === "project") return memory.projectId === scope.projectId;
        return memory.threadId === scope.threadId;
    }

    #bridgeUpsertMemory(scope: BridgeScopeGrant, input: BridgeMemoryUpsertInput): MemoryRecord {
        // B-5: Defense-in-depth IDOR check before overwriting existing memory by id
        if (input.id) {
            const existing = this.store.getMemory(input.id);
            if (existing && !this.#canScopeAccessMemory(scope, existing)) {
                throw new OrchestratorError("memory.forbidden", "Memory not found.");
            }
        }
        return this.#upsertMemoryRecord({
            id: input.id,
            scope: input.scope,
            projectId: input.scope === "project" ? scope.projectId : undefined,
            threadId: input.scope === "thread" ? scope.threadId : undefined,
            key: input.key,
            title: input.title,
            content: input.content,
            tags: input.tags,
            sourceThreadPath: scope.selfPath,
        });
    }

    #bridgePostBoard(scope: BridgeScopeGrant, title: string, content: string): BoardPostRecord {
        const post: BoardPostRecord = {
            id: randomUUID(),
            sid: scope.sid,
            authorPath: scope.selfPath,
            title,
            content,
            createdAt: new Date().toISOString(),
        };
        this.store.appendEvent(
            { type: "board.posted", post },
            { projectId: scope.projectId, sid: scope.sid, threadId: scope.threadId },
        );
        return post;
    }

    #upsertMemoryRecord(input: {
        id?: string;
        scope: MemoryRecord["scope"];
        projectId?: string;
        threadId?: string;
        key: string;
        title: string;
        content: string;
        tags?: readonly string[];
        sourceThreadPath?: string;
    }): MemoryRecord {
        const now = new Date().toISOString();
        const existing =
            (input.id ? this.store.getMemory(input.id) : undefined) ??
            this.store.findMemoryByKey(input.scope, input.key, input.projectId, input.threadId);

        const memory: MemoryRecord = {
            id: existing?.id ?? input.id ?? randomUUID(),
            scope: input.scope,
            ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
            ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
            key: input.key,
            title: input.title,
            content: input.content,
            tags: input.tags ? [...input.tags] : (existing?.tags ?? []),
            ...(input.sourceThreadPath !== undefined
                ? { sourceThreadPath: input.sourceThreadPath }
                : existing?.sourceThreadPath !== undefined
                  ? { sourceThreadPath: existing.sourceThreadPath }
                  : {}),
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
        };
        this.store.appendEvent(
            { type: "memory.upserted", memory },
            { projectId: memory.projectId, threadId: memory.threadId },
        );
        return memory;
    }

    #resolveDriverConfig(driverInstanceId?: string): DriverInstanceConfig {
        if (driverInstanceId) {
            const explicit = this.store.getDriverConfig(driverInstanceId);
            if (explicit) return explicit;
        }
        const all = this.store.listDriverConfigs();
        const enabled = all.find((cfg) => cfg.enabled);
        if (enabled) return enabled;
        if (all[0]) return all[0];
        throw new OrchestratorError("driver.none_configured", "No driver instances configured.");
    }
}
