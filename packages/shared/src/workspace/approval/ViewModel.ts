import { Errors } from "../../util/Errors.js";
import { ObservableState} from "../../client/Snapshot.js";
import { InstanceEventSubscription, type InstanceEventSubscriptionStatus } from "../../client/Stream.js";
import type { ApprovalDecisionOptions, ApprovalDecisionValue, ApprovalEvent, ApprovalListResult, ApprovalRequest } from "./Model.js";
import type { ApprovalTransport } from "./Transport.js";

export interface ApprovalViewModelState {
    approvals: ApprovalRequest[];
    failure?: Error;
    lastSeq: number;
    status: InstanceEventSubscriptionStatus;
}

export class ApprovalViewModel {
    readonly #deciding = new Set<string>();
    readonly #store = new ObservableState<ApprovalViewModelState>(() => ({ approvals: [], lastSeq: 0, status: "stopped" }));
    readonly #transport: ApprovalTransport;
    #generation = 0;
    #mutation = 0;
    #readOrder = 0;
    #appliedRead = 0;
    #snapshotSeq?: number;
    #subscribeRequested = false;
    #refreshTimer?: ReturnType<typeof setTimeout>;
    #subscription?: InstanceEventSubscription<ApprovalEvent>;
    #subscriptionGeneration?: number;

    constructor(transport: ApprovalTransport) { this.#transport = transport; }

    get state(): Readonly<ApprovalViewModelState> { return this.#store.state; }
    subscribe(listener: () => void): () => void { return this.#store.subscribe(listener); }

    async load(signal?: AbortSignal): Promise<void> {
        const generation = ++this.#generation;
        this.#snapshotSeq = undefined;
        this.#deciding.clear();
        this.#subscribeRequested = true;
        await this.#readSnapshot(generation, signal);
    }

    async refresh(): Promise<void> { await this.#readSnapshot(this.#generation); }

    async decide(
        approvalId: string,
        decision: ApprovalDecisionValue,
        options?: ApprovalDecisionOptions,
        signal?: AbortSignal,
    ): Promise<ApprovalRequest> {
        const generation = this.#generation;
        this.#mutation += 1;
        this.#deciding.add(approvalId);
        this.#store.patch((s) => ({ approvals: s.approvals.filter((a) => a.approvalId !== approvalId) }));
        try {
            return await this.#transport.decide(approvalId, decision, options, signal);
        } catch (error) {
            if (generation === this.#generation) this.#store.patch({ failure: Errors.toError(error) });
            throw error;
        } finally {
            if (generation === this.#generation) {
                this.#deciding.delete(approvalId);
                this.#mutation += 1;
                void this.refresh().catch(() => undefined);
            }
        }
    }

    get(approvalId: string): Promise<ApprovalRequest> { return this.#transport.get(approvalId); }

    close(): void {
        this.#generation += 1;
        this.#subscribeRequested = false;
        this.#stopSubscription();
        this.#deciding.clear();
        this.#snapshotSeq = undefined;
        this.#store.reset();
    }

    #stopSubscription(): void {
        if (this.#refreshTimer !== undefined) { clearTimeout(this.#refreshTimer); this.#refreshTimer = undefined; }
        const subscription = this.#subscription;
        this.#subscription = undefined;
        this.#subscriptionGeneration = undefined;
        subscription?.stop();
    }

    #ensureSubscription(fromSeq: number, generation: number): void {
        if (generation !== this.#generation || !this.#subscribeRequested || this.#subscriptionGeneration === generation) return;
        this.#stopSubscription();
        const subscription: InstanceEventSubscription<ApprovalEvent> = new InstanceEventSubscription<ApprovalEvent>(fromSeq, {
            onEvent: () => {
                if (this.#subscription === subscription && this.#refreshTimer === undefined) {
                    this.#refreshTimer = setTimeout(() => { this.#refreshTimer = undefined; void this.refresh().catch(() => undefined); }, 100);
                }
            },
            onGap: () => (this.#subscription === subscription ? this.#recover(this.#generation) : undefined),
            onStatusChange: (status) => { if (this.#subscription === subscription) this.#store.patch({ status }); },
            open: (cursor) => this.#transport.subscribe(cursor),
        });
        this.#subscription = subscription;
        this.#subscriptionGeneration = generation;
        subscription.start();
    }

    async #recover(generation: number): Promise<number | undefined> {
        try {
            const current = await this.#readSnapshot(generation);
            return current && generation === this.#generation ? this.#store.state.lastSeq + 1 : undefined;
        } catch {
            return undefined;
        }
    }

    async #readSnapshot(generation: number, signal?: AbortSignal): Promise<boolean> {
        if (generation !== this.#generation) return false;
        const mutation = this.#mutation;
        const order = ++this.#readOrder;
        const result: ApprovalListResult = await this.#transport.snapshot({ pendingOnly: true }, signal);
        if (signal?.aborted || generation !== this.#generation || mutation !== this.#mutation) return false;
        const { approvals, lastSeq: sequence } = result;
        if (this.#snapshotSeq === undefined || sequence > this.#snapshotSeq || (sequence === this.#snapshotSeq && order >= this.#appliedRead)) {
            this.#snapshotSeq = sequence;
            this.#appliedRead = order;
            this.#store.patch({
                approvals: approvals.filter((a) => a.status === "pending" && !this.#deciding.has(a.approvalId)),
                failure: undefined,
                lastSeq: sequence,
            });
        }
        this.#ensureSubscription(this.#store.state.lastSeq + 1, generation);
        return generation === this.#generation && mutation === this.#mutation;
    }
}
