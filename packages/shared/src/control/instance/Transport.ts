import { bindObjectPath } from "../../client/Object.js";
import { EventStreamReader, readStreamGapPayload, type EventStreamPort } from "../../client/Stream.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type { MessageStream } from "../../transport/packet/Stream.js";
import type { JsonValue } from "../../types/Json.js";
import type { ConfigUpdateInstanceRequest, ConfigView } from "../config/Model.js";
import type {
    WorkspaceEnvLookupInput,
    WorkspaceEnvRecord,
    WorkspaceEnvSetInput,
    WorkspaceEnvUnsetInput,
    WorkspaceEnvValidationResult,
} from "./Env.js";
import type {
    InstanceChangeEvent,
    InstanceCreateDraft,
    InstanceCreateResult,
    InstanceCreateSchema,
    InstanceCreateSummary,
    InstanceListEnvelope,
} from "./Model.js";

export interface InstanceTransport {
    createInstance(draft: InstanceCreateDraft, signal?: AbortSignal): Promise<InstanceCreateResult>;
    createInstanceSchema(): Promise<InstanceCreateSchema>;
    deleteInstance(instanceName: string, signal?: AbortSignal): Promise<Record<string, JsonValue>>;
    deleteWorkspaceEnv(input: WorkspaceEnvLookupInput): Promise<{ deleted: boolean; key: string }>;
    disableInstance(instanceName: string, signal?: AbortSignal): Promise<Record<string, JsonValue>>;
    enableInstance(instanceName: string, signal?: AbortSignal): Promise<Record<string, JsonValue>>;
    getWorkspaceEnv(input: WorkspaceEnvLookupInput): Promise<WorkspaceEnvRecord | null>;
    listInstances(): Promise<InstanceListEnvelope["instances"]>;
    listCleanupDebts(): Promise<Array<Record<string, string>>>;
    listWorkspaceEnvs(): Promise<WorkspaceEnvRecord[]>;
    retryCleanupDebt(instanceName: string): Promise<Array<Record<string, string>>>;
    setWorkspaceEnv(input: WorkspaceEnvSetInput): Promise<WorkspaceEnvRecord>;
    snapshotInstances(signal?: AbortSignal): Promise<InstanceListEnvelope>;
    subscribeInstances(fromRevision: number): Promise<EventStreamPort<InstanceChangeEvent>>;
    unsetWorkspaceEnv(input: WorkspaceEnvUnsetInput): Promise<{ deleted: boolean; record: WorkspaceEnvRecord | null }>;
    updateInstance(request: ConfigUpdateInstanceRequest): Promise<ConfigView>;
    validateInstanceCreate(draft: InstanceCreateDraft): Promise<InstanceCreateSummary>;
    validateWorkspaceEnv(input: WorkspaceEnvLookupInput): Promise<WorkspaceEnvValidationResult>;
}

export function createInstanceTransport(endpoint: Endpoint): InstanceTransport {
    const obj = bindObjectPath(endpoint, "/control/instances");
    return {
        createInstance: (draft, signal) => obj.invoke("createInstance", draft, { signal }),
        createInstanceSchema: () => obj.invoke("createInstanceSchema"),
        deleteInstance: (instanceName, signal) => obj.invoke("deleteInstance", { instanceName }, { signal }),
        deleteWorkspaceEnv: (input) => obj.invoke("deleteWorkspaceEnv", input),
        disableInstance: (instanceName, signal) => obj.invoke("disableInstance", { instanceName }, { signal }),
        enableInstance: (instanceName, signal) => obj.invoke("enableInstance", { instanceName }, { signal }),
        getWorkspaceEnv: (input) => obj.invoke("getWorkspaceEnv", input),
        listCleanupDebts: () => obj.invoke("listCleanupDebts"),
        listInstances: () => obj.invoke("listInstances"),
        listWorkspaceEnvs: () => obj.invoke("listWorkspaceEnvs"),
        retryCleanupDebt: (instanceName) => obj.invoke("retryCleanupDebt", { instanceName }),
        setWorkspaceEnv: (input) => obj.invoke("setWorkspaceEnv", input),
        snapshotInstances: (signal) => obj.invoke("snapshotInstances", undefined, { signal }),
        subscribeInstances: async (fromRevision) => new InstanceChangeStream(await obj.subscribe({ fromRevision })),
        unsetWorkspaceEnv: (input) => obj.invoke("unsetWorkspaceEnv", input),
        updateInstance: (request) => obj.invoke("updateInstance", request),
        validateInstanceCreate: (draft) => obj.invoke("validateInstanceCreate", draft),
        validateWorkspaceEnv: (input) => obj.invoke("validateWorkspaceEnv", input),
    };
}

class InstanceChangeStream extends EventStreamReader<InstanceChangeEvent> {
    constructor(stream: MessageStream) {
        super(stream, {
            decodeEvent: (value) => {
                if (
                    typeof value !== "object" ||
                    value === null ||
                    Array.isArray(value) ||
                    (value.kind !== "config" && value.kind !== "registry") ||
                    typeof value.revision !== "number"
                ) {
                    throw new Error("Invalid instance change event.");
                }
                return { kind: value.kind, revision: value.revision };
            },
            readGap: readStreamGapPayload,
        });
    }
}
