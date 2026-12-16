import { readFile } from "node:fs/promises";

import {
    cloneExtensionRegistry,
    emptyExtensionRegistry,
    parseExtensionRegistry,
    type ExtensionRegistrySnapshot,
} from "./Model.js";
import { atomicWriteJson, isMissing } from "../../util/Fs.js";

export interface ExtensionRegistryPort {
    read(): Promise<ExtensionRegistrySnapshot>;
    write(snapshot: ExtensionRegistrySnapshot): Promise<void>;
}

export class ExtensionRegistryStore implements ExtensionRegistryPort {
    readonly #filePath: string;

    constructor(filePath: string) {
        this.#filePath = filePath;
    }

    async read(): Promise<ExtensionRegistrySnapshot> {
        const source = await readFile(this.#filePath, "utf8").catch(
            (error: unknown) => {
                if (isMissing(error)) return undefined;
                throw error;
            },
        );
        if (source === undefined) return emptyExtensionRegistry();
        return parseExtensionRegistry(JSON.parse(source) as unknown);
    }

    async write(snapshot: ExtensionRegistrySnapshot): Promise<void> {
        const validated = parseExtensionRegistry(
            cloneExtensionRegistry(snapshot),
        );
        await atomicWriteJson(this.#filePath, validated, {
            ensureDir: true,
            spaces: 2,
        });
    }
}
