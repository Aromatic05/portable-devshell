import {
    DEFAULT_QUEUE_POLICY,
    isGroupChatType,
    isThreadBoundedForRole,
    resolveEffectiveTurnPolicy,
    resolveQueueAction,
    wrapUntrustedChatMessage,
    type BotQueueMode,
    type QueuePolicyConfig,
} from "@portable-devshell/harness-bot";
import { compactObject, type TurnOrigin } from "@portable-devshell/harness-contracts";

import type { Store } from "./base/Store.js";
import type { AutomationDomain } from "./domains/automation/AutomationDomain.js";
import type {
    ChannelDomain,
    ChannelDomainOptions,
    ChannelInboundDispatchInput,
} from "./domains/channel/ChannelDomain.js";
import type { MemoryDomain } from "./domains/memory/MemoryDomain.js";
import type { ProjectDomain } from "./domains/project/ProjectDomain.js";
import type { SessionDomain } from "./domains/session/SessionDomain.js";
import type { SettingsPolicyDomain } from "./domains/settings/SettingsPolicyDomain.js";
import type { ToolDomainRegistration } from "./gateways/mcp/ToolRegistry.js";

export interface BotWiringDeps {
    readonly store: Store;
    readonly sessions: SessionDomain;
    readonly projects: ProjectDomain;
    readonly settings: SettingsPolicyDomain;
    readonly memory?: MemoryDomain;
    readonly automation?: AutomationDomain;
    readonly getChannels: () => ChannelDomain;
}

const VALID_QUEUE_MODES: readonly BotQueueMode[] = ["steer", "interrupt", "followup", "collect"];

export function createChannelRuntimeCallbacks(
    deps: BotWiringDeps,
): Pick<
    ChannelDomainOptions,
    | "dispatchInbound"
    | "resolveOrCreateSession"
    | "abortSession"
    | "getSessionStatus"
    | "resolveInteraction"
    | "slashHandlers"
> {
    const { store, sessions, projects, settings, memory, automation, getChannels } = deps;

    return {
        dispatchInbound: async (input: ChannelInboundDispatchInput) => {
            const channels = getChannels();
            const tid = sessions.getSession(input.sessionId)?.activeThreadId;
            if (!tid) return;
            const mainThread = sessions.getThread(tid);
            const bot = channels.getBot(input.botId);
            if (!bot?.enabled) return;
            const binding = channels
                .listBindings({ botId: input.botId })
                .find((b) => b.id === input.bindingId);
            if (!binding?.enabled || binding.inboundEnabled === false) return;
            if (input.senderId && channels.isUserAccessRevoked(input.botId, input.senderId)) {
                return;
            }
            const chatType = input.chatType ?? binding.chatType ?? "unknown";
            const sessionPersona = channels.getPersona(input.sessionId);
            const sessionPolicy = sessionPersona?.policy;
            const effectiveMemoryScopeId =
                sessions.ensureSessionMemoryScope(input.sessionId) ?? `session:${input.sessionId}`;
            const effectivePolicy = resolveEffectiveTurnPolicy({
                role: input.role,
                capabilities: input.capabilities,
                chatType,
                botConfig: bot.config,
                sessionPolicy,
                bindingPolicy: binding.policy,
                defaultApprovalProfile: settings.getSettings().defaultApprovalProfile,
            });
            const src = `${bot.platform}:${bot.name}`;
            const chatTag =
                isGroupChatType(chatType) ||
                channels.listBindings({ sessionId: input.sessionId, enabled: true }).length > 1
                    ? `(${binding.label || input.externalChatId})`
                    : "";
            const tag = input.senderName
                ? `${src}${chatTag} · ${input.senderName}`
                : `${src}${chatTag}`;
            const origin: TurnOrigin = compactObject({
                kind: "bot" as const,
                platform: bot.platform,
                botId: input.botId,
                bindingId: input.bindingId,
                bindingVersion: binding.bindingVersion ?? 1,
                chatType,
                externalChatId: input.externalChatId,
                topicId: input.topicId ?? binding.topicId ?? "",
                senderId: input.senderId,
                messageId: input.messageId,
                memoryScopeId: effectiveMemoryScopeId,
                senderRole: input.role,
                toolProfile: effectivePolicy.toolProfile,
                effectiveBoundary: effectivePolicy.boundary,
                effectiveApprovalProfile: effectivePolicy.approvalProfile,
                canCrossChannelSend: effectivePolicy.canCrossChannelSend,
                longMessageMode: effectivePolicy.longMessageMode,
                capturedAt: new Date().toISOString(),
            }) as TurnOrigin;

            let activeTurnOrigin: TurnOrigin | undefined;
            let currentPendingCount = 0;
            const hasActiveTurn = Boolean(
                mainThread && (mainThread.status === "running" || mainThread.status === "waiting"),
            );
            if (hasActiveTurn) {
                const activeRow = store
                    .stmt(
                        `SELECT origin_json FROM turns
                         WHERE thread_id = ? AND state = 'running'
                         ORDER BY created_at DESC LIMIT 1`,
                    )
                    .get(tid) as { origin_json?: string } | undefined;
                if (activeRow?.origin_json) {
                    try {
                        activeTurnOrigin = JSON.parse(activeRow.origin_json) as TurnOrigin;
                    } catch {
                        activeTurnOrigin = undefined;
                    }
                }
                const countRow = store
                    .stmt(
                        `SELECT COUNT(*) AS cnt FROM turns
                         WHERE thread_id = ? AND state = 'queued'`,
                    )
                    .get(tid) as { cnt?: number } | undefined;
                currentPendingCount = Number(countRow?.cnt ?? 0);
            }

            const rawPolicy = bot.config.queuePolicy as Record<string, unknown> | undefined;
            const queueConfig: QueuePolicyConfig = {
                defaultMode:
                    sessionPolicy?.queueMode ??
                    (typeof rawPolicy?.defaultMode === "string" &&
                    VALID_QUEUE_MODES.includes(rawPolicy.defaultMode as BotQueueMode)
                        ? (rawPolicy.defaultMode as BotQueueMode)
                        : DEFAULT_QUEUE_POLICY.defaultMode),
                maxPendingPerSession:
                    sessionPolicy?.maxPendingQueue ??
                    (typeof rawPolicy?.maxPendingPerSession === "number" &&
                    Number.isFinite(rawPolicy.maxPendingPerSession) &&
                    rawPolicy.maxPendingPerSession >= 1
                        ? Math.floor(rawPolicy.maxPendingPerSession)
                        : DEFAULT_QUEUE_POLICY.maxPendingPerSession),
                dropPolicy:
                    sessionPolicy?.queueDropPolicy ??
                    (rawPolicy?.dropPolicy === "drop_newest" ? "drop_newest" : "drop_oldest"),
            };
            const resolution = resolveQueueAction(
                {
                    senderId: input.senderId ?? input.externalChatId,
                    senderRole: input.role,
                    ...(input.capabilities ? { senderCapabilities: input.capabilities } : {}),
                    origin,
                    hasActiveTurn,
                    ...(activeTurnOrigin ? { activeTurnOrigin } : {}),
                    currentPendingCount,
                },
                queueConfig,
            );
            if (resolution.action === "drop_newest") {
                await channels.sendMessage({
                    sessionId: input.sessionId,
                    bindingId: input.bindingId,
                    text: "Queue is full; please wait for the current task to finish.",
                });
                return;
            }
            if (resolution.action === "drop_oldest_then_enqueue" && resolution.dropCount > 0) {
                const roleRank = (role?: string): number =>
                    role === "owner" ? 3 : role === "trusted" ? 2 : 1;
                const incomingRank = roleRank(input.role);
                const queuedRows = store
                    .stmt(
                        `SELECT id, origin_json FROM turns
                         WHERE thread_id = ? AND state = 'queued'
                         ORDER BY created_at ASC, rowid ASC`,
                    )
                    .all(tid) as { id: string; origin_json?: string | null }[];
                const annotated = queuedRows.map((r, idx) => {
                    let parsed: { bindingId?: string; senderRole?: string } | undefined;
                    if (r.origin_json) {
                        try {
                            parsed = JSON.parse(r.origin_json) as {
                                bindingId?: string;
                                senderRole?: string;
                            };
                        } catch {
                            parsed = undefined;
                        }
                    }
                    // Direct Web UI turns (origin_json IS NULL) have highest priority (3).
                    const rank = r.origin_json ? roleRank(parsed?.senderRole) : 3;
                    return { id: r.id, bindingId: parsed?.bindingId, rank, idx };
                });
                // Never evict a strictly higher-priority queued turn for a lower-priority sender.
                const evictable = annotated.filter((r) => r.rank <= incomingRank);
                if (evictable.length < resolution.dropCount) {
                    await channels.sendMessage({
                        sessionId: input.sessionId,
                        bindingId: input.bindingId,
                        text: "Queue is busy with higher-priority requests; please wait a moment.",
                    });
                    return;
                }
                // Evict lowest-priority turns first; within same priority prefer same-binding oldest.
                evictable.sort(
                    (a, b) =>
                        a.rank - b.rank ||
                        Number(b.bindingId === input.bindingId) -
                            Number(a.bindingId === input.bindingId) ||
                        a.idx - b.idx,
                );
                for (const row of evictable.slice(0, resolution.dropCount)) {
                    try {
                        sessions.cancelQueuedTurn(row.id);
                    } catch {
                        // turn may have already started running
                    }
                }
            }
            const shouldWrapUntrusted = input.role !== "owner" || isGroupChatType(chatType);
            const prompt = shouldWrapUntrusted
                ? `[${tag}]\n${wrapUntrustedChatMessage({
                      ...(input.senderName ? { senderName: input.senderName } : {}),
                      ...(input.senderId ? { senderId: input.senderId } : {}),
                      role: input.role,
                      chatType,
                      text: input.text,
                  })}`
                : `[${tag}] ${input.text}`;
            const attOpt = input.attachments?.length ? { attachments: input.attachments } : {};
            if (resolution.action === "interrupt_and_send") {
                await sessions.abortThread(tid);
                await sessions.sendMessage(tid, {
                    prompt,
                    ...attOpt,
                    mode: "followUp",
                    origin,
                });
                return;
            }
            await sessions.sendMessage(tid, {
                prompt,
                ...attOpt,
                mode: resolution.action === "steer" ? "steer" : "followUp",
                origin,
            });
        },

        resolveOrCreateSession: async ({
            bot,
            chatType,
            senderName,
            memoryScopeId,
            profileId,
            role,
            capabilities,
        }) => {
            const project = await projects.openScratch();
            const policy = resolveEffectiveTurnPolicy({
                role,
                capabilities,
                chatType,
                botConfig: bot.config,
                defaultApprovalProfile: settings.getSettings().defaultApprovalProfile,
            });
            return sessions.createSession({
                projectId: project.id,
                title: senderName ? `${bot.name} (${senderName})` : bot.name,
                approvalProfile: policy.approvalProfile,
                ...(policy.boundary
                    ? { executionMode: "devshell-strict", boundary: policy.boundary }
                    : {}),
                memoryScopeId: memoryScopeId || "auto:session",
                ...(profileId ? { profileId } : {}),
            }).session.id;
        },

        abortSession: async (sessionId: string) => {
            const tid = sessions.getSession(sessionId)?.activeThreadId;
            if (!tid) return false;
            const main = sessions.getThread(tid);
            if (!main || (main.status !== "running" && main.status !== "waiting")) {
                return false;
            }
            await sessions.abortThread(tid);
            return true;
        },

        getSessionStatus: (sessionId: string) => {
            const sess = sessions.getSession(sessionId);
            if (!sess) return `Session ${sessionId} not found.`;
            const threads = sessions.listThreads(sessionId);
            const main = threads.find((t) => t.id === sess.activeThreadId);
            const subagents = threads.filter((t) => t.role === "subagent");
            const activeSubs = subagents.filter(
                (t) => t.status === "running" || t.status === "waiting",
            );
            return [
                `Session: ${sess.title} (${sess.id})`,
                `Main: ${main?.status ?? "unknown"} · ${main?.driverInstanceId ?? "-"} / ${main?.model ?? "default"}`,
                `Subagents: ${activeSubs.length} active / ${subagents.length} total`,
                ...activeSubs.map(
                    (t) =>
                        `  - ${t.displayName ?? t.segment} (${t.status}${t.activeTool ? `: ${t.activeTool}` : ""})`,
                ),
            ].join("\n");
        },

        resolveInteraction: async (interactionId, resolution) => {
            await sessions.resolveInteraction(interactionId, resolution);
        },

        slashHandlers: {
            status: (ctx) => {
                const sess = sessions.getSession(ctx.sessionId);
                if (!sess) return "Session not found.";
                const main = sess.activeThreadId
                    ? sessions.getThread(sess.activeThreadId)
                    : undefined;
                if (ctx.role === "member") {
                    return `Status: ${main?.status ?? "idle"} (role: member)`;
                }
                const threads = sessions.listThreads(ctx.sessionId);
                const subagents = threads.filter((t) => t.role === "subagent");
                const activeSubs = subagents.filter(
                    (t) => t.status === "running" || t.status === "waiting",
                );
                return [
                    `Session: ${sess.title} (${sess.id})`,
                    `Main: ${main?.status ?? "unknown"} · ${main?.driverInstanceId ?? "-"} / ${main?.model ?? "default"}`,
                    `Subagents: ${activeSubs.length} active / ${subagents.length} total`,
                    ...activeSubs.map(
                        (t) =>
                            `  - ${t.displayName ?? t.segment} (${t.status}${t.activeTool ? `: ${t.activeTool}` : ""})`,
                    ),
                ].join("\n");
            },
            stop: async (ctx, canStopOthers) => {
                const tid = sessions.getSession(ctx.sessionId)?.activeThreadId;
                if (!tid) return "No active thread.";
                const activeTurn = store
                    .stmt(
                        `SELECT origin_json FROM turns
                         WHERE thread_id = ? AND state IN ('running', 'queued')
                         ORDER BY created_at DESC LIMIT 1`,
                    )
                    .get(tid) as { origin_json?: string } | undefined;
                if (!activeTurn) return "No active turn to stop.";
                let isSelfInitiated = false;
                if (activeTurn.origin_json && ctx.senderId) {
                    try {
                        const parsed = JSON.parse(activeTurn.origin_json) as {
                            senderId?: string;
                        };
                        isSelfInitiated = parsed.senderId === ctx.senderId;
                    } catch {
                        // ignore
                    }
                }
                if (!canStopOthers && !isSelfInitiated) {
                    return "Permission denied: /stop on another user's turn requires owner or stopOthers capability.";
                }
                await sessions.abortThread(tid);
                return "Stopped the active turn.";
            },
            newEra: async (ctx) => {
                const tid = sessions.getSession(ctx.sessionId)?.activeThreadId;
                if (!tid) return "No active thread.";
                const res = await sessions.handoffThread(tid, "compact");
                return `Started new conversation era (thread ${res.newThread.id}).`;
            },
            compact: async (ctx) => {
                const tid = sessions.getSession(ctx.sessionId)?.activeThreadId;
                if (!tid) return "No active thread.";
                await sessions.compactThread(tid);
                return "Conversation context compacted.";
            },
            model: async (ctx, requestedModel) => {
                const tid = sessions.getSession(ctx.sessionId)?.activeThreadId;
                if (!tid) return "No active thread.";
                const main = sessions.getThread(tid);
                if (!requestedModel) {
                    return `Current model: ${main?.driverInstanceId ?? "-"} / ${main?.model ?? "default"}`;
                }
                const updated = await sessions.switchModel(tid, requestedModel);
                return `Switched model to ${updated.model ?? requestedModel}.`;
            },
            queue: async (ctx, requestedMode) => {
                const channels = getChannels();
                const persona = channels.getPersona(ctx.sessionId);
                const sess = sessions.getSession(ctx.sessionId);
                if (!requestedMode) {
                    const cur = persona?.policy?.queueMode ?? DEFAULT_QUEUE_POLICY.defaultMode;
                    return `Current session queue mode: ${cur}`;
                }
                if (ctx.role !== "owner") {
                    return "Permission denied: changing session queue mode requires owner role.";
                }
                channels.upsertPersona({
                    sessionId: ctx.sessionId,
                    name: persona?.name ?? sess?.title ?? "Bot Session",
                    policy: { ...(persona?.policy ?? {}), queueMode: requestedMode },
                });
                return `Updated session queue mode to "${requestedMode}".`;
            },
            subagents: (ctx) => {
                const subs = sessions
                    .listThreads(ctx.sessionId)
                    .filter((t) => t.role === "subagent");
                if (!subs.length) return "No subagents in this session.";
                return subs
                    .slice(0, 15)
                    .map(
                        (t) =>
                            `- ${t.displayName ?? t.segment} (${t.status}${t.activeTool ? `: ${t.activeTool}` : ""})`,
                    )
                    .join("\n");
            },
            sessions: (ctx) => {
                const binding = getChannels().getBinding(ctx.bindingId);
                const scopeId = binding?.memoryScopeId;
                const list = sessions
                    .listSessions()
                    .filter(
                        (s) =>
                            s.lifecycle === "alive" &&
                            (ctx.role === "owner" ||
                                (scopeId !== undefined && s.memoryScopeId === scopeId)),
                    )
                    .slice(0, 10);
                if (!list.length) return "No sessions found.";
                return list.map((s) => `- ${s.id}: ${s.title}`).join("\n");
            },
            resume: (ctx, targetSessionId) => {
                const channels = getChannels();
                const target = sessions.getSession(targetSessionId);
                if (!target || target.lifecycle !== "alive") {
                    return `Session "${targetSessionId}" not found.`;
                }
                const binding = channels.getBinding(ctx.bindingId);
                if (
                    ctx.role !== "owner" &&
                    (!binding?.memoryScopeId || target.memoryScopeId !== binding.memoryScopeId)
                ) {
                    return "Permission denied: cannot resume a session outside your chat scope.";
                }
                const mainThread = target.activeThreadId
                    ? sessions.getThread(target.activeThreadId)
                    : undefined;
                if (mainThread && !isThreadBoundedForRole(mainThread, ctx.role, ctx.capabilities)) {
                    return "Permission denied: this session runs with higher privileges than your account role.";
                }
                channels.updateBinding(ctx.bindingId, { sessionId: target.id });
                return `Resumed session "${target.title}" (${target.id}).`;
            },
            memory: (ctx) => {
                if (!memory) return "Memory domain is not configured.";
                const scopeId =
                    sessions.ensureSessionMemoryScope(ctx.sessionId) ?? `session:${ctx.sessionId}`;
                const active = memory.list({ memoryScopeId: scopeId, limit: 8 });
                const passive = memory.listPassiveTopics(scopeId, 5);
                const lines = [
                    `Session memory (${active.length} active, ${passive.length} archived topics):`,
                    `Active: ${active.length ? active.map((m) => m.title).join(" · ") : "none"}`,
                    `Passive: ${passive.length ? passive.map((t) => `${t.title} [${t.status}]`).join(" · ") : "none"}`,
                ];
                return lines.join("\n");
            },
            triggers: (ctx) => {
                if (!automation) return "Automation domain is not configured.";
                const list = automation.listTriggers({ sessionId: ctx.sessionId, limit: 15 });
                if (!list.length) return "No scheduled triggers for this session.";
                return list
                    .map(
                        (tr) =>
                            `- [${tr.enabled ? "ON" : "OFF"}] ${tr.name} (${tr.kind}${tr.cronExpression ? ` ${tr.cronExpression}` : tr.at ? ` @ ${tr.at}` : ""})`,
                    )
                    .join("\n");
            },
            quota: (ctx) => {
                const usage = getChannels().getQuotaUsage(ctx.botId);
                const chatRow = usage.byChat.find((c) => c.externalChatId === ctx.externalChatId);
                const senderRow = ctx.senderId
                    ? usage.bySender.find((s) => s.senderId === ctx.senderId)
                    : undefined;
                const fmtTok = (n: number): string =>
                    n >= 1_000_000
                        ? `${(n / 1_000_000).toFixed(2)}M`
                        : n >= 1_000
                          ? `${(n / 1_000).toFixed(1)}k`
                          : String(n);
                return [
                    `Today (UTC) Bot turns: ${usage.botUsed}${usage.botLimit ? ` / ${usage.botLimit}` : " (unlimited)"}`,
                    `Bot tokens: ${fmtTok(usage.botTokensUsed ?? 0)}${usage.botTokenLimit ? ` / ${fmtTok(usage.botTokenLimit)}` : " (unlimited)"} (in ${fmtTok(usage.botInputTokens ?? 0)} / out ${fmtTok(usage.botOutputTokens ?? 0)})`,
                    `This chat: ${chatRow?.used ?? 0}${chatRow?.limit ? ` / ${chatRow.limit}` : ""} turns · ${fmtTok(chatRow?.tokensUsed ?? 0)}${chatRow?.tokenLimit ? ` / ${fmtTok(chatRow.tokenLimit)}` : ""} tokens`,
                    ...(ctx.senderId
                        ? [
                              `You: ${senderRow?.used ?? 0}${usage.senderLimit ? ` / ${usage.senderLimit}` : ""} turns · ${fmtTok(senderRow?.tokensUsed ?? 0)}${usage.senderTokenLimit ? ` / ${fmtTok(usage.senderTokenLimit)}` : ""} tokens`,
                          ]
                        : []),
                ].join("\n");
            },
            policy: (ctx) => {
                const channels = getChannels();
                const bot = channels.getBot(ctx.botId);
                const binding = channels.getBinding(ctx.bindingId);
                const sessionPolicy = channels.getPersona(ctx.sessionId)?.policy;
                const eff = resolveEffectiveTurnPolicy({
                    role: ctx.role,
                    capabilities: ctx.capabilities,
                    chatType: ctx.chatType,
                    botConfig: bot?.config,
                    sessionPolicy,
                    bindingPolicy: binding?.policy,
                    defaultApprovalProfile: settings.getSettings().defaultApprovalProfile,
                });
                return [
                    `Chat: ${ctx.chatType} · Role: ${ctx.role}`,
                    `Tool Profile: ${eff.toolProfile} · Approval: ${eff.approvalProfile}`,
                    `Memory: bound to session (${ctx.sessionId})`,
                    `Cross-channel send: ${eff.canCrossChannelSend ? "allowed" : "blocked"} · Group buffer: ${eff.allowGroupContext ? "on" : "off"}`,
                ].join("\n");
            },
        },
    };
}

export function createChannelPersonaContributor(
    channels: ChannelDomain,
    sessions: SessionDomain,
): Parameters<SessionDomain["addContributor"]>[0] {
    return {
        name: "channel_persona",
        contribute: ({ session, origin }) => {
            const botCtx = channels.buildBotContext(session.id, origin?.bindingId);
            const activeSubs = sessions
                .listThreads(session.id)
                .filter(
                    (t) =>
                        t.role === "subagent" && (t.status === "running" || t.status === "waiting"),
                );
            const activeSubText =
                activeSubs.length > 0
                    ? [
                          "## Active Background Subagents (Working Ledger)",
                          ...activeSubs.map(
                              (t) =>
                                  `- ${t.displayName ?? t.segment} (thread=${t.id}, status=${t.status}${t.activeTool ? `, tool=${t.activeTool}` : ""})`,
                          ),
                      ].join("\n")
                    : undefined;
            if (!botCtx && !activeSubText) return undefined;
            return compactObject({
                systemInstruction: botCtx || undefined,
                turnContext: activeSubText,
            });
        },
    };
}

export function createHarnessOverviewToolRegistration(
    channels: ChannelDomain,
    sessions: SessionDomain,
    projects: ProjectDomain,
): ToolDomainRegistration {
    return {
        domain: "harness",
        available: (scope) => channels.isBotSession(scope.sessionId),
        capabilityHint:
            "Use `harness_overview` to list Harness projects, active sessions, and running background subagents.",
        tools: [
            {
                name: "harness_overview",
                description:
                    "List current Harness projects, alive sessions, and active background subagents.",
                readOnly: true,
                tier: "direct",
                inputSchema: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        limit: { type: "integer" },
                    },
                },
                execute: (input, ctx) => {
                    const raw =
                        input && typeof input === "object" && !Array.isArray(input)
                            ? (input as Record<string, unknown>)
                            : {};
                    const limit = Math.min(50, Math.max(1, Number(raw.limit) || 20));
                    const scopeId = ctx.scope.memoryScopeId;
                    const allSessions = sessions
                        .listSessions()
                        .filter(
                            (s) =>
                                s.lifecycle === "alive" &&
                                (scopeId ? s.memoryScopeId === scopeId : !s.memoryScopeId),
                        );
                    const allowedProjectIds = scopeId
                        ? new Set(allSessions.map((s) => s.projectId))
                        : undefined;
                    const projectList = projects
                        .list()
                        .filter((p) => !allowedProjectIds || allowedProjectIds.has(p.id))
                        .map((p) => ({
                            id: p.id,
                            name: p.name,
                            path: p.path,
                            instance: p.instance,
                            isScratch: Boolean(p.isScratch),
                        }));
                    const sessionList = allSessions.slice(0, limit).map((s) => {
                        const threads = sessions.listThreads(s.id);
                        const main = threads.find((t) => t.id === s.activeThreadId);
                        const activeSubagents = threads
                            .filter(
                                (t) =>
                                    t.role === "subagent" &&
                                    (t.status === "running" || t.status === "waiting"),
                            )
                            .map((t) => ({
                                id: t.id,
                                name: t.displayName ?? t.segment,
                                status: t.status,
                            }));
                        return {
                            id: s.id,
                            title: s.title,
                            projectId: s.projectId,
                            status: main?.status ?? "idle",
                            driver: main?.driverInstanceId,
                            model: main?.model,
                            activeSubagents,
                            updatedAt: s.updatedAt,
                        };
                    });
                    return {
                        output: JSON.stringify({ projects: projectList, sessions: sessionList }),
                        structured: { projects: projectList, sessions: sessionList },
                    };
                },
            },
        ],
    };
}
