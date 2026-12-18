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
import type { ExtensionSqlCommand, ExtensionSqlRow } from "@portable-devshell/extension/database";
import type {
    ExtensionInstanceCreateResult,
    ExtensionInstanceLogEntry,
    ExtensionInstanceLogQuery,
    ExtensionInstanceRecord,
    ExtensionInstanceSnapshot,
    ExtensionWorkspaceEnvRecord,
} from "@portable-devshell/extension/instance";
import type { ExtensionObjectCallContext } from "@portable-devshell/extension/object";
import type {
    ExtensionProcessExit,
    ExtensionProcessStartInput,
} from "@portable-devshell/extension/process";
import type {
    ExtensionSecretMetadata,
    ExtensionSecretValue,
} from "@portable-devshell/extension/secret";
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
    | { id: string; input?: ExtensionJsonValue; kind: "binding"; pointId: string }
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

export type SandboxObjectCallContext = Omit<ExtensionObjectCallContext, "localOwner" | "signal">;
export interface SandboxObjectInvokeInput {
    context?: SandboxObjectCallContext;
    input?: ExtensionJsonValue;
    method: string;
    path: string;
}
export interface SandboxObjectHasInput {
    method?: string;
    path: string;
}
export type SandboxArtifactShareInput = ExtensionArtifactShareInput;
export type SandboxArtifactTransferInput = ExtensionArtifactTransferInput;
export type SandboxAssetProjectInput = Omit<ExtensionAssetProjectionInput, "signal">;
export type SandboxConfigUpdateInput = Readonly<Record<string, ExtensionJsonValue>>;
export type SandboxDatabaseExecuteInput = ExtensionSqlCommand & {
    id: string;
    transaction?: string;
};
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

type SandboxDatabaseExecuteOutput =
    ExtensionSqlRow | ExtensionSqlRow[] | { changes: number } | null;

export interface SandboxCapabilityMap {
    "artifacts.cancelTransfer": {
        input: { transferId: string };
        output: ExtensionArtifactTransferResult;
    };
    "artifacts.commitDirectory": {
        input: ExtensionArtifactDirectoryCommitInput;
        output: ExtensionArtifactDirectoryRecord;
    };
    "artifacts.createShare": {
        input: SandboxArtifactShareInput;
        output: ExtensionArtifactShareRecord;
    };
    "artifacts.getTransfer": {
        input: { transferId: string };
        output: ExtensionArtifactTransferRecord;
    };
    "artifacts.inspectDirectory": {
        input: { artifactId: string; instance: string };
        output: ExtensionArtifactDirectoryRecord | undefined;
    };
    "artifacts.listDirectories": {
        input: { instance: string };
        output: readonly ExtensionArtifactDirectoryRecord[];
    };
    "artifacts.listShares": { input: undefined; output: readonly ExtensionArtifactShareRecord[] };
    "artifacts.listTransfers": {
        input: undefined;
        output: readonly ExtensionArtifactTransferRecord[];
    };
    "artifacts.retainText": {
        input: { instance: string; text: string };
        output: Awaited<ReturnType<ExtensionArtifactCapability["retainText"]>>;
    };
    "artifacts.revokeShare": {
        input: { shareId: string };
        output: ExtensionArtifactShareRevokeResult;
    };
    "artifacts.startTransfer": {
        input: SandboxArtifactTransferInput;
        output: ExtensionArtifactTransferResult;
    };
    "artifacts.waitForTransfer": {
        input: { transferId: string };
        output: ExtensionArtifactTransferRecord;
    };
    "assets.installBundle": { input: { sourcePath: string }; output: ExtensionAssetBundle };
    "assets.installDirectory": { input: { sourcePath: string }; output: ExtensionAssetBundle };
    "assets.listBundles": { input: undefined; output: readonly ExtensionAssetBundle[] };
    "assets.projectBundle": {
        input: SandboxAssetProjectInput;
        output: ExtensionAssetProjectionResult;
    };
    "assets.removeBundle": { input: { generation: string }; output: void };
    "assets.resolveBundle": {
        input: { generation: string };
        output: ExtensionAssetBundle | undefined;
    };
    "config.get": { input: { path: string }; output: ExtensionJsonValue | undefined };
    "config.update": { input: SandboxConfigUpdateInput; output: void };
    "configCore.get": { input: { path: string }; output: ExtensionJsonValue | undefined };
    "configCore.update": { input: SandboxConfigUpdateInput; output: void };
    "contextObserve.list": {
        input: ExtensionContextQuery | undefined;
        output: readonly ExtensionContextRecord[];
    };
    "database.begin": { input: { id: string }; output: string };
    "database.close": { input: { id: string }; output: void };
    "database.end": { input: { commit: boolean; id: string; transaction: string }; output: void };
    "database.execute": {
        input: SandboxDatabaseExecuteInput;
        output: SandboxDatabaseExecuteOutput;
    };
    "database.open": { input: { name: string }; output: string };
    "instanceEventPublish.appendEvent": { input: SandboxInstanceEventPublishInput; output: void };
    "instanceManage.create": {
        input: { draft: ExtensionJsonValue };
        output: ExtensionInstanceCreateResult;
    };
    "instanceManage.createSchema": { input: undefined; output: ExtensionJsonValue };
    "instanceManage.delete": { input: { name: string }; output: void };
    "instanceManage.disable": { input: { name: string }; output: void };
    "instanceManage.enable": { input: { name: string }; output: void };
    "instanceManage.start": { input: { name: string }; output: ExtensionInstanceSnapshot };
    "instanceManage.stop": { input: { name: string }; output: ExtensionInstanceSnapshot };
    "instanceManage.validateCreate": {
        input: { draft: ExtensionJsonValue };
        output: ExtensionJsonValue;
    };
    "instanceObserve.list": { input: undefined; output: readonly ExtensionInstanceRecord[] };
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
    "instanceObserve.refresh": { input: { name: string }; output: ExtensionInstanceSnapshot };
    "instanceObserve.snapshot": { input: { name: string }; output: ExtensionInstanceSnapshot };
    "instanceObserve.watchEvents": { input: SandboxInstanceWatchInput; output: void };
    "objects.has": { input: SandboxObjectHasInput; output: boolean };
    "objects.invoke": { input: SandboxObjectInvokeInput; output: ExtensionJsonValue | undefined };
    "processes.send": { input: SandboxProcessSendInput; output: void };
    "processes.start": {
        input: SandboxProcessStartInput;
        output: ExtensionSandboxProcessDescriptor;
    };
    "processes.terminate": { input: SandboxProcessTerminateInput; output: void };
    "secrets.get": { input: { key: string }; output: ExtensionSecretValue | undefined };
    "secrets.has": { input: { key: string }; output: boolean };
    "secrets.list": { input: undefined; output: readonly ExtensionSecretMetadata[] };
    "toolCallHistory.listInstances": { input: undefined; output: readonly string[] };
    "toolCallHistory.read": {
        input: SandboxToolCallHistoryReadInput;
        output: readonly ToolCallHistoryRecord[];
    };
    "workerDelegate.callTool": { input: SandboxWorkerCallInput; output: ExtensionJsonValue };
    "workerDelegate.closeSession": { input: { sessionId: string }; output: void };
    "workerDelegate.openSession": {
        input: SandboxWorkerOpenInput;
        output: ExtensionSandboxWorkerSessionDescriptor;
    };
    "workerExecute.callTool": { input: SandboxWorkerCallInput; output: ExtensionJsonValue };
    "workerExecute.closeSession": { input: { sessionId: string }; output: void };
    "workerExecute.openSession": {
        input: SandboxWorkerOpenInput;
        output: ExtensionSandboxWorkerSessionDescriptor;
    };
    "workerProcesses.close": { input: { processId: string }; output: void };
    "workerProcesses.finish": { input: { processId: string }; output: void };
    "workerProcesses.read": { input: { processId: string }; output: string | undefined };
    "workerProcesses.start": { input: ExtensionWorkerProcessStartInput; output: string };
    "workerProcesses.write": { input: { data: string; processId: string }; output: void };
}

export type SandboxCapabilityOp = keyof SandboxCapabilityMap;
export type ExtensionSandboxCapabilityOperation = SandboxCapabilityOp;
export type SandboxCapabilityInput<Op extends SandboxCapabilityOp = SandboxCapabilityOp> =
    SandboxCapabilityMap[Op]["input"];
export type SandboxCapabilityOutput<Op extends SandboxCapabilityOp = SandboxCapabilityOp> =
    SandboxCapabilityMap[Op]["output"];

export interface SandboxCapabilityRequestOptions {
    onProgress?: (progress: ExtensionJsonValue) => void;
    signal?: AbortSignal;
}

export type SandboxCapabilityRequester = <Op extends SandboxCapabilityOp>(
    operation: Op,
    ...args: undefined extends SandboxCapabilityInput<Op>
        ? [input?: SandboxCapabilityInput<Op>, options?: SandboxCapabilityRequestOptions]
        : [input: SandboxCapabilityInput<Op>, options?: SandboxCapabilityRequestOptions]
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
    | { descriptor: ExtensionSandboxReadyDescriptor; type: "ready" }
    | { error: ExtensionSandboxError; type: "initError" }
    | { error: ExtensionSandboxError; type: "runtimeFault" }
    | { error: ExtensionSandboxError; id: string; type: "invokeError" }
    | { id: string; type: "invokeResult"; value?: unknown }
    | {
          id: string;
          input?: unknown;
          invocationToken?: string;
          operation: SandboxCapabilityOp;
          type: "capabilityRequest";
      }
    | { error: ExtensionSandboxError; id: string; type: "capabilityCancel" }
    | {
          id: string;
          input?: ExtensionJsonValue;
          invocationId: string;
          operation: ExtensionSandboxInterfaceOperation;
          type: "interfaceRequest";
      }
    | { id: string; type: "healthPong" }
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
    | { error: ExtensionSandboxError; id: string; type: "invokeCancel" }
    | { error: ExtensionSandboxError; id: string; type: "capabilityError" }
    | { id: string; type: "capabilityProgress"; value: ExtensionJsonValue }
    | { id: string; type: "capabilityResult"; value?: unknown }
    | { error: ExtensionSandboxError; id: string; type: "interfaceError" }
    | { id: string; type: "interfaceResult"; value?: ExtensionJsonValue }
    | { id: string; type: "healthPing" }
    | { change: ExtensionConfigChange; type: "configChange" }
    | { change: ExtensionConfigChange; type: "configCoreChange" }
    | { sessionId: string; type: "workerSessionClosed" }
    | { message: ExtensionJsonValue; processId: string; type: "processMessage" }
    | { chunk: string; processId: string; type: "processStdout" }
    | { chunk: string; processId: string; type: "processStderr" }
    | { exit: ExtensionProcessExit; processId: string; type: "processClosed" };

export function serializeSandboxError(error: unknown): ExtensionSandboxError {
    const sourceBody =
        error instanceof ExtensionError
            ? {
                  code: error.code,
                  ...(error.details === undefined ? {} : { details: error.details }),
                  message: error.message,
                  retryable: error.retryable,
              }
            : (toRemoteErrorBody(error) ?? {
                  code: "error.unknown",
                  message: error instanceof Error ? error.message : String(error),
                  retryable: false,
              });
    const body: RemoteErrorBody = {
        code: sourceBody.code,
        ...(sourceBody.details === undefined ? {} : { details: sourceBody.details }),
        message: sourceBody.message,
        retryable: sourceBody.retryable,
    };
    const name = error instanceof Error ? error.name : "Error";
    const errors =
        error instanceof AggregateError
            ? error.errors.map((candidate) => serializeSandboxError(candidate))
            : undefined;
    return { body, ...(errors === undefined ? {} : { errors }), name };
}

export function deserializeSandboxError(serialized: ExtensionSandboxError): Error {
    let error: Error;
    if (serialized.name === "AggregateError") {
        error = new AggregateError(
            (serialized.errors ?? []).map((candidate) => deserializeSandboxError(candidate)),
            serialized.body.message,
        );
    } else if (serialized.body.code !== "error.unknown") {
        error = createRemoteError({
            code: serialized.body.code,
            ...(serialized.body.details === undefined ? {} : { details: serialized.body.details }),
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
