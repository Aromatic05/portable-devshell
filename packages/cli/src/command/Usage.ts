import type { CliCommandDescriptor } from "@portable-devshell/shared";

export type CliHelpTopic =
    | "approval"
    | "auth"
    | "code"
    | "config"
    | "context"
    | "debug"
    | "doctor"
    | "init"
    | "oauth"
    | "terminal"
    | "tool";

export function renderCliUsage(commands: readonly CliCommandDescriptor[] = []): string {
    const lines = [
        "portable-devshell",
        "",
        "Usage:",
        "  devshell [--verbose|--debug] [--output text|json|jsonl] [--as <space|ctx>] [@<instance>] <command>",
        "  devshell --version",
        "",
        "Getting Started:",
        "  init [options]                 Initialize a local DevShell (presets, client snippets, self-check)",
        "  doctor [options]               Run layered diagnostics for host, config, sandbox, and runtime",
        "  tui                            Open the terminal UI",
        "  mobile                         Display QR code to pair the Android app",
        "",
        "Control & Operations:",
        "  status [--memory]              Show Control status (default)",
        "  start [--no-sandbox] [--no-instances]",
        "                                 Start Control and enabled local instances",
        "                                 --no-instances: skip auto-starting local instances",
        "                                 --no-sandbox: run trusted extensions in Control",
        "  restart [--no-sandbox]         Restart Control and restore running instances",
        "  stop                           Stop Control",
        "  logs                           Show Control logs",
        "  overview                       Show operational overview and alerts",
        "  migrate                        Migrate persistent DevShell state",
        "  update [version]               Update DevShell through the release installer",
        "",
        "Instances & Execution:",
        "  instance <command>             Manage instances",
        "  terminal <command>             Manage and attach to remote PTY sessions",
        "  code <source|file|->           Execute JavaScript against the DevShell Code Mode API",
        "  context <command>              Manage MCP contexts and messages",
        "  watch <command>                Follow instance state or logs",
        "  tool <command>                 Inspect tool calls",
        "",
        "Security & Configuration:",
        "  config <command>               Read, validate, or update configuration",
        "  auth <command>                 Diagnose object capability authorization decisions",
        "  approval <command>             Review or decide tool approvals",
        "  oauth <command>                Inspect MCP OAuth and decide approvals",
        "  artifact <command>             Manage artifact shares and transfers",
        "  secret <command>               Manage Secret Vault entries and scan files for secrets",
        "",
        "Extensions & Skills:",
        "  skill <command>                Discover, manage, and transfer layered Agent Skills",
        "  extension <command>            Manage installed Extensions",
        "  debug <command>                Apply protected local runtime debug patches",
        "  <extension-id> [args...]        Invoke an installed Extension command",
        "  help [command]                 Show this help or help for a command",
        "",
        "Run `devshell <command> --help` or `devshell help <command>` for related usage.",
        "@<instance> applies to approval, code, doctor, extension install/update, instance (subcommands and instance env (except list)), terminal, tool, and instance-scoped extension commands.",
    ];
    if (commands.length > 0) {
        lines.push("", "Installed commands:");
        for (const command of commands) {
            lines.push(`  ${command.id.padEnd(30)} ${command.summary ?? command.title}`);
        }
    }
    return lines.join("\n");
}

export function renderCliTopicUsage(topic: CliHelpTopic, command?: string): string {
    const usage = (() => {
        switch (topic) {
            case "code":
                return [
                    "Usage:",
                    "  devshell code [options] <source-or-file>",
                    "  devshell @<instance> code [options] <source-or-file>",
                    "  devshell code [options] -f <file>",
                    "  devshell code [options] -",
                    "  devshell code --dts [target] [--filter <text>] [-i|--instance <name>]",
                    "",
                    "Options:",
                    "  -i, --instance <name>    Target instance name",
                    "  -w, --workspace <path>   Default workspace path",
                    "  -f, --file <path>        Read JavaScript source from a file",
                    "      --timeout <ms>       Execution timeout in milliseconds",
                    "      --dts [target]       Print TypeScript definitions for the Code Mode API",
                    "      --filter <text>      Filter --dts output by namespace or method text",
                ].join("\n");
            case "config":
                return [
                    "Usage:",
                    "  devshell config get",
                    "  devshell config validate <jsonDraft|@file|->",
                    "  devshell config update <jsonUpdate|@file|->",
                    "  devshell config control set <key=value ...>",
                    "  devshell config instance set <instance> <key=value ...>",
                    "  devshell config mcp set <key=value ...>",
                    "  devshell config network set <key=value ...>",
                    "  devshell config web set <key=value ...>",
                    "  devshell config control patch <jsonPatch|@file|->",
                    "  devshell config instance patch <instance> <jsonPatch|@file|->",
                    "  devshell config mcp patch <jsonPatch|@file|->",
                    "  devshell config network patch <jsonPatch|@file|->",
                    "  devshell config web patch <jsonPatch|@file|->",
                    "",
                    "Examples:",
                    "  devshell config mcp set enabled=true publicBaseUrl=https://devshell.example",
                    "  devshell config instance set local-pc mcp.enabled=true",
                ].join("\n");
            case "auth":
                return [
                    "Usage:",
                    "  devshell auth explain <path> <method> [--as <space|ctx>] [--json]",
                ].join("\n");
            case "approval":
                return [
                    "Usage:",
                    "  devshell approval list [instance]",
                    "  devshell approval show <instance> <approvalId>",
                    "  devshell approval approve <instance> <approvalId> [--reason <text>] [--remember] [--policy-patch <json|@file|->]",
                    "  devshell approval deny <instance> <approvalId> [--reason <text>] [--remember] [--policy-patch <json|@file|->]",
                ].join("\n");
            case "oauth":
                return [
                    "Usage:",
                    "  devshell oauth status",
                    "  devshell oauth list",
                    "  devshell oauth approve <approvalId>",
                    "  devshell oauth deny <approvalId>",
                    "  devshell oauth approval [status]",
                    "  devshell oauth approval tui",
                    "  devshell oauth approval token",
                    "  devshell oauth approval rotate",
                ].join("\n");
            case "context":
                return [
                    "Usage:",
                    "  devshell context list",
                    "  devshell context messages <instance> [ctxId]",
                    "  devshell context send <instance> <ctxId> <text>",
                    "  devshell context disable <ctxId>",
                    "  devshell context renew <ctxId>",
                ].join("\n");
            case "debug":
                return [
                    "Usage:",
                    "  devshell debug targets",
                    "  devshell debug list",
                    "  devshell debug load <target> <file> --ctx <ctxId> [--tool <toolName>]",
                    "  devshell debug release <patchId>",
                    "  devshell debug unload <patchId>",
                    "",
                    "Debug patch operations are accepted only through the local owner Control socket.",
                ].join("\n");
            case "init":
                return [
                    "Usage:",
                    "  devshell init [--preset <local-coding|remote-mcp|minimal>] [--sandbox <auto|off>] [--client <agy|claude|cursor|codex|gemini|openai>] [--yes] [--no-doctor]",
                    "",
                    "Options:",
                    "  --preset <name>    Setup preset: local-coding, remote-mcp, or minimal (keeps sandbox off by default)",
                    "  --sandbox <mode>   Opt-in OS process sandbox on newly created local-pc: auto or off (default: off)",
                    "  --client <name>    Print ready-to-paste MCP setup snippet for agy, claude, cursor, codex, gemini, or openai",
                    "  --yes, -y          Skip interactive prompts",
                    "  --no-doctor        Skip the post-init quick self-check",
                ].join("\n");
            case "doctor":
                return [
                    "Usage:",
                    "  devshell doctor [--section <list>] [--instance <name>] [--quick] [--fix] [--strict]",
                    "",
                    "Options:",
                    "  --section <list>   Comma-separated sections: host, config, control, network, sandbox, instances, extensions",
                    "  --instance <name>  Filter instance and sandbox checks to one instance",
                    "  --quick            Run fast first-start checks only",
                    "  --fix              Safely apply idempotent cleanup fixes (e.g. orphaned tmp dirs)",
                    "  --strict           Exit with code 1 on warnings as well as failures",
                ].join("\n");
            case "terminal":
                return [
                    "Usage:",
                    "  devshell terminal list <instance> [--all]",
                    "  devshell terminal create <instance> [--workspace <path>] [--name <name>] [--cwd <dir>] [--command <cmd>] [--shell <path>] [--cols <n>] [--rows <n>] [--ephemeral] [--detach]",
                    "  devshell terminal attach [instance] [target] [--takeover]",
                    "  devshell terminal inspect <instance> [target]",
                    "  devshell terminal close <instance> [target]",
                    "",
                    "In-session keys: Ctrl+] or Ctrl+] d detach · Ctrl+] t toggle observe/control · Ctrl+] ] send literal Ctrl+]",
                ].join("\n");
            case "tool":
                return [
                    "Usage:",
                    "  devshell tool calls <instance> [callId]",
                    "  devshell tool calls <instance> [--limit <n>] [--before <callId>] [--after <callId>]",
                ].join("\n");
        }
    })();
    return command === undefined ? usage : leafUsage(usage, `devshell ${topic} ${command}`);
}

export function renderInstanceUsage(command?: string): string {
    const usage = [
        "Usage:",
        "  devshell instance create",
        "  devshell instance delete <instance>",
        "  devshell instance enable <instance>",
        "  devshell instance disable <instance>",
        "  devshell instance list",
        "  devshell instance cleanup list",
        "  devshell instance cleanup retry <instance>",
        "  devshell instance env list",
        "  devshell instance env show [--instance <name>] [--workspace <abs-path>]",
        "  devshell instance env set <target>=<abs-workspace> [...] [--instance <name>] [--workspace <abs-path>] [--description <text>] [--target-description <target>=<text>]",
        "  devshell instance env unset <target> [--instance <name>] [--workspace <abs-path>]",
        "  devshell instance env delete [--instance <name>] [--workspace <abs-path>]",
        "  devshell instance env validate [--instance <name>] [--workspace <abs-path>]",
        "  devshell instance status <instance>",
        "  devshell instance start <instance>",
        "  devshell instance stop <instance>",
        "  devshell instance logs <instance> [-f]",
        "  devshell instance call <instance> <workspace> <toolName> <json|@file|->",
        "  devshell instance device-code <instance>",
        "  devshell instance rotate-token <instance>",
        "  devshell instance revoke-token <instance>",
        "  devshell instance invite list",
        "  devshell instance invite create [--label <text>] [--max-uses <n>] [--ttl <seconds>]",
        "  devshell instance invite revoke <inviteId>",
        "  devshell instance migration status",
        "  devshell instance migration start <controllerUrl> [--spki-sha256 <pin>]",
        "  devshell instance migration cancel",
    ].join("\n");
    return command === undefined ? usage : leafUsage(usage, `devshell instance ${command}`);
}

export function renderWatchUsage(command?: string): string {
    const usage = [
        "Usage:",
        "  devshell watch status <instance>",
        "  devshell watch logs <instance>",
    ].join("\n");
    return command === undefined ? usage : leafUsage(usage, `devshell watch ${command}`);
}

function leafUsage(usage: string, prefix: string): string {
    const matches = usage.split("\n").filter((line) => line.trimStart().startsWith(prefix));
    return matches.length === 0 ? usage : ["Usage:", ...matches].join("\n");
}
