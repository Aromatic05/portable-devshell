import { Errors } from "@portable-devshell/shared";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { ExtensionControlPort, ExtensionRuntime } from "./Api.js";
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
    objectDispatcher?: ObjectDispatcher;
    objectRegistry?: ObjectRegistry;
    onPurgeExtension?: (id: string) => void | Promise<void>;
    pathOptions?: ExtensionPathLayoutOptions;
};

class ExtensionRuntimeState extends ExtensionHost implements ExtensionRuntime {
    readonly objectRegistry: ObjectRegistry;
    readonly control: ExtensionControlPort;
    readonly #installer: ExtensionInstallService;
    readonly #paths: ExtensionPathLayout;

    constructor(options: ExtensionRuntimeOptions, hostBox: { current?: ExtensionHost }) {
        const {
            configRegistry,
            isExtensionEnabled: _isExtensionEnabled,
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
