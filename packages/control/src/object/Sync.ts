import { deriveLegacyInstanceUuid, isInstanceExtensionEnabled, resolveRemoteInstanceAcl, type ControlInstanceConfig } from "@portable-devshell/shared";
import type { ObjectCoreRuntime } from "./Api.js";
import type { DevObjectStatus, InstanceObjectRecord, ObjectDefinition, ObjectMethodDescriptor } from "./Types.js";

const m = (name: string, visibility: ObjectMethodDescriptor["visibility"], mutating?: boolean): ObjectMethodDescriptor => Object.freeze(mutating ? { mutating, name, visibility } : { name, visibility });
const ownerWrite = (name: string) => m(name, "owner", true);

export const CONTROL_INSTANCES_CALLER_METHODS: readonly ObjectMethodDescriptor[] = Object.freeze(
    ([["create", true], ["delete", true], ["disable", true], ["enable", true], ["list", false], ["logs", false], ["rename", true], ["status", false], ["update", true]] as const)
        .map(([n, mut]) => m(n, "caller", mut)),
);

export const BUILTIN_CONTROL_INSTANCES_DEFINITION: ObjectDefinition = Object.freeze({
    id: "control.instances", kind: "control", scope: "control",
    methods: CONTROL_INSTANCES_CALLER_METHODS,
});
export const BUILTIN_CONTEXT_DEFINITION: ObjectDefinition = Object.freeze({
    id: "context", kind: "context", scope: "context",
    methods: Object.freeze([m("info", "caller"), m("attach", "context", true), m("mask", "context", true), ownerWrite("disable"), ownerWrite("renew")]),
});

export type SyncObjectCoreInstanceInput = { readonly controlInstances?: readonly string[]; readonly enabled: boolean; readonly id: string; readonly name: string; readonly provider: InstanceObjectRecord["provider"]; readonly remoteAcl: readonly string[]; readonly status?: DevObjectStatus };
export type SyncObjectCoreContextInput = { readonly ctxId: string; readonly entryInstance: string; readonly maskedInstances?: readonly string[]; readonly status: "active" | "disabled" | "expired" };
export type SyncObjectCoreCapabilityInput = { readonly capabilityId: string; readonly definition: ObjectDefinition; readonly extensionId: string };
export const resolveConfiguredInstanceObjectId = (instance: Pick<ControlInstanceConfig, "id" | "name">): string => instance.id ?? deriveLegacyInstanceUuid(instance.name);

export function registerBuiltInObjectCoreDefinitions(core: ObjectCoreRuntime): void {
    if (!core.registry.getDefinition("context")) core.registry.registerDefinition(BUILTIN_CONTEXT_DEFINITION);
    if (!core.registry.getDefinition(BUILTIN_CONTROL_INSTANCES_DEFINITION.id)) core.registry.registerDefinition(BUILTIN_CONTROL_INSTANCES_DEFINITION);
    if (!core.registry.getControlObject("instances")) core.registry.upsertControlObject("instances", BUILTIN_CONTROL_INSTANCES_DEFINITION.id);
}

export function syncObjectCoreInstances(core: ObjectCoreRuntime, instances: readonly SyncObjectCoreInstanceInput[]): void {
    const nextIds = new Set(instances.map((i) => i.id));
    for (const existing of core.registry.listInstances()) if (!nextIds.has(existing.id)) core.registry.removeInstance(existing.id);
    const nextOwnerByName = new Map(instances.map((i) => [i.name, i.id]));
    for (const inst of instances) {
        const existing = core.registry.getInstanceById(inst.id);
        if (!existing || existing.name === inst.name || (nextOwnerByName.get(existing.name) ?? existing.id) === existing.id) continue;
        let temp = `__sync_swap_${existing.id}`;
        for (let s = 1; core.registry.getInstanceByName(temp) || nextOwnerByName.has(temp); s += 1) temp = `__sync_swap_${existing.id}_${s}`;
        core.registry.renameInstance(existing.id, temp);
    }
    for (const i of instances) core.registry.upsertInstance({ ...(i.controlInstances?.length ? { controlMounts: { instances: [...i.controlInstances] } } : {}), enabled: i.enabled, id: i.id, name: i.name, provider: i.provider, remoteAcl: [...i.remoteAcl], ...(i.status === undefined ? {} : { status: i.status }) });
}

export function syncObjectCoreConfiguredInstances(core: ObjectCoreRuntime, configured: readonly ControlInstanceConfig[], resolveControlInstances?: (i: ControlInstanceConfig) => readonly string[], resolveStatus?: (i: ControlInstanceConfig) => DevObjectStatus): void {
    syncObjectCoreInstances(core, configured.map((i) => ({ ...(resolveControlInstances ? { controlInstances: resolveControlInstances(i) } : {}), enabled: i.enabled, id: resolveConfiguredInstanceObjectId(i), name: i.name, provider: i.provider, remoteAcl: resolveRemoteInstanceAcl(i.security.remote), ...(resolveStatus ? { status: resolveStatus(i) } : {}) })));
}

export function syncObjectCoreContexts(core: ObjectCoreRuntime, contexts: readonly SyncObjectCoreContextInput[]): void {
    const activeIds = new Set<string>();
    for (const ctx of contexts) {
        const entry = core.registry.getInstanceByName(ctx.entryInstance);
        if (!entry) continue;
        activeIds.add(ctx.ctxId);
        const status: DevObjectStatus = ctx.status === "expired" ? "stopped" : ctx.status;
        const existing = core.registry.getContext(ctx.ctxId);
        if (!existing || (existing.entryInstanceId === entry.id && existing.status !== status)) core.registry.upsertContext({ ctxId: ctx.ctxId, entryInstanceId: entry.id, status });
        if (ctx.status === "active") for (const name of ctx.maskedInstances ?? []) { const t = core.registry.getInstanceByName(name); if (t) core.projection.maskInstance(ctx.ctxId, t.id); }
    }
    for (const existing of core.registry.listContexts()) if (!existing.stateless && !activeIds.has(existing.ctxId)) core.registry.removeContext(existing.ctxId);
}

const managedCaps = new WeakMap<ObjectCoreRuntime, Map<string, string>>();
export function syncObjectCoreInstanceCapabilities(core: ObjectCoreRuntime, configured: readonly ControlInstanceConfig[], capabilities: readonly SyncObjectCoreCapabilityInput[]): void {
    const prev = managedCaps.get(core) ?? new Map<string, string>();
    const next = new Map<string, string>();
    const caps = capabilities.filter((c) => c.definition.scope === "instance");
    for (const cap of caps) {
        next.set(cap.capabilityId, cap.definition.id);
        const cur = core.registry.getDefinition(cap.definition.id);
        if (!cur || JSON.stringify(cur) !== JSON.stringify(cap.definition)) core.registry.registerDefinition(cap.definition);
    }
    const cfgById = new Map(configured.map((item) => [resolveConfiguredInstanceObjectId(item), item]));
    const removed = [...prev.keys()].filter((id) => !next.has(id));
    for (const inst of core.registry.listInstances()) {
        for (const id of removed) core.registry.removeCapability(inst.id, id);
        const cfg = cfgById.get(inst.id);
        for (const cap of caps) {
            const status: DevObjectStatus = !cfg || isInstanceExtensionEnabled(cfg.extensions, cap.extensionId) ? "active" : "disabled";
            const cur = core.registry.getCapability(inst.id, cap.capabilityId);
            if (!cur || cur.status !== status || cur.definitionId !== cap.definition.id) core.registry.upsertCapability({ capabilityId: cap.capabilityId, definitionId: cap.definition.id, instanceId: inst.id, status });
        }
    }
    const activeDefs = new Set(next.values());
    for (const id of new Set(prev.values())) if (!activeDefs.has(id)) core.registry.unregisterDefinition(id);
    managedCaps.set(core, next);
}

const managedControlCaps = new WeakMap<ObjectCoreRuntime, Map<string, string>>();
export function syncObjectCoreControlCapabilities(core: ObjectCoreRuntime, capabilities: readonly SyncObjectCoreCapabilityInput[]): void {
    const prev = managedControlCaps.get(core) ?? new Map<string, string>();
    const next = new Map<string, string>();
    const caps = capabilities.filter((c) => c.definition.scope === "control");
    for (const cap of caps) {
        const objectId = cap.extensionId
            ? `/extensions/${cap.extensionId}/capabilities/${cap.capabilityId}`
            : cap.capabilityId;
        // Never overwrite built-in control objects registered outside extension sync.
        const existingObj = core.registry.getControlObject(objectId);
        if (existingObj !== undefined && !prev.has(objectId)) continue;
        next.set(objectId, cap.definition.id);
        const curDef = core.registry.getDefinition(cap.definition.id);
        if (!curDef || JSON.stringify(curDef) !== JSON.stringify(cap.definition)) core.registry.registerDefinition(cap.definition);
        if (!existingObj || existingObj.status !== "active" || existingObj.definitionId !== cap.definition.id) {
            core.registry.upsertControlObject(objectId, cap.definition.id, "active");
        }
    }
    for (const id of prev.keys()) {
        if (!next.has(id)) core.registry.removeControlObject(id);
    }
    const activeDefs = new Set(next.values());
    for (const id of new Set(prev.values())) if (!activeDefs.has(id)) core.registry.unregisterDefinition(id);
    managedControlCaps.set(core, next);
}
