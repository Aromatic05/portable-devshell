import {
    resolveOwnerControlChannel,
    type ControlPeerSubject,
    type ControlPortContext,
    type DevObjectStatus,
    type JsonValue,
    type MessageStream,
    type TreeNodeKind,
    Input,
} from "@portable-devshell/shared";

export const CONTROL_ROOT_UUID = "00000000-0000-4000-8000-000000000001";
export const DEVSHELL_CONTEXT_NAMESPACE = "6ba7b814-9dad-11d1-80b4-00c04fd430c8";

export type DevObjectKind = "capability" | "context" | "control" | "instance-bundle";
export type { DevObjectStatus, TreeNodeKind };
export type ObjectVisibility = "caller" | "context" | "owner" | "public";
export type ObjectAudience = "human" | "model";
export type OwnerChannel = "bearer-token" | "local-socket" | "oauth2" | "pair-code" | "web-session";
export type ObjectErrorCode =
    "object.invalidPath" | "object.invalidTarget" | "object.notFound" | "object.permissionDenied";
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

export type Actor =
    | { readonly channel: OwnerChannel; readonly kind: "owner"; readonly subjectId: string }
    | {
          readonly entryInstanceId: string;
          readonly entryInstanceName: string;
          readonly kind: "mcp-client";
          readonly subjectId: string;
      }
    | { readonly extensionId: string; readonly kind: "extension"; readonly parentActor: Actor }
    | { readonly kind: "system"; readonly subjectId: string };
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
    readonly allowCapabilities?: readonly string[];
    readonly allowMethods?: Readonly<Record<string, readonly string[]>>;
    readonly denyCapabilities?: readonly string[];
    readonly readOnly?: boolean;
    readonly requireWorkspace?: boolean;
}
export interface CapabilityPermission {
    readonly allowedMethods?: readonly string[];
    readonly deniedMethods?: readonly string[];
    readonly readOnly?: boolean;
}
export interface DelegationCeiling {
    readonly allowControl?: boolean;
    readonly allowContexts?: boolean;
    readonly allowedCapabilities: Readonly<Record<string, "*" | readonly string[]>>;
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
    | { readonly createdAt?: string; readonly kind: "mask"; readonly targetInstanceId: string };

export interface ObjectMethodDescriptor {
    readonly audiences?: readonly ("native" | "model")[];
    readonly description?: string;
    readonly example?: string;
    readonly inputSchema?: JsonValue;
    readonly maintenanceWhenDisabled?: boolean;
    readonly mutating?: boolean;
    readonly name: string;
    readonly outputSchema?: JsonValue;
    readonly requiresWorkspace?: boolean;
    readonly summary?: string;
    readonly visibility: ObjectVisibility;
}
export interface ObjectDefinition {
    readonly callable?: boolean;
    readonly callableExample?: string;
    readonly callableInterface?: string;
    readonly callableSignature?: string;
    readonly extensionId?: string;
    readonly handleMethods?: readonly ObjectMethodDescriptor[];
    readonly id: string;
    readonly kind: DevObjectKind;
    readonly methods: readonly ObjectMethodDescriptor[];
    readonly requiresWorkspace?: boolean;
    readonly scope: "context" | "control" | "instance";
    readonly summary?: string;
}
export interface DevObject {
    readonly ctxId?: string;
    readonly definitionId: string;
    readonly instanceId?: string;
    readonly instanceName?: string;
    readonly kind: DevObjectKind;
    readonly nodeKind?: TreeNodeKind;
    readonly objectId: string;
    readonly path?: string;
    readonly revision: number;
    readonly status: DevObjectStatus;
    readonly uuid: string;
}
export interface InstanceObjectRecord {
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
    readonly maskedInstanceIds?: readonly string[];
    readonly revision: number;
    readonly stateless: boolean;
    readonly status: DevObjectStatus;
    readonly uuid: string;
}
export interface ObjectHandle {
    readonly bundlePermission?: BundlePermission;
    readonly bundleRefId?: string;
    readonly capabilityId?: string;
    readonly capabilityPermission?: CapabilityPermission;
    readonly capabilityRefId?: string;
    readonly controlRefId?: string;
    readonly ctxId?: string;
    readonly definitionId: string;
    readonly disabledMaintenanceFacet?: boolean;
    readonly instanceId?: string;
    readonly instanceName?: string;
    readonly kind: DevObjectKind;
    readonly objectId: string;
    readonly path: string;
    readonly resolvedAlias?: string;
    readonly resolvedEpoch: number;
    readonly resolvedPath?: string;
    readonly resolvedRevision: number;
    readonly spaceKey: string;
    readonly uuid: string;
    readonly workspace?: string;
}
export interface AuthDecision {
    readonly allowed: boolean;
    readonly code?: ObjectErrorCode;
    readonly layer: AuthDecisionLayer;
    readonly method?: string;
    readonly path?: string;
    readonly reason: string;
    readonly targetUuid?: string;
}
export interface ObjectAuthAuditEvent {
    readonly actor: Actor;
    readonly decision: "allow" | "deny";
    readonly effectiveSpace: EffectiveSpace;
    readonly layer?: AuthDecisionLayer;
    readonly method?: string;
    readonly path: string;
    readonly reason: string;
    readonly targetUuid?: string;
    readonly timestamp: string;
}

export class ObjectError extends Error {
    readonly code: ObjectErrorCode;
    readonly details?: Readonly<Record<string, JsonValue>>;
    readonly layer: AuthDecisionLayer;
    constructor(opts: {
        readonly code: ObjectErrorCode;
        readonly details?: Readonly<Record<string, JsonValue>>;
        readonly layer: AuthDecisionLayer;
        readonly message: string;
    }) {
        super(opts.message);
        this.name = "ObjectError";
        this.code = opts.code;
        this.layer = opts.layer;
        this.details = opts.details;
    }
}

export interface ObjectInvocationContext {
    readonly decision: AuthDecision;
    readonly portContext?: ControlPortContext;
    readonly principal: Principal;
    readonly signal: AbortSignal;
}
export type ObjectMethodHandler = (
    handle: ObjectHandle,
    method: string,
    input: JsonValue,
    context: ObjectInvocationContext,
) => Promise<JsonValue | undefined> | JsonValue | undefined;
export type ObjectStreamHandler = (
    handle: ObjectHandle,
    stream: MessageStream,
    input: JsonValue,
    context: ObjectInvocationContext,
) => Promise<void> | void;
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

export const isOwnerActor = (actor: Actor): boolean => actor.kind === "owner";
export const containsExtensionActor = (actor: Actor): boolean => actor.kind === "extension";
export const isOwnerPrincipal = (principal: Principal): boolean =>
    principal.actor.kind === "owner" && principal.effectiveSpace.kind === "root";
export const spaceKeyOf = (space: EffectiveSpace): string =>
    space.kind === "root"
        ? "root"
        : `context:${space.ctxId}:${space.entryInstanceId.trim().toLowerCase()}`;

export function ownerPrincipalFromControlSubject(
    subject?: ControlPeerSubject,
    audience: ObjectAudience = "human",
): Principal | undefined {
    const channel = resolveOwnerControlChannel(subject);
    if (channel === undefined || subject === undefined) return undefined;
    return Object.freeze({
        actor: Object.freeze({ channel, kind: "owner" as const, subjectId: subject.id }),
        audience,
        effectiveSpace: Object.freeze({ kind: "root" as const }),
    });
}

export function downgradeOwnerPrincipal(
    principal: Principal,
    targetSpace: EffectiveSpace,
): Principal {
    if (!isOwnerPrincipal(principal))
        throw new ObjectError({
            code: "object.permissionDenied",
            layer: "space",
            message: "Only an Owner root principal can downgrade into a target space.",
        });
    if (targetSpace.kind !== "context")
        throw new ObjectError({
            code: "object.invalidTarget",
            layer: "space",
            message: "Target downgrade space must be a Context or Instance space.",
        });
    return freezeCompact<Principal>({
        actor: principal.actor,
        audience: "model",
        delegationCeiling: principal.delegationCeiling,
        effectiveSpace: Object.freeze({ ...targetSpace }),
        requestId: principal.requestId,
    });
}

export function intersectDelegationCeilings(
    parent: DelegationCeiling | undefined,
    child: DelegationCeiling,
): DelegationCeiling {
    const allowedCapabilities = intersectRecord(
        parent?.allowedCapabilities,
        child.allowedCapabilities,
        Object.keys(child.allowedCapabilities),
        (p, c) => {
            if (c === undefined || (parent !== undefined && p === undefined)) return undefined;
            if (p === undefined || p === "*") return c === "*" ? "*" : [...new Set(c)];
            if (c === "*") return [...new Set(p)];
            const common = [...new Set(c)].filter((m) => p.includes(m));
            return common.length > 0 ? common : undefined;
        },
    );
    return {
        allowControl:
            (parent === undefined || parent.allowControl === true) && child.allowControl === true,
        allowContexts:
            (parent === undefined || parent.allowContexts === true) && child.allowContexts === true,
        allowedCapabilities,
    };
}

export function intersectBundlePermissions(
    existing?: BundlePermission,
    live?: BundlePermission,
): BundlePermission | undefined {
    if (existing === undefined || live === undefined) return existing ?? live;
    const allowMethods =
        existing.allowMethods || live.allowMethods
            ? intersectRecord(
                  existing.allowMethods,
                  live.allowMethods,
                  new Set([
                      ...Object.keys(existing.allowMethods ?? {}),
                      ...Object.keys(live.allowMethods ?? {}),
                  ]),
                  (l, r) => {
                      const next = intersectLists(l, r);
                      return next === undefined ? undefined : [...next];
                  },
              )
            : undefined;
    return Input.compact<BundlePermission>({
        allowCapabilities: intersectLists(existing.allowCapabilities, live.allowCapabilities),
        allowMethods,
        denyCapabilities: unionLists(existing.denyCapabilities, live.denyCapabilities),
        readOnly: existing.readOnly || live.readOnly || undefined,
        requireWorkspace: existing.requireWorkspace || live.requireWorkspace || undefined,
    });
}

export function intersectCapabilityPermissions(
    existing?: CapabilityPermission,
    live?: CapabilityPermission,
): CapabilityPermission | undefined {
    if (existing === undefined || live === undefined) return existing ?? live;
    return Input.compact<CapabilityPermission>({
        allowedMethods: intersectLists(existing.allowedMethods, live.allowedMethods),
        deniedMethods: unionLists(existing.deniedMethods, live.deniedMethods),
        readOnly: existing.readOnly || live.readOnly || undefined,
    });
}

export const freezeCompact = <T extends object>(obj: T): T => Object.freeze(Input.compact(obj));
export const own = <V>(rec: Readonly<Record<string, V>> | undefined, key: string): V | undefined =>
    rec && Object.hasOwn(rec, key) ? rec[key] : undefined;
export const defineOwn = <V>(target: Record<string, V>, key: string, value: V): void => {
    Object.defineProperty(target, key, {
        configurable: false,
        enumerable: true,
        value,
        writable: false,
    });
};
export const isValidSegment = (v: string): boolean =>
    v.length > 0 &&
    v.trim() === v &&
    v !== "." &&
    v !== ".." &&
    !v.includes("/") &&
    !v.includes("\\") &&
    !v.includes("\0");

function intersectRecord<V>(
    left: Readonly<Record<string, V>> | undefined,
    right: Readonly<Record<string, V>> | undefined,
    keys: Iterable<string>,
    merge: (a: V | undefined, b: V | undefined) => V | undefined,
): Readonly<Record<string, V>> {
    const out = Object.create(null) as Record<string, V>;
    for (const key of keys) {
        const val = merge(own(left, key), own(right, key));
        if (val !== undefined) defineOwn(out, key, val);
    }
    return Object.freeze(out);
}

const intersectLists = (
    a?: readonly string[],
    b?: readonly string[],
): readonly string[] | undefined =>
    a === undefined ? b : b === undefined ? a : a.filter((item) => b.includes(item));
const unionLists = (
    a?: readonly string[],
    b?: readonly string[],
): readonly string[] | undefined => {
    const set = new Set<string>([...(a ?? []), ...(b ?? [])]);
    return set.size > 0 ? [...set] : undefined;
};
