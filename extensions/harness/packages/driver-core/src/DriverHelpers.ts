import { readFileSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";

import type {
    AttachmentRecord,
    AttachmentRef,
    UserQuestionOption,
} from "@portable-devshell/harness-contracts";

import type { DriverMcpInjection, DriverUserInputResponse } from "./Driver.js";
import { asOptionalString, compactObj, isRecord, pickString } from "./JsonUtils.js";

export const MAX_ATTACHMENT_IMAGE_BYTES = 20 * 1024 * 1024;
const DATA_URL_RE = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/u;

export interface LoadedImageBlock {
    readonly mimeType: string;
    readonly base64Data: string;
    readonly name: string;
}

export interface LoadedAttachmentBlocks {
    readonly images: readonly LoadedImageBlock[];
    readonly refs: readonly string[];
}

export function buildMcpHeaders(
    mcp: DriverMcpInjection,
    options?: { defaultExposure?: string },
): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(mcp.headers ?? {})) {
        if (key.toLowerCase() !== "authorization") headers[key] = value;
    }
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "x-harness-tool-exposure")) {
        const exp = mcp.exposureMode ?? options?.defaultExposure;
        if (exp) headers["x-harness-tool-exposure"] = exp;
    }
    headers.Authorization = `Bearer ${mcp.bearerToken}`;
    return headers;
}

export function buildMcpHeaderList(
    mcp: DriverMcpInjection,
    options?: { defaultExposure?: string },
): Array<{ name: string; value: string }> {
    return Object.entries(buildMcpHeaders(mcp, options)).map(([name, value]) => ({ name, value }));
}

export function parseImageDataUrl(
    dataUrl: string | undefined,
): { mimeType: string; base64Data: string } | undefined {
    const m = dataUrl ? DATA_URL_RE.exec(dataUrl.trim()) : null;
    if (!m?.[1] || !m[2]) return undefined;
    return { mimeType: m[1], base64Data: m[2].replace(/\s+/gu, "") };
}

export function formatAttachmentRef(att: AttachmentRecord | AttachmentRef): string {
    const url = "url" in att ? att.url : undefined;
    const details = [att.mimeType, att.path ? `path=${att.path}` : url ? `url=${url}` : ""].filter(
        Boolean,
    );
    return details.length > 0 ? `${att.name} (${details.join(", ")})` : att.name;
}

export async function loadAttachmentImageBase64(
    att: AttachmentRecord | AttachmentRef,
): Promise<LoadedImageBlock | undefined> {
    const parsed = parseImageDataUrl(att.previewDataUrl);
    if (parsed && parsed.mimeType.toLowerCase().startsWith("image/")) {
        return { ...parsed, name: att.name };
    }
    const mime = att.mimeType?.trim();
    if (!mime?.toLowerCase().startsWith("image/") || !att.path) return undefined;
    try {
        const st = await stat(att.path);
        if (st.isFile() && st.size > 0 && st.size <= MAX_ATTACHMENT_IMAGE_BYTES) {
            return {
                mimeType: mime,
                base64Data: (await readFile(att.path)).toString("base64"),
                name: att.name,
            };
        }
    } catch {
        // Fall back to text reference.
    }
    return undefined;
}

export function loadAttachmentImageBase64Sync(
    att: AttachmentRecord | AttachmentRef,
): LoadedImageBlock | undefined {
    const parsed = parseImageDataUrl(att.previewDataUrl);
    if (parsed && parsed.mimeType.toLowerCase().startsWith("image/")) {
        return { ...parsed, name: att.name };
    }
    const mime = att.mimeType?.trim();
    if (!mime?.toLowerCase().startsWith("image/") || !att.path) return undefined;
    try {
        const st = statSync(att.path);
        if (st.isFile() && st.size > 0 && st.size <= MAX_ATTACHMENT_IMAGE_BYTES) {
            return {
                mimeType: mime,
                base64Data: readFileSync(att.path).toString("base64"),
                name: att.name,
            };
        }
    } catch {
        // Fall back to text reference.
    }
    return undefined;
}

export async function loadAttachmentBlocks(
    attachments?: readonly (AttachmentRecord | AttachmentRef)[],
    options?: { loadImages?: boolean },
): Promise<LoadedAttachmentBlocks> {
    const images: LoadedImageBlock[] = [];
    const refs: string[] = [];
    const loadImages = options?.loadImages !== false;
    for (const att of attachments ?? []) {
        refs.push(formatAttachmentRef(att));
        if (loadImages) {
            const img = await loadAttachmentImageBase64(att);
            if (img) images.push(img);
        }
    }
    return { images, refs };
}

export interface NormalizedElicitationOptions {
    readonly options: readonly UserQuestionOption[];
    readonly idToLabel: ReadonlyMap<string, string>;
}

export function normalizeElicitationOptions(
    rawOptions: unknown,
    opts?: { idFallbackToLabel?: boolean; dedupeWithIndex?: boolean },
): NormalizedElicitationOptions {
    const options: UserQuestionOption[] = [];
    const idToLabel = new Map<string, string>();
    if (!Array.isArray(rawOptions)) return { options, idToLabel };
    for (let i = 0; i < rawOptions.length; i += 1) {
        const item = rawOptions[i];
        if (!isRecord(item)) continue;
        const label = pickString(item, "label");
        if (!label) continue;
        const rawId = asOptionalString(item.id);
        let id: string | undefined;
        if (opts?.idFallbackToLabel === false) {
            id = rawId;
        } else if (opts?.dedupeWithIndex) {
            id = rawId && !idToLabel.has(rawId) ? rawId : label;
            if (idToLabel.has(id)) id = `${label}#${i + 1}`;
        } else {
            id = rawId ?? label;
        }
        if (!id || idToLabel.has(id)) continue;
        idToLabel.set(id, label);
        options.push({
            id,
            label,
            ...compactObj({ description: asOptionalString(item.description) }),
        });
    }
    return { options, idToLabel };
}

export function formatSelectedUserInput(
    response: DriverUserInputResponse,
    idToLabel: ReadonlyMap<string, string>,
): { selectedLabels: string[]; freeText: string } {
    const selectedLabels = [
        ...new Set(
            (response.selectedOptionIds ?? [])
                .map((id) => (idToLabel.get(id) ?? id).trim())
                .filter(Boolean),
        ),
    ];
    return { selectedLabels, freeText: response.answer?.trim() ?? "" };
}
