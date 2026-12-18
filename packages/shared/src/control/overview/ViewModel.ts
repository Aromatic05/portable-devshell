import { Errors } from "../../util/Errors.js";
import type { OperationalOverview } from "./Model.js";
import type { OverviewTransport } from "./Transport.js";
import { withRequestTimeout } from "../../client/Request.js";
import { PollingProjection } from "../../client/Snapshot.js";

type OverviewViewModelStatus = "idle" | "ready" | "unsupported" | "failed";

export interface OverviewViewModelState {
    failure?: Error;
    overview?: OperationalOverview;
    status: OverviewViewModelStatus;
}

interface OverviewViewModelOptions {
    requestTimeoutMs?: number;
    refreshIntervalMs?: number;
    scheduleDelayMs?: number;
}

export class OverviewViewModel {
    readonly #projection: PollingProjection<OverviewViewModelState>;

    constructor(transport: OverviewTransport, options: OverviewViewModelOptions = {}) {
        const timeoutMs = options.requestTimeoutMs ?? 15_000;
        this.#projection = new PollingProjection<OverviewViewModelState>(
            () => ({ status: "idle" }),
            async ({ isCurrent, signal }) => {
                try {
                    const overview = await withRequestTimeout(
                        transport.get(signal),
                        timeoutMs,
                        "Overview",
                    );
                    if (isCurrent())
                        this.#projection.patch({ failure: undefined, overview, status: "ready" });
                } catch (error) {
                    if (!isCurrent()) return;
                    const unsupported =
                        typeof error === "object" &&
                        error !== null &&
                        "code" in error &&
                        error.code === "method_not_found";
                    this.#projection.patch(
                        unsupported
                            ? { failure: undefined, overview: undefined, status: "unsupported" }
                            : { failure: Errors.toError(error), status: "failed" },
                    );
                }
            },
            {
                pollIntervalMs: options.refreshIntervalMs ?? 5_000,
                scheduleDelayMs: options.scheduleDelayMs ?? 100,
            },
        );
    }

    get state(): Readonly<OverviewViewModelState> {
        return this.#projection.state;
    }
    getSnapshot(): Readonly<OverviewViewModelState> {
        return this.#projection.state;
    }
    subscribe(listener: () => void): () => void {
        return this.#projection.subscribe(listener);
    }
    refresh(): Promise<void> {
        return this.#projection.refresh();
    }
    scheduleRefresh(delayMs?: number): void {
        this.#projection.scheduleRefresh(delayMs);
    }
    start(): void {
        this.#projection.start();
    }
    stop(): void {
        this.#projection.stop();
    }
    close(): void {
        this.#projection.close();
    }
}
