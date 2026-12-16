import {
    controlErrorCodes,
    createRemoteError,
    type JsonValue,
} from "@portable-devshell/shared";

import type {
    CodeAudience,
    CodeExecutionPrincipal,
    CodeMethodDescriptor,
    CodeMethodInvocationContext,
    CodeObjectDescriptor,
    CodeObjectScopeLevel,
    ControlNativeCodeObjectProviderOptions,
} from "../../Api.js";
import type { TargetResolver } from "../../TargetResolver.js";
import { readRecord, readString } from "../../../util/Input.js";

export interface ControlNamespaceDeps {
    readonly options: ControlNativeCodeObjectProviderOptions;
    readonly targets: TargetResolver;
}

export type MethodDescriptorOverrides = Partial<
    Pick<
        CodeMethodDescriptor,
        "description" | "example" | "inputSchema" | "outputSchema" | "summary"
    >
>;

export type CallableDescriptorOverrides = Pick<
    CodeObjectDescriptor,
    "callableExample" | "callableInterface" | "callableSignature"
>;

export interface DeclarativeMethodDefinition {
    readonly audiences: readonly CodeAudience[];
    readonly describe?: (
        principal: CodeExecutionPrincipal,
    ) => MethodDescriptorOverrides | undefined;
    readonly description?: string;
    readonly example?: string;
    readonly handler: (
        input: Record<string, JsonValue>,
        context: CodeMethodInvocationContext,
        deps: ControlNamespaceDeps,
    ) => Promise<JsonValue | undefined> | JsonValue | undefined;
    readonly inputSchema: JsonValue;
    readonly name: string;
    readonly outputSchema?: JsonValue;
    readonly requireLocalOwner?: boolean;
    readonly summary: string;
    readonly visible?: (
        principal: CodeExecutionPrincipal,
        deps: ControlNamespaceDeps,
    ) => boolean;
}

export interface DeclarativeNamespaceDefinition {
    readonly available?: (deps: ControlNamespaceDeps) => boolean;
    readonly callable?: boolean;
    readonly callableExample?: string;
    readonly callableInterface?: string;
    readonly callableSignature?: string;
    readonly describeCallable?: (
        principal: CodeExecutionPrincipal,
    ) => CallableDescriptorOverrides | undefined;
    readonly id: string;
    readonly methods: readonly DeclarativeMethodDefinition[];
    readonly scopeLevel: CodeObjectScopeLevel;
    readonly summary: string;
}

export function defineMethod(
    definition: DeclarativeMethodDefinition,
): DeclarativeMethodDefinition {
    return definition;
}

export function defineNamespace(
    definition: DeclarativeNamespaceDefinition,
): DeclarativeNamespaceDefinition {
    return definition;
}

export function buildGlobalNamespaceDescriptor(
    namespace: DeclarativeNamespaceDefinition,
): CodeObjectDescriptor {
    return {
        ...(namespace.callable === undefined
            ? {}
            : { callable: namespace.callable }),
        ...(namespace.callableExample === undefined
            ? {}
            : { callableExample: namespace.callableExample }),
        ...(namespace.callableInterface === undefined
            ? {}
            : { callableInterface: namespace.callableInterface }),
        ...(namespace.callableSignature === undefined
            ? {}
            : { callableSignature: namespace.callableSignature }),
        id: namespace.id,
        methods: namespace.methods.map((method) => ({
            audiences: method.audiences,
            ...(method.description === undefined
                ? {}
                : { description: method.description }),
            ...(method.example === undefined ? {} : { example: method.example }),
            inputSchema: method.inputSchema,
            name: method.name,
            ...(method.outputSchema === undefined
                ? {}
                : { outputSchema: method.outputSchema }),
            summary: method.summary,
        })),
        scopeLevel: namespace.scopeLevel,
        summary: namespace.summary,
    };
}

export function buildNamespaceDescriptor(
    namespace: DeclarativeNamespaceDefinition,
    principal: CodeExecutionPrincipal,
    deps?: ControlNamespaceDeps,
): CodeObjectDescriptor | undefined {
    const methods: CodeMethodDescriptor[] = [];
    for (const method of namespace.methods) {
        if (!method.audiences.includes(principal.audience)) continue;
        if (
            method.visible !== undefined &&
            deps !== undefined &&
            !method.visible(principal, deps)
        ) {
            continue;
        }
        const overrides = method.describe?.(principal);
        const description = overrides?.description ?? method.description;
        const example = overrides?.example ?? method.example;
        const outputSchema = overrides?.outputSchema ?? method.outputSchema;
        methods.push({
            audiences: method.audiences,
            ...(description === undefined ? {} : { description }),
            ...(example === undefined ? {} : { example }),
            inputSchema: overrides?.inputSchema ?? method.inputSchema,
            name: method.name,
            ...(outputSchema === undefined ? {} : { outputSchema }),
            summary: overrides?.summary ?? method.summary,
        });
    }
    if (methods.length === 0 && namespace.callable !== true) {
        return undefined;
    }
    const callableOverrides = namespace.describeCallable?.(principal);
    const callableExample =
        callableOverrides?.callableExample ?? namespace.callableExample;
    const callableInterface =
        callableOverrides?.callableInterface ?? namespace.callableInterface;
    const callableSignature =
        callableOverrides?.callableSignature ?? namespace.callableSignature;

    return {
        ...(namespace.callable === undefined
            ? {}
            : { callable: namespace.callable }),
        ...(callableExample === undefined ? {} : { callableExample }),
        ...(callableInterface === undefined ? {} : { callableInterface }),
        ...(callableSignature === undefined ? {} : { callableSignature }),
        id: namespace.id,
        methods,
        scopeLevel: namespace.scopeLevel,
        summary: namespace.summary,
    };
}

export async function invokeNamespaceMethod(
    namespace: DeclarativeNamespaceDefinition,
    methodName: string,
    input: JsonValue,
    context: CodeMethodInvocationContext,
    deps: ControlNamespaceDeps,
): Promise<JsonValue | undefined> {
    const record = asRecord(input);
    const method = namespace.methods.find((entry) => entry.name === methodName);
    if (method === undefined) {
        throw new Error(`Unknown method devshell.${namespace.id}.${methodName}`);
    }
    const operation = `devshell.${namespace.id}.${methodName}`;
    if (!method.audiences.includes(context.audience)) {
        const expected =
            method.audiences.length === 1 && method.audiences[0] === "native"
                ? "native"
                : method.audiences.join("/");
        throw createRemoteError({
            code: controlErrorCodes.ownerAccessDenied,
            details: { audience: context.audience, operation },
            message: `${operation} is only available in ${expected} Code Mode.`,
            retryable: false,
        });
    }
    if (method.requireLocalOwner === true && !context.localOwner) {
        throw createRemoteError({
            code: controlErrorCodes.ownerAccessDenied,
            details: { operation },
            message: `${operation} requires Owner authority under /control.`,
            retryable: false,
        });
    }
    return await method.handler(record, context, deps);
}

export function asRecord(value: JsonValue): Record<string, JsonValue> {
    return readRecord<Record<string, JsonValue>>(
        value,
        "Arguments",
        () => new TypeError("Arguments must be a JSON object."),
    );
}

export function requireString(
    input: Record<string, JsonValue>,
    key: string,
): string {
    return readString(
        input[key],
        key,
        undefined,
        () => new TypeError(`Missing required string field "${key}".`),
    );
}

export function requirePort<T>(value: T | undefined, label: string): T {
    if (value === undefined) {
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            details: { port: label },
            message: `${label} is unavailable.`,
            retryable: false,
        });
    }
    return value;
}
