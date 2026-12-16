import { CliRenderError } from "../../app/Failure.js";
import type { CliParsedCommand } from "../Parse.js";
import { renderCliTopicUsage } from "../Usage.js";

export type CliCodeInput =
    | { kind: "file"; path: string }
    | { kind: "inline-or-file"; value: string }
    | { kind: "stdin" };

export type CliCodeCommand =
    | {
          filter?: string;
          instance?: string;
          kind: "code.describe";
          target?: string;
      }
    | {
          input: CliCodeInput;
          instance?: string;
          kind: "code.eval";
          timeoutMs?: number;
          workspace?: string;
      };

export function parseCodeCommand(argv: readonly string[]): CliParsedCommand {
    if (argv.length === 0) {
        return { kind: "help", topic: "code" };
    }
    if (argv.length === 1 && argv[0] === "help") {
        return { kind: "help", topic: "code" };
    }

    let dts = false;
    let filter: string | undefined;
    let instance: string | undefined;
    let workspace: string | undefined;
    let file: string | undefined;
    let timeoutMs: number | undefined;
    let optionsEnded = false;
    const positionals: string[] = [];

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]!;
        if (optionsEnded) {
            positionals.push(arg);
            continue;
        }
        if (arg === "--") {
            optionsEnded = true;
            continue;
        }
        if (arg === "--help" || arg === "-h") {
            return { kind: "help", topic: "code" };
        }
        if (arg === "--dts") {
            dts = true;
            continue;
        }
        if (arg === "--filter") {
            filter = requireOptionValue(argv, ++index, "--filter");
            continue;
        }
        if (arg.startsWith("--filter=")) {
            filter = requireInlineOptionValue(arg, "--filter");
            continue;
        }
        if (arg === "-i" || arg === "--instance") {
            if (instance !== undefined) {
                throw CliRenderError.usage(
                    "--instance may only be specified once",
                );
            }
            instance = requireOptionValue(argv, ++index, arg);
            continue;
        }
        if (arg.startsWith("--instance=")) {
            if (instance !== undefined) {
                throw CliRenderError.usage(
                    "--instance may only be specified once",
                );
            }
            instance = requireInlineOptionValue(arg, "--instance");
            continue;
        }
        if (arg === "-w" || arg === "--workspace") {
            workspace = requireOptionValue(argv, ++index, arg);
            continue;
        }
        if (arg.startsWith("--workspace=")) {
            workspace = requireInlineOptionValue(arg, "--workspace");
            continue;
        }
        if (arg === "-f" || arg === "--file") {
            if (file !== undefined) {
                throw CliRenderError.usage("--file may only be specified once");
            }
            file = requireOptionValue(argv, ++index, arg);
            continue;
        }
        if (arg.startsWith("--file=")) {
            if (file !== undefined) {
                throw CliRenderError.usage("--file may only be specified once");
            }
            file = requireInlineOptionValue(arg, "--file");
            continue;
        }
        if (arg === "--timeout") {
            timeoutMs = parsePositiveInt(
                requireOptionValue(argv, ++index, "--timeout"),
                "--timeout",
            );
            continue;
        }
        if (arg.startsWith("--timeout=")) {
            timeoutMs = parsePositiveInt(
                requireInlineOptionValue(arg, "--timeout"),
                "--timeout",
            );
            continue;
        }
        if (arg === "-") {
            positionals.push(arg);
            continue;
        }
        if (arg.startsWith("-")) {
            throw CliRenderError.usage(`Unknown option for code: ${arg}`);
        }
        positionals.push(arg);
    }

    if (dts) {
        if (
            file !== undefined ||
            workspace !== undefined ||
            timeoutMs !== undefined
        ) {
            throw CliRenderError.usage(
                "--dts cannot be combined with --file, --workspace, or --timeout",
            );
        }
        if (positionals.length > 1) {
            throw CliRenderError.usage(
                "Usage: devshell code --dts [target] [--filter <text>] [-i|--instance <name>]",
            );
        }
        const target = positionals[0];
        return {
            ...(filter === undefined ? {} : { filter }),
            ...(instance === undefined ? {} : { instance }),
            kind: "code.describe",
            ...(target === undefined ? {} : { target }),
        };
    }

    if (filter !== undefined) {
        throw CliRenderError.usage("--filter is only supported with --dts");
    }
    if (file !== undefined && positionals.length > 0) {
        throw CliRenderError.usage(
            "Cannot specify both --file and a positional source argument",
        );
    }
    if (positionals.length > 1) {
        throw CliRenderError.usage(
            `Unexpected argument for code: ${positionals[1]}`,
        );
    }

    let input: CliCodeInput;
    if (file !== undefined) {
        input =
            file === "-"
                ? { kind: "stdin" }
                : { kind: "file", path: file };
    } else if (positionals.length === 1) {
        const positional = positionals[0]!;
        input =
            positional === "-"
                ? { kind: "stdin" }
                : { kind: "inline-or-file", value: positional };
    } else {
        throw CliRenderError.usage(
            `code requires <source-or-file>, --file <path>, -, or --dts\n\n${renderCliTopicUsage("code")}`,
        );
    }

    return {
        input,
        ...(instance === undefined ? {} : { instance }),
        kind: "code.eval",
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(workspace === undefined ? {} : { workspace }),
    };
}

function requireOptionValue(
    argv: readonly string[],
    index: number,
    flag: string,
): string {
    const value = argv[index];
    if (value === undefined || value.length === 0) {
        throw CliRenderError.usage(`${flag} requires a value`);
    }
    return value;
}

function requireInlineOptionValue(arg: string, flag: string): string {
    const value = arg.slice(flag.length + 1);
    if (value.length === 0) {
        throw CliRenderError.usage(`${flag} requires a value`);
    }
    return value;
}

function parsePositiveInt(value: string, flag: string): number {
    if (!/^\d+$/u.test(value)) {
        throw CliRenderError.usage(`${flag} must be a positive integer`);
    }
    const parsed = Number.parseInt(value, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw CliRenderError.usage(`${flag} must be a positive integer`);
    }
    return parsed;
}
