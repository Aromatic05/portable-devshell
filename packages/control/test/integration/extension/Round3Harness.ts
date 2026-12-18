import {
    EXTENSION_API_VERSION,
    EXTENSION_MANIFEST_SCHEMA_VERSION,
    type ExtensionManifest,
    type ExtensionPointDeclaration,
} from "@portable-devshell/extension";
import {
    defineCapabilityObject,
    objects as capabilityObjects,
    type CanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
import type { CodeObjectBinding } from "@portable-devshell/extension/code";
import type { ExtensionContextEnvironmentRetiredEvent } from "@portable-devshell/extension/context";

import { ExtensionHost } from "../../../src/extension/host/index.ts";
import { ExtensionGeneration } from "../../../src/extension/registration/Generation.ts";
import { createControlExtensionPointRegistry } from "../../../src/extension/registration/Points.ts";
import { ExtensionRegistrationSet } from "../../../src/extension/registration/Registration.ts";

export const CAPABILITY_POINT = capabilityObjects.id;

export function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((yes) => {
        resolve = yes;
    });
    return { promise, resolve };
}

export function capabilityDescriptor(
    id: string,
    summary = id,
    mcpToolName?: string,
): CanonicalCapabilityObjectDescriptor {
    return defineCapabilityObject({
        id,
        scopeLevel: "control",
        summary,
        methods: [
            {
                audiences: ["model", "native"],
                input: { type: "object" },
                ...(mcpToolName === undefined
                    ? {}
                    : {
                          mcp: { enabled: true, toolName: mcpToolName },
                          output: { type: "object" },
                      }),
                name: "run",
                summary: `Run ${id}`,
            },
        ],
    }).descriptor;
}

export function capabilityManifest(
    id: string,
    extensions: Readonly<Record<string, readonly ExtensionPointDeclaration[]>> = {
        [CAPABILITY_POINT]: [capabilityDescriptor("shared", "Shared")],
    },
): ExtensionManifest {
    return {
        activation: "lazy",
        apiVersion: EXTENSION_API_VERSION,
        capabilities: [],
        entry: "extension.mjs",
        extensions,
        hostDependencies: {},
        id,
        name: id,
        schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
        version: "1.0.0",
    };
}

export function createRound3Host(
    options: {
        notify?: (runtime: number, instance: string) => Promise<void>;
        cleanup?: (runtime: number, instance: string) => Promise<void>;
        dispose?: (runtime: number) => Promise<void>;
        contextRetired?: (
            runtime: number,
            event: ExtensionContextEnvironmentRetiredEvent,
        ) => Promise<void>;
    } = {},
) {
    const declaration = capabilityDescriptor("matrix", "Matrix");
    const manifest = capabilityManifest("matrix", { [CAPABILITY_POINT]: [declaration] });
    const runtimes: ExtensionGeneration[] = [];
    const disposed: number[] = [];
    let snapshot = {
        schemaVersion: 1,
        extensions: { matrix: { enabled: true, selectedGeneration: "same-hash" } },
    };
    const host = new ExtensionHost({
        registry: {
            read: async () => structuredClone(snapshot),
            write: async (next) => {
                snapshot = structuredClone(next) as typeof snapshot;
            },
        },
        loader: {
            points: createControlExtensionPointRegistry(),
            readManifest: async () => manifest,
            load: async (_id, hash) => {
                const number = runtimes.length + 1;
                const binding: CodeObjectBinding = {
                    invoke: async () => ({ kind: "text", text: String(number) }),
                };
                const runtime = new ExtensionGeneration({
                    generation: hash,
                    manifest,
                    dispose: async () => {
                        await options.dispose?.(number);
                        disposed.push(number);
                    },
                    instanceGenerationRetired: async ({ instance }) => {
                        await options.notify?.(number, instance);
                    },
                    contextEnvironmentRetired: async (event) => {
                        await options.contextRetired?.(number, event);
                    },
                    retireInstanceHostResources: async (instance) => {
                        await options.cleanup?.(number, instance);
                    },
                    registrations: new ExtensionRegistrationSet([
                        { pointId: CAPABILITY_POINT, id: "matrix", declaration, binding },
                    ]),
                });
                runtimes.push(runtime);
                return runtime;
            },
        },
    });
    return { host, runtimes, disposed };
}
