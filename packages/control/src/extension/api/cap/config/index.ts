import { Input, type ControlConfig, type JsonValue } from "@portable-devshell/shared";
import type {
    ExtensionConfig,
    ExtensionConfigChange,
    ExtensionConfigDeclaration,
    ExtensionCoreConfigAccess,
    ExtensionJsonValue,
} from "@portable-devshell/extension";
import type { ExtensionCoreConfigCapability } from "@portable-devshell/extension/config";

import type {
    ConfigDomainDefinition,
    ConfigPathPermission,
    ConfigRegistry,
    ControlConfigMutationRunner,
} from "../../../../config/Api.js";
import {
    ConfigDomainController,
    diffConfigPaths,
    getConfigPathValue,
    parseConfigPath,
    setConfigPathValue,
} from "../../../../config/Public.js";
import type { ObjectRegistry, ObjectRegistryChangeEvent } from "../../../../object/Api.js";

export interface ExtensionConfigControlOptions {
    declaration: ExtensionConfigDeclaration;
    extensionId: string;
    generation: string;
    mutationRunner: ControlConfigMutationRunner;
    objectRegistry: ObjectRegistry;
    readCoreConfig: () => ControlConfig;
    registry: ConfigRegistry;
    stateDirectory: string;
    updateCoreConfig: (patch: Readonly<Record<string, JsonValue>>) => Promise<void>;
}

interface ExtensionOwnedConfigRuntime extends ExtensionConfig {
    close(): void;
    validate(): Promise<void>;
}

export interface ExtensionCoreConfigRuntime extends ExtensionCoreConfigCapability {
    close(): void;
    validate(): Promise<void>;
}

export interface ExtensionConfigRuntime {
    readonly core?: ExtensionCoreConfigRuntime;
    readonly owned?: ExtensionOwnedConfigRuntime;
    close(): void;
    validate(): Promise<void>;
}

export class ExtensionConfigControl implements ExtensionConfigRuntime {
    readonly core?: ExtensionCoreConfigRuntime;
    readonly owned?: ExtensionOwnedConfigRuntime;

    constructor(options: ExtensionConfigControlOptions) {
        const definition = extensionConfigDomainDefinition(
            options.extensionId,
            options.generation,
            options.declaration,
        );
        if (definition !== undefined) {
            this.owned = createOwnedConfigControl(options, definition);
        }
        if (options.declaration.coreAccess !== undefined) {
            this.core = createCoreConfigControl(options, options.declaration.coreAccess);
        }
    }

    close(): void {
        this.owned?.close();
        this.core?.close();
    }

    async validate(): Promise<void> {
        await this.owned?.validate();
        await this.core?.validate();
    }
}

function subscribeConfigChanges(
    objectRegistry: ObjectRegistry,
    filter: (path: string) => boolean,
): { close(): void; onChange(listener: (change: ExtensionConfigChange) => void): () => void } {
    const listeners = new Set<(change: ExtensionConfigChange) => void>();
    const unsubscribe = objectRegistry.onChange((event: ObjectRegistryChangeEvent) => {
        if (
            event.kind !== "config" ||
            !Input.isRecord(event.detail) ||
            !Array.isArray(event.detail.paths)
        )
            return;
        const paths = event.detail.paths.filter(
            (item): item is string => typeof item === "string" && filter(item),
        );
        if (paths.length === 0) return;
        const change: ExtensionConfigChange = Object.freeze({ paths: Object.freeze(paths) });
        for (const listener of [...listeners]) {
            try {
                listener(change);
            } catch {
                /* Config is already committed; observers cannot roll it back. */
            }
        }
    });
    return {
        close() {
            unsubscribe();
            listeners.clear();
        },
        onChange(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
    };
}

function createOwnedConfigControl(
    options: ExtensionConfigControlOptions,
    definition: ConfigDomainDefinition,
): ExtensionOwnedConfigRuntime {
    const { extensionId, objectRegistry } = options;
    const ensureState = () =>
        objectRegistry.ensureState<Readonly<Record<string, JsonValue>> | null>(
            `/config/extensions/${definition.id}`,
            "config.extension",
            null,
            "sqlite",
        );
    const controller = new ConfigDomainController({
        definition,
        mutationRunner: options.mutationRunner,
        registry: options.registry,
        store: {
            read: () => ensureState().get() ?? undefined,
            write: async (value) => {
                await ensureState().update(() => value);
            },
        },
    });
    const requireOwned = (path: string) => {
        const parsed = parseConfigPath(path);
        if (parsed.domain !== extensionId)
            throw new Error(`Extension ${extensionId} Config does not own path ${path}.`);
        return parsed;
    };
    const sub = subscribeConfigChanges(
        objectRegistry,
        (path) => parseConfigPath(path).domain === extensionId,
    );
    return {
        close: sub.close,
        onChange: sub.onChange,
        async get(path) {
            return getConfigPathValue(await controller.read(), requireOwned(path).segments) as
                ExtensionJsonValue | undefined;
        },
        async update(patch) {
            const entries = Object.entries(patch);
            if (entries.length === 0) return;
            const parsedEntries = entries.map(
                ([path, value]) => [requireOwned(path), value] as const,
            );
            const result = await controller.update((current) => {
                const next = structuredClone(current) as Record<string, JsonValue>;
                for (const [parsed, value] of parsedEntries)
                    setConfigPathValue(next, parsed.segments, value as JsonValue);
                return next;
            });
            const changed = [
                ...new Set(diffConfigPaths(result.previous, result.next, extensionId)),
            ].sort();
            if (changed.length > 0) objectRegistry.notify("config", { paths: changed }, "/config");
        },
        async validate() {
            await controller.read();
        },
    };
}

function createCoreConfigControl(
    options: ExtensionConfigControlOptions,
    rawAccess: Readonly<Record<string, ExtensionCoreConfigAccess>>,
): ExtensionCoreConfigRuntime {
    const { extensionId, registry } = options;
    const access = Object.freeze({ ...rawAccess });
    const requireAccess = (path: string, required: ConfigPathPermission) => {
        if (!allows(access[path], required)) {
            throw new Error(
                `Extension ${extensionId} is not authorized for ${required} Core Config access to ${path}.`,
            );
        }
        const parsed = parseConfigPath(path);
        const definition = registry.require(parsed.domain);
        if (definition.owner.kind !== "core")
            throw new Error(`Core Config capability cannot access non-Core path ${path}.`);
        if (!allows(definition.exports?.[parsed.relative], required)) {
            throw new Error(`Config path ${path} does not export ${required} access.`);
        }
        return parsed;
    };
    const sub = subscribeConfigChanges(options.objectRegistry, (path) =>
        allows(access[path], "read"),
    );
    return {
        close: sub.close,
        onChange: sub.onChange,
        async get(path) {
            const parsed = requireAccess(path, "read");
            const config = options.readCoreConfig() as unknown as Record<string, JsonValue>;
            return getConfigPathValue(config[parsed.domain], parsed.segments) as
                ExtensionJsonValue | undefined;
        },
        async update(patch) {
            const entries = Object.entries(patch);
            if (entries.length === 0) return;
            for (const [path] of entries) requireAccess(path, "read-write");
            await options.updateCoreConfig(
                Object.fromEntries(entries) as Readonly<Record<string, JsonValue>>,
            );
        },
        async validate() {
            assertExtensionCoreConfigAccess(extensionId, registry, access);
        },
    };
}

export function extensionConfigDomainDefinition(
    extensionId: string,
    generation: string,
    declaration: ExtensionConfigDeclaration,
): ConfigDomainDefinition | undefined {
    if (declaration.default === undefined || declaration.schema === undefined) return undefined;
    return {
        defaultValue: declaration.default as Readonly<Record<string, JsonValue>>,
        id: extensionId,
        owner: { extensionId, generation, kind: "extension" },
        schema: declaration.schema as boolean | Readonly<Record<string, JsonValue>>,
    };
}

export function assertExtensionCoreConfigAccess(
    extensionId: string,
    registry: ConfigRegistry,
    access: Readonly<Record<string, ExtensionCoreConfigAccess>>,
): void {
    for (const [path, requested] of Object.entries(access)) {
        const parsed = parseConfigPath(path);
        if (parsed.domain === extensionId) {
            throw new TypeError(
                `Extension ${extensionId} must not request Core Config access to its own path ${path}.`,
            );
        }
        const definition = registry.require(parsed.domain);
        if (definition.owner.kind !== "core") {
            throw new TypeError(
                `Extension Core Config access supports Core-owned domains only: ${path}.`,
            );
        }
        if (!allows(definition.exports?.[parsed.relative], requested)) {
            throw new TypeError(
                `Config path ${path} does not export requested ${requested} access.`,
            );
        }
    }
}

function allows(
    granted: ConfigPathPermission | ExtensionCoreConfigAccess | undefined,
    required: ConfigPathPermission | ExtensionCoreConfigAccess,
): boolean {
    return required === "read"
        ? granted === "read" || granted === "read-write"
        : granted === "read-write";
}
