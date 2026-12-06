import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type {
    ExtensionControlPort,
    ExtensionRuntime,
} from "./Api.js";
import type { ConfigRegistry } from "../config/Api.js";
import type { ExtensionCatalogSnapshot } from "@portable-devshell/shared";
import { ExtensionServiceCapabilityControl } from "./api/cap/service/index.js";
import {
    ExtensionLoader,
    type ExtensionLoaderOptions,
} from "./discovery/Loader.js";
import {
    ExtensionHost,
} from "./host/index.js";
import { ExtensionInstallService } from "./install/index.js";
import { ExtensionControlService } from "./manager/index.js";
import { ExtensionChangeHub } from "./manager/Change.js";
import { readExtensionSnapshot } from "./manager/Snapshot.js";
import { createControlExtensionPointRegistry } from "./registration/Points.js";
import {
    ExtensionPathLayout,
    type ExtensionPathLayoutOptions,
} from "./state/Layout.js";
import { ExtensionRegistryStore } from "./state/Store.js";

type ExtensionRuntimeOptions = Omit<
    ExtensionLoaderOptions,
    "paths" | "points"
> & {
    configRegistry?: ConfigRegistry;
    onPurgeExtension?: (id: string) => void | Promise<void>;
    pathOptions?: ExtensionPathLayoutOptions;
};

class ExtensionRuntimeState extends ExtensionHost implements ExtensionRuntime {
    readonly changes: ExtensionChangeHub;
    readonly control: ExtensionControlPort;
    readonly #installer: ExtensionInstallService;
    readonly #paths: ExtensionPathLayout;

    constructor(
        options: ExtensionRuntimeOptions,
        hostBox: { current?: ExtensionHost },
    ) {
        const { configRegistry, onPurgeExtension, pathOptions, ...loaderOptions } =
            options;
        const paths = new ExtensionPathLayout(pathOptions);
        const changes = new ExtensionChangeHub();
        const loader = new ExtensionLoader({
            servicesFactory: ({ allowed, extensionId, manifest }) =>
                new ExtensionServiceCapabilityControl({
                    allowed,
                    callerExtensionId: extensionId,
                    host: () => hostBox.current,
                    manifest,
                }),
            ...loaderOptions,
            paths,
            points: createControlExtensionPointRegistry(),
        });
        super({
            changeHub: changes,
            configRegistry,
            loader,
            registry: new ExtensionRegistryStore(paths.registryFile),
            shouldActivateEager: async (id) =>
                id !== "access" ||
                (await hasEnabledAccessEndpoints(paths.stateDirectory(id))),
        });
        this.changes = changes;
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
        return readExtensionSnapshot(this, catalogs);
    }

    generationDirectory(id: string, generation: string): string {
        return this.#paths.generationDirectory(id, generation);
    }

    async installBuiltin(
        id: string,
        sourcePath: string,
    ) {
        return await this.#installer.installBuiltin(id, sourcePath);
    }
}

export function createExtensionRuntime(
    options: ExtensionRuntimeOptions,
): ExtensionRuntime {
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
    stateDirectory: string,
): Promise<boolean> {
    let source: string;
    try {
        source = await readFile(join(stateDirectory, "config.json"), "utf8");
    } catch (error) {
        if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "ENOENT"
        ) {
            return false;
        }
        return true;
    }
    try {
        const parsed = JSON.parse(source) as { endpoints?: unknown };
        if (!Array.isArray(parsed?.endpoints)) return true;
        return parsed.endpoints.some(
            (entry) =>
                typeof entry !== "object" ||
                entry === null ||
                (entry as { enabled?: unknown }).enabled === true,
        );
    } catch {
        return true;
    }
}
