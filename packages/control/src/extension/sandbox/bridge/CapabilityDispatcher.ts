import {
    isInstanceControlPermissionsSubsetOf, isRemoteAclSubsetOf, isRemoteInstanceAllowed,
    parseDelegatedInstanceSecurity, statelessMcpContextId, type ControlInstanceAdminOperation,
} from "@portable-devshell/shared";
import type { ExtensionConfig, ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    ExtensionArtifactCapability, ExtensionArtifactDirectoryCommitInput, ExtensionArtifactDirectoryEntry,
    ExtensionArtifactShareInput, ExtensionArtifactShareRecord, ExtensionArtifactSource,
    ExtensionArtifactTarget, ExtensionArtifactTransferInput, ExtensionArtifactTransferRecord,
    ExtensionArtifactTransferResult,
} from "@portable-devshell/extension/artifact";
import type { ExtensionAssetCapability } from "@portable-devshell/extension/asset";
import type { ExtensionCoreConfigCapability } from "@portable-devshell/extension/config";
import type { ExtensionContextObserveCapability, ExtensionContextQuery } from "@portable-devshell/extension/context";
import type { ExtensionSqlCommand, ExtensionSqlValue } from "@portable-devshell/extension/database";
import type {
    ExtensionInstanceEvent, ExtensionInstanceEventPublishCapability, ExtensionInstanceLogQuery,
    ExtensionInstanceManageCapability, ExtensionInstanceObserveCapability,
} from "@portable-devshell/extension/instance";
import type { ExtensionSecretCapability } from "@portable-devshell/extension/secret";
import type { ExtensionServiceCallContext, ExtensionServiceCapability } from "@portable-devshell/extension/service";
import type { ToolCallHistoryCapability, ToolCallHistoryQuery } from "@portable-devshell/extension/toolcall";
import type { ExtensionWorkerProcessStartInput, ExtensionWorkerResourcePath } from "@portable-devshell/extension/worker";

import type { ArtifactOwnershipOptions } from "../../../artifact/Api.js";
import type { ObjectRegistry, RevocationLeaseManager } from "../../../object/Api.js";
import { statelessContextIdForInstance } from "../../../object/Public.js";
import type { ExtensionDatabaseCapabilityControl } from "../../api/cap/database/index.js";
import type { ExtensionPointSandboxInvocationScope } from "../../registration/PointRegistry.js";
import type { ResolvedSandboxInvocationToken } from "./InvocationTracker.js";
import type { ExtensionSandboxProcessBridge } from "./ProcessBridge.js";
import type {
    ExtensionHostToSandboxMessage, SandboxArtifactShareInput, SandboxArtifactTransferInput,
    SandboxAssetProjectInput, SandboxCapabilityOp, SandboxCapabilityOutput, SandboxConfigUpdateInput,
    SandboxDatabaseExecuteInput, SandboxInstanceEventPublishInput, SandboxInstanceReadLogsInput,
    SandboxInstanceWatchInput, SandboxProcessSendInput, SandboxProcessStartInput,
    SandboxProcessTerminateInput, SandboxServiceCallInput, SandboxToolCallHistoryReadInput,
    SandboxWorkerCallInput, SandboxWorkerOpenInput,
} from "./Protocol.js";
import type { ExtensionSandboxWorkerProcessBridge } from "./WorkerProcesses.js";
import type { ExtensionSandboxWorkerSessions } from "./WorkerSessions.js";

export interface SandboxInstanceControlPolicy {
    readonly controlInstances: readonly ControlInstanceAdminOperation[];
    readonly disabledExtensions?: readonly string[];
    readonly instanceId?: string;
    readonly leases?: RevocationLeaseManager;
    readonly registry?: ObjectRegistry;
    readonly remoteAcl?: readonly string[];
}

export interface SandboxCapabilityDispatcherOptions {
    artifacts: ExtensionArtifactCapability;
    assets: ExtensionAssetCapability;
    config?: ExtensionConfig;
    configCore?: ExtensionCoreConfigCapability;
    contextObserve: ExtensionContextObserveCapability;
    database?: ExtensionDatabaseCapabilityControl;
    instanceEventPublish: ExtensionInstanceEventPublishCapability;
    instanceManage: ExtensionInstanceManageCapability;
    instanceObserve: ExtensionInstanceObserveCapability;
    isInstanceMasked?: (ctxId: string, instance: string) => boolean;
    leases?: RevocationLeaseManager;
    processes: ExtensionSandboxProcessBridge;
    registry?: ObjectRegistry;
    resolveInstancePolicy?: (entryInstance: string) => SandboxInstanceControlPolicy | undefined;
    resolveInvocationToken?: (token: string) => ResolvedSandboxInvocationToken | undefined;
    secrets?: ExtensionSecretCapability;
    send: (message: ExtensionHostToSandboxMessage) => void;
    services?: ExtensionServiceCapability;
    sessions: ExtensionSandboxWorkerSessions;
    toolCallHistory: ToolCallHistoryCapability;
    workerProcesses: ExtensionSandboxWorkerProcessBridge;
}

export interface CapabilityDispatchContext {
    readonly id: string;
    readonly invocationAborted?: boolean;
    readonly scope?: ExtensionPointSandboxInvocationScope;
    readonly signal: AbortSignal;
}

type CapabilityHandler<Op extends SandboxCapabilityOp> = (
    context: CapabilityDispatchContext,
    input: unknown,
) => Promise<SandboxCapabilityOutput<Op>> | SandboxCapabilityOutput<Op>;

type CapabilityHandlerTable = {
    readonly [Op in SandboxCapabilityOp]: CapabilityHandler<Op>;
};

interface ModelArtifactScope {
    readonly ctxId?: string;
    readonly effectiveContextId: string;
    readonly entryInstance: string;
    readonly entryPolicy: SandboxInstanceControlPolicy;
    readonly kind: "model";
}

type ArtifactScope =
    | { readonly kind: "unscoped" }
    | { readonly kind: "owner" }
    | ModelArtifactScope;

type ScopedArtifactCapability = ExtensionArtifactCapability & {
    createShare(
        value: ExtensionArtifactShareInput,
        meta?: ArtifactOwnershipOptions,
    ): Promise<ExtensionArtifactShareRecord>;
    startTransfer(
        value: ExtensionArtifactTransferInput,
        meta?: ArtifactOwnershipOptions,
    ): Promise<ExtensionArtifactTransferResult>;
};

type InstanceManageOp =
    | "create"
    | "createSchema"
    | "delete"
    | "disable"
    | "enable"
    | "start"
    | "stop"
    | "validateCreate";

export class SandboxCapabilityDispatcher {
    readonly #handlers: CapabilityHandlerTable;
    readonly #resolveInvocationToken?: (
        token: string,
    ) => ResolvedSandboxInvocationToken | undefined;

    constructor(options: SandboxCapabilityDispatcherOptions) {
        const requireCap = <T>(value: T | undefined, label: string): T => {
            if (value !== undefined) return value;
            throw new Error(`Extension sandbox ${label} is unavailable.`);
        };
        const enforceScope = options.resolveInvocationToken !== undefined;
        const isMasked = (ctxId: string | undefined, instance: string): boolean =>
            ctxId !== undefined && options.isInstanceMasked?.(ctxId, instance) === true;

        const assertNotAborted = (ctx: CapabilityDispatchContext, operation: string): void => {
            if (ctx.invocationAborted === true) {
                throw new Error(`Extension invocation was cancelled before ${operation} could run.`);
            }
        };

        const resolveAuthorizedScope = (
            ctx: CapabilityDispatchContext,
            operation: string,
        ):
            | { readonly kind: "unscoped" }
            | { readonly kind: "owner" }
            | {
                  readonly entryInstance: string;
                  readonly entryPolicy: SandboxInstanceControlPolicy;
                  readonly kind: "model";
                  readonly scope: ExtensionPointSandboxInvocationScope;
              } => {
            if (!enforceScope) return { kind: "unscoped" };
            assertNotAborted(ctx, operation);
            const scope = ctx.scope;
            if (scope === undefined) {
                throw new Error(`${operation} requires an active authorized invocation.`);
            }
            if (scope.localOwner) return { kind: "owner" };
            const entryInstance = scope.entryInstance ?? scope.instance;
            const entryPolicy =
                entryInstance === undefined ? undefined : options.resolveInstancePolicy?.(entryInstance);
            if (entryInstance === undefined || entryPolicy === undefined) {
                throw new Error(`${operation} is not authorized in this space.`);
            }
            return { entryInstance, entryPolicy, kind: "model", scope };
        };

        const assertInstanceManageAuthorized = (
            ctx: CapabilityDispatchContext,
            operation: InstanceManageOp,
            targetOrDraft?: { readonly draft?: ExtensionJsonValue; readonly targetName?: string },
        ): void => {
            const resolved = resolveAuthorizedScope(ctx, `instanceManage.${operation}`);
            if (resolved.kind !== "model") return;
            const { entryInstance, entryPolicy, scope } = resolved;
            if (operation === "create" || operation === "createSchema" || operation === "validateCreate") {
                if (!entryPolicy.controlInstances.includes("create")) {
                    throw new Error(`Instance administration (create) is not mounted on ${entryInstance}.`);
                }
                if (targetOrDraft?.draft !== undefined) {
                    assertDraftSecurityWithinEntry(targetOrDraft.draft, entryInstance, entryPolicy);
                }
                return;
            }
            const requiredOp: ControlInstanceAdminOperation =
                operation === "start" ? "enable" : operation === "stop" ? "disable" : operation;
            if (!entryPolicy.controlInstances.includes(requiredOp)) {
                throw new Error(`Instance administration (${operation}) is not mounted on ${entryInstance}.`);
            }
            const target = targetOrDraft?.targetName;
            if (target !== undefined) {
                if (!isRemoteInstanceAllowed(entryInstance, target, entryPolicy.remoteAcl)) {
                    throw new Error(`Target instance ${target} is not accessible from ${entryInstance}.`);
                }
                if (isMasked(scope.ctxId, target)) {
                    throw new Error(`Instance ${target} is masked in this Context.`);
                }
            }
        };

        const resolveArtifactScope = (
            ctx: CapabilityDispatchContext,
            operation: string,
        ): ArtifactScope => {
            const resolved = resolveAuthorizedScope(ctx, operation);
            if (resolved.kind !== "model") return resolved;
            const { entryInstance, entryPolicy, scope } = resolved;
            const isStateless = scope.ctxId === undefined || scope.ctxId === statelessMcpContextId;
            if (isStateless && entryPolicy.instanceId === undefined) {
                throw new Error(`${operation} requires a stable entry instance identity.`);
            }
            return {
                ...(isStateless ? {} : { ctxId: scope.ctxId! }),
                effectiveContextId: isStateless
                    ? statelessContextIdForInstance(entryPolicy.instanceId!)
                    : scope.ctxId!,
                entryInstance,
                entryPolicy,
                kind: "model",
            };
        };

        const assertArtifactExtensionEnabled = (instanceName: string): void => {
            if (options.resolveInstancePolicy?.(instanceName)?.disabledExtensions?.includes("artifact") === true) {
                throw new Error(`Extension "artifact" is disabled on instance "${instanceName}".`);
            }
        };

        const assertModelArtifactTargetAllowed = (
            scope: ModelArtifactScope,
            instanceName: string,
            requireExtensionEnabled: boolean,
        ): SandboxInstanceControlPolicy => {
            if (instanceName === "host") {
                throw new Error('Model artifact operations cannot target the Control "host".');
            }
            if (!isRemoteInstanceAllowed(scope.entryInstance, instanceName, scope.entryPolicy.remoteAcl)) {
                throw new Error(`Instance ${instanceName} is not accessible from ${scope.entryInstance}.`);
            }
            if (isMasked(scope.ctxId, instanceName)) {
                throw new Error(`Instance ${instanceName} is masked in this Context.`);
            }
            const targetPolicy = options.resolveInstancePolicy?.(instanceName);
            if (targetPolicy === undefined) {
                throw new Error(`Instance ${instanceName} is unavailable.`);
            }
            if (requireExtensionEnabled && targetPolicy.disabledExtensions?.includes("artifact") === true) {
                throw new Error(`Extension "artifact" is disabled on instance "${instanceName}".`);
            }
            return targetPolicy;
        };

        const matchesLiveInstanceIdentity = (
            instanceName: string,
            recordedInstanceId: string | undefined,
        ): boolean => {
            if (options.resolveInstancePolicy === undefined || recordedInstanceId === undefined) {
                return false;
            }
            const liveId = options.resolveInstancePolicy(instanceName)?.instanceId;
            return liveId !== undefined && liveId.trim().toLowerCase() === recordedInstanceId.trim().toLowerCase();
        };

        const isArtifactEndpointVisible = (
            scope: ModelArtifactScope,
            instance: string,
            recordedInstanceId: string | undefined,
            requireArtifactEnabled: boolean,
        ): boolean =>
            instance !== "host" &&
            isRemoteInstanceAllowed(scope.entryInstance, instance, scope.entryPolicy.remoteAcl) &&
            !isMasked(scope.ctxId, instance) &&
            matchesLiveInstanceIdentity(instance, recordedInstanceId) &&
            (!requireArtifactEnabled ||
                options.resolveInstancePolicy?.(instance)?.disabledExtensions?.includes("artifact") !== true);

        const isShareVisibleToModel = (
            scope: ModelArtifactScope,
            share: ExtensionArtifactShareRecord,
        ): boolean =>
            share.createdByContextId === scope.effectiveContextId &&
            isArtifactEndpointVisible(scope, share.source.instance, share.ownerInstanceId, true);

        const isTransferVisibleToModel = (
            scope: ModelArtifactScope,
            transfer: ExtensionArtifactTransferRecord,
        ): boolean =>
            transfer.createdByContextId === scope.effectiveContextId &&
            isArtifactEndpointVisible(scope, transfer.source.instance, transfer.ownerInstanceId, true) &&
            isArtifactEndpointVisible(scope, transfer.target.instance, transfer.targetInstanceId, false);

        const guardModelArtifactTarget = (
            ctx: CapabilityDispatchContext,
            operation: string,
            instance: string,
        ): void => {
            const scope = resolveArtifactScope(ctx, operation);
            if (scope.kind === "model") assertModelArtifactTargetAllowed(scope, instance, false);
        };

        const assertTransferVisibleIfModel = async (
            ctx: CapabilityDispatchContext,
            operation: string,
            transferId: string,
        ): Promise<void> => {
            const scope = resolveArtifactScope(ctx, operation);
            if (scope.kind !== "model") return;
            const record = await options.artifacts.getTransfer(transferId);
            if (!isTransferVisibleToModel(scope, record)) {
                throw new Error(`Artifact transfer ${transferId} was not found.`);
            }
        };

        const authorizeArtifactWrite = (
            ctx: CapabilityDispatchContext,
            operation: string,
            label: string,
            sourceInstance: string,
            authorityInstance: string,
            targetInstance?: string,
        ): ArtifactOwnershipOptions | undefined => {
            const scope = resolveArtifactScope(ctx, operation);
            if (scope.kind === "owner") {
                assertArtifactExtensionEnabled(sourceInstance);
                if (targetInstance !== undefined) assertArtifactExtensionEnabled(targetInstance);
                return undefined;
            }
            if (scope.kind !== "model") return undefined;
            const sourcePolicy = assertModelArtifactTargetAllowed(scope, sourceInstance, true);
            const targetPolicy =
                targetInstance === undefined
                    ? undefined
                    : assertModelArtifactTargetAllowed(scope, targetInstance, true);
            if (authorityInstance !== sourceInstance) {
                throw new Error(`Model ${label} cannot override authorityInstance to ${authorityInstance}.`);
            }
            return compact({
                createdByContextId: scope.effectiveContextId,
                ownerInstanceId: sourcePolicy.instanceId,
                targetInstanceId: targetPolicy?.instanceId,
            });
        };

        const scopedArtifacts = options.artifacts as ScopedArtifactCapability;
        const manageByName =
            <Op extends "delete" | "disable" | "enable" | "start" | "stop">(
                op: Op,
                voidResult: boolean,
            ): CapabilityHandler<`instanceManage.${Op}`> =>
            async (ctx, input) => {
                const name = readStringField(input, "name");
                assertInstanceManageAuthorized(ctx, op, { targetName: name });
                const result = await options.instanceManage[op](name);
                return (voidResult ? undefined : result) as SandboxCapabilityOutput<`instanceManage.${Op}`>;
            };

        const manageByDraft =
            <Op extends "create" | "validateCreate">(
                op: Op,
            ): CapabilityHandler<`instanceManage.${Op}`> =>
            async (ctx, input) => {
                const draft = readRequiredJsonField(requireRecord(input, "instanceManage"), "draft");
                assertInstanceManageAuthorized(ctx, op, { draft });
                return (await options.instanceManage[op](draft)) as SandboxCapabilityOutput<`instanceManage.${Op}`>;
            };

        const workerSessionCall = async ({ id, signal }: CapabilityDispatchContext, input: unknown) =>
            (await options.sessions.callTool(id, parseWorkerCallInput(input), signal)) as ExtensionJsonValue;
        const workerSessionClose = async (_ctx: CapabilityDispatchContext, input: unknown) => {
            await options.sessions.close(readStringField(input, "sessionId"));
        };
        const transferById =
            <Op extends "cancelTransfer" | "waitForTransfer">(
                op: Op,
            ): CapabilityHandler<`artifacts.${Op}`> =>
            async (ctx, input) => {
                const transferId = readStringField(input, "transferId");
                await assertTransferVisibleIfModel(ctx, `artifacts.${op}`, transferId);
                return (await options.artifacts[op](transferId)) as SandboxCapabilityOutput<`artifacts.${Op}`>;
            };

        this.#resolveInvocationToken = options.resolveInvocationToken;
        this.#handlers = {
            "artifacts.cancelTransfer": transferById("cancelTransfer"),
            "artifacts.commitDirectory": async (ctx, input) => {
                const parsed = parseArtifactDirectoryCommitInput(input);
                guardModelArtifactTarget(ctx, "artifacts.commitDirectory", parsed.instance);
                return await options.artifacts.commitDirectory(parsed);
            },
            "artifacts.createShare": async (ctx, input) => {
                const parsed = parseArtifactShareInput(input);
                const ownership = authorizeArtifactWrite(
                    ctx,
                    "artifacts.createShare",
                    "artifact.share",
                    parsed.source.instance,
                    parsed.authorityInstance,
                );
                return ownership === undefined
                    ? await options.artifacts.createShare(parsed)
                    : await scopedArtifacts.createShare(parsed, ownership);
            },
            "artifacts.getTransfer": async (ctx, input) => {
                const transferId = readStringField(input, "transferId");
                const scope = resolveArtifactScope(ctx, "artifacts.getTransfer");
                const record = await options.artifacts.getTransfer(transferId);
                if (scope.kind === "model" && !isTransferVisibleToModel(scope, record)) {
                    throw new Error(`Artifact transfer ${transferId} was not found.`);
                }
                return record;
            },
            "artifacts.inspectDirectory": async (ctx, input) => {
                const record = requireRecord(input, "artifacts.inspectDirectory");
                const instance = readNonEmptyString(record, "instance");
                const artifactId = readNonEmptyString(record, "artifactId");
                guardModelArtifactTarget(ctx, "artifacts.inspectDirectory", instance);
                return await options.artifacts.inspectDirectory(instance, artifactId);
            },
            "artifacts.listDirectories": async (ctx, input) => {
                const instance = readStringField(input, "instance");
                guardModelArtifactTarget(ctx, "artifacts.listDirectories", instance);
                return await options.artifacts.listDirectories(instance);
            },
            "artifacts.listShares": async (ctx) => {
                const scope = resolveArtifactScope(ctx, "artifacts.listShares");
                const all = await options.artifacts.listShares();
                return scope.kind === "model" ? all.filter((s) => isShareVisibleToModel(scope, s)) : all;
            },
            "artifacts.listTransfers": async (ctx) => {
                const scope = resolveArtifactScope(ctx, "artifacts.listTransfers");
                const all = await options.artifacts.listTransfers();
                return scope.kind === "model" ? all.filter((t) => isTransferVisibleToModel(scope, t)) : all;
            },
            "artifacts.retainText": async (ctx, input) => {
                const record = requireRecord(input, "artifacts.retainText");
                const instance = readNonEmptyString(record, "instance");
                const text = readNonEmptyString(record, "text");
                guardModelArtifactTarget(ctx, "artifacts.retainText", instance);
                return await options.artifacts.retainText(instance, text);
            },
            "artifacts.revokeShare": async (ctx, input) => {
                const shareId = readStringField(input, "shareId");
                const scope = resolveArtifactScope(ctx, "artifacts.revokeShare");
                if (scope.kind === "model") {
                    const existing = (await options.artifacts.listShares()).find((e) => e.shareId === shareId);
                    if (existing === undefined || !isShareVisibleToModel(scope, existing)) {
                        throw new Error(`Artifact share ${shareId} was not found.`);
                    }
                }
                return await options.artifacts.revokeShare(shareId);
            },
            "artifacts.startTransfer": async (ctx, input) => {
                const parsed = parseArtifactTransferInput(input);
                const scope = resolveArtifactScope(ctx, "artifacts.startTransfer");
                const ownership = authorizeArtifactWrite(
                    ctx,
                    "artifacts.startTransfer",
                    "artifact.transfer",
                    parsed.source.instance,
                    parsed.authorityInstance,
                    parsed.target.instance,
                );
                if (ownership === undefined) {
                    return await options.artifacts.startTransfer(parsed);
                }
                const leaseManager =
                    scope.kind === "model" ? (options.leases ?? scope.entryPolicy.leases) : undefined;
                if (scope.kind !== "model" || leaseManager === undefined) {
                    return await scopedArtifacts.startTransfer(parsed, ownership);
                }
                const registry = options.registry ?? scope.entryPolicy.registry ?? leaseManager.registry;
                const entryId = scope.entryPolicy.instanceId?.trim().toLowerCase();
                const sourceId = ownership.ownerInstanceId?.trim().toLowerCase();
                const targetId = ownership.targetInstanceId?.trim().toLowerCase();
                const trackedCtxId =
                    scope.ctxId !== undefined && registry.getContext(scope.ctxId) !== undefined
                        ? scope.ctxId
                        : undefined;
                const trackedInstances = new Set<string>();
                const trackedArtifactCaps = new Set<string>();
                for (const id of [entryId, sourceId, targetId]) {
                    if (id === undefined) continue;
                    if (registry.getInstanceById(id) !== undefined) trackedInstances.add(id);
                    if (registry.getCapability(id, "artifact") !== undefined) trackedArtifactCaps.add(id);
                }
                const isRegistryValid = (id: string | undefined): boolean => {
                    if (id === undefined) return true;
                    const regInst = registry.getInstanceById(id);
                    if (regInst === undefined ? trackedInstances.has(id) : (!regInst.enabled || regInst.status !== "active")) {
                        return false;
                    }
                    const regCap = registry.getCapability(id, "artifact");
                    if (regCap === undefined ? trackedArtifactCaps.has(id) : regCap.status !== "active") {
                        return false;
                    }
                    return true;
                };
                const isEndpointLive = (
                    liveEntry: SandboxInstanceControlPolicy,
                    instanceName: string,
                    expectedId: string | undefined,
                ): boolean => {
                    if (instanceName === "host") return false;
                    if (!isRemoteInstanceAllowed(scope.entryInstance, instanceName, liveEntry.remoteAcl)) return false;
                    if (isMasked(scope.ctxId, instanceName)) return false;
                    const livePolicy = options.resolveInstancePolicy?.(instanceName);
                    if (livePolicy === undefined) return false;
                    if (expectedId !== undefined && livePolicy.instanceId?.trim().toLowerCase() !== expectedId) return false;
                    if (livePolicy.disabledExtensions?.includes("artifact") === true) return false;
                    return isRegistryValid(expectedId);
                };
                const allEndpointIdsResolved =
                    entryId !== undefined && sourceId !== undefined && targetId !== undefined;
                const instanceIds = allEndpointIdsResolved
                    ? [...new Set([sourceId, targetId, entryId])]
                    : undefined;
                let transferId: string | undefined;
                let revokedBeforeStart = false;
                const lease = leaseManager.create({
                    dependencies: {
                        ...(scope.ctxId === undefined ? {} : { ctxId: scope.ctxId }),
                        extensionIds: ["artifact"],
                        ...(instanceIds === undefined ? {} : { instanceIds }),
                        policyScope: true,
                    },
                    onRevoke: async () => {
                        if (transferId !== undefined) {
                            await options.artifacts.cancelTransfer(transferId).catch(() => undefined);
                        } else {
                            revokedBeforeStart = true;
                        }
                    },
                    revalidate: () => {
                        const liveEntry = options.resolveInstancePolicy?.(scope.entryInstance);
                        if (liveEntry === undefined) return false;
                        if (entryId !== undefined && liveEntry.instanceId?.trim().toLowerCase() !== entryId) return false;
                        if (!isRegistryValid(entryId)) return false;
                        if (trackedCtxId !== undefined && registry.getContext(trackedCtxId)?.status !== "active") return false;
                        return (
                            isEndpointLive(liveEntry, parsed.source.instance, sourceId) &&
                            isEndpointLive(liveEntry, parsed.target.instance, targetId)
                        );
                    },
                });
                try {
                    const result = await scopedArtifacts.startTransfer(parsed, { ...ownership, lease });
                    transferId = result.transfer.transferId;
                    if (revokedBeforeStart || lease.signal.aborted) {
                        await options.artifacts.cancelTransfer(transferId).catch(() => undefined);
                    }
                    return result;
                } catch (error) {
                    lease.dispose();
                    throw error;
                }
            },
            "artifacts.waitForTransfer": transferById("waitForTransfer"),

            "assets.installBundle": async (_ctx, input) =>
                await options.assets.installBundle(readStringField(input, "sourcePath")),
            "assets.installDirectory": async (_ctx, input) =>
                await options.assets.installDirectory(readStringField(input, "sourcePath")),
            "assets.listBundles": async () => await options.assets.listBundles(),
            "assets.projectBundle": async ({ signal }, input) => {
                const value = parseAssetProjectInput(input);
                return await options.assets.projectBundle({
                    ...compact({ overwrite: value.overwrite }),
                    generation: value.generation,
                    signal,
                    target: { ...value.target },
                });
            },
            "assets.removeBundle": async (_ctx, input) => {
                await options.assets.removeBundle(readStringField(input, "generation"));
            },
            "assets.resolveBundle": async (_ctx, input) =>
                await options.assets.resolveBundle(readStringField(input, "generation")),

            "config.get": async (_ctx, input) =>
                await requireCap(options.config, "Config").get(readStringField(input, "path")),
            "config.update": async (_ctx, input) => {
                await requireCap(options.config, "Config").update(
                    requireRecord(input, "config.update") as SandboxConfigUpdateInput,
                );
            },
            "configCore.get": async (_ctx, input) =>
                await requireCap(options.configCore, "config.core capability").get(readStringField(input, "path")),
            "configCore.update": async (_ctx, input) => {
                await requireCap(options.configCore, "config.core capability").update(
                    requireRecord(input, "config.update") as SandboxConfigUpdateInput,
                );
            },

            "contextObserve.list": async (_ctx, input) =>
                await options.contextObserve.list(parseContextObserveListInput(input)),

            "database.begin": (_ctx, input) =>
                requireCap(options.database, "Database capability").begin(readStringField(input, "id")),
            "database.close": (_ctx, input) => {
                requireCap(options.database, "Database capability").closeHandle(readStringField(input, "id"));
            },
            "database.end": (_ctx, input) => {
                const record = requireRecord(input, "database.end");
                if (typeof record.commit !== "boolean") {
                    throw new TypeError("Database commit flag must be boolean.");
                }
                requireCap(options.database, "Database capability").end(
                    readNonEmptyString(record, "id"),
                    readNonEmptyString(record, "transaction"),
                    record.commit,
                );
            },
            "database.execute": (_ctx, input) => {
                const parsed = parseDatabaseExecuteInput(input);
                const command: ExtensionSqlCommand = {
                    ...compact({ parameters: parsed.parameters }),
                    mode: parsed.mode,
                    sql: parsed.sql,
                };
                return requireCap(options.database, "Database capability").execute(
                    parsed.id,
                    command,
                    parsed.transaction,
                );
            },
            "database.open": async (_ctx, input) =>
                await requireCap(options.database, "Database capability").openHandle(readStringField(input, "name")),

            "instanceEventPublish.appendEvent": async (_ctx, input) => {
                const value = parseInstanceEventPublishInput(input);
                await options.instanceEventPublish.appendEvent(value.name, value.type, value.data);
            },

            "instanceManage.create": manageByDraft("create"),
            "instanceManage.createSchema": async (ctx) => {
                assertInstanceManageAuthorized(ctx, "createSchema");
                return await options.instanceManage.createSchema();
            },
            "instanceManage.delete": manageByName("delete", true),
            "instanceManage.disable": manageByName("disable", true),
            "instanceManage.enable": manageByName("enable", true),
            "instanceManage.start": manageByName("start", false),
            "instanceManage.stop": manageByName("stop", false),
            "instanceManage.validateCreate": manageByDraft("validateCreate"),

            "instanceObserve.list": async () => await options.instanceObserve.list(),
            "instanceObserve.listEnvs": async () =>
                options.instanceObserve.listEnvs === undefined ? [] : await options.instanceObserve.listEnvs(),
            "instanceObserve.resolveEnv": async (_ctx, input) => {
                const record = requireRecord(input, "instanceObserve.resolveEnv");
                const instance = readNonEmptyString(record, "instance");
                const workspace = readNonEmptyString(record, "workspace");
                return options.instanceObserve.resolveEnv === undefined
                    ? null
                    : ((await options.instanceObserve.resolveEnv(instance, workspace)) ?? null);
            },
            "instanceObserve.readLogs": async (_ctx, input) => {
                const value = parseInstanceReadLogsInput(input);
                return await options.instanceObserve.readLogs(value.name, value.query);
            },
            "instanceObserve.refresh": async (_ctx, input) =>
                await options.instanceObserve.refresh(readStringField(input, "name")),
            "instanceObserve.snapshot": async (_ctx, input) =>
                await options.instanceObserve.snapshot(readStringField(input, "name")),
            "instanceObserve.watchEvents": async ({ id, signal }, input) => {
                const value = parseInstanceWatchInput(input);
                const emit = (payload: ExtensionJsonValue) =>
                    options.send({ id, type: "capabilityProgress", value: payload });
                await options.instanceObserve.watchEvents(value.name, {
                    ...(value.eventTypes === undefined ? {} : { eventTypes: [...value.eventTypes] }),
                    fromSeq: value.fromSeq,
                    ...(value.seed === true
                        ? {
                              onSeed: async (seed: {
                                  events: readonly ExtensionInstanceEvent[];
                                  lastSeq: number;
                              }) =>
                                  emit({
                                      kind: "seed",
                                      seed: { events: seed.events.map((e) => ({ ...e })), lastSeq: seed.lastSeq },
                                  } as ExtensionJsonValue),
                          }
                        : {}),
                    onEvent: async (event) => emit({ event: { ...event }, kind: "event" } as ExtensionJsonValue),
                    onGap: async (gap) => emit({ gap: { ...gap }, kind: "gap" } as ExtensionJsonValue),
                    signal,
                });
            },

            "processes.send": async (_ctx, input) => {
                await options.processes.send(parseProcessSendInput(input));
            },
            "processes.start": async (_ctx, input) =>
                await options.processes.start(parseProcessStartInput(input)),
            "processes.terminate": async (_ctx, input) => {
                await options.processes.terminate(parseProcessTerminateInput(input));
            },

            "secrets.get": async (_ctx, input) =>
                await requireCap(options.secrets, "secrets capability").get(readStringField(input, "key")),
            "secrets.has": async (_ctx, input) =>
                await requireCap(options.secrets, "secrets capability").has(readStringField(input, "key")),
            "secrets.list": async () => await requireCap(options.secrets, "secrets capability").list(),

            "services.call": async (ctx, input) => {
                assertNotAborted(ctx, "services.call");
                const value = parseServiceCallInput(input);
                const callContext: ExtensionServiceCallContext = enforceScope
                    ? buildAuthoritativeServiceCallContext(
                          ctx.scope,
                          value.context,
                          ctx.signal,
                          options.resolveInstancePolicy,
                          options.isInstanceMasked,
                      )
                    : { ...(value.context ?? {}), localOwner: false, signal: ctx.signal };
                return await requireCap(options.services, "services capability").call({
                    ...compact({ input: value.input }),
                    context: callContext,
                    operation: value.operation,
                    serviceId: value.serviceId,
                });
            },
            "services.has": async (_ctx, input) =>
                await requireCap(options.services, "services capability").has(readStringField(input, "serviceId")),
            "services.list": async (_ctx, input) =>
                await requireCap(options.services, "services capability").list(parseServiceListExtensionId(input)),

            "toolCallHistory.listInstances": async () => await options.toolCallHistory.listInstances(),
            "toolCallHistory.read": async (_ctx, input) => {
                const value = parseToolCallHistoryReadInput(input);
                return await options.toolCallHistory.read(value.instance, value.query);
            },

            "workerDelegate.callTool": workerSessionCall,
            "workerDelegate.closeSession": workerSessionClose,
            "workerDelegate.openSession": async (_ctx, input) =>
                await options.sessions.open("delegate", parseWorkerOpenInput(input)),
            "workerExecute.callTool": workerSessionCall,
            "workerExecute.closeSession": workerSessionClose,
            "workerExecute.openSession": async (_ctx, input) =>
                await options.sessions.open("execute", parseWorkerOpenInput(input)),

            "workerProcesses.close": async (_ctx, input) => {
                await options.workerProcesses.close(readStringField(input, "processId"));
            },
            "workerProcesses.finish": async (_ctx, input) => {
                await options.workerProcesses.finish(readStringField(input, "processId"));
            },
            "workerProcesses.read": async (_ctx, input) =>
                await options.workerProcesses.read(readStringField(input, "processId")),
            "workerProcesses.start": async ({ signal }, input) =>
                await options.workerProcesses.start(parseWorkerProcessStartInput(input), signal),
            "workerProcesses.write": async (_ctx, input) => {
                const record = requireRecord(input, "workerProcesses.write");
                await options.workerProcesses.write(
                    readNonEmptyString(record, "processId"),
                    readString(record, "data"),
                );
            },
        };
    }

    async dispatch(
        id: string,
        operation: SandboxCapabilityOp,
        input: unknown,
        signal: AbortSignal,
        invocationToken?: string,
    ): Promise<unknown> {
        if (!Object.hasOwn(this.#handlers, operation)) {
            throw new TypeError(`Unsupported Extension sandbox capability operation: ${String(operation)}.`);
        }
        let resolvedToken: ResolvedSandboxInvocationToken | undefined;
        if (this.#resolveInvocationToken !== undefined && invocationToken !== undefined) {
            resolvedToken =
                typeof invocationToken === "string" && invocationToken.length > 0
                    ? this.#resolveInvocationToken(invocationToken)
                    : undefined;
            if (resolvedToken === undefined) {
                throw new Error("Invalid or expired extension invocation token.");
            }
        }
        return await this.#handlers[operation](
            {
                id,
                ...(resolvedToken === undefined
                    ? {}
                    : { invocationAborted: resolvedToken.aborted, scope: resolvedToken.scope }),
                signal,
            },
            input,
        );
    }
}

function compact<T extends Record<string, unknown>>(
    entries: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(entries)) {
        if (value !== undefined) out[key] = value;
    }
    return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

function requireRecord(input: unknown, label: string): Record<string, unknown> {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
        throw new TypeError(`Extension sandbox capability ${label} input must be an object.`);
    }
    return input as Record<string, unknown>;
}

function opt<T>(
    record: Record<string, unknown>,
    field: string,
    read: (rec: Record<string, unknown>, key: string) => T,
): T | undefined {
    return record[field] === undefined ? undefined : read(record, field);
}

function readChecked<T>(
    record: Record<string, unknown>,
    field: string,
    check: (value: unknown) => value is T,
    description: string,
): T {
    const value = record[field];
    if (!check(value)) {
        throw new TypeError(`Extension sandbox capability ${field} must be ${description}.`);
    }
    return value;
}

const readStringField = (input: unknown, field: string): string =>
    readNonEmptyString(requireRecord(input, field), field);
const readNonEmptyString = (record: Record<string, unknown>, field: string): string =>
    readChecked(record, field, (v): v is string => typeof v === "string" && v.length > 0, "a non-empty string");
const readString = (record: Record<string, unknown>, field: string): string =>
    readChecked(record, field, (v): v is string => typeof v === "string", "a string");
const readBoolean = (record: Record<string, unknown>, field: string): boolean =>
    readChecked(record, field, (v): v is boolean => typeof v === "boolean", "a boolean");
const readFiniteNumber = (record: Record<string, unknown>, field: string): number =>
    readChecked(record, field, (v): v is number => typeof v === "number" && Number.isFinite(v), "a finite number");
const readSafeInteger = (record: Record<string, unknown>, field: string): number =>
    readChecked(record, field, (v): v is number => typeof v === "number" && Number.isSafeInteger(v), "a safe integer");
const readStringArray = (record: Record<string, unknown>, field: string): string[] => [
    ...readChecked(
        record,
        field,
        (v): v is string[] => Array.isArray(v) && v.every((entry) => typeof entry === "string"),
        "an array of strings",
    ),
];

function readStringRecord(record: Record<string, unknown>, field: string): Record<string, string> {
    const object = requireRecord(record[field], field);
    const result: Record<string, string> = {};
    for (const [key, entry] of Object.entries(object)) {
        if (typeof entry !== "string") {
            throw new TypeError(`Extension sandbox capability ${field}.${key} must be a string.`);
        }
        result[key] = entry;
    }
    return result;
}

function readRequiredJsonField(record: Record<string, unknown>, field: string): ExtensionJsonValue {
    if (!(field in record) || record[field] === undefined) {
        throw new TypeError(`Extension sandbox capability ${field} is required.`);
    }
    return record[field] as ExtensionJsonValue;
}

function parseArtifactSource(value: unknown): ExtensionArtifactSource {
    const record = requireRecord(value, "source");
    const instance = readNonEmptyString(record, "instance");
    const handle = opt(record, "handle", readNonEmptyString);
    const path = opt(record, "path", readNonEmptyString);
    const workspace = opt(record, "workspace", readNonEmptyString);
    if (handle !== undefined) {
        if (path !== undefined || workspace !== undefined) {
            throw new TypeError("Extension sandbox capability source cannot mix handle with path/workspace.");
        }
        return { handle, instance };
    }
    if (path === undefined || workspace === undefined) {
        throw new TypeError("Extension sandbox capability source requires handle or path and workspace.");
    }
    return { instance, path, workspace };
}

function parseArtifactTarget(value: unknown): ExtensionArtifactTarget {
    const record = requireRecord(value, "target");
    return {
        instance: readNonEmptyString(record, "instance"),
        path: readNonEmptyString(record, "path"),
        workspace: readNonEmptyString(record, "workspace"),
    };
}

function parseArtifactShareInput(input: unknown): SandboxArtifactShareInput {
    const record = requireRecord(input, "artifacts.createShare");
    return {
        ...compact({
            expiresInSeconds: opt(record, "expiresInSeconds", readFiniteNumber),
            maxDownloads: opt(record, "maxDownloads", readSafeInteger),
        }),
        authorityInstance: readNonEmptyString(record, "authorityInstance"),
        source: parseArtifactSource(record.source),
    };
}

function parseArtifactTransferInput(input: unknown): SandboxArtifactTransferInput {
    const record = requireRecord(input, "artifacts.startTransfer");
    return {
        ...compact({ overwrite: opt(record, "overwrite", readBoolean) }),
        authorityInstance: readNonEmptyString(record, "authorityInstance"),
        source: parseArtifactSource(record.source),
        target: parseArtifactTarget(record.target),
    };
}

function parseAssetProjectInput(input: unknown): SandboxAssetProjectInput {
    const record = requireRecord(input, "assets.projectBundle");
    const targetRecord = requireRecord(record.target, "target");
    return {
        ...compact({ overwrite: opt(record, "overwrite", readBoolean) }),
        generation: readNonEmptyString(record, "generation"),
        target: {
            collection: readNonEmptyString(targetRecord, "collection"),
            instance: readNonEmptyString(targetRecord, "instance"),
            key: readNonEmptyString(targetRecord, "key"),
        },
    };
}

function parseContextObserveListInput(input: unknown): ExtensionContextQuery | undefined {
    if (input === undefined) return undefined;
    const record = requireRecord(input, "contextObserve.list");
    const status = record.status;
    if (status !== undefined && status !== "active" && status !== "expired" && status !== "disabled") {
        throw new TypeError("Extension sandbox capability status must be active, expired, or disabled.");
    }
    return compact({
        instance: opt(record, "instance", readString),
        status: status as ExtensionContextQuery["status"],
        workspace: opt(record, "workspace", readString),
    });
}

function parseDatabaseExecuteInput(input: unknown): SandboxDatabaseExecuteInput {
    const record = requireRecord(input, "database.execute");
    const id = readNonEmptyString(record, "id");
    const sql = readNonEmptyString(record, "sql");
    const mode = record.mode;
    if (mode !== "all" && mode !== "exec" && mode !== "get" && mode !== "run") {
        throw new TypeError("Unsupported database command mode.");
    }
    if (record.parameters !== undefined && !Array.isArray(record.parameters)) {
        throw new TypeError("Database parameters must be an array.");
    }
    return {
        ...compact({
            parameters: record.parameters as readonly ExtensionSqlValue[] | undefined,
            transaction: opt(record, "transaction", readNonEmptyString),
        }),
        id,
        mode,
        sql,
    };
}

function parseInstanceReadLogsInput(input: unknown): SandboxInstanceReadLogsInput {
    const record = requireRecord(input, "instanceObserve.readLogs");
    const name = readNonEmptyString(record, "name");
    if (record.query === undefined) return { name };
    const queryRecord = requireRecord(record.query, "query");
    const query: ExtensionInstanceLogQuery = compact({
        fromSeq: opt(queryRecord, "fromSeq", readSafeInteger),
        limit: opt(queryRecord, "limit", readSafeInteger),
        maxDecodedBytes: opt(queryRecord, "maxDecodedBytes", readSafeInteger),
    });
    return { name, query };
}

function parseInstanceWatchInput(input: unknown): SandboxInstanceWatchInput {
    const record = requireRecord(input, "instanceObserve.watchEvents");
    return {
        ...compact({
            eventTypes: opt(record, "eventTypes", readStringArray),
            seed: opt(record, "seed", readBoolean),
        }),
        fromSeq: readSafeInteger(record, "fromSeq"),
        name: readNonEmptyString(record, "name"),
    };
}

function parseInstanceEventPublishInput(input: unknown): SandboxInstanceEventPublishInput {
    const record = requireRecord(input, "instanceEventPublish.appendEvent");
    return {
        ...compact({ data: record.data as ExtensionJsonValue | undefined }),
        name: readNonEmptyString(record, "name"),
        type: readNonEmptyString(record, "type"),
    };
}

function parseToolCallHistoryReadInput(input: unknown): SandboxToolCallHistoryReadInput {
    const record = requireRecord(input, "toolCallHistory.read");
    const instance = readNonEmptyString(record, "instance");
    if (record.query === undefined) return { instance };
    return { instance, query: requireRecord(record.query, "query") as unknown as ToolCallHistoryQuery };
}

function parseProcessStartInput(input: unknown): SandboxProcessStartInput {
    const record = requireRecord(input, "processes.start");
    return {
        ...compact({
            args: opt(record, "args", readStringArray),
            cwd: opt(record, "cwd", readString),
            environment: opt(record, "environment", readStringRecord),
            messages: opt(record, "messages", readBoolean),
        }),
        command: readNonEmptyString(record, "command"),
    };
}

function parseProcessSendInput(input: unknown): SandboxProcessSendInput {
    const record = requireRecord(input, "processes.send");
    return {
        message: readRequiredJsonField(record, "message"),
        processId: readNonEmptyString(record, "processId"),
    };
}

function parseProcessTerminateInput(input: unknown): SandboxProcessTerminateInput {
    const record = requireRecord(input, "processes.terminate");
    return {
        ...compact({ signal: opt(record, "signal", readNonEmptyString) }),
        processId: readNonEmptyString(record, "processId"),
    };
}

function parseWorkerOpenInput(input: unknown): SandboxWorkerOpenInput {
    const record = requireRecord(input, "worker.openSession");
    return {
        ...compact({
            ctxId: opt(record, "ctxId", readNonEmptyString),
            instance: opt(record, "instance", readNonEmptyString),
        }),
        workspace: readNonEmptyString(record, "workspace"),
    };
}

function parseWorkerCallInput(input: unknown): SandboxWorkerCallInput {
    const record = requireRecord(input, "worker.callTool");
    return {
        ...compact({ operationId: opt(record, "operationId", readNonEmptyString) }),
        input: readRequiredJsonField(record, "input"),
        sessionId: readNonEmptyString(record, "sessionId"),
        toolName: readNonEmptyString(record, "toolName"),
    };
}

function parseResourcePath(value: unknown, label: string): ExtensionWorkerResourcePath {
    const record = requireRecord(value, label);
    return {
        ...compact({ key: opt(record, "key", readString), path: opt(record, "path", readString) }),
        collection: readNonEmptyString(record, "collection"),
    };
}

function parseWorkerProcessStartInput(input: unknown): ExtensionWorkerProcessStartInput {
    const record = requireRecord(input, "workerProcesses.start");
    let args: (string | ExtensionWorkerResourcePath)[] | undefined;
    if (record.args !== undefined) {
        if (!Array.isArray(record.args)) {
            throw new TypeError("Extension sandbox capability args must be an array.");
        }
        args = record.args.map((entry, index) =>
            typeof entry === "string" ? entry : parseResourcePath(entry, `args[${index}]`),
        );
    }
    return {
        ...compact({
            args,
            cwd: record.cwd === undefined ? undefined : parseResourcePath(record.cwd, "cwd"),
        }),
        executable: parseResourcePath(record.executable, "executable"),
        instance: readNonEmptyString(record, "instance"),
    };
}

function parseArtifactDirectoryCommitInput(input: unknown): ExtensionArtifactDirectoryCommitInput {
    const record = requireRecord(input, "artifacts.commitDirectory");
    const instance = readNonEmptyString(record, "instance");
    const ttlSeconds = opt(record, "ttlSeconds", readFiniteNumber);
    if (ttlSeconds !== undefined && ttlSeconds <= 0) {
        throw new TypeError("artifacts.commitDirectory ttlSeconds must be a positive number.");
    }
    let entries: ExtensionArtifactDirectoryEntry[] | undefined;
    if (record.entries !== undefined) {
        if (!Array.isArray(record.entries)) {
            throw new TypeError("artifacts.commitDirectory entries must be an array.");
        }
        entries = record.entries.map((item, index) => {
            const entry = requireRecord(item, `artifacts.commitDirectory.entries[${index}]`);
            return {
                ...compact({
                    base64: opt(entry, "base64", readString),
                    utf8: opt(entry, "utf8", readString),
                }),
                path: readNonEmptyString(entry, "path"),
            };
        });
    }
    return {
        ...compact({
            entries,
            kind: opt(record, "kind", readString),
            removeStaging: opt(record, "removeStaging", readBoolean),
            stagingPath: opt(record, "stagingPath", readString),
            ttlSeconds,
        }),
        instance,
    };
}

function parseServiceListExtensionId(input: unknown): string | undefined {
    if (input === undefined) return undefined;
    return opt(requireRecord(input, "services.list"), "extensionId", readNonEmptyString);
}

function parseServiceCallInput(input: unknown): SandboxServiceCallInput {
    const record = requireRecord(input, "services.call");
    const serviceId = readNonEmptyString(record, "serviceId");
    const operation = readNonEmptyString(record, "operation");
    let context: SandboxServiceCallInput["context"];
    if (record.context !== undefined) {
        const ctx = requireRecord(record.context, "services.call.context");
        // Never trust sandbox-reported `localOwner`; `allowedExtensions` is accepted
        // strictly as a voluntary attenuation hint (can narrow, never widen).
        context = compact({
            allowedExtensions: opt(ctx, "allowedExtensions", readStringArray),
            ctxId: opt(ctx, "ctxId", readString),
            instance: opt(ctx, "instance", readString),
            requestId: opt(ctx, "requestId", readString),
            workspace: opt(ctx, "workspace", readString),
        });
    }
    return {
        ...compact({ context, input: record.input as ExtensionJsonValue | undefined }),
        operation,
        serviceId,
    };
}

function buildAuthoritativeServiceCallContext(
    scope: ExtensionPointSandboxInvocationScope | undefined,
    hint: SandboxServiceCallInput["context"],
    signal: AbortSignal,
    resolveInstancePolicy?: (entryInstance: string) => SandboxInstanceControlPolicy | undefined,
    isInstanceMasked?: (ctxId: string, instance: string) => boolean,
): ExtensionServiceCallContext {
    if (scope === undefined) {
        // Background / non-invocation callback: never carries Owner, Context, or targeting authority.
        return {
            ...compact({
                allowedExtensions: hint?.allowedExtensions === undefined ? undefined : [...hint.allowedExtensions],
                requestId: hint?.requestId,
            }),
            localOwner: false,
            signal,
        };
    }
    const allowedExtensions = narrowAllowedExtensions(scope.allowedExtensions, hint?.allowedExtensions);
    const resolvedCtxId = scope.localOwner ? (scope.ctxId ?? hint?.ctxId) : scope.ctxId;
    const entryInstance = scope.entryInstance ?? scope.instance;
    let resolvedInstance = scope.instance;
    if (hint?.instance !== undefined) {
        if (!scope.localOwner) {
            const policy = entryInstance === undefined ? undefined : resolveInstancePolicy?.(entryInstance);
            if (
                entryInstance === undefined ||
                (hint.instance !== entryInstance &&
                    (policy === undefined ||
                        !isRemoteInstanceAllowed(entryInstance, hint.instance, policy.remoteAcl)))
            ) {
                throw new Error(
                    `Target instance ${hint.instance} is not accessible from ${entryInstance ?? "this space"}.`,
                );
            }
        }
        resolvedInstance = hint.instance;
    }
    if (
        !scope.localOwner &&
        resolvedCtxId !== undefined &&
        resolvedInstance !== undefined &&
        isInstanceMasked?.(resolvedCtxId, resolvedInstance) === true
    ) {
        throw new Error(`Instance ${resolvedInstance} is masked in this Context.`);
    }
    return {
        ...compact({
            allowedExtensions,
            ctxId: resolvedCtxId,
            entryInstance: !scope.localOwner ? entryInstance : undefined,
            instance: resolvedInstance,
            requestId: scope.requestId ?? hint?.requestId,
            workspace: scope.localOwner ? (hint?.workspace ?? scope.workspace) : (scope.workspace ?? hint?.workspace),
        }),
        localOwner: scope.localOwner,
        signal,
    };
}

function narrowAllowedExtensions(
    scopeAllowed: readonly string[] | undefined,
    hintAllowed: readonly string[] | undefined,
): string[] | undefined {
    if (scopeAllowed === undefined) return hintAllowed === undefined ? undefined : [...hintAllowed];
    if (hintAllowed === undefined) return [...scopeAllowed];
    const requested = new Set(hintAllowed);
    return scopeAllowed.filter((id) => requested.has(id));
}

function assertDraftSecurityWithinEntry(
    draft: ExtensionJsonValue,
    entryInstance: string,
    policy: SandboxInstanceControlPolicy,
): void {
    if (typeof draft !== "object" || draft === null || Array.isArray(draft)) return;
    const { controlInstances, remote } = parseDelegatedInstanceSecurity((draft as Record<string, unknown>).security);
    if (!isRemoteAclSubsetOf(remote, policy.remoteAcl)) {
        throw new Error(`Created instance security.remote cannot exceed ${entryInstance}'s remote ACL.`);
    }
    if (
        !isInstanceControlPermissionsSubsetOf(
            {
                ...(controlInstances === undefined ? {} : { control: { instances: controlInstances } }),
                ...(remote === undefined ? {} : { remote }),
            },
            {
                control: { instances: policy.controlInstances },
                ...(policy.remoteAcl === undefined ? {} : { remote: policy.remoteAcl }),
            },
        )
    ) {
        throw new Error(
            `Created instance security.control.instances cannot exceed ${entryInstance}'s mounted instance administration permissions.`,
        );
    }
}
