import { AsyncLocalStorage } from "node:async_hooks";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
    createMcpOAuthStorageSecurity,
    isMcpOAuthStorageMissing,
    type McpOAuthStorageSecurity,
} from "../Storage.js";
import { migrateOidcJsonState, McpOAuthModelMigrationError } from "./Migration.js";

export interface OidcRecord {
    payload: string;
    consumed: number | null;
}

export interface OidcRevocation {
    sequence: number;
    grantId: string;
}

export interface McpOAuthClientSummary {
    readonly clientId: string;
    readonly clientName?: string;
    readonly expiresAt?: string;
    readonly grantTypes?: readonly string[];
    readonly redirectUris?: readonly string[];
    readonly tokenEndpointAuthMethod?: string;
}

export interface McpOAuthGrantSummary {
    readonly accountId?: string;
    readonly clientId?: string;
    readonly expiresAt?: string;
    readonly grantId: string;
    readonly resources?: readonly string[];
    readonly scope?: string;
}

interface RequestTransaction {
    active: boolean;
    revoked: boolean;
    notifications: Array<() => void>;
    ready?: Promise<DatabaseSync>;
    release?: () => void;
}

interface SharedStore {
    lock: AsyncMutex;
    context: AsyncLocalStorage<RequestTransaction>;
}

const stores = new Map<string, SharedStore>();
export const MCP_OAUTH_ADAPTER_SUBDIR = "adapter";
export const MCP_OAUTH_OIDC_DATABASE = "oidc.sqlite3";
const SCHEMA_VERSION = 1;

export function mcpOAuthAdapterDirectory(oauthStorageDir: string): string {
    return join(oauthStorageDir, MCP_OAUTH_ADAPTER_SUBDIR);
}

export function createMcpOAuthOidcDatabase(
    oauthStorageDir: string,
    security: McpOAuthStorageSecurity = createMcpOAuthStorageSecurity(),
): McpOAuthOidcDatabase {
    return new McpOAuthOidcDatabase(
        mcpOAuthAdapterDirectory(oauthStorageDir),
        async (path) => await security.secureStorage(path),
        async (path) => await security.secureFile(path),
    );
}

export class McpOAuthOidcDatabase {
    #preparation?: Promise<void>;
    #shared?: SharedStore;
    readonly #path: string;

    constructor(
        private readonly directory: string,
        private readonly secureStorage: (path: string) => Promise<void>,
        private readonly secureFile: (path: string) => Promise<void>,
    ) {
        this.#path = join(directory, MCP_OAUTH_OIDC_DATABASE);
    }

    async prepare(): Promise<void> {
        if (this.#preparation === undefined) {
            const attempt = this.#prepare();
            this.#preparation = attempt;
            try {
                await attempt;
            } catch (error) {
                if (this.#preparation === attempt) this.#preparation = undefined;
                throw error;
            }
        } else await this.#preparation;
    }

    async #prepare(): Promise<void> {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        const directory = await lstat(this.directory);
        if (!directory.isDirectory() || directory.isSymbolicLink())
            throw new Error("OIDC storage must be a real directory, not a symbolic link.");
        if (process.platform !== "win32") await chmod(this.directory, 0o700);
        await this.secureStorage(this.directory);
        const key = await realpath(this.directory);
        let shared = stores.get(key);
        if (shared === undefined) {
            shared = { lock: new AsyncMutex(), context: new AsyncLocalStorage() };
            stores.set(key, shared);
        }
        this.#shared = shared;
        const release = await shared.lock.acquire();
        try {
            for (const suffix of ["", "-journal", "-wal", "-shm"])
                await assertRegularFile(this.#path + suffix);
            // Set permissions before SQLite can write secrets.
            const file = await open(
                this.#path,
                constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0),
                0o600,
            );
            try {
                if (!(await file.stat()).isFile())
                    throw new Error("OIDC database must be a regular file.");
                if (process.platform !== "win32") await file.chmod(0o600);
            } finally {
                await file.close();
            }
            await this.secureFile(this.#path);
            await assertRegularFile(this.#path);
            const database = connect(this.#path);
            try {
                initialize(database);
                await migrateOidcJsonState(database, this.directory);
            } finally {
                database.close();
            }
        } finally {
            release();
        }
    }

    async run<T>(model: string, operation: (database: DatabaseSync) => T): Promise<T> {
        await this.prepare();
        const shared = this.#shared!;
        const request = shared.context.getStore();
        if (request?.active && (request.ready !== undefined || model !== "Client")) {
            // Delay locking until OIDC parsed the body and authenticated the
            // client. Slow bodies and remote client metadata do not hold it.
            request.ready ??= this.#begin(request);
            const database = await request.ready;
            assertModelAvailable(database, model);
            return operation(database);
        }
        const release = await shared.lock.acquire();
        try {
            const database = connect(this.#path);
            try {
                database.exec("BEGIN IMMEDIATE");
                try {
                    assertModelAvailable(database, model);
                    const result = operation(database);
                    database.exec("COMMIT");
                    return result;
                } catch (error) {
                    database.exec("ROLLBACK");
                    throw error;
                }
            } finally {
                database.close();
            }
        } finally {
            release();
        }
    }

    revocationsSince(sequence: number): OidcRevocation[] {
        // A separate read connection observes only committed fences, including
        // other processes and commits whose in-memory callbacks were lost.
        // Never acquire a writer lock or wait behind a busy writer here.
        const database = new DatabaseSync(this.#path, { readOnly: true, timeout: 0 });
        try {
            return database
                .prepare(
                    "SELECT rowid AS sequence, id AS grantId FROM revoked_grants WHERE rowid > ? ORDER BY rowid",
                )
                .all(sequence) as unknown as OidcRevocation[];
        } finally {
            database.close();
        }
    }

    async listClients(): Promise<readonly McpOAuthClientSummary[]> {
        const exists = await lstat(this.#path).then(
            (st) => st.isFile() && !st.isSymbolicLink(),
            () => false,
        );
        if (!exists) return [];
        return await this.run("Client", (database) => {
            const nowSec = Math.floor(Date.now() / 1000);
            const rows = database
                .prepare(
                    `SELECT id, payload, expires_at FROM oidc_records
                     WHERE model = 'Client' AND (expires_at IS NULL OR expires_at > ?)
                     ORDER BY id`,
                )
                .all(nowSec) as Array<{ expires_at: number | null; id: string; payload: string }>;
            return rows.map((row) => {
                const parsed = JSON.parse(row.payload) as Record<string, unknown>;
                return {
                    clientId: row.id,
                    ...(typeof parsed.client_name === "string"
                        ? { clientName: parsed.client_name }
                        : {}),
                    ...(row.expires_at === null
                        ? {}
                        : { expiresAt: new Date(row.expires_at * 1000).toISOString() }),
                    ...(Array.isArray(parsed.grant_types)
                        ? {
                              grantTypes: parsed.grant_types.filter(
                                  (v): v is string => typeof v === "string",
                              ),
                          }
                        : {}),
                    ...(Array.isArray(parsed.redirect_uris)
                        ? {
                              redirectUris: parsed.redirect_uris.filter(
                                  (v): v is string => typeof v === "string",
                              ),
                          }
                        : {}),
                    ...(typeof parsed.token_endpoint_auth_method === "string"
                        ? { tokenEndpointAuthMethod: parsed.token_endpoint_auth_method }
                        : {}),
                };
            });
        });
    }

    async listGrants(): Promise<readonly McpOAuthGrantSummary[]> {
        const exists = await lstat(this.#path).then(
            (st) => st.isFile() && !st.isSymbolicLink(),
            () => false,
        );
        if (!exists) return [];
        return await this.run("Grant", (database) => {
            const nowSec = Math.floor(Date.now() / 1000);
            const rows = database
                .prepare(
                    `SELECT id, payload, expires_at FROM oidc_records
                     WHERE model = 'Grant'
                       AND (expires_at IS NULL OR expires_at > ?)
                       AND id NOT IN (SELECT id FROM revoked_grants)
                     ORDER BY id`,
                )
                .all(nowSec) as Array<{ expires_at: number | null; id: string; payload: string }>;
            return rows.map((row) => {
                const parsed = JSON.parse(row.payload) as Record<string, unknown>;
                const openid =
                    typeof parsed.openid === "object" && parsed.openid !== null
                        ? (parsed.openid as Record<string, unknown>)
                        : undefined;
                const resourcesObj =
                    typeof parsed.resources === "object" &&
                    parsed.resources !== null &&
                    !Array.isArray(parsed.resources)
                        ? (parsed.resources as Record<string, unknown>)
                        : undefined;
                return {
                    ...(typeof parsed.accountId === "string"
                        ? { accountId: parsed.accountId }
                        : {}),
                    ...(typeof parsed.clientId === "string" ? { clientId: parsed.clientId } : {}),
                    ...(row.expires_at === null
                        ? {}
                        : { expiresAt: new Date(row.expires_at * 1000).toISOString() }),
                    grantId: row.id,
                    ...(resourcesObj !== undefined
                        ? { resources: Object.keys(resourcesObj).sort() }
                        : {}),
                    ...(typeof openid?.scope === "string" ? { scope: openid.scope } : {}),
                };
            });
        });
    }

    async revokeGrant(grantId: string): Promise<boolean> {
        const trimmed = grantId.trim();
        if (trimmed.length === 0) return false;
        const exists = await lstat(this.#path).then(
            (st) => st.isFile() && !st.isSymbolicLink(),
            () => false,
        );
        if (!exists) return false;
        return await this.run("Grant", (database) => {
            const existing = database
                .prepare(
                    "SELECT 1 FROM oidc_records WHERE grant_id = ? OR (model = 'Grant' AND id = ?) LIMIT 1",
                )
                .get(trimmed, trimmed);
            if (existing === undefined) return false;
            database.prepare("INSERT OR IGNORE INTO revoked_grants (id) VALUES (?)").run(trimmed);
            database
                .prepare(
                    "DELETE FROM oidc_records WHERE grant_id = ? OR (model = 'Grant' AND id = ?)",
                )
                .run(trimmed, trimmed);
            this.markRevoked();
            return true;
        });
    }

    async #begin(request: RequestTransaction): Promise<DatabaseSync> {
        request.release = await this.#shared!.lock.acquire();
        const database = connect(this.#path);
        try {
            database.exec("BEGIN IMMEDIATE");
            return database;
        } catch (error) {
            database.close();
            throw error;
        }
    }

    markRevoked(): void {
        const request = this.#shared?.context.getStore();
        if (request?.active) request.revoked = true;
    }

    afterCommit(notification: () => void): void {
        const request = this.#shared?.context.getStore();
        if (request?.active) request.notifications.push(notification);
        else notification();
    }

    async transaction<T>(operation: () => Promise<T>, status: () => number): Promise<T> {
        await this.prepare();
        const request: RequestTransaction = { active: true, revoked: false, notifications: [] };
        return await this.#shared!.context.run(request, async () => {
            let failed = true;
            try {
                const result = await operation();
                // Replay revocation is a successful security state change even
                // though OIDC returns invalid_grant. Other failed requests must
                // not strand a consumed token or an unreturned successor.
                failed = status() >= 500 || (status() >= 400 && !request.revoked);
                return result;
            } finally {
                request.active = false;
                try {
                    if (request.ready !== undefined) {
                        const database = await request.ready;
                        try {
                            database.exec(failed ? "ROLLBACK" : "COMMIT");
                        } finally {
                            database.close();
                        }
                    }
                } finally {
                    request.release?.();
                }
                if (!failed) for (const notification of request.notifications) notification();
            }
        });
    }
}

function connect(path: string): DatabaseSync {
    const database = new DatabaseSync(path, { timeout: 5_000 });
    database.exec("PRAGMA cache_size = -512");
    database.exec("PRAGMA synchronous = FULL");
    return database;
}

function initialize(database: DatabaseSync): void {
    database.exec("BEGIN IMMEDIATE");
    try {
        const { user_version: version } = database.prepare("PRAGMA user_version").get() as {
            user_version: number;
        };
        if (version !== 0 && version !== SCHEMA_VERSION) {
            throw new Error(`Unsupported OIDC database schema version ${version}.`);
        }
        database.exec(`
            CREATE TABLE IF NOT EXISTS oidc_records (
                model TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL,
                expires_at INTEGER, consumed INTEGER, grant_id TEXT, uid TEXT, user_code TEXT,
                PRIMARY KEY (model, id)
            ) STRICT;
            CREATE INDEX IF NOT EXISTS oidc_grant ON oidc_records(grant_id);
            CREATE INDEX IF NOT EXISTS oidc_uid ON oidc_records(model, uid);
            CREATE INDEX IF NOT EXISTS oidc_user_code ON oidc_records(model, user_code);
            CREATE TABLE IF NOT EXISTS revoked_grants (id TEXT PRIMARY KEY NOT NULL) STRICT;
            CREATE TABLE IF NOT EXISTS oidc_json_imports (model TEXT PRIMARY KEY NOT NULL) STRICT;
            CREATE TABLE IF NOT EXISTS oidc_migration_errors (model TEXT PRIMARY KEY NOT NULL, reason TEXT NOT NULL) STRICT;
            PRAGMA user_version = ${SCHEMA_VERSION};
        `);
        database.exec("COMMIT");
    } catch (error) {
        database.exec("ROLLBACK");
        throw error;
    }
}

async function assertRegularFile(path: string): Promise<void> {
    try {
        const entry = await lstat(path);
        if (!entry.isFile() || entry.isSymbolicLink())
            throw new Error(
                "OIDC database or journal must not be a symbolic link or special file.",
            );
    } catch (error) {
        if (!isMcpOAuthStorageMissing(error)) throw error;
    }
}

function assertModelAvailable(database: DatabaseSync, model: string): void {
    const error = database
        .prepare("SELECT reason FROM oidc_migration_errors WHERE model = ?")
        .get(model) as { reason: string } | undefined;
    if (error !== undefined) throw new McpOAuthModelMigrationError(model, error.reason);
}

class AsyncMutex {
    #tail: Promise<void> = Promise.resolve();

    async acquire(): Promise<() => void> {
        const previous = this.#tail;
        let release!: () => void;
        this.#tail = new Promise<void>((resolve) => {
            release = resolve;
        });
        await previous;
        return release;
    }
}
