import { readFileSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";

import type {
    ApprovalProfile,
    AttachmentRecord,
    AttachmentRef,
    DriverInstanceConfig,
    ExecutionMode,
    ReasoningEffort,
    UserQuestionOption,
} from "@portable-devshell/harness-contracts";

import type {
    DriverMcpInjection,
    DriverTurnContext,
    DriverUserInputResponse,
} from "../contract/Driver.js";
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
    return m?.[1] && m[2] ? { mimeType: m[1], base64Data: m[2].replace(/\s+/gu, "") } : undefined;
}

export function formatAttachmentRef(att: AttachmentRecord | AttachmentRef): string {
    const url = "url" in att ? att.url : undefined;
    const details = [att.mimeType, att.path ? `path=${att.path}` : url ? `url=${url}` : ""].filter(
        Boolean,
    );
    return details.length > 0 ? `${att.name} (${details.join(", ")})` : att.name;
}

function resolveAttachmentImageMeta(att: AttachmentRecord | AttachmentRef): {
    inline?: LoadedImageBlock;
    file?: { mimeType: string; path: string };
} {
    const parsed = parseImageDataUrl(att.previewDataUrl);
    if (parsed?.mimeType.toLowerCase().startsWith("image/")) {
        return { inline: { ...parsed, name: att.name } };
    }
    const mimeType = att.mimeType?.trim();
    return mimeType?.toLowerCase().startsWith("image/") && att.path
        ? { file: { mimeType, path: att.path } }
        : {};
}

export async function loadAttachmentImageBase64(
    att: AttachmentRecord | AttachmentRef,
): Promise<LoadedImageBlock | undefined> {
    const { inline, file } = resolveAttachmentImageMeta(att);
    if (inline) return inline;
    if (!file) return undefined;
    try {
        const st = await stat(file.path);
        if (st.isFile() && st.size > 0 && st.size <= MAX_ATTACHMENT_IMAGE_BYTES) {
            return {
                mimeType: file.mimeType,
                base64Data: (await readFile(file.path)).toString("base64"),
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
    const { inline, file } = resolveAttachmentImageMeta(att);
    if (inline) return inline;
    if (!file) return undefined;
    try {
        const st = statSync(file.path);
        if (st.isFile() && st.size > 0 && st.size <= MAX_ATTACHMENT_IMAGE_BYTES) {
            return {
                mimeType: file.mimeType,
                base64Data: readFileSync(file.path).toString("base64"),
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
        const id =
            opts?.idFallbackToLabel === false
                ? rawId
                : opts?.dedupeWithIndex
                  ? rawId && !idToLabel.has(rawId)
                      ? rawId
                      : idToLabel.has(label)
                        ? `${label}#${i + 1}`
                        : label
                  : (rawId ?? label);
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
    return {
        selectedLabels: [
            ...new Set(
                (response.selectedOptionIds ?? [])
                    .map((id) => (idToLabel.get(id) ?? id).trim())
                    .filter(Boolean),
            ),
        ],
        freeText: response.answer?.trim() ?? "",
    };
}

const isSchemaScalar = (v: unknown): v is string | number | boolean =>
    typeof v === "string" || typeof v === "number" || typeof v === "boolean";

export function parseJsonSchemaOptions(
    prop: Record<string, unknown>,
    opts?: { includeItems?: boolean },
): UserQuestionOption[] {
    const out: UserQuestionOption[] = [];
    const seen = new Set<string>();
    const push = (rawId: string, rawLabel: string, rawDesc?: string): void => {
        const [id, label] = [rawId.trim(), rawLabel.trim()];
        if (!id || !label || seen.has(id)) return;
        seen.add(id);
        out.push({ id, label, ...compactObj({ description: asOptionalString(rawDesc) }) });
    };
    const collect = (t: Record<string, unknown>): void => {
        const list = Array.isArray(t.oneOf) ? t.oneOf : Array.isArray(t.anyOf) ? t.anyOf : [];
        for (const e of list)
            if (isRecord(e) && isSchemaScalar(e.const))
                push(
                    String(e.const),
                    asOptionalString(e.title) ?? String(e.const),
                    asOptionalString(e.description),
                );
        if (!out.length && Array.isArray(t.enum)) {
            const names = Array.isArray(t.enumNames) ? t.enumNames : undefined;
            t.enum.forEach(
                (v, i) =>
                    isSchemaScalar(v) && push(String(v), asOptionalString(names?.[i]) ?? String(v)),
            );
        }
    };
    collect(prop);
    if (!out.length && opts?.includeItems !== false && isRecord(prop.items)) collect(prop.items);
    return out;
}

export const DEFAULT_PROMPT_CACHE_TTL_MS = 60 * 60_000;

export function computePromptCacheExpiry(
    usage: {
        readonly inputTokens?: number;
        readonly cachedTokens?: number;
        readonly cacheCreationTokens?: number;
    },
    ttlMs = DEFAULT_PROMPT_CACHE_TTL_MS,
    refreshOnRead?: boolean,
    inferWrite = false,
): string | undefined {
    const [input, cached, created] = [
        usage.inputTokens ?? 0,
        usage.cachedTokens ?? 0,
        usage.cacheCreationTokens ?? 0,
    ];
    if (input <= 0 && cached <= 0 && created <= 0) return undefined;
    const wrote = created > 0 || (inferWrite && input > cached);
    return wrote || (refreshOnRead === true && cached > 0)
        ? new Date(Date.now() + ttlMs).toISOString()
        : undefined;
}

export class IncrementalProgressTracker {
    readonly #buffers = new Map<string, string>();
    push(id: string, chunk: string, isCumulative = true): string | undefined {
        if (!chunk) return undefined;
        const prev = this.#buffers.get(id) ?? "";
        if (!prev) {
            this.#buffers.set(id, chunk);
            return chunk;
        }
        if (isCumulative) {
            if (chunk === prev || prev.startsWith(chunk)) return undefined;
            if (chunk.startsWith(prev)) {
                this.#buffers.set(id, chunk);
                return chunk.slice(prev.length) || undefined;
            }
        }
        this.#buffers.set(id, prev + chunk);
        return chunk;
    }
    delete(id: string): void {
        this.#buffers.delete(id);
    }
    clear(): void {
        this.#buffers.clear();
    }
}

export interface ResolvedTurnOptions {
    readonly executionMode: ExecutionMode;
    readonly mcpBridge?: DriverMcpInjection;
    readonly approvalProfile: ApprovalProfile;
    readonly explicitApprovalProfile?: ApprovalProfile;
    readonly model?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly cwd: string;
}

export function resolveTurnOptions(
    inst: DriverInstanceConfig,
    ctx: DriverTurnContext,
): ResolvedTurnOptions {
    const { thread } = ctx;
    const modes = [
        thread.executionMode,
        ctx.capabilityBoundary?.executionMode,
        thread.capabilityBoundary?.executionMode,
    ];
    const executionMode: ExecutionMode = modes.includes("devshell-strict")
        ? "devshell-strict"
        : modes.slice(0, 2).includes("devshell-disabled")
          ? "devshell-disabled"
          : ((ctx.capabilityBoundary ?? thread.capabilityBoundary)?.executionMode ??
            thread.executionMode);
    const explicitApprovalProfile =
        ctx.approvalProfile ?? thread.approvalProfile ?? inst.defaultApprovalProfile;
    return {
        executionMode,
        mcpBridge: executionMode === "devshell-disabled" ? undefined : ctx.mcpBridge,
        approvalProfile: explicitApprovalProfile ?? "supervised",
        explicitApprovalProfile,
        model: thread.model ?? inst.model,
        reasoningEffort:
            ctx.reasoningEffort ?? thread.reasoningEffort ?? inst.defaultReasoningEffort,
        cwd: thread.target.worktree?.path ?? thread.target.path,
    };
}

export function buildWarmFingerprint(parts: readonly unknown[], mcp?: DriverMcpInjection): string {
    const mcpKey = mcp
        ? [
              mcp.endpointUrl,
              mcp.bearerToken,
              mcp.serverName,
              mcp.exposureMode ?? "",
              Object.entries(mcp.headers ?? {})
                  .filter(([k]) => k.toLowerCase() !== "authorization")
                  .sort(([a], [b]) => a.localeCompare(b)),
          ]
        : null;
    return JSON.stringify([...parts, mcpKey]);
}
