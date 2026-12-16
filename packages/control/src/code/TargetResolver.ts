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

export interface TargetResolverOptions {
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

export class TargetResolver {
    readonly #config?: () => ControlConfig;
    readonly #contexts?: ContextApi;
    readonly #instances?: InstanceRegistry;

    constructor(options: TargetResolverOptions = {}) {
        this.#config = options.config;
        this.#contexts = options.contexts;
        this.#instances = options.instances;
    }

    entryRemoteAcl(entryInstance: string | undefined): readonly string[] | undefined {
        if (entryInstance === undefined) return undefined;
        if (this.#instances === undefined && this.#config === undefined) {
            return undefined;
        }
        const fromRegistry = this.#instances?.get(entryInstance)?.config.remoteAcl;
        if (fromRegistry !== undefined) return fromRegistry;
        const configured = this.#config?.().instances.find(
            (item) => item.name === entryInstance,
        );
        if (configured !== undefined) {
            if (!configured.enabled) return [];
            if (
                this.#instances !== undefined &&
                this.#instances.list().length > 0
            ) {
                return [];
            }
            return configured.security.remote;
        }
        return [];
    }

    hasRemoteAccess(entryInstance: string | undefined): boolean {
        return hasRemoteInstanceAccess(this.entryRemoteAcl(entryInstance));
    }

    isRemoteAllowed(
        entryInstance: string | undefined,
        targetInstance: string,
    ): boolean {
        if (entryInstance === undefined) return true;
        return isRemoteInstanceAllowed(
            entryInstance,
            targetInstance,
            this.entryRemoteAcl(entryInstance),
        );
    }

    assertRemoteAllowed(
        entryInstance: string | undefined,
        targetInstance: string,
    ): void {
        if (entryInstance === undefined) return;
        if (this.isRemoteAllowed(entryInstance, targetInstance)) return;
        throw createRemoteError({
            code: controlErrorCodes.invalidTarget,
            details: { entryInstance, instance: targetInstance },
            message: `Instance ${targetInstance} is not accessible from ${entryInstance}.`,
            retryable: false,
        });
    }

    resolveCatalogInstance(
        principal: CodeExecutionPrincipal,
        activeInstance: string | undefined,
        label: string | undefined,
    ): string | undefined {
        if (label === undefined) return activeInstance;
        if (principal.audience === "native") return label;
        if (label === "current" || (principal.autoRemote === true && label === activeInstance)) return activeInstance;
        const ctxId = principal.ctxId;
        if (principal.autoRemote === true && this.#hasInstance(label)) {
            this.assertRemoteAllowed(activeInstance, label);
            if (ctxId !== undefined) this.#contexts?.registry.visibleInstance(ctxId, { name: label });
            return label;
        }
        if (ctxId === undefined || this.#contexts === undefined) {
            this.assertRemoteAllowed(activeInstance, label);
            throw new Error(`Instance ${label} is unavailable.`);
        }
        const instance = this.#contexts.registry.visibleInstance(ctxId, { handle: label });
        this.assertRemoteAllowed(activeInstance, instance);
        return instance;
    }

    async resolveTargetInstance(
        principal: CodeExecutionPrincipal,
        activeInstance: string | undefined,
        requested: string | undefined,
    ): Promise<string | undefined> {
        if (requested === undefined) return activeInstance;
        if (principal.audience === "native") return requested;
        if (
            (requested === "current" || (principal.autoRemote === true && requested === principal.instance)) &&
            principal.instance !== undefined
        ) {
            await this.#assertInstanceAvailable(principal.ctxId, principal.instance);
            return principal.instance;
        }
        if (principal.autoRemote === true) {
            if (this.#hasInstance(requested)) {
                this.assertRemoteAllowed(activeInstance, requested);
                await this.#assertInstanceAvailable(principal.ctxId, requested);
                return requested;
            }
            if (principal.ctxId !== undefined && this.#contexts !== undefined) {
                let resolved: string | undefined;
                try {
                    resolved = await this.#contexts.registry.resolveRemoteInstanceHandle(
                        principal.ctxId,
                        requested,
                    );
                } catch {
                    // Requested target is not an opaque handle in this Context.
                }
                if (resolved !== undefined) {
                    this.assertRemoteAllowed(activeInstance, resolved);
                    await this.#contexts.registry.assertInstanceAvailable(
                        principal.ctxId,
                        resolved,
                    );
                    return resolved;
                }
            }
            this.assertRemoteAllowed(activeInstance, requested);
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                details: { instance: requested },
                message: `Instance ${requested} is unavailable.`,
                retryable: false,
            });
        }
        if (principal.ctxId === undefined || this.#contexts === undefined) {
            throw new Error(
                "Model Code Mode cannot resolve remote instances without an active Context.",
            );
        }
        const resolved =
            await this.#contexts.registry.resolveRemoteInstanceHandle(
                principal.ctxId,
                requested,
            );
        this.assertRemoteAllowed(activeInstance, resolved);
        await this.#contexts.registry.assertInstanceAvailable(
            principal.ctxId,
            resolved,
        );
        return resolved;
    }

    async revalidateResolvedInstance(
        principal: CodeExecutionPrincipal,
        activeInstance: string | undefined,
        canonicalInstance: string,
    ): Promise<void> {
        if (principal.audience === "native") return;
        if (
            (this.#instances !== undefined || this.#config !== undefined) &&
            !this.#hasActiveRuntimeInstance(canonicalInstance)
        ) {
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                details: { instance: canonicalInstance },
                message: `Instance ${canonicalInstance} is unavailable.`,
                retryable: false,
            });
        }
        if (canonicalInstance === activeInstance) {
            await this.#assertInstanceAvailable(
                principal.ctxId,
                canonicalInstance,
            );
            return;
        }
        this.assertRemoteAllowed(activeInstance, canonicalInstance);
        if (principal.ctxId !== undefined && this.#contexts !== undefined) {
            await this.#contexts.registry.assertInstanceAvailable(
                principal.ctxId,
                canonicalInstance,
            );
            if (principal.autoRemote !== true) {
                const env = await this.#contexts.registry.resolveEnvironment(
                    principal.ctxId,
                    canonicalInstance,
                );
                if (env === undefined) {
                    throw createRemoteError({
                        code: controlErrorCodes.invalidTarget,
                        details: { instance: canonicalInstance },
                        message: `No workspace is attached to remote instance ${canonicalInstance} in the current Context.`,
                        retryable: false,
                    });
                }
            }
        }
    }

    async resolveTargetWorkspace(
        options: ResolveTargetWorkspaceOptions,
    ): Promise<string | undefined> {
        const {
            activeInstance,
            activeWorkspace,
            principal,
            requestedWorkspace,
            resolvedInstance,
            signal,
            workingDirectory,
        } = options;

        if (principal.toolCtxId === statelessMcpContextId && requestedWorkspace !== undefined &&
            !isAbsoluteWorkerPath(requestedWorkspace)) {
            throw new TypeError("code_eval workspace must be an absolute path.");
        }
        let attachedWorkspace: string | undefined;
        if (principal.audience === "model" && resolvedInstance !== undefined) {
            if (resolvedInstance === activeInstance) {
                attachedWorkspace = activeWorkspace;
            } else if (
                activeInstance !== undefined &&
                principal.autoRemote === true &&
                principal.ctxId !== undefined &&
                this.#contexts?.environment.attachAutoRemote !== undefined
            ) {
                const attached =
                    await this.#contexts.environment.attachAutoRemote(
                        principal.ctxId,
                        activeInstance,
                        resolvedInstance,
                        signal,
                    );
                attachedWorkspace = attached.workspace;
            } else if (
                activeInstance !== undefined &&
                principal.autoRemote !== true &&
                principal.ctxId !== undefined &&
                this.#contexts?.registry.resolveEnvironment !== undefined
            ) {
                const existing =
                    await this.#contexts.registry.resolveEnvironment(
                        principal.ctxId,
                        resolvedInstance,
                    );
                if (existing?.workspace === undefined) {
                    throw createRemoteError({
                        code: contextErrorCodes.workspaceRequired,
                        details: {
                            ctxId: principal.ctxId,
                            instance: resolvedInstance,
                        },
                        message:
                            "No workspace is attached to this remote instance for the current Context. Attach it with environ_remote command='attach' and an absolute workspace first.",
                        retryable: false,
                    });
                }
                attachedWorkspace = existing.workspace;
            }
        }

        const selectedWorkspace =
            requestedWorkspace ??
            attachedWorkspace ??
            (resolvedInstance === activeInstance ||
            resolvedInstance === undefined
                ? activeWorkspace
                : undefined) ??
            (principal.audience === "native" &&
            workingDirectory !== undefined &&
            resolvedInstance !== undefined &&
            this.isLocalInstance(resolvedInstance)
                ? workingDirectory
                : undefined);

        if (
            principal.audience === "model" &&
            resolvedInstance !== undefined &&
            attachedWorkspace !== undefined &&
            selectedWorkspace !== undefined
        ) {
            const securityMode = this.#securityMode(resolvedInstance);
            if (
                securityMode === "workspace" &&
                normalizeWorkspaceComparisonPath(selectedWorkspace) !==
                    normalizeWorkspaceComparisonPath(attachedWorkspace)
            ) {
                throw createRemoteError({
                    code: controlErrorCodes.invalidTarget,
                    details: {
                        attachedWorkspace,
                        instance: resolvedInstance,
                        requestedWorkspace: selectedWorkspace,
                        securityMode: "workspace",
                    },
                    message: `Instance ${resolvedInstance} enforces security.mode="workspace"; Code Mode cannot switch workspace outside its attached root (${attachedWorkspace}). Use paths or cwd relative to the attached workspace instead.`,
                    retryable: false,
                });
            }
        }
        return selectedWorkspace;
    }

    createModelInstanceTargetResolver(
        principal: CodeExecutionPrincipal,
        activeInstance: string | undefined,
        activeWorkspace: string | undefined,
        signal: AbortSignal,
    ): NonNullable<CodeMethodInvocationContext["resolveInstanceTarget"]> {
        return async (
            target: string,
            resolveOptions?: { autoAttach?: boolean },
        ): Promise<CodeInstanceTargetResolution | undefined> => {
            if (target === "host" || activeInstance === undefined) {
                return undefined;
            }
            const autoAttach = resolveOptions?.autoAttach === true;
            if (target === "current" || target === activeInstance) {
                if (
                    !(await this.#tryAssertInstanceAvailable(
                        principal.ctxId,
                        activeInstance,
                    ))
                ) {
                    return undefined;
                }
                return {
                    instance: activeInstance,
                    ...(activeWorkspace === undefined
                        ? {}
                        : { workspace: activeWorkspace }),
                };
            }
            if (principal.autoRemote === true) {
                let resolvedName: string | undefined;
                if (this.#hasInstance(target)) {
                    resolvedName = target;
                } else if (
                    principal.ctxId !== undefined &&
                    this.#contexts !== undefined
                ) {
                    try {
                        resolvedName =
                            await this.#contexts.registry.resolveRemoteInstanceHandle(
                                principal.ctxId,
                                target,
                            );
                    } catch {
                        return undefined;
                    }
                }
                if (resolvedName === undefined || resolvedName === "host") {
                    return undefined;
                }
                if (!this.isRemoteAllowed(activeInstance, resolvedName)) {
                    return undefined;
                }
                if (
                    principal.ctxId !== undefined &&
                    this.#contexts !== undefined
                ) {
                    if (
                        !(await this.#tryAssertInstanceAvailable(
                            principal.ctxId,
                            resolvedName,
                        ))
                    ) {
                        return undefined;
                    }
                    const existing =
                        await this.#contexts.registry.resolveEnvironment(
                            principal.ctxId,
                            resolvedName,
                        );
                    if (existing?.workspace !== undefined) {
                        return {
                            instance: resolvedName,
                            workspace: existing.workspace,
                        };
                    }
                    if (
                        autoAttach &&
                        resolvedName !== activeInstance &&
                        this.#contexts.environment.attachAutoRemote !==
                            undefined
                    ) {
                        const attached =
                            await this.#contexts.environment.attachAutoRemote(
                                principal.ctxId,
                                activeInstance,
                                resolvedName,
                                signal,
                            );
                        return {
                            instance: resolvedName,
                            ...(attached.workspace === undefined
                                ? {}
                                : { workspace: attached.workspace }),
                        };
                    }
                }
                return { instance: resolvedName };
            }
            if (principal.ctxId === undefined || this.#contexts === undefined) {
                return undefined;
            }
            let resolvedName: string | undefined;
            try {
                resolvedName =
                    await this.#contexts.registry.resolveRemoteInstanceHandle(
                        principal.ctxId,
                        target,
                    );
            } catch {
                if (this.#hasInstance(target)) {
                    resolvedName = target;
                }
            }
            if (resolvedName === undefined || resolvedName === "host") {
                return undefined;
            }
            if (!this.isRemoteAllowed(activeInstance, resolvedName)) {
                return undefined;
            }
            if (
                !(await this.#tryAssertInstanceAvailable(
                    principal.ctxId,
                    resolvedName,
                ))
            ) {
                return undefined;
            }
            const existing = await this.#contexts.registry.resolveEnvironment(
                principal.ctxId,
                resolvedName,
            );
            if (autoAttach && existing?.workspace === undefined) {
                return undefined;
            }
            return {
                instance: resolvedName,
                ...(existing?.workspace === undefined
                    ? {}
                    : { workspace: existing.workspace }),
            };
        };
    }

    async resolveObservedInstance(
        input: Record<string, JsonValue>,
        context: CodeMethodInvocationContext,
    ): Promise<{ label: string; name: string }> {
        const handle =
            typeof input.handle === "string" && input.handle.length > 0
                ? input.handle
                : undefined;
        const name =
            typeof input.name === "string" && input.name.length > 0
                ? input.name
                : undefined;
        if (context.audience === "native") {
            if (name !== undefined) return { label: name, name };
            throw new TypeError('Missing required string field "name".');
        }
        const entryInstance =
            (context as { readonly entryInstance?: string }).entryInstance ??
            context.instance;
        if (handle !== undefined) {
            if (handle === "current" && entryInstance !== undefined) {
                await this.#assertInstanceAvailable(
                    context.ctxId,
                    entryInstance,
                );
                return { label: "current", name: entryInstance };
            }
            if (context.ctxId === undefined || this.#contexts === undefined) {
                throw new Error(
                    "Model Code Mode cannot resolve remote instance handles without an active Context.",
                );
            }
            const resolved =
                await this.#contexts.registry.resolveRemoteInstanceHandle(
                    context.ctxId,
                    handle,
                );
            this.assertRemoteAllowed(entryInstance, resolved);
            await this.#contexts.registry.assertInstanceAvailable(
                context.ctxId,
                resolved,
            );
            return { label: handle, name: resolved };
        }
        if (
            name !== undefined &&
            (name === "current" || name === entryInstance) &&
            entryInstance !== undefined
        ) {
            await this.#assertInstanceAvailable(context.ctxId, entryInstance);
            return {
                label: context.autoRemote === true ? entryInstance : "current",
                name: entryInstance,
            };
        }
        if (name !== undefined && context.autoRemote === true) {
            this.assertRemoteAllowed(entryInstance, name);
            await this.#assertInstanceAvailable(context.ctxId, name);
            return { label: name, name };
        }
        if (name === undefined && entryInstance !== undefined) {
            await this.#assertInstanceAvailable(context.ctxId, entryInstance);
            return {
                label: context.autoRemote === true ? entryInstance : "current",
                name: entryInstance,
            };
        }
        throw new Error(
            "In model Code Mode, non-current instances must be referenced by an opaque handle from devshell.instance.list().",
        );
    }

    isLocalInstance(name: string): boolean {
        const fromRegistry = this.#instances?.get(name)?.config.provider;
        if (fromRegistry !== undefined) return fromRegistry === "local";
        return (
            this.#config?.().instances.find((item) => item.name === name)
                ?.provider === "local"
        );
    }

    #hasInstance(name: string): boolean {
        if (this.#instances?.get(name) !== undefined) return true;
        return (
            this.#config?.().instances.some((item) => item.name === name) === true
        );
    }

    #hasActiveRuntimeInstance(name: string): boolean {
        const configured = this.#config?.().instances.find(
            (item) => item.name === name,
        );
        if (configured !== undefined && !configured.enabled) {
            return false;
        }
        if (this.#instances !== undefined) {
            return this.#instances.get(name) !== undefined;
        }
        return configured !== undefined;
    }

    #securityMode(instanceName: string): string | undefined {
        const fromRegistry = this.#instances?.get(instanceName)?.config.securityMode;
        if (fromRegistry !== undefined) return fromRegistry;
        return this.#config?.().instances.find((item) => item.name === instanceName)
            ?.security.mode;
    }

    async #assertInstanceAvailable(
        ctxId: string | undefined,
        instanceName: string,
    ): Promise<void> {
        if (ctxId === undefined || this.#contexts === undefined) return;
        await this.#contexts.registry.assertInstanceAvailable(
            ctxId,
            instanceName,
        );
    }

    async #tryAssertInstanceAvailable(
        ctxId: string | undefined,
        instanceName: string,
    ): Promise<boolean> {
        if (ctxId === undefined || this.#contexts === undefined) return true;
        try {
            await this.#contexts.registry.assertInstanceAvailable(
                ctxId,
                instanceName,
            );
            return true;
        } catch {
            return false;
        }
    }
}

export function isAbsoluteWorkerPath(value: string): boolean {
    if (value.includes("\0")) return false;
    return (
        value.startsWith("/") ||
        /^[a-zA-Z]:[\\/]/u.test(value) ||
        value.startsWith("\\\\")
    );
}

export function normalizeWorkspaceComparisonPath(value: string): string {
    const trimmed = value.trim();
    if (/^[A-Za-z]:[\\/]/u.test(trimmed) || trimmed.startsWith("\\\\")) {
        const normalized = win32Path
            .normalize(trimmed)
            .replaceAll("\\", "/")
            .replace(/\/+$/u, "");
        return /^[A-Za-z]:$/u.test(normalized)
            ? `${normalized.toLowerCase()}/`
            : normalized.toLowerCase();
    }
    const normalized = posixPath.normalize(trimmed);
    return normalized.length > 1 ? normalized.replace(/\/+$/u, "") : normalized;
}
