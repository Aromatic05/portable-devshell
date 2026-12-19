import { randomUUID } from "node:crypto";

import type { Instance } from "@portable-devshell/core";
import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    ExtensionWorkerCallOptions,
    ExtensionWorkerEnvironment,
    ExtensionWorkerOpenInput,
    ExtensionWorkerSession,
    ExtensionWorkerToolDefinition,
} from "@portable-devshell/extension/worker";
import {
    AutoContextSession,
    createToolCallIngressTransport,
    hasRemoteInstanceAccess,
    openToolSessionTransport,
    type Endpoint,
    type JsonValue,
    type OwnedToolSession,
    type ToolCallIngressPort,
} from "@portable-devshell/shared";

import type { InstanceRegistry } from "../../../../instance/Api.js";
import type { ExtensionWorkerRuntime } from "../index.js";

/** Extension generation-owned sessions; execution and Audit remain Instance-owned. */
interface WorkerCapabilityOptions {
    endpoint: Endpoint;
    allowed: boolean;
    extensionId: string;
    instances: InstanceRegistry;
    recording: "host" | "caller";
    ensureAutoContext?: (instance: string, workspace: string) => Promise<string>;
    resolveAutoRemote?: (
        ctxId: string,
        entryInstance: string,
        targetInstance: string,
        signal?: AbortSignal,
    ) => Promise<string>;
    validateContext?: (ctxId: string, instance: string, workspace: string) => Promise<void>;
}

export class ExtensionWorkerCapabilityControl implements ExtensionWorkerRuntime {
    readonly #options: WorkerCapabilityOptions;
    readonly #sessions = new Set<ExtensionWorkerSessionControl>();
    readonly #opening = new Set<{ instance: string; promise: Promise<ExtensionWorkerSession> }>();
    readonly #retiring = new Map<string, Promise<void>>();
    #closed = false;
    #closePromise?: Promise<void>;

    constructor(options: WorkerCapabilityOptions) {
        this.#options = options;
    }

    async openSession(input: ExtensionWorkerOpenInput): Promise<ExtensionWorkerSession> {
        if (!this.#options.allowed)
            throw new Error(
                `Extension ${this.#options.extensionId} did not declare this Worker capability.`,
            );
        if (this.#closed)
            throw new Error(`Extension ${this.#options.extensionId} Worker capability is closed.`);
        const instance = this.#resolve(input.instance);
        const promise = this.#open(instance, input);
        const pending = { instance: instance.config.name, promise };
        this.#opening.add(pending);
        try {
            return await promise;
        } finally {
            this.#opening.delete(pending);
        }
    }

    retireInstance(instance: string): Promise<void> {
        const retiring = this.#retiring.get(instance);
        if (retiring !== undefined) return retiring;
        const promise = Promise.resolve()
            .then(() => this.#drain(instance))
            .finally(() => {
                this.#retiring.delete(instance);
            });
        this.#retiring.set(instance, promise);
        for (const session of this.#sessions) {
            if (session.instance === instance) session.abort();
        }
        return promise;
    }

    closeAll(): Promise<void> {
        if (this.#closePromise !== undefined) return this.#closePromise;
        this.#closed = true;
        this.#closePromise = Promise.resolve()
            .then(() => this.#drain())
            .catch((error: unknown) => {
                this.#closePromise = undefined;
                throw error;
            });
        for (const session of this.#sessions) session.abort();
        return this.#closePromise;
    }

    async #drain(instance?: string): Promise<void> {
        const sessions = new Set(
            [...this.#sessions].filter(
                (session) => instance === undefined || session.instance === instance,
            ),
        );
        // Abort existing calls before waiting for opens; keep every failed release owned.
        const closing = Promise.allSettled([...sessions].map((session) => session.close()));
        await Promise.allSettled(
            [...this.#opening]
                .filter((entry) => instance === undefined || entry.instance === instance)
                .map((entry) => entry.promise),
        );
        const late = await Promise.allSettled(
            [...this.#sessions]
                .filter(
                    (session) =>
                        !sessions.has(session) &&
                        (instance === undefined || session.instance === instance),
                )
                .map((session) => session.close()),
        );
        const results = [...(await closing), ...late];
        const failures = results.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
        );
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
            throw new AggregateError(failures, "Extension Worker sessions failed to close.");
    }

    #resolve(name: string | undefined): Instance {
        if (name !== undefined) {
            const instance = this.#options.instances.get(name);
            if (instance === undefined || !instance.lifecycle.active || this.#retiring.has(name))
                throw new Error(`Worker Instance ${name} is unavailable.`);
            return instance;
        }
        const available = this.#options.instances
            .list()
            .filter(
                (instance) =>
                    instance.lifecycle.active && !this.#retiring.has(instance.config.name),
            );
        if (available.length !== 1)
            throw new Error(
                "Worker session requires an explicit Instance unless exactly one is active.",
            );
        return available[0]!;
    }

    async #open(
        instance: Instance,
        input: ExtensionWorkerOpenInput,
    ): Promise<ExtensionWorkerSession> {
        const sessionId = randomUUID();
        const autoManaged =
            input.ctxId === undefined && this.#options.ensureAutoContext !== undefined;
        let effectiveCtxId = input.ctxId;
        if (autoManaged) {
            effectiveCtxId = await this.#options.ensureAutoContext!(
                instance.config.name,
                input.workspace,
            );
        }
        const opened = await openToolSessionTransport(
            this.#options.endpoint,
            instance.config.name,
            {
                generation: instance.lifecycle.generation,
                sessionId,
                context: {
                    source: "extension",
                    extensionId: this.#options.extensionId,
                    workspace: input.workspace,
                    ...(effectiveCtxId === undefined ? {} : { ctxId: effectiveCtxId }),
                },
                recording: this.#options.recording,
            },
        );
        const session = new ExtensionWorkerSessionControl({
            ctxId: effectiveCtxId,
            ensureAutoContext: autoManaged ? this.#options.ensureAutoContext : undefined,
            extensionId: this.#options.extensionId,
            instance,
            opened,
            ingress: createToolCallIngressTransport(this.#options.endpoint, opened.binding),
            remoteIngress:
                this.#options.resolveAutoRemote === undefined
                    ? undefined
                    : createToolCallIngressTransport(this.#options.endpoint),
            resolveAutoRemote: this.#options.resolveAutoRemote,
            onClosed: (closed) => this.#sessions.delete(closed),
            recording: this.#options.recording,
        });
        this.#sessions.add(session);
        const assertActive = () => {
            if (
                this.#closed ||
                this.#retiring.has(instance.config.name) ||
                !instance.lifecycle.active
            )
                throw new Error(
                    `Worker Instance ${instance.config.name} retired while opening a session.`,
                );
        };
        try {
            if (input.ctxId !== undefined) {
                if (this.#options.validateContext === undefined)
                    throw new Error("Worker Context binding cannot be validated.");
                await this.#options.validateContext(
                    input.ctxId,
                    instance.config.name,
                    opened.workspace,
                );
            }
            assertActive();
            await opened.activate();
            assertActive();
        } catch (error) {
            await session.close();
            throw error;
        }
        session.watchRetirement();
        return session;
    }
}

interface WorkerSessionOptions {
    ctxId?: string;
    ensureAutoContext?: (instance: string, workspace: string) => Promise<string>;
    extensionId: string;
    instance: Instance;
    opened: OwnedToolSession & { close(): Promise<void> };
    ingress: ToolCallIngressPort;
    remoteIngress?: ToolCallIngressPort;
    resolveAutoRemote?: (
        ctxId: string,
        entryInstance: string,
        targetInstance: string,
        signal?: AbortSignal,
    ) => Promise<string>;
    onClosed(session: ExtensionWorkerSessionControl): void;
    recording: "host" | "caller";
}

class ExtensionWorkerSessionControl implements ExtensionWorkerSession {
    readonly environment: ExtensionWorkerEnvironment;
    readonly instance: string;
    readonly modelExtensions?: readonly string[];
    readonly remoteAccess: boolean;
    readonly workspace: string;
    readonly #options: WorkerSessionOptions;
    readonly #session: AutoContextSession;
    readonly #controller = new AbortController();
    readonly #closedSignal: Promise<void>;
    readonly #resolveClosed: () => void;
    readonly #calls = new Set<Promise<JsonValue>>();
    #unwatch?: () => void;
    #closePromise?: Promise<void>;

    constructor(options: WorkerSessionOptions) {
        let resolveClosed: () => void = () => undefined;
        this.#closedSignal = new Promise<void>((resolve) => {
            resolveClosed = resolve;
        });
        this.#resolveClosed = () => resolveClosed();
        this.#options = options;
        this.instance = options.instance.config.name;
        this.remoteAccess = hasRemoteInstanceAccess(options.instance.config.remoteAcl);
        this.environment = options.opened.environment;
        this.workspace = options.opened.workspace;
        this.#session = new AutoContextSession({
            ...(options.ensureAutoContext === undefined
                ? {}
                : {
                      ensureContext: async () =>
                          await options.ensureAutoContext!(this.instance, this.workspace),
                  }),
            ...(options.ctxId === undefined ? {} : { initialCtxId: options.ctxId }),
            primaryInstance: this.instance,
            primaryWorkspace: this.workspace,
            remoteEnabled:
                options.resolveAutoRemote !== undefined && options.remoteIngress !== undefined,
            ...(options.resolveAutoRemote === undefined
                ? {}
                : { resolveRemoteWorkspace: options.resolveAutoRemote }),
        });
    }

    get closed(): Promise<void> {
        return this.#closedSignal;
    }

    listTools(): readonly ExtensionWorkerToolDefinition[] {
        return this.#options.opened.tools;
    }

    watchRetirement(): void {
        this.#unwatch = this.#options.instance.lifecycle.onRetiring(() => {
            void this.close().catch((error: unknown) =>
                console.warn(`Worker session retirement failed for ${this.instance}:`, error),
            );
        });
    }

    async callTool(
        toolName: string,
        input: ExtensionJsonValue,
        options: ExtensionWorkerCallOptions = {},
    ): Promise<ExtensionJsonValue> {
        this.#controller.signal.throwIfAborted();
        const signal =
            options.signal === undefined
                ? this.#controller.signal
                : AbortSignal.any([this.#controller.signal, options.signal]);
        signal.throwIfAborted();
        const running = this.#session.execute(
            toolName,
            input as JsonValue,
            async ({ ctxId, instance, isRemote, payload, workspace }) => {
                const ingress = isRemote ? this.#options.remoteIngress! : this.#options.ingress;
                return await ingress.call(
                    instance,
                    toolName,
                    payload,
                    {
                        source: "extension",
                        extensionId: this.#options.extensionId,
                        workspace,
                        ...(ctxId === undefined ? {} : { ctxId }),
                        ...(options.operationId === undefined
                            ? {}
                            : { operationId: options.operationId }),
                    },
                    signal,
                    undefined,
                    undefined,
                    options.onProgress,
                    this.#options.recording,
                );
            },
            signal,
        );
        this.#calls.add(running);
        try {
            return (await running) as ExtensionJsonValue;
        } finally {
            this.#calls.delete(running);
        }
    }

    abort(): void {
        this.#controller.abort(new Error("Extension Worker session closed."));
        this.#unwatch?.();
        this.#unwatch = undefined;
    }

    close(): Promise<void> {
        if (this.#closePromise !== undefined) return this.#closePromise;
        this.#closePromise = Promise.resolve()
            .then(async () => {
                await Promise.allSettled([...this.#calls]);
                // Retirement completes only after this exact generation releases all sessions.
                // Its acknowledgement remains authoritative if the owning Channel was lost.
                if (!this.#options.instance.lifecycle.retired) await this.#options.opened.close();
                this.#options.onClosed(this);
                this.#resolveClosed();
            })
            .catch((error: unknown) => {
                this.#closePromise = undefined;
                throw error;
            });
        this.abort();
        return this.#closePromise;
    }
}
