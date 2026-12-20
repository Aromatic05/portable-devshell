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
    ExtensionArtifactShareInput,
    ExtensionArtifactTransferInput,
} from "@portable-devshell/extension/artifact";
import type {
    ExtensionAssetCapability,
    ExtensionAssetProjectionInput,
} from "@portable-devshell/extension/asset";
import type {
    ExtensionContextObserveCapability,
    ExtensionContextQuery,
} from "@portable-devshell/extension/context";
import type { ExtensionSqlCommand, ExtensionSqlRow } from "@portable-devshell/extension/database";
import type {
    ExtensionInstanceLogQuery,
    ExtensionInstanceManageCapability,
    ExtensionInstanceObserveCapability,
    ExtensionWorkspaceEnvRecord,
} from "@portable-devshell/extension/instance";
import type { ExtensionObjectCallContext } from "@portable-devshell/extension/object";
import type {
    ExtensionProcessExit,
    ExtensionProcessStartInput,
} from "@portable-devshell/extension/process";
import type { ExtensionSecretCapability } from "@portable-devshell/extension/secret";
import type {
    ToolCallHistoryCapability,
    ToolCallHistoryQuery,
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
import { Input } from "@portable-devshell/shared/util";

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

interface ExtensionSandboxError {
    body: RemoteErrorBody;
    errors?: readonly ExtensionSandboxError[];
    name: string;
}

export interface SandboxObjectInvokeInput {
    context?: Omit<ExtensionObjectCallContext, "localOwner" | "signal">;
    input?: ExtensionJsonValue;
    method: string;
    path: string;
}
export type SandboxArtifactTransferInput = ExtensionArtifactTransferInput;
export type SandboxConfigUpdateInput = Readonly<Record<string, ExtensionJsonValue>>;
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

type Op<Input, Output> = { input: Input; output: Output };
type CapOut<T, K extends keyof T> = T[K] extends (...a: never[]) => infer R ? Awaited<R> : never;
type CapOps<P extends string, T, In extends Partial<Record<keyof T, unknown>>> = {
    [K in keyof In & keyof T & string as `${P}.${K}`]: Op<In[K], CapOut<T, K>>;
};
type ConfigOps<P extends string> = {
    [K in `${P}.get`]: Op<{ path: string }, ExtensionJsonValue | undefined>;
} & { [K in `${P}.update`]: Op<SandboxConfigUpdateInput, void> };
type WorkerOps<P extends string> = {
    [K in `${P}.callTool`]: Op<SandboxWorkerCallInput, ExtensionJsonValue>;
} & {
    [K in `${P}.closeSession`]: Op<{ sessionId: string }, void>;
} & {
    [K in `${P}.openSession`]: Op<SandboxWorkerOpenInput, ExtensionSandboxWorkerSessionDescriptor>;
};

type SandboxCapabilityMap = CapOps<
    "artifacts",
    ExtensionArtifactCapability,
    {
        cancelTransfer: { transferId: string };
        commitDirectory: ExtensionArtifactDirectoryCommitInput;
        createShare: ExtensionArtifactShareInput;
        getTransfer: { transferId: string };
        inspectDirectory: { artifactId: string; instance: string };
        listDirectories: { instance: string };
        listShares: undefined;
        listTransfers: undefined;
        retainText: { instance: string; text: string };
        revokeShare: { shareId: string };
        startTransfer: SandboxArtifactTransferInput;
        waitForTransfer: { transferId: string };
    }
> &
    CapOps<
        "assets",
        ExtensionAssetCapability,
        {
            installBundle: { sourcePath: string };
            installDirectory: { sourcePath: string };
            listBundles: undefined;
            projectBundle: Omit<ExtensionAssetProjectionInput, "signal">;
            removeBundle: { generation: string };
            resolveBundle: { generation: string };
        }
    > &
    ConfigOps<"config"> &
    ConfigOps<"configCore"> &
    CapOps<
        "contextObserve",
        ExtensionContextObserveCapability,
        { list: ExtensionContextQuery | undefined }
    > &
    CapOps<
        "instanceManage",
        ExtensionInstanceManageCapability,
        {
            create: { draft: ExtensionJsonValue };
            createSchema: undefined;
            delete: { name: string };
            disable: { name: string };
            enable: { name: string };
            start: { name: string };
            stop: { name: string };
            validateCreate: { draft: ExtensionJsonValue };
        }
    > &
    CapOps<
        "instanceObserve",
        ExtensionInstanceObserveCapability,
        {
            list: undefined;
            readLogs: { name: string; query?: ExtensionInstanceLogQuery };
            refresh: { name: string };
            snapshot: { name: string };
            watchEvents: {
                eventTypes?: readonly string[];
                fromSeq: number;
                name: string;
                seed?: boolean;
            };
        }
    > &
    CapOps<
        "secrets",
        ExtensionSecretCapability,
        { get: { key: string }; has: { key: string }; list: undefined }
    > &
    CapOps<
        "toolCallHistory",
        ToolCallHistoryCapability,
        { listInstances: undefined; read: { instance: string; query?: ToolCallHistoryQuery } }
    > &
    WorkerOps<"workerDelegate"> &
    WorkerOps<"workerExecute"> & {
        "database.begin": Op<{ id: string }, string>;
        "database.close": Op<{ id: string }, void>;
        "database.end": Op<{ commit: boolean; id: string; transaction: string }, void>;
        "database.execute": Op<
            ExtensionSqlCommand & { id: string; transaction?: string },
            ExtensionSqlRow | ExtensionSqlRow[] | { changes: number } | null
        >;
        "database.open": Op<{ name: string }, string>;
        "instanceEventPublish.appendEvent": Op<
            { data?: ExtensionJsonValue; name: string; type: string },
            void
        >;
        "instanceObserve.listEnvs": Op<undefined, readonly ExtensionWorkspaceEnvRecord[]>;
        "instanceObserve.resolveEnv": Op<
            { instance: string; workspace: string },
            ExtensionWorkspaceEnvRecord | null
        >;
        "objects.has": Op<{ method?: string; path: string }, boolean>;
        "objects.invoke": Op<SandboxObjectInvokeInput, ExtensionJsonValue | undefined>;
        "processes.send": Op<SandboxProcessSendInput, void>;
        "processes.start": Op<SandboxProcessStartInput, ExtensionSandboxProcessDescriptor>;
        "processes.terminate": Op<SandboxProcessTerminateInput, void>;
        "workerProcesses.close": Op<{ processId: string }, void>;
        "workerProcesses.finish": Op<{ processId: string }, void>;
        "workerProcesses.read": Op<{ processId: string }, string | undefined>;
        "workerProcesses.start": Op<ExtensionWorkerProcessStartInput, string>;
        "workerProcesses.write": Op<{ data: string; processId: string }, void>;
    };

export type SandboxCapabilityOp = keyof SandboxCapabilityMap;
export type SandboxCapabilityInput<Op extends SandboxCapabilityOp = SandboxCapabilityOp> =
    SandboxCapabilityMap[Op]["input"];
export type SandboxCapabilityOutput<Op extends SandboxCapabilityOp = SandboxCapabilityOp> =
    SandboxCapabilityMap[Op]["output"];

export interface SandboxCapabilityRequestOptions {
    onProgress?: (progress: ExtensionJsonValue) => void;
    signal?: AbortSignal;
    /** Omit the ambient AsyncLocalStorage invocation token for handle-scoped I/O ops. */
    unscoped?: boolean;
}

export type SandboxCapabilityRequester = <Op extends SandboxCapabilityOp>(
    operation: Op,
    ...args: undefined extends SandboxCapabilityInput<Op>
        ? [input?: SandboxCapabilityInput<Op>, options?: SandboxCapabilityRequestOptions]
        : [input: SandboxCapabilityInput<Op>, options?: SandboxCapabilityRequestOptions]
) => Promise<SandboxCapabilityOutput<Op>>;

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
            ? Input.compact({
                  code: error.code,
                  details: error.details,
                  message: error.message,
                  retryable: error.retryable,
              })
            : (toRemoteErrorBody(error) ?? {
                  code: "error.unknown",
                  message: error instanceof Error ? error.message : String(error),
                  retryable: false,
              });
    const body: RemoteErrorBody = Input.compact({
        code: sourceBody.code,
        details: sourceBody.details,
        message: sourceBody.message,
        retryable: sourceBody.retryable,
    });
    return Input.compact({
        body,
        errors:
            error instanceof AggregateError
                ? error.errors.map((candidate) => serializeSandboxError(candidate))
                : undefined,
        name: error instanceof Error ? error.name : "Error",
    });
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
