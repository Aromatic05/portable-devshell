import { parseArgs } from "node:util";
import type { AuthExplainResult } from "@portable-devshell/shared";

import { CliRenderError } from "../../app/Failure.js";
import type { CliDispatchContext } from "../Dispatch.js";
import type { CliParsedCommand } from "../Parse.js";
import { renderCliTopicUsage } from "../Usage.js";

export function parseAuthCommand(argv: readonly string[]): CliParsedCommand {
    if (argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h") {
        if (argv.length !== 1) throw CliRenderError.usage(`Unexpected arguments for ${argv[0]}`);
        return { kind: "help", topic: "auth" };
    }
    if (argv[0] === "explain") return parseAuthExplain(argv.slice(1));
    throw CliRenderError.usage(
        `${`Unknown auth command: ${argv[0] ?? ""}`.trim()}\n\n${renderCliTopicUsage("auth")}`,
    );
}

function parseAuthExplain(argv: readonly string[]): CliParsedCommand {
    let parsed: ReturnType<typeof parseArgs>;
    try {
        parsed = parseArgs({
            allowPositionals: true,
            args: [...argv],
            options: {
                as: { type: "string" },
                help: { short: "h", type: "boolean" },
                json: { type: "boolean" },
            },
            strict: true,
        });
    } catch (error) {
        throw CliRenderError.usage(error instanceof Error ? error.message : String(error));
    }
    if (parsed.values.help === true) return { command: "explain", kind: "help", topic: "auth" };
    const asValue = typeof parsed.values.as === "string" ? parsed.values.as.trim() : undefined;
    if (parsed.values.as !== undefined && !asValue)
        throw CliRenderError.usage("Specify a non-empty value for --as.");
    if (parsed.positionals.length !== 2) {
        throw CliRenderError.usage(
            "Usage: devshell auth explain <path> <method> [--as <space|ctx>] [--json]",
        );
    }
    return {
        ...(asValue === undefined ? {} : { as: asValue }),
        ...(parsed.values.json === true ? { json: true } : {}),
        kind: "auth.explain",
        method: parsed.positionals[1]!,
        path: parsed.positionals[0]!,
    };
}

export async function executeAuthCommand(
    command: CliParsedCommand,
    context: CliDispatchContext,
): Promise<boolean> {
    if (command.kind !== "auth.explain") return false;
    const result = await context.clients.mcp.explain({
        ...(command.as === undefined ? {} : { as: command.as }),
        method: command.method,
        path: command.path,
    });
    if (command.json === true) context.writeJson(result);
    else context.writeValue(result, renderAuthExplain(result));
    return true;
}

function renderAuthExplain(result: AuthExplainResult): string {
    const space =
        result.effectiveSpace.kind === "root"
            ? "root"
            : `context:${result.effectiveSpace.ctxId} (entry=${result.effectiveSpace.entryInstanceName}${result.effectiveSpace.stateless ? ", stateless" : ""})`;
    const actor = result.actor.channel
        ? `${result.actor.kind} (${result.actor.channel}, ${result.actor.subjectId ?? "unknown"})`
        : `${result.actor.kind}${result.actor.subjectId ? ` (${result.actor.subjectId})` : ""}`;
    return `${[
        `Decision: ${result.allowed ? "ALLOW" : "DENY"}`,
        `Layer:    ${result.layer}`,
        `Path:     ${result.path}`,
        `Method:   ${result.method}`,
        `Actor:    ${actor}`,
        `Space:    ${space}`,
        ...(result.targetUuid === undefined ? [] : [`Target:   ${result.targetUuid}`]),
        ...(result.code === undefined ? [] : [`Code:     ${result.code}`]),
        `Reason:   ${result.reason}`,
        ...(result.trace === undefined || result.trace.length === 0
            ? []
            : ["Trace:", ...result.trace.map((step) => `  - ${step}`)]),
    ].join("\n")}\n`;
}
