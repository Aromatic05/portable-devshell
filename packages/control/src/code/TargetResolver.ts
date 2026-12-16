import { posix as posixPath, win32 as win32Path } from "node:path";
import {
    contextErrorCodes, controlErrorCodes, createRemoteError, hasRemoteInstanceAccess,
    isRemoteInstanceAllowed, statelessMcpContextId, type ControlConfig, type JsonValue,
} from "@portable-devshell/shared";

import type { ContextApi } from "../context/Api.js";
import type { InstanceRegistry } from "../instance/Api.js";
import type { CodeExecutionPrincipal, CodeInstanceTargetResolution, CodeMethodInvocationContext } from "./Api.js";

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

const invalidTarget = (message: string, details: Record<string, JsonValue>) =>
    createRemoteError({ code: controlErrorCodes.invalidTarget, details, message, retryable: false });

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
        if (entryInstance === undefined || (this.#instances === undefined && this.#config === undefined)) return undefined;
        const fromRegistry = this.#instances?.get(entryInstance)?.config.remoteAcl;
        if (fromRegistry !== undefined) return fromRegistry;
        const configured = this.#findConfigured(entryInstance);
        if (configured === undefined || !configured.enabled) return [];
        if (this.#instances !== undefined && this.#instances.list().length > 0) return [];
        return configured.security.remote;
    }

    hasRemoteAccess(entryInstance: string | undefined): boolean {
        return hasRemoteInstanceAccess(this.entryRemoteAcl(entryInstance));
    }

    isRemoteAllowed(entryInstance: string | undefined, targetInstance: string): boolean {
        return entryInstance === undefined || isRemoteInstanceAllowed(entryInstance, targetInstance, this.entryRemoteAcl(entryInstance));
    }

    assertRemoteAllowed(entryInstance: string | undefined, targetInstance: string): void {
        if (entryInstance === undefined || this.isRemoteAllowed(entryInstance, targetInstance)) return;
        throw invalidTarget(`Instance ${targetInstance} is not accessible from ${entryInstance}.`, {
            entryInstance,
            instance: targetInstance,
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
        const { ctxId } = principal;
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
            await this.#assertAvailable(principal.ctxId, principal.instance);
            return principal.instance;
        }
        return (await this.#resolveTarget(principal.autoRemote, principal.ctxId, activeInstance, "strict", requested))!;
    }

    async revalidateResolvedInstance(
        principal: CodeExecutionPrincipal,
        activeInstance: string | undefined,
        canonicalInstance: string,
    ): Promise<void> {
        if (principal.audience === "native") return;
        if ((this.#instances !== undefined || this.#config !== undefined) && !this.#hasActiveRuntimeInstance(canonicalInstance)) {
            throw invalidTarget(`Instance ${canonicalInstance} is unavailable.`, { instance: canonicalInstance });
        }
        if (canonicalInstance !== activeInstance) this.assertRemoteAllowed(activeInstance, canonicalInstance);
        await this.#assertAvailable(principal.ctxId, canonicalInstance);
        if (
            canonicalInstance !== activeInstance &&
            principal.ctxId !== undefined &&
            this.#contexts !== undefined &&
            principal.autoRemote !== true &&
            (await this.#contexts.registry.resolveEnvironment(principal.ctxId, canonicalInstance)) === undefined
        ) {
            throw invalidTarget(
                `No workspace is attached to remote instance ${canonicalInstance} in the current Context.`,
                { instance: canonicalInstance },
            );
        }
    }

    async resolveTargetWorkspace(options: ResolveTargetWorkspaceOptions): Promise<string | undefined> {
        const { activeInstance, activeWorkspace, principal, requestedWorkspace, resolvedInstance, signal, workingDirectory } = options;
        if (principal.toolCtxId === statelessMcpContextId && requestedWorkspace !== undefined && !isAbsoluteWorkerPath(requestedWorkspace)) {
            throw new TypeError("code_eval workspace must be an absolute path.");
        }
        let attached: string | undefined;
        if (principal.audience === "model" && resolvedInstance !== undefined) {
            if (resolvedInstance === activeInstance) {
                attached = activeWorkspace;
            } else if (activeInstance !== undefined && principal.ctxId !== undefined) {
                if (principal.autoRemote === true && this.#contexts?.environment.attachAutoRemote !== undefined) {
                    attached = (await this.#contexts.environment.attachAutoRemote(principal.ctxId, activeInstance, resolvedInstance, signal)).workspace;
                } else if (principal.autoRemote !== true && this.#contexts?.registry.resolveEnvironment !== undefined) {
                    const env = await this.#contexts.registry.resolveEnvironment(principal.ctxId, resolvedInstance);
                    if (env?.workspace === undefined) {
                        throw createRemoteError({
                            code: contextErrorCodes.workspaceRequired,
                            details: { ctxId: principal.ctxId, instance: resolvedInstance },
                            message: "No workspace is attached to this remote instance for the current Context. Attach it with environ_remote command='attach' and an absolute workspace first.",
                            retryable: false,
                        });
                    }
                    attached = env.workspace;
                }
            }
        }
        const selected =
            requestedWorkspace ??
            attached ??
            (resolvedInstance === activeInstance || resolvedInstance === undefined ? activeWorkspace : undefined) ??
            (principal.audience === "native" && workingDirectory !== undefined && resolvedInstance !== undefined && this.isLocalInstance(resolvedInstance)
                ? workingDirectory
                : undefined);

        if (
            principal.audience === "model" &&
            resolvedInstance !== undefined &&
            attached !== undefined &&
            selected !== undefined &&
            this.#securityMode(resolvedInstance) === "workspace" &&
            normalizeWorkspaceComparisonPath(selected) !== normalizeWorkspaceComparisonPath(attached)
        ) {
            throw invalidTarget(
                `Instance ${resolvedInstance} enforces security.mode="workspace"; Code Mode cannot switch workspace outside its attached root (${attached}). Use paths or cwd relative to the attached workspace instead.`,
                { attachedWorkspace: attached, instance: resolvedInstance, requestedWorkspace: selected, securityMode: "workspace" },
            );
        }
        return selected;
    }

    createModelInstanceTargetResolver(
        principal: CodeExecutionPrincipal,
        activeInstance: string | undefined,
        activeWorkspace: string | undefined,
        signal: AbortSignal,
    ): NonNullable<CodeMethodInvocationContext["resolveInstanceTarget"]> {
        return async (target: string, resolveOptions?: { autoAttach?: boolean }): Promise<CodeInstanceTargetResolution | undefined> => {
            if (target === "host" || activeInstance === undefined) return undefined;
            const autoAttach = resolveOptions?.autoAttach === true;
            if (target === "current" || target === activeInstance) {
                if (!(await this.#tryAssertAvailable(principal.ctxId, activeInstance))) return undefined;
                return { instance: activeInstance, ...(activeWorkspace === undefined ? {} : { workspace: activeWorkspace }) };
            }
            const resolved = await this.#resolveTarget(principal.autoRemote, principal.ctxId, activeInstance, "soft", target);
            if (resolved === undefined) return undefined;
            if (principal.ctxId !== undefined && this.#contexts !== undefined) {
                const env = await this.#contexts.registry.resolveEnvironment(principal.ctxId, resolved);
                if (env?.workspace !== undefined) return { instance: resolved, workspace: env.workspace };
                if (autoAttach) {
                    if (principal.autoRemote !== true) return undefined;
                    if (resolved !== activeInstance && this.#contexts.environment.attachAutoRemote !== undefined) {
                        const attached = await this.#contexts.environment.attachAutoRemote(principal.ctxId, activeInstance, resolved, signal);
                        return { instance: resolved, ...(attached.workspace === undefined ? {} : { workspace: attached.workspace }) };
                    }
                }
            }
            return { instance: resolved };
        };
    }

    async resolveObservedInstance(
        input: Record<string, JsonValue>,
        context: CodeMethodInvocationContext,
    ): Promise<{ label: string; name: string }> {
        const handle = typeof input.handle === "string" && input.handle.length > 0 ? input.handle : undefined;
        const name = typeof input.name === "string" && input.name.length > 0 ? input.name : undefined;
        if (context.audience === "native") {
            if (name !== undefined) return { label: name, name };
            throw new TypeError('Missing required string field "name".');
        }
        const entry = (context as { readonly entryInstance?: string }).entryInstance ?? context.instance;
        if (handle !== undefined) {
            if (handle === "current" && entry !== undefined) {
                await this.#assertAvailable(context.ctxId, entry);
                return { label: "current", name: entry };
            }
            return { label: handle, name: (await this.#resolveTarget(false, context.ctxId, entry, "handleOnly", handle))! };
        }
        if ((name === undefined || name === "current" || name === entry) && entry !== undefined) {
            await this.#assertAvailable(context.ctxId, entry);
            return { label: context.autoRemote === true ? entry : "current", name: entry };
        }
        if (name !== undefined && context.autoRemote === true) {
            this.assertRemoteAllowed(entry, name);
            await this.#assertAvailable(context.ctxId, name);
            return { label: name, name };
        }
        throw new Error("In model Code Mode, non-current instances must be referenced by an opaque handle from devshell.instance.list().");
    }

    isLocalInstance(name: string): boolean {
        return (this.#instances?.get(name)?.config.provider ?? this.#findConfigured(name)?.provider) === "local";
    }

    async #resolveTarget(
        autoRemote: boolean | undefined,
        ctxId: string | undefined,
        entryInstance: string | undefined,
        mode: "handleOnly" | "soft" | "strict",
        target: string,
    ): Promise<string | undefined> {
        const hasCtx = ctxId !== undefined && this.#contexts !== undefined;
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
                resolved = await this.#contexts!.registry.resolveRemoteInstanceHandle(ctxId!, target);
            } catch (err) {
                if (mode !== "soft") throw err;
                if (this.#hasInstance(target)) resolved = target;
            }
        } else if (this.#hasInstance(target)) {
            resolved = target;
        } else if (hasCtx) {
            try {
                resolved = await this.#contexts!.registry.resolveRemoteInstanceHandle(ctxId!, target);
            } catch { /* not an opaque handle in this Context */ }
        }

        if (mode === "soft") {
            if (resolved === undefined || resolved === "host" || !this.isRemoteAllowed(entryInstance, resolved)) return undefined;
            return (await this.#tryAssertAvailable(ctxId, resolved)) ? resolved : undefined;
        }
        if (resolved === undefined) {
            this.assertRemoteAllowed(entryInstance, target);
            throw invalidTarget(`Instance ${target} is unavailable.`, { instance: target });
        }
        this.assertRemoteAllowed(entryInstance, resolved);
        await this.#assertAvailable(ctxId, resolved);
        return resolved;
    }

    #findConfigured = (name: string) => this.#config?.().instances.find((item) => item.name === name);
    #hasInstance = (name: string) => this.#instances?.get(name) !== undefined || this.#findConfigured(name) !== undefined;
    #securityMode = (name: string) => this.#instances?.get(name)?.config.securityMode ?? this.#findConfigured(name)?.security.mode;

    #hasActiveRuntimeInstance(name: string): boolean {
        const configured = this.#findConfigured(name);
        if (configured !== undefined && !configured.enabled) return false;
        return this.#instances !== undefined ? this.#instances.get(name) !== undefined : configured !== undefined;
    }

    async #assertAvailable(ctxId: string | undefined, instanceName: string): Promise<void> {
        if (ctxId !== undefined && this.#contexts !== undefined) {
            await this.#contexts.registry.assertInstanceAvailable(ctxId, instanceName);
        }
    }

    async #tryAssertAvailable(ctxId: string | undefined, instanceName: string): Promise<boolean> {
        try { await this.#assertAvailable(ctxId, instanceName); return true; } catch { return false; }
    }
}

export function isAbsoluteWorkerPath(value: string): boolean {
    return !value.includes("\0") && (value.startsWith("/") || /^[a-zA-Z]:[\\/]/u.test(value) || value.startsWith("\\\\"));
}

export function normalizeWorkspaceComparisonPath(value: string): string {
    const trimmed = value.trim();
    if (/^[A-Za-z]:[\\/]/u.test(trimmed) || trimmed.startsWith("\\\\")) {
        const normalized = win32Path.normalize(trimmed).replaceAll("\\", "/").replace(/\/+$/u, "");
        return /^[A-Za-z]:$/u.test(normalized) ? `${normalized.toLowerCase()}/` : normalized.toLowerCase();
    }
    const normalized = posixPath.normalize(trimmed);
    return normalized.length > 1 ? normalized.replace(/\/+$/u, "") : normalized;
}
