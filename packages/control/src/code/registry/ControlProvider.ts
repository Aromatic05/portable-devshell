import { toConfigView, type JsonValue } from "@portable-devshell/shared";
import type { CodeObjectProvider, ControlCodeObjectProviderOptions } from "../Api.js";
import { createCodeTargetRouting } from "../Routing.js";
import {
    buildGlobalNamespaceDescriptor,
    buildNamespaceDescriptor,
    defineMethod,
    defineNamespace,
    invokeNamespaceMethod,
    requirePort,
    type ControlNamespaceDeps,
} from "./namespaces/Builder.js";
import { EXTENSION_NAMESPACE } from "./namespaces/Extension.js";
import { INSTANCE_NAMESPACE } from "./namespaces/Instance.js";

const CONFIG_NAMESPACE = defineNamespace({
    available: ({ options }) => options.config !== undefined,
    id: "config",
    methods: [
        defineMethod({
            audiences: ["native"],
            example: "await devshell.config.get()",
            handler: (_input, _context, deps) =>
                toConfigView(
                    requirePort(deps.options.config, "Control config")(),
                ) as unknown as JsonValue,
            inputSchema: { additionalProperties: false, properties: {}, type: "object" },
            name: "get",
            summary: "Read the redacted Control configuration view.",
        }),
    ],
    scopeLevel: "control",
    summary: "Control configuration inspection.",
});

const CONTEXT_NAMESPACE = defineNamespace({
    available: ({ options }) => options.contexts !== undefined,
    id: "context",
    methods: [
        defineMethod({
            audiences: ["native"],
            example: "await devshell.context.list()",
            handler: async (input, _context, deps) => {
                const contexts = requirePort(deps.options.contexts, "Context registry");
                const query = {
                    ...(typeof input.instance === "string" ? { instance: input.instance } : {}),
                    ...(typeof input.status === "string" ? { status: input.status as never } : {}),
                };
                return (await contexts.registry.list(query)) as unknown as JsonValue;
            },
            inputSchema: {
                additionalProperties: false,
                properties: { instance: { type: "string" }, status: { type: "string" } },
                type: "object",
            },
            name: "list",
            summary: "List active and recent Agent contexts.",
        }),
    ],
    scopeLevel: "control",
    summary: "Control Context observation.",
});

const CONTROL_NAMESPACES = [
    INSTANCE_NAMESPACE,
    CONFIG_NAMESPACE,
    EXTENSION_NAMESPACE,
    CONTEXT_NAMESPACE,
] as const;

export function createControlCodeObjectProvider(
    options: ControlCodeObjectProviderOptions,
): CodeObjectProvider {
    const deps: ControlNamespaceDeps = {
        options,
        targets: createCodeTargetRouting({
            ...(options.config === undefined ? {} : { config: options.config }),
            ...(options.contexts === undefined ? {} : { contexts: options.contexts }),
            instances: options.instances,
        }),
    };
    const available = () =>
        CONTROL_NAMESPACES.filter((ns) => ns.available === undefined || ns.available(deps));
    const describe = (principal: Parameters<CodeObjectProvider["describe"]>[0]) =>
        available().flatMap((ns) => {
            const d = buildNamespaceDescriptor(ns, principal, deps);
            return d ? [d] : [];
        });
    return {
        describe,
        describeGlobal: () => available().map(buildGlobalNamespaceDescriptor),
        owns: (objectId, principal) => describe(principal).some((d) => d.id === objectId),
        invoke: async (objectId, method, input, context) => {
            const ns = CONTROL_NAMESPACES.find((entry) => entry.id === objectId);
            if (!ns) throw new Error(`Unknown Control object: ${objectId}`);
            return await invokeNamespaceMethod(ns, method, input, context, deps);
        },
    };
}
