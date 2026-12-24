import { posix as posixPath, win32 as win32Path } from "node:path";
import {
    contextErrorCodes,
    controlErrorCodes,
    createRemoteError,
    hasRemoteInstanceAccess,
    isRemoteInstanceAllowed,
    statelessMcpContextId,
    type ControlConfig,
    type JsonValue,
} from "@portable-devshell/shared";
import type { ContextApi } from "../../context/Api.js";
import type { InstanceRegistry } from "../../instance/Api.js";
import type {
    CodeExecutionPrincipal,
    CodeMethodInvocationContext,
    ObjectCoreRuntime,
} from "../Api.js";

export type CodeTargetRouting = ReturnType<typeof createCodeTargetRouting>;

const invalidTarget = (message: string, details: Record<string, JsonValue>) =>
    createRemoteError({
        code: controlErrorCodes.invalidTarget,
        details,
        message,
        retryable: false,
    });

export const isAbsoluteWorkerPath = (value: string): boolean =>
    !value.includes("\0") &&
    (value.startsWith("/") || /^[a-zA-Z]:[\\/]/u.test(value) || value.startsWith("\\\\"));

function normalizeWorkspacePath(value: string): string {
    const trimmed = value.trim();
    if (/^[A-Za-z]:[\\/]/u.test(trimmed) || trimmed.startsWith("\\\\")) {
        const norm = win32Path.normalize(trimmed).replaceAll("\\", "/").replace(/\/+$/u, "");
        return /^[A-Za-z]:$/u.test(norm) ? `${norm.toLowerCase()}/` : norm.toLowerCase();
    }
    const norm = posixPath.normalize(trimmed);
    return norm.length > 1 ? norm.replace(/\/+$/u, "") : norm;
}

export function createCodeTargetRouting(
    options: {
        readonly config?: () => ControlConfig;
        readonly contexts?: ContextApi;
        readonly instances?: InstanceRegistry;
        readonly objectCore?: ObjectCoreRuntime;
    } = {},
) {
    const { config, contexts, instances, objectCore } = options;
    const findCfg = (name: string) => config?.().instances.find((item) => item.name === name);
    const hasInstance = (name: string) =>
        instances?.get(name) !== undefined ||
        findCfg(name) !== undefined ||
        objectCore?.registry.getInstanceByName(name) !== undefined;
    const securityMode = (name: string) =>
        instances?.get(name)?.config.securityMode ?? findCfg(name)?.security.mode;
    const isLocalInstance = (name: string) =>
        (instances?.get(name)?.config.provider ?? findCfg(name)?.provider) === "local";
    const isCurrentLabel = (
        label: string | undefined,
        active: string | undefined,
        autoRemote: boolean | undefined,
    ): boolean =>
        active !== undefined && (label === "current" || (autoRemote === true && label === active));

    const entryRemoteAcl = (entry?: string): readonly string[] | undefined => {
        if (!entry || (!instances && !config && !objectCore)) return undefined;
        const fromReg = instances?.get(entry)?.config.remoteAcl;
        if (fromReg !== undefined) return fromReg;
        const cfg = findCfg(entry);
        if (cfg) {
            if (!cfg.enabled) return [];
            return instances && instances.list().length > 0 ? [] : cfg.security.remote;
        }
        return objectCore?.registry.getInstanceByName(entry)?.remoteAcl ?? [];
    };

    const isRemoteAllowed = (entry: string | undefined, target: string): boolean =>
        entry === undefined || isRemoteInstanceAllowed(entry, target, entryRemoteAcl(entry));

    const assertRemoteAllowed = (entry: string | undefined, target: string): void => {
        if (!isRemoteAllowed(entry, target)) {
            throw invalidTarget(`Instance ${target} is not accessible from ${entry}.`, {
                entryInstance: entry!,
                instance: target,
            });
        }
    };

    const assertAvailable = async (ctxId: string | undefined, name: string): Promise<void> => {
        if (ctxId && contexts) await contexts.registry.assertInstanceAvailable(ctxId, name);
    };

    const resolveRemoteWorkspace = async (
        ctxId: string,
        entry: string,
        target: string,
        signal: AbortSignal,
        autoAttach: boolean,
        required: boolean,
    ): Promise<string | undefined> => {
        if (!contexts) return undefined;
        if (autoAttach && contexts.environment.attachAutoRemote)
            return (await contexts.environment.attachAutoRemote(ctxId, entry, target, signal))
                .workspace;
        const ws = (await contexts.registry.resolveEnvironment(ctxId, target))?.workspace;
        if (ws || !required) return ws;
        throw createRemoteError({
            code: contextErrorCodes.workspaceRequired,
            details: { ctxId, instance: target },
            message:
                "No workspace is attached to this remote instance for the current Context. Attach it with environ_remote command='attach' and an absolute workspace first.",
            retryable: false,
        });
    };

    const resolveRemote = async (
        autoRemote: boolean | undefined,
        ctxId: string | undefined,
        entry: string | undefined,
        mode: "handleOnly" | "soft" | "strict",
        target: string,
    ): Promise<string | undefined> => {
        const reg = ctxId ? contexts?.registry : undefined;
        let resolved: string | undefined;
        if (mode === "handleOnly" || autoRemote !== true) {
            if (!reg) {
                if (mode === "soft") return undefined;
                throw new Error(
                    `Model Code Mode cannot resolve remote ${mode === "handleOnly" ? "instance handles" : "instances"} without an active Context.`,
                );
            }
            try {
                resolved = await reg.resolveRemoteInstanceHandle(ctxId!, target);
            } catch (err) {
                if (mode !== "soft") throw err;
                if (hasInstance(target)) resolved = target;
            }
        } else {
            resolved = hasInstance(target)
                ? target
                : await reg?.resolveRemoteInstanceHandle(ctxId!, target).catch(() => undefined);
        }
        if (mode === "soft") {
            if (!resolved || resolved === "host" || !isRemoteAllowed(entry, resolved)) {
                return undefined;
            }
            return await assertAvailable(ctxId, resolved).then(
                () => resolved,
                () => undefined,
            );
        }
        if (!resolved) {
            assertRemoteAllowed(entry, target);
            throw invalidTarget(`Instance ${target} is unavailable.`, { instance: target });
        }
        assertRemoteAllowed(entry, resolved);
        await assertAvailable(ctxId, resolved);
        return resolved;
    };

    const resolveTargetInstance = async (
        principal: CodeExecutionPrincipal,
        active: string | undefined,
        requested: string | undefined,
    ): Promise<string | undefined> => {
        if (requested === undefined || principal.audience === "native") return requested ?? active;
        if (
            principal.instance &&
            isCurrentLabel(requested, principal.instance, principal.autoRemote)
        ) {
            await assertAvailable(principal.ctxId, principal.instance);
            return principal.instance;
        }
        return (await resolveRemote(
            principal.autoRemote,
            principal.ctxId,
            active,
            "strict",
            requested,
        ))!;
    };

    return {
        assertRemoteAllowed,
        entryRemoteAcl,
        hasRemoteAccess: (entry?: string) => hasRemoteInstanceAccess(entryRemoteAcl(entry)),
        isLocalInstance,
        isRemoteAllowed,
        resolveTargetInstance,

        resolveCatalogInstance(
            principal: CodeExecutionPrincipal,
            active: string | undefined,
            label: string | undefined,
        ): string | undefined {
            if (label === undefined || principal.audience === "native") return label ?? active;
            if (isCurrentLabel(label, active, principal.autoRemote)) return active;
            const { ctxId } = principal;
            if (principal.autoRemote === true && hasInstance(label)) {
                assertRemoteAllowed(active, label);
                if (ctxId) contexts?.registry.visibleInstance(ctxId, { name: label });
                return label;
            }
            if (!ctxId || !contexts) {
                assertRemoteAllowed(active, label);
                throw new Error(`Instance ${label} is unavailable.`);
            }
            const inst = contexts.registry.visibleInstance(ctxId, { handle: label });
            assertRemoteAllowed(active, inst);
            return inst;
        },

        async revalidateResolvedInstance(
            principal: CodeExecutionPrincipal,
            active: string | undefined,
            canonical: string,
        ): Promise<void> {
            if (principal.audience === "native") return;
            const cfg = findCfg(canonical);
            const ok =
                (cfg === undefined || cfg.enabled) &&
                (instances ? instances.get(canonical) !== undefined : cfg !== undefined);
            if ((instances || config) && !ok) {
                throw invalidTarget(`Instance ${canonical} is unavailable.`, {
                    instance: canonical,
                });
            }
            if (canonical !== active) assertRemoteAllowed(active, canonical);
            await assertAvailable(principal.ctxId, canonical);
            if (
                canonical !== active &&
                principal.ctxId &&
                contexts &&
                principal.autoRemote !== true &&
                !(await contexts.registry.resolveEnvironment(principal.ctxId, canonical))
            ) {
                throw invalidTarget(
                    `No workspace is attached to remote instance ${canonical} in the current Context.`,
                    { instance: canonical },
                );
            }
        },

        async resolveTargetWorkspace(o: {
            readonly activeInstance?: string;
            readonly activeWorkspace?: string;
            readonly principal: CodeExecutionPrincipal;
            readonly requestedWorkspace?: string;
            readonly resolvedInstance?: string;
            readonly signal: AbortSignal;
            readonly workingDirectory?: string;
        }): Promise<string | undefined> {
            if (
                o.principal.toolCtxId === statelessMcpContextId &&
                o.requestedWorkspace !== undefined &&
                !isAbsoluteWorkerPath(o.requestedWorkspace)
            ) {
                throw new TypeError("code_eval workspace must be an absolute path.");
            }
            let attached: string | undefined;
            if (o.principal.audience === "model" && o.resolvedInstance) {
                if (o.resolvedInstance === o.activeInstance) {
                    attached = o.activeWorkspace;
                } else if (o.activeInstance && o.principal.ctxId && contexts) {
                    attached = await resolveRemoteWorkspace(
                        o.principal.ctxId,
                        o.activeInstance,
                        o.resolvedInstance,
                        o.signal,
                        o.principal.autoRemote === true,
                        o.principal.autoRemote !== true,
                    );
                }
            }
            const selected =
                o.requestedWorkspace ??
                attached ??
                (o.resolvedInstance === o.activeInstance || !o.resolvedInstance
                    ? o.activeWorkspace
                    : undefined) ??
                (o.principal.audience === "native" &&
                o.workingDirectory &&
                o.resolvedInstance &&
                isLocalInstance(o.resolvedInstance)
                    ? o.workingDirectory
                    : undefined);
            if (
                o.principal.audience === "model" &&
                o.resolvedInstance &&
                securityMode(o.resolvedInstance) === "workspace"
            ) {
                if (!attached) {
                    if (selected !== undefined) {
                        throw invalidTarget(
                            `Instance ${o.resolvedInstance} enforces security.mode="workspace" and has no attached workspace in this Context.`,
                            {
                                instance: o.resolvedInstance,
                                requestedWorkspace: selected,
                                securityMode: "workspace",
                            },
                        );
                    }
                } else if (
                    selected &&
                    normalizeWorkspacePath(selected) !== normalizeWorkspacePath(attached)
                ) {
                    throw invalidTarget(
                        `Instance ${o.resolvedInstance} enforces security.mode="workspace"; Code Mode cannot switch workspace outside its attached root (${attached}). Use paths or cwd relative to the attached workspace instead.`,
                        {
                            attachedWorkspace: attached,
                            instance: o.resolvedInstance,
                            requestedWorkspace: selected,
                            securityMode: "workspace",
                        },
                    );
                }
            }
            return selected;
        },

        createModelInstanceTargetResolver(
            principal: CodeExecutionPrincipal,
            active: string | undefined,
            activeWorkspace: string | undefined,
            signal: AbortSignal,
        ): NonNullable<CodeMethodInvocationContext["resolveInstanceTarget"]> {
            return async (target, opts) => {
                if (target === "host" || !active) return undefined;
                if (target === "current" || target === active) {
                    const ok = await assertAvailable(principal.ctxId, active).then(
                        () => true,
                        () => false,
                    );
                    return ok
                        ? {
                              instance: active,
                              ...(activeWorkspace ? { workspace: activeWorkspace } : {}),
                          }
                        : undefined;
                }
                const resolved = await resolveRemote(
                    principal.autoRemote,
                    principal.ctxId,
                    active,
                    "soft",
                    target,
                );
                if (!resolved) return undefined;
                if (principal.ctxId && contexts) {
                    const env = await contexts.registry.resolveEnvironment(
                        principal.ctxId,
                        resolved,
                    );
                    const ws =
                        env?.workspace ??
                        (opts?.autoAttach && principal.autoRemote === true && resolved !== active
                            ? await resolveRemoteWorkspace(
                                  principal.ctxId,
                                  active,
                                  resolved,
                                  signal,
                                  true,
                                  false,
                              )
                            : undefined);
                    if (ws) return { instance: resolved, workspace: ws };
                }
                return { instance: resolved };
            };
        },

        async resolveObservedInstance(
            input: Record<string, JsonValue>,
            ctx: CodeMethodInvocationContext,
        ): Promise<{ label: string; name: string }> {
            const handle =
                typeof input.handle === "string" && input.handle ? input.handle : undefined;
            const name = typeof input.name === "string" && input.name ? input.name : undefined;
            if (ctx.audience === "native") {
                if (name) return { label: name, name };
                throw new TypeError('Missing required string field "name".');
            }
            const entry = ctx.entryInstance ?? ctx.instance;
            const currentLabel =
                handle === "current"
                    ? "current"
                    : !handle && (name === undefined || name === "current" || name === entry)
                      ? ctx.autoRemote === true
                          ? entry
                          : "current"
                      : undefined;
            if (currentLabel && entry) {
                await assertAvailable(ctx.ctxId, entry);
                return { label: currentLabel, name: entry };
            }
            if (handle) {
                return {
                    label: handle,
                    name: (await resolveRemote(false, ctx.ctxId, entry, "handleOnly", handle))!,
                };
            }
            if (name && ctx.autoRemote === true) {
                assertRemoteAllowed(entry, name);
                await assertAvailable(ctx.ctxId, name);
                return { label: name, name };
            }
            throw new Error(
                "In model Code Mode, non-current instances must be referenced by an opaque handle from devshell.instance.list().",
            );
        },
    };
}
