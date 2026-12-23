import {
    toolNamespace,
    type ToolCallExecutor,
    type ToolCallHookContributor,
    type ToolCallHookContributorMetadata,
    type ToolCallHooks,
    type ToolCallPipelineDescription,
    type ToolCallPipelineHookDescriptor,
    type ToolCallReviewHook,
    type ToolCallTraceObserver,
    type ToolDefinition,
    type ToolNameHandle,
} from "@portable-devshell/shared";
import type {
    InstanceToolCatalogSource,
    ToolCallDefinitionEntry,
    ToolCallDefinitionRegistration,
    ToolCallRegistry,
} from "./Api.js";

const allToolCallInstances = "*" as const;

interface StoredRegistration {
    definitions: Map<string, ToolDefinition>;
    readonly id: symbol;
    readonly scope: string;
}

interface HookRegistration {
    install(hooks: ToolCallHooks): () => void;
    releases: Map<InstanceToolCatalogSource, () => void>;
}

interface ExecuteRegistration {
    execute: ToolCallExecutor;
    releases: Map<InstanceToolCatalogSource, () => void>;
}

interface InstanceBinding {
    instance: InstanceToolCatalogSource;
    definitions: ToolCallDefinitionRegistration;
    current: readonly ToolDefinition[];
    stopToolChanges?: () => void;
}

export interface ToolCallRegistryOptions {
    readonly isExtensionEnabled?: (instance: string, extensionId: string) => boolean;
}

export class ToolCallRegistryState implements ToolCallRegistry {
    readonly #isExtensionEnabled?: (instance: string, extensionId: string) => boolean;
    readonly #contributorMeta = new Set<
        ToolCallHookContributorMetadata | (() => ToolCallHookContributorMetadata)
    >();
    readonly #reviewMeta = new Set<ToolCallPipelineHookDescriptor>();
    readonly #registrations = new Map<symbol, StoredRegistration>();
    readonly #hooks = new Set<HookRegistration>();
    readonly #executes = new Map<string, ExecuteRegistration>();
    readonly #bindings = new Map<string, InstanceBinding>();
    readonly #knownWorkerDefinitions = new Map<string, ToolDefinition>();
    #bound = false;
    readonly #catalogListeners = new Set<() => void>();
    #catalogNotificationPending = false;
    #catalogRevision = 0;

    constructor(options?: ToolCallRegistryOptions) {
        this.#isExtensionEnabled = options?.isExtensionEnabled;
    }

    bind(options: {
        changes: { onChange(listener: () => void): () => void };
        instances: {
            list(): readonly InstanceToolCatalogSource[];
            onAdding(install: (instance: InstanceToolCatalogSource) => () => void): () => void;
        };
    }): () => void {
        if (this.#bound) throw new Error("ToolCall registry is already bound.");
        this.#bound = true;
        let stop: () => void;
        let stopAdding: (() => void) | undefined;
        try {
            this.#sync(options.instances.list());
            stopAdding = options.instances.onAdding((instance) => this.#attach(instance));
            stop = options.changes.onChange(() => this.#sync(options.instances.list()));
        } catch (error) {
            stopAdding?.();
            this.#detachAll();
            this.#bound = false;
            throw error;
        }
        let released = false;
        return () => {
            if (released) return;
            released = true;
            stop();
            stopAdding?.();
            this.#detachAll();
            this.#bound = false;
        };
    }

    registerContributor(
        contributor: ToolCallHookContributor,
        metadata?: ToolCallHookContributorMetadata | (() => ToolCallHookContributorMetadata),
    ): () => void {
        if (metadata !== undefined) this.#contributorMeta.add(metadata);
        const dispose = this.#registerHook((hooks) =>
            hooks.registerContributor(contributor, metadata),
        );
        return () => {
            if (metadata !== undefined) this.#contributorMeta.delete(metadata);
            dispose();
        };
    }

    registerTraceObserver(observer: ToolCallTraceObserver): () => void {
        return this.#registerHook(
            (hooks) => hooks.registerTraceObserver?.(observer) ?? (() => undefined),
        );
    }

    describePipeline(instance?: string): ToolCallPipelineDescription {
        if (instance !== undefined) {
            const binding = this.#bindings.get(instance);
            const fromInstance = binding?.instance.toolCallHooks.describePipeline?.();
            if (fromInstance !== undefined) return fromInstance;
        }
        const reviews: ToolCallPipelineHookDescriptor[] = [];
        const rewrites: ToolCallPipelineHookDescriptor[] = [];
        const executors = new Set<string>(this.#executes.keys());
        const seenReview = new Set<string>();
        const seenRewrite = new Set<string>();
        const addHook = (
            target: ToolCallPipelineHookDescriptor[],
            seen: Set<string>,
            entry: ToolCallPipelineHookDescriptor,
        ) => {
            const key = `${entry.hook}\0${entry.id}\0${entry.owner ?? ""}`;
            if (seen.has(key)) return;
            seen.add(key);
            target.push({
                hook: entry.hook,
                id: entry.id,
                ...(entry.owner === undefined ? {} : { owner: entry.owner }),
            });
        };
        for (const binding of this.#bindings.values()) {
            const desc = binding.instance.toolCallHooks.describePipeline?.();
            if (desc === undefined) continue;
            for (const entry of desc.inboundReview) addHook(reviews, seenReview, entry);
            for (const entry of desc.inboundRewrite) addHook(rewrites, seenRewrite, entry);
            for (const exec of desc.executors) executors.add(exec);
        }
        for (const entry of this.#reviewMeta) addHook(reviews, seenReview, entry);
        for (const entry of this.#contributorMeta) {
            const meta = typeof entry === "function" ? entry() : entry;
            for (const rev of meta.reviews ?? []) addHook(reviews, seenReview, rev);
            for (const rew of meta.rewrites ?? []) addHook(rewrites, seenRewrite, rew);
        }
        const sortHooks = (items: ToolCallPipelineHookDescriptor[]) =>
            Object.freeze(
                items.sort(
                    (a, b) =>
                        a.hook.localeCompare(b.hook) ||
                        a.id.localeCompare(b.id) ||
                        (a.owner ?? "").localeCompare(b.owner ?? ""),
                ),
            );
        const orderedReviews = sortHooks(reviews);
        const orderedRewrites = sortHooks(rewrites);
        return Object.freeze({
            executors: Object.freeze([...executors].sort()),
            inboundReview: orderedReviews,
            inboundRewrite: orderedRewrites,
            outboundReview: orderedReviews,
            outboundRewrite: orderedRewrites,
        });
    }

    registerExecute(toolName: string, execute: ToolCallExecutor): () => void {
        if (this.#executes.has(toolName))
            throw new Error(`ToolCall execute already registered: ${toolName}`);
        const entry: ExecuteRegistration = { execute, releases: new Map() };
        this.#executes.set(toolName, entry);
        try {
            this.#syncExecutes();
        } catch (error) {
            this.#executes.delete(toolName);
            this.#syncExecutes();
            throw error;
        }
        return () => {
            this.#executes.delete(toolName);
            for (const release of entry.releases.values()) release();
            entry.releases.clear();
        };
    }

    registerReview(review: ToolCallReviewHook): () => void {
        const meta: ToolCallPipelineHookDescriptor = {
            hook: review.hook,
            id: review.id,
            ...(review.owner === undefined ? {} : { owner: review.owner }),
        };
        this.#reviewMeta.add(meta);
        const dispose = this.#registerHook((hooks) => hooks.registerReview(review));
        return () => {
            this.#reviewMeta.delete(meta);
            dispose();
        };
    }

    registerToolName(toolName: string, handle: ToolNameHandle): () => void {
        const definition = handle();
        if (definition.name !== toolName)
            throw new Error(
                `Tool definition ${definition.name} does not match registered name ${toolName}.`,
            );
        const registration = this.register(allToolCallInstances, [definition]);
        return () => registration.dispose();
    }

    register(
        scope: string,
        definitions: readonly ToolDefinition[],
    ): ToolCallDefinitionRegistration {
        if (scope !== allToolCallInstances) validateInstance(scope);
        const id = Symbol(scope);
        const registration: StoredRegistration = {
            definitions: normalizeDefinitions(definitions),
            id,
            scope,
        };
        this.#assertNoConflicts(registration);
        this.#registrations.set(id, registration);
        try {
            this.#refreshDefinitions();
        } catch (error) {
            this.#registrations.delete(id);
            this.#refreshDefinitions();
            throw error;
        }
        let disposed = false;
        return {
            dispose: () => {
                if (disposed) return;
                disposed = true;
                this.#registrations.delete(id);
                this.#refreshDefinitions();
            },
            replace: (next) => {
                if (disposed)
                    throw new Error("ToolCall definition registration is already disposed.");
                const replacement: StoredRegistration = {
                    definitions: normalizeDefinitions(next),
                    id,
                    scope,
                };
                this.#assertNoConflicts(replacement, id);
                const previous = registration.definitions;
                registration.definitions = replacement.definitions;
                try {
                    this.#refreshDefinitions();
                } catch (error) {
                    registration.definitions = previous;
                    this.#refreshDefinitions();
                    throw error;
                }
            },
        };
    }

    registerAll(definitions: readonly ToolDefinition[]): ToolCallDefinitionRegistration {
        return this.register(allToolCallInstances, definitions);
    }

    list(
        instance: string,
        options?: { readonly includeDisabledMcp?: boolean },
    ): readonly ToolCallDefinitionEntry[] {
        validateInstance(instance);
        const entries: ToolCallDefinitionEntry[] = [];
        const source = this.#bindings.get(instance)?.instance;
        for (const registration of this.#registrations.values()) {
            if (registration.scope !== allToolCallInstances && registration.scope !== instance)
                continue;
            for (const definition of registration.definitions.values()) {
                if (this.#isToolDisabledOnInstance(instance, source, definition)) continue;
                entries.push({
                    definition: structuredClone(definition),
                    scope: registration.scope,
                });
            }
        }
        if (
            source !== undefined &&
            (source.config.mcpEnabled || options?.includeDisabledMcp === true)
        ) {
            const registered = new Set(entries.map((entry) => entry.definition.name));
            for (const definition of source.toolDefinitions.list()) {
                if (registered.has(definition.name)) continue;
                if (this.#isToolDisabledOnInstance(instance, source, definition)) continue;
                entries.push({ definition: structuredClone(definition), scope: instance });
            }
        }
        return entries;
    }

    listAll(): readonly ToolCallDefinitionEntry[] {
        const byName = new Map<string, ToolCallDefinitionEntry>();
        for (const registration of this.#registrations.values()) {
            for (const definition of registration.definitions.values()) {
                if (byName.has(definition.name)) continue;
                byName.set(definition.name, {
                    definition: structuredClone(definition),
                    scope: registration.scope,
                });
            }
        }
        // Snapshot any newly reported definitions from currently bound instances
        // into the monotonic known-worker catalog, without ever deleting entries
        // when a Worker disconnects or detaches (keeps global Lark CFG byte-stable).
        for (const binding of this.#bindings.values()) {
            this.#recordKnownWorkerDefinitions(binding.instance);
        }
        for (const definition of this.#knownWorkerDefinitions.values()) {
            if (byName.has(definition.name)) continue;
            byName.set(definition.name, {
                definition: structuredClone(definition),
                scope: allToolCallInstances,
            });
        }
        return [...byName.values()].sort((a, b) =>
            a.definition.name.localeCompare(b.definition.name),
        );
    }

    #recordKnownWorkerDefinitions(source: InstanceToolCatalogSource): void {
        const controlManaged = new Set<string>();
        for (const definition of this.#definitions(source.config.name, source)) {
            controlManaged.add(definition.name);
        }
        const binding = this.#bindings.get(source.config.name);
        if (binding !== undefined) {
            for (const definition of binding.current) {
                controlManaged.add(definition.name);
            }
        }
        for (const definition of source.toolDefinitions.list()) {
            if (controlManaged.has(definition.name)) continue;
            this.#knownWorkerDefinitions.set(definition.name, structuredClone(definition));
        }
    }

    get(instance: string, toolName: string): ToolCallDefinitionEntry | undefined {
        validateInstance(instance);
        const source = this.#bindings.get(instance)?.instance;
        for (const registration of this.#registrations.values()) {
            if (registration.scope !== allToolCallInstances && registration.scope !== instance)
                continue;
            const definition = registration.definitions.get(toolName);
            if (definition !== undefined) {
                if (this.#isToolDisabledOnInstance(instance, source, definition)) return undefined;
                return { definition: structuredClone(definition), scope: registration.scope };
            }
        }
        if (!source?.config.mcpEnabled) return undefined;
        const definition =
            source.toolDefinitions.get !== undefined
                ? source.toolDefinitions.get(toolName)
                : source.toolDefinitions.list().find((entry) => entry.name === toolName);
        if (
            definition !== undefined &&
            this.#isToolDisabledOnInstance(instance, source, definition)
        ) {
            return undefined;
        }
        return definition === undefined
            ? undefined
            : { definition: structuredClone(definition), scope: instance };
    }

    onCatalogChange(listener: () => void): () => void {
        this.#catalogListeners.add(listener);
        return () => this.#catalogListeners.delete(listener);
    }

    #catalogChanged(): void {
        this.#catalogRevision += 1;
        if (this.#catalogNotificationPending || this.#catalogListeners.size === 0) return;
        // A single registration updates multiple instance catalogs. Let it finish
        // before subscribers read the result or publish dependent definitions.
        this.#catalogNotificationPending = true;
        queueMicrotask(() => {
            this.#catalogNotificationPending = false;
            for (const listener of this.#catalogListeners) {
                try {
                    listener();
                } catch (error) {
                    console.warn("Tool catalog change listener failed", error);
                }
            }
        });
    }

    revision(instance: string): string {
        validateInstance(instance);
        const source = this.#bindings.get(instance)?.instance;
        const disabledKey = source?.config.disabledExtensions?.join(",") ?? "";
        return `${this.#catalogRevision}:${source?.config.mcpEnabled === true ? 1 : 0}:${disabledKey}`;
    }

    refreshCatalog(): void {
        this.#refreshDefinitions();
    }

    #registerHook(install: HookRegistration["install"]): () => void {
        const entry: HookRegistration = { install, releases: new Map() };
        try {
            for (const binding of this.#bindings.values())
                entry.releases.set(binding.instance, install(binding.instance.toolCallHooks));
        } catch (error) {
            for (const release of entry.releases.values()) release();
            throw error;
        }
        this.#hooks.add(entry);
        let disposed = false;
        return () => {
            if (disposed) return;
            disposed = true;
            this.#hooks.delete(entry);
            for (const release of entry.releases.values()) release();
            entry.releases.clear();
        };
    }

    #definitions(
        instance: string,
        sourceOverride?: InstanceToolCatalogSource,
    ): readonly ToolDefinition[] {
        const source = sourceOverride ?? this.#bindings.get(instance)?.instance;
        const definitions: ToolDefinition[] = [];
        for (const registration of this.#registrations.values()) {
            if (registration.scope !== allToolCallInstances && registration.scope !== instance)
                continue;
            for (const definition of registration.definitions.values()) {
                if (this.#isToolDisabledOnInstance(instance, source, definition)) continue;
                definitions.push(definition);
            }
        }
        return definitions;
    }

    #isToolDisabledOnInstance(
        instance: string,
        source: InstanceToolCatalogSource | undefined,
        definition: ToolDefinition,
    ): boolean {
        const extensionId = readToolExtensionId(definition);
        if (extensionId === undefined) return false;
        if (
            this.#isExtensionEnabled !== undefined &&
            !this.#isExtensionEnabled(instance, extensionId)
        ) {
            return true;
        }
        return source?.config.disabledExtensions?.includes(extensionId) === true;
    }

    #refreshDefinitions(): void {
        const updated: InstanceBinding[] = [];
        try {
            for (const [name, binding] of this.#bindings) {
                binding.definitions.replace(this.#definitions(name));
                updated.push(binding);
            }
            this.#syncExecutes();
        } catch (error) {
            for (const binding of updated.reverse()) binding.definitions.replace(binding.current);
            this.#syncExecutes();
            throw error;
        }
        for (const [name, binding] of this.#bindings) binding.current = this.#definitions(name);
        this.#catalogChanged();
    }

    #syncExecutes(): void {
        for (const [name, binding] of this.#bindings) {
            const visible = new Set(this.#definitions(name).map((definition) => definition.name));
            for (const [toolName, entry] of this.#executes) {
                const installed = entry.releases.get(binding.instance);
                if (!visible.has(toolName)) {
                    installed?.();
                    entry.releases.delete(binding.instance);
                } else if (installed === undefined) {
                    entry.releases.set(
                        binding.instance,
                        binding.instance.toolCallHooks.registerExecute(toolName, entry.execute),
                    );
                }
            }
        }
    }

    #sync(instances: readonly InstanceToolCatalogSource[]): void {
        const active = new Map(instances.map((instance) => [instance.config.name, instance]));
        for (const [name, binding] of this.#bindings) {
            if (active.get(name) === binding.instance) continue;
            this.#detach(name, binding);
        }
        for (const instance of active.values()) this.#attach(instance);
    }

    #attach(instance: InstanceToolCatalogSource): () => void {
        const name = instance.config.name;
        const existing = this.#bindings.get(name);
        if (existing?.instance === instance) return () => {};
        if (existing !== undefined) this.#detach(name, existing);
        const current = this.#definitions(name, instance);
        const definitions = instance.toolDefinitions.register(current);
        try {
            for (const hook of this.#hooks)
                hook.releases.set(instance, hook.install(instance.toolCallHooks));
            for (const [toolName, entry] of this.#executes) {
                if (!current.some((definition) => definition.name === toolName)) continue;
                entry.releases.set(
                    instance,
                    instance.toolCallHooks.registerExecute(toolName, entry.execute),
                );
            }
        } catch (error) {
            for (const hook of this.#hooks) {
                hook.releases.get(instance)?.();
                hook.releases.delete(instance);
            }
            for (const entry of this.#executes.values()) {
                entry.releases.get(instance)?.();
                entry.releases.delete(instance);
            }
            definitions.dispose();
            throw error;
        }
        this.#recordKnownWorkerDefinitions(instance);
        const stopToolChanges = instance.toolDefinitions.onChange?.(() => {
            this.#recordKnownWorkerDefinitions(instance);
            this.#catalogChanged();
        });
        const binding = { instance, definitions, current, stopToolChanges };
        this.#bindings.set(name, binding);
        this.#catalogChanged();
        return () => this.#detach(name, binding);
    }

    #detach(name: string, binding: InstanceBinding): void {
        if (this.#bindings.get(name) !== binding) return;
        binding.stopToolChanges?.();
        for (const hook of this.#hooks) {
            hook.releases.get(binding.instance)?.();
            hook.releases.delete(binding.instance);
        }
        for (const entry of this.#executes.values()) {
            entry.releases.get(binding.instance)?.();
            entry.releases.delete(binding.instance);
        }
        binding.definitions.dispose();
        this.#bindings.delete(name);
        this.#catalogChanged();
    }

    #detachAll(): void {
        for (const [name, binding] of this.#bindings) this.#detach(name, binding);
    }

    #assertNoConflicts(candidate: StoredRegistration, replacing?: symbol): void {
        for (const current of this.#registrations.values()) {
            if (
                current.id === replacing ||
                (current.scope !== allToolCallInstances &&
                    candidate.scope !== allToolCallInstances &&
                    current.scope !== candidate.scope)
            )
                continue;
            for (const toolName of candidate.definitions.keys()) {
                if (!current.definitions.has(toolName)) continue;
                throw new Error(
                    `Tool ${toolName} is registered more than once for overlapping scopes ${current.scope} and ${candidate.scope}.`,
                );
            }
        }
    }
}

function normalizeDefinitions(definitions: readonly ToolDefinition[]): Map<string, ToolDefinition> {
    const normalized = new Map<string, ToolDefinition>();
    for (const definition of definitions) {
        const namespace = toolNamespace(definition.name);
        if (namespace === undefined || definition.group !== namespace)
            throw new Error(
                `Tool ${definition.name} group ${definition.group} must match its namespace.`,
            );
        if (normalized.has(definition.name))
            throw new Error(
                `Tool ${definition.name} is registered more than once in the same registration.`,
            );
        normalized.set(definition.name, structuredClone(definition));
    }
    return normalized;
}

function readToolExtensionId(definition: ToolDefinition): string | undefined {
    const devshell = (definition._meta as { devshell?: { extensionId?: unknown } } | undefined)
        ?.devshell;
    const extId =
        typeof devshell === "object" && devshell !== null ? devshell.extensionId : undefined;
    return typeof extId === "string" && extId.length > 0 ? extId : undefined;
}

function validateInstance(instance: string): void {
    if (instance.length === 0 || instance === allToolCallInstances)
        throw new Error("ToolCall instance scope must be a non-empty instance name.");
}

/** Install Control registrations into every live Instance and project its catalog to MCP. */
export function installInstanceToolDefinitions(options: {
    changes: { onChange(listener: () => void): () => void };
    hooks: ToolCallRegistry;
    instances: {
        list(): readonly InstanceToolCatalogSource[];
        onAdding(install: (instance: InstanceToolCatalogSource) => () => void): () => void;
    };
}): () => void {
    return options.hooks.bind({ changes: options.changes, instances: options.instances });
}
