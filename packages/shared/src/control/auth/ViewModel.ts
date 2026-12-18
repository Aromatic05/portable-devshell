import { Errors } from "../../util/Errors.js";
import type { AuthStatus, OAuthApprovalDecision, OAuthApprovalRequest } from "./Model.js";
import type { AuthTransport } from "./Transport.js";
import { withRequestTimeout } from "../../client/Request.js";
import { PollingProjection } from "../../client/Snapshot.js";

export interface AuthViewModelState {
    approvalFailure?: Error;
    approvals: OAuthApprovalRequest[];
    failure?: Error;
    status?: AuthStatus;
}

interface AuthViewModelOptions {
    pollIntervalMs?: number;
    requestTimeoutMs?: number;
}

export class AuthViewModel {
    readonly #decidedApprovals = new Set<string>();
    readonly #projection: PollingProjection<AuthViewModelState>;
    readonly #requestTimeoutMs: number;
    readonly #transport: AuthTransport;
    #approvalVersion = 0;
    #statusVersion = 0;

    constructor(transport: AuthTransport, options: AuthViewModelOptions = {}) {
        this.#transport = transport;
        this.#requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
        this.#projection = new PollingProjection<AuthViewModelState>(
            () => ({ approvals: [] }),
            async ({ generation, signal }) => {
                if (!(await this.#refreshStatus(generation, signal))) return;
                const status = this.#projection.state.status;
                if (
                    status?.authMode === "oauth2" &&
                    status.oauthReady === true &&
                    status.running === true
                ) {
                    await this.#refreshApprovals(generation, signal);
                } else {
                    this.#approvalVersion += 1;
                    if (
                        this.#projection.state.approvals.length > 0 ||
                        this.#projection.state.approvalFailure !== undefined
                    ) {
                        this.#projection.patch({ approvalFailure: undefined, approvals: [] });
                    }
                }
            },
            { pollIntervalMs: options.pollIntervalMs ?? 1_000 },
        );
    }

    get state(): Readonly<AuthViewModelState> {
        return this.#projection.state;
    }
    subscribe(listener: () => void): () => void {
        return this.#projection.subscribe(listener);
    }
    load(): Promise<void> {
        return this.#projection.load();
    }
    refresh(): Promise<void> {
        return this.#projection.refresh();
    }
    start(): void {
        this.#projection.start();
    }
    stop(): void {
        this.#projection.stop();
    }

    async decideApproval(
        approvalId: string,
        decision: OAuthApprovalDecision,
    ): Promise<OAuthApprovalRequest> {
        const generation = this.#projection.generation;
        this.#decidedApprovals.add(approvalId);
        if (this.#projection.state.approvals.some((a) => a.approvalId === approvalId)) {
            this.#projection.patch((s) => ({
                approvals: s.approvals.filter((a) => a.approvalId !== approvalId),
            }));
        }
        try {
            const decided = await this.#transport.decideApproval(approvalId, decision);
            if (generation === this.#projection.generation) await this.refresh();
            return decided;
        } catch (error) {
            if (generation === this.#projection.generation) {
                this.#decidedApprovals.delete(approvalId);
                this.#projection.patch({ approvalFailure: Errors.toError(error) });
                await this.refresh();
            }
            throw error;
        }
    }

    close(): void {
        this.#decidedApprovals.clear();
        this.#projection.close();
    }

    async #refreshStatus(generation: number, signal: AbortSignal): Promise<boolean> {
        const version = ++this.#statusVersion;
        const current = () =>
            generation === this.#projection.generation && version === this.#statusVersion;
        try {
            const status = await withRequestTimeout(
                this.#transport.status(signal),
                this.#requestTimeoutMs,
                "Auth status",
            );
            if (!current()) return false;
            this.#projection.patch({ failure: undefined, status });
            return true;
        } catch (error) {
            if (!current()) return false;
            this.#projection.patch({ failure: Errors.toError(error) });
            return false;
        }
    }

    async #refreshApprovals(generation: number, signal: AbortSignal): Promise<void> {
        const version = ++this.#approvalVersion;
        const current = () =>
            generation === this.#projection.generation && version === this.#approvalVersion;
        try {
            const approvals = await withRequestTimeout(
                this.#transport.listApprovals(signal),
                this.#requestTimeoutMs,
                "Auth approvals",
            );
            if (!current()) return;
            for (const id of [...this.#decidedApprovals]) {
                const match = approvals.find((a) => a.approvalId === id);
                if (match === undefined || match.status !== "pending")
                    this.#decidedApprovals.delete(id);
            }
            this.#projection.patch({
                approvalFailure: undefined,
                approvals: approvals.filter(
                    (a) => a.status !== "pending" || !this.#decidedApprovals.has(a.approvalId),
                ),
            });
        } catch (error) {
            if (current()) this.#projection.patch({ approvalFailure: Errors.toError(error) });
        }
    }
}
