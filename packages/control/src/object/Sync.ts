import {
    deriveLegacyInstanceUuid,
    resolveRemoteInstanceAcl,
    type ControlInstanceConfig,
} from "@portable-devshell/shared";

import type { ObjectCoreRuntime } from "./Api.js";
import type {
    DevObjectStatus,
    InstanceObjectRecord,
    ObjectDefinition,
} from "./Types.js";

export const BUILTIN_CONTROL_INSTANCES_DEFINITION: ObjectDefinition =
    Object.freeze({
        id: "control.instances",
        kind: "control",
        methods: Object.freeze([
            Object.freeze({ mutating: true, name: "create", visibility: "caller" }),
            Object.freeze({ mutating: true, name: "delete", visibility: "caller" }),
            Object.freeze({ mutating: true, name: "disable", visibility: "caller" }),
            Object.freeze({ mutating: true, name: "enable", visibility: "caller" }),
            Object.freeze({ name: "list", visibility: "caller" }),
            Object.freeze({ name: "logs", visibility: "caller" }),
            Object.freeze({ mutating: true, name: "rename", visibility: "caller" }),
            Object.freeze({ name: "status", visibility: "caller" }),
            Object.freeze({ mutating: true, name: "update", visibility: "caller" }),
        ]),
        scope: "control",
    });

export const BUILTIN_CONTEXT_DEFINITION: ObjectDefinition = Object.freeze({
    id: "context",
    kind: "context",
    methods: Object.freeze([
        Object.freeze({ name: "info", visibility: "caller" }),
        Object.freeze({ mutating: true, name: "attach", visibility: "context" }),
        Object.freeze({ mutating: true, name: "mask", visibility: "context" }),
    ]),
    scope: "context",
});

export interface SyncObjectCoreInstanceInput {
    readonly controlInstances?: readonly string[];
    readonly enabled: boolean;
    readonly id: string;
    readonly name: string;
    readonly provider: InstanceObjectRecord["provider"];
    readonly remoteAcl: readonly string[];
    readonly status?: DevObjectStatus;
}

export interface SyncObjectCoreContextInput {
    readonly ctxId: string;
    readonly entryInstance: string;
    readonly maskedInstances?: readonly string[];
    readonly status: "active" | "disabled" | "expired";
}

export function resolveConfiguredInstanceObjectId(
    instance: Pick<ControlInstanceConfig, "id" | "name">,
): string {
    return instance.id ?? deriveLegacyInstanceUuid(instance.name);
}

export function registerBuiltInObjectCoreDefinitions(core: ObjectCoreRuntime): void {
    if (core.registry.getDefinition("control.instances") === undefined) {
        core.registry.registerDefinition(BUILTIN_CONTROL_INSTANCES_DEFINITION);
    }
    if (core.registry.getDefinition("context") === undefined) {
        core.registry.registerDefinition(BUILTIN_CONTEXT_DEFINITION);
    }
    if (core.registry.getControlObject("instances") === undefined) {
        core.registry.upsertControlObject("instances", "control.instances");
    }
}

export function syncObjectCoreInstances(
    core: ObjectCoreRuntime,
    instances: readonly SyncObjectCoreInstanceInput[],
): void {
    const nextIds = new Set<string>(instances.map((instance) => instance.id));

    // Phase 1: Remove instances no longer present in the snapshot FIRST so
    // same-name different-UUID replacements never collide on the outgoing name.
    for (const existing of core.registry.listInstances()) {
        if (!nextIds.has(existing.id)) {
            core.registry.removeInstance(existing.id);
        }
    }

    // Phase 2: Park any surviving instance whose outgoing name is claimed by a
    // different instance (surviving or newly added) in the new snapshot.
    const nextOwnerByName = new Map<string, string>(
        instances.map((instance) => [instance.name, instance.id]),
    );
    for (const instance of instances) {
        const existing = core.registry.getInstanceById(instance.id);
        if (existing === undefined || existing.name === instance.name) {
            continue;
        }
        const nextOwner = nextOwnerByName.get(existing.name);
        if (nextOwner !== undefined && nextOwner !== existing.id) {
            let tempName = `__sync_swap_${existing.id}`;
            let suffix = 0;
            while (
                core.registry.getInstanceByName(tempName) !== undefined ||
                nextOwnerByName.has(tempName)
            ) {
                suffix += 1;
                tempName = `__sync_swap_${existing.id}_${suffix}`;
            }
            core.registry.renameInstance(existing.id, tempName);
        }
    }

    // Phase 3: Upsert all instances with their authoritative status and policy.
    for (const instance of instances) {
        const existing = core.registry.getInstanceById(instance.id);
        if (existing !== undefined && existing.name !== instance.name) {
            core.registry.renameInstance(instance.id, instance.name);
        }
        core.registry.upsertInstance({
            ...(instance.controlInstances !== undefined &&
            instance.controlInstances.length > 0
                ? { controlMounts: { instances: [...instance.controlInstances] } }
                : {}),
            enabled: instance.enabled,
            id: instance.id,
            name: instance.name,
            provider: instance.provider,
            remoteAcl: [...instance.remoteAcl],
            ...(instance.status === undefined ? {} : { status: instance.status }),
        });
    }
}

export function syncObjectCoreConfiguredInstances(
    core: ObjectCoreRuntime,
    configured: readonly ControlInstanceConfig[],
    resolveControlInstances?: (
        instance: ControlInstanceConfig,
    ) => readonly string[],
    resolveStatus?: (instance: ControlInstanceConfig) => DevObjectStatus,
): void {
    syncObjectCoreInstances(
        core,
        configured.map((instance) => ({
            ...(resolveControlInstances === undefined
                ? {}
                : { controlInstances: resolveControlInstances(instance) }),
            enabled: instance.enabled,
            id: resolveConfiguredInstanceObjectId(instance),
            name: instance.name,
            provider: instance.provider,
            remoteAcl: resolveRemoteInstanceAcl(instance.security.remote),
            ...(resolveStatus === undefined
                ? {}
                : { status: resolveStatus(instance) }),
        })),
    );
}

export function syncObjectCoreContexts(
    core: ObjectCoreRuntime,
    contexts: readonly SyncObjectCoreContextInput[],
): void {
    const activeIds = new Set<string>();
    for (const ctx of contexts) {
        const entry = core.registry.getInstanceByName(ctx.entryInstance);
        if (entry === undefined) continue;
        activeIds.add(ctx.ctxId);
        const mappedStatus: DevObjectStatus =
            ctx.status === "expired" ? "stopped" : ctx.status;
        const existing = core.registry.getContext(ctx.ctxId);
        if (existing === undefined) {
            core.registry.upsertContext({
                ctxId: ctx.ctxId,
                entryInstanceId: entry.id,
                status: mappedStatus,
            });
        } else if (
            existing.entryInstanceId === entry.id &&
            existing.status !== mappedStatus
        ) {
            core.registry.upsertContext({
                ctxId: ctx.ctxId,
                entryInstanceId: entry.id,
                status: mappedStatus,
            });
        }
        if (ctx.maskedInstances !== undefined && ctx.status === "active") {
            for (const maskedName of ctx.maskedInstances) {
                const target = core.registry.getInstanceByName(maskedName);
                if (target !== undefined) {
                    core.projection.maskInstance(ctx.ctxId, target.id);
                }
            }
        }
    }
    for (const existing of core.registry.listContexts()) {
        if (existing.stateless) continue;
        if (!activeIds.has(existing.ctxId)) {
            core.registry.removeContext(existing.ctxId);
        }
    }
}
