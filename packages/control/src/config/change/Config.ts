import { RevisionChangeHub, type RevisionChangeSlice } from "../../util/RevisionStream.js";

export interface ConfigCommittedChange {
    readonly paths: readonly string[];
    readonly revision: number;
}
export type ConfigChangeSlice = RevisionChangeSlice<ConfigCommittedChange>;
export interface ConfigChangeHubOptions { historyLimit?: number; }

export class ConfigChangeHub extends RevisionChangeHub<ConfigCommittedChange> {
    constructor(options: ConfigChangeHubOptions = {}) {
        super("Config", options.historyLimit);
    }

    publish(paths: readonly string[]): number {
        const unique = [...new Set(paths)].sort();
        return unique.length === 0 ? this.revision : this.commit((revision) => ({ paths: Object.freeze(unique), revision }));
    }
}
