import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

export function sanitizeFtsTokens(query: string): string[] {
    // Strip NUL and ASCII/Unicode control chars so FTS5 never throws syntax errors.
    return query
        .replace(/\p{Cc}+/gu, " ")
        .trim()
        .split(/\s+/u)
        .filter((t) => t.length > 0);
}

export function toFtsQuery(tokens: readonly string[], joiner: " AND " | " " = " AND "): string {
    return tokens.map((t) => `"${t.replace(/"/gu, '""')}"`).join(joiner);
}

export function escapeFtsPhrase(query: string): string {
    return toFtsQuery(sanitizeFtsTokens(query), " ");
}

export function escapeLike(value: string): string {
    return value.replace(/[\\%_]/gu, (ch) => `\\${ch}`);
}

export abstract class SqliteBaseStore {
    readonly db: DatabaseSync;
    readonly dbPath: string;
    protected readonly statements = new Map<string, StatementSync>();
    protected txDepth = 0;
    private readonly savepointPrefix: string;

    protected constructor(dbPath: string, savepointPrefix = "sp") {
        this.dbPath = dbPath;
        this.savepointPrefix = savepointPrefix;
        if (dbPath !== ":memory:") {
            mkdirSync(dirname(dbPath), { recursive: true });
        }
        this.db = new DatabaseSync(dbPath);
    }

    stmt(sql: string): StatementSync {
        let s = this.statements.get(sql);
        if (!s) {
            s = this.db.prepare(sql);
            this.statements.set(sql, s);
        }
        return s;
    }

    transaction<T>(fn: () => T): T {
        const depth = this.txDepth;
        const sp = `${this.savepointPrefix}_${depth}`;
        this.txDepth = depth + 1;
        if (depth === 0) {
            this.db.exec("BEGIN IMMEDIATE");
        } else {
            this.db.exec(`SAVEPOINT ${sp}`);
        }
        try {
            const result = fn();
            if (depth === 0) {
                this.db.exec("COMMIT");
            } else {
                this.db.exec(`RELEASE SAVEPOINT ${sp}`);
            }
            return result;
        } catch (error) {
            try {
                if (depth === 0) {
                    this.db.exec("ROLLBACK");
                } else {
                    this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
                    this.db.exec(`RELEASE SAVEPOINT ${sp}`);
                }
            } catch {
                // SQLite may have auto-rolled-back on constraint/commit failure
            }
            throw error;
        } finally {
            this.txDepth = depth;
        }
    }

    close(): void {
        this.statements.clear();
        this.db.close();
    }
}
