import { SnapshotProjection } from "../../client/Snapshot.js";
import type { SubscriptionStatus } from "../../client/Stream.js";
import type { InstanceListEntry } from "../../execution/process/Model.js";
import type { JsonValue } from "../../types/Json.js";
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
import type { InstanceTransport } from "./Transport.js";

export interface InstanceConfigViewModelState {
    connection: SubscriptionStatus;
    failure?: Error;
    instances: InstanceListEntry[];
    loading: boolean;
    refreshing: boolean;
    revision: number;
    supported: boolean;
}

export class InstanceConfigViewModel {
    readonly #projection: SnapshotProjection<
        InstanceConfigViewModelState,
        InstanceListEnvelope,
        InstanceChangeEvent
    >;
    readonly #transport: InstanceTransport;

    constructor(transport: InstanceTransport) {
        this.#transport = transport;
        this.#projection = new SnapshotProjection<
            InstanceConfigViewModelState,
            InstanceListEnvelope,
            InstanceChangeEvent
        >(
            () => ({
                connection: "stopped",
                instances: [],
                loading: false,
                refreshing: false,
                revision: 0,
                supported: true,
            }),
            (signal) => transport.snapshotInstances(signal),
            (cursor) => transport.subscribeInstances(cursor),
            (snapshot) => ({
                instances: [...snapshot.instances].sort((a, b) => a.name.localeCompare(b.name)),
            }),
        );
    }

    get state(): Readonly<InstanceConfigViewModelState> {
        return this.#projection.state;
    }
    getSnapshot(): Readonly<InstanceConfigViewModelState> {
        return this.#projection.state;
    }
    subscribe(listener: () => void): () => void {
        return this.#projection.subscribe(listener);
    }
    list(): Promise<InstanceListEnvelope | undefined> {
        return this.#projection.read();
    }
    refresh(signal?: AbortSignal): Promise<InstanceListEnvelope | undefined> {
        return this.#projection.read(signal);
    }
    listCleanupDebts(): Promise<Array<Record<string, string>>> {
        return this.#transport.listCleanupDebts();
    }
    retryCleanupDebt(instanceName: string): Promise<Array<Record<string, string>>> {
        return this.#transport.retryCleanupDebt(instanceName);
    }
    listWorkspaceEnvs(): Promise<WorkspaceEnvRecord[]> {
        return this.#transport.listWorkspaceEnvs();
    }
    getWorkspaceEnv(input: WorkspaceEnvLookupInput): Promise<WorkspaceEnvRecord | null> {
        return this.#transport.getWorkspaceEnv(input);
    }
    setWorkspaceEnv(input: WorkspaceEnvSetInput): Promise<WorkspaceEnvRecord> {
        return this.#transport.setWorkspaceEnv(input);
    }
    unsetWorkspaceEnv(
        input: WorkspaceEnvUnsetInput,
    ): Promise<{ deleted: boolean; record: WorkspaceEnvRecord | null }> {
        return this.#transport.unsetWorkspaceEnv(input);
    }
    deleteWorkspaceEnv(input: WorkspaceEnvLookupInput): Promise<{ deleted: boolean; key: string }> {
        return this.#transport.deleteWorkspaceEnv(input);
    }
    validateWorkspaceEnv(input: WorkspaceEnvLookupInput): Promise<WorkspaceEnvValidationResult> {
        return this.#transport.validateWorkspaceEnv(input);
    }
    enable(
        instanceName: string,
        signal?: AbortSignal,
    ): Promise<Record<string, JsonValue> | undefined> {
        return this.#projection.mutate(
            () => this.#transport.enableInstance(instanceName, signal),
            () => undefined,
            signal,
        );
    }
    disable(
        instanceName: string,
        signal?: AbortSignal,
    ): Promise<Record<string, JsonValue> | undefined> {
        return this.#projection.mutate(
            () => this.#transport.disableInstance(instanceName, signal),
            () => undefined,
            signal,
        );
    }
    delete(
        instanceName: string,
        signal?: AbortSignal,
    ): Promise<Record<string, JsonValue> | undefined> {
        return this.#projection.mutate(
            () => this.#transport.deleteInstance(instanceName, signal),
            () => undefined,
            signal,
        );
    }
    create(draft: InstanceCreateDraft, signal?: AbortSignal): Promise<InstanceCreateResult> {
        return this.#transport.createInstance(draft, signal);
    }
    createSchema(): Promise<InstanceCreateSchema> {
        return this.#transport.createInstanceSchema();
    }
    validateCreate(draft: InstanceCreateDraft): Promise<InstanceCreateSummary> {
        return this.#transport.validateInstanceCreate(draft);
    }
    close(): void {
        this.#projection.close();
    }
}
