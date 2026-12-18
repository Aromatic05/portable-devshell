import { Errors } from "../../util/Errors.js";
import { InstanceEventProjection } from "../../client/Snapshot.js";
import type { InstanceEventSubscriptionStatus } from "../../client/Stream.js";
import type {
    ApprovalDecisionOptions,
    ApprovalDecisionValue,
    ApprovalEvent,
    ApprovalRequest,
} from "./Model.js";
import type { ApprovalTransport } from "./Transport.js";

export interface ApprovalViewModelState {
    approvals: ApprovalRequest[];
    failure?: Error;
    lastSeq: number;
    status: InstanceEventSubscriptionStatus;
}

const KEY = "";
const emptyState = (): ApprovalViewModelState => ({ approvals: [], lastSeq: 0, status: "stopped" });

export class ApprovalViewModel {
    readonly #deciding = new Set<string>();
    readonly #proj: InstanceEventProjection<
        { instances: Record<string, ApprovalViewModelState> },
        ApprovalViewModelState,
        ApprovalEvent
    >;
    readonly #transport: ApprovalTransport;
    #appliedRead = 0;
    #generation = 0;
    #mutation = 0;
    #readOrder = 0;
    #snapshotSeq?: number;
    #streamGeneration?: number;

    constructor(transport: ApprovalTransport) {
        this.#transport = transport;
        this.#proj = new InstanceEventProjection(
            () => ({ instances: { [KEY]: emptyState() } }),
            emptyState,
            {
                abortPrevious: false,
                open: (_instance, cursor) => transport.subscribe(cursor),
                read: (_instance, signal) => this.#readSnapshot(this.#generation, signal),
            },
        );
    }

    get state(): Readonly<ApprovalViewModelState> {
        return this.#proj.state.instances[KEY]!;
    }
    subscribe(listener: () => void): () => void {
        return this.#proj.subscribe(listener);
    }

    async load(signal?: AbortSignal): Promise<void> {
        this.#generation += 1;
        this.#snapshotSeq = undefined;
        this.#deciding.clear();
        await this.#proj.load(KEY, signal);
    }

    async refresh(): Promise<void> {
        await this.#proj.refresh(KEY);
    }

    async decide(
        approvalId: string,
        decision: ApprovalDecisionValue,
        options?: ApprovalDecisionOptions,
        signal?: AbortSignal,
    ): Promise<ApprovalRequest> {
        const generation = this.#generation;
        this.#mutation += 1;
        this.#deciding.add(approvalId);
        this.#patch((s) => ({ approvals: s.approvals.filter((a) => a.approvalId !== approvalId) }));
        try {
            return await this.#transport.decide(approvalId, decision, options, signal);
        } catch (error) {
            if (generation === this.#generation) this.#patch({ failure: Errors.toError(error) });
            throw error;
        } finally {
            if (generation === this.#generation) {
                this.#deciding.delete(approvalId);
                this.#mutation += 1;
                void this.refresh().catch(() => undefined);
            }
        }
    }

    get(approvalId: string): Promise<ApprovalRequest> {
        return this.#transport.get(approvalId);
    }

    close(): void {
        this.#generation += 1;
        this.#streamGeneration = undefined;
        this.#deciding.clear();
        this.#snapshotSeq = undefined;
        this.#proj.reset(true);
    }

    #patch(
        update:
            | Partial<ApprovalViewModelState>
            | ((current: ApprovalViewModelState) => Partial<ApprovalViewModelState>),
    ): void {
        this.#proj.updateInstance(KEY, (cur) => ({
            ...cur,
            ...(typeof update === "function" ? update(cur) : update),
        }));
        this.#proj.emit();
    }

    async #readSnapshot(generation: number, signal?: AbortSignal): Promise<number | undefined> {
        if (generation !== this.#generation) return undefined;
        const mutation = this.#mutation;
        const order = ++this.#readOrder;
        let approvals: ApprovalRequest[], lastSeq: number;
        try {
            ({ approvals, lastSeq } = await this.#transport.snapshot(
                { pendingOnly: true },
                signal,
            ));
        } catch (error) {
            if (signal?.aborted) return undefined;
            throw error;
        }
        if (signal?.aborted || generation !== this.#generation || mutation !== this.#mutation)
            return undefined;
        if (
            this.#snapshotSeq === undefined ||
            lastSeq > this.#snapshotSeq ||
            (lastSeq === this.#snapshotSeq && order >= this.#appliedRead)
        ) {
            this.#snapshotSeq = lastSeq;
            this.#appliedRead = order;
            this.#patch({
                approvals: approvals.filter(
                    (a) => a.status === "pending" && !this.#deciding.has(a.approvalId),
                ),
                failure: undefined,
                lastSeq,
            });
        }
        const seq = this.state.lastSeq;
        if (this.#proj.isWanted(KEY) && this.#streamGeneration !== generation) {
            this.#streamGeneration = generation;
            this.#proj.resubscribe(KEY, seq + 1);
        }
        return generation === this.#generation && mutation === this.#mutation ? seq : undefined;
    }
}
