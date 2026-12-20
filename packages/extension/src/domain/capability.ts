import { Type, type Static, type TSchema } from "typebox";
import { Errors, type XSchema } from "typebox/schema";
import {
    defineExtensionPoint,
    type ExtensionJsonValue,
    type ExtensionPointDeclaration,
} from "../ExtensionCore.js";
import type {
    CliCommandDeclaration,
    CliCommandResult,
    CliModelCommandBinding,
    CliModelCommandInvocationContext,
    CliNativeCommandBinding,
    CliNativeCommandInvocationContext,
} from "./cli.js";
import type {
    CodeMethodDeclaration,
    CodeObjectAudience,
    CodeObjectBinding,
    CodeObjectDeclaration,
    CodeObjectInvocationContext,
    CodeObjectScopeLevel,
} from "./code.js";
import type {
    McpToolActivity,
    McpToolBinding,
    McpToolDeclaration,
    McpToolInvocationContext,
    McpToolResult,
} from "./mcp.js";

export { Type, type Static, type TSchema };
export const nonEmpty = Type.String({ minLength: 1 }),
    optStr = Type.Optional(nonEmpty),
    optBool = Type.Optional(Type.Boolean());
export const strictObj = <T extends Record<string, TSchema>>(properties: T) =>
    Type.Object(properties, { additionalProperties: false });
export const CAPABILITY_DESCRIPTOR_IR_VERSION = 1 as const;
export type CapabilityObjectScopeLevel = CodeObjectScopeLevel;
export type CapabilityMethodVisibility = "caller" | "context" | "owner";

const IDENTIFIER_RE = /^[a-z][a-zA-Z0-9_-]*$/u,
    METHOD_NAME_RE = /^[a-z][a-zA-Z0-9]*$/u,
    SHORT_FLAG_RE = /^[a-zA-Z]$/u;
const EMPTY_OBJ_SCHEMA: ExtensionJsonValue = Object.freeze({
        additionalProperties: false,
        type: "object",
    }),
    ANY_SCHEMA: ExtensionJsonValue = Object.freeze({});
const MCP_ACTIVITIES = new Set(["execution", "mutation", "observation", "wait"]),
    VISIBILITIES = new Set(["caller", "context", "owner"]);

export interface ResolveCliInstanceOptions {
    readonly availableInstances?: readonly string[];
    readonly boundInstance?: string;
    readonly command?: string;
    readonly defaultInstance?: string;
    readonly flag?: string;
    readonly invalidDefaultInstance?: string;
}
export type CapabilityMethodCliSpec = {
    aliases?: string[];
    flagNames?: Record<string, string>;
    hidden?: boolean;
    optionalInstance?: boolean;
    passthroughArgs?: true;
    positionals?: string[];
    shortFlags?: Record<string, string>;
    skipFirstPositionalWhen?: string;
    usage?: string;
    variadicPositional?: true;
};
export type CapabilityMethodMcpSpec = {
    activity?: McpToolActivity;
    description?: string;
    destructiveHint?: boolean;
    enabled?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    readOnlyHint?: boolean;
    title?: string;
    toolName?: string;
};
type CapabilityMethodCommon = {
    cli?: CapabilityMethodCliSpec;
    description?: string;
    example?: string;
    maintenanceWhenDisabled?: boolean;
    mcp?: CapabilityMethodMcpSpec;
    name: string;
    requiresWorkspace?: boolean;
    summary: string;
};
export interface CapabilityMethodSpec extends Readonly<CapabilityMethodCommon> {
    readonly audiences?: readonly CodeObjectAudience[];
    readonly input?: TSchema | ExtensionJsonValue;
    readonly mutating?: boolean;
    readonly output?: TSchema | ExtensionJsonValue;
    readonly visibility?: CapabilityMethodVisibility;
}
export type CapabilityObjectCliSpec = {
    defaultMethod?: string;
    fallbackMethod?: string;
    globalFlags?: Record<string, string>;
    summary?: string;
    title?: string;
    usage?: string;
};
interface CapabilityObjectCommon {
    readonly callable?: boolean;
    readonly callableExample?: string;
    readonly callableInterface?: string;
    readonly callableSignature?: string;
    readonly cli?: CapabilityObjectCliSpec;
    readonly description?: string;
    readonly id: string;
    readonly requiresWorkspace?: boolean;
    readonly scopeLevel: CapabilityObjectScopeLevel;
    readonly summary: string;
}
export interface CapabilityObjectSpec extends CapabilityObjectCommon {
    readonly handleMethods?: readonly CapabilityMethodSpec[];
    readonly methods: readonly CapabilityMethodSpec[];
}
export type CanonicalCapabilityMethodDescriptor = CapabilityMethodCommon & {
    audiences: CodeObjectAudience[];
    inputSchema: ExtensionJsonValue;
    mutating: boolean;
    outputSchema?: ExtensionJsonValue;
    visibility: CapabilityMethodVisibility;
};
export interface CanonicalCapabilityObjectDescriptor
    extends ExtensionPointDeclaration, CapabilityObjectCommon {
    readonly handleMethods?: CanonicalCapabilityMethodDescriptor[];
    readonly irVersion: typeof CAPABILITY_DESCRIPTOR_IR_VERSION;
    readonly methods: CanonicalCapabilityMethodDescriptor[];
}
export interface CanonicalObjectMethodDefinitionSpec {
    readonly maintenanceWhenDisabled?: boolean;
    readonly mutating?: boolean;
    readonly name: string;
    readonly requiresWorkspace?: boolean;
    readonly visibility: CapabilityMethodVisibility;
}
export interface CanonicalObjectDefinitionSpec {
    readonly id: string;
    readonly kind: "capability" | "control";
    readonly methods: readonly CanonicalObjectMethodDefinitionSpec[];
    readonly scope: CapabilityObjectScopeLevel;
}
export interface CapabilityCliProjectionOptions {
    readonly formatResult?: (
        method: string,
        result: ExtensionJsonValue | undefined,
        input: Record<string, ExtensionJsonValue>,
    ) => CliCommandResult;
}
export type CapabilityMethodHandler = (
    input: Record<string, ExtensionJsonValue>,
    context: CodeObjectInvocationContext,
) => Promise<ExtensionJsonValue | undefined> | ExtensionJsonValue | undefined;
export interface DefinedCapabilityObject {
    bind(
        handlers: Readonly<Record<string, CapabilityMethodHandler>>,
        handles?: Pick<CodeObjectBinding, "closeHandle" | "invokeHandle" | "openHandle">,
    ): CodeObjectBinding;
    readonly descriptor: CanonicalCapabilityObjectDescriptor;
    toJson(): ExtensionJsonValue;
    toObjectDefinitionSpec(): CanonicalObjectDefinitionSpec;
    validateInput(
        methodName: string,
        input: ExtensionJsonValue,
    ): Record<string, ExtensionJsonValue>;
}

/** Unified declarative capability object contributed by one Extension generation. */
export const objects = defineExtensionPoint<CanonicalCapabilityObjectDescriptor, CodeObjectBinding>(
    "capability.objects",
);
export const defineCapabilityObject = (spec: CapabilityObjectSpec): DefinedCapabilityObject =>
    createDefinedCapabilityObject(compileCapabilityObjectDescriptor(spec));
export const compileCapabilityObjectDescriptor = (
    spec: CapabilityObjectSpec,
): CanonicalCapabilityObjectDescriptor => normalizeDescriptor(spec, false);
export const validateCanonicalCapabilityObjectDescriptor = (
    raw: unknown,
): CanonicalCapabilityObjectDescriptor => normalizeDescriptor(raw, true);

export function resolveCliInstance(o: ResolveCliInstanceOptions): string {
    if (o.boundInstance !== undefined) {
        if (o.flag !== undefined)
            throw new Error(
                `The model${o.command ? ` ${o.command}` : ""} command binds to its current instance; omit --instance.`,
            );
        return o.boundInstance;
    }
    if (o.flag !== undefined) {
        const f = o.flag.trim();
        if (!f) throw new Error("Specify a non-empty value for --instance.");
        return f;
    }
    if (o.defaultInstance?.trim()) return o.defaultInstance.trim();
    if (o.invalidDefaultInstance?.trim())
        throw new Error(
            `Configured control.defaultInstance "${o.invalidDefaultInstance.trim()}" is disabled or does not exist; specify --instance <name>, set DEVSHELL_INSTANCE, or update control.defaultInstance.`,
        );
    const candidates = (o.availableInstances ?? []).filter((n) => n.trim().length > 0);
    if (candidates.length > 1)
        throw new Error(
            `Multiple instances available (${candidates.join(", ")}); specify --instance <name> or set DEVSHELL_INSTANCE.`,
        );
    throw new Error(
        'No default instance available; specify --instance <name>, set DEVSHELL_INSTANCE, or run "devshell init".',
    );
}

export function createDefinedCapabilityObject(
    descriptor: CanonicalCapabilityObjectDescriptor,
): DefinedCapabilityObject {
    const validated = validateCanonicalCapabilityObjectDescriptor(descriptor);
    const byName = new Map(validated.methods.map((m) => [m.name, m]));
    const resolveMethod = (name: string): CanonicalCapabilityMethodDescriptor => {
        const m = byName.get(name);
        assert(m !== undefined, `Unknown method "${name}" on capability object "${validated.id}".`);
        return m;
    };
    return Object.freeze<DefinedCapabilityObject>({
        bind: (handlers, handles) => {
            const bound = new Map(
                validated.methods.map((m) => {
                    assert(
                        Object.hasOwn(handlers, m.name) && typeof handlers[m.name] === "function",
                        `Capability "${validated.id}" binding is missing handler for "${m.name}".`,
                    );
                    return [m.name, handlers[m.name]!] as const;
                }),
            );
            const invoke: CodeObjectBinding["invoke"] = async (methodName, input, context) => {
                const m = resolveMethod(methodName);
                return await bound.get(m.name)!(
                    validateCapabilityMethodInput(
                        `${validated.id}.${m.name}`,
                        m.inputSchema,
                        input,
                    ),
                    context,
                );
            };
            return Object.freeze(
                pickDefined<CodeObjectBinding>({
                    closeHandle: handles?.closeHandle,
                    invoke,
                    invokeHandle: handles?.invokeHandle,
                    openHandle: handles?.openHandle,
                }),
            );
        },
        descriptor: validated,
        toJson: () => canonicalizeJson(validated as unknown as ExtensionJsonValue),
        toObjectDefinitionSpec: () => compileCapabilityToObjectDefinition(validated),
        validateInput: (methodName, input) =>
            validateCapabilityMethodInput(
                `${validated.id}.${methodName}`,
                resolveMethod(methodName).inputSchema,
                input,
            ),
    });
}

export const compileCapabilityToObjectDefinition = (
    d: CanonicalCapabilityObjectDescriptor,
): CanonicalObjectDefinitionSpec =>
    Object.freeze({
        id: d.id,
        kind: d.scopeLevel === "control" ? "control" : "capability",
        scope: d.scopeLevel,
        methods: Object.freeze(
            d.methods.map((m) =>
                Object.freeze(
                    pickDefined<CanonicalObjectMethodDefinitionSpec>({
                        maintenanceWhenDisabled: asTrue(m.maintenanceWhenDisabled),
                        mutating: asTrue(m.mutating),
                        name: m.name,
                        requiresWorkspace: asTrue(m.requiresWorkspace),
                        visibility: m.visibility,
                    }),
                ),
            ),
        ),
    });

export function compileCapabilityToCodeObject(
    d: CanonicalCapabilityObjectDescriptor,
): CodeObjectDeclaration {
    const mapMethod = (m: CanonicalCapabilityMethodDescriptor): CodeMethodDeclaration =>
        pickDefined<CodeMethodDeclaration>({
            audiences: [...m.audiences],
            example: m.example,
            inputSchema: m.inputSchema,
            maintenanceWhenDisabled: asTrue(m.maintenanceWhenDisabled),
            mutating: asTrue(m.mutating),
            name: m.name,
            outputSchema: m.outputSchema,
            requiresWorkspace: m.requiresWorkspace,
            summary: m.summary,
            visibility: m.visibility,
        });
    return pickDefined<CodeObjectDeclaration>({
        callable: asTrue(d.callable),
        callableExample: d.callableExample,
        callableInterface: d.callableInterface,
        callableSignature: d.callableSignature,
        handleMethods: d.handleMethods?.map(mapMethod),
        id: d.id,
        methods: d.methods.map(mapMethod),
        requiresWorkspace: d.requiresWorkspace,
        scopeLevel: d.scopeLevel,
        summary: d.summary,
    });
}

export const compileCapabilityToCliDeclaration = (
    d: CanonicalCapabilityObjectDescriptor,
    audience: CodeObjectAudience,
): CliCommandDeclaration =>
    pickDefined<CliCommandDeclaration>({
        id: d.id,
        instanceScoped: d.scopeLevel === "instance" ? true : undefined,
        summary: d.cli?.summary ?? d.summary,
        title: d.cli?.title ?? d.id.charAt(0).toUpperCase() + d.id.slice(1),
        usage: d.cli?.usage ?? renderCapabilityCliHelp(d, audience),
    });

export const compileCapabilityToMcpTools = (
    d: CanonicalCapabilityObjectDescriptor,
): readonly McpToolDeclaration[] =>
    Object.freeze(
        d.methods.filter(isMcpMethod).map((m) =>
            pickDefined<McpToolDeclaration>({
                activity: m.mcp!.activity ?? (m.mutating ? "mutation" : "observation"),
                description: m.mcp!.description ?? m.summary,
                destructiveHint: m.mcp!.destructiveHint,
                id: mcpToolName(d.id, m),
                idempotentHint: m.mcp!.idempotentHint,
                inputSchema: m.inputSchema,
                openWorldHint: m.mcp!.openWorldHint,
                outputSchema: m.outputSchema ?? ANY_SCHEMA,
                readOnlyHint: m.mcp!.readOnlyHint ?? !m.mutating,
                title: m.mcp!.title,
            }),
        ),
    );

export function renderCapabilityCliHelp(
    d: CanonicalCapabilityObjectDescriptor,
    audience: CodeObjectAudience,
    methodName?: string,
): string {
    const visible = visibleCliMethods(d, audience);
    if (methodName !== undefined) {
        const method = findCliMethod(visible, methodName);
        assert(method !== undefined, `Unknown ${d.id} subcommand: ${methodName}`);
        return renderMethodHelp(d, method);
    }
    if (d.cli?.usage !== undefined) return d.cli.usage;
    const prefix = d.scopeLevel === "instance" && audience === "native" ? "[@<instance>] " : "";
    return [
        `Usage: devshell ${prefix}${d.id} <command> [options]`,
        "",
        d.summary,
        "",
        "Commands:",
        ...visible.map(
            (m) =>
                `  ${m.name.padEnd(20)} ${m.summary}${m.cli?.aliases?.length ? ` (aliases: ${m.cli.aliases.join(", ")})` : ""}`,
        ),
        "",
        `Run "devshell ${d.id} <command> --help" for command options.`,
    ].join("\n");
}

export const parseCapabilityCliArgs = (
    argv: readonly string[],
    method: CanonicalCapabilityMethodDescriptor,
    label: string,
): Record<string, ExtensionJsonValue> =>
    validateCapabilityMethodInput(
        label,
        method.inputSchema,
        parseRawCapabilityCliArgs(argv, method, label),
    );

export function validateCapabilityMethodInput(
    label: string,
    schema: ExtensionJsonValue,
    input: ExtensionJsonValue,
): Record<string, ExtensionJsonValue> {
    const obj = requireObj(input, `${label} arguments must be a JSON object.`);
    const [valid, errors] = Errors(schema as XSchema, obj);
    if (!valid)
        throw new TypeError(
            `Invalid arguments for ${label}${errors[0]?.instancePath ? ` at ${errors[0].instancePath}` : ""}: ${errors[0]?.message ?? "schema validation failed"}.`,
        );
    return obj as Record<string, ExtensionJsonValue>;
}

export function projectCapabilityObjectToCli(
    descriptor: CanonicalCapabilityObjectDescriptor,
    binding: CodeObjectBinding,
    audience: "native",
    options?: CapabilityCliProjectionOptions,
): (
    argv: readonly string[],
    context: CliNativeCommandInvocationContext,
) => Promise<CliCommandResult>;
export function projectCapabilityObjectToCli(
    descriptor: CanonicalCapabilityObjectDescriptor,
    binding: CodeObjectBinding,
    audience: "model",
    options?: CapabilityCliProjectionOptions,
): (
    argv: readonly string[],
    context: CliModelCommandInvocationContext,
) => Promise<CliCommandResult>;
export function projectCapabilityObjectToCli(
    descriptor: CanonicalCapabilityObjectDescriptor,
    binding: CodeObjectBinding,
    audience: CodeObjectAudience,
    options?: CapabilityCliProjectionOptions,
): CliNativeCommandBinding | CliModelCommandBinding {
    const visible = visibleCliMethods(descriptor, audience),
        usage = renderCapabilityCliHelp(descriptor, audience);
    const isNativeInstance = audience === "native" && descriptor.scopeLevel === "instance";
    const globalSpec: Record<string, string> = {
        ...(descriptor.cli?.globalFlags ?? {}),
        ...(isNativeInstance ? { instance: "i" } : {}),
    };
    const audienceMethod = (name: string | undefined) =>
        name === undefined
            ? undefined
            : descriptor.methods.find((m) => m.name === name && m.audiences.includes(audience));

    return async (
        argv: readonly string[],
        invocation: CliNativeCommandInvocationContext | CliModelCommandInvocationContext,
    ): Promise<CliCommandResult> => {
        invocation.signal.throwIfAborted();
        const { values: extractedGlobals, rest: effectiveArgv } = extractGlobalFlags(
            argv,
            globalSpec,
        );
        let nativeInstance = isNativeInstance ? extractedGlobals.instance : undefined;
        if (effectiveArgv[0] === "--help" || effectiveArgv[0] === "-h")
            return { kind: "text", text: usage };
        if (effectiveArgv[0] === "help") {
            const two =
                effectiveArgv.length >= 3 && !effectiveArgv[2]!.startsWith("-")
                    ? `${effectiveArgv[1]} ${effectiveArgv[2]}`
                    : undefined;
            return {
                kind: "text",
                text: renderCapabilityCliHelp(
                    descriptor,
                    audience,
                    two !== undefined && findCliMethod(visible, two) !== undefined
                        ? two
                        : effectiveArgv[1],
                ),
            };
        }
        let method: CanonicalCapabilityMethodDescriptor | undefined,
            subArgv: readonly string[] = [],
            isPassthrough = false;
        if (effectiveArgv.length === 0) {
            method = audienceMethod(descriptor.cli?.defaultMethod);
            if (method === undefined) return { kind: "text", text: usage };
        } else {
            const matchedTwo =
                effectiveArgv.length >= 2 && !effectiveArgv[1]!.startsWith("-")
                    ? findCliMethod(visible, `${effectiveArgv[0]} ${effectiveArgv[1]}`)
                    : undefined;
            const matchedOne = matchedTwo ?? findCliMethod(visible, effectiveArgv[0]!);
            if (matchedOne !== undefined) {
                method = matchedOne;
                subArgv = effectiveArgv.slice(matchedTwo !== undefined ? 2 : 1);
            } else {
                method = audienceMethod(descriptor.cli?.fallbackMethod);
                assert(
                    method !== undefined,
                    `Unknown ${descriptor.id} subcommand: ${effectiveArgv[0]}\n\n${usage}`,
                );
                subArgv = effectiveArgv;
                isPassthrough = method.cli?.passthroughArgs === true;
            }
            if (!isPassthrough && hasHelpBeforeTerminator(subArgv))
                return { kind: "text", text: renderMethodHelp(descriptor, method) };
        }
        if (isNativeInstance && nativeInstance === undefined) {
            const c = invocation as CliNativeCommandInvocationContext;
            try {
                nativeInstance = resolveCliInstance(
                    pickDefined<ResolveCliInstanceOptions>({
                        availableInstances: c.availableInstances,
                        command: descriptor.id,
                        defaultInstance: c.defaultInstance,
                        invalidDefaultInstance: c.invalidDefaultInstance,
                    }),
                );
            } catch (error) {
                if (method.cli?.optionalInstance !== true) throw error;
            }
        }
        const label = `${descriptor.id} ${method.name}`;
        const rawInput: Record<string, ExtensionJsonValue> = isPassthrough
            ? { args: [...effectiveArgv] }
            : parseRawCapabilityCliArgs(subArgv, method, label);
        const props = readSchemaProperties(method.inputSchema);
        for (const [k, v] of Object.entries(extractedGlobals)) {
            assert(rawInput[k] === undefined, `Duplicate --${k} option.`);
            if (Object.hasOwn(props, k)) assignParsedCliField(rawInput, k, v, props[k]);
        }
        const input = validateCapabilityMethodInput(label, method.inputSchema, rawInput);
        const context = buildCliInvocationContext(audience, invocation, nativeInstance);
        if (method.visibility === "owner" && !context.localOwner)
            throw new Error(`Method "${descriptor.id}.${method.name}" requires Owner authority.`);
        assert(
            !requiresWorkspace(descriptor, method) ||
                context.workspace !== undefined ||
                typeof input.workspace === "string" ||
                (audience === "native" && context.workingDirectory !== undefined),
            `Method "${descriptor.id}.${method.name}" requires an active workspace.`,
        );
        const result = await binding.invoke(method.name, input, context);
        if (options?.formatResult !== undefined)
            return options.formatResult(method.name, result, input);
        return typeof result === "string"
            ? { kind: "text", text: result }
            : { kind: "json", value: (result === undefined ? null : result) as ExtensionJsonValue };
    };
}

export function projectCapabilityObjectToMcp(
    descriptor: CanonicalCapabilityObjectDescriptor,
    binding: CodeObjectBinding,
): ReadonlyMap<string, McpToolBinding> {
    return new Map(
        descriptor.methods.filter(isMcpMethod).map((method) => [
            mcpToolName(descriptor.id, method),
            async (rawInput, ctx: McpToolInvocationContext): Promise<McpToolResult> => {
                ctx.signal.throwIfAborted();
                const validated = validateCapabilityMethodInput(
                    `${descriptor.id}.${method.name}`,
                    method.inputSchema,
                    rawInput,
                );
                assert(
                    !requiresWorkspace(descriptor, method) ||
                        ctx.workspace !== undefined ||
                        typeof validated.workspace === "string",
                    `Method "${descriptor.id}.${method.name}" requires an active workspace.`,
                );
                const result = await binding.invoke(
                    method.name,
                    validated,
                    Object.freeze(
                        pickDefined<CodeObjectInvocationContext>({
                            audience: "model",
                            ctxId: ctx.ctxId,
                            entryInstance: ctx.entryInstance ?? ctx.instance,
                            instance: ctx.instance,
                            localOwner: false,
                            parentCallId: ctx.callId,
                            requestId: ctx.requestId ?? ctx.callId,
                            signal: ctx.signal,
                            workspace: ctx.workspace,
                        }),
                    ),
                );
                if (isPlainObject(result) && Object.hasOwn(result, "structuredContent"))
                    return result as unknown as McpToolResult;
                const structuredContent = (
                    result === undefined ? {} : result
                ) as ExtensionJsonValue;
                return {
                    content: [{ text: JSON.stringify(structuredContent, null, 2), type: "text" }],
                    structuredContent,
                };
            },
        ]),
    );
}

function buildCliInvocationContext(
    audience: CodeObjectAudience,
    invocation: CliNativeCommandInvocationContext | CliModelCommandInvocationContext,
    nativeInstance: string | undefined,
): CodeObjectInvocationContext {
    if (audience === "native") {
        const c = invocation as CliNativeCommandInvocationContext;
        return Object.freeze(
            pickDefined<CodeObjectInvocationContext>({
                audience: "native",
                instance: nativeInstance,
                io: c.io,
                localOwner: c.localOwner,
                parentCallId: c.requestId,
                requestId: c.requestId,
                secretStore: c.secretStore,
                signal: c.signal,
                workingDirectory: c.workingDirectory,
            }),
        );
    }
    const c = invocation as CliModelCommandInvocationContext;
    return Object.freeze(
        pickDefined<CodeObjectInvocationContext>({
            allowedExtensions: c.allowedExtensions,
            audience: "model",
            ctxId: c.ctxId,
            entryInstance: c.entryInstance,
            instance: c.instance,
            instanceReference:
                typeof c.context?.instanceReference === "function"
                    ? c.context.instanceReference.bind(c.context)
                    : undefined,
            io: c.io,
            localOwner: false,
            parentCallId: c.requestId,
            remoteAccess: c.remoteAccess,
            requestId: c.requestId,
            resolveInstanceTarget:
                typeof c.context?.resolveInstanceTarget === "function"
                    ? c.context.resolveInstanceTarget.bind(c.context)
                    : undefined,
            secretStore: c.secretStore,
            signal: c.signal,
            workspace: c.workspace,
        }),
    );
}

function normalizeDescriptor(
    raw: unknown,
    fromCanonical: boolean,
): CanonicalCapabilityObjectDescriptor {
    const obj = requireObj(raw, "Canonical capability descriptor must be a plain JSON object.");
    assert(
        !fromCanonical || obj.irVersion === CAPABILITY_DESCRIPTOR_IR_VERSION,
        `Unsupported capability descriptor irVersion "${String(obj.irVersion)}".`,
    );
    assert(
        typeof obj.id === "string" && IDENTIFIER_RE.test(obj.id),
        `Capability descriptor id "${String(obj.id)}" is invalid.`,
    );
    assert(
        typeof obj.summary === "string" && obj.summary.trim().length > 0,
        `Capability descriptor "${obj.id}" requires a non-empty summary.`,
    );
    assert(
        obj.scopeLevel === "control" || obj.scopeLevel === "instance",
        `Capability descriptor "${obj.id}" has invalid scopeLevel "${String(obj.scopeLevel)}".`,
    );
    assert(
        Array.isArray(obj.methods),
        `Capability descriptor "${obj.id}" requires a methods array.`,
    );
    assert(
        obj.handleMethods === undefined || Array.isArray(obj.handleMethods),
        `Capability descriptor "${obj.id}" handleMethods must be an array.`,
    );
    const defaultReqWs = asBool(obj.requiresWorkspace),
        methods = normalizeMethods(obj.id, obj.methods, fromCanonical, defaultReqWs);
    return deepFreeze(
        canonicalizeJson(
            pickDefined<CanonicalCapabilityObjectDescriptor>({
                callable: asTrue(obj.callable),
                callableExample: asStr(obj.callableExample),
                callableInterface: asStr(obj.callableInterface),
                callableSignature: asStr(obj.callableSignature),
                cli:
                    obj.cli === undefined
                        ? undefined
                        : normalizeObjectCli(obj.id, obj.cli, methods),
                description: asStr(obj.description),
                handleMethods:
                    obj.handleMethods === undefined
                        ? undefined
                        : normalizeMethods(
                              `${obj.id}#handle`,
                              obj.handleMethods,
                              fromCanonical,
                              defaultReqWs,
                          ),
                id: obj.id,
                irVersion: CAPABILITY_DESCRIPTOR_IR_VERSION,
                methods,
                requiresWorkspace: defaultReqWs,
                scopeLevel: obj.scopeLevel,
                summary: obj.summary.trim(),
            }) as unknown as ExtensionJsonValue,
        ),
    ) as unknown as CanonicalCapabilityObjectDescriptor;
}

function normalizeMethods(
    ownerId: string,
    specs: readonly unknown[],
    fromCanonical: boolean,
    defaultReqWs?: boolean,
): CanonicalCapabilityMethodDescriptor[] {
    const seen = new Set<string>(),
        seenAliases = new Set<string>(),
        seenMcp = new Set<string>();
    const normSchema = (v: unknown, label: string): ExtensionJsonValue =>
        typeof v === "boolean"
            ? v
            : (requireObj(v, `${label} must be a JSON Schema object or boolean.`),
              canonicalizeJson(JSON.parse(JSON.stringify(v)) as ExtensionJsonValue));
    const compiled = specs.map((raw, i): CanonicalCapabilityMethodDescriptor => {
        const obj = requireObj(raw, `Capability "${ownerId}" method[${i}] must be a JSON object.`);
        assert(
            typeof obj.name === "string" && METHOD_NAME_RE.test(obj.name),
            `Capability "${ownerId}" method[${i}] has invalid name "${String(obj.name)}".`,
        );
        const label = `${ownerId}.${obj.name}`,
            visibility = (obj.visibility ?? "caller") as CapabilityMethodVisibility;
        assert(
            typeof obj.summary === "string" && obj.summary.trim().length > 0,
            `Capability "${label}" requires a non-empty summary.`,
        );
        assert(
            typeof visibility === "string" && VISIBILITIES.has(visibility),
            `Capability "${label}" has invalid visibility "${String(visibility)}".`,
        );
        assert(
            !fromCanonical || Array.isArray(obj.audiences),
            `Capability "${label}" requires an audiences array.`,
        );
        let audiences: CodeObjectAudience[];
        if (obj.audiences !== undefined) {
            assert(
                Array.isArray(obj.audiences) && obj.audiences.length > 0,
                `${label} must declare at least one audience.`,
            );
            const uniq = new Set<CodeObjectAudience>();
            for (const a of obj.audiences) {
                assert(
                    a === "native" || a === "model",
                    `${label} has invalid audience "${String(a)}".`,
                );
                uniq.add(a);
            }
            audiences = [...uniq].sort();
        } else audiences = visibility === "owner" ? ["native"] : ["model", "native"];
        const rawInput = fromCanonical ? obj.inputSchema : obj.input,
            rawOutput = fromCanonical ? obj.outputSchema : obj.output;
        const inputSchema = normSchema(
            rawInput ?? EMPTY_OBJ_SCHEMA,
            `${label} ${fromCanonical ? "inputSchema" : "input"}`,
        );
        const outputSchema =
            rawOutput === undefined
                ? undefined
                : normSchema(rawOutput, `${label} ${fromCanonical ? "outputSchema" : "output"}`);
        const cli =
            obj.cli === undefined ? undefined : normalizeMethodCli(label, obj.cli, inputSchema);
        const mcp = obj.mcp === undefined ? undefined : normalizeMethodMcp(label, obj.mcp);
        if (visibility === "owner") {
            assert(
                !audiences.includes("model"),
                `Owner-only method "${label}" cannot include the "model" audience.`,
            );
            assert(
                mcp?.enabled !== true,
                `Owner-only method "${label}" cannot enable MCP projection.`,
            );
        }
        return pickDefined<CanonicalCapabilityMethodDescriptor>({
            audiences,
            cli,
            description: asStr(obj.description),
            example: asStr(obj.example),
            inputSchema,
            maintenanceWhenDisabled: asTrue(obj.maintenanceWhenDisabled),
            mcp,
            mutating: obj.mutating === true,
            name: obj.name,
            outputSchema,
            requiresWorkspace: asBool(obj.requiresWorkspace) ?? defaultReqWs,
            summary: obj.summary.trim(),
            visibility,
        });
    });
    for (const m of compiled) {
        assert(!seen.has(m.name), `Capability "${ownerId}" declares duplicate method "${m.name}".`);
        seen.add(m.name);
        for (const a of m.cli?.aliases ?? []) {
            assert(
                !seen.has(a) && !seenAliases.has(a),
                `Capability "${ownerId}" declares colliding CLI alias "${a}".`,
            );
            seenAliases.add(a);
        }
        if (isMcpMethod(m)) {
            const t = mcpToolName(ownerId, m);
            assert(
                !seenMcp.has(t),
                `Capability "${ownerId}" declares colliding MCP tool name "${t}".`,
            );
            seenMcp.add(t);
        }
    }
    for (const a of seenAliases)
        assert(
            !seen.has(a),
            `Capability "${ownerId}" CLI alias "${a}" collides with a method name.`,
        );
    return compiled;
}

function normalizeObjectCli(
    id: string,
    raw: unknown,
    methods: readonly CanonicalCapabilityMethodDescriptor[],
): CapabilityObjectCliSpec {
    const obj = requireObj(raw, `Capability "${id}" cli metadata must be an object.`),
        names = new Set(methods.map((m) => m.name));
    const ref = (k: "defaultMethod" | "fallbackMethod") =>
        obj[k] === undefined
            ? undefined
            : (assert(
                  typeof obj[k] === "string" && names.has(obj[k]),
                  `Capability "${id}" cli.${k} references unknown method "${String(obj[k])}".`,
              ),
              obj[k]);
    let globalFlags: Record<string, string> | undefined;
    if (obj.globalFlags !== undefined) {
        globalFlags = {};
        const seenShort = new Set<string>();
        for (const [name, short] of Object.entries(
            requireObj(obj.globalFlags, `Capability "${id}" cli.globalFlags must be an object.`),
        )) {
            assert(
                name.length > 0,
                `Capability "${id}" cli.globalFlags flag name must be non-empty.`,
            );
            assert(
                typeof short === "string" && (short === "" || SHORT_FLAG_RE.test(short)),
                `Capability "${id}" cli.globalFlags["${name}"] short flag must be empty or a single ASCII letter.`,
            );
            if (short !== "") {
                assert(
                    !seenShort.has(short),
                    `Capability "${id}" cli.globalFlags declares duplicate short flag "-${short}".`,
                );
                seenShort.add(short);
            }
            globalFlags[name] = short;
        }
    }
    return pickDefined<CapabilityObjectCliSpec>({
        defaultMethod: ref("defaultMethod"),
        fallbackMethod: ref("fallbackMethod"),
        globalFlags,
        summary: asStr(obj.summary),
        title: asStr(obj.title),
        usage: asStr(obj.usage),
    });
}

function normalizeMethodCli(
    label: string,
    rawCli: unknown,
    inputSchema: ExtensionJsonValue,
): CapabilityMethodCliSpec {
    const cli = requireObj(rawCli, `${label} cli metadata must be an object.`),
        props = readSchemaProperties(inputSchema),
        hasProps = Object.keys(props).length > 0;
    const positionals =
        cli.positionals === undefined
            ? undefined
            : assertStringArray(cli.positionals, `${label} cli.positionals`);
    for (const f of positionals ?? [])
        assert(
            !hasProps || Object.hasOwn(props, f),
            `${label} cli.positionals references unknown input property "${f}".`,
        );
    const skipFirstPositionalWhen = asStr(cli.skipFirstPositionalWhen);
    assert(
        skipFirstPositionalWhen === undefined ||
            (positionals?.length && readExpectedType(props[skipFirstPositionalWhen]) === "boolean"),
        `${label} cli.skipFirstPositionalWhen requires a positional and a boolean flag.`,
    );
    const variadicPositional = asTrue(cli.variadicPositional);
    assert(
        !variadicPositional || (positionals !== undefined && positionals.length > 0),
        `${label} cli.variadicPositional requires non-empty cli.positionals.`,
    );
    const shortFlags =
        cli.shortFlags === undefined
            ? undefined
            : mapStringRecord(cli.shortFlags, `${label} cli.shortFlags`, (k, f) => {
                  assert(
                      SHORT_FLAG_RE.test(k),
                      `${label} short flag "${k}" must be a single ASCII letter.`,
                  );
                  assert(
                      !hasProps || Object.hasOwn(props, f),
                      `${label} short flag "-${k}" references unknown input property "${f}".`,
                  );
              });
    const flagNames =
        cli.flagNames === undefined
            ? undefined
            : mapStringRecord(cli.flagNames, `${label} cli.flagNames`, (f) =>
                  assert(
                      !hasProps || Object.hasOwn(props, f),
                      `${label} cli.flagNames references unknown input property "${f}".`,
                  ),
              );
    const aliases =
        cli.aliases === undefined
            ? undefined
            : assertStringArray(cli.aliases, `${label} cli.aliases`);
    return pickDefined<CapabilityMethodCliSpec>({
        aliases: aliases?.length ? aliases : undefined,
        flagNames,
        hidden: asTrue(cli.hidden),
        optionalInstance: asTrue(cli.optionalInstance),
        passthroughArgs: asTrue(cli.passthroughArgs),
        positionals: positionals?.length ? positionals : undefined,
        shortFlags,
        skipFirstPositionalWhen,
        usage: asStr(cli.usage),
        variadicPositional,
    });
}

function normalizeMethodMcp(label: string, rawMcp: unknown): CapabilityMethodMcpSpec {
    const mcp = requireObj(rawMcp, `${label} mcp metadata must be an object.`),
        out: CapabilityMethodMcpSpec = {};
    if (mcp.activity !== undefined) {
        assert(
            typeof mcp.activity === "string" && MCP_ACTIVITIES.has(mcp.activity),
            `${label} mcp.activity has invalid value "${String(mcp.activity)}".`,
        );
        out.activity = mcp.activity as McpToolActivity;
    }
    for (const k of ["description", "title", "toolName"] as const)
        if (mcp[k] !== undefined) {
            assert(
                typeof mcp[k] === "string" && mcp[k].trim().length > 0,
                `${label} mcp.${k} must be a non-empty string.`,
            );
            out[k] = mcp[k];
        }
    for (const k of [
        "destructiveHint",
        "enabled",
        "idempotentHint",
        "openWorldHint",
        "readOnlyHint",
    ] as const)
        if (mcp[k] !== undefined) {
            assert(typeof mcp[k] === "boolean", `${label} mcp.${k} must be a boolean.`);
            if (k !== "enabled" || mcp[k]) out[k] = mcp[k];
        }
    return out;
}

function parseRawCapabilityCliArgs(
    argv: readonly string[],
    method: CanonicalCapabilityMethodDescriptor,
    label: string,
): Record<string, ExtensionJsonValue> {
    if (argv.length === 1 && argv[0]!.startsWith("{")) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(argv[0]!) as unknown;
        } catch {
            throw new TypeError(`${label} JSON argument is invalid.`);
        }
        return requireObj(parsed, `${label} JSON argument must be an object.`) as Record<
            string,
            ExtensionJsonValue
        >;
    }
    const properties = readSchemaProperties(method.inputSchema);
    const shortToField = new Map(Object.entries(method.cli?.shortFlags ?? {})),
        flagToField = new Map<string, string>();
    for (const field of Object.keys(properties)) {
        flagToField.set(field, field);
        flagToField.set(splitCase(field, "-"), field);
        if (method.cli?.flagNames?.[field] !== undefined)
            flagToField.set(method.cli.flagNames[field]!, field);
    }
    const out: Record<string, ExtensionJsonValue> = {},
        posVals: string[] = [];
    let afterTerm = false;
    for (let i = 0; i < argv.length; i += 1) {
        const token = argv[i]!;
        if (!afterTerm && token === "--") {
            afterTerm = true;
            continue;
        }
        if (afterTerm || !token.startsWith("-") || token === "-") {
            posVals.push(token);
            continue;
        }
        const isLong = token.startsWith("--"),
            rawSpec = token.slice(isLong ? 2 : 1),
            eq = rawSpec.indexOf("=");
        const flagKey = eq === -1 ? rawSpec : rawSpec.slice(0, eq);
        if (isLong && eq === -1 && flagKey.startsWith("no-")) {
            const negated = flagToField.get(flagKey.slice(3));
            if (negated !== undefined && readExpectedType(properties[negated]) === "boolean") {
                out[negated] = false;
                continue;
            }
        }
        const field = isLong ? flagToField.get(flagKey) : shortToField.get(flagKey);
        assert(isLong || field !== undefined, `${label} unknown option "-${flagKey}".`);
        const targetKey = field ?? flagKey,
            propSchema = field === undefined ? undefined : properties[field];
        let rawValue: string;
        if (eq !== -1) rawValue = rawSpec.slice(eq + 1);
        else if (readExpectedType(propSchema) === "boolean") {
            if (argv[i + 1] === "true" || argv[i + 1] === "false") rawValue = argv[++i]!;
            else {
                out[targetKey] = true;
                continue;
            }
        } else {
            assert(
                i + 1 < argv.length && argv[i + 1] !== "--",
                `${label} flag ${isLong ? `--${flagKey}` : `-${flagKey}`} requires a value.`,
            );
            rawValue = argv[++i]!;
        }
        assignParsedCliField(out, targetKey, rawValue, propSchema);
    }
    const skip = method.cli?.skipFirstPositionalWhen;
    const fields = method.cli?.positionals ?? [];
    const positionals = skip && out[skip] === true ? fields.slice(1) : fields;
    const variadic = method.cli?.variadicPositional === true && positionals.length > 0;
    assert(
        variadic || posVals.length <= positionals.length,
        `${label} unexpected argument "${posVals[positionals.length] ?? ""}"; pass --<field> <value> or a JSON object.`,
    );
    for (
        let i = 0;
        i < (variadic ? Math.min(posVals.length, positionals.length) : posVals.length);
        i += 1
    ) {
        const field = positionals[i]!;
        assert(
            out[field] === undefined,
            `${label} received "${field}" both positionally and as a flag.`,
        );
        const schema = properties[field];
        const rest = variadic && i === positionals.length - 1;
        if (rest && readExpectedType(schema) === "array") {
            const itemType = readArrayItemType(schema);
            out[field] = posVals.slice(i).map((value) => coerceCliValue(value, itemType));
        } else {
            assignParsedCliField(
                out,
                field,
                rest ? posVals.slice(i).join(" ") : posVals[i]!,
                schema,
            );
        }
    }
    return out;
}

function extractGlobalFlags(
    argv: readonly string[],
    spec: Readonly<Record<string, string>>,
): { readonly values: Record<string, string>; readonly rest: readonly string[] } {
    const entries = Object.entries(spec);
    if (entries.length === 0) return { rest: argv, values: {} };
    const flagMap = new Map<string, string>();
    for (const [name, short] of entries) {
        flagMap.set(`--${name}`, name);
        flagMap.set(`--${splitCase(name, "-")}`, name);
        if (short.length === 1) flagMap.set(`-${short}`, name);
    }
    const values: Record<string, string> = {},
        rest: string[] = [];
    let afterTerm = false;
    for (let i = 0; i < argv.length; i += 1) {
        const token = argv[i]!;
        if (!afterTerm && token === "--") {
            afterTerm = true;
            rest.push(token);
            continue;
        }
        if (!afterTerm && token.startsWith("-") && token !== "-") {
            const eq = token.indexOf("="),
                flagToken = eq === -1 ? token : token.slice(0, eq),
                name = flagMap.get(flagToken);
            if (name !== undefined) {
                const val = eq !== -1 ? token.slice(eq + 1).trim() : argv[i + 1]?.trim();
                assert(
                    val !== undefined && val !== "--" && val.length > 0,
                    `Option ${flagToken} requires a non-empty value.`,
                );
                assert(values[name] === undefined, `Duplicate --${name} option.`);
                values[name] = val;
                if (eq === -1) i += 1;
                continue;
            }
        }
        rest.push(token);
    }
    return { rest, values };
}

function renderMethodHelp(
    d: CanonicalCapabilityObjectDescriptor,
    m: CanonicalCapabilityMethodDescriptor,
): string {
    if (m.cli?.usage !== undefined) return m.cli.usage;
    const props = readSchemaProperties(m.inputSchema),
        req = new Set(readSchemaRequired(m.inputSchema)),
        pos = m.cli?.positionals ?? [];
    const shortByField = new Map(Object.entries(m.cli?.shortFlags ?? {}).map(([k, f]) => [f, k]));
    const posUsage = pos
        .map((f, idx) => {
            const s = m.cli?.variadicPositional === true && idx === pos.length - 1 ? "..." : "";
            return req.has(f) ? `<${f}${s}>` : `[${f}${s}]`;
        })
        .join(" ");
    const lines = [
        `Usage: devshell ${d.id} ${m.name}${posUsage ? ` ${posUsage}` : ""} [options]`,
        "",
        m.description ?? m.summary,
    ];
    const flagLines = Object.entries(props).map(([field, s]) => {
        const flagName = m.cli?.flagNames?.[field] ?? splitCase(field, "-"),
            shortKey = shortByField.get(field);
        const prefix = shortKey !== undefined ? `-${shortKey}, --${flagName}` : `--${flagName}`;
        return `  ${prefix.padEnd(24)} <${readExpectedType(s) ?? "value"}>${req.has(field) ? " (required)" : ""}${isPlainObject(s) && typeof s.description === "string" ? `  ${s.description}` : ""}`;
    });
    if (flagLines.length > 0) lines.push("", "Options:", ...flagLines);
    if (m.example !== undefined) lines.push("", `Example: ${m.example}`);
    return lines.join("\n");
}

function readArrayItemType(schema: ExtensionJsonValue | undefined): string | undefined {
    return readExpectedType(
        isPlainObject(schema) ? (schema.items as ExtensionJsonValue) : undefined,
    );
}

function assignParsedCliField(
    out: Record<string, ExtensionJsonValue>,
    field: string,
    rawValue: string,
    propSchema: ExtensionJsonValue | undefined,
): void {
    const t = readExpectedType(propSchema);
    if (t === "array") {
        const coerced = coerceCliValue(rawValue, t);
        if (Array.isArray(coerced)) {
            out[field] = coerced;
            return;
        }
        const item = coerceCliValue(rawValue, readArrayItemType(propSchema));
        out[field] = Array.isArray(out[field]) ? [...out[field], item] : [item];
    } else out[field] = coerceCliValue(rawValue, t);
}

function coerceCliValue(raw: string, t: string | undefined): ExtensionJsonValue {
    if (t === "boolean" && (raw === "true" || raw === "false")) return raw === "true";
    if (
        (t === "number" || t === "integer") &&
        raw.trim().length > 0 &&
        Number.isFinite(Number(raw))
    )
        return Number(raw);
    if (t === "array" || t === "object") {
        try {
            return JSON.parse(raw) as ExtensionJsonValue;
        } catch {
            /* leave raw string */
        }
    }
    return raw;
}

const visibleCliMethods = (d: CanonicalCapabilityObjectDescriptor, a: CodeObjectAudience) =>
    d.methods.filter((m) => m.audiences.includes(a) && m.cli?.hidden !== true);
const isMcpMethod = (m: CanonicalCapabilityMethodDescriptor) =>
    m.mcp?.enabled === true && m.audiences.includes("model");
const mcpToolName = (id: string, m: CanonicalCapabilityMethodDescriptor) =>
    m.mcp?.toolName ?? `${id}_${splitCase(m.name, "_")}`;
const requiresWorkspace = (
    d: CanonicalCapabilityObjectDescriptor,
    m: CanonicalCapabilityMethodDescriptor,
) => (m.requiresWorkspace ?? d.requiresWorkspace) === true;
const findCliMethod = (methods: readonly CanonicalCapabilityMethodDescriptor[], token: string) =>
    methods.find((m) => m.name === token || m.cli?.aliases?.includes(token) === true);
const hasHelpBeforeTerminator = (argv: readonly string[]): boolean => {
    const end = argv.indexOf("--");
    return (end === -1 ? argv : argv.slice(0, end)).some((t) => t === "--help" || t === "-h");
};
const readSchemaProperties = (s: ExtensionJsonValue): Record<string, ExtensionJsonValue> =>
    isPlainObject(s) && isPlainObject(s.properties)
        ? (s.properties as Record<string, ExtensionJsonValue>)
        : {};
const readSchemaRequired = (s: ExtensionJsonValue): readonly string[] =>
    isPlainObject(s) && Array.isArray(s.required)
        ? s.required.filter((e): e is string => typeof e === "string")
        : [];
const readExpectedType = (s: ExtensionJsonValue | undefined): string | undefined =>
    !isPlainObject(s)
        ? undefined
        : typeof s.type === "string"
          ? s.type
          : Array.isArray(s.type)
            ? s.type.find((e): e is string => typeof e === "string" && e !== "null")
            : undefined;
const asStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asBool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const asTrue = (v: unknown): true | undefined => (v === true ? true : undefined);
const splitCase = (v: string, sep: string): string =>
    v.replaceAll(/([a-z0-9])([A-Z])/gu, `$1${sep}$2`).toLowerCase();
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new TypeError(message);
}
function requireObj(value: unknown, message: string): Record<string, unknown> {
    assert(isPlainObject(value), message);
    return value;
}
function assertStringArray(value: unknown, label: string): string[] {
    assert(
        Array.isArray(value) && value.every((e) => typeof e === "string" && e.length > 0),
        `${label} must be an array of non-empty strings.`,
    );
    return [...(value as string[])];
}
function mapStringRecord(
    raw: unknown,
    label: string,
    check: (k: string, v: string) => void,
): Record<string, string> {
    return Object.fromEntries(
        Object.entries(requireObj(raw, `${label} must be an object.`)).map(([k, v]) => {
            assert(
                typeof v === "string" && v.length > 0,
                `${label}["${k}"] must be a non-empty string.`,
            );
            check(k, v);
            return [k, v];
        }),
    );
}
const pickDefined = <T>(source: Record<string, unknown>): T =>
    Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined)) as T;
const canonicalizeJson = (value: ExtensionJsonValue): ExtensionJsonValue =>
    Array.isArray(value)
        ? value.map(canonicalizeJson)
        : isPlainObject(value)
          ? Object.fromEntries(
                Object.keys(value)
                    .sort()
                    .flatMap((k) =>
                        value[k] === undefined
                            ? []
                            : [[k, canonicalizeJson(value[k] as ExtensionJsonValue)]],
                    ),
            )
          : value;
function deepFreeze<T>(value: T): T {
    if (Array.isArray(value) || isPlainObject(value)) {
        for (const item of Object.values(value as object)) deepFreeze(item);
        return Object.freeze(value);
    }
    return value;
}
