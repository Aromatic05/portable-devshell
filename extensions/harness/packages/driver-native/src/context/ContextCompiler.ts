import type * as C from "@portable-devshell/harness-contracts";
import {
    asString,
    compactObj,
    isRecord,
    loadAttachmentImageBase64Sync,
    type DriverToolDescriptor,
} from "@portable-devshell/harness-driver-core";
import type {
    CompiledContentPart,
    CompiledImagePart,
    CompiledMessage,
    CompiledReasoningBlock,
} from "../channel/Types.js";
import { DEFAULT_NATIVE_SYSTEM_PROMPT } from "./SystemPrompt.js";
export { DEFAULT_NATIVE_SYSTEM_PROMPT };
export const PLAN_MODE_SYSTEM_INSTRUCTION =
    "## Plan Mode (Read-Only)\nYou are in read-only planning mode (`plan`). Only read-only inspection tools are available. Do not modify files, execute shell commands, or mutate workspace state; focus on researching the codebase and producing a clear, actionable plan.";
export const DEFAULT_MAX_SUMMARY_CHARS = 4_000;
export const MAX_INLINE_MEMORY_CHARS = 1_800;
export const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000;
export const DEFAULT_OUTPUT_RESERVE_TOKENS = 16_384;
export const DEFAULT_CONTEXT_THRESHOLD_RATIO = 0.75;
export const ESTIMATED_IMAGE_CHARS = 4_800;
export interface AssistantStepReplayMetadata {
    readonly groupKey?: string;
    readonly thinkingBlocks?: readonly CompiledReasoningBlock[];
    readonly reasoningContent?: string;
    readonly toolCallItemId?: string;
}
export function serializeReplayMetadata(
    meta: AssistantStepReplayMetadata | undefined,
): Record<string, C.JsonValue> | undefined {
    if (!meta) return undefined;
    const thinkingBlocks: C.JsonValue[] | undefined = meta.thinkingBlocks?.length
        ? meta.thinkingBlocks.map((b): C.JsonObject =>
              b.type === "redacted_thinking"
                  ? { type: "redacted_thinking", data: b.data }
                  : {
                        type: "thinking",
                        thinking: b.thinking,
                        ...compactObj({ signature: b.signature, providerData: b.providerData }),
                    },
          )
        : undefined;
    const out = compactObj({
        groupKey: meta.groupKey,
        thinkingBlocks,
        reasoningContent: meta.reasoningContent,
        toolCallItemId: meta.toolCallItemId,
    }) as Record<string, C.JsonValue>;
    return Object.keys(out).length > 0 ? out : undefined;
}
export function deserializeReplayMetadata(
    raw: Record<string, C.JsonValue> | undefined,
): AssistantStepReplayMetadata | undefined {
    if (!raw || !isRecord(raw)) return undefined;
    const groupKey = asString(raw.groupKey)?.trim() || undefined;
    const reasoningContent =
        typeof raw.reasoningContent === "string" && raw.reasoningContent.length > 0
            ? raw.reasoningContent
            : undefined;
    const toolCallItemId = asString(raw.toolCallItemId)?.trim() || undefined;
    const thinkingBlocks: CompiledReasoningBlock[] = [];
    if (Array.isArray(raw.thinkingBlocks)) {
        for (const entry of raw.thinkingBlocks) {
            if (!isRecord(entry)) continue;
            const kind = asString(entry.type);
            if (kind === "redacted_thinking" && typeof entry.data === "string") {
                thinkingBlocks.push({ type: "redacted_thinking", data: entry.data });
            } else if (kind === "thinking") {
                const thinking = typeof entry.thinking === "string" ? entry.thinking : "";
                const signature =
                    typeof entry.signature === "string" && entry.signature.length > 0
                        ? entry.signature
                        : undefined;
                const providerData = isRecord(entry.providerData)
                    ? (entry.providerData as C.JsonObject)
                    : undefined;
                thinkingBlocks.push({
                    type: "thinking",
                    thinking,
                    ...compactObj({ signature, providerData }),
                });
            }
        }
    }
    const result: AssistantStepReplayMetadata = compactObj({
        groupKey,
        thinkingBlocks: thinkingBlocks.length > 0 ? thinkingBlocks : undefined,
        reasoningContent,
        toolCallItemId,
    });
    return Object.keys(result).length > 0 ? result : undefined;
}
export interface DynamicBudgetOptions {
    contextWindow?: number;
    tools?: readonly DriverToolDescriptor[];
    reserveOutputTokens?: number;
    thresholdRatio?: number;
}
export interface ContextCompilerOptions extends DynamicBudgetOptions {
    systemPrompt?: string;
    globalPrompt?: string;
    driverPromptAppendix?: string;
    promptSections?: C.PromptSectionToggles;
    projectInstructions?: string;
    approvalProfile?: C.ApprovalProfile;
    memorySnippets?: readonly C.MemoryRecord[];
    maxInlineMemoryChars?: number;
    compactionSummary?: string;
    maxCharBudget?: number;
    maxSummaryChars?: number;
    maxStaleToolResultChars?: number;
    keepRecentItems?: number;
    currentInput?: string;
    currentTurnId?: string;
    attachments?: readonly (C.AttachmentRecord | C.AttachmentRef)[];
    steeringMessages?: readonly string[];
    stepMetadataByItemId?: ReadonlyMap<string, AssistantStepReplayMetadata>;
}
export interface CompiledContextResult {
    messages: CompiledMessage[];
    estimatedChars: number;
    compactedCount: number;
    prunedToolResultCount: number;
    compactionSummary?: string;
}
export function computeDynamicCharBudget(opts: DynamicBudgetOptions = {}): number {
    const win =
        opts.contextWindow && opts.contextWindow > 0
            ? opts.contextWindow
            : DEFAULT_CONTEXT_WINDOW_TOKENS;
    const reserve = Math.min(
        opts.reserveOutputTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS,
        Math.floor(win * 0.25),
    );
    const ratio = opts.thresholdRatio ?? DEFAULT_CONTEXT_THRESHOLD_RATIO;
    const toolToks = opts.tools?.length ? Math.ceil(JSON.stringify(opts.tools).length / 4) : 0;
    return Math.max(4_000, Math.floor((win - reserve) * ratio) - toolToks) * 4;
}
const trunc = (s: string, max: number) =>
    max <= 0 ? "" : s.length <= max ? s : max <= 3 ? s.slice(0, max) : `${s.slice(0, max - 3)}...`;
const flat = (s: string, max: number) => trunc(s.replace(/\s+/gu, " ").trim(), max);
function pruneToolOutput(content: string, max: number): string {
    if (content.length <= max || max < 80) return content;
    const head = Math.max(32, Math.floor(max * 0.6));
    const tail = Math.max(20, Math.floor(max * 0.25));
    const omitted = content.length - head - tail;
    return omitted <= 32
        ? content
        : `${content.slice(0, head)}\n\n... [pruned ${omitted} chars of older tool output] ...\n\n${content.slice(content.length - tail)}`;
}
function estimateMsgChars(m: CompiledMessage): number {
    let n =
        m.role.length +
        m.content.length +
        8 +
        (m.reasoningContent?.length ?? 0) +
        (m.toolCallId?.length ?? 0);
    for (const p of m.contentParts ?? []) if (p.type === "image") n += ESTIMATED_IMAGE_CHARS;
    for (const b of m.thinkingBlocks ?? [])
        n += b.type === "thinking" ? b.thinking.length + (b.signature?.length ?? 0) : 64;
    for (const c of m.toolCalls ?? [])
        n += c.id.length + c.name.length + JSON.stringify(c.arguments).length + 12;
    return n;
}
const sumChars = (msgs: readonly CompiledMessage[]) =>
    msgs.reduce((s, m) => s + estimateMsgChars(m), 0);
export function formatUserMessageWithAttachments(
    text: string,
    atts?: readonly (C.AttachmentRecord | C.AttachmentRef)[],
): string {
    if (!atts?.length) return text;
    const refs = atts.map((a) => {
        const d = [
            a.mimeType,
            a.size !== undefined && `${a.size} bytes`,
            a.path ? `path=${a.path}` : a.url && `url=${a.url}`,
        ].filter(Boolean);
        return d.length ? `${a.name} (${d.join(", ")})` : a.name;
    });
    const suffix = `[Attachments: ${refs.join("; ")}]`;
    return text.length ? `${text}\n\n${suffix}` : suffix;
}
function formatMemoryMessage(
    snippets: readonly C.MemoryRecord[],
    maxRaw = MAX_INLINE_MEMORY_CHARS,
): CompiledMessage | undefined {
    if (!snippets.length) return undefined;
    const sorted = [...snippets].sort(
        (a, b) =>
            a.scope.localeCompare(b.scope) ||
            a.key.localeCompare(b.key) ||
            a.id.localeCompare(b.id),
    );
    const maxChars = Math.max(128, maxRaw);
    const lines = ["## Relevant Memory"];
    const footer = (n: number) =>
        `(+${n} more memories; use memory(action="search"|"get") via tool_search)`;
    let len = lines[0].length;
    let omitted = 0;
    for (let i = 0; i < sorted.length; i += 1) {
        const r = sorted[i];
        const ex = flat(r.content, 180);
        const entry = `- [${r.scope}/${r.key}] ${r.title}${ex ? `: ${ex}` : ""}`;
        const rem = sorted.length - i - 1;
        const reserve = rem > 0 ? 1 + footer(rem).length : 0;
        if (len + 1 + entry.length + reserve <= maxChars) {
            lines.push(entry);
            len += 1 + entry.length;
            continue;
        }
        if (lines.length === 1 && maxChars - len - 1 - reserve >= 24) {
            lines.push(trunc(entry, maxChars - len - 1 - reserve));
            omitted = rem;
        } else omitted = sorted.length - i;
        break;
    }
    if (omitted > 0) lines.push(footer(omitted));
    return { role: "system", content: lines.join("\n") };
}
function buildUserMessage(
    text: string,
    atts?: readonly (C.AttachmentRecord | C.AttachmentRef)[],
): CompiledMessage {
    const content = formatUserMessageWithAttachments(text, atts);
    const images: CompiledImagePart[] = [];
    for (const a of atts ?? []) {
        const img = loadAttachmentImageBase64Sync(a);
        if (img) {
            images.push({
                type: "image",
                mimeType: img.mimeType,
                dataUrl: `data:${img.mimeType};base64,${img.base64Data}`,
                base64Data: img.base64Data,
                name: img.name,
            });
        }
    }
    if (!images.length) return { role: "user", content };
    const contentParts: CompiledContentPart[] = [{ type: "text", text: content }, ...images];
    return { role: "user", content, contentParts };
}
function groupHistory(
    history: readonly C.StepItem[],
    curUserIdx: number,
    overrideInput?: string,
    overrideAtts?: readonly (C.AttachmentRecord | C.AttachmentRef)[],
    metaMap?: ReadonlyMap<string, AssistantStepReplayMetadata>,
): Array<{ readonly startIndex: number; messages: CompiledMessage[] }> {
    const groups: Array<{ readonly startIndex: number; messages: CompiledMessage[] }> = [];
    const sameGrp = (a?: string, b?: string) => !a || !b || a === b;
    const getMeta = (item: C.StepItem): AssistantStepReplayMetadata | undefined =>
        metaMap?.get(item.id) ??
        ((item.kind === "thinking" || item.kind === "tool_call") && item.replayMeta
            ? deserializeReplayMetadata(item.replayMeta)
            : undefined);
    for (let i = 0; i < history.length;) {
        const it = history[i];
        if (it.kind === "user_message") {
            const cur = i === curUserIdx;
            const atts =
                cur && !it.attachments?.length && overrideAtts?.length
                    ? overrideAtts
                    : it.attachments;
            groups.push({
                startIndex: i++,
                messages: [buildUserMessage(cur && overrideInput ? overrideInput : it.text, atts)],
            });
            continue;
        }
        if (it.kind !== "thinking" && it.kind !== "assistant_message" && it.kind !== "tool_call") {
            const content =
                it.kind === "diff_summary"
                    ? `[Diff Summary${it.checkpointRef ? ` (checkpoint: ${it.checkpointRef})` : ""}]\n${it.files.map((f) => `- ${f.path} (+${f.additions}/-${f.deletions})`).join("\n")}`
                    : it.kind === "agent_event"
                      ? `[Agent Event ${it.eventKind} ${it.targetPath}] ${it.summary}`
                      : it.kind === "approval"
                        ? `[Approval ${it.status}${it.decision ? `:${it.decision}` : ""}] ${it.toolName}: ${it.summary}`
                        : it.kind === "ui_render"
                          ? `[UI] ${it.plainText ?? it.spec.summary ?? it.spec.title ?? "[UI]"}`
                          : `[Notice:${it.level}] ${it.text}`;
            groups.push({ startIndex: i++, messages: [{ role: "user", content }] });
            continue;
        }
        const startIndex = i;
        const blocks: CompiledReasoningBlock[] = [];
        let reasoning: string | undefined;
        let gKey = getMeta(it)?.groupKey;
        const seenBlocks = new Set<string>();
        const addMeta = (m?: AssistantStepReplayMetadata, join = true) => {
            if (m?.thinkingBlocks) {
                const addedKeys: string[] = [];
                for (const b of m.thinkingBlocks) {
                    const key = JSON.stringify(b);
                    if (!seenBlocks.has(key)) {
                        addedKeys.push(key);
                        blocks.push(b);
                    }
                }
                for (const key of addedKeys) seenBlocks.add(key);
            }
            if (m?.reasoningContent)
                reasoning =
                    reasoning && join
                        ? reasoning === m.reasoningContent
                            ? reasoning
                            : `${reasoning}\n${m.reasoningContent}`
                        : (reasoning ?? m.reasoningContent);
        };
        if (it.kind === "thinking") {
            while (i < history.length && history[i].kind === "thinking") {
                const m = getMeta(history[i]);
                if (!sameGrp(gKey, m?.groupKey)) break;
                addMeta(m, true);
                i += 1;
            }
            const f = history[i];
            const fm = f ? getMeta(f) : undefined;
            if (
                !f ||
                (f.kind !== "assistant_message" && f.kind !== "tool_call") ||
                f.turnId !== it.turnId ||
                !sameGrp(gKey, fm?.groupKey)
            ) {
                groups.push({ startIndex, messages: [] });
                continue;
            }
            gKey ??= fm?.groupKey;
        }
        let text = "";
        const msg = history[i];
        if (msg?.kind === "assistant_message") {
            text = msg.text;
            addMeta(getMeta(msg), true);
            i += 1;
        }
        const tools: C.ToolCallStepItem[] = [];
        while (i < history.length) {
            const c = history[i];
            const cm = c.kind === "tool_call" ? getMeta(c) : undefined;
            if (c.kind !== "tool_call" || c.turnId !== it.turnId || !sameGrp(gKey, cm?.groupKey))
                break;
            gKey ??= cm?.groupKey;
            addMeta(cm, false);
            tools.push(c);
            i += 1;
        }
        const toolCalls = tools.map((tc) => ({
            id: tc.callId,
            ...compactObj({ itemId: getMeta(tc)?.toolCallItemId }),
            name: tc.toolName.startsWith("tool_call -> ") ? "tool_call" : tc.toolName,
            arguments: tc.input,
        }));
        const messages: CompiledMessage[] = [];
        if (text || toolCalls.length || blocks.length || reasoning !== undefined) {
            messages.push({
                role: "assistant",
                content: text,
                ...compactObj({
                    thinkingBlocks: blocks.length ? blocks : undefined,
                    reasoningContent: reasoning,
                    toolCalls: toolCalls.length ? toolCalls : undefined,
                }),
            });
            for (const tc of tools) {
                const isErr =
                    tc.status === "failed" || tc.status === "cancelled" || Boolean(tc.error);
                messages.push({
                    role: "tool",
                    toolCallId: tc.callId,
                    content: isErr
                        ? `Error: ${tc.error ?? "Tool execution failed"}`
                        : (tc.output ?? ""),
                    ...compactObj({ isError: isErr ? true : undefined }),
                });
            }
        }
        groups.push({ startIndex, messages });
    }
    return groups;
}
export function formatStepItemLine(it: C.StepItem, verbose = false): string {
    if (it.kind === "user_message")
        return verbose ? `User: ${it.text.slice(0, 2_000)}` : `- User: ${flat(it.text, 160)}`;
    if (it.kind === "assistant_message")
        return !it.text.trim()
            ? ""
            : verbose
              ? `Assistant: ${it.text.slice(0, 2_000)}`
              : `- Assistant: ${flat(it.text, 160)}`;
    if (it.kind === "tool_call") {
        if (verbose)
            return `Tool ${it.toolName}(${JSON.stringify(it.input).slice(0, 300)}) [${it.status}]: ${it.error ? `ERROR: ${it.error.slice(0, 600)}` : (it.output ?? "").slice(0, 600)}`;
        const d =
            it.error !== undefined
                ? `error=${flat(it.error, 100)}`
                : it.output !== undefined
                  ? `output=${flat(it.output, 100)}`
                  : "no output";
        return `- Tool ${it.toolName} (${it.status}): ${d}`;
    }
    if (it.kind === "diff_summary")
        return verbose
            ? `Diff: ${it.files.map((f) => `${f.path} (+${f.additions}/-${f.deletions})`).join(", ")}`
            : `- Diff (${it.files.length} files): ${trunc(it.files.map((f) => f.path).join(", "), 120)}`;
    if (it.kind === "agent_event")
        return verbose
            ? `AgentEvent(${it.eventKind} ${it.targetPath}): ${it.summary}`
            : `- Agent ${it.targetPath} (${it.eventKind}): ${trunc(it.summary, 120)}`;
    if (it.kind === "approval")
        return verbose
            ? `Approval(${it.toolName} ${it.status}): ${it.summary}`
            : `- Approval ${it.toolName} (${it.status}): ${trunc(it.summary, 100)}`;
    if (it.kind === "system_notice")
        return verbose
            ? `Notice(${it.level}): ${it.text}`
            : `- Notice (${it.level}): ${trunc(it.text, 120)}`;
    if (it.kind === "ui_render") {
        const txt = it.plainText ?? it.spec.summary ?? it.spec.title ?? "[UI]";
        return verbose ? `UI: ${txt.slice(0, 2_000)}` : `- UI: ${flat(txt, 160)}`;
    }
    return "";
}
export function serializeTranscript(items: readonly C.StepItem[], maxChars = 48_000): string {
    const lines: string[] = [];
    for (let total = 0, i = 0; i < items.length; i += 1) {
        const line = formatStepItemLine(items[i], true);
        if (!line) continue;
        if (total + line.length + 1 > maxChars) {
            lines.push("... [earlier entries truncated for summarization]");
            break;
        }
        lines.push(line);
        total += line.length + 1;
    }
    return lines.join("\n");
}
export function summarizeForCompaction(
    items: readonly C.StepItem[],
    maxChars = DEFAULT_MAX_SUMMARY_CHARS,
): string {
    if (!items.length || maxChars <= 0) return "";
    const header = `[Compacted History Summary: ${items.length} earlier items]`;
    if (header.length >= maxChars) return trunc(header, maxChars);
    const lines = [header];
    let len = header.length;
    let omitted = 0;
    for (let i = 0; i < items.length; i += 1) {
        const entry = formatStepItemLine(items[i], false);
        if (!entry) continue;
        if (len + 1 + entry.length + (items.length - i > 1 ? 36 : 0) > maxChars) {
            omitted = items.length - i;
            break;
        }
        lines.push(entry);
        len += 1 + entry.length;
    }
    const foot = omitted > 0 ? `- ... (${omitted} more items omitted)` : "";
    if (foot && len + 1 + foot.length <= maxChars) lines.push(foot);
    return trunc(lines.join("\n"), maxChars);
}
export function compileContext(
    history: readonly C.StepItem[],
    opts: ContextCompilerOptions = {},
): CompiledContextResult {
    const budget = opts.maxCharBudget ?? computeDynamicCharBudget(opts);
    const maxSum =
        opts.maxSummaryChars ??
        Math.min(DEFAULT_MAX_SUMMARY_CHARS, Math.max(256, Math.floor(budget * 0.4)));
    const sections = opts.promptSections;
    const sysContent = [
        (opts.systemPrompt ?? DEFAULT_NATIVE_SYSTEM_PROMPT).trim(),
        sections?.globalPrompt !== false &&
            opts.globalPrompt?.trim() &&
            `## Global Instructions\n${opts.globalPrompt.trim()}`,
        opts.driverPromptAppendix?.trim() &&
            `## Agent Instructions\n${opts.driverPromptAppendix.trim()}`,
        sections?.projectInstructions !== false &&
            opts.projectInstructions?.trim() &&
            `## Project Instructions\n${opts.projectInstructions.trim()}`,
        opts.approvalProfile === "plan" && PLAN_MODE_SYSTEM_INSTRUCTION,
    ]
        .filter(Boolean)
        .join("\n\n");
    const memMsg =
        sections?.memory !== false && opts.memorySnippets
            ? formatMemoryMessage(opts.memorySnippets, opts.maxInlineMemoryChars)
            : undefined;
    const prefix: CompiledMessage[] = [
        { role: "system", content: sysContent },
        ...(memMsg ? [memMsg] : []),
    ];
    let curUserIdx = -1;
    for (let i = history.length - 1; opts.currentTurnId && i >= 0; i -= 1)
        if (history[i].kind === "user_message" && history[i].turnId === opts.currentTurnId) {
            curUserIdx = i;
            break;
        }
    const tail: CompiledMessage[] = [
        ...(curUserIdx === -1 && (opts.currentInput || opts.attachments?.length)
            ? [buildUserMessage(opts.currentInput ?? "", opts.attachments)]
            : []),
        ...(opts.steeringMessages ?? [])
            .map((s) => s.trim())
            .filter(Boolean)
            .map((content) => ({ role: "user" as const, content })),
    ];
    const groups = groupHistory(
        history,
        curUserIdx,
        opts.currentInput,
        opts.attachments,
        opts.stepMetadataByItemId,
    );
    const existingSum = opts.compactionSummary?.trim();
    const fixedChars =
        sumChars(prefix) +
        sumChars(tail) +
        (existingSum ? estimateMsgChars({ role: "user", content: existingSum }) : 0);
    let groupChars = groups.map((g) => sumChars(g.messages));
    let histChars = groupChars.reduce((a, b) => a + b, 0);
    let prunedToolResultCount = 0;
    if (fixedChars + histChars > budget && groups.length > 1) {
        const boundary = Math.max(
            0,
            groups.length - Math.min(groups.length, Math.max(2, opts.keepRecentItems ?? 2)),
        );
        const staleMax =
            opts.maxStaleToolResultChars ??
            Math.min(1_600, Math.max(240, Math.floor(budget * 0.15)));
        for (let g = 0; g < boundary; g += 1)
            groups[g].messages = groups[g].messages.map((m) => {
                if (m.role !== "tool" || m.content.length <= staleMax) return m;
                const p = pruneToolOutput(m.content, staleMax);
                return p.length < m.content.length
                    ? (prunedToolResultCount++, { ...m, content: p })
                    : m;
            });
        if (prunedToolResultCount > 0) {
            groupChars = groups.map((g) => sumChars(g.messages));
            histChars = groupChars.reduce((a, b) => a + b, 0);
        }
    }
    let splitIdx = 0;
    let combinedSummary = existingSum || undefined;
    if (fixedChars + histChars > budget && groups.length > 0) {
        const minKeep = Math.min(history.length, Math.max(0, opts.keepRecentItems ?? 2));
        const avail = Math.max(
            0,
            budget - fixedChars - Math.min(maxSum, Math.floor(budget * 0.25)),
        );
        let keptFrom = groups.length;
        for (let recent = 0, g = groups.length - 1; g >= 0; g -= 1) {
            const kept =
                keptFrom < groups.length ? history.length - groups[keptFrom].startIndex : 0;
            if (kept >= minKeep && recent + groupChars[g] > avail) break;
            recent += groupChars[g];
            keptFrom = g;
        }
        splitIdx = keptFrom === 0 && groups.length > 1 && history.length > minKeep ? 1 : keptFrom;
        if (splitIdx > 0) {
            const lead = (idx: number) =>
                groups.slice(idx).find((g) => g.messages.length)?.messages[0].role;
            const bad = (idx: number) => lead(idx) === "assistant" || lead(idx) === "tool";
            if (bad(splitIdx)) {
                let fwd = splitIdx;
                while (fwd < groups.length && bad(fwd)) fwd += 1;
                if (fwd < groups.length) splitIdx = fwd;
                else {
                    let bwd = splitIdx - 1;
                    while (bwd > 0 && groups[bwd].messages[0]?.role !== "user") bwd -= 1;
                    splitIdx = bwd > 0 && lead(bwd) === "user" && !tail.length ? bwd : fwd;
                }
            }
            const itemSplit =
                splitIdx < groups.length ? groups[splitIdx].startIndex : history.length;
            const gen = summarizeForCompaction(history.slice(0, itemSplit), maxSum);
            combinedSummary = existingSum ? trunc(`${existingSum}\n\n${gen}`, maxSum) : gen;
        }
    }
    const messages: CompiledMessage[] = [
        ...prefix,
        ...(combinedSummary ? [{ role: "user" as const, content: combinedSummary }] : []),
        ...groups.slice(splitIdx).flatMap((g) => g.messages),
        ...tail,
    ];
    return {
        messages,
        estimatedChars: sumChars(messages),
        compactedCount:
            splitIdx === 0
                ? 0
                : splitIdx < groups.length
                  ? groups[splitIdx].startIndex
                  : history.length,
        prunedToolResultCount,
        ...compactObj({ compactionSummary: combinedSummary }),
    };
}
