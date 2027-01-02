import { randomBytes } from "node:crypto";

import type {
    BotPrincipalCapabilities,
    BotPrincipalRole,
    ChannelChatType,
    Interaction,
    QuestionPrompt,
} from "@portable-devshell/harness-contracts";

const CALLBACK_PREFIX = "ix:";
const DEFAULT_TTL_MS = 30 * 60 * 1000;

export interface InteractionButton {
    readonly text: string;
    readonly callbackData: string;
}

export interface RenderedInteractionCard {
    readonly text: string;
    readonly buttons: readonly (readonly InteractionButton[])[];
}

export interface InteractionResolutionPayload {
    readonly decision?: "allow" | "deny" | "allow_session";
    readonly answers?: Readonly<Record<string, string | readonly string[]>>;
    readonly text?: string;
}

interface TrackedInteractionCard {
    readonly shortId: string;
    readonly interaction: Interaction;
    readonly botId: string;
    readonly externalChatId: string;
    readonly topicId: string;
    readonly supportsButtons: boolean;
    messageId?: string;
    questionIndex: number;
    selectedIndices: Set<number>;
    answers: Record<string, string | string[]>;
    resolved: boolean;
    inFlight: boolean;
    readonly expiresAt: number;
}

export interface InteractionBridgeOptions {
    readonly ttlMs?: number;
    readonly now?: () => number;
    readonly onResolve: (
        interactionId: string,
        resolution: InteractionResolutionPayload,
    ) => Promise<void>;
    readonly onUpdateCard?: (card: {
        readonly botId: string;
        readonly externalChatId: string;
        readonly topicId: string;
        readonly messageId: string;
        readonly text: string;
        readonly buttons: readonly (readonly InteractionButton[])[];
    }) => Promise<void>;
}

export function isInteractionCallbackData(data?: string): boolean {
    return typeof data === "string" && data.startsWith(CALLBACK_PREFIX);
}

const ALLOW_DECISION_TEXTS = new Set([
    "allow",
    "yes",
    "y",
    "ok",
    "approve",
    "同意",
    "允许",
    "通过",
    "好",
]);
const ALLOW_SESSION_DECISION_TEXTS = new Set([
    "allow session",
    "allow_session",
    "always",
    "session",
    "本会话允许",
    "总是允许",
]);
const DENY_DECISION_TEXTS = new Set([
    "deny",
    "no",
    "n",
    "reject",
    "cancel",
    "拒绝",
    "不允许",
    "取消",
]);

function parseApprovalDecisionText(raw: string): "allow" | "allow_session" | "deny" | null {
    const norm = raw.trim().toLowerCase().replace(/\s+/gu, " ");
    if (ALLOW_DECISION_TEXTS.has(norm)) return "allow";
    if (ALLOW_SESSION_DECISION_TEXTS.has(norm)) return "allow_session";
    if (DENY_DECISION_TEXTS.has(norm)) return "deny";
    return null;
}

function parseOptionSelectionText(
    raw: string,
    options: NonNullable<QuestionPrompt["options"]>,
    multiSelect: boolean,
): string | string[] | null {
    const trimmed = raw.trim();
    if (!trimmed || options.length === 0) return null;
    if (!multiSelect) {
        if (!/^\d+$/u.test(trimmed)) return null;
        const idx = Number(trimmed) - 1;
        if (idx < 0 || idx >= options.length) return null;
        return options[idx]!.value ?? options[idx]!.label;
    }
    const parts = trimmed.split(/[\s,，、]+/u).filter(Boolean);
    if (parts.length === 0) return null;
    const seen = new Set<number>();
    const picked: string[] = [];
    for (const part of parts) {
        if (!/^\d+$/u.test(part)) return null;
        const idx = Number(part) - 1;
        if (idx < 0 || idx >= options.length) return null;
        if (!seen.has(idx)) {
            seen.add(idx);
            picked.push(options[idx]!.value ?? options[idx]!.label);
        }
    }
    return picked.length > 0 ? picked : null;
}

function summarizeToolInput(toolInput: unknown): string {
    if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return "";
    const obj = toolInput as Record<string, unknown>;
    const priorityKeys = [
        "command",
        "cmd",
        "commandLine",
        "path",
        "filePath",
        "targetPath",
        "url",
        "action",
        "query",
    ];
    const parts: string[] = [];
    for (const key of priorityKeys) {
        const val = obj[key];
        if (typeof val === "string" && val.trim()) {
            const clean = val.trim().replace(/\s+/gu, " ");
            parts.push(`${key}: ${clean.length > 160 ? `${clean.slice(0, 159)}…` : clean}`);
        }
    }
    if (parts.length === 0) {
        try {
            const raw = JSON.stringify(toolInput);
            if (raw && raw !== "{}") {
                parts.push(raw.length > 220 ? `${raw.slice(0, 219)}…` : raw);
            }
        } catch {
            // ignore
        }
    }
    const joined = parts.join(" · ");
    return joined.length > 260 ? `${joined.slice(0, 259)}…` : joined;
}

function parseExplicitApprovalCommand(
    raw: string,
): { readonly decision: "allow" | "allow_session" | "deny"; readonly shortId?: string } | null {
    const norm = raw.trim().toLowerCase().replace(/\s+/gu, " ");
    const m = /^\/?(allow[_\s]+session|allow|approve|deny|reject)\s+([a-f0-9]{6,12})$/u.exec(norm);
    if (m) {
        const verb = m[1]!;
        const decision =
            verb.startsWith("allow") && verb.endsWith("session")
                ? "allow_session"
                : verb === "deny" || verb === "reject"
                  ? "deny"
                  : "allow";
        return { decision, shortId: m[2]! };
    }
    const plain = parseApprovalDecisionText(raw);
    return plain ? { decision: plain } : null;
}

export function isExplicitApprovalShortIdCommand(raw: string): boolean {
    return Boolean(parseExplicitApprovalCommand(raw)?.shortId);
}

function renderApprovalCard(
    interaction: Interaction,
    shortId: string,
    supportsButtons: boolean,
): RenderedInteractionCard {
    const title = interaction.title || `Approval required: ${interaction.toolName ?? "tool"}`;
    const inputSummary = summarizeToolInput(interaction.toolInput);
    const lines = [
        `🔐 **${title}**`,
        ...(inputSummary ? [`\`${inputSummary}\``] : []),
        ...(interaction.description ? [interaction.description] : []),
    ];
    if (!supportsButtons) {
        lines.push(
            `_(Reply to this message with "allow" / "allow session" / "deny", or send \`allow ${shortId}\` / \`deny ${shortId}\`.)_`,
        );
    }
    const text = lines.join("\n");
    const buttons: InteractionButton[][] = [
        [
            { text: "✅ Allow", callbackData: `${CALLBACK_PREFIX}${shortId}:a` },
            { text: "✅ Allow Session", callbackData: `${CALLBACK_PREFIX}${shortId}:s` },
            { text: "❌ Deny", callbackData: `${CALLBACK_PREFIX}${shortId}:d` },
        ],
    ];
    return { text, buttons };
}

function renderQuestionCard(
    interaction: Interaction,
    shortId: string,
    qIndex: number,
    selected: ReadonlySet<number>,
    supportsButtons: boolean,
): RenderedInteractionCard {
    const questions = interaction.questions ?? [];
    const q: QuestionPrompt | undefined = questions[qIndex];
    if (!q) {
        return { text: interaction.title || "Question pending (reply with text).", buttons: [] };
    }
    const step = questions.length > 1 ? ` (${qIndex + 1}/${questions.length})` : "";
    const header = q.header ? `**${q.header}**${step}\n` : "";
    const options = q.options ?? [];
    const optLines = options.map(
        (o, idx) => `${idx + 1}. ${o.label}${o.description ? ` — ${o.description}` : ""}`,
    );
    const hint =
        !supportsButtons && options.length > 0
            ? `\n_(Reply with option number${q.multiSelect ? "s, e.g. 1, 2" : ""}${q.allowFreeText ? " or free text" : ""}.)_`
            : options.length === 0 || q.allowFreeText
              ? "\n_(You can also reply with free text.)_"
              : "";
    const text = `❓ ${header}${q.question}${optLines.length ? `\n${optLines.join("\n")}` : ""}${hint}`;

    const rows: InteractionButton[][] = [];
    for (let i = 0; i < options.length; i++) {
        const opt = options[i]!;
        const prefix = q.multiSelect ? (selected.has(i) ? "☑️ " : "⬜ ") : "";
        const action = q.multiSelect ? `t${i}` : String(i);
        rows.push([
            {
                text: Array.from(`${prefix}${opt.label}`).slice(0, 60).join(""),
                callbackData: `${CALLBACK_PREFIX}${shortId}:${action}`,
            },
        ]);
    }
    if (q.multiSelect && options.length > 0) {
        rows.push([{ text: "✔️ Submit", callbackData: `${CALLBACK_PREFIX}${shortId}:done` }]);
    }
    return { text, buttons: rows };
}

/**
 * Bridges Harness `approval` and `question` interactions to chat platforms with
 * compact callback IDs (<= 64 bytes), multi-select state, free-text fallback,
 * and cross-endpoint terminal synchronization.
 */
export class InteractionBridge {
    private readonly ttlMs: number;
    private readonly nowFn: () => number;
    private readonly onResolve: InteractionBridgeOptions["onResolve"];
    private readonly onUpdateCard?: InteractionBridgeOptions["onUpdateCard"];
    private readonly byInteractionId = new Map<string, TrackedInteractionCard>();
    private readonly byShortId = new Map<string, TrackedInteractionCard>();

    constructor(options: InteractionBridgeOptions) {
        this.ttlMs = Math.max(60_000, options.ttlMs ?? DEFAULT_TTL_MS);
        this.nowFn = options.now ?? (() => Date.now());
        this.onResolve = options.onResolve;
        this.onUpdateCard = options.onUpdateCard;
    }

    register(input: {
        readonly interaction: Interaction;
        readonly botId: string;
        readonly externalChatId: string;
        readonly topicId?: string;
        readonly supportsButtons?: boolean;
    }): RenderedInteractionCard & { readonly shortId: string } {
        this.sweepExpired();
        const existing = this.byInteractionId.get(input.interaction.id);
        if (existing) {
            return { ...this.renderCard(existing), shortId: existing.shortId };
        }
        let shortId = randomBytes(5).toString("hex");
        while (this.byShortId.has(shortId)) shortId = randomBytes(5).toString("hex");
        const card: TrackedInteractionCard = {
            shortId,
            interaction: input.interaction,
            botId: input.botId,
            externalChatId: input.externalChatId,
            topicId: input.topicId ?? "",
            supportsButtons: input.supportsButtons ?? true,
            questionIndex: 0,
            selectedIndices: new Set<number>(),
            answers: {},
            resolved: false,
            inFlight: false,
            expiresAt: this.nowFn() + this.ttlMs,
        };
        this.byInteractionId.set(input.interaction.id, card);
        this.byShortId.set(shortId, card);
        return { ...this.renderCard(card), shortId };
    }

    attachMessageId(interactionId: string, messageId: string): void {
        const card = this.byInteractionId.get(interactionId);
        if (card) card.messageId = messageId;
    }

    async handleCallback(input: {
        readonly callbackData: string;
        readonly botId: string;
        readonly externalChatId: string;
        readonly topicId?: string;
        readonly role: BotPrincipalRole;
        readonly capabilities?: BotPrincipalCapabilities;
    }): Promise<{ readonly handled: boolean; readonly toast: string }> {
        this.sweepExpired();
        if (!input.callbackData.startsWith(CALLBACK_PREFIX)) {
            return { handled: false, toast: "" };
        }
        const rest = input.callbackData.slice(CALLBACK_PREFIX.length);
        const sepIdx = rest.indexOf(":");
        if (sepIdx <= 0) return { handled: true, toast: "Invalid action." };
        const shortId = rest.slice(0, sepIdx);
        const action = rest.slice(sepIdx + 1);
        const card = this.byShortId.get(shortId);
        if (
            !card ||
            card.botId !== input.botId ||
            card.externalChatId !== input.externalChatId ||
            card.topicId !== (input.topicId ?? "")
        ) {
            return { handled: true, toast: "This prompt has expired." };
        }
        if (card.resolved) {
            return { handled: true, toast: "Already resolved." };
        }
        if (card.inFlight) {
            return { handled: true, toast: "Processing..." };
        }

        if (card.interaction.kind === "approval") {
            const canApprove = input.role === "owner" || input.capabilities?.approvals === true;
            if (!canApprove) {
                return { handled: true, toast: "Permission denied: approval not allowed." };
            }
            const decision =
                action === "a"
                    ? "allow"
                    : action === "s"
                      ? "allow_session"
                      : action === "d"
                        ? "deny"
                        : null;
            if (!decision) return { handled: true, toast: "Unknown approval action." };
            const res = await this.resolveCard(card, { decision }, `Resolved: ${decision}`);
            return { handled: true, toast: res.ok ? `Submitted: ${decision}` : res.error };
        }

        const canAnswer =
            input.role === "owner" ||
            input.role === "trusted" ||
            input.capabilities?.approvals === true;
        if (!canAnswer) {
            return { handled: true, toast: "Permission denied: cannot answer this prompt." };
        }

        const questions = card.interaction.questions ?? [];
        const q = questions[card.questionIndex];
        if (!q) return { handled: true, toast: "No active question." };
        const options = q.options ?? [];

        if (q.multiSelect) {
            if (action.startsWith("t")) {
                const idx = Number(action.slice(1));
                if (!Number.isInteger(idx) || idx < 0 || idx >= options.length) {
                    return { handled: true, toast: "Invalid option." };
                }
                if (card.selectedIndices.has(idx)) card.selectedIndices.delete(idx);
                else card.selectedIndices.add(idx);
                await this.refreshCard(card);
                return { handled: true, toast: "Updated selection." };
            }
            if (action === "done") {
                const picked = [...card.selectedIndices]
                    .sort((a, b) => a - b)
                    .map((i) => options[i]!.value ?? options[i]!.label);
                if (!picked.length) return { handled: true, toast: "Select at least one option." };
                return this.recordQuestionAnswer(card, q.id, picked);
            }
            return { handled: true, toast: "Invalid action." };
        }

        const idx = Number(action);
        if (!Number.isInteger(idx) || idx < 0 || idx >= options.length) {
            return { handled: true, toast: "Invalid option." };
        }
        const chosen = options[idx]!.value ?? options[idx]!.label;
        return this.recordQuestionAnswer(card, q.id, chosen);
    }

    async tryResolveFreeText(input: {
        readonly botId: string;
        readonly externalChatId: string;
        readonly topicId?: string;
        readonly chatType?: ChannelChatType;
        readonly replyToMessageId?: string;
        readonly role: BotPrincipalRole;
        readonly capabilities?: BotPrincipalCapabilities;
        readonly text: string;
    }): Promise<boolean> {
        this.sweepExpired();
        const canApprove = input.role === "owner" || input.capabilities?.approvals === true;
        const parsedApproval = canApprove ? parseExplicitApprovalCommand(input.text) : null;
        if (parsedApproval) {
            const target = this.findActiveCards("approval", input, parsedApproval.shortId)[0];
            if (target) {
                const res = await this.resolveCard(
                    target,
                    { decision: parsedApproval.decision },
                    `Resolved: ${parsedApproval.decision}`,
                );
                return res.ok;
            }
        }

        const canAnswer =
            input.role === "owner" ||
            input.role === "trusted" ||
            input.capabilities?.approvals === true;
        if (!canAnswer) return false;
        const ordered = this.findActiveCards("question", input);
        for (const card of ordered) {
            const q = card.interaction.questions?.[card.questionIndex];
            if (q?.options?.length) {
                const parsedOption = parseOptionSelectionText(
                    input.text,
                    q.options,
                    Boolean(q.multiSelect),
                );
                if (parsedOption !== null) {
                    const res = await this.recordQuestionAnswer(card, q.id, parsedOption);
                    return res.handled;
                }
            }
            const acceptsText = !q || !q.options?.length || q.allowFreeText === true;
            if (!acceptsText) continue;
            if (q) {
                const res = await this.recordQuestionAnswer(card, q.id, input.text.trim());
                return res.handled;
            }
            const res = await this.resolveCard(card, { text: input.text.trim() }, "Answered");
            return res.ok;
        }
        return false;
    }

    async markTerminal(
        interactionId: string,
        status: "resolved" | "cancelled",
        summary?: string,
    ): Promise<void> {
        const card = this.byInteractionId.get(interactionId);
        if (!card) return;
        const already = card.resolved;
        card.resolved = true;
        this.byInteractionId.delete(interactionId);
        this.byShortId.delete(card.shortId);
        if (!already) {
            const label =
                status === "cancelled" ? "Cancelled" : `Resolved${summary ? `: ${summary}` : ""}`;
            await this.updateTerminalCard(card, label);
        }
    }

    private findActiveCards(
        kind: Interaction["kind"],
        input: {
            readonly botId: string;
            readonly externalChatId: string;
            readonly topicId?: string;
            readonly chatType?: ChannelChatType;
            readonly replyToMessageId?: string;
        },
        shortId?: string,
    ): TrackedInteractionCard[] {
        const topic = input.topicId ?? "";
        const isDm = input.chatType === "dm";
        const matched = [...this.byInteractionId.values()].reverse().filter((card) => {
            if (card.resolved || card.inFlight || card.interaction.kind !== kind) return false;
            if (
                card.botId !== input.botId ||
                card.externalChatId !== input.externalChatId ||
                card.topicId !== topic
            ) {
                return false;
            }
            if (shortId) return card.shortId === shortId;
            if (isDm) return true;
            // In group chats (even on non-button platforms like QQ/Matrix), require replying
            // to the card or passing explicit `allow <shortId>` so casual "ok"/"好" never approves.
            return Boolean(input.replyToMessageId && card.messageId === input.replyToMessageId);
        });
        return input.replyToMessageId
            ? [
                  ...matched.filter((c) => c.messageId === input.replyToMessageId),
                  ...matched.filter((c) => c.messageId !== input.replyToMessageId),
              ]
            : matched;
    }

    private async resolveCard(
        card: TrackedInteractionCard,
        payload: InteractionResolutionPayload,
        label: string,
        onError?: () => void,
    ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
        card.inFlight = true;
        card.resolved = true;
        try {
            await this.onResolve(card.interaction.id, payload);
            if (this.byInteractionId.has(card.interaction.id)) {
                await this.updateTerminalCard(card, label);
            }
            return { ok: true };
        } catch (err) {
            if (this.byInteractionId.has(card.interaction.id)) {
                card.resolved = false;
                onError?.();
            }
            return {
                ok: false,
                error: err instanceof Error ? err.message.slice(0, 120) : "Failed to submit",
            };
        } finally {
            card.inFlight = false;
        }
    }

    private async recordQuestionAnswer(
        card: TrackedInteractionCard,
        questionId: string,
        answer: string | string[],
    ): Promise<{ readonly handled: boolean; readonly toast: string }> {
        const hadPrev = Object.prototype.hasOwnProperty.call(card.answers, questionId);
        const prevAnswer = card.answers[questionId];
        const prevSelected = new Set(card.selectedIndices);
        card.answers[questionId] = answer;
        const questions = card.interaction.questions ?? [];
        if (card.questionIndex + 1 < questions.length) {
            card.inFlight = true;
            try {
                card.selectedIndices.clear();
                card.questionIndex += 1;
                await this.refreshCard(card);
                return { handled: true, toast: "Next question..." };
            } finally {
                card.inFlight = false;
            }
        }
        card.selectedIndices.clear();
        const res = await this.resolveCard(
            card,
            { answers: { ...card.answers } },
            "Answered",
            () => {
                if (hadPrev && prevAnswer !== undefined) card.answers[questionId] = prevAnswer;
                else delete card.answers[questionId];
                card.selectedIndices = prevSelected;
            },
        );
        return { handled: true, toast: res.ok ? "Answer submitted." : res.error };
    }

    private renderCard(card: TrackedInteractionCard): RenderedInteractionCard {
        if (card.interaction.kind === "approval") {
            return renderApprovalCard(card.interaction, card.shortId, card.supportsButtons);
        }
        return renderQuestionCard(
            card.interaction,
            card.shortId,
            card.questionIndex,
            card.selectedIndices,
            card.supportsButtons,
        );
    }

    private async pushCardUpdate(
        card: TrackedInteractionCard,
        terminalFooter?: string,
    ): Promise<void> {
        if (!card.messageId || !this.onUpdateCard) return;
        const rendered = this.renderCard(card);
        const op = this.onUpdateCard({
            botId: card.botId,
            externalChatId: card.externalChatId,
            topicId: card.topicId,
            messageId: card.messageId,
            text:
                terminalFooter !== undefined
                    ? `${rendered.text}\n\n[${terminalFooter}]`
                    : rendered.text,
            buttons: terminalFooter !== undefined ? [] : rendered.buttons,
        });
        await (terminalFooter !== undefined ? op.catch(() => undefined) : op);
    }

    private refreshCard(card: TrackedInteractionCard): Promise<void> {
        return this.pushCardUpdate(card);
    }

    private updateTerminalCard(card: TrackedInteractionCard, footer: string): Promise<void> {
        return this.pushCardUpdate(card, footer);
    }

    private sweepExpired(): void {
        const now = this.nowFn();
        for (const [id, card] of this.byInteractionId) {
            if (now >= card.expiresAt) {
                this.byInteractionId.delete(id);
                this.byShortId.delete(card.shortId);
            }
        }
    }
}
