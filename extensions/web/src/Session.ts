import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type { ExtensionWorkerProcess } from "@portable-devshell/extension/worker";
import { WorkerWireSession } from "@portable-devshell/shared";

export interface WebSessionOptions {
    requestTimeoutMs?: number;
}

export interface WebRequestOptions {
    signal?: AbortSignal;
    timeoutMs?: number;
}

const MAX_RECORD = 16 * 1024 * 1024;

/** One Worker helper process per Instance speaking length-prefixed JSON. */
export class WebSession {
    readonly #wire: WorkerWireSession<ExtensionJsonValue>;

    constructor(
        process: ExtensionWorkerProcess,
        onFailure: (error: unknown) => void,
        options: WebSessionOptions = {},
    ) {
        this.#wire = new WorkerWireSession<ExtensionJsonValue>(process, {
            cancelMode: "immediate",
            closeTimeoutMs: 5_000,
            endOnCloseMessage: "Web helper session closed.",
            exitMessage: "Web helper process exited.",
            label: "Web helper",
            maxRecord: MAX_RECORD,
            onFailure,
            ...(options.requestTimeoutMs === undefined
                ? {}
                : { requestTimeoutMs: options.requestTimeoutMs }),
            wireLabel: "Web helper",
        });
    }

    get closed(): boolean {
        return this.#wire.closed;
    }

    request(
        op: string,
        args: ExtensionJsonValue = null,
        options?: WebRequestOptions,
    ): Promise<ExtensionJsonValue> {
        return this.#wire.request(op, args, options);
    }

    close(): Promise<void> {
        return this.#wire.close();
    }
}
