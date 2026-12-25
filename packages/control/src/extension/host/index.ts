import { isDeepStrictEqual } from "node:util";
import type { ExtensionManifest } from "@portable-devshell/extension";
import {
    deriveCapabilityUuid,
    type ExtensionPublicRuntimeRecord,
    type ExtensionRuntimeRecord,
    type JsonValue,
} from "@portable-devshell/shared";
import type { ObjectRegistry, StreamNode } from "../../object/Api.js";
import { ConfigRegistry, createCoreConfigRegistry } from "../../config/Public.js";
import {
    assertExtensionCoreConfigAccess,
    extensionConfigDomainDefinition,
} from "../api/cap/config/index.js";

import { ExtensionGeneration, type ExtensionGenerationLease } from "../registration/Generation.js";
import {
    ExtensionCatalog,
    type ExtensionCatalogGeneration,
    type ExtensionCatalogRegistration,
} from "../discovery/Catalog.js";
import {
    assertNoDependencyCycle,
    assertStrongDependenciesSatisfied,
    assertUpgradePreservesDependents,
    listDirectStrongDependents,
    resolveCascadeDisableOrder,
    resolveStartupDependencyPlan,
} from "../discovery/DependencyGraph.js";
import {
    ExtensionRetirementTracker,
    type ExtensionRetiredGenerationRecord,
} from "../registration/Retirement.js";
import type { ExtensionPointRegistry } from "../registration/PointRegistry.js";
import {
    ExtensionCandidatePublicationError,
    extensionDependencyUnsatisfied,
    extensionFailure,
    extensionInvalid,
    extensionNotActive,
    extensionNotFound,
} from "../Errors.js";
import {
    cloneExtensionRegistry,
    type ExtensionRegistryEntry,
    type ExtensionRegistryPort,
    type ExtensionRegistrySnapshot,
} from "../state/Model.js";
import type { ExtensionRegistrationLease } from "../Api.js";

export interface ExtensionGenerationLoader {
    readonly points: ExtensionPointRegistry;
    readonly sandboxEnabled?: boolean;
    load(id: string, generation: string): Promise<ExtensionGeneration>;
    readManifest(id: string, generation: string): Promise<ExtensionManifest>;
}

interface ExtensionHostOptions {
    configRegistry?: ConfigRegistry;
    loader: ExtensionGenerationLoader;
    objectRegistry?: ObjectRegistry;
    registry: ExtensionRegistryPort;
    shouldActivateEager?: (id: string, manifest: ExtensionManifest) => boolean | Promise<boolean>;
}

export class ExtensionHost {
    readonly #recoveryAttempts = new Map<string, { attempts: number; at: number }>();
    readonly #recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();
    readonly #objectRegistry?: ObjectRegistry;
    readonly #dirtyIds = new Set<string>();
    readonly #eventStreams = new Map<string, StreamNode>();
    readonly #activating = new Set<string>();
    readonly #active = new Map<string, ExtensionGeneration>();
    readonly #catalog: ExtensionCatalog;
    readonly #config: ExtensionConfigPublisher;
    readonly #failures = new Map<string, ExtensionFailureRecord>();
    readonly #runtimeFailures = new Map<string, ExtensionFailureRecord>();
    readonly #listeners = new Set<() => void>();
    readonly #loader: ExtensionGenerationLoader;
    readonly #registry: ExtensionRegistryPort;
    readonly #retirement: ExtensionRetirementTracker;
    readonly #shouldActivateEager?: ExtensionHostOptions["shouldActivateEager"];
    #mutationTail: Promise<void> = Promise.resolve();
    #registrySnapshot?: ExtensionRegistrySnapshot;
    #started = false;
    #stopping = false;

    constructor(options: ExtensionHostOptions) {
        this.#objectRegistry = options.objectRegistry;
        this.#catalog = new ExtensionCatalog(options.loader.points);
        this.#config = new ExtensionConfigPublisher(options.configRegistry, options.objectRegistry);
        this.#loader = options.loader;
        this.#registry = options.registry;
        this.#shouldActivateEager = options.shouldActivateEager;
        this.#retirement = new ExtensionRetirementTracker((id, generation, error) =>
            this.#recordFailure(id, generation, error, true),
        );
    }

    async start(): Promise<void> {
        await this.#exclusive(async () => {
            if (this.#started) return;
            const snapshot = await this.#registry.read();
            this.#registrySnapshot = snapshot;
            for (const id of Object.keys(snapshot.extensions)) this.#dirtyIds.add(id);
            const entries = Object.entries(snapshot.extensions).sort(([left], [right]) =>
                left.localeCompare(right),
            );
            const entryById = new Map<string, ExtensionRegistryEntry>(entries);
            const readableManifests = new Map<string, ExtensionManifest>();
            const readableGenerations = new Map<string, string>();
            for (const [id, entry] of entries) {
                if (!entry.enabled) continue;
                const resolved = await this.#readStartupManifest(id, entry);
                if (resolved !== undefined) {
                    readableManifests.set(id, resolved.manifest);
                    readableGenerations.set(id, resolved.generation);
                }
            }
            const plan = resolveStartupDependencyPlan(readableManifests);
            for (const [failedId, error] of plan.failures) {
                this.#recordFailure(
                    failedId,
                    readableGenerations.get(failedId) ??
                        entryById.get(failedId)?.selectedGeneration,
                    error,
                );
            }
            for (const id of plan.order) {
                const entry = entryById.get(id);
                const preloadedGeneration = readableGenerations.get(id);
                const preloadedManifest = readableManifests.get(id);
                if (entry === undefined || !entry.enabled) continue;
                await this.#catalogEntry(
                    id,
                    entry,
                    false,
                    preloadedGeneration !== undefined && preloadedManifest !== undefined
                        ? {
                              generation: preloadedGeneration,
                              manifest: preloadedManifest,
                          }
                        : undefined,
                ).catch((error: unknown) => {
                    this.#recordFailure(id, entry.selectedGeneration, error);
                });
            }
            for (const id of plan.order) {
                const entry = entryById.get(id);
                if (entry === undefined || !entry.enabled) continue;
                const catalog = this.#catalog.getExtension(id);
                if (
                    catalog === undefined ||
                    !(await this.#wantsEagerActivation(id, catalog.manifest))
                )
                    continue;
                await this.#activateCatalogEntry(id, "eager").catch((error: unknown) => {
                    if (!this.#failures.has(id)) this.#recordFailure(id, catalog.generation, error);
                });
            }
            this.#started = true;
        });
        this.#notifyChange();
    }

    onChange(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    acquire(id: string): ExtensionGenerationLease {
        if (this.#stopping)
            throw extensionFailure(id, undefined, new Error("Extension host is stopping."));
        const active = this.#active.get(id);
        if (active === undefined) {
            const entry = this.#registrySnapshot?.extensions[id];
            if (entry === undefined) throw extensionNotFound(id);
            throw extensionNotActive(id);
        }
        if (active.state === "faulted") {
            throw extensionFailure(
                id,
                active.generation,
                active.faultError ?? new Error(`Extension ${id} sandbox faulted.`),
            );
        }
        return active.acquire();
    }

    getCatalogExtension(id: string): ExtensionCatalogGeneration | undefined {
        if (!this.#started || this.#stopping) return undefined;
        return this.#catalog.getExtension(id);
    }

    listDeclarations(pointId: string): readonly ExtensionCatalogRegistration[] {
        if (!this.#started || this.#stopping) return [];
        return this.#catalog.list(pointId);
    }

    listSecretSlots() {
        if (!this.#started || this.#stopping) return [];
        return this.#catalog.listSecretSlots();
    }

    async acquireRegistration(
        pointId: string,
        id: string,
        expected?: Pick<ExtensionCatalogRegistration, "extensionId" | "declaration">,
    ): Promise<ExtensionRegistrationLease> {
        return await this.acquireRegistrationForCaller(undefined, pointId, id, expected);
    }

    async acquireRegistrationForCaller(
        callerExtensionId: string | undefined,
        pointId: string,
        id: string,
        expected?: Pick<ExtensionCatalogRegistration, "extensionId" | "declaration">,
    ): Promise<ExtensionRegistrationLease> {
        if (this.#stopping) throw new Error("Extension host is stopping.");
        const catalog = this.#catalog.get(pointId, id);
        if (catalog === undefined) {
            throw new Error(`No Extension registration for ${pointId}/${id}.`);
        }
        const identity = expected ?? catalog;
        assertRegistrationIdentity(identity, catalog);
        const active = this.#active.get(catalog.extensionId);
        if (active?.generation === catalog.generation && active.state === "active") {
            return this.#acquireRegistrationFromGeneration(
                catalog.extensionId,
                active,
                pointId,
                id,
            );
        }
        if (callerExtensionId !== undefined && this.#activating.has(callerExtensionId)) {
            if (this.#activating.has(catalog.extensionId)) {
                throw extensionInvalid(
                    callerExtensionId,
                    `cannot re-entrantly invoke activating Extension ${catalog.extensionId}`,
                );
            }
            return await this.#acquireRegistrationUnlocked(pointId, id, identity);
        }
        return await this.#exclusive(
            async () => await this.#acquireRegistrationUnlocked(pointId, id, identity),
        );
    }

    async #acquireRegistrationUnlocked(
        pointId: string,
        id: string,
        identity: Pick<ExtensionCatalogRegistration, "extensionId" | "declaration">,
    ): Promise<ExtensionRegistrationLease> {
        if (!this.#started && this.#activating.size === 0) {
            this.#assertRunning();
        } else if (this.#stopping) {
            this.#assertRunning();
        }
        const current = this.#catalog.get(pointId, id);
        if (current === undefined) {
            throw new Error(`No Extension registration for ${pointId}/${id}.`);
        }
        assertRegistrationIdentity(identity, current);
        const currentActive = this.#active.get(current.extensionId);
        if (currentActive?.state === "faulted")
            await this.#recoverFaulted(current.extensionId, currentActive);
        const available = this.#active.get(current.extensionId);
        if (available?.generation === current.generation && available.state === "active") {
            return this.#acquireRegistrationFromGeneration(
                current.extensionId,
                available,
                pointId,
                id,
            );
        }
        await this.#activateCatalogEntry(current.extensionId);
        const resolved = this.#catalog.get(pointId, id);
        if (resolved === undefined) {
            throw new Error(`No Extension registration for ${pointId}/${id}.`);
        }
        assertRegistrationIdentity(identity, resolved);
        const activated = this.#active.get(resolved.extensionId);
        if (activated === undefined || activated.generation !== resolved.generation) {
            throw extensionNotActive(resolved.extensionId);
        }
        return this.#acquireRegistrationFromGeneration(
            resolved.extensionId,
            activated,
            pointId,
            id,
        );
    }

    #acquireRegistrationFromGeneration(
        extensionId: string,
        generation: ExtensionGeneration,
        pointId: string,
        id: string,
    ): ExtensionRegistrationLease {
        const lease = generation.acquire();
        const registration = lease.registrations.get(pointId, id);
        if (registration === undefined) {
            lease.release();
            throw new Error(
                `Extension registration disappeared during acquisition: ${pointId}/${id}.`,
            );
        }
        const catalog = this.#catalog.get(pointId, id);
        if (
            catalog === undefined ||
            catalog.extensionId !== extensionId ||
            !isDeepStrictEqual(catalog.declaration, registration.declaration)
        ) {
            lease.release();
            throw new Error(`Extension registration ${pointId}/${id} declaration changed.`);
        }
        return { extensionId, lease, registration };
    }

    async activateGeneration(id: string, generation: string): Promise<void> {
        await this.#exclusive(async () => {
            this.#assertRunning();
            const candidate = await this.#loadOrThrow(id, generation, true);
            const snapshot = this.#requireRegistry();
            const next = cloneExtensionRegistry(snapshot);
            next.extensions[id] = {
                enabled: true,
                lastKnownGoodGeneration: generation,
                selectedGeneration: generation,
            };
            await this.#commitOrThrow(id, generation, candidate, snapshot, next);
        });
    }

    /**
     * Validate one immutable generation and select its catalog.
     * Eager enabled generations are activated again as a fresh steady-state runtime.
     */
    async selectGeneration(id: string, generation: string): Promise<void> {
        await this.#exclusive(async () => {
            this.#assertRunning();
            const preSnapshot = this.#requireRegistry();
            const willBeEnabled = preSnapshot.extensions[id]?.enabled ?? true;
            const candidate = await this.#loadOrThrow(id, generation, true, willBeEnabled);

            let validationFailure: unknown;
            try {
                this.#assertManifestReplaceable(id, generation, candidate.manifest, willBeEnabled);
                if (candidate.state === "faulted") {
                    throw (
                        candidate.faultError ??
                        new Error(`Extension generation ${generation} faulted during validation.`)
                    );
                }
            } catch (error) {
                validationFailure = error;
            }
            const retireError = await this.#retirement.retire(id, candidate).then(
                () => undefined,
                (e: unknown) => e,
            );
            if (validationFailure !== undefined || retireError !== undefined) {
                const failures = [validationFailure, retireError].filter((e) => e !== undefined);
                const cause =
                    failures.length === 1
                        ? failures[0]
                        : new AggregateError(
                              failures,
                              `Extension ${id} generation ${generation} validation cleanup was incomplete.`,
                          );
                throw extensionFailure(id, generation, cause);
            }

            const snapshot = this.#requireRegistry();
            const next = cloneExtensionRegistry(snapshot);
            const enabled = snapshot.extensions[id]?.enabled ?? true;
            next.extensions[id] = {
                enabled,
                lastKnownGoodGeneration: generation,
                selectedGeneration: generation,
            };
            if (enabled && (await this.#wantsEagerActivation(id, candidate.manifest))) {
                const runtime = await this.#loadOrThrow(id, generation, false);
                await this.#commitOrThrow(id, generation, runtime, snapshot, next);
                return;
            }
            await this.#registry.write(next);
            this.#registrySnapshot = next;
            this.#dirtyIds.add(id);
            if (enabled) {
                this.#config.replace(id, generation, candidate.manifest);
                this.#replaceCatalog(id, generation, candidate.manifest);
            } else {
                this.#config.remove(id);
                this.#removeCatalog(id);
            }

            const active = this.#active.get(id);
            this.#clearRecoveryTimer(id);
            if (active !== undefined) {
                this.#active.delete(id);
                this.#retirement.track(id, active);
            }
            this.#clearFailures(id);
        });
    }

    async reload(id: string): Promise<void> {
        await this.#exclusive(async () => {
            this.#assertRunning();
            const snapshot = this.#requireRegistry();
            const entry = snapshot.extensions[id];
            if (entry === undefined) throw extensionNotFound(id);
            if (!entry.enabled) throw extensionNotActive(id, "disabled");
            const generation = entry.selectedGeneration;
            if (generation === undefined) throw extensionInvalid(id, "has no selected generation");
            const candidate = await this.#loadOrThrow(id, generation, false, true, true);
            const next = cloneExtensionRegistry(snapshot);
            next.extensions[id] = { ...entry, lastKnownGoodGeneration: generation };
            await this.#commitOrThrow(id, generation, candidate, snapshot, next, true);
        });
    }

    async enable(id: string): Promise<void> {
        await this.#exclusive(async () => {
            this.#assertRunning();
            const snapshot = this.#requireRegistry();
            const entry = snapshot.extensions[id];
            if (entry === undefined) throw extensionNotFound(id);
            await this.#catalogEntry(id, { ...entry, enabled: true }, true);
            const enabledCatalog = this.#catalog.getExtension(id);
            if (
                enabledCatalog !== undefined &&
                (await this.#wantsEagerActivation(id, enabledCatalog.manifest))
            ) {
                await this.#activateCatalogEntry(id, "eager");
            }
        });
    }

    resolveDisableTargets(id: string, options?: { cascade?: boolean }): readonly string[] {
        if (options?.cascade !== true) return [id];
        return resolveCascadeDisableOrder(id, this.#catalog.listManifests());
    }

    async disable(id: string, options?: { cascade?: boolean }): Promise<void> {
        await this.#exclusive(async () => {
            this.#assertRunning();
            const snapshot = this.#requireRegistry();
            const entry = snapshot.extensions[id];
            if (entry === undefined) throw extensionNotFound(id);
            const activeManifests = this.#catalog.listManifests();
            const directDependents = listDirectStrongDependents(id, activeManifests);
            if (directDependents.length > 0 && options?.cascade !== true) {
                throw extensionDependencyUnsatisfied(
                    id,
                    `is required by enabled Extension(s): ${directDependents.join(", ")}. Disable dependents first or pass --cascade`,
                    { dependents: [...directDependents] },
                );
            }
            const targets =
                options?.cascade === true ? resolveCascadeDisableOrder(id, activeManifests) : [id];
            const next = cloneExtensionRegistry(snapshot);
            let registryChanged = false;
            for (const targetId of targets) {
                const targetEntry = next.extensions[targetId];
                if (targetEntry !== undefined && targetEntry.enabled) {
                    next.extensions[targetId] = {
                        ...targetEntry,
                        enabled: false,
                    };
                    registryChanged = true;
                }
            }
            if (registryChanged) {
                await this.#registry.write(next);
                this.#registrySnapshot = next;
            }
            for (const targetId of targets) {
                this.#dirtyIds.add(targetId);
                this.#config.remove(targetId);
                this.#removeCatalog(targetId);
                const active = this.#active.get(targetId);
                this.#clearRecoveryTimer(targetId);
                if (active !== undefined) {
                    this.#active.delete(targetId);
                    this.#retirement.track(targetId, active);
                }
                this.#failures.delete(targetId);
                this.#runtimeFailures.delete(targetId);
            }
        });
    }

    async waitForDrain(id: string): Promise<void> {
        await this.#retirement.waitForDrain(id);
    }

    async forget(id: string): Promise<void> {
        await this.#exclusive(async () => {
            this.#assertRunning();
            const snapshot = this.#requireRegistry();
            if (snapshot.extensions[id] === undefined) throw extensionNotFound(id);
            if (this.#active.has(id) || this.#retirement.has(id)) {
                throw extensionInvalid(id, "still has active or draining generations");
            }
            const next = cloneExtensionRegistry(snapshot);
            delete next.extensions[id];
            await this.#registry.write(next);
            this.#registrySnapshot = next;
            this.#dirtyIds.add(id);
            this.#clearRecoveryTimer(id);
            this.#config.remove(id);
            this.#removeCatalog(id);
            this.#failures.delete(id);
            this.#runtimeFailures.delete(id);
        });
    }

    async retireInstanceGeneration(instance: string): Promise<void> {
        await this.#withLifecycleGenerations(async (generations) => {
            const failures: unknown[] = [];
            const event = { instance };
            await broadcastToGenerations(
                generations,
                (generation) => generation.instanceGenerationRetired(event),
                (id) =>
                    `Extension ${id} failed to handle Instance generation retirement for ${instance}.`,
                `Extensions failed to handle Instance generation retirement for ${instance}.`,
            ).catch((error) => failures.push(error));
            await retireInstanceHostResources(generations, instance).catch((error) =>
                failures.push(error),
            );
            if (failures.length === 1) throw failures[0];
            if (failures.length > 1) {
                throw new AggregateError(
                    failures,
                    `Extension Instance generation retirement was incomplete for ${instance}.`,
                );
            }
        });
    }

    async contextEnvironmentRetired(input: {
        ctxId: string;
        instance: string;
        reason: "disabled" | "expired";
    }): Promise<void> {
        await this.#withLifecycleGenerations(async (generations) => {
            await broadcastToGenerations(
                generations,
                (generation) => generation.contextEnvironmentRetired(input),
                (id) =>
                    `Extension ${id} failed to handle retired Context environment ${input.ctxId}.`,
                `Extensions failed to handle retired Context environment ${input.ctxId}.`,
            );
        });
    }

    async #withLifecycleGenerations(
        operation: (generations: ReadonlyMap<string, ExtensionGeneration>) => Promise<void>,
    ): Promise<void> {
        // Snapshot and pin every concrete runtime before any callback can reenter
        // Host mutation. A content hash does not identify a runtime after reload.
        const generations = new Map(this.#active);
        const leases: ExtensionGenerationLease[] = [];
        try {
            for (const generation of generations.values()) {
                leases.push(generation.acquireLifecycleLease());
            }
            await operation(generations);
        } finally {
            for (const lease of leases) lease.release();
        }
    }

    #notifyChange(): void {
        for (const listener of this.#listeners) listener();
    }

    #replaceCatalog(id: string, generation: string, manifest: ExtensionManifest): void {
        this.#catalog.replace(id, generation, manifest);
        this.#dirtyIds.add(id);
        if (this.#started) this.#notifyChange();
    }

    #removeCatalog(id: string): void {
        this.#catalog.remove(id);
        this.#dirtyIds.add(id);
        if (this.#started) this.#notifyChange();
    }

    async readPersistedRegistry(): Promise<ExtensionRegistrySnapshot> {
        return await this.#registry.read();
    }

    async list(): Promise<ExtensionRuntimeRecord[]> {
        const snapshot = this.#registrySnapshot ?? (await this.#registry.read());
        if (this.#registrySnapshot === undefined) this.#registrySnapshot = snapshot;
        return Object.entries(snapshot.extensions)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([id, entry]) => this.#record(id, entry));
    }

    async readPublicState<Result>(
        read: (state: { extensions: ExtensionPublicRuntimeRecord[]; revision: number }) => Result,
    ): Promise<Result> {
        const objectRegistry = this.#objectRegistry;
        if (objectRegistry === undefined)
            throw new Error("Extension object registry is not configured.");
        return await this.#exclusive(async () => {
            await this.list();
            const state = {
                extensions: Object.entries(this.#requireRegistry().extensions)
                    .sort(([left], [right]) => left.localeCompare(right))
                    .map(([id, entry]): ExtensionPublicRuntimeRecord => {
                        const { retired: _retired, ...record } = this.#record(id, entry, true);
                        return record;
                    }),
                revision: objectRegistry.revision,
            };
            return read(state);
        });
    }

    #ensureEventStream(id: string): StreamNode | undefined {
        const registry = this.#objectRegistry;
        if (!registry) return undefined;
        const eventsPath = `/extensions/${id}/events`;
        const expectedUuid = deriveCapabilityUuid(
            "00000000-0000-5000-8000-000000000001",
            eventsPath,
        );
        const existing = registry.getControlObject(eventsPath);
        if (existing && existing.uuid !== expectedUuid) {
            this.#eventStreams.delete(id);
            return undefined;
        }
        let stream = this.#eventStreams.get(id);
        if (stream && existing?.uuid !== stream.uuid) {
            this.#eventStreams.delete(id);
            stream = undefined;
        }
        if (!stream) {
            stream = existing
                ? registry.getStream(existing.uuid)
                : registry.stream(eventsPath, "stream", expectedUuid, {
                      maxAgeMs: 30 * 86_400_000,
                      maxBytes: 16 * 1024 * 1024,
                      maxEntries: 1000,
                  });
            if (stream) this.#eventStreams.set(id, stream);
        }
        return stream;
    }

    ensureExtensionNode(id: string): void {
        const registry = this.#objectRegistry;
        if (registry === undefined) return;
        const entry = this.#registrySnapshot?.extensions[id];
        const nodePath = `/extensions/${id}`;
        const existing = registry.getControlObject(nodePath);
        if (entry === undefined) {
            if (existing?.definitionId === "extension.item") {
                registry.removeControlObject(nodePath);
            }
            return;
        }
        if (existing === undefined || existing.definitionId === "extension.item") {
            registry.upsertControlObject(
                nodePath,
                "extension.item",
                entry.enabled ? "active" : "disabled",
                "state",
            );
        }
    }

    async readManifestForExtension(id: string): Promise<ExtensionManifest | undefined> {
        const active = this.#active.get(id)?.manifest;
        if (active !== undefined) return active;
        const catalog = this.#catalog.getExtension(id)?.manifest;
        if (catalog !== undefined) return catalog;
        const entry = this.#registrySnapshot?.extensions[id];
        if (entry === undefined) return undefined;
        return (await this.#readStartupManifest(id, entry))?.manifest;
    }

    hasOwnedConfigDomain(id: string): boolean {
        return this.#config.hasPublished(id);
    }

    #syncExtensionObjects(): void {
        const registry = this.#objectRegistry;
        if (registry === undefined || this.#dirtyIds.size === 0) return;
        const changed = [...this.#dirtyIds].sort();
        this.#dirtyIds.clear();
        const extensions = this.#registrySnapshot?.extensions ?? {};
        for (const id of changed) {
            const entry = extensions[id];
            const nodePath = `/extensions/${id}`;
            if (entry === undefined) {
                const eventsPath = `${nodePath}/events`;
                const expectedUuid = deriveCapabilityUuid(
                    "00000000-0000-5000-8000-000000000001",
                    eventsPath,
                );
                if (registry.getControlObject(eventsPath)?.uuid === expectedUuid) {
                    registry.removeControlObject(eventsPath);
                }
                this.#eventStreams.delete(id);
                this.ensureExtensionNode(id);
                continue;
            }
            this.#ensureEventStream(id);
            this.ensureExtensionNode(id);
        }
        registry.notify("extension", { extensionIds: changed }, "/extensions");
    }

    #appendExtensionEvent(
        id: string,
        type: string,
        level: "info" | "warn" | "error",
        payload: Record<string, JsonValue>,
    ): void {
        this.#ensureEventStream(id)?.append(type, level, payload);
    }

    async stop(): Promise<void> {
        await this.#exclusive(async () => {
            if (this.#stopping) return;
            this.#stopping = true;
            for (const timer of this.#recoveryTimers.values()) clearTimeout(timer);
            this.#recoveryTimers.clear();
            for (const id of Object.keys(this.#registrySnapshot?.extensions ?? {})) {
                this.#dirtyIds.add(id);
            }
            for (const [id, generation] of this.#active) {
                this.#dirtyIds.add(id);
                this.#retirement.track(id, generation);
            }
            this.#active.clear();
            this.#config.clear();
        });
        await this.#retirement.drainAll();
    }

    async #readStartupManifest(
        id: string,
        entry: ExtensionRegistryEntry,
    ): Promise<{ generation: string; manifest: ExtensionManifest } | undefined> {
        const candidates = uniqueDefined(entry.selectedGeneration, entry.lastKnownGoodGeneration);
        if (candidates.length === 0) {
            this.#recordFailure(
                id,
                undefined,
                new Error(`Extension ${id} has no selected generation.`),
            );
            return undefined;
        }
        for (const generation of candidates) {
            try {
                const manifest = await this.#loader.readManifest(id, generation);
                return { generation, manifest };
            } catch (error) {
                this.#recordFailure(id, generation, error);
            }
        }
        return undefined;
    }

    async #catalogEntry(
        id: string,
        entry: ExtensionRegistryEntry,
        throwOnFailure = false,
        preloaded?: { generation: string; manifest: ExtensionManifest },
    ): Promise<void> {
        const candidates = uniqueDefined(
            preloaded?.generation,
            entry.selectedGeneration,
            entry.lastKnownGoodGeneration,
        );
        if (candidates.length === 0) {
            const error = new Error(`Extension ${id} has no selected generation.`);
            this.#recordFailure(id, undefined, error);
            if (throwOnFailure) throw error;
            return;
        }
        let selectedFailure: unknown;
        for (const generation of candidates) {
            let manifest: ExtensionManifest;
            try {
                manifest =
                    preloaded !== undefined && preloaded.generation === generation
                        ? preloaded.manifest
                        : await this.#loader.readManifest(id, generation);
                this.#assertManifestReplaceable(id, generation, manifest, true);
            } catch (error) {
                selectedFailure ??= error;
                this.#recordFailure(id, generation, error);
                continue;
            }
            const snapshot = this.#requireRegistry();
            const current = snapshot.extensions[id];
            if (current === undefined) throw extensionNotFound(id);
            if (!current.enabled || current.selectedGeneration !== generation) {
                const next = cloneExtensionRegistry(snapshot);
                next.extensions[id] = {
                    ...current,
                    enabled: true,
                    selectedGeneration: generation,
                };
                await this.#registry.write(next);
                this.#registrySnapshot = next;
            }
            this.#config.replace(id, generation, manifest);
            this.#replaceCatalog(id, generation, manifest);
            this.#clearFailures(id);
            return;
        }
        const failure =
            selectedFailure ?? new Error(`Extension ${id} has no usable manifest generation.`);
        if (throwOnFailure) throw failure;
    }

    async #activateCatalogEntry(
        id: string,
        mode: "eager" | "required" = "required",
    ): Promise<void> {
        const snapshot = this.#requireRegistry();
        const entry = snapshot.extensions[id];
        if (entry === undefined) throw extensionNotFound(id);
        if (!entry.enabled) throw extensionNotActive(id, "disabled");
        const catalog = this.#catalog.getExtension(id);
        if (catalog === undefined)
            throw extensionNotActive(id, "not present in the static catalog");
        const existing = this.#active.get(id);
        if (existing?.state === "faulted") await this.#recoverFaulted(id, existing);
        if (
            this.#active.get(id)?.state === "active" &&
            this.#active.get(id)?.generation === catalog.generation
        )
            return;

        const candidates = uniqueDefined(catalog.generation, entry.lastKnownGoodGeneration);
        let selectedFailure: unknown;
        for (const generation of candidates) {
            let candidate: ExtensionGeneration;
            try {
                const manifest = await this.#preflightGeneration(id, generation);
                if (mode === "eager" && manifest.activation !== "eager") {
                    await this.#catalogEntry(
                        id,
                        { ...entry, selectedGeneration: generation },
                        true,
                    );
                    return;
                }
                candidate = await this.#loadCandidate(id, generation);
            } catch (error) {
                selectedFailure ??= error;
                this.#recordFailure(id, generation, error);
                continue;
            }
            const currentSnapshot = this.#requireRegistry();
            const current = currentSnapshot.extensions[id];
            if (current === undefined) {
                throw await this.#retireWithCause(
                    id,
                    candidate,
                    extensionNotFound(id),
                    `Extension ${id} disappeared after candidate load and cleanup was incomplete.`,
                );
            }
            const next = cloneExtensionRegistry(currentSnapshot);
            next.extensions[id] = {
                ...current,
                enabled: true,
                lastKnownGoodGeneration: generation,
                selectedGeneration: generation,
            };
            try {
                await this.#commitCandidate(id, candidate, currentSnapshot, next);
            } catch (error) {
                if (!(error instanceof ExtensionCandidatePublicationError)) {
                    this.#recordFailure(id, generation, error);
                    throw error;
                }
                selectedFailure ??= error.cause ?? error;
                this.#recordFailure(id, generation, error.cause ?? error);
                continue;
            }
            this.#clearFailures(id);
            return;
        }
        throw extensionFailure(
            id,
            catalog.generation,
            selectedFailure ?? new Error(`Extension ${id} could not activate.`),
        );
    }

    async #loadCandidate(id: string, generation: string): Promise<ExtensionGeneration> {
        if (this.#loader.sandboxEnabled === false) {
            // Native ESM module instances are shared for an immutable code
            // directory. Never overlap two activations of the same module.
            const active = this.#active.get(id);
            const retired = this.#retirement
                .list(id)
                .filter((entry) => entry.generation === generation);
            if (
                (active?.generation === generation && active.inFlight !== 0) ||
                retired.some((entry) => entry.inFlight !== 0)
            ) {
                throw new Error(
                    `Extension ${id} generation ${generation} is still in use; retry after its leases are released in no-sandbox mode.`,
                );
            }
            if (active?.generation === generation) {
                this.#active.delete(id);
                await this.#retirement.retire(id, active);
            }
            if (retired.length !== 0) await this.#retirement.waitForDrain(id, generation);
        }
        // A failed idle disposal must be reclaimed before reusing the same
        // generation-owned paths, even if the extension was disabled in between.
        if (this.#retirement.hasFailedIdleDisposal(id, generation)) {
            await this.#retirement.waitForDrain(id, generation);
        }
        this.#activating.add(id);
        let candidate: ExtensionGeneration;
        try {
            candidate = await this.#loader.load(id, generation);
        } finally {
            this.#activating.delete(id);
        }
        if (candidate.manifest.id !== id) {
            throw await this.#retireWithCause(
                id,
                candidate,
                new Error(
                    `Extension generation ${generation} declares id ${candidate.manifest.id}, expected ${id}.`,
                ),
                `Extension generation ${generation} identity validation failed and cleanup was incomplete.`,
            );
        }
        return candidate;
    }

    async #preflightGeneration(
        id: string,
        generation: string,
        willBeEnabled = true,
    ): Promise<ExtensionManifest> {
        const manifest = await this.#loader.readManifest(id, generation);
        this.#assertManifestReplaceable(id, generation, manifest, willBeEnabled);
        return manifest;
    }

    #assertManifestReplaceable(
        id: string,
        generation: string,
        manifest: ExtensionManifest,
        checkDeps: boolean,
    ): void {
        this.#catalog.assertCanReplace(id, generation, manifest);
        this.#config.assertCanReplace(id, generation, manifest);
        if (checkDeps) {
            const nextManifests = new Map(this.#catalog.listManifests());
            nextManifests.set(id, manifest);
            assertNoDependencyCycle(nextManifests);
            assertStrongDependenciesSatisfied(id, manifest, nextManifests);
            assertUpgradePreservesDependents(id, manifest, nextManifests);
        }
    }

    #clearFailures(id: string): void {
        this.#failures.delete(id);
        this.#runtimeFailures.delete(id);
    }

    async #loadOrThrow(
        id: string,
        generation: string,
        preflight: boolean,
        willBeEnabled = true,
        recordFailure = false,
    ): Promise<ExtensionGeneration> {
        try {
            if (preflight) await this.#preflightGeneration(id, generation, willBeEnabled);
            return await this.#loadCandidate(id, generation);
        } catch (error) {
            if (recordFailure) this.#recordFailure(id, generation, error);
            throw extensionFailure(id, generation, error);
        }
    }

    async #commitOrThrow(
        id: string,
        generation: string,
        candidate: ExtensionGeneration,
        snapshot: ExtensionRegistrySnapshot,
        next: ExtensionRegistrySnapshot,
        recordFailure = false,
    ): Promise<void> {
        try {
            await this.#commitCandidate(id, candidate, snapshot, next);
        } catch (error) {
            if (error instanceof ExtensionCandidatePublicationError) {
                const cause = error.cause ?? error;
                if (recordFailure) this.#recordFailure(id, generation, cause);
                throw extensionFailure(id, generation, cause);
            }
            throw error;
        }
        this.#clearFailures(id);
    }

    async #retireWithCause(
        id: string,
        candidate: ExtensionGeneration,
        primaryError: unknown,
        aggregateMessage: string,
    ): Promise<unknown> {
        try {
            await this.#retirement.retire(id, candidate);
            return primaryError;
        } catch (cleanupError) {
            return new AggregateError([primaryError, cleanupError], aggregateMessage);
        }
    }

    async #commitCandidate(
        id: string,
        candidate: ExtensionGeneration,
        previousRegistry: ExtensionRegistrySnapshot,
        nextRegistry: ExtensionRegistrySnapshot,
    ): Promise<void> {
        try {
            this.#assertManifestReplaceable(id, candidate.generation, candidate.manifest, true);
            candidate.activate();
        } catch (error) {
            const cause = await this.#retireWithCause(
                id,
                candidate,
                error,
                `Extension ${id} candidate activation failed and cleanup was incomplete.`,
            );
            throw new ExtensionCandidatePublicationError(candidate.generation, cause);
        }
        try {
            await this.#registry.write(nextRegistry);
        } catch (error) {
            throw await this.#retireWithCause(
                id,
                candidate,
                error,
                `Extension ${id} registry commit failed and candidate cleanup was incomplete.`,
            );
        }
        if (candidate.state !== "active") {
            const failure =
                candidate.faultError instanceof Error
                    ? candidate.faultError
                    : new Error(
                          `Extension generation ${candidate.generation} faulted before publication.`,
                      );
            const rollbackFailures: unknown[] = [];
            await this.#registry
                .write(previousRegistry)
                .catch((error) => rollbackFailures.push(error));
            await this.#retirement
                .retire(id, candidate)
                .catch((error) => rollbackFailures.push(error));
            if (rollbackFailures.length === 0) {
                throw new ExtensionCandidatePublicationError(candidate.generation, failure);
            }
            throw new AggregateError(
                [failure, ...rollbackFailures],
                `Extension ${id} candidate faulted before publication and rollback was incomplete.`,
            );
        }
        this.#registrySnapshot = nextRegistry;
        this.#config.replace(id, candidate.generation, candidate.manifest);
        this.#replaceCatalog(id, candidate.generation, candidate.manifest);
        this.#publish(id, candidate);
    }

    #publish(id: string, candidate: ExtensionGeneration): void {
        if (candidate.state !== "active") {
            throw new Error(
                `Extension generation ${candidate.generation} is not publishable from ${candidate.state}.`,
            );
        }
        const previous = this.#active.get(id);
        this.#clearRecoveryTimer(id);
        this.#active.set(id, candidate);
        this.#dirtyIds.add(id);
        candidate.onIdle((stillIdle) => {
            void this.#exclusive(async () => {
                if (this.#stopping || this.#active.get(id) !== candidate || !stillIdle()) return;
                this.#active.delete(id);
                this.#dirtyIds.add(id);
                // Keep the catalog and config published. Await disposal before
                // a subsequent invocation can reactivate this same generation.
                await this.#retirement.retire(id, candidate);
            }).catch((error: unknown) => {
                this.#warnBackgroundFailure(
                    "Extension idle retirement failed",
                    id,
                    candidate.generation,
                    error,
                    "extension.retirementFailed",
                );
            });
        });
        candidate.onFault(() => {
            if (this.#active.get(id) !== candidate) return;
            this.#recordFailure(
                id,
                candidate.generation,
                candidate.faultError ?? new Error("Extension sandbox faulted."),
            );
            this.#syncExtensionObjects();
            // Recreate only the sandbox generation. Never replay the ToolCall.
            void this.#exclusive(async () => {
                if (this.#stopping || !this.#started || this.#active.get(id) !== candidate) return;
                await this.#recoverFaulted(id, candidate);
            }).catch((error: unknown) => {
                this.#warnBackgroundFailure(
                    "Extension sandbox recovery unavailable",
                    id,
                    candidate.generation,
                    error,
                    "extension.recoveryFailed",
                );
            });
        });
        if (previous !== undefined) this.#retirement.track(id, previous);
    }

    /** Called under #exclusive. Retains the selected generation and its configuration. */
    async #recoverFaulted(id: string, previous: ExtensionGeneration): Promise<void> {
        if (this.#active.get(id) !== previous || previous.state !== "faulted") return;
        const entry = this.#requireRegistry().extensions[id];
        if (!entry?.enabled || entry.selectedGeneration !== previous.generation)
            throw extensionNotActive(id);
        const now = Date.now();
        const last = this.#recoveryAttempts.get(id);
        const attempts = last !== undefined && now - last.at < 60_000 ? last.attempts : 0;
        const cooldown = attempts === 0 ? 0 : Math.min(250 * 2 ** (attempts - 1), 10_000);
        if (last !== undefined && now - last.at < cooldown) {
            this.#scheduleRecoveryRetry(id, previous, Math.max(1, cooldown - (now - last.at) + 5));
            throw extensionFailure(
                id,
                previous.generation,
                previous.faultError ?? new Error("Extension recovery cooling down."),
            );
        }
        this.#recoveryAttempts.set(id, { attempts: attempts + 1, at: now });
        let replacement: ExtensionGeneration | undefined;
        try {
            await this.#preflightGeneration(id, previous.generation);
            replacement = await this.#loadCandidate(id, previous.generation);
            replacement.activate();
            if (replacement.state !== "active")
                throw replacement.faultError ?? new Error("Extension recovery faulted.");
            this.#publish(id, replacement);
            this.#failures.delete(id);
            this.#runtimeFailures.delete(id);
            this.#appendExtensionEvent(id, "extension.recovered", "info", {
                generation: previous.generation,
            });
        } catch (error) {
            let failure = error;
            if (replacement !== undefined && this.#active.get(id) !== replacement) {
                try {
                    await this.#retirement.retire(id, replacement);
                } catch (cleanupError) {
                    failure = new AggregateError(
                        [error, cleanupError],
                        `Extension ${id} recovery failed and candidate cleanup was incomplete.`,
                    );
                }
            }
            this.#recordFailure(id, previous.generation, failure);
            throw extensionFailure(id, previous.generation, failure);
        }
    }

    #clearRecoveryTimer(id: string): void {
        const timer = this.#recoveryTimers.get(id);
        if (timer !== undefined) {
            clearTimeout(timer);
            this.#recoveryTimers.delete(id);
        }
    }

    #scheduleRecoveryRetry(id: string, previous: ExtensionGeneration, delayMs: number): void {
        if (this.#stopping || this.#recoveryTimers.has(id)) return;
        const timer = setTimeout(() => {
            this.#recoveryTimers.delete(id);
            void this.#exclusive(async () => {
                if (this.#stopping || !this.#started || this.#active.get(id) !== previous) return;
                await this.#recoverFaulted(id, previous);
            }).catch((error: unknown) => {
                this.#warnBackgroundFailure(
                    "Extension sandbox deferred recovery unavailable",
                    id,
                    previous.generation,
                    error,
                    "extension.recoveryFailed",
                );
            });
        }, delayMs);
        timer.unref();
        this.#recoveryTimers.set(id, timer);
    }

    #record(id: string, entry: ExtensionRegistryEntry, publicView = false): ExtensionRuntimeRecord {
        return projectExtensionRuntimeRecord({
            active: this.#active.get(id),
            catalogManifest: this.#catalog.getExtension(id)?.manifest,
            entry,
            failure: (publicView ? this.#runtimeFailures : this.#failures).get(id),
            id,
            retired: publicView ? [] : this.#retirement.list(id),
        });
    }

    #recordFailure(
        id: string,
        generation: string | undefined,
        error: unknown,
        retirement = false,
    ): void {
        const failure = {
            ...(generation === undefined ? {} : { generation }),
            message: error instanceof Error ? error.message : String(error),
        };
        this.#failures.set(id, failure);
        if (!retirement) {
            this.#runtimeFailures.set(id, failure);
            this.#dirtyIds.add(id);
        }
        this.#appendExtensionEvent(
            id,
            retirement ? "extension.retirementFailed" : "extension.failed",
            "error",
            {
                ...(generation === undefined ? {} : { generation }),
                message: failure.message,
            },
        );
    }

    async #wantsEagerActivation(id: string, manifest: ExtensionManifest): Promise<boolean> {
        if (manifest.activation !== "eager") return false;
        if (this.#shouldActivateEager === undefined) return true;
        return await this.#shouldActivateEager(id, manifest);
    }

    #requireRegistry(): ExtensionRegistrySnapshot {
        if (this.#registrySnapshot !== undefined) return this.#registrySnapshot;
        throw new Error("Extension host has not loaded its registry.");
    }

    #assertRunning(): void {
        if (!this.#started)
            throw extensionFailure("host", undefined, new Error("Extension host has not started."));
        if (this.#stopping)
            throw extensionFailure("host", undefined, new Error("Extension host is stopping."));
    }

    #warnBackgroundFailure(
        message: string,
        extensionId: string,
        generation: string,
        error: unknown,
        fallbackCode: string,
    ): void {
        console.warn(message, {
            extensionId,
            generation,
            errorCode:
                error instanceof Error && "code" in error ? String(error.code) : fallbackCode,
        });
    }

    async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
        const previous = this.#mutationTail;
        let release!: () => void;
        this.#mutationTail = new Promise<void>((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await operation();
        } finally {
            try {
                this.#syncExtensionObjects();
            } finally {
                release();
            }
        }
    }
}

function assertRegistrationIdentity(
    expected: Pick<ExtensionCatalogRegistration, "extensionId" | "declaration">,
    current: ExtensionCatalogRegistration,
): void {
    if (
        expected.extensionId !== current.extensionId ||
        !isDeepStrictEqual(expected.declaration, current.declaration)
    ) {
        throw new Error(
            `Extension registration ${current.pointId}/${current.id} declaration changed.`,
        );
    }
}

function uniqueDefined(...values: readonly (string | undefined)[]): string[] {
    return [...new Set(values.filter((value): value is string => value !== undefined))];
}

interface ExtensionFailureRecord {
    generation?: string;
    message: string;
}

class ExtensionConfigPublisher {
    readonly #objectRegistry?: ObjectRegistry;
    readonly #published = new Set<string>();
    readonly #registry: ConfigRegistry;

    constructor(
        registry: ConfigRegistry = createCoreConfigRegistry(),
        objectRegistry?: ObjectRegistry,
    ) {
        this.#registry = registry;
        this.#objectRegistry = objectRegistry;
    }

    hasPublished(id: string): boolean {
        const def = this.#registry.get(id);
        return (
            this.#published.has(id) ||
            (def?.owner.kind === "extension" && def.owner.extensionId === id)
        );
    }

    assertCanReplace(id: string, generation: string, manifest: ExtensionManifest): void {
        if (manifest.config === undefined) return;
        if (manifest.config.coreAccess !== undefined) {
            assertExtensionCoreConfigAccess(id, this.#registry, manifest.config.coreAccess);
        }
        const definition = extensionConfigDomainDefinition(id, generation, manifest.config);
        if (definition !== undefined) this.#registry.assertCanReplace(definition);
    }

    replace(id: string, generation: string, manifest: ExtensionManifest): void {
        if (manifest.config === undefined) {
            this.remove(id);
            return;
        }
        if (manifest.config.coreAccess !== undefined) {
            assertExtensionCoreConfigAccess(id, this.#registry, manifest.config.coreAccess);
        }
        const definition = extensionConfigDomainDefinition(id, generation, manifest.config);
        if (definition === undefined) {
            this.remove(id);
            return;
        }
        this.#registry.replace(definition);
        this.#published.add(id);
        this.#objectRegistry?.ensureState<Record<string, JsonValue> | null>(
            `/config/extensions/${id}`,
            "config.extension",
            null,
            "sqlite",
        );
    }

    remove(id: string): void {
        const definition = this.#registry.get(id);
        if (definition?.owner.kind === "extension" && definition.owner.extensionId === id) {
            this.#registry.remove(id, definition.owner);
        }
        this.#published.delete(id);
    }

    clear(): void {
        for (const id of [...this.#published]) this.remove(id);
    }
}

function projectExtensionRuntimeRecord(input: {
    active?: ExtensionGeneration;
    catalogManifest?: ExtensionManifest;
    entry: ExtensionRegistryEntry;
    failure?: ExtensionFailureRecord;
    id: string;
    retired: readonly ExtensionRetiredGenerationRecord[];
}): ExtensionRuntimeRecord {
    const manifest = input.active?.manifest ?? input.catalogManifest;
    const activeFailure =
        input.active?.state === "faulted"
            ? {
                  generation: input.active.generation,
                  message:
                      input.active.faultError instanceof Error
                          ? input.active.faultError.message
                          : String(input.active.faultError ?? "Extension sandbox faulted."),
              }
            : undefined;
    const failure = activeFailure ?? input.failure;
    return {
        ...(input.active === undefined ? {} : { activeGeneration: input.active.generation }),
        enabled: input.entry.enabled,
        ...(failure === undefined ? {} : { failure: { ...failure } }),
        id: input.id,
        ...(input.entry.lastKnownGoodGeneration === undefined
            ? {}
            : { lastKnownGoodGeneration: input.entry.lastKnownGoodGeneration }),
        ...(manifest === undefined ? {} : { name: manifest.name }),
        retired: [...input.retired],
        ...(input.entry.selectedGeneration === undefined
            ? {}
            : { selectedGeneration: input.entry.selectedGeneration }),
        state: !input.entry.enabled
            ? "disabled"
            : input.active?.state === "faulted"
              ? "failed"
              : input.active !== undefined
                ? "active"
                : failure !== undefined
                  ? "failed"
                  : "installed",
        ...(manifest === undefined ? {} : { version: manifest.version }),
    };
}

async function broadcastToGenerations(
    active: ReadonlyMap<string, ExtensionGeneration>,
    invoke: (generation: ExtensionGeneration) => Promise<void>,
    itemMessage: (id: string) => string,
    summaryMessage: string,
): Promise<void> {
    const failures: unknown[] = [];
    await Promise.all(
        [...active.entries()].map(async ([id, generation]) => {
            try {
                await invoke(generation);
            } catch (error) {
                failures.push(new Error(itemMessage(id), { cause: error }));
            }
        }),
    );
    if (failures.length > 0) throw new AggregateError(failures, summaryMessage);
}

async function retireInstanceHostResources(
    active: ReadonlyMap<string, ExtensionGeneration>,
    instance: string,
): Promise<void> {
    await broadcastToGenerations(
        active,
        (generation) => generation.retireInstanceHostResources(instance),
        (id) => `Extension ${id} failed to retire host-managed resources for instance ${instance}.`,
        `Extensions failed to retire host-managed resources for instance ${instance}.`,
    );
}
