import {
    resolveOwnerControlChannel,
    statelessMcpContextId,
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

type DevObjectKind = "capability" | "context" | "control" | "instance-bundle";
export type { DevObjectStatus, TreeNodeKind };
type ObjectAudience = "human" | "model";
export type ObjectErrorCode =
    "object.invalidPath" | "object.invalidTarget" | "object.notFound" | "object.permissionDenied";
export type AuthDecisionLayer =
    | "allowed"
    | "capability-permission"
    | "mask"
    | "path"
    | "remote-acl"
    | "space"
    | "status"
    | "visibility";

export type Actor =
    | {
          readonly channel:
              "bearer-token" | "local-socket" | "oauth2" | "pair-code" | "web-session";
          readonly kind: "owner";
          readonly subjectId: string;
      }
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

export interface Principal {
    readonly actor: Actor;
    readonly audience: ObjectAudience;
    readonly effectiveSpace: EffectiveSpace;
    readonly requestId?: string;
}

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
    readonly visibility: "caller" | "context" | "owner" | "public";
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
    readonly allowedMethods?: readonly string[];
    readonly capabilityId?: string;
    readonly ctxId?: string;
    readonly definitionId: string;
    readonly disabledMaintenanceFacet?: boolean;
    readonly instanceId?: string;
    readonly instanceName?: string;
    readonly kind: DevObjectKind;
    readonly objectId: string;
    readonly path: string;
    readonly resolvedPath?: string;
    readonly resolvedRevision: number;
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

export interface ObjectInvocationMetadata {
    readonly allowedExtensions?: readonly string[];
    readonly autoRemote?: boolean;
    readonly deadlineMs?: number;
    readonly parentCallId?: string;
    readonly remoteAccess?: boolean;
    readonly resolveInstanceTarget?: (
        target: string,
        options?: { autoAttach?: boolean },
    ) => Promise<{ readonly instance: string; readonly workspace?: string } | undefined>;
    readonly toolCtxId?: string;
    readonly unwrapToolResult?: boolean;
    readonly workingDirectory?: string;
}

interface ObjectInvocationContext {
    readonly decision: AuthDecision;
    readonly invocation?: ObjectInvocationMetadata;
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
export interface VisibleObjectEntry {
    readonly definition: ObjectDefinition;
    readonly disabledMaintenanceFacet?: boolean;
    readonly handle: ObjectHandle;
    readonly methods: readonly ObjectMethodDescriptor[];
}

export const hasOwnerRootAuthority = (actor: Actor): boolean =>
    actor.kind === "owner" ||
    actor.kind === "system" ||
    (actor.kind === "extension" && hasOwnerRootAuthority(actor.parentActor));

export const isOwnerPrincipal = (principal: Principal): boolean =>
    principal.actor.kind === "owner" && principal.effectiveSpace.kind === "root";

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

export interface PrincipalRegistryLookup {
    ensureStatelessContext?(instanceId: string): ContextObjectRecord;
    getContext(ctxId: string): ContextObjectRecord | undefined;
    getInstanceById(id: string): InstanceObjectRecord | undefined;
    getInstanceByName(name: string): InstanceObjectRecord | undefined;
}

export function buildInvocationPrincipal(
    registry: PrincipalRegistryLookup,
    input: {
        readonly audience?: "human" | "model" | "native";
        readonly ctxId?: string;
        readonly ensureStateless?: boolean;
        readonly entryInstance?: string;
        readonly extensionId?: string;
        readonly instance?: string;
        readonly localOwner?: boolean;
        readonly requireRegisteredContext?: boolean;
        readonly requestId?: string;
        readonly stateless?: boolean;
        readonly subjectId?: string;
    },
): Principal | undefined {
    const requestId = input.requestId;
    const isOwner = input.localOwner === true && input.audience !== "model";
    if (isOwner) {
        const ownerActor: Actor = Object.freeze({
            channel: "local-socket" as const,
            kind: "owner" as const,
            subjectId:
                input.subjectId ??
                (input.extensionId ? `extension:${input.extensionId}` : (requestId ?? "owner")),
        });
        const actor: Actor =
            input.extensionId === undefined
                ? ownerActor
                : Object.freeze({
                      extensionId: input.extensionId,
                      kind: "extension" as const,
                      parentActor: ownerActor,
                  });
        return freezeCompact<Principal>({
            actor,
            audience: "human",
            effectiveSpace: Object.freeze({ kind: "root" as const }),
            requestId,
        });
    }
    const rawCtxId = input.ctxId;
    const isStateless =
        input.stateless === true ||
        rawCtxId === undefined ||
        rawCtxId === statelessMcpContextId ||
        rawCtxId.startsWith("stateless-");
    let entryName: string | undefined;
    let entry: InstanceObjectRecord | undefined;
    let ctxRecord: ContextObjectRecord | undefined;
    if (!isStateless && rawCtxId !== undefined) {
        ctxRecord = registry.getContext(rawCtxId);
        if (input.entryInstance !== undefined) {
            entryName = input.entryInstance;
            entry = registry.getInstanceByName(entryName);
        } else if (ctxRecord !== undefined) {
            entry = registry.getInstanceById(ctxRecord.entryInstanceId);
            entryName = entry?.name;
        }
    } else {
        entryName = input.entryInstance ?? input.instance;
        entry = entryName ? registry.getInstanceByName(entryName) : undefined;
    }
    if (entry === undefined && input.requireRegisteredContext !== false) {
        return undefined;
    }
    if (isStateless && entry !== undefined && input.ensureStateless === true) {
        ctxRecord = registry.ensureStatelessContext?.(entry.id);
    }
    if (input.requireRegisteredContext === true && ctxRecord === undefined) {
        return undefined;
    }
    const entryInstanceId = entry?.id ?? "";
    const entryInstanceName = entry?.name ?? entryName ?? "";
    const effectiveStateless = ctxRecord?.stateless === true || isStateless;
    const ctxId =
        ctxRecord?.ctxId ??
        (effectiveStateless
            ? entry !== undefined
                ? `stateless-${entry.id.trim().toLowerCase()}`
                : `stateless-${entryInstanceId}`
            : rawCtxId!);
    const baseActor: Actor = Object.freeze({
        entryInstanceId,
        entryInstanceName,
        kind: "mcp-client" as const,
        subjectId:
            input.subjectId ??
            (input.extensionId
                ? effectiveStateless
                    ? `extension:${input.extensionId}`
                    : ctxId
                : `code:${ctxId}`),
    });
    const actor: Actor =
        input.extensionId === undefined
            ? baseActor
            : Object.freeze({
                  extensionId: input.extensionId,
                  kind: "extension" as const,
                  parentActor: baseActor,
              });
    return freezeCompact<Principal>({
        actor,
        audience: input.audience === "model" || input.extensionId !== undefined ? "model" : "human",
        effectiveSpace: Object.freeze({
            ctxId,
            entryInstanceId,
            entryInstanceName,
            kind: "context" as const,
            ...(effectiveStateless ? { stateless: true as const } : {}),
        }),
        requestId,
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
        effectiveSpace: Object.freeze({ ...targetSpace }),
        requestId: principal.requestId,
    });
}

export const freezeCompact = <T extends object>(obj: T): T => Object.freeze(Input.compact(obj));
export const own = <V>(rec: Readonly<Record<string, V>> | undefined, key: string): V | undefined =>
    rec && Object.hasOwn(rec, key) ? rec[key] : undefined;
export const isValidSegment = (v: string): boolean =>
    v.length > 0 &&
    v.trim() === v &&
    v !== "." &&
    v !== ".." &&
    !v.includes("/") &&
    !v.includes("\\") &&
    !v.includes("\0");
