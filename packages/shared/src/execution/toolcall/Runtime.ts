import { randomUUID } from "node:crypto";

import { createRemoteError, type RemoteErrorBody } from "../../transport/Error.js";
import { asInstanceName } from "../../types/Instance.js";
import { runtimeErrorCodes } from "../../types/Error.js";
import type { JsonValue } from "../../types/Json.js";
import { snapshotJson } from "../../types/JsonSnapshot.js";
import type {
    ToolCallApi,
    ToolCallExecutionTrace,
    ToolCallExecutor,
    ToolCallHookContributor,
    ToolCallHookContributorMetadata,
    ToolCallHookRuntime,
    ToolCallHookSequenceApi,
    ToolCallHooks,
    ToolCallPipelineDescription,
    ToolCallPipelineHookDescriptor,
    ToolCallPresentedResult,
    ToolCallReviewHook,
    ToolCallReviewInput,
    ToolCallReviewResult,
    ToolCallRewriteHook,
    ToolCallRewriteInput,
    ToolCallRuntime,
    ToolCallTargetResolver,
    ToolCallTraceObserver,
    ToolCallTraceStep,
} from "./Api.js";
import {
    attachToolCallErrorPayload,
    type ToolCallContext,
    type ToolCallHookContext,
    type ToolCallHookKind,
    type ToolCallHookValue,
    type ToolCallPresentation,
} from "./Type.js";

interface BoundReview {
    readonly hook: string;
    readonly id: string;
    readonly owner?: string;
    readonly run: (
        input: ToolCallReviewInput,
    ) => Promise<ToolCallReviewResult> | ToolCallReviewResult;
}

interface BoundRewrite {
    readonly hook: string;
    readonly id: string;
    readonly owner?: string;
    readonly run: (input: ToolCallRewriteInput) => Promise<ToolCallHookValue> | ToolCallHookValue;
}

interface ToolCallHookLease {
    readonly sequence: ToolCallHookSequenceApi;
    release(): void;
}

type ToolCallHookProvider = (
    context: ToolCallHookContext,
    signal: AbortSignal,
    recording: "caller" | "host",
    onStep?: (step: ToolCallTraceStep) => void,
) => Promise<ToolCallHookLease> | ToolCallHookLease;

class ToolCallHookSequence implements ToolCallHookSequenceApi {
    readonly #onStep?: (step: ToolCallTraceStep) => void;
    readonly #reviews: readonly BoundReview[];
    readonly #rewrites: readonly BoundRewrite[];

    constructor(
        options: {
            readonly onStep?: (step: ToolCallTraceStep) => void;
            readonly reviews?: readonly BoundReview[];
            readonly rewrites?: readonly BoundRewrite[];
        } = {},
    ) {
        this.#onStep = options.onStep;
        this.#reviews = options.reviews ?? [];
        this.#rewrites = options.rewrites ?? [];
    }

    async review(input: ToolCallReviewInput): Promise<ToolCallReviewResult> {
        const value = snapshotToolCallValue(input.value);
        const stage = input.direction === "inbound" ? "inbound-review" : "outbound-review";
        for (const review of this.#reviews) {
            const startedMs = Date.now();
            let result: ToolCallReviewResult;
            try {
                result = await review.run(Object.freeze({ ...input, value }));
            } catch (error) {
                this.#recordStep({
                    decision: "error",
                    durationMs: Math.max(0, Date.now() - startedMs),
                    error: formatHookError(error),
                    hook: review.hook,
                    id: review.id,
                    ...(review.owner === undefined ? {} : { owner: review.owner }),
                    stage,
                });
                throw error;
            }
            this.#recordStep({
                decision: result.decision,
                durationMs: Math.max(0, Date.now() - startedMs),
                hook: review.hook,
                id: review.id,
                ...(review.owner === undefined ? {} : { owner: review.owner }),
                ...(result.reason === undefined ? {} : { reason: result.reason }),
                stage,
            });
            if (result.decision === "reject") return result;
        }
        return { decision: "continue" };
    }

    async rewrite(input: ToolCallRewriteInput): Promise<ToolCallHookValue> {
        let value = input.value;
        const stage = input.direction === "inbound" ? "inbound-rewrite" : "outbound-rewrite";
        for (const rewrite of this.#rewrites) {
            const before = value;
            const startedMs = Date.now();
            try {
                value = await rewrite.run(Object.freeze({ ...input, value }));
            } catch (error) {
                this.#recordStep({
                    changed: false,
                    changedPaths: Object.freeze([]),
                    durationMs: Math.max(0, Date.now() - startedMs),
                    error: formatHookError(error),
                    hook: rewrite.hook,
                    id: rewrite.id,
                    kindAfter: before.kind,
                    kindBefore: before.kind,
                    ...(rewrite.owner === undefined ? {} : { owner: rewrite.owner }),
                    stage,
                });
                throw error;
            }
            if (this.#onStep !== undefined) {
                const changedPaths = diffHookValuePaths(before, value);
                this.#recordStep({
                    changed: changedPaths.length > 0,
                    changedPaths: Object.freeze(changedPaths),
                    durationMs: Math.max(0, Date.now() - startedMs),
                    hook: rewrite.hook,
                    id: rewrite.id,
                    kindAfter: value.kind,
                    kindBefore: before.kind,
                    ...(rewrite.owner === undefined ? {} : { owner: rewrite.owner }),
                    stage,
                });
            }
        }
        return value;
    }

    #recordStep(step: ToolCallTraceStep): void {
        if (this.#onStep === undefined) return;
        try {
            this.#onStep(Object.freeze(step));
        } catch {
            /* isolate trace observation failures from tool execution */
        }
    }
}

function formatHookError(error: unknown): string {
    if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string"
    ) {
        return error.code.slice(0, 128);
    }
    if (error instanceof Error) {
        return `${error.name || "Error"}: ${error.message}`.slice(0, 160);
    }
    return String(error).slice(0, 160);
}

interface RegisteredContributor {
    readonly contributor: ToolCallHookContributor;
    readonly metadata?: ToolCallHookContributorMetadata | (() => ToolCallHookContributorMetadata);
}

class ToolCallHookRegistry implements ToolCallHooks {
    readonly #contributors: RegisteredContributor[] = [];
    readonly #executes = new Map<string, ToolCallExecutor>();
    readonly #reviews: ToolCallReviewHook[] = [];
    readonly #traceObservers = new Set<ToolCallTraceObserver>();

    registerExecute(toolName: string, execute: ToolCallExecutor): () => void {
        if (this.#executes.has(toolName))
            throw new Error(`ToolCall execute already registered: ${toolName}`);
        this.#executes.set(toolName, execute);
        return () => {
            if (this.#executes.get(toolName) === execute) this.#executes.delete(toolName);
        };
    }

    registerReview(review: ToolCallReviewHook): () => void {
        this.#reviews.push(review);
        return () => {
            const index = this.#reviews.indexOf(review);
            if (index >= 0) this.#reviews.splice(index, 1);
        };
    }

    registerContributor(
        contributor: ToolCallHookContributor,
        metadata?: ToolCallHookContributorMetadata | (() => ToolCallHookContributorMetadata),
    ): () => void {
        const entry: RegisteredContributor =
            metadata === undefined ? { contributor } : { contributor, metadata };
        this.#contributors.push(entry);
        return () => {
            const index = this.#contributors.indexOf(entry);
            if (index >= 0) this.#contributors.splice(index, 1);
        };
    }

    registerTraceObserver(observer: ToolCallTraceObserver): () => void {
        this.#traceObservers.add(observer);
        return () => {
            this.#traceObservers.delete(observer);
        };
    }

    hasTraceObservers(): boolean {
        return this.#traceObservers.size > 0;
    }

    emitTrace(trace: ToolCallExecutionTrace): void {
        for (const observer of [...this.#traceObservers]) {
            try {
                observer(trace);
            } catch {
                /* isolate trace observer failures */
            }
        }
    }

    describePipeline(): ToolCallPipelineDescription {
        const reviews: ToolCallPipelineHookDescriptor[] = this.#reviews.map(toHookDescriptor);
        const rewrites: ToolCallPipelineHookDescriptor[] = [];
        for (const entry of this.#contributors) {
            const meta = typeof entry.metadata === "function" ? entry.metadata() : entry.metadata;
            if (meta?.reviews !== undefined) {
                for (const item of meta.reviews) reviews.push(toHookDescriptor(item));
            }
            if (meta?.rewrites !== undefined) {
                for (const item of meta.rewrites) rewrites.push(toHookDescriptor(item));
            }
        }
        const orderedReviews = Object.freeze(orderHooks(reviews));
        const orderedRewrites = Object.freeze(orderHooks(rewrites));
        return Object.freeze({
            executors: Object.freeze([...this.#executes.keys()].sort()),
            inboundReview: orderedReviews,
            inboundRewrite: orderedRewrites,
            outboundReview: orderedReviews,
            outboundRewrite: orderedRewrites,
        });
    }

    provider(): ToolCallHookProvider {
        return async (context, signal, recording, onStep) =>
            await this.#acquire(context, Object.freeze({ recording, signal }), onStep);
    }

    lookupExecute(toolName: string): ToolCallExecutor | undefined {
        return this.#executes.get(toolName);
    }

    close(): void {
        this.#contributors.length = 0;
        this.#executes.clear();
        this.#reviews.length = 0;
        this.#traceObservers.clear();
    }

    async #acquire(
        context: ToolCallHookContext,
        runtime: ToolCallHookRuntime,
        onStep?: (step: ToolCallTraceStep) => void,
    ): Promise<ToolCallHookLease> {
        const releases: Array<() => void> = [];
        const reviews = [...this.#reviews];
        const rewrites: ToolCallRewriteHook[] = [];
        try {
            for (const entry of this.#contributors) {
                const contribution = await entry.contributor(context, runtime);
                releases.push(() => contribution.release());
                if (contribution.reviews !== undefined) reviews.push(...contribution.reviews);
                if (contribution.rewrites !== undefined) rewrites.push(...contribution.rewrites);
            }
        } catch (error) {
            releaseAll(releases);
            throw error;
        }
        return {
            sequence: new ToolCallHookSequence({
                ...(onStep === undefined ? {} : { onStep }),
                reviews: orderHooks(reviews).map((entry) => ({
                    hook: entry.hook,
                    id: entry.id,
                    ...(entry.owner === undefined ? {} : { owner: entry.owner }),
                    run: (input) => entry.review(input, runtime),
                })),
                rewrites: orderHooks(rewrites).map((entry) => ({
                    hook: entry.hook,
                    id: entry.id,
                    ...(entry.owner === undefined ? {} : { owner: entry.owner }),
                    run: (input) => entry.rewrite(input, runtime),
                })),
            }),
            release() {
                releaseAll(releases);
            },
        };
    }
}

class ToolCallPipeline implements ToolCallApi {
    readonly #emitTrace?: (trace: ToolCallExecutionTrace) => void;
    readonly #hasTraceObservers?: () => boolean;
    readonly #hooks: ToolCallHookProvider;
    readonly #resolveExecute?: (toolName: string) => ToolCallExecutor | undefined;
    readonly #resolveTarget: ToolCallTargetResolver;

    constructor(options: {
        emitTrace?: (trace: ToolCallExecutionTrace) => void;
        hasTraceObservers?: () => boolean;
        hooks: ToolCallHookProvider;
        resolveExecute?: (toolName: string) => ToolCallExecutor | undefined;
        resolveTarget: ToolCallTargetResolver;
    }) {
        this.#emitTrace = options.emitTrace;
        this.#hasTraceObservers = options.hasTraceObservers;
        this.#hooks = options.hooks;
        this.#resolveExecute = options.resolveExecute;
        this.#resolveTarget = options.resolveTarget;
    }

    async call(
        instance: string,
        toolName: string,
        input: JsonValue,
        context: ToolCallContext,
        signal?: AbortSignal,
        transformResult?: (
            result: JsonValue,
            callId: string,
            presentation?: ToolCallPresentation,
        ) => Promise<JsonValue>,
        invocationInput?: (
            input: JsonValue,
            callId: string,
            finalValue: ToolCallHookValue,
        ) => Promise<JsonValue> | JsonValue,
        onProgress?: (progress: JsonValue) => void,
        recording: "caller" | "host" = "host",
    ): Promise<JsonValue> {
        throwIfToolCallAborted(signal);
        const callId = randomUUID();
        const canonicalInput = snapshotJson(input);
        const canonicalContext = Object.freeze({ ...context });
        const hookSignal = signal ?? new AbortController().signal;
        const hookContext: ToolCallHookContext = Object.freeze({
            ...canonicalContext,
            instance: asInstanceName(instance),
        });
        let hookValue: ToolCallHookValue = {
            context: hookContext,
            kind: "call",
            payload: canonicalInput,
            toolName,
        };
        const traceEnabled = this.#hasTraceObservers?.() === true;
        const startedAtMs = Date.now();
        const steps: ToolCallTraceStep[] = [];
        const onStep = traceEnabled ? (step: ToolCallTraceStep) => steps.push(step) : undefined;
        const emitTrace = (status: "completed" | "failed" | "rejected") => {
            if (!traceEnabled || this.#emitTrace === undefined) return;
            this.#emitTrace(
                Object.freeze({
                    callId,
                    ...(canonicalContext.ctxId === undefined
                        ? {}
                        : { ctxId: canonicalContext.ctxId }),
                    finishedAtMs: Date.now(),
                    instance: hookContext.instance,
                    ...(canonicalContext.source === undefined
                        ? {}
                        : { source: canonicalContext.source }),
                    startedAtMs,
                    status,
                    steps: Object.freeze([...steps]),
                    toolName,
                }),
            );
        };
        let hookLease: ToolCallHookLease | undefined;
        let status: "completed" | "failed" | "rejected" = "completed";
        try {
            hookLease = await this.#hooks(hookContext, hookSignal, recording, onStep);
            const hooks = hookLease.sequence;
            const review = await hooks.review({
                callId,
                direction: "inbound",
                value: hookValue,
            });
            if (review.decision === "reject") {
                status = "rejected";
                const rejectionMessage =
                    review.reason ?? `Tool call ${hookValue.toolName} was rejected by review.`;
                const rejectionCause =
                    review.error === undefined
                        ? undefined
                        : createRemoteError({
                              code: review.error.code,
                              ...(review.error.details === undefined
                                  ? {}
                                  : { details: review.error.details }),
                              message: rejectionMessage,
                              retryable: false,
                          });
                const rejection = createRemoteError({
                    code: runtimeErrorCodes.toolCallRejected,
                    ...(rejectionCause === undefined ? {} : { cause: rejectionCause }),
                    details: {
                        ...(review.reason === undefined ? {} : { reason: review.reason }),
                        toolName: hookValue.toolName,
                    },
                    message: rejectionMessage,
                    retryable: false,
                });
                // Rejection is terminal, but still reaches the owning
                // Instance Target to record denied Audit before returning.
                return await this.#resolveTarget(hookValue.context.instance).dispatch({
                    callId,
                    hooks,
                    recording,
                    ...(signal === undefined ? {} : { signal }),
                    rejection: rejection.toBody(),
                    value: hookValue,
                });
            }
            hookValue = await hooks.rewrite({
                callId,
                direction: "inbound",
                value: hookValue,
            });
            if (hookValue.kind !== "call") {
                hookValue = await runOutboundPipeline(hooks, {
                    callId,
                    direction: "outbound",
                    value: hookValue,
                });
                const interpreted = interpretTerminalValue(hookValue, onProgress);
                if (interpreted.error !== undefined) {
                    status = "failed";
                    throw interpreted.error;
                }
                return interpreted.result!;
            }
            const target = this.#resolveTarget(hookValue.context.instance);
            const execute = this.#resolveExecute?.(hookValue.toolName);
            return await target.dispatch({
                callId,
                auditInput: canonicalInput,
                ...(execute === undefined ? {} : { execute }),
                hooks,
                ...(invocationInput === undefined ? {} : { invocationInput }),
                ...(onProgress === undefined ? {} : { onProgress }),
                recording,
                ...(signal === undefined ? {} : { signal }),
                ...(transformResult === undefined ? {} : { transformResult }),
                value: hookValue,
            });
        } catch (error) {
            if (status !== "rejected") status = "failed";
            throw error;
        } finally {
            hookLease?.release();
            emitTrace(status);
        }
    }
}

export function createToolCallRuntime(options: {
    onTrace?: ToolCallTraceObserver;
    resolveTarget: ToolCallTargetResolver;
}): ToolCallRuntime {
    const hooks = new ToolCallHookRegistry();
    if (options.onTrace !== undefined) hooks.registerTraceObserver(options.onTrace);
    return {
        api: new ToolCallPipeline({
            emitTrace: (trace) => hooks.emitTrace(trace),
            hasTraceObservers: () => hooks.hasTraceObservers(),
            hooks: hooks.provider(),
            resolveExecute: (toolName) => hooks.lookupExecute(toolName),
            resolveTarget: options.resolveTarget,
        }),
        describePipeline: () => hooks.describePipeline(),
        hooks,
        lookupExecute: (toolName) => hooks.lookupExecute(toolName),
        onTrace: (observer) => hooks.registerTraceObserver(observer),
        close: () => hooks.close(),
    };
}

export function presentToolCallResult(
    result: JsonValue,
    presentation: ToolCallPresentation,
): ToolCallPresentedResult {
    return { presentation, result, type: "presented-tool-call-result" };
}

function toHookDescriptor(hook: {
    readonly hook: string;
    readonly id: string;
    readonly owner?: string;
}): ToolCallPipelineHookDescriptor {
    return Object.freeze({
        hook: hook.hook,
        id: hook.id,
        ...(hook.owner === undefined ? {} : { owner: hook.owner }),
    });
}

/**
 * Computes ONLY changed field paths between two hook values.
 * SECURITY: Never inspects or emits field values (which may include expanded secrets).
 */
function diffHookValuePaths(before: ToolCallHookValue, after: ToolCallHookValue): string[] {
    const paths: string[] = [];
    if (before.kind !== after.kind) paths.push("kind");
    if (before.toolName !== after.toolName) paths.push("toolName");
    collectDiffPaths(before.context, after.context, "context", 0, paths);
    collectDiffPaths(before.payload, after.payload, "payload", 0, paths);
    return paths;
}

const MAX_TRACE_DIFF_DEPTH = 4;
const MAX_TRACE_DIFF_PATHS = 32;

function collectDiffPaths(
    before: unknown,
    after: unknown,
    prefix: string,
    depth: number,
    out: string[],
): void {
    if (out.length >= MAX_TRACE_DIFF_PATHS || Object.is(before, after)) return;
    if (
        depth >= MAX_TRACE_DIFF_DEPTH ||
        before === null ||
        after === null ||
        typeof before !== "object" ||
        typeof after !== "object" ||
        Array.isArray(before) !== Array.isArray(after)
    ) {
        out.push(prefix);
        return;
    }
    if (Array.isArray(before) && Array.isArray(after)) {
        if (before.length !== after.length) {
            out.push(prefix);
            return;
        }
        for (let i = 0; i < before.length; i++) {
            collectDiffPaths(before[i], after[i], `${prefix}[${i}]`, depth + 1, out);
            if (out.length >= MAX_TRACE_DIFF_PATHS) return;
        }
        return;
    }
    const left = before as Record<string, unknown>;
    const right = after as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
    for (const key of keys) {
        const nextPrefix = `${prefix}.${key}`;
        if (!Object.hasOwn(left, key) || !Object.hasOwn(right, key)) {
            out.push(nextPrefix);
        } else {
            collectDiffPaths(left[key], right[key], nextPrefix, depth + 1, out);
        }
        if (out.length >= MAX_TRACE_DIFF_PATHS) return;
    }
}

function snapshotToolCallValue(value: Readonly<ToolCallHookValue>): Readonly<{
    context: Readonly<ToolCallHookContext>;
    kind: ToolCallHookKind;
    payload: JsonValue;
    toolName: string;
}> {
    return snapshotJson(value as unknown as JsonValue) as unknown as Readonly<{
        context: Readonly<ToolCallHookContext>;
        kind: ToolCallHookKind;
        payload: JsonValue;
        toolName: string;
    }>;
}

async function runOutboundReview(
    hooks: ToolCallHookSequenceApi,
    input: Parameters<ToolCallHookSequenceApi["review"]>[0],
): Promise<void> {
    try {
        await hooks.review(input);
    } catch (error) {
        console.warn(error instanceof Error ? error : new Error(String(error)));
    }
}

async function runOutboundPipeline(
    hooks: ToolCallHookSequenceApi,
    input: Parameters<ToolCallHookSequenceApi["rewrite"]>[0],
): Promise<ToolCallHookValue> {
    const value = await hooks.rewrite(input);
    await runOutboundReview(hooks, { ...input, value });
    return value;
}

function interpretTerminalValue(
    value: ToolCallHookValue,
    onProgress?: (progress: JsonValue) => void,
): { error?: Error; result?: JsonValue } {
    if (value.kind === "error") {
        const body = (value.payload as Record<string, JsonValue>)
            .error as unknown as RemoteErrorBody;
        return {
            error: attachToolCallErrorPayload(createErrorFromBody(body), value.payload),
        };
    }
    if (value.kind === "progress") {
        try {
            onProgress?.(value.payload);
        } catch (error) {
            console.warn(error instanceof Error ? error : new Error(String(error)));
        }
    }
    return { result: value.payload };
}

function createErrorFromBody(body: RemoteErrorBody): Error {
    return createRemoteError({
        code: body.code,
        ...(body.cause === undefined ? {} : { cause: createErrorFromBody(body.cause) }),
        ...(body.details === undefined ? {} : { details: body.details }),
        message: body.message,
        retryable: body.retryable,
    });
}

function throwIfToolCallAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted !== true) return;
    throw createRemoteError({
        code: runtimeErrorCodes.toolCallCancelled,
        cause: signal.reason,
        message: "Tool call was cancelled by the client.",
        retryable: true,
        details: {
            reason: typeof signal.reason === "string" ? signal.reason : "client cancelled",
        },
    });
}

function orderHooks<T extends { readonly hook: string; readonly id: string }>(
    hooks: readonly T[],
): T[] {
    return [...hooks].sort(
        (left, right) =>
            left.hook.localeCompare(right.hook) ||
            left.id.localeCompare(right.id) ||
            ((left as { owner?: string }).owner ?? "").localeCompare(
                (right as { owner?: string }).owner ?? "",
            ),
    );
}

function releaseAll(releases: readonly (() => void)[]): void {
    for (const release of [...releases].reverse()) release();
}
