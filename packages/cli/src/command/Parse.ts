import { CliArgs } from "./Args.js";
import { isValidInstanceName } from "@portable-devshell/shared";

import { CliRenderError } from "../app/Failure.js";
import { parseAuthCommand } from "./auth/index.js";
import { parseCodeCommand, type CliCodeCommand } from "./code/Parse.js";
import { parseConfigCommand } from "./control/Parse.js";
import { parseOAuthCommand } from "./control/OAuth.js";
import { parseContextCommand } from "./context/Lifecycle.js";
import { parseDebugCommand } from "./context/Debug.js";
import { parseDoctorCommand, type CliDoctorCommand } from "./doctor/Parse.js";
import { parseInitCommand, type CliInitCommand } from "./init/Parse.js";
import { parseExtensionCliCommand, parseExtensionCommand } from "./extension/Command.js";
import { parseInstanceCommand, parseWatchCommand } from "./instance/Parse.js";
import { parseApprovalCommand, parseToolCommand } from "./instance/Tool.js";
import { parseTerminalCommand, type CliTerminalCommand } from "./terminal/Parse.js";
import type { CliHelpTopic } from "./Usage.js";

type UnitCmd<K extends string> = K extends string ? { kind: K } : never;
type TaggedCmd<K extends string, T> = K extends string ? { kind: K } & T : never;

export type CliParsedCommand =
    | { command?: string; kind: "help"; topic?: CliHelpTopic }
    | UnitCmd<
          | "version"
          | "overview"
          | "mobile"
          | "migrate"
          | "config.get"
          | "tui"
          | "extension.help"
          | "oauth.status"
          | "oauth.list"
          | "oauth.approval.status"
          | "oauth.approval.tui"
          | "oauth.approval.token"
          | "oauth.approval.rotate"
          | "context.list"
          | "debug.targets"
          | "debug.list"
          | "control.logs"
          | "control.stop"
          | "instance.create"
          | "instance.list"
          | "instance.cleanup.list"
          | "instance.env.list"
          | "instance.invite.list"
          | "instance.migration.status"
          | "instance.migration.cancel"
      >
    | CliInitCommand
    | { kind: "update"; version?: string }
    | { draftSource: string; kind: "config.validate" }
    | {
          input:
              | { kind: "batch"; source: string }
              | { instance: string; kind: "instance"; source: string }
              | { kind: "control" | "mcp" | "network" | "web"; source: string };
          kind: "config.update";
      }
    | { kind: "approval.list"; instance?: string }
    | {
          approvalId: string;
          decision: "approve" | "deny";
          instance: string;
          kind: "approval.decide";
          policyPatchSource?: string;
          reason?: string;
          remember?: boolean;
      }
    | { approvalId: string; instance: string; kind: "approval.show" }
    | { as?: string; json?: boolean; kind: "auth.explain"; method: string; path: string }
    | {
          after?: string;
          before?: string;
          callId?: string;
          instance: string;
          kind: "tool.calls";
          limit?: number;
      }
    | { approvalId: string; decision: "approve" | "deny"; kind: "oauth.decide" }
    | { ctxId?: string; instance: string; kind: "context.messages" }
    | { ctxId: string; instance: string; kind: "context.send"; text: string }
    | TaggedCmd<"context.disable" | "context.renew", { ctxId: string }>
    | { ctxId: string; file: string; kind: "debug.load"; target: string; toolName?: string }
    | TaggedCmd<"debug.release" | "debug.unload", { patchId: string }>
    | { kind: "control.restart"; noSandbox?: true }
    | { kind: "control.start"; noInstances?: true; noSandbox?: true }
    | { kind: "control.status"; memory?: true }
    | TaggedCmd<"extension.catalog" | "extension.list", { json: boolean }>
    | TaggedCmd<
          "extension.inspect" | "extension.enable" | "extension.reload",
          { extensionId: string }
      >
    | { cascade?: boolean; extensionId: string; kind: "extension.disable" }
    | {
          instance?: string;
          kind: "extension.install";
          noRuntime?: boolean;
          prepareRuntime?: boolean;
          source: string;
          version?: string;
      }
    | {
          instance?: string;
          kind: "extension.updateAll";
          noRuntime?: boolean;
          prepareRuntime?: boolean;
          version?: string;
      }
    | { extensionId: string; kind: "extension.remove"; purge: boolean; yes?: boolean }
    | {
          args: string[];
          asSpace?: string;
          commandId: string;
          instance?: string;
          kind: "cli.command";
      }
    | {
          inputSource: string;
          instance: string;
          kind: "instance.call";
          toolName: string;
          workspace: string;
      }
    | TaggedCmd<
          | "instance.delete"
          | "instance.enable"
          | "instance.disable"
          | "instance.deviceCode"
          | "instance.cleanup.retry"
          | "instance.start"
          | "instance.status"
          | "instance.stop"
          | "instance.revokeToken"
          | "instance.rotateToken"
          | "watch.logs"
          | "watch.status",
          { instance: string }
      >
    | TaggedCmd<"instance.help" | "watch.help", { command?: string }>
    | TaggedCmd<
          "instance.env.show" | "instance.env.delete" | "instance.env.validate",
          { instance?: string; workspace?: string }
      >
    | {
          description?: string;
          environments: Array<{ description?: string; instance: string; workspace: string }>;
          instance?: string;
          kind: "instance.env.set";
          workspace?: string;
      }
    | { instance?: string; kind: "instance.env.unset"; targetInstance: string; workspace?: string }
    | { follow: boolean; instance: string; kind: "instance.logs" }
    | { kind: "instance.invite.create"; label?: string; maxUses?: number; ttlSeconds?: number }
    | { inviteId: string; kind: "instance.invite.revoke" }
    | { controllerUrl: string; kind: "instance.migration.start"; spkiSha256?: string }
    | (CliCodeCommand & { asSpace?: string })
    | CliDoctorCommand
    | CliTerminalCommand;

const INSTANCE_PREFIX_KINDS = new Set<string>([
    "approval.list",
    "approval.show",
    "approval.decide",
    "code.describe",
    "code.eval",
    "doctor",
    "extension.install",
    "extension.updateAll",
    "instance.call",
    "instance.cleanup.retry",
    "instance.delete",
    "instance.deviceCode",
    "instance.disable",
    "instance.enable",
    "instance.env.show",
    "instance.env.set",
    "instance.env.unset",
    "instance.env.delete",
    "instance.env.validate",
    "instance.logs",
    "instance.revokeToken",
    "instance.rotateToken",
    "instance.start",
    "instance.status",
    "instance.stop",
    "terminal.attach",
    "terminal.close",
    "terminal.create",
    "terminal.inspect",
    "terminal.list",
    "tool.calls",
]);
const INSTANCE_PREFIX_HELP_TOPICS = new Set<CliHelpTopic>([
    "approval",
    "code",
    "doctor",
    "terminal",
    "tool",
]);
const POSITIONAL_INSTANCE_VERBS = new Set([
    "call",
    "delete",
    "device-code",
    "disable",
    "enable",
    "logs",
    "revoke-token",
    "rotate-token",
    "start",
    "status",
    "stop",
]);
const POSITIONAL_TERMINAL_VERBS = new Set(["attach", "close", "create", "inspect", "list"]);
const AS_SPACE_KINDS = new Set<string>([
    "auth.explain",
    "cli.command",
    "code.eval",
    "code.describe",
]);

export function extractCommandPrefixes(argv: readonly string[]): {
    argv: readonly string[];
    asSpace?: string;
    instance?: string;
} {
    let index = 0;
    let asSpace: string | undefined;
    let instance: string | undefined;
    while (index < argv.length) {
        const token = argv[index]!;
        if (token === "--as" || token.startsWith("--as=")) {
            if (asSpace !== undefined)
                throw CliRenderError.usage("--as may only be specified once");
            const inline = token.startsWith("--as=");
            const value = (inline ? token.slice(5) : argv[index + 1])?.trim();
            if (!value || value.startsWith("-"))
                throw CliRenderError.usage("Specify a non-empty value for --as.");
            asSpace = value;
            index += inline ? 1 : 2;
        } else if (token.startsWith("@")) {
            if (instance !== undefined)
                throw CliRenderError.usage("@<instance> may only be specified once");
            const candidate = token.slice(1);
            if (!isValidInstanceName(candidate)) {
                throw CliRenderError.usage(
                    "Invalid instance prefix: expected @<instance> (letters, digits, and at least one '-')",
                );
            }
            instance = candidate;
            index += 1;
        } else {
            break;
        }
    }
    const rest = argv.slice(index);
    if (rest.length === 0) {
        if (asSpace !== undefined)
            throw CliRenderError.usage("Usage: devshell --as <space|ctx> <command...>");
        if (instance !== undefined)
            throw CliRenderError.usage("Usage: devshell @<instance> <command...>");
    }
    return {
        argv: rest,
        ...(asSpace === undefined ? {} : { asSpace }),
        ...(instance === undefined ? {} : { instance }),
    };
}

export const extractInstancePrefix = (
    argv: readonly string[],
): { argv: readonly string[]; instance?: string } =>
    argv[0]?.startsWith("@") ? extractCommandPrefixes(argv) : { argv };

export function applyCommandPrefixes(
    command: CliParsedCommand,
    instance?: string,
    asSpace?: string,
): CliParsedCommand {
    let resolved = command;
    if (instance !== undefined) {
        if (resolved.kind === "help") {
            if (resolved.topic === undefined || !INSTANCE_PREFIX_HELP_TOPICS.has(resolved.topic))
                throw CliRenderError.usage(`Cannot use @${instance} prefix with this command`);
        } else if (resolved.kind === "instance.help") {
            // Allow `devshell @<instance> instance --help`.
        } else if (INSTANCE_PREFIX_KINDS.has(resolved.kind)) {
            if ((resolved as { instance?: string }).instance !== undefined)
                throw CliRenderError.usage("Cannot combine @<instance> prefix with -i/--instance");
            resolved = { ...resolved, instance } as CliParsedCommand;
        } else if (resolved.kind === "cli.command") {
            const dash = resolved.args.indexOf("--");
            const head = dash === -1 ? resolved.args : resolved.args.slice(0, dash);
            if (
                head.some(
                    (a) =>
                        a === "-i" ||
                        a === "--instance" ||
                        a.startsWith("--instance=") ||
                        (a.startsWith("-i") && a.length > 2),
                )
            )
                throw CliRenderError.usage("Cannot combine @<instance> prefix with -i/--instance");
            resolved = { ...resolved, instance };
        } else {
            throw CliRenderError.usage(`Cannot use @${instance} prefix with this command`);
        }
    }
    if (asSpace !== undefined) {
        if (!AS_SPACE_KINDS.has(resolved.kind)) {
            throw CliRenderError.usage(
                `Cannot use --as ${asSpace} with "${resolved.kind}"; --as is supported for extension commands, code, and auth explain.`,
            );
        }
        if (resolved.kind === "auth.explain") {
            if (resolved.as !== undefined)
                throw CliRenderError.usage("--as may only be specified once");
            resolved = { ...resolved, as: asSpace };
        } else {
            resolved = { ...resolved, asSpace } as CliParsedCommand;
        }
    }
    return resolved;
}

export const applyInstancePrefix = (
    command: CliParsedCommand,
    instance: string,
): CliParsedCommand => applyCommandPrefixes(command, instance);

export const applyAsSpace = (command: CliParsedCommand, asSpace: string): CliParsedCommand =>
    applyCommandPrefixes(command, undefined, asSpace);

const SIMPLE_COMMANDS = new Map<string, CliParsedCommand>([
    ["--version", { kind: "version" }],
    ["-V", { kind: "version" }],
    ["--help", { kind: "help" }],
    ["-h", { kind: "help" }],
    ["stop", { kind: "control.stop" }],
    ["logs", { kind: "control.logs" }],
    ["overview", { kind: "overview" }],
    ["mobile", { kind: "mobile" }],
    ["migrate", { kind: "migrate" }],
    ["tui", { kind: "tui" }],
]);

const SUBCOMMAND_PARSERS = new Map<string, (args: readonly string[]) => CliParsedCommand>([
    ["init", parseInitCommand],
    ["doctor", parseDoctorCommand],
    ["code", parseCodeCommand],
    ["config", parseConfigCommand],
    ["approval", parseApprovalCommand],
    ["auth", parseAuthCommand],
    ["tool", parseToolCommand],
    ["terminal", parseTerminalCommand],
    ["oauth", parseOAuthCommand],
    ["context", parseContextCommand],
    ["debug", parseDebugCommand],
    ["extension", parseExtensionCommand],
    ["instance", parseInstanceCommand],
    ["watch", parseWatchCommand],
]);

const HELP_TOPICS = new Set<CliHelpTopic>([
    "config",
    "approval",
    "auth",
    "oauth",
    "context",
    "debug",
    "doctor",
    "init",
    "terminal",
    "tool",
]);
const ROOT_HELP_COMMANDS = new Set([
    "start",
    "restart",
    "stop",
    "status",
    "logs",
    "overview",
    "mobile",
    "migrate",
    "update",
    "tui",
]);

export class CliParser {
    parse(argv: readonly string[]): CliParsedCommand {
        if (argv.length === 0) return { kind: "control.status" };
        const { argv: commandArgv, asSpace, instance } = extractCommandPrefixes(argv);
        return this.parseNormalized(commandArgv, instance, asSpace);
    }

    parseNormalized(
        argv: readonly string[],
        instance?: string,
        asSpace?: string,
    ): CliParsedCommand {
        if (argv.length === 0) return { kind: "control.status" };
        const injected =
            instance === undefined ? undefined : injectPositionalInstance(argv, instance);
        if (injected !== undefined) {
            return applyCommandPrefixes(this.#parseCommand(injected), undefined, asSpace);
        }
        return applyCommandPrefixes(this.#parseCommand(argv), instance, asSpace);
    }

    #parseCommand(argv: readonly string[]): CliParsedCommand {
        const trailing = trailingHelp(argv);
        if (trailing !== undefined) return trailing;
        const head = argv[0]!;
        if (head === "help") return parseHelpCommand(argv.slice(1));
        const simple = SIMPLE_COMMANDS.get(head);
        if (simple !== undefined) return CliArgs.expectNoExtra(argv, simple);
        const subparser = SUBCOMMAND_PARSERS.get(head);
        if (subparser !== undefined) return subparser(argv.slice(1));
        if (head === "start") return parseStartCommand(argv);
        if (head === "restart") {
            return argv.length === 2 && argv[1] === "--no-sandbox"
                ? { kind: "control.restart", noSandbox: true }
                : CliArgs.expectNoExtra(argv, { kind: "control.restart" });
        }
        if (head === "status") {
            return argv.length === 2 && argv[1] === "--memory"
                ? { kind: "control.status", memory: true }
                : CliArgs.expectNoExtra(argv, { kind: "control.status" });
        }
        if (head === "update") return parseUpdateCommand(argv);
        return parseExtensionCliCommand(argv);
    }
}

function injectPositionalInstance(
    argv: readonly string[],
    instance: string,
): readonly string[] | undefined {
    const last = argv.at(-1);
    if (argv.length >= 2 && (last === "--help" || last === "-h")) return undefined;
    const [head, sub, third] = argv;
    if (head === "approval" && (sub === "show" || sub === "approve" || sub === "deny")) {
        return [head, sub, instance, ...argv.slice(2)];
    }
    if (head === "tool" && sub === "calls") {
        return [head, sub, instance, ...argv.slice(2)];
    }
    if (head === "terminal" && sub !== undefined && POSITIONAL_TERMINAL_VERBS.has(sub)) {
        return [head, sub, instance, ...argv.slice(2)];
    }
    if (head === "instance" && sub !== undefined && POSITIONAL_INSTANCE_VERBS.has(sub)) {
        return [head, sub, instance, ...argv.slice(2)];
    }
    if (head === "instance" && sub === "cleanup" && third === "retry") {
        return [head, sub, third, instance, ...argv.slice(3)];
    }
    return undefined;
}

function parseHelpCommand(rest: readonly string[]): CliParsedCommand {
    if (
        rest.length === 0 ||
        (rest.length === 1 && (rest[0] === "help" || rest[0] === "--help" || rest[0] === "-h"))
    ) {
        return { kind: "help" };
    }
    if (rest[0] === "code") {
        return { kind: "help", topic: "code" };
    }
    const resolved = trailingHelp([...rest, "--help"]);
    if (resolved !== undefined) return resolved;
    throw CliRenderError.usage(`Unknown help topic: ${rest.join(" ")}`);
}

function trailingHelp(argv: readonly string[]): CliParsedCommand | undefined {
    const last = argv.at(-1);
    if (argv.length < 2 || (last !== "--help" && last !== "-h")) return undefined;
    const head = argv[0]!;
    if (head === "extension") return { kind: "extension.help" };
    const command = argv.slice(1, -1).join(" ");
    const cmdField = command.length === 0 ? {} : { command };
    if (head === "instance" || head === "watch") return { ...cmdField, kind: `${head}.help` };
    if (HELP_TOPICS.has(head as CliHelpTopic))
        return { ...cmdField, kind: "help", topic: head as CliHelpTopic };
    return ROOT_HELP_COMMANDS.has(head) ? { kind: "help" } : undefined;
}

function parseUpdateCommand(argv: readonly string[]): CliParsedCommand {
    if (argv.length === 1 || argv[1] === "latest") {
        if (argv.length > 2) throw CliRenderError.usage("Unexpected arguments for update");
        return { kind: "update" };
    }
    if (argv.length !== 2) throw CliRenderError.usage("Usage: devshell update [version]");
    const version = argv[1]!;
    const prerelease = version.match(/-(.+)$/u)?.[1];
    if (
        !/^v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.test(
            version,
        ) ||
        prerelease?.split(".").some((part) => /^0\d+$/u.test(part))
    ) {
        throw CliRenderError.usage("update version must be an x.y.z[-prerelease] release version");
    }
    return { kind: "update", version };
}

function parseStartCommand(argv: readonly string[]): CliParsedCommand {
    let noInstances: true | undefined;
    let noSandbox: true | undefined;
    for (const flag of argv.slice(1)) {
        if (flag === "--no-sandbox" && noSandbox === undefined) noSandbox = true;
        else if (flag === "--no-instances" && noInstances === undefined) noInstances = true;
        else throw CliRenderError.usage("Unexpected arguments for start");
    }
    return {
        kind: "control.start",
        ...(noInstances === undefined ? {} : { noInstances }),
        ...(noSandbox === undefined ? {} : { noSandbox }),
    };
}
