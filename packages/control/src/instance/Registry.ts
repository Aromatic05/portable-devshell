import type { Instance } from "@portable-devshell/core";
import { resolveEffectiveInstanceId } from "@portable-devshell/shared";

export class InstanceRegistry {
    readonly #instances = new Map<string, Instance>();
    readonly #byId = new Map<string, Instance>();
    readonly #idByInstance = new WeakMap<Instance, string>();
    readonly #adding = new Set<(instance: Instance) => () => void>();
    readonly #detached = new Set<(instance: Instance) => void>();

    constructor(instances: readonly Instance[]) {
        for (const instance of instances) {
            const id = resolveEffectiveInstanceId(instance.config);
            const existingById = this.#byId.get(id);
            if (
                existingById !== undefined &&
                existingById.config.name !== instance.config.name
            ) {
                throw new Error(
                    `Duplicate instance id ${id} for ${instance.config.name} and ${existingById.config.name}.`,
                );
            }
            const replaced = this.#instances.get(instance.config.name);
            if (replaced !== undefined) {
                const replacedId =
                    this.#idByInstance.get(replaced) ??
                    resolveEffectiveInstanceId(replaced.config);
                if (this.#byId.get(replacedId) === replaced) {
                    this.#byId.delete(replacedId);
                }
            }
            this.#instances.set(instance.config.name, instance);
            this.#byId.set(id, instance);
            this.#idByInstance.set(instance, id);
        }
    }

    get(name: string): Instance | undefined {
        return this.#instances.get(name);
    }

    getById(id: string): Instance | undefined {
        return this.#byId.get(id.toLowerCase());
    }

    /** Install contributions before an instance becomes visible to consumers. */
    onAdding(install: (instance: Instance) => () => void): () => void {
        this.#adding.add(install);
        return () => this.#adding.delete(install);
    }

    /** Notify listeners synchronously whenever an instance is detached. */
    onDetached(listener: (instance: Instance) => void): () => void {
        this.#detached.add(listener);
        return () => this.#detached.delete(listener);
    }

    add(instance: Instance): void {
        if (this.#instances.has(instance.config.name)) {
            throw new Error(
                `Cannot add active instance generation ${instance.config.name}; remove the current generation first.`,
            );
        }
        const id = resolveEffectiveInstanceId(instance.config);
        const existingById = this.#byId.get(id);
        if (existingById !== undefined) {
            throw new Error(
                `Cannot add instance ${instance.config.name}: id ${id} is already owned by active instance ${existingById.config.name}.`,
            );
        }
        const releases: Array<() => void> = [];
        try {
            for (const install of this.#adding) releases.push(install(instance));
        } catch (error) {
            const failures: unknown[] = [error];
            for (const release of releases.reverse()) {
                try {
                    release();
                } catch (rollbackError) {
                    failures.push(rollbackError);
                }
            }
            if (failures.length === 1) throw error;
            throw new AggregateError(failures, `Instance ${instance.config.name} registration rollback failed.`);
        }
        this.#instances.set(instance.config.name, instance);
        this.#byId.set(id, instance);
        this.#idByInstance.set(instance, id);
    }

    async remove(
        name: string,
        expected?: Instance,
        onRemoved?: () => void,
    ): Promise<Instance | undefined> {
        const detached = this.detach(name, expected, onRemoved);
        if (detached === undefined) return undefined;
        await detached.retirement;
        return detached.instance;
    }

    /** Remove visibility synchronously; let the coordinator await drain after committing. */
    detach(
        name: string,
        expected?: Instance,
        onRemoved?: () => void,
    ): { instance: Instance; retirement: Promise<void> } | undefined {
        const instance = this.#instances.get(name);
        if (instance === undefined) return undefined;
        if (expected !== undefined && instance !== expected) {
            throw new Error(`Cannot remove stale instance generation ${name}.`);
        }
        const retirement = instance.retire();
        // If the caller fails before awaiting drain, this rejection is still
        // handled. The original promise remains available for error reporting.
        void retirement.catch(() => undefined);
        this.#instances.delete(name);
        const registeredId =
            this.#idByInstance.get(instance) ??
            resolveEffectiveInstanceId(instance.config);
        if (this.#byId.get(registeredId) === instance) {
            this.#byId.delete(registeredId);
        }
        this.#idByInstance.delete(instance);
        for (const listener of [...this.#detached]) {
            try {
                listener(instance);
            } catch {
                // Best-effort detachment notification.
            }
        }
        onRemoved?.();
        return { instance, retirement };
    }

    list(): readonly Instance[] {
        return [...this.#instances.values()];
    }
}
