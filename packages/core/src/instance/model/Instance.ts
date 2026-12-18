import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
    asInstanceName,
    ControlPathHome,
    createRemoteError,
    ProcessSubscriptionManager,
    runtimeErrorCodes,
    type ControlHostDefinition,
    type ControlInstanceConfig,
    type ControlExecutionConfig,
    type ControlPortDefinition,
    type ToolCallHooks,
    type ToolCallProvenanceApi,
    type ToolCallApi,
    type Endpoint,
    type WorkerArtifactApi,
} from "@portable-devshell/shared";

import { createAuditRuntime } from "../../audit/index.js";
import type { StateStore } from "../../audit/Api.js";
import type { ReverseConnectionHistory } from "../runtime/supervision/Connection.js";
import type { InstanceEventPort, WorkerExecProcessInput } from "../Api.js";
import type {
    WorkerEnvironment,
    WorkerInstance,
    WorkerProvision,
    WorkerSupervision,
} from "../runtime/Api.js";
import { TransportConnection } from "../transport/endpoint/Connection.js";
import { ReverseProvision } from "../runtime/provision/install/provider/Reverse.js";
import { WorkerInstance as WorkerRuntime } from "../runtime/index.js";
import { WorkerCommandClient } from "../runtime/execution/Command.js";
import { WorkerProtocolClient } from "../transport/packet/Client.js";
import { InstanceStateMachine } from "../runtime/supervision/State.js";
import { TransportFactory } from "../transport/endpoint/Factory.js";
import {
    resolveWorkerInstanceConfig,
    type WorkerInstanceConfig,
} from "../runtime/provision/Config.js";
import {
    WorkerRuntimeFactory,
    type WorkerRuntimeFactoryOptions,
} from "../runtime/provision/Factory.js";
import { InstancePaths } from "./Paths.js";
import { containerAdoptionOwner } from "../runtime/provision/container/Adoption.js";
import { InstanceToolSessions } from "./ToolSessions.js";
import { InstanceLifecycle } from "./Lifecycle.js";
import { toInstanceConfig, type InstanceConfig } from "./Config.js";
import { createInstanceEventLog, type InstanceEventLog } from "./EventLog.js";
import { InstanceState } from "./State.js";
import type { InstanceToolCatalog } from "./Tools.js";
import { createInstanceHost } from "../Route.js";

interface InstanceFields {
    commandClient?: WorkerCommandClient;
    config: InstanceConfig;
    executionConfig?: ControlExecutionConfig;
    eventLog: InstanceEventLog;
    state: InstanceState;
    subscriptions: ProcessSubscriptionManager;
    worker: WorkerInstance;
}

export class Instance {
    /** Authority identity of this descriptor; Worker restarts keep it intact. */
    readonly incarnation = randomUUID();
    readonly #commandClient?: WorkerCommandClient;
    readonly #eventLog: InstanceEventLog;
    readonly #subscriptions: ProcessSubscriptionManager;
    readonly #worker: WorkerInstance;
    readonly #state: InstanceState;
    readonly #lifecycle: InstanceLifecycle;
    readonly workerSessions: InstanceToolSessions;
    #closePromise?: Promise<void>;
    #config: InstanceConfig;
    #executionConfig?: ControlExecutionConfig;
    #retirePromise?: Promise<void>;

    static create(config: ControlInstanceConfig): Instance {
        const instanceName = asInstanceName(config.name);
        const paths = new InstancePaths(instanceName);
        const reverse = config.provider === "reverse" ? new ReverseProvision() : undefined;
        const audit = createAuditRuntime({
            eventBufferSize: config.logs?.eventBufferSize ?? 1024,
            filePath: paths.auditDatabaseFile,
            instanceName,
        });
        const eventLog = createInstanceEventLog(audit, instanceName);
        const subscriptions = new ProcessSubscriptionManager();
        const { commandClient, protocolClient, worker } = createWorkerInstance(
            toWorkerConfig(config, reverse, paths.homeDirectory),
            eventLog.port,
            {
                active: () => instance.lifecycle.active,
                enabled: () => instance.config.enabled,
            },
            async (ready) => {
                await state.handleReadyChanged(ready);
            },
            config.provider === "reverse"
                ? audit.api.state<ReverseConnectionHistory>("reverse-connection")
                : undefined,
        );
        const state: InstanceState = new InstanceState({
            acquireLease: () => instance.lifecycle.acquireLease(),
            appendEvent: async (type, data) => {
                await worker.supervision.state.appendEvent(type, data);
            },
            audit,
            assertReady: () => {
                if (worker.supervision.snapshot().ready) return;
                throw createRemoteError({
                    code: runtimeErrorCodes.instanceNotReady,
                    details: { instance: config.name },
                    message: `Instance ${config.name} is not ready.`,
                    retryable: false,
                });
            },
            config,
            endpoint: worker.supervision.endpoint,
            instanceName,
            paths,
            prepareWorkspace: (workspace) =>
                worker.execution.environment.prepareWorkspace(workspace),
            readTools: async () => (await protocolClient.listTools()).tools,
            releaseWorkspace: async (workspace) =>
                await worker.execution.environment.releaseAlerts(workspace),
            terminal: worker.execution.terminal,
        });
        const instance: Instance = new Instance({
            commandClient,
            config: toInstanceConfig(config),
            executionConfig: config.execution,
            eventLog,
            state,
            subscriptions,
            worker,
        });
        return instance;
    }

    constructor(fields: InstanceFields) {
        this.#commandClient = fields.commandClient;
        this.#eventLog = fields.eventLog;
        this.#subscriptions = fields.subscriptions;
        this.#worker = fields.worker;
        this.#state = fields.state;
        this.#config = fields.config;
        this.#executionConfig = fields.executionConfig;
        this.#lifecycle = new InstanceLifecycle(this);
        this.workerSessions = new InstanceToolSessions(this);
    }

    get config(): InstanceConfig {
        return this.#config;
    }

    get artifact(): WorkerArtifactApi {
        return this.#worker.execution.artifact;
    }

    /** Underlying Control <-> Worker Endpoint and canonical worker host identity. */
    get workerTransport(): { readonly endpoint: Endpoint; readonly workerHost: string } {
        return {
            endpoint: this.#worker.supervision.endpoint,
            workerHost: `${this.#config.name}-worker`,
        };
    }

    /** Control-authoritative terminal sequence offset and session metadata for direct peer offload. */
    terminalDirectScope(terminalId: string): {
        readonly seqOffset: number;
        readonly generation?: number;
        readonly pty?: boolean;
    } {
        const seqOffset = this.#state.terminal.api.seqOffset?.(terminalId) ?? 0;
        try {
            const session = this.#state.terminal.sessions.api.get(terminalId);
            return {
                seqOffset,
                generation: session.generation,
                pty: session.pty,
            };
        } catch {
            return { seqOffset };
        }
    }

    openWorkerProcess(input: WorkerExecProcessInput, signal?: AbortSignal) {
        return this.#worker.execution.tunnel.execProcess(input, signal);
    }

    get environment(): WorkerEnvironment {
        return this.#worker.execution.environment;
    }

    /** Worker-owned model command session transport; no Control ToolCall runtime. */
    get commandSessions() {
        return this.#worker.execution.commandSessions;
    }

    get provision(): WorkerProvision {
        return this.#worker.provision;
    }

    get supervision(): WorkerSupervision {
        return this.#worker.supervision;
    }

    get toolDefinitions(): InstanceToolCatalog {
        return this.#state.toolDefinitions;
    }

    get toolCallHooks(): ToolCallHooks {
        return this.#state.toolCalls.hooks;
    }

    get toolCallIngress(): ToolCallApi {
        // Ingress admission spans Review, Rewrite and Target execution, even
        // when retirement begins during asynchronous Approval.
        return {
            call: async (...args) => {
                const lease = this.#lifecycle.acquireLease();
                try {
                    return await this.#state.toolCalls.api.call(...args);
                } finally {
                    lease.release();
                }
            },
        };
    }

    async openToolSession(workspace: string, sessionId: string) {
        const lease = this.#lifecycle.acquireLease();
        try {
            const prepared = await this.#state.tools.openSession(workspace, sessionId);
            const handshake = this.#worker.supervision.handshake;
            if (handshake === undefined)
                throw new Error(`Instance ${this.config.name} has no Worker handshake.`);
            return {
                environment: {
                    homeDirectory: handshake.homeDirectory,
                    platform: handshake.platform,
                },
                tools: this.#state.tools.listTools().map(({ name, description, inputSchema }) => ({
                    name,
                    description,
                    inputSchema,
                })),
                workspace: prepared.workspace,
            };
        } catch (error) {
            await this.#state.tools.releaseSession(sessionId).catch((cleanupError) => {
                throw new AggregateError(
                    [error, cleanupError],
                    "Failed to release Worker tool session.",
                );
            });
            throw error;
        } finally {
            lease.release();
        }
    }

    async closeToolSession(sessionId: string): Promise<void> {
        await this.#state.tools.releaseSession(sessionId);
    }

    attachToolCallEndpoint(endpoint: Endpoint): void {
        this.#state.attachToolCallEndpoint(endpoint);
    }

    get lifecycle(): InstanceLifecycle {
        return this.#lifecycle;
    }

    update(instance: ControlInstanceConfig): void {
        const nextConfig = toInstanceConfig(instance);
        if (
            this.#config.id !== undefined &&
            nextConfig.id !== undefined &&
            this.#config.id !== nextConfig.id
        ) {
            throw new Error(
                `Cannot change immutable instance id for ${this.#config.name} from ${this.#config.id} to ${nextConfig.id}.`,
            );
        }
        this.#config = nextConfig;
        this.#executionConfig = instance.execution;
        this.#state.approval.setPolicy(instance.approvalPolicy);
    }

    /** Compile enabled Extension drivers immediately before managed Worker start. */
    setExecutionConfigResolver(
        resolver: (config: ControlExecutionConfig) => Promise<ControlExecutionConfig>,
    ): void {
        this.#commandClient?.setExecutionConfigResolver(async () => {
            const resolved = await resolver(structuredClone(this.#executionConfig ?? {}));
            if ((resolved.environment?.length ?? 0) === 0 && resolved.sandbox === undefined)
                return undefined;
            return JSON.stringify(resolved);
        });
    }

    /** Persist file_read image blocks into Control's ArtifactImageStore for history previews. */
    setPresentationImagePersister(
        persister?: import("../../toolcall/Api.js").ToolCallPresentationImagePersister,
    ): void {
        this.#state.setPresentationImagePersister(persister);
    }

    host(
        extensionPorts: readonly ControlPortDefinition[] = [],
        provenance?: ToolCallProvenanceApi,
        controlIngressHost?: string,
    ): ControlHostDefinition {
        return createInstanceHost({
            descriptor: this,
            controlIngressHost,
            extensionPorts,
            ...(provenance === undefined ? {} : { provenance }),
            state: this.#state,
            subscriptions: this.#subscriptions,
        });
    }

    connectionClosed(connectionId: string): void {
        this.#subscriptions.unsubscribeConnection(connectionId);
    }

    async stopWorkerForDisable(): Promise<void> {
        if (this.#worker.supervision.managementMode === "selfManaged") return;
        await this.#worker.supervision.lifecycle.stop();
    }

    async retireWorkerResources(skipRuntimeRetirement = false): Promise<void> {
        await this.#worker.provision.retire(skipRuntimeRetirement);
    }

    async withWorkerForCleanup(
        operation: (worker: {
            releaseAlerts(workspace: string): Promise<void>;
            releaseReference(reference: string): Promise<void>;
        }) => Promise<void>,
    ): Promise<void> {
        const { supervision, execution } = this.#worker;
        let startedForCleanup = false;
        if (!supervision.snapshot().ready) {
            try {
                await supervision.lifecycle.start();
                startedForCleanup = true;
            } catch (error) {
                await supervision.lifecycle.stop().catch(() => undefined);
                throw error;
            }
        }
        try {
            await operation({
                releaseAlerts: (workspace) => execution.environment.releaseAlerts(workspace),
                releaseReference: (reference) => supervision.ownership.releaseReference(reference),
            });
        } finally {
            if (startedForCleanup) await supervision.lifecycle.stop();
        }
    }

    retire(): Promise<void> {
        if (this.#retirePromise !== undefined) return this.#retirePromise;
        this.#lifecycle.beginRetirement();
        const retirement = Promise.resolve().then(async () => await this.#retire());
        this.#retirePromise = retirement;
        void retirement.catch(() => {
            if (this.#retirePromise === retirement) this.#retirePromise = undefined;
        });
        return retirement;
    }

    close(): Promise<void> {
        if (this.#closePromise !== undefined) return this.#closePromise;
        const closing = Promise.resolve().then(async () => await this.#close());
        this.#closePromise = closing;
        void closing.catch(() => {
            if (this.#closePromise === closing) this.#closePromise = undefined;
        });
        return closing;
    }

    async #retire(): Promise<void> {
        const failures: unknown[] = [];
        await this.#state.prepareRetirement().catch((error) => failures.push(error));
        try {
            // Watches may wait for an event forever while holding an Instance
            // lease. Stop them before waiting for finite accepted operations.
            this.#subscriptions.close();
        } catch (error) {
            failures.push(error);
        }
        await this.#lifecycle.drain();
        // Preserve the session authority and execution runtime on release failure.
        await this.workerSessions.retire();
        await this.#state.retire().catch((error) => failures.push(error));
        if (failures.length === 0) {
            this.#lifecycle.completeRetirement();
            return;
        }
        if (failures.length === 1) throw failures[0];
        throw new AggregateError(
            failures,
            `Instance ${this.config.name} retirement was incomplete.`,
        );
    }

    async #close(): Promise<void> {
        // Keep Worker release facilities alive while owned sessions still owe cleanup.
        await this.retire();
        const failures: unknown[] = [];
        const supervision = this.#worker.supervision;
        if (supervision.ownership.owned) {
            try {
                await supervision.lifecycle.stop();
                supervision.ownership.clearOwned();
            } catch (error) {
                failures.push(error);
            }
        }
        await supervision.close().catch((error) => {
            failures.push(error);
        });
        await this.#eventLog.flush().catch((error) => {
            failures.push(error);
        });
        // Supervision still writes Instance events when it closes. Only close
        // Audit after every Audit-dependent stage succeeded.
        if (failures.length === 0) {
            await this.#state.close().catch((error) => failures.push(error));
            if (failures.length === 0) this.#lifecycle.completeClose();
        }
        if (failures.length === 0) return;
        if (failures.length === 1) throw failures[0];
        throw new AggregateError(failures, `Instance ${this.config.name} failed to close.`);
    }
}

function createWorkerInstance(
    config: WorkerInstanceConfig,
    events: InstanceEventPort,
    admission: {
        active(): boolean;
        enabled(): boolean;
    },
    onReadyChanged: (ready: boolean) => Promise<void>,
    reverseHistory?: StateStore<ReverseConnectionHistory>,
): {
    commandClient?: WorkerCommandClient;
    protocolClient: WorkerProtocolClient;
    worker: WorkerInstance;
} {
    const resolved = resolveWorkerInstanceConfig(config);
    const transportConnection = resolved.transportConnection;
    const workerHost = `${resolved.name}-worker`;
    const endpoint = TransportFactory.createEndpoint(
        transportConnection,
        resolved.name,
        workerHost,
    );
    const protocolClient = new WorkerProtocolClient(endpoint, workerHost);
    const commandClient =
        resolved.runtime === undefined
            ? undefined
            : new WorkerCommandClient(resolved.runtime, resolved.name, resolved.env);
    const worker = new WorkerRuntime({
        admission,
        commandClient,
        config: resolved,
        events,
        reverseHistory,
        endpoint,
        onReadyChanged,
        protocolClient,
        stateMachine: new InstanceStateMachine(resolved.name),
        transportConnection,
    });
    return { commandClient, protocolClient, worker };
}

export function toWorkerConfig(
    instance: ControlInstanceConfig,
    reverse: ReverseProvision | undefined,
    homeDirectory: string,
): WorkerInstanceConfig {
    const effectiveSecurityMode: "disabled" | "workspace" =
        instance.security?.mode === "workspace" ? "workspace" : "disabled";
    const userEnv = Object.fromEntries(
        Object.entries(instance.env ?? {}).filter(
            ([key]) => key !== "DEVSHELL_WORKER_EXECUTION_CONFIG",
        ),
    );
    const common = {
        alerts: instance.alerts,
        env: {
            ...userEnv,
            ...(instance.execution === undefined || instance.provider === "reverse"
                ? {}
                : {
                      DEVSHELL_WORKER_EXECUTION_CONFIG: JSON.stringify(instance.execution),
                  }),
            DEVSHELL_WORKER_INTERNAL_SECURITY_MODE: effectiveSecurityMode,
            DEVSHELL_WORKER_SECURITY_MODE: effectiveSecurityMode,
        },
        effectiveSecurityMode,
        homeDirectory,
        name: asInstanceName(instance.name),
    };

    if (instance.provider === "reverse") {
        if (reverse === undefined)
            throw new Error(`reverse instance ${instance.name} requires provision`);
        return reverse.createConfig(common);
    }

    const provider = WorkerRuntimeFactory.create(toRuntimeOptions(instance, homeDirectory));
    const transportConnection = new TransportConnection(
        async () =>
            await provider.connectChannel({
                env: common.env,
                instanceName: common.name,
            }),
    );
    return {
        ...common,
        managementMode: "controllerManaged",
        preserveProviderOnRuntimeRetirementFailure:
            (instance.provider === "docker" || instance.provider === "podman") &&
            instance.container.mode === "existingStoppedContainer",
        runtime: provider,
        transportConnection,
    };
}

function toRuntimeOptions(
    instance: ControlInstanceConfig,
    homeDirectory: string,
): WorkerRuntimeFactoryOptions {
    const adoption = {
        databaseFile: new InstancePaths(asInstanceName(instance.name), homeDirectory)
            .containerAdoptionDatabaseFile,
        // The physical resource claim belongs to the Control Home, not the
        // individual Instance or the process's disposable TMPDIR.
        resourceDirectory: join(
            new ControlPathHome(homeDirectory).controlHomeDir,
            "container-adoption",
        ),
        // The provision layer also binds this owner to provider, executable and
        // container configuration, and verifies the persisted ID/start identity.
        owner: containerAdoptionOwner({ name: instance.name, provider: instance.provider }),
        previousOwner: containerAdoptionOwner(instance),
    };
    switch (instance.provider) {
        case "local":
            return { type: "local" };
        case "ssh":
            return { command: instance.ssh.command, type: "ssh" };
        case "docker":
            return {
                adoption,
                container: instance.container,
                dockerBinary: instance.dockerBinary,
                type: "docker",
            };
        case "podman":
            return {
                adoption,
                container: instance.container,
                podmanBinary: instance.podmanBinary,
                type: "podman",
            };
        case "reverse":
            throw new Error(`reverse instance ${instance.name} does not use command transport`);
    }
}
