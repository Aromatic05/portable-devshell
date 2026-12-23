import { posix } from "node:path";
import {
    isRemoteInstanceAllowed,
    statelessMcpContextId,
    type ControlInstanceAdminOperation,
    Input,
} from "@portable-devshell/shared";
import { validateDelegatedInstanceSecurity } from "../../../instance/Public.js";
import type { ExtensionConfig, ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    ExtensionArtifactCapability,
    ExtensionArtifactShareInput,
    ExtensionArtifactShareRecord,
    ExtensionArtifactSource,
    ExtensionArtifactTransferInput,
    ExtensionArtifactTransferRecord,
    ExtensionArtifactTransferResult,
} from "@portable-devshell/extension/artifact";
import type { ExtensionAssetCapability } from "@portable-devshell/extension/asset";
import type { ExtensionCoreConfigCapability } from "@portable-devshell/extension/config";
import type {
    ExtensionContextObserveCapability,
    ExtensionContextQuery,
} from "@portable-devshell/extension/context";
import type { ExtensionSqlCommand } from "@portable-devshell/extension/database";
import type {
    ExtensionInstanceEvent,
    ExtensionInstanceEventPublishCapability,
    ExtensionInstanceManageCapability,
    ExtensionInstanceObserveCapability,
} from "@portable-devshell/extension/instance";
import type { ExtensionSecretCapability } from "@portable-devshell/extension/secret";
import type {
    ExtensionObjectCallContext,
    ExtensionObjectCapability,
} from "@portable-devshell/extension/object";
import type { ToolCallHistoryCapability } from "@portable-devshell/extension/toolcall";

import type { ArtifactOwnershipOptions } from "../../../artifact/Api.js";
import type {
    ObjectRegistry,
    RevocationLease,
    RevocationLeaseManager,
} from "../../../object/Api.js";
import { statelessContextIdForInstance } from "../../../object/Public.js";
import type { ExtensionDatabaseCapabilityControl } from "../../api/cap/database/index.js";
import type { ExtensionPointSandboxInvocationScope } from "../../registration/PointRegistry.js";
import type { ResolvedSandboxInvocationToken } from "./InvocationTracker.js";
import type { ExtensionSandboxProcessBridge } from "./ProcessBridge.js";
import type {
    ExtensionHostToSandboxMessage,
    SandboxArtifactTransferInput,
    SandboxCapabilityInput,
    SandboxCapabilityOp,
    SandboxCapabilityOutput,
    SandboxConfigUpdateInput,
    SandboxObjectInvokeInput,
    SandboxWorkerCallInput,
    SandboxWorkerOpenInput,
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

interface SandboxCapabilityDispatcherOptions {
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
    objects?: ExtensionObjectCapability;
    sessions: ExtensionSandboxWorkerSessions;
    toolCallHistory: ToolCallHistoryCapability;
    workerProcesses: ExtensionSandboxWorkerProcessBridge;
}

interface CapabilityDispatchContext {
    readonly id: string;
    readonly invocationAborted?: boolean;
    readonly scope?: ExtensionPointSandboxInvocationScope;
    readonly signal: AbortSignal;
}

type CapabilityHandler<Op extends SandboxCapabilityOp> = (
    context: CapabilityDispatchContext,
    input: unknown,
) => Promise<SandboxCapabilityOutput<Op>> | SandboxCapabilityOutput<Op>;
interface ModelArtifactScope {
    readonly ctxId?: string;
    readonly effectiveContextId: string;
    readonly entryInstance: string;
    readonly entryPolicy: SandboxInstanceControlPolicy;
    readonly kind: "model";
}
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

export class SandboxCapabilityDispatcher {
    readonly #handlers: { readonly [Op in SandboxCapabilityOp]: CapabilityHandler<Op> };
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
        const isArtifactDisabled = (policy?: SandboxInstanceControlPolicy): boolean =>
            policy?.disabledExtensions?.includes("artifact") === true;
        const assertNotAborted = (ctx: CapabilityDispatchContext, op: string): void => {
            if (ctx.invocationAborted === true)
                throw new Error(`Extension invocation was cancelled before ${op} could run.`);
        };

        const resolveAuthorizedScope = (ctx: CapabilityDispatchContext, op: string) => {
            if (!enforceScope) return { kind: "unscoped" } as const;
            assertNotAborted(ctx, op);
            if (ctx.scope === undefined)
                throw new Error(`${op} requires an active authorized invocation.`);
            if (ctx.scope.localOwner) return { kind: "owner" } as const;
            const entryInstance = ctx.scope.entryInstance ?? ctx.scope.instance;
            const entryPolicy =
                entryInstance === undefined
                    ? undefined
                    : options.resolveInstancePolicy?.(entryInstance);
            if (entryInstance === undefined || entryPolicy === undefined)
                throw new Error(`${op} is not authorized in this space.`);
            return { entryInstance, entryPolicy, kind: "model" as const, scope: ctx.scope };
        };

        const assertInstanceManageAuthorized = (
            ctx: CapabilityDispatchContext,
            op:
                | "create"
                | "createSchema"
                | "delete"
                | "disable"
                | "enable"
                | "start"
                | "stop"
                | "validateCreate",
            arg?: { readonly draft?: ExtensionJsonValue; readonly targetName?: string },
        ): void => {
            const resolved = resolveAuthorizedScope(ctx, `instanceManage.${op}`);
            if (resolved.kind !== "model") return;
            const { entryInstance, entryPolicy, scope } = resolved;
            if (op === "create" || op === "createSchema" || op === "validateCreate") {
                if (!entryPolicy.controlInstances.includes("create")) {
                    throw new Error(
                        `Instance administration (create) is not mounted on ${entryInstance}.`,
                    );
                }
                if (arg?.draft !== undefined)
                    assertDraftSecurityWithinEntry(arg.draft, entryInstance, entryPolicy);
                return;
            }
            const requiredOp: ControlInstanceAdminOperation =
                op === "start" ? "enable" : op === "stop" ? "disable" : op;
            if (!entryPolicy.controlInstances.includes(requiredOp)) {
                throw new Error(
                    `Instance administration (${op}) is not mounted on ${entryInstance}.`,
                );
            }
            const target = arg?.targetName;
            if (target !== undefined) {
                if (!isRemoteInstanceAllowed(entryInstance, target, entryPolicy.remoteAcl)) {
                    throw new Error(
                        `Target instance ${target} is not accessible from ${entryInstance}.`,
                    );
                }
                if (isMasked(scope.ctxId, target))
                    throw new Error(`Instance ${target} is masked in this Context.`);
            }
        };

        const resolveArtifactScope = (ctx: CapabilityDispatchContext, op: string) => {
            const resolved = resolveAuthorizedScope(ctx, op);
            if (resolved.kind !== "model") return resolved;
            const { entryInstance, entryPolicy, scope } = resolved;
            const isStateless =
                scope.ctxId === undefined ||
                scope.ctxId === statelessMcpContextId ||
                scope.ctxId.startsWith("stateless-");
            if (isStateless && entryPolicy.instanceId === undefined)
                throw new Error(`${op} requires a stable entry instance identity.`);
            return {
                ...(isStateless ? {} : { ctxId: scope.ctxId! }),
                effectiveContextId: isStateless
                    ? statelessContextIdForInstance(entryPolicy.instanceId!)
                    : scope.ctxId!,
                entryInstance,
                entryPolicy,
                kind: "model" as const,
            };
        };

        const assertModelArtifactTarget = (
            scope: ModelArtifactScope,
            instance: string,
            requireEnabled: boolean,
        ): SandboxInstanceControlPolicy => {
            if (instance === "host")
                throw new Error('Model artifact operations cannot target the Control "host".');
            if (
                !isRemoteInstanceAllowed(scope.entryInstance, instance, scope.entryPolicy.remoteAcl)
            ) {
                throw new Error(
                    `Instance ${instance} is not accessible from ${scope.entryInstance}.`,
                );
            }
            if (isMasked(scope.ctxId, instance))
                throw new Error(`Instance ${instance} is masked in this Context.`);
            const targetPolicy = options.resolveInstancePolicy?.(instance);
            if (targetPolicy === undefined) throw new Error(`Instance ${instance} is unavailable.`);
            if (requireEnabled && isArtifactDisabled(targetPolicy)) {
                throw new Error(`Extension "artifact" is disabled on instance "${instance}".`);
            }
            return targetPolicy;
        };

        const isEndpointVisible = (
            scope: ModelArtifactScope,
            instance: string,
            recordedId: string | undefined,
            requireEnabled: boolean,
        ): boolean => {
            if (
                instance === "host" ||
                recordedId === undefined ||
                options.resolveInstancePolicy === undefined
            )
                return false;
            if (
                !isRemoteInstanceAllowed(
                    scope.entryInstance,
                    instance,
                    scope.entryPolicy.remoteAcl,
                ) ||
                isMasked(scope.ctxId, instance)
            )
                return false;
            const policy = options.resolveInstancePolicy(instance);
            const liveId = policy?.instanceId;
            return (
                liveId !== undefined &&
                liveId.trim().toLowerCase() === recordedId.trim().toLowerCase() &&
                (!requireEnabled || !isArtifactDisabled(policy))
            );
        };
        const isShareVisible = (scope: ModelArtifactScope, s: ExtensionArtifactShareRecord) =>
            s.createdByContextId === scope.effectiveContextId &&
            isEndpointVisible(scope, s.source.instance, s.ownerInstanceId, true);
        const isTransferVisible = (scope: ModelArtifactScope, t: ExtensionArtifactTransferRecord) =>
            t.createdByContextId === scope.effectiveContextId &&
            isEndpointVisible(scope, t.source.instance, t.ownerInstanceId, true) &&
            isEndpointVisible(scope, t.target.instance, t.targetInstanceId, false);

        const guardArtifact = (
            ctx: CapabilityDispatchContext,
            op: string,
            instance: string,
        ): void => {
            const scope = resolveArtifactScope(ctx, op);
            if (scope.kind === "model") assertModelArtifactTarget(scope, instance, false);
        };

        const authorizeArtifactWrite = (
            ctx: CapabilityDispatchContext,
            op: string,
            label: string,
            source: { readonly instance: string; readonly workspace?: string },
            authority: string,
            target?: { readonly instance: string; readonly workspace?: string },
        ): ArtifactOwnershipOptions | undefined => {
            const scope = resolveArtifactScope(ctx, op);
            if (scope.kind === "owner") {
                for (const inst of target === undefined
                    ? [source.instance]
                    : [source.instance, target.instance]) {
                    if (isArtifactDisabled(options.resolveInstancePolicy?.(inst))) {
                        throw new Error(`Extension "artifact" is disabled on instance "${inst}".`);
                    }
                }
                return undefined;
            }
            if (scope.kind !== "model") return undefined;
            const sourcePolicy = assertModelArtifactTarget(scope, source.instance, true);
            const targetPolicy =
                target === undefined
                    ? undefined
                    : assertModelArtifactTarget(scope, target.instance, true);
            if (authority !== source.instance)
                throw new Error(
                    `Model ${label} cannot override authorityInstance to ${authority}.`,
                );
            const boundInstance = ctx.scope?.instance ?? scope.entryInstance;
            const boundWorkspace = ctx.scope?.workspace;
            if (boundWorkspace !== undefined) {
                const normalizedBound = normalizeWorkspacePath(boundWorkspace);
                for (const endpoint of target === undefined ? [source] : [source, target]) {
                    if (
                        endpoint.instance === boundInstance &&
                        endpoint.workspace !== undefined &&
                        normalizeWorkspacePath(endpoint.workspace) !== normalizedBound
                    ) {
                        throw new Error(
                            `Model ${label} cannot override bound workspace "${boundWorkspace}" on instance ${endpoint.instance}.`,
                        );
                    }
                }
            }
            return Input.compact({
                createdByContextId: scope.effectiveContextId,
                ownerInstanceId: sourcePolicy.instanceId,
                targetInstanceId: targetPolicy?.instanceId,
            });
        };

        const scopedArtifacts = options.artifacts as ScopedArtifactCapability;
        const db = () => requireCap(options.database, "Database capability");
        const secrets = () => requireCap(options.secrets, "secrets capability");
        const objects = () => requireCap(options.objects, "objects capability");

        const byField =
            <R>(field: string, fn: (value: string) => R | Promise<R>) =>
            async (_ctx: CapabilityDispatchContext, input: unknown) =>
                await fn(readStringField(input, field));
        const bySpec =
            <Op extends SandboxCapabilityOp>(
                op: Op,
                spec: RecordSpec,
                fn: (
                    parsed: Exclude<SandboxCapabilityInput<Op>, undefined>,
                    ctx: CapabilityDispatchContext,
                ) => ReturnType<CapabilityHandler<Op>>,
            ): CapabilityHandler<Op> =>
            async (ctx: CapabilityDispatchContext, input: unknown) =>
                await fn(
                    parseSpec<Exclude<SandboxCapabilityInput<Op>, undefined>>(input, op, spec),
                    ctx,
                );
        const listScoped =
            <T>(
                op: string,
                list: () => Promise<readonly T[]>,
                visible: (s: ModelArtifactScope, item: T) => boolean,
            ) =>
            async (ctx: CapabilityDispatchContext): Promise<readonly T[]> => {
                const scope = resolveArtifactScope(ctx, op);
                const all = await list();
                return scope.kind === "model" ? all.filter((item) => visible(scope, item)) : all;
            };
        const manageByName =
            <Op extends "delete" | "disable" | "enable" | "start" | "stop">(
                op: Op,
                voidResult: boolean,
            ): CapabilityHandler<`instanceManage.${Op}`> =>
            async (ctx, input) => {
                const name = readStringField(input, "name");
                assertInstanceManageAuthorized(ctx, op, { targetName: name });
                const res = await options.instanceManage[op](name);
                return (
                    voidResult ? undefined : res
                ) as SandboxCapabilityOutput<`instanceManage.${Op}`>;
            };
        const manageByDraft =
            <Op extends "create" | "validateCreate">(
                op: Op,
            ): CapabilityHandler<`instanceManage.${Op}`> =>
            async (ctx, input) => {
                const { draft } = parseSpec<{ draft: ExtensionJsonValue }>(
                    input,
                    "instanceManage",
                    { draft: "json" },
                );
                assertInstanceManageAuthorized(ctx, op, { draft });
                return (await options.instanceManage[op](
                    draft,
                )) as SandboxCapabilityOutput<`instanceManage.${Op}`>;
            };
        const transferById =
            <Op extends "cancelTransfer" | "getTransfer" | "waitForTransfer">(
                op: Op,
            ): CapabilityHandler<`artifacts.${Op}`> =>
            async (ctx, input) => {
                const transferId = readStringField(input, "transferId");
                const scope = resolveArtifactScope(ctx, `artifacts.${op}`);
                if (op === "getTransfer" || scope.kind === "model") {
                    const record = await options.artifacts.getTransfer(transferId);
                    if (scope.kind === "model" && !isTransferVisible(scope, record)) {
                        throw new Error(`Artifact transfer ${transferId} was not found.`);
                    }
                    if (op === "getTransfer") {
                        return record as SandboxCapabilityOutput<`artifacts.${Op}`>;
                    }
                }
                return (await options.artifacts[op](
                    transferId,
                )) as SandboxCapabilityOutput<`artifacts.${Op}`>;
            };

        const workerCall = async ({ id, signal }: CapabilityDispatchContext, input: unknown) =>
            (await options.sessions.callTool(
                id,
                parseSpec<SandboxWorkerCallInput>(input, "worker.callTool", WORKER_CALL_SPEC),
                signal,
            )) as ExtensionJsonValue;
        const workerClose = byField("sessionId", async (id) => {
            await options.sessions.close(id);
        });
        const workerOpen =
            (kind: "delegate" | "execute") =>
            async (_ctx: CapabilityDispatchContext, input: unknown) =>
                await options.sessions.open(
                    kind,
                    parseSpec<SandboxWorkerOpenInput>(
                        input,
                        "worker.openSession",
                        WORKER_OPEN_SPEC,
                    ),
                );
        const configOps = (
            getCap: () => ExtensionConfig | ExtensionCoreConfigCapability | undefined,
            label: string,
        ) => ({
            get: byField("path", (p) => requireCap(getCap(), label).get(p)),
            update: async (_ctx: CapabilityDispatchContext, input: unknown) => {
                await requireCap(getCap(), label).update(
                    requireRecord(input, "config.update") as SandboxConfigUpdateInput,
                );
            },
        });
        const cfg = configOps(() => options.config, "Config");
        const cfgCore = configOps(() => options.configCore, "config.core capability");

        this.#resolveInvocationToken = options.resolveInvocationToken;
        this.#handlers = {
            "artifacts.cancelTransfer": transferById("cancelTransfer"),
            "artifacts.commitDirectory": bySpec(
                "artifacts.commitDirectory",
                ARTIFACT_COMMIT_SPEC,
                (p, ctx) => {
                    guardArtifact(ctx, "artifacts.commitDirectory", p.instance);
                    return options.artifacts.commitDirectory(p);
                },
            ),
            "artifacts.createShare": bySpec(
                "artifacts.createShare",
                ARTIFACT_SHARE_SPEC,
                (p, ctx) => {
                    const own = authorizeArtifactWrite(
                        ctx,
                        "artifacts.createShare",
                        "artifact.share",
                        p.source,
                        p.authorityInstance,
                    );
                    return own === undefined
                        ? options.artifacts.createShare(p)
                        : scopedArtifacts.createShare(p, own);
                },
            ),
            "artifacts.getTransfer": transferById("getTransfer"),
            "artifacts.inspectDirectory": bySpec(
                "artifacts.inspectDirectory",
                { artifactId: "ne", instance: "ne" },
                ({ artifactId, instance }, ctx) => {
                    guardArtifact(ctx, "artifacts.inspectDirectory", instance);
                    return options.artifacts.inspectDirectory(instance, artifactId);
                },
            ),
            "artifacts.listDirectories": async (ctx, input) => {
                const instance = readStringField(input, "instance");
                guardArtifact(ctx, "artifacts.listDirectories", instance);
                return await options.artifacts.listDirectories(instance);
            },
            "artifacts.listShares": listScoped(
                "artifacts.listShares",
                () => options.artifacts.listShares(),
                isShareVisible,
            ),
            "artifacts.listTransfers": listScoped(
                "artifacts.listTransfers",
                () => options.artifacts.listTransfers(),
                isTransferVisible,
            ),
            "artifacts.retainText": bySpec(
                "artifacts.retainText",
                { instance: "ne", text: "ne" },
                ({ instance, text }, ctx) => {
                    guardArtifact(ctx, "artifacts.retainText", instance);
                    return options.artifacts.retainText(instance, text);
                },
            ),
            "artifacts.revokeShare": async (ctx, input) => {
                const shareId = readStringField(input, "shareId");
                const scope = resolveArtifactScope(ctx, "artifacts.revokeShare");
                if (scope.kind === "model") {
                    const existing = (await options.artifacts.listShares()).find(
                        (e) => e.shareId === shareId,
                    );
                    if (existing === undefined || !isShareVisible(scope, existing))
                        throw new Error(`Artifact share ${shareId} was not found.`);
                }
                return await options.artifacts.revokeShare(shareId);
            },
            "artifacts.startTransfer": bySpec(
                "artifacts.startTransfer",
                ARTIFACT_TRANSFER_SPEC,
                async (parsed, ctx) => {
                    const scope = resolveArtifactScope(ctx, "artifacts.startTransfer");
                    const ownership = authorizeArtifactWrite(
                        ctx,
                        "artifacts.startTransfer",
                        "artifact.transfer",
                        parsed.source,
                        parsed.authorityInstance,
                        parsed.target,
                    );
                    if (ownership === undefined)
                        return await options.artifacts.startTransfer(parsed);
                    const leaseManager =
                        scope.kind === "model"
                            ? (options.leases ?? scope.entryPolicy.leases)
                            : undefined;
                    return scope.kind !== "model" || leaseManager === undefined
                        ? await scopedArtifacts.startTransfer(parsed, ownership)
                        : await startLeasedTransfer({
                              artifacts: scopedArtifacts,
                              isMasked,
                              leaseManager,
                              options,
                              ownership,
                              parsed,
                              scope,
                          });
                },
            ),
            "artifacts.waitForTransfer": transferById("waitForTransfer"),

            "assets.installBundle": byField("sourcePath", (p) => options.assets.installBundle(p)),
            "assets.installDirectory": byField("sourcePath", (p) =>
                options.assets.installDirectory(p),
            ),
            "assets.listBundles": () => options.assets.listBundles(),
            "assets.projectBundle": bySpec(
                "assets.projectBundle",
                ASSET_PROJECT_SPEC,
                (v, { signal }) =>
                    options.assets.projectBundle({
                        ...Input.compact({ overwrite: v.overwrite }),
                        generation: v.generation,
                        signal,
                        target: { ...v.target },
                    }),
            ),
            "assets.removeBundle": byField("generation", async (g) => {
                await options.assets.removeBundle(g);
            }),
            "assets.resolveBundle": byField("generation", (g) => options.assets.resolveBundle(g)),

            "config.get": cfg.get,
            "config.update": cfg.update,
            "configCore.get": cfgCore.get,
            "configCore.update": cfgCore.update,

            "contextObserve.list": (_ctx, input) =>
                options.contextObserve.list(
                    input === undefined
                        ? undefined
                        : parseSpec<ExtensionContextQuery>(
                              input,
                              "contextObserve.list",
                              CONTEXT_LIST_SPEC,
                          ),
                ),

            "database.begin": byField("id", (id) => db().begin(id)),
            "database.close": byField("id", (id) => {
                db().closeHandle(id);
            }),
            "database.end": bySpec(
                "database.end",
                { commit: "bool", id: "ne", transaction: "ne" },
                ({ commit, id, transaction }) => {
                    db().end(id, transaction, commit);
                },
            ),
            "database.execute": bySpec("database.execute", DB_EXECUTE_SPEC, (p) =>
                db().execute(
                    p.id,
                    {
                        ...Input.compact({ parameters: p.parameters }),
                        mode: p.mode,
                        sql: p.sql,
                    } as ExtensionSqlCommand,
                    p.transaction,
                ),
            ),
            "database.open": byField("name", (n) => db().openHandle(n)),

            "instanceEventPublish.appendEvent": bySpec(
                "instanceEventPublish.appendEvent",
                EVENT_PUBLISH_SPEC,
                (v) => options.instanceEventPublish.appendEvent(v.name, v.type, v.data),
            ),

            "instanceManage.create": manageByDraft("create"),
            "instanceManage.createSchema": (ctx) => {
                assertInstanceManageAuthorized(ctx, "createSchema");
                return options.instanceManage.createSchema();
            },
            "instanceManage.delete": manageByName("delete", true),
            "instanceManage.disable": manageByName("disable", true),
            "instanceManage.enable": manageByName("enable", true),
            "instanceManage.start": manageByName("start", false),
            "instanceManage.stop": manageByName("stop", false),
            "instanceManage.validateCreate": manageByDraft("validateCreate"),

            "instanceObserve.list": () => options.instanceObserve.list(),
            "instanceObserve.listEnvs": () => options.instanceObserve.listEnvs?.() ?? [],
            "instanceObserve.resolveEnv": async (_ctx, input) => {
                const { instance, workspace } = parseSpec<{ instance: string; workspace: string }>(
                    input,
                    "instanceObserve.resolveEnv",
                    { instance: "ne", workspace: "ne" },
                );
                return options.instanceObserve.resolveEnv === undefined
                    ? null
                    : ((await options.instanceObserve.resolveEnv(instance, workspace)) ?? null);
            },
            "instanceObserve.readLogs": bySpec("instanceObserve.readLogs", READ_LOGS_SPEC, (v) =>
                options.instanceObserve.readLogs(v.name, v.query),
            ),
            "instanceObserve.refresh": byField("name", (n) => options.instanceObserve.refresh(n)),
            "instanceObserve.snapshot": byField("name", (n) => options.instanceObserve.snapshot(n)),
            "instanceObserve.watchEvents": bySpec(
                "instanceObserve.watchEvents",
                WATCH_EVENTS_SPEC,
                (v, { id, signal }) => {
                    const emit = (value: ExtensionJsonValue) =>
                        options.send({ id, type: "capabilityProgress", value });
                    return options.instanceObserve.watchEvents(v.name, {
                        ...Input.compact({
                            eventTypes: v.eventTypes === undefined ? undefined : [...v.eventTypes],
                            onSeed:
                                v.seed === true
                                    ? async (seed: {
                                          events: readonly ExtensionInstanceEvent[];
                                          lastSeq: number;
                                      }) =>
                                          emit({
                                              kind: "seed",
                                              seed: {
                                                  events: seed.events.map((e) => ({ ...e })),
                                                  lastSeq: seed.lastSeq,
                                              },
                                          } as ExtensionJsonValue)
                                    : undefined,
                        }),
                        fromSeq: v.fromSeq,
                        onEvent: async (event) =>
                            emit({ event: { ...event }, kind: "event" } as ExtensionJsonValue),
                        onGap: async (gap) =>
                            emit({ gap: { ...gap }, kind: "gap" } as ExtensionJsonValue),
                        signal,
                    });
                },
            ),

            "processes.send": bySpec("processes.send", { message: "json", processId: "ne" }, (v) =>
                options.processes.send(v),
            ),
            "processes.start": bySpec("processes.start", PROCESS_START_SPEC, (v) =>
                options.processes.start(v),
            ),
            "processes.terminate": bySpec(
                "processes.terminate",
                { processId: "ne", signal: "ne?" },
                (v) => options.processes.terminate(v),
            ),

            "secrets.get": byField("key", (k) => secrets().get(k)),
            "secrets.has": byField("key", (k) => secrets().has(k)),
            "secrets.list": () => secrets().list(),

            "objects.has": bySpec("objects.has", { method: "ne?", path: "ne" }, (v) =>
                objects().has(v.path, v.method),
            ),
            "objects.invoke": async (ctx, input) => {
                assertNotAborted(ctx, "objects.invoke");
                const v = parseSpec<SandboxObjectInvokeInput>(
                    input,
                    "objects.invoke",
                    OBJECT_INVOKE_SPEC,
                );
                const context: ExtensionObjectCallContext = enforceScope
                    ? buildAuthoritativeObjectCallContext(
                          ctx.scope,
                          v.path,
                          v.context,
                          ctx.signal,
                          options.resolveInstancePolicy,
                          options.isInstanceMasked,
                      )
                    : { ...(v.context ?? {}), localOwner: false, signal: ctx.signal };
                return await objects().invoke({
                    ...Input.compact({ input: v.input }),
                    context,
                    method: v.method,
                    path: v.path,
                });
            },

            "toolCallHistory.listInstances": () => options.toolCallHistory.listInstances(),
            "toolCallHistory.read": bySpec(
                "toolCallHistory.read",
                { instance: "ne", query: "rec?" },
                (v) => options.toolCallHistory.read(v.instance, v.query),
            ),

            "workerDelegate.callTool": workerCall,
            "workerDelegate.closeSession": workerClose,
            "workerDelegate.openSession": workerOpen("delegate"),
            "workerExecute.callTool": workerCall,
            "workerExecute.closeSession": workerClose,
            "workerExecute.openSession": workerOpen("execute"),

            "workerProcesses.close": byField("processId", async (id) => {
                await options.workerProcesses.close(id);
            }),
            "workerProcesses.finish": byField("processId", async (id) => {
                await options.workerProcesses.finish(id);
            }),
            "workerProcesses.read": byField("processId", (id) => options.workerProcesses.read(id)),
            "workerProcesses.start": bySpec(
                "workerProcesses.start",
                WORKER_PROC_START_SPEC,
                (v, { signal }) => options.workerProcesses.start(v, signal),
            ),
            "workerProcesses.write": bySpec(
                "workerProcesses.write",
                { data: "str", processId: "ne" },
                ({ data, processId }) => options.workerProcesses.write(processId, data),
            ),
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
            throw new TypeError(
                `Unsupported Extension sandbox capability operation: ${String(operation)}.`,
            );
        }
        let resolved: ResolvedSandboxInvocationToken | undefined;
        if (this.#resolveInvocationToken !== undefined && invocationToken !== undefined) {
            resolved =
                typeof invocationToken === "string" && invocationToken.length > 0
                    ? this.#resolveInvocationToken(invocationToken)
                    : undefined;
            if (resolved === undefined)
                throw new Error("Invalid or expired extension invocation token.");
        }
        return await this.#handlers[operation](
            {
                id,
                ...(resolved === undefined
                    ? {}
                    : { invocationAborted: resolved.aborted, scope: resolved.scope }),
                signal,
            },
            input,
        );
    }
}

function normalizeWorkspacePath(value: string): string {
    const unified = value.trim().replaceAll("\\", "/");
    const normalized = posix.normalize(unified);
    const stripped =
        normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
    return /^[A-Za-z]:(?:\/|$)/u.test(stripped)
        ? `${stripped[0]!.toUpperCase()}${stripped.slice(1)}`
        : stripped;
}

async function startLeasedTransfer(params: {
    artifacts: ScopedArtifactCapability;
    isMasked: (ctxId: string | undefined, instance: string) => boolean;
    leaseManager: RevocationLeaseManager;
    options: SandboxCapabilityDispatcherOptions;
    ownership: ArtifactOwnershipOptions;
    parsed: SandboxArtifactTransferInput;
    scope: ModelArtifactScope;
}): Promise<ExtensionArtifactTransferResult> {
    const { artifacts, isMasked, leaseManager, options, ownership, parsed, scope } = params;
    const registry: ObjectRegistry =
        options.registry ?? scope.entryPolicy.registry ?? leaseManager.registry;
    const norm = (v?: string) => v?.trim().toLowerCase();
    const [entryId, sourceId, targetId] = [
        norm(scope.entryPolicy.instanceId),
        norm(ownership.ownerInstanceId),
        norm(ownership.targetInstanceId),
    ];
    const trackedCtxId =
        scope.ctxId !== undefined && registry.getContext(scope.ctxId) !== undefined
            ? scope.ctxId
            : undefined;
    const trackedInstances = new Set<string>();
    const trackedCaps = new Set<string>();
    for (const id of [entryId, sourceId, targetId]) {
        if (id === undefined) continue;
        if (registry.getInstanceById(id) !== undefined) trackedInstances.add(id);
        if (registry.getCapability(id, "artifact") !== undefined) trackedCaps.add(id);
    }
    const isRegistryValid = (id?: string): boolean => {
        if (id === undefined) return true;
        const inst = registry.getInstanceById(id);
        if (
            inst === undefined
                ? trackedInstances.has(id)
                : !inst.enabled || inst.status !== "active"
        )
            return false;
        const cap = registry.getCapability(id, "artifact");
        return !(cap === undefined ? trackedCaps.has(id) : cap.status !== "active");
    };
    const isEndpointLive = (
        liveEntry: SandboxInstanceControlPolicy,
        instanceName: string,
        expectedId?: string,
    ): boolean => {
        if (
            instanceName === "host" ||
            !isRemoteInstanceAllowed(scope.entryInstance, instanceName, liveEntry.remoteAcl) ||
            isMasked(scope.ctxId, instanceName)
        )
            return false;
        const livePolicy = options.resolveInstancePolicy?.(instanceName);
        return (
            livePolicy !== undefined &&
            (expectedId === undefined || norm(livePolicy.instanceId) === expectedId) &&
            livePolicy.disabledExtensions?.includes("artifact") !== true &&
            isRegistryValid(expectedId)
        );
    };
    const instanceIds =
        entryId && sourceId && targetId ? [...new Set([sourceId, targetId, entryId])] : undefined;
    let transferId: string | undefined;
    let revokedBeforeStart = false;
    const lease: RevocationLease = leaseManager.create({
        dependencies: {
            ...(scope.ctxId === undefined ? {} : { ctxId: scope.ctxId }),
            extensionIds: ["artifact"],
            ...(instanceIds === undefined ? {} : { instanceIds }),
            policyScope: true,
        },
        onRevoke: async () => {
            if (transferId !== undefined)
                await options.artifacts.cancelTransfer(transferId).catch(() => undefined);
            else revokedBeforeStart = true;
        },
        revalidate: () => {
            const liveEntry = options.resolveInstancePolicy?.(scope.entryInstance);
            if (
                liveEntry === undefined ||
                (entryId !== undefined && norm(liveEntry.instanceId) !== entryId)
            )
                return false;
            if (
                !isRegistryValid(entryId) ||
                (trackedCtxId !== undefined &&
                    registry.getContext(trackedCtxId)?.status !== "active")
            )
                return false;
            return (
                isEndpointLive(liveEntry, parsed.source.instance, sourceId) &&
                isEndpointLive(liveEntry, parsed.target.instance, targetId)
            );
        },
    });
    try {
        const result = await artifacts.startTransfer(parsed, { ...ownership, lease });
        transferId = result.transfer.transferId;
        if (revokedBeforeStart || lease.signal.aborted)
            await options.artifacts.cancelTransfer(transferId).catch(() => undefined);
        return result;
    } catch (error) {
        lease.dispose();
        throw error;
    }
}

// --- Declarative boundary input parser ---

type BaseField =
    "any" | "bool" | "int" | "json" | "ne" | "num" | "posNum" | "rec" | "str" | "strArr" | "strRec";
type FieldSpec =
    | BaseField
    | `${BaseField}?`
    | ((value: unknown, field: string) => unknown)
    | { readonly optional?: true; readonly parse: (value: unknown, field: string) => unknown };
type RecordSpec = Readonly<Record<string, FieldSpec>>;

const requireRecord = (input: unknown, label: string): Record<string, unknown> => {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
        throw new TypeError(`Extension sandbox capability ${label} input must be an object.`);
    }
    return input as Record<string, unknown>;
};
const fail = (field: string, desc: string): never => {
    throw new TypeError(`Extension sandbox capability ${field} must be ${desc}.`);
};

const PRIMITIVES: Record<BaseField, (value: unknown, field: string, hasKey: boolean) => unknown> = {
    any: (v) => v,
    bool: (v, f) => (typeof v === "boolean" ? v : fail(f, "a boolean")),
    int: (v, f) =>
        typeof v === "number" && Number.isSafeInteger(v) ? v : fail(f, "a safe integer"),
    json: (v, f, has) =>
        !has || v === undefined
            ? (() => {
                  throw new TypeError(`Extension sandbox capability ${f} is required.`);
              })()
            : v,
    ne: (v, f) => (typeof v === "string" && v.length > 0 ? v : fail(f, "a non-empty string")),
    num: (v, f) => (typeof v === "number" && Number.isFinite(v) ? v : fail(f, "a finite number")),
    posNum: (v, f) =>
        typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fail(f, "a positive number"),
    rec: (v, f) => requireRecord(v, f),
    str: (v, f) => (typeof v === "string" ? v : fail(f, "a string")),
    strArr: (v, f) =>
        Array.isArray(v) && v.every((e) => typeof e === "string")
            ? [...v]
            : fail(f, "an array of strings"),
    strRec: (v, f) => {
        const out: Record<string, string> = {};
        for (const [k, e] of Object.entries(requireRecord(v, f))) {
            if (typeof e !== "string") return fail(`${f}.${k}`, "a string");
            out[k] = e;
        }
        return out;
    },
};

function parseSpec<T>(input: unknown, label: string, spec: RecordSpec): T {
    const record = requireRecord(input, label);
    const out: Record<string, unknown> = {};
    for (const [field, rule] of Object.entries(spec)) {
        const raw = record[field];
        if (typeof rule === "string") {
            const opt = rule.endsWith("?");
            if (opt && raw === undefined) continue;
            out[field] = PRIMITIVES[(opt ? rule.slice(0, -1) : rule) as BaseField](
                raw,
                field,
                field in record,
            );
        } else if (typeof rule === "function") {
            out[field] = rule(raw, field);
        } else if (!rule.optional || raw !== undefined) {
            out[field] = rule.parse(raw, field);
        }
    }
    return out as T;
}

const readStringField = (input: unknown, field: string): string =>
    PRIMITIVES.ne(requireRecord(input, field)[field], field, true) as string;
const nested = (label: string, spec: RecordSpec, optional?: true): FieldSpec => ({
    ...(optional ? { optional: true } : {}),
    parse: (v) => parseSpec(v, label, spec),
});
const oneOf = (values: readonly string[], msg: string, optional?: true): FieldSpec => ({
    ...(optional ? { optional: true } : {}),
    parse: (v) => {
        if (typeof v !== "string" || !values.includes(v)) throw new TypeError(msg);
        return v;
    },
});
const arrOf = (
    itemParse: (item: unknown, label: string) => unknown,
    msg: string,
    optional?: true,
): FieldSpec => ({
    ...(optional ? { optional: true } : {}),
    parse: (v, f) => {
        if (!Array.isArray(v)) throw new TypeError(msg);
        return v.map((item, idx) => itemParse(item, `${f}[${idx}]`));
    },
});

const parseArtifactSource = (value: unknown): ExtensionArtifactSource => {
    const { handle, instance, path, workspace } = parseSpec<{
        handle?: string;
        instance: string;
        path?: string;
        workspace?: string;
    }>(value, "source", { handle: "ne?", instance: "ne", path: "ne?", workspace: "ne?" });
    if (handle !== undefined) {
        if (path !== undefined || workspace !== undefined)
            throw new TypeError(
                "Extension sandbox capability source cannot mix handle with path/workspace.",
            );
        return { handle, instance };
    }
    if (path === undefined || workspace === undefined)
        throw new TypeError(
            "Extension sandbox capability source requires handle or path and workspace.",
        );
    return { instance, path, workspace };
};

const RESOURCE_PATH_SPEC: RecordSpec = { collection: "ne", key: "str?", path: "str?" };
const ARTIFACT_SHARE_SPEC: RecordSpec = {
    authorityInstance: "ne",
    expiresInSeconds: "num?",
    maxDownloads: "int?",
    source: parseArtifactSource,
};
const ARTIFACT_TRANSFER_SPEC: RecordSpec = {
    authorityInstance: "ne",
    overwrite: "bool?",
    source: parseArtifactSource,
    target: nested("target", { instance: "ne", path: "ne", workspace: "ne" }),
};
const ARTIFACT_COMMIT_SPEC: RecordSpec = {
    entries: arrOf(
        (item, lbl) =>
            parseSpec(item, `artifacts.commitDirectory.${lbl}`, {
                base64: "str?",
                path: "ne",
                utf8: "str?",
            }),
        "artifacts.commitDirectory entries must be an array.",
        true,
    ),
    instance: "ne",
    kind: "str?",
    removeStaging: "bool?",
    stagingPath: "str?",
    ttlSeconds: "posNum?",
};
const ASSET_PROJECT_SPEC: RecordSpec = {
    generation: "ne",
    overwrite: "bool?",
    target: nested("target", { collection: "ne", instance: "ne", key: "ne" }),
};
const CONTEXT_LIST_SPEC: RecordSpec = {
    instance: "str?",
    status: oneOf(
        ["active", "expired", "disabled"],
        "Extension sandbox capability status must be active, expired, or disabled.",
        true,
    ),
    workspace: "str?",
};
const DB_EXECUTE_SPEC: RecordSpec = {
    id: "ne",
    mode: oneOf(["all", "exec", "get", "run"], "Unsupported database command mode."),
    parameters: arrOf((x) => x, "Database parameters must be an array.", true),
    sql: "ne",
    transaction: "ne?",
};
const READ_LOGS_SPEC: RecordSpec = {
    name: "ne",
    query: nested("query", { fromSeq: "int?", limit: "int?", maxDecodedBytes: "int?" }, true),
};
const WATCH_EVENTS_SPEC: RecordSpec = {
    eventTypes: "strArr?",
    fromSeq: "int",
    name: "ne",
    seed: "bool?",
};
const EVENT_PUBLISH_SPEC: RecordSpec = { data: "any?", name: "ne", type: "ne" };
const PROCESS_START_SPEC: RecordSpec = {
    args: "strArr?",
    command: "ne",
    cwd: "str?",
    environment: "strRec?",
    messages: "bool?",
};
const WORKER_OPEN_SPEC: RecordSpec = { ctxId: "ne?", instance: "ne?", workspace: "ne" };
const WORKER_CALL_SPEC: RecordSpec = {
    input: "json",
    operationId: "ne?",
    sessionId: "ne",
    toolName: "ne",
};
const WORKER_PROC_START_SPEC: RecordSpec = {
    args: arrOf(
        (e, lbl) => (typeof e === "string" ? e : parseSpec(e, lbl, RESOURCE_PATH_SPEC)),
        "Extension sandbox capability args must be an array.",
        true,
    ),
    cwd: nested("cwd", RESOURCE_PATH_SPEC, true),
    executable: nested("executable", RESOURCE_PATH_SPEC),
    instance: "ne",
};
// Never trust sandbox-reported `localOwner`; `allowedExtensions` is accepted strictly as voluntary attenuation.
const OBJECT_INVOKE_SPEC: RecordSpec = {
    context: nested(
        "objects.invoke.context",
        {
            allowedExtensions: "strArr?",
            ctxId: "str?",
            instance: "str?",
            requestId: "str?",
            workspace: "str?",
        },
        true,
    ),
    input: "any?",
    method: "ne",
    path: "ne",
};

function buildAuthoritativeObjectCallContext(
    scope: ExtensionPointSandboxInvocationScope | undefined,
    path: string,
    hint: SandboxObjectInvokeInput["context"],
    signal: AbortSignal,
    resolveInstancePolicy?: (entryInstance: string) => SandboxInstanceControlPolicy | undefined,
    isInstanceMasked?: (ctxId: string, instance: string) => boolean,
): ExtensionObjectCallContext {
    const pathInstance = /^\/instances\/([^/]+)(?:\/|$)/u.exec(path.trim())?.[1];
    if (scope === undefined) {
        if (pathInstance !== undefined)
            throw new Error(`Target instance ${pathInstance} is not accessible from this space.`);
        // Background / non-invocation callback: never carries Owner, Context, or targeting authority.
        return {
            ...Input.compact({
                allowedExtensions:
                    hint?.allowedExtensions === undefined ? undefined : [...hint.allowedExtensions],
                requestId: hint?.requestId,
            }),
            localOwner: false,
            signal,
        };
    }
    if (
        pathInstance !== undefined &&
        hint?.instance !== undefined &&
        pathInstance !== hint.instance
    ) {
        throw new Error(
            `Object path instance ${pathInstance} does not match context instance ${hint.instance}.`,
        );
    }
    const allowedExtensions =
        scope.allowedExtensions === undefined
            ? hint?.allowedExtensions === undefined
                ? undefined
                : [...hint.allowedExtensions]
            : hint?.allowedExtensions === undefined
              ? [...scope.allowedExtensions]
              : scope.allowedExtensions.filter((id) => hint.allowedExtensions!.includes(id));
    const resolvedCtxId = scope.localOwner ? (scope.ctxId ?? hint?.ctxId) : scope.ctxId;
    const entryInstance = scope.entryInstance ?? scope.instance;
    const requestedInstance = hint?.instance ?? pathInstance;
    let resolvedInstance = scope.instance;
    if (requestedInstance !== undefined) {
        if (!scope.localOwner) {
            const policy =
                entryInstance === undefined ? undefined : resolveInstancePolicy?.(entryInstance);
            if (
                entryInstance === undefined ||
                (requestedInstance !== entryInstance &&
                    (policy === undefined ||
                        !isRemoteInstanceAllowed(
                            entryInstance,
                            requestedInstance,
                            policy.remoteAcl,
                        )))
            ) {
                throw new Error(
                    `Target instance ${requestedInstance} is not accessible from ${entryInstance ?? "this space"}.`,
                );
            }
        }
        resolvedInstance = requestedInstance;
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
        ...Input.compact({
            allowedExtensions,
            ctxId: resolvedCtxId,
            entryInstance: !scope.localOwner ? entryInstance : undefined,
            instance: resolvedInstance,
            requestId: scope.requestId ?? hint?.requestId,
            workspace: scope.localOwner
                ? (hint?.workspace ?? scope.workspace)
                : (scope.workspace ?? hint?.workspace),
        }),
        localOwner: scope.localOwner,
        signal,
    };
}

function assertDraftSecurityWithinEntry(
    draft: ExtensionJsonValue,
    entryInstance: string,
    policy: SandboxInstanceControlPolicy,
): void {
    if (typeof draft !== "object" || draft === null || Array.isArray(draft)) return;
    const violation = validateDelegatedInstanceSecurity(
        (draft as Record<string, unknown>).security,
        entryInstance,
        policy,
    );
    if (violation !== undefined) throw new Error(violation.message);
}
