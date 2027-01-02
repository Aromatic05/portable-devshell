import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import type { AttachmentRef, ContextHandoff } from "@portable-devshell/harness-contracts";

import type {
    NativeContentPart,
    NativeMessage,
    NativeReasoningBlock,
    NativeToolCall,
} from "./Types.js";

const SUPPORTED_IMAGE_MIMES = new Set([
    "image/png",
    "image/jpeg",
    "image/jpg",
    "image/webp",
    "image/gif",
]);
const MAX_INLINE_TEXT_BYTES = 256 * 1024;
const MAX_INLINE_IMAGE_BYTES = 16 * 1024 * 1024;

export interface NativeContextSnapshot {
    readonly systemInstructions?: string;
    readonly messages: readonly NativeMessage[];
}

function isTextMime(mimeType: string): boolean {
    const lower = mimeType.toLowerCase();
    return (
        lower.startsWith("text/") ||
        lower === "application/json" ||
        lower === "application/xml" ||
        lower === "application/yaml" ||
        lower === "application/javascript" ||
        lower === "application/typescript"
    );
}

async function readBoundedFile(path: string, maxBytes: number): Promise<Buffer | undefined> {
    const info = await stat(path);
    if (info.size > maxBytes) return undefined;
    return readFile(path);
}

async function readBoundedFetch(
    url: string,
    maxBytes: number,
    signal?: AbortSignal,
): Promise<Buffer | undefined> {
    const res = await fetch(url, { ...(signal ? { signal } : {}) });
    if (!res.ok) return undefined;
    const lenHeader = Number(res.headers.get("content-length"));
    if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
        await res.body?.cancel();
        return undefined;
    }
    if (!res.body) {
        const buf = Buffer.from(await res.arrayBuffer());
        return buf.byteLength <= maxBytes ? buf : undefined;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel();
                return undefined;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
}

async function readAttachmentBuffer(
    att: AttachmentRef,
    maxBytes: number,
    signal?: AbortSignal,
): Promise<Buffer | undefined> {
    const rawUrl = att.url?.trim();
    if (!rawUrl) return undefined;
    if (rawUrl.startsWith("data:")) {
        const comma = rawUrl.indexOf(",");
        if (comma < 0) return undefined;
        const meta = rawUrl.slice(5, comma);
        const payload = rawUrl.slice(comma + 1);
        const buf = meta.includes(";base64")
            ? Buffer.from(payload, "base64")
            : Buffer.from(decodeURIComponent(payload), "utf8");
        return buf.byteLength <= maxBytes ? buf : undefined;
    }
    if (rawUrl.startsWith("file://")) {
        return readBoundedFile(fileURLToPath(rawUrl), maxBytes);
    }
    if (rawUrl.startsWith("/")) {
        return readBoundedFile(rawUrl, maxBytes);
    }
    if (/^https?:\/\//iu.test(rawUrl)) {
        return readBoundedFetch(rawUrl, maxBytes, signal);
    }
    return undefined;
}

export async function buildUserMessage(
    prompt: string,
    attachments?: readonly AttachmentRef[],
    signal?: AbortSignal,
): Promise<NativeMessage> {
    if (!attachments || attachments.length === 0) {
        return { role: "user", content: prompt };
    }

    const parts: NativeContentPart[] = [];
    const textSections: string[] = [];
    if (prompt) {
        parts.push({ type: "text", text: prompt });
        textSections.push(prompt);
    }

    for (const att of attachments) {
        if (signal?.aborted) break;
        const mime = att.mimeType.trim().toLowerCase();
        try {
            if (SUPPORTED_IMAGE_MIMES.has(mime)) {
                const buf = await readAttachmentBuffer(att, MAX_INLINE_IMAGE_BYTES, signal);
                if (buf && buf.byteLength > 0) {
                    parts.push({
                        type: "image",
                        mimeType: mime === "image/jpg" ? "image/jpeg" : mime,
                        base64Data: buf.toString("base64"),
                    });
                    continue;
                }
            } else if (isTextMime(mime)) {
                const buf = await readAttachmentBuffer(att, MAX_INLINE_TEXT_BYTES, signal);
                if (buf) {
                    const block = `[Attachment: ${att.name} (${mime})]\n${buf.toString("utf8")}`;
                    parts.push({ type: "text", text: block });
                    textSections.push(block);
                    continue;
                }
            }
            const note = `[Attachment: ${att.name} (${mime || "unknown"}, ${att.size} bytes) — unsupported or unavailable inline content]`;
            parts.push({ type: "text", text: note });
            textSections.push(note);
        } catch (err) {
            if (signal?.aborted) throw err;
            const note = `[Attachment: ${att.name} (${mime || "unknown"}) — failed to read attachment content]`;
            parts.push({ type: "text", text: note });
            textSections.push(note);
        }
    }

    return {
        role: "user",
        content: textSections.join("\n\n"),
        ...(parts.some((p) => p.type === "image") ? { contentParts: parts } : {}),
    };
}

/**
 * Independent protocol-level conversation context for NativeSession.
 * Never reconstructed from UI StepItem[] — prevents half-sentence pollution on abort
 * and preserves exact 1:1 assistant tool_call -> tool_result ordering (R14).
 */
export class NativeContext {
    private systemInstructions?: string;
    private messages: NativeMessage[];

    constructor(snapshot?: NativeContextSnapshot) {
        this.systemInstructions = snapshot?.systemInstructions;
        this.messages = snapshot ? structuredClone([...snapshot.messages]) : [];
    }

    setSystemInstructions(instructions: string | undefined): void {
        this.systemInstructions = instructions;
    }

    getSystemInstructions(): string | undefined {
        return this.systemInstructions;
    }

    get messageCount(): number {
        return this.messages.length;
    }

    getMessages(): readonly NativeMessage[] {
        return this.messages;
    }

    isEmpty(): boolean {
        return this.messages.length === 0;
    }

    seedHandoff(handoff: ContextHandoff): void {
        if (this.messages.length > 0) return;
        const summary = handoff.summary.trim();
        if (!summary) return;
        this.messages.push({
            role: "user",
            content: `[Context Handoff (${handoff.reason}) from thread ${handoff.fromThreadId} @ seq ${handoff.fromSeq}]\n\n${summary}`,
        });
    }

    appendUser(message: NativeMessage): void {
        if (message.role !== "user") {
            throw new Error(`Expected user message, got ${message.role}`);
        }
        this.messages.push(message);
    }

    appendAssistant(input: {
        readonly content: string;
        readonly thinkingBlocks?: readonly NativeReasoningBlock[];
        readonly reasoningContent?: string;
        readonly toolCalls?: readonly NativeToolCall[];
    }): void {
        this.messages.push({
            role: "assistant",
            content: input.content,
            ...(input.thinkingBlocks?.length ? { thinkingBlocks: [...input.thinkingBlocks] } : {}),
            ...(input.reasoningContent ? { reasoningContent: input.reasoningContent } : {}),
            ...(input.toolCalls?.length ? { toolCalls: [...input.toolCalls] } : {}),
        });
    }

    appendToolResult(input: {
        readonly toolCallId: string;
        readonly toolName?: string;
        readonly content: string;
        readonly isError?: boolean;
    }): void {
        this.messages.push({
            role: "tool",
            toolCallId: input.toolCallId,
            ...(input.toolName ? { toolName: input.toolName } : {}),
            content: input.content,
            ...(input.isError ? { isError: true } : {}),
        });
    }

    applyCompactionSummary(summary: string): void {
        const clean = summary.trim();
        if (!clean) return;
        this.messages = [{ role: "user", content: `[Compacted Conversation Summary]\n\n${clean}` }];
    }

    compileMessages(extraSystem?: string): readonly NativeMessage[] {
        const out: NativeMessage[] = [];
        const base = this.systemInstructions?.trim();
        const extra = extraSystem?.trim();
        const sysParts: string[] = [];
        if (base) sysParts.push(base);
        if (extra && extra !== base) sysParts.push(extra);
        if (sysParts.length > 0) out.push({ role: "system", content: sysParts.join("\n\n") });
        out.push(...this.messages);
        return out;
    }

    formatTranscriptForCompaction(): string {
        const lines: string[] = [];
        for (const msg of this.messages) {
            if (msg.role === "user") {
                lines.push(`USER:\n${msg.content}`);
            } else if (msg.role === "assistant") {
                const parts: string[] = [];
                if (msg.content) parts.push(msg.content);
                for (const call of msg.toolCalls ?? []) {
                    parts.push(
                        `[tool_call ${call.name}(${JSON.stringify(call.arguments).slice(0, 600)})]`,
                    );
                }
                if (parts.length > 0) lines.push(`ASSISTANT:\n${parts.join("\n")}`);
            } else if (msg.role === "tool") {
                const clipped =
                    msg.content.length > 2000
                        ? `${msg.content.slice(0, 1200)}\n...[truncated]...\n${msg.content.slice(-500)}`
                        : msg.content;
                lines.push(
                    `TOOL (${msg.toolName ?? msg.toolCallId ?? "unknown"}${msg.isError ? " ERROR" : ""}):\n${clipped}`,
                );
            }
        }
        return lines.join("\n\n---\n\n");
    }

    snapshot(): NativeContextSnapshot {
        return {
            ...(this.systemInstructions !== undefined
                ? { systemInstructions: this.systemInstructions }
                : {}),
            messages: structuredClone(this.messages),
        };
    }
}
