import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type test from "node:test";

import type * as C from "@portable-devshell/harness-contracts";
import {
    compactObj,
    type DriverToolDescriptor,
    type DriverToolExecutionResult,
    type DriverToolExecutor,
    type DriverTurnContext,
    type DriverTurnEvent,
    type DriverTurnResult,
} from "@portable-devshell/harness-driver-core";

import { evOf, mkTestInst, mkTestThread, NOW, sleep } from "../../driver-core/test/TestFixtures.js";
import {
    AnthropicMessagesChannel,
    createAbortError,
    GoogleGeminiChannel,
    NativeDriver,
    OpenAiResponsesChannel,
    sleepWithAbort,
    type FetchLike,
    type ModelChannel,
    type ModelStreamChunk,
    type ModelStreamRequest,
} from "../src/index.js";

const ABORT_MSG = "Model stream aborted";
export const DONE: ModelStreamChunk = { type: "done" };
export { evOf, NOW, sleep };
export const td = (delta: string): ModelStreamChunk => ({ type: "text_delta", delta });
export const th = (delta: string): ModelStreamChunk => ({ type: "thinking_delta", delta });
export const tc = (id: string, name: string, args: C.JsonObject = {}): ModelStreamChunk => ({
    type: "tool_call",
    id,
    name,
    arguments: args,
});

export const sse = (ev: string, data: unknown) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;
export const evObj = (type: string, rest: Record<string, unknown> = {}) =>
    sse(type, { type, ...rest });
export const oaiDone = (usage?: Record<string, unknown>) =>
    evObj("response.completed", { response: usage ? { usage } : {} });
export const oaiAddFn = (id: string, call_id: string, name: string) =>
    evObj("response.output_item.added", { item: { id, type: "function_call", call_id, name } });
export const oaiFn = (id: string, call_id: string, name: string, args: string) => [
    oaiAddFn(id, call_id, name),
    evObj("response.function_call_arguments.done", { item_id: id, call_id, name, arguments: args }),
];
export const chatSse = (d: unknown) => `data: ${typeof d === "string" ? d : JSON.stringify(d)}\n\n`;
export const chatD = (delta: Record<string, unknown>, finish_reason?: string) =>
    chatSse({ choices: [{ delta, ...(finish_reason ? { finish_reason } : {}) }] });
export const chatTc = (
    fn: { name?: string; arguments: string },
    extra: { index?: number; id?: string } = {},
    finish?: string,
) => chatD({ tool_calls: [{ ...extra, function: fn }] }, finish);

export const aBlk = (
    index: number,
    content_block: Record<string, unknown>,
    ...deltas: Record<string, unknown>[]
) => [
    evObj("content_block_start", { index, content_block }),
    ...deltas.map((delta) => evObj("content_block_delta", { index, delta })),
    evObj("content_block_stop", { index }),
];
export const aThink = (i: number, thinking: string, ...sigs: string[]) =>
    aBlk(
        i,
        { type: "thinking", thinking: "" },
        { type: "thinking_delta", thinking },
        ...sigs.map((signature) => ({ type: "signature_delta", signature })),
    );
export const aText = (i: number, text: string) =>
    aBlk(i, { type: "text", text: "" }, { type: "text_delta", text });
export const aTool = (i: number, id: string, name: string, ...parts: string[]) =>
    aBlk(
        i,
        { type: "tool_use", id, name, input: {} },
        ...parts.map((partial_json) => ({ type: "input_json_delta", partial_json })),
    );
export const aStart = (usage: Record<string, unknown>) =>
    evObj("message_start", { message: { usage } });
export const aEnd = (stop_reason: string, output_tokens: number) => [
    evObj("message_delta", { delta: { stop_reason }, usage: { output_tokens } }),
    evObj("message_stop"),
];

export const mkStream = (chunks: readonly string[], err?: Error) => {
    const enc = new TextEncoder();
    return new ReadableStream<Uint8Array>({
        start(c) {
            for (const ch of chunks) c.enqueue(enc.encode(ch));
            if (err) c.error(err);
            else c.close();
        },
    });
};
export const sseRes = (chunks: readonly string[], status = 200) =>
    new Response(mkStream(chunks), { status, headers: { "content-type": "text/event-stream" } });
export const antTextSse = (text: string, usage: Record<string, number> = {}) => {
    const { output_tokens = 5, ...inU } = usage;
    return sseRes([
        aStart({ input_tokens: 10, ...inU }),
        ...aText(0, text),
        ...aEnd("end_turn", output_tokens),
    ]);
};
export const oaiTextSse = (text: string, usage?: Record<string, unknown>) =>
    sseRes([evObj("response.output_text.delta", { delta: text }), oaiDone(usage)]);
export const gemSse = (chunks: readonly Record<string, unknown>[]) =>
    sseRes(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`));
export const gemCand = (
    parts: readonly Record<string, unknown>[],
    finishReason?: string,
    usageMetadata?: Record<string, number>,
) => ({
    candidates: [{ content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) }],
    ...(usageMetadata ? { usageMetadata } : {}),
});
export const gemTextSse = (text: string, usageMetadata?: Record<string, number>) =>
    gemSse([gemCand([{ text }], "STOP", usageMetadata)]);

export const mkOai = (
    fetchImpl: FetchLike,
    extra: Partial<ConstructorParameters<typeof OpenAiResponsesChannel>[0]> = {},
) =>
    new OpenAiResponsesChannel({
        baseUrl: "https://api.example.test/v1",
        apiKey: "k",
        fetchImpl,
        ...extra,
    });
export const mkAnt = (
    fetchImpl: FetchLike,
    extra: Partial<ConstructorParameters<typeof AnthropicMessagesChannel>[0]> = {},
) =>
    new AnthropicMessagesChannel({
        baseUrl: "https://api.anthropic.test",
        apiKey: "sk-ant-test",
        fetchImpl,
        ...extra,
    });
export const mkGem = (
    fetchImpl: FetchLike,
    extra: Partial<ConstructorParameters<typeof GoogleGeminiChannel>[0]> = {},
) =>
    new GoogleGeminiChannel({
        baseUrl: "https://gemini.example.test",
        apiKey: "k",
        maxRetries: 0,
        fetchImpl,
        ...extra,
    });

export function seqFetch(responses: Array<() => Response>, payloads?: C.JsonObject[]): FetchLike {
    let i = 0;
    return async (_u, init) => {
        payloads?.push(JSON.parse(String(init?.body ?? "{}")) as C.JsonObject);
        return responses[Math.min(i++, responses.length - 1)]!();
    };
}
export const seqDriver = (
    env: Record<string, string>,
    res: Array<() => Response>,
    payloads?: C.JsonObject[],
    extra = {},
) => new NativeDriver({ env, fetchImpl: seqFetch(res, payloads), ...extra });

export const mkThread = (id = "thread-test-1", ov: Partial<C.ThreadRecord> = {}): C.ThreadRecord =>
    mkTestThread("native", {
        id,
        sid: "tst001",
        path: "/tst001/main",
        driverInstanceId: "native-1",
        model: "mock-native-1",
        executionMode: "devshell-strict",
        target: { instance: "local", path: "/repo" },
        title: "Test Thread",
        ...ov,
    });
export const mkInst = (ov: Partial<C.DriverInstanceConfig> = {}): C.DriverInstanceConfig =>
    mkTestInst("native", {
        id: "native-1",
        name: "Native",
        apiProtocol: "openai-responses",
        model: "gpt-5.4",
        ...ov,
    });
export const mkTool = (
    name: string,
    source: DriverToolDescriptor["source"] = "bridge",
    inputSchema: C.JsonObject = { type: "object" },
): DriverToolDescriptor => ({ name, description: name, inputSchema, source });
export const rTool = (
    name: string,
    output = "ok",
    source: DriverToolDescriptor["source"] = "bridge",
) => ({ descriptor: mkTool(name, source), handler: () => ({ output }) });
export const mkMem = (
    key: string,
    title: string,
    content: string,
    ov: Partial<C.MemoryRecord> = {},
): C.MemoryRecord => ({
    id: `mem-${key}`,
    scope: "project",
    projectId: "proj-1",
    key,
    title,
    content,
    tags: ["typescript"],
    createdAt: NOW,
    updatedAt: NOW,
    ...ov,
});
export const att = (
    id: string,
    name: string,
    mimeType: string,
    size: number,
    ov: Partial<C.AttachmentRecord> = {},
): C.AttachmentRecord => ({ id, name, mimeType, size, ...ov });
export const baseItem = (seq: number, turnId = "turn-1", threadId = "t1") => ({
    threadId,
    turnId,
    seq,
    createdAt: NOW,
});
export const uMsg = (
    seq: number,
    text: string,
    turnId = "turn-1",
    threadId = "t1",
    id?: string,
): C.StepItem => ({
    kind: "user_message",
    id: id ?? `u${seq}`,
    text,
    ...baseItem(seq, turnId, threadId),
});
export const aMsg = (
    seq: number,
    text: string,
    turnId = "turn-1",
    threadId = "t1",
): C.StepItem => ({
    kind: "assistant_message",
    id: `a${seq}`,
    text,
    ...baseItem(seq, turnId, threadId),
});
export const thItem = (
    seq: number,
    text: string,
    replayMeta: Record<string, C.JsonValue> | undefined,
    turnId = "turn-1",
    threadId = "t1",
): C.StepItem => ({
    kind: "thinking",
    id: `${turnId}:thinking:0`,
    text,
    ...(replayMeta ? { replayMeta } : {}),
    ...baseItem(seq, turnId, threadId),
});
export const tItem = (
    seq: number,
    callId: string,
    toolName: string,
    input: C.JsonObject,
    output: string,
    turnId = "turn-1",
    threadId = "t1",
    replayMeta?: Record<string, C.JsonValue>,
): C.StepItem => ({
    kind: "tool_call",
    id: replayMeta ? `${turnId}:tool:${callId}` : `tc${seq}`,
    callId,
    toolName,
    source: "bridge",
    input,
    status: "completed",
    output,
    ...(replayMeta ? { replayMeta } : {}),
    ...baseItem(seq, turnId, threadId),
});
export const nMsg = (
    seq: number,
    text: string,
    turnId?: string,
    threadId = "t1",
    id?: string,
): C.StepItem => ({
    kind: "system_notice",
    id: id ?? `n${seq}`,
    threadId,
    ...(turnId ? { turnId } : {}),
    seq,
    level: "info",
    text,
    createdAt: NOW,
});

export async function runTurn(
    driver: NativeDriver,
    ctxOv: Partial<DriverTurnContext> = {},
    instOv: Partial<C.DriverInstanceConfig> = {},
) {
    const events: DriverTurnEvent[] = [];
    const ctx: DriverTurnContext = {
        thread: mkThread(),
        turnId: "turn-1",
        inputText: "Run task",
        mode: "followUp",
        history: [],
        requestApproval: async () => "approve",
        emit: (ev) => events.push(ev),
        signal: new AbortController().signal,
        ...ctxOv,
    };
    return { res: await driver.runTurn(mkInst(instOv), ctx), events };
}
export const mkExec = (
    tools: DriverToolDescriptor[] | (() => DriverToolDescriptor[]),
    callTool: DriverToolExecutor["callTool"] = async () => ({ output: "ok" }),
): DriverToolExecutor => ({
    listTools: async () => (typeof tools === "function" ? tools() : tools),
    callTool,
});
export const endErr = (events: readonly DriverTurnEvent[], callId: string) =>
    evOf(events, "tool_end").find((e) => e.callId === callId)?.error ?? "";
export const hasNotice = (events: readonly DriverTurnEvent[], pat: RegExp, level?: string) =>
    events.some((e) => e.type === "notice" && (!level || e.level === level) && pat.test(e.text));
export const replay = (
    scriptedTurns: ReplayScenario["scriptedTurns"],
    ov: Omit<ReplayScenario, "name" | "inputText" | "scriptedTurns"> & { inputText?: string } = {},
) => runReplayScenario({ name: "t", inputText: "Run", scriptedTurns, ...ov });
export async function drain(
    channel: ModelChannel,
    req: Partial<ModelStreamRequest> & { model: string },
) {
    const chunks: ModelStreamChunk[] = [];
    for await (const c of channel.stream({
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        signal: new AbortController().signal,
        ...req,
    }))
        chunks.push(c);
    return chunks;
}
export async function mkTmp(t: test.TestContext, prefix: string) {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
}
export async function mkSkill(dir: string, rel: string, name: string, desc: string, extra = "") {
    const target = join(dir, rel);
    await mkdir(target, { recursive: true });
    await writeFile(
        join(target, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${desc}${extra ? `\n${extra}` : ""}\n---\nBody`,
        "utf8",
    );
}
export function scripted(
    steps: Array<(req: ModelStreamRequest) => ModelStreamChunk[]>,
    recorded?: ModelStreamRequest[],
    opts?: Omit<ConstructorParameters<typeof NativeDriver>[0], "channelFactory">,
) {
    let idx = 0;
    return new NativeDriver({
        ...opts,
        channelFactory: () => ({
            async *stream(req) {
                recorded?.push({ ...req, messages: [...req.messages], tools: [...req.tools] });
                for (const c of steps[Math.min(idx++, steps.length - 1)]!(req)) yield c;
            },
        }),
    });
}
export const waitAbort = (sig: AbortSignal, onAbort?: () => void) =>
    new Promise<void>((_r, rej) =>
        sig.addEventListener(
            "abort",
            () => {
                onAbort?.();
                rej(Object.assign(new Error("Aborted"), { name: "AbortError" }));
            },
            { once: true },
        ),
    );
export const names = (xs: ReadonlyArray<{ name: string }>) => xs.map((x) => x.name);
export const roles = (xs: ReadonlyArray<{ role: string }>) => xs.map((x) => x.role);
export const mkt = (list: string) => list.split(" ").map((n) => mkTool(n));
export const assertAll = (text: string, yes: readonly RegExp[], no: readonly RegExp[] = []) => {
    for (const p of yes) assert.match(text, p);
    for (const p of no) assert.doesNotMatch(text, p);
};
export const b64Img = (data: string, extra: Record<string, unknown> = {}) => ({
    type: "image",
    source: { type: "base64", media_type: "image/png", data },
    ...extra,
});
export const readTool = mkTool("ds_file_read", "bridge", {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
});

export interface ScriptedModelChannelOptions {
    turns?: readonly (readonly ModelStreamChunk[])[];
    chunkDelayMs?: number;
}

export class ScriptedModelChannel implements ModelChannel {
    private readonly scriptedTurns: readonly (readonly ModelStreamChunk[])[];
    private readonly chunkDelayMs: number;
    private turnIndex = 0;
    readonly recordedRequests: ModelStreamRequest[] = [];

    constructor(options: ScriptedModelChannelOptions = {}) {
        this.scriptedTurns = options.turns ?? [];
        this.chunkDelayMs = options.chunkDelayMs ?? 0;
    }

    async *stream(req: ModelStreamRequest): AsyncIterable<ModelStreamChunk> {
        this.recordedRequests.push({
            ...req,
            messages: req.messages.map((m) => ({
                ...m,
                ...compactObj({
                    contentParts: m.contentParts && [...m.contentParts],
                    thinkingBlocks: m.thinkingBlocks && [...m.thinkingBlocks],
                    toolCalls: m.toolCalls?.map((tc) => ({ ...tc })),
                }),
            })),
            tools: [...req.tools],
        });
        const chunks = this.scriptedTurns[this.turnIndex++] ?? [DONE];
        for (const chunk of chunks) {
            if (req.signal.aborted) throw createAbortError(req.signal, ABORT_MSG);
            if (this.chunkDelayMs > 0)
                await sleepWithAbort(this.chunkDelayMs, req.signal, ABORT_MSG);
            if (req.signal.aborted) throw createAbortError(req.signal, ABORT_MSG);
            yield chunk;
        }
    }
}

export interface ReplayToolContext {
    callIndex: number;
    signal: AbortSignal;
    onProgress?: (chunk: string) => void;
    steer: (message: string) => Promise<boolean>;
    abort: () => Promise<void>;
}

export type ReplayToolHandler = (
    input: C.JsonValue,
    context: ReplayToolContext,
) => Promise<DriverToolExecutionResult> | DriverToolExecutionResult;

export interface ReplayToolSpec {
    descriptor: DriverToolDescriptor;
    handler: ReplayToolHandler;
}

export interface ReplaySteerTrigger {
    afterToolCall: number;
    message: string;
}

export interface ReplayScenario {
    name?: string;
    inputText: string;
    history?: readonly C.StepItem[];
    memorySnippets?: readonly C.MemoryRecord[];
    projectInstructions?: string;
    scriptedTurns: readonly (readonly ModelStreamChunk[])[];
    tools?: readonly ReplayToolSpec[];
    steers?: readonly ReplaySteerTrigger[];
    approvalDecision?: C.ApprovalDecision;
    approvalProfile?: C.ApprovalProfile;
    reasoningEffort?: C.ReasoningEffort;
    attachments?: readonly C.AttachmentRecord[];
    onApprovalRequest?: (toolName: string, input?: C.JsonValue) => C.ApprovalDecision | void;
    requireApprovalForTools?: readonly string[];
    maxSteps?: number;
    maxCharBudget?: number;
    chunkDelayMs?: number;
    thread?: Partial<C.ThreadRecord>;
    instance?: Partial<C.DriverInstanceConfig>;
    signal?: AbortSignal;
}

export interface RecordedToolInvocation {
    callIndex: number;
    name: string;
    input: C.JsonValue;
    output?: string;
    isError?: boolean;
    durationMs: number;
}

export interface ReplayResult {
    result: DriverTurnResult;
    events: DriverTurnEvent[];
    toolInvocations: RecordedToolInvocation[];
    modelRequests: ModelStreamRequest[];
}

export async function runReplayScenario(s: ReplayScenario): Promise<ReplayResult> {
    const now = "2026-01-01T00:00:00.000Z";
    const thread: C.ThreadRecord = {
        id: "thread-replay-1",
        sid: "rep001",
        projectId: "proj-replay",
        path: "/rep001/main",
        origin: "user",
        lifecycle: "alive",
        runState: "running",
        driverInstanceId: "native-replay",
        driverKind: "native",
        model: "replay-model",
        executionMode: "devshell-strict",
        target: { instance: "local", path: "/workspace" },
        title: s.name ?? "Replay Thread",
        pendingApprovalCount: 0,
        createdAt: now,
        updatedAt: now,
        ...s.thread,
    };
    const instance: C.DriverInstanceConfig = {
        id: thread.driverInstanceId,
        name: "Replay Native Driver",
        driver: "native",
        enabled: true,
        model: thread.model ?? "replay-model",
        apiProtocol: "openai-responses",
        ...s.instance,
    };
    const channel = new ScriptedModelChannel({
        turns: s.scriptedTurns,
        chunkDelayMs: s.chunkDelayMs,
    });
    const driver = new NativeDriver({
        channelFactory: () => channel,
        maxSteps: s.maxSteps,
        maxCharBudget: s.maxCharBudget,
        requireApprovalForTools: s.requireApprovalForTools,
    });
    const events: DriverTurnEvent[] = [];
    const toolInvocations: RecordedToolInvocation[] = [];
    const tools = s.tools ?? [];
    let callCounter = 0;
    const result = await driver.runTurn(instance, {
        thread,
        turnId: "turn-replay-1",
        inputText: s.inputText,
        mode: "followUp",
        history: s.history ?? [],
        ...compactObj({
            approvalProfile: s.approvalProfile,
            reasoningEffort: s.reasoningEffort,
            attachments: s.attachments,
            memorySnippets: s.memorySnippets,
            projectInstructions: s.projectInstructions,
        }),
        toolExecutor: {
            listTools: async () => tools.map((t) => t.descriptor),
            async callTool(name, input, signal, onProgress) {
                const callIndex = ++callCounter;
                const t0 = Date.now();
                const spec = tools.find((t) => t.descriptor.name === name);
                const res = spec
                    ? await spec.handler(input, {
                          callIndex,
                          signal,
                          ...compactObj({ onProgress }),
                          steer: (msg) => driver.steer(thread.id, msg),
                          abort: () => driver.abort(thread.id),
                      })
                    : { output: `Unknown replay tool "${name}"`, isError: true };
                toolInvocations.push({
                    callIndex,
                    name,
                    input,
                    output: res.output,
                    isError: res.isError,
                    durationMs: Date.now() - t0,
                });
                for (const st of spec ? (s.steers ?? []) : [])
                    if (st.afterToolCall === callIndex) await driver.steer(thread.id, st.message);
                return res;
            },
        },
        requestApproval: async (req) =>
            s.onApprovalRequest?.(req.toolName, req.input) ?? s.approvalDecision ?? "approve",
        emit: (ev) => events.push(ev),
        signal: s.signal ?? new AbortController().signal,
    });
    return { result, events, toolInvocations, modelRequests: channel.recordedRequests };
}
