import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

import type {
    CodeLogEntry,
    JsonValue,
} from "@portable-devshell/shared";

import { CliRenderError } from "../../app/Failure.js";
import type { CliDispatchContext } from "../Dispatch.js";
import type { CliParsedCommand } from "../Parse.js";
import type { CliCodeInput } from "./Parse.js";

const JS_FILE_EXTENSION = /\.(?:js|mjs|cjs)$/iu;

export async function executeCodeCommand(
    command: CliParsedCommand,
    context: CliDispatchContext,
): Promise<boolean> {
    if (command.kind !== "code.describe" && command.kind !== "code.eval") {
        return false;
    }

    const codeClient = context.clients.code;
    if (codeClient === undefined) {
        throw new CliRenderError(
            "code.unavailable",
            "Code transport is unavailable in this CLI client.",
        );
    }

    if (command.kind === "code.describe") {
        const result = await codeClient.describe({
            ...(command.filter === undefined ? {} : { filter: command.filter }),
            ...(command.instance === undefined
                ? {}
                : { instance: command.instance }),
            ...(command.target === undefined ? {} : { target: command.target }),
        });
        context.writeValue(result, `${result.dts}\n`);
        return true;
    }

    const resolved = await resolveCodeSource(command.input, context.stdin);
    const controller = new AbortController();
    const onSigint = () => {
        controller.abort(new Error("Code execution interrupted by SIGINT."));
    };
    process.once("SIGINT", onSigint);
    try {
        const onLog = (entry: CodeLogEntry) => {
            if (context.outputFormat === "text") {
                const stream =
                    entry.level === "warn" || entry.level === "error"
                        ? context.stderr
                        : context.stdout;
                stream.write(`${entry.text}\n`);
                return;
            }
            if (context.outputFormat === "jsonl") {
                context.writeJson({
                    level: entry.level,
                    text: entry.text,
                    timestampMs: entry.timestampMs,
                    type: "log",
                });
            }
        };

        const result = await codeClient.eval(
            {
                ...(resolved.filename === undefined
                    ? {}
                    : { filename: resolved.filename }),
                ...(command.instance === undefined
                    ? {}
                    : { instance: command.instance }),
                source: resolved.source,
                ...(command.timeoutMs === undefined
                    ? {}
                    : { timeoutMs: command.timeoutMs }),
                workingDirectory: process.cwd(),
                ...(command.workspace === undefined
                    ? {}
                    : { workspace: command.workspace }),
            },
            {
                onLog,
                signal: controller.signal,
            },
        );

        if (context.outputFormat === "text") {
            if (result.hasValue) {
                context.stdout.write(formatCodeValue(result.value));
            }
            return true;
        }
        if (context.outputFormat === "json") {
            context.writeJson(result);
            return true;
        }
        context.writeJson({
            ...result,
            type: "result",
        });
        return true;
    } finally {
        process.off("SIGINT", onSigint);
    }
}

async function resolveCodeSource(
    input: CliCodeInput,
    stdin: NodeJS.ReadableStream,
): Promise<{ filename?: string; source: string }> {
    if (input.kind === "stdin") {
        return { source: await readStreamText(stdin) };
    }
    if (input.kind === "file") {
        const resolvedPath = resolve(process.cwd(), input.path);
        try {
            return {
                filename: resolvedPath,
                source: await readFile(resolvedPath, "utf8"),
            };
        } catch (error) {
            throw CliRenderError.usage(
                `Could not read code file ${input.path}: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    if (JS_FILE_EXTENSION.test(input.value)) {
        const resolvedPath = resolve(process.cwd(), input.value);
        try {
            const info = await stat(resolvedPath);
            if (info.isFile()) {
                return {
                    filename: resolvedPath,
                    source: await readFile(resolvedPath, "utf8"),
                };
            }
        } catch {
            // Fall through and treat as inline JavaScript source.
        }
    }

    return { source: input.value };
}

async function readStreamText(stdin: NodeJS.ReadableStream): Promise<string> {
    let text = "";
    for await (const chunk of stdin as AsyncIterable<string | Buffer>) {
        text += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    }
    return text;
}

export function formatCodeValue(value: JsonValue | undefined): string {
    if (typeof value === "string") {
        return `${value}\n`;
    }
    if (value === undefined) {
        return "undefined\n";
    }
    return `${JSON.stringify(value, null, 2)}\n`;
}
