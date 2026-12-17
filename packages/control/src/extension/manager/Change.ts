import type { ExtensionChangeEvent } from "@portable-devshell/shared";
import { RevisionChangeHub, type RevisionChangeSlice } from "../../util/RevisionStream.js";

export type ExtensionChangeSlice = RevisionChangeSlice<ExtensionChangeEvent>;

export class ExtensionChangeHub extends RevisionChangeHub<ExtensionChangeEvent> {
    constructor(options: { historyLimit?: number } = {}) {
        super("Extension", options.historyLimit);
    }

    publish(extensionIds: readonly string[]): number {
        const unique = [...new Set(extensionIds)].sort();
        return unique.length === 0 ? this.revision : this.commit((revision) => ({ extensionIds: Object.freeze(unique), revision }));
    }
}
