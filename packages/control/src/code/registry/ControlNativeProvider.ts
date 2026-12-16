import type { JsonValue } from "@portable-devshell/shared";

import type {
    CodeExecutionPrincipal,
    CodeMethodInvocationContext,
    CodeObjectDescriptor,
    CodeObjectProvider,
    ControlNativeCodeObjectProviderOptions,
} from "../Api.js";
import { TargetResolver } from "../TargetResolver.js";
import {
    buildGlobalNamespaceDescriptor,
    buildNamespaceDescriptor,
    invokeNamespaceMethod,
    type ControlNamespaceDeps,
    type DeclarativeNamespaceDefinition,
} from "./namespaces/Builder.js";
import { CONFIG_NAMESPACE } from "./namespaces/Config.js";
import { CONTEXT_NAMESPACE } from "./namespaces/Context.js";
import { EXTENSION_NAMESPACE } from "./namespaces/Extension.js";
import { INSTANCE_NAMESPACE } from "./namespaces/Instance.js";

const CONTROL_NAMESPACES: readonly DeclarativeNamespaceDefinition[] = [
    INSTANCE_NAMESPACE,
    CONFIG_NAMESPACE,
    EXTENSION_NAMESPACE,
    CONTEXT_NAMESPACE,
];

export class ControlNativeCodeObjectProvider implements CodeObjectProvider {
    readonly #deps: ControlNamespaceDeps;

    constructor(options: ControlNativeCodeObjectProviderOptions) {
        this.#deps = {
            options,
            targets: new TargetResolver({
                ...(options.config === undefined
                    ? {}
                    : { config: options.config }),
                ...(options.contexts === undefined
                    ? {}
                    : { contexts: options.contexts }),
                instances: options.instances,
            }),
        };
    }

    describe(
        principal: CodeExecutionPrincipal,
    ): readonly CodeObjectDescriptor[] {
        const descriptors: CodeObjectDescriptor[] = [];
        for (const namespace of CONTROL_NAMESPACES) {
            if (
                namespace.available !== undefined &&
                !namespace.available(this.#deps)
            ) {
                continue;
            }
            const descriptor = buildNamespaceDescriptor(
                namespace,
                principal,
                this.#deps,
            );
            if (descriptor !== undefined) {
                descriptors.push(descriptor);
            }
        }
        return descriptors;
    }

    describeGlobal(): readonly CodeObjectDescriptor[] {
        const descriptors: CodeObjectDescriptor[] = [];
        for (const namespace of CONTROL_NAMESPACES) {
            if (
                namespace.available !== undefined &&
                !namespace.available(this.#deps)
            ) {
                continue;
            }
            descriptors.push(buildGlobalNamespaceDescriptor(namespace));
        }
        return descriptors;
    }

    owns(objectId: string, principal: CodeExecutionPrincipal): boolean {
        return this.describe(principal).some(
            (descriptor) => descriptor.id === objectId,
        );
    }

    async invoke(
        objectId: string,
        method: string,
        input: JsonValue,
        context: CodeMethodInvocationContext,
    ): Promise<JsonValue | undefined> {
        const namespace = CONTROL_NAMESPACES.find(
            (entry) => entry.id === objectId,
        );
        if (namespace === undefined) {
            throw new Error(`Unknown Control object: ${objectId}`);
        }
        return await invokeNamespaceMethod(
            namespace,
            method,
            input,
            context,
            this.#deps,
        );
    }
}
