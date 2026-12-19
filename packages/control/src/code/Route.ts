import { isAbsolute } from "node:path";

import {
    Errors,
    Input,
    controlErrorCodes,
    hasRemoteInstanceAccess,
    isLocalHostControlSubject,
    isOwnerControlSubject,
    routeModule,
    statelessMcpContextId,
    toRemoteErrorBody,
    type CodeDescribeRequest,
    type CodeEvalRequest,
    type ControlPortContext,
    type ControlPortDefinition,
    type JsonValue,
} from "@portable-devshell/shared";

import type { ContextApi } from "../context/Api.js";
import type { InstanceRegistry } from "../instance/Api.js";
import type {
    AuthDecision,
    AuthDecisionLayer,
    ObjectCoreRuntime,
    Principal,
} from "../object/Api.js";
import { ownerPrincipalFromControlSubject } from "../object/Public.js";
import {
    fallbackAuditPrincipal,
    recordAllowAudit,
    recordErrorAudit,
    requireCli,
    resolveDowngradedOwnerSpace,
} from "../server/auth/Route.js";
import type { CodeExecutionPrincipal, CodePort } from "./Api.js";
import { parseCodeEvalTimeoutMs } from "./Timeout.js";

export interface CodeRouteModuleOptions {
    readonly contexts?: Pick<ContextApi, "registry">;
    readonly instances?: Pick<InstanceRegistry, "get">;
    readonly objectCore?: ObjectCoreRuntime;
    readonly resolveContextEntryInstance?: (ctxId: string) => string | undefined;
}

const CODE_CLI_ONLY = "Code Mode route access is currently restricted to CLI clients.";
const nativeAuditPrincipal = (context: ControlPortContext): Principal =>
    ownerPrincipalFromControlSubject(context.subject) ?? fallbackAuditPrincipal(context);
const nativeAuditPath = (instance?: string): string =>
    instance === undefined ? "/control/code" : `/instances/${instance}/code`;

export function createCodeRouteModule(
    port: CodePort,
    options: CodeRouteModuleOptions = {},
): ControlPortDefinition {
    return routeModule(
        "code",
        {
            describe: (request, context) => {
                requireCli(context, controlErrorCodes.codeAccessDenied, CODE_CLI_ONLY, {
                    method: "describe",
                    objectCore: options.objectCore,
                    path: "/control/code",
                });
                const parsed = readDescribeRequest(request.payload);
                if (parsed.asSpace === undefined) {
                    const principal = buildNativePrincipal(context);
                    return auditCall(
                        options.objectCore,
                        nativeAuditPrincipal(context),
                        nativeAuditPath(parsed.instance),
                        "describe",
                        () => port.describe(parsed, principal) as unknown as JsonValue,
                    );
                }
                return buildDowngradedCodePrincipal(
                    parsed.asSpace,
                    context,
                    options,
                    parsed.instance,
                    undefined,
                    "describe",
                ).then((resolved) =>
                    auditCall(
                        options.objectCore,
                        resolved.objectPrincipal,
                        `/instances/${resolved.targetInstance}/code`,
                        "describe",
                        () =>
                            port.describe(
                                {
                                    ...(parsed.filter === undefined
                                        ? {}
                                        : { filter: parsed.filter }),
                                    instance: resolved.targetInstance,
                                    ...(parsed.target === undefined
                                        ? {}
                                        : { target: parsed.target }),
                                },
                                resolved.principal,
                            ) as unknown as JsonValue,
                    ),
                );
            },
        },
        {
            eval: async (stream, request, context) => {
                requireCli(context, controlErrorCodes.codeAccessDenied, CODE_CLI_ONLY, {
                    method: "eval",
                    objectCore: options.objectCore,
                    path: "/control/code",
                });
                const parsed = readEvalRequest(request.payload, context);
                const downgraded =
                    parsed.asSpace === undefined
                        ? undefined
                        : await buildDowngradedCodePrincipal(
                              parsed.asSpace,
                              context,
                              options,
                              parsed.instance,
                              parsed.workspace,
                              "eval",
                          );
                const principal =
                    downgraded?.principal ??
                    buildNativePrincipal(
                        context,
                        parsed.workingDirectory,
                        parsed.instance,
                        parsed.workspace,
                    );
                const auditPrincipal = downgraded?.objectPrincipal ?? nativeAuditPrincipal(context);
                const auditPath = downgraded
                    ? `/instances/${downgraded.targetInstance}/code`
                    : nativeAuditPath(parsed.instance);
                const evalInput: CodeEvalRequest = downgraded
                    ? {
                          ...(parsed.filename === undefined ? {} : { filename: parsed.filename }),
                          source: parsed.source,
                          ...(parsed.timeoutMs === undefined
                              ? {}
                              : { timeoutMs: parsed.timeoutMs }),
                      }
                    : parsed;

                const cancelController = new AbortController();
                const offCancel = stream.onCancel(() =>
                    cancelController.abort(new Error("Code execution cancelled by client.")),
                );
                const signal = AbortSignal.any([context.signal, cancelController.signal]);
                let logTail = Promise.resolve();
                try {
                    const result = await port.eval(evalInput, {
                        onLog: (entry) => {
                            logTail = logTail
                                .catch(() => undefined)
                                .then(async () => {
                                    if (!signal.aborted)
                                        await stream.send({
                                            name: "log",
                                            payload: entry as unknown as JsonValue,
                                        });
                                });
                        },
                        principal,
                        signal,
                    });
                    recordAllowAudit(options.objectCore, auditPrincipal, auditPath, "eval");
                    await logTail.catch(() => undefined);
                    await stream.close(result as unknown as JsonValue);
                } catch (error) {
                    recordErrorAudit(options.objectCore, auditPrincipal, auditPath, "eval", error);
                    await logTail.catch(() => undefined);
                    const body =
                        toRemoteErrorBody(error) ??
                        Errors.remote(
                            controlErrorCodes.codeEvalFailed,
                            error instanceof Error ? error.message : "Code execution failed.",
                        ).toBody();
                    await stream.cancel(body);
                } finally {
                    offCancel();
                }
            },
        },
    );
}

async function buildDowngradedCodePrincipal(
    asSpace: string,
    context: ControlPortContext,
    options: CodeRouteModuleOptions,
    requestedInstance: string | undefined,
    requestedWorkspace: string | undefined,
    method: "describe" | "eval",
): Promise<{
    readonly objectPrincipal: Principal;
    readonly principal: CodeExecutionPrincipal;
    readonly targetInstance: string;
}> {
    const {
        core,
        principal: objectPrincipal,
        resolved,
        view,
    } = resolveDowngradedOwnerSpace(
        asSpace,
        context,
        options,
        "/control/code",
        method,
        controlErrorCodes.codeAccessDenied,
    );
    const denyDecision: (path: string, decision: AuthDecision) => never = (path, decision) => {
        core.dispatcher.recordAudit(objectPrincipal, path, method, decision);
        throw Errors.remote(controlErrorCodes.codeAccessDenied, decision.reason);
    };
    const deny: (
        inst: string,
        layer: AuthDecisionLayer,
        reason: string,
        targetUuid?: string,
    ) => never = (inst, layer, reason, targetUuid) => {
        const path = `/instances/${inst}/code`;
        return denyDecision(path, {
            allowed: false,
            code: "object.notFound",
            layer,
            method,
            path,
            reason,
            ...(targetUuid === undefined ? {} : { targetUuid }),
        });
    };

    let targetInstance = resolved.entryInstanceName;
    if (
        requestedInstance !== undefined &&
        requestedInstance !== "current" &&
        requestedInstance !== resolved.entryInstanceName
    ) {
        const mount =
            view.instancesByName.get(requestedInstance) ??
            view.instancesByAlias.get(requestedInstance);
        if (mount === undefined) {
            const decision = core.dispatcher.explain(
                objectPrincipal,
                `/instances/${requestedInstance}`,
                "status",
            );
            const path = `/instances/${requestedInstance}/code`;
            denyDecision(path, { ...decision, method, path });
        }
        targetInstance = mount.instance.name;
        if (method === "eval") {
            deny(
                targetInstance,
                "space",
                `Downgraded code eval runs on entry instance "${resolved.entryInstanceName}"; reach "${targetInstance}" via devshell.remote().`,
                mount.instance.id,
            );
        }
    }

    let autoRemote = false;
    let boundWorkspace: string | undefined;
    if (!resolved.stateless && options.contexts !== undefined) {
        try {
            const record = await options.contexts.registry.validateForInstance(
                resolved.ctxId,
                resolved.entryInstanceName,
            );
            autoRemote = record.autoRemote === true;
            boundWorkspace = record.environments.find(
                (env) => env.instance === resolved.entryInstanceName,
            )?.workspace;
        } catch (error) {
            deny(
                targetInstance,
                "space",
                error instanceof Error
                    ? error.message
                    : `Context "${resolved.ctxId}" is unavailable.`,
            );
        }
    } else if (resolved.stateless) {
        const entryRuntime = options.instances?.get(resolved.entryInstanceName);
        const entryObj = core.registry.getInstanceById(resolved.entryInstanceId);
        autoRemote = hasRemoteInstanceAccess(entryRuntime?.config.remoteAcl ?? entryObj?.remoteAcl);
    }

    if (
        requestedWorkspace !== undefined &&
        (resolved.stateless || requestedWorkspace !== boundWorkspace)
    ) {
        deny(
            targetInstance,
            "space",
            resolved.stateless
                ? `Stateless space "${asSpace}" does not allow overriding --workspace.`
                : `Workspace "${requestedWorkspace}" does not match the bound workspace of context "${resolved.ctxId}".`,
        );
    }

    const principal: CodeExecutionPrincipal = Object.freeze({
        audience: "model",
        ...(autoRemote ? { autoRemote: true } : {}),
        ...(resolved.stateless ? {} : { ctxId: resolved.ctxId }),
        instance: resolved.entryInstanceName,
        localOwner: false,
        requestId: context.requestId,
        toolCtxId: resolved.stateless ? statelessMcpContextId : resolved.ctxId,
        ...(boundWorkspace === undefined ? {} : { workspace: boundWorkspace }),
    });
    return { objectPrincipal, principal, targetInstance };
}

function buildNativePrincipal(
    context: ControlPortContext,
    workingDirectory?: string,
    instance?: string,
    workspace?: string,
): CodeExecutionPrincipal {
    return Object.freeze({
        audience: "native",
        ...(instance === undefined ? {} : { instance }),
        localOwner: isOwnerControlSubject(context.subject),
        requestId: context.requestId,
        ...(workingDirectory === undefined ? {} : { workingDirectory }),
        ...(workspace === undefined ? {} : { workspace }),
    });
}

function auditCall<T>(
    core: ObjectCoreRuntime | undefined,
    principal: Principal,
    path: string,
    method: string,
    fn: () => T | Promise<T>,
): T | Promise<T> {
    try {
        const out = fn();
        if (out instanceof Promise) {
            return out.then(
                (val) => {
                    recordAllowAudit(core, principal, path, method);
                    return val;
                },
                (err: unknown) => {
                    recordErrorAudit(core, principal, path, method, err);
                    throw err;
                },
            );
        }
        recordAllowAudit(core, principal, path, method);
        return out;
    } catch (err) {
        recordErrorAudit(core, principal, path, method, err);
        throw err;
    }
}

const codeInput = Input.parser(controlErrorCodes.codeEvalInvalid);

function readOptionalStrings(
    record: Record<string, JsonValue>,
    label: string,
    fields: readonly (readonly [string, boolean])[],
    out: Record<string, unknown> = {},
): Record<string, unknown> {
    for (const [key, nonEmpty] of fields) {
        const val = codeInput.optionalString(record[key], `${label} ${key}`, {
            nonEmpty,
            trim: nonEmpty,
        });
        if (val !== undefined) out[key] = val;
    }
    return out;
}

function readDescribeRequest(payload: JsonValue | undefined): CodeDescribeRequest {
    if (payload === undefined) return {};
    const record = codeInput.record(payload, "code.describe");
    codeInput.onlyKeys(record, ["asSpace", "filter", "instance", "target"], "code.describe");
    return readOptionalStrings(record, "code.describe", [
        ["asSpace", true],
        ["filter", false],
        ["instance", false],
        ["target", false],
    ]) as CodeDescribeRequest;
}

function readEvalRequest(
    payload: JsonValue | undefined,
    context: ControlPortContext,
): CodeEvalRequest {
    const record = codeInput.record(payload, "code.eval");
    codeInput.onlyKeys(
        record,
        ["asSpace", "filename", "instance", "source", "timeoutMs", "workingDirectory", "workspace"],
        "code.eval",
    );
    if (typeof record.source !== "string")
        throw codeInput.fail("code.eval requires a string source.");
    const out = readOptionalStrings(
        record,
        "code.eval",
        [
            ["asSpace", true],
            ["filename", false],
            ["instance", false],
            ["workspace", false],
            ["workingDirectory", false],
        ],
        { source: record.source },
    );
    if (typeof out.workingDirectory === "string") {
        if (!(context.peer === "cli" && isLocalHostControlSubject(context.subject))) {
            throw Errors.remote(
                controlErrorCodes.codeAccessDenied,
                "code.eval workingDirectory is restricted to the local owner CLI.",
            );
        }
        if (!isAbsolute(out.workingDirectory)) {
            throw codeInput.fail("code.eval workingDirectory must be an absolute path.");
        }
    }
    const timeoutMs = parseCodeEvalTimeoutMs(record.timeoutMs, { label: "code.eval" });
    if (timeoutMs !== undefined) out.timeoutMs = timeoutMs;
    return out as unknown as CodeEvalRequest;
}
