import {
    ExtensionError,
    type ExtensionCapability,
    type ExtensionConfigChange,
    type ExtensionJsonValue,
    type ExtensionPaths,
} from "@portable-devshell/extension";
import type {
    ExtensionArtifactCapability,
    ExtensionArtifactDirectoryCommitInput,
    ExtensionArtifactDirectoryRecord,
    ExtensionArtifactShareInput,
    ExtensionArtifactShareRecord,
    ExtensionArtifactShareRevokeResult,
    ExtensionArtifactTransferInput,
    ExtensionArtifactTransferRecord,
    ExtensionArtifactTransferResult,
} from "@portable-devshell/extension/artifact";
import type {
    ExtensionAssetBundle,
    ExtensionAssetProjectionInput,
    ExtensionAssetProjectionResult,
} from "@portable-devshell/extension/asset";
import type {
    ExtensionContextQuery,
    ExtensionContextRecord,
} from "@portable-devshell/extension/context";
import type {
    ExtensionSqlCommand,
    ExtensionSqlRow,
} from "@portable-devshell/extension/database";
import type {
    ExtensionInstanceCreateResult,
    ExtensionInstanceLogEntry,
    ExtensionInstanceLogQuery,
    ExtensionInstanceRecord,
    ExtensionInstanceSnapshot,
    ExtensionWorkspaceEnvRecord,
} from "@portable-devshell/extension/instance";
import type {
    ExtensionProcessExit,
    ExtensionProcessStartInput,
} from "@portable-devshell/extension/process";
import type {
    ExtensionSecretMetadata,
    ExtensionSecretValue,
} from "@portable-devshell/extension/secret";
import type {
    ExtensionServiceCallContext,
    ExtensionServiceDescriptor,
} from "@portable-devshell/extension/service";
import type {
    ToolCallHistoryQuery,
    ToolCallHistoryRecord,
} from "@portable-devshell/extension/toolcall";
import type {
    ExtensionWorkerEnvironment,
    ExtensionWorkerOpenInput,
    ExtensionWorkerProcessStartInput,
    ExtensionWorkerToolDefinition,
} from "@portable-devshell/extension/worker";
import {
    createRemoteError,
    toRemoteErrorBody,
    type RemoteErrorBody,
} from "@portable-devshell/shared/transport/error";
export {
    EXTENSION_SANDBOX_MAX_MESSAGE_BYTES,
    assertExtensionSandboxMessage,
} from "./MessageGuard.js";

export interface ExtensionSandboxContextData {
    config?: boolean;
    generation: string;
    id: string;
    paths: ExtensionPaths;
    version: string;
}

export interface ExtensionSandboxWorkerData {
    capabilities: readonly ExtensionCapability[];
    codeDirectory: string;
    context: ExtensionSandboxContextData;
    entryUrl: string;
    hostDependencies: Readonly<Record<string, string>>;
}

export interface ExtensionSandboxRegistrationDescriptor {
    descriptor: ExtensionJsonValue;
    id: string;
    pointId: string;
}

export interface ExtensionSandboxReadyDescriptor {
    registrations: readonly ExtensionSandboxRegistrationDescriptor[];
}

export type ExtensionSandboxInvokeOperation =
    | {
          id: string;
          input?: ExtensionJsonValue;
          kind: "binding";
          pointId: string;
      }
    | { kind: "deactivate" }
    | {
          ctxId: string;
          instance: string;
          kind: "contextEnvironmentRetired";
          reason: "disabled" | "expired";
      }
    | { instance: string; kind: "instanceGenerationRetired" };

export type ExtensionSandboxInterfaceOperation =
    | "secret.environment"
    | "secret.store"
    | "cli.context.instanceReference"
    | "cli.context.resolveInstanceTarget"
    | "cli.readInput"
    | "cli.requestInput"
    | "cli.writeStderr"
    | "cli.writeStdout"
    | "code.context.resolveInstanceTarget";

export interface ExtensionSandboxWorkerSessionDescriptor {
    environment: ExtensionWorkerEnvironment;
    instance: string;
    modelExtensions?: readonly string[];
    remoteAccess?: boolean;
    sessionId: string;
    tools: readonly ExtensionWorkerToolDefinition[];
    workspace: string;
}

export interface ExtensionSandboxProcessDescriptor {
    processId: string;
}

export interface ExtensionSandboxError {
    body: RemoteErrorBody;
    errors?: readonly ExtensionSandboxError[];
    name: string;
}

export interface SandboxArtifactRetainTextInput {
    instance: string;
    text: string;
}

export type SandboxArtifactRetainTextOutput = Awaited<
    ReturnType<ExtensionArtifactCapability["retainText"]>
>;

export type SandboxArtifactDirectoryCommitInput =
    ExtensionArtifactDirectoryCommitInput;

export interface SandboxArtifactDirectoryInspectInput {
    artifactId: string;
    instance: string;
}

export interface SandboxArtifactDirectoryListInput {
    instance: string;
}

export interface SandboxSecretKeyInput {
    key: string;
}

export type SandboxServiceCallContext = Omit<
    ExtensionServiceCallContext,
    "localOwner" | "signal"
>;

export interface SandboxServiceCallInput {
    context?: SandboxServiceCallContext;
    input?: ExtensionJsonValue;
    operation: string;
    serviceId: string;
}

export interface SandboxServiceHasInput {
    serviceId: string;
}

export interface SandboxServiceListInput {
    extensionId?: string;
}

export interface SandboxArtifactTransferIdInput {
    transferId: string;
}

export interface SandboxArtifactShareIdInput {
    shareId: string;
}

export type SandboxArtifactShareInput = ExtensionArtifactShareInput;
export type SandboxArtifactTransferInput = ExtensionArtifactTransferInput;

export interface SandboxAssetSourcePathInput {
    sourcePath: string;
}

export interface SandboxAssetGenerationInput {
    generation: string;
}

export type SandboxAssetProjectInput = Omit<
    ExtensionAssetProjectionInput,
    "signal"
>;

export interface SandboxConfigGetInput {
    path: string;
}

export type SandboxConfigUpdateInput = Readonly<
    Record<string, ExtensionJsonValue>
>;

export type SandboxContextObserveListInput = ExtensionContextQuery;

export interface SandboxDatabaseOpenInput {
    name: string;
}

export interface SandboxDatabaseHandleInput {
    id: string;
}

export type SandboxDatabaseExecuteInput = ExtensionSqlCommand & {
    id: string;
    transaction?: string;
};

export type SandboxDatabaseExecuteOutput =
    | ExtensionSqlRow
    | ExtensionSqlRow[]
    | { changes: number }
    | null;

export interface SandboxDatabaseEndInput {
    commit: boolean;
    id: string;
    transaction: string;
}

export interface SandboxInstanceNameInput {
    name: string;
}

export interface SandboxInstanceCreateInput {
    draft: ExtensionJsonValue;
}

export interface SandboxInstanceReadLogsInput {
    name: string;
    query?: ExtensionInstanceLogQuery;
}

export interface SandboxInstanceWatchInput {
    eventTypes?: readonly string[];
    fromSeq: number;
    name: string;
    seed?: boolean;
}

export interface SandboxInstanceEventPublishInput {
    data?: ExtensionJsonValue;
    name: string;
    type: string;
}

export interface SandboxToolCallHistoryReadInput {
    instance: string;
    query?: ToolCallHistoryQuery;
}

export type SandboxProcessStartInput = ExtensionProcessStartInput;

export interface SandboxProcessSendInput {
    message: ExtensionJsonValue;
    processId: string;
}

export interface SandboxProcessTerminateInput {
    processId: string;
    signal?: string;
}

export type SandboxWorkerOpenInput = ExtensionWorkerOpenInput;

export interface SandboxWorkerCallInput {
    input: ExtensionJsonValue;
    operationId?: string;
    sessionId: string;
    toolName: string;
}

export interface SandboxWorkerCloseInput {
    sessionId: string;
}

export type SandboxWorkerProcessStartInput = ExtensionWorkerProcessStartInput;

export interface SandboxWorkerProcessIdInput {
    processId: string;
}

export interface SandboxWorkerProcessWriteInput {
    data: string;
    processId: string;
}

export interface SandboxCapabilityMap {
    "artifacts.cancelTransfer": {
        input: SandboxArtifactTransferIdInput;
        output: ExtensionArtifactTransferResult;
    };
    "artifacts.commitDirectory": {
        input: SandboxArtifactDirectoryCommitInput;
        output: ExtensionArtifactDirectoryRecord;
    };
    "artifacts.createShare": {
        input: SandboxArtifactShareInput;
        output: ExtensionArtifactShareRecord;
    };
    "artifacts.getTransfer": {
        input: SandboxArtifactTransferIdInput;
        output: ExtensionArtifactTransferRecord;
    };
    "artifacts.inspectDirectory": {
        input: SandboxArtifactDirectoryInspectInput;
        output: ExtensionArtifactDirectoryRecord | undefined;
    };
    "artifacts.listDirectories": {
        input: SandboxArtifactDirectoryListInput;
        output: readonly ExtensionArtifactDirectoryRecord[];
    };
    "artifacts.listShares": {
        input: undefined;
        output: readonly ExtensionArtifactShareRecord[];
    };
    "artifacts.listTransfers": {
        input: undefined;
        output: readonly ExtensionArtifactTransferRecord[];
    };
    "artifacts.retainText": {
        input: SandboxArtifactRetainTextInput;
        output: SandboxArtifactRetainTextOutput;
    };
    "artifacts.revokeShare": {
        input: SandboxArtifactShareIdInput;
        output: ExtensionArtifactShareRevokeResult;
    };
    "artifacts.startTransfer": {
        input: SandboxArtifactTransferInput;
        output: ExtensionArtifactTransferResult;
    };
    "artifacts.waitForTransfer": {
        input: SandboxArtifactTransferIdInput;
        output: ExtensionArtifactTransferRecord;
    };
    "assets.installBundle": {
        input: SandboxAssetSourcePathInput;
        output: ExtensionAssetBundle;
    };
    "assets.installDirectory": {
        input: SandboxAssetSourcePathInput;
        output: ExtensionAssetBundle;
    };
    "assets.listBundles": {
        input: undefined;
        output: readonly ExtensionAssetBundle[];
    };
    "assets.projectBundle": {
        input: SandboxAssetProjectInput;
        output: ExtensionAssetProjectionResult;
    };
    "assets.removeBundle": {
        input: SandboxAssetGenerationInput;
        output: void;
    };
    "assets.resolveBundle": {
        input: SandboxAssetGenerationInput;
        output: ExtensionAssetBundle | undefined;
    };
    "config.get": {
        input: SandboxConfigGetInput;
        output: ExtensionJsonValue | undefined;
    };
    "config.update": {
        input: SandboxConfigUpdateInput;
        output: void;
    };
    "configCore.get": {
        input: SandboxConfigGetInput;
        output: ExtensionJsonValue | undefined;
    };
    "configCore.update": {
        input: SandboxConfigUpdateInput;
        output: void;
    };
    "contextObserve.list": {
        input: SandboxContextObserveListInput | undefined;
        output: readonly ExtensionContextRecord[];
    };
    "database.begin": {
        input: SandboxDatabaseHandleInput;
        output: string;
    };
    "database.close": {
        input: SandboxDatabaseHandleInput;
        output: void;
    };
    "database.end": {
        input: SandboxDatabaseEndInput;
        output: void;
    };
    "database.execute": {
        input: SandboxDatabaseExecuteInput;
        output: SandboxDatabaseExecuteOutput;
    };
    "database.open": {
        input: SandboxDatabaseOpenInput;
        output: string;
    };
    "instanceEventPublish.appendEvent": {
        input: SandboxInstanceEventPublishInput;
        output: void;
    };
    "instanceManage.create": {
        input: SandboxInstanceCreateInput;
        output: ExtensionInstanceCreateResult;
    };
    "instanceManage.createSchema": {
        input: undefined;
        output: ExtensionJsonValue;
    };
    "instanceManage.delete": {
        input: SandboxInstanceNameInput;
        output: void;
    };
    "instanceManage.disable": {
        input: SandboxInstanceNameInput;
        output: void;
    };
    "instanceManage.enable": {
        input: SandboxInstanceNameInput;
        output: void;
    };
    "instanceManage.start": {
        input: SandboxInstanceNameInput;
        output: ExtensionInstanceSnapshot;
    };
    "instanceManage.stop": {
        input: SandboxInstanceNameInput;
        output: ExtensionInstanceSnapshot;
    };
    "instanceManage.validateCreate": {
        input: SandboxInstanceCreateInput;
        output: ExtensionJsonValue;
    };
    "instanceObserve.list": {
        input: undefined;
        output: readonly ExtensionInstanceRecord[];
    };
    "instanceObserve.listEnvs": {
        input: undefined;
        output: readonly ExtensionWorkspaceEnvRecord[];
    };
    "instanceObserve.resolveEnv": {
        input: { instance: string; workspace: string };
        output: ExtensionWorkspaceEnvRecord | null;
    };
    "instanceObserve.readLogs": {
        input: SandboxInstanceReadLogsInput;
        output: readonly ExtensionInstanceLogEntry[];
    };
    "instanceObserve.refresh": {
        input: SandboxInstanceNameInput;
        output: ExtensionInstanceSnapshot;
    };
    "instanceObserve.snapshot": {
        input: SandboxInstanceNameInput;
        output: ExtensionInstanceSnapshot;
    };
    "instanceObserve.watchEvents": {
        input: SandboxInstanceWatchInput;
        output: void;
    };
    "processes.send": {
        input: SandboxProcessSendInput;
        output: void;
    };
    "processes.start": {
        input: SandboxProcessStartInput;
        output: ExtensionSandboxProcessDescriptor;
    };
    "processes.terminate": {
        input: SandboxProcessTerminateInput;
        output: void;
    };
    "secrets.get": {
        input: SandboxSecretKeyInput;
        output: ExtensionSecretValue | undefined;
    };
    "secrets.has": {
        input: SandboxSecretKeyInput;
        output: boolean;
    };
    "secrets.list": {
        input: undefined;
        output: readonly ExtensionSecretMetadata[];
    };
    "services.call": {
        input: SandboxServiceCallInput;
        output: ExtensionJsonValue | undefined;
    };
    "services.has": {
        input: SandboxServiceHasInput;
        output: boolean;
    };
    "services.list": {
        input: SandboxServiceListInput | undefined;
        output: readonly ExtensionServiceDescriptor[];
    };
    "toolCallHistory.listInstances": {
        input: undefined;
        output: readonly string[];
    };
    "toolCallHistory.read": {
        input: SandboxToolCallHistoryReadInput;
        output: readonly ToolCallHistoryRecord[];
    };
    "workerDelegate.callTool": {
        input: SandboxWorkerCallInput;
        output: ExtensionJsonValue;
    };
    "workerDelegate.closeSession": {
        input: SandboxWorkerCloseInput;
        output: void;
    };
    "workerDelegate.openSession": {
        input: SandboxWorkerOpenInput;
        output: ExtensionSandboxWorkerSessionDescriptor;
    };
    "workerExecute.callTool": {
        input: SandboxWorkerCallInput;
        output: ExtensionJsonValue;
    };
    "workerExecute.closeSession": {
        input: SandboxWorkerCloseInput;
        output: void;
    };
    "workerExecute.openSession": {
        input: SandboxWorkerOpenInput;
        output: ExtensionSandboxWorkerSessionDescriptor;
    };
    "workerProcesses.close": {
        input: SandboxWorkerProcessIdInput;
        output: void;
    };
    "workerProcesses.finish": {
        input: SandboxWorkerProcessIdInput;
        output: void;
    };
    "workerProcesses.read": {
        input: SandboxWorkerProcessIdInput;
        output: string | undefined;
    };
    "workerProcesses.start": {
        input: SandboxWorkerProcessStartInput;
        output: string;
    };
    "workerProcesses.write": {
        input: SandboxWorkerProcessWriteInput;
        output: void;
    };
}

export type SandboxCapabilityOp = keyof SandboxCapabilityMap;
export type ExtensionSandboxCapabilityOperation = SandboxCapabilityOp;

export type SandboxCapabilityInput<
    Op extends SandboxCapabilityOp = SandboxCapabilityOp,
> = SandboxCapabilityMap[Op]["input"];

export type SandboxCapabilityOutput<
    Op extends SandboxCapabilityOp = SandboxCapabilityOp,
> = SandboxCapabilityMap[Op]["output"];

export interface SandboxCapabilityRequestOptions {
    onProgress?: (progress: ExtensionJsonValue) => void;
    signal?: AbortSignal;
}

export type SandboxCapabilityRequester = <Op extends SandboxCapabilityOp>(
    operation: Op,
    ...args: undefined extends SandboxCapabilityInput<Op>
        ? [
              input?: SandboxCapabilityInput<Op>,
              options?: SandboxCapabilityRequestOptions,
          ]
        : [
              input: SandboxCapabilityInput<Op>,
              options?: SandboxCapabilityRequestOptions,
          ]
) => Promise<SandboxCapabilityOutput<Op>>;

export interface SandboxCapabilityRequestMessage<
    Op extends SandboxCapabilityOp = SandboxCapabilityOp,
> {
    id: string;
    input?: SandboxCapabilityInput<Op>;
    invocationToken?: string;
    operation: Op;
    type: "capabilityRequest";
}

export type ExtensionSandboxToHostMessage =
    | {
          descriptor: ExtensionSandboxReadyDescriptor;
          type: "ready";
      }
    | {
          error: ExtensionSandboxError;
          type: "initError";
      }
    | {
          error: ExtensionSandboxError;
          type: "runtimeFault";
      }
    | {
          error: ExtensionSandboxError;
          id: string;
          type: "invokeError";
      }
    | {
          id: string;
          type: "invokeResult";
          value?: unknown;
      }
    | {
          id: string;
          input?: unknown;
          invocationToken?: string;
          operation: SandboxCapabilityOp;
          type: "capabilityRequest";
      }
    | {
          error: ExtensionSandboxError;
          id: string;
          type: "capabilityCancel";
      }
    | {
          id: string;
          input?: ExtensionJsonValue;
          invocationId: string;
          operation: ExtensionSandboxInterfaceOperation;
          type: "interfaceRequest";
      }
    | {
          id: string;
          type: "healthPong";
      }
    | {
          details?: ExtensionJsonValue;
          level: "debug" | "error" | "info" | "warn";
          message: string;
          type: "log";
      };

export type ExtensionHostToSandboxMessage =
    | {
          id: string;
          invocationToken?: string;
          operation: ExtensionSandboxInvokeOperation;
          type: "invoke";
      }
    | {
          error: ExtensionSandboxError;
          id: string;
          type: "invokeCancel";
      }
    | {
          error: ExtensionSandboxError;
          id: string;
          type: "capabilityError";
      }
    | {
          id: string;
          type: "capabilityProgress";
          value: ExtensionJsonValue;
      }
    | {
          id: string;
          type: "capabilityResult";
          value?: unknown;
      }
    | {
          error: ExtensionSandboxError;
          id: string;
          type: "interfaceError";
      }
    | {
          id: string;
          type: "interfaceResult";
          value?: ExtensionJsonValue;
      }
    | {
          id: string;
          type: "healthPing";
      }
    | {
          change: ExtensionConfigChange;
          type: "configChange";
      }
    | {
          change: ExtensionConfigChange;
          type: "configCoreChange";
      }
    | {
          sessionId: string;
          type: "workerSessionClosed";
      }
    | {
          message: ExtensionJsonValue;
          processId: string;
          type: "processMessage";
      }
    | {
          chunk: string;
          processId: string;
          type: "processStdout";
      }
    | {
          chunk: string;
          processId: string;
          type: "processStderr";
      }
    | {
          exit: ExtensionProcessExit;
          processId: string;
          type: "processClosed";
      };

export function serializeSandboxError(error: unknown): ExtensionSandboxError {
    const sourceBody =
        error instanceof ExtensionError
            ? {
                  code: error.code,
                  ...(error.details === undefined
                      ? {}
                      : { details: error.details }),
                  message: error.message,
                  retryable: error.retryable,
              }
            : (toRemoteErrorBody(error) ?? {
                  code: "error.unknown",
                  message:
                      error instanceof Error ? error.message : String(error),
                  retryable: false,
              });
    const body: RemoteErrorBody = {
        code: sourceBody.code,
        ...(sourceBody.details === undefined
            ? {}
            : { details: sourceBody.details }),
        message: sourceBody.message,
        retryable: sourceBody.retryable,
    };
    const name = error instanceof Error ? error.name : "Error";
    const errors =
        error instanceof AggregateError
            ? error.errors.map((candidate) => serializeSandboxError(candidate))
            : undefined;
    return {
        body,
        ...(errors === undefined ? {} : { errors }),
        name,
    };
}

export function deserializeSandboxError(
    serialized: ExtensionSandboxError,
): Error {
    let error: Error;
    if (serialized.name === "AggregateError") {
        error = new AggregateError(
            (serialized.errors ?? []).map((candidate) =>
                deserializeSandboxError(candidate),
            ),
            serialized.body.message,
        );
    } else if (serialized.body.code !== "error.unknown") {
        error = createRemoteError({
            code: serialized.body.code,
            ...(serialized.body.details === undefined
                ? {}
                : { details: serialized.body.details }),
            message: serialized.body.message,
            retryable: serialized.body.retryable,
        });
    } else if (serialized.name === "TypeError") {
        error = new TypeError(serialized.body.message);
    } else if (serialized.name === "RangeError") {
        error = new RangeError(serialized.body.message);
    } else {
        error = new Error(serialized.body.message);
        error.name = serialized.name;
    }
    return error;
}
