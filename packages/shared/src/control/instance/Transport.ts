import { createObjectTransport, openObjectEventStream } from "../../client/Object.js";
import type { EventStreamPort } from "../../client/Stream.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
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
    unsetWorkspaceEnv(
        input: WorkspaceEnvUnsetInput,
    ): Promise<{ deleted: boolean; record: WorkspaceEnvRecord | null }>;
    updateInstance(request: ConfigUpdateInstanceRequest): Promise<ConfigView>;
    validateInstanceCreate(draft: InstanceCreateDraft): Promise<InstanceCreateSummary>;
    validateWorkspaceEnv(input: WorkspaceEnvLookupInput): Promise<WorkspaceEnvValidationResult>;
}

export const createInstanceTransport = (endpoint: Endpoint): InstanceTransport =>
    createObjectTransport<InstanceTransport>(
        endpoint,
        "/instances",
        {
            createInstance: "passthrough",
            createInstanceSchema: "none",
            deleteInstance: "instanceName",
            deleteWorkspaceEnv: "passthrough",
            disableInstance: "instanceName",
            enableInstance: "instanceName",
            getWorkspaceEnv: "passthrough",
            listCleanupDebts: "none",
            listInstances: "none",
            listWorkspaceEnvs: "none",
            retryCleanupDebt: "instanceName",
            setWorkspaceEnv: "passthrough",
            snapshotInstances: "none",
            unsetWorkspaceEnv: "passthrough",
            updateInstance: "passthrough",
            validateInstanceCreate: "passthrough",
            validateWorkspaceEnv: "passthrough",
        },
        (obj) => ({
            subscribeInstances: (fromRevision) =>
                openObjectEventStream(obj, { fromRevision }, (value) => {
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
                }),
        }),
    );
