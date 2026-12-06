import type { ExtensionDatabaseConnection } from "@portable-devshell/extension/database";

export interface WebRuntimeRecord {
    executable: string;
    generation: string;
    instance: string;
    updatedAt: string;
}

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
        `);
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
