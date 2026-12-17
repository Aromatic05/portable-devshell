import { RevisionChangeHub } from "../util/RevisionStream.js";

export type InstanceChangeKind = "config" | "registry";

export interface InstanceChange {
    readonly kind: InstanceChangeKind;
    readonly revision: number;
}

export interface InstanceChangeGap {
    readonly lastRevision: number;
    readonly oldestAvailableRevision: number;
    readonly requestedFromRevision: number;
}

export type InstanceChangeReplay =
    | { readonly changes: readonly InstanceChange[]; readonly kind: "replay"; readonly lastRevision: number }
    | { readonly gap: InstanceChangeGap; readonly kind: "gap" };

export interface InstanceChangeHubOptions {
    /** Maximum number of recent revisions retained for replay. */
    readonly replayLimit?: number;
}

export class InstanceChangeHub extends RevisionChangeHub<InstanceChange> {
    constructor(options: InstanceChangeHubOptions = {}) {
        super("Instance", Math.max(1, options.replayLimit ?? 256));
    }

    publish(kind: InstanceChangeKind): InstanceChange {
        return this.commitChange((revision) => ({ kind, revision }));
    }

    replay(fromRevision: number): InstanceChangeReplay {
        const requestedFromRevision = Math.max(1, Math.trunc(fromRevision));
        const slice = this.readSince(requestedFromRevision);
        if (slice.kind === "gap") {
            return {
                gap: Object.freeze({
                    lastRevision: slice.latestRevision,
                    oldestAvailableRevision: slice.oldestAvailableRevision,
                    requestedFromRevision,
                }),
                kind: "gap",
            };
        }
        return { changes: slice.changes, kind: "replay", lastRevision: slice.latestRevision };
    }
}
