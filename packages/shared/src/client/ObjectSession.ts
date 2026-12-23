import { createObjectClient, type ObjectClient } from "./Object.js";
import { ServerSession } from "./Session.js";
import { createAuthTransport } from "../control/auth/Transport.js";
import { AuthViewModel } from "../control/auth/ViewModel.js";
import { createConfigTransport } from "../control/config/Transport.js";
import { ConfigViewModel } from "../control/config/ViewModel.js";
import {
    createExtensionRuntimeTransport,
    createTuiPageTransport,
    createWebPageTransport,
} from "../control/extension/Transport.js";
import { ExtensionViewModel } from "../control/extension/ViewModel.js";
import { createInstanceTransport } from "../control/instance/Transport.js";
import { InstanceConfigViewModel } from "../control/instance/ViewModel.js";
import { createOverviewTransport } from "../control/overview/Transport.js";
import { OverviewViewModel } from "../control/overview/ViewModel.js";
import { createArtifactTransport } from "../execution/artifact/Transport.js";
import { ArtifactViewModel } from "../execution/artifact/ViewModel.js";
import {
    createProcessTransport,
    type ProcessStartOptions,
} from "../execution/process/Transport.js";
import type { InstanceListEntry } from "../execution/process/Model.js";
import { ProcessViewModel } from "../execution/process/ViewModel.js";
import { createConnectionTransport } from "../execution/reverse/Transport.js";
import { createTerminalTransport } from "../execution/terminal/Transport.js";
import { createToolTransport } from "../execution/toolcall/Transport.js";
import { ToolCallViewModel } from "../execution/toolcall/ViewModel.js";
import { createApprovalTransport } from "../workspace/approval/Transport.js";
import { ApprovalViewModel } from "../workspace/approval/ViewModel.js";
import { createContextTransport } from "../workspace/context/Transport.js";
import { ContextViewModel } from "../workspace/context/ViewModel.js";
import {
    createMessagePreferenceTransport,
    createMessageTransport,
} from "../workspace/message/Transport.js";
import { MessagePreferenceViewModel, MessageViewModel } from "../workspace/message/ViewModel.js";
import { createSecretTransport } from "../workspace/secret/Transport.js";
import { createTaskTransport } from "../workspace/task/Transport.js";
import { GoalViewModel } from "../workspace/task/ViewModel.js";

interface InstanceBinding {
    owner?: AbortController;
    runtime?: ProcessViewModel;
    approval?: ApprovalViewModel;
}

/** One catalog and one lifetime for all projections on a Control connection. */
export class ObjectSession {
    readonly endpoint;
    readonly objects: ObjectClient;
    readonly serverTransport;
    readonly configTransport;
    readonly instanceTransport;
    readonly artifactTransport;
    readonly secretTransport;
    readonly reverse;
    readonly config;
    readonly instances;
    readonly artifact;
    readonly context;
    readonly extension;
    readonly mcp;
    readonly overview;
    readonly messagePreferences;
    readonly messages;
    readonly goals;
    readonly toolCalls;
    readonly #bindings = new Map<string, InstanceBinding>();
    readonly #unsubscribeInstances: () => void;
    #catalog = new Map<string, string | undefined>();
    #generation = 0;
    protected closed = false;

    constructor(
        readonly server: ServerSession,
        options: { mcpPollIntervalMs?: number; overviewRefreshIntervalMs?: number } = {},
    ) {
        const endpoint = (this.endpoint = server.endpoint);
        this.objects = createObjectClient(endpoint);
        this.serverTransport = server.transport;
        this.configTransport = createConfigTransport(endpoint);
        this.instanceTransport = createInstanceTransport(endpoint);
        this.artifactTransport = createArtifactTransport(endpoint);
        this.secretTransport = createSecretTransport(endpoint);
        this.reverse = createConnectionTransport(endpoint);
        this.config = new ConfigViewModel(this.configTransport);
        this.instances = new InstanceConfigViewModel(this.instanceTransport);
        this.artifact = new ArtifactViewModel(this.artifactTransport);
        this.context = new ContextViewModel(createContextTransport(endpoint));
        this.extension = new ExtensionViewModel(
            createExtensionRuntimeTransport(endpoint),
            createTuiPageTransport(endpoint),
            createWebPageTransport(endpoint),
        );
        this.mcp = new AuthViewModel(createAuthTransport(endpoint), {
            pollIntervalMs: options.mcpPollIntervalMs,
        });
        this.overview = new OverviewViewModel(createOverviewTransport(endpoint), {
            refreshIntervalMs: options.overviewRefreshIntervalMs,
        });
        this.messagePreferences = new MessagePreferenceViewModel(
            createMessagePreferenceTransport(endpoint),
        );
        this.messages = new MessageViewModel({ transport: createMessageTransport(endpoint) });
        this.goals = new GoalViewModel({ transport: (instance) => this.taskTransport(instance) });
        this.toolCalls = new ToolCallViewModel({
            cursor: async (instance, signal) =>
                (await createProcessTransport(endpoint, instance).snapshot(signal)).lastSeq,
            transport: (instance) => this.toolTransport(instance),
        });
        this.#unsubscribeInstances = this.instances.subscribe(() => {
            const state = this.instances.state;
            if (
                this.closed ||
                state.loading ||
                state.refreshing ||
                state.failure ||
                !state.supported
            )
                return;
            const previous = this.#catalog;
            this.#catalog = new Map(
                state.instances.map(({ name, incarnation }) => [name, incarnation]),
            );
            for (const [name, incarnation] of previous) {
                if (!this.#catalog.has(name) || this.#catalog.get(name) !== incarnation)
                    this.releaseInstance(name);
            }
        });
    }

    static hasRuntime(instance: InstanceListEntry): boolean {
        return instance.enabled && instance.incarnation !== undefined;
    }

    #binding(instance: string): InstanceBinding {
        let binding = this.#bindings.get(instance);
        if (!binding) this.#bindings.set(instance, (binding = {}));
        return binding;
    }

    runtime(instance: string): ProcessViewModel {
        return (this.#binding(instance).runtime ??= new ProcessViewModel(
            createProcessTransport(this.endpoint, instance),
        ));
    }

    approval(instance: string): ApprovalViewModel {
        return (this.#binding(instance).approval ??= new ApprovalViewModel(
            createApprovalTransport(this.endpoint, instance),
        ));
    }

    terminalTransport(instance: string) {
        return createTerminalTransport(this.endpoint, instance);
    }
    taskTransport(instance: string) {
        return createTaskTransport(this.endpoint, instance);
    }
    toolTransport(instance: string) {
        return createToolTransport(this.endpoint, instance);
    }

    instanceSignal(instance: string, signal?: AbortSignal): AbortSignal {
        if (this.closed) return AbortSignal.abort(new Error("Session closed."));
        const owner = (this.#binding(instance).owner ??= new AbortController());
        return signal === undefined ? owner.signal : AbortSignal.any([owner.signal, signal]);
    }

    #detach(instance: string, reason: Error): void {
        const binding = this.#bindings.get(instance);
        this.#bindings.delete(instance);
        binding?.owner?.abort(reason);
        binding?.runtime?.close();
        binding?.approval?.close();
    }

    releaseInstance(instance: string): void {
        this.#detach(
            instance,
            new Error(
                "Instance was replaced; the outcome of an already sent operation is unknown. Refresh before retrying.",
            ),
        );
        this.goals.release(instance);
        this.toolCalls.release(instance);
        this.messages.release(instance);
    }

    load(): Promise<void> {
        return this.#connect(false);
    }
    reconnect(): Promise<void> {
        return this.#connect(true);
    }

    protected onReconnect(): void {}

    async #connect(reconnect: boolean): Promise<void> {
        if (this.closed) return;
        const generation = ++this.#generation;
        await (reconnect ? this.server.reconnect() : this.server.connect());
        if (generation !== this.#generation) return;
        if (reconnect) this.onReconnect();
        await Promise.all([
            this.config.refresh(),
            this.instances.refresh(),
            this.context.load(),
            this.artifact.load(),
            this.overview.refresh(),
            reconnect ? this.mcp.refresh() : this.mcp.load(),
            this.extension.refreshCatalogs(),
            this.messagePreferences.refresh(),
        ]);
        if (generation !== this.#generation) return;
        this.overview.start();
        this.mcp.start();
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.#generation++;
        this.#unsubscribeInstances();
        this.#catalog.clear();
        for (const name of this.#bindings.keys()) this.#detach(name, new Error("Session closed."));
        this.goals.close();
        this.toolCalls.close();
        this.messages.close();
        this.messagePreferences.close();
        this.context.close();
        this.artifact.close();
        this.instances.close();
        this.extension.close();
        this.mcp.close();
        this.overview.close();
        this.config.close();
        this.server.close();
    }
}

export async function runInstanceProcess(
    session: ObjectSession,
    instance: string,
    action: "start" | "stop" | "restart",
    options: ProcessStartOptions = {},
): Promise<void> {
    const signal = session.instanceSignal(instance, options.signal);
    const runtime = session.runtime(instance);
    await runtime.load(signal);
    signal.throwIfAborted();
    if (action !== "start") await runtime.stop(signal);
    if (action !== "stop") {
        signal.throwIfAborted();
        await runtime.start({ ...options, signal });
    }
}

export async function decideInstanceApproval(
    session: ObjectSession,
    instance: string,
    id: string,
    decision: "approve" | "deny",
    parent?: AbortSignal,
): Promise<void> {
    const signal = session.instanceSignal(instance, parent);
    const approval = session.approval(instance);
    await approval.load(signal);
    signal.throwIfAborted();
    await approval.decide(id, decision, undefined, signal);
}

export async function loadInstanceAudit(
    session: ObjectSession,
    instance: string,
    signal?: AbortSignal,
): Promise<void> {
    const owner = session.instanceSignal(instance, signal);
    const runtime = session.runtime(instance);
    await Promise.all([
        runtime.load(owner).then(() => {
            if (!owner.aborted) return runtime.readLogs(undefined, owner);
        }),
        session.approval(instance).load(owner),
        session.toolCalls.load(instance, undefined, owner),
        session.messages.refreshInstance(instance, owner),
    ]);
}

export async function loadSessionMessages(session: ObjectSession): Promise<void> {
    await Promise.all([session.instances.refresh(), session.context.refresh()]);
    const instances = session.instances.state.instances.map(({ name }) => name);
    await Promise.all([session.messagePreferences.refresh(), session.messages.load(instances)]);
}
