import type { SkillInfo } from "@portable-devshell/harness-contracts";

export type SlashCommandSurface = "both" | "web" | "tui";
export type SlashTriggerChar = "/" | "$";

export type SlashCommandName =
    | "model"
    | "driver"
    | "mode"
    | "approval"
    | "new"
    | "sessions"
    | "reasoning"
    | "subagents"
    | "compact"
    | "handoff"
    | "fork"
    | "side"
    | "btw"
    | "sidechat"
    | "settle"
    | "snooze"
    | "title"
    | "clear"
    | "rollback"
    | "diff"
    | "files"
    | "terminal"
    | "approvals"
    | "board"
    | "memory"
    | "host"
    | "bots"
    | "triggers"
    | "skills"
    | "usage"
    | "settings"
    | "copy"
    | "mouse"
    | "abort"
    | "steer"
    | "help"
    | "quit";

export interface SlashCommandSpec {
    readonly name: SlashCommandName;
    readonly usage: string;
    readonly description: string;
    readonly aliases?: readonly string[];
    readonly surfaces: SlashCommandSurface;
}

export interface ParsedSlashCommand {
    readonly name: string;
    readonly spec?: SlashCommandSpec;
    readonly rawArgs: string;
    readonly args: readonly string[];
}

export interface SlashCommandCandidate {
    readonly kind: "builtin" | "skill";
    readonly name: string;
    readonly command: string;
    readonly usage: string;
    readonly description: string;
    readonly spec?: SlashCommandSpec;
}

type SpecTuple = readonly [
    SlashCommandName,
    string,
    string,
    SlashCommandSurface,
    (readonly string[])?,
];

const RAW_SPECS: readonly SpecTuple[] = [
    ["model", "/model [modelId | driver:modelId]", "Open model picker or hot-switch model", "both"],
    ["driver", "/driver <driverId|name|cancel>", "Queue or cancel cross-driver switch", "both"],
    [
        "mode",
        "/mode <devshell-strict|local-hybrid|local-only>",
        "Set DevShell execution mode",
        "both",
    ],
    ["approval", "/approval <auto|workspace-auto|plan|ask>", "Set approval profile", "both"],
    ["new", "/new [title]", "Create a new session in current project", "both"],
    ["sessions", "/sessions", "Open session switcher", "both", ["ls"]],
    ["reasoning", "/reasoning <low|medium|high|xhigh|max>", "Set reasoning effort", "both"],
    ["subagents", "/subagents", "Open subagents panel", "both", ["agents"]],
    ["compact", "/compact", "Compact current thread context", "both"],
    ["handoff", "/handoff [driverId]", "Trigger context handoff to a fresh Era", "both"],
    ["fork", "/fork [title]", "Fork current session from this thread", "both"],
    ["side", "/side [question]", "Open SideChat or ask a side question", "both"],
    ["btw", "/btw [question]", "Ask a quick side question without disrupting main chat", "both"],
    ["sidechat", "/sidechat", "Open or toggle SideChat thread", "both"],
    ["settle", "/settle", "Settle current session", "both"],
    ["snooze", "/snooze [duration|off]", "Snooze or unsnooze current session", "both"],
    ["title", "/title [new title]", "Rename or regenerate session title", "both"],
    ["clear", "/clear", "Clear current thread history or draft", "both"],
    ["rollback", "/rollback [turnId] [--files]", "Roll back thread to a turn checkpoint", "both"],
    ["diff", "/diff [--staged]", "Show workspace git diff", "both"],
    ["files", "/files", "Open workspace files", "web"],
    ["terminal", "/terminal", "Open edge terminal", "web"],
    ["approvals", "/approvals", "Show pending approvals across sessions", "both"],
    [
        "board",
        "/board [topic | post <topic> <body>]",
        "View or post to collaboration board",
        "both",
    ],
    ["memory", "/memory [query | save <key> <content>]", "List, search, or save memories", "both"],
    ["host", "/host", "Show connected DevShell host environments", "both"],
    ["bots", "/bots", "Manage bots and channel bindings", "both"],
    ["triggers", "/triggers", "List or manage automation triggers", "both"],
    ["skills", "/skills", "List available project/user skills", "both"],
    ["usage", "/usage", "Show token usage, context window, and quota", "both"],
    ["settings", "/settings", "Open settings", "both"],
    ["copy", "/copy [diff]", "Copy latest reply or diff via OSC 52", "tui"],
    ["mouse", "/mouse [on|off]", "Toggle SGR mouse wheel scrolling", "tui"],
    ["abort", "/abort", "Abort active turn", "both", ["stop"]],
    ["steer", "/steer <message>", "Steer the currently running turn", "both"],
    ["help", "/help", "Show commands and shortcuts", "both", ["?"]],
    ["quit", "/quit", "Disconnect and exit TUI", "tui", ["exit", "q"]],
];

export const BUILTIN_SLASH_COMMANDS: readonly SlashCommandSpec[] = RAW_SPECS.map(
    ([name, usage, description, surfaces, aliases]) => ({
        name,
        usage,
        description,
        surfaces,
        ...(aliases ? { aliases } : {}),
    }),
);

const COMMAND_BY_TOKEN = new Map<string, SlashCommandSpec>();
for (const spec of BUILTIN_SLASH_COMMANDS) {
    COMMAND_BY_TOKEN.set(spec.name, spec);
    for (const alias of spec.aliases ?? []) COMMAND_BY_TOKEN.set(alias, spec);
}

const onSurface = (spec: SlashCommandSpec, surface: "web" | "tui"): boolean =>
    spec.surfaces === "both" || spec.surfaces === surface;

export function parseSlashCommand(
    rawInput: string,
    surface?: "web" | "tui",
): ParsedSlashCommand | undefined {
    const trimmed = rawInput.trim();
    if (!trimmed.startsWith("/")) return undefined;
    const body = trimmed.slice(1);
    if (!body) return { name: "", rawArgs: "", args: [] };

    const idx = body.search(/\s/u);
    const name = (idx === -1 ? body : body.slice(0, idx)).toLowerCase();
    const rawArgs = idx === -1 ? "" : body.slice(idx + 1).trim();
    const found = COMMAND_BY_TOKEN.get(name);
    const spec = found && (!surface || onSurface(found, surface)) ? found : undefined;
    return { name, ...(spec ? { spec } : {}), rawArgs, args: rawArgs ? rawArgs.split(/\s+/u) : [] };
}

export function filterSlashCommands(
    query: string,
    surface: "web" | "tui",
    skills?: readonly SkillInfo[],
    triggerChar?: SlashTriggerChar,
): readonly SlashCommandCandidate[] {
    const trimmed = query.trim();
    const trigger: SlashTriggerChar = triggerChar ?? (trimmed.startsWith("$") ? "$" : "/");
    const q = trimmed.replace(trigger === "$" ? /^\$+/u : /^\/+/u, "").toLowerCase();
    const out: SlashCommandCandidate[] = [];

    if (trigger === "/") {
        for (const spec of BUILTIN_SLASH_COMMANDS) {
            if (!onSurface(spec, surface)) continue;
            if (
                !q ||
                spec.name.includes(q) ||
                (spec.aliases?.some((a) => a.includes(q)) ?? false) ||
                (surface === "web" && spec.description.toLowerCase().includes(q))
            ) {
                out.push({
                    kind: "builtin",
                    name: spec.name,
                    command: `/${spec.name}`,
                    usage: spec.usage,
                    description: spec.description,
                    spec,
                });
            }
        }
    }

    for (const s of skills ?? []) {
        if (s.userInvocable === false) continue;
        const name = trigger === "$" ? s.name : `skill:${s.name}`;
        const command = trigger === "$" ? `$${s.name}` : `/${name}`;
        const usage = s.argumentHint ? `${command} ${s.argumentHint}` : command;
        const description = s.description || s.argumentHint || s.source;
        const tagHit = s.tags?.some((t) => t.toLowerCase().includes(q)) ?? false;
        if (
            !q ||
            name.toLowerCase().includes(q) ||
            s.name.toLowerCase().includes(q) ||
            description.toLowerCase().includes(q) ||
            tagHit
        ) {
            out.push({ kind: "skill", name, command, usage, description });
        }
    }
    return out;
}

/** Returns `true` even when 0 commands match so `Esc` cleanly dismisses the menu (R35). */
export const shouldShowSlashMenu = (
    input: string,
    dismissed: boolean,
    triggerChars: readonly SlashTriggerChar[] = ["/"],
): boolean =>
    !dismissed &&
    input.length > 0 &&
    triggerChars.includes(input[0] as SlashTriggerChar) &&
    !/\s/u.test(input);
