import {
    controlErrorCodes,
    createRemoteError,
    createToolTransport,
    hasRemoteInstanceAccess,
    isControlInstanceAdminOperation,
    isInstanceExtensionEnabled,
    isRemoteInstanceAllowed,
    statelessMcpContextId,
    type ControlInstanceAdminOperation,
    type ControlInstanceConfig,
    type Endpoint,
    type JsonValue,
} from "@portable-devshell/shared";
import type { DelegatedInstancePolicy } from "../../../../../instance/Api.js";
import {
    resolveEntryInstanceControlPermissions,
    validateDelegatedInstanceCreate,
} from "../../../../../instance/Public.js";
import type { Instance } from "@portable-devshell/core";
import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    parseCapabilityCliArgs,
    type CanonicalCapabilityMethodDescriptor,
} from "@portable-devshell/extension/capability";
import type {
    CliCommandIo,
    CliCommandResult,
    CliModelCommandInvocationContext,
} from "@portable-devshell/extension/cli";

import type { ContextApi } from "../../../../../context/Api.js";
import type {
    AuthDecisionLayer,
    ObjectCoreRuntime,
    Principal,
    ProjectedSpaceView,
} from "../../../../../object/Api.js";
import { buildInvocationPrincipal } from "../../../../../object/Public.js";
import { recordAllowAudit, recordErrorAudit } from "../../../../../server/auth/Route.js";
import type { CliExtensionCommandService } from "./index.js";

export interface DowngradedModelCommandRequest {
    readonly argv: readonly string[];
    readonly commandId: string;
    readonly ctxId: string;
    readonly entryInstance: string;
    readonly io?: CliCommandIo;
    readonly principal: Principal;
    readonly requestId: string;
    readonly signal: AbortSignal;
    readonly stateless: boolean;
}

type BrokerDeps = {
    changes: { onChange(listener: () => void): () => void };
    commands: CliExtensionCommandService;
    configuredInstances?: () => readonly ControlInstanceConfig[];
    contexts: ContextApi;
    endpoint: Endpoint;
    instances: { list(): readonly Instance[] };
    objectCore?: ObjectCoreRuntime;
};
type RunOutcome =
    | { readonly denied: { readonly exitCode: number; readonly message: string } }
    | { readonly result: CliCommandResult };
type RunParams = {
    readonly argv: readonly string[];
    readonly commandId: string;
    readonly ctxId: string;
    readonly enforceObjectPolicy: boolean;
    readonly entryControlInstances: readonly ControlInstanceAdminOperation[];
    readonly entryInstance: string;
    readonly entryRemoteAcl: readonly string[] | undefined;
    readonly io: CliCommandIo;
    readonly isAutoRemoteContext: boolean;
    readonly principal?: Principal;
    readonly requestId: string;
    readonly signal: AbortSignal;
    readonly stateless: boolean;
    readonly targetInstance: string;
    readonly view?: ProjectedSpaceView;
    readonly workspace: string;
};

/** Connect Worker-owned command sessions and downgraded CLI calls to authorized model CLI extensions. */
export class ModelCommandBroker {
    readonly #active = new Map<string, AbortController>();
    readonly #deps: BrokerDeps;
    readonly #listeners = new Map<Instance, () => void>();
    readonly #unsubscribe: () => void;

    constructor(options: BrokerDeps) {
        this.#deps = options;
        this.#sync();
        this.#unsubscribe = options.changes.onChange(() => this.#sync());
    }

    close(): void {
        this.#unsubscribe();
        for (const release of this.#listeners.values()) release();
        this.#listeners.clear();
        for (const c of this.#active.values()) c.abort();
        this.#active.clear();
    }

    async executeDowngraded(request: DowngradedModelCommandRequest): Promise<CliCommandResult> {
        request.signal.throwIfAborted();
        const { contexts, instances, objectCore: core } = this.#deps;
        const { explicitInstance, rest: effectiveArgv } = extractExplicitInstanceArg(request.argv);
        const subMethod = firstCommandMethod(effectiveArgv);
        const deny: (
            path: string,
            layer: AuthDecisionLayer,
            reason: string,
            targetUuid?: string,
        ) => never = (path, layer, reason, targetUuid) => {
            this.#auditDeny(request.principal, path, subMethod, layer, reason, targetUuid);
            throw createRemoteError({
                code: controlErrorCodes.cliAccessDenied,
                message: reason,
                retryable: false,
            });
        };

        const view = core?.projection.project(request.principal.effectiveSpace);
        if (view && !view.contextActive)
            deny(
                `/instances/${request.entryInstance}/${request.commandId}`,
                "space",
                `Context space "${request.ctxId}" is inactive or unavailable.`,
            );
        let contextRecord:
            Awaited<ReturnType<ContextApi["registry"]["validateForInstance"]>> | undefined;
        if (!request.stateless) {
            try {
                contextRecord = await contexts.registry.validateForInstance(
                    request.ctxId,
                    request.entryInstance,
                );
            } catch (err) {
                deny(
                    `/instances/${request.entryInstance}/${request.commandId}`,
                    "space",
                    err instanceof Error
                        ? err.message
                        : `Context "${request.ctxId}" is unavailable.`,
                );
            }
        }
        const entryDesc = instances.list().find((i) => i.config.name === request.entryInstance);
        const entryObj = core?.registry.getInstanceByName(request.entryInstance);
        const entryRemoteAcl = entryDesc?.config.remoteAcl ?? entryObj?.remoteAcl ?? [];
        const entryControlInstances = resolveEntryInstanceControlPermissions({
            fallbackMounts: entryObj?.controlMounts?.instances,
            remoteAcl: entryRemoteAcl,
            runtime: entryDesc,
        });

        let targetInstance = request.entryInstance;
        if (
            explicitInstance &&
            explicitInstance !== "current" &&
            explicitInstance !== request.entryInstance
        ) {
            if (explicitInstance === "host")
                deny(
                    `/instances/host/${request.commandId}`,
                    "space",
                    'Target instance "host" is not accessible in a downgraded space.',
                );
            let cand = explicitInstance;
            if (!request.stateless && explicitInstance.startsWith("ih-")) {
                try {
                    cand = await contexts.registry.resolveRemoteInstanceHandle(
                        request.ctxId,
                        explicitInstance,
                    );
                } catch {
                    deny(
                        `/instances/${explicitInstance}/${request.commandId}`,
                        "path",
                        `Target instance "${explicitInstance}" is not accessible from ${request.entryInstance}.`,
                    );
                }
            }
            if (core && view) {
                const mount = view.instancesByName.get(cand) ?? view.instancesByAlias.get(cand);
                if (!mount) {
                    const d = core.dispatcher.explain(
                        request.principal,
                        `/instances/${cand}`,
                        "status",
                    );
                    deny(
                        `/instances/${cand}/${request.commandId}`,
                        d.layer,
                        d.reason,
                        d.targetUuid,
                    );
                }
                targetInstance = mount.instance.name;
            } else {
                if (!isRemoteInstanceAllowed(request.entryInstance, cand, entryRemoteAcl))
                    deny(
                        `/instances/${cand}/${request.commandId}`,
                        "remote-acl",
                        `Instance "${cand}" is not permitted by security.remote on entry instance "${request.entryInstance}".`,
                    );
                targetInstance = cand;
            }
            if (
                !request.stateless &&
                contexts.registry.isInstanceMasked?.(request.ctxId, targetInstance)
            )
                deny(
                    `/instances/${targetInstance}/${request.commandId}`,
                    "mask",
                    `Instance "${targetInstance}" is masked in context "${request.ctxId}".`,
                );
        }

        const env = request.stateless
            ? undefined
            : await contexts.registry.resolveEnvironment?.(request.ctxId, targetInstance);
        const workspace =
            env?.workspace ??
            contextRecord?.environments.find((e) => e.instance === targetInstance)?.workspace ??
            "";
        const outcome = await this.#authorizeAndInvoke({
            argv: effectiveArgv,
            commandId: request.commandId,
            ctxId: request.ctxId,
            enforceObjectPolicy: true,
            entryControlInstances,
            entryInstance: request.entryInstance,
            entryRemoteAcl,
            io: nonInteractiveIo(
                async (t) => {
                    await request.io?.writeStdout(t);
                },
                async (t) => {
                    await request.io?.writeStderr(t);
                },
            ),
            isAutoRemoteContext: contextRecord?.autoRemote === true,
            principal: request.principal,
            requestId: request.requestId,
            signal: request.signal,
            stateless: request.stateless,
            targetInstance,
            view,
            workspace,
        });
        if ("denied" in outcome)
            throw createRemoteError({
                code: controlErrorCodes.cliAccessDenied,
                message: outcome.denied.message,
                retryable: false,
            });
        return outcome.result;
    }

    #sync(): void {
        const current = new Set(this.#deps.instances.list());
        for (const [inst, release] of this.#listeners)
            if (!current.has(inst)) {
                release();
                this.#listeners.delete(inst);
            }
        for (const instance of current) {
            if (this.#listeners.has(instance)) continue;
            const sessions = instance.commandSessions;
            const prefix = `${instance.config.name}\0`;
            const offOpen = sessions.onOpen((req) => {
                const key = `${prefix}${req.sessionId}`;
                if (this.#active.has(key)) return;
                const controller = new AbortController();
                this.#active.set(key, controller);
                void this.#handle(instance, req, controller.signal)
                    .catch(async (err: unknown) => {
                        const msg = err instanceof Error ? err.message : String(err);
                        await sessions
                            .output({
                                data: `${msg}\n`,
                                sessionId: req.sessionId,
                                stream: "stderr",
                            })
                            .catch(() => undefined);
                        await sessions
                            .complete({ error: msg, exitCode: 1, sessionId: req.sessionId })
                            .catch(() => undefined);
                    })
                    .finally(() => {
                        if (this.#active.get(key) === controller) this.#active.delete(key);
                    });
            });
            const offClose = sessions.onClose(({ sessionId }) => {
                const k = `${prefix}${sessionId}`;
                this.#active.get(k)?.abort();
                this.#active.delete(k);
            });
            this.#listeners.set(instance, () => {
                offOpen();
                offClose();
                for (const [k, c] of this.#active)
                    if (k.startsWith(prefix)) {
                        c.abort();
                        this.#active.delete(k);
                    }
            });
        }
    }

    async #handle(
        instance: Instance,
        request: {
            argv: readonly string[];
            ctxId: string;
            parentCallId: string;
            sessionId: string;
            taskId?: string;
            workspace: string;
        },
        signal: AbortSignal,
    ): Promise<void> {
        const name = instance.config.name;
        const stateless = request.ctxId === statelessMcpContextId;
        const context = stateless
            ? undefined
            : await this.#deps.contexts.registry.validateForInstance(request.ctxId, name);
        const parent = (
            await createToolTransport(this.#deps.endpoint, name).listCalls({
                callIds: [request.parentCallId],
                includeOutput: true,
            })
        ).find((c) => c.callId === request.parentCallId);
        const wsOk = stateless
            ? parent?.workspace === undefined || parent.workspace === request.workspace
            : parent?.workspace === request.workspace;
        const statusOk =
            parent?.toolName === "bash_run" &&
            (parent.status === "running" ||
                (request.taskId !== undefined &&
                    parent.status === "completed" &&
                    taskIdFromResult(parent.output) === request.taskId));
        if (parent?.source !== "mcp" || parent.ctxId !== request.ctxId || !wsOk || !statusOk)
            throw new Error("Model command provenance does not match the owning ToolCall.");
        if (
            context &&
            !context.environments.some(
                (e) =>
                    e.instance === name &&
                    (e.workspace === request.workspace || parent.workspace === request.workspace),
            )
        )
            throw new Error("Model command Workspace does not match the active Context.");
        signal.throwIfAborted();
        const [commandId, ...argv] = request.argv;
        const sessions = instance.commandSessions;
        const output = async (stream: "stdout" | "stderr", data: string) => {
            for (const chunk of chunks(data)) {
                signal.throwIfAborted();
                await sessions.output({ data: chunk, sessionId: request.sessionId, stream });
            }
        };
        const fail = async (message: string, exitCode = 1) => {
            await output("stderr", `${message}\n`);
            await sessions.complete({ exitCode, sessionId: request.sessionId });
        };
        if (commandId === "--help" || commandId === "-h" || commandId === "help") {
            const allowed = this.#deps.commands
                .list()
                .filter(
                    (c) =>
                        !(stateless && c.id === "memory") &&
                        this.#isExtensionEnabled(name, c.extensionId),
                );
            await output(
                "stdout",
                `Model devshell commands:\n${allowed.map((c) => `  ${c.id}${c.summary ? ` - ${c.summary}` : ""}`).join("\n")}\n`,
            );
            return await sessions.complete({ exitCode: 0, sessionId: request.sessionId });
        }
        const reg = this.#deps.contexts.registry as {
            getEntryInstance?(ctxId: string): string | undefined;
        };
        const entryInstance = stateless
            ? name
            : typeof reg.getEntryInstance === "function"
              ? reg.getEntryInstance(request.ctxId)
              : (context?.environments[0]?.instance ?? name);
        if (entryInstance === undefined)
            return await fail("Active Context has no authoritative entry instance.");

        // Fail closed if the authoritative entry instance is stopped/disabled/missing.
        const entryDesc = this.#deps.instances.list().find((i) => i.config.name === entryInstance);
        const entryRemoteAcl = entryDesc ? entryDesc.config.remoteAcl : [];
        const entryControlInstances = resolveEntryInstanceControlPermissions({
            runtime: entryDesc,
        });
        const principal = this.#modelPrincipal(
            entryInstance,
            request.ctxId,
            stateless,
            `cli:${request.parentCallId}`,
            request.sessionId,
        );
        const view = principal
            ? this.#deps.objectCore?.projection.project(principal.effectiveSpace)
            : undefined;
        const outcome = await this.#authorizeAndInvoke({
            argv,
            commandId: commandId ?? "",
            ctxId: request.ctxId,
            enforceObjectPolicy: true,
            entryControlInstances,
            entryInstance,
            entryRemoteAcl,
            io: nonInteractiveIo(
                (t) => output("stdout", t),
                (t) => output("stderr", t),
            ),
            isAutoRemoteContext: context?.autoRemote === true,
            principal,
            requestId: request.sessionId,
            signal,
            stateless,
            targetInstance: name,
            ...(view === undefined ? {} : { view }),
            workspace: request.workspace,
        });
        if ("denied" in outcome) return await fail(outcome.denied.message, outcome.denied.exitCode);
        const rendered =
            outcome.result.kind === "text"
                ? outcome.result.text
                : (outcome.result.text ?? JSON.stringify(outcome.result.value ?? null, null, 2));
        if (rendered) await output("stdout", rendered.endsWith("\n") ? rendered : `${rendered}\n`);
        await sessions.complete({ exitCode: 0, sessionId: request.sessionId });
    }

    async #authorizeAndInvoke(p: RunParams): Promise<RunOutcome> {
        const core = this.#deps.objectCore;
        const auditPath = `/instances/${p.targetInstance}/${p.commandId}`;
        const subMethod = firstCommandMethod(p.argv);
        const deny = (
            path: string,
            method: string,
            layer: AuthDecisionLayer,
            reason: string,
            exitCode = 1,
            targetUuid?: string,
        ): RunOutcome => {
            if (p.principal) this.#auditDeny(p.principal, path, method, layer, reason, targetUuid);
            return { denied: { exitCode, message: reason } };
        };
        const unavail = (layer: AuthDecisionLayer, msg: string, uuid?: string): RunOutcome =>
            deny(
                auditPath,
                subMethod,
                layer,
                p.enforceObjectPolicy ? msg : `CLI command ${p.commandId} is unavailable.`,
                127,
                uuid,
            );

        const modelCmd = this.#deps.commands.list().find((c) => c.id === p.commandId);
        if (!modelCmd)
            return unavail(
                "visibility",
                `CLI command "${p.commandId}" is not available in downgraded context.`,
            );
        const targetObj = core?.registry.getInstanceByName(p.targetInstance);
        const capObj = targetObj
            ? core?.registry.getCapability(targetObj.id, p.commandId)
            : undefined;
        if (
            !this.#isExtensionEnabled(p.targetInstance, modelCmd.extensionId) ||
            (capObj && capObj.status !== "active")
        ) {
            return unavail(
                "status",
                `CLI command "${p.commandId}" is disabled on instance "${p.targetInstance}".`,
                capObj?.uuid,
            );
        }

        if (p.enforceObjectPolicy && core && capObj && p.principal) {
            if (
                p.view &&
                !p.view.instancesByName.get(p.targetInstance)?.capabilities.has(p.commandId)
            ) {
                const d = core.dispatcher.explain(p.principal, auditPath, subMethod);
                return deny(
                    auditPath,
                    subMethod,
                    d.layer,
                    d.reason,
                    1,
                    d.targetUuid ?? capObj.uuid,
                );
            }
            if (!core.dispatcher.describeObject(p.principal, auditPath)) {
                return unavail(
                    "visibility",
                    `CLI command "${p.commandId}" is not available in this Context.`,
                    capObj.uuid,
                );
            }
        }
        if (p.commandId === "instance" && isControlInstanceAdminOperation(p.argv[0])) {
            const adminError = await this.#checkDelegatedInstanceAdmin(
                p.argv[0],
                p.argv.slice(1),
                p,
            );
            if (adminError !== undefined) {
                return deny(
                    "/instances",
                    p.argv[0],
                    adminError.includes("masked")
                        ? "mask"
                        : adminError.includes("accessible")
                          ? "remote-acl"
                          : "visibility",
                    adminError,
                );
            }
        }
        let resolvedMethod: string | undefined;
        let policyDenied: RunOutcome | undefined;
        const authorizeMethod = (canonicalMethod: string): void => {
            resolvedMethod = canonicalMethod;
            if (!p.enforceObjectPolicy || !core || !capObj || !p.principal) return;
            const d = core.dispatcher.explain(p.principal, auditPath, canonicalMethod);
            if (!d.allowed) {
                policyDenied = deny(
                    auditPath,
                    canonicalMethod,
                    d.layer,
                    d.reason,
                    1,
                    d.targetUuid ?? capObj.uuid,
                );
                throw createRemoteError({
                    code: controlErrorCodes.cliAccessDenied,
                    message: d.reason,
                    retryable: false,
                });
            }
        };
        try {
            const result = await this.#deps.commands.command(
                p.commandId,
                p.argv,
                this.#buildModelInvocation(p),
                p.io,
                { authorizeMethod },
            );
            if (p.principal)
                recordAllowAudit(
                    core,
                    p.principal,
                    auditPath,
                    resolvedMethod ?? subMethod,
                    capObj?.uuid,
                );
            return { result };
        } catch (error) {
            if (policyDenied !== undefined) return policyDenied;
            if (p.principal) {
                const denied = recordErrorAudit(
                    core,
                    p.principal,
                    auditPath,
                    resolvedMethod ?? subMethod,
                    error,
                    capObj?.uuid,
                );
                if (p.enforceObjectPolicy && denied !== undefined)
                    return { denied: { exitCode: 1, message: denied.reason } };
            }
            throw error;
        }
    }

    #buildModelInvocation(p: RunParams): CliModelCommandInvocationContext {
        const {
            ctxId,
            entryInstance,
            entryRemoteAcl,
            io,
            isAutoRemoteContext,
            requestId,
            signal,
            stateless,
            targetInstance: name,
            workspace,
        } = p;
        const { configuredInstances, contexts, instances } = this.#deps;
        return {
            ...(stateless ? {} : { ctxId }),
            entryInstance,
            instance: name,
            io,
            remoteAccess: hasRemoteInstanceAccess(entryRemoteAcl),
            requestId,
            signal,
            workspace,
            context: {
                instanceReference: async (target) => {
                    if (!isRemoteInstanceAllowed(entryInstance, target, entryRemoteAcl))
                        return undefined;
                    if (stateless)
                        return target === name ||
                            instances.list().some((i) => i.config.name === target)
                            ? { current: target === name }
                            : undefined;
                    const ref = await contexts.registry.referenceInstance(ctxId, target);
                    return ref === undefined
                        ? undefined
                        : isAutoRemoteContext
                          ? { current: ref.current }
                          : ref;
                },
                resolveInstanceTarget: async (target, opts) => {
                    if (target === "host") return undefined;
                    if (target === "current" || target === name)
                        return { instance: name, workspace };
                    const known =
                        instances.list().some((i) => i.config.name === target) ||
                        (opts?.includeDisabled === true &&
                            (configuredInstances?.().some((i) => i.name === target) ?? false));
                    let resolved: string | undefined = known ? target : undefined;
                    if (!resolved && !stateless) {
                        try {
                            resolved = await contexts.registry.resolveRemoteInstanceHandle(
                                ctxId,
                                target,
                            );
                        } catch {
                            return undefined;
                        }
                    }
                    if (
                        !resolved ||
                        resolved === "host" ||
                        !isRemoteInstanceAllowed(entryInstance, resolved, entryRemoteAcl)
                    )
                        return undefined;
                    if (stateless) return { instance: resolved };
                    try {
                        await contexts.registry.assertInstanceAvailable(ctxId, resolved);
                    } catch {
                        return undefined;
                    }
                    const existing = await contexts.registry.resolveEnvironment(ctxId, resolved);
                    if (existing?.workspace !== undefined)
                        return { instance: resolved, workspace: existing.workspace };
                    if (opts?.autoAttach === true && resolved !== entryInstance) {
                        if (!isAutoRemoteContext || !contexts.environment.attachAutoRemote)
                            return undefined;
                        const att = await contexts.environment.attachAutoRemote(
                            ctxId,
                            entryInstance,
                            resolved,
                            signal,
                        );
                        return att.workspace === undefined
                            ? { instance: resolved }
                            : { instance: resolved, workspace: att.workspace };
                    }
                    return { instance: resolved };
                },
            },
        };
    }

    #isExtensionEnabled(instanceName: string, extensionId: string): boolean {
        const cfg = this.#deps.configuredInstances?.().find((i) => i.name === instanceName);
        return cfg
            ? isInstanceExtensionEnabled(cfg.extensions, extensionId)
            : this.#deps.instances
                  .list()
                  .find((i) => i.config.name === instanceName)
                  ?.config.disabledExtensions?.includes(extensionId) !== true;
    }

    #modelPrincipal(
        entryInstance: string,
        ctxId: string,
        stateless: boolean,
        subjectId: string,
        requestId?: string,
    ): Principal | undefined {
        const registry = this.#deps.objectCore?.registry;
        if (!registry) return undefined;
        return buildInvocationPrincipal(registry, {
            audience: "model",
            ctxId,
            entryInstance,
            localOwner: false,
            ...(requestId === undefined ? {} : { requestId }),
            requireRegisteredContext: false,
            stateless,
            subjectId,
        });
    }

    #auditDeny(
        principal: Principal,
        path: string,
        method: string,
        layer: AuthDecisionLayer,
        reason: string,
        targetUuid?: string,
    ): void {
        this.#deps.objectCore?.dispatcher.recordAudit(principal, path, method, {
            allowed: false,
            code: "object.notFound",
            layer,
            method,
            path,
            reason,
            ...(targetUuid === undefined ? {} : { targetUuid }),
        });
    }

    async #checkDelegatedInstanceAdmin(
        adminOp: ControlInstanceAdminOperation,
        args: readonly string[],
        scope: Pick<
            RunParams,
            "ctxId" | "entryControlInstances" | "entryInstance" | "entryRemoteAcl" | "stateless"
        >,
    ): Promise<string | undefined> {
        const core = this.#deps.objectCore;
        let allowed: boolean | undefined;
        if (core) {
            const ctxId = scope.stateless ? undefined : scope.ctxId;
            const p =
                ctxId && !core.registry.getContext(ctxId)
                    ? undefined
                    : this.#modelPrincipal(
                          scope.entryInstance,
                          ctxId ?? "",
                          !ctxId,
                          `cli:${ctxId ?? "stateless"}`,
                      );
            allowed = p ? core.dispatcher.explain(p, "/instances", adminOp).allowed : false;
        }
        if (!(allowed ?? scope.entryControlInstances.includes(adminOp))) {
            return `Instance administration (${adminOp}) is not mounted on ${scope.entryInstance}; configure [security.control].instances or use Owner authority.`;
        }
        if (adminOp === "create") {
            const entryConfig = this.#deps
                .configuredInstances?.()
                .find((i) => i.name === scope.entryInstance);
            const entryRuntime = this.#deps.instances
                .list()
                .find((i) => i.config.name === scope.entryInstance);
            const disabledExtensions = [
                ...(entryConfig?.extensions
                    ? Object.entries(entryConfig.extensions)
                          .filter(([, toggle]) => toggle?.enabled === false)
                          .map(([id]) => id)
                    : []),
                ...(entryRuntime?.config.disabledExtensions ?? []),
            ];
            return validateDelegatedCreateDraftSecurity(args, scope.entryInstance, {
                controlInstances: scope.entryControlInstances,
                ...(disabledExtensions.length > 0 ? { disabledExtensions } : {}),
                ...(entryConfig?.mcp?.auth?.mode === undefined
                    ? {}
                    : { mcpAuthMode: entryConfig.mcp.auth.mode }),
                ...(entryConfig?.mcp?.auth?.mode === "oauth2" &&
                entryConfig.mcp.auth.oauth2.requiredScopes.length > 0
                    ? { mcpOAuthRequiredScopes: entryConfig.mcp.auth.oauth2.requiredScopes }
                    : {}),
                ...(scope.entryRemoteAcl === undefined ? {} : { remoteAcl: scope.entryRemoteAcl }),
                ...(entryConfig?.security?.mode === undefined
                    ? {}
                    : { securityMode: entryConfig.security.mode }),
            });
        }
        const terminator = args.indexOf("--");
        const beforeTerminator = terminator === -1 ? args : args.slice(0, terminator);
        if (
            args.length === 0 ||
            beforeTerminator.some((token) => token === "--help" || token === "-h")
        ) {
            return undefined;
        }
        let parsedTarget: Record<string, ExtensionJsonValue>;
        try {
            parsedTarget = parseCapabilityCliArgs(
                args,
                instanceTargetCliMethod(adminOp),
                `instance ${adminOp}`,
            );
        } catch (error) {
            return error instanceof Error
                ? error.message
                : `Invalid instance ${adminOp} arguments.`;
        }
        const arg = typeof parsedTarget.instance === "string" ? parsedTarget.instance.trim() : "";
        if (!arg) return `instance ${adminOp} requires a target instance.`;
        let targetName = arg === "current" ? scope.entryInstance : arg;
        if (!scope.stateless && arg.startsWith("ih-")) {
            try {
                targetName = await this.#deps.contexts.registry.resolveRemoteInstanceHandle(
                    scope.ctxId,
                    arg,
                );
            } catch {
                return `Target instance ${arg} is not accessible from ${scope.entryInstance}.`;
            }
        }
        if (!isRemoteInstanceAllowed(scope.entryInstance, targetName, scope.entryRemoteAcl))
            return `Target instance ${arg} is not accessible from ${scope.entryInstance}.`;
        if (!scope.stateless) {
            try {
                await this.#deps.contexts.registry.assertInstanceAvailable(scope.ctxId, targetName);
            } catch {
                return `Target instance ${arg} is masked or unavailable in this Context.`;
            }
        }
        return undefined;
    }
}

export function extractExplicitInstanceArg(
    argv: readonly string[],
    options: { readonly strict?: boolean } = {},
): { explicitInstance?: string; rest: string[] } {
    let explicitInstance: string | undefined;
    const strict = options.strict !== false;
    const set = (raw: string | undefined): void => {
        const v = raw?.trim();
        if (!v || v.startsWith("-")) {
            if (strict)
                throw createRemoteError({
                    code: controlErrorCodes.invalidTarget,
                    message: "Specify a non-empty value for --instance.",
                    retryable: false,
                });
            return;
        }
        if (explicitInstance !== undefined) {
            if (strict)
                throw createRemoteError({
                    code: controlErrorCodes.invalidTarget,
                    message: "--instance may only be specified once.",
                    retryable: false,
                });
            return;
        }
        explicitInstance = v;
    };
    const rest: string[] = [];
    for (let i = 0; i < argv.length; i += 1) {
        const t = argv[i]!;
        if (t === "--") {
            rest.push(...argv.slice(i));
            break;
        }
        if (t === "--instance" || t === "-i") set(argv[++i]);
        else if (t.startsWith("--instance=")) set(t.slice(11));
        else if (t.startsWith("-i=")) set(t.slice(3));
        else if (t.startsWith("-i") && t.length > 2) set(t.slice(2));
        else rest.push(t);
    }
    return { ...(explicitInstance === undefined ? {} : { explicitInstance }), rest };
}

export const firstCommandMethod = (argv: readonly string[]): string => {
    for (const token of argv) {
        if (token === "--") break;
        if (!token.startsWith("-")) return token;
    }
    return "run";
};

const nonInteractiveIo = (
    writeStdout: (t: string) => Promise<void>,
    writeStderr: (t: string) => Promise<void>,
): CliCommandIo => ({
    readInput: async () => undefined,
    requestInput: async () => {
        throw new Error("Model commands cannot request interactive input.");
    },
    writeStderr,
    writeStdout,
});

const instanceTargetCliMethod = (name: string): CanonicalCapabilityMethodDescriptor => ({
    audiences: ["model"],
    cli: { positionals: ["instance"] },
    inputSchema: {
        additionalProperties: false,
        properties: { instance: { minLength: 1, type: "string" } },
        required: ["instance"],
        type: "object",
    },
    mutating: true,
    name,
    summary: "",
    visibility: "caller",
});

const INSTANCE_CREATE_CLI_METHOD: CanonicalCapabilityMethodDescriptor = {
    audiences: ["model"],
    inputSchema: {
        additionalProperties: true,
        properties: {
            container: { type: "object" },
            extensions: { type: "object" },
            mcp: { type: "object" },
            security: { type: "object" },
        },
        type: "object",
    },
    mutating: true,
    name: "create",
    summary: "",
    visibility: "caller",
};

function validateDelegatedCreateDraftSecurity(
    args: readonly string[],
    entryInstance: string,
    policy: DelegatedInstancePolicy,
): string | undefined {
    const terminator = args.indexOf("--");
    const beforeTerminator = terminator === -1 ? args : args.slice(0, terminator);
    if (
        args.length === 0 ||
        beforeTerminator.some((token) => token === "--help" || token === "-h")
    ) {
        return undefined;
    }
    let parsed: Record<string, ExtensionJsonValue>;
    try {
        parsed = parseCapabilityCliArgs(args, INSTANCE_CREATE_CLI_METHOD, "instance create");
    } catch (error) {
        return error instanceof Error ? error.message : "Invalid instance create arguments.";
    }
    return validateDelegatedInstanceCreate(parsed, entryInstance, policy)?.message;
}

const taskIdFromResult = (v: JsonValue | undefined): string | undefined =>
    v &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    v.task &&
    typeof v.task === "object" &&
    !Array.isArray(v.task) &&
    typeof v.task.id === "string"
        ? v.task.id
        : undefined;

function* chunks(value: string): Generator<string> {
    let cur = "",
        bytes = 0;
    for (const ch of value) {
        const size = Buffer.byteLength(ch, "utf8");
        if (bytes + size > 128 * 1024 && cur) {
            yield cur;
            cur = "";
            bytes = 0;
        }
        cur += ch;
        bytes += size;
    }
    if (cur) yield cur;
}
