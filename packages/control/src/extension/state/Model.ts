import { readFileSync, rmSync } from "node:fs";
import type { ObjectRegistry } from "../../object/Api.js";
import { isMissing } from "../../util/Fs.js";
import { assertOnlyKeys, isRecord } from "../../util/Input.js";

export interface ExtensionRegistryPort {
    read(): Promise<ExtensionRegistrySnapshot>;
    write(snapshot: ExtensionRegistrySnapshot): Promise<void>;
}

const EXTENSION_REGISTRY_PATH = "/extensions/registry";

export function createExtensionRegistryPort(
    objectRegistry: ObjectRegistry,
    legacyFilePath?: string,
): ExtensionRegistryPort {
    const ensureState = () =>
        objectRegistry.getState<ExtensionRegistrySnapshot>(EXTENSION_REGISTRY_PATH)
        ?? objectRegistry.state<ExtensionRegistrySnapshot>(
            EXTENSION_REGISTRY_PATH,
            "extensions.registry",
            emptyExtensionRegistry(),
            {
                kind: "sqlite",
                migrate: () => {
                    if (!legacyFilePath) return undefined;
                    let source: string;
                    try { source = readFileSync(legacyFilePath, "utf8"); }
                    catch (error) { if (isMissing(error)) return undefined; throw error; }
                    return {
                        value: parseExtensionRegistry(JSON.parse(source) as unknown),
                        finalize: () => rmSync(legacyFilePath, { force: true }),
                    };
                },
            },
        );
    return {
        read: async () => cloneExtensionRegistry(parseExtensionRegistry(ensureState().get())),
        write: async (snapshot) => {
            const validated = parseExtensionRegistry(cloneExtensionRegistry(snapshot));
            await ensureState().update(() => validated);
        },
    };
}

export const EXTENSION_REGISTRY_SCHEMA_VERSION = 1;

export interface ExtensionRegistryEntry {
    enabled: boolean;
    lastKnownGoodGeneration?: string;
    selectedGeneration?: string;
}

export interface ExtensionRegistrySnapshot {
    extensions: Record<string, ExtensionRegistryEntry>;
    schemaVersion: number;
}

export function emptyExtensionRegistry(): ExtensionRegistrySnapshot {
    return { extensions: {}, schemaVersion: EXTENSION_REGISTRY_SCHEMA_VERSION };
}

export function parseExtensionRegistry(
    value: unknown,
): ExtensionRegistrySnapshot {
    if (!isRecord(value))
        throw new TypeError("Extension registry must be an object.");
    assertOnlyKeys(value, ["extensions", "schemaVersion"], "Extension registry");
    if (value.schemaVersion !== EXTENSION_REGISTRY_SCHEMA_VERSION) {
        throw new TypeError(
            `Unsupported Extension registry schemaVersion: ${String(value.schemaVersion)}.`,
        );
    }
    if (!isRecord(value.extensions))
        throw new TypeError("Extension registry extensions must be an object.");

    const extensions: Record<string, ExtensionRegistryEntry> = {};
    for (const [id, rawEntry] of Object.entries(value.extensions)) {
        assertExtensionId(id);
        if (!isRecord(rawEntry))
            throw new TypeError(
                `Extension registry entry ${id} must be an object.`,
            );
        assertOnlyKeys(
            rawEntry,
            ["enabled", "lastKnownGoodGeneration", "selectedGeneration"],
            `Extension registry entry ${id}`,
        );
        if (typeof rawEntry.enabled !== "boolean") {
            throw new TypeError(
                `Extension registry entry ${id}.enabled must be boolean.`,
            );
        }
        extensions[id] = {
            enabled: rawEntry.enabled,
            ...(rawEntry.lastKnownGoodGeneration === undefined
                ? {}
                : {
                      lastKnownGoodGeneration: readGeneration(
                          rawEntry.lastKnownGoodGeneration,
                          id,
                      ),
                  }),
            ...(rawEntry.selectedGeneration === undefined
                ? {}
                : {
                      selectedGeneration: readGeneration(
                          rawEntry.selectedGeneration,
                          id,
                      ),
                  }),
        };
    }
    return { extensions, schemaVersion: EXTENSION_REGISTRY_SCHEMA_VERSION };
}

export function cloneExtensionRegistry(
    snapshot: ExtensionRegistrySnapshot,
): ExtensionRegistrySnapshot {
    return {
        extensions: Object.fromEntries(
            Object.entries(snapshot.extensions).map(([id, entry]) => [
                id,
                { ...entry },
            ]),
        ),
        schemaVersion: snapshot.schemaVersion,
    };
}

export function assertExtensionId(id: string): void {
    if (!/^[a-z][a-z0-9-]*$/u.test(id)) {
        throw new TypeError(`Invalid Extension id: ${id}.`);
    }
}

export function assertExtensionGeneration(generation: string): void {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(generation)) {
        throw new TypeError(`Invalid Extension generation: ${generation}.`);
    }
}

function readGeneration(value: unknown, id: string): string {
    if (typeof value !== "string") {
        throw new TypeError(
            `Extension registry generation for ${id} must be a string.`,
        );
    }
    assertExtensionGeneration(value);
    return value;
}
