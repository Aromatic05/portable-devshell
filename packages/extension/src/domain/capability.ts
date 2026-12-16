import { Type, type Static, type TSchema } from "typebox";
import { Errors, type XSchema } from "typebox/schema";

import { resolveCliInstance } from "../CliArgs.js";
import { defineExtensionPoint, type ExtensionJsonValue, type ExtensionPointDeclaration } from "../ExtensionCore.js";
import type {
    CliCommandDeclaration, CliCommandResult, CliModelCommandBinding, CliModelCommandInvocationContext,
    CliNativeCommandBinding, CliNativeCommandInvocationContext,
} from "./cli.js";
import type {
    CodeMethodDeclaration, CodeObjectAudience, CodeObjectBinding, CodeObjectDeclaration,
    CodeObjectInvocationContext, CodeObjectScopeLevel,
} from "./code.js";
import type {
    McpToolActivity, McpToolBinding, McpToolDeclaration, McpToolInvocationContext, McpToolResult,
} from "./mcp.js";

export { Type, type Static, type TSchema };

export const CAPABILITY_DESCRIPTOR_IR_VERSION = 1 as const;
export type CapabilityObjectScopeLevel = CodeObjectScopeLevel;
export type CapabilityMethodVisibility = "caller" | "context" | "owner";

const IDENTIFIER_PATTERN = /^[a-z][a-zA-Z0-9_-]*$/u;
const METHOD_NAME_PATTERN = /^[a-z][a-zA-Z0-9]*$/u;
const SHORT_FLAG_PATTERN = /^[a-zA-Z]$/u;
const DEFAULT_EMPTY_OBJECT_SCHEMA: ExtensionJsonValue = Object.freeze({ additionalProperties: false, type: "object" });
const DEFAULT_ANY_OUTPUT_SCHEMA: ExtensionJsonValue = Object.freeze({});
const MCP_ACTIVITIES = new Set(["execution", "mutation", "observation", "wait"]);
const VISIBILITIES = new Set(["caller", "context", "owner"]);

export type CapabilityMethodCliSpec = {
    aliases?: string[]; flagNames?: Record<string, string>; hidden?: boolean;
    optionalInstance?: boolean; positionals?: string[]; shortFlags?: Record<string, string>; usage?: string;
};

export type CapabilityMethodMcpSpec = {
    activity?: McpToolActivity; description?: string; destructiveHint?: boolean; enabled?: boolean;
    idempotentHint?: boolean; openWorldHint?: boolean; readOnlyHint?: boolean; title?: string; toolName?: string;
};

type CapabilityMethodCommon = {
    cli?: CapabilityMethodCliSpec; description?: string; example?: string; maintenanceWhenDisabled?: boolean;
    mcp?: CapabilityMethodMcpSpec; name: string; requiresWorkspace?: boolean; summary: string;
};

export interface CapabilityMethodSpec extends Readonly<CapabilityMethodCommon> {
    readonly audiences?: readonly CodeObjectAudience[];
    readonly input?: TSchema | ExtensionJsonValue;
    readonly mutating?: boolean;
    readonly output?: TSchema | ExtensionJsonValue;
    readonly visibility?: CapabilityMethodVisibility;
}

export type CapabilityObjectCliSpec = { summary?: string; title?: string; usage?: string };

interface CapabilityObjectCommon {
    readonly callable?: boolean; readonly callableExample?: string; readonly callableInterface?: string;
    readonly callableSignature?: string; readonly cli?: CapabilityObjectCliSpec; readonly description?: string;
    readonly id: string; readonly requiresWorkspace?: boolean;
    readonly scopeLevel: CapabilityObjectScopeLevel; readonly summary: string;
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

export interface CanonicalCapabilityObjectDescriptor extends ExtensionPointDeclaration, CapabilityObjectCommon {
    readonly handleMethods?: CanonicalCapabilityMethodDescriptor[];
    readonly irVersion: typeof CAPABILITY_DESCRIPTOR_IR_VERSION;
    readonly methods: CanonicalCapabilityMethodDescriptor[];
}

export interface CanonicalObjectMethodDefinitionSpec {
    readonly maintenanceWhenDisabled?: boolean; readonly mutating?: boolean;
    readonly name: string; readonly requiresWorkspace?: boolean; readonly visibility: CapabilityMethodVisibility;
}

export interface CanonicalObjectDefinitionSpec {
    readonly id: string; readonly kind: "capability" | "control";
    readonly methods: readonly CanonicalObjectMethodDefinitionSpec[]; readonly scope: CapabilityObjectScopeLevel;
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
    parseCliArgs(methodName: string, argv: readonly string[]): Record<string, ExtensionJsonValue>;
    projectCli(binding: CodeObjectBinding, audience: "native", options?: CapabilityCliProjectionOptions): CliNativeCommandBinding;
    projectCli(binding: CodeObjectBinding, audience: "model", options?: CapabilityCliProjectionOptions): CliModelCommandBinding;
    projectMcp(binding: CodeObjectBinding): ReadonlyMap<string, McpToolBinding>;
    renderHelp(audience: CodeObjectAudience, methodName?: string): string;
    toCliCommandDeclaration(audience: CodeObjectAudience): CliCommandDeclaration;
    toCodeObjectDeclaration(): CodeObjectDeclaration;
    toJson(): ExtensionJsonValue;
    toMcpToolDeclarations(): readonly McpToolDeclaration[];
    toObjectDefinitionSpec(): CanonicalObjectDefinitionSpec;
    validateInput(methodName: string, input: ExtensionJsonValue): Record<string, ExtensionJsonValue>;
}

/** Unified declarative capability object contributed by one Extension generation. */
export const objects = defineExtensionPoint<CanonicalCapabilityObjectDescriptor, CodeObjectBinding>("capability.objects");

export function defineCapabilityObject(spec: CapabilityObjectSpec): DefinedCapabilityObject {
    return createDefinedCapabilityObject(compileCapabilityObjectDescriptor(spec));
}

export function createDefinedCapabilityObject(descriptor: CanonicalCapabilityObjectDescriptor): DefinedCapabilityObject {
    const validated = validateCanonicalCapabilityObjectDescriptor(descriptor);
    const methodsByName = new Map(validated.methods.map((m) => [m.name, m]));
    const resolveMethod = (name: string): CanonicalCapabilityMethodDescriptor => {
        const m = methodsByName.get(name);
        assert(m !== undefined, `Unknown method "${name}" on capability object "${validated.id}".`);
        return m;
    };

    const defined: DefinedCapabilityObject = {
        bind: (handlers, handles) => {
            const bound = new Map<string, CapabilityMethodHandler>();
            for (const m of validated.methods) {
                assert(Object.hasOwn(handlers, m.name) && typeof handlers[m.name] === "function", `Capability "${validated.id}" binding is missing handler for "${m.name}".`);
                bound.set(m.name, handlers[m.name]!);
            }
            const binding: CodeObjectBinding = {
                invoke: async (methodName, input, context) => {
                    const m = resolveMethod(methodName);
                    return await bound.get(m.name)!(validateCapabilityMethodInput(`${validated.id}.${m.name}`, m.inputSchema, input), context);
                },
                ...(handles?.openHandle !== undefined ? { openHandle: handles.openHandle } : {}),
                ...(handles?.invokeHandle !== undefined ? { invokeHandle: handles.invokeHandle } : {}),
                ...(handles?.closeHandle !== undefined ? { closeHandle: handles.closeHandle } : {}),
            };
            return Object.freeze(binding);
        },
        descriptor: validated,
        parseCliArgs: (methodName, argv) => parseCapabilityCliArgs(argv, resolveMethod(methodName), `${validated.id} ${methodName}`),
        projectCli: ((binding: CodeObjectBinding, audience: CodeObjectAudience, options?: CapabilityCliProjectionOptions) =>
            projectCapabilityObjectToCli(validated, binding, audience as "native", options)) as DefinedCapabilityObject["projectCli"],
        projectMcp: (binding) => projectCapabilityObjectToMcp(validated, binding),
        renderHelp: (audience, methodName) => renderCapabilityCliHelp(validated, audience, methodName),
        toCliCommandDeclaration: (audience) => compileCapabilityToCliDeclaration(validated, audience),
        toCodeObjectDeclaration: () => compileCapabilityToCodeObject(validated),
        toJson: () => canonicalizeJson(validated as unknown as ExtensionJsonValue),
        toMcpToolDeclarations: () => compileCapabilityToMcpTools(validated),
        toObjectDefinitionSpec: () => compileCapabilityToObjectDefinition(validated),
        validateInput: (methodName, input) => validateCapabilityMethodInput(`${validated.id}.${methodName}`, resolveMethod(methodName).inputSchema, input),
    };
    return Object.freeze(defined);
}

export function compileCapabilityObjectDescriptor(spec: CapabilityObjectSpec): CanonicalCapabilityObjectDescriptor {
    return normalizeDescriptor(spec, false);
}

export function validateCanonicalCapabilityObjectDescriptor(raw: unknown): CanonicalCapabilityObjectDescriptor {
    return normalizeDescriptor(raw, true);
}

function normalizeDescriptor(raw: unknown, fromCanonical: boolean): CanonicalCapabilityObjectDescriptor {
    const obj = requirePlainObject(raw, "Canonical capability descriptor must be a plain JSON object.");
    assert(!fromCanonical || obj.irVersion === CAPABILITY_DESCRIPTOR_IR_VERSION, `Unsupported capability descriptor irVersion "${String(obj.irVersion)}".`);
    assert(typeof obj.id === "string" && IDENTIFIER_PATTERN.test(obj.id), `Capability descriptor id "${String(obj.id)}" is invalid.`);
    assert(typeof obj.summary === "string" && obj.summary.trim().length > 0, `Capability descriptor "${obj.id}" requires a non-empty summary.`);
    assert(obj.scopeLevel === "control" || obj.scopeLevel === "instance", `Capability descriptor "${obj.id}" has invalid scopeLevel "${String(obj.scopeLevel)}".`);
    assert(Array.isArray(obj.methods), `Capability descriptor "${obj.id}" requires a methods array.`);
    assert(obj.handleMethods === undefined || Array.isArray(obj.handleMethods), `Capability descriptor "${obj.id}" handleMethods must be an array.`);

    const defaultReqWs = optBool(obj.requiresWorkspace);
    const compiled = pickDefined<CanonicalCapabilityObjectDescriptor>({
        callable: optTrue(obj.callable), callableExample: optStr(obj.callableExample),
        callableInterface: optStr(obj.callableInterface), callableSignature: optStr(obj.callableSignature),
        cli: obj.cli === undefined ? undefined : normalizeObjectCli(obj.id, obj.cli),
        description: optStr(obj.description),
        handleMethods: obj.handleMethods === undefined ? undefined : normalizeMethodList(`${obj.id}#handle`, obj.handleMethods, fromCanonical, defaultReqWs),
        id: obj.id, irVersion: CAPABILITY_DESCRIPTOR_IR_VERSION,
        methods: normalizeMethodList(obj.id, obj.methods, fromCanonical, defaultReqWs),
        requiresWorkspace: defaultReqWs, scopeLevel: obj.scopeLevel, summary: obj.summary.trim(),
    });
    return deepFreeze(canonicalizeJson(compiled as unknown as ExtensionJsonValue)) as unknown as CanonicalCapabilityObjectDescriptor;
}

export function compileCapabilityToObjectDefinition(descriptor: CanonicalCapabilityObjectDescriptor): CanonicalObjectDefinitionSpec {
    return Object.freeze({
        id: descriptor.id,
        kind: descriptor.scopeLevel === "control" ? "control" : "capability",
        methods: Object.freeze(
            descriptor.methods.map((m) =>
                Object.freeze(pickDefined<CanonicalObjectMethodDefinitionSpec>({
                    maintenanceWhenDisabled: optTrue(m.maintenanceWhenDisabled), mutating: optTrue(m.mutating),
                    name: m.name, requiresWorkspace: optTrue(m.requiresWorkspace), visibility: m.visibility,
                })),
            ),
        ),
        scope: descriptor.scopeLevel,
    });
}

export function compileCapabilityToCodeObject(descriptor: CanonicalCapabilityObjectDescriptor): CodeObjectDeclaration {
    const mapMethod = (m: CanonicalCapabilityMethodDescriptor): CodeMethodDeclaration =>
        pickDefined<CodeMethodDeclaration>({
            audiences: [...m.audiences], example: m.example, inputSchema: m.inputSchema,
            maintenanceWhenDisabled: optTrue(m.maintenanceWhenDisabled), mutating: optTrue(m.mutating),
            name: m.name, outputSchema: m.outputSchema, requiresWorkspace: m.requiresWorkspace,
            summary: m.summary, visibility: m.visibility,
        });
    return pickDefined<CodeObjectDeclaration>({
        ...pickCallableFields(descriptor), callable: optTrue(descriptor.callable),
        handleMethods: descriptor.handleMethods?.map(mapMethod), id: descriptor.id,
        methods: descriptor.methods.map(mapMethod), scopeLevel: descriptor.scopeLevel, summary: descriptor.summary,
    });
}

export function compileCapabilityToCliDeclaration(
    descriptor: CanonicalCapabilityObjectDescriptor,
    audience: CodeObjectAudience,
): CliCommandDeclaration {
    return pickDefined<CliCommandDeclaration>({
        id: descriptor.id,
        instanceScoped: descriptor.scopeLevel === "instance" ? true : undefined,
        summary: descriptor.cli?.summary ?? descriptor.summary,
        title: descriptor.cli?.title ?? descriptor.id.charAt(0).toUpperCase() + descriptor.id.slice(1),
        usage: descriptor.cli?.usage ?? renderCapabilityCliHelp(descriptor, audience),
    });
}

export function compileCapabilityToMcpTools(descriptor: CanonicalCapabilityObjectDescriptor): readonly McpToolDeclaration[] {
    return Object.freeze(
        descriptor.methods.filter(isMcpMethod).map((m) => {
            const mcp = m.mcp!;
            return pickDefined<McpToolDeclaration>({
                activity: mcp.activity ?? (m.mutating ? "mutation" : "observation"),
                description: mcp.description ?? m.summary, destructiveHint: mcp.destructiveHint,
                id: mcpToolName(descriptor.id, m), idempotentHint: mcp.idempotentHint, inputSchema: m.inputSchema,
                openWorldHint: mcp.openWorldHint, outputSchema: m.outputSchema ?? DEFAULT_ANY_OUTPUT_SCHEMA,
                readOnlyHint: mcp.readOnlyHint ?? !m.mutating, title: mcp.title,
            });
        }),
    );
}

export function capabilityDescriptorFromCodeObject(declaration: CodeObjectDeclaration): CanonicalCapabilityObjectDescriptor {
    const mapMethod = (m: CodeMethodDeclaration): CapabilityMethodSpec =>
        pickDefined<CapabilityMethodSpec>({
            audiences: m.audiences, example: "example" in m ? m.example : undefined, input: m.inputSchema,
            maintenanceWhenDisabled: optTrue(m.maintenanceWhenDisabled), mutating: optTrue(m.mutating),
            name: m.name, output: "outputSchema" in m ? m.outputSchema : undefined,
            requiresWorkspace: optBool(m.requiresWorkspace), summary: m.summary, visibility: m.visibility,
        });
    return compileCapabilityObjectDescriptor(
        pickDefined<CapabilityObjectSpec>({
            ...pickCallableFields(declaration), handleMethods: declaration.handleMethods?.map(mapMethod),
            id: declaration.id, methods: declaration.methods.map(mapMethod),
            scopeLevel: declaration.scopeLevel, summary: declaration.summary,
        }),
    );
}

export function renderCapabilityCliHelp(
    descriptor: CanonicalCapabilityObjectDescriptor,
    audience: CodeObjectAudience,
    methodName?: string,
): string {
    const visible = visibleCliMethods(descriptor, audience);
    if (methodName !== undefined) {
        const method = findCliMethod(visible, methodName);
        assert(method !== undefined, `Unknown ${descriptor.id} subcommand: ${methodName}`);
        return renderMethodHelp(descriptor, method);
    }
    const prefix = descriptor.scopeLevel === "instance" && audience === "native" ? "[@<instance>] " : "";
    return [
        `Usage: devshell ${prefix}${descriptor.id} <command> [options]`, "", descriptor.summary, "", "Commands:",
        ...visible.map((m) => `  ${m.name.padEnd(20)} ${m.summary}${m.cli?.aliases?.length ? ` (aliases: ${m.cli.aliases.join(", ")})` : ""}`),
        "", `Run "devshell ${descriptor.id} <command> --help" for command options.`,
    ].join("\n");
}

export function parseCapabilityCliArgs(
    argv: readonly string[],
    method: CanonicalCapabilityMethodDescriptor,
    label: string,
): Record<string, ExtensionJsonValue> {
    return validateCapabilityMethodInput(label, method.inputSchema, parseRawCapabilityCliArgs(argv, method, label));
}

function parseRawCapabilityCliArgs(
    argv: readonly string[],
    method: CanonicalCapabilityMethodDescriptor,
    label: string,
): Record<string, ExtensionJsonValue> {
    if (argv.length === 1 && argv[0]!.startsWith("{")) {
        let parsed: unknown;
        try { parsed = JSON.parse(argv[0]!) as unknown; } catch { throw new TypeError(`${label} JSON argument is invalid.`); }
        return requirePlainObject(parsed, `${label} JSON argument must be an object.`) as Record<string, ExtensionJsonValue>;
    }

    const properties = readSchemaProperties(method.inputSchema);
    const positionals = method.cli?.positionals ?? [];
    const shortToField = new Map(Object.entries(method.cli?.shortFlags ?? {}));
    const flagToField = new Map<string, string>();
    for (const field of Object.keys(properties)) {
        flagToField.set(field, field);
        flagToField.set(toKebabCase(field), field);
        if (method.cli?.flagNames?.[field] !== undefined) flagToField.set(method.cli.flagNames[field]!, field);
    }

    const out: Record<string, ExtensionJsonValue> = {};
    const positionalValues: string[] = [];
    let afterTerminator = false;

    for (let i = 0; i < argv.length; i += 1) {
        const token = argv[i]!;
        if (!afterTerminator && token === "--") { afterTerminator = true; continue; }
        if (afterTerminator || !token.startsWith("-") || token === "-") { positionalValues.push(token); continue; }
        const isLong = token.startsWith("--");
        const rawSpec = token.slice(isLong ? 2 : 1);
        const eq = rawSpec.indexOf("=");
        const flagKey = eq === -1 ? rawSpec : rawSpec.slice(0, eq);

        if (isLong && eq === -1 && flagKey.startsWith("no-")) {
            const negated = flagToField.get(flagKey.slice(3));
            if (negated !== undefined && readExpectedType(properties[negated]) === "boolean") { out[negated] = false; continue; }
        }

        const field = isLong ? flagToField.get(flagKey) : shortToField.get(flagKey);
        assert(isLong || field !== undefined, `${label} unknown option "-${flagKey}".`);
        const targetKey = field ?? flagKey;
        const propSchema = field === undefined ? undefined : properties[field];
        const expectedType = readExpectedType(propSchema);

        let rawValue: string;
        if (eq !== -1) {
            rawValue = rawSpec.slice(eq + 1);
        } else if (expectedType === "boolean") {
            const next = argv[i + 1];
            if (next === "true" || next === "false") { rawValue = argv[++i]!; } else { out[targetKey] = true; continue; }
        } else {
            assert(i + 1 < argv.length && argv[i + 1] !== "--", `${label} flag ${isLong ? `--${flagKey}` : `-${flagKey}`} requires a value.`);
            rawValue = argv[++i]!;
        }
        assignParsedCliField(out, targetKey, rawValue, propSchema);
    }

    assert(positionalValues.length <= positionals.length, `${label} unexpected argument "${positionalValues[positionals.length] ?? ""}"; pass --<field> <value> or a JSON object.`);
    for (let i = 0; i < positionalValues.length; i += 1) {
        const field = positionals[i]!;
        assert(out[field] === undefined, `${label} received "${field}" both positionally and as a flag.`);
        assignParsedCliField(out, field, positionalValues[i]!, properties[field]);
    }
    return out;
}

export function validateCapabilityMethodInput(
    label: string,
    schema: ExtensionJsonValue,
    input: ExtensionJsonValue,
): Record<string, ExtensionJsonValue> {
    const obj = requirePlainObject(input, `${label} arguments must be a JSON object.`);
    const [valid, errors] = Errors(schema as XSchema, obj);
    if (!valid) {
        const first = errors[0];
        throw new TypeError(`Invalid arguments for ${label}${first?.instancePath ? ` at ${first.instancePath}` : ""}: ${first?.message ?? "schema validation failed"}.`);
    }
    return obj as Record<string, ExtensionJsonValue>;
}

export function projectCapabilityObjectToCli(descriptor: CanonicalCapabilityObjectDescriptor, binding: CodeObjectBinding, audience: "native", options?: CapabilityCliProjectionOptions): CliNativeCommandBinding;
export function projectCapabilityObjectToCli(descriptor: CanonicalCapabilityObjectDescriptor, binding: CodeObjectBinding, audience: "model", options?: CapabilityCliProjectionOptions): CliModelCommandBinding;
export function projectCapabilityObjectToCli(
    descriptor: CanonicalCapabilityObjectDescriptor,
    binding: CodeObjectBinding,
    audience: CodeObjectAudience,
    options?: CapabilityCliProjectionOptions,
): CliNativeCommandBinding | CliModelCommandBinding {
    const visible = visibleCliMethods(descriptor, audience);
    const usage = renderCapabilityCliHelp(descriptor, audience);

    return async (
        argv: readonly string[],
        invocation: CliNativeCommandInvocationContext | CliModelCommandInvocationContext,
    ): Promise<CliCommandResult> => {
        invocation.signal.throwIfAborted();
        let effectiveArgv = argv;
        let nativeInstance: string | undefined;

        if (audience === "native" && descriptor.scopeLevel === "instance") {
            ({ instance: nativeInstance, rest: effectiveArgv } = extractNativeInstanceFlag(effectiveArgv));
        }
        const hasExplicitInstanceFlag = nativeInstance !== undefined;
        if (effectiveArgv.length === 0 || effectiveArgv[0] === "--help" || effectiveArgv[0] === "-h") return { kind: "text", text: usage };
        if (effectiveArgv[0] === "help") return { kind: "text", text: renderCapabilityCliHelp(descriptor, audience, effectiveArgv[1]) };

        const subcommand = effectiveArgv[0]!;
        const method = findCliMethod(visible, subcommand);
        assert(method !== undefined, `Unknown ${descriptor.id} subcommand: ${subcommand}\n\n${usage}`);
        const subArgv = effectiveArgv.slice(1);
        if (hasHelpBeforeTerminator(subArgv)) return { kind: "text", text: renderMethodHelp(descriptor, method) };

        if (audience === "native" && descriptor.scopeLevel === "instance" && nativeInstance === undefined) {
            const c = invocation as CliNativeCommandInvocationContext;
            try {
                nativeInstance = resolveCliInstance(pickDefined<Parameters<typeof resolveCliInstance>[0]>({
                    availableInstances: c.availableInstances, command: descriptor.id,
                    defaultInstance: c.defaultInstance, invalidDefaultInstance: c.invalidDefaultInstance,
                }));
            } catch (error) {
                if (method.cli?.optionalInstance !== true) throw error;
            }
        }

        const label = `${descriptor.id} ${method.name}`;
        const rawInput = parseRawCapabilityCliArgs(subArgv, method, label);
        if (audience === "native" && hasExplicitInstanceFlag && nativeInstance !== undefined) {
            const props = readSchemaProperties(method.inputSchema);
            if (Object.hasOwn(props, "instance")) {
                if (rawInput.instance !== undefined && rawInput.instance !== nativeInstance) {
                    throw new TypeError("Duplicate --instance option.");
                }
                rawInput.instance = nativeInstance;
            }
        }
        const input = validateCapabilityMethodInput(label, method.inputSchema, rawInput);
        const context = buildCliInvocationContext(audience, invocation, nativeInstance);

        if (method.visibility === "owner" && !context.localOwner) {
            throw new Error(`Method "${descriptor.id}.${method.name}" requires Owner authority.`);
        }
        assert(
            !requiresWorkspace(descriptor, method) || context.workspace !== undefined || typeof input.workspace === "string" || (audience === "native" && context.workingDirectory !== undefined),
            `Method "${descriptor.id}.${method.name}" requires an active workspace.`,
        );

        const result = await binding.invoke(method.name, input, context);
        return options?.formatResult !== undefined
            ? options.formatResult(method.name, result, input)
            : { kind: "json", value: (result === undefined ? null : result) as ExtensionJsonValue };
    };
}

export function projectCapabilityObjectToMcp(
    descriptor: CanonicalCapabilityObjectDescriptor,
    binding: CodeObjectBinding,
): ReadonlyMap<string, McpToolBinding> {
    const bindings = new Map<string, McpToolBinding>();
    for (const method of descriptor.methods.filter(isMcpMethod)) {
        bindings.set(mcpToolName(descriptor.id, method), async (rawInput, ctx: McpToolInvocationContext): Promise<McpToolResult> => {
            ctx.signal.throwIfAborted();
            const validated = validateCapabilityMethodInput(`${descriptor.id}.${method.name}`, method.inputSchema, rawInput);
            assert(
                !requiresWorkspace(descriptor, method) || ctx.workspace !== undefined || typeof validated.workspace === "string",
                `Method "${descriptor.id}.${method.name}" requires an active workspace.`,
            );
            const result = await binding.invoke(
                method.name,
                validated,
                Object.freeze(pickDefined<CodeObjectInvocationContext>({
                    audience: "model", ctxId: ctx.ctxId, entryInstance: ctx.entryInstance ?? ctx.instance,
                    instance: ctx.instance, localOwner: false, parentCallId: ctx.callId,
                    requestId: ctx.requestId ?? ctx.callId, signal: ctx.signal, workspace: ctx.workspace,
                })),
            );
            const structuredContent = (result === undefined ? {} : result) as ExtensionJsonValue;
            return { content: [{ text: JSON.stringify(structuredContent, null, 2), type: "text" }], structuredContent };
        });
    }
    return bindings;
}

function buildCliInvocationContext(
    audience: CodeObjectAudience,
    invocation: CliNativeCommandInvocationContext | CliModelCommandInvocationContext,
    nativeInstance: string | undefined,
): CodeObjectInvocationContext {
    if (audience === "native") {
        const c = invocation as CliNativeCommandInvocationContext;
        return Object.freeze(pickDefined<CodeObjectInvocationContext>({
            audience: "native", instance: nativeInstance, io: c.io, localOwner: c.localOwner, parentCallId: c.requestId,
            requestId: c.requestId, secretStore: c.secretStore, signal: c.signal, workingDirectory: c.workingDirectory,
        }));
    }
    const c = invocation as CliModelCommandInvocationContext;
    return Object.freeze(pickDefined<CodeObjectInvocationContext>({
        allowedExtensions: c.allowedExtensions, audience: "model", ctxId: c.ctxId, entryInstance: c.entryInstance,
        instance: c.instance, io: c.io, localOwner: false, parentCallId: c.requestId, remoteAccess: c.remoteAccess,
        requestId: c.requestId, resolveInstanceTarget: c.context.resolveInstanceTarget,
        secretStore: c.secretStore, signal: c.signal, workspace: c.workspace,
    }));
}

function normalizeMethodList(
    ownerId: string,
    specs: readonly unknown[],
    fromCanonical: boolean,
    defaultReqWs?: boolean,
): CanonicalCapabilityMethodDescriptor[] {
    const compiled = specs.map((m, i) => normalizeMethod(ownerId, m, fromCanonical, defaultReqWs, i));
    assertUniqueMethodNames(ownerId, compiled);
    return compiled;
}

function normalizeMethod(
    ownerId: string,
    raw: unknown,
    fromCanonical: boolean,
    defaultReqWs?: boolean,
    index = 0,
): CanonicalCapabilityMethodDescriptor {
    const obj = requirePlainObject(raw, `Capability "${ownerId}" method[${index}] must be a JSON object.`);
    assert(typeof obj.name === "string" && METHOD_NAME_PATTERN.test(obj.name), `Capability "${ownerId}" method[${index}] has invalid name "${String(obj.name)}".`);
    const label = `${ownerId}.${obj.name}`;
    assert(typeof obj.summary === "string" && obj.summary.trim().length > 0, `Capability "${label}" requires a non-empty summary.`);
    const visibility = (obj.visibility ?? "caller") as CapabilityMethodVisibility;
    assert(typeof visibility === "string" && VISIBILITIES.has(visibility), `Capability "${label}" has invalid visibility "${String(visibility)}".`);
    assert(!fromCanonical || Array.isArray(obj.audiences), `Capability "${label}" requires an audiences array.`);

    const audiences: CodeObjectAudience[] = obj.audiences !== undefined
        ? normalizeAudiences(label, obj.audiences as readonly CodeObjectAudience[])
        : visibility === "owner" ? ["native"] : ["model", "native"];
    const rawInput = fromCanonical ? obj.inputSchema : obj.input;
    const rawOutput = fromCanonical ? obj.outputSchema : obj.output;
    const inputSchema = normalizeSchema(rawInput ?? DEFAULT_EMPTY_OBJECT_SCHEMA, `${label} ${fromCanonical ? "inputSchema" : "input"}`);
    const outputSchema = rawOutput === undefined ? undefined : normalizeSchema(rawOutput, `${label} ${fromCanonical ? "outputSchema" : "output"}`);
    const cli = obj.cli === undefined ? undefined : normalizeMethodCli(label, obj.cli, inputSchema);
    const mcp = obj.mcp === undefined ? undefined : normalizeMethodMcp(label, obj.mcp);
    if (visibility === "owner") {
        assert(!audiences.includes("model"), `Owner-only method "${label}" cannot include the "model" audience.`);
        assert(mcp?.enabled !== true, `Owner-only method "${label}" cannot enable MCP projection.`);
    }
    return pickDefined<CanonicalCapabilityMethodDescriptor>({
        audiences, cli, description: optStr(obj.description), example: optStr(obj.example), inputSchema,
        maintenanceWhenDisabled: optTrue(obj.maintenanceWhenDisabled), mcp, mutating: obj.mutating === true,
        name: obj.name, outputSchema, requiresWorkspace: optBool(obj.requiresWorkspace) ?? defaultReqWs,
        summary: obj.summary.trim(), visibility,
    });
}

function assertUniqueMethodNames(ownerId: string, methods: readonly CanonicalCapabilityMethodDescriptor[]): void {
    const seen = new Set<string>();
    const seenAliases = new Set<string>();
    const seenMcpTools = new Set<string>();
    for (const m of methods) {
        assert(!seen.has(m.name), `Capability "${ownerId}" declares duplicate method "${m.name}".`);
        seen.add(m.name);
        for (const alias of m.cli?.aliases ?? []) {
            assert(!seen.has(alias) && !seenAliases.has(alias), `Capability "${ownerId}" declares colliding CLI alias "${alias}".`);
            seenAliases.add(alias);
        }
        if (isMcpMethod(m)) {
            const toolName = mcpToolName(ownerId, m);
            assert(!seenMcpTools.has(toolName), `Capability "${ownerId}" declares colliding MCP tool name "${toolName}".`);
            seenMcpTools.add(toolName);
        }
    }
    for (const alias of seenAliases) assert(!seen.has(alias), `Capability "${ownerId}" CLI alias "${alias}" collides with a method name.`);
}

function normalizeAudiences(label: string, audiences: readonly CodeObjectAudience[]): CodeObjectAudience[] {
    assert(Array.isArray(audiences) && audiences.length > 0, `${label} must declare at least one audience.`);
    const unique = new Set<CodeObjectAudience>();
    for (const a of audiences) {
        assert(a === "native" || a === "model", `${label} has invalid audience "${String(a)}".`);
        unique.add(a);
    }
    return [...unique].sort();
}

function normalizeSchema(value: unknown, label: string): ExtensionJsonValue {
    if (typeof value === "boolean") return value;
    requirePlainObject(value, `${label} must be a JSON Schema object or boolean.`);
    return canonicalizeJson(JSON.parse(JSON.stringify(value)) as ExtensionJsonValue);
}

function normalizeObjectCli(id: string, raw: unknown): CapabilityObjectCliSpec {
    const obj = requirePlainObject(raw, `Capability "${id}" cli metadata must be an object.`);
    return pickDefined<CapabilityObjectCliSpec>({ summary: optStr(obj.summary), title: optStr(obj.title), usage: optStr(obj.usage) });
}

function normalizeMethodCli(label: string, rawCli: unknown, inputSchema: ExtensionJsonValue): CapabilityMethodCliSpec {
    const cli = requirePlainObject(rawCli, `${label} cli metadata must be an object.`);
    const properties = readSchemaProperties(inputSchema);
    const hasProps = Object.keys(properties).length > 0;
    const positionals = cli.positionals === undefined ? undefined : assertStringArray(cli.positionals, `${label} cli.positionals`);
    for (const f of positionals ?? []) assert(!hasProps || Object.hasOwn(properties, f), `${label} cli.positionals references unknown input property "${f}".`);

    let shortFlags: Record<string, string> | undefined;
    if (cli.shortFlags !== undefined) {
        shortFlags = {};
        for (const [k, field] of Object.entries(requirePlainObject(cli.shortFlags, `${label} cli.shortFlags must be an object.`))) {
            assert(SHORT_FLAG_PATTERN.test(k), `${label} short flag "${k}" must be a single ASCII letter.`);
            assert(typeof field === "string" && (!hasProps || Object.hasOwn(properties, field)), `${label} short flag "-${k}" references unknown input property "${String(field)}".`);
            shortFlags[k] = field;
        }
    }
    const aliases = cli.aliases === undefined ? undefined : assertStringArray(cli.aliases, `${label} cli.aliases`);
    let flagNames: Record<string, string> | undefined;
    if (cli.flagNames !== undefined) {
        flagNames = {};
        for (const [field, flag] of Object.entries(requirePlainObject(cli.flagNames, `${label} cli.flagNames must be an object.`))) {
            assert(!hasProps || Object.hasOwn(properties, field), `${label} cli.flagNames references unknown input property "${field}".`);
            assert(typeof flag === "string" && flag.length > 0, `${label} cli.flagNames["${field}"] must be a non-empty string.`);
            flagNames[field] = flag;
        }
    }
    return pickDefined<CapabilityMethodCliSpec>({
        aliases: aliases?.length ? aliases : undefined, flagNames, hidden: optTrue(cli.hidden),
        optionalInstance: optTrue(cli.optionalInstance), positionals: positionals?.length ? positionals : undefined,
        shortFlags, usage: optStr(cli.usage),
    });
}

function normalizeMethodMcp(label: string, rawMcp: unknown): CapabilityMethodMcpSpec {
    const mcp = requirePlainObject(rawMcp, `${label} mcp metadata must be an object.`);
    const out: CapabilityMethodMcpSpec = {};
    if (mcp.activity !== undefined) {
        assert(typeof mcp.activity === "string" && MCP_ACTIVITIES.has(mcp.activity), `${label} mcp.activity has invalid value "${String(mcp.activity)}".`);
        out.activity = mcp.activity as McpToolActivity;
    }
    for (const key of ["description", "title", "toolName"] as const) {
        const value = mcp[key];
        if (value === undefined) continue;
        assert(typeof value === "string" && value.trim().length > 0, `${label} mcp.${key} must be a non-empty string.`);
        out[key] = value;
    }
    for (const key of ["destructiveHint", "enabled", "idempotentHint", "openWorldHint", "readOnlyHint"] as const) {
        const value = mcp[key];
        if (value === undefined) continue;
        assert(typeof value === "boolean", `${label} mcp.${key} must be a boolean.`);
        if (key !== "enabled" || value) out[key] = value;
    }
    return out;
}

function renderMethodHelp(descriptor: CanonicalCapabilityObjectDescriptor, method: CanonicalCapabilityMethodDescriptor): string {
    if (method.cli?.usage !== undefined) return method.cli.usage;
    const properties = readSchemaProperties(method.inputSchema);
    const required = new Set(readSchemaRequired(method.inputSchema));
    const shortByField = new Map(Object.entries(method.cli?.shortFlags ?? {}).map(([k, f]) => [f, k]));
    const posUsage = (method.cli?.positionals ?? []).map((f) => (required.has(f) ? `<${f}>` : `[${f}]`)).join(" ");
    const lines = [`Usage: devshell ${descriptor.id} ${method.name}${posUsage ? ` ${posUsage}` : ""} [options]`, "", method.description ?? method.summary];
    const flagLines = Object.entries(properties).map(([field, propSchema]) => {
        const flagName = method.cli?.flagNames?.[field] ?? toKebabCase(field);
        const shortKey = shortByField.get(field);
        const prefix = shortKey !== undefined ? `-${shortKey}, --${flagName}` : `--${flagName}`;
        const desc = isPlainObject(propSchema) && typeof propSchema.description === "string" ? propSchema.description : "";
        return `  ${prefix.padEnd(24)} <${readExpectedType(propSchema) ?? "value"}>${required.has(field) ? " (required)" : ""}${desc ? `  ${desc}` : ""}`;
    });
    if (flagLines.length > 0) lines.push("", "Options:", ...flagLines);
    if (method.example !== undefined) lines.push("", `Example: ${method.example}`);
    return lines.join("\n");
}

function extractNativeInstanceFlag(argv: readonly string[]): { readonly instance?: string; readonly rest: readonly string[] } {
    const rest: string[] = [];
    let instance: string | undefined;
    let afterTerminator = false;
    for (let i = 0; i < argv.length; i += 1) {
        const token = argv[i]!;
        if (!afterTerminator && token === "--") { afterTerminator = true; rest.push(token); continue; }
        if (!afterTerminator && (token === "--instance" || token === "-i")) {
            const value = argv[i + 1];
            assert(value !== undefined && value !== "--" && value.trim().length > 0, `Option ${token} requires a non-empty value.`);
            assert(instance === undefined, "Duplicate --instance option.");
            instance = value.trim();
            i += 1;
            continue;
        }
        const inlinePrefix = !afterTerminator && (token.startsWith("--instance=") ? "--instance=" : token.startsWith("-i=") ? "-i=" : undefined);
        if (inlinePrefix) {
            const value = token.slice(inlinePrefix.length).trim();
            assert(value.length > 0, `Option ${inlinePrefix.slice(0, -1)} requires a non-empty value.`);
            assert(instance === undefined, "Duplicate --instance option.");
            instance = value;
            continue;
        }
        rest.push(token);
    }
    return pickDefined({ instance, rest });
}

function assignParsedCliField(
    out: Record<string, ExtensionJsonValue>,
    field: string,
    rawValue: string,
    propSchema: ExtensionJsonValue | undefined,
): void {
    const expectedType = readExpectedType(propSchema);
    if (expectedType === "array") {
        const coerced = coerceCliValue(rawValue, expectedType);
        if (Array.isArray(coerced)) { out[field] = coerced; return; }
        const itemSchema = isPlainObject(propSchema) ? (propSchema.items as ExtensionJsonValue | undefined) : undefined;
        const item = coerceCliValue(rawValue, readExpectedType(itemSchema));
        out[field] = Array.isArray(out[field]) ? [...out[field], item] : [item];
        return;
    }
    out[field] = coerceCliValue(rawValue, expectedType);
}

function coerceCliValue(raw: string, expectedType: string | undefined): ExtensionJsonValue {
    if (expectedType === "boolean" && (raw === "true" || raw === "false")) return raw === "true";
    if ((expectedType === "number" || expectedType === "integer") && raw.trim().length > 0) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) return parsed;
    }
    if (expectedType === "array" || expectedType === "object") {
        try { return JSON.parse(raw) as ExtensionJsonValue; } catch { /* leave raw string for schema validation */ }
    }
    return raw;
}

const pickCallableFields = (
    src: Pick<CapabilityObjectCommon, "callable" | "callableExample" | "callableInterface" | "callableSignature" | "requiresWorkspace">,
) => ({
    callable: src.callable, callableExample: src.callableExample, callableInterface: src.callableInterface,
    callableSignature: src.callableSignature, requiresWorkspace: src.requiresWorkspace,
});
const visibleCliMethods = (d: CanonicalCapabilityObjectDescriptor, a: CodeObjectAudience) =>
    d.methods.filter((m) => m.audiences.includes(a) && m.cli?.hidden !== true);
const isMcpMethod = (m: CanonicalCapabilityMethodDescriptor) => m.mcp?.enabled === true && m.audiences.includes("model");
const mcpToolName = (id: string, m: CanonicalCapabilityMethodDescriptor) => m.mcp?.toolName ?? `${id}_${toSnakeCase(m.name)}`;
const requiresWorkspace = (d: CanonicalCapabilityObjectDescriptor, m: CanonicalCapabilityMethodDescriptor) =>
    (m.requiresWorkspace ?? d.requiresWorkspace) === true;
const findCliMethod = (methods: readonly CanonicalCapabilityMethodDescriptor[], token: string) =>
    methods.find((m) => m.name === token || m.cli?.aliases?.includes(token) === true);

function hasHelpBeforeTerminator(argv: readonly string[]): boolean {
    for (const token of argv) {
        if (token === "--") return false;
        if (token === "--help" || token === "-h") return true;
    }
    return false;
}

const readSchemaProperties = (s: ExtensionJsonValue): Record<string, ExtensionJsonValue> =>
    isPlainObject(s) && isPlainObject(s.properties) ? (s.properties as Record<string, ExtensionJsonValue>) : {};
const readSchemaRequired = (s: ExtensionJsonValue): readonly string[] =>
    isPlainObject(s) && Array.isArray(s.required) ? s.required.filter((e): e is string => typeof e === "string") : [];
const readExpectedType = (s: ExtensionJsonValue | undefined): string | undefined =>
    !isPlainObject(s) ? undefined : typeof s.type === "string" ? s.type : Array.isArray(s.type) ? s.type.find((e): e is string => typeof e === "string" && e !== "null") : undefined;

const optStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const optBool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const optTrue = (v: unknown): true | undefined => (v === true ? true : undefined);
const toKebabCase = (v: string): string => v.replaceAll(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase();
const toSnakeCase = (v: string): string => v.replaceAll(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase();
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new TypeError(message);
}

function requirePlainObject(value: unknown, message: string): Record<string, unknown> {
    assert(isPlainObject(value), message);
    return value;
}

function assertStringArray(value: unknown, label: string): string[] {
    assert(Array.isArray(value) && value.every((e) => typeof e === "string" && e.length > 0), `${label} must be an array of non-empty strings.`);
    return [...(value as string[])];
}

function pickDefined<T>(source: Record<string, unknown>): T {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(source)) if (v !== undefined) out[k] = v;
    return out as T;
}

function canonicalizeJson(value: ExtensionJsonValue): ExtensionJsonValue {
    if (Array.isArray(value)) return value.map(canonicalizeJson);
    if (!isPlainObject(value)) return value;
    const sorted: Record<string, ExtensionJsonValue> = {};
    for (const k of Object.keys(value).sort()) if (value[k] !== undefined) sorted[k] = canonicalizeJson(value[k] as ExtensionJsonValue);
    return sorted;
}

function deepFreeze<T>(value: T): T {
    if (Array.isArray(value) || isPlainObject(value)) {
        for (const item of Object.values(value as object)) deepFreeze(item);
        return Object.freeze(value);
    }
    return value;
}
