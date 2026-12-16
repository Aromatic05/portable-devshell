import {
    resolveOwnerControlChannel,
    type ControlPeerSubject,
    type JsonValue,
} from "@portable-devshell/shared";

/** Fixed root UUID for the Control singleton boundary object. */
export const CONTROL_ROOT_UUID = "00000000-0000-4000-8000-000000000001";

/** Fixed namespace UUID for deriving deterministic Context object UUIDs. */
export const DEVSHELL_CONTEXT_NAMESPACE =
    "6ba7b814-9dad-11d1-80b4-00c04fd430c8";

export type DevObjectKind =
    | "capability"
    | "context"
    | "control"
    | "instance-bundle";

export type DevObjectStatus = "active" | "disabled" | "removed" | "stopped";

export type ObjectVisibility = "caller" | "context" | "owner" | "public";

export type ObjectAudience = "human" | "model";

export type OwnerChannel =
    | "bearer-token"
    | "local-socket"
    | "oauth2"
    | "pair-code"
    | "web-session";

export type Actor =
    | {
          readonly channel: OwnerChannel;
          readonly kind: "owner";
          readonly subjectId: string;
      }
    | {
          readonly entryInstanceId: string;
          readonly entryInstanceName: string;
          readonly kind: "mcp-client";
          readonly subjectId: string;
      }
    | {
          readonly extensionId: string;
          readonly kind: "extension";
          readonly parentActor: Actor;
      }
    | {
          readonly kind: "system";
          readonly subjectId: string;
      };

export type EffectiveSpace =
    | { readonly kind: "root" }
    | {
          readonly ctxId: string;
          readonly entryInstanceId: string;
          readonly entryInstanceName: string;
          readonly kind: "context";
          readonly stateless?: boolean;
      };

export interface BundlePermission {
    /** Optional allowlist of capability ids accessible through this bundle binding. */
    readonly allowCapabilities?: readonly string[];
    /** Optional per-capability method allowlist (e.g. `{ file: ["read"] }`). */
    readonly allowMethods?: Readonly<Record<string, readonly string[]>>;
    /** Optional denylist of capability ids. */
    readonly denyCapabilities?: readonly string[];
    /** When true, mutating methods are denied. */
    readonly readOnly?: boolean;
    /** When true, methods requiring a workspace fail unless workspace is bound. */
    readonly requireWorkspace?: boolean;
}

export interface CapabilityPermission {
    readonly allowedMethods?: readonly string[];
    readonly deniedMethods?: readonly string[];
    readonly readOnly?: boolean;
}

/**
 * Explicit upper bound applied to plugin callbacks and cross-plugin delegation.
 * Always combined by intersection with the caller's effective authority;
 * never widens or restores upstream permissions.
 */
export interface DelegationCeiling {
    /** Allow `/control/*` administration objects (defaults to false). */
    readonly allowControl?: boolean;
    /** Allow `/contexts/*` administration objects (defaults to false). */
    readonly allowContexts?: boolean;
    /**
     * Map of `capabilityId -> "*" | readonly methodName[]` explicitly granted
     * to the delegated plugin. Omitted capability ids are denied.
     */
    readonly allowedCapabilities: Readonly<
        Record<string, "*" | readonly string[]>
    >;
}

export interface Principal {
    readonly actor: Actor;
    readonly audience: ObjectAudience;
    readonly delegationCeiling?: DelegationCeiling;
    readonly effectiveSpace: EffectiveSpace;
    readonly requestId?: string;
}

export type ObjectRef =
    | {
          readonly alias?: string;
          readonly createdAt?: string;
          readonly kind: "bind-bundle";
          readonly permission?: BundlePermission;
          readonly targetInstanceId: string;
          readonly workspace?: string;
      }
    | {
          readonly capabilityId: string;
          readonly createdAt?: string;
          readonly kind: "bind-capability";
          readonly permission?: CapabilityPermission;
          readonly targetInstanceId: string;
      }
    | {
          readonly createdAt?: string;
          readonly kind: "bind-control";
          readonly objectId: string;
          readonly permission: CapabilityPermission;
      }
    | {
          readonly createdAt?: string;
          readonly kind: "mask";
          readonly targetInstanceId: string;
      };

export interface ObjectMethodDescriptor {
    readonly description?: string;
    readonly inputSchema?: JsonValue;
    /**
     * When true, Owner root space retains this method on a disabled maintenance
     * Facet (`/instances/<name>/<cap>`) so existing resources can be inspected
     * or revoked without re-enabling the capability.
     */
    readonly maintenanceWhenDisabled?: boolean;
    readonly mutating?: boolean;
    readonly name: string;
    readonly outputSchema?: JsonValue;
    readonly requiresWorkspace?: boolean;
    readonly summary?: string;
    readonly visibility: ObjectVisibility;
}

export interface ObjectDefinition {
    readonly id: string;
    readonly kind: DevObjectKind;
    readonly methods: readonly ObjectMethodDescriptor[];
    readonly scope: "context" | "control" | "instance";
    readonly summary?: string;
}

export interface DevObject {
    readonly ctxId?: string;
    readonly definitionId: string;
    readonly instanceId?: string;
    readonly instanceName?: string;
    readonly kind: DevObjectKind;
    readonly objectId: string;
    readonly revision: number;
    readonly status: DevObjectStatus;
    readonly uuid: string;
}

export interface InstanceObjectRecord {
    /**
     * Rule-projected `/control/<objectId>` method allowlists mounted into
     * Context spaces whose entry instance is this instance (e.g.,
     * `{ instances: ["create", "enable", "disable"] }`).
     */
    readonly controlMounts?: Readonly<Record<string, readonly string[]>>;
    readonly enabled: boolean;
    readonly id: string;
    readonly name: string;
    readonly provider: "docker" | "local" | "podman" | "reverse" | "ssh";
    readonly remoteAcl: readonly string[];
    readonly revision: number;
    readonly status: DevObjectStatus;
}

export interface ContextObjectRecord {
    readonly ctxId: string;
    readonly entryInstanceId: string;
    readonly revision: number;
    readonly stateless: boolean;
    readonly status: DevObjectStatus;
    readonly uuid: string;
}

export interface ObjectHandle {
    readonly bundlePermission?: BundlePermission;
    /** Stable explicit bind-bundle ref id when resolved via an explicit bundle mount or alias. */
    readonly bundleRefId?: string;
    readonly capabilityId?: string;
    readonly capabilityPermission?: CapabilityPermission;
    /** Stable explicit bind-capability ref id when resolved via an explicit capability mount. */
    readonly capabilityRefId?: string;
    /** Stable explicit bind-control ref id when resolved via an explicit control mount. */
    readonly controlRefId?: string;
    readonly ctxId?: string;
    readonly definitionId: string;
    readonly disabledMaintenanceFacet?: boolean;
    readonly instanceId?: string;
    readonly instanceName?: string;
    readonly kind: DevObjectKind;
    readonly objectId: string;
    readonly path: string;
    /** User alias used to resolve this handle (absent when resolved via canonical name). */
    readonly resolvedAlias?: string;
    readonly resolvedEpoch: number;
    readonly resolvedPath?: string;
    readonly resolvedRevision: number;
    readonly spaceKey: string;
    readonly uuid: string;
    readonly workspace?: string;
}

export type ObjectErrorCode =
    | "object.invalidPath"
    | "object.invalidTarget"
    | "object.notFound"
    | "object.permissionDenied";

export type AuthDecisionLayer =
    | "allowed"
    | "bundle-permission"
    | "capability-permission"
    | "delegation"
    | "handle"
    | "mask"
    | "path"
    | "remote-acl"
    | "space"
    | "status"
    | "visibility";

export interface AuthDecision {
    readonly allowed: boolean;
    readonly code?: ObjectErrorCode;
    readonly layer: AuthDecisionLayer;
    readonly method?: string;
    readonly path?: string;
    readonly reason: string;
    readonly targetUuid?: string;
}

export class ObjectError extends Error {
    readonly code: ObjectErrorCode;
    readonly details?: Readonly<Record<string, JsonValue>>;
    readonly layer: AuthDecisionLayer;

    constructor(options: {
        readonly code: ObjectErrorCode;
        readonly details?: Readonly<Record<string, JsonValue>>;
        readonly layer: AuthDecisionLayer;
        readonly message: string;
    }) {
        super(options.message);
        this.name = "ObjectError";
        this.code = options.code;
        this.layer = options.layer;
        this.details = options.details;
    }
}

export interface ObjectInvocationContext {
    readonly decision: AuthDecision;
    readonly principal: Principal;
    readonly signal: AbortSignal;
}

export type ObjectMethodHandler = (
    handle: ObjectHandle,
    method: string,
    input: JsonValue,
    context: ObjectInvocationContext,
) => Promise<JsonValue | undefined> | JsonValue | undefined;

export interface VisibleMethodEntry {
    readonly allowed: boolean;
    readonly descriptor: ObjectMethodDescriptor;
    readonly deniedReason?: string;
}

export interface VisibleObjectEntry {
    readonly definition: ObjectDefinition;
    readonly disabledMaintenanceFacet?: boolean;
    readonly handle: ObjectHandle;
    readonly methods: readonly VisibleMethodEntry[];
}

export function isOwnerActor(actor: Actor): boolean {
    return actor.kind === "owner";
}

export function containsExtensionActor(actor: Actor): boolean {
    return actor.kind === "extension";
}

export function isOwnerPrincipal(principal: Principal): boolean {
    return (
        principal.actor.kind === "owner" &&
        principal.effectiveSpace.kind === "root"
    );
}

/**
 * Derive a unified Owner root-space `Principal` from any verified Control
 * transport subject (`local-owner`, `web-session`, `bearer`, `oauth2`,
 * `pair-code`). Returns `undefined` for non-owner subjects.
 */
export function ownerPrincipalFromControlSubject(
    subject?: ControlPeerSubject,
    audience: ObjectAudience = "human",
): Principal | undefined {
    const channel = resolveOwnerControlChannel(subject);
    if (channel === undefined || subject === undefined) {
        return undefined;
    }
    return Object.freeze({
        actor: Object.freeze({
            channel,
            kind: "owner" as const,
            subjectId: subject.id,
        }),
        audience,
        effectiveSpace: Object.freeze({ kind: "root" as const }),
    });
}

export function spaceKeyOf(space: EffectiveSpace): string {
    return space.kind === "root"
        ? "root"
        : `context:${space.ctxId}:${space.entryInstanceId.trim().toLowerCase()}`;
}

/**
 * Intersect two delegation ceilings so chained plugin calls can only narrow,
 * never widen or restore upstream permissions.
 */
export function intersectDelegationCeilings(
    parent: DelegationCeiling | undefined,
    child: DelegationCeiling,
): DelegationCeiling {
    if (parent === undefined) {
        return {
            allowControl: child.allowControl === true,
            allowContexts: child.allowContexts === true,
            allowedCapabilities: cloneCapabilityMap(child.allowedCapabilities),
        };
    }

    const intersected = Object.create(null) as Record<
        string,
        "*" | readonly string[]
    >;
    for (const [capabilityId, childMethods] of Object.entries(
        child.allowedCapabilities,
    )) {
        if (!Object.hasOwn(parent.allowedCapabilities, capabilityId)) continue;
        const parentMethods = parent.allowedCapabilities[capabilityId];
        if (parentMethods === undefined) continue;
        if (parentMethods === "*" && childMethods === "*") {
            defineOwnData(intersected, capabilityId, "*");
        } else if (parentMethods === "*") {
            defineOwnData(intersected, capabilityId, [...new Set(childMethods)]);
        } else if (childMethods === "*") {
            defineOwnData(intersected, capabilityId, [...new Set(parentMethods)]);
        } else {
            const parentSet = new Set(parentMethods);
            const common = [...new Set(childMethods)].filter((method) =>
                parentSet.has(method),
            );
            if (common.length > 0) {
                defineOwnData(intersected, capabilityId, common);
            }
        }
    }

    return {
        allowControl: parent.allowControl === true && child.allowControl === true,
        allowContexts:
            parent.allowContexts === true && child.allowContexts === true,
        allowedCapabilities: Object.freeze(intersected),
    };
}

/**
 * Monotonically intersect two bundle permissions so revalidating an existing
 * handle can only tighten (never widen) its permissions.
 */
export function intersectBundlePermissions(
    existing: BundlePermission | undefined,
    live: BundlePermission | undefined,
): BundlePermission | undefined {
    if (existing === undefined) return live;
    if (live === undefined) return existing;

    let allowCapabilities: readonly string[] | undefined;
    if (
        existing.allowCapabilities !== undefined &&
        live.allowCapabilities !== undefined
    ) {
        const liveSet = new Set(live.allowCapabilities);
        allowCapabilities = existing.allowCapabilities.filter((cap) =>
            liveSet.has(cap),
        );
    } else {
        allowCapabilities = existing.allowCapabilities ?? live.allowCapabilities;
    }

    const denySet = new Set<string>([
        ...(existing.denyCapabilities ?? []),
        ...(live.denyCapabilities ?? []),
    ]);
    const denyCapabilities = denySet.size > 0 ? [...denySet] : undefined;

    let allowMethods: Readonly<Record<string, readonly string[]>> | undefined;
    if (existing.allowMethods !== undefined || live.allowMethods !== undefined) {
        const merged = Object.create(null) as Record<string, readonly string[]>;
        const keys = new Set<string>([
            ...Object.keys(existing.allowMethods ?? {}),
            ...Object.keys(live.allowMethods ?? {}),
        ]);
        for (const key of keys) {
            const left =
                existing.allowMethods !== undefined &&
                Object.hasOwn(existing.allowMethods, key)
                    ? existing.allowMethods[key]
                    : undefined;
            const right =
                live.allowMethods !== undefined &&
                Object.hasOwn(live.allowMethods, key)
                    ? live.allowMethods[key]
                    : undefined;
            if (left !== undefined && right !== undefined) {
                const rightSet = new Set(right);
                defineOwnData(
                    merged,
                    key,
                    left.filter((m) => rightSet.has(m)),
                );
            } else if (left !== undefined) {
                defineOwnData(merged, key, [...left]);
            } else if (right !== undefined) {
                defineOwnData(merged, key, [...right]);
            }
        }
        allowMethods = Object.freeze(merged);
    }

    return {
        ...(allowCapabilities === undefined ? {} : { allowCapabilities }),
        ...(allowMethods === undefined ? {} : { allowMethods }),
        ...(denyCapabilities === undefined ? {} : { denyCapabilities }),
        ...(existing.readOnly === true || live.readOnly === true
            ? { readOnly: true }
            : {}),
        ...(existing.requireWorkspace === true || live.requireWorkspace === true
            ? { requireWorkspace: true }
            : {}),
    };
}

/**
 * Monotonically intersect two capability permissions so an existing handle
 * can never widen its permissions upon revalidation.
 */
export function intersectCapabilityPermissions(
    existing: CapabilityPermission | undefined,
    live: CapabilityPermission | undefined,
): CapabilityPermission | undefined {
    if (existing === undefined) return live;
    if (live === undefined) return existing;

    let allowedMethods: readonly string[] | undefined;
    if (
        existing.allowedMethods !== undefined &&
        live.allowedMethods !== undefined
    ) {
        const liveSet = new Set(live.allowedMethods);
        allowedMethods = existing.allowedMethods.filter((m) => liveSet.has(m));
    } else {
        allowedMethods = existing.allowedMethods ?? live.allowedMethods;
    }

    const denySet = new Set<string>([
        ...(existing.deniedMethods ?? []),
        ...(live.deniedMethods ?? []),
    ]);
    const deniedMethods = denySet.size > 0 ? [...denySet] : undefined;

    return {
        ...(allowedMethods === undefined ? {} : { allowedMethods }),
        ...(deniedMethods === undefined ? {} : { deniedMethods }),
        ...(existing.readOnly === true || live.readOnly === true
            ? { readOnly: true }
            : {}),
    };
}

function cloneCapabilityMap(
    source: Readonly<Record<string, "*" | readonly string[]>>,
): Readonly<Record<string, "*" | readonly string[]>> {
    const out = Object.create(null) as Record<string, "*" | readonly string[]>;
    for (const [key, value] of Object.entries(source)) {
        defineOwnData(out, key, value === "*" ? "*" : [...new Set(value)]);
    }
    return Object.freeze(out);
}

function defineOwnData<V>(
    target: Record<string, V>,
    key: string,
    value: V,
): void {
    Object.defineProperty(target, key, {
        configurable: false,
        enumerable: true,
        value,
        writable: false,
    });
}
