import type { ExtensionDatabaseConnection } from "@portable-devshell/extension/database";

export type ComputerControlMode = "shared" | "human" | "agent";
export type ComputerRuntimeRow = {
    instance: string;
    generation: string;
    executable: string;
};
export type ComputerActionRow = {
    id: number;
    instance: string;
    actor: "model" | "human" | "cli";
    action: string;
    at: number;
    ok: number;
    revision: number;
};

export interface ComputerStoreOptions {
    maxActionsPerInstance?: number;
}

const DEFAULT_MAX_ACTIONS_PER_INSTANCE = 1_000;

function normalizeLimit(value: number | undefined, fallback: number): number {
    if (value === undefined) return fallback;
    if (!Number.isInteger(value) || value < 1) {
        throw new RangeError("Computer store retention limit must be a positive integer.");
    }
    return value;
}

export class ComputerStore {
    private readonly maxActionsPerInstance: number;

    constructor(
        private readonly db: ExtensionDatabaseConnection,
        options: ComputerStoreOptions = {},
    ) {
        this.maxActionsPerInstance = normalizeLimit(
            options.maxActionsPerInstance,
            DEFAULT_MAX_ACTIONS_PER_INSTANCE,
        );
    }

    async initialize(): Promise<void> {
        await this.db.exec(
            "CREATE TABLE IF NOT EXISTS runtimes (instance TEXT PRIMARY KEY, generation TEXT NOT NULL, executable TEXT NOT NULL)",
        );
        await this.db.exec(
            "CREATE TABLE IF NOT EXISTS control_modes (instance TEXT PRIMARY KEY, mode TEXT NOT NULL)",
        );
        await this.db.exec(
            "CREATE TABLE IF NOT EXISTS actions (id INTEGER PRIMARY KEY, instance TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL, ok INTEGER NOT NULL, revision INTEGER NOT NULL)",
        );
        await this.db.exec(
            "CREATE INDEX IF NOT EXISTS idx_computer_actions_instance_id ON actions (instance, id)",
        );
    }

    runtime(instance: string): Promise<ComputerRuntimeRow | undefined> {
        return this.db.get<ComputerRuntimeRow>("SELECT * FROM runtimes WHERE instance = ?", [
            instance,
        ]);
    }

    runtimes(): Promise<ComputerRuntimeRow[]> {
        return this.db.all<ComputerRuntimeRow>("SELECT * FROM runtimes ORDER BY instance");
    }

    async setRuntime(row: ComputerRuntimeRow): Promise<void> {
        await this.db.run(
            "INSERT INTO runtimes VALUES (?, ?, ?) ON CONFLICT(instance) DO UPDATE SET generation=excluded.generation, executable=excluded.executable",
            [row.instance, row.generation, row.executable],
        );
    }

    async controlMode(instance: string): Promise<ComputerControlMode> {
        const row = await this.db.get<{ mode: string }>(
            "SELECT mode FROM control_modes WHERE instance = ?",
            [instance],
        );
        if (row?.mode === "human" || row?.mode === "agent" || row?.mode === "shared") {
            return row.mode;
        }
        return "shared";
    }

    async setControlMode(instance: string, mode: ComputerControlMode): Promise<void> {
        await this.db.run(
            "INSERT INTO control_modes VALUES (?, ?) ON CONFLICT(instance) DO UPDATE SET mode=excluded.mode",
            [instance, mode],
        );
    }

    async recordAction(entry: {
        instance: string;
        actor: "model" | "human" | "cli";
        action: string;
        ok: boolean;
        revision: number;
    }): Promise<void> {
        await this.db.run(
            "INSERT INTO actions (instance, actor, action, at, ok, revision) VALUES (?, ?, ?, ?, ?, ?)",
            [
                entry.instance,
                entry.actor,
                entry.action,
                Date.now(),
                Number(entry.ok),
                entry.revision,
            ],
        );
        await this.db.run(
            "DELETE FROM actions WHERE instance = ? AND id <= (SELECT id FROM actions WHERE instance = ? ORDER BY id DESC LIMIT 1 OFFSET ?)",
            [entry.instance, entry.instance, this.maxActionsPerInstance],
        );
    }

    actions(instance: string, limit = 100): Promise<ComputerActionRow[]> {
        return this.db.all<ComputerActionRow>(
            "SELECT id, instance, actor, action, at, ok, revision FROM actions WHERE instance = ? ORDER BY id DESC LIMIT ?",
            [instance, Math.max(1, Math.min(limit, this.maxActionsPerInstance))],
        );
    }

    close(): Promise<void> {
        return this.db.close();
    }
}
