import {
    controlErrorCodes,
    createRemoteError,
    type JsonValue,
    Input,
} from "@portable-devshell/shared";
import type {
    CodeAudience,
    CodeExecutionPrincipal,
    CodeMethodDescriptor,
    CodeMethodInvocationContext,
    CodeObjectDescriptor,
    CodeObjectScopeLevel,
    ControlCodeObjectProviderOptions,
} from "../../Api.js";
import type { CodeTargetRouting } from "../../Routing.js";

export interface ControlNamespaceDeps {
    readonly options: ControlCodeObjectProviderOptions;
    readonly targets: CodeTargetRouting;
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
    readonly visible?: (principal: CodeExecutionPrincipal, deps: ControlNamespaceDeps) => boolean;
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

export const defineMethod = (d: DeclarativeMethodDefinition): DeclarativeMethodDefinition => d;
export const defineNamespace = (
    d: DeclarativeNamespaceDefinition,
): DeclarativeNamespaceDefinition => d;

function projectNamespace(
    namespace: DeclarativeNamespaceDefinition,
    principal?: CodeExecutionPrincipal,
    deps?: ControlNamespaceDeps,
): CodeObjectDescriptor | undefined {
    const methods: CodeMethodDescriptor[] = [];
    for (const method of namespace.methods) {
        if (principal && !method.audiences.includes(principal.audience)) continue;
        if (principal && method.visible && deps && !method.visible(principal, deps)) continue;
        const ov = principal ? method.describe?.(principal) : undefined;
        const description = ov?.description ?? method.description;
        const example = ov?.example ?? method.example;
        const outputSchema = ov?.outputSchema ?? method.outputSchema;
        methods.push({
            audiences: method.audiences,
            ...(description === undefined ? {} : { description }),
            ...(example === undefined ? {} : { example }),
            inputSchema: ov?.inputSchema ?? method.inputSchema,
            name: method.name,
            ...(outputSchema === undefined ? {} : { outputSchema }),
            summary: ov?.summary ?? method.summary,
        });
    }
    if (principal && methods.length === 0 && namespace.callable !== true) return undefined;
    const cov = principal ? namespace.describeCallable?.(principal) : undefined;
    const callableExample = cov?.callableExample ?? namespace.callableExample;
    const callableInterface = cov?.callableInterface ?? namespace.callableInterface;
    const callableSignature = cov?.callableSignature ?? namespace.callableSignature;
    return {
        ...(namespace.callable === undefined ? {} : { callable: namespace.callable }),
        ...(callableExample === undefined ? {} : { callableExample }),
        ...(callableInterface === undefined ? {} : { callableInterface }),
        ...(callableSignature === undefined ? {} : { callableSignature }),
        id: namespace.id,
        methods,
        scopeLevel: namespace.scopeLevel,
        summary: namespace.summary,
    };
}

export const buildGlobalNamespaceDescriptor = (
    namespace: DeclarativeNamespaceDefinition,
): CodeObjectDescriptor => projectNamespace(namespace)!;

export const buildNamespaceDescriptor = (
    namespace: DeclarativeNamespaceDefinition,
    principal: CodeExecutionPrincipal,
    deps?: ControlNamespaceDeps,
): CodeObjectDescriptor | undefined => projectNamespace(namespace, principal, deps);

export async function invokeNamespaceMethod(
    namespace: DeclarativeNamespaceDefinition,
    methodName: string,
    input: JsonValue,
    context: CodeMethodInvocationContext,
    deps: ControlNamespaceDeps,
): Promise<JsonValue | undefined> {
    const record = Input.record(
        input,
        "Arguments",
        () => new TypeError("Arguments must be a JSON object."),
    );
    const method = namespace.methods.find((entry) => entry.name === methodName);
    if (!method) throw new Error(`Unknown method devshell.${namespace.id}.${methodName}`);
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

export const requireString = (input: Record<string, JsonValue>, key: string): string =>
    Input.string(
        input[key],
        key,
        undefined,
        () => new TypeError(`Missing required string field "${key}".`),
    );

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
