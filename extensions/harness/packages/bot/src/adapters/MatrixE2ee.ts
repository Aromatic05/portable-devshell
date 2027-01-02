import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
    DecryptionSettings,
    DeviceId,
    DeviceLists,
    EncryptionSettings,
    initAsync,
    OlmMachine,
    RequestType,
    RoomId,
    Sas,
    TrustRequirement,
    UserId,
    VerificationRequestPhase,
    type OutgoingRequest,
    type OutgoingVerificationRequest,
} from "@matrix-org/matrix-sdk-crypto-wasm";
import type { MatrixPendingVerification } from "@portable-devshell/harness-contracts";
import "fake-indexeddb/auto";

export type MatrixApiRequestFn = <T>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
) => Promise<{
    readonly ok: boolean;
    readonly status: number;
    readonly data?: T;
    readonly errorMessage?: string;
}>;

interface SerializedIndex {
    readonly name: string;
    readonly keyPath: string | string[];
    readonly unique: boolean;
    readonly multiEntry: boolean;
}

interface SerializedStore {
    readonly name: string;
    readonly keyPath: string | string[] | null;
    readonly autoIncrement: boolean;
    readonly indexes: readonly SerializedIndex[];
    readonly entries: readonly [unknown, unknown][];
}

interface SerializedIdbSnapshot {
    readonly version: number;
    readonly stores: readonly SerializedStore[];
}

function encodeVal(val: unknown): unknown {
    if (val instanceof Uint8Array) return { __u8: Buffer.from(val).toString("base64") };
    if (val instanceof ArrayBuffer) return { __ab: Buffer.from(val).toString("base64") };
    if (val instanceof Date) return { __dt: val.toISOString() };
    if (Array.isArray(val)) return val.map(encodeVal);
    if (val && typeof val === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val)) out[k] = encodeVal(v);
        return out;
    }
    return val;
}

function decodeVal(val: unknown): unknown {
    if (Array.isArray(val)) return val.map(decodeVal);
    if (val && typeof val === "object") {
        const rec = val as Record<string, unknown>;
        if (typeof rec.__u8 === "string" && Object.keys(rec).length === 1) {
            return new Uint8Array(Buffer.from(rec.__u8, "base64"));
        }
        if (typeof rec.__ab === "string" && Object.keys(rec).length === 1) {
            const b = Buffer.from(rec.__ab, "base64");
            return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        }
        if (typeof rec.__dt === "string" && Object.keys(rec).length === 1) {
            return new Date(rec.__dt);
        }
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rec)) out[k] = decodeVal(v);
        return out;
    }
    return val;
}

async function hydrateIdbFromFile(storeName: string, filePath: string): Promise<void> {
    if (!existsSync(filePath)) return;
    let snap: SerializedIdbSnapshot;
    try {
        snap = JSON.parse(await readFile(filePath, "utf8")) as SerializedIdbSnapshot;
    } catch {
        return;
    }
    if (!snap || !Number.isInteger(snap.version) || !Array.isArray(snap.stores)) return;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(storeName, snap.version);
        req.onupgradeneeded = () => {
            const upgradeDb = req.result;
            for (const st of snap.stores) {
                if (!upgradeDb.objectStoreNames.contains(st.name)) {
                    const os = upgradeDb.createObjectStore(st.name, {
                        ...(st.keyPath !== null ? { keyPath: st.keyPath } : {}),
                        autoIncrement: st.autoIncrement,
                    });
                    for (const idx of st.indexes) {
                        os.createIndex(idx.name, idx.keyPath, {
                            unique: idx.unique,
                            multiEntry: idx.multiEntry,
                        });
                    }
                }
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
    });
    try {
        const names = snap.stores.map((s) => s.name).filter((n) => db.objectStoreNames.contains(n));
        if (names.length > 0) {
            const tx = db.transaction(names, "readwrite");
            for (const st of snap.stores) {
                if (!db.objectStoreNames.contains(st.name)) continue;
                const os = tx.objectStore(st.name);
                for (const [k, v] of st.entries) {
                    const dk = decodeVal(k) as IDBValidKey;
                    const dv = decodeVal(v);
                    if (st.keyPath !== null) os.put(dv);
                    else os.put(dv, dk);
                }
            }
            await new Promise<void>((resolve, reject) => {
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error ?? new Error("IndexedDB hydrate tx failed"));
            });
        }
    } finally {
        db.close();
    }
}

async function persistIdbToFile(storeName: string, filePath: string): Promise<void> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(storeName);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
    });
    try {
        const names = Array.from(db.objectStoreNames);
        if (names.length === 0) return;
        const tx = db.transaction(names, "readonly");
        const stores: SerializedStore[] = [];
        for (const name of names) {
            const os = tx.objectStore(name);
            const indexes: SerializedIndex[] = [];
            for (const idxName of Array.from(os.indexNames)) {
                const idx = os.index(idxName);
                indexes.push({
                    name: idx.name,
                    keyPath: idx.keyPath,
                    unique: idx.unique,
                    multiEntry: idx.multiEntry,
                });
            }
            const entries: [unknown, unknown][] = [];
            await new Promise<void>((resolve, reject) => {
                const curReq = os.openCursor();
                curReq.onsuccess = () => {
                    const cursor = curReq.result;
                    if (!cursor) return resolve();
                    entries.push([encodeVal(cursor.key), encodeVal(cursor.value)]);
                    cursor.continue();
                };
                curReq.onerror = () => reject(curReq.error ?? new Error("Cursor read failed"));
            });
            stores.push({
                name,
                keyPath: os.keyPath,
                autoIncrement: os.autoIncrement,
                indexes,
                entries,
            });
        }
        await mkdir(dirname(filePath), { recursive: true });
        const tmp = `${filePath}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify({ version: db.version, stores }), "utf8");
        await rename(tmp, filePath);
    } finally {
        db.close();
    }
}

export interface MatrixSasEmojiNotice {
    readonly roomId?: string;
    readonly userId: string;
    readonly flowId: string;
    readonly emojis: readonly string[];
}

export type MatrixSasCallback = (notice: MatrixSasEmojiNotice) => Promise<void> | void;

/** Encrypt media bytes per Matrix E2EE attachment spec (v2, AES-256-CTR + SHA-256). */
export function encryptMatrixMediaFile(plaintext: Uint8Array): {
    readonly ciphertext: Uint8Array;
    readonly fileInfo: {
        readonly v: "v2";
        readonly key: {
            readonly kty: "oct";
            readonly key_ops: readonly ["encrypt", "decrypt"];
            readonly alg: "A256CTR";
            readonly k: string;
            readonly ext: true;
        };
        readonly iv: string;
        readonly hashes: { readonly sha256: string };
    };
} {
    const keyBuf = randomBytes(32);
    const ivBuf = Buffer.concat([randomBytes(8), Buffer.alloc(8)]);
    const cipher = createCipheriv("aes-256-ctr", keyBuf, ivBuf);
    const ciphertext = new Uint8Array(Buffer.concat([cipher.update(plaintext), cipher.final()]));
    const sha256 = createHash("sha256").update(ciphertext).digest("base64").replace(/=+$/u, "");
    const k = keyBuf
        .toString("base64")
        .replace(/\+/gu, "-")
        .replace(/\//gu, "_")
        .replace(/=+$/u, "");
    const iv = ivBuf.toString("base64").replace(/=+$/u, "");
    return {
        ciphertext,
        fileInfo: {
            v: "v2",
            key: { kty: "oct", key_ops: ["encrypt", "decrypt"], alg: "A256CTR", k, ext: true },
            iv,
            hashes: { sha256 },
        },
    };
}

/** Decrypt Matrix spec encrypted media attachment (AES-256-CTR + SHA-256 verify). */
export function decryptMatrixMediaFile(
    ciphertext: Uint8Array,
    fileInfo: {
        readonly iv?: string;
        readonly key?: { readonly k?: string };
        readonly hashes?: { readonly sha256?: string };
    },
): Uint8Array | undefined {
    const k = fileInfo.key?.k;
    const iv = fileInfo.iv;
    if (!k || !iv) return undefined;
    if (fileInfo.hashes?.sha256) {
        const expected = Buffer.from(fileInfo.hashes.sha256, "base64");
        const actual = createHash("sha256").update(ciphertext).digest();
        if (expected.length !== actual.length || !expected.equals(actual)) return undefined;
    }
    const keyBuf = Buffer.from(k.replace(/-/gu, "+").replace(/_/gu, "/"), "base64");
    const ivBuf = Buffer.from(iv, "base64");
    if (keyBuf.length !== 32 || ivBuf.length !== 16) return undefined;
    const decipher = createDecipheriv("aes-256-ctr", keyBuf, ivBuf);
    return new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
}

export class MatrixE2eeSession {
    private machine?: OlmMachine;
    private userId?: string;
    private readonly storeName: string;
    private readonly idbName: string;
    private readonly storeFile?: string;
    private readonly notifiedSasFlows = new Set<string>();
    private readonly pendingSas = new Map<string, MatrixPendingVerification>();
    private readonly isAllowedVerifier?: (userId: string) => boolean;
    private saveTimer?: ReturnType<typeof setTimeout>;
    private persistChain: Promise<void> = Promise.resolve();
    private closed = false;

    constructor(
        private readonly botId: string,
        private readonly requestJson: MatrixApiRequestFn,
        cryptoStoreDir?: string,
        isAllowedVerifier?: (userId: string) => boolean,
    ) {
        this.isAllowedVerifier = isAllowedVerifier;
        const safe = botId.replace(/[^a-zA-Z0-9_-]/gu, "_");
        this.storeName = `harness_mx_${safe}`;
        this.idbName = `${this.storeName}::matrix-sdk-crypto`;
        this.storeFile = cryptoStoreDir ? join(cryptoStoreDir, `${safe}.json`) : undefined;
    }

    async init(userId: string, deviceId: string, signal?: AbortSignal): Promise<void> {
        this.userId = userId;
        await initAsync();
        if (this.storeFile) {
            await hydrateIdbFromFile(this.idbName, this.storeFile).catch(() => undefined);
        }
        this.machine = await OlmMachine.initialize(
            new UserId(userId),
            new DeviceId(deviceId),
            this.storeName,
        );
        // Track own user immediately so self-verification (to_device from Element Web) always recognizes own devices.
        await this.machine.updateTrackedUsers([new UserId(userId)]);
        await this.flushOutgoingRequests(signal);
        this.schedulePersist();
    }

    async onSync(
        syncData: Record<string, unknown>,
        signal?: AbortSignal,
        onSasEmoji?: MatrixSasCallback,
    ): Promise<void> {
        if (!this.machine || this.closed) return;
        const toDevice = syncData.to_device as { readonly events?: unknown[] } | undefined;
        const toDeviceEvents = Array.isArray(toDevice?.events) ? toDevice.events : [];
        const verifySenders: string[] = [];
        for (const item of toDeviceEvents) {
            if (!item || typeof item !== "object") continue;
            const ev = item as { readonly type?: unknown; readonly sender?: unknown };
            if (
                typeof ev.type === "string" &&
                ev.type.startsWith("m.key.verification.") &&
                typeof ev.sender === "string"
            ) {
                verifySenders.push(ev.sender);
            }
        }
        const dl = syncData.device_lists as
            { readonly changed?: unknown[]; readonly left?: unknown[] } | undefined;
        const changed = Array.isArray(dl?.changed)
            ? dl.changed.filter((u): u is string => typeof u === "string").map((u) => new UserId(u))
            : [];
        const left = Array.isArray(dl?.left)
            ? dl.left.filter((u): u is string => typeof u === "string").map((u) => new UserId(u))
            : [];
        const otkMap = new Map<string, number>();
        const rawOtk = syncData.device_one_time_keys_count as Record<string, unknown> | undefined;
        if (rawOtk && typeof rawOtk === "object") {
            for (const [k, v] of Object.entries(rawOtk)) {
                if (typeof v === "number") otkMap.set(k, v);
            }
        }
        const fallbackRaw = syncData.device_unused_fallback_key_types;
        const unusedFallback = Array.isArray(fallbackRaw)
            ? new Set(fallbackRaw.filter((x): x is string => typeof x === "string"))
            : undefined;
        if (verifySenders.length > 0) {
            // Ensure sender device keys are queried BEFORE receiveSyncChanges so OlmMachine accepts verification requests.
            await this.machine.updateTrackedUsers(
                Array.from(new Set(verifySenders)).map((u) => new UserId(u)),
            );
            await this.flushOutgoingRequests(signal);
        }
        // receiveSyncChanges consumes DecryptionSettings (__destroy_into_raw), so do NOT free it afterward.
        await this.machine.receiveSyncChanges(
            JSON.stringify(toDeviceEvents),
            new DeviceLists(changed, left),
            otkMap,
            unusedFallback,
            new DecryptionSettings(TrustRequirement.Untrusted),
        );
        await this.flushOutgoingRequests(signal);
        if (verifySenders.length > 0) {
            await this.processVerifications(verifySenders, signal, onSasEmoji);
            await this.flushOutgoingRequests(signal);
        }
        this.schedulePersist();
    }

    async onRoomVerificationEvent(
        roomId: string,
        rawEvent: Record<string, unknown>,
        signal?: AbortSignal,
        onSasEmoji?: MatrixSasCallback,
    ): Promise<void> {
        if (!this.machine || this.closed) return;
        const sender = typeof rawEvent.sender === "string" ? rawEvent.sender : undefined;
        if (sender) {
            await this.machine.updateTrackedUsers([new UserId(sender)]);
            await this.flushOutgoingRequests(signal);
        }
        const eventWithRoom = rawEvent.room_id ? rawEvent : { ...rawEvent, room_id: roomId };
        try {
            await this.machine.receiveVerificationEvent(
                JSON.stringify(eventWithRoom),
                new RoomId(roomId),
            );
        } catch {
            return;
        }
        await this.flushOutgoingRequests(signal);
        if (sender) {
            await this.processVerifications([sender], signal, onSasEmoji);
            await this.flushOutgoingRequests(signal);
        }
        this.schedulePersist();
    }

    private prunePendingSas(): void {
        const cutoff = Date.now() - 10 * 60_000;
        for (const [id, item] of this.pendingSas) {
            if (Date.parse(item.createdAt) < cutoff) this.pendingSas.delete(id);
        }
        while (this.pendingSas.size > 32) {
            const oldest = this.pendingSas.keys().next().value;
            if (!oldest) break;
            this.pendingSas.delete(oldest);
        }
        if (this.notifiedSasFlows.size > 256) this.notifiedSasFlows.clear();
    }

    private async processVerifications(
        userIds: readonly string[],
        signal?: AbortSignal,
        onSasEmoji?: MatrixSasCallback,
    ): Promise<void> {
        if (!this.machine || this.closed) return;
        this.prunePendingSas();
        for (const uid of new Set(userIds)) {
            if (uid !== this.userId && this.isAllowedVerifier && !this.isAllowedVerifier(uid)) {
                continue;
            }
            const requests = this.machine.getVerificationRequests(new UserId(uid));
            try {
                for (const req of requests) {
                    try {
                        const phase = req.phase();
                        if (
                            phase === VerificationRequestPhase.Cancelled ||
                            phase === VerificationRequestPhase.Done
                        ) {
                            this.pendingSas.delete(req.flowId);
                            continue;
                        }
                        if (phase === VerificationRequestPhase.Requested) {
                            const out = req.accept();
                            if (out) {
                                try {
                                    await this.sendOutgoingRequest(out, signal);
                                } finally {
                                    out.free();
                                }
                            }
                        } else if (phase === VerificationRequestPhase.Ready) {
                            const started = await req.startSas();
                            if (started) {
                                const [sas, out] = started;
                                try {
                                    await this.sendOutgoingRequest(out, signal);
                                } finally {
                                    out.free();
                                    sas.free();
                                }
                            }
                        } else if (phase === VerificationRequestPhase.Transitioned) {
                            const ver = req.getVerification();
                            if (ver instanceof Sas) {
                                try {
                                    if (!ver.hasBeenAccepted() && !ver.isCancelled()) {
                                        const acc = ver.accept();
                                        if (acc) {
                                            try {
                                                await this.sendOutgoingRequest(acc, signal);
                                            } finally {
                                                acc.free();
                                            }
                                        }
                                    }
                                    if (
                                        ver.canBePresented() &&
                                        !ver.haveWeConfirmed() &&
                                        !ver.isCancelled()
                                    ) {
                                        const rawEmojis = (ver.emoji() ?? []).map((e) => ({
                                            symbol: e.symbol,
                                            description: e.description,
                                        }));
                                        const emojis = rawEmojis.map(
                                            (e) => `${e.symbol} ${e.description}`,
                                        );
                                        if (
                                            rawEmojis.length > 0 &&
                                            !this.pendingSas.has(ver.flowId)
                                        ) {
                                            this.pendingSas.set(ver.flowId, {
                                                transactionId: ver.flowId,
                                                otherUserId: uid,
                                                ...(ver.otherDeviceId
                                                    ? {
                                                          otherDeviceId:
                                                              ver.otherDeviceId.toString(),
                                                      }
                                                    : {}),
                                                ...(ver.roomId
                                                    ? { roomId: ver.roomId.toString() }
                                                    : {}),
                                                emojis: rawEmojis,
                                                createdAt: new Date().toISOString(),
                                            });
                                        }
                                        if (
                                            onSasEmoji &&
                                            emojis.length > 0 &&
                                            !this.notifiedSasFlows.has(ver.flowId)
                                        ) {
                                            this.notifiedSasFlows.add(ver.flowId);
                                            await onSasEmoji({
                                                ...(ver.roomId
                                                    ? { roomId: ver.roomId.toString() }
                                                    : {}),
                                                userId: uid,
                                                flowId: ver.flowId,
                                                emojis,
                                            });
                                        }
                                        this.schedulePersist();
                                    } else if (ver.isDone() || ver.isCancelled()) {
                                        this.pendingSas.delete(ver.flowId);
                                    }
                                } finally {
                                    ver.free();
                                }
                            } else {
                                (ver as { free?: () => void } | undefined)?.free?.();
                            }
                        }
                    } catch {
                        // Best-effort verification progression
                    }
                }
            } finally {
                for (const req of requests) req.free();
            }
        }
    }

    getPendingVerifications(): readonly MatrixPendingVerification[] {
        this.prunePendingSas();
        return Array.from(this.pendingSas.values());
    }

    async resolveSasVerification(
        transactionId: string,
        accept: boolean,
        signal?: AbortSignal,
    ): Promise<{ readonly ok: boolean; readonly detail: string }> {
        if (!this.machine || this.closed) {
            return { ok: false, detail: "Matrix E2EE session is not active" };
        }
        const pending = this.pendingSas.get(transactionId);
        if (!pending) {
            return { ok: false, detail: `Verification "${transactionId}" not found or expired` };
        }
        const requests = this.machine.getVerificationRequests(new UserId(pending.otherUserId));
        let handled = false;
        try {
            for (const req of requests) {
                const ver = req.getVerification();
                if (ver instanceof Sas) {
                    try {
                        if (ver.flowId === transactionId) {
                            if (accept) {
                                const confirmReqs = await ver.confirm();
                                try {
                                    for (const cr of confirmReqs) {
                                        await this.sendOutgoingRequest(cr, signal);
                                    }
                                } finally {
                                    for (const cr of confirmReqs) cr.free();
                                }
                            } else {
                                const cancelReq = ver.cancel();
                                if (cancelReq) {
                                    try {
                                        await this.sendOutgoingRequest(cancelReq, signal);
                                    } finally {
                                        cancelReq.free();
                                    }
                                }
                            }
                            handled = true;
                        }
                    } finally {
                        ver.free();
                    }
                } else {
                    (ver as { free?: () => void } | undefined)?.free?.();
                }
            }
        } finally {
            for (const req of requests) req.free();
        }
        this.pendingSas.delete(transactionId);
        if (handled) {
            await this.flushOutgoingRequests(signal);
            this.schedulePersist();
            return {
                ok: true,
                detail: accept ? "Confirmed SAS match" : "Cancelled SAS verification",
            };
        }
        return { ok: false, detail: "Verification session already ended on server" };
    }

    async decryptRoomEvent(
        roomId: string,
        rawEvent: Record<string, unknown>,
    ): Promise<Record<string, unknown> | null> {
        if (!this.machine || this.closed) return null;
        const settings = new DecryptionSettings(TrustRequirement.Untrusted);
        try {
            const decrypted = await this.machine.decryptRoomEvent(
                JSON.stringify(rawEvent),
                new RoomId(roomId),
                settings,
            );
            try {
                const parsed = JSON.parse(decrypted.event) as Record<string, unknown>;
                this.schedulePersist();
                return parsed;
            } finally {
                decrypted.free();
            }
        } catch {
            return null;
        } finally {
            settings.free();
        }
    }

    async encryptRoomEvent(
        roomId: string,
        memberUserIds: readonly string[],
        eventType: string,
        content: Record<string, unknown>,
        signal?: AbortSignal,
    ): Promise<Record<string, unknown>> {
        if (!this.machine || this.closed) {
            throw new Error("Matrix E2EE machine is not initialized");
        }
        const uids = () => memberUserIds.map((u) => new UserId(u));
        await this.machine.updateTrackedUsers(uids());
        await this.flushOutgoingRequests(signal);

        const claim = await this.machine.getMissingSessions(uids());
        if (claim) {
            try {
                await this.sendOutgoingRequest(claim, signal);
            } finally {
                claim.free();
            }
        }
        const settings = new EncryptionSettings();
        try {
            const shareReqs = await this.machine.shareRoomKey(new RoomId(roomId), uids(), settings);
            try {
                for (const req of shareReqs) {
                    await this.sendOutgoingRequest(req, signal);
                }
            } finally {
                for (const req of shareReqs) req.free();
            }
        } finally {
            settings.free();
        }
        const encryptedJson = await this.machine.encryptRoomEvent(
            new RoomId(roomId),
            eventType,
            JSON.stringify(content),
        );
        this.schedulePersist();
        return JSON.parse(encryptedJson) as Record<string, unknown>;
    }

    async flushOutgoingRequests(signal?: AbortSignal): Promise<void> {
        if (!this.machine || this.closed) return;
        const requests = await this.machine.outgoingRequests();
        for (const req of requests) {
            try {
                await this.sendOutgoingRequest(req, signal);
            } finally {
                (req as { free?: () => void }).free?.();
            }
        }
    }

    async close(): Promise<void> {
        this.closed = true;
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = undefined;
        }
        await this.persistNow();
        this.machine?.free();
        this.machine = undefined;
    }

    private async sendOutgoingRequest(
        req: OutgoingRequest | OutgoingVerificationRequest,
        signal?: AbortSignal,
    ): Promise<void> {
        if (!this.machine) return;
        let method: "POST" | "PUT" = "POST";
        let path: string | undefined;
        const body = JSON.parse(req.body) as unknown;
        switch (req.type) {
            case RequestType.KeysUpload:
                path = "/_matrix/client/v3/keys/upload";
                break;
            case RequestType.KeysQuery:
                path = "/_matrix/client/v3/keys/query";
                break;
            case RequestType.KeysClaim:
                path = "/_matrix/client/v3/keys/claim";
                break;
            case RequestType.ToDevice: {
                const td = req as { readonly event_type: string; readonly txn_id: string };
                method = "PUT";
                path = `/_matrix/client/v3/sendToDevice/${encodeURIComponent(td.event_type)}/${encodeURIComponent(td.txn_id)}`;
                break;
            }
            case RequestType.SignatureUpload:
                path = "/_matrix/client/v3/keys/signatures/upload";
                break;
            case RequestType.RoomMessage: {
                const rm = req as {
                    readonly room_id: string;
                    readonly event_type: string;
                    readonly txn_id: string;
                };
                method = "PUT";
                path = `/_matrix/client/v3/rooms/${encodeURIComponent(rm.room_id)}/send/${encodeURIComponent(rm.event_type)}/${encodeURIComponent(rm.txn_id)}`;
                break;
            }
            default:
                return;
        }
        const res = await this.requestJson(method, path, body, signal);
        if (res.ok && req.id) {
            await this.machine
                .markRequestAsSent(req.id, req.type, JSON.stringify(res.data ?? {}))
                .catch(() => undefined);
        }
    }

    private schedulePersist(): void {
        if (!this.storeFile || this.closed || this.saveTimer) return;
        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined;
            void this.persistNow();
        }, 500);
        this.saveTimer.unref?.();
    }

    private persistNow(): Promise<void> {
        if (!this.storeFile) return Promise.resolve();
        const target = this.storeFile;
        this.persistChain = this.persistChain
            .then(() => persistIdbToFile(this.idbName, target))
            .catch(() => undefined);
        return this.persistChain;
    }
}
