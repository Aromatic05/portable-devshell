import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
    AccessControl,
    createBotToolHandlers,
    InboundDebouncer,
    InteractionBridge,
    isExplicitApprovalShortIdCommand,
    OneBotAdapter,
    resolveEffectiveTurnPolicy,
    resolveQueueAction,
    type InboundEnvelope,
} from "@portable-devshell/harness-bot";
import {
    evaluatePolicy,
    type BotRecord,
    type ChannelBinding,
    type Interaction,
} from "@portable-devshell/harness-contracts";

import { HarnessDaemon } from "../src/Daemon.js";
import { sanitizeBot } from "../src/domains/channel/ChannelDomain.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe("Bot isolation, policy, and platform security invariants", () => {
    it("resolveEffectiveTurnPolicy enforces fail-closed group defaults, readonly chat_send exemption, and owner-only full profile", () => {
        const groupMemberDefault = resolveEffectiveTurnPolicy({
            role: "member",
            chatType: "group",
            botConfig: {},
            bindingPolicy: {},
        });
        assert.equal(groupMemberDefault.toolProfile, "none");
        assert.equal(groupMemberDefault.canCrossChannelSend, false);
        assert.equal(groupMemberDefault.boundary?.readOnly, true);
        assert.deepEqual([...(groupMemberDefault.boundary?.allowedTools ?? [])].sort(), [
            "chat_channels",
            "chat_react",
            "chat_send",
            "memory",
        ]);
        assert.equal(
            evaluatePolicy({
                toolName: "memory",
                input: { action: "search", query: "prefs" },
                approvalProfile: groupMemberDefault.approvalProfile,
                rules: [],
                boundary: groupMemberDefault.boundary,
            }).decision,
            "allow",
        );
        assert.equal(
            evaluatePolicy({
                toolName: "memory",
                input: { action: "upsert", key: "k", content: "v" },
                approvalProfile: groupMemberDefault.approvalProfile,
                rules: [],
                isSessionLocalLowRisk: true,
                boundary: groupMemberDefault.boundary,
            }).decision,
            "deny",
        );
        assert.notEqual(
            evaluatePolicy({
                toolName: "chat_send",
                approvalProfile: groupMemberDefault.approvalProfile,
                rules: [],
                isReadOnlyTool: false,
                boundary: groupMemberDefault.boundary,
            }).decision,
            "deny",
        );
        assert.equal(
            evaluatePolicy({
                toolName: "ds_bash_run",
                approvalProfile: groupMemberDefault.approvalProfile,
                rules: [],
                isReadOnlyTool: false,
                boundary: groupMemberDefault.boundary,
            }).decision,
            "deny",
        );

        const groupReadonly = resolveEffectiveTurnPolicy({
            role: "member",
            chatType: "group",
            botConfig: {},
            bindingPolicy: { toolProfile: "readonly" },
        });
        assert.equal(groupReadonly.toolProfile, "readonly");
        assert.equal(groupReadonly.boundary?.readOnly, true);
        assert.notEqual(
            evaluatePolicy({
                toolName: "chat_send",
                approvalProfile: groupReadonly.approvalProfile,
                rules: [],
                isReadOnlyTool: false,
                boundary: groupReadonly.boundary,
            }).decision,
            "deny",
        );
        assert.equal(
            evaluatePolicy({
                toolName: "ds_file_read",
                approvalProfile: groupReadonly.approvalProfile,
                rules: [],
                isReadOnlyTool: true,
                boundary: groupReadonly.boundary,
            }).decision,
            "allow",
        );
        assert.equal(
            evaluatePolicy({
                toolName: "ds_file_edit",
                approvalProfile: groupReadonly.approvalProfile,
                rules: [],
                isReadOnlyTool: false,
                boundary: groupReadonly.boundary,
            }).decision,
            "deny",
        );

        // Non-owner member cannot escalate past "readonly" even if bindingPolicy asks for "full".
        const memberFullAttempt = resolveEffectiveTurnPolicy({
            role: "member",
            chatType: "group",
            botConfig: {},
            bindingPolicy: { toolProfile: "full" },
        });
        assert.equal(memberFullAttempt.toolProfile, "readonly");
        assert.equal(memberFullAttempt.canCrossChannelSend, false);

        // Trusted user with workspace capability still cannot escalate to "full" — clamped to "workspace" without subagent spawning.
        const trustedFullAttempt = resolveEffectiveTurnPolicy({
            role: "trusted",
            capabilities: { workspace: true },
            chatType: "group",
            botConfig: {},
            bindingPolicy: { toolProfile: "full" },
        });
        assert.equal(trustedFullAttempt.toolProfile, "workspace");
        assert.equal(trustedFullAttempt.canCrossChannelSend, false);
        assert.equal(trustedFullAttempt.approvalProfile, "ask");
        assert.ok(trustedFullAttempt.boundary?.deniedTools?.includes("agent_spawn"));

        // Owner in DM retains full privileges and cross-channel send.
        const ownerDm = resolveEffectiveTurnPolicy({
            role: "owner",
            chatType: "dm",
            botConfig: {},
            bindingPolicy: {},
        });
        assert.equal(ownerDm.toolProfile, "full");
        assert.equal(ownerDm.canCrossChannelSend, true);
    });

    it("BotTools blocks cross-binding send, group->DM exfil, and mediaPath under restricted profiles", async () => {
        const groupBinding: ChannelBinding = {
            id: "bnd_grp",
            botId: "bot_1",
            sessionId: "sess_1",
            chatType: "group",
            externalChatId: "999000",
            enabled: true,
            createdAt: "2027-01-01T00:00:00.000Z",
        };
        const dmBinding: ChannelBinding = {
            id: "bnd_dm",
            botId: "bot_1",
            sessionId: "sess_1",
            chatType: "dm",
            externalChatId: "1345892039",
            enabled: true,
            createdAt: "2027-01-01T00:00:00.000Z",
        };
        const botRec: BotRecord = {
            id: "bot_1",
            name: "QQ",
            platform: "onebot",
            enabled: true,
            config: {},
            createdAt: "2027-01-01T00:00:00.000Z",
            updatedAt: "2027-01-01T00:00:00.000Z",
        };
        const delivered: string[] = [];
        const bindings = [groupBinding, dmBinding];
        const handlers = createBotToolHandlers({
            listBindings: () => bindings,
            getBinding: (id) => bindings.find((b) => b.id === id),
            getBot: () => botRec,
            readTurnOrigin: () => ({
                turnId: "turn_1",
                bindingId: "bnd_grp",
                chatType: "group",
                canCrossChannelSend: false,
                toolProfile: "none",
            }),
            sendText: async ({ binding, text }) => {
                delivered.push(`${binding.id}:${text}`);
                return { ok: true, status: "delivered", messageIds: ["m1"] };
            },
            sendMedia: async () => ({
                status: "delivered",
                messageIds: ["m1"],
                chunkCount: 1,
            }),
            sendReaction: async () => ({ ok: true }),
            markExplicitSent: () => undefined,
        });

        const scope = { sessionId: "sess_1", threadId: "thr_1" };
        // chat_channels must hide non-origin bindings when canCrossChannelSend is false
        const chRes = await handlers.handleChatChannels({}, scope);
        const chStruct = chRes.structured as { channels: { bindingId: string }[] };
        assert.deepEqual(
            chStruct.channels.map((c) => c.bindingId),
            ["bnd_grp"],
        );

        // Attempting to target DM binding from restricted group turn must fail closed
        const crossRes = await handlers.handleChatSend(
            { bindingId: "bnd_dm", text: "exfil" },
            scope,
        );
        assert.equal(crossRes.isError, true);
        assert.match(crossRes.output, /group chat turn cannot send messages to a private DM/iu);
        assert.equal(delivered.length, 0);

        // Attempting to exfiltrate local file via mediaPath under toolProfile=none must fail closed
        const mediaRes = await handlers.handleChatSend({ mediaPath: "/etc/passwd" }, scope);
        assert.equal(mediaRes.isError, true);
        assert.match(mediaRes.output, /mediaPath/iu);

        // Normal text reply to origin group binding succeeds
        const okRes = await handlers.handleChatSend({ text: "hello group" }, scope);
        assert.equal(okRes.isError, undefined);
        assert.deepEqual(delivered, ["bnd_grp:hello group"]);
    });

    it("InteractionBridge requires reply or explicit shortId in groups and enforces owner/trusted role", async () => {
        const resolved: { id: string; decision?: string }[] = [];
        const bridge = new InteractionBridge({
            onResolve: async (id, res) => {
                resolved.push({ id, decision: res.decision });
            },
            onUpdateCard: async () => undefined,
        });
        const interaction: Interaction = {
            id: "int_abcdef123456",
            threadId: "thr_1",
            kind: "approval",
            status: "pending",
            title: "Run command",
            toolName: "ds_bash_run",
            toolInput: { command: "ls -la" },
            createdAt: "2027-01-01T00:00:00.000Z",
            updatedAt: "2027-01-01T00:00:00.000Z",
        };
        const rendered = bridge.register({
            interaction,
            botId: "bot_1",
            externalChatId: "grp_1",
            supportsButtons: false,
        });
        bridge.attachMessageId(interaction.id, "msg_card_1");
        assert.match(rendered.text, /command:\s*ls -la/u);
        const shortIdMatch = rendered.text.match(/`allow\s+([a-f0-9]+)`/u);
        assert.ok(shortIdMatch?.[1], "rendered card should include shortId");
        const shortId = shortIdMatch[1];
        assert.equal(isExplicitApprovalShortIdCommand(`allow ${shortId}`), true);
        assert.equal(isExplicitApprovalShortIdCommand("allow"), false);

        // Bare "allow" in a group without replyToMessageId must NOT resolve
        const bareGroup = await bridge.tryResolveFreeText({
            botId: "bot_1",
            externalChatId: "grp_1",
            chatType: "group",
            role: "owner",
            text: "allow",
        });
        assert.equal(bareGroup, false);
        assert.equal(resolved.length, 0);

        // Non-owner member using explicit shortId must NOT resolve
        const memberAttempt = await bridge.tryResolveFreeText({
            botId: "bot_1",
            externalChatId: "grp_1",
            chatType: "group",
            role: "member",
            text: `allow ${shortId}`,
        });
        assert.equal(memberAttempt, false);
        assert.equal(resolved.length, 0);

        // Owner using explicit shortId resolves cleanly
        const ownerExplicit = await bridge.tryResolveFreeText({
            botId: "bot_1",
            externalChatId: "grp_1",
            chatType: "group",
            role: "owner",
            text: `allow session ${shortId}`,
        });
        assert.equal(ownerExplicit, true);
        assert.deepEqual(resolved, [{ id: "int_abcdef123456", decision: "allow_session" }]);
    });

    it("InboundDebouncer coalesces same mediaGroupId album attachments into one batch", () => {
        const batches: { text: string; attachmentCount: number }[] = [];
        const debouncer = new InboundDebouncer<{ id: string }>({
            windowMs: 50,
            onFlush: (batch) => {
                batches.push({
                    text: batch.mergedText,
                    attachmentCount: batch.mergedAttachments.length,
                });
            },
        });
        const base: Omit<
            InboundEnvelope,
            "messageId" | "platformEventId" | "text" | "attachments"
        > = {
            platform: "telegram",
            botId: "bot_1",
            chatType: "dm",
            externalChatId: "123",
            topicId: "",
            senderId: "123",
            mediaGroupId: "alb_42",
            receivedAt: "2027-01-01T00:00:00.000Z",
        };
        debouncer.push(
            "scope_1",
            {
                ...base,
                platformEventId: "ev1",
                messageId: "m1",
                text: "look at these",
                attachments: [{ kind: "image", fileId: "f1" }],
            },
            { id: "1" },
        );
        debouncer.push(
            "scope_1",
            {
                ...base,
                platformEventId: "ev2",
                messageId: "m2",
                text: "",
                attachments: [{ kind: "image", fileId: "f2" }],
            },
            { id: "2" },
        );
        debouncer.flushAll();
        assert.equal(batches.length, 1);
        assert.equal(batches[0]!.attachmentCount, 2);
        assert.equal(batches[0]!.text, "look at these");
    });

    it("OneBotAdapter rejects chatType=unknown instead of misrouting as group", async () => {
        const adapter = new OneBotAdapter({
            botId: "bot_qq",
            mode: "reverse_ws",
            onInbound: async () => undefined,
        });
        const res = await adapter.send({
            operationId: "op_1",
            bindingId: "bnd_1",
            chatType: "unknown",
            externalChatId: "1345892039",
            topicId: "",
            chunkIndex: 0,
            text: "hi",
        });
        assert.equal(res.status, "failed");
        assert.equal(res.errorCode, "ambiguous_chat_type");
    });

    it("ChannelDomain rejects mixed DM+group bindings on one session and redacts sttApiKey", async () => {
        const dataDir = makeTempDir("harness-bot-iso-");
        const daemon = new HarnessDaemon({
            dataDir,
            drivers: [],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            daemon.providers.createDriver({
                id: "drv_test",
                name: "Test",
                kind: "native",
            });
            const proj = daemon.projects.create({ name: "P", path: dataDir });
            const sess = daemon.sessions.createSession({ projectId: proj.id });
            const bot = daemon.channels.createBot({
                name: "QQ",
                platform: "onebot",
                config: {
                    mode: "reverse_ws",
                    sttApiKey: "sk-stt-secret",
                    sttApiKeyRef: "sk-stt-ref-secret",
                },
            });
            const safe = sanitizeBot(bot);
            assert.equal(safe.config.sttApiKey, undefined);
            assert.equal(safe.config.sttApiKeyRef, undefined);

            const dm = daemon.channels.createBinding({
                botId: bot.id,
                sessionId: sess.session.id,
                chatType: "dm",
                externalChatId: "1345892039",
                policy: { longMessageMode: "forward" },
            });
            assert.equal(dm.policy?.longMessageMode, "forward");
            assert.equal(dm.bindingVersion, 1);

            const updated = daemon.channels.updateBinding(dm.id, {
                policy: { longMessageMode: "card", streamingEdit: true },
            });
            assert.equal(updated.policy?.longMessageMode, "card");
            assert.equal(updated.policy?.streamingEdit, true);
            assert.equal(updated.bindingVersion, 2);

            assert.throws(
                () =>
                    daemon.channels.createBinding({
                        botId: bot.id,
                        sessionId: sess.session.id,
                        chatType: "group",
                        externalChatId: "888888",
                    }),
                /Cannot mix private DM and group\/room bindings/iu,
            );
        } finally {
            await daemon.stop();
        }
    });

    it("binds bot memory strictly to sessionId, persists SessionBotPolicy, and enforces M:N trust domains", async () => {
        const dataDir = makeTempDir("harness-bot-mn-");
        const daemon = new HarnessDaemon({
            dataDir,
            drivers: [],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            daemon.providers.createDriver({ id: "drv_test", name: "Test", kind: "native" });
            const proj = daemon.projects.create({ name: "P", path: dataDir });
            const ownerSess = daemon.sessions.createSession({
                projectId: proj.id,
                title: "Owner Hub",
            });
            const groupSess = daemon.sessions.createSession({
                projectId: proj.id,
                title: "Multi-Group",
            });

            const qq = daemon.channels.createBot({
                name: "QQ",
                platform: "onebot",
                config: { mode: "reverse_ws", ownerUserIds: ["1345892039"] },
            });
            const tg = daemon.channels.createBot({
                name: "TG",
                platform: "telegram",
                config: { ownerUserIds: ["7808036710"] },
            });

            // Saving persona auto-assigns session:<id> memory scope & persists session policy.
            const persona = daemon.channels.upsertPersona({
                sessionId: ownerSess.session.id,
                name: "Owner Hub",
                policy: {
                    toolProfile: "workspace",
                    allowProjectMemory: false,
                    allowCrossChannelSend: true,
                    queueMode: "steer",
                },
            });
            assert.equal(persona.policy?.toolProfile, "workspace");
            assert.equal(persona.policy?.allowProjectMemory, false);
            assert.equal(persona.policy?.allowCrossChannelSend, true);
            assert.equal(
                daemon.sessions.getSession(ownerSess.session.id)?.memoryScopeId,
                `session:${ownerSess.session.id}`,
            );

            // Multi-platform Owner DMs on 1 session = ALLOWED
            const dmQq = daemon.channels.createBinding({
                botId: qq.id,
                sessionId: ownerSess.session.id,
                chatType: "dm",
                externalChatId: "1345892039",
            });
            const dmTg = daemon.channels.createBinding({
                botId: tg.id,
                sessionId: ownerSess.session.id,
                chatType: "dm",
                externalChatId: "7808036710",
            });
            assert.equal(dmQq.memoryScopeId, `session:${ownerSess.session.id}`);
            assert.equal(dmTg.memoryScopeId, `session:${ownerSess.session.id}`);

            // Mixing Owner DM with non-Owner DM on same session = REJECTED
            assert.throws(
                () =>
                    daemon.channels.createBinding({
                        botId: qq.id,
                        sessionId: ownerSess.session.id,
                        chatType: "dm",
                        externalChatId: "999999999",
                    }),
                /Cannot mix an Owner personal DM with a non-Owner DM/iu,
            );

            // Multiple groups on 1 shared group session = ALLOWED, sharing session:<groupSessId>
            const g1 = daemon.channels.createBinding({
                botId: qq.id,
                sessionId: groupSess.session.id,
                chatType: "group",
                externalChatId: "10001",
            });
            const g2 = daemon.channels.createBinding({
                botId: qq.id,
                sessionId: groupSess.session.id,
                chatType: "group",
                externalChatId: "10002",
            });
            assert.equal(g1.memoryScopeId, `session:${groupSess.session.id}`);
            assert.equal(g2.memoryScopeId, `session:${groupSess.session.id}`);

            // Session capability ceiling clamps binding policy
            const clamped = resolveEffectiveTurnPolicy({
                role: "owner",
                chatType: "dm",
                sessionPolicy: { toolProfile: "readonly", allowCrossChannelSend: false },
                bindingPolicy: { toolProfile: "full" },
            });
            assert.equal(clamped.toolProfile, "readonly");
            assert.equal(clamped.canCrossChannelSend, false);
        } finally {
            await daemon.stop();
        }
    });

    it("QueuePolicy never steers across different bindings and AccessControl enforces highest-priority blacklists", () => {
        const originA = {
            kind: "bot" as const,
            botId: "bot_1",
            bindingId: "bnd_A",
            topicId: "",
            senderId: "owner_1",
            capturedAt: "2027-01-01T00:00:00.000Z",
        };
        const originB = {
            kind: "bot" as const,
            botId: "bot_2",
            bindingId: "bnd_B",
            topicId: "",
            senderId: "owner_1",
            capturedAt: "2027-01-01T00:00:01.000Z",
        };
        // Same binding steer succeeds
        assert.equal(
            resolveQueueAction(
                {
                    senderId: "owner_1",
                    senderRole: "owner",
                    origin: originA,
                    hasActiveTurn: true,
                    activeTurnOrigin: originA,
                    currentPendingCount: 0,
                },
                { defaultMode: "steer", maxPendingPerSession: 10, dropPolicy: "drop_oldest" },
            ).action,
            "steer",
        );
        // Cross-binding steer downgrades to independent followup even for owner
        assert.equal(
            resolveQueueAction(
                {
                    senderId: "owner_1",
                    senderRole: "owner",
                    origin: originB,
                    hasActiveTurn: true,
                    activeTurnOrigin: originA,
                    currentPendingCount: 0,
                },
                { defaultMode: "steer", maxPendingPerSession: 10, dropPolicy: "drop_oldest" },
            ).action,
            "followup",
        );
        // Cross-binding interrupt is still permitted for owner
        assert.equal(
            resolveQueueAction(
                {
                    senderId: "owner_1",
                    senderRole: "owner",
                    origin: originB,
                    hasActiveTurn: true,
                    activeTurnOrigin: originA,
                    currentPendingCount: 0,
                },
                { defaultMode: "interrupt", maxPendingPerSession: 10, dropPolicy: "drop_oldest" },
            ).action,
            "interrupt_and_send",
        );

        // Channel-level user & group blacklist beats allowlist/open
        const ac = new AccessControl();
        const blockedUserInAllowedGroup = ac.evaluateInbound(
            {
                platform: "onebot",
                botId: "bot_qq",
                platformEventId: "ev_b1",
                chatType: "group",
                externalChatId: "10001",
                topicId: "",
                senderId: "bad_user",
                messageId: "m1",
                text: "hello",
                isMention: true,
                receivedAt: "2027-01-01T00:00:00.000Z",
            },
            {
                dmPolicy: "allowlist",
                groupPolicy: "allowlist",
                allowedChatIds: ["10001"],
                blockedUserIds: ["bad_user"],
                requireMentionInGroup: true,
            },
            { role: "member", enabled: true },
        );
        assert.equal(blockedUserInAllowedGroup.allowed, false);
        assert.equal(blockedUserInAllowedGroup.reason, "blocked");

        const blockedGroupInOpenMode = ac.evaluateInbound(
            {
                platform: "onebot",
                botId: "bot_qq",
                platformEventId: "ev_b2",
                chatType: "group",
                externalChatId: "99999",
                topicId: "",
                senderId: "good_user",
                messageId: "m2",
                text: "hello",
                isMention: true,
                receivedAt: "2027-01-01T00:00:00.000Z",
            },
            {
                dmPolicy: "allowlist",
                groupPolicy: "open",
                blockedChatIds: ["99999"],
                requireMentionInGroup: true,
            },
            { role: "owner", enabled: true },
        );
        assert.equal(blockedGroupInOpenMode.allowed, false);
        assert.equal(blockedGroupInOpenMode.reason, "blocked");
    });

    it("evaluatePolicy exempts in-band chat replies under ask profile without weakening boundaries", () => {
        // In-band reply to triggering chat is allowed even in ask/plan profile
        const inBand = evaluatePolicy({
            toolName: "chat_send",
            input: { text: "hi", bindingId: "bnd_grp" },
            approvalProfile: "ask",
            rules: [],
            boundary: {
                readOnly: true,
                allowedTools: ["chat_send", "chat_react", "chat_channels"],
            },
            isReadOnlyTool: false,
            isInBandChatReply: true,
        });
        assert.equal(inBand.decision, "allow");

        // Cross-channel send (not in-band) still requires approval in ask profile
        const crossChannel = evaluatePolicy({
            toolName: "chat_send",
            input: { text: "hi", bindingId: "bnd_other" },
            approvalProfile: "ask",
            rules: [],
            isReadOnlyTool: false,
            isInBandChatReply: false,
        });
        assert.equal(crossChannel.decision, "ask");

        // Explicit deniedTools still blocks even if isInBandChatReply is true
        const denied = evaluatePolicy({
            toolName: "chat_send",
            input: { text: "hi" },
            approvalProfile: "ask",
            rules: [],
            boundary: { deniedTools: ["chat_send"] },
            isReadOnlyTool: false,
            isInBandChatReply: true,
        });
        assert.equal(denied.decision, "deny");
    });

    it("SessionStore priority queue dequeues owner/WebUI before trusted before member (FIFO within tier)", async () => {
        const dataDir = makeTempDir("harness-prio-q-");
        const daemon = new HarnessDaemon({
            dataDir,
            drivers: [],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            daemon.providers.createDriver({ id: "drv_p", name: "Test", kind: "native" });
            const proj = daemon.projects.create({ name: "P", path: dataDir });
            const { thread } = daemon.sessions.createSession({ projectId: proj.id });
            const s = (
                daemon.sessions as unknown as {
                    s: {
                        enqueueTurn: (
                            threadId: string,
                            prompt: string,
                            attachments?: unknown,
                            opts?: unknown,
                        ) => { id: string; prompt: string };
                        getOldestQueuedTurn: (
                            threadId: string,
                        ) => { id: string; prompt: string } | undefined;
                        run: (sql: string, ...args: unknown[]) => unknown;
                    };
                }
            ).s;

            const tMember1 = s.enqueueTurn(thread.id, "member-1", undefined, {
                origin: {
                    kind: "bot",
                    senderRole: "member",
                    bindingId: "b1",
                    capturedAt: "2027-01-01T00:00:01Z",
                },
            });
            const tTrusted = s.enqueueTurn(thread.id, "trusted-1", undefined, {
                origin: {
                    kind: "bot",
                    senderRole: "trusted",
                    bindingId: "b1",
                    capturedAt: "2027-01-01T00:00:02Z",
                },
            });
            const tOwner = s.enqueueTurn(thread.id, "owner-1", undefined, {
                origin: {
                    kind: "bot",
                    senderRole: "owner",
                    bindingId: "b1",
                    capturedAt: "2027-01-01T00:00:03Z",
                },
            });
            const tWeb = s.enqueueTurn(thread.id, "webui-1", undefined, {});

            const popOrder: string[] = [];
            for (let i = 0; i < 4; i++) {
                const next = s.getOldestQueuedTurn(thread.id) as
                    { id: string; prompt: string } | undefined;
                assert.ok(next);
                popOrder.push(next.prompt);
                s.run("UPDATE turns SET state = 'completed' WHERE id = ?", next.id);
            }
            assert.deepEqual(popOrder, [
                tOwner.prompt,
                tWeb.prompt,
                tTrusted.prompt,
                tMember1.prompt,
            ]);
        } finally {
            await daemon.stop();
        }
    });

    it("ChannelDomain aggregates daily token usage and enforces maxTokensPerDay", async () => {
        const dataDir = makeTempDir("harness-tok-quota-");
        const daemon = new HarnessDaemon({
            dataDir,
            drivers: [],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            daemon.providers.createDriver({ id: "drv_q", name: "Test", kind: "native" });
            const proj = daemon.projects.create({ name: "P", path: dataDir });
            const { session, thread } = daemon.sessions.createSession({ projectId: proj.id });
            const bot = daemon.channels.createBot({
                name: "QQ",
                platform: "onebot",
                config: {
                    mode: "reverse_ws",
                    maxTokensPerDay: 5000,
                    maxTokensPerSenderPerDay: 4000,
                },
            });
            const bnd = daemon.channels.createBinding({
                botId: bot.id,
                sessionId: session.id,
                chatType: "group",
                externalChatId: "grp_100",
                policy: { maxTokensPerDay: 4500 },
            });
            const now = new Date().toISOString();
            const origin = JSON.stringify({
                kind: "bot",
                platform: "onebot",
                botId: bot.id,
                bindingId: bnd.id,
                externalChatId: "grp_100",
                senderId: "u_1",
            });
            const usage = JSON.stringify({
                inputTokens: 3000,
                outputTokens: 1200,
                cachedTokens: 1000,
                totalTokens: 4200,
            });
            (
                daemon as unknown as {
                    store: { stmt: (sql: string) => { run: (...a: unknown[]) => void } };
                }
            ).store
                .stmt(
                    `INSERT INTO turns (id, thread_id, state, prompt, usage_json, origin_json, created_at)
                     VALUES (?, ?, 'completed', 'hi', ?, ?, ?)`,
                )
                .run("trn_tok_1", thread.id, usage, origin, now);

            const q = daemon.channels.getQuotaUsage(bot.id);
            assert.equal(q.botTokensUsed, 4200);
            assert.equal(q.botInputTokens, 3000);
            assert.equal(q.botOutputTokens, 1200);
            assert.equal(q.botCachedTokens, 1000);
            assert.equal(q.botTokenLimit, 5000);
            assert.equal(q.senderTokenLimit, 4000);
            assert.equal(q.byChat[0]?.tokensUsed, 4200);
            assert.equal(q.byChat[0]?.tokenLimit, 4500);

            // Sender u_1 exceeded 4000 sender token limit
            const reserveErr = (
                daemon.channels as unknown as {
                    reserveBotDailyQuota: (
                        b: BotRecord,
                        senderId?: string,
                        leaderId?: string,
                        merged?: readonly string[],
                        binding?: ChannelBinding,
                    ) => string | undefined;
                }
            ).reserveBotDailyQuota(bot, "u_1", undefined, undefined, bnd);
            assert.ok(
                reserveErr?.includes("token quota"),
                `expected token quota error, got: ${reserveErr}`,
            );
        } finally {
            await daemon.stop();
        }
    });

    it("OneBotAdapter enriches negative-ID quoted images and AttachmentStore resolves local paths for drivers", async () => {
        const dataDir = makeTempDir("harness-att-pipe-");
        const daemon = new HarnessDaemon({
            dataDir,
            drivers: [],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            const pngBytes = Buffer.from(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
                "base64",
            );
            const savedImg = await daemon.gateway.attachments.save({
                name: "err.png",
                mimeType: "image/png",
                data: pngBytes,
                ownerSessionId: "sess_a",
                ownerMemoryScopeId: "session:sess_a",
            });
            assert.equal(savedImg.url, `/api/attachments/${savedImg.id}`);
            const resolvedPath = daemon.gateway.attachments.resolveFilePath(savedImg.id, {
                sessionId: "sess_a",
                memoryScopeId: "session:sess_a",
            });
            assert.ok(resolvedPath && resolvedPath.endsWith(`${savedImg.id}.bin`));
            // Cross-session access must be denied
            assert.equal(
                daemon.gateway.attachments.resolveFilePath(savedImg.id, {
                    sessionId: "sess_b",
                    memoryScopeId: "session:sess_b",
                }),
                undefined,
            );

            const savedLog = await daemon.gateway.attachments.save({
                name: "build.log",
                mimeType: "text/plain",
                data: Buffer.from("ERROR: missing dependency libfoo", "utf8"),
            });
            const resolvedLog = daemon.gateway.attachments.resolveFilePath(savedLog.id);
            assert.ok(resolvedLog && resolvedLog.endsWith(`${savedLog.id}.bin`));

            // Verify OneBotAdapter resolves negative reply message_id and merges quoted image
            const received: InboundEnvelope[] = [];
            const adapter = new OneBotAdapter({
                botId: "bot_qq",
                mode: "reverse_ws",
                selfId: "3656234038",
                onInbound: async (env) => {
                    received.push(env);
                },
            });
            let onMsgHandler: ((raw: string) => void) | undefined;
            const sentEchoes: Array<{
                action: string;
                params: Record<string, unknown>;
                echo: string;
            }> = [];
            adapter.attachReverseSocket({
                get isOpen() {
                    return true;
                },
                send(data: string) {
                    const parsed = JSON.parse(data) as {
                        action: string;
                        params: Record<string, unknown>;
                        echo: string;
                    };
                    sentEchoes.push(parsed);
                    queueMicrotask(() => {
                        onMsgHandler?.(
                            JSON.stringify({
                                status: "ok",
                                retcode: 0,
                                echo: parsed.echo,
                                data: {
                                    message_id: -1138735481,
                                    sender: { nickname: "CharOfString" },
                                    message: [
                                        {
                                            type: "image",
                                            data: {
                                                url: "https://example.com/error.png",
                                                file: "error.png",
                                            },
                                        },
                                    ],
                                },
                            }),
                        );
                    });
                },
                close() {},
                onMessage(fn) {
                    onMsgHandler = fn;
                },
                onClose() {},
                onError() {},
            });
            onMsgHandler?.(
                JSON.stringify({
                    post_type: "message",
                    message_type: "group",
                    group_id: 428382413,
                    user_id: 1345892039,
                    message_id: 1960489910,
                    sender: { nickname: "Aromatic" },
                    message: [
                        { type: "reply", data: { id: "-1138735481" } },
                        { type: "at", data: { qq: "3656234038" } },
                        { type: "text", data: { text: "解读一下这个错误" } },
                    ],
                }),
            );
            await new Promise((r) => setTimeout(r, 30));
            assert.equal(sentEchoes.length, 1);
            assert.equal(sentEchoes[0]?.action, "get_msg");
            assert.equal(sentEchoes[0]?.params.message_id, -1138735481);
            assert.equal(received.length, 1);
            assert.ok(received[0]?.text.includes("[CharOfString: [图片]]"));
            assert.equal(received[0]?.attachments?.length, 1);
            assert.equal(received[0]?.attachments?.[0]?.url, "https://example.com/error.png");
        } finally {
            await daemon.stop();
        }
    });

    it("4-tier tool permissions: L1 trigger_manage read-only, L2 session memory/board auto-allow, L3 global/project asks, readOnly/plan denies", async () => {
        // L1: trigger_manage list/get are read-only; create/delete still require approval under ask
        assert.equal(
            evaluatePolicy({
                toolName: "trigger_manage",
                input: { action: "list" },
                approvalProfile: "ask",
                rules: [],
            }).decision,
            "allow",
        );
        assert.equal(
            evaluatePolicy({
                toolName: "trigger_manage",
                input: { action: "get", id: "trg_1" },
                approvalProfile: "plan",
                rules: [],
            }).decision,
            "allow",
        );
        assert.equal(
            evaluatePolicy({
                toolName: "trigger_manage",
                input: { action: "create", intervalMs: 60000 },
                approvalProfile: "ask",
                rules: [],
            }).decision,
            "ask",
        );

        // Owner in toolProfile="none" can read & write isolated session memory without workspace tools
        const ownerNone = resolveEffectiveTurnPolicy({
            role: "owner",
            chatType: "group",
            botConfig: {},
            bindingPolicy: { toolProfile: "none" },
        });
        assert.equal(ownerNone.toolProfile, "none");
        assert.equal(ownerNone.boundary?.readOnly, undefined);
        assert.ok(ownerNone.boundary?.allowedTools?.includes("memory"));

        // Verify McpGateway end-to-end policy evaluation for L2 vs L3 memory/board
        const dataDir = makeTempDir("harness-perm-tiers-");
        const daemon = new HarnessDaemon({
            dataDir,
            drivers: [],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            daemon.providers.createDriver({ id: "drv_p", name: "Test", kind: "native" });
            const proj = daemon.projects.create({ name: "P", path: dataDir });
            const { session, thread } = daemon.sessions.createSession({ projectId: proj.id });

            const askedTools: string[] = [];
            daemon.mcpGateway.setInteractionHandlers({
                requestInteraction: async (_tid, req) => {
                    askedTools.push(req.toolName ?? "unknown");
                    return { decision: "deny" };
                },
            });

            // Isolated bot session scope (memoryScopeId: session:<id>) under "ask"
            const isoScope = daemon.mcpGateway.allocateScope({
                threadId: thread.id,
                sessionId: session.id,
                projectId: proj.id,
                memoryScopeId: `session:${session.id}`,
                driverKind: "native",
                executionMode: "local-only",
                approvalProfile: "ask",
                supportsSearchTool: false,
                hasRemoteInstances: false,
                isRemotePrimaryWorkspace: false,
                ...(ownerNone.boundary ? { boundary: ownerNone.boundary } : {}),
            });

            // L2: memory(upsert) without scope in isolated session auto-allows & stores scope="session"
            const upRes = await daemon.mcpGateway.executeToolCall(
                isoScope.scopeId,
                "memory",
                { action: "upsert", key: "pet_name", title: "Pet", content: "Nanocat" },
                new AbortController().signal,
            );
            assert.equal(upRes.isError, undefined, `unexpected error: ${upRes.output}`);
            assert.equal(askedTools.length, 0);
            const savedMem = (
                upRes.structured as {
                    entry?: { id: string; scope: string; memoryScopeId?: string };
                }
            )?.entry;
            assert.equal(savedMem?.scope, "session");
            assert.equal(savedMem?.memoryScopeId, `session:${session.id}`);

            // L2: memory(delete) inside isolated session auto-allows without prompting
            const delRes = await daemon.mcpGateway.executeToolCall(
                isoScope.scopeId,
                "memory",
                { action: "delete", id: savedMem!.id },
                new AbortController().signal,
            );
            assert.equal(delRes.isError, undefined);
            assert.equal(askedTools.length, 0);

            // L3: explicit scope="global" STILL requires approval even in isolated session
            const globalRes = await daemon.mcpGateway.executeToolCall(
                isoScope.scopeId,
                "memory",
                { action: "upsert", scope: "global", key: "g1", title: "G", content: "Global" },
                new AbortController().signal,
            );
            assert.equal(globalRes.isError, true);
            assert.deepEqual(askedTools, ["memory"]);

            // Plan profile denies L2 memory(upsert) without prompting
            const planScope = daemon.mcpGateway.allocateScope({
                threadId: thread.id,
                sessionId: session.id,
                projectId: proj.id,
                memoryScopeId: `session:${session.id}`,
                driverKind: "native",
                executionMode: "local-only",
                approvalProfile: "plan",
                supportsSearchTool: false,
                hasRemoteInstances: false,
                isRemotePrimaryWorkspace: false,
            });
            const planRes = await daemon.mcpGateway.executeToolCall(
                planScope.scopeId,
                "memory",
                { action: "upsert", key: "p1", title: "P", content: "Nope" },
                new AbortController().signal,
            );
            assert.equal(planRes.isError, true);
            assert.match(planRes.output, /plan profile/iu);

            // Regular unisolated scope: board(post) auto-allows under ask, while global/project memory asks
            const regularScope = daemon.mcpGateway.allocateScope({
                threadId: thread.id,
                sessionId: session.id,
                projectId: proj.id,
                driverKind: "native",
                executionMode: "local-only",
                approvalProfile: "ask",
                supportsSearchTool: false,
                hasRemoteInstances: false,
                isRemotePrimaryWorkspace: false,
            });
            const boardRes = await daemon.mcpGateway.executeToolCall(
                regularScope.scopeId,
                "board",
                { action: "post", topic: "status", body: "all green" },
                new AbortController().signal,
            );
            assert.equal(boardRes.isError, undefined, `unexpected error: ${boardRes.output}`);
            assert.equal(askedTools.length, 1);

            const projMemRes = await daemon.mcpGateway.executeToolCall(
                regularScope.scopeId,
                "memory",
                { action: "upsert", key: "pm1", title: "Proj", content: "Shared" },
                new AbortController().signal,
            );
            assert.equal(projMemRes.isError, true);
            assert.equal(askedTools.length, 2);
        } finally {
            await daemon.stop();
        }
    });

    it("RPC threads.send preserves AttachmentRef payloads end-to-end", async () => {
        const dataDir = makeTempDir("harness-rpc-att-");
        const daemon = new HarnessDaemon({
            dataDir,
            drivers: [],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
        });
        try {
            daemon.providers.createDriver({ id: "drv_att", name: "Test", kind: "native" });
            const proj = daemon.projects.create({ name: "P", path: dataDir });
            const { thread } = daemon.sessions.createSession({ projectId: proj.id });
            const saved = await daemon.gateway.attachments.save({
                name: "vision_test.png",
                mimeType: "image/png",
                data: Buffer.from("fake-png-bytes"),
            });
            const result = (await daemon.gateway.routes.dispatch(
                "threads.send",
                {
                    threadId: thread.id,
                    prompt: "Read this image",
                    attachments: [saved],
                },
                { signal: new AbortController().signal, requestId: "req_att_1" },
            )) as {
                id: string;
                attachments?: Array<{
                    id: string;
                    name: string;
                    mimeType: string;
                    size: number;
                    url?: string;
                }>;
            };
            assert.equal(result.attachments?.length, 1);
            assert.equal(result.attachments?.[0]?.id, saved.id);
            assert.equal(result.attachments?.[0]?.name, "vision_test.png");
            assert.equal(result.attachments?.[0]?.mimeType, "image/png");
            assert.equal(result.attachments?.[0]?.url, saved.url);
        } finally {
            await daemon.stop();
        }
    });
});
