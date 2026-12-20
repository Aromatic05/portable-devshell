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
    create(draft: InstanceCreateDraft, signal?: AbortSignal): Promise<InstanceCreateResult>;
    createSchema(): Promise<InstanceCreateSchema>;
    delete(instanceName: string, signal?: AbortSignal): Promise<Record<string, JsonValue>>;
    deleteWorkspaceEnv(input: WorkspaceEnvLookupInput): Promise<{ deleted: boolean; key: string }>;
    disable(instanceName: string, signal?: AbortSignal): Promise<Record<string, JsonValue>>;
    enable(instanceName: string, signal?: AbortSignal): Promise<Record<string, JsonValue>>;
    getWorkspaceEnv(input: WorkspaceEnvLookupInput): Promise<WorkspaceEnvRecord | null>;
    list(): Promise<InstanceListEnvelope["instances"]>;
    listCleanupDebts(): Promise<Array<Record<string, string>>>;
    listWorkspaceEnvs(): Promise<WorkspaceEnvRecord[]>;
    retryCleanupDebt(instanceName: string): Promise<Array<Record<string, string>>>;
    setWorkspaceEnv(input: WorkspaceEnvSetInput): Promise<WorkspaceEnvRecord>;
    snapshot(signal?: AbortSignal): Promise<InstanceListEnvelope>;
    subscribe(fromRevision: number): Promise<EventStreamPort<InstanceChangeEvent>>;
    unsetWorkspaceEnv(
        input: WorkspaceEnvUnsetInput,
    ): Promise<{ deleted: boolean; record: WorkspaceEnvRecord | null }>;
    update(request: ConfigUpdateInstanceRequest): Promise<ConfigView>;
    validateCreate(draft: InstanceCreateDraft): Promise<InstanceCreateSummary>;
    validateWorkspaceEnv(input: WorkspaceEnvLookupInput): Promise<WorkspaceEnvValidationResult>;
}

export const createInstanceTransport = (endpoint: Endpoint): InstanceTransport =>
    createObjectTransport<InstanceTransport>(
        endpoint,
        "/instances",
        {
            create: "passthrough",
            createSchema: "none",
            delete: "instanceName",
            deleteWorkspaceEnv: "passthrough",
            disable: "instanceName",
            enable: "instanceName",
            getWorkspaceEnv: "passthrough",
            listCleanupDebts: "none",
            list: "none",
            listWorkspaceEnvs: "none",
            retryCleanupDebt: "instanceName",
            setWorkspaceEnv: "passthrough",
            snapshot: "none",
            unsetWorkspaceEnv: "passthrough",
            update: "passthrough",
            validateCreate: "passthrough",
            validateWorkspaceEnv: "passthrough",
        },
        (obj) => ({
            subscribe: (fromRevision) =>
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
