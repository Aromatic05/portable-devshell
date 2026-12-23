import { Errors } from "@portable-devshell/shared";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type {
    ExtensionContributionSummary,
    ExtensionControlPort,
    ExtensionMetadataView,
    ExtensionRuntime,
} from "./Api.js";
import type { ConfigRegistry } from "../config/Api.js";
import type { ExtensionCatalogSnapshot } from "@portable-devshell/shared";
import { ExtensionObjectCapabilityControl } from "./api/cap/object/index.js";
import type { InstanceExtensionEnableCheck } from "./api/point/capability/Guard.js";
import { ExtensionLoader, type ExtensionLoaderOptions } from "./discovery/Loader.js";
import { ExtensionHost } from "./host/index.js";
import { ExtensionInstallService } from "./install/index.js";
import { ObjectDispatcher, ObjectRegistry, SpaceProjection } from "../object/Public.js";
import { ExtensionControlService } from "./manager/index.js";
import { createControlExtensionPointRegistry } from "./registration/Points.js";
import { ExtensionPathLayout, type ExtensionPathLayoutOptions } from "./state/Layout.js";
import { createExtensionRegistryPort } from "./state/Model.js";

type ExtensionRuntimeOptions = Omit<ExtensionLoaderOptions, "paths" | "points"> & {
    configRegistry?: ConfigRegistry;
    isExtensionEnabled?: InstanceExtensionEnableCheck;
    listExtensionSecrets?: (
        extensionId: string,
    ) => readonly { readonly key: string }[] | Promise<readonly { readonly key: string }[]>;
    objectDispatcher?: ObjectDispatcher;
    objectRegistry?: ObjectRegistry;
    onPurgeExtension?: (id: string) => void | Promise<void>;
    pathOptions?: ExtensionPathLayoutOptions;
};

const EXTENSION_POINT_IDS = [
    "capability.objects",
    "toolcall.review",
    "toolcall.rewrite",
    "execution.environment",
    "execution.sandbox",
    "skill.entries",
    "web.applications",
    "web.pages",
    "tui.pages",
] as const;

class ExtensionRuntimeState extends ExtensionHost implements ExtensionRuntime {
    readonly objectRegistry: ObjectRegistry;
    readonly control: ExtensionControlPort;
    readonly #installer: ExtensionInstallService;
    readonly #listExtensionSecrets?: ExtensionRuntimeOptions["listExtensionSecrets"];
    readonly #paths: ExtensionPathLayout;

    constructor(options: ExtensionRuntimeOptions, hostBox: { current?: ExtensionHost }) {
        const {
            configRegistry,
            isExtensionEnabled: _isExtensionEnabled,
            listExtensionSecrets,
            objectDispatcher,
            objectRegistry,
            onPurgeExtension,
            pathOptions,
            ...loaderOptions
        } = options;
        const paths = new ExtensionPathLayout(pathOptions);
        const registry =
            objectRegistry ?? new ObjectRegistry(join(dirname(paths.stateRoot), "control.sqlite3"));
        const dispatcher =
            objectDispatcher ??
            new ObjectDispatcher({
                projection: new SpaceProjection(registry),
                registry,
            });
        const loader = new ExtensionLoader({
            objectsFactory: ({ allowed, extensionId, manifest }) =>
                new ExtensionObjectCapabilityControl({
                    allowed,
                    callerExtensionId: extensionId,
                    dispatcher: () => dispatcher,
                    host: () => hostBox.current,
                    manifest,
                    registry: () => registry,
                }),
            ...loaderOptions,
            paths,
            points: createControlExtensionPointRegistry(),
        });
        super({
            configRegistry,
            loader,
            objectRegistry: registry,
            registry: createExtensionRegistryPort(registry),
            shouldActivateEager: async (id) =>
                id !== "access" ||
                (await hasEnabledAccessEndpoints(registry, paths.stateDirectory(id))),
        });
        this.objectRegistry = registry;
        this.#listExtensionSecrets = listExtensionSecrets;
        this.#paths = paths;
        this.#installer = new ExtensionInstallService({
            host: this,
            ...(onPurgeExtension === undefined ? {} : { onPurgeExtension }),
            paths,
        });
        this.control = new ExtensionControlService({
            host: this,
            installer: this.#installer,
        });
    }

    snapshot(catalogs: () => ExtensionCatalogSnapshot) {
        return this.readPublicState(({ extensions, revision }) => ({
            ...catalogs(),
            extensions,
            revision,
        }));
    }

    generationDirectory(id: string, generation: string): string {
        return this.#paths.generationDirectory(id, generation);
    }

    async inspectExtension(id: string): Promise<ExtensionMetadataView | undefined> {
        const manifest = await this.readManifestForExtension(id);
        if (manifest === undefined) return undefined;
        const contributions: Record<string, ExtensionContributionSummary[]> = {};
        for (const pointId of EXTENSION_POINT_IDS) {
            const raw = manifest.extensions[pointId] ?? [];
            contributions[pointId] = raw.map((item) => {
                const record = item as Readonly<Record<string, unknown>>;
                const scopeLevel =
                    typeof record.scopeLevel === "string" ? record.scopeLevel : undefined;
                const summary =
                    typeof record.summary === "string"
                        ? record.summary
                        : typeof record.title === "string"
                          ? record.title
                          : typeof record.description === "string"
                            ? record.description
                            : undefined;
                return {
                    id: item.id,
                    ...(scopeLevel === undefined ? {} : { scopeLevel }),
                    ...(summary === undefined ? {} : { summary }),
                };
            });
        }
        const configuredSecrets = new Set(
            ((await this.#listExtensionSecrets?.(id)) ?? []).map((entry) => entry.key),
        );
        const secretSlots = (manifest.secrets?.slots ?? []).map((slot) => ({
            configured: configuredSecrets.has(slot.key),
            key: slot.key,
            optional: slot.optional === true,
            summary: slot.summary,
            visibility: slot.visibility ?? "extension",
        }));
        const assetsDeclared = manifest.capabilities.includes("assets");
        let bundles: { generation: string }[] = [];
        if (assetsDeclared) {
            try {
                const entries = await readdir(join(this.#paths.dataDirectory(id), "bundles"), {
                    withFileTypes: true,
                });
                bundles = entries
                    .filter((entry) => entry.isDirectory() && entry.name.startsWith("sha256-"))
                    .map((entry) => ({ generation: entry.name }))
                    .sort((left, right) => left.generation.localeCompare(right.generation));
            } catch {
                bundles = [];
            }
        }
        const hasConfig = this.hasOwnedConfigDomain(id) || manifest.config?.schema !== undefined;
        return {
            assets: { bundles, declared: assetsDeclared },
            capabilities: [...manifest.capabilities],
            ...(hasConfig ? { configPath: `/config/extensions/${id}` } : {}),
            contributions,
            hasConfig,
            secretSlots,
        };
    }

    async installBuiltin(id: string, sourcePath: string) {
        return await this.#installer.installBuiltin(id, sourcePath);
    }
}

export function createExtensionRuntime(options: ExtensionRuntimeOptions): ExtensionRuntime {
    const hostBox: { current?: ExtensionHost } = {};
    const runtime = new ExtensionRuntimeState(options, hostBox);
    hostBox.current = runtime;
    return runtime;
}

/**
 * Avoid spawning the Access Extension runtime on Control startup when no
 * tunnel endpoints are enabled. Invalid or unreadable state fails open so
 * Access still activates and surfaces any configuration problem normally.
 */
async function hasEnabledAccessEndpoints(
    objectRegistry: ObjectRegistry,
    stateDirectory: string,
): Promise<boolean> {
    const check = (value: unknown): boolean => {
        const endpoints = (value as { endpoints?: unknown } | null)?.endpoints;
        if (!Array.isArray(endpoints)) return true;
        return endpoints.some(
            (entry) =>
                typeof entry !== "object" ||
                entry === null ||
                (entry as { enabled?: unknown }).enabled === true,
        );
    };
    const stored = objectRegistry.listStoredByPrefix("/config/extensions/access")[0];
    if (stored !== undefined) return stored.value === null ? false : check(stored.value);
    let source: string;
    try {
        source = await readFile(join(stateDirectory, "config.json"), "utf8");
    } catch (error) {
        if (Errors.isEnoent(error)) return false;
        return true;
    }
    try {
        return check(JSON.parse(source));
    } catch {
        return true;
    }
}
