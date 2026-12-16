import {
    isInstanceControlPermissionsSubsetOf,
    isRemoteAclSubsetOf,
    isRemoteInstanceAllowed,
    parseDelegatedInstanceSecurity,
    type ControlInstanceAdminOperation,
} from "@portable-devshell/shared";
import type {
    ExtensionConfig,
    ExtensionJsonValue,
} from "@portable-devshell/extension";
import type {
    ExtensionArtifactCapability,
    ExtensionArtifactDirectoryCommitInput,
    ExtensionArtifactDirectoryEntry,
    ExtensionArtifactSource,
    ExtensionArtifactTarget,
} from "@portable-devshell/extension/artifact";
import type { ExtensionAssetCapability } from "@portable-devshell/extension/asset";
import type { ExtensionCoreConfigCapability } from "@portable-devshell/extension/config";
import type {
    ExtensionContextObserveCapability,
    ExtensionContextQuery,
} from "@portable-devshell/extension/context";
import type {
    ExtensionSqlCommand,
    ExtensionSqlValue,
} from "@portable-devshell/extension/database";
import type {
    ExtensionInstanceEvent,
    ExtensionInstanceEventPublishCapability,
    ExtensionInstanceLogQuery,
    ExtensionInstanceManageCapability,
    ExtensionInstanceObserveCapability,
} from "@portable-devshell/extension/instance";
import type { ExtensionSecretCapability } from "@portable-devshell/extension/secret";
import type {
    ExtensionServiceCallContext,
    ExtensionServiceCapability,
} from "@portable-devshell/extension/service";
import type {
    ToolCallHistoryCapability,
    ToolCallHistoryQuery,
} from "@portable-devshell/extension/toolcall";
import type {
    ExtensionWorkerProcessStartInput,
    ExtensionWorkerResourcePath,
} from "@portable-devshell/extension/worker";

import type { ExtensionDatabaseCapabilityControl } from "../../api/cap/database/index.js";
import type { ExtensionSandboxProcessBridge } from "./ProcessBridge.js";
import type {
    ExtensionHostToSandboxMessage,
    SandboxArtifactShareInput,
    SandboxArtifactTransferInput,
    SandboxAssetProjectInput,
    SandboxCapabilityOp,
    SandboxCapabilityOutput,
    SandboxConfigUpdateInput,
    SandboxDatabaseExecuteInput,
    SandboxInstanceEventPublishInput,
    SandboxInstanceReadLogsInput,
    SandboxInstanceWatchInput,
    SandboxProcessSendInput,
    SandboxProcessStartInput,
    SandboxProcessTerminateInput,
    SandboxServiceCallInput,
    SandboxToolCallHistoryReadInput,
    SandboxWorkerCallInput,
    SandboxWorkerOpenInput,
} from "./Protocol.js";
import type { ExtensionPointSandboxInvocationScope } from "../../registration/PointRegistry.js";
import type { ResolvedSandboxInvocationToken } from "./InvocationTracker.js";
import type { ExtensionSandboxWorkerProcessBridge } from "./WorkerProcesses.js";
import type { ExtensionSandboxWorkerSessions } from "./WorkerSessions.js";

export interface SandboxInstanceControlPolicy {
    readonly controlInstances: readonly ControlInstanceAdminOperation[];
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
    processes: ExtensionSandboxProcessBridge;
    resolveInstancePolicy?: (
        entryInstance: string,
    ) => SandboxInstanceControlPolicy | undefined;
    resolveInvocationToken?: (
        token: string,
    ) => ResolvedSandboxInvocationToken | undefined;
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

export class SandboxCapabilityDispatcher {
    readonly #handlers: CapabilityHandlerTable;
    readonly #resolveInvocationToken?: (
        token: string,
    ) => ResolvedSandboxInvocationToken | undefined;

    constructor(options: SandboxCapabilityDispatcherOptions) {
        const requireConfig = (): ExtensionConfig => {
            if (options.config !== undefined) return options.config;
            throw new Error("Extension sandbox Config is unavailable.");
        };
        const requireCoreConfig = (): ExtensionCoreConfigCapability => {
            if (options.configCore !== undefined) return options.configCore;
            throw new Error(
                "Extension sandbox config.core capability is unavailable.",
            );
        };
        const requireDatabase = (): ExtensionDatabaseCapabilityControl => {
            if (options.database !== undefined) return options.database;
            throw new Error(
                "Extension sandbox Database capability is unavailable.",
            );
        };
        const requireSecrets = (): ExtensionSecretCapability => {
            if (options.secrets !== undefined) return options.secrets;
            throw new Error(
                "Extension sandbox secrets capability is unavailable.",
            );
        };
        const requireServices = (): ExtensionServiceCapability => {
            if (options.services !== undefined) return options.services;
            throw new Error(
                "Extension sandbox services capability is unavailable.",
            );
        };

        const enforceScope = options.resolveInvocationToken !== undefined;
        const assertNotAborted = (
            ctx: CapabilityDispatchContext,
            operation: string,
        ): void => {
            if (ctx.invocationAborted === true) {
                throw new Error(
                    `Extension invocation was cancelled before ${operation} could run.`,
                );
            }
        };
        const assertInstanceManageAuthorized = (
            ctx: CapabilityDispatchContext,
            operation:
                | "create"
                | "createSchema"
                | "delete"
                | "disable"
                | "enable"
                | "start"
                | "stop"
                | "validateCreate",
            targetOrDraft?: {
                readonly draft?: ExtensionJsonValue;
                readonly targetName?: string;
            },
        ): void => {
            if (!enforceScope) return;
            assertNotAborted(ctx, `instanceManage.${operation}`);
            const scope = ctx.scope;
            if (scope === undefined) {
                throw new Error(
                    `instanceManage.${operation} requires an active authorized invocation.`,
                );
            }
            if (scope.localOwner) return;
            const entryInstance = scope.entryInstance ?? scope.instance;
            const policy =
                entryInstance === undefined
                    ? undefined
                    : options.resolveInstancePolicy?.(entryInstance);
            if (policy === undefined || entryInstance === undefined) {
                throw new Error(
                    `instanceManage.${operation} is not authorized in this space.`,
                );
            }
            if (
                operation === "create" ||
                operation === "createSchema" ||
                operation === "validateCreate"
            ) {
                if (!policy.controlInstances.includes("create")) {
                    throw new Error(
                        `Instance administration (create) is not mounted on ${entryInstance}.`,
                    );
                }
                if (targetOrDraft?.draft !== undefined) {
                    assertDraftSecurityWithinEntry(
                        targetOrDraft.draft,
                        entryInstance,
                        policy,
                    );
                }
                return;
            }
            const requiredOp: ControlInstanceAdminOperation =
                operation === "start"
                    ? "enable"
                    : operation === "stop"
                      ? "disable"
                      : operation;
            if (!policy.controlInstances.includes(requiredOp)) {
                throw new Error(
                    `Instance administration (${operation}) is not mounted on ${entryInstance}.`,
                );
            }
            if (targetOrDraft?.targetName !== undefined) {
                if (
                    !isRemoteInstanceAllowed(
                        entryInstance,
                        targetOrDraft.targetName,
                        policy.remoteAcl,
                    )
                ) {
                    throw new Error(
                        `Target instance ${targetOrDraft.targetName} is not accessible from ${entryInstance}.`,
                    );
                }
                if (
                    scope.ctxId !== undefined &&
                    options.isInstanceMasked?.(
                        scope.ctxId,
                        targetOrDraft.targetName,
                    ) === true
                ) {
                    throw new Error(
                        `Instance ${targetOrDraft.targetName} is masked in this Context.`,
                    );
                }
            }
        };

        this.#resolveInvocationToken = options.resolveInvocationToken;
        this.#handlers = {
            "artifacts.cancelTransfer": async (_ctx, input) =>
                await options.artifacts.cancelTransfer(
                    readStringField(input, "transferId"),
                ),
            "artifacts.commitDirectory": async (_ctx, input) =>
                await options.artifacts.commitDirectory(
                    parseArtifactDirectoryCommitInput(input),
                ),
            "artifacts.createShare": async (_ctx, input) =>
                await options.artifacts.createShare(
                    parseArtifactShareInput(input),
                ),
            "artifacts.getTransfer": async (_ctx, input) =>
                await options.artifacts.getTransfer(
                    readStringField(input, "transferId"),
                ),
            "artifacts.inspectDirectory": async (_ctx, input) => {
                const record = requireRecord(input, "artifacts.inspectDirectory");
                return await options.artifacts.inspectDirectory(
                    readNonEmptyString(record, "instance"),
                    readNonEmptyString(record, "artifactId"),
                );
            },
            "artifacts.listDirectories": async (_ctx, input) =>
                await options.artifacts.listDirectories(
                    readStringField(input, "instance"),
                ),
            "artifacts.listShares": async () =>
                await options.artifacts.listShares(),
            "artifacts.listTransfers": async () =>
                await options.artifacts.listTransfers(),
            "artifacts.retainText": async (_ctx, input) => {
                const record = requireRecord(input, "artifacts.retainText");
                return await options.artifacts.retainText(
                    readNonEmptyString(record, "instance"),
                    readNonEmptyString(record, "text"),
                );
            },
            "artifacts.revokeShare": async (_ctx, input) =>
                await options.artifacts.revokeShare(
                    readStringField(input, "shareId"),
                ),
            "artifacts.startTransfer": async (_ctx, input) =>
                await options.artifacts.startTransfer(
                    parseArtifactTransferInput(input),
                ),
            "artifacts.waitForTransfer": async (_ctx, input) =>
                await options.artifacts.waitForTransfer(
                    readStringField(input, "transferId"),
                ),

            "assets.installBundle": async (_ctx, input) =>
                await options.assets.installBundle(
                    readStringField(input, "sourcePath"),
                ),
            "assets.installDirectory": async (_ctx, input) =>
                await options.assets.installDirectory(
                    readStringField(input, "sourcePath"),
                ),
            "assets.listBundles": async () =>
                await options.assets.listBundles(),
            "assets.projectBundle": async ({ signal }, input) => {
                const value = parseAssetProjectInput(input);
                return await options.assets.projectBundle({
                    generation: value.generation,
                    ...(value.overwrite === undefined
                        ? {}
                        : { overwrite: value.overwrite }),
                    signal,
                    target: { ...value.target },
                });
            },
            "assets.removeBundle": async (_ctx, input) => {
                await options.assets.removeBundle(
                    readStringField(input, "generation"),
                );
            },
            "assets.resolveBundle": async (_ctx, input) =>
                await options.assets.resolveBundle(
                    readStringField(input, "generation"),
                ),

            "config.get": async (_ctx, input) =>
                await requireConfig().get(readStringField(input, "path")),
            "config.update": async (_ctx, input) => {
                await requireConfig().update(parseConfigUpdateInput(input));
            },
            "configCore.get": async (_ctx, input) =>
                await requireCoreConfig().get(readStringField(input, "path")),
            "configCore.update": async (_ctx, input) => {
                await requireCoreConfig().update(parseConfigUpdateInput(input));
            },

            "contextObserve.list": async (_ctx, input) =>
                await options.contextObserve.list(
                    parseContextObserveListInput(input),
                ),

            "database.begin": (_ctx, input) =>
                requireDatabase().begin(readStringField(input, "id")),
            "database.close": (_ctx, input) => {
                requireDatabase().closeHandle(readStringField(input, "id"));
            },
            "database.end": (_ctx, input) => {
                const record = requireRecord(input, "database.end");
                if (typeof record.commit !== "boolean") {
                    throw new TypeError("Database commit flag must be boolean.");
                }
                requireDatabase().end(
                    readNonEmptyString(record, "id"),
                    readNonEmptyString(record, "transaction"),
                    record.commit,
                );
            },
            "database.execute": (_ctx, input) => {
                const parsed = parseDatabaseExecuteInput(input);
                const command: ExtensionSqlCommand = {
                    mode: parsed.mode,
                    sql: parsed.sql,
                    ...(parsed.parameters === undefined
                        ? {}
                        : { parameters: parsed.parameters }),
                };
                return requireDatabase().execute(
                    parsed.id,
                    command,
                    parsed.transaction,
                );
            },
            "database.open": async (_ctx, input) =>
                await requireDatabase().openHandle(
                    readStringField(input, "name"),
                ),

            "instanceEventPublish.appendEvent": async (_ctx, input) => {
                const value = parseInstanceEventPublishInput(input);
                await options.instanceEventPublish.appendEvent(
                    value.name,
                    value.type,
                    value.data,
                );
            },

            "instanceManage.create": async (ctx, input) => {
                const draft = parseInstanceCreateDraft(input);
                assertInstanceManageAuthorized(ctx, "create", { draft });
                return await options.instanceManage.create(draft);
            },
            "instanceManage.createSchema": async (ctx) => {
                assertInstanceManageAuthorized(ctx, "createSchema");
                return await options.instanceManage.createSchema();
            },
            "instanceManage.delete": async (ctx, input) => {
                const name = readStringField(input, "name");
                assertInstanceManageAuthorized(ctx, "delete", { targetName: name });
                await options.instanceManage.delete(name);
            },
            "instanceManage.disable": async (ctx, input) => {
                const name = readStringField(input, "name");
                assertInstanceManageAuthorized(ctx, "disable", { targetName: name });
                await options.instanceManage.disable(name);
            },
            "instanceManage.enable": async (ctx, input) => {
                const name = readStringField(input, "name");
                assertInstanceManageAuthorized(ctx, "enable", { targetName: name });
                await options.instanceManage.enable(name);
            },
            "instanceManage.start": async (ctx, input) => {
                const name = readStringField(input, "name");
                assertInstanceManageAuthorized(ctx, "start", { targetName: name });
                return await options.instanceManage.start(name);
            },
            "instanceManage.stop": async (ctx, input) => {
                const name = readStringField(input, "name");
                assertInstanceManageAuthorized(ctx, "stop", { targetName: name });
                return await options.instanceManage.stop(name);
            },
            "instanceManage.validateCreate": async (ctx, input) => {
                const draft = parseInstanceCreateDraft(input);
                assertInstanceManageAuthorized(ctx, "validateCreate", { draft });
                return await options.instanceManage.validateCreate(draft);
            },

            "instanceObserve.list": async () =>
                await options.instanceObserve.list(),
            "instanceObserve.listEnvs": async () =>
                options.instanceObserve.listEnvs === undefined
                    ? []
                    : await options.instanceObserve.listEnvs(),
            "instanceObserve.resolveEnv": async (_ctx, input) => {
                const record = requireRecord(input, "instanceObserve.resolveEnv");
                const instance = readNonEmptyString(record, "instance");
                const workspace = readNonEmptyString(record, "workspace");
                if (options.instanceObserve.resolveEnv === undefined) return null;
                return (await options.instanceObserve.resolveEnv(instance, workspace)) ?? null;
            },
            "instanceObserve.readLogs": async (_ctx, input) => {
                const value = parseInstanceReadLogsInput(input);
                return await options.instanceObserve.readLogs(
                    value.name,
                    value.query,
                );
            },
            "instanceObserve.refresh": async (_ctx, input) =>
                await options.instanceObserve.refresh(
                    readStringField(input, "name"),
                ),
            "instanceObserve.snapshot": async (_ctx, input) =>
                await options.instanceObserve.snapshot(
                    readStringField(input, "name"),
                ),
            "instanceObserve.watchEvents": async ({ id, signal }, input) => {
                const value = parseInstanceWatchInput(input);
                await options.instanceObserve.watchEvents(value.name, {
                    ...(value.eventTypes === undefined
                        ? {}
                        : { eventTypes: [...value.eventTypes] }),
                    fromSeq: value.fromSeq,
                    ...(value.seed === true
                        ? {
                              onSeed: async (seed: {
                                  events: readonly ExtensionInstanceEvent[];
                                  lastSeq: number;
                              }) =>
                                  options.send({
                                      id,
                                      type: "capabilityProgress",
                                      value: {
                                          kind: "seed",
                                          seed: {
                                              events: seed.events.map(
                                                  (event) => ({ ...event }),
                                              ),
                                              lastSeq: seed.lastSeq,
                                          },
                                      } as ExtensionJsonValue,
                                  }),
                          }
                        : {}),
                    onEvent: async (event) =>
                        options.send({
                            id,
                            type: "capabilityProgress",
                            value: {
                                event: { ...event },
                                kind: "event",
                            } as ExtensionJsonValue,
                        }),
                    onGap: async (gap) =>
                        options.send({
                            id,
                            type: "capabilityProgress",
                            value: {
                                gap: { ...gap },
                                kind: "gap",
                            } as ExtensionJsonValue,
                        }),
                    signal,
                });
            },

            "processes.send": async (_ctx, input) => {
                await options.processes.send(parseProcessSendInput(input));
            },
            "processes.start": async (_ctx, input) =>
                await options.processes.start(parseProcessStartInput(input)),
            "processes.terminate": async (_ctx, input) => {
                await options.processes.terminate(
                    parseProcessTerminateInput(input),
                );
            },
            "secrets.get": async (_ctx, input) =>
                await requireSecrets().get(readStringField(input, "key")),
            "secrets.has": async (_ctx, input) =>
                await requireSecrets().has(readStringField(input, "key")),
            "secrets.list": async () => await requireSecrets().list(),

            "services.call": async (ctx, input) => {
                assertNotAborted(ctx, "services.call");
                const { scope, signal } = ctx;
                const value = parseServiceCallInput(input);
                const callContext: ExtensionServiceCallContext = enforceScope
                    ? buildAuthoritativeServiceCallContext(
                          scope,
                          value.context,
                          signal,
                          options.resolveInstancePolicy,
                          options.isInstanceMasked,
                      )
                    : {
                          ...(value.context ?? {}),
                          localOwner: false,
                          signal,
                      };
                return await requireServices().call({
                    context: callContext,
                    ...(value.input === undefined ? {} : { input: value.input }),
                    operation: value.operation,
                    serviceId: value.serviceId,
                });
            },
            "services.has": async (_ctx, input) =>
                await requireServices().has(readStringField(input, "serviceId")),
            "services.list": async (_ctx, input) =>
                await requireServices().list(parseServiceListExtensionId(input)),

            "toolCallHistory.listInstances": async () =>
                await options.toolCallHistory.listInstances(),
            "toolCallHistory.read": async (_ctx, input) => {
                const value = parseToolCallHistoryReadInput(input);
                return await options.toolCallHistory.read(
                    value.instance,
                    value.query,
                );
            },

            "workerDelegate.callTool": async ({ id, signal }, input) =>
                (await options.sessions.callTool(
                    id,
                    parseWorkerCallInput(input),
                    signal,
                )) as ExtensionJsonValue,
            "workerDelegate.closeSession": async (_ctx, input) => {
                await options.sessions.close(
                    readStringField(input, "sessionId"),
                );
            },
            "workerDelegate.openSession": async (_ctx, input) =>
                await options.sessions.open(
                    "delegate",
                    parseWorkerOpenInput(input),
                ),

            "workerExecute.callTool": async ({ id, signal }, input) =>
                (await options.sessions.callTool(
                    id,
                    parseWorkerCallInput(input),
                    signal,
                )) as ExtensionJsonValue,
            "workerExecute.closeSession": async (_ctx, input) => {
                await options.sessions.close(
                    readStringField(input, "sessionId"),
                );
            },
            "workerExecute.openSession": async (_ctx, input) =>
                await options.sessions.open(
                    "execute",
                    parseWorkerOpenInput(input),
                ),

            "workerProcesses.close": async (_ctx, input) => {
                await options.workerProcesses.close(
                    readStringField(input, "processId"),
                );
            },
            "workerProcesses.finish": async (_ctx, input) => {
                await options.workerProcesses.finish(
                    readStringField(input, "processId"),
                );
            },
            "workerProcesses.read": async (_ctx, input) =>
                await options.workerProcesses.read(
                    readStringField(input, "processId"),
                ),
            "workerProcesses.start": async ({ signal }, input) =>
                await options.workerProcesses.start(
                    parseWorkerProcessStartInput(input),
                    signal,
                ),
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
            throw new TypeError(
                `Unsupported Extension sandbox capability operation: ${String(operation)}.`,
            );
        }
        let resolvedToken: ResolvedSandboxInvocationToken | undefined;
        if (this.#resolveInvocationToken !== undefined && invocationToken !== undefined) {
            if (typeof invocationToken !== "string" || invocationToken.length === 0) {
                throw new Error(
                    "Invalid or expired extension invocation token.",
                );
            }
            resolvedToken = this.#resolveInvocationToken(invocationToken);
            if (resolvedToken === undefined) {
                throw new Error(
                    "Invalid or expired extension invocation token.",
                );
            }
        }
        const handler = this.#handlers[operation];
        return await handler(
            {
                id,
                ...(resolvedToken === undefined
                    ? {}
                    : {
                          invocationAborted: resolvedToken.aborted,
                          scope: resolvedToken.scope,
                      }),
                signal,
            },
            input,
        );
    }
}

function requireRecord(input: unknown, label: string): Record<string, unknown> {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
        throw new TypeError(
            `Extension sandbox capability ${label} input must be an object.`,
        );
    }
    return input as Record<string, unknown>;
}

function readStringField(input: unknown, field: string): string {
    return readNonEmptyString(requireRecord(input, field), field);
}

function readNonEmptyString(
    record: Record<string, unknown>,
    field: string,
): string {
    const value = record[field];
    if (typeof value !== "string" || value.length === 0) {
        throw new TypeError(
            `Extension sandbox capability ${field} must be a non-empty string.`,
        );
    }
    return value;
}

function readString(record: Record<string, unknown>, field: string): string {
    const value = record[field];
    if (typeof value !== "string") {
        throw new TypeError(
            `Extension sandbox capability ${field} must be a string.`,
        );
    }
    return value;
}

function readOptionalNonEmptyString(
    record: Record<string, unknown>,
    field: string,
): string | undefined {
    const value = record[field];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.length === 0) {
        throw new TypeError(
            `Extension sandbox capability ${field} must be a non-empty string.`,
        );
    }
    return value;
}

function readOptionalString(
    record: Record<string, unknown>,
    field: string,
): string | undefined {
    const value = record[field];
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
        throw new TypeError(
            `Extension sandbox capability ${field} must be a string.`,
        );
    }
    return value;
}

function readOptionalBoolean(
    record: Record<string, unknown>,
    field: string,
): boolean | undefined {
    const value = record[field];
    if (value === undefined) return undefined;
    if (typeof value !== "boolean") {
        throw new TypeError(
            `Extension sandbox capability ${field} must be a boolean.`,
        );
    }
    return value;
}

function readOptionalFiniteNumber(
    record: Record<string, unknown>,
    field: string,
): number | undefined {
    const value = record[field];
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new TypeError(
            `Extension sandbox capability ${field} must be a finite number.`,
        );
    }
    return value;
}

function readSafeInteger(
    record: Record<string, unknown>,
    field: string,
): number {
    const value = record[field];
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        throw new TypeError(
            `Extension sandbox capability ${field} must be a safe integer.`,
        );
    }
    return value;
}

function readOptionalSafeInteger(
    record: Record<string, unknown>,
    field: string,
): number | undefined {
    const value = record[field];
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        throw new TypeError(
            `Extension sandbox capability ${field} must be a safe integer.`,
        );
    }
    return value;
}

function readOptionalStringArray(
    record: Record<string, unknown>,
    field: string,
): string[] | undefined {
    const value = record[field];
    if (value === undefined) return undefined;
    if (
        !Array.isArray(value) ||
        value.some((entry) => typeof entry !== "string")
    ) {
        throw new TypeError(
            `Extension sandbox capability ${field} must be an array of strings.`,
        );
    }
    return [...value];
}

function readOptionalStringRecord(
    record: Record<string, unknown>,
    field: string,
): Record<string, string> | undefined {
    const value = record[field];
    if (value === undefined) return undefined;
    const object = requireRecord(value, field);
    const result: Record<string, string> = {};
    for (const [key, entry] of Object.entries(object)) {
        if (typeof entry !== "string") {
            throw new TypeError(
                `Extension sandbox capability ${field}.${key} must be a string.`,
            );
        }
        result[key] = entry;
    }
    return result;
}

function readRequiredJsonField(
    record: Record<string, unknown>,
    field: string,
): ExtensionJsonValue {
    if (!(field in record) || record[field] === undefined) {
        throw new TypeError(
            `Extension sandbox capability ${field} is required.`,
        );
    }
    return record[field] as ExtensionJsonValue;
}

function parseArtifactSource(value: unknown): ExtensionArtifactSource {
    const record = requireRecord(value, "source");
    const instance = readNonEmptyString(record, "instance");
    const handle = readOptionalNonEmptyString(record, "handle");
    const path = readOptionalNonEmptyString(record, "path");
    const workspace = readOptionalNonEmptyString(record, "workspace");
    if (handle !== undefined) {
        if (path !== undefined || workspace !== undefined) {
            throw new TypeError(
                "Extension sandbox capability source cannot mix handle with path/workspace.",
            );
        }
        return { handle, instance };
    }
    if (path === undefined || workspace === undefined) {
        throw new TypeError(
            "Extension sandbox capability source requires handle or path and workspace.",
        );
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
    const expiresInSeconds = readOptionalFiniteNumber(
        record,
        "expiresInSeconds",
    );
    const maxDownloads = readOptionalSafeInteger(record, "maxDownloads");
    return {
        authorityInstance: readNonEmptyString(record, "authorityInstance"),
        ...(expiresInSeconds === undefined ? {} : { expiresInSeconds }),
        ...(maxDownloads === undefined ? {} : { maxDownloads }),
        source: parseArtifactSource(record.source),
    };
}

function parseArtifactTransferInput(
    input: unknown,
): SandboxArtifactTransferInput {
    const record = requireRecord(input, "artifacts.startTransfer");
    const overwrite = readOptionalBoolean(record, "overwrite");
    return {
        authorityInstance: readNonEmptyString(record, "authorityInstance"),
        ...(overwrite === undefined ? {} : { overwrite }),
        source: parseArtifactSource(record.source),
        target: parseArtifactTarget(record.target),
    };
}

function parseAssetProjectInput(input: unknown): SandboxAssetProjectInput {
    const record = requireRecord(input, "assets.projectBundle");
    const overwrite = readOptionalBoolean(record, "overwrite");
    const targetRecord = requireRecord(record.target, "target");
    return {
        generation: readNonEmptyString(record, "generation"),
        ...(overwrite === undefined ? {} : { overwrite }),
        target: {
            collection: readNonEmptyString(targetRecord, "collection"),
            instance: readNonEmptyString(targetRecord, "instance"),
            key: readNonEmptyString(targetRecord, "key"),
        },
    };
}

function parseConfigUpdateInput(input: unknown): SandboxConfigUpdateInput {
    return requireRecord(input, "config.update") as SandboxConfigUpdateInput;
}

function parseContextObserveListInput(
    input: unknown,
): ExtensionContextQuery | undefined {
    if (input === undefined) return undefined;
    const record = requireRecord(input, "contextObserve.list");
    const instance = readOptionalString(record, "instance");
    const workspace = readOptionalString(record, "workspace");
    const status = record.status;
    if (
        status !== undefined &&
        status !== "active" &&
        status !== "expired" &&
        status !== "disabled"
    ) {
        throw new TypeError(
            "Extension sandbox capability status must be active, expired, or disabled.",
        );
    }
    return {
        ...(instance === undefined ? {} : { instance }),
        ...(status === undefined ? {} : { status }),
        ...(workspace === undefined ? {} : { workspace }),
    };
}

function parseDatabaseExecuteInput(
    input: unknown,
): SandboxDatabaseExecuteInput {
    const record = requireRecord(input, "database.execute");
    const id = readNonEmptyString(record, "id");
    const sql = readNonEmptyString(record, "sql");
    const mode = record.mode;
    if (
        mode !== "all" &&
        mode !== "exec" &&
        mode !== "get" &&
        mode !== "run"
    ) {
        throw new TypeError("Unsupported database command mode.");
    }
    const transaction = readOptionalNonEmptyString(record, "transaction");
    let parameters: readonly ExtensionSqlValue[] | undefined;
    if (record.parameters !== undefined) {
        if (!Array.isArray(record.parameters)) {
            throw new TypeError("Database parameters must be an array.");
        }
        parameters = record.parameters as readonly ExtensionSqlValue[];
    }
    return {
        id,
        mode,
        sql,
        ...(parameters === undefined ? {} : { parameters }),
        ...(transaction === undefined ? {} : { transaction }),
    };
}

function parseInstanceCreateDraft(input: unknown): ExtensionJsonValue {
    const record = requireRecord(input, "instanceManage");
    return readRequiredJsonField(record, "draft");
}

function parseInstanceReadLogsInput(
    input: unknown,
): SandboxInstanceReadLogsInput {
    const record = requireRecord(input, "instanceObserve.readLogs");
    const name = readNonEmptyString(record, "name");
    if (record.query === undefined) return { name };
    const queryRecord = requireRecord(record.query, "query");
    const fromSeq = readOptionalSafeInteger(queryRecord, "fromSeq");
    const limit = readOptionalSafeInteger(queryRecord, "limit");
    const maxDecodedBytes = readOptionalSafeInteger(
        queryRecord,
        "maxDecodedBytes",
    );
    const query: ExtensionInstanceLogQuery = {
        ...(fromSeq === undefined ? {} : { fromSeq }),
        ...(limit === undefined ? {} : { limit }),
        ...(maxDecodedBytes === undefined ? {} : { maxDecodedBytes }),
    };
    return { name, query };
}

function parseInstanceWatchInput(input: unknown): SandboxInstanceWatchInput {
    const record = requireRecord(input, "instanceObserve.watchEvents");
    const eventTypes = readOptionalStringArray(record, "eventTypes");
    const seed = readOptionalBoolean(record, "seed");
    return {
        ...(eventTypes === undefined ? {} : { eventTypes }),
        fromSeq: readSafeInteger(record, "fromSeq"),
        name: readNonEmptyString(record, "name"),
        ...(seed === undefined ? {} : { seed }),
    };
}

function parseInstanceEventPublishInput(
    input: unknown,
): SandboxInstanceEventPublishInput {
    const record = requireRecord(input, "instanceEventPublish.appendEvent");
    return {
        ...(record.data === undefined
            ? {}
            : { data: record.data as ExtensionJsonValue }),
        name: readNonEmptyString(record, "name"),
        type: readNonEmptyString(record, "type"),
    };
}

function parseToolCallHistoryReadInput(
    input: unknown,
): SandboxToolCallHistoryReadInput {
    const record = requireRecord(input, "toolCallHistory.read");
    const instance = readNonEmptyString(record, "instance");
    if (record.query === undefined) return { instance };
    const queryRecord = requireRecord(record.query, "query");
    return {
        instance,
        query: queryRecord as unknown as ToolCallHistoryQuery,
    };
}

function parseProcessStartInput(input: unknown): SandboxProcessStartInput {
    const record = requireRecord(input, "processes.start");
    const args = readOptionalStringArray(record, "args");
    const cwd = readOptionalString(record, "cwd");
    const environment = readOptionalStringRecord(record, "environment");
    const messages = readOptionalBoolean(record, "messages");
    return {
        ...(args === undefined ? {} : { args }),
        command: readNonEmptyString(record, "command"),
        ...(cwd === undefined ? {} : { cwd }),
        ...(environment === undefined ? {} : { environment }),
        ...(messages === undefined ? {} : { messages }),
    };
}

function parseProcessSendInput(input: unknown): SandboxProcessSendInput {
    const record = requireRecord(input, "processes.send");
    return {
        message: readRequiredJsonField(record, "message"),
        processId: readNonEmptyString(record, "processId"),
    };
}

function parseProcessTerminateInput(
    input: unknown,
): SandboxProcessTerminateInput {
    const record = requireRecord(input, "processes.terminate");
    const signal = readOptionalNonEmptyString(record, "signal");
    return {
        processId: readNonEmptyString(record, "processId"),
        ...(signal === undefined ? {} : { signal }),
    };
}

function parseWorkerOpenInput(input: unknown): SandboxWorkerOpenInput {
    const record = requireRecord(input, "worker.openSession");
    const ctxId = readOptionalNonEmptyString(record, "ctxId");
    const instance = readOptionalNonEmptyString(record, "instance");
    return {
        ...(ctxId === undefined ? {} : { ctxId }),
        ...(instance === undefined ? {} : { instance }),
        workspace: readNonEmptyString(record, "workspace"),
    };
}

function parseWorkerCallInput(input: unknown): SandboxWorkerCallInput {
    const record = requireRecord(input, "worker.callTool");
    const operationId = readOptionalNonEmptyString(record, "operationId");
    return {
        input: readRequiredJsonField(record, "input"),
        ...(operationId === undefined ? {} : { operationId }),
        sessionId: readNonEmptyString(record, "sessionId"),
        toolName: readNonEmptyString(record, "toolName"),
    };
}

function parseResourcePath(
    value: unknown,
    label: string,
): ExtensionWorkerResourcePath {
    const record = requireRecord(value, label);
    const key = readOptionalString(record, "key");
    const path = readOptionalString(record, "path");
    return {
        collection: readNonEmptyString(record, "collection"),
        ...(key === undefined ? {} : { key }),
        ...(path === undefined ? {} : { path }),
    };
}

function parseWorkerProcessStartInput(
    input: unknown,
): ExtensionWorkerProcessStartInput {
    const record = requireRecord(input, "workerProcesses.start");
    let args: (string | ExtensionWorkerResourcePath)[] | undefined;
    if (record.args !== undefined) {
        if (!Array.isArray(record.args)) {
            throw new TypeError(
                "Extension sandbox capability args must be an array.",
            );
        }
        args = record.args.map((entry, index) =>
            typeof entry === "string"
                ? entry
                : parseResourcePath(entry, `args[${index}]`),
        );
    }
    const cwd =
        record.cwd === undefined
            ? undefined
            : parseResourcePath(record.cwd, "cwd");
    return {
        ...(args === undefined ? {} : { args }),
        ...(cwd === undefined ? {} : { cwd }),
        executable: parseResourcePath(record.executable, "executable"),
        instance: readNonEmptyString(record, "instance"),
    };
}

function parseArtifactDirectoryCommitInput(
    input: unknown,
): ExtensionArtifactDirectoryCommitInput {
    const record = requireRecord(input, "artifacts.commitDirectory");
    const instance = readNonEmptyString(record, "instance");
    const stagingPath = readOptionalString(record, "stagingPath");
    const kind = readOptionalString(record, "kind");
    const removeStaging =
        record.removeStaging === undefined
            ? undefined
            : typeof record.removeStaging === "boolean"
              ? record.removeStaging
              : (() => {
                    throw new TypeError(
                        "artifacts.commitDirectory removeStaging must be boolean.",
                    );
                })();
    const ttlSeconds =
        record.ttlSeconds === undefined
            ? undefined
            : typeof record.ttlSeconds === "number" &&
                Number.isFinite(record.ttlSeconds) &&
                record.ttlSeconds > 0
              ? record.ttlSeconds
              : (() => {
                    throw new TypeError(
                        "artifacts.commitDirectory ttlSeconds must be a positive number.",
                    );
                })();
    let entries: ExtensionArtifactDirectoryEntry[] | undefined;
    if (record.entries !== undefined) {
        if (!Array.isArray(record.entries)) {
            throw new TypeError(
                "artifacts.commitDirectory entries must be an array.",
            );
        }
        entries = record.entries.map((item, index) => {
            const entry = requireRecord(
                item,
                `artifacts.commitDirectory.entries[${index}]`,
            );
            const path = readNonEmptyString(entry, "path");
            const utf8 =
                entry.utf8 === undefined
                    ? undefined
                    : typeof entry.utf8 === "string"
                      ? entry.utf8
                      : (() => {
                            throw new TypeError(
                                `artifacts.commitDirectory.entries[${index}].utf8 must be string.`,
                            );
                        })();
            const base64 =
                entry.base64 === undefined
                    ? undefined
                    : typeof entry.base64 === "string"
                      ? entry.base64
                      : (() => {
                            throw new TypeError(
                                `artifacts.commitDirectory.entries[${index}].base64 must be string.`,
                            );
                        })();
            return {
                path,
                ...(utf8 === undefined ? {} : { utf8 }),
                ...(base64 === undefined ? {} : { base64 }),
            };
        });
    }
    return {
        ...(entries === undefined ? {} : { entries }),
        instance,
        ...(kind === undefined ? {} : { kind }),
        ...(removeStaging === undefined ? {} : { removeStaging }),
        ...(stagingPath === undefined ? {} : { stagingPath }),
        ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
    };
}

function parseServiceListExtensionId(input: unknown): string | undefined {
    if (input === undefined) return undefined;
    const record = requireRecord(input, "services.list");
    if (record.extensionId === undefined) return undefined;
    return readNonEmptyString(record, "extensionId");
}

function parseServiceCallInput(input: unknown): SandboxServiceCallInput {
    const record = requireRecord(input, "services.call");
    const serviceId = readNonEmptyString(record, "serviceId");
    const operation = readNonEmptyString(record, "operation");
    let context: SandboxServiceCallInput["context"];
    if (record.context !== undefined) {
        const ctx = requireRecord(record.context, "services.call.context");
        const optString = (key: string): string | undefined => {
            const val = ctx[key];
            if (val === undefined) return undefined;
            if (typeof val === "string") return val;
            throw new TypeError(`services.call.context.${key} must be a string.`);
        };
        // Never trust sandbox-reported `localOwner`; `allowedExtensions` is accepted
        // strictly as a voluntary attenuation hint (can narrow, never widen).
        let allowedExtensions: string[] | undefined;
        if (ctx.allowedExtensions !== undefined) {
            if (
                !Array.isArray(ctx.allowedExtensions) ||
                !ctx.allowedExtensions.every((item) => typeof item === "string")
            ) {
                throw new TypeError(
                    "services.call.context.allowedExtensions must be a string array.",
                );
            }
            allowedExtensions = [...ctx.allowedExtensions];
        }
        const ctxId = optString("ctxId");
        const instance = optString("instance");
        const requestId = optString("requestId");
        const workspace = optString("workspace");
        context = {
            ...(allowedExtensions === undefined ? {} : { allowedExtensions }),
            ...(ctxId === undefined ? {} : { ctxId }),
            ...(instance === undefined ? {} : { instance }),
            ...(requestId === undefined ? {} : { requestId }),
            ...(workspace === undefined ? {} : { workspace }),
        };
    }
    return {
        ...(context === undefined ? {} : { context }),
        ...(record.input === undefined
            ? {}
            : { input: record.input as ExtensionJsonValue }),
        operation,
        serviceId,
    };
}

function buildAuthoritativeServiceCallContext(
    scope: ExtensionPointSandboxInvocationScope | undefined,
    hint: SandboxServiceCallInput["context"],
    signal: AbortSignal,
    resolveInstancePolicy?: (
        entryInstance: string,
    ) => SandboxInstanceControlPolicy | undefined,
    isInstanceMasked?: (ctxId: string, instance: string) => boolean,
): ExtensionServiceCallContext {
    if (scope === undefined) {
        // Background / non-invocation callback: never carries Owner, Context,
        // or untrusted instance/workspace targeting authority.
        return {
            ...(hint?.allowedExtensions === undefined
                ? {}
                : { allowedExtensions: [...hint.allowedExtensions] }),
            localOwner: false,
            ...(hint?.requestId === undefined ? {} : { requestId: hint.requestId }),
            signal,
        };
    }
    const allowedExtensions = narrowAllowedExtensions(
        scope.allowedExtensions,
        hint?.allowedExtensions,
    );
    const resolvedCtxId = scope.localOwner
        ? (scope.ctxId ?? hint?.ctxId)
        : scope.ctxId;
    const entryInstance = scope.entryInstance ?? scope.instance;
    let resolvedInstance = scope.instance;
    if (hint?.instance !== undefined) {
        if (scope.localOwner) {
            resolvedInstance = hint.instance;
        } else {
            const policy =
                entryInstance === undefined
                    ? undefined
                    : resolveInstancePolicy?.(entryInstance);
            if (
                entryInstance === undefined ||
                (hint.instance !== entryInstance &&
                    (policy === undefined ||
                        !isRemoteInstanceAllowed(
                            entryInstance,
                            hint.instance,
                            policy.remoteAcl,
                        )))
            ) {
                throw new Error(
                    `Target instance ${hint.instance} is not accessible from ${entryInstance ?? "this space"}.`,
                );
            }
            resolvedInstance = hint.instance;
        }
    }
    if (
        !scope.localOwner &&
        resolvedCtxId !== undefined &&
        resolvedInstance !== undefined &&
        isInstanceMasked?.(resolvedCtxId, resolvedInstance) === true
    ) {
        throw new Error(
            `Instance ${resolvedInstance} is masked in this Context.`,
        );
    }
    const resolvedWorkspace = scope.localOwner
        ? (hint?.workspace ?? scope.workspace)
        : (scope.workspace ?? hint?.workspace);
    return {
        ...(allowedExtensions === undefined ? {} : { allowedExtensions }),
        ...(resolvedCtxId === undefined ? {} : { ctxId: resolvedCtxId }),
        ...(!scope.localOwner && entryInstance !== undefined
            ? { entryInstance }
            : {}),
        ...(resolvedInstance === undefined ? {} : { instance: resolvedInstance }),
        localOwner: scope.localOwner,
        ...(scope.requestId !== undefined
            ? { requestId: scope.requestId }
            : hint?.requestId !== undefined
              ? { requestId: hint.requestId }
              : {}),
        signal,
        ...(resolvedWorkspace === undefined ? {} : { workspace: resolvedWorkspace }),
    };
}

function narrowAllowedExtensions(
    scopeAllowed: readonly string[] | undefined,
    hintAllowed: readonly string[] | undefined,
): string[] | undefined {
    if (scopeAllowed === undefined) {
        return hintAllowed === undefined ? undefined : [...hintAllowed];
    }
    if (hintAllowed === undefined) {
        return [...scopeAllowed];
    }
    const requested = new Set(hintAllowed);
    return scopeAllowed.filter((id) => requested.has(id));
}

function assertDraftSecurityWithinEntry(
    draft: ExtensionJsonValue,
    entryInstance: string,
    policy: SandboxInstanceControlPolicy,
): void {
    if (typeof draft !== "object" || draft === null || Array.isArray(draft)) {
        return;
    }
    const security = (draft as Record<string, unknown>).security;
    const parsedSecurity = parseDelegatedInstanceSecurity(security);
    const childRemote = parsedSecurity.remote;
    if (!isRemoteAclSubsetOf(childRemote, policy.remoteAcl)) {
        throw new Error(
            `Created instance security.remote cannot exceed ${entryInstance}'s remote ACL.`,
        );
    }
    const childControlInstances = parsedSecurity.controlInstances;
    if (
        !isInstanceControlPermissionsSubsetOf(
            {
                ...(childControlInstances === undefined
                    ? {}
                    : { control: { instances: childControlInstances } }),
                ...(childRemote === undefined ? {} : { remote: childRemote }),
            },
            {
                control: { instances: policy.controlInstances },
                ...(policy.remoteAcl === undefined
                    ? {}
                    : { remote: policy.remoteAcl }),
            },
        )
    ) {
        throw new Error(
            `Created instance security.control.instances cannot exceed ${entryInstance}'s mounted instance administration permissions.`,
        );
    }
}
