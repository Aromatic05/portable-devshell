import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { BeforeAgentStartEvent } from "@earendil-works/pi-coding-agent";

import { createDevshellPiExtension, type DevshellPiToolSession, type PiExtensionApiLike } from "../adapt/Bridge.js";
import type { PiAgentProfile } from "../profile/Profile.js";
import type { PiModelLike, PiModelRuntimeLike, PiSdkModule, PiSessionLike } from "../runtime/Sdk.js";
import {
    createPiChildAgentPath,
    PI_MAIN_AGENT_PATH,
    resolvePiAgentReference,
} from "./Namespace.js";
import {
    PiAgentRegistry,
    snapshot,
    type PiSubagentRecord,
    type PiSubagentSnapshot,
    type PiSubagentEvent,
} from "./Registry.js";

export interface PiSubagentGuiLike {
    attach(session: PiSessionLike, cwd: string): string;
    detach(session: PiSessionLike): void;
}

export interface PiAgentProfileCatalogLike {
    get(name: string): Promise<PiAgentProfile | undefined>;
    list(): Promise<readonly PiAgentProfile[]>;
}

export interface PiSubagentSpawnInput {
    fork?: boolean;
    name: string;
    profile?: string;
    task: string;
}

export interface PiSubagentPollInput {
    agents?: readonly string[];
    cursor?: number;
    timeoutMs?: number;
}

export interface PiSubagentPollResult {
    readonly agents: readonly PiSubagentSnapshot[];
    readonly cursor: number;
    readonly events: readonly PiSubagentEvent[];
    readonly main: {
        readonly activity: "idle" | "running";
        readonly agent: typeof PI_MAIN_AGENT_PATH;
        readonly lifecycle: "alive";
    };
    readonly timedOut: boolean;
}

export interface PiSubagentMainState {
    readonly model?: PiModelLike;
    readonly running: boolean;
    readonly thinkingLevel?: string;
}

export class PiSubagentRuntime {
    readonly #agentDir: string;
    readonly #gui: PiSubagentGuiLike;
    readonly #localCwd: string;
    readonly #modelRuntime: PiModelRuntimeLike;
    readonly #profiles: PiAgentProfileCatalogLike;
    readonly #registry = new PiAgentRegistry();
    readonly #sdk: PiSdkModule;
    readonly #tools: DevshellPiToolSession;
    readonly #onChildrenChanged?: (hasAliveChildren: boolean) => void;
    #main?: () => PiSubagentMainState;

    constructor(options: {
        agentDir: string;
        gui: PiSubagentGuiLike;
        localCwd: string;
        modelRuntime: PiModelRuntimeLike;
        onChildrenChanged?: (hasAliveChildren: boolean) => void;
        profiles: PiAgentProfileCatalogLike;
        sdk: PiSdkModule;
        tools: DevshellPiToolSession;
    }) {
        this.#agentDir = options.agentDir;
        this.#gui = options.gui;
        this.#localCwd = options.localCwd;
        this.#modelRuntime = options.modelRuntime;
        this.#onChildrenChanged = options.onChildrenChanged;
        this.#profiles = options.profiles;
        this.#sdk = options.sdk;
        this.#tools = options.tools;
    }

    bindMain(main: () => PiSubagentMainState): void {
        if (this.#main !== undefined)
            throw new Error("Pi subagent runtime is already bound to /root/main.");
        this.#main = main;
    }

    async listProfiles(): Promise<readonly PiAgentProfile[]> {
        return await this.#profiles.list();
    }

    async spawn(input: PiSubagentSpawnInput): Promise<PiSubagentSnapshot> {
        if (input.fork === true)
            throw new Error("agent_spawn fork=true is not supported yet.");
        const path = createPiChildAgentPath(input.name);
        if (this.#registry.has(path))
            throw new Error(`Agent already exists: ${path}.`);
        const profile =
            input.profile === undefined
                ? undefined
                : await this.#profiles.get(input.profile);
        if (input.profile !== undefined && profile === undefined) {
            const available = (await this.#profiles.list())
                .map((entry) => entry.name)
                .join(", ");
            throw new Error(
                `Unknown Agent profile: ${input.profile}. Available: ${available || "none"}.`,
            );
        }
        const main = this.#requireMain();
        const model = await this.#resolveModel(profile, main.model);
        const settingsManager = this.#sdk.SettingsManager.create(
            this.#localCwd,
            this.#agentDir,
        );
        const resourceLoader = new this.#sdk.DefaultResourceLoader({
            agentDir: this.#agentDir,
            cwd: this.#localCwd,
            extensionFactories: [
                {
                    factory: profiledExtension(this.#tools, profile),
                    hidden: true,
                    name: "portable-devshell-subagent",
                },
            ],
            settingsManager,
        });
        await resourceLoader.reload();
        const sessionManager = this.#sdk.SessionManager.create(
            this.#localCwd,
            join(this.#agentDir, "sessions"),
        );
        const created = await this.#sdk.createAgentSession({
            agentDir: this.#agentDir,
            cwd: this.#localCwd,
            ...(model === undefined ? {} : { model }),
            ...(typeof main.thinkingLevel === "string"
                ? { thinkingLevel: main.thinkingLevel }
                : {}),
            modelRuntime: this.#modelRuntime,
            noTools: "builtin",
            resourceLoader,
            sessionManager,
            settingsManager,
        });
        const session = created.session;
        session.setSessionName?.(path);
        this.#gui.attach(session, this.#localCwd);
        const record: PiSubagentRecord = {
            activity: "running",
            id: randomUUID(),
            lifecycle: "alive",
            model: model === undefined ? modelName(main.model) : modelName(model),
            name: input.name,
            path,
            ...(profile === undefined ? {} : { profile: profile.name }),
            session,
            task: input.task,
            turnGeneration: 0,
        };
        record.unsubscribe = session.subscribe?.((event) =>
            this.#observe(record, event),
        );
        this.#registry.add(record);
        this.#notifyChildrenChanged();
        this.#startTurn(record, input.task);
        return snapshot(record);
    }

    async poll(
        input: PiSubagentPollInput = {},
        signal?: AbortSignal,
    ): Promise<PiSubagentPollResult> {
        if (this.#registry.records().length === 0)
            throw new Error("No subagents exist under /root/main.");
        const paths = new Set<string>([PI_MAIN_AGENT_PATH]);
        if (input.agents === undefined || input.agents.length === 0) {
            for (const path of this.#registry.paths()) paths.add(path);
        } else {
            for (const reference of input.agents) {
                const path = resolvePiAgentReference(reference);
                if (path !== PI_MAIN_AGENT_PATH) this.#registry.require(path);
                paths.add(path);
            }
        }
        const snapshots = this.#registry.snapshots(paths);
        const cursor = input.cursor ?? this.#registry.cursor;
        const completedNow =
            input.cursor === undefined &&
            snapshots.some(
                (agent) =>
                    agent.lifecycle === "terminated" ||
                    (agent.activity === "idle" && agent.lastTurn !== undefined),
            );
        let events = this.#registry.eventsAfter(cursor, paths);
        let timedOut = false;
        if (!completedNow && events.length === 0) {
            const timeoutMs = clampTimeout(input.timeoutMs);
            const woke = await this.#registry.waitForEvent(
                cursor,
                paths,
                timeoutMs,
                signal,
            );
            timedOut = !woke;
            events = this.#registry.eventsAfter(cursor, paths);
        }
        return {
            agents: this.#registry.snapshots(paths),
            cursor: this.#registry.cursor,
            events,
            main: {
                activity: this.#requireMain().running ? "running" : "idle",
                agent: PI_MAIN_AGENT_PATH,
                lifecycle: "alive",
            },
            timedOut,
        };
    }

    async interact(input: {
        agent: string;
        interrupt?: boolean;
        message: string;
    }): Promise<PiSubagentSnapshot> {
        const record = this.#registry.require(input.agent);
        this.#assertAlive(record);
        if (input.interrupt === true && record.activity === "running") {
            ++record.turnGeneration;
            await record.session.abort();
            await record.session.waitForIdle().catch(() => undefined);
            record.activity = "idle";
            record.lastTurn = { outcome: "interrupted" };
            this.#registry.emit(record.path, "interrupted");
        }
        if (record.activity === "running") {
            await record.session.followUp(input.message);
            this.#registry.emit(record.path, "activity", "follow-up queued");
        } else {
            this.#startTurn(record, input.message);
        }
        return snapshot(record);
    }

    async manage(input: {
        action: "interrupt" | "terminate";
        agent: string;
    }): Promise<PiSubagentSnapshot> {
        const record = this.#registry.require(input.agent);
        if (input.action === "interrupt") {
            this.#assertAlive(record);
            if (record.activity === "running") {
                ++record.turnGeneration;
                await record.session.abort();
                await record.session.waitForIdle().catch(() => undefined);
                record.activity = "idle";
                record.lastTurn = { outcome: "interrupted" };
                this.#registry.emit(record.path, "interrupted");
            }
            return snapshot(record);
        }
        if (record.lifecycle === "terminated") return snapshot(record);
        ++record.turnGeneration;
        if (record.activity === "running")
            await record.session.abort().catch(() => undefined);
        record.unsubscribe?.();
        this.#gui.detach(record.session);
        record.session.dispose();
        record.lifecycle = "terminated";
        record.activity = "idle";
        record.lastActivity = undefined;
        this.#registry.emit(record.path, "terminated");
        this.#notifyChildrenChanged();
        return snapshot(record);
    }

    notifyMainInput(): void {
        this.#registry.emit(PI_MAIN_AGENT_PATH, "input");
    }

    async close(): Promise<void> {
        for (const record of this.#registry.records()) {
            if (record.lifecycle === "terminated") continue;
            await this.manage({ action: "terminate", agent: record.path }).catch(
                () => undefined,
            );
        }
    }

    #assertAlive(record: PiSubagentRecord): void {
        if (record.lifecycle !== "alive")
            throw new Error(`Agent is terminated: ${record.path}.`);
    }

    #notifyChildrenChanged(): void {
        this.#onChildrenChanged?.(
            this.#registry
                .records()
                .some((record) => record.lifecycle === "alive"),
        );
    }

    #requireMain(): PiSubagentMainState {
        if (this.#main === undefined)
            throw new Error("Pi subagent runtime is not bound to /root/main.");
        return this.#main();
    }

    async #resolveModel(
        profile: PiAgentProfile | undefined,
        inherited: PiModelLike | undefined,
    ): Promise<PiModelLike | undefined> {
        const candidates = profile?.candidateModels ?? [];
        if (candidates.length === 0) return inherited;
        for (const candidate of candidates) {
            const model = findModel(this.#modelRuntime, candidate);
            if (model === undefined) continue;
            const auth = await this.#modelRuntime.checkAuth(model.provider).catch(
                () => undefined,
            );
            if (auth !== undefined) return model;
        }
        throw new Error(
            `No configured model is available for profile ${profile?.name ?? "unknown"}: ${candidates.join(", ")}.`,
        );
    }

    #startTurn(record: PiSubagentRecord, message: string): void {
        this.#assertAlive(record);
        const generation = ++record.turnGeneration;
        record.activity = "running";
        record.task = message;
        record.lastActivity = undefined;
        this.#registry.emit(record.path, "activity", "running");
        void record.session.prompt(message).then(
            () => {
                if (
                    record.lifecycle !== "alive" ||
                    generation !== record.turnGeneration
                )
                    return;
                record.activity = "idle";
                record.lastActivity = undefined;
                record.lastTurn = {
                    outcome: "completed",
                    result: finalAssistantText(record.session),
                };
                this.#registry.emit(
                    record.path,
                    "completed",
                    record.lastTurn.result,
                );
            },
            (error: unknown) => {
                if (
                    record.lifecycle !== "alive" ||
                    generation !== record.turnGeneration
                )
                    return;
                record.activity = "idle";
                record.lastActivity = undefined;
                record.lastTurn = {
                    error: error instanceof Error ? error.message : String(error),
                    outcome: "failed",
                };
                this.#registry.emit(
                    record.path,
                    "failed",
                    record.lastTurn.error,
                );
            },
        );
    }

    #observe(record: PiSubagentRecord, value: unknown): void {
        if (record.lifecycle !== "alive") return;
        const event = asRecord(value);
        if (event?.type !== "tool_execution_start") return;
        const toolName =
            typeof event.toolName === "string"
                ? event.toolName
                : typeof event.name === "string"
                  ? event.name
                  : undefined;
        if (toolName === undefined) return;
        record.lastActivity = toolName;
        this.#registry.emit(record.path, "activity", toolName);
    }
}

const READ_ONLY_BLOCKED_TOOLS = new Set([
    "bash_run",
    "file_delete",
    "file_edit",
    "file_mkdir",
    "file_move",
    "file_write",
]);

function isMutatingToolForReadOnlyProfile(toolName: string): boolean {
    if (READ_ONLY_BLOCKED_TOOLS.has(toolName)) return true;
    return (
        toolName.startsWith("terminal_") ||
        toolName.startsWith("process_") ||
        toolName.startsWith("task_") ||
        toolName.startsWith("computer_")
    );
}

function scopeToolsForProfile(
    tools: DevshellPiToolSession,
    profile: PiAgentProfile | undefined,
): DevshellPiToolSession {
    if (profile?.readOnly !== true) return tools;
    return {
        ...tools,
        modelTools: tools.modelTools.filter(
            (definition) => !isMutatingToolForReadOnlyProfile(definition.name),
        ),
    };
}

function profiledExtension(
    tools: DevshellPiToolSession,
    profile: PiAgentProfile | undefined,
): (pi: PiExtensionApiLike) => Promise<void> {
    const base = createDevshellPiExtension(scopeToolsForProfile(tools, profile), {
        closeSessionOnShutdown: false,
    });
    return async (pi) => {
        await base(pi);
        if (profile === undefined) return;
        pi.on("before_agent_start", (event: BeforeAgentStartEvent) => ({
            systemPrompt: `${event.systemPrompt}\n\n<agent_profile name="${profile.name}">\n${profile.prompt}\n</agent_profile>`,
        }));
    };
}

function clampTimeout(value: number | undefined): number {
    if (value === undefined) return 30_000;
    if (!Number.isFinite(value)) return 30_000;
    return Math.max(0, Math.min(60_000, Math.floor(value)));
}

function findModel(runtime: PiModelRuntimeLike, candidate: string): PiModelLike | undefined {
    const slash = candidate.indexOf("/");
    if (slash > 0 && slash < candidate.length - 1) {
        return runtime.getModel(candidate.slice(0, slash), candidate.slice(slash + 1));
    }
    return runtime
        .getModels()
        .find((model) => model.id === candidate || model.name === candidate);
}

function modelName(value: PiModelLike | undefined): string | undefined {
    return value === undefined ? undefined : `${value.provider}/${value.id}`;
}

function finalAssistantText(session: PiSessionLike): string {
    const messages = session.agent?.state?.messages;
    if (!Array.isArray(messages)) return "";
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = asRecord(messages[index]);
        if (message?.role !== "assistant" || !Array.isArray(message.content))
            continue;
        const text = message.content.flatMap((part) => {
            const record = asRecord(part);
            return record?.type === "text" && typeof record.text === "string"
                ? [record.text]
                : [];
        });
        if (text.length > 0) return text.join("\n");
    }
    return "";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}
