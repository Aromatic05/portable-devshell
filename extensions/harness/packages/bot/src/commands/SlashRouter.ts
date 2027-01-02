import type {
    BotPrincipalCapabilities,
    BotPrincipalRole,
    ChannelChatType,
} from "@portable-devshell/harness-contracts";

import type { BotQueueMode } from "../ingress/QueuePolicy.js";

export type BotSlashCommandName =
    | "start"
    | "status"
    | "stop"
    | "new"
    | "compact"
    | "model"
    | "queue"
    | "subagents"
    | "sessions"
    | "resume"
    | "allow"
    | "mute"
    | "ban"
    | "unban"
    | "memory"
    | "triggers"
    | "quota"
    | "policy"
    | "whoami"
    | "help";

export interface BotSlashCommandDescriptor {
    readonly command: BotSlashCommandName;
    readonly description: string;
}

/** Canonical Telegram-compatible bot command menu descriptors (<= 32 char command). */
export const BOT_SLASH_COMMANDS: readonly BotSlashCommandDescriptor[] = Object.freeze([
    { command: "start", description: "Show welcome message and current bot status" },
    { command: "status", description: "Show active session, thread, model, and queue status" },
    { command: "stop", description: "Abort the currently running turn" },
    { command: "new", description: "Start a fresh conversation era" },
    { command: "compact", description: "Compact current conversation context" },
    { command: "model", description: "Show or switch the active model" },
    {
        command: "queue",
        description: "Show or switch queue mode (steer/followup/collect/interrupt)",
    },
    { command: "subagents", description: "List active subagent threads" },
    { command: "sessions", description: "List recent sessions" },
    { command: "resume", description: "Switch this chat binding to another session" },
    { command: "allow", description: "Whitelist and enable this group/chat (owner)" },
    { command: "mute", description: "Mute/block this group/chat (owner)" },
    { command: "ban", description: "Block a user ID on this bot (owner)" },
    { command: "unban", description: "Unblock a user ID on this bot (owner)" },
    { command: "memory", description: "List active & passive memories for this chat" },
    { command: "triggers", description: "List scheduled triggers for this session" },
    { command: "quota", description: "Show today's turn quota usage" },
    { command: "policy", description: "Show effective isolation & tool policy for this chat" },
    { command: "whoami", description: "Show your platform ID, role, and capabilities" },
    { command: "help", description: "List available bot commands" },
]);

const KNOWN_COMMANDS = new Set<string>(BOT_SLASH_COMMANDS.map((c) => c.command));
const SLASH_RE = /^\/([a-z0-9_]{1,32})(?:@([a-zA-Z0-9_]{1,64}))?(?:\s+([\s\S]*))?$/u;

export interface ParsedSlashCommand {
    readonly command: BotSlashCommandName;
    readonly args: string;
    readonly targetBot?: string;
}

export function parseSlashCommand(text: string, botUsername?: string): ParsedSlashCommand | null {
    const trimmed = text.trim();
    if (!trimmed.startsWith("/")) return null;
    const match = SLASH_RE.exec(trimmed);
    if (!match) return null;
    const cmd = match[1]!.toLowerCase();
    if (!KNOWN_COMMANDS.has(cmd)) return null;
    const targetBot = match[2];
    if (targetBot) {
        if (!botUsername) return null;
        const cleanSelf = botUsername.replace(/^@/u, "").toLowerCase();
        if (targetBot.toLowerCase() !== cleanSelf) return null;
    }
    return {
        command: cmd as BotSlashCommandName,
        args: (match[3] ?? "").trim(),
        ...(targetBot ? { targetBot } : {}),
    };
}

export interface SlashCommandContext {
    readonly botId: string;
    readonly bindingId: string;
    readonly sessionId: string;
    readonly externalChatId: string;
    readonly chatType: ChannelChatType;
    readonly topicId?: string;
    readonly senderId?: string;
    readonly senderName?: string;
    readonly role: BotPrincipalRole;
    readonly capabilities?: BotPrincipalCapabilities;
    readonly args: string;
}

export interface SlashCommandHandlers {
    readonly status?: (ctx: SlashCommandContext) => Promise<string> | string;
    readonly stop?: (ctx: SlashCommandContext, canStopOthers: boolean) => Promise<string> | string;
    readonly newEra?: (ctx: SlashCommandContext) => Promise<string> | string;
    readonly compact?: (ctx: SlashCommandContext) => Promise<string> | string;
    readonly model?: (
        ctx: SlashCommandContext,
        requestedModel?: string,
    ) => Promise<string> | string;
    readonly queue?: (
        ctx: SlashCommandContext,
        requestedMode?: BotQueueMode,
    ) => Promise<string> | string;
    readonly subagents?: (ctx: SlashCommandContext) => Promise<string> | string;
    readonly sessions?: (ctx: SlashCommandContext) => Promise<string> | string;
    readonly resume?: (
        ctx: SlashCommandContext,
        targetSessionId: string,
    ) => Promise<string> | string;
    readonly allowChat?: (ctx: SlashCommandContext) => Promise<string> | string;
    readonly muteChat?: (ctx: SlashCommandContext) => Promise<string> | string;
    readonly banUser?: (ctx: SlashCommandContext, userId: string) => Promise<string> | string;
    readonly unbanUser?: (ctx: SlashCommandContext, userId: string) => Promise<string> | string;
    readonly memory?: (ctx: SlashCommandContext) => Promise<string> | string;
    readonly triggers?: (ctx: SlashCommandContext) => Promise<string> | string;
    readonly quota?: (ctx: SlashCommandContext) => Promise<string> | string;
    readonly policy?: (ctx: SlashCommandContext) => Promise<string> | string;
}

const VALID_QUEUE_MODES = new Set<BotQueueMode>(["steer", "followup", "collect", "interrupt"]);

function formatWhoami(ctx: SlashCommandContext): string {
    const enabled = ctx.capabilities
        ? Object.entries(ctx.capabilities)
              .filter(([, v]) => v === true)
              .map(([k]) => k)
        : [];
    const capsLabel =
        enabled.length > 0
            ? enabled.join(", ")
            : ctx.role === "owner"
              ? "all (owner)"
              : "(role defaults)";
    return [
        `User: ${ctx.senderName ? `${ctx.senderName} (${ctx.senderId ?? "unknown"})` : (ctx.senderId ?? "unknown")}`,
        `Role: ${ctx.role}`,
        `Capabilities: ${capsLabel}`,
        `Session: ${ctx.sessionId}`,
        `Binding: ${ctx.bindingId}`,
    ].join("\n");
}

function formatHelp(): string {
    return BOT_SLASH_COMMANDS.map((c) => `/${c.command} — ${c.description}`).join("\n");
}

export async function routeSlashCommand(
    parsed: ParsedSlashCommand,
    ctx: SlashCommandContext,
    handlers: SlashCommandHandlers,
): Promise<string> {
    const isAdminOrTrusted = ctx.role === "owner" || ctx.role === "trusted";

    switch (parsed.command) {
        case "start": {
            const status = await handlers.status?.(ctx);
            return [
                `Connected (${ctx.role}).`,
                ...(status ? [status] : [`Session: ${ctx.sessionId}`]),
                "Send any message to chat, or /help for commands.",
            ].join("\n");
        }
        case "help":
            return formatHelp();
        case "whoami":
            return formatWhoami(ctx);
        case "status":
            return (await handlers.status?.(ctx)) ?? `Session: ${ctx.sessionId}`;
        case "subagents":
            if (!isAdminOrTrusted) {
                return "Permission denied: /subagents requires trusted or owner role.";
            }
            return (await handlers.subagents?.(ctx)) ?? "Subagent listing is not configured.";
        case "stop": {
            const canStopOthers = ctx.role === "owner" || ctx.capabilities?.stopOthers === true;
            return (await handlers.stop?.(ctx, canStopOthers)) ?? "Stop is not configured.";
        }
        case "new":
            if (!isAdminOrTrusted) return "Permission denied: /new requires trusted or owner role.";
            return (await handlers.newEra?.(ctx)) ?? "Starting a new era is not configured.";
        case "compact":
            if (!isAdminOrTrusted) {
                return "Permission denied: /compact requires trusted or owner role.";
            }
            return (await handlers.compact?.(ctx)) ?? "Context compaction is not configured.";
        case "model": {
            const requested = parsed.args || undefined;
            if (!requested && !isAdminOrTrusted) {
                return "Permission denied: /model requires trusted or owner role.";
            }
            if (requested && ctx.role !== "owner" && ctx.capabilities?.switchModel !== true) {
                return "Permission denied: switching models requires owner role or switchModel capability.";
            }
            return (await handlers.model?.(ctx, requested)) ?? "Model control is not configured.";
        }
        case "queue": {
            const rawMode = parsed.args.toLowerCase();
            if (rawMode) {
                if (ctx.role !== "owner") {
                    return "Permission denied: changing bot queue mode requires owner role.";
                }
                if (!VALID_QUEUE_MODES.has(rawMode as BotQueueMode)) {
                    return "Invalid queue mode. Choose one of: steer, followup, collect, interrupt.";
                }
                return (
                    (await handlers.queue?.(ctx, rawMode as BotQueueMode)) ??
                    "Queue control is not configured."
                );
            }
            if (!isAdminOrTrusted) {
                return "Permission denied: /queue requires trusted or owner role.";
            }
            return (await handlers.queue?.(ctx)) ?? "Queue control is not configured.";
        }
        case "sessions":
            if (!isAdminOrTrusted) {
                return "Permission denied: /sessions requires trusted or owner role.";
            }
            return (await handlers.sessions?.(ctx)) ?? "Session listing is not configured.";
        case "resume": {
            if (!isAdminOrTrusted) {
                return "Permission denied: /resume requires trusted or owner role.";
            }
            if (!parsed.args) return "Usage: /resume <sessionId>";
            return (
                (await handlers.resume?.(ctx, parsed.args)) ?? "Session resume is not configured."
            );
        }
        case "allow":
            if (ctx.role !== "owner") return "Permission denied: /allow requires owner role.";
            return (await handlers.allowChat?.(ctx)) ?? "Group allow is not configured.";
        case "mute":
            if (ctx.role !== "owner") return "Permission denied: /mute requires owner role.";
            return (await handlers.muteChat?.(ctx)) ?? "Group mute is not configured.";
        case "ban":
            if (ctx.role !== "owner") return "Permission denied: /ban requires owner role.";
            if (!parsed.args) return "Usage: /ban <userId>";
            return (await handlers.banUser?.(ctx, parsed.args)) ?? "User ban is not configured.";
        case "unban":
            if (ctx.role !== "owner") return "Permission denied: /unban requires owner role.";
            if (!parsed.args) return "Usage: /unban <userId>";
            return (
                (await handlers.unbanUser?.(ctx, parsed.args)) ?? "User unban is not configured."
            );
        case "memory":
            if (!isAdminOrTrusted) {
                return "Permission denied: /memory requires trusted or owner role.";
            }
            return (await handlers.memory?.(ctx)) ?? "Memory summary is not configured.";
        case "triggers":
            if (!isAdminOrTrusted) {
                return "Permission denied: /triggers requires trusted or owner role.";
            }
            return (await handlers.triggers?.(ctx)) ?? "Trigger listing is not configured.";
        case "quota":
            return (await handlers.quota?.(ctx)) ?? "Quota inspection is not configured.";
        case "policy":
            return (await handlers.policy?.(ctx)) ?? "Policy inspection is not configured.";
    }
}
