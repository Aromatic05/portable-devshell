import { randomUUID } from "node:crypto";

import {
    readConfigStr,
    readResponseBytesCapped,
    resolveSecretRef,
    type ChannelFetchLike,
    type InboundAttachment,
} from "@portable-devshell/harness-bot";
import type { AttachmentRef, BotRecord } from "@portable-devshell/harness-contracts";
import { assertSafeUrl } from "@portable-devshell/shared";

const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const MAX_BASE64_LEN = Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 16;

const EXT_TO_MIME: Readonly<Record<string, string>> = {
    ".png": "image/png",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".json": "application/json",
    ".md": "text/markdown",
    ".markdown": "text/markdown",
    ".txt": "text/plain",
    ".log": "text/plain",
    ".csv": "text/plain",
    ".pdf": "application/pdf",
};

function inferMimeByName(fileName: string): string | undefined {
    const dot = fileName.lastIndexOf(".");
    return dot >= 0 ? EXT_TO_MIME[fileName.slice(dot).toLowerCase()] : undefined;
}

function decodeCappedBase64(b64: string): Uint8Array | undefined {
    if (b64.length === 0 || b64.length > MAX_BASE64_LEN) return undefined;
    const rawBuf = Buffer.from(b64, "base64");
    return rawBuf.byteLength > 0 && rawBuf.byteLength <= MAX_ATTACHMENT_BYTES ? rawBuf : undefined;
}

export async function transcribeAudioAttachment(
    bot: BotRecord,
    data: Uint8Array,
    fileName: string,
    mimeType: string,
    fetchImpl: ChannelFetchLike,
): Promise<string | undefined> {
    const sttUrl = readConfigStr(bot.config, ["sttUrl"]);
    if (!sttUrl) return undefined;
    try {
        await assertSafeUrl(sttUrl);
        const apiKey = resolveSecretRef(readConfigStr(bot.config, ["sttApiKeyRef", "sttApiKey"]));
        const model = readConfigStr(bot.config, ["sttModel"]) || "whisper-1";
        const form = new FormData();
        form.set("model", model);
        form.set(
            "file",
            new Blob([Buffer.from(data)], { type: mimeType || "audio/ogg" }),
            fileName,
        );
        const res = await fetchImpl(sttUrl, {
            method: "POST",
            headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
            body: form,
            redirect: "manual",
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) return undefined;
        const json = (await res.json().catch(() => undefined)) as { text?: string } | undefined;
        return typeof json?.text === "string" && json.text.trim()
            ? json.text.trim().slice(0, 2_000)
            : undefined;
    } catch {
        return undefined;
    }
}

export interface HydrateAttachmentsInput {
    readonly bot: BotRecord;
    readonly raw: readonly InboundAttachment[] | undefined;
    readonly sessionId: string;
    readonly memoryScopeId: string;
    readonly fetchImpl: ChannelFetchLike;
    readonly saveAttachment?: (input: {
        readonly name: string;
        readonly mimeType?: string;
        readonly data: Uint8Array;
        readonly ownerSessionId?: string;
        readonly ownerMemoryScopeId?: string;
    }) => Promise<AttachmentRef>;
    readonly downloadTelegramFile: (
        bot: BotRecord,
        fileId: string,
    ) => Promise<Uint8Array | undefined>;
    readonly downloadMatrixMedia: (
        bot: BotRecord,
        url: string,
        fileId?: string,
    ) => Promise<Uint8Array | undefined>;
    readonly reportError: (error: unknown, context: string) => void;
}

export async function downloadInboundAttachments(
    input: HydrateAttachmentsInput,
): Promise<{ readonly attachments: AttachmentRef[]; readonly transcripts: string[] }> {
    const { bot, raw, saveAttachment } = input;
    if (!saveAttachment || !raw?.length) return { attachments: [], transcripts: [] };
    const saved: AttachmentRef[] = [];
    const transcripts: string[] = [];

    for (const att of raw.slice(0, 4)) {
        try {
            let data: Uint8Array | undefined;
            let dataMime: string | undefined;
            if (bot.platform === "telegram" && att.fileId) {
                data = await input.downloadTelegramFile(bot, att.fileId);
            } else if (bot.platform === "matrix" && att.url) {
                data = await input.downloadMatrixMedia(bot, att.url, att.fileId);
            } else if (bot.platform === "onebot" && att.url) {
                if (/^https?:\/\//iu.test(att.url)) {
                    await assertSafeUrl(att.url);
                    const res = await input.fetchImpl(att.url, {
                        method: "GET",
                        redirect: "manual",
                        signal: AbortSignal.timeout(20_000),
                    });
                    if (res.ok) {
                        const buf = await readResponseBytesCapped(res, MAX_ATTACHMENT_BYTES);
                        if (buf && buf.byteLength > 0) data = buf;
                    }
                } else if (att.url.startsWith("base64://")) {
                    data = decodeCappedBase64(att.url.slice("base64://".length));
                } else {
                    const dm = /^data:([^;,]+);base64,/iu.exec(att.url);
                    if (dm) {
                        dataMime = dm[1]?.trim().toLowerCase();
                        data = decodeCappedBase64(att.url.slice(dm[0].length));
                    }
                }
            }
            if (!data?.byteLength) continue;
            const ext = att.kind === "image" ? ".jpg" : att.kind === "audio" ? ".ogg" : ".bin";
            const fileName = att.fileName || `${att.kind}_${randomUUID().slice(0, 6)}${ext}`;
            const mimeType =
                att.mimeType ||
                dataMime ||
                inferMimeByName(fileName) ||
                (att.kind === "image"
                    ? "image/jpeg"
                    : att.kind === "audio"
                      ? "audio/ogg"
                      : "application/octet-stream");
            if (att.kind === "audio") {
                const text = await transcribeAudioAttachment(
                    bot,
                    data,
                    fileName,
                    mimeType,
                    input.fetchImpl,
                );
                if (text) transcripts.push(text);
            }
            saved.push(
                await saveAttachment({
                    name: fileName,
                    mimeType,
                    data,
                    ownerSessionId: input.sessionId,
                    ownerMemoryScopeId: input.memoryScopeId,
                }),
            );
        } catch (err) {
            input.reportError(err, `attachment:download:${bot.id}`);
        }
    }
    return { attachments: saved, transcripts };
}
