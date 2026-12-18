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
export class ExtensionWorkerCapabilityControl implements ExtensionWorkerRuntime {
    readonly #endpoint: Endpoint;
    readonly #allowed: boolean;
    readonly #extensionId: string;
    readonly #instances: InstanceRegistry;
    readonly #recording: "host" | "caller";
    readonly #ensureAutoContext?: (instance: string, workspace: string) => Promise<string>;
    readonly #resolveAutoRemote?: (
        ctxId: string,
        entryInstance: string,
        targetInstance: string,
        signal?: AbortSignal,
    ) => Promise<string>;
    readonly #validateContext?: (
        ctxId: string,
        instance: string,
        workspace: string,
    ) => Promise<void>;
    readonly #sessions = new Set<ExtensionWorkerSessionControl>();
    readonly #opening = new Set<{ instance: string; promise: Promise<ExtensionWorkerSession> }>();
    readonly #retiring = new Map<string, Promise<void>>();
    #closed = false;
    #closePromise?: Promise<void>;

    constructor(options: {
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
    }) {
        this.#endpoint = options.endpoint;
        this.#allowed = options.allowed;
        this.#extensionId = options.extensionId;
        this.#instances = options.instances;
        this.#recording = options.recording;
        this.#ensureAutoContext = options.ensureAutoContext;
        this.#resolveAutoRemote = options.resolveAutoRemote;
        this.#validateContext = options.validateContext;
    }

    async openSession(input: ExtensionWorkerOpenInput): Promise<ExtensionWorkerSession> {
        if (!this.#allowed)
            throw new Error(
                `Extension ${this.#extensionId} did not declare this Worker capability.`,
            );
        if (this.#closed)
            throw new Error(`Extension ${this.#extensionId} Worker capability is closed.`);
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
            const instance = this.#instances.get(name);
            if (instance === undefined || !instance.lifecycle.active || this.#retiring.has(name))
                throw new Error(`Worker Instance ${name} is unavailable.`);
            return instance;
        }
        const available = this.#instances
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
        const autoManaged = input.ctxId === undefined && this.#ensureAutoContext !== undefined;
        let effectiveCtxId = input.ctxId;
        if (autoManaged) {
            effectiveCtxId = await this.#ensureAutoContext!(instance.config.name, input.workspace);
        }
        const opened = await openToolSessionTransport(this.#endpoint, instance.config.name, {
            generation: instance.lifecycle.generation,
            sessionId,
            context: {
                source: "extension",
                extensionId: this.#extensionId,
                workspace: input.workspace,
                ...(effectiveCtxId === undefined ? {} : { ctxId: effectiveCtxId }),
            },
            recording: this.#recording,
        });
        const session = new ExtensionWorkerSessionControl({
            ctxId: effectiveCtxId,
            ensureAutoContext: autoManaged ? this.#ensureAutoContext : undefined,
            extensionId: this.#extensionId,
            instance,
            opened,
            ingress: createToolCallIngressTransport(this.#endpoint, opened.binding),
            remoteIngress:
                this.#resolveAutoRemote === undefined
                    ? undefined
                    : createToolCallIngressTransport(this.#endpoint),
            resolveAutoRemote: this.#resolveAutoRemote,
            onClosed: (closed) => this.#sessions.delete(closed),
            recording: this.#recording,
        });
        this.#sessions.add(session);
        try {
            if (input.ctxId !== undefined) {
                if (this.#validateContext === undefined)
                    throw new Error("Worker Context binding cannot be validated.");
                await this.#validateContext(input.ctxId, instance.config.name, opened.workspace);
            }
            if (
                this.#closed ||
                this.#retiring.has(instance.config.name) ||
                !instance.lifecycle.active
            )
                throw new Error(
                    `Worker Instance ${instance.config.name} retired while opening a session.`,
                );
            await opened.activate();
            if (
                this.#closed ||
                this.#retiring.has(instance.config.name) ||
                !instance.lifecycle.active
            )
                throw new Error(
                    `Worker Instance ${instance.config.name} retired while opening a session.`,
                );
        } catch (error) {
            await session.close();
            throw error;
        }
        session.watchRetirement();
        return session;
    }
}

class ExtensionWorkerSessionControl implements ExtensionWorkerSession {
    readonly environment: ExtensionWorkerEnvironment;
    readonly instance: string;
    readonly modelExtensions?: readonly string[];
    readonly remoteAccess: boolean;
    readonly workspace: string;
    readonly #instance: Instance;
    readonly #onClosed: (session: ExtensionWorkerSessionControl) => void;
    readonly #session: AutoContextSession;
    readonly #extensionId: string;
    readonly #recording: "host" | "caller";
    readonly #release: () => Promise<void>;
    readonly #ingress: ToolCallIngressPort;
    readonly #remoteIngress?: ToolCallIngressPort;
    readonly #tools: readonly ExtensionWorkerToolDefinition[];
    readonly #controller = new AbortController();
    readonly #closedSignal: Promise<void>;
    readonly #resolveClosed: () => void;
    readonly #calls = new Set<Promise<JsonValue>>();
    #unwatch?: () => void;
    #closePromise?: Promise<void>;

    constructor(options: {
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
    }) {
        let resolveClosed: () => void = () => undefined;
        this.#closedSignal = new Promise<void>((resolve) => {
            resolveClosed = resolve;
        });
        this.#resolveClosed = () => resolveClosed();
        this.#instance = options.instance;
        this.instance = options.instance.config.name;
        this.remoteAccess = hasRemoteInstanceAccess(options.instance.config.remoteAcl);
        this.environment = options.opened.environment;
        this.workspace = options.opened.workspace;
        this.#tools = options.opened.tools;
        this.#onClosed = options.onClosed;
        this.#extensionId = options.extensionId;
        this.#recording = options.recording;
        this.#release = options.opened.close;
        this.#ingress = options.ingress;
        this.#remoteIngress = options.remoteIngress;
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
        return this.#tools;
    }

    watchRetirement(): void {
        this.#unwatch = this.#instance.lifecycle.onRetiring(() => {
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
                const ingress = isRemote ? this.#remoteIngress! : this.#ingress;
                return await ingress.call(
                    instance,
                    toolName,
                    payload,
                    {
                        source: "extension",
                        extensionId: this.#extensionId,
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
                    this.#recording,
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
                if (!this.#instance.lifecycle.retired) await this.#release();
                this.#onClosed(this);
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
