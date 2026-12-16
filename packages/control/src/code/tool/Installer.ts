import {
    controlErrorCodes,
    createRemoteError,
    hasRemoteInstanceAccess,
    type JsonValue,
} from "@portable-devshell/shared";

import type { ContextApi } from "../../context/Api.js";
import type { InstanceRegistry } from "../../instance/Api.js";
import type { ObjectCoreRuntime } from "../../object/Api.js";
import type {
    ToolCallDefinitionRegistration,
    ToolCallRegistry,
} from "../../toolcall/Api.js";
import type { CodeExecutionPrincipal, CodePort } from "../Api.js";
import { isAbsoluteWorkerPath } from "../TargetResolver.js";
import { parseCodeEvalTimeoutMs } from "../Timeout.js";
import { codeEvalDefinition, codeEvalToolName } from "./Definition.js";

export function installCodeTools(
    code: CodePort,
    instances: InstanceRegistry,
    changes: { onChange(listener: () => void): () => void },
    hooks: ToolCallRegistry,
    contexts?: Pick<ContextApi, "registry">,
    extensions?: { onChange(listener: () => void): () => void },
    objectCore?: ObjectCoreRuntime,
): () => void {
    const registrations = new Map<
        string,
        { grammar?: string; registration: ToolCallDefinitionRegistration }
    >();

    const sync = () => {
        const exposed = new Map(
            instances
                .list()
                .filter((instance) => instance.config.mcpEnabled)
                .map((instance) => [instance.config.name, instance]),
        );
        for (const [instance, entry] of registrations) {
            if (exposed.has(instance)) continue;
            entry.registration.dispose();
            registrations.delete(instance);
        }
        for (const [instance] of exposed) {
            const grammar = code.larkGrammar?.(
                Object.freeze({
                    audience: "model",
                    instance,
                    localOwner: false,
                    requestId: "code-tool-sync",
                }),
                instance,
            );
            const existing = registrations.get(instance);
            if (existing !== undefined && existing.grammar === grammar) {
                continue;
            }
            const definition = codeEvalDefinition(
                grammar === undefined ? {} : { openaiLarkGrammar: grammar },
            );
            if (existing !== undefined) {
                existing.registration.replace([definition]);
                existing.grammar = grammar;
                continue;
            }
            registrations.set(instance, {
                ...(grammar === undefined ? {} : { grammar }),
                registration: hooks.register(instance, [definition]),
            });
        }
    };

    sync();
    const stopSync = changes.onChange(sync);
    const stopCatalogSync = hooks.onCatalogChange(sync);
    const stopExtensionSync = extensions?.onChange(sync);
    const unregisterExecute = hooks.registerExecute(
        codeEvalToolName,
        async (callId, rawInput, value, signal) => {
            signal?.throwIfAborted();
            const isStateless = value.context.contextMode === "stateless";
            const parsed = readCodeEvalToolInput(rawInput, {
                allowWorkspace: isStateless,
            });
            const instanceName = value.context.instance;
            const descriptor = instances.get(instanceName);
            if (isStateless && objectCore !== undefined) {
                const entryObj = objectCore.registry.getInstanceByName(instanceName);
                if (entryObj !== undefined) {
                    objectCore.registry.ensureStatelessContext(entryObj.id);
                }
            }
            const controlCtxId =
                !isStateless &&
                value.context.ctxId !== undefined &&
                (value.context.source !== "cli" ||
                    value.context.autoRemote === true ||
                    value.context.ctxId.startsWith("ctx-"))
                    ? value.context.ctxId
                    : undefined;
            let contextAutoRemote: boolean | undefined;
            if (controlCtxId !== undefined && contexts !== undefined) {
                try {
                    const record = await contexts.registry.validateForInstance(
                        controlCtxId,
                        instanceName,
                    );
                    contextAutoRemote = record.autoRemote === true;
                } catch {
                    // Fall back to caller hint if the Context lookup fails here;
                    // downstream Context resolution remains authoritative.
                }
            }
            const autoRemote = isStateless
                ? descriptor !== undefined &&
                  hasRemoteInstanceAccess(descriptor.config.remoteAcl)
                : (contextAutoRemote ?? (value.context.autoRemote === true));
            const effectiveWorkspace =
                parsed.workspace ?? value.context.workspace;
            if (
                isStateless &&
                parsed.source !== undefined &&
                (effectiveWorkspace === undefined ||
                    !isAbsoluteWorkerPath(effectiveWorkspace))
            ) {
                throw invalid(
                    'code_eval in stateless mode requires an absolute "workspace" path when evaluating source.',
                );
            }
            const toolCtxId = value.context.ctxId;
            const principal: CodeExecutionPrincipal = Object.freeze({
                audience: "model",
                ...(autoRemote ? { autoRemote: true } : {}),
                ...(controlCtxId === undefined
                    ? {}
                    : { ctxId: controlCtxId }),
                instance: instanceName,
                localOwner: false,
                requestId: callId,
                ...(toolCtxId === undefined ? {} : { toolCtxId }),
                ...(effectiveWorkspace === undefined
                    ? {}
                    : { workspace: effectiveWorkspace }),
            });

            if (parsed.describe !== undefined) {
                const described = code.describe(
                    {
                        ...(parsed.filter === undefined
                            ? {}
                            : { filter: parsed.filter }),
                        instance: instanceName,
                        ...(parsed.describe.length === 0
                            ? {}
                            : { target: parsed.describe }),
                    },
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
                    ...(parsed.timeoutMs === undefined
                        ? {}
                        : { timeoutMs: parsed.timeoutMs }),
                },
                {
                    principal,
                    ...(signal === undefined ? {} : { signal }),
                },
            );
            return {
                hasValue: result.hasValue,
                logs: result.logs as unknown as JsonValue,
                meta: result.meta as unknown as JsonValue,
                mode: "eval",
                ...(result.hasValue ? { value: result.value ?? null } : {}),
            } as JsonValue;
        },
    );

    return () => {
        unregisterExecute();
        stopSync();
        stopCatalogSync();
        stopExtensionSync?.();
        for (const entry of registrations.values()) entry.registration.dispose();
        registrations.clear();
    };
}

function readCodeEvalToolInput(
    input: JsonValue,
    options: { readonly allowWorkspace?: boolean } = {},
): {
    describe?: string;
    filter?: string;
    source?: string;
    timeoutMs?: number;
    workspace?: string;
} {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
        throw invalid("code_eval input must be an object.");
    }
    const allowed = new Set([
        "describe",
        "filter",
        "source",
        "timeoutMs",
        ...(options.allowWorkspace ? ["workspace"] : []),
    ]);
    for (const key of Object.keys(input)) {
        if (!allowed.has(key)) {
            throw invalid(`code_eval received unknown field "${key}".`);
        }
    }
    const rawWorkspace =
        options.allowWorkspace &&
        input.workspace !== undefined &&
        input.workspace !== null
            ? expectString(input.workspace, "workspace").trim()
            : undefined;
    if (options.allowWorkspace && input.workspace !== undefined && input.workspace !== null && rawWorkspace === "") {
        throw invalid("code_eval workspace must be a non-empty string.");
    }
    if (
        rawWorkspace !== undefined &&
        !isAbsoluteWorkerPath(rawWorkspace)
    ) {
        throw invalid("code_eval workspace must be an absolute path.");
    }
    const rawDescribe =
        input.describe === undefined || input.describe === null
            ? undefined
            : expectString(input.describe, "describe");
    const rawFilter =
        input.filter === undefined || input.filter === null
            ? undefined
            : expectString(input.filter, "filter");
    const filter =
        rawFilter === undefined || rawFilter.length === 0 ? undefined : rawFilter;
    const rawSource =
        input.source === undefined || input.source === null
            ? undefined
            : expectString(input.source, "source");
    const timeoutMs = parseCodeEvalTimeoutMs(input.timeoutMs, {
        allowNull: true,
        label: "code_eval",
    });

    const hasNonEmptySource = rawSource !== undefined && rawSource.trim().length > 0;
    const hasNonEmptyDescribe = rawDescribe !== undefined && rawDescribe.trim().length > 0;

    if (hasNonEmptySource) {
        if (hasNonEmptyDescribe) {
            throw invalid('code_eval requires exactly one of "source" or "describe".');
        }
        return {
            source: rawSource,
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
            ...(rawWorkspace === undefined ? {} : { workspace: rawWorkspace }),
        };
    }

    if (rawDescribe !== undefined) {
        return {
            describe: rawDescribe.trim(),
            ...(filter === undefined ? {} : { filter }),
            ...(rawWorkspace === undefined ? {} : { workspace: rawWorkspace }),
        };
    }

    if (rawSource !== undefined) {
        throw invalid("code_eval source must be a non-empty string.");
    }

    throw invalid('code_eval requires exactly one of "source" or "describe".');
}

function expectString(value: JsonValue, field: string): string {
    if (typeof value === "string") return value;
    throw invalid(`code_eval ${field} must be a string.`);
}

function invalid(message: string): Error {
    return createRemoteError({
        code: controlErrorCodes.codeEvalInvalid,
        message,
        retryable: false,
    });
}
