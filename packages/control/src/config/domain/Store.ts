import { readFile } from "node:fs/promises";

import type { JsonValue } from "@portable-devshell/shared";
import { atomicWriteJson, isMissing } from "../../util/Fs.js";
import { isRecord } from "../../util/Input.js";

export class ConfigDomainStore {
    readonly #filePath: string;

    constructor(filePath: string) {
        this.#filePath = filePath;
    }

    async read(): Promise<Readonly<Record<string, JsonValue>> | undefined> {
        let source: string;
        try {
            source = await readFile(this.#filePath, "utf8");
        } catch (error) {
            if (isMissing(error))
                return undefined;
            throw error;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(source);
        } catch (error) {
            throw new Error(
                `Config domain file ${this.#filePath} is not valid JSON.`,
                { cause: error },
            );
        }
        if (!isRecord(parsed)) {
            throw new TypeError(
                `Config domain file ${this.#filePath} must contain a JSON object.`,
            );
        }
        return parsed as Readonly<Record<string, JsonValue>>;
    }

    async write(value: Readonly<Record<string, JsonValue>>): Promise<void> {
        await atomicWriteJson(this.#filePath, value, { ensureDir: true });
    }
}
