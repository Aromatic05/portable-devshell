import { RevisionChangeHub, type RevisionChangeSlice } from "../../util/RevisionStream.js";

export interface ContextCommittedChange {
    readonly ctxIds: readonly string[];
    readonly terminalCtxIds?: readonly string[];
    readonly revision: number;
}
export type ContextChangeSlice = RevisionChangeSlice<ContextCommittedChange>;
export interface ContextChangeHubOptions { historyLimit?: number; }

export class ContextChangeHub extends RevisionChangeHub<ContextCommittedChange> {
    constructor(options: ContextChangeHubOptions = {}) {
        super("Context", options.historyLimit);
    }

    publish(ctxIds: readonly string[], terminalCtxIds: readonly string[] = []): number {
        const unique = [...new Set(ctxIds)].sort();
        return unique.length === 0
            ? this.revision
            : this.commit((revision) => ({
                ctxIds: Object.freeze(unique),
                ...(terminalCtxIds.length === 0 ? {} : { terminalCtxIds: Object.freeze([...new Set(terminalCtxIds)]) }),
                revision,
            }));
    }
}
