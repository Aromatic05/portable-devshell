import { CliRenderError } from "../../app/Failure.js";
import type { CliParsedCommand } from "../Parse.js";
import { renderInstanceUsage, renderWatchUsage } from "../Usage.js";

export function parseInstanceCommand(
    argv: readonly string[],
): CliParsedCommand {
    switch (argv[0]) {
        case "help":
        case "--help":
        case "-h":
            return expectNoExtra(argv, { kind: "instance.help" });
        case "create":
            return expectNoExtra(argv, { kind: "instance.create" });
        case "cleanup":
            if (argv[1] === "list" && argv.length === 2)
                return { kind: "instance.cleanup.list" };
            if (argv[1] === "retry" && argv.length === 3)
                return {
                    kind: "instance.cleanup.retry",
                    instance: required(argv[2], "cleanup retry requires an instance"),
                };
            throw CliRenderError.usage("instance cleanup requires list or retry <instance>");
        case "env":
            return parseInstanceEnvCommand(argv.slice(1));
        case "delete":
            return expectInstance(argv, "instance.delete");
        case "enable":
            return expectInstance(argv, "instance.enable");
        case "disable":
            return expectInstance(argv, "instance.disable");
        case "device-code":
            return expectReverse(argv, "instance.deviceCode");
        case "list":
            return expectNoExtra(argv, { kind: "instance.list" });
        case "status":
            return expectInstance(argv, "instance.status");
        case "start":
            return expectInstance(argv, "instance.start");
        case "stop":
            return expectInstance(argv, "instance.stop");
        case "rotate-token":
            return expectReverse(argv, "instance.rotateToken");
        case "revoke-token":
            return expectReverse(argv, "instance.revokeToken");
        case "invite":
            return parseInstanceInviteCommand(argv.slice(1));
        case "migration":
            return parseInstanceMigrationCommand(argv.slice(1));
        case "logs":
            expectLogsArgs(argv);
            return {
                follow: argv.includes("-f"),
                instance: required(argv[1], "instance name is required"),
                kind: "instance.logs",
            };
        case "call":
            if (argv.length !== 5)
                throw CliRenderError.usage(
                    "instance call requires <instance> <workspace> <toolName> <json|@file|->",
                );
            return {
                inputSource: required(argv[4], "tool input source is required"),
                instance: required(argv[1], "instance name is required"),
                kind: "instance.call",
                toolName: required(argv[3], "tool name is required"),
                workspace: required(argv[2], "workspace is required"),
            };
        default:
            throw CliRenderError.usage(
                `${`Unknown instance command: ${argv[0] ?? ""}`.trim()}\n\n${renderInstanceUsage()}`,
            );
    }
}

export function parseWatchCommand(argv: readonly string[]): CliParsedCommand {
    switch (argv[0]) {
        case "help":
        case "--help":
        case "-h":
            return expectNoExtra(argv, { kind: "watch.help" });
        case "logs":
            if (argv.length !== 2)
                throw CliRenderError.usage("watch logs requires <instance>");
            return {
                instance: required(argv[1], "instance name is required"),
                kind: "watch.logs",
            };
        case "status":
            if (argv.length !== 2)
                throw CliRenderError.usage("watch status requires <instance>");
            return {
                instance: required(argv[1], "instance name is required"),
                kind: "watch.status",
            };
        default:
            throw CliRenderError.usage(
                `${`Unknown watch command: ${argv[0] ?? ""}`.trim()}\n\n${renderWatchUsage()}`,
            );
    }
}
function expectInstance(
    argv: readonly string[],
    kind:
        | "instance.delete"
        | "instance.disable"
        | "instance.enable"
        | "instance.start"
        | "instance.status"
        | "instance.stop",
): CliParsedCommand {
    if (argv.length !== 2)
        throw CliRenderError.usage(`${kind.split(".")[1]} requires <instance>`);
    return {
        instance: required(argv[1], "instance name is required"),
        kind,
    } as CliParsedCommand;
}
function expectReverse(
    argv: readonly string[],
    kind:
        "instance.deviceCode" | "instance.rotateToken" | "instance.revokeToken",
): CliParsedCommand {
    if (argv.length !== 2)
        throw CliRenderError.usage(`${argv[0]} requires <instance>`);
    return {
        instance: required(argv[1], "instance name is required"),
        kind,
    } as CliParsedCommand;
}
function expectLogsArgs(argv: readonly string[]): void {
    if (argv.length === 2 || (argv.length === 3 && argv[2] === "-f")) return;
    throw CliRenderError.usage("instance logs requires <instance> [-f]");
}
function required(value: string | undefined, message: string): string {
    if (value) return value;
    throw CliRenderError.usage(message);
}
function expectNoExtra<T extends CliParsedCommand>(
    argv: readonly string[],
    value: T,
): T {
    if (argv.length !== 1)
        throw CliRenderError.usage(`Unexpected arguments for ${argv[0]}`);
    return value;
}

function parseInstanceEnvCommand(argv: readonly string[]): CliParsedCommand {
    const [subcommand, ...rest] = argv;
    switch (subcommand) {
        case "list":
            if (rest.length !== 0) {
                throw CliRenderError.usage("instance env list accepts no arguments");
            }
            return { kind: "instance.env.list" };
        case undefined:
        case "show": {
            const { instance, positionals, workspace } = parseEnvCommonOptions(
                subcommand === undefined ? [] : rest,
                "instance env show",
            );
            if (positionals.length !== 0) {
                throw CliRenderError.usage(
                    "instance env show accepts only [--instance <name>] [--workspace <abs-path>]",
                );
            }
            return {
                ...(instance === undefined ? {} : { instance }),
                kind: "instance.env.show",
                ...(workspace === undefined ? {} : { workspace }),
            };
        }
        case "delete": {
            const { instance, positionals, workspace } = parseEnvCommonOptions(
                rest,
                "instance env delete",
            );
            if (positionals.length !== 0) {
                throw CliRenderError.usage(
                    "instance env delete accepts only [--instance <name>] [--workspace <abs-path>]",
                );
            }
            return {
                ...(instance === undefined ? {} : { instance }),
                kind: "instance.env.delete",
                ...(workspace === undefined ? {} : { workspace }),
            };
        }
        case "validate": {
            const { instance, positionals, workspace } = parseEnvCommonOptions(
                rest,
                "instance env validate",
            );
            if (positionals.length !== 0) {
                throw CliRenderError.usage(
                    "instance env validate accepts only [--instance <name>] [--workspace <abs-path>]",
                );
            }
            return {
                ...(instance === undefined ? {} : { instance }),
                kind: "instance.env.validate",
                ...(workspace === undefined ? {} : { workspace }),
            };
        }
        case "unset": {
            const { instance, positionals, workspace } = parseEnvCommonOptions(
                rest,
                "instance env unset",
            );
            if (positionals.length !== 1) {
                throw CliRenderError.usage(
                    "instance env unset requires <target-instance> [--instance <name>] [--workspace <abs-path>]",
                );
            }
            return {
                ...(instance === undefined ? {} : { instance }),
                kind: "instance.env.unset",
                targetInstance: required(positionals[0], "target instance is required"),
                ...(workspace === undefined ? {} : { workspace }),
            };
        }
        case "set":
            return parseEnvSetCommand(rest);
        default:
            throw CliRenderError.usage(
                `Unknown instance env command: ${subcommand}\n\n${renderInstanceUsage()}`,
            );
    }
}

function parseEnvCommonOptions(
    args: readonly string[],
    label: string,
): { instance?: string; positionals: string[]; workspace?: string } {
    let instance: string | undefined;
    let workspace: string | undefined;
    const positionals: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
        const token = args[index]!;
        if (token === "--instance" || token === "-i") {
            instance = required(args[index + 1], `${label}: ${token} requires a value`);
            index += 1;
            continue;
        }
        if (token === "--workspace" || token === "-w") {
            workspace = required(args[index + 1], `${label}: ${token} requires a value`);
            index += 1;
            continue;
        }
        if (token.startsWith("-")) {
            throw CliRenderError.usage(`${label}: unknown option ${token}`);
        }
        positionals.push(token);
    }
    return {
        ...(instance === undefined ? {} : { instance }),
        positionals,
        ...(workspace === undefined ? {} : { workspace }),
    };
}

function parseEnvSetCommand(args: readonly string[]): CliParsedCommand {
    let instance: string | undefined;
    let workspace: string | undefined;
    let description: string | undefined;
    const targetDescriptions = new Map<string, string>();
    const pairs: Array<{ instance: string; workspace: string }> = [];
    for (let index = 0; index < args.length; index += 1) {
        const token = args[index]!;
        if (token === "--instance" || token === "-i") {
            instance = required(args[index + 1], "instance env set: --instance requires a value");
            index += 1;
            continue;
        }
        if (token === "--workspace" || token === "-w") {
            workspace = required(args[index + 1], "instance env set: --workspace requires a value");
            index += 1;
            continue;
        }
        if (token === "--description" || token === "-d") {
            description = required(args[index + 1], "instance env set: --description requires a value");
            index += 1;
            continue;
        }
        if (token === "--target-description") {
            const raw = required(
                args[index + 1],
                "instance env set: --target-description requires <instance>=<text>",
            );
            const sep = raw.indexOf("=");
            if (sep <= 0 || sep === raw.length - 1) {
                throw CliRenderError.usage(
                    "instance env set: --target-description must use <instance>=<text>",
                );
            }
            targetDescriptions.set(raw.slice(0, sep), raw.slice(sep + 1));
            index += 1;
            continue;
        }
        if (token.startsWith("-")) {
            throw CliRenderError.usage(`instance env set: unknown option ${token}`);
        }
        const sep = token.indexOf("=");
        if (sep <= 0 || sep === token.length - 1) {
            throw CliRenderError.usage(
                "instance env set targets must use <instance>=<absolute-workspace>",
            );
        }
        pairs.push({
            instance: token.slice(0, sep),
            workspace: token.slice(sep + 1),
        });
    }
    if (pairs.length === 0 && description === undefined) {
        throw CliRenderError.usage(
            "instance env set requires at least one <target-instance>=<abs-workspace> entry or --description",
        );
    }
    const pairInstances = new Set(pairs.map((pair) => pair.instance));
    for (const targetInstance of targetDescriptions.keys()) {
        if (!pairInstances.has(targetInstance)) {
            throw CliRenderError.usage(
                `--target-description ${targetInstance}=... must match a <target-instance>=<abs-workspace> argument in the same command`,
            );
        }
    }
    const environments = pairs.map((pair) => {
        const targetDescription = targetDescriptions.get(pair.instance);
        return {
            ...(targetDescription === undefined ? {} : { description: targetDescription }),
            instance: pair.instance,
            workspace: pair.workspace,
        };
    });
    return {
        ...(description === undefined ? {} : { description }),
        environments,
        ...(instance === undefined ? {} : { instance }),
        kind: "instance.env.set",
        ...(workspace === undefined ? {} : { workspace }),
    };
}

function parseInstanceInviteCommand(argv: readonly string[]): CliParsedCommand {
    const [subcommand, ...rest] = argv;
    switch (subcommand) {
        case "help":
        case "--help":
        case "-h":
            if (rest.length !== 0) {
                throw CliRenderError.usage(
                    `Unexpected arguments for instance invite ${subcommand}`,
                );
            }
            return { command: "invite", kind: "instance.help" };
        case undefined:
            throw CliRenderError.usage(
                `instance invite requires list, create, or revoke <inviteId>\n\n${renderInstanceUsage("invite")}`,
            );
        case "list":
            if (rest.length !== 0) {
                throw CliRenderError.usage(
                    "instance invite list accepts no arguments",
                );
            }
            return { kind: "instance.invite.list" };
        case "create":
            return parseInstanceInviteCreateCommand(rest);
        case "revoke":
            return parseInstanceInviteRevokeCommand(rest);
        default:
            throw CliRenderError.usage(
                `Unknown instance invite command: ${subcommand}\n\n${renderInstanceUsage("invite")}`,
            );
    }
}

function parseInstanceInviteCreateCommand(
    args: readonly string[],
): CliParsedCommand {
    let label: string | undefined;
    let maxUses: number | undefined;
    let ttlSeconds: number | undefined;

    for (let index = 0; index < args.length; index += 1) {
        const token = args[index]!;
        if (token === "--label" || token.startsWith("--label=")) {
            const value = readOptionValue(
                args,
                index,
                "--label",
                "instance invite create",
            );
            index = value.nextIndex;
            const trimmed = value.raw.trim();
            if (trimmed.length === 0) {
                throw CliRenderError.usage(
                    "instance invite create: --label requires a non-empty value",
                );
            }
            label = trimmed;
            continue;
        }
        if (token === "--max-uses" || token.startsWith("--max-uses=")) {
            const value = readOptionValue(
                args,
                index,
                "--max-uses",
                "instance invite create",
            );
            index = value.nextIndex;
            maxUses = parseBoundedInt(
                value.raw,
                "instance invite create: --max-uses",
                1,
                100,
            );
            continue;
        }
        if (
            token === "--ttl" ||
            token.startsWith("--ttl=") ||
            token === "--expires-in" ||
            token.startsWith("--expires-in=")
        ) {
            const flag = token.startsWith("--expires-in")
                ? "--expires-in"
                : "--ttl";
            const value = readOptionValue(
                args,
                index,
                flag,
                "instance invite create",
            );
            index = value.nextIndex;
            ttlSeconds = parsePositiveInteger(
                value.raw,
                `instance invite create: ${flag}`,
            );
            continue;
        }
        if (token.startsWith("-")) {
            throw CliRenderError.usage(
                `instance invite create: unknown option ${token}`,
            );
        }
        throw CliRenderError.usage(
            `instance invite create: unexpected argument ${token}`,
        );
    }

    return {
        kind: "instance.invite.create",
        ...(label === undefined ? {} : { label }),
        ...(maxUses === undefined ? {} : { maxUses }),
        ...(ttlSeconds === undefined ? {} : { ttlSeconds }),
    };
}

function parseInstanceInviteRevokeCommand(
    args: readonly string[],
): CliParsedCommand {
    let inviteId: string | undefined;
    for (const token of args) {
        if (token.startsWith("-")) {
            throw CliRenderError.usage(
                `instance invite revoke: unknown option ${token}`,
            );
        }
        if (inviteId !== undefined) {
            throw CliRenderError.usage(
                `instance invite revoke: unexpected argument ${token}`,
            );
        }
        const trimmed = token.trim();
        if (trimmed.length === 0) {
            throw CliRenderError.usage(
                "instance invite revoke requires a non-empty <inviteId>",
            );
        }
        inviteId = trimmed;
    }
    if (inviteId === undefined) {
        throw CliRenderError.usage(
            "instance invite revoke requires <inviteId>",
        );
    }
    return { inviteId, kind: "instance.invite.revoke" };
}

function parseInstanceMigrationCommand(
    argv: readonly string[],
): CliParsedCommand {
    const [subcommand, ...rest] = argv;
    switch (subcommand) {
        case "help":
        case "--help":
        case "-h":
            if (rest.length !== 0) {
                throw CliRenderError.usage(
                    `Unexpected arguments for instance migration ${subcommand}`,
                );
            }
            return { command: "migration", kind: "instance.help" };
        case undefined:
            throw CliRenderError.usage(
                `instance migration requires status, start <controllerUrl>, or cancel\n\n${renderInstanceUsage("migration")}`,
            );
        case "status":
            if (rest.length !== 0) {
                throw CliRenderError.usage(
                    "instance migration status accepts no arguments",
                );
            }
            return { kind: "instance.migration.status" };
        case "cancel": {
            if (rest.length === 0) return { kind: "instance.migration.cancel" };
            const migrationId = rest[1]?.trim();
            if (rest.length !== 2 || rest[0] !== "--migration-id" || !migrationId || migrationId.startsWith("-")) {
                throw CliRenderError.usage(
                    "Usage: devshell instance migration cancel [--migration-id <id>]",
                );
            }
            return { kind: "instance.migration.cancel", migrationId };
        }
        case "start":
            return parseInstanceMigrationStartCommand(rest);
        default:
            throw CliRenderError.usage(
                `Unknown instance migration command: ${subcommand}\n\n${renderInstanceUsage("migration")}`,
            );
    }
}

function parseInstanceMigrationStartCommand(
    args: readonly string[],
): CliParsedCommand {
    let controllerUrl: string | undefined;
    let spkiSha256: string | undefined;

    for (let index = 0; index < args.length; index += 1) {
        const token = args[index]!;
        if (token === "--spki-sha256" || token.startsWith("--spki-sha256=")) {
            const value = readOptionValue(
                args,
                index,
                "--spki-sha256",
                "instance migration start",
            );
            index = value.nextIndex;
            const trimmed = value.raw.trim();
            if (trimmed.length === 0) {
                throw CliRenderError.usage(
                    "instance migration start: --spki-sha256 requires a non-empty value",
                );
            }
            spkiSha256 = trimmed;
            continue;
        }
        if (token.startsWith("-")) {
            throw CliRenderError.usage(
                `instance migration start: unknown option ${token}`,
            );
        }
        if (controllerUrl !== undefined) {
            throw CliRenderError.usage(
                `instance migration start: unexpected argument ${token}`,
            );
        }
        const trimmed = token.trim();
        if (trimmed.length === 0) {
            throw CliRenderError.usage(
                "instance migration start requires a non-empty <controllerUrl>",
            );
        }
        controllerUrl = trimmed;
    }

    if (controllerUrl === undefined) {
        throw CliRenderError.usage(
            "instance migration start requires <controllerUrl>",
        );
    }

    return {
        controllerUrl,
        kind: "instance.migration.start",
        ...(spkiSha256 === undefined ? {} : { spkiSha256 }),
    };
}

function readOptionValue(
    args: readonly string[],
    index: number,
    flag: string,
    label: string,
): { nextIndex: number; raw: string } {
    const token = args[index]!;
    if (token.startsWith(`${flag}=`)) {
        const raw = token.slice(flag.length + 1);
        if (raw.length === 0) {
            throw CliRenderError.usage(`${label}: ${flag} requires a value`);
        }
        return { nextIndex: index, raw };
    }
    const next = args[index + 1];
    if (next === undefined || next.length === 0) {
        throw CliRenderError.usage(`${label}: ${flag} requires a value`);
    }
    return { nextIndex: index + 1, raw: next };
}

function parseBoundedInt(
    raw: string,
    label: string,
    min: number,
    max: number,
): number {
    if (!/^\d+$/u.test(raw)) {
        throw CliRenderError.usage(
            `${label} must be an integer between ${min} and ${max}`,
        );
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        throw CliRenderError.usage(
            `${label} must be an integer between ${min} and ${max}`,
        );
    }
    return parsed;
}

function parsePositiveInteger(raw: string, label: string): number {
    if (!/^\d+$/u.test(raw)) {
        throw CliRenderError.usage(`${label} must be a positive integer`);
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw CliRenderError.usage(`${label} must be a positive integer`);
    }
    return parsed;
}
