import { CliRenderError } from "../../app/Failure.js";
import type { CliParsedCommand } from "../Parse.js";
import { renderCliTopicUsage } from "../Usage.js";

export function parseConfigCommand(argv: readonly string[]): CliParsedCommand {
    switch (argv[0]) {
        case "help":
        case "--help":
        case "-h":
            return expectNoExtra(argv, { kind: "help", topic: "config" });
        case "get":
            return expectNoExtra(argv, { kind: "config.get" });
        case "validate":
            return {
                draftSource: singleJsonSource(
                    argv,
                    "config validate requires <jsonDraft|@file|->",
                ),
                kind: "config.validate",
            };
        case "update":
            return {
                input: {
                    kind: "batch",
                    source: singleJsonSource(
                        argv,
                        "config update requires <jsonUpdate|@file|->",
                    ),
                },
                kind: "config.update",
            };
        case "control":
            return parsePatch(argv.slice(1), "control");
        case "instance":
            return parsePatch(argv.slice(1), "instance");
        case "mcp":
            return parsePatch(argv.slice(1), "mcp");
        case "web":
            return parsePatch(argv.slice(1), "web");
        default:
            throw CliRenderError.usage(
                `${`Unknown config command: ${argv[0] ?? ""}`.trim()}\n\n${renderCliTopicUsage("config")}`,
            );
    }
}

function parsePatch(
    argv: readonly string[],
    target: "control" | "instance" | "mcp" | "web",
): CliParsedCommand {
    if (target === "instance") {
        if (argv[0] === "set") {
            if (argv.length < 3) {
                throw CliRenderError.usage(
                    "config instance set requires <instance> <key=value ...>",
                );
            }
            return {
                input: {
                    instance: required(argv[1], "instance name is required"),
                    kind: "instance",
                    source: JSON.stringify(parseKeyValueAssignments(argv.slice(2))),
                },
                kind: "config.update",
            };
        }
        if (argv[0] !== "patch" || argv.length !== 3)
            throw CliRenderError.usage(
                "config instance patch requires <instance> <jsonPatch> (or use `config instance set <instance> key=value ...`)",
            );
        return {
            input: {
                instance: required(argv[1], "instance name is required"),
                kind: "instance",
                source: required(argv[2], "JSON patch source is required"),
            },
            kind: "config.update",
        };
    }
    if (argv[0] === "set") {
        if (argv.length < 2) {
            throw CliRenderError.usage(
                `config ${target} set requires <key=value ...>`,
            );
        }
        return {
            input: {
                kind: target,
                source: JSON.stringify(parseKeyValueAssignments(argv.slice(1))),
            },
            kind: "config.update",
        };
    }
    if (argv[0] !== "patch" || argv.length !== 2)
        throw CliRenderError.usage(
            `config ${target} patch requires <jsonPatch> (or use \`config ${target} set key=value ...\`)`,
        );
    return {
        input: {
            kind: target,
            source: required(argv[1], "JSON patch source is required"),
        },
        kind: "config.update",
    };
}

function parseKeyValueAssignments(
    pairs: readonly string[],
): Record<string, unknown> {
    const root: Record<string, unknown> = {};
    for (const pair of pairs) {
        const separator = pair.indexOf("=");
        if (separator <= 0) {
            throw CliRenderError.usage(
                `Expected key=value assignment, got "${pair}".`,
            );
        }
        const rawPath = pair.slice(0, separator).trim();
        const rawValue = pair.slice(separator + 1);
        const segments = rawPath.split(".").map((segment) => segment.trim());
        if (
            segments.length === 0 ||
            segments.some(
                (segment) =>
                    segment.length === 0 ||
                    segment === "__proto__" ||
                    segment === "constructor" ||
                    segment === "prototype",
            )
        ) {
            throw CliRenderError.usage(`Invalid config key path "${rawPath}".`);
        }
        let cursor: Record<string, unknown> = root;
        for (let index = 0; index < segments.length - 1; index += 1) {
            const key = segments[index]!;
            const existing = cursor[key];
            if (
                existing === undefined ||
                typeof existing !== "object" ||
                existing === null ||
                Array.isArray(existing)
            ) {
                cursor[key] = {};
            }
            cursor = cursor[key] as Record<string, unknown>;
        }
        cursor[segments[segments.length - 1]!] = parseScalarValue(rawValue);
    }
    return root;
}

function parseScalarValue(raw: string): unknown {
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (raw === "null") return null;
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(raw)) return Number(raw);
    if (
        (raw.startsWith("{") && raw.endsWith("}")) ||
        (raw.startsWith("[") && raw.endsWith("]")) ||
        (raw.startsWith('"') && raw.endsWith('"'))
    ) {
        try {
            return JSON.parse(raw);
        } catch {
            return raw;
        }
    }
    return raw;
}

function singleJsonSource(argv: readonly string[], message: string): string {
    if (argv.length !== 2) throw CliRenderError.usage(message);
    return required(argv[1], "JSON source is required");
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
