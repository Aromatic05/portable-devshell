import {
    Input,
    controlErrorCodes,
    createRemoteError,
    hasRemoteInstanceAccess,
    type JsonValue,
    type ToolDefinition,
} from "@portable-devshell/shared";
import type { ContextApi } from "../../context/Api.js";
import type { InstanceRegistry } from "../../instance/Api.js";
import type { ToolCallDefinitionRegistration, ToolCallRegistry } from "../../toolcall/Api.js";
import type { CodeExecutionPrincipal, CodePort, ObjectCoreRuntime } from "../Api.js";
import {
    CODE_EVAL_DEFAULT_TIMEOUT_MS,
    CODE_EVAL_MAX_TIMEOUT_MS,
    CODE_EVAL_MIN_TIMEOUT_MS,
    parseCodeEvalTimeoutMs,
} from "./ModuleCache.js";
import { isAbsoluteWorkerPath } from "./TargetRouting.js";

export const codeEvalToolName = "code_eval" as const;

const invalid = (message: string) =>
    createRemoteError({ code: controlErrorCodes.codeEvalInvalid, message, retryable: false });

export function codeEvalDefinition(
    options: { readonly openaiLarkGrammar?: string } = {},
): ToolDefinition {
    return {
        _meta: {
            devshell: {
                ...(options.openaiLarkGrammar === undefined
                    ? {}
                    : { code: { openaiLarkGrammar: options.openaiLarkGrammar } }),
                mcp: {
                    activity: "execution",
                    annotations: {
                        destructiveHint: false,
                        idempotentHint: false,
                        openWorldHint: true,
                        readOnlyHint: false,
                    },
                    inputHints: {
                        describe:
                            'Optional namespace (or "" for overview) to return compact TypeScript .d.ts signatures without running code.',
                        filter: "Optional substring filter applied when describe is provided.",
                        source: "JavaScript code executed in an isolated QuickJS-NG sandbox with global `devshell` (top-level `await` supported; last expression returns automatically).",
                        timeoutMs: "Optional execution timeout in milliseconds (default 120000).",
                    },
                    invoked: "Executed Code Mode script",
                    invoking: "Executing Code Mode script",
                    title: "Code Mode (QuickJS)",
                },
            },
        },
        description: [
            "Execute JS in DevShell Code Mode (QuickJS sandbox, top-level await, last expression returns) with global `devshell` bound to the current instance/workspace.",
            "Prefer for chaining >=2 steps, filtering large outputs, concurrent `Promise.all`, multi-instance orchestration (`devshell.instance`), or external MCP (`devshell.mcp(profile).<tool>(args)`).",
            'Shapes: `devshell.file.glob`->{entries,nextCursor?}; `devshell.file.read({files:[{path,view:"raw"}]})`->{files:[{path,content}]} (default view prefixes `N:`); `devshell.bash.run`->{stdout,stderr,exitCode}; `devshell.mcp(p).<tool>(args)`->{content,structuredContent?,isError?}.',
            'Pass `describe` ("" overview, "file", "mcp", "file.read") instead of `source` for `.d.ts` docs.',
        ].join(" "),
        group: "code",
        inputSchema: {
            additionalProperties: false,
            properties: {
                describe: {
                    description:
                        'Return compact TypeScript `.d.ts` declarations for `""` (overview) or a namespace such as `"file"` or `"mcp"`. Exclusive with `source`.',
                    type: ["string", "null"],
                },
                filter: {
                    description: "Optional substring filter used with `describe`.",
                    type: ["string", "null"],
                },
                source: {
                    description:
                        "JavaScript snippet to execute. Top-level `await` is supported and the last expression returns automatically.",
                    minLength: 1,
                    type: ["string", "null"],
                },
                timeoutMs: {
                    default: CODE_EVAL_DEFAULT_TIMEOUT_MS,
                    description: `Optional execution timeout in milliseconds (${CODE_EVAL_MIN_TIMEOUT_MS}..${CODE_EVAL_MAX_TIMEOUT_MS}, default ${CODE_EVAL_DEFAULT_TIMEOUT_MS}).`,
                    maximum: CODE_EVAL_MAX_TIMEOUT_MS,
                    minimum: CODE_EVAL_MIN_TIMEOUT_MS,
                    type: ["integer", "null"],
                },
            },
            type: "object",
        },
        name: codeEvalToolName,
        outputSchema: {
            additionalProperties: false,
            properties: {
                dts: { type: "string" },
                hasValue: { type: "boolean" },
                logs: {
                    items: {
                        additionalProperties: false,
                        properties: {
                            level: { type: "string" },
                            text: { type: "string" },
                            timestampMs: { type: "number" },
                        },
                        required: ["level", "text", "timestampMs"],
                        type: "object",
                    },
                    type: "array",
                },
                meta: {
                    additionalProperties: false,
                    properties: {
                        callId: { type: "string" },
                        durationMs: { type: "number" },
                        toolCalls: { type: "integer" },
                        truncatedLogs: { type: "boolean" },
                        truncatedValue: { type: "boolean" },
                    },
                    required: [
                        "callId",
                        "durationMs",
                        "toolCalls",
                        "truncatedLogs",
                        "truncatedValue",
                    ],
                    type: "object",
                },
                mode: { enum: ["describe", "eval"], type: "string" },
                namespaces: { items: { type: "string" }, type: "array" },
                value: {},
            },
            required: ["mode"],
            type: "object",
        },
        requiredCapabilities: [],
    };
}

export function installCodeTools(
    code: CodePort,
    instances: InstanceRegistry,
    changes: { onChange(listener: () => void): () => void },
    hooks: ToolCallRegistry,
    contexts?: Pick<ContextApi, "registry">,
    extensions?: { onChange(listener: () => void): () => void },
    objectCore?: ObjectCoreRuntime,
): () => void {
    const registrations = new Map<string, ToolCallDefinitionRegistration>();
    let currentGrammar: string | undefined;
    let currentDefinition = codeEvalDefinition({});
    let initialized = false;

    const sync = () => {
        const exposed = new Set(
            instances
                .list()
                .filter((i) => i.config.mcpEnabled)
                .map((i) => i.config.name),
        );
        for (const [instance, reg] of registrations) {
            if (!exposed.has(instance)) {
                reg.dispose();
                registrations.delete(instance);
            }
        }
        const nextGrammar = code.larkGrammar?.();
        const grammarChanged = !initialized || nextGrammar !== currentGrammar;
        if (grammarChanged) {
            currentGrammar = nextGrammar;
            currentDefinition = codeEvalDefinition(
                nextGrammar ? { openaiLarkGrammar: nextGrammar } : {},
            );
            initialized = true;
        }
        for (const instance of exposed) {
            const existing = registrations.get(instance);
            if (!existing)
                registrations.set(instance, hooks.register(instance, [currentDefinition]));
            else if (grammarChanged) existing.replace([currentDefinition]);
        }
    };

    sync();
    const cleanups = [
        changes.onChange(sync),
        hooks.onCatalogChange(sync),
        extensions?.onChange(sync),
        hooks.registerExecute(codeEvalToolName, async (callId, rawInput, value, signal) => {
            signal?.throwIfAborted();
            const isStateless = value.context.contextMode === "stateless";
            const parsed = readCodeEvalToolInput(rawInput, isStateless);
            const instanceName = value.context.instance;
            const descriptor = instances.get(instanceName);
            if (isStateless && objectCore !== undefined) {
                const entryObj = objectCore.registry.getInstanceByName(instanceName);
                if (entryObj) objectCore.registry.ensureStatelessContext(entryObj.id);
            }
            const controlCtxId =
                !isStateless &&
                value.context.ctxId !== undefined &&
                (value.context.source !== "cli" ||
                    value.context.autoRemote === true ||
                    value.context.ctxId.startsWith("ctx-"))
                    ? value.context.ctxId
                    : undefined;
            const contextAutoRemote =
                controlCtxId !== undefined && contexts !== undefined
                    ? await contexts.registry.validateForInstance(controlCtxId, instanceName).then(
                          (r) => r.autoRemote === true,
                          () => undefined,
                      )
                    : undefined;
            const autoRemote = isStateless
                ? descriptor !== undefined && hasRemoteInstanceAccess(descriptor.config.remoteAcl)
                : (contextAutoRemote ?? value.context.autoRemote === true);
            const effectiveWorkspace = parsed.workspace ?? value.context.workspace;
            if (
                isStateless &&
                parsed.source !== undefined &&
                (effectiveWorkspace === undefined || !isAbsoluteWorkerPath(effectiveWorkspace))
            ) {
                throw invalid(
                    'code_eval in stateless mode requires an absolute "workspace" path when evaluating source.',
                );
            }
            const principal = Object.freeze(
                Input.compact({
                    audience: "model" as const,
                    autoRemote: autoRemote ? true : undefined,
                    ctxId: controlCtxId,
                    instance: instanceName,
                    localOwner: false,
                    requestId: callId,
                    toolCtxId: value.context.ctxId,
                    workspace: effectiveWorkspace,
                }),
            ) as CodeExecutionPrincipal;

            if (parsed.describe !== undefined) {
                const described = code.describe(
                    Input.compact({
                        filter: parsed.filter,
                        instance: instanceName,
                        target: parsed.describe.length === 0 ? undefined : parsed.describe,
                    }),
                    principal,
                );
                return {
                    dts: described.dts,
                    mode: "describe",
                    namespaces: [...described.namespaces],
                } as JsonValue;
            }
            const result = await code.eval(
                {
                    source: parsed.source!,
                    ...(parsed.timeoutMs === undefined ? {} : { timeoutMs: parsed.timeoutMs }),
                },
                { principal, ...(signal ? { signal } : {}) },
            );
            return {
                hasValue: result.hasValue,
                logs: result.logs as unknown as JsonValue,
                meta: result.meta as unknown as JsonValue,
                mode: "eval",
                ...(result.hasValue ? { value: result.value ?? null } : {}),
            } as JsonValue;
        }),
    ];

    return () => {
        for (const fn of cleanups) fn?.();
        for (const reg of registrations.values()) reg.dispose();
        registrations.clear();
    };
}

function readCodeEvalToolInput(
    input: JsonValue,
    allowWorkspace: boolean,
): {
    describe?: string;
    filter?: string;
    source?: string;
    timeoutMs?: number;
    workspace?: string;
} {
    if (!Input.isRecord(input)) throw invalid("code_eval input must be an object.");
    const allowed = new Set([
        "describe",
        "filter",
        "source",
        "timeoutMs",
        ...(allowWorkspace ? ["workspace"] : []),
    ]);
    for (const key of Object.keys(input)) {
        if (!allowed.has(key)) throw invalid(`code_eval received unknown field "${key}".`);
    }
    const optStr = (field: string): string | undefined => {
        const v = input[field];
        if (v === undefined || v === null) return undefined;
        if (typeof v !== "string") throw invalid(`code_eval ${field} must be a string.`);
        return v;
    };
    const rawWorkspace = allowWorkspace ? optStr("workspace")?.trim() : undefined;
    if (rawWorkspace === "") throw invalid("code_eval workspace must be a non-empty string.");
    if (rawWorkspace !== undefined && !isAbsoluteWorkerPath(rawWorkspace)) {
        throw invalid("code_eval workspace must be an absolute path.");
    }
    const rawDescribe = optStr("describe");
    const rawFilter = optStr("filter");
    const filter = rawFilter && rawFilter.length > 0 ? rawFilter : undefined;
    const rawSource = optStr("source");
    const timeoutMs = parseCodeEvalTimeoutMs(input.timeoutMs, {
        allowNull: true,
        label: "code_eval",
    });
    const hasSource = rawSource !== undefined && rawSource.trim().length > 0;
    const hasDescribe = rawDescribe !== undefined && rawDescribe.trim().length > 0;
    if (hasSource) {
        if (hasDescribe) {
            throw invalid('code_eval requires exactly one of "source" or "describe".');
        }
        return Input.compact({ source: rawSource, timeoutMs, workspace: rawWorkspace });
    }
    if (rawDescribe !== undefined) {
        return Input.compact({ describe: rawDescribe.trim(), filter, workspace: rawWorkspace });
    }
    if (rawSource !== undefined) throw invalid("code_eval source must be a non-empty string.");
    throw invalid('code_eval requires either "source" or "describe".');
}
