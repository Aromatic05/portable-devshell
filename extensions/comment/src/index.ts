import type { ExtensionDatabaseCapability } from "@portable-devshell/extension/database";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
    ExtensionError,
    type ExtensionContext,
    type ExtensionJsonValue,
} from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import type { CodeObjectInvocationContext } from "@portable-devshell/extension/code";
import type { ExtensionContextEnvironmentRetiredEvent } from "@portable-devshell/extension/context";
import type {
    ExtensionInstanceEventPublishCapability,
    ExtensionInstanceGenerationRetiredEvent,
    ExtensionInstanceObserveCapability,
} from "@portable-devshell/extension/instance";
import {
    review,
    rewrite,
    type ToolCallReviewBinding,
    type ToolCallReviewInvocation,
    type ToolCallReviewResult,
    type ToolCallRewriteBinding,
    type ToolCallRewriteInvocation,
} from "@portable-devshell/extension/toolcall";
import type {
    ContextMessageListInput,
    ContextMessageQueueInput,
    ContextMessageReadResult,
    ContextMessageRecord,
    JsonValue,
    MessageEntry,
    MessageListInput,
    MessagePreferencesPatch,
    MessagePreferencesSnapshot,
    MessageEventType,
} from "@portable-devshell/shared";

import { CommentService } from "./comment/CommentService.js";
import { MessageService } from "./message/MessageService.js";
import { parseMessagePreferencesPatch } from "./message/preference/Model.js";
import { MessagePreferenceStore } from "./message/preference/Store.js";
import { MessageStore } from "./message/store/MessageStore.js";
import { migrateMessageDatabase } from "./message/migration/index.js";
import { createMessageSubscriptionBinding } from "./message/Subscription.js";
import { resolveToolCallHints } from "./hint/Resolver.js";
import { mergeComments } from "./comment/Merge.js";
import { CommentReportService } from "./comment/report/Service.js";
import { createMailingService, registerMailing, type MailingRuntime } from "./mailing/index.js";
import type { MailingNotificationIdentity } from "./mailing/Service.js";
import { createProgressCapabilityBinding } from "./CommentCapability.js";
import { TerminalHandoffWatcher } from "./handoff/Watcher.js";

export {
    createMemoryCapabilityBinding,
    createProgressCapabilityBinding,
    memoryCapability,
    memoryCapabilityDescriptor,
    messageCapability,
    messageCapabilityDescriptor,
    progressCapability,
    progressCapabilityDescriptor,
} from "./CommentCapability.js";

export type CommentControlDecision =
    | { readonly kind: "allow" }
    | {
          readonly comment: string;
          readonly commentId: string;
          readonly kind: "push";
          readonly toolCallBudget: number;
      }
    | {
          readonly comment: string;
          readonly commentId: string;
          readonly kind: "resume";
      }
    | {
          readonly comment?: string;
          readonly commentId: string;
          readonly kind: "stop";
      };

export interface CommentExtensionInstance {
    appendEvent(
        type: Extract<MessageEventType, `context.message.${string}`>,
        data: JsonValue,
    ): Promise<void>;
    messageDatabaseFile: string;
    enabled: boolean;
    key: object;
    name: string;
}

export interface CommentInstanceSource {
    list(): readonly CommentExtensionInstance[];
    onChange(listener: () => void): () => void;
}

export interface CommentPort {
    queue(
        instance: string,
        ctxId: string,
        text: string,
        identity?: MailingNotificationIdentity,
    ): Promise<void>;
    consumePending(
        instance: string,
        ctxId: string,
        callId: string,
    ): Promise<ContextMessageReadResult>;
    failPending(instance: string, ctxId: string, reason: string): Promise<ContextMessageRecord[]>;
    pendingReport(
        instance: string,
        ctxId: string,
    ): Promise<{
        push?: { commentId: string; message: string };
        replyCommentId?: string;
    }>;
    reportProgress(instance: string, ctxId: string, message: string, callId: string): Promise<void>;
    reviewToolCall(
        instance: string,
        ctxId: string,
        toolName: string,
        requestId?: string,
    ): Promise<CommentControlDecision>;
}

export interface MessageHistoryPort {
    list(instance: string, input?: MessageListInput): Promise<MessageEntry[]>;
    recordReport(
        instance: string,
        input: {
            callId: string;
            createdAt?: string;
            ctxId: string;
            push?: { commentId: string; message: string };
            replyCommentId?: string;
            text: string;
        },
    ): Promise<void>;
}

interface CommentExtensionInstanceState {
    readonly comment: CommentService;
    readonly messageHistory: MessageService;
    readonly store: MessageStore;
    enabled: boolean;
    readonly key: object;
    readonly report: CommentReportService;
    retirement?: Promise<void>;
}

export class CommentExtension {
    readonly comment: CommentPort;
    readonly messageHistory: MessageHistoryPort;
    readonly #database: ExtensionDatabaseCapability;
    readonly #preferences: MessagePreferenceStore;
    readonly #instances = new Map<string, CommentExtensionInstanceState>();
    readonly #retirements = new Set<Promise<void>>();
    readonly #source: CommentInstanceSource;
    readonly #unsubscribe: () => void;

    constructor(options: {
        instances: CommentInstanceSource;
        preferencesFile: string;
        database: ExtensionDatabaseCapability;
    }) {
        this.#source = options.instances;
        this.#database = options.database;
        const preferences = new MessagePreferenceStore(options.preferencesFile, options.database);
        this.#preferences = preferences;
        const comment: CommentPort = {
            queue: async (instance, ctxId, text, identity) => {
                await this.#require(instance).comment.queue({ ctxId, text }, identity);
            },
            consumePending: async (instance, ctxId, callId) =>
                await this.#require(instance).comment.consumePending(ctxId, callId),
            failPending: async (instance, ctxId, reason) =>
                await this.#require(instance).comment.failPending(ctxId, reason),
            pendingReport: async (instance, ctxId) =>
                await this.#require(instance).comment.pendingReport(ctxId),
            reportProgress: async (instance, ctxId, message, callId) =>
                await this.#require(instance).report.report(ctxId, message, callId),
            reviewToolCall: async (instance, ctxId, toolName, requestId) =>
                await this.#require(instance).comment.reviewToolCall(ctxId, toolName, requestId),
        };
        this.comment = Object.freeze(comment);
        const messageHistory: MessageHistoryPort = {
            list: async (instance, input = {}) =>
                await this.#require(instance).messageHistory.list(input),
            recordReport: async (instance, input) =>
                await this.#require(instance).messageHistory.recordReport(input),
        };
        this.messageHistory = Object.freeze(messageHistory);
        this.#sync();
        this.#unsubscribe = this.#source.onChange(() => this.#sync());
    }

    async listContextMessages(
        instance: string,
        input: ContextMessageListInput = {},
    ): Promise<ContextMessageRecord[]> {
        return await this.#require(instance).comment.list(input);
    }

    async queueContextMessage(
        instance: string,
        input: ContextMessageQueueInput,
    ): Promise<ContextMessageRecord> {
        return await this.#require(instance).comment.queue(input);
    }

    async listMessageEntries(
        instance: string,
        input: MessageListInput = {},
    ): Promise<MessageEntry[]> {
        return await this.#require(instance).messageHistory.list(input);
    }

    async readMessagePreferences(): Promise<MessagePreferencesSnapshot> {
        return await this.#preferences.read();
    }

    async updateMessagePreferences(
        patch: MessagePreferencesPatch,
    ): Promise<MessagePreferencesSnapshot> {
        return await this.#preferences.update(patch);
    }

    readonly handoff = {
        readCursor: async (instance: string) =>
            await this.#require(instance).store.readHandoffCursor(),
        writeCursor: async (instance: string, seq: number) =>
            await this.#require(instance).store.writeHandoffCursor(seq),
        queue: async (
            instance: string,
            id: string,
            text: string,
            selectRecipient: () => Promise<string | undefined>,
        ) => await this.#require(instance).comment.queueHandoff(id, text, selectRecipient),
    };

    async retireInstance(instance: string, reason: string): Promise<void> {
        const state = this.#instances.get(instance);
        if (state === undefined) return;
        state.enabled = false;
        if (this.#instances.get(instance) === state) this.#instances.delete(instance);
        await this.#retireState(state, reason);
    }

    async close(): Promise<void> {
        this.#unsubscribe();
        const states = [...this.#instances.values()];
        for (const state of states) state.enabled = false;
        this.#instances.clear();
        for (const state of states) this.#retireState(state);
        const settled = await Promise.allSettled([...this.#retirements, this.#preferences.close()]);
        const failures = settled
            .filter((result): result is PromiseRejectedResult => result.status === "rejected")
            .map((result) => result.reason);
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
            throw new AggregateError(failures, "Comment shutdown was incomplete.");
    }

    #sync(): void {
        const instances = this.#source.list();
        const names = new Set(instances.map((instance) => instance.name));
        for (const instance of instances) {
            const current = this.#instances.get(instance.name);
            if (current?.key === instance.key) {
                current.enabled = instance.enabled;
                continue;
            }
            if (!instance.enabled) {
                if (current !== undefined) current.enabled = false;
                continue;
            }
            const store = new MessageStore({
                filePath: instance.messageDatabaseFile,
                openDatabase: () =>
                    this.#database.open(
                        "instances/" + encodeURIComponent(instance.name) + "/message",
                    ),
                instanceName: instance.name,
            });
            const commentService = new CommentService({
                appendEvent: instance.appendEvent,
                instanceName: instance.name,
                store,
            });
            const messageService = new MessageService({
                instanceName: instance.name,
                store,
            });
            const next: CommentExtensionInstanceState = {
                comment: commentService,
                messageHistory: messageService,
                store,
                enabled: true,
                key: instance.key,
                report: new CommentReportService({
                    comment: commentService,
                    messageHistory: messageService,
                }),
            };
            this.#instances.set(instance.name, next);
            if (current !== undefined) {
                current.enabled = false;
                void this.#retireState(current).catch(reportBackgroundError);
            }
        }
        for (const name of [...this.#instances.keys()]) {
            if (names.has(name)) continue;
            const state = this.#instances.get(name);
            if (state !== undefined) state.enabled = false;
            void this.retireInstance(
                name,
                `Instance ${name} was removed before Comment delivery.`,
            ).catch(reportBackgroundError);
        }
    }

    #require(instance: string): CommentExtensionInstanceState {
        const state = this.#instances.get(instance);
        if (state !== undefined && state.enabled) return state;
        throw new ExtensionError({
            code: "control.instanceNotFound",
            details: { instance },
            message: `Instance ${instance} was not found or is disabled.`,
            retryable: false,
        });
    }

    #retireState(state: CommentExtensionInstanceState, reason?: string): Promise<void> {
        if (state.retirement !== undefined) return state.retirement;
        state.enabled = false;
        const comment = state.comment.retire(reason);
        const messageHistory = state.messageHistory.retire();
        const retirement = (async () => {
            const settled = await Promise.allSettled([comment, messageHistory]);
            const failures = settled
                .filter((result): result is PromiseRejectedResult => result.status === "rejected")
                .map((result) => result.reason);
            try {
                await state.messageHistory.close();
            } catch (error) {
                failures.push(error);
            }
            if (failures.length === 1) throw failures[0];
            if (failures.length > 1)
                throw new AggregateError(failures, "Comment instance retirement was incomplete.");
        })();
        state.retirement = retirement;
        this.#retirements.add(retirement);
        void retirement.then(
            () => this.#retirements.delete(retirement),
            () => this.#retirements.delete(retirement),
        );
        return retirement;
    }
}

interface BuiltinCommentRuntime {
    readonly comment: CommentExtension;
    readonly handoff: TerminalHandoffWatcher;
    readonly mailing: MailingRuntime;
    readonly source: BuiltinCommentInstanceSource;
    readonly unsubscribeHandoff: () => void;
}

let builtinRuntime: BuiltinCommentRuntime | undefined;

export async function activate(context: ExtensionContext): Promise<void> {
    if (builtinRuntime !== undefined) throw new Error("Comment Extension is already active.");
    const artifacts = context.capabilities.artifacts;
    if (artifacts === undefined) {
        throw new Error("Comment Extension requires the artifacts capability.");
    }
    const database = context.capabilities.database;
    if (database === undefined) {
        throw new Error("Comment Extension requires the database capability.");
    }
    const instanceObserve = context.capabilities.instanceObserve;
    if (instanceObserve === undefined) {
        throw new Error("Comment Extension requires the instanceObserve capability.");
    }
    const instanceEventPublish = context.capabilities.instanceEventPublish;
    if (instanceEventPublish === undefined) {
        throw new Error("Comment Extension requires the instanceEventPublish capability.");
    }
    const source = new BuiltinCommentInstanceSource(
        instanceObserve,
        instanceEventPublish,
        context.paths.dataDirectory,
    );
    await source.refresh();
    const comment = new CommentExtension({
        instances: source,
        database,
        preferencesFile: join(context.paths.stateDirectory, "message-preferences.json"),
    });
    const mailing = createMailingService(context, {
        queue: async (instance, ctxId, text, identity) =>
            await comment.comment.queue(instance, ctxId, text, identity),
    });
    const handoff = new TerminalHandoffWatcher({
        contextObserve: context.capabilities.contextObserve,
        instanceObserve,
        onError: (instance, error) =>
            context.logger.warn("Terminal handoff watcher error", {
                instance,
                message: error instanceof Error ? error.message : String(error),
            }),
        ...comment.handoff,
    });
    handoff.sync(source.list());
    const unsubscribeHandoff = source.onChange(() => handoff.sync(source.list()));
    const gate = createCommentToolCallGate(comment.comment);
    const delivery = createCommentDelivery(comment.comment);
    const advice = createCommentAdvice();
    const retention = createCommentRetention((instance, text) =>
        artifacts.retainText(instance, text),
    );
    context.register(review, "toolcall-gate", async (input, invocation) => {
        await source.ensureFresh(input.value.context.instance);
        return await gate(input, invocation);
    });
    context.register(rewrite, "comment-delivery", async (input, invocation) => {
        await source.ensureFresh(input.value.context.instance);
        return await delivery(input, invocation);
    });
    context.register(rewrite, "tool-advice", advice);
    context.register(rewrite, "comment-retention", retention);
    registerMailing(context, mailing);
    registerCommentRoutes(context, source, comment);
    context.register(
        capabilityObjects,
        "progress",
        createProgressCapabilityBinding(source, comment.comment),
    );
    builtinRuntime = { comment, handoff, mailing, source, unsubscribeHandoff };
    // Resume pre-existing Context workspaces immediately; periodic polling
    // will also recover from temporarily unavailable Workers.
    void mailing.poll().catch((error) =>
        context.logger.warn("Initial Mailing reconciliation failed", {
            message: error instanceof Error ? error.message : String(error),
        }),
    );
}

export async function instanceGenerationRetired(
    event: ExtensionInstanceGenerationRetiredEvent,
): Promise<void> {
    const runtime = builtinRuntime;
    if (runtime === undefined) return;
    await runtime.handoff.retireInstance(event.instance);
    await runtime.mailing.retireInstance(event.instance);
    await runtime.comment.retireInstance(
        event.instance,
        `Instance ${event.instance} runtime generation was retired before Comment delivery.`,
    );
    await runtime.source.refresh(event.instance);
}

export async function contextEnvironmentRetired(
    input: ExtensionContextEnvironmentRetiredEvent,
): Promise<void> {
    const runtime = builtinRuntime;
    if (runtime === undefined) return;
    await runtime.mailing.retireContext(input.ctxId);
    await runtime.source.refresh();
    if (!runtime.source.has(input.instance)) return;
    await runtime.comment.comment.failPending(
        input.instance,
        input.ctxId,
        "Context " + input.ctxId + " was " + input.reason + " before Comment delivery.",
    );
}

export async function deactivate(): Promise<void> {
    const runtime = builtinRuntime;
    builtinRuntime = undefined;
    runtime?.unsubscribeHandoff();
    await runtime?.handoff.close();
    await runtime?.mailing.close();
    await runtime?.comment.close();
}

export function createCommentToolCallGate(
    comment: Pick<CommentPort, "reviewToolCall">,
): ToolCallReviewBinding {
    return async (input: ToolCallReviewInvocation): Promise<ToolCallReviewResult> => {
        if (
            input.direction !== "inbound" ||
            input.value.kind !== "call" ||
            input.value.context.source !== "mcp" ||
            input.value.context.ctxId === undefined
        ) {
            return { decision: "continue" };
        }
        const decision = await comment.reviewToolCall(
            input.value.context.instance,
            input.value.context.ctxId,
            input.value.toolName,
            input.callId,
        );
        return reviewDecision(decision);
    };
}

export function createCommentDelivery(
    comment: Pick<CommentPort, "consumePending">,
): ToolCallRewriteBinding {
    return async (input: ToolCallRewriteInvocation, invocation) => {
        if (
            input.direction !== "outbound" ||
            (input.value.kind !== "result" && input.value.kind !== "error") ||
            invocation.signal.aborted ||
            isCancelledToolCall(input.value) ||
            // Context-scoped Extension work (including automatic Memory
            // binding) returns to the Extension, not the Context's caller.
            // Leave its queued Comments for the caller's own tool result.
            input.value.context.source === "extension" ||
            input.value.context.ctxId === undefined
        ) {
            return input.value;
        }
        const delivered = await comment.consumePending(
            input.value.context.instance,
            input.value.context.ctxId,
            input.callId,
        );
        return delivered.comment === undefined
            ? input.value
            : {
                  ...input.value,
                  payload: appendOutputComments(input.value.payload, [delivered.comment]),
              };
    };
}

export function createCommentAdvice(): ToolCallRewriteBinding {
    return (input: ToolCallRewriteInvocation) => {
        const comments = mergeComments([], resolveToolCallHints(input));
        return comments.length === 0
            ? input.value
            : {
                  ...input.value,
                  payload: appendOutputComments(input.value.payload, comments),
              };
    };
}

const INLINE_COMMENT_LIMIT = 2_000;

export function createCommentRetention(
    retainText: (
        instance: string,
        text: string,
    ) => Promise<{ path: string; sourceBytes: number; expiresAtMs: number }>,
): ToolCallRewriteBinding {
    return async (input: ToolCallRewriteInvocation) => {
        if (
            input.direction !== "outbound" ||
            (input.value.kind !== "result" && input.value.kind !== "error")
        )
            return input.value;
        const payload = input.value.payload;
        const output = commentOutput(payload);
        if (output === undefined || !Array.isArray(output.comment)) return input.value;
        const comments = output.comment.filter(
            (entry): entry is string => typeof entry === "string" && entry.length > 0,
        );
        const full = comments.join("\n\n");
        if (full.length <= INLINE_COMMENT_LIMIT) return input.value;
        // Retain before replacing any text. A failed artifact write must never
        // turn a completed ToolCall into a failure or discard the Comment.
        let retained: { path: string; sourceBytes: number; expiresAtMs: number };
        try {
            retained = await retainText(input.value.context.instance, full);
        } catch {
            return input.value;
        }
        return {
            ...input.value,
            payload: replaceCommentOutput(payload, output, {
                ...output,
                comment: [
                    `${full.slice(0, 1_000)}\n... [Comment preview; full ${retained.sourceBytes} bytes retained. Before continuing, use file_read with path=${retained.path} and instance=${input.value.context.instance}.]`,
                ],
                commentPath: retained.path,
                commentInstance: input.value.context.instance,
                commentBytes: retained.sourceBytes,
                commentExpiresAtMs: retained.expiresAtMs,
            }),
        };
    };
}

const TOOL_CALL_CANCELLED_CODE = "core.toolCallCancelled";

function isCancelledToolCall(value: ToolCallRewriteInvocation["value"]): boolean {
    if (value.kind !== "error") return false;
    const body = commentOutput(value.payload)?.error;
    if (body === null || typeof body !== "object" || Array.isArray(body)) return false;
    return body.code === TOOL_CALL_CANCELLED_CODE || body.code === "tool.cancelled";
}

function commentOutput(
    payload: ExtensionJsonValue,
): Record<string, ExtensionJsonValue> | undefined {
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    if (
        Array.isArray(payload.content) &&
        payload.structuredContent !== null &&
        typeof payload.structuredContent === "object" &&
        !Array.isArray(payload.structuredContent)
    )
        return payload.structuredContent;
    return payload;
}

function replaceCommentOutput(
    payload: ExtensionJsonValue,
    output: Record<string, ExtensionJsonValue>,
    replacement: Record<string, ExtensionJsonValue>,
): ExtensionJsonValue {
    return payload === output
        ? replacement
        : { ...(payload as Record<string, ExtensionJsonValue>), structuredContent: replacement };
}

function appendOutputComments(
    payload: ExtensionJsonValue,
    comments: readonly string[],
): ExtensionJsonValue {
    const output = commentOutput(payload);
    if (output === undefined) {
        throw new TypeError("ToolCall result must be an object when Comment delivery is pending.");
    }
    const existing = Array.isArray(output.comment)
        ? output.comment.filter(
              (entry): entry is string => typeof entry === "string" && entry.length > 0,
          )
        : [];
    return replaceCommentOutput(payload, output, {
        ...output,
        comment: [...new Set([...existing, ...comments])],
    });
}

function registerCommentRoutes(
    context: ExtensionContext,
    source: BuiltinCommentInstanceSource,
    comment: CommentExtension,
): void {
    const observe = context.capabilities.instanceObserve!;
    const subscribe = createMessageSubscriptionBinding(observe);
    context.register(capabilityObjects, "message", {
        async invoke(
            method: string,
            input: ExtensionJsonValue,
            invocation: CodeObjectInvocationContext,
        ) {
            await source.refresh();
            const body =
                input && typeof input === "object" && !Array.isArray(input)
                    ? (input as Record<string, ExtensionJsonValue>)
                    : {};
            const isPreference = method === "preferences" || method === "updatePreferences";
            const destination = isPreference
                ? "@control"
                : typeof body.instance === "string" && body.instance.length > 0
                  ? body.instance
                  : invocation.instance;
            if (!destination) {
                throw new ExtensionError({
                    code: "control.invalidTarget",
                    message: `Comment ${method} requires an instance.`,
                    retryable: false,
                });
            }
            const listOperation =
                method === "listContextMessages" || method === "listMessageEntries";
            const lastSeq = listOperation
                ? (await observe.snapshot(destination)).lastSeq
                : undefined;
            const { instance: _ignored, ...payload } = body;
            let result: ExtensionJsonValue | undefined;
            switch (method) {
                case "listContextMessages":
                    result = (await comment.listContextMessages(
                        destination,
                        readMessageListInput(payload),
                    )) as unknown as ExtensionJsonValue;
                    break;
                case "queueContextMessage":
                    result = (await comment.queueContextMessage(
                        destination,
                        readContextMessageQueueInput(payload),
                    )) as unknown as ExtensionJsonValue;
                    break;
                case "listMessageEntries":
                    result = (await comment.listMessageEntries(
                        destination,
                        readMessageListInput(payload),
                    )) as unknown as ExtensionJsonValue;
                    break;
                case "preferences":
                    result =
                        (await comment.readMessagePreferences()) as unknown as ExtensionJsonValue;
                    break;
                case "updatePreferences":
                    result = (await comment.updateMessagePreferences(
                        readMessagePreferencesPatch(payload),
                    )) as unknown as ExtensionJsonValue;
                    break;
                default:
                    throw new ExtensionError({
                        code: "control.methodNotFound",
                        details: { destination, module: "message", operation: method },
                        message: `Comment route message.${method} is unavailable for ${destination}.`,
                        retryable: false,
                    });
            }
            if (lastSeq === undefined) return result;
            if (!Array.isArray(result)) {
                throw new ExtensionError({
                    code: "control.invalidTarget",
                    message: `Comment ${method} returned a non-list result.`,
                    retryable: false,
                });
            }
            return method === "listContextMessages"
                ? { lastSeq, messages: result }
                : { entries: result, lastSeq };
        },
        subscribe,
    });
}

function readContextMessageQueueInput(value: JsonValue): ContextMessageQueueInput {
    if (
        !isRecord(value) ||
        typeof value.ctxId !== "string" ||
        typeof value.text !== "string" ||
        Object.keys(value).some((key) => key !== "ctxId" && key !== "text")
    ) {
        throw invalidRouteInput(
            "message.queueContextMessage requires only ctxId and text strings.",
        );
    }
    return { ctxId: value.ctxId, text: value.text };
}

function readMessageListInput(value: JsonValue): MessageListInput {
    if (
        !isRecord(value) ||
        Object.keys(value).some((key) => !["before", "ctxId", "limit", "maxBytes"].includes(key))
    ) {
        throw invalidRouteInput(
            "message list operations accept only before, ctxId, limit, and maxBytes.",
        );
    }
    if (value.before !== undefined && typeof value.before !== "string")
        throw invalidRouteInput("message list before must be a string.");
    if (value.ctxId !== undefined && typeof value.ctxId !== "string")
        throw invalidRouteInput("message list ctxId must be a string.");
    if (
        value.limit !== undefined &&
        (typeof value.limit !== "number" || !Number.isSafeInteger(value.limit))
    )
        throw invalidRouteInput("message list limit must be an integer.");
    if (
        value.maxBytes !== undefined &&
        (typeof value.maxBytes !== "number" || !Number.isSafeInteger(value.maxBytes))
    )
        throw invalidRouteInput("message list maxBytes must be an integer.");
    return {
        ...(value.before === undefined ? {} : { before: value.before }),
        ...(value.ctxId === undefined ? {} : { ctxId: value.ctxId }),
        ...(value.limit === undefined ? {} : { limit: Math.min(Math.max(value.limit, 1), 1_000) }),
        ...(value.maxBytes === undefined
            ? {}
            : { maxBytes: Math.min(Math.max(value.maxBytes, 1), 1024 * 1024) }),
    };
}

function readMessagePreferencesPatch(value: JsonValue): MessagePreferencesPatch {
    try {
        return parseMessagePreferencesPatch(value);
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        throw new ExtensionError({
            code: "control.invalidTarget",
            message: error.message,
            retryable: false,
        });
    }
}

function invalidRouteInput(message: string): Error {
    return new ExtensionError({
        code: "control.invalidTarget",
        message,
        retryable: false,
    });
}

function isRecord(value: JsonValue): value is Record<string, JsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

const INSTANCE_CACHE_TTL_MS = 5_000;

class BuiltinCommentInstanceSource implements CommentInstanceSource {
    readonly #instanceObserve: ExtensionInstanceObserveCapability;
    readonly #instanceEventPublish: ExtensionInstanceEventPublishCapability;
    readonly #dataDirectory: string;
    readonly #prepared = new Set<string>();
    readonly #keys = new Map<string, object>();
    readonly #listeners = new Set<() => void>();
    #inflightRefresh?: Promise<void>;
    #lastRefreshedAt = 0;
    #records: readonly { enabled: boolean; name: string }[] = [];

    constructor(
        instanceObserve: ExtensionInstanceObserveCapability,
        instanceEventPublish: ExtensionInstanceEventPublishCapability,
        dataDirectory: string,
    ) {
        this.#instanceObserve = instanceObserve;
        this.#instanceEventPublish = instanceEventPublish;
        this.#dataDirectory = dataDirectory;
    }

    list(): readonly CommentExtensionInstance[] {
        return this.#records.map((record) => {
            return {
                appendEvent: async (type, data) =>
                    await this.#instanceEventPublish.appendEvent(
                        record.name,
                        type,
                        data as unknown as ExtensionJsonValue,
                    ),
                messageDatabaseFile: join(
                    this.#dataDirectory,
                    "instances",
                    encodeURIComponent(record.name),
                    "message.sqlite3",
                ),
                enabled: record.enabled,
                key: this.#requireKey(record.name),
                name: record.name,
            };
        });
    }

    onChange(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    has(name: string): boolean {
        return this.#records.some((record) => record.name === name);
    }

    async ensureFresh(instance?: string): Promise<void> {
        const known = instance === undefined ? this.#lastRefreshedAt > 0 : this.has(instance);
        if (known && Date.now() - this.#lastRefreshedAt < INSTANCE_CACHE_TTL_MS) return;
        await this.refresh();
    }

    async refresh(renewInstance?: string): Promise<void> {
        if (renewInstance === undefined && this.#inflightRefresh !== undefined) {
            return await this.#inflightRefresh;
        }
        const previous = this.#inflightRefresh;
        const pending = (async () => {
            await previous?.catch(() => undefined);
            await this.#runRefresh(renewInstance);
        })();
        this.#inflightRefresh = pending;
        try {
            await pending;
        } finally {
            if (this.#inflightRefresh === pending) this.#inflightRefresh = undefined;
        }
    }

    async #runRefresh(renewInstance?: string): Promise<void> {
        const next = (await this.#instanceObserve.list()).map((record) => ({
            enabled: record.enabled,
            name: record.name,
        }));
        for (const record of next) {
            if (this.#prepared.has(record.name)) continue;
            await migrateMessageDatabase({
                instance: record.name,
                targetFile: join(
                    this.#dataDirectory,
                    "instances",
                    encodeURIComponent(record.name),
                    "message.sqlite3",
                ),
            });
            this.#prepared.add(record.name);
        }
        const previousSignature = instanceSignature(this.#records);
        const nextNames = new Set(next.map((record) => record.name));
        for (const name of [...this.#keys.keys()]) {
            if (!nextNames.has(name)) this.#keys.delete(name);
        }
        if (renewInstance !== undefined && nextNames.has(renewInstance)) {
            this.#keys.set(renewInstance, {});
        }
        for (const record of next) this.#requireKey(record.name);
        this.#records = next;
        this.#lastRefreshedAt = Date.now();
        if (renewInstance !== undefined || previousSignature !== instanceSignature(next)) {
            for (const listener of [...this.#listeners]) listener();
        }
    }

    #requireKey(name: string): object {
        let key = this.#keys.get(name);
        if (key === undefined) {
            key = {};
            this.#keys.set(name, key);
        }
        return key;
    }
}

function reviewDecision(decision: CommentControlDecision): ToolCallReviewResult {
    switch (decision.kind) {
        case "allow":
            return { decision: "continue" };
        case "push":
            return {
                decision: "reject",
                error: {
                    code: "control.modelReplyRequired",
                    details: {
                        commentId: decision.commentId,
                        toolCallBudget: decision.toolCallBudget,
                    },
                },
                reason: [
                    "#push response deadline reached.",
                    "You must reply to the user's #push message before using more tools.",
                    `#push message: ${decision.comment}`,
                    "Call progress_report with a direct response to the #push message above.",
                ].join("\n\n"),
            };
        case "resume":
            return {
                decision: "reject",
                error: {
                    code: "control.modelResumed",
                    details: { commentId: decision.commentId },
                },
                reason: `The user sent #resume. This tool was not executed. Read the Comment before deciding the next action: ${decision.comment}`,
            };
        case "stop":
            return {
                decision: "reject",
                error: {
                    code: "control.modelStopped",
                    details: { commentId: decision.commentId },
                },
                reason:
                    decision.comment === undefined
                        ? "Stopped by user. Tool calls are disabled until the user sends #resume."
                        : `Stopped by user. Tool calls are disabled until the user sends #resume. User Comment: ${decision.comment}`,
            };
    }
}

function instanceSignature(records: readonly { enabled: boolean; name: string }[]): string {
    return records
        .map((record) => `${record.name}\u0000${record.enabled ? "1" : "0"}`)
        .join("\u0001");
}

export function commentExtensionDirectory(): string {
    return dirname(fileURLToPath(import.meta.url));
}

function reportBackgroundError(error: unknown): void {
    console.warn(error instanceof Error ? error : new Error(String(error)));
}
