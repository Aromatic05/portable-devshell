import type { CodeObjectProvider, ControlCodeObjectProviderOptions } from "../Api.js";
import { createCodeTargetRouting } from "../Routing.js";
import {
    buildGlobalNamespaceDescriptor,
    buildNamespaceDescriptor,
    invokeNamespaceMethod,
    type ControlNamespaceDeps,
} from "./namespaces/Builder.js";
import { CONFIG_NAMESPACE } from "./namespaces/Config.js";
import { CONTEXT_NAMESPACE } from "./namespaces/Context.js";
import { EXTENSION_NAMESPACE } from "./namespaces/Extension.js";
import { INSTANCE_NAMESPACE } from "./namespaces/Instance.js";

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
