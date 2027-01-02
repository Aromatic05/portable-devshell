import { randomUUID } from "node:crypto";

import {
    compactObject,
    type DiscoveredChat,
    type MatrixE2eeStatus,
} from "@portable-devshell/harness-contracts";

import { chunkMarkdownFenceSafe } from "../formatting/FenceSafeChunker.js";
import { formatForPlatform } from "../formatting/MarkdownFormatter.js";
import {
    decryptMatrixMediaFile,
    encryptMatrixMediaFile,
    MatrixE2eeSession,
    type MatrixSasEmojiNotice,
} from "./MatrixE2ee.js";
import {
    readResponseBytesCapped,
    type AdapterCapabilities,
    type ChannelAdapter,
    type InboundAttachment,
    type InboundEnvelope,
    type OutboundPayload,
    type OutboundSendResult,
} from "./ChannelAdapter.js";

export const MATRIX_CAPABILITIES: AdapterCapabilities = {
    supportsTopics: true,
    supportsStreamingEdit: true,
    supportsButtons: false,
    supportsReactions: true,
    supportsAttachments: true,
    supportsTyping: true,
    typingIntervalMs: 20_000,
    maxMessageLength: 16_384,
    formatMode: "matrix_html",
};

const DEFAULT_SYNC_TIMEOUT_MS = 30_000;
const DEFAULT_HTTP_TIMEOUT_MS = 40_000;
const DEFAULT_BACKFILL_LIMIT = 50;
const MAX_BACKFILL_PAGES = 3;
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 60_000;

export type MatrixFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface MatrixAdapterOptions {
    readonly botId: string;
    readonly homeserverUrl: string;
    readonly accessToken: string;
    readonly userId?: string;
    readonly deviceId?: string;
    readonly cryptoStoreDir?: string;
    readonly enableE2ee?: boolean;
    readonly autoJoinInvites?: boolean;
    readonly initialSince?: string;
    readonly processInitialSync?: boolean;
    readonly syncTimeoutMs?: number;
    readonly maxBackfillLimit?: number;
    readonly fetchImpl?: MatrixFetchLike;
    readonly now?: () => number;
    readonly onInbound: (envelope: InboundEnvelope) => Promise<void> | void;
    readonly onSyncCursor?: (nextBatch: string) => Promise<void> | void;
    readonly isAllowedVerifier?: (userId: string) => boolean;
    readonly onError?: (error: unknown, context: string) => void;
}

interface ParsedMxcUrl {
    readonly serverName: string;
    readonly mediaId: string;
}

/** MX-1: Never lowercase serverName or mediaId; reject traversal segments. */
function parseMxcUrl(mxc: string): ParsedMxcUrl | null {
    if (!mxc.startsWith("mxc://")) return null;
    const rest = mxc.slice(6);
    const slash = rest.indexOf("/");
    if (slash <= 0 || slash === rest.length - 1) return null;
    const serverName = rest.slice(0, slash);
    const mediaId = rest.slice(slash + 1);
    if (
        mediaId.includes("/") ||
        serverName === "." ||
        serverName === ".." ||
        mediaId === "." ||
        mediaId === ".." ||
        /[\s?#\\]/u.test(serverName) ||
        /[\s?#\\]/u.test(mediaId)
    ) {
        return null;
    }
    return { serverName, mediaId };
}

/** MX-5: Prefer HTTP Retry-After header; fall back to legacy JSON retry_after_ms. */
function parseMatrixRetryAfterMs(
    headers: Headers,
    body?: unknown,
    nowMs = Date.now(),
): number | undefined {
    const header = headers.get("retry-after")?.trim();
    if (header) {
        const secs = Number(header);
        if (Number.isFinite(secs) && secs >= 0) {
            return Math.min(120_000, Math.max(500, Math.ceil(secs * 1000)));
        }
        const dateMs = Date.parse(header);
        if (Number.isFinite(dateMs)) {
            return Math.min(120_000, Math.max(500, dateMs - nowMs));
        }
    }
    if (body && typeof body === "object" && "retry_after_ms" in body) {
        const ms = Number((body as { retry_after_ms?: unknown }).retry_after_ms);
        if (Number.isFinite(ms) && ms >= 0) {
            return Math.min(120_000, Math.max(500, Math.ceil(ms)));
        }
    }
    return undefined;
}

function asRec(val: unknown): Record<string, unknown> | undefined {
    return val && typeof val === "object" && !Array.isArray(val)
        ? (val as Record<string, unknown>)
        : undefined;
}

function extractMatrixAttachments(content: Record<string, unknown>): readonly InboundAttachment[] {
    const msgtype = typeof content.msgtype === "string" ? content.msgtype : "";
    const encFile = asRec(content.file);
    const url =
        typeof content.url === "string"
            ? content.url
            : typeof encFile?.url === "string"
              ? encFile.url
              : undefined;
    if (!url || !url.startsWith("mxc://")) return [];
    const kindMap: Record<string, InboundAttachment["kind"]> = {
        "m.image": "image",
        "m.audio": "audio",
        "m.video": "video",
        "m.file": "file",
    };
    const kind = kindMap[msgtype];
    if (!kind) return [];
    const info = asRec(content.info);
    const parsed = parseMxcUrl(url);
    return [
        compactObject({
            kind,
            url,
            mediaId: parsed ? `${parsed.serverName}/${parsed.mediaId}` : undefined,
            fileId: encFile ? JSON.stringify(encFile) : undefined,
            fileName:
                typeof content.filename === "string"
                    ? content.filename
                    : typeof content.body === "string"
                      ? content.body
                      : undefined,
            mimeType: typeof info?.mimetype === "string" ? info.mimetype : undefined,
            sizeBytes: typeof info?.size === "number" ? info.size : undefined,
        }) as InboundAttachment,
    ];
}

function isMatrixMentioned(content: Record<string, unknown>, userId?: string): boolean {
    if (!userId) return false;
    const mentions = asRec(content["m.mentions"]);
    if (Array.isArray(mentions?.user_ids) && mentions.user_ids.includes(userId)) {
        return true;
    }
    const body = typeof content.body === "string" ? content.body : "";
    const formatted = typeof content.formatted_body === "string" ? content.formatted_body : "";
    if (body.includes(userId) || formatted.includes(userId)) return true;
    const localpart = userId.startsWith("@") ? userId.slice(1).split(":")[0] : undefined;
    if (!localpart) return false;
    const escaped = localpart.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return new RegExp(`(?:^|[\\s([{"'.,:;!?])@${escaped}(?=$|[\\s)\\]}"'.,:;!?])`, "u").test(body);
}

export class MatrixAdapter implements ChannelAdapter {
    readonly botId: string;
    readonly platform = "matrix" as const;
    readonly capabilities = MATRIX_CAPABILITIES;

    private baseUrl: string;
    private wellKnownChecked = false;
    private readonly accessToken: string;
    private readonly fetchImpl: MatrixFetchLike;
    private readonly nowFn: () => number;
    private readonly syncTimeoutMs: number;
    private readonly maxBackfillLimit: number;
    private readonly processInitialSync: boolean;
    private readonly onInbound: MatrixAdapterOptions["onInbound"];
    private readonly onSyncCursor?: MatrixAdapterOptions["onSyncCursor"];
    private readonly isAllowedVerifier?: MatrixAdapterOptions["isAllowedVerifier"];
    private readonly onError?: MatrixAdapterOptions["onError"];
    private readonly cryptoStoreDir?: string;
    private readonly enableE2ee: boolean;
    private readonly autoJoinInvites: boolean;

    private userId?: string;
    private deviceId?: string;
    private since?: string;
    private stopped = false;
    private running = false;
    private abortCtrl?: AbortController;
    private syncLoop?: Promise<void>;
    private e2ee?: MatrixE2eeSession;
    private readonly directRoomIds = new Set<string>();
    private readonly encryptedRooms = new Set<string>();
    private readonly roomMembers = new Map<string, Set<string>>();
    private readonly roomNames = new Map<string, string>();
    private readonly memberNames = new Map<string, string>();

    constructor(options: MatrixAdapterOptions) {
        this.botId = options.botId;
        this.baseUrl = options.homeserverUrl.replace(/\/+$/u, "");
        this.accessToken = options.accessToken;
        this.userId = options.userId;
        this.deviceId = options.deviceId;
        this.cryptoStoreDir = options.cryptoStoreDir;
        this.enableE2ee = options.enableE2ee !== false;
        this.autoJoinInvites = options.autoJoinInvites !== false;
        this.since = options.initialSince;
        this.processInitialSync = options.processInitialSync ?? false;
        this.syncTimeoutMs = options.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
        this.maxBackfillLimit = options.maxBackfillLimit ?? DEFAULT_BACKFILL_LIMIT;
        this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
        this.nowFn = options.now ?? (() => Date.now());
        this.onInbound = options.onInbound;
        this.onSyncCursor = options.onSyncCursor;
        this.isAllowedVerifier = options.isAllowedVerifier;
        this.onError = options.onError;
    }

    private async tryResolveWellKnown(signal?: AbortSignal): Promise<boolean> {
        if (this.wellKnownChecked) return false;
        this.wellKnownChecked = true;
        try {
            const res = await this.fetchImpl(`${this.baseUrl}/.well-known/matrix/client`, {
                method: "GET",
                headers: { Accept: "application/json" },
                signal: signal ?? AbortSignal.timeout(5_000),
            });
            if (!res.ok) return false;
            const hs = asRec(asRec(await res.json())?.["m.homeserver"]);
            const discovered = typeof hs?.base_url === "string" ? hs.base_url.trim() : "";
            if (discovered && /^https?:\/\//iu.test(discovered)) {
                const next = discovered.replace(/\/+$/u, "");
                if (next !== this.baseUrl) {
                    this.baseUrl = next;
                    return true;
                }
            }
        } catch {
            // Keep configured homeserverUrl when .well-known is absent.
        }
        return false;
    }

    async whoami(
        signal?: AbortSignal,
    ): Promise<{ readonly userId: string; readonly deviceId?: string }> {
        const res = await this.requestJson<{ user_id?: string; device_id?: string }>(
            "GET",
            "/_matrix/client/v3/account/whoami",
            undefined,
            signal,
        );
        if (!res.ok || !res.data?.user_id) {
            throw new Error(res.errorMessage ?? `Matrix whoami failed (HTTP ${res.status})`);
        }
        this.userId = res.data.user_id;
        if (res.data.device_id) this.deviceId = res.data.device_id;
        return compactObject({
            userId: res.data.user_id,
            deviceId: res.data.device_id,
        }) as { readonly userId: string; readonly deviceId?: string };
    }

    async start(): Promise<void> {
        if (this.running) return;
        this.stopped = false;
        this.running = true;
        this.abortCtrl = new AbortController();
        const signal = this.abortCtrl.signal;

        if (!this.userId || !this.deviceId) {
            await this.whoami(signal);
        }
        if (this.enableE2ee && this.userId && this.deviceId && !this.e2ee) {
            try {
                const session = new MatrixE2eeSession(
                    this.botId,
                    (m, p, b, s) => this.requestJson(m, p, b, s),
                    this.cryptoStoreDir,
                    this.isAllowedVerifier,
                );
                await session.init(this.userId, this.deviceId, signal);
                this.e2ee = session;
            } catch (err) {
                this.onError?.(err, `matrix:e2ee_init:${this.botId}`);
            }
        }

        this.syncLoop = this.runSyncLoop(signal).finally(() => {
            this.running = false;
        });
    }

    async stop(): Promise<void> {
        this.stopped = true;
        this.abortCtrl?.abort();
        await this.syncLoop?.catch(() => undefined);
        await this.e2ee?.close().catch(() => undefined);
        this.e2ee = undefined;
        this.running = false;
    }

    /** MX-5: Deterministic txnId per (operationId, chunkIndex) guarantees idempotent retries. */
    async send(payload: OutboundPayload): Promise<OutboundSendResult> {
        const chunks = payload.formattedText
            ? [payload.text]
            : chunkMarkdownFenceSafe(payload.text, this.capabilities.maxMessageLength);
        const relatesTo = payload.topicId
            ? {
                  rel_type: "m.thread",
                  event_id: payload.topicId,
                  is_falling_back: true,
                  "m.in_reply_to": { event_id: payload.replyToMessageId ?? payload.topicId },
              }
            : payload.replyToMessageId
              ? { "m.in_reply_to": { event_id: payload.replyToMessageId } }
              : undefined;

        let lastEventId: string | undefined;
        for (let i = 0; i < chunks.length; i++) {
            const chunk = chunks[i]!;
            const txnId =
                chunks.length === 1
                    ? `${payload.operationId}_${payload.chunkIndex}`
                    : `${payload.operationId}_${payload.chunkIndex}_${i}`;
            const formatted =
                i === 0 && payload.formattedText
                    ? payload.formattedText
                    : formatForPlatform(chunk, "matrix_html");
            const body: Record<string, unknown> = {
                msgtype: "m.text",
                body: formatForPlatform(chunk, "plain"),
                format: "org.matrix.custom.html",
                formatted_body: formatted,
                ...(i === 0 && relatesTo ? { "m.relates_to": relatesTo } : {}),
            };
            const result = this.toSendResult(
                await this.sendRoomEvent(payload.externalChatId, "m.room.message", body, txnId),
            );
            if (result.status !== "delivered") {
                return lastEventId ? { ...result, platformMessageId: lastEventId } : result;
            }
            if (result.platformMessageId) lastEventId = result.platformMessageId;
        }
        return compactObject({
            status: "delivered",
            platformMessageId: lastEventId,
        }) as OutboundSendResult;
    }

    async reconcileUncertain(payload: OutboundPayload): Promise<OutboundSendResult | null> {
        // Matrix PUT /send/m.room.message/{txnId} is idempotent on the homeserver.
        return this.send(payload);
    }

    async react(target: {
        readonly externalChatId: string;
        readonly topicId: string;
        readonly messageId: string;
        readonly emoji: string;
    }): Promise<void> {
        const txnId = `react_${target.messageId}_${this.nowFn()}`;
        const path = `/_matrix/client/v3/rooms/${encodeURIComponent(target.externalChatId)}/send/m.reaction/${encodeURIComponent(txnId)}`;
        const res = await this.requestJson("PUT", path, {
            "m.relates_to": {
                rel_type: "m.annotation",
                event_id: target.messageId,
                key: target.emoji,
            },
        });
        if (!res.ok) {
            throw new Error(res.errorMessage ?? `Matrix react failed (HTTP ${res.status})`);
        }
    }

    async sendReadReceipt(roomId: string, eventId: string): Promise<void> {
        if (!roomId || !eventId) return;
        const path = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(eventId)}`;
        await this.requestJson("POST", path, {}).catch(() => undefined);
    }

    async sendTyping(roomId: string, typing: boolean, timeoutMs = 20_000): Promise<void> {
        if (!this.userId) return;
        const path = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(this.userId)}`;
        await this.requestJson(
            "PUT",
            path,
            typing ? { typing: true, timeout: timeoutMs } : { typing: false },
        );
    }

    async downloadMedia(
        mxcUrl: string,
        encryptedFileJson?: string,
        maxBytes = 15 * 1024 * 1024,
    ): Promise<Uint8Array | undefined> {
        const parsed = parseMxcUrl(mxcUrl);
        if (!parsed) return undefined;
        const paths = [
            `/_matrix/client/v1/media/download/${encodeURIComponent(parsed.serverName)}/${encodeURIComponent(parsed.mediaId)}`,
            `/_matrix/media/v3/download/${encodeURIComponent(parsed.serverName)}/${encodeURIComponent(parsed.mediaId)}`,
        ];
        let rawBytes: Uint8Array | undefined;
        for (const p of paths) {
            try {
                const res = await this.fetchImpl(`${this.baseUrl}${p}`, {
                    method: "GET",
                    headers: { authorization: `Bearer ${this.accessToken}` },
                    redirect: "manual",
                    signal: AbortSignal.timeout(30_000),
                });
                if (!res.ok) continue;
                const buf = await readResponseBytesCapped(res, maxBytes);
                if (buf) {
                    rawBytes = buf;
                    break;
                }
            } catch {
                // try next media endpoint
            }
        }
        if (!rawBytes) return undefined;
        if (encryptedFileJson) {
            try {
                const fileInfo = JSON.parse(encryptedFileJson) as {
                    readonly iv?: string;
                    readonly key?: { readonly k?: string };
                    readonly hashes?: { readonly sha256?: string };
                };
                return decryptMatrixMediaFile(rawBytes, fileInfo);
            } catch {
                return undefined;
            }
        }
        return rawBytes;
    }

    async sendMedia(input: {
        readonly externalChatId: string;
        readonly topicId?: string;
        readonly file: {
            readonly data: Uint8Array;
            readonly fileName: string;
            readonly mimeType: string;
        };
        readonly caption?: string;
        readonly replyToMessageId?: string;
        readonly operationId: string;
    }): Promise<OutboundSendResult> {
        const encryptedRoom = Boolean(
            this.e2ee && (await this.isRoomEncrypted(input.externalChatId)),
        );
        const enc = encryptedRoom ? encryptMatrixMediaFile(input.file.data) : undefined;
        const uploadBytes = enc ? enc.ciphertext : input.file.data;
        const uploadContentType = enc
            ? "application/octet-stream"
            : input.file.mimeType || "application/octet-stream";
        const uploadRes = await this.fetchImpl(
            `${this.baseUrl}/_matrix/media/v3/upload?filename=${encodeURIComponent(input.file.fileName)}`,
            {
                method: "POST",
                headers: {
                    authorization: `Bearer ${this.accessToken}`,
                    "content-type": uploadContentType,
                },
                body: Buffer.from(uploadBytes),
                redirect: "manual",
                signal: AbortSignal.timeout(30_000),
            },
        );
        const uploadJson = (await uploadRes.json().catch(() => undefined)) as
            { readonly content_uri?: string; readonly error?: string } | undefined;
        if (!uploadRes.ok || !uploadJson?.content_uri) {
            return {
                status: "failed",
                errorCode: `http_${uploadRes.status}`,
                errorMessage:
                    uploadJson?.error ?? `Matrix media upload failed (HTTP ${uploadRes.status})`,
            };
        }
        const msgtype = input.file.mimeType.startsWith("image/")
            ? "m.image"
            : input.file.mimeType.startsWith("audio/")
              ? "m.audio"
              : input.file.mimeType.startsWith("video/")
                ? "m.video"
                : "m.file";
        const relatesTo = input.topicId
            ? {
                  rel_type: "m.thread",
                  event_id: input.topicId,
                  is_falling_back: true,
                  "m.in_reply_to": { event_id: input.replyToMessageId || input.topicId },
              }
            : input.replyToMessageId
              ? { "m.in_reply_to": { event_id: input.replyToMessageId } }
              : undefined;
        const body: Record<string, unknown> = {
            msgtype,
            body: input.caption?.trim() || input.file.fileName,
            filename: input.file.fileName,
            ...(enc
                ? { file: { ...enc.fileInfo, url: uploadJson.content_uri } }
                : { url: uploadJson.content_uri }),
            info: {
                mimetype: input.file.mimeType || "application/octet-stream",
                size: input.file.data.byteLength,
            },
            ...(relatesTo ? { "m.relates_to": relatesTo } : {}),
        };
        const res = await this.sendRoomEvent(
            input.externalChatId,
            "m.room.message",
            body,
            `${input.operationId}_media`,
        );
        return this.toSendResult(res);
    }

    async editMessage(target: {
        readonly externalChatId: string;
        readonly topicId: string;
        readonly messageId: string;
        readonly text: string;
        readonly formattedText?: string;
    }): Promise<void> {
        const html = target.formattedText ?? formatForPlatform(target.text, "matrix_html");
        const body: Record<string, unknown> = {
            msgtype: "m.text",
            body: `* ${target.text}`,
            "m.new_content": {
                msgtype: "m.text",
                body: target.text,
                format: "org.matrix.custom.html",
                formatted_body: html,
            },
            "m.relates_to": {
                rel_type: "m.replace",
                event_id: target.messageId,
            },
        };
        await this.sendRoomEvent(
            target.externalChatId,
            "m.room.message",
            body,
            `edit_${randomUUID().slice(0, 12)}`,
        );
    }

    /**
     * Resolve the peer `@user:server` of a 1-on-1 Matrix DM room when known from room state.
     */
    getDirectPeer(roomId: string): string | undefined {
        const members = this.roomMembers.get(roomId);
        if (!members || members.size === 0 || members.size > 2) return undefined;
        for (const m of members) {
            if (!this.userId || m !== this.userId) return m;
        }
        return undefined;
    }

    async listChats(): Promise<readonly DiscoveredChat[]> {
        const roomIds = new Set<string>([
            ...this.roomNames.keys(),
            ...this.roomMembers.keys(),
            ...this.directRoomIds,
            ...this.encryptedRooms,
        ]);
        const joinedRes = await this.requestJson<{ readonly joined_rooms?: readonly string[] }>(
            "GET",
            "/_matrix/client/v3/joined_rooms",
        ).catch(() => undefined);
        if (joinedRes?.ok && Array.isArray(joinedRes.data?.joined_rooms)) {
            for (const rid of joinedRes.data.joined_rooms) roomIds.add(rid);
        }
        const out: DiscoveredChat[] = [];
        for (const rid of roomIds) {
            const members = this.roomMembers.get(rid);
            const memberCount = members?.size;
            const isDm =
                this.directRoomIds.has(rid) ||
                (memberCount !== undefined && memberCount > 0 && memberCount <= 2);
            out.push(
                compactObject({
                    chatType: isDm ? ("dm" as const) : ("room" as const),
                    externalChatId: rid,
                    title: this.roomNames.get(rid) || rid,
                    memberCount,
                    encrypted: this.encryptedRooms.has(rid),
                }) as DiscoveredChat,
            );
        }
        return out;
    }

    getE2eeStatus(): MatrixE2eeStatus {
        return compactObject({
            botId: this.botId,
            enabled: this.enableE2ee,
            ready: Boolean(this.e2ee),
            userId: this.userId,
            deviceId: this.deviceId,
            encryptedRoomCount: this.encryptedRooms.size,
            pendingVerifications: this.e2ee?.getPendingVerifications() ?? [],
        }) as MatrixE2eeStatus;
    }

    async resolveSasVerification(
        transactionId: string,
        accept: boolean,
    ): Promise<{ readonly ok: boolean; readonly detail: string }> {
        if (!this.e2ee) return { ok: false, detail: "Matrix E2EE is not enabled or not ready" };
        return this.e2ee.resolveSasVerification(transactionId, accept);
    }

    private async isRoomEncrypted(roomId: string): Promise<boolean> {
        if (this.encryptedRooms.has(roomId)) return true;
        const res = await this.requestJson<Record<string, unknown>>(
            "GET",
            `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.encryption`,
        );
        if (res.ok && typeof res.data?.algorithm === "string") {
            this.encryptedRooms.add(roomId);
            return true;
        }
        return false;
    }

    private async getRoomMemberIds(roomId: string): Promise<readonly string[]> {
        const cached = this.roomMembers.get(roomId);
        if (cached && cached.size > 0) return Array.from(cached);
        const res = await this.requestJson<{ readonly joined?: Record<string, unknown> }>(
            "GET",
            `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/joined_members`,
        );
        const ids = res.ok && res.data?.joined ? Object.keys(res.data.joined) : [];
        if (ids.length > 0) this.roomMembers.set(roomId, new Set(ids));
        return ids;
    }

    private async sendRoomEvent(
        roomId: string,
        eventType: string,
        content: Record<string, unknown>,
        txnId: string,
    ) {
        let outType = eventType;
        let outBody = content;
        if (this.e2ee && (await this.isRoomEncrypted(roomId))) {
            const members = await this.getRoomMemberIds(roomId);
            outBody = await this.e2ee.encryptRoomEvent(roomId, members, eventType, content);
            outType = "m.room.encrypted";
        }
        const path = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/${encodeURIComponent(outType)}/${encodeURIComponent(txnId)}`;
        return this.requestJson<{ event_id?: string }>("PUT", path, outBody);
    }

    private async runSyncLoop(signal: AbortSignal): Promise<void> {
        let retryMs = RETRY_BASE_MS;
        while (!this.stopped && !signal.aborted) {
            const qs = new URLSearchParams({ timeout: String(this.syncTimeoutMs) });
            if (this.since) qs.set("since", this.since);

            const res = await this.requestJson<Record<string, unknown>>(
                "GET",
                `/_matrix/client/v3/sync?${qs.toString()}`,
                undefined,
                signal,
                this.syncTimeoutMs + 15_000,
            );
            if (this.stopped || signal.aborted) break;

            if (!res.ok) {
                if (res.errcode === "M_UNKNOWN_TOKEN") {
                    this.onError?.(
                        new Error(res.errorMessage ?? "Matrix access token invalid"),
                        `matrix:auth:${this.botId}`,
                    );
                    break;
                }
                if (
                    res.status === 400 &&
                    this.since &&
                    (res.errcode === "M_INVALID_PARAM" || res.errcode === "M_UNKNOWN")
                ) {
                    this.onError?.(
                        new Error(res.errorMessage ?? "Matrix sync cursor invalid or expired"),
                        `matrix:cursor_invalid:${this.botId}`,
                    );
                    break;
                }
                this.onError?.(
                    new Error(res.errorMessage ?? `Matrix sync failed (HTTP ${res.status})`),
                    `matrix:sync:${this.botId}`,
                );
                const delay = res.retryAfterMs ?? retryMs;
                await this.sleepAbortable(delay, signal);
                retryMs = Math.min(RETRY_MAX_MS, retryMs * 2);
                continue;
            }

            retryMs = RETRY_BASE_MS;
            const data = res.data ?? {};
            this.updateDirectRooms(data);
            await this.e2ee
                ?.onSync(data, signal, (n) => this.handleSasEmojiNotice(n))
                .catch((err) => {
                    this.onError?.(err, `matrix:e2ee_sync:${this.botId}`);
                });
            const nextBatch = typeof data.next_batch === "string" ? data.next_batch : undefined;
            const isColdStart = !this.since;

            try {
                if (this.autoJoinInvites) {
                    await this.joinInvitedRooms(data, signal);
                }
                if (!isColdStart || this.processInitialSync) {
                    await this.processJoinedRooms(data, isColdStart, signal);
                } else {
                    this.scanRoomEncryptionState(data);
                }
                if (nextBatch) {
                    this.since = nextBatch;
                    await this.onSyncCursor?.(nextBatch);
                }
            } catch (err) {
                this.onError?.(err, `matrix:process:${this.botId}`);
                await this.sleepAbortable(retryMs, signal);
                retryMs = Math.min(RETRY_MAX_MS, retryMs * 2);
            }
        }
    }

    private updateDirectRooms(syncData: Record<string, unknown>): void {
        const acct = asRec(syncData.account_data);
        const events = Array.isArray(acct?.events) ? acct.events : [];
        for (const rawEv of events) {
            const ev = asRec(rawEv);
            if (!ev || ev.type !== "m.direct") continue;
            const content = asRec(ev.content);
            if (!content) continue;
            this.directRoomIds.clear();
            for (const val of Object.values(content)) {
                if (!Array.isArray(val)) continue;
                for (const rid of val) {
                    if (typeof rid === "string" && rid) this.directRoomIds.add(rid);
                }
            }
        }
    }

    private async isDirectRoom(
        roomId: string,
        room: Record<string, unknown> | undefined,
    ): Promise<boolean> {
        const cached = this.roomMembers.get(roomId);
        if (cached && cached.size > 2) {
            this.directRoomIds.delete(roomId);
            return false;
        }
        if (this.directRoomIds.has(roomId)) return true;
        const summary = asRec(room?.summary);
        const joinedCount = summary?.["m.joined_member_count"];
        const invitedCount = summary?.["m.invited_member_count"];
        if (typeof joinedCount === "number") {
            const total = joinedCount + (typeof invitedCount === "number" ? invitedCount : 0);
            if (total <= 2) {
                this.directRoomIds.add(roomId);
                return true;
            }
            return false;
        }
        if (cached && cached.size > 0 && cached.size <= 2) {
            this.directRoomIds.add(roomId);
            return true;
        }
        const members = await this.getRoomMemberIds(roomId).catch(() => [] as readonly string[]);
        if (members.length > 0 && members.length <= 2) {
            this.directRoomIds.add(roomId);
            return true;
        }
        return false;
    }

    private async joinInvitedRooms(
        syncData: Record<string, unknown>,
        signal: AbortSignal,
    ): Promise<void> {
        const rooms = asRec(syncData.rooms);
        const invited = asRec(rooms?.invite);
        if (!invited) return;
        for (const [roomId, rawInvite] of Object.entries(invited)) {
            const inviteEvents = Array.isArray(asRec(asRec(rawInvite)?.invite_state)?.events)
                ? (asRec(asRec(rawInvite)?.invite_state)?.events as unknown[])
                : [];
            this.trackRoomStateEvents(roomId, inviteEvents);
            const res = await this.requestJson(
                "POST",
                `/_matrix/client/v3/join/${encodeURIComponent(roomId)}`,
                {},
                signal,
            );
            if (!res.ok) {
                this.onError?.(
                    new Error(res.errorMessage ?? `Failed to join invited room ${roomId}`),
                    `matrix:join:${this.botId}:${roomId}`,
                );
            }
        }
    }

    private trackRoomStateEvents(roomId: string, events: readonly unknown[]): void {
        let members = this.roomMembers.get(roomId);
        for (const item of events) {
            const ev = asRec(item);
            if (!ev) continue;
            const content = asRec(ev.content);
            if (ev.type === "m.room.encryption") {
                this.encryptedRooms.add(roomId);
            } else if (ev.type === "m.room.name" && typeof content?.name === "string") {
                const name = content.name.trim();
                if (name) this.roomNames.set(roomId, name);
            } else if (ev.type === "m.room.member" && typeof ev.state_key === "string") {
                if (typeof content?.displayname === "string" && content.displayname.trim()) {
                    this.memberNames.set(ev.state_key, content.displayname.trim());
                }
                if (content?.is_direct === true) {
                    this.directRoomIds.add(roomId);
                }
                const membership = content?.membership;
                if (!members) {
                    members = new Set<string>();
                    this.roomMembers.set(roomId, members);
                }
                if (membership === "join") members.add(ev.state_key);
                else if (membership === "leave" || membership === "ban")
                    members.delete(ev.state_key);
                if (members.size > 2) this.directRoomIds.delete(roomId);
            }
        }
    }

    private scanRoomEncryptionState(syncData: Record<string, unknown>): void {
        const joined = asRec(asRec(syncData.rooms)?.join);
        if (!joined) return;
        for (const [roomId, rawRoom] of Object.entries(joined)) {
            const room = asRec(rawRoom);
            const stateEvents = Array.isArray(asRec(room?.state)?.events)
                ? (asRec(room?.state)?.events as unknown[])
                : [];
            const timelineEvents = Array.isArray(asRec(room?.timeline)?.events)
                ? (asRec(room?.timeline)?.events as unknown[])
                : [];
            this.trackRoomStateEvents(roomId, [...stateEvents, ...timelineEvents]);
        }
    }

    private async processJoinedRooms(
        syncData: Record<string, unknown>,
        isColdStart: boolean,
        signal: AbortSignal,
    ): Promise<void> {
        const rooms = asRec(syncData.rooms);
        const joined = asRec(rooms?.join);
        if (!joined) return;

        for (const [roomId, rawRoom] of Object.entries(joined)) {
            const room = asRec(rawRoom);
            const stateEvents = Array.isArray(asRec(room?.state)?.events)
                ? (asRec(room?.state)?.events as unknown[])
                : [];
            const timeline = asRec(room?.timeline);
            const rawEvents = Array.isArray(timeline?.events) ? timeline.events : [];
            this.trackRoomStateEvents(roomId, [...stateEvents, ...rawEvents]);
            const chatType = (await this.isDirectRoom(roomId, room)) ? "dm" : "room";
            const limited = timeline?.limited === true;
            const prevBatch =
                typeof timeline?.prev_batch === "string" ? timeline.prev_batch : undefined;

            let combined: unknown[] = rawEvents;
            if (!isColdStart && limited && prevBatch) {
                const backfilled = await this.backfillLimitedTimeline(roomId, prevBatch, signal);
                if (backfilled.length > 0) {
                    combined = [...backfilled, ...rawEvents];
                }
            }

            const seenIds = new Set<string>();
            for (const item of combined) {
                const rawEv = asRec(item);
                if (!rawEv) continue;
                const eventId = typeof rawEv.event_id === "string" ? rawEv.event_id : undefined;
                const sender = typeof rawEv.sender === "string" ? rawEv.sender : undefined;
                if (!eventId || !sender) continue;
                // MX-1: Case-sensitive event_id dedup and sender comparison.
                if (seenIds.has(eventId)) continue;
                seenIds.add(eventId);
                if (this.userId && sender === this.userId) continue;

                let ev: Record<string, unknown> = rawEv;
                if (rawEv.type === "m.room.encrypted") {
                    this.encryptedRooms.add(roomId);
                    if (!this.e2ee) continue;
                    const decrypted = await this.e2ee.decryptRoomEvent(roomId, rawEv);
                    if (!decrypted) continue;
                    ev = decrypted;
                }
                if (
                    this.e2ee &&
                    (ev.type?.toString().startsWith("m.key.verification.") ||
                        (ev.type === "m.room.message" &&
                            asRec(ev.content)?.msgtype === "m.key.verification.request"))
                ) {
                    await this.e2ee
                        .onRoomVerificationEvent(roomId, ev, signal, (n) =>
                            this.handleSasEmojiNotice(n),
                        )
                        .catch(() => undefined);
                    continue;
                }
                if (ev.type !== "m.room.message") continue;

                const content = asRec(ev.content);
                if (!content) continue;
                const relates = asRec(content["m.relates_to"]);
                if (relates?.rel_type === "m.replace") continue;

                const topicId =
                    relates?.rel_type === "m.thread" && typeof relates.event_id === "string"
                        ? relates.event_id
                        : "";
                const inReply = asRec(relates?.["m.in_reply_to"]);
                const replyToMessageId =
                    typeof inReply?.event_id === "string" ? inReply.event_id : undefined;
                const attachments = extractMatrixAttachments(content);
                const text = typeof content.body === "string" ? content.body : "";
                if (!text.trim() && attachments.length === 0) continue;

                const envelope: InboundEnvelope = compactObject({
                    platform: "matrix",
                    botId: this.botId,
                    platformEventId: eventId,
                    chatType,
                    externalChatId: roomId,
                    topicId,
                    senderId: sender,
                    senderDisplayName: this.memberNames.get(sender) ?? this.roomNames.get(roomId),
                    messageId: eventId,
                    replyToMessageId,
                    text,
                    attachments: attachments.length > 0 ? attachments : undefined,
                    isMention: isMatrixMentioned(content, this.userId) ? true : undefined,
                    receivedAt:
                        typeof ev.origin_server_ts === "number"
                            ? new Date(ev.origin_server_ts).toISOString()
                            : new Date(this.nowFn()).toISOString(),
                }) as InboundEnvelope;

                await this.onInbound(envelope);
            }
        }
    }

    private async handleSasEmojiNotice(notice: MatrixSasEmojiNotice): Promise<void> {
        if (!notice.roomId || notice.emojis.length === 0) return;
        const msg = [
            "🔐 收到设备验证请求，请核对以下 7 个表情并在 Harness 通道页点「确认匹配」：",
            notice.emojis.join(" · "),
        ].join("\n");
        await this.sendRoomEvent(
            notice.roomId,
            "m.room.message",
            { msgtype: "m.notice", body: msg },
            `sas_${notice.flowId.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 32)}`,
        ).catch(() => undefined);
    }

    /** MX-3: Backfill gap when /sync timeline.limited === true via /rooms/{roomId}/messages. */
    private async backfillLimitedTimeline(
        roomId: string,
        prevBatch: string,
        signal: AbortSignal,
    ): Promise<readonly unknown[]> {
        const collected: unknown[] = [];
        let cursor: string | undefined = prevBatch;
        for (let page = 0; page < MAX_BACKFILL_PAGES && cursor; page++) {
            const currentCursor: string = cursor;
            const qs = new URLSearchParams({
                from: currentCursor,
                dir: "b",
                limit: String(this.maxBackfillLimit),
            });
            const path = `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?${qs.toString()}`;
            const res = await this.requestJson<{ chunk?: unknown[]; end?: string }>(
                "GET",
                path,
                undefined,
                signal,
            );
            if (!res.ok || !Array.isArray(res.data?.chunk)) {
                this.onError?.(
                    new Error(res.errorMessage ?? `Matrix backfill failed (HTTP ${res.status})`),
                    `matrix:backfill:${this.botId}:${roomId}`,
                );
                break;
            }
            if (res.data.chunk.length === 0) break;
            collected.push(...res.data.chunk);
            const nextCursor: string | undefined = res.data.end;
            if (
                res.data.chunk.length < this.maxBackfillLimit ||
                !nextCursor ||
                nextCursor === currentCursor
            ) {
                break;
            }
            cursor = nextCursor;
        }
        // dir=b returns reverse-chronological; reverse back to chronological order.
        return collected.reverse();
    }

    private toSendResult(res: {
        readonly ok: boolean;
        readonly status: number;
        readonly data?: { event_id?: string };
        readonly errcode?: string;
        readonly errorMessage?: string;
        readonly retryAfterMs?: number;
        readonly networkUncertain?: boolean;
    }): OutboundSendResult {
        if (res.ok) {
            return compactObject({
                status: "delivered",
                platformMessageId: res.data?.event_id,
            }) as OutboundSendResult;
        }
        if (res.networkUncertain) {
            return compactObject({
                status: "uncertain",
                errorCode: res.errcode ?? "network_timeout",
                errorMessage: res.errorMessage,
            }) as OutboundSendResult;
        }
        if (res.status === 429 || res.status >= 500) {
            return compactObject({
                status: "retryable",
                retryAfterMs: res.retryAfterMs,
                errorCode: res.errcode ?? `http_${res.status}`,
                errorMessage: res.errorMessage,
            }) as OutboundSendResult;
        }
        return compactObject({
            status: "failed",
            errorCode: res.errcode ?? `http_${res.status}`,
            errorMessage: res.errorMessage,
        }) as OutboundSendResult;
    }

    private async requestJson<T>(
        method: "GET" | "POST" | "PUT",
        path: string,
        body?: unknown,
        signal?: AbortSignal,
        timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
    ): Promise<{
        readonly ok: boolean;
        readonly status: number;
        readonly data?: T;
        readonly errcode?: string;
        readonly errorMessage?: string;
        readonly retryAfterMs?: number;
        readonly networkUncertain?: boolean;
    }> {
        const timeoutSig = AbortSignal.timeout(timeoutMs);
        const sig = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
        try {
            const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
                method,
                headers: {
                    authorization: `Bearer ${this.accessToken}`,
                    ...(body !== undefined ? { "content-type": "application/json" } : {}),
                },
                ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                redirect: "manual",
                signal: sig,
            });
            const json = (await res.json().catch(() => undefined)) as
                (T & { errcode?: string; error?: string }) | undefined;
            if (!res.ok) {
                if (
                    res.status === 404 &&
                    !this.wellKnownChecked &&
                    path.startsWith("/_matrix/") &&
                    (await this.tryResolveWellKnown(signal))
                ) {
                    return this.requestJson<T>(method, path, body, signal, timeoutMs);
                }
                return compactObject({
                    ok: false,
                    status: res.status,
                    errcode: json?.errcode,
                    errorMessage: json?.error ?? `Matrix HTTP ${res.status}`,
                    retryAfterMs: parseMatrixRetryAfterMs(res.headers, json, this.nowFn()),
                }) as {
                    readonly ok: false;
                    readonly status: number;
                    readonly errcode?: string;
                    readonly errorMessage?: string;
                    readonly retryAfterMs?: number;
                };
            }
            return { ok: true, status: res.status, data: json };
        } catch (err) {
            return {
                ok: false,
                status: 0,
                networkUncertain: true,
                errcode: err instanceof Error ? err.name : "network_error",
                errorMessage: err instanceof Error ? err.message : String(err),
            };
        }
    }

    private sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
        return new Promise((resolve) => {
            if (signal.aborted) return resolve();
            const timer = setTimeout(() => {
                signal.removeEventListener("abort", onAbort);
                resolve();
            }, ms);
            const onAbort = () => {
                clearTimeout(timer);
                resolve();
            };
            signal.addEventListener("abort", onAbort, { once: true });
        });
    }
}
