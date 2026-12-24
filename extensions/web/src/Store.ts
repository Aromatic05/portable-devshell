import type { ExtensionDatabaseConnection } from "@portable-devshell/extension/database";

export interface WebRuntimeRecord {
    executable: string;
    generation: string;
    instance: string;
    updatedAt: string;
}

export interface WebSettings {
    allowPrivateHosts: string[];
    artifactTtlSeconds: number;
    defaultBrowserFallback: boolean;
    searxngUrl?: string;
}

const DEFAULT_SETTINGS: WebSettings = {
    allowPrivateHosts: [],
    artifactTtlSeconds: 3600,
    defaultBrowserFallback: true,
};

export class WebStore {
    constructor(private readonly db: ExtensionDatabaseConnection) {}

    async initialize(): Promise<void> {
        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS web_runtimes (
                instance TEXT PRIMARY KEY,
                generation TEXT NOT NULL,
                executable TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS web_settings (
                key TEXT PRIMARY KEY,
                value_json TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
        `);
    }

    async settings(): Promise<WebSettings> {
        const rows = await this.db.all<{ key: string; value_json: string }>(
            "SELECT key, value_json FROM web_settings",
        );
        const result: WebSettings = {
            allowPrivateHosts: [...DEFAULT_SETTINGS.allowPrivateHosts],
            artifactTtlSeconds: DEFAULT_SETTINGS.artifactTtlSeconds,
            defaultBrowserFallback: DEFAULT_SETTINGS.defaultBrowserFallback,
        };
        for (const row of rows) {
            try {
                const parsed: unknown = JSON.parse(row.value_json);
                if (
                    row.key === "allowPrivateHosts" &&
                    Array.isArray(parsed) &&
                    parsed.every((entry) => typeof entry === "string")
                ) {
                    result.allowPrivateHosts = [...(parsed as string[])];
                } else if (
                    row.key === "artifactTtlSeconds" &&
                    typeof parsed === "number" &&
                    Number.isSafeInteger(parsed) &&
                    parsed >= 60 &&
                    parsed <= 86400
                ) {
                    result.artifactTtlSeconds = parsed;
                } else if (row.key === "defaultBrowserFallback" && typeof parsed === "boolean") {
                    result.defaultBrowserFallback = parsed;
                } else if (
                    row.key === "searxngUrl" &&
                    typeof parsed === "string" &&
                    parsed.trim().length > 0
                ) {
                    result.searxngUrl = parsed.trim();
                }
            } catch {
                // Ignore corrupt setting rows and fall back to default.
            }
        }
        return result;
    }

    async setSetting(key: string, value: unknown): Promise<WebSettings> {
        let normalized: unknown;
        switch (key) {
            case "allowPrivateHosts": {
                if (
                    !Array.isArray(value) ||
                    !value.every((entry) => typeof entry === "string" && entry.trim().length > 0)
                ) {
                    throw new TypeError(
                        'Web setting "allowPrivateHosts" must be an array of non-empty host strings.',
                    );
                }
                normalized = value.map((entry: string) => entry.trim());
                break;
            }
            case "artifactTtlSeconds": {
                if (
                    typeof value !== "number" ||
                    !Number.isSafeInteger(value) ||
                    value < 60 ||
                    value > 86400
                ) {
                    throw new TypeError(
                        'Web setting "artifactTtlSeconds" must be an integer between 60 and 86400.',
                    );
                }
                normalized = value;
                break;
            }
            case "defaultBrowserFallback": {
                if (typeof value !== "boolean") {
                    throw new TypeError(
                        'Web setting "defaultBrowserFallback" must be a boolean (true or false).',
                    );
                }
                normalized = value;
                break;
            }
            case "searxngUrl": {
                if (value === null || (typeof value === "string" && value.trim().length === 0)) {
                    await this.db.run("DELETE FROM web_settings WHERE key = ?", [key]);
                    return await this.settings();
                }
                if (typeof value !== "string") {
                    throw new TypeError('Web setting "searxngUrl" must be an HTTP(S) URL string.');
                }
                const trimmed = value.trim();
                let parsed: URL;
                try {
                    parsed = new URL(trimmed);
                } catch {
                    throw new TypeError(
                        `Web setting "searxngUrl" must be a valid HTTP(S) URL: ${trimmed}`,
                    );
                }
                if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
                    throw new TypeError(
                        `Web setting "searxngUrl" must use http: or https: (got ${parsed.protocol}).`,
                    );
                }
                if (parsed.username || parsed.password) {
                    throw new TypeError(
                        'Web setting "searxngUrl" must not contain embedded credentials.',
                    );
                }
                normalized = trimmed;
                break;
            }
            default:
                throw new TypeError(`Unknown web setting key: ${key}`);
        }
        const updatedAt = new Date().toISOString();
        await this.db.run(
            `INSERT INTO web_settings (key, value_json, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET
               value_json = excluded.value_json,
               updated_at = excluded.updated_at`,
            [key, JSON.stringify(normalized), updatedAt],
        );
        return await this.settings();
    }

    async runtime(instance: string): Promise<WebRuntimeRecord | undefined> {
        const row = await this.db.get<{
            executable: string;
            generation: string;
            instance: string;
            updated_at: string;
        }>(
            "SELECT instance, generation, executable, updated_at FROM web_runtimes WHERE instance = ?",
            [instance],
        );
        if (!row) return undefined;
        return {
            executable: row.executable,
            generation: row.generation,
            instance: row.instance,
            updatedAt: row.updated_at,
        };
    }

    async runtimes(): Promise<WebRuntimeRecord[]> {
        const rows = await this.db.all<{
            executable: string;
            generation: string;
            instance: string;
            updated_at: string;
        }>(
            "SELECT instance, generation, executable, updated_at FROM web_runtimes ORDER BY instance ASC",
        );
        return rows.map((row) => ({
            executable: row.executable,
            generation: row.generation,
            instance: row.instance,
            updatedAt: row.updated_at,
        }));
    }

    async setRuntime(record: Omit<WebRuntimeRecord, "updatedAt">): Promise<void> {
        const updatedAt = new Date().toISOString();
        await this.db.run(
            `INSERT INTO web_runtimes (instance, generation, executable, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(instance) DO UPDATE SET
               generation = excluded.generation,
               executable = excluded.executable,
               updated_at = excluded.updated_at`,
            [record.instance, record.generation, record.executable, updatedAt],
        );
    }

    async close(): Promise<void> {
        await this.db.close();
    }
}
