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
import {
    parseExtensionCliCommand,
    parseExtensionCommand,
} from "./extension/Command.js";
import { parseInstanceCommand, parseWatchCommand } from "./instance/Parse.js";
import { parseApprovalCommand, parseToolCommand } from "./instance/Tool.js";
import {
    parseTerminalCommand,
    type CliTerminalCommand,
} from "./terminal/Parse.js";
import type { CliHelpTopic } from "./Usage.js";

export type CliParsedCommand =
    | { command?: string; kind: "help"; topic?: CliHelpTopic }
    | { kind: "version" }
    | { kind: "overview" }
    | { kind: "mobile" }
    | CliInitCommand
    | { kind: "migrate" }
    | { kind: "update"; version?: string }
    | { kind: "config.get" }
    | { draftSource: string; kind: "config.validate" }
    | {
          input:
              | { kind: "batch"; source: string }
              | { instance: string; kind: "instance"; source: string }
              | { kind: "control" | "mcp" | "web"; source: string };
          kind: "config.update";
      }
    | { kind: "approval.list"; instance: string }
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
    | { kind: "oauth.status" }
    | { kind: "oauth.list" }
    | { kind: "oauth.approval.status" }
    | { kind: "oauth.approval.tui" }
    | { kind: "oauth.approval.token" }
    | { kind: "oauth.approval.rotate" }
    | { approvalId: string; decision: "approve" | "deny"; kind: "oauth.decide" }
    | { kind: "context.list" }
    | { ctxId?: string; instance: string; kind: "context.messages" }
    | { ctxId: string; instance: string; kind: "context.send"; text: string }
    | { ctxId: string; kind: "context.disable" }
    | { ctxId: string; kind: "context.renew" }
    | { kind: "debug.targets" }
    | { kind: "debug.list" }
    | {
          ctxId: string;
          file: string;
          kind: "debug.load";
          target: string;
          toolName?: string;
      }
    | { kind: "debug.release"; patchId: string }
    | { kind: "debug.unload"; patchId: string }
    | { kind: "control.logs" }
    | { kind: "control.restart"; noSandbox?: true }
    | { kind: "control.start"; noInstances?: true; noSandbox?: true }
    | { kind: "control.status"; memory?: true }
    | { kind: "control.stop" }
    | { kind: "tui" }
    | { kind: "extension.help" }
    | { json: boolean; kind: "extension.catalog" }
    | { json: boolean; kind: "extension.list" }
    | { extensionId: string; kind: "extension.inspect" }
    | { extensionId: string; kind: "extension.enable" }
    | { cascade?: boolean; extensionId: string; kind: "extension.disable" }
    | { extensionId: string; kind: "extension.reload" }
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
    | { args: string[]; asSpace?: string; commandId: string; instance?: string; kind: "cli.command" }
    | {
          inputSource: string;
          instance: string;
          kind: "instance.call";
          toolName: string;
          workspace: string;
      }
    | { kind: "instance.create" }
    | { instance: string; kind: "instance.delete" }
    | { instance: string; kind: "instance.enable" }
    | { instance: string; kind: "instance.disable" }
    | { command?: string; kind: "instance.help" }
    | { instance: string; kind: "instance.deviceCode" }
    | { kind: "instance.list" }
    | { kind: "instance.cleanup.list" }
    | { kind: "instance.cleanup.retry"; instance: string }
    | { kind: "instance.env.list" }
    | { instance?: string; kind: "instance.env.show"; workspace?: string }
    | {
          description?: string;
          environments: Array<{
              description?: string;
              instance: string;
              workspace: string;
          }>;
          instance?: string;
          kind: "instance.env.set";
          workspace?: string;
      }
    | {
          instance?: string;
          kind: "instance.env.unset";
          targetInstance: string;
          workspace?: string;
      }
    | { instance?: string; kind: "instance.env.delete"; workspace?: string }
    | { instance?: string; kind: "instance.env.validate"; workspace?: string }
    | { follow: boolean; instance: string; kind: "instance.logs" }
    | { instance: string; kind: "instance.start" }
    | { instance: string; kind: "instance.status" }
    | { instance: string; kind: "instance.stop" }
    | { instance: string; kind: "instance.revokeToken" }
    | { instance: string; kind: "instance.rotateToken" }
    | { kind: "instance.invite.list" }
    | {
          kind: "instance.invite.create";
          label?: string;
          maxUses?: number;
          ttlSeconds?: number;
      }
    | { inviteId: string; kind: "instance.invite.revoke" }
    | { kind: "instance.migration.status" }
    | {
          controllerUrl: string;
          kind: "instance.migration.start";
          spkiSha256?: string;
      }
    | { kind: "instance.migration.cancel" }
    | { instance: string; kind: "watch.logs" }
    | { instance: string; kind: "watch.status" }
    | { command?: string; kind: "watch.help" }
    | (CliCodeCommand & { asSpace?: string })
    | CliDoctorCommand
    | CliTerminalCommand;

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
        if (token === "--as") {
            if (asSpace !== undefined) {
                throw CliRenderError.usage("--as may only be specified once");
            }
            const value = argv[index + 1]?.trim();
            if (!value || value.startsWith("-")) {
                throw CliRenderError.usage("Specify a non-empty value for --as.");
            }
            asSpace = value;
            index += 2;
            continue;
        }
        if (token.startsWith("--as=")) {
            if (asSpace !== undefined) {
                throw CliRenderError.usage("--as may only be specified once");
            }
            const value = token.slice("--as=".length).trim();
            if (!value || value.startsWith("-")) {
                throw CliRenderError.usage("Specify a non-empty value for --as.");
            }
            asSpace = value;
            index += 1;
            continue;
        }
        if (token.startsWith("@")) {
            if (instance !== undefined) {
                throw CliRenderError.usage("@<instance> may only be specified once");
            }
            const candidate = token.slice(1);
            if (!isValidInstanceName(candidate)) {
                throw CliRenderError.usage(
                    "Invalid instance prefix: expected @<instance> (letters, digits, and at least one '-')",
                );
            }
            instance = candidate;
            index += 1;
            continue;
        }
        break;
    }
    const rest = argv.slice(index);
    if (rest.length === 0) {
        if (asSpace !== undefined) {
            throw CliRenderError.usage("Usage: devshell --as <space|ctx> <command...>");
        }
        if (instance !== undefined) {
            throw CliRenderError.usage("Usage: devshell @<instance> <command...>");
        }
    }
    return {
        argv: rest,
        ...(asSpace === undefined ? {} : { asSpace }),
        ...(instance === undefined ? {} : { instance }),
    };
}

export function applyAsSpace(
    command: CliParsedCommand,
    asSpace: string,
): CliParsedCommand {
    switch (command.kind) {
        case "cli.command":
        case "code.eval":
        case "code.describe":
            return { ...command, asSpace };
        default:
            throw CliRenderError.usage(
                `Cannot use --as ${asSpace} with "${command.kind}"; --as is supported for extension commands and code.`,
            );
    }
}

export function extractInstancePrefix(argv: readonly string[]): {
    argv: readonly string[];
    instance?: string;
} {
    const first = argv[0];
    if (first === undefined || !first.startsWith("@")) {
        return { argv };
    }
    const instance = first.slice(1);
    if (!isValidInstanceName(instance)) {
        throw CliRenderError.usage(
            "Invalid instance prefix: expected @<instance> (letters, digits, and at least one '-')",
        );
    }
    const rest = argv.slice(1);
    if (rest.length === 0) {
        throw CliRenderError.usage("Usage: devshell @<instance> <command...>");
    }
    return { argv: rest, instance };
}

export function applyInstancePrefix(
    command: CliParsedCommand,
    instance: string,
): CliParsedCommand {
    switch (command.kind) {
        case "help":
            if (command.topic === "code" || command.topic === "doctor") {
                return command;
            }
            throw CliRenderError.usage(
                `Cannot use @${instance} prefix with this command`,
            );
        case "code.describe":
        case "code.eval":
        case "doctor":
        case "extension.install":
        case "extension.updateAll":
        case "instance.env.show":
        case "instance.env.set":
        case "instance.env.unset":
        case "instance.env.delete":
        case "instance.env.validate":
            if (command.instance !== undefined) {
                throw CliRenderError.usage(
                    "Cannot combine @<instance> prefix with -i/--instance",
                );
            }
            return { ...command, instance };
        case "cli.command":
            if (hasExplicitInstanceFlag(command.args)) {
                throw CliRenderError.usage(
                    "Cannot combine @<instance> prefix with -i/--instance",
                );
            }
            return { ...command, instance };
        default:
            throw CliRenderError.usage(
                `Cannot use @${instance} prefix with this command`,
            );
    }
}

function hasExplicitInstanceFlag(args: readonly string[]): boolean {
    for (const arg of args) {
        if (arg === "--") break;
        if (
            arg === "-i" ||
            arg === "--instance" ||
            arg.startsWith("--instance=") ||
            (arg.startsWith("-i") && arg.length > 2)
        ) {
            return true;
        }
    }
    return false;
}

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
        let parsed = this.#parseCommand(argv);
        if (instance !== undefined) {
            parsed = applyInstancePrefix(parsed, instance);
        }
        if (asSpace !== undefined) {
            parsed = applyAsSpace(parsed, asSpace);
        }
        return parsed;
    }

    #parseCommand(argv: readonly string[]): CliParsedCommand {
        const trailing = trailingHelp(argv);
        if (trailing !== undefined) return trailing;
        switch (argv[0]) {
            case "--version":
            case "-V":
                return expectNoExtra(argv, { kind: "version" });
            case "help":
            case "--help":
            case "-h":
                return expectNoExtra(argv, { kind: "help" });
            case "start":
                return parseStartCommand(argv);
            case "restart":
                if (argv.length === 2 && argv[1] === "--no-sandbox")
                    return { kind: "control.restart", noSandbox: true };
                return expectNoExtra(argv, { kind: "control.restart" });
            case "stop":
                return expectNoExtra(argv, { kind: "control.stop" });
            case "status":
                if (argv.length === 2 && argv[1] === "--memory")
                    return { kind: "control.status", memory: true };
                return expectNoExtra(argv, { kind: "control.status" });
            case "logs":
                return expectNoExtra(argv, { kind: "control.logs" });
            case "overview":
                return expectNoExtra(argv, { kind: "overview" });
            case "mobile":
                return expectNoExtra(argv, { kind: "mobile" });
            case "init":
                return parseInitCommand(argv.slice(1));
            case "doctor":
                return parseDoctorCommand(argv.slice(1));
            case "migrate":
                return expectNoExtra(argv, { kind: "migrate" });
            case "update":
                return parseUpdateCommand(argv);
            case "code":
                return parseCodeCommand(argv.slice(1));
            case "config":
                return parseConfigCommand(argv.slice(1));
            case "approval":
                return parseApprovalCommand(argv.slice(1));
            case "auth":
                return parseAuthCommand(argv.slice(1));
            case "tool":
                return parseToolCommand(argv.slice(1));
            case "terminal":
                return parseTerminalCommand(argv.slice(1));
            case "oauth":
                return parseOAuthCommand(argv.slice(1));
            case "context":
                return parseContextCommand(argv.slice(1));
            case "debug":
                return parseDebugCommand(argv.slice(1));
            case "tui":
                return expectNoExtra(argv, { kind: "tui" });
            case "extension":
                return parseExtensionCommand(argv.slice(1));
            case "instance":
                return parseInstanceCommand(argv.slice(1));
            case "watch":
                return parseWatchCommand(argv.slice(1));
            default:
                return parseExtensionCliCommand(argv);
        }
    }
}

function trailingHelp(argv: readonly string[]): CliParsedCommand | undefined {
    const last = argv.at(-1);
    if (argv.length < 2 || (last !== "--help" && last !== "-h"))
        return undefined;
    switch (argv[0]) {
        case "extension":
            return { kind: "extension.help" };
        case "instance": {
            const command = argv.slice(1, -1).join(" ");
            return {
                ...(command.length === 0 ? {} : { command }),
                kind: "instance.help",
            };
        }
        case "watch": {
            const command = argv.slice(1, -1).join(" ");
            return {
                ...(command.length === 0 ? {} : { command }),
                kind: "watch.help",
            };
        }
        case "config":
        case "approval":
        case "auth":
        case "oauth":
        case "context":
        case "debug":
        case "doctor":
        case "init":
        case "terminal":
        case "tool": {
            const command = argv.slice(1, -1).join(" ");
            return {
                ...(command.length === 0 ? {} : { command }),
                kind: "help",
                topic: argv[0],
            };
        }
        case "start":
        case "restart":
        case "stop":
        case "status":
        case "logs":
        case "overview":
        case "migrate":
        case "update":
        case "tui":
            return { kind: "help" };
        default:
            return undefined;
    }
}

function parseUpdateCommand(argv: readonly string[]): CliParsedCommand {
    if (argv.length === 1 || argv[1] === "latest") {
        if (argv.length > 2)
            throw CliRenderError.usage("Unexpected arguments for update");
        return { kind: "update" };
    }
    if (argv.length !== 2)
        throw CliRenderError.usage("Usage: devshell update [version]");
    const version = argv[1]!;
    const prerelease = version.match(/-(.+)$/u)?.[1];
    if (
        !/^v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.test(version) ||
        prerelease?.split(".").some((part) => /^0\d+$/u.test(part))
    ) {
        throw CliRenderError.usage(
            "update version must be an x.y.z[-prerelease] release version",
        );
    }
    return { kind: "update", version };
}

function parseStartCommand(argv: readonly string[]): CliParsedCommand {
    let noInstances: true | undefined;
    let noSandbox: true | undefined;
    for (const flag of argv.slice(1)) {
        if (flag === "--no-sandbox" && noSandbox === undefined) {
            noSandbox = true;
            continue;
        }
        if (flag === "--no-instances" && noInstances === undefined) {
            noInstances = true;
            continue;
        }
        throw CliRenderError.usage("Unexpected arguments for start");
    }
    return {
        kind: "control.start",
        ...(noInstances === undefined ? {} : { noInstances }),
        ...(noSandbox === undefined ? {} : { noSandbox }),
    };
}

function expectNoExtra<T extends CliParsedCommand>(
    argv: readonly string[],
    value: T,
): T {
    if (argv.length !== 1)
        throw CliRenderError.usage(`Unexpected arguments for ${argv[0]}`);
    return value;
}
