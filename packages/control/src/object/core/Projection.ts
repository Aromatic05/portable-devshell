import { isRemoteInstanceAllowed, type JsonValue, Input } from "@portable-devshell/shared";
import traverse from "json-schema-traverse";
import { Errors, type XSchema } from "typebox/schema";
import { Pointer } from "typebox/value";
import type { CodeMethodDescriptor } from "../Api.js";
import type { ObjectRegistry, ObjectRegistryChangeEvent } from "./Registry.js";
import { formatMethodSignature } from "../schema/Emit.js";
import {
    own,
    type ContextObjectRecord,
    type DevObject,
    type EffectiveSpace,
    type InstanceObjectRecord,
} from "../Types.js";

export interface ProjectedCapabilityMount {
    readonly capability: DevObject;
    readonly disabledMaintenanceFacet: boolean;
    readonly path: string;
}
export interface ProjectedInstanceMount {
    readonly aliases: readonly string[];
    readonly bundleDisabledMaintenanceFacet: boolean;
    readonly bundleMountable: boolean;
    readonly capabilities: ReadonlyMap<string, ProjectedCapabilityMount>;
    readonly instance: InstanceObjectRecord;
    readonly path: string;
}
export interface ProjectedControlMount {
    readonly allowedMethods?: readonly string[];
    readonly object: DevObject;
}
interface ProjectedContextMount {
    readonly context: ContextObjectRecord;
    readonly disabledMaintenanceFacet: boolean;
    readonly path: string;
}
export interface ProjectedSpaceView {
    readonly contextActive: boolean;
    readonly controlObjects: ReadonlyMap<string, ProjectedControlMount>;
    readonly contexts: ReadonlyMap<string, ProjectedContextMount>;
    readonly instancesByAlias: ReadonlyMap<string, ProjectedInstanceMount>;
    readonly instancesById: ReadonlyMap<string, ProjectedInstanceMount>;
    readonly instancesByName: ReadonlyMap<string, ProjectedInstanceMount>;
    readonly maskedInstanceIds: ReadonlySet<string>;
    readonly selfContext?: ContextObjectRecord;
    readonly space: EffectiveSpace;
}

export class SpaceProjection {
    readonly #registry: ObjectRegistry;
    readonly #cache = new Map<string, ProjectedSpaceView>();
    readonly #unsubscribe: () => void;

    constructor(registry: ObjectRegistry) {
        this.#registry = registry;
        this.#unsubscribe = this.#registry.onChange((event) => this.#handleRegistryChange(event));
    }

    dispose(): void {
        this.#unsubscribe();
        this.#cache.clear();
    }

    project(space: EffectiveSpace): ProjectedSpaceView {
        const key =
            space.kind === "root"
                ? "root"
                : `context:${space.ctxId}:${space.entryInstanceId.trim().toLowerCase()}:${space.stateless === true ? "stateless" : "stateful"}`;
        const cached = this.#cache.get(key);
        if (cached !== undefined) return cached;
        const computed =
            space.kind === "root" ? this.#projectRoot(space) : this.#projectContext(space);
        if (space.kind === "root" || computed.contextActive) this.#cache.set(key, computed);
        return computed;
    }

    #projectRoot(space: Extract<EffectiveSpace, { kind: "root" }>): ProjectedSpaceView {
        const controlObjects = new Map<string, ProjectedControlMount>();
        for (const obj of this.#registry.listControlObjects()) {
            if (
                obj.status === "active" ||
                obj.status === "error" ||
                (obj.status === "disabled" &&
                    hasMaintenanceMethod(this.#registry.getDefinition(obj.definitionId)))
            ) {
                controlObjects.set(obj.objectId, { object: obj });
            }
        }
        const ctxMaint = hasMaintenanceMethod(this.#registry.getDefinition("context"));
        const contexts = new Map<string, ProjectedContextMount>();
        for (const ctx of this.#registry.listContexts()) {
            if (ctx.stateless || ctx.status === "removed" || ctx.status === "stopped") continue;
            const disabled = ctx.status === "disabled";
            if (!disabled || ctxMaint)
                contexts.set(ctx.ctxId, {
                    context: ctx,
                    disabledMaintenanceFacet: disabled,
                    path: `/contexts/${ctx.ctxId}`,
                });
        }
        return {
            contextActive: true,
            controlObjects,
            contexts,
            ...this.#projectInstances(),
            maskedInstanceIds: new Set(),
            space,
        };
    }

    #projectContext(space: Extract<EffectiveSpace, { kind: "context" }>): ProjectedSpaceView {
        const contextRecord = this.#registry.getContext(space.ctxId);
        const maskedInstanceIds = new Set<string>(contextRecord?.maskedInstanceIds ?? []);
        const normalizedEntryId = space.entryInstanceId.trim().toLowerCase();
        const entryInstance =
            (contextRecord?.status === "active" &&
                contextRecord.entryInstanceId === normalizedEntryId) ||
            (contextRecord === undefined &&
                space.stateless === true &&
                space.ctxId === `stateless-${normalizedEntryId}`)
                ? this.#registry.getInstanceById(normalizedEntryId)
                : undefined;
        const contextActive =
            entryInstance !== undefined &&
            entryInstance.enabled &&
            entryInstance.status === "active";
        const authoritativeStateless =
            contextRecord?.stateless === true || space.stateless === true;
        const controlObjects = new Map<string, ProjectedControlMount>();
        const instances =
            contextActive && entryInstance !== undefined
                ? this.#projectInstances({ entry: entryInstance, masked: maskedInstanceIds })
                : {
                      instancesByAlias: new Map(),
                      instancesById: new Map(),
                      instancesByName: new Map(),
                  };
        if (contextActive && entryInstance !== undefined) {
            for (const objectId of Object.keys(entryInstance.controlMounts ?? {})) {
                if (
                    objectId === "contexts" ||
                    objectId === "/contexts" ||
                    objectId.startsWith("/contexts/")
                )
                    continue;
                const live =
                    this.#registry.getControlObject(objectId) ??
                    this.#registry.getControlObject(`/${objectId}`);
                const ruleMethods = own(entryInstance.controlMounts, objectId);
                if (live?.status !== "active" || !ruleMethods?.length) continue;
                controlObjects.set(live.objectId, {
                    allowedMethods: Object.freeze([...ruleMethods]),
                    object: live,
                });
            }
        }
        return Input.compact<ProjectedSpaceView>({
            contextActive,
            controlObjects,
            contexts: new Map(),
            ...instances,
            maskedInstanceIds,
            selfContext: !authoritativeStateless && contextActive ? contextRecord : undefined,
            space,
        });
    }

    #projectInstances(ctx?: { entry: InstanceObjectRecord; masked: ReadonlySet<string> }) {
        const instancesById = new Map<string, ProjectedInstanceMount>();
        const instancesByName = new Map<string, ProjectedInstanceMount>();
        const instancesByAlias = new Map<string, ProjectedInstanceMount>();
        const allInstances = this.#registry.listInstances();
        const allNames = ctx ? new Set(allInstances.map((e) => e.name)) : undefined;
        const bundleMaint = ctx
            ? false
            : hasMaintenanceMethod(this.#registry.getDefinition("instance-bundle"));

        for (const instance of allInstances) {
            const isSelf = ctx !== undefined && instance.id === ctx.entry.id;
            if (
                ctx
                    ? !instance.enabled ||
                      instance.status !== "active" ||
                      ctx.masked.has(instance.id) ||
                      (!isSelf &&
                          !isRemoteInstanceAllowed(
                              ctx.entry.name,
                              instance.name,
                              ctx.entry.remoteAcl,
                          ))
                    : instance.status === "removed"
            )
                continue;
            const inactive = !ctx && (!instance.enabled || instance.status !== "active");
            const capabilities = new Map<string, ProjectedCapabilityMount>();
            for (const cap of this.#registry.listCapabilities(instance.id)) {
                const capInactive = !ctx && (inactive || cap.status !== "active");
                if (
                    ctx
                        ? cap.status !== "active"
                        : cap.status === "removed" ||
                          (capInactive &&
                              !hasMaintenanceMethod(this.#registry.getDefinition(cap.definitionId)))
                )
                    continue;
                capabilities.set(cap.objectId, {
                    capability: cap,
                    disabledMaintenanceFacet: capInactive,
                    path: `/instances/${instance.name}/${cap.objectId}`,
                });
            }
            const aliases = ctx && isSelf && !allNames!.has("current") ? ["current"] : [];
            const mount: ProjectedInstanceMount = {
                aliases,
                bundleDisabledMaintenanceFacet: inactive && bundleMaint,
                bundleMountable: !inactive || bundleMaint,
                capabilities,
                instance,
                path: `/instances/${instance.name}`,
            };
            instancesById.set(instance.id, mount);
            instancesByName.set(instance.name, mount);
            if (aliases.length > 0) instancesByAlias.set("current", mount);
        }
        return { instancesByAlias, instancesById, instancesByName };
    }

    #invalidateContextCache(ctxId: string): void {
        for (const k of [...this.#cache.keys()])
            if (k.startsWith(`context:${ctxId}:`)) this.#cache.delete(k);
    }
    #invalidateAllContextCaches(): void {
        for (const k of [...this.#cache.keys()]) if (k !== "root") this.#cache.delete(k);
    }

    #handleRegistryChange(event: ObjectRegistryChangeEvent): void {
        if (
            event.kind === "control" ||
            event.kind === "definition" ||
            (event.kind === "policy" && event.ctxId === undefined) ||
            (event.kind !== "policy" && event.kind !== "context" && event.instanceId === undefined)
        ) {
            this.#cache.clear();
            return;
        }
        if (event.kind === "policy") {
            this.#invalidateContextCache(event.ctxId!);
            return;
        }
        this.#cache.delete("root");
        if (event.kind === "context") {
            if (event.ctxId !== undefined) this.#invalidateContextCache(event.ctxId);
            else this.#invalidateAllContextCaches();
            return;
        }
        if (event.kind === "instance") {
            this.#invalidateAllContextCaches();
            return;
        }
        const targetId = event.instanceId!.toLowerCase();
        for (const [key, view] of [...this.#cache.entries()])
            if (
                view.space.kind === "context" &&
                (view.space.entryInstanceId.trim().toLowerCase() === targetId ||
                    view.instancesById.has(targetId))
            )
                this.#cache.delete(key);
    }
}

const hasMaintenanceMethod = (
    def:
        { readonly methods: readonly { readonly maintenanceWhenDisabled?: boolean }[] } | undefined,
): boolean => def?.methods.some((m) => m.maintenanceWhenDisabled === true) === true;

// TypeBox accepts any integral Number. Constrain integer schemas without
// changing number fields, enum values, or the provider's shared declaration.
function inputSchema(schema: XSchema): XSchema {
    if (typeof schema === "boolean") return schema;
    const copy = structuredClone(schema);
    traverse(copy, function constrain(node: traverse.SchemaObject) {
        // json-schema-traverse 1.0 stops at these newer schema keywords.
        const { prefixItems, dependentSchemas, unevaluatedItems, unevaluatedProperties } = node;
        const nested: unknown[] = [
            ...(Array.isArray(prefixItems) ? prefixItems : []),
            ...Object.values(dependentSchemas ?? {}),
            unevaluatedItems,
            unevaluatedProperties,
        ];
        for (const child of nested) {
            if (typeof child === "object" && child !== null) traverse(child, constrain);
        }
        const type: unknown = node.type;
        if (
            type !== "integer" &&
            !(Array.isArray(type) && type.includes("integer") && !type.includes("number"))
        )
            return;
        node.minimum = Math.max(node.minimum ?? Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER);
        node.maximum = Math.min(node.maximum ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    });
    return copy;
}

function validateMethodInput(
    namespaceId: string,
    method: CodeMethodDescriptor,
    rawInput: JsonValue | undefined,
): JsonValue {
    const input = rawInput === undefined ? {} : rawInput;
    const [valid, errors] = Errors(inputSchema(method.inputSchema as XSchema), input);
    if (valid) return input;
    const issues: string[] = [];
    for (const error of errors) {
        const path =
            error.instancePath
                .replace(/\/(\d+)(?=\/|$)/gu, "[$1]")
                .replaceAll("/", ".")
                .replace(/^\./u, "") || "$";
        switch (error.keyword) {
            case "required":
                for (const key of error.params.requiredProperties)
                    issues.push(`${path} missing required "${key}"`);
                break;
            case "additionalProperties":
                for (const key of error.params.additionalProperties)
                    issues.push(`${path} unexpected key "${key}"`);
                break;
            case "oneOf":
                issues.unshift(
                    error.params.passingSchemas.length === 0
                        ? `${path} does not match any allowed schema variant`
                        : `${path} must match exactly one allowed schema variant`,
                );
                break;
            case "type": {
                const value = Pointer.Get(input, error.instancePath);
                const actual =
                    value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
                const expected = error.params.type;
                issues.push(
                    Array.isArray(expected)
                        ? `${path} must be of type ${expected.join(" | ")} (got ${actual})`
                        : `${path} must be ${/^[aeiou]/u.test(expected) ? "an" : "a"} ${expected} (got ${actual})`,
                );
                break;
            }
            default:
                issues.push(`${path} ${error.message}`);
        }
    }
    const signature = formatMethodSignature(method, `devshell.${namespaceId}`);
    throw new TypeError(
        `Invalid arguments for devshell.${namespaceId}.${method.name}: ${issues.slice(0, 4).join("; ")}\nSignature:\n  ${signature}`,
    );
}

export function validateMethodCallInput(
    namespaceId: string,
    method: CodeMethodDescriptor,
    rawInput: JsonValue | undefined,
    options: {
        readonly handle?: boolean;
        readonly objectRequiresWorkspace?: boolean;
        readonly workspace?: string;
    },
): JsonValue {
    const validated = validateMethodInput(namespaceId, method, rawInput);
    const requiresWorkspace = method.requiresWorkspace ?? options.objectRequiresWorkspace;
    if (
        requiresWorkspace === true &&
        options.workspace === undefined &&
        !(Input.isRecord(validated) && typeof validated.workspace === "string")
    ) {
        const prefix = options.handle
            ? `Handle method devshell.${namespaceId}(...).${method.name}`
            : `Method devshell.${namespaceId}.${method.name}`;
        throw new TypeError(`${prefix} requires an active workspace.`);
    }
    return validated;
}
