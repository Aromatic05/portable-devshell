import {
    deriveLegacyInstanceUuid,
    isInstanceExtensionEnabled,
    resolveRemoteInstanceAcl,
    type ControlInstanceConfig,
} from "@portable-devshell/shared";

import type { ObjectCoreRuntime } from "./Api.js";
import type { DevObjectStatus, InstanceObjectRecord, ObjectDefinition, ObjectMethodDescriptor } from "./Types.js";

const m = (name: string, visibility: ObjectMethodDescriptor["visibility"], mutating?: boolean): ObjectMethodDescriptor =>
    Object.freeze(mutating ? { mutating, name, visibility } : { name, visibility });

export const BUILTIN_CONTROL_INSTANCES_DEFINITION: ObjectDefinition = Object.freeze({
    id: "control.instances",
    kind: "control",
    methods: Object.freeze(
        ([
            ["create", true], ["delete", true], ["disable", true], ["enable", true],
            ["list", false], ["logs", false], ["rename", true], ["status", false], ["update", true],
        ] as const).map(([name, mutating]) => m(name, "caller", mutating)),
    ),
    scope: "control",
});

export const BUILTIN_CONTEXT_DEFINITION: ObjectDefinition = Object.freeze({
    id: "context",
    kind: "context",
    methods: Object.freeze([m("info", "caller"), m("attach", "context", true), m("mask", "context", true)]),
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

export interface SyncObjectCoreContextInput { readonly ctxId: string; readonly entryInstance: string; readonly maskedInstances?: readonly string[]; readonly status: "active" | "disabled" | "expired"; }
export interface SyncObjectCoreCapabilityInput { readonly capabilityId: string; readonly definition: ObjectDefinition; readonly extensionId: string; }

export const resolveConfiguredInstanceObjectId = (instance: Pick<ControlInstanceConfig, "id" | "name">): string =>
    instance.id ?? deriveLegacyInstanceUuid(instance.name);

export function registerBuiltInObjectCoreDefinitions(core: ObjectCoreRuntime): void {
    if (!core.registry.getDefinition("control.instances")) core.registry.registerDefinition(BUILTIN_CONTROL_INSTANCES_DEFINITION);
    if (!core.registry.getDefinition("context")) core.registry.registerDefinition(BUILTIN_CONTEXT_DEFINITION);
    if (!core.registry.getControlObject("instances")) core.registry.upsertControlObject("instances", "control.instances");
}

export function syncObjectCoreInstances(core: ObjectCoreRuntime, instances: readonly SyncObjectCoreInstanceInput[]): void {
    const nextIds = new Set(instances.map((i) => i.id));
    for (const existing of core.registry.listInstances()) if (!nextIds.has(existing.id)) core.registry.removeInstance(existing.id);

    const nextOwnerByName = new Map(instances.map((i) => [i.name, i.id]));
    for (const inst of instances) {
        const existing = core.registry.getInstanceById(inst.id);
        if (!existing || existing.name === inst.name) continue;
        const nextOwner = nextOwnerByName.get(existing.name);
        if (nextOwner !== undefined && nextOwner !== existing.id) {
            let temp = `__sync_swap_${existing.id}`;
            for (let s = 1; core.registry.getInstanceByName(temp) || nextOwnerByName.has(temp); s += 1) temp = `__sync_swap_${existing.id}_${s}`;
            core.registry.renameInstance(existing.id, temp);
        }
    }

    for (const inst of instances) {
        const existing = core.registry.getInstanceById(inst.id);
        if (existing && existing.name !== inst.name) core.registry.renameInstance(inst.id, inst.name);
        core.registry.upsertInstance({
            ...(inst.controlInstances?.length ? { controlMounts: { instances: [...inst.controlInstances] } } : {}),
            enabled: inst.enabled, id: inst.id, name: inst.name, provider: inst.provider, remoteAcl: [...inst.remoteAcl],
            ...(inst.status === undefined ? {} : { status: inst.status }),
        });
    }
}

export function syncObjectCoreConfiguredInstances(
    core: ObjectCoreRuntime,
    configured: readonly ControlInstanceConfig[],
    resolveControlInstances?: (instance: ControlInstanceConfig) => readonly string[],
    resolveStatus?: (instance: ControlInstanceConfig) => DevObjectStatus,
): void {
    syncObjectCoreInstances(core, configured.map((instance) => ({
        ...(resolveControlInstances ? { controlInstances: resolveControlInstances(instance) } : {}),
        enabled: instance.enabled, id: resolveConfiguredInstanceObjectId(instance), name: instance.name,
        provider: instance.provider, remoteAcl: resolveRemoteInstanceAcl(instance.security.remote),
        ...(resolveStatus ? { status: resolveStatus(instance) } : {}),
    })));
}

export function syncObjectCoreContexts(core: ObjectCoreRuntime, contexts: readonly SyncObjectCoreContextInput[]): void {
    const activeIds = new Set<string>();
    for (const ctx of contexts) {
        const entry = core.registry.getInstanceByName(ctx.entryInstance);
        if (!entry) continue;
        activeIds.add(ctx.ctxId);
        const mappedStatus: DevObjectStatus = ctx.status === "expired" ? "stopped" : ctx.status;
        const existing = core.registry.getContext(ctx.ctxId);
        if (!existing || (existing.entryInstanceId === entry.id && existing.status !== mappedStatus)) {
            core.registry.upsertContext({ ctxId: ctx.ctxId, entryInstanceId: entry.id, status: mappedStatus });
        }
        if (ctx.status === "active") {
            for (const name of ctx.maskedInstances ?? []) {
                const target = core.registry.getInstanceByName(name);
                if (target) core.projection.maskInstance(ctx.ctxId, target.id);
            }
        }
    }
    for (const existing of core.registry.listContexts()) if (!existing.stateless && !activeIds.has(existing.ctxId)) core.registry.removeContext(existing.ctxId);
}

const managedExtensionCapabilities = new WeakMap<ObjectCoreRuntime, Map<string, string>>();

export function syncObjectCoreInstanceCapabilities(
    core: ObjectCoreRuntime,
    configured: readonly ControlInstanceConfig[],
    capabilities: readonly SyncObjectCoreCapabilityInput[],
): void {
    const prevManaged = managedExtensionCapabilities.get(core) ?? new Map<string, string>();
    const nextManaged = new Map<string, string>();
    const instanceCaps = capabilities.filter((c) => c.definition.scope === "instance");
    for (const cap of instanceCaps) {
        nextManaged.set(cap.capabilityId, cap.definition.id);
        const existingDef = core.registry.getDefinition(cap.definition.id);
        if (!existingDef || JSON.stringify(existingDef) !== JSON.stringify(cap.definition)) core.registry.registerDefinition(cap.definition);
    }
    const configuredById = new Map(configured.map((item) => [resolveConfiguredInstanceObjectId(item), item]));
    const removedCapIds = [...prevManaged.keys()].filter((capId) => !nextManaged.has(capId));
    for (const instance of core.registry.listInstances()) {
        for (const capId of removedCapIds) core.registry.removeCapability(instance.id, capId);
        const cfg = configuredById.get(instance.id);
        for (const cap of instanceCaps) {
            const desiredStatus: DevObjectStatus = !cfg || isInstanceExtensionEnabled(cfg.extensions, cap.extensionId) ? "active" : "disabled";
            const existing = core.registry.getCapability(instance.id, cap.capabilityId);
            if (!existing || existing.status !== desiredStatus || existing.definitionId !== cap.definition.id) {
                core.registry.upsertCapability({ capabilityId: cap.capabilityId, definitionId: cap.definition.id, instanceId: instance.id, status: desiredStatus });
            }
        }
    }
    const activeDefIds = new Set(nextManaged.values());
    for (const prevDefId of new Set(prevManaged.values())) if (!activeDefIds.has(prevDefId)) core.registry.unregisterDefinition(prevDefId);
    managedExtensionCapabilities.set(core, nextManaged);
}
