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
import type { ContextApi } from "../context/Api.js";
import type { InstanceRegistry } from "../instance/Api.js";
import type {
    CodeExecutionPrincipal,
    CodeInstanceTargetResolution,
    CodeMethodInvocationContext,
} from "./Api.js";

export interface CodeTargetRoutingOptions {
    readonly config?: () => ControlConfig;
    readonly contexts?: ContextApi;
    readonly instances?: InstanceRegistry;
}

export interface ResolveTargetWorkspaceOptions {
    readonly activeInstance?: string;
    readonly activeWorkspace?: string;
    readonly principal: CodeExecutionPrincipal;
    readonly requestedWorkspace?: string;
    readonly resolvedInstance?: string;
    readonly signal: AbortSignal;
    readonly workingDirectory?: string;
}

export type CodeTargetRouting = ReturnType<typeof createCodeTargetRouting>;

const invalidTarget = (message: string, details: Record<string, JsonValue>) =>
    createRemoteError({
        code: controlErrorCodes.invalidTarget,
        details,
        message,
        retryable: false,
    });

export function isAbsoluteWorkerPath(value: string): boolean {
    return (
        !value.includes("\0") &&
        (value.startsWith("/") || /^[a-zA-Z]:[\\/]/u.test(value) || value.startsWith("\\\\"))
    );
}

function normalizeWorkspacePath(value: string): string {
    const trimmed = value.trim();
    if (/^[A-Za-z]:[\\/]/u.test(trimmed) || trimmed.startsWith("\\\\")) {
        const norm = win32Path.normalize(trimmed).replaceAll("\\", "/").replace(/\/+$/u, "");
        return /^[A-Za-z]:$/u.test(norm) ? `${norm.toLowerCase()}/` : norm.toLowerCase();
    }
    const norm = posixPath.normalize(trimmed);
    return norm.length > 1 ? norm.replace(/\/+$/u, "") : norm;
}

export function createCodeTargetRouting(options: CodeTargetRoutingOptions = {}) {
    const { config, contexts, instances } = options;
    const findConfigured = (name: string) =>
        config?.().instances.find((item) => item.name === name);
    const hasInstance = (name: string) =>
        instances?.get(name) !== undefined || findConfigured(name) !== undefined;
    const securityMode = (name: string) =>
        instances?.get(name)?.config.securityMode ?? findConfigured(name)?.security.mode;
    const isLocalInstance = (name: string) =>
        (instances?.get(name)?.config.provider ?? findConfigured(name)?.provider) === "local";

    const entryRemoteAcl = (entry?: string): readonly string[] | undefined => {
        if (entry === undefined || (instances === undefined && config === undefined))
            return undefined;
        const fromReg = instances?.get(entry)?.config.remoteAcl;
        if (fromReg !== undefined) return fromReg;
        const cfg = findConfigured(entry);
        if (!cfg?.enabled) return [];
        return instances !== undefined && instances.list().length > 0 ? [] : cfg.security.remote;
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
        if (ctxId !== undefined && contexts !== undefined)
            await contexts.registry.assertInstanceAvailable(ctxId, name);
    };

    const resolveTarget = async (
        autoRemote: boolean | undefined,
        ctxId: string | undefined,
        entry: string | undefined,
        mode: "handleOnly" | "soft" | "strict",
        target: string,
    ): Promise<string | undefined> => {
        const hasCtx = ctxId !== undefined && contexts !== undefined;
        let resolved: string | undefined;
        if (mode === "handleOnly" || autoRemote !== true) {
            if (!hasCtx) {
                if (mode === "soft") return undefined;
                throw new Error(
                    mode === "handleOnly"
                        ? "Model Code Mode cannot resolve remote instance handles without an active Context."
                        : "Model Code Mode cannot resolve remote instances without an active Context.",
                );
            }
            try {
                resolved = await contexts.registry.resolveRemoteInstanceHandle(ctxId, target);
            } catch (err) {
                if (mode !== "soft") throw err;
                if (hasInstance(target)) resolved = target;
            }
        } else if (hasInstance(target)) {
            resolved = target;
        } else if (hasCtx) {
            try {
                resolved = await contexts.registry.resolveRemoteInstanceHandle(ctxId, target);
            } catch {
                /* not a handle */
            }
        }
        if (mode === "soft") {
            if (!resolved || resolved === "host" || !isRemoteAllowed(entry, resolved))
                return undefined;
            try {
                await assertAvailable(ctxId, resolved);
                return resolved;
            } catch {
                return undefined;
            }
        }
        if (resolved === undefined) {
            assertRemoteAllowed(entry, target);
            throw invalidTarget(`Instance ${target} is unavailable.`, { instance: target });
        }
        assertRemoteAllowed(entry, resolved);
        await assertAvailable(ctxId, resolved);
        return resolved;
    };

    return {
        assertRemoteAllowed,
        entryRemoteAcl,
        hasRemoteAccess: (entry?: string) => hasRemoteInstanceAccess(entryRemoteAcl(entry)),
        isLocalInstance,
        isRemoteAllowed,

        resolveCatalogInstance(
            principal: CodeExecutionPrincipal,
            active: string | undefined,
            label: string | undefined,
        ): string | undefined {
            if (label === undefined) return active;
            if (principal.audience === "native") return label;
            if (label === "current" || (principal.autoRemote === true && label === active))
                return active;
            const { ctxId } = principal;
            if (principal.autoRemote === true && hasInstance(label)) {
                assertRemoteAllowed(active, label);
                if (ctxId !== undefined) contexts?.registry.visibleInstance(ctxId, { name: label });
                return label;
            }
            if (ctxId === undefined || contexts === undefined) {
                assertRemoteAllowed(active, label);
                throw new Error(`Instance ${label} is unavailable.`);
            }
            const inst = contexts.registry.visibleInstance(ctxId, { handle: label });
            assertRemoteAllowed(active, inst);
            return inst;
        },

        async resolveTargetInstance(
            principal: CodeExecutionPrincipal,
            active: string | undefined,
            requested: string | undefined,
        ): Promise<string | undefined> {
            if (requested === undefined) return active;
            if (principal.audience === "native") return requested;
            if (
                (requested === "current" ||
                    (principal.autoRemote === true && requested === principal.instance)) &&
                principal.instance !== undefined
            ) {
                await assertAvailable(principal.ctxId, principal.instance);
                return principal.instance;
            }
            return (await resolveTarget(
                principal.autoRemote,
                principal.ctxId,
                active,
                "strict",
                requested,
            ))!;
        },

        async revalidateResolvedInstance(
            principal: CodeExecutionPrincipal,
            active: string | undefined,
            canonical: string,
        ): Promise<void> {
            if (principal.audience === "native") return;
            const cfg = findConfigured(canonical);
            const activeRuntime =
                (cfg === undefined || cfg.enabled) &&
                (instances !== undefined
                    ? instances.get(canonical) !== undefined
                    : cfg !== undefined);
            if ((instances !== undefined || config !== undefined) && !activeRuntime) {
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
                (await contexts.registry.resolveEnvironment(principal.ctxId, canonical)) ===
                    undefined
            ) {
                throw invalidTarget(
                    `No workspace is attached to remote instance ${canonical} in the current Context.`,
                    { instance: canonical },
                );
            }
        },

        async resolveTargetWorkspace(
            o: ResolveTargetWorkspaceOptions,
        ): Promise<string | undefined> {
            if (
                o.principal.toolCtxId === statelessMcpContextId &&
                o.requestedWorkspace !== undefined &&
                !isAbsoluteWorkerPath(o.requestedWorkspace)
            ) {
                throw new TypeError("code_eval workspace must be an absolute path.");
            }
            let attached: string | undefined;
            if (o.principal.audience === "model" && o.resolvedInstance !== undefined) {
                if (o.resolvedInstance === o.activeInstance) attached = o.activeWorkspace;
                else if (o.activeInstance !== undefined && o.principal.ctxId !== undefined) {
                    if (o.principal.autoRemote === true && contexts?.environment.attachAutoRemote) {
                        attached = (
                            await contexts.environment.attachAutoRemote(
                                o.principal.ctxId,
                                o.activeInstance,
                                o.resolvedInstance,
                                o.signal,
                            )
                        ).workspace;
                    } else if (
                        o.principal.autoRemote !== true &&
                        contexts?.registry.resolveEnvironment
                    ) {
                        const env = await contexts.registry.resolveEnvironment(
                            o.principal.ctxId,
                            o.resolvedInstance,
                        );
                        if (env?.workspace === undefined) {
                            throw createRemoteError({
                                code: contextErrorCodes.workspaceRequired,
                                details: { ctxId: o.principal.ctxId, instance: o.resolvedInstance },
                                message:
                                    "No workspace is attached to this remote instance for the current Context. Attach it with environ_remote command='attach' and an absolute workspace first.",
                                retryable: false,
                            });
                        }
                        attached = env.workspace;
                    }
                }
            }
            const selected =
                o.requestedWorkspace ??
                attached ??
                (o.resolvedInstance === o.activeInstance || o.resolvedInstance === undefined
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
                attached &&
                selected &&
                securityMode(o.resolvedInstance) === "workspace" &&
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
            return selected;
        },

        createModelInstanceTargetResolver(
            principal: CodeExecutionPrincipal,
            active: string | undefined,
            activeWorkspace: string | undefined,
            signal: AbortSignal,
        ): NonNullable<CodeMethodInvocationContext["resolveInstanceTarget"]> {
            return async (
                target: string,
                opts?: { autoAttach?: boolean },
            ): Promise<CodeInstanceTargetResolution | undefined> => {
                if (target === "host" || active === undefined) return undefined;
                if (target === "current" || target === active) {
                    try {
                        await assertAvailable(principal.ctxId, active);
                    } catch {
                        return undefined;
                    }
                    return {
                        instance: active,
                        ...(activeWorkspace === undefined ? {} : { workspace: activeWorkspace }),
                    };
                }
                const resolved = await resolveTarget(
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
                    if (env?.workspace !== undefined)
                        return { instance: resolved, workspace: env.workspace };
                    if (
                        opts?.autoAttach &&
                        principal.autoRemote === true &&
                        resolved !== active &&
                        contexts.environment.attachAutoRemote
                    ) {
                        const attached = await contexts.environment.attachAutoRemote(
                            principal.ctxId,
                            active,
                            resolved,
                            signal,
                        );
                        return {
                            instance: resolved,
                            ...(attached.workspace === undefined
                                ? {}
                                : { workspace: attached.workspace }),
                        };
                    }
                }
                return { instance: resolved };
            };
        },

        async resolveObservedInstance(
            input: Record<string, JsonValue>,
            ctx: CodeMethodInvocationContext,
        ): Promise<{ label: string; name: string }> {
            const handle =
                typeof input.handle === "string" && input.handle.length > 0
                    ? input.handle
                    : undefined;
            const name =
                typeof input.name === "string" && input.name.length > 0 ? input.name : undefined;
            if (ctx.audience === "native") {
                if (name !== undefined) return { label: name, name };
                throw new TypeError('Missing required string field "name".');
            }
            const entry =
                (ctx as { readonly entryInstance?: string }).entryInstance ?? ctx.instance;
            if (handle !== undefined) {
                if (handle === "current" && entry !== undefined) {
                    await assertAvailable(ctx.ctxId, entry);
                    return { label: "current", name: entry };
                }
                return {
                    label: handle,
                    name: (await resolveTarget(false, ctx.ctxId, entry, "handleOnly", handle))!,
                };
            }
            if (
                (name === undefined || name === "current" || name === entry) &&
                entry !== undefined
            ) {
                await assertAvailable(ctx.ctxId, entry);
                return { label: ctx.autoRemote === true ? entry : "current", name: entry };
            }
            if (name !== undefined && ctx.autoRemote === true) {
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
