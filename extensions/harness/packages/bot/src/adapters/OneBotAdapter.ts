import { randomUUID, timingSafeEqual } from "node:crypto";

import { compactObject, type DiscoveredChat } from "@portable-devshell/harness-contracts";

import { chunkMarkdownFenceSafe } from "../formatting/FenceSafeChunker.js";
import { formatForPlatform } from "../formatting/MarkdownFormatter.js";
import type {
    AdapterCapabilities,
    ChannelAdapter,
    InboundAttachment,
    InboundEnvelope,
    OutboundPayload,
    OutboundSendResult,
} from "./ChannelAdapter.js";

export const ONEBOT_CAPABILITIES: AdapterCapabilities = {
    supportsTopics: false,
    supportsStreamingEdit: false,
    supportsButtons: false,
    supportsReactions: true,
    supportsAttachments: true,
    supportsTyping: false,
    maxMessageLength: 2_000,
    formatMode: "plain",
};

const DEFAULT_ECHO_TIMEOUT_MS = 15_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000;
const DEFAULT_CHUNK_PACING_MS = 1_000;
const BURST_WINDOW_MS = 5_000;
const BURST_MAX_MESSAGES = 10;
const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_MS = 10_000;

interface OneBotMessageSegment {
    readonly type: string;
    readonly data?: Record<string, unknown>;
}

/** Minimal WS transport interface so harness-bot stays zero-dependency. */
export interface OneBotSocketLike {
    readonly isOpen: boolean;
    send(data: string): void;
    close(code?: number, reason?: string): void;
    onMessage(handler: (data: string) => void): void;
    onClose(handler: (code: number, reason: string) => void): void;
    onError(handler: (error: unknown) => void): void;
}

export type OneBotForwardConnector = (
    url: string,
    headers: Record<string, string>,
) => Promise<OneBotSocketLike>;

export interface OneBotPlatformEvent {
    readonly kind: "poke" | "group_increase" | "friend_request" | "group_request";
    readonly botId: string;
    readonly externalChatId?: string;
    readonly chatType?: "dm" | "group";
    readonly userId?: string;
    readonly summary: string;
    readonly receivedAt: string;
}

export interface OneBotAdapterOptions {
    readonly botId: string;
    readonly mode: "reverse_ws" | "forward_ws";
    readonly wsUrl?: string;
    readonly accessToken?: string;
    readonly selfId?: string;
    readonly echoTimeoutMs?: number;
    readonly heartbeatTimeoutMs?: number;
    readonly chunkPacingMs?: number;
    readonly connectForwardWs?: OneBotForwardConnector;
    readonly now?: () => number;
    readonly onInbound: (envelope: InboundEnvelope) => Promise<void> | void;
    readonly onPlatformEvent?: (event: OneBotPlatformEvent) => Promise<void> | void;
    readonly onError?: (error: unknown, context: string) => void;
}

function safeTokenMatch(expected: string, actual: string): boolean {
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(actual, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
}

function unescapeCq(raw: string): string {
    return raw
        .replace(/&#91;/gu, "[")
        .replace(/&#93;/gu, "]")
        .replace(/&#44;/gu, ",")
        .replace(/&amp;/gu, "&");
}

function parseCqStringToSegments(raw: string): OneBotMessageSegment[] {
    const out: OneBotMessageSegment[] = [];
    const re = /\[CQ:([a-zA-Z0-9_.-]+)((?:,[^\]]*)?)\]/gu;
    let cursor = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null) {
        if (m.index > cursor) {
            out.push({ type: "text", data: { text: unescapeCq(raw.slice(cursor, m.index)) } });
        }
        const data: Record<string, unknown> = {};
        const rawParams = m[2] ? m[2].slice(1) : "";
        if (m[1] === "json" || m[1] === "xml") {
            const eq = rawParams.indexOf("=");
            if (eq > 0) data[rawParams.slice(0, eq).trim()] = unescapeCq(rawParams.slice(eq + 1));
        } else {
            for (const pair of rawParams.split(",")) {
                const eq = pair.indexOf("=");
                if (eq > 0) data[pair.slice(0, eq).trim()] = unescapeCq(pair.slice(eq + 1));
            }
        }
        out.push({ type: m[1]!, data });
        cursor = re.lastIndex;
    }
    if (cursor < raw.length) {
        out.push({ type: "text", data: { text: unescapeCq(raw.slice(cursor)) } });
    }
    return out;
}

function summarizeCardSegment(type: "json" | "xml", raw: unknown): string | undefined {
    if (typeof raw !== "string" || !raw.trim()) return undefined;
    if (type === "json") {
        try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            const prompt = typeof parsed.prompt === "string" ? parsed.prompt.trim() : "";
            const meta =
                parsed.meta && typeof parsed.meta === "object"
                    ? Object.values(parsed.meta as Record<string, unknown>).find(
                          (v) => v && typeof v === "object",
                      )
                    : undefined;
            const metaObj = (meta ?? {}) as Record<string, unknown>;
            const title =
                (typeof metaObj.title === "string" && metaObj.title.trim()) || prompt || "";
            const desc = typeof metaObj.desc === "string" ? metaObj.desc.trim() : "";
            const url =
                (typeof metaObj.qqdocurl === "string" && metaObj.qqdocurl.trim()) ||
                (typeof metaObj.jumpUrl === "string" && metaObj.jumpUrl.trim()) ||
                "";
            const bits = [title, desc, url].filter(Boolean);
            return bits.length ? `[分享卡片: ${bits.join(" — ").slice(0, 260)}]` : undefined;
        } catch {
            return "[分享卡片]";
        }
    }
    const brief = /brief="([^"]+)"/u.exec(raw)?.[1]?.trim();
    return brief ? `[分享卡片: ${brief.slice(0, 200)}]` : "[分享卡片]";
}

/** OB-3: Parse OneBot v11 Array or CQ-string message segments; group @ requires exact selfId match. */
function parseOneBotSegments(
    message: unknown,
    selfId?: string,
): {
    readonly text: string;
    readonly isMention: boolean;
    readonly replyToMessageId?: string;
    readonly forwardId?: string;
    readonly attachments: readonly InboundAttachment[];
} {
    const segments: OneBotMessageSegment[] =
        typeof message === "string"
            ? message.includes("[CQ:")
                ? parseCqStringToSegments(message)
                : [{ type: "text", data: { text: message } }]
            : Array.isArray(message)
              ? (message as OneBotMessageSegment[])
              : [];
    if (segments.length === 0) {
        return { text: "", isMention: false, attachments: [] };
    }

    const textParts: string[] = [];
    const attachments: InboundAttachment[] = [];
    let isMention = false;
    let replyToMessageId: string | undefined;
    let forwardId: string | undefined;

    for (const rawSeg of segments) {
        if (!rawSeg || typeof rawSeg !== "object") continue;
        const seg = rawSeg as OneBotMessageSegment;
        const data = seg.data ?? {};
        switch (seg.type) {
            case "text":
                if (typeof data.text === "string") textParts.push(data.text);
                break;
            case "at": {
                const qq = data.qq !== undefined ? String(data.qq) : "";
                if (selfId && qq === String(selfId)) {
                    isMention = true;
                } else if (qq) {
                    const label =
                        typeof data.name === "string" && data.name.trim() ? data.name.trim() : qq;
                    textParts.push(`@${label} `);
                }
                break;
            }
            case "reply":
                if (data.id !== undefined && !replyToMessageId) {
                    replyToMessageId = String(data.id);
                }
                break;
            case "forward":
                if (data.id !== undefined && !forwardId) {
                    forwardId = String(data.id);
                }
                break;
            case "json":
            case "xml": {
                const cardText = summarizeCardSegment(seg.type, data.data);
                if (cardText) textParts.push(cardText);
                break;
            }
            case "face":
                if (data.id !== undefined) textParts.push(`[表情#${String(data.id)}]`);
                break;
            case "image":
            case "record":
            case "video":
            case "file": {
                const kind: InboundAttachment["kind"] = seg.type === "record" ? "audio" : seg.type;
                const url = typeof data.url === "string" ? data.url : undefined;
                const file =
                    typeof data.file === "string"
                        ? data.file
                        : typeof data.file_id === "string"
                          ? data.file_id
                          : undefined;
                attachments.push(
                    compactObject({
                        kind,
                        url,
                        fileId: file,
                        fileName: typeof data.name === "string" ? data.name : file,
                    }) as InboundAttachment,
                );
                break;
            }
            default:
                break;
        }
    }

    return compactObject({
        text: textParts.join("").trim(),
        isMention,
        replyToMessageId,
        forwardId,
        attachments,
    }) as {
        readonly text: string;
        readonly isMention: boolean;
        readonly replyToMessageId?: string;
        readonly forwardId?: string;
        readonly attachments: readonly InboundAttachment[];
    };
}

function parseOneBotPlatformEvent(
    obj: Record<string, unknown>,
    botId: string,
    selfId: string | undefined,
    nowIso: string,
): OneBotPlatformEvent | null {
    const postType = obj.post_type;
    if (postType === "notice") {
        const noticeType = String(obj.notice_type ?? "");
        const subType = String(obj.sub_type ?? "");
        const groupId = obj.group_id != null ? String(obj.group_id) : undefined;
        const userId = obj.user_id != null ? String(obj.user_id) : undefined;
        const targetId = obj.target_id != null ? String(obj.target_id) : undefined;
        if (noticeType === "notify" && subType === "poke") {
            if (selfId && targetId && targetId !== selfId) return null;
            if (selfId && userId === selfId) return null;
            return compactObject({
                kind: "poke" as const,
                botId,
                externalChatId: groupId ?? userId,
                chatType: groupId ? ("group" as const) : ("dm" as const),
                userId,
                summary: `用户 ${userId ?? "unknown"} 戳了戳机器人`,
                receivedAt: nowIso,
            }) as OneBotPlatformEvent;
        }
        if (noticeType === "group_increase" && groupId && userId && userId !== selfId) {
            return {
                kind: "group_increase",
                botId,
                externalChatId: groupId,
                chatType: "group",
                userId,
                summary: `新成员 ${userId} 加入了群 ${groupId}`,
                receivedAt: nowIso,
            };
        }
    }
    if (postType === "request") {
        const reqType = String(obj.request_type ?? "");
        const userId = obj.user_id != null ? String(obj.user_id) : undefined;
        const groupId = obj.group_id != null ? String(obj.group_id) : undefined;
        const comment = typeof obj.comment === "string" ? obj.comment.trim() : undefined;
        if (reqType === "friend") {
            return compactObject({
                kind: "friend_request" as const,
                botId,
                userId,
                summary: `收到好友申请：QQ ${userId ?? "unknown"}${comment ? `（备注：${comment}）` : ""}`,
                receivedAt: nowIso,
            }) as OneBotPlatformEvent;
        }
        if (reqType === "group") {
            const sub = String(obj.sub_type ?? "invite");
            return compactObject({
                kind: "group_request" as const,
                botId,
                externalChatId: groupId,
                chatType: "group" as const,
                userId,
                summary: `收到群${sub === "invite" ? "邀请" : "加群申请"}：群 ${groupId ?? "unknown"} / 用户 ${userId ?? "unknown"}${comment ? `（${comment}）` : ""}`,
                receivedAt: nowIso,
            }) as OneBotPlatformEvent;
        }
    }
    return null;
}

const ONEBOT_EMOJI_ID_MAP: Record<string, number> = {
    "👍": 76,
    "👎": 77,
    "❤️": 66,
    "❤": 66,
    "🔥": 128293,
    "😂": 128514,
    "🎉": 127881,
    "👀": 128064,
    "✅": 124,
    "👌": 124,
};

/** OB-1: Strict post_type === "message" and user_id !== self_id guard. */
function parseOneBotEvent(
    raw: unknown,
    botId: string,
    fallbackSelfId?: string,
    nowIso?: string,
): InboundEnvelope | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    if (obj.post_type !== "message") return null;

    const selfId =
        obj.self_id !== undefined && obj.self_id !== null ? String(obj.self_id) : fallbackSelfId;
    const userId =
        obj.user_id !== undefined && obj.user_id !== null ? String(obj.user_id) : undefined;
    if (!userId || !selfId || userId === selfId) return null;

    const msgType =
        obj.message_type === "group" ? "group" : obj.message_type === "private" ? "dm" : undefined;
    if (!msgType) return null;

    const externalChatId =
        msgType === "group"
            ? obj.group_id !== undefined && obj.group_id !== null
                ? String(obj.group_id)
                : undefined
            : userId;
    if (!externalChatId) return null;

    const parsed = parseOneBotSegments(obj.message ?? obj.raw_message, selfId);
    if (!parsed.text && parsed.attachments.length === 0 && !parsed.forwardId) return null;

    const sender =
        obj.sender && typeof obj.sender === "object"
            ? (obj.sender as Record<string, unknown>)
            : undefined;
    const senderDisplayName =
        (typeof sender?.card === "string" && sender.card.trim()) ||
        (typeof sender?.nickname === "string" && sender.nickname.trim()) ||
        undefined;
    const rawMsgId =
        obj.message_id !== undefined && obj.message_id !== null
            ? String(obj.message_id)
            : undefined;
    const messageId = rawMsgId ?? randomUUID().slice(0, 12);

    return compactObject({
        platform: "onebot",
        botId,
        platformEventId: `ob_${messageId}`,
        chatType: msgType,
        externalChatId,
        topicId: "",
        senderId: userId,
        senderDisplayName,
        messageId,
        replyToMessageId: parsed.replyToMessageId,
        text: parsed.text,
        attachments: parsed.attachments.length > 0 ? parsed.attachments : undefined,
        isMention: parsed.isMention ? true : undefined,
        receivedAt:
            typeof obj.time === "number"
                ? new Date(obj.time * 1000).toISOString()
                : (nowIso ?? new Date().toISOString()),
    }) as InboundEnvelope;
}

interface PendingEcho {
    readonly resolve: (res: {
        readonly ok: boolean;
        readonly data?: unknown;
        readonly errorCode?: string;
        readonly errorMessage?: string;
        readonly uncertain?: boolean;
    }) => void;
    readonly timer: ReturnType<typeof setTimeout>;
}

export class OneBotAdapter implements ChannelAdapter {
    readonly botId: string;
    readonly platform = "onebot" as const;
    readonly capabilities = ONEBOT_CAPABILITIES;

    private readonly mode: "reverse_ws" | "forward_ws";
    private readonly wsUrl?: string;
    private readonly accessToken?: string;
    private readonly echoTimeoutMs: number;
    private readonly heartbeatTimeoutMs: number;
    private readonly chunkPacingMs: number;
    private readonly connectForwardWs?: OneBotForwardConnector;
    private readonly nowFn: () => number;
    private readonly onInbound: OneBotAdapterOptions["onInbound"];
    private readonly onPlatformEvent?: OneBotAdapterOptions["onPlatformEvent"];
    private readonly onError?: OneBotAdapterOptions["onError"];

    private selfId?: string;
    private socket?: OneBotSocketLike;
    private lastActivityAt = 0;
    private watchdogTimer?: ReturnType<typeof setInterval>;
    private reconnectTimer?: ReturnType<typeof setTimeout>;
    private retryMs = RECONNECT_BASE_MS;
    private stopped = false;
    private running = false;
    private connectGen = 0;
    private readonly pendingEcho = new Map<string, PendingEcho>();
    private readonly burstWindow = new Map<string, number[]>();

    constructor(options: OneBotAdapterOptions) {
        this.botId = options.botId;
        this.mode = options.mode;
        this.wsUrl = options.wsUrl;
        this.accessToken = options.accessToken;
        this.selfId = options.selfId;
        this.echoTimeoutMs = options.echoTimeoutMs ?? DEFAULT_ECHO_TIMEOUT_MS;
        this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
        this.chunkPacingMs = options.chunkPacingMs ?? DEFAULT_CHUNK_PACING_MS;
        this.connectForwardWs = options.connectForwardWs;
        this.nowFn = options.now ?? (() => Date.now());
        this.onInbound = options.onInbound;
        this.onPlatformEvent = options.onPlatformEvent;
        this.onError = options.onError;
    }

    isConnected(): boolean {
        return Boolean(this.socket?.isOpen);
    }

    /** OB-2: Validate Authorization Bearer token and optional X-Self-ID on Reverse WS upgrade. */
    validateReverseHeaders(headers: Record<string, string | undefined>): {
        readonly ok: boolean;
        readonly reason?: string;
        readonly selfId?: string;
    } {
        const normalized: Record<string, string | undefined> = {};
        for (const [k, v] of Object.entries(headers)) normalized[k.toLowerCase()] = v;
        const headerSelfId = normalized["x-self-id"]?.trim();
        if (this.accessToken) {
            const auth = normalized.authorization?.trim() ?? "";
            const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
            if (!token || !safeTokenMatch(this.accessToken, token)) {
                return { ok: false, reason: "Invalid OneBot Authorization token" };
            }
        }
        if (this.selfId && headerSelfId && headerSelfId !== this.selfId) {
            return { ok: false, reason: "OneBot X-Self-ID mismatch" };
        }
        return compactObject({ ok: true, selfId: headerSelfId || this.selfId }) as {
            readonly ok: true;
            readonly selfId?: string;
        };
    }

    /** OB-2: Attach an authenticated incoming Reverse WS connection. */
    attachReverseSocket(socket: OneBotSocketLike, selfId?: string): void {
        if (this.stopped) {
            socket.close(1001, "Adapter stopped");
            return;
        }
        if (selfId) this.selfId = selfId;
        if (this.socket && this.socket !== socket) {
            const prev = this.socket;
            this.socket = undefined;
            this.failAllPendingAsUncertain("ws_replaced");
            prev.close(1000, "Replaced by newer connection");
        }
        this.bindSocket(socket);
    }

    async start(): Promise<void> {
        if (this.running) return;
        this.stopped = false;
        this.running = true;
        const gen = ++this.connectGen;
        this.startWatchdog();
        if (this.mode === "forward_ws") {
            await this.connectForward(gen);
        }
    }

    async stop(): Promise<void> {
        this.stopped = true;
        this.running = false;
        this.connectGen += 1;
        if (this.watchdogTimer) clearInterval(this.watchdogTimer);
        this.watchdogTimer = undefined;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
        this.burstWindow.clear();
        this.failAllPendingAsUncertain("adapter_stopped");
        const sock = this.socket;
        this.socket = undefined;
        sock?.close(1000, "Adapter stopped");
    }

    /** OB-3/OB-4/OB-5: Array segments, >=1s inter-chunk pacing, uncertain on disconnect/timeout. */
    private resolveTarget(
        chatType: OutboundPayload["chatType"],
        externalChatId: string,
    ):
        | { readonly ok: true; readonly isGroup: boolean; readonly targetId: number }
        | { readonly ok: false; readonly result: OutboundSendResult } {
        if (chatType === "unknown") {
            return {
                ok: false,
                result: {
                    status: "failed",
                    errorCode: "ambiguous_chat_type",
                    errorMessage:
                        'OneBot binding chatType is "unknown"; please set it explicitly to "dm" (private) or "group" before sending.',
                },
            };
        }
        const rawTarget = externalChatId.trim();
        const targetId = /^\d+$/u.test(rawTarget) ? Number(rawTarget) : Number.NaN;
        if (!Number.isSafeInteger(targetId) || targetId <= 0) {
            return {
                ok: false,
                result: {
                    status: "failed",
                    errorCode: "invalid_target_id",
                    errorMessage: `Invalid OneBot target ID "${externalChatId}"`,
                },
            };
        }
        if (!this.socket?.isOpen) {
            return {
                ok: false,
                result: {
                    status: "retryable",
                    errorCode: "ws_not_connected",
                    errorMessage: "OneBot WebSocket is not connected",
                },
            };
        }
        return { ok: true, isGroup: chatType !== "dm", targetId };
    }

    async send(payload: OutboundPayload): Promise<OutboundSendResult> {
        const resolved = this.resolveTarget(payload.chatType, payload.externalChatId);
        if (!resolved.ok) return resolved.result;
        const { isGroup, targetId } = resolved;
        const plain = formatForPlatform(payload.text, "plain");
        const chunks = chunkMarkdownFenceSafe(plain, this.capabilities.maxMessageLength);
        const action = isGroup ? "send_group_msg" : "send_private_msg";

        let lastMessageId: string | undefined;
        for (let i = 0; i < chunks.length; i++) {
            if (i > 0 && this.chunkPacingMs > 0) {
                const jitter = Math.floor(Math.random() * 450);
                await new Promise((r) => setTimeout(r, this.chunkPacingMs + jitter));
                if (this.stopped) {
                    return compactObject({
                        status: "uncertain",
                        platformMessageId: lastMessageId,
                        errorCode: "adapter_stopped",
                        errorMessage: "OneBot adapter stopped mid-send",
                    }) as OutboundSendResult;
                }
            }
            const segments: OneBotMessageSegment[] = [];
            if (i === 0 && payload.replyToMessageId) {
                segments.push({ type: "reply", data: { id: payload.replyToMessageId } });
            }
            segments.push({ type: "text", data: { text: chunks[i]! } });

            const params = isGroup
                ? { group_id: targetId, message: segments }
                : { user_id: targetId, message: segments };
            const res = await this.callAction(action, params);
            if (!res.ok) {
                return compactObject({
                    status: res.uncertain
                        ? "uncertain"
                        : res.errorCode === "ws_not_connected"
                          ? "retryable"
                          : "failed",
                    platformMessageId: lastMessageId,
                    errorCode: res.errorCode,
                    errorMessage: res.errorMessage,
                }) as OutboundSendResult;
            }
            const data =
                res.data && typeof res.data === "object"
                    ? (res.data as { message_id?: number | string })
                    : undefined;
            if (data?.message_id !== undefined) lastMessageId = String(data.message_id);
        }

        return compactObject({
            status: "delivered",
            platformMessageId: lastMessageId,
        }) as OutboundSendResult;
    }

    async sendForward(input: {
        readonly chatType: OutboundPayload["chatType"];
        readonly externalChatId: string;
        readonly text: string;
        readonly senderName?: string;
    }): Promise<OutboundSendResult> {
        const resolved = this.resolveTarget(input.chatType, input.externalChatId);
        if (!resolved.ok) return resolved.result;
        const { isGroup, targetId } = resolved;
        const plain = formatForPlatform(input.text, "plain").trim();
        const parts = chunkMarkdownFenceSafe(plain, 900);
        const uin = this.selfId && /^\d+$/u.test(this.selfId) ? this.selfId : "10000";
        const name = input.senderName?.trim() || "Bot";
        const messages = parts.map((part) => ({
            type: "node",
            data: {
                name,
                uin,
                content: [{ type: "text", data: { text: part } }],
            },
        }));
        const action = isGroup ? "send_group_forward_msg" : "send_private_forward_msg";
        const params = isGroup ? { group_id: targetId, messages } : { user_id: targetId, messages };
        const res = await this.callAction(action, params);
        if (!res.ok) {
            if (res.uncertain) {
                return compactObject({
                    status: "uncertain" as const,
                    errorCode: res.errorCode,
                    errorMessage: res.errorMessage,
                }) as OutboundSendResult;
            }
            // Fall back to standard text message only on deterministic unsupported/error retcode.
            return this.send({
                operationId: `fwd_${randomUUID().slice(0, 12)}`,
                bindingId: "",
                chatType: input.chatType,
                externalChatId: input.externalChatId,
                topicId: "",
                chunkIndex: 0,
                text: input.text,
            });
        }
        const data =
            res.data && typeof res.data === "object"
                ? (res.data as { message_id?: number | string })
                : undefined;
        return compactObject({
            status: "delivered",
            platformMessageId: data?.message_id !== undefined ? String(data.message_id) : undefined,
        }) as OutboundSendResult;
    }

    async sendMedia(input: {
        readonly chatType: OutboundPayload["chatType"];
        readonly externalChatId: string;
        readonly file: {
            readonly data: Uint8Array;
            readonly fileName: string;
            readonly mimeType: string;
        };
        readonly caption?: string;
        readonly replyToMessageId?: string;
    }): Promise<OutboundSendResult> {
        const resolved = this.resolveTarget(input.chatType, input.externalChatId);
        if (!resolved.ok) return resolved.result;
        const { isGroup, targetId } = resolved;
        if (
            !input.file.mimeType.startsWith("image/") &&
            input.file.data.byteLength <= 15 * 1024 * 1024
        ) {
            const b64 = `base64://${Buffer.from(input.file.data).toString("base64")}`;
            const uploadAction = isGroup ? "upload_group_file" : "upload_private_file";
            const uploadParams = isGroup
                ? { group_id: targetId, file: b64, name: input.file.fileName }
                : { user_id: targetId, file: b64, name: input.file.fileName };
            const up = await this.callAction(uploadAction, uploadParams);
            if (up.uncertain) {
                return compactObject({
                    status: "uncertain" as const,
                    errorCode: up.errorCode,
                    errorMessage: up.errorMessage,
                }) as OutboundSendResult;
            }
            if (up.ok) {
                if (input.caption?.trim()) {
                    await this.send({
                        operationId: `cap_${randomUUID().slice(0, 12)}`,
                        bindingId: "",
                        chatType: input.chatType,
                        externalChatId: input.externalChatId,
                        topicId: "",
                        chunkIndex: 0,
                        text: input.caption.trim(),
                        ...(input.replyToMessageId
                            ? { replyToMessageId: input.replyToMessageId }
                            : {}),
                    });
                }
                return { status: "delivered" };
            }
        }
        const segments: OneBotMessageSegment[] = [];
        if (input.replyToMessageId) {
            segments.push({ type: "reply", data: { id: input.replyToMessageId } });
        }
        if (input.file.mimeType.startsWith("image/")) {
            segments.push({
                type: "image",
                data: { file: `base64://${Buffer.from(input.file.data).toString("base64")}` },
            });
            if (input.caption?.trim()) {
                segments.push({ type: "text", data: { text: input.caption.trim() } });
            }
        } else {
            const label = `[File: ${input.file.fileName} (${input.file.data.byteLength} bytes)]`;
            segments.push({
                type: "text",
                data: { text: input.caption?.trim() ? `${input.caption.trim()}\n${label}` : label },
            });
        }
        const action = isGroup ? "send_group_msg" : "send_private_msg";
        const params = isGroup
            ? { group_id: targetId, message: segments }
            : { user_id: targetId, message: segments };
        const res = await this.callAction(action, params);
        if (!res.ok) {
            return compactObject({
                status: res.uncertain
                    ? "uncertain"
                    : res.errorCode === "ws_not_connected"
                      ? "retryable"
                      : "failed",
                errorCode: res.errorCode,
                errorMessage: res.errorMessage,
            }) as OutboundSendResult;
        }
        const data =
            res.data && typeof res.data === "object"
                ? (res.data as { message_id?: number | string })
                : undefined;
        return compactObject({
            status: "delivered",
            platformMessageId: data?.message_id !== undefined ? String(data.message_id) : undefined,
        }) as OutboundSendResult;
    }

    async listChats(): Promise<readonly DiscoveredChat[]> {
        if (!this.socket?.isOpen) return [];
        const chats: DiscoveredChat[] = [];
        const [groupsRes, friendsRes] = await Promise.all([
            this.callAction("get_group_list", {}).catch(() => undefined),
            this.callAction("get_friend_list", {}).catch(() => undefined),
        ]);
        if (groupsRes?.ok && Array.isArray(groupsRes.data)) {
            for (const g of groupsRes.data) {
                if (!g || typeof g !== "object") continue;
                const rec = g as Record<string, unknown>;
                const id = rec.group_id != null ? String(rec.group_id) : "";
                if (!id) continue;
                const name =
                    (typeof rec.group_name === "string" && rec.group_name.trim()) || `群 ${id}`;
                const memberCount =
                    typeof rec.member_count === "number" ? rec.member_count : undefined;
                chats.push(
                    compactObject({
                        chatType: "group" as const,
                        externalChatId: id,
                        title: name,
                        memberCount,
                    }) as DiscoveredChat,
                );
            }
        }
        if (friendsRes?.ok && Array.isArray(friendsRes.data)) {
            for (const f of friendsRes.data) {
                if (!f || typeof f !== "object") continue;
                const rec = f as Record<string, unknown>;
                const id = rec.user_id != null ? String(rec.user_id) : "";
                if (!id) continue;
                const title =
                    (typeof rec.remark === "string" && rec.remark.trim()) ||
                    (typeof rec.nickname === "string" && rec.nickname.trim()) ||
                    `QQ ${id}`;
                chats.push({
                    chatType: "dm",
                    externalChatId: id,
                    title,
                });
            }
        }
        return chats;
    }

    async react(target: {
        readonly externalChatId: string;
        readonly topicId: string;
        readonly messageId: string;
        readonly emoji: string;
    }): Promise<void> {
        if (!this.socket?.isOpen) return;
        const mid = Number(target.messageId);
        if (!Number.isSafeInteger(mid)) return;
        const trimmed = target.emoji.trim();
        const emojiId = /^\d+$/u.test(trimmed)
            ? Number(trimmed)
            : (ONEBOT_EMOJI_ID_MAP[trimmed] ?? 76);
        await this.callAction("set_msg_emoji_like", {
            message_id: mid,
            emoji_id: String(emojiId),
        }).catch(() => undefined);
    }

    private callAction(
        action: string,
        params: Record<string, unknown>,
    ): Promise<{
        readonly ok: boolean;
        readonly data?: unknown;
        readonly errorCode?: string;
        readonly errorMessage?: string;
        readonly uncertain?: boolean;
    }> {
        if (!this.socket?.isOpen) {
            return Promise.resolve({
                ok: false,
                uncertain: false,
                errorCode: "ws_not_connected",
                errorMessage: "OneBot WebSocket is not connected",
            });
        }
        const echo = `ob_${randomUUID().slice(0, 12)}`;
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this.pendingEcho.delete(echo);
                resolve({
                    ok: false,
                    uncertain: true,
                    errorCode: "echo_timeout",
                    errorMessage: `OneBot action "${action}" timed out without echo response`,
                });
            }, this.echoTimeoutMs);
            this.pendingEcho.set(echo, { resolve, timer });
            try {
                this.socket!.send(JSON.stringify({ action, params, echo }));
            } catch (err) {
                clearTimeout(timer);
                this.pendingEcho.delete(echo);
                resolve({
                    ok: false,
                    uncertain: true,
                    errorCode: "ws_send_error",
                    errorMessage: err instanceof Error ? err.message : String(err),
                });
            }
        });
    }

    private bindSocket(socket: OneBotSocketLike): void {
        if (this.socket && this.socket !== socket) {
            const prev = this.socket;
            this.socket = undefined;
            this.failAllPendingAsUncertain("ws_replaced");
            prev.close(1000, "Replaced by newer connection");
        }
        this.socket = socket;
        this.lastActivityAt = this.nowFn();
        this.retryMs = RECONNECT_BASE_MS;

        socket.onMessage((raw) => {
            this.lastActivityAt = this.nowFn();
            let parsed: unknown;
            try {
                parsed = JSON.parse(raw);
            } catch {
                return;
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
            const obj = parsed as Record<string, unknown>;

            // Handle action echo response
            if (typeof obj.echo === "string" && this.pendingEcho.has(obj.echo)) {
                const pending = this.pendingEcho.get(obj.echo)!;
                this.pendingEcho.delete(obj.echo);
                clearTimeout(pending.timer);
                const ok = obj.status === "ok" && (obj.retcode === 0 || obj.retcode === undefined);
                pending.resolve(
                    ok
                        ? { ok: true, data: obj.data }
                        : {
                              ok: false,
                              uncertain: false,
                              errorCode: `retcode_${String(obj.retcode ?? "err")}`,
                              errorMessage:
                                  typeof obj.wording === "string"
                                      ? obj.wording
                                      : typeof obj.message === "string"
                                        ? obj.message
                                        : `OneBot action failed (retcode=${String(obj.retcode)})`,
                          },
                );
                return;
            }

            if (obj.self_id !== undefined && obj.self_id !== null && !this.selfId) {
                this.selfId = String(obj.self_id);
            }
            if (obj.post_type === "meta_event") return;
            if (obj.post_type === "notice" || obj.post_type === "request") {
                const ev = parseOneBotPlatformEvent(
                    obj,
                    this.botId,
                    this.selfId,
                    new Date(this.nowFn()).toISOString(),
                );
                if (ev && this.onPlatformEvent) {
                    void Promise.resolve(this.onPlatformEvent(ev)).catch((err) =>
                        this.onError?.(err, `onebot:event:${this.botId}`),
                    );
                }
                return;
            }

            const rawParsed = parseOneBotSegments(obj.message ?? obj.raw_message, this.selfId);
            const envelope = parseOneBotEvent(
                obj,
                this.botId,
                this.selfId,
                new Date(this.nowFn()).toISOString(),
            );
            if (!envelope) return;

            if (this.isBurstTripped(envelope.externalChatId, envelope.senderId)) {
                this.onError?.(
                    new Error(
                        `OneBot burst circuit breaker tripped for ${envelope.externalChatId}:${envelope.senderId}`,
                    ),
                    `onebot:burst:${this.botId}`,
                );
                return;
            }

            const dispatch = async () => {
                let enriched = envelope;
                // Avoid N+1 OneBot RPC storms on unmentioned background group chatter.
                const shouldEnrich =
                    envelope.chatType === "dm" ||
                    envelope.isMention === true ||
                    envelope.text.trim().startsWith("/");
                if (
                    shouldEnrich &&
                    envelope.replyToMessageId &&
                    /^-?\d+$/u.test(envelope.replyToMessageId) &&
                    !envelope.text.trim().startsWith("/")
                ) {
                    const qRes = await this.callAction("get_msg", {
                        message_id: Number(envelope.replyToMessageId),
                    }).catch(() => undefined);
                    if (qRes?.ok && qRes.data && typeof qRes.data === "object") {
                        const qObj = qRes.data as Record<string, unknown>;
                        const qParsed = parseOneBotSegments(
                            qObj.message ?? qObj.raw_message,
                            this.selfId,
                        );
                        const qSenderObj =
                            qObj.sender && typeof qObj.sender === "object"
                                ? (qObj.sender as Record<string, unknown>)
                                : undefined;
                        const qSender =
                            (typeof qSenderObj?.card === "string" && qSenderObj.card.trim()) ||
                            (typeof qSenderObj?.nickname === "string" &&
                                qSenderObj.nickname.trim()) ||
                            "quoted";
                        const qAttLabels = qParsed.attachments.map((a) =>
                            a.kind === "image"
                                ? "[图片]"
                                : `[${a.kind}${a.fileName ? `: ${a.fileName}` : ""}]`,
                        );
                        const snippet = [
                            qParsed.text.replace(/\s+/gu, " ").trim().slice(0, 200),
                            ...qAttLabels,
                        ]
                            .filter(Boolean)
                            .join(" ");
                        const mergeDedupAtts = (
                            base: readonly InboundAttachment[] | undefined,
                            extra: readonly InboundAttachment[],
                        ): InboundAttachment[] => {
                            const out: InboundAttachment[] = [];
                            const seen = new Set<string>();
                            for (const a of [...(base ?? []), ...extra]) {
                                const k =
                                    a.url ?? a.fileId ?? `${a.kind}:${a.fileName ?? out.length}`;
                                if (seen.has(k)) continue;
                                seen.add(k);
                                out.push(a);
                                if (out.length >= 4) break;
                            }
                            return out;
                        };
                        const mergedAtts =
                            qParsed.attachments.length > 0
                                ? mergeDedupAtts(enriched.attachments, qParsed.attachments)
                                : enriched.attachments;
                        if (snippet || qParsed.attachments.length > 0) {
                            enriched = {
                                ...enriched,
                                ...(snippet
                                    ? { text: `> [${qSender}: ${snippet}]\n${enriched.text}` }
                                    : {}),
                                ...(mergedAtts?.length ? { attachments: mergedAtts } : {}),
                            };
                        }
                    }
                }
                if (shouldEnrich && rawParsed.forwardId) {
                    const fRes = await this.callAction("get_forward_msg", {
                        id: rawParsed.forwardId,
                    }).catch(() => undefined);
                    const fData =
                        fRes?.ok && fRes.data && typeof fRes.data === "object"
                            ? (fRes.data as { messages?: unknown[] })
                            : undefined;
                    if (Array.isArray(fData?.messages) && fData.messages.length > 0) {
                        const lines: string[] = [];
                        const fwdAtts: InboundAttachment[] = [];
                        for (const node of fData.messages.slice(0, 16)) {
                            if (!node || typeof node !== "object") continue;
                            const nObj = node as Record<string, unknown>;
                            const nData = (nObj.data ?? nObj) as Record<string, unknown>;
                            const nSender =
                                (typeof nData.nickname === "string" && nData.nickname.trim()) ||
                                (typeof nData.name === "string" && nData.name.trim()) ||
                                (nObj.sender && typeof nObj.sender === "object"
                                    ? String(
                                          (nObj.sender as Record<string, unknown>).nickname ??
                                              "user",
                                      )
                                    : "user");
                            const nParsed = parseOneBotSegments(
                                nData.content ?? nObj.message ?? nObj.content,
                                this.selfId,
                            );
                            const attTag = nParsed.attachments
                                .map((a) => (a.kind === "image" ? "[图片]" : `[${a.kind}]`))
                                .join(" ");
                            const lineBody = [nParsed.text.trim().slice(0, 240), attTag]
                                .filter(Boolean)
                                .join(" ");
                            if (lineBody) lines.push(`- ${nSender}: ${lineBody}`);
                            if (nParsed.attachments.length > 0 && fwdAtts.length < 4) {
                                fwdAtts.push(...nParsed.attachments.slice(0, 4 - fwdAtts.length));
                            }
                        }
                        if (lines.length > 0 || fwdAtts.length > 0) {
                            const fwdBlock = lines.length
                                ? `[合并转发记录]\n${lines.join("\n")}`.slice(0, 3_000)
                                : "";
                            const mergedAtts =
                                fwdAtts.length > 0
                                    ? [...(enriched.attachments ?? []), ...fwdAtts].slice(0, 4)
                                    : enriched.attachments;
                            enriched = {
                                ...enriched,
                                ...(fwdBlock
                                    ? {
                                          text: enriched.text
                                              ? `${enriched.text}\n\n${fwdBlock}`
                                              : fwdBlock,
                                      }
                                    : {}),
                                ...(mergedAtts?.length ? { attachments: mergedAtts } : {}),
                            };
                        }
                    }
                }
                if (shouldEnrich && enriched.attachments?.some((a) => !a.url && a.fileId)) {
                    const resolvedAtts: InboundAttachment[] = [];
                    for (const att of enriched.attachments.slice(0, 4)) {
                        if (att.url || !att.fileId) {
                            resolvedAtts.push(att);
                            continue;
                        }
                        const apiAction =
                            att.kind === "image"
                                ? "get_image"
                                : att.kind === "audio"
                                  ? "get_record"
                                  : "get_file";
                        const params =
                            att.kind === "audio"
                                ? { file: att.fileId, out_format: "mp3" }
                                : { file: att.fileId };
                        const aRes = await this.callAction(apiAction, params).catch(
                            () => undefined,
                        );
                        const aData =
                            aRes?.ok && aRes.data && typeof aRes.data === "object"
                                ? (aRes.data as Record<string, unknown>)
                                : undefined;
                        const resolvedUrl =
                            typeof aData?.url === "string" && /^https?:\/\//iu.test(aData.url)
                                ? aData.url
                                : typeof aData?.base64 === "string" && aData.base64.trim()
                                  ? `base64://${aData.base64.trim()}`
                                  : typeof aData?.url === "string" &&
                                      /^data:[^;,]+;base64,/iu.test(aData.url)
                                    ? aData.url
                                    : undefined;
                        resolvedAtts.push(resolvedUrl ? { ...att, url: resolvedUrl } : att);
                    }
                    enriched = { ...enriched, attachments: resolvedAtts };
                }
                await this.onInbound(enriched);
            };
            void dispatch().catch((err) => this.onError?.(err, `onebot:inbound:${this.botId}`));
        });

        socket.onClose(() => {
            if (this.socket === socket) {
                this.socket = undefined;
                // OB-5: Mark all in-flight echo requests as uncertain, never auto-resend.
                this.failAllPendingAsUncertain("ws_disconnected");
                if (!this.stopped && this.mode === "forward_ws") {
                    this.scheduleReconnect();
                }
            }
        });

        socket.onError((err) => {
            this.onError?.(err, `onebot:ws:${this.botId}`);
        });
    }

    private isBurstTripped(chatId: string, senderId: string): boolean {
        const key = `${chatId}:${senderId}`;
        const now = this.nowFn();
        if (this.burstWindow.size > 512) this.pruneBurstWindow(now);
        const recent = (this.burstWindow.get(key) ?? []).filter((t) => now - t < BURST_WINDOW_MS);
        recent.push(now);
        this.burstWindow.set(key, recent);
        return recent.length > BURST_MAX_MESSAGES;
    }

    private pruneBurstWindow(now: number): void {
        for (const [key, times] of this.burstWindow.entries()) {
            const last = times[times.length - 1];
            if (last === undefined || now - last >= BURST_WINDOW_MS) {
                this.burstWindow.delete(key);
            }
        }
    }

    private failAllPendingAsUncertain(code: string): void {
        for (const [echo, pending] of this.pendingEcho.entries()) {
            clearTimeout(pending.timer);
            pending.resolve({
                ok: false,
                uncertain: true,
                errorCode: code,
                errorMessage: `OneBot WebSocket closed while awaiting echo (${code})`,
            });
            this.pendingEcho.delete(echo);
        }
    }

    private startWatchdog(): void {
        if (this.watchdogTimer) clearInterval(this.watchdogTimer);
        const interval = Math.max(5_000, Math.floor(this.heartbeatTimeoutMs / 3));
        this.watchdogTimer = setInterval(() => {
            this.pruneBurstWindow(this.nowFn());
            if (!this.socket?.isOpen) return;
            if (this.nowFn() - this.lastActivityAt > this.heartbeatTimeoutMs) {
                this.onError?.(
                    new Error("OneBot heartbeat watchdog timeout; closing stale socket"),
                    `onebot:watchdog:${this.botId}`,
                );
                this.socket.close(4000, "Heartbeat timeout");
            }
        }, interval);
        this.watchdogTimer.unref?.();
    }

    private async connectForward(gen: number): Promise<void> {
        if (this.stopped || gen !== this.connectGen || !this.wsUrl || !this.connectForwardWs)
            return;
        const headers: Record<string, string> = {};
        if (this.accessToken) headers.authorization = `Bearer ${this.accessToken}`;
        try {
            const sock = await this.connectForwardWs(this.wsUrl, headers);
            if (this.stopped || gen !== this.connectGen) {
                sock.close(1000, "Adapter stopped");
                return;
            }
            this.bindSocket(sock);
        } catch (err) {
            if (this.stopped || gen !== this.connectGen) return;
            this.onError?.(err, `onebot:connect:${this.botId}`);
            this.scheduleReconnect();
        }
    }

    private scheduleReconnect(): void {
        if (this.stopped || this.reconnectTimer) return;
        const delay = this.retryMs;
        this.retryMs = Math.min(RECONNECT_MAX_MS, this.retryMs * 2);
        const gen = this.connectGen;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            void this.connectForward(gen);
        }, delay);
        this.reconnectTimer.unref?.();
    }
}
