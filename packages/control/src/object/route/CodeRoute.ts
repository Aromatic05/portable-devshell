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
import type { ContextApi } from "../../context/Api.js";
import type { InstanceRegistry } from "../../instance/Api.js";
import {
    fallbackAuditPrincipal,
    recordAllowAudit,
    recordErrorAudit,
    requireCli,
    resolveDowngradedOwnerSpace,
} from "../../server/auth/Route.js";
import type {
    AuthDecision,
    AuthDecisionLayer,
    CodeExecutionPrincipal,
    CodePort,
    ObjectCoreRuntime,
    Principal,
} from "../Api.js";
import { ownerPrincipalFromControlSubject } from "../Types.js";
import { parseCodeEvalTimeoutMs } from "../sandbox/ModuleCache.js";

export interface CodeRouteModuleOptions {
    readonly contexts?: Pick<ContextApi, "registry">;
    readonly instances?: Pick<InstanceRegistry, "get">;
    readonly objectCore?: ObjectCoreRuntime;
    readonly resolveContextEntryInstance?: (ctxId: string) => string | undefined;
}

const CODE_CLI_ONLY = "Code Mode route access is currently restricted to CLI clients.";
const codeInput = Input.parser(controlErrorCodes.codeEvalInvalid);
const nativeAuditPrincipal = (ctx: ControlPortContext): Principal =>
    ownerPrincipalFromControlSubject(ctx.subject) ?? fallbackAuditPrincipal(ctx);
const nativeAuditPath = (instance?: string): string =>
    instance ? `/instances/${instance}/code` : "/control/code";

const buildNativePrincipal = (
    ctx: ControlPortContext,
    workingDirectory?: string,
    instance?: string,
    workspace?: string,
): CodeExecutionPrincipal =>
    Object.freeze(
        Input.compact({
            audience: "native" as const,
            instance,
            localOwner: isOwnerControlSubject(ctx.subject),
            requestId: ctx.requestId,
            workingDirectory,
            workspace,
        }),
    ) as CodeExecutionPrincipal;

function readStrings(
    record: Record<string, JsonValue>,
    label: string,
    keys: readonly string[],
    out: Record<string, unknown> = {},
): Record<string, unknown> {
    for (const key of keys) {
        const nonEmpty = key === "asSpace";
        const val = codeInput.optionalString(record[key], `${label} ${key}`, {
            nonEmpty,
            trim: nonEmpty,
        });
        if (val !== undefined) out[key] = val;
    }
    return out;
}

export function createCodeRouteModule(
    port: CodePort,
    options: CodeRouteModuleOptions = {},
): ControlPortDefinition {
    const checkCli = (context: ControlPortContext, method: "describe" | "eval") =>
        requireCli(context, controlErrorCodes.codeAccessDenied, CODE_CLI_ONLY, {
            method,
            objectCore: options.objectCore,
            path: "/control/code",
        });

    const runAuditedDescribe = (
        principal: Principal,
        path: string,
        req: CodeDescribeRequest,
        codePrincipal: CodeExecutionPrincipal,
    ): JsonValue => {
        try {
            const out = port.describe(req, codePrincipal) as unknown as JsonValue;
            recordAllowAudit(options.objectCore, principal, path, "describe");
            return out;
        } catch (err) {
            recordErrorAudit(options.objectCore, principal, path, "describe", err);
            throw err;
        }
    };

    return routeModule(
        "code",
        {
            describe: (request, context) => {
                checkCli(context, "describe");
                const keys = ["asSpace", "filter", "instance", "target"] as const;
                const parsed: CodeDescribeRequest =
                    request.payload === undefined
                        ? {}
                        : (() => {
                              const rec = codeInput.record(request.payload, "code.describe");
                              codeInput.onlyKeys(rec, keys, "code.describe");
                              return readStrings(rec, "code.describe", keys) as CodeDescribeRequest;
                          })();
                if (parsed.asSpace === undefined) {
                    return runAuditedDescribe(
                        nativeAuditPrincipal(context),
                        nativeAuditPath(parsed.instance),
                        parsed,
                        buildNativePrincipal(context),
                    );
                }
                return buildDowngradedCodePrincipal(
                    parsed.asSpace,
                    context,
                    options,
                    parsed.instance,
                    undefined,
                    "describe",
                ).then((res) =>
                    runAuditedDescribe(
                        res.objectPrincipal,
                        `/instances/${res.targetInstance}/code`,
                        Input.compact({
                            filter: parsed.filter,
                            instance: res.targetInstance,
                            target: parsed.target,
                        }) as CodeDescribeRequest,
                        res.principal,
                    ),
                );
            },
        },
        {
            eval: async (stream, request, context) => {
                checkCli(context, "eval");
                const rec = codeInput.record(request.payload, "code.eval");
                codeInput.onlyKeys(
                    rec,
                    [
                        "asSpace",
                        "filename",
                        "instance",
                        "source",
                        "timeoutMs",
                        "workingDirectory",
                        "workspace",
                    ],
                    "code.eval",
                );
                if (typeof rec.source !== "string") {
                    throw codeInput.fail("code.eval requires a string source.");
                }
                const parsed = readStrings(
                    rec,
                    "code.eval",
                    ["asSpace", "filename", "instance", "workspace", "workingDirectory"],
                    { source: rec.source },
                ) as unknown as CodeEvalRequest & { timeoutMs?: number };
                if (typeof parsed.workingDirectory === "string") {
                    if (!(context.peer === "cli" && isLocalHostControlSubject(context.subject))) {
                        throw Errors.remote(
                            controlErrorCodes.codeAccessDenied,
                            "code.eval workingDirectory is restricted to the local owner CLI.",
                        );
                    }
                    if (!isAbsolute(parsed.workingDirectory)) {
                        throw codeInput.fail(
                            "code.eval workingDirectory must be an absolute path.",
                        );
                    }
                }
                const timeoutMs = parseCodeEvalTimeoutMs(rec.timeoutMs, { label: "code.eval" });
                if (timeoutMs !== undefined) parsed.timeoutMs = timeoutMs;

                const downgraded = parsed.asSpace
                    ? await buildDowngradedCodePrincipal(
                          parsed.asSpace,
                          context,
                          options,
                          parsed.instance,
                          parsed.workspace,
                          "eval",
                      )
                    : undefined;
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
                    ? (Input.compact({
                          filename: parsed.filename,
                          source: parsed.source,
                          timeoutMs: parsed.timeoutMs,
                      }) as unknown as CodeEvalRequest)
                    : parsed;

                const cancelCtrl = new AbortController();
                const offCancel = stream.onCancel(() =>
                    cancelCtrl.abort(new Error("Code execution cancelled by client.")),
                );
                const signal = AbortSignal.any([context.signal, cancelCtrl.signal]);
                let logTail = Promise.resolve();
                try {
                    const result = await port.eval(evalInput, {
                        onLog: (entry) => {
                            logTail = logTail
                                .catch(() => undefined)
                                .then(async () => {
                                    if (!signal.aborted) {
                                        await stream.send({
                                            name: "log",
                                            payload: entry as unknown as JsonValue,
                                        });
                                    }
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
                    await stream.cancel(
                        toRemoteErrorBody(error) ??
                            Errors.remote(
                                controlErrorCodes.codeEvalFailed,
                                error instanceof Error ? error.message : "Code execution failed.",
                            ).toBody(),
                    );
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
    const denyDecision = (path: string, decision: AuthDecision): never => {
        core.dispatcher.recordAudit(objectPrincipal, path, method, decision);
        throw Errors.remote(controlErrorCodes.codeAccessDenied, decision.reason);
    };
    const deny = (
        inst: string,
        layer: AuthDecisionLayer,
        reason: string,
        targetUuid?: string,
    ): never =>
        denyDecision(`/instances/${inst}/code`, {
            allowed: false,
            code: "object.notFound",
            layer,
            method,
            path: `/instances/${inst}/code`,
            reason,
            ...(targetUuid === undefined ? {} : { targetUuid }),
        });

    let targetInstance = resolved.entryInstanceName;
    if (
        requestedInstance !== undefined &&
        requestedInstance !== "current" &&
        requestedInstance !== resolved.entryInstanceName
    ) {
        const mount =
            view.instancesByName.get(requestedInstance) ??
            view.instancesByAlias.get(requestedInstance);
        if (!mount) {
            const path = `/instances/${requestedInstance}/code`;
            return denyDecision(path, {
                ...core.dispatcher.explain(
                    objectPrincipal,
                    `/instances/${requestedInstance}`,
                    "status",
                ),
                method,
                path,
            });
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
    if (!resolved.stateless && options.contexts) {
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
        const acl =
            options.instances?.get(resolved.entryInstanceName)?.config.remoteAcl ??
            core.registry.getInstanceById(resolved.entryInstanceId)?.remoteAcl;
        autoRemote = hasRemoteInstanceAccess(acl);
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

    const principal = Object.freeze(
        Input.compact({
            audience: "model" as const,
            autoRemote: autoRemote ? true : undefined,
            ctxId: resolved.stateless ? undefined : resolved.ctxId,
            instance: resolved.entryInstanceName,
            localOwner: false,
            requestId: context.requestId,
            toolCtxId: resolved.stateless ? statelessMcpContextId : resolved.ctxId,
            workspace: boundWorkspace,
        }),
    ) as CodeExecutionPrincipal;
    return { objectPrincipal, principal, targetInstance };
}
