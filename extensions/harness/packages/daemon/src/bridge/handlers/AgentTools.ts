import {
    extractUiPlainText,
    isDescendantPath,
    parseAgentPath,
    resolveAgentReference,
} from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import {
    asBoolean,
    asNumber,
    asString,
    asStringArray,
    compactObj,
    formatErrorMessage,
    type DriverToolExecutionResult,
} from "@portable-devshell/harness-driver-core";

import { resolveEffectivePolicy } from "../PolicyGuard.js";
import {
    AGENT_POLL_EXCERPT_CHARS,
    MAX_AGENT_POLL_TIMEOUT_MS,
    checkOptEnum,
    errRes,
    okJson,
    type BridgeScopeGrant,
    type ScopedBridgeHost,
} from "../ToolCatalog.js";

const ACTIVE_STATES = new Set<C.RunState>([
    "queued",
    "starting",
    "running",
    "waiting_approval",
    "settling",
]);

const FALLBACK_DRIVER_CAPS: C.DriverCapabilities = {
    streaming: true,
    thinking: false,
    resume: false,
    steer: false,
    followUp: true,
    fork: false,
    rollbackConversation: false,
    approvalInterception: false,
    mcpInjection: false,
    disableBuiltinTools: false,
    modelSelection: true,
    reasoningEffort: false,
    planMode: false,
    availableCommands: false,
};

export function resolveProjectThread(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    ref: string,
    opts?: { readonly allowInactive?: boolean },
): C.ThreadRecord | undefined {
    const trimmed = ref.trim();
    if (!trimmed) return undefined;
    const byId = host.store.getThread(trimmed);
    if (byId) {
        if (byId.projectId !== scope.projectId) return undefined;
        return !opts?.allowInactive && byId.lifecycle !== "alive" ? undefined : byId;
    }
    try {
        const resolved = resolveAgentReference(trimmed, scope.selfPath);
        parseAgentPath(resolved);
        const found = opts?.allowInactive
            ? host.store.resolveThreadByPath(resolved, { allowInactive: true })
            : host.store.resolveActiveThreadByPath(resolved);
        return found && found.projectId === scope.projectId ? found : undefined;
    } catch {
        return undefined;
    }
}

export function toPollEvent(
    host: ScopedBridgeHost,
    env: C.StoredEventEnvelope,
    targetIds: ReadonlySet<string>,
    callerThreadId: string,
): C.AgentPollEvent | undefined {
    const ev = env.event;
    const mk = (
        thread: Pick<C.ThreadRecord, "id" | "path" | "runState">,
        kind: C.AgentPollEvent["kind"],
        state: C.RunState,
        summary: string,
    ): C.AgentPollEvent => ({
        seq: env.seq,
        agent: thread.path,
        threadId: thread.id,
        kind,
        state,
        summary,
        timestamp: env.timestamp,
    });
    if (ev.type === "thread.created") {
        return targetIds.has(ev.thread.id) && ev.thread.id !== callerThreadId
            ? mk(
                  ev.thread,
                  "spawned",
                  ev.thread.runState,
                  `Spawned ${ev.thread.path} (${ev.thread.driverKind})`,
              )
            : undefined;
    }
    if (ev.type === "turn.completed") {
        if (!targetIds.has(ev.turn.threadId) || ev.turn.threadId === callerThreadId)
            return undefined;
        const thread = host.store.getThread(ev.turn.threadId);
        if (!thread) return undefined;
        const kind =
            ev.turn.state === "failed"
                ? "failed"
                : ev.turn.state === "aborted" || ev.turn.state === "interrupted"
                  ? "interrupted"
                  : "completed";
        let summary = ev.turn.error ?? `Turn ${ev.turn.state}`;
        if (!ev.turn.error && kind === "completed") {
            const rev = [...host.store.listItems(thread.id)].reverse();
            const hit =
                rev.find(
                    (i) =>
                        i.kind === "assistant_message" && i.turnId === ev.turn.id && i.text.trim(),
                ) ?? rev.find((i) => i.kind === "assistant_message" && i.text.trim());
            if (hit?.kind === "assistant_message") {
                const t = hit.text.trim();
                summary =
                    t.length > AGENT_POLL_EXCERPT_CHARS
                        ? `${t.slice(0, AGENT_POLL_EXCERPT_CHARS)}...`
                        : t;
            }
        }
        return mk(thread, kind, ev.turn.state, summary);
    }
    if (
        ev.type === "item.appended" &&
        targetIds.has(ev.item.threadId) &&
        ev.item.threadId === callerThreadId &&
        (ev.item.kind === "user_message" || ev.item.kind === "agent_event")
    ) {
        const thread = host.store.getThread(ev.item.threadId);
        return thread
            ? mk(
                  thread,
                  ev.item.kind === "agent_event" ? ev.item.eventKind : "message",
                  thread.runState,
                  ev.item.kind === "agent_event" ? ev.item.summary : ev.item.text,
              )
            : undefined;
    }
    return undefined;
}

export function handleAgentInspect(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    input: Record<string, unknown>,
): DriverToolExecutionResult {
    const view = asString(input.view)?.trim();
    if (view === "threads") {
        const lc = checkOptEnum<C.ThreadLifecycle | "all">(
            asString(input.lifecycle),
            ["alive", "settled", "archived", "terminated", "all"],
            "lifecycle",
        );
        if (!lc.ok) return errRes(lc.err);
        const limit = Math.min(Math.max(1, Math.floor(asNumber(input.limit) ?? 20)), 100);
        const threads = host.store.searchThreads(asString(input.query) ?? "", {
            projectId: scope.projectId,
            lifecycle: lc.value ?? "all",
            activeOnly: asBoolean(input.activeOnly),
            limit,
        });
        const nowMs = Date.now();
        return okJson({
            threads: threads.map((t) => {
                const expMs = t.promptCacheExpiresAt ? Date.parse(t.promptCacheExpiresAt) : NaN;
                return compactObj({
                    id: t.id,
                    sid: t.sid,
                    path: t.path,
                    title: t.title,
                    driverKind: t.driverKind,
                    driverInstanceId: t.driverInstanceId,
                    model: t.model,
                    parentPath: t.parentPath,
                    runState: t.runState,
                    lifecycle: t.lifecycle,
                    isSelf: t.id === scope.threadId,
                    isActive: ACTIVE_STATES.has(t.runState),
                    promptCacheExpiresAt: t.promptCacheExpiresAt,
                    cacheStatus: !Number.isFinite(expMs)
                        ? "unknown"
                        : expMs > nowMs
                          ? "warm"
                          : "expired",
                    updatedAt: t.updatedAt,
                });
            }),
        });
    }
    if (view === "drivers") {
        const drv = checkOptEnum<C.DriverKind>(
            asString(input.driver),
            ["native", "claude", "codex", "acp"],
            "driver",
        );
        if (!drv.ok) return errRes(drv.err);
        const includeUnavailable = asBoolean(input.includeUnavailable) === true;
        const allowedDrivers = resolveEffectivePolicy(host, scope).boundary.allowedDrivers;
        const entries: readonly C.DriverStatusEntry[] = host.listDriverStatuses
            ? host.listDriverStatuses()
            : host.store.listDriverConfigs().map((config) => ({
                  config,
                  capabilities: FALLBACK_DRIVER_CAPS,
                  available: config.enabled,
                  status: config.enabled ? "ready" : "disabled",
              }));
        const drivers = entries
            .filter(
                (e) =>
                    e.config.enabled &&
                    (!allowedDrivers || allowedDrivers.includes(e.config.driver)) &&
                    (!drv.value || e.config.driver === drv.value) &&
                    (includeUnavailable || e.available),
            )
            .map((e) =>
                compactObj({
                    driverInstanceId: e.config.id,
                    name: e.config.name,
                    driver: e.config.driver,
                    available: e.available,
                    status: e.status,
                    defaultModel: e.config.model,
                    defaultReasoningEffort: e.config.defaultReasoningEffort,
                    reasoningLevels: e.reasoningLevels,
                    models:
                        e.models?.map((m) =>
                            compactObj({
                                id: m.id,
                                label: m.label,
                                contextWindow: m.contextWindow,
                                reasoningLevels: m.reasoningLevels,
                                defaultEffort: m.defaultEffort,
                                isDefault: m.isDefault,
                                supportsVision: m.supportsVision,
                            }),
                        ) ?? e.config.models?.map((id) => ({ id, label: id })),
                    capabilities: e.capabilities,
                    detail: e.detail,
                }),
            );
        return okJson({ drivers });
    }
    if (view === "transcript") return handleInspectTranscript(host, scope, input);
    return errRes('agent_inspect requires view: "threads", "drivers", or "transcript".');
}

function handleInspectTranscript(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    input: Record<string, unknown>,
): DriverToolExecutionResult {
    const ref = asString(input.agent)?.trim();
    if (!ref) return errRes('agent_inspect(view="transcript") requires "agent".');
    const target = resolveProjectThread(host, scope, ref, { allowInactive: true });
    if (!target) return errRes("Unknown Agent");
    const limit = Math.min(Math.max(1, Math.floor(asNumber(input.limit) ?? 30)), 100);
    const maxChars = Math.min(Math.max(200, Math.floor(asNumber(input.maxChars) ?? 2_000)), 8_000);
    const clip = (s: string): string => (s.length > maxChars ? `${s.slice(0, maxChars)}...` : s);
    const all = host.store.listItems(target.id);
    const items = all.slice(-limit).map((i) => {
        const base = compactObj({
            id: i.id,
            seq: i.seq,
            kind: i.kind,
            createdAt: i.createdAt,
            turnId: i.turnId,
        });
        if (
            i.kind === "user_message" ||
            i.kind === "assistant_message" ||
            i.kind === "thinking" ||
            i.kind === "system_notice"
        )
            return { ...base, text: clip(i.text) };
        if (i.kind === "tool_call")
            return compactObj({
                ...base,
                toolName: i.toolName,
                status: i.status,
                output: i.output ? clip(i.output) : undefined,
                error: i.error ? clip(i.error) : undefined,
            });
        if (i.kind === "agent_event")
            return {
                ...base,
                targetPath: i.targetPath,
                eventKind: i.eventKind,
                summary: clip(i.summary),
            };
        if (i.kind === "approval")
            return { ...base, toolName: i.toolName, status: i.status, summary: clip(i.summary) };
        if (i.kind === "ui_render")
            return compactObj({
                ...base,
                title: i.spec.title,
                summary: i.spec.summary,
                text: clip(i.plainText ?? extractUiPlainText(i.spec)),
            });
        return {
            ...base,
            fileCount: i.files.length,
            files: i.files.map(({ path, additions, deletions }) => ({
                path,
                additions,
                deletions,
            })),
        };
    });
    return okJson({
        agent: target.path,
        threadId: target.id,
        lifecycle: target.lifecycle,
        runState: target.runState,
        totalItems: all.length,
        items,
    });
}

export async function handleAgentSpawn(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    input: Record<string, unknown>,
    onSpawned: () => void,
): Promise<DriverToolExecutionResult> {
    const policy = resolveEffectivePolicy(host, scope);
    if (
        !scope.canSpawn ||
        !policy.boundary.canSpawn ||
        scope.currentDepth >= scope.maxDepth ||
        policy.boundary.maxDepth <= 0
    )
        return errRes(`Agent spawning is disabled or maxDepth (${scope.maxDepth}) reached.`);
    const name = asString(input.name)?.trim();
    const task = asString(input.task)?.trim();
    if (!name || !task) return errRes("agent_spawn requires non-empty 'name' and 'task'.");
    const driver = checkOptEnum<C.DriverKind>(
        asString(input.driver),
        ["native", "claude", "codex", "acp"],
        "driver",
    );
    const executionMode = checkOptEnum<C.ExecutionMode>(
        asString(input.executionMode),
        ["local-hybrid", "devshell-strict", "devshell-disabled"],
        "executionMode",
    );
    const approvalProfile = checkOptEnum<C.ApprovalProfile>(
        asString(input.approvalProfile),
        ["plan", "supervised", "workspace-auto", "full-auto"],
        "approvalProfile",
    );
    const reasoningEffort = checkOptEnum<C.ReasoningEffort>(
        asString(input.reasoningEffort),
        ["none", "low", "medium", "high", "xhigh", "max"],
        "reasoningEffort",
    );
    for (const c of [driver, executionMode, approvalProfile, reasoningEffort])
        if (!c.ok) return errRes(c.err);
    if (
        driver.ok &&
        driver.value &&
        policy.boundary.allowedDrivers &&
        !policy.boundary.allowedDrivers.includes(driver.value)
    )
        return errRes(`Driver "${driver.value}" is not permitted by capability boundary.`);
    try {
        const result = await host.spawnAgent(scope, {
            name,
            task,
            ...compactObj({
                profile: asString(input.profile),
                fork: asBoolean(input.fork),
                driver: driver.ok ? driver.value : undefined,
                driverInstanceId: asString(input.driverInstanceId),
                model: asString(input.model),
                worktree: asBoolean(input.worktree),
                executionMode: executionMode.ok ? executionMode.value : undefined,
                approvalProfile: approvalProfile.ok ? approvalProfile.value : undefined,
                reasoningEffort: reasoningEffort.ok ? reasoningEffort.value : undefined,
            }),
        });
        onSpawned();
        return okJson(result);
    } catch (e) {
        return errRes(formatErrorMessage(e));
    }
}

export async function handleAgentPoll(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    input: Record<string, unknown>,
    signal: AbortSignal,
): Promise<DriverToolExecutionResult> {
    const reqAgents = asStringArray(input.agents);
    const cursor = Math.max(0, Math.floor(asNumber(input.cursor) ?? 0));
    const timeoutMs = Math.min(
        Math.max(0, Math.floor(asNumber(input.timeoutMs) ?? 0)),
        MAX_AGENT_POLL_TIMEOUT_MS,
    );
    const targetIds = new Set<string>([scope.threadId]);
    if (reqAgents?.length) {
        for (const ref of reqAgents) {
            const resolved = resolveProjectThread(host, scope, ref);
            if (!resolved) return errRes("Unknown Agent");
            targetIds.add(resolved.id);
        }
    } else {
        for (const c of host.store.listChildThreads(scope.threadId)) targetIds.add(c.id);
    }
    const collect = () => {
        const listed = host.store.listPollEventsAfter(
            host.store.eventLogId,
            cursor,
            [...targetIds],
            200,
        );
        if (!listed.valid)
            return {
                events: [] as C.AgentPollEvent[],
                seq: Math.max(cursor, host.store.latestSeq),
            };
        return {
            events: listed.events
                .map((e) => toPollEvent(host, e, targetIds, scope.threadId))
                .filter((e): e is C.AgentPollEvent => e !== undefined),
            seq: listed.highestScannedSeq,
        };
    };
    let res = collect();
    if (!res.events.length && timeoutMs > 0 && !signal.aborted) {
        await new Promise<void>((done) => {
            let fin = false;
            const stop = (): void => {
                if (fin) return;
                fin = true;
                clearTimeout(t);
                unsub();
                signal.removeEventListener("abort", stop);
                done();
            };
            const unsub = host.store.subscribe((e) => {
                if (e.seq > cursor && toPollEvent(host, e, targetIds, scope.threadId)) stop();
            });
            const t = setTimeout(stop, timeoutMs);
            signal.addEventListener("abort", stop, { once: true });
        });
        res = collect();
    }
    const agents: C.AgentPollAgentState[] = [];
    for (const id of targetIds) {
        if (id === scope.threadId) continue;
        const latest = host.store.getThread(id);
        if (latest) {
            agents.push({
                agent: latest.path,
                threadId: latest.id,
                lifecycle: latest.lifecycle,
                runState: latest.runState,
                pendingApprovalCount: latest.pendingApprovalCount,
            });
        }
    }
    return okJson({ self: scope.selfPath, cursor: res.seq, events: res.events, agents });
}

export async function handleAgentInteract(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    input: Record<string, unknown>,
): Promise<DriverToolExecutionResult> {
    const ref = asString(input.agent)?.trim();
    const message = asString(input.message);
    const modeCheck = checkOptEnum<C.InteractMode>(
        asString(input.mode),
        ["followUp", "steer", "interrupt"],
        "mode",
    );
    if (!ref || !message) return errRes("agent_interact requires 'agent' and 'message'.");
    if (!modeCheck.ok) return errRes(modeCheck.err);
    const mode = modeCheck.value ?? "followUp";
    const target = resolveProjectThread(host, scope, ref);
    if (!target) return errRes("Unknown Agent");
    if (target.id === scope.threadId) return errRes("Cannot execute agent_interact on self.");
    if (
        mode === "interrupt" &&
        (target.sid !== scope.sid || !isDescendantPath(target.path, scope.selfPath))
    ) {
        return errRes(
            'Mode "interrupt" is only permitted for descendant agents within the same session.',
        );
    }
    try {
        return okJson(
            await host.interactAgent(scope, target, { agent: target.path, message, mode }),
        );
    } catch (e) {
        return errRes(formatErrorMessage(e));
    }
}

export async function handleAgentManage(
    host: ScopedBridgeHost,
    scope: BridgeScopeGrant,
    input: Record<string, unknown>,
): Promise<DriverToolExecutionResult> {
    const ref = asString(input.agent)?.trim();
    const action = asString(input.action) as C.AgentManageAction | undefined;
    if (!ref || (action !== "interrupt" && action !== "terminate"))
        return errRes('agent_manage requires "agent" and action ("interrupt" | "terminate").');
    const target = resolveProjectThread(host, scope, ref);
    if (!target) return errRes("Unknown Agent");
    if (target.id === scope.threadId) return errRes("Cannot execute agent_manage on self.");
    if (target.sid !== scope.sid || !isDescendantPath(target.path, scope.selfPath))
        return errRes("Unknown Agent");
    try {
        return okJson(
            await host.manageAgent(scope, target, {
                agent: target.path,
                action,
                ...compactObj({ reason: asString(input.reason) }),
            }),
        );
    } catch (e) {
        return errRes(formatErrorMessage(e));
    }
}
