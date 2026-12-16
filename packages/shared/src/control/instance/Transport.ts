import { createObjectClient } from "../../client/Object.js";
import { EventStreamReader } from "../../client/Stream.js";
import type { Endpoint } from "../../transport/endpoint/Endpoint.js";
import type { MessageStream } from "../../transport/packet/Stream.js";
import type { JsonValue } from "../../types/Json.js";
import type {
    ConfigUpdateInstanceRequest,
    ConfigView,
} from "../config/Model.js";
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
import {
    type InstanceChangeStreamPort,
    readInstanceChangeEvent,
    readInstanceChangeStreamGapPayload,
} from "./Revision.js";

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
    subscribeInstances(fromRevision: number): Promise<InstanceChangeStreamPort>;
    unsetWorkspaceEnv(input: WorkspaceEnvUnsetInput): Promise<{ deleted: boolean; record: WorkspaceEnvRecord | null }>;
    updateInstance(request: ConfigUpdateInstanceRequest): Promise<ConfigView>;
    validateInstanceCreate(
        draft: InstanceCreateDraft,
    ): Promise<InstanceCreateSummary>;
    validateWorkspaceEnv(input: WorkspaceEnvLookupInput): Promise<WorkspaceEnvValidationResult>;
}

export function createInstanceTransport(endpoint: Endpoint): InstanceTransport {
    const objects = createObjectClient(endpoint);
    return {
        createInstance: (draft, signal) =>
            objects.invoke<InstanceCreateResult>(
                "/control/instances",
                "createInstance",
                draft,
                { signal },
            ),
        createInstanceSchema: () =>
            objects.invoke<InstanceCreateSchema>(
                "/control/instances",
                "createInstanceSchema",
            ),
        deleteInstance: (instanceName, signal) =>
            objects.invoke<Record<string, JsonValue>>(
                "/control/instances",
                "deleteInstance",
                { instanceName },
                { signal },
            ),
        deleteWorkspaceEnv: (input) =>
            objects.invoke<{ deleted: boolean; key: string }>(
                "/control/instances",
                "deleteWorkspaceEnv",
                input,
            ),
        disableInstance: (instanceName, signal) =>
            objects.invoke<Record<string, JsonValue>>(
                "/control/instances",
                "disableInstance",
                { instanceName },
                { signal },
            ),
        enableInstance: (instanceName, signal) =>
            objects.invoke<Record<string, JsonValue>>(
                "/control/instances",
                "enableInstance",
                { instanceName },
                { signal },
            ),
        getWorkspaceEnv: (input) =>
            objects.invoke<WorkspaceEnvRecord | null>(
                "/control/instances",
                "getWorkspaceEnv",
                input,
            ),
        listCleanupDebts: () =>
            objects.invoke<Array<Record<string, string>>>(
                "/control/instances",
                "listCleanupDebts",
            ),
        listWorkspaceEnvs: () =>
            objects.invoke<WorkspaceEnvRecord[]>(
                "/control/instances",
                "listWorkspaceEnvs",
            ),
        retryCleanupDebt: (instanceName) =>
            objects.invoke<Array<Record<string, string>>>(
                "/control/instances",
                "retryCleanupDebt",
                { instanceName },
            ),
        setWorkspaceEnv: (input) =>
            objects.invoke<WorkspaceEnvRecord>(
                "/control/instances",
                "setWorkspaceEnv",
                input,
            ),
        listInstances: () =>
            objects.invoke<InstanceListEnvelope["instances"]>(
                "/control/instances",
                "listInstances",
            ),
        snapshotInstances: (signal) =>
            objects.invoke<InstanceListEnvelope>(
                "/control/instances",
                "snapshotInstances",
                undefined,
                { signal },
            ),
        subscribeInstances: async (fromRevision) =>
            new InstanceChangeStream(
                await objects.subscribe("/control/instances", { fromRevision }),
            ),
        unsetWorkspaceEnv: (input) =>
            objects.invoke<{ deleted: boolean; record: WorkspaceEnvRecord | null }>(
                "/control/instances",
                "unsetWorkspaceEnv",
                input,
            ),
        updateInstance: (request) =>
            objects.invoke<ConfigView>(
                "/control/instances",
                "updateInstance",
                request,
            ),
        validateInstanceCreate: (draft) =>
            objects.invoke<InstanceCreateSummary>(
                "/control/instances",
                "validateInstanceCreate",
                draft,
            ),
        validateWorkspaceEnv: (input) =>
            objects.invoke<WorkspaceEnvValidationResult>(
                "/control/instances",
                "validateWorkspaceEnv",
                input,
            ),
    };
}

class InstanceChangeStream extends EventStreamReader<InstanceChangeEvent> {
    constructor(stream: MessageStream) {
        super(stream, {
            decodeEvent: readInstanceChangeEvent,
            readGap: readInstanceChangeStreamGapPayload,
        });
    }
}
